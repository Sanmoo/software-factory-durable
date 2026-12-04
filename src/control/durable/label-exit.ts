import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { IssueTracker, TriageWriteResult } from '../../issue-tracker/index.js';
import type { JiraOriginTracker, LabelExitView } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import { ticketIndex, works, type WorkRecord } from './admission.js';
import type { Session } from './store.js';

// When a Work's cycle ends, the admission label leaves its Ticket, so the tracker shows which Tickets are with the Factory. The intent is
// recorded in the commit that ends the cycle; each pass reads the Ticket completely first, so an uncertain removal is settled by that read
// and never by a second blind write.

// shortcut: a pending exit does not protect the Work from `forget`, so forgetting it first leaves the label; protect it once that matters.
/** Inside the commit that ends the cycle: the label recorded at admission is to leave the Ticket (once per Work). */
export function intendLabelExit(work: WorkRecord, at: string) {
  work.labelExit ??= { label: work.authorization.basis.label.name, intendedAt: at, state: 'pending', attempts: [], confirmedAt: null };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function createLabelExitDesk(deps: {
  session: Session;
  tracker: IssueTracker;
  jira?: JiraOriginTracker | undefined;
  readWorks(): Promise<WorkRecord[]>;
  stopped(): boolean;
}) {
  /** Whether a complete read shows the label on the Ticket; null when nothing could be read. */
  async function present(work: WorkRecord, label: string): Promise<boolean | null> {
    const { ticket } = work;
    if (ticket.tracker === 'jira') {
      const card = await deps.jira?.readTicket(ticket);
      return card?.kind === 'observed' && card.ticket.issueId === ticket.issueId ? card.labels.includes(label) : null;
    }
    const issue = await deps.tracker.readTicket(ticket);
    if (issue.kind !== 'observed' || issue.ticket.issueId !== ticket.issueId || issue.ticket.repositoryId !== ticket.repositoryId) return null;
    return issue.labels.some(item => same(item.name, label));
  }
  async function remove(work: WorkRecord, label: string): Promise<TriageWriteResult | undefined> {
    const { ticket } = work;
    if (ticket.tracker === 'github') return deps.tracker.removeAdmissionLabel?.(ticket, label);
    const edit = { kind: 'edit' as const, mark: `software-factory:label-exit:${work.work_id}`, addLabels: [], removeLabels: [label], addComponents: [] };
    return deps.jira?.writeTriage?.(ticket, edit);
  }
  function record(work_id: string, change: (exit: LabelExitView, at: string) => void) {
    return deps.session.commit(async tx => {
      const exit = (await tx.doc(works, work_id, null)).work?.labelExit;
      if (exit?.state === 'pending') change(exit, new Date().toISOString());
    }, BACKGROUND_CONTEXT);
  }
  /** One pass over one pending exit: settled by the read, or one removal sent. `current`: the Work is still its Ticket's current cycle. */
  async function step(work: WorkRecord, label: string, current: boolean) {
    const seen = await present(work, label).catch(() => null);
    if (seen === null) return;
    // A later cycle of the Ticket (`factory new`) admitted under the label that is still there: the label is that cycle's now.
    if (!seen || !current)
      return record(work.work_id, (exit, at) => {
        exit.state = seen ? 'superseded' : 'confirmed';
        exit.confirmedAt = seen ? null : at;
      });
    const result = await remove(work, label).catch(() => undefined);
    const outcome = result
      ? { outcome: result.kind, ...(result.kind === 'accepted' ? {} : { code: result.code }) }
      : { outcome: 'unknown' as const, code: 'LABEL_EXIT_NOT_SENT' };
    return record(work.work_id, (exit, at) => {
      exit.attempts = [...exit.attempts, { at, ...outcome }].slice(-20);
    });
  }
  return {
    async pass() {
      const index = await deps.session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
      for (const work of await deps.readWorks()) {
        if (deps.stopped()) return;
        if (work.labelExit?.state === 'pending') await step(work, work.labelExit.label, index?.tickets[ticketKey(work.ticket)]?.current === work.work_id);
      }
    },
  };
}

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { IssueTracker, TriageWriteResult } from '../../issue-tracker/index.js';
import type { JiraOriginTracker, LabelExitView } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import type { Session } from './store.js';

// When a Work's cycle ends, the admission label leaves its Ticket, so the tracker shows which Tickets are with the Factory. The intent is
// recorded in the commit that ends the cycle; each pass reads the Ticket completely first, so an uncertain removal is settled by that read
// and never by a second blind write.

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
  return {
    async pass() {
      for (const work of await deps.readWorks()) {
        if (deps.stopped()) return;
        const exit = work.labelExit;
        if (exit?.state !== 'pending') continue;
        const seen = await present(work, exit.label).catch(() => null);
        if (seen === null) continue;
        if (!seen) {
          await record(work.work_id, (current, at) => {
            current.state = 'confirmed';
            current.confirmedAt = at;
          });
          continue;
        }
        const result = await remove(work, exit.label).catch(() => undefined);
        const outcome = result
          ? { outcome: result.kind, ...(result.kind === 'accepted' ? {} : { code: result.code }) }
          : { outcome: 'unknown' as const, code: 'LABEL_EXIT_NOT_SENT' };
        await record(work.work_id, (current, at) => {
          current.attempts = [...current.attempts, { at, ...outcome }].slice(-20);
        });
      }
    },
  };
}

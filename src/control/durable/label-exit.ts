import type { LabelExitView } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import { recordedAdmissionLabel } from '../rules/cycles.js';
import { guardedChange, readTicketIndex, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';
import type { TicketAccessOf } from './ticket-access.js';

// When a Work's cycle ends, the admission label leaves its Ticket, so the tracker shows which Tickets are with the Factory. The intent is
// recorded in the commit that ends the cycle; each pass reads the Ticket completely first, so an uncertain removal is settled by that read
// and never by a second blind write.

// shortcut: a pending exit does not protect the Work from `forget`, so forgetting it first leaves the label; protect it once that matters.
/**
 * Inside the commit that ends the cycle: the label recorded at admission is to leave the Ticket (once per Work). A record that carries no
 * admission label has none to take off, so nothing is intended for it.
 */
export function intendLabelExit(work: WorkRecord, at: string) {
  const label = recordedAdmissionLabel(work);
  if (!label) return;
  work.labelExit ??= { label, intendedAt: at, state: 'pending', attempts: [], confirmedAt: null };
}

export function createLabelExitDesk(deps: { session: Session; ticketAccess: TicketAccessOf; readWorks(): Promise<WorkRecord[]>; stopped(): boolean }) {
  function record(work_id: string, change: (exit: LabelExitView, at: string) => void) {
    return guardedChange(
      deps.session,
      work_id,
      work => work.labelExit?.state === 'pending',
      work => change(work.labelExit!, new Date().toISOString()),
    );
  }
  /** One pass over one pending exit: settled by the read, or one removal sent. `current`: the Work is still its Ticket's current cycle. */
  async function step(work: WorkRecord, label: string, current: boolean) {
    const access = deps.ticketAccess(work.ticket);
    const read = await access.readAdmissionLabel(label).catch(() => null);
    if (read?.kind !== 'observed') return;
    const seen = read.present;
    // A later cycle of the Ticket (`factory new`) admitted under the label that is still there: the label is that cycle's now.
    if (!seen || !current)
      return record(work.work_id, (exit, at) => {
        exit.state = seen ? 'superseded' : 'confirmed';
        exit.confirmedAt = seen ? null : at;
      });
    const result = await access.removeAdmissionLabel(label, work.work_id).catch(() => null);
    const outcome =
      result && result.kind !== 'unavailable'
        ? { outcome: result.kind, ...(result.kind === 'accepted' ? {} : { code: result.code }) }
        : { outcome: 'unknown' as const, code: 'LABEL_EXIT_NOT_SENT' };
    return record(work.work_id, (exit, at) => {
      exit.attempts = [...exit.attempts, { at, ...outcome }].slice(-20);
    });
  }
  return {
    async pass() {
      const index = await readTicketIndex(deps.session);
      for (const work of await deps.readWorks()) {
        if (deps.stopped()) return;
        if (work.labelExit?.state === 'pending') await step(work, work.labelExit.label, index?.tickets[ticketKey(work.ticket)]?.current === work.work_id);
      }
    },
  };
}

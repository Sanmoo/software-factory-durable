import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily } from '@earendil-works/pi-durable';
import type { ForgottenWork, WorkView } from '../types.js';
import type { OwnCycle } from '../rules/dependencies.js';
import { currentWork } from '../rules/divergence-records.js';
import { ticketKey } from '../rules/admission.js';
import type { Session } from './store.js';

/** Installation-level Ticket → cycle index and FIFO admission sequence (spec §3.2), committed with each Work. */
/** `memory`: explicit minimal memory per Ticket key (spec §12.4) — cycle identity/order, result and confirmed merge; absent in pre-08 storage. */
/** `forgotten` (ticket 31): minimal memory of each Work whose history `forget` deleted, by Work id. Such a Work leaves `order` (no Work record
 * remains) but stays named by `tickets` (never re-admitted) and by `memory` (own-dependency evaluation). */
type TicketIndex = {
  admissionSequence: number;
  tickets: Record<string, { current: string; previous: string[] }>;
  order: string[];
  /** Ticket 22: last repair sequence given to a new correction (installation-wide FIFO of the repair category). */
  repairSequence?: number;
  memory?: Record<string, { cycles: OwnCycle[] }>;
  forgotten?: Record<string, ForgottenWork>;
};
export type { TicketIndex };
export const ticketIndex = defineDoc<TicketIndex>({
  kind: 'factory.ticket-index',
  version: 1,
  scope: 'session',
  initial: () => ({ admissionSequence: 0, tickets: {}, order: [] }),
  checkpointWhen: () => true,
});
export type WorkRecord = Omit<WorkView, 'dispatch' | 'limits'>;
/**
 * Version 5 = storage format 9: the Claim's publication in the conversation seam's states (version 4 = format 8, no divergence waits for
 * the answer to a Question; version 3 = format 7, the access evidence of the Dependency evaluation as neutral text; version 2 = format 6,
 * the evaluation in the current record). Like the installation, an older Work is converted only by the explicitly requested
 * factory-storage-5-to-6, 6-to-7, 7-to-8 and 8-to-9, which rewrite every Work in their commit; an older Work passes through the
 * conversions of its path, in order.
 */
export const works = defineDocFamily<{ work: WorkRecord | null }, null>({
  kind: 'factory.work',
  version: 5,
  scope: 'session',
  family: true,
  initial: () => ({ work: null }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (![1, 2, 3, 4].includes(fromVersion)) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    return currentWork(fromVersion, value) as unknown as { work: WorkRecord | null };
  },
});
/**
 * Lifecycle of an Execution recorded before the credential lifecycle (ticket 20), derived from its execution state: an Execution that is no
 * longer reserved/started is `withdrawn` for an unknown legacy reason; otherwise `active` when it holds a grant.
 */
export function legacyCredentialLifecycle(execution: NonNullable<WorkRecord['execution']>): NonNullable<WorkRecord['execution']>['credentialLifecycle'] {
  const over = execution.end !== null || ['ended', 'released', 'held'].includes(execution.state);
  return {
    state: over ? 'withdrawn' : execution.credentialIssuance ? 'active' : 'none',
    withdrawnAt: null,
    reason: over ? 'legacy-unknown' : null,
    renewal: 'enabled',
    renewalStop: null,
    workerNotice: null,
  };
}
const normalize = (work: WorkRecord): WorkRecord => ({
  ...work,
  dependencies: work.dependencies ?? { latest: null, lastComplete: null },
  execution: work.execution
    ? {
        ...work.execution,
        credentialRenewals: work.execution.credentialRenewals ?? [],
        credentialLifecycle: work.execution.credentialLifecycle
          ? { ...work.execution.credentialLifecycle, workerNotice: work.execution.credentialLifecycle.workerNotice ?? null }
          : legacyCredentialLifecycle(work.execution),
      }
    : null,
  branch: work.branch ?? null,
  previousExecutions: work.previousExecutions ?? [],
  questions: work.questions ?? [],
  inputs: work.inputs ?? { cursor: null },
  budget: work.budget ?? null,
  correction: work.correction ?? null,
  pendingRecovery: work.pendingRecovery ?? null,
});
export async function readWorks(session: Session): Promise<WorkRecord[]> {
  const index = await session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
  const result: WorkRecord[] = [];
  for (const id of index?.order ?? []) {
    const work = (await session.snapshot(works, id, BACKGROUND_CONTEXT))?.work;
    if (!work) throw new Error('WORK_INDEX_INCONSISTENT');
    result.push(normalize(work));
  }
  return result.sort((a, b) => a.queue.sequence - b.queue.sequence);
}
export async function readWork(session: Session, work_id: string): Promise<WorkRecord | undefined> {
  const work = (await session.snapshot(works, work_id, BACKGROUND_CONTEXT))?.work;
  return work ? normalize(work) : undefined;
}

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
export type { Tx as WorkTx };

export const readTicketIndex = (session: Session) => session.snapshot(ticketIndex, BACKGROUND_CONTEXT);

// Inside an open commit, for one that spans more than one Work or the Ticket index, or that creates or retires a Work. A change on one
// Work alone goes through `guardedChange`.
/** The Ticket index, as the commit will write it. */
export const ticketIndexIn = (tx: Tx) => tx.doc(ticketIndex);
/** Records a new Work; an identity already taken is never overwritten. */
export async function createWork(tx: Tx, work: WorkRecord) {
  const document = await tx.doc(works, work.work_id, null);
  if (document.work) throw new Error('WORK_IDENTITY_COLLISION');
  document.work = work;
}
export const retireWork = (tx: Tx, work_id: string) => tx.retireDoc(works, work_id);
/** Whether a change on the Work still holds, checked inside its commit; it may read other documents (the Ticket index) through `tx`. */
export type WorkPredicate = (work: WorkRecord, tx: Tx) => boolean | Promise<boolean>;
/** The default predicate: the Work exists. */
export const workExists: WorkPredicate = () => true;
/** The Execution with this id is the Work's current one: a signal of an older Execution never changes the Work. */
export const currentExecution =
  (executionId: string): WorkPredicate =>
  work =>
    work.execution?.executionId === executionId;
/** The Work is the current one of its Ticket, whatever its result: another Work of the same Ticket replaced it never. */
export const currentOfTicket: WorkPredicate = async (work, tx) => (await tx.doc(ticketIndex)).tickets[ticketKey(work.ticket)]?.current === work.work_id;
/** The Work is open and the current one of its Ticket: a Work another one of the same Ticket replaced never changes. */
export const openCurrentWork: WorkPredicate = async (work, tx) => work.result === 'open' && (await currentOfTicket(work, tx));
/**
 * The reconciliation variant of `openCurrentWork` (discovery and observation of a publication, never a request or an advance): it also
 * passes a current Work closed without merge, and a cancelled Work even after another one of its Ticket replaced it.
 */
export const reconcilableWork: WorkPredicate = async (work, tx) =>
  work.result === 'cancelled' || ((work.result === 'open' || work.result === 'closed-unmerged') && (await currentOfTicket(work, tx)));

/** Combines general and domain predicates: all must hold, checked in order until one fails. */
export const allOf =
  (...predicates: WorkPredicate[]): WorkPredicate =>
  async (work, tx) => {
    for (const predicate of predicates) if (!(await predicate(work, tx))) return false;
    return true;
  };

/**
 * Loads the Work, for change, inside a commit the caller already opened: a command that records its request in the same commit and refuses
 * with its own codes, never `'stale'`. The general predicates still apply as `predicate(work, tx)`.
 */
export async function loadWork(tx: Tx, work_id: string): Promise<WorkRecord | null> {
  return (await tx.doc(works, work_id, null)).work;
}

/**
 * Changes a Work inside an open commit that spans more than one Work: the caller already holds the commit and its own predicate; returns
 * false when the Work does not exist. A change on one Work alone goes through `guardedChange`.
 */
export async function changeWork(tx: Tx, work_id: string, change: (work: WorkRecord) => boolean | void): Promise<boolean> {
  const document = await tx.doc(works, work_id, null);
  if (!document.work) return false;
  return change(document.work) !== false;
}

/**
 * The guarded change on one Work: in one commit, loads the Work and applies `change` only when it exists and `predicate` holds; otherwise
 * returns `'stale'` and writes nothing.
 */
export async function guardedChange<T>(
  session: Session,
  work_id: string,
  predicate: WorkPredicate,
  change: (work: WorkRecord, tx: Tx) => T | Promise<T>,
): Promise<T | 'stale'> {
  return session.commit(async tx => {
    const work = await loadWork(tx, work_id);
    if (!work || !(await predicate(work, tx))) return 'stale' as const;
    return change(work, tx);
  }, BACKGROUND_CONTEXT);
}

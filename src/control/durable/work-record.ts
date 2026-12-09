import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily } from '@earendil-works/pi-durable';
import type { ForgottenWork, WorkView } from '../types.js';
import type { OwnCycle } from '../rules/dependencies.js';
import { currentWork } from '../rules/divergence-records.js';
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

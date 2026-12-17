import { blockedRequestReference } from '../../contracts/index.js';
import { blockedFailureImpediment, blockedRequestToken, unreferencedUnexpectedBlock } from '../rules/recovery.js';
import type { ExecutionView } from '../types.js';
import { guardedChange, workExists, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The block of an unexpected failure of the Factory that stopped an Execution before any worker started (a hold such as
// REVALIDATE_UNEXPECTED_FAILURE, settled after the confirmed cessation): nothing retries it by itself, and the developer decides with the
// same exits as a returned failure, the override its reference names and the Factory's Question on the Ticket.

/** Records the block with its reference and its Impediment. `since`: when the Work became blocked (an earlier block keeps its age). */
export function blockUnexpectedFailure(work: WorkRecord, execution: ExecutionView, code: string, at: string, since = at) {
  const reference = blockedRequestReference(
    blockedRequestToken({ invocationId: execution.invocationId, records: [], executionId: execution.executionId }),
    code,
  );
  // Assigned as a new object: a doc value assigned then mutated in place is not what the commit persists.
  execution.blockedRequest = { reference, code, questionId: null, records: [], at, cause: 'unexpected-failure', override: null };
  work.impediments = [
    ...work.impediments.filter(item => item.code !== 'RECOVERY_BLOCKED'),
    blockedFailureImpediment(work.work_id, reference, code, since, 'unexpected'),
  ];
  work.history.push({ at, event: 'recovery-blocked', origin: 'controller-dispatch', executionId: execution.executionId, detail: code });
}

const unreferencedOf = (work: WorkRecord) =>
  work.result === 'open'
    ? unreferencedUnexpectedBlock({
        impediments: work.impediments,
        execution: work.execution
          ? {
              state: work.execution.state,
              slotHeld: work.execution.slot.held,
              held: work.execution.held,
              blockedRequest: work.execution.blockedRequest,
              blockedStart: work.execution.blockedStart,
              recovery: work.execution.recovery,
            }
          : null,
      })
    : null;

/**
 * After each polling cycle: a Work an earlier version left blocked by an unexpected failure before any worker started, without the
 * reference of its block, gains it in one commit, and with it the exits of that block.
 */
export async function referenceUnexpectedFailureBlocks(session: Session, readWorks: () => Promise<WorkRecord[]>) {
  for (const candidate of await readWorks()) {
    if (!unreferencedOf(candidate)) continue;
    await guardedChange(session, candidate.work_id, workExists, work => {
      const code = unreferencedOf(work);
      if (!code) return;
      const at = new Date().toISOString();
      blockUnexpectedFailure(work, work.execution!, code, at, work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')?.since);
    });
  }
}

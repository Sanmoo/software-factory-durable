import { ticketKey } from '../rules/admission.js';
import { positiveResolution } from '../rules/recovery.js';
import { internalLossCodes, selfRecovery, type InternalLoss, type SelfRecoveryFacts } from '../rules/self-recovery.js';
import type { ExecutionView } from '../types.js';
import { guardedChange, ticketIndexIn, workExists, type WorkRecord } from './work-record.js';
import { consumeReservation } from './execution.js';
import { questions } from './questions.js';
import { applyRecoveryRequest } from './recovery-request.js';
import { settleReviewerCharge } from './review.js';
import { pendingReviewerReservations } from './review-recovery.js';
import type { Session } from './store.js';

// The Factory recovers by itself from its internal losses (`selfRecovery`): the loss's block is lifted, what it left undecided is settled
// as the Factory's own decision, and the Work resumes through ONE operational recovery on the ordinary path (persisted wait, one recovery
// unit at the confirmed start, the recovery budget's block when the counter is exhausted). Run in the commit that settles an interrupted
// Execution, and in a pass after each polling cycle for a loss recorded elsewhere or by an earlier version.

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
type Execution = NonNullable<WorkRecord['execution']>;
/** The Factory's own decision, recorded where an operator's command would record it. */
const factory = { kind: 'factory' } as const;

/** Whether a later complete read of Records found the Execution's lost request (its Question bound to the Execution). */
export async function blockedRequestResolved(tx: Tx, work: WorkRecord) {
  const execution = work.execution;
  const blocked = execution?.blockedRequest;
  // A failure the Execution returned or an unexpected failure before any worker started lost no request: nothing a read could resolve.
  if (!execution || !blocked || blocked.cause) return false;
  const bound: { questionId: string; executionId: string; invocationId: string }[] = [];
  for (const id of work.questions ?? []) {
    const question = (await tx.doc(questions, id, null)).question;
    if (question) bound.push({ questionId: question.questionId, executionId: question.executionId, invocationId: question.invocationId });
  }
  return positiveResolution({
    blocked,
    executionId: execution.executionId,
    invocationId: execution.invocationId,
    questions: bound,
    recovery: execution.recovery ?? [],
  });
}

/** The facts `selfRecovery` decides on, read in the commit. */
async function factsOf(tx: Tx, work: WorkRecord, running: boolean): Promise<SelfRecoveryFacts> {
  const execution = work.execution ?? null;
  const index = await ticketIndexIn(tx);
  return {
    result: work.result,
    current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id,
    cancelling: Boolean(work.cancellation),
    running,
    impediments: work.impediments,
    pendingRecovery: Boolean(work.pendingRecovery),
    resolved: await blockedRequestResolved(tx, work),
    execution: execution && {
      state: execution.state,
      slotHeld: execution.slot.held,
      end: execution.end ?? null,
      reservedRecovery: execution.charge?.state === 'reserved' && ['recovery', 'continuation', 'contact-loss'].includes(execution.charge.kind),
      blockedRequest: execution.blockedRequest,
      reviewRetryLimit: execution.reviewRetryLimit,
    },
  };
}

/** Inside a commit: lifts the Work's internal losses and resumes it, once nothing of its previous Execution can still act. */
export async function recoverInternalLosses(tx: Tx, work: WorkRecord, running: boolean, at: string): Promise<boolean> {
  const execution = work.execution ?? null;
  const decision = selfRecovery(await factsOf(tx, work, running));
  if (!decision || !execution) return false;
  const request_id = `automatic:${execution.executionId}`;
  for (const { loss, impediment } of decision.losses) await settle[loss](tx, work, execution, { request_id, impediment, at });
  const lifted = decision.losses.map(item => item.impediment);
  work.impediments = work.impediments.filter(item => !lifted.includes(item.code));
  work.history.push({ at, event: 'internal-loss-recovered', origin: 'controller-recovery', executionId: execution.executionId, detail: lifted.join(',') });
  if (decision.resume)
    applyRecoveryRequest(work, { executionId: execution.executionId, code: decision.resume, at, reason: `self-recovery:${lifted.join(',')}` });
  return true;
}

type Settle = (tx: Tx, work: WorkRecord, execution: Execution, input: { request_id: string; impediment: string; at: string }) => Promise<void> | void;
/** What each loss left undecided, settled as the operator's command for it would: never reconstructed, never accepted as verified. */
const settle: Record<InternalLoss, Settle> = {
  // Continues without the lost request. Assigned as new objects: a doc value assigned then mutated in place is not what the commit persists.
  'lost-request': (_tx, _work, execution, { request_id, at }) => {
    const blocked = execution.blockedRequest!;
    execution.blockedRequest = { ...blocked, override: { request_id, operator: factory, at, reference: blocked.reference, recoveryRequest: 'requested' } };
  },
  'reviewer-retry-limit': (_tx, _work, execution, { request_id, at }) => {
    execution.reviewRetryLimit = { decision: 'new-review-round', request_id, operator: factory, at };
  },
  // The lost end left nothing undecided: the recovery its settlement asked for, if any, resumes the Work.
  'overrun-not-excluded': () => {
    // Nothing to change on the Execution.
  },
  'start-uncertain': (_tx, work, execution, { at }) => spendUncertainStarts(work, execution, at),
  'question-lost': (tx, work, execution, { impediment, at }) => withdrawExecutionQuestions(tx, work, execution, impediment, at),
};

/** An uncertain start's reservations count as spent: the Execution's own, and those of reviewer retries an earlier version charged. */
function spendUncertainStarts(work: WorkRecord, execution: ExecutionView, at: string) {
  consumeReservation(work, execution, at);
  for (const pending of pendingReviewerReservations(execution)) {
    const reviewer = execution.review!.rounds.find(item => item.round === pending.round)!.reviewers[pending.role];
    settleReviewerCharge(work, execution.executionId, reviewer, 'consumed');
  }
}

/**
 * The open Questions the Execution recorded but its end is not bound to are withdrawn: the Builder asks again, and no answer waits for an
 * Execution that ended. A Question its end is bound to stays: the Work waits for its answer.
 */
async function withdrawExecutionQuestions(tx: Tx, work: WorkRecord, execution: Execution, code: string, at: string) {
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    if (question?.state !== 'open' || question.executionId !== execution.executionId || questionId === execution.end?.questionId) continue;
    question.state = 'withdrawn';
    work.impediments = work.impediments.filter(item => !(item.code === 'QUESTION_PENDING' && item.questionId === questionId));
    work.history.push({ at, event: 'question-withdrawn', origin: 'controller-dispatch', questionId, detail: `self-recovery:${code}` });
  }
}

/** After each polling cycle: one commit per open Work blocked by what may be an internal loss, once its activity ceased. */
export async function settleInternalLosses(session: Session, readWorks: () => Promise<WorkRecord[]>, running: (work_id: string) => boolean) {
  for (const candidate of await readWorks()) {
    if (candidate.result !== 'open' || running(candidate.work_id) || !candidate.impediments.some(item => internalLossCodes.includes(item.code))) continue;
    await guardedChange(session, candidate.work_id, workExists, (work, tx) => recoverInternalLosses(tx, work, running(work.work_id), new Date().toISOString()));
  }
}

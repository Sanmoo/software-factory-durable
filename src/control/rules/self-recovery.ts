// Pure rule: the stops of a Work that are internal losses of the Factory (a lost Builder request, a reviewer past its retries, an end or a
// start of an Execution made uncertain by a restart, a Builder's Question lost or not recorded) ask no one's judgement: the way out is
// always to try again, so the Factory lifts them by itself, in one operational recovery, once nothing of the previous Execution can still
// act. No I/O, clock or randomness.
import { isHarnessWait, reviewerRetryLimitCode } from './recovery.js';
import type { BlockedRequestView } from '../types.js';

export type SelfRecoveryFacts = {
  result: string;
  current: boolean;
  /** The Work has a cancellation (stopping or ceased). */
  cancelling: boolean;
  /** Live own activity of the Work in this controller process. */
  running: boolean;
  impediments: readonly { code: string }[];
  pendingRecovery: boolean;
  /** A later complete read of Records found the lost request (its Question was recorded). */
  resolved: boolean;
  execution: {
    state: string;
    slotHeld: boolean;
    /** `questionId`: the recorded Question of the Execution its end waits for. */
    end: { outcome: string; code: string | null; cessation: string; questionId?: string | null | undefined } | null;
    /** The Execution's own reservation is the pending recovery or continuation, still reserved. */
    reservedRecovery: boolean;
    blockedRequest: { code: string; cause?: BlockedRequestView['cause']; override: unknown } | null | undefined;
    reviewRetryLimit: unknown;
  } | null;
};

export type InternalLoss = 'lost-request' | 'reviewer-retry-limit' | 'overrun-not-excluded' | 'start-uncertain' | 'question-lost';
export const lostQuestionCodes: readonly string[] = [
  'QUESTION_CONTENT_LOST',
  'QUESTION_NOT_RECORDED',
  'QUESTION_ID_CONFLICT',
  'QUESTION_RECORDED_EXECUTION_UNCERTAIN',
];
/** Every Impediment an internal loss may leave (a `RECOVERY_BLOCKED` only by a lost request or a reviewer past its retries). */
export const internalLossCodes: readonly string[] = ['RECOVERY_BLOCKED', 'TIMEOUT_OVERRUN_NOT_EXCLUDED', 'RECOVERY_START_UNCERTAIN', ...lostQuestionCodes];
export type SelfRecovery = { losses: { loss: InternalLoss; impediment: string }[]; resume: string | null };

/**
 * The internal losses of the Work lifted now, and the code of the one recovery that resumes it (null when its end already asked for one,
 * or resumes another way). Null while nothing is lifted: no loss, or the previous Execution may still be active.
 */
export function selfRecovery(facts: SelfRecoveryFacts): SelfRecovery | null {
  if (!ceased(facts)) return null;
  const losses = lossesOf(facts);
  return losses.length ? { losses, resume: resumeOf(facts, losses) } : null;
}

const has = (facts: SelfRecoveryFacts, code: string) => facts.impediments.some(item => item.code === code);
type ExecutionFacts = NonNullable<SelfRecoveryFacts['execution']>;

const open = (facts: SelfRecoveryFacts) => facts.result === 'open' && facts.current && !facts.cancelling;
/** The Execution released its Slot: it never started, or its end was recorded with confirmed cessation. */
const settled = (execution: ExecutionFacts) =>
  !execution.slotHeld && (execution.state === 'released' || (execution.state === 'ended' && execution.end?.cessation === 'confirmed'));
const ceased = (facts: SelfRecoveryFacts) =>
  open(facts) && !facts.running && !has(facts, 'RECOVERY_CESSATION_UNCONFIRMED') && facts.execution !== null && settled(facts.execution);

/** The lost Builder request that ended the Execution: not a failure it returned, not overridden, not found by a later read of Records. */
const lostRequest = (facts: SelfRecoveryFacts, code: string | null) => {
  const request = facts.execution!.blockedRequest;
  return Boolean(request && !request.cause && !request.override && !facts.resolved && code === request.code);
};
function blockingLoss(facts: SelfRecoveryFacts): InternalLoss | null {
  const { end, blockedRequest, reviewRetryLimit } = facts.execution!;
  if (!has(facts, 'RECOVERY_BLOCKED') || end?.outcome !== 'failure') return null;
  if (lostRequest(facts, end.code)) return 'lost-request';
  return !blockedRequest && !reviewRetryLimit && end.code === reviewerRetryLimitCode ? 'reviewer-retry-limit' : null;
}

function lossesOf(facts: SelfRecoveryFacts): SelfRecovery['losses'] {
  const blocking = blockingLoss(facts);
  return [
    ...(blocking ? [{ loss: blocking, impediment: 'RECOVERY_BLOCKED' }] : []),
    ...(has(facts, 'TIMEOUT_OVERRUN_NOT_EXCLUDED') ? [{ loss: 'overrun-not-excluded' as const, impediment: 'TIMEOUT_OVERRUN_NOT_EXCLUDED' }] : []),
    ...(has(facts, 'RECOVERY_START_UNCERTAIN') ? [{ loss: 'start-uncertain' as const, impediment: 'RECOVERY_START_UNCERTAIN' }] : []),
    ...lostQuestionCodes.filter(code => has(facts, code)).map(code => ({ loss: 'question-lost' as const, impediment: code })),
  ];
}

/**
 * A failure resumes in a recovery (a Harness wait, of the quota or the rate, waits instead), and so does a Question lost at the end; an end bound to
 * a recorded Question waits for its answer.
 */
function resumedEnd(end: NonNullable<ExecutionFacts['end']>): string | null {
  if (end.outcome === 'failure') return isHarnessWait(end.code) ? null : (end.code ?? 'CONTROLLER_CRASH');
  return end.outcome === 'question' && !end.questionId ? end.code : null;
}

/** The end resumes in one recovery unless one is pending already or another block of the recovery stays. */
function resumeOf(facts: SelfRecoveryFacts, losses: SelfRecovery['losses']): string | null {
  const { end, reservedRecovery } = facts.execution!;
  // The uncertain start's reservation counts as spent: the recovery it held is no longer pending.
  const pending = facts.pendingRecovery && !(reservedRecovery && losses.some(item => item.loss === 'start-uncertain'));
  const blocked = has(facts, 'RECOVERY_BLOCKED') && !losses.some(item => item.impediment === 'RECOVERY_BLOCKED');
  return end && !blocked && !pending ? resumedEnd(end) : null;
}

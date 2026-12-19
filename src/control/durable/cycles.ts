import { impediment } from '../rules/impediment-owner.js';
import { environmentNotEvaluated } from '../rules/environment.js';
import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  AccessDependencies,
  ConfiguredRepository,
  ControlInput,
  ControlReceipt,
  CycleEvent,
  ExecutionView,
  ForgottenWork,
  Impediment,
  WorkView,
} from '../types.js';
import type { IssueTracker, TicketRef } from '../../issue-tracker/index.js';
import { ticketKey } from '../rules/admission.js';
import { initialBudget } from '../rules/budget.js';
import {
  authorizationChange,
  authorizationFacts,
  cancelDecision,
  closureWithdrawal,
  ticketWithdrawnRequest,
  cycleImpediments,
  hasImpediment,
  newCycleDecision,
  occupying,
  reopenDecision,
  reopenResume,
  resumeDecision,
  retiredResumeRequired,
  settleCancellation,
} from '../rules/cycles.js';
import { definitionRemovalChange, definitionRemovalImpeded, type ServedByDefinition } from '../rules/definition-removal.js';
import { decideMerge, mergeExpectation, ownPullRequestOf } from '../rules/delivery.js';
import { contactLostCode, noProgressCode } from '../rules/boot-rotation.js';
import {
  newReviewRoundDecision,
  overrideBlockedRecoveryDecision,
  retriesEnvironmentBase,
  retryBlockedStartDecision,
  isReviewerStop,
  reviewerRetryLimitCode,
  reviewIncompleteCode,
  reviewIncompleteRefused,
} from '../rules/recovery.js';
import { newClaim, recordTicketPresentation } from './admission.js';
import {
  allOf,
  createWork,
  currentOfTicket,
  guardedChange,
  readTicketIndex,
  readWork,
  ticketIndexIn,
  workExists,
  loadWork,
  type WorkRecord,
} from './work-record.js';
import { requestIn } from './documents.js';
import type { TicketAccessOf } from './ticket-access.js';
import { questions, withdrawFactoryQuestion } from './questions.js';
import { desireJiraLink } from './jira-links.js';
import { createLabelExitDesk, intendLabelExit } from './label-exit.js';
import { applyRecoveryRequest } from './recovery-request.js';
import { blockedRequestResolved } from './self-recovery.js';
import { readOriginTip } from './origin-read.js';
import { ownMergeTarget, readOwnMergeOf } from './own-merge.js';
import type { Session } from './store.js';

// Ticket 25 durable commits and the cycle desk (spec §3.4 "Aceitar comando", "Interromper/cancelar", "Confirmar efeito"; §4.1; §11.3; §12.3).
// Remote reads/effects happen OUTSIDE the commits; every commit re-checks the Work, its cycle and the occurrence it records.

type CycleInput = Extract<ControlInput, { operation: 'cancel' | 'resume' | 'reopen' | 'new' }>;
type Receipt = Extract<ControlReceipt, { operation: 'cancel' | 'resume' | 'reopen' | 'new' }>;
type Index = {
  tickets: Record<string, { current: string; previous: string[] }>;
  memory?: Record<string, { cycles: { work_id: string; cycle: number; result: WorkView['result']; mergeConfirmed: boolean }[] }>;
  forgotten?: Record<string, ForgottenWork>;
};
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const history = (
  work: WorkRecord,
  event: CycleEvent,
  origin: 'controller-cycles' | 'controller-dispatch' | 'local-cli' | 'jira-comment',
  detail: string,
  at = new Date().toISOString(),
) => work.history.push({ at, event, origin, detail: detail.slice(0, 512) });
const addImpediment = (work: WorkRecord, impediment: Impediment) => {
  if (!hasImpediment(work, impediment.code)) work.impediments.push(impediment);
};
/** A Work whose cycle has not ended: the label still decides it, even with its own PR closed without merge. */
const inCycle = (work: WorkRecord) => work.result === 'open' || work.result === 'closed-unmerged';
const removeImpediments = (work: WorkRecord, codes: string[]) => {
  work.impediments = work.impediments.filter(item => !codes.includes(item.code));
};
/** The Ticket's explicit minimal memory (spec §12.4) follows the cycle's result in the same commit. */
export function rememberResult(index: Index, work: WorkRecord) {
  const key = ticketKey(work.ticket);
  const cycles = index.memory?.[key]?.cycles ?? [];
  const entry = { work_id: work.work_id, cycle: work.cycle, result: work.result, mergeConfirmed: work.result === 'delivered' && Boolean(work.delivery?.merge) };
  index.memory = {
    ...(index.memory ?? {}),
    [key]: {
      cycles: cycles.some(item => item.work_id === work.work_id) ? cycles.map(item => (item.work_id === work.work_id ? entry : item)) : [...cycles, entry],
    },
  };
}

/** Deduplicated "Aceitar comando": same identity + content returns the recorded receipt; same identity + other content is a conflict. */
async function command(
  session: Session,
  input: CycleInput,
  decide: (tx: Parameters<Parameters<Session['commit']>[0]>[0]) => Promise<Receipt>,
): Promise<Receipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const request = await requestIn(tx, input.request_id);
    if (request.input) {
      if (JSON.stringify(request.input) !== JSON.stringify(input)) return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
      return copy(request.receipt) as Receipt;
    }
    const receipt = await decide(tx);
    request.input = input;
    request.receipt = receipt;
    return copy(receipt);
  }, BACKGROUND_CONTEXT);
}
const receiptOf = (
  input: Pick<CycleInput, 'request_id' | 'operation'>,
  work_id: string | null,
  outcome: Receipt['outcome'],
  reason: string | null,
  created: string | null = null,
): Receipt => ({ kind: 'durable', request_id: input.request_id, operation: input.operation, work_id, outcome, reason, created });

/**
 * Who cancels: the local operator, the accepted answer of a Question Control asked, `/factory cancel` on the Work's origin Jira Card, or
 * the Ticket itself, read closed or without the admission label in a row.
 */
export type CancelBy =
  | { kind: 'local-cli' }
  | { kind: 'question'; questionId: string }
  | { kind: 'jira-comment'; accountId: string; commentId: string }
  | { kind: 'ticket'; codes: string[] };
/** The history origin of a cancellation's records. */
const originOf = (by: CancelBy) => (by.kind === 'question' ? 'controller-dispatch' : by.kind === 'ticket' ? 'controller-cycles' : by.kind);

/**
 * `cancel <work>` (spec §3.4 "Interromper/cancelar", §12.3): in ONE commit the prohibition (result `cancelled`, impediment, queue work dropped,
 * Ticket memory) and the stop intent are durable BEFORE anything is interrupted. The caller then withdraws credentials and requests the stop;
 * the Slot is released only by the confirmed cessation. Branch, PR, artifacts and GitHub are never touched.
 */
export async function acceptCancel(
  session: Session,
  input: CycleInput & { operation: 'cancel' },
  /** Final review, should-fix 13: the Work is ended by the accepted answer of a Question Control asked (the branch is gone from `origin`), not by a local command. */
  by?: { questionId: string },
) {
  return command(session, input, tx => cancelIn(tx, input, by ? { kind: 'question', questionId: by.questionId } : { kind: 'local-cli' }));
}

/**
 * The cancellation itself, inside the caller's commit (which records the request identity and receipt). Jira ticket 07: `/factory cancel`
 * on a Jira Card uses this same transition; only the origin recorded in history and the review-retry decision differ.
 */
export async function cancelIn(
  tx: Parameters<Parameters<Session['commit']>[0]>[0],
  input: { request_id: string; operation: 'cancel'; work_id: string },
  by: CancelBy,
) {
  const index = await ticketIndexIn(tx);
  const work = await loadWork(tx, input.work_id);
  const decision = cancelDecision(work, work ? index.tickets[ticketKey(work.ticket)]?.current === work.work_id : false);
  if (decision.kind === 'refuse') return receiptOf(input, input.work_id, 'not-applied', decision.code);
  if (decision.kind === 'already') return receiptOf(input, input.work_id, 'already-satisfied', 'ALREADY_CANCELLED');
  const at = new Date().toISOString();
  const active = work!.execution && occupying(work!.execution) ? work!.execution.executionId : null;
  work!.result = 'cancelled';
  work!.cancellation = {
    request_id: input.request_id,
    requestedAt: at,
    state: 'stopping',
    ceasedAt: null,
    executionId: active,
    nextStep:
      'Cancellation recorded: credentials are withdrawn and the stop requested; the Slot is released only after the confirmed cessation. Nothing on GitHub is undone.',
  };
  const who = cancellerOf(by);
  addImpediment(
    work!,
    impediment({
      code: cycleImpediments.cancelled,
      scope: 'work',
      since: at,
      nextStep:
        `${who}: no new action, publication or renewal. ` +
        (work!.ticket.tracker === 'jira'
          ? 'Putting the entry label back on the Card, once the Software Factory took it off, starts another cycle.'
          : 'Putting the admission label back on the issue, once the Software Factory took it off, or `factory new <owner/repo#number>` starts ' +
            'another cycle once cessation is confirmed.'),
    }),
  );
  if (by.kind === 'question')
    work!.history.push({
      at,
      event: 'cancel-requested',
      origin: 'controller-dispatch',
      detail: `${input.request_id}:answer of Question ${by.questionId}`.slice(0, 512),
    });
  else history(work!, 'cancel-requested', originOf(by), `${input.request_id}${active ? `:active:${active}` : ''}`, at);
  await withdrawQuestions(tx, work!, by, `cancelled:${input.request_id}`, at);
  decideReviewRetryLimitByCancel(work!, input.request_id, by, at);
  if (settleCancellation(work!, at)) history(work!, 'cancellation-ceased', 'controller-cycles', 'no own activity was running', at);
  intendLabelExit(work!, at);
  rememberResult(index, work!);
  return receiptOf(input, work!.work_id, 'accepted', null);
}

/**
 * A cancelled Work can no longer be answered: its open Questions are withdrawn in the cancellation's commit, so they stop protecting its
 * environment, details and `forget`. A publication still under way stays an unsettled effect until it settles.
 */
async function withdrawQuestions(tx: Parameters<Parameters<Session['commit']>[0]>[0], work: WorkRecord, by: CancelBy, detail: string, at: string) {
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    if (question?.state !== 'open') continue;
    question.state = 'withdrawn';
    work.impediments = work.impediments.filter(item => !(item.code === 'QUESTION_PENDING' && item.questionId === questionId));
    work.history.push({ at, event: 'question-withdrawn', origin: originOf(by), questionId, detail });
  }
}

/** Who the cancellation's impediment names. */
function cancellerOf(by: CancelBy) {
  if (by.kind === 'question') return `Ended by the accepted answer to Question ${by.questionId}`;
  if (by.kind === 'jira-comment') return `Cancelled by comment ${by.commentId} of Jira account ${by.accountId} on the origin Card`;
  if (by.kind === 'ticket')
    return `Cancelled because consecutive complete reads found the Ticket closed, with sub-issues or without its label (${by.codes.join(', ')})`;
  return 'Cancelled by the operator';
}

/** A cancel of a Work stopped in its review round (REVIEWER_RETRY_LIMIT, or a refused reviewer credential) IS the operator's decision on it (the other one is a new review round). */
function decideReviewRetryLimitByCancel(work: WorkRecord, request_id: string, by: CancelBy, at: string) {
  const execution = work.execution;
  // The Ticket read is no one's decision on the review limit: the cancellation records the reads instead.
  if (by.kind === 'ticket' || !execution || execution.reviewRetryLimit || !isReviewerStop(execution.end ? execution.end.code : execution.held?.code)) return;
  const jira = by.kind === 'jira-comment';
  execution.reviewRetryLimit = {
    decision: 'cancel',
    request_id,
    operator: jira ? { kind: 'jira', accountId: by.accountId } : { kind: 'local-administrator' },
    at,
  };
  work.history.push({
    at,
    event: 'review-retry-limit-decided',
    origin: jira ? 'jira-comment' : 'local-cli',
    executionId: execution.executionId,
    detail: `${request_id}:cancel`,
  });
}

/** The boot-count block a resume answers, when the Work carries one. */
const bootBlockOf = (work: WorkRecord | null | undefined) =>
  work ? ([noProgressCode, contactLostCode] as const).find(code => hasImpediment(work, code)) : undefined;

/** `resume <work>`: removes ONLY the suspension code it answers; never touches any other impediment. */
export async function acceptResume(
  session: Session,
  input: CycleInput & { operation: 'resume' },
  facts: { running(work_id: string): boolean } = { running: () => false },
) {
  if ('override_blocked_recovery' in input) return acceptBlockedRecoveryOverride(session, input, facts);
  if ('new_review_round' in input) return acceptNewReviewRound(session, input, facts);
  if ('retry_blocked_start' in input) return acceptBlockedStartRetry(session, input, facts);
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const decision = resumeDecision(work, work ? index.tickets[ticketKey(work.ticket)]?.current === work.work_id : false);
    // The operator exit of the blocks that count boots: the block is lifted, the sequence of boots is counted from zero and the Work
    // returns through the queue as ONE operational recovery (kept if one is already pending).
    const bootBlock = bootBlockOf(work);
    if (
      work &&
      work.result === 'open' &&
      index.tickets[ticketKey(work.ticket)]?.current === work.work_id &&
      bootBlock &&
      !(work.execution && occupying(work.execution))
    ) {
      const at = new Date().toISOString();
      removeImpediments(work, [bootBlock]);
      work.bootLedger = [];
      applyRecoveryRequest(work, { executionId: work.execution?.executionId ?? null, code: bootBlock, at, reason: `operator-resume:${bootBlock}` });
      await withdrawFactoryQuestion(tx, work, { stop: bootBlock }, 'local-cli', at);
      history(work, 'resume-accepted', 'local-cli', `${input.request_id}:${bootBlock}`, at);
      return receiptOf(input, work.work_id, 'accepted', null);
    }
    return decision.kind === 'refuse'
      ? receiptOf(input, input.work_id, 'not-applied', decision.code)
      : receiptOf(input, input.work_id, 'already-satisfied', decision.code);
  });
}

/** The hold that released a never started Execution, with the cessation the settlement that released it confirmed. */
const holdThatReleased = (execution: ExecutionView) =>
  execution.state === 'released' && execution.held
    ? { code: execution.held.code, cessation: execution.recovery?.at(-1)?.cessation.result ?? 'unconfirmed' }
    : null;

/** The Execution was charged to the pending recovery or continuation and released it without consumption, so that request stays pending. */
const keptOwnRecovery = (execution: ExecutionView) =>
  execution.charge?.state === 'released' &&
  (execution.charge.kind === 'recovery' || execution.charge.kind === 'continuation' || execution.charge.kind === 'contact-loss');
/** What the override decides on about the Execution behind the block. */
const blockedExecutionFacts = (execution: ExecutionView | null) =>
  execution && {
    state: execution.state,
    slotHeld: execution.slot.held,
    end: execution.end ?? null,
    blockedRequest: execution.blockedRequest,
    released: holdThatReleased(execution),
    ownRecoveryKept: keptOwnRecovery(execution),
  };

/**
 * Ticket 41: `resume <work> --override-blocked-recovery <reference>` — ONE commit (deduplicated by request identity) revalidates the block
 * against the durable facts (exact reference, confirmed cessation, no activity/Slot, no Question bound by a later complete read), records the
 * operator's decision on the blocked request with history, lifts ONLY that `RECOVERY_BLOCKED` and opens ONE operational recovery through
 * ticket 26's ordinary path (persisted wait; one `recoveries` unit at the confirmed start; exhaustion is the usual impediment). Nothing of the
 * lost request is reconstructed and nothing is launched here: the Work re-enters its queue position and the dispatcher revalidates everything.
 */
async function acceptBlockedRecoveryOverride(
  session: Session,
  input: Extract<CycleInput, { override_blocked_recovery: string }>,
  facts: { running(work_id: string): boolean },
) {
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const execution = work?.execution ?? null;
    const decision = overrideBlockedRecoveryDecision({
      work: work ? { result: work.result, current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id, impediments: work.impediments } : null,
      execution: blockedExecutionFacts(execution),
      reference: input.override_blocked_recovery,
      running: facts.running(input.work_id),
      cancelling: Boolean(work?.cancellation),
      pendingRecovery: Boolean(work?.pendingRecovery),
      // A returned failure (finding A9) lost no request: there is nothing a later read of Records could resolve.
      resolved: work ? await blockedRequestResolved(tx, work) : false,
    });
    if (decision.kind === 'refuse') return receiptOf(input, input.work_id, 'not-applied', decision.code);
    if (decision.kind === 'already') return receiptOf(input, input.work_id, 'already-satisfied', decision.code);
    const at = new Date().toISOString();
    removeImpediments(work!, ['RECOVERY_BLOCKED']);
    await withdrawFactoryQuestion(tx, work!, { stop: 'RECOVERY_BLOCKED' }, 'local-cli', at);
    work!.history.push({
      at,
      event: 'blocked-recovery-overridden',
      origin: 'local-cli',
      executionId: execution!.executionId,
      detail: `${input.request_id}:${input.override_blocked_recovery}`.slice(0, 512),
    });
    // No recovery was pending (revalidated above) but the blocked Execution's own, which this keeps: never a second request.
    const opened = applyRecoveryRequest(work!, {
      executionId: execution!.executionId,
      code: decision.code,
      at,
      reason: `operator-override:${input.override_blocked_recovery}`,
    });
    // Assigned as a new object: a doc value assigned then mutated in place is not what the commit persists.
    execution!.blockedRequest = {
      ...execution!.blockedRequest!,
      override: {
        request_id: input.request_id,
        operator: { kind: 'local-administrator' },
        at,
        reference: input.override_blocked_recovery,
        recoveryRequest: opened,
      },
    };
    return receiptOf(input, work!.work_id, 'accepted', null);
  });
}

/**
 * `resume <work> --new-review-round` — ONE commit (deduplicated by request identity) revalidates that the Work is blocked by
 * REVIEWER_RETRY_LIMIT, or by a review that ended REVIEW_INCOMPLETE with nothing published, after confirmed cessation (no activity, no Slot,
 * no pending recovery), records the operator's decision with history, lifts a `RECOVERY_BLOCKED` and opens ONE operational recovery through
 * the ordinary path (persisted wait; one `recoveries` unit at the confirmed start). The not-publishable block stays until that recovery's
 * admission lifts it. Nothing is launched here; the recovery's Builder hands off again for a new round.
 */
/** What the new review round answers: REVIEW_INCOMPLETE when the current Execution published nothing for it, with an own pull request or not. */
const newReviewRoundCode = (work: WorkRecord | null | undefined) => {
  if (reviewIncompleteRefused(work?.publication, work?.execution?.executionId)) return reviewIncompleteCode;
  const code = work?.execution?.end?.code;
  return code && isReviewerStop(code) ? code : reviewerRetryLimitCode;
};
async function acceptNewReviewRound(session: Session, input: Extract<CycleInput, { new_review_round: true }>, facts: { running(work_id: string): boolean }) {
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const execution = work?.execution ?? null;
    const code = newReviewRoundCode(work);
    const decision = newReviewRoundDecision({
      work: work ? { result: work.result, current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id, impediments: work.impediments } : null,
      execution: execution
        ? {
            state: execution.state,
            slotHeld: execution.slot.held,
            held: execution.held ?? null,
            end: execution.end ?? null,
            reviewRetryLimit: execution.reviewRetryLimit ?? null,
          }
        : null,
      running: facts.running(input.work_id),
      cancelling: Boolean(work?.cancellation),
      pendingRecovery: Boolean(work?.pendingRecovery),
      reviewIncomplete: code === reviewIncompleteCode,
    });
    if (decision.kind === 'refuse') return receiptOf(input, input.work_id, 'not-applied', decision.code);
    if (decision.kind === 'already') return receiptOf(input, input.work_id, 'already-satisfied', decision.code);
    const at = new Date().toISOString();
    removeImpediments(work!, ['RECOVERY_BLOCKED']);
    // Assigned as a new object: a doc value assigned then mutated in place is not what the commit persists.
    execution!.reviewRetryLimit = { decision: 'new-review-round', request_id: input.request_id, operator: { kind: 'local-administrator' }, at };
    work!.history.push({
      at,
      event: 'review-retry-limit-decided',
      origin: 'local-cli',
      executionId: execution!.executionId,
      detail: `${input.request_id}:new-review-round`,
    });
    applyRecoveryRequest(work!, {
      executionId: execution!.executionId,
      code,
      at,
      reason: 'operator-new-review-round',
    });
    // After a review that ended incomplete, the Question about nothing publishable is decided by this command.
    await withdrawFactoryQuestion(tx, work!, { stop: 'PUBLICATION_NOT_PUBLISHABLE' }, 'local-cli', at);
    return receiptOf(input, work!.work_id, 'accepted', null);
  });
}

/** Ticket 50: the artifact seed (`factory/<kind>/<version>`) named by a seed-conflict detail (`<seed>/<file>`), if any. */
const seedOfDetail = (detail: string | null) => {
  const parts = (detail ?? '').split('/');
  return parts.length >= 3 && parts[0] === 'factory' ? [parts.slice(0, 3).join('/')] : [];
};

/**
 * `resume <work> --retry-blocked-start <code> [--remedy <name>]` — the GENERIC operator exit of a recovery blocked by a refused
 * boot/preparation. ONE commit (deduplicated by request identity) revalidates the
 * block against the durable facts (exact code, the refused Execution released after confirmed cessation, nothing started, no Slot/activity),
 * records the operator's decision on that Execution with history, lifts ONLY that `RECOVERY_BLOCKED` and requests ONE operational recovery
 * through the ordinary path (persisted wait; one `recoveries` unit at the confirmed start; an already pending one is kept, never a
 * second). A remedy is recorded for the NEXT preparation/boot only. Nothing is launched here.
 */
async function acceptBlockedStartRetry(
  session: Session,
  input: Extract<CycleInput, { retry_blocked_start: string }>,
  facts: { running(work_id: string): boolean },
) {
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const execution = work?.execution ?? null;
    const remedy = input.remedy ?? null;
    const refusal = execution?.blockedStart;
    const decision = retryBlockedStartDecision({
      work: work ? { result: work.result, current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id, impediments: work.impediments } : null,
      execution: execution
        ? {
            state: execution.state,
            started: Boolean(execution.start),
            slotHeld: execution.slot.held,
            blockedStart: refusal ? { code: refusal.code, cessation: refusal.cessation, retry: refusal.retry } : undefined,
          }
        : null,
      code: input.retry_blocked_start,
      remedy,
      running: facts.running(input.work_id),
      cancelling: Boolean(work?.cancellation),
    });
    if (decision.kind === 'refuse') return receiptOf(input, input.work_id, 'not-applied', decision.code);
    if (decision.kind === 'already') return receiptOf(input, input.work_id, 'already-satisfied', decision.code);
    const seeds = remedy === 'recreate-artifact-seed' ? seedOfDetail(refusal!.detail) : [];
    if (remedy === 'recreate-artifact-seed' && !seeds.length) return receiptOf(input, input.work_id, 'not-applied', 'SEED_NOT_IDENTIFIED');
    const at = new Date().toISOString();
    removeImpediments(work!, ['RECOVERY_BLOCKED']);
    work!.history.push({
      at,
      event: 'blocked-start-retried',
      origin: 'local-cli',
      executionId: execution!.executionId,
      detail: `${input.request_id}:${decision.code}${remedy ? `:${remedy}${remedy === 'recreate-artifact-seed' ? `:${seeds.join(',')}` : ''}` : ''}`.slice(
        0,
        512,
      ),
    });
    const opened = applyRecoveryRequest(work!, { executionId: execution!.executionId, code: decision.code, at, reason: `operator-retry:${decision.code}` });
    work!.startRemedy = remedy ? { remedy, request_id: input.request_id, executionId: execution!.executionId, at, seeds } : null;
    // Ticket 44: retrying a failed/interrupted environment base preparation lets the NEXT preparation set it aside and prepare it again.
    work!.environmentRetry = retriesEnvironmentBase(decision.code) ? { request_id: input.request_id, executionId: execution!.executionId, at } : null;
    // Assigned as a new object: a doc value assigned then mutated in place is not what the commit persists.
    execution!.blockedStart = {
      ...refusal!,
      retry: { request_id: input.request_id, operator: { kind: 'local-administrator' }, at, code: decision.code, remedy, recoveryRequest: opened },
    };
    return receiptOf(input, work!.work_id, 'accepted', null);
  });
}

/** `reopen <work>`: the reopen effect is INTENDED here; the cycle desk observes, sends at most once and confirms (an ACK is not the effect). */
export async function acceptReopen(session: Session, input: CycleInput & { operation: 'reopen' }) {
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const decision = reopenDecision(
      work,
      work ? index.tickets[ticketKey(work.ticket)]?.current === work.work_id : false,
      work ? ownPullRequestOf(work) !== null : false,
    );
    if (decision.kind === 'refuse') return receiptOf(input, input.work_id, 'not-applied', decision.code);
    if (decision.kind === 'already') return receiptOf(input, input.work_id, 'already-satisfied', decision.code);
    const at = new Date().toISOString();
    const effectId = randomUUID();
    work!.closure!.reopen = {
      effectId,
      request_id: input.request_id,
      intendedAt: at,
      state: 'intended',
      sendingAt: null,
      attempt: null,
      observation: null,
      settledAt: null,
    };
    work!.closure!.nextStep =
      'Reopen intended: the own pull request is observed and reopened at most once; confirming it resumes the Work, with nothing else granted.';
    history(work!, 'reopen-intended', 'local-cli', `${input.request_id}:${effectId}`, at);
    return receiptOf(input, work!.work_id, 'accepted', null);
  });
}

/**
 * `new <owner/repo#number>` (spec §4.1): a NEW Work for the Ticket with predecessor, cycle + 1, its own budget, branch and environment, in the
 * same commit as the index (current/previous) and the Ticket memory, only when a fresh Ticket read at acceptance shows it authorized; it
 * waits for its first dependency evaluation; nothing of the predecessor (PR, branch, environment) is adopted, closed or removed.
 */
export async function acceptNewCycle(
  session: Session,
  input: CycleInput & { operation: 'new' },
  deps: { configured(repository: string): ConfiguredRepository | undefined; tracker: Pick<IssueTracker, 'readTicket'> },
) {
  // Supervisor decision: a FRESH complete read of the Ticket when the command is accepted (outside the commit); a replay of the same
  // request returns its recorded receipt whatever this read says.
  const sameTicket = (ticket: TicketRef) =>
    ticket.tracker === 'github' && ticket.repository.toLowerCase() === input.ticket.repository.toLowerCase() && ticket.number === input.ticket.number;
  // The Ticket's CURRENT cycle (as the commit finds it). Ticket 31: a forgotten current cycle is known by its minimal memory only.
  const snapshot = await readTicketIndex(session);
  let current = await currentCycleOf(session, snapshot, sameTicket);
  if (current && (current.result === 'open' || current.result === 'closed-unmerged')) current = null;
  let authorization: ReturnType<typeof authorizationFacts> = { kind: 'unknown', code: 'TICKET_NOT_READ' };
  // The new cycle's authorization basis is the FRESH read (the label it matched, as the Ticket carries it), never one copied or invented.
  let freshLabel: { id: number; name: string } | null = null;
  if (current && current.ticket.tracker === 'github') {
    const ticket = current.ticket;
    const facts = await deps.tracker.readTicket(ticket).catch(() => ({ kind: 'unavailable' as const, code: 'TICKET_READ_FAILED', nextStep: '' }));
    authorization = authorizationFacts({ label: deps.configured(current.repository.repository)?.label, ticket, facts });
    freshLabel = authorization.kind === 'authorized' ? authorization.label : null;
  }
  const observedAt = new Date().toISOString();
  const limits = deps.configured;
  return command(session, input, async tx => {
    const index = await ticketIndexIn(tx);
    let predecessor: WorkRecord | null = null;
    let key: string | null = null;
    let forgotten: ForgottenWork | null = null;
    for (const [entryKey, entry] of Object.entries(index.tickets)) {
      // Ticket 31: a forgotten current cycle has no Work record; its minimal memory stands for it (ended, ceased, no own PR left open).
      const memory = index.forgotten?.[entry.current];
      if (memory) {
        if (sameTicket(memory.ticket)) {
          forgotten = memory;
          predecessor = predecessorOf(memory);
          key = entryKey;
          break;
        }
        continue;
      }
      const work = await loadWork(tx, entry.current);
      if (work && sameTicket(work.ticket)) {
        predecessor = work;
        key = entryKey;
        break;
      }
    }
    const decision = newCycleDecision(predecessor, {
      keepPredecessorPullRequest: input.keepPredecessorPullRequest,
      ownPullRequest: predecessor ? ownPullRequestOf(predecessor) !== null : false,
      // The read must be of THIS predecessor's Ticket (it may have changed between the read and the commit).
      authorization: predecessor && current?.work_id === predecessor.work_id ? authorization : { kind: 'unknown', code: 'TICKET_NOT_READ' },
    });
    if (decision.kind === 'refuse') return receiptOf(input, predecessor?.work_id ?? null, 'not-applied', decision.code);
    const configured = limits(predecessor!.repository.repository);
    if (!configured) return receiptOf(input, predecessor!.work_id, 'not-applied', 'REPOSITORY_NOT_CONFIGURED');
    if (forgotten && !freshLabel) return receiptOf(input, predecessor!.work_id, 'not-applied', 'AUTHORIZATION_READ_UNAVAILABLE');
    const at = new Date().toISOString();
    const work_id = randomUUID();
    const sequence = index.admissionSequence + 1;
    const previous = predecessor!;
    const created: WorkRecord = {
      work_id,
      cycle: previous.cycle + 1,
      predecessor: previous.work_id,
      ticket: copy(previous.ticket),
      repository: copy(previous.repository),
      result: 'open',
      authorization: {
        ...copy(previous.authorization),
        state: 'authorized',
        observedAt,
        tracking: 'New cycle requested explicitly; authorization confirmed by a fresh complete Ticket read at acceptance and tracked by every later read.',
        lastObservedAt: observedAt,
        withdrawal: null,
        // A fresh read observed the label that admits this cycle: that is the basis its reads follow, never the predecessor's label.
        ...(freshLabel
          ? {
              source: 'github-rest' as const,
              basis: { repositoryConfigured: true as const, issueState: 'open' as const, label: { ...freshLabel } },
              ...(forgotten
                ? {
                    publication: {
                      observedAt,
                      completeness: 'complete' as const,
                      associatedPullRequests: 0 as const,
                      limitations: [`Predecessor ${forgotten.work_id} was forgotten (history deleted); only its minimal memory remained.`],
                    },
                  }
                : {}),
            }
          : {}),
      } as WorkRecord['authorization'],
      queue: { category: 'normal', sequence, pending: true },
      impediments: [
        impediment({
          code: 'DEPENDENCIES_NOT_EVALUATED',
          scope: 'work',
          since: at,
          nextStep: 'Native blocked_by evaluation must complete before any dispatch; the next polling round evaluates it.',
        }),
        // Ticket 44: a new cycle is a new Work: it pins the declaration at the base tip read by the next polling round, never the predecessor's.
        environmentNotEvaluated(at).impediment,
      ],
      environment: environmentNotEvaluated(at).environment,
      dependencies: { latest: null, lastComplete: null },
      execution: null,
      branch: null,
      pullRequest: null,
      previousExecutions: [],
      questions: [],
      inputs: { cursor: null },
      admittedAt: at,
      budget: initialBudget(configured, previous.repository.repository, at),
      correction: null,
      pendingRecovery: null,
      history: [
        {
          at,
          event: 'cycle-created',
          origin: 'local-cli',
          detail: `${input.request_id}:predecessor:${previous.work_id}:cycle:${previous.cycle + 1}${input.keepPredecessorPullRequest ? ':predecessor-pr-kept' : ''}`,
        },
      ],
    };
    created.claim = newClaim(created.authorization, at);
    await createWork(tx, created);
    index.admissionSequence = sequence;
    const entry = index.tickets[key!]!;
    index.tickets[key!] = { current: work_id, previous: [...entry.previous, entry.current] };
    index.order.push(work_id);
    rememberResult(index, created);
    if (!forgotten) history(previous, 'successor-created', 'local-cli', `${input.request_id}:${work_id}`, at);
    return receiptOf(input, previous.work_id, 'accepted', null, work_id);
  });
}

/** The current cycle (a Work, or the minimal memory of a forgotten one) of the Ticket `sameTicket` recognizes, as the snapshot finds it. */
async function currentCycleOf(
  session: Session,
  snapshot: Index | null | undefined,
  sameTicket: (ticket: TicketRef) => boolean,
): Promise<(Pick<WorkRecord, 'work_id' | 'ticket' | 'repository'> & { result: WorkRecord['result'] }) | null> {
  for (const entry of Object.values(snapshot?.tickets ?? {})) {
    const candidate = snapshot?.forgotten?.[entry.current] ?? (await readWork(session, entry.current));
    if (candidate && sameTicket(candidate.ticket)) return candidate;
  }
  return null;
}

/**
 * Ticket 31: the predecessor facts `newCycleDecision` needs, from a forgotten cycle's minimal memory. `forget` required it ended (cessation
 * confirmed, no activity, no own PR left open), so nothing else is invented.
 */
function predecessorOf(memory: ForgottenWork): WorkRecord {
  const at = memory.forgottenAt;
  return {
    work_id: memory.work_id,
    cycle: memory.cycle,
    predecessor: memory.predecessor,
    ticket: copy(memory.ticket),
    repository: copy(memory.repository),
    result: memory.result,
    // Decision facts only (never copied into the new cycle: its authorization comes from the fresh read).
    authorization: {
      state: 'authorized',
      source: 'github-rest',
      observedAt: at,
      basis: { repositoryConfigured: true, issueState: 'open', label: memory.label ?? { id: 0, name: '' } },
      publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
      tracking: 'forgotten-memory',
    },
    cancellation:
      memory.result === 'cancelled' ? { request_id: memory.request_id, requestedAt: at, state: 'ceased', ceasedAt: at, executionId: null, nextStep: '' } : null,
    queue: { category: 'normal', sequence: memory.sequence, pending: false },
    impediments: [],
    dependencies: { latest: null, lastComplete: null },
    execution: null,
    branch: null,
    pullRequest: null,
    publication: null,
    previousExecutions: [],
    questions: [],
    inputs: { cursor: null },
    budget: null,
    correction: null,
    pendingRecovery: null,
    admittedAt: at,
    history: [],
  };
}

/**
 * One complete authorization read of a CURRENT Work still in its cycle (open, or its own PR closed without merge); unknown reads are never
 * recorded. The last read of a row without authorization cancels the Work in the same commit, by the cancellation of `factory cancel`: the
 * caller then interrupts its activity.
 */
export async function recordAuthorization(
  session: Session,
  work_id: string,
  observed: { kind: 'authorized' } | { kind: 'withdrawn'; codes: string[] },
): Promise<'recorded' | 'cancelled' | 'stale'> {
  return guardedChange(session, work_id, allOf(inCycle, currentOfTicket), async (work, tx) => {
    const at = new Date().toISOString();
    const change = authorizationChange(work, observed, at);
    // A read that confirms what the Work already records writes nothing: each write copies the whole Work, on every pass, for every Work.
    const confirms = change.state === work.authorization.state && !work.authorization.withdrawal && !change.withdrawal;
    if (confirms && !change.remove.length && !change.events.length) return 'recorded' as const;
    removeImpediments(work, change.remove);
    for (const event of change.events) history(work, event.event, 'controller-cycles', event.detail, at);
    work.authorization = { ...work.authorization, state: change.state, lastObservedAt: at, withdrawal: change.withdrawal };
    if (!change.cancel) return 'recorded' as const;
    await cancelIn(
      tx,
      { request_id: `${ticketWithdrawnRequest}${work_id}`, operation: 'cancel', work_id },
      { kind: 'ticket', codes: change.withdrawal!.codes },
    );
    return 'cancelled' as const;
  });
}

/**
 * The definition in force stopped serving the Work — its repository, or the Ticket source it was admitted from — or serves it again: ONE durable
 * commit records the Operator's Impediment (or lifts it), so every later pass of the owner reads it. Nothing else of the Work changes: no
 * cancellation and no command reaches it.
 */
export async function recordDefinitionRemoval(
  session: Session,
  work_id: string,
  servedBy: ServedByDefinition,
  at: string,
): Promise<'recorded' | 'unchanged' | 'stale'> {
  const changeOf = (work: WorkRecord) => definitionRemovalChange(work, { ...servedBy, at });
  return guardedChange(
    session,
    work_id,
    work => changeOf(work) !== null,
    work => {
      const change = changeOf(work);
      if (!change) return 'unchanged' as const;
      removeImpediments(work, change.remove);
      for (const impediment of change.add) addImpediment(work, impediment);
      for (const event of change.events) history(work, event.event, 'controller-cycles', event.detail, at);
      return 'recorded' as const;
    },
  );
}

/** Commit right before the reopen request is sent: an intent WITHOUT it provably never reached GitHub. */
async function beginReopen(session: Session, work_id: string, effectId: string): Promise<'sending' | 'stale'> {
  const unsent = (work: WorkRecord) => {
    const reopen = work.closure?.reopen;
    return reopen?.effectId === effectId && reopen.state === 'intended' && !reopen.sendingAt;
  };
  return guardedChange(session, work_id, unsent, work => {
    const reopen = work.closure!.reopen!;
    const at = new Date().toISOString();
    if (work.result !== 'closed-unmerged') {
      // Review LOW-MED: cancelled (or otherwise ended) before sending: provably never sent; settled, never sent later.
      Object.assign(reopen, {
        state: 'not-applied',
        attempt: { at, outcome: 'not-sent', code: work.result === 'cancelled' ? 'WORK_CANCELLED' : 'WORK_NOT_CLOSED_UNMERGED' },
        settledAt: at,
      });
      history(work, 'reopen-not-applied', 'controller-cycles', `${effectId}:not-sent:${work.result}`, at);
      return 'stale' as const;
    }
    reopen.sendingAt = at;
    return 'sending' as const;
  });
}

/** The reopen request's attempt, as GitHub answered it. */
function recordReopenAttempt(
  work: WorkRecord,
  reopen: NonNullable<NonNullable<WorkRecord['closure']>['reopen']>,
  effectId: string,
  attempt: { outcome: string; code: string | null },
  at: string,
) {
  reopen.attempt = { at, ...attempt };
  reopen.state = 'attempted';
  history(work, 'reopen-attempted', 'controller-cycles', `${effectId}:${attempt.outcome}${attempt.code ? `:${attempt.code}` : ''}`, at);
}

/** A reopen sent (or possibly sent) and still closed: never resent implicitly; another `factory reopen` is a new decision, unless the branch is gone. */
function settleNotApplied(
  work: WorkRecord,
  reopen: NonNullable<NonNullable<WorkRecord['closure']>['reopen']>,
  effectId: string,
  branchAbsent: boolean,
  at: string,
) {
  Object.assign(reopen, { state: 'not-applied', observation: { at, outcome: 'closed-unmerged' }, settledAt: at });
  work.closure!.cause = branchAbsent ? 'BRANCH_ABSENT' : null;
  if (!branchAbsent) {
    work.closure!.nextStep =
      'The reopen was not applied (still closed). Nothing is repeated automatically: inspect GitHub and decide (`factory reopen` again, or `factory cancel`).';
    history(work, 'reopen-not-applied', 'controller-cycles', effectId, at);
    return;
  }
  // GitHub cannot reopen a pull request whose head branch was deleted: the absent branch is the cause, and reopen is no longer a way on.
  work.closure!.nextStep =
    'The reopen was not applied: the own branch of the pull request no longer exists on origin, so the pull request cannot be reopened. ' +
    'Abandon this cycle and start another: `factory cancel <work>`, then, once the cancellation has ceased, `factory new <owner/repo#number>`.';
  const blocking = work.impediments.find(item => item.code === cycleImpediments.closedUnmerged);
  if (blocking) blocking.nextStep = work.closure!.nextStep;
  history(work, 'reopen-not-applied', 'controller-cycles', `${effectId}:BRANCH_ABSENT`, at);
}

/**
 * Inside a commit: the cycle a read decided to resume. A cycle closed without merge is open again with nothing granted (its counters, scope
 * and budget are what they were), and a reopen the operator intended is settled by the same observation.
 */
export async function resumeReopened(
  tx: Parameters<Parameters<Session['commit']>[0]>[0],
  index: Index,
  work: WorkRecord,
  decision: ReturnType<typeof reopenResume>,
  at: string,
) {
  if (decision.kind === 'none') return;
  removeImpediments(work, decision.remove);
  if (work.result !== 'closed-unmerged') return history(work, 'resume-accepted', 'controller-cycles', decision.remove.join(','), at);
  work.result = 'open';
  const reopen = work.closure!.reopen;
  if (reopen && (reopen.state === 'intended' || reopen.state === 'attempted'))
    Object.assign(reopen, { state: 'confirmed', observation: { at, outcome: 'open' }, settledAt: at });
  work.closure!.cause = null;
  work.closure!.nextStep = 'The own pull request is open again: the Work resumed.';
  history(work, 'pull-request-reopened', 'controller-cycles', `#${work.closure!.pullRequest}`, at);
  rememberResult(index, work);
  // The own PR is open again: the Work's link on its Jira Card says so (same globalId and URL).
  if (work.pullRequest) await desireJiraLink(tx, { work, url: work.pullRequest.url, desired: 'open' });
}

/** Records the attempt and/or the independent observation of a reopen; `open` confirms it and resumes the cycle, `closed` settles it not applied. */
async function recordReopen(
  session: Session,
  work_id: string,
  effectId: string,
  input: { attempt?: { outcome: string; code: string | null }; observed?: 'open' | 'closed-unmerged' | 'other'; branchAbsent?: boolean },
) {
  const pending = (work: WorkRecord) => {
    const reopen = work.closure?.reopen;
    return reopen?.effectId === effectId && (reopen.state === 'intended' || reopen.state === 'attempted');
  };
  return guardedChange(session, work_id, pending, async (work, tx) => {
    const reopen = work.closure!.reopen!;
    const at = new Date().toISOString();
    if (input.attempt) recordReopenAttempt(work, reopen, effectId, input.attempt, at);
    if (input.observed === 'open' && work.result !== 'closed-unmerged') {
      // Review LOW-MED: sent, then the Work was cancelled: the effect is reconciled (confirmed); the cycle is NOT revived.
      Object.assign(reopen, { state: 'confirmed', observation: { at, outcome: 'open' }, settledAt: at });
      history(work, 'reopen-confirmed', 'controller-cycles', `${effectId}:${work.result}:cycle-not-revived`, at);
    } else if (input.observed === 'open' && work.result === 'closed-unmerged') {
      history(work, 'reopen-confirmed', 'controller-cycles', effectId, at);
      await resumeReopened(tx, await ticketIndexIn(tx), work, reopenResume(work, 'open'), at);
    } else if (input.observed === 'closed-unmerged' && reopen.attempt?.outcome === 'applied') {
      // Review MED (as ticket 16 MED 2): GitHub's applied response is the primary evidence; a contrary read may lag. Uncertain: re-read later.
      reopen.observation = { at, outcome: 'closed-unmerged-contradicting-applied' };
    } else if (input.observed === 'closed-unmerged' && (reopen.state === 'attempted' || reopen.sendingAt)) {
      settleNotApplied(work, reopen, effectId, input.branchAbsent === true, at);
    }
    return 'recorded' as const;
  });
}

/** A Work an earlier version suspended after its own PR was reopened resumes without a read: that reopen was already confirmed. */
async function liftRetiredResume(session: Session, work_id: string) {
  await guardedChange(session, work_id, workExists, async (work, tx) =>
    resumeReopened(tx, await ticketIndexIn(tx), work, reopenResume(work, null /* no read */), new Date().toISOString()),
  );
}

/**
 * The cycle desk, in the existing owner loop (no daemon/scheduler), BEFORE the dispatcher tick: (1) a bounded number of complete Ticket
 * re-reads of current Works in their cycle, least recently observed first, which cancel a Work read without authorization in a row; (2) the reopen
 * effects the operator intended: observe first (a human reopen needs no write), send at most once, then observe again and confirm.
 */
export function createCycleDesk(deps: {
  session: Session;
  access: AccessDependencies;
  ticketAccess: TicketAccessOf;
  readWorks(): Promise<WorkRecord[]>;
  stopped(): boolean;
  readsPerCycle?: number;
  /** A Work was cancelled by its Ticket reads: its activity is interrupted, as after `factory cancel`. */
  cancelled?(work_id: string): void;
}) {
  const readsPerCycle = deps.readsPerCycle ?? 8;
  // The order in which this owner read each Work's Ticket: a read that changes nothing is not written, and the next reads still follow it.
  // A counter, not an instant: two reads within one millisecond would tie. A Work this owner has not read yet goes first, by its record.
  const readOrder = new Map<string, number>();
  let reads = 0;
  const leastRecentlyRead = (a: WorkRecord, b: WorkRecord) =>
    (readOrder.get(a.work_id) ?? 0) - (readOrder.get(b.work_id) ?? 0) ||
    (a.authorization.lastObservedAt ?? '').localeCompare(b.authorization.lastObservedAt ?? '');
  const configured = (repository: string) => deps.access.repositories.find(scope => scope.repository.toLowerCase() === repository.toLowerCase());
  // The label of a cycle that ended leaves its Ticket (a delivery confirmed earlier in the same owner cycle included).
  const labelExit = createLabelExitDesk({ session: deps.session, ticketAccess: deps.ticketAccess, readWorks: deps.readWorks, stopped: deps.stopped });
  const failures: { at: string; work_id: string; step: string }[] = [];
  const failed = (work_id: string, step: string) => {
    failures.push({ at: new Date().toISOString(), work_id, step });
    failures.splice(0, Math.max(0, failures.length - 50));
  };

  /** One complete read of the Ticket, at its ORIGIN, under its tracker's rule (a Card by its source's entry label). */
  async function readAuthorization(work: WorkRecord) {
    const observed = await deps.ticketAccess(work.ticket).confirmAuthorization(work, deps.access);
    if (observed.presentation) await recordTicketPresentation(deps.session, work.work_id, observed.presentation).catch(() => 'unchanged');
    // A closed issue may be the merge of the own pull request: it is read in this same pass before the closure counts.
    return observed.kind === 'withdrawn' && observed.codes.includes('TICKET_NOT_OPEN')
      ? closureWithdrawal(observed, await ownPullRequestOutcome(work))
      : observed;
  }
  async function observeAuthorization(work: WorkRecord) {
    const observed = await readAuthorization(work);
    if (observed.kind === 'unknown') return;
    readOrder.set(work.work_id, ++reads);
    if ((await recordAuthorization(deps.session, work.work_id, observed)) === 'cancelled') deps.cancelled?.(work.work_id);
  }
  /** The own pull request as GitHub shows it now: `none` without one, `unread` when no read concluded. */
  async function ownPullRequestOutcome(work: WorkRecord) {
    const own = ownPullRequestOf(work);
    if (!own) return 'none' as const;
    const target = ownMergeTarget(work, deps.access.repositories);
    const read = target ? await readOwnMergeOf(deps.access.repository, target) : null;
    if (!read || read.kind !== 'observed') return 'unread' as const;
    return decideMerge(own, mergeExpectation(work), read.pullRequest).outcome;
  }
  async function observeOwn(work: WorkRecord) {
    const outcome = await ownPullRequestOutcome(work);
    if (outcome === 'none' || outcome === 'unread') return null;
    return outcome === 'open' || outcome === 'closed-unmerged' ? outcome : ('other' as const);
  }
  /** Only a reopen still closed after a refusal asks why: the own branch absent on origin explains it (a read that does not conclude explains nothing). */
  async function refusedForAbsentBranch(work: WorkRecord, after: 'open' | 'closed-unmerged' | 'other', sent: { outcome: string } | null) {
    if (after !== 'closed-unmerged' || sent?.outcome === 'applied') return false;
    return (await readOriginTip(deps.access, work, ownPullRequestOf(work)!.headRef)).state === 'absent';
  }
  async function reopen(work: WorkRecord) {
    const effect = work.closure?.reopen;
    if (!effect) return;
    const observed = await observeOwn(work);
    if (observed === null) return; // nothing concluded: kept for a later cycle
    if (observed !== 'closed-unmerged' || effect.state === 'attempted' || effect.sendingAt) {
      await recordReopen(deps.session, work.work_id, effect.effectId, {
        observed,
        branchAbsent: await refusedForAbsentBranch(work, observed, effect.attempt),
      });
      return;
    }
    if (work.result !== 'closed-unmerged') {
      await beginReopen(deps.session, work.work_id, effect.effectId);
      return;
    } // settles it, nothing sent
    const scope = configured(work.repository.repository)!;
    const own = ownPullRequestOf(work)!;
    if (!deps.access.repository.reopenPullRequest) {
      await recordReopen(deps.session, work.work_id, effect.effectId, { attempt: { outcome: 'not-sent', code: 'REOPEN_NOT_COMPOSED' } });
      return;
    }
    if ((await beginReopen(deps.session, work.work_id, effect.effectId)) !== 'sending') return; // re-checks cancellation in the sending commit
    const result = await deps.access.repository
      .reopenPullRequest({ repo: scope, number: own.number, nodeId: own.nodeId }, { effectId: effect.effectId })
      .catch(() => ({ kind: 'unknown' as const, code: 'REOPEN_UNAVAILABLE' }));
    await recordReopen(deps.session, work.work_id, effect.effectId, { attempt: { outcome: result.kind, code: 'code' in result ? result.code : null } });
    const after = await observeOwn(work);
    if (after !== null)
      await recordReopen(deps.session, work.work_id, effect.effectId, {
        observed: after,
        branchAbsent: await refusedForAbsentBranch(work, after, { outcome: result.kind }),
      });
  }

  async function liftRetiredResumes(all: WorkRecord[]) {
    for (const work of all.filter(item => item.result === 'open' && hasImpediment(item, retiredResumeRequired))) {
      if (deps.stopped()) return;
      await liftRetiredResume(deps.session, work.work_id).catch(() => failed(work.work_id, 'resume'));
    }
  }

  /**
   * What the definition in force serves, read now: an application replaces it in place, so the pass after it sees a removal. Every open Work of
   * a repository that is no longer executable, or of a Ticket source it no longer lists, stops with the Operator's Impediment until it is back.
   */
  async function settleRemovalImpediments(all: WorkRecord[]) {
    const servedBy: ServedByDefinition = { repositories: deps.access.repositories.map(scope => scope.repository), ticketSources: deps.access.sources };
    const at = new Date().toISOString();
    // Only a Work the definition in force actually changes costs a commit: the rule is re-read inside it, against the Work as it is then.
    const changing = all.filter(work => definitionRemovalChange(work, { ...servedBy, at }) !== null);
    for (const work of changing) {
      if (deps.stopped()) return;
      await recordDefinitionRemoval(deps.session, work.work_id, servedBy, at).catch(() => failed(work.work_id, 'definition-removal'));
    }
  }

  return {
    view: () => ({ failures: [...failures] }),
    /** Never throws: the question desk and the dispatcher run after it in the same owner cycle. */
    async cycle() {
      if (deps.stopped()) return;
      let all: WorkRecord[];
      try {
        all = await deps.readWorks();
      } catch {
        return;
      }
      // First, so that the Impediment of a Work the definition in force stopped serving (or its lift) is recorded before anything of this pass
      // reads or writes it: a Work whose repository or Ticket source is out is touched by nothing else here.
      await settleRemovalImpediments(all);
      await labelExit.pass().catch(() => {
        // A label exit not sent stays pending on its Work, with its attempts, and the next cycle sends it.
      });
      await liftRetiredResumes(all);
      const tracked = all.filter(work => inCycle(work) && configured(work.repository.repository) && !definitionRemovalImpeded(work)).sort(leastRecentlyRead);
      for (const work of tracked.slice(0, readsPerCycle)) {
        if (deps.stopped()) return;
        try {
          await observeAuthorization(work);
        } catch {
          failed(work.work_id, 'authorization');
        }
      }
      for (const work of all.filter(
        item =>
          (item.result === 'closed-unmerged' || item.result === 'cancelled') &&
          (item.closure?.reopen?.state === 'intended' || item.closure?.reopen?.state === 'attempted'),
      )) {
        if (deps.stopped()) return;
        try {
          await reopen(work);
        } catch {
          failed(work.work_id, 'reopen');
        }
      }
    },
  };
}

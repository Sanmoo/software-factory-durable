import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDocFamily } from '@earendil-works/pi-durable';
import { blockedRequestReference, type RevocationResult } from '../../contracts/index.js';
import type { CredentialGrantRecord, CredentialWithdrawal, ExecutionCharge, ExecutionView, HarnessWait, OriginObservation } from '../types.js';
import { installationPaused } from '../rules/admission.js';
import { discoveryAhead, feedbackPublicationDue, freeCorrection, observationDriven, repairablePublication, resumedIdentity } from '../rules/repair.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { leftStack } from '../rules/base-merge.js';
import { executionsOf } from '../rules/executions.js';
import { undeliveredHuman } from '../rules/feedback.js';
import {
  chargeDecision,
  classifyOverrun,
  type ChargeDecision,
  costCeiling,
  costLimitImpediment,
  counterOf,
  executionTimeoutSeconds,
  exhaustionImpediment,
  initialBudget,
  overrunNotExcludedImpediment,
  timeoutImpediment,
  timeoutReached,
  type CostSpent,
  type Motive,
} from '../rules/budget.js';
import { dispatchBlockers, notPublishableImpediment, startable } from '../rules/dependencies.js';
import {
  allOf,
  currentExecution,
  guardedChange,
  legacyCredentialLifecycle,
  loadWork,
  openCurrentWork,
  readTicketIndex,
  workExists,
  type WorkPredicate,
  type WorkRecord,
  type WorkTx,
} from './work-record.js';
import { installationIn, type Installation } from './documents.js';
import { registerHarnessFailure, registerHarnessSuccess } from './credential-waits.js';
import { credentialHold, credentialHoldReason } from '../rules/credential-waits.js';
import { questions } from './questions.js';
import { pendingScope } from './scope.js';
import { accepts, write, type SlotOccupancy, type SlotReleasingWrite } from './execution-record.js';
import type { DurableGuardWrite, DurableWrite } from '../rules/execution-phases.js';
import { markReconciliationExecution } from './publication.js';
import { attemptsOf, publicationMarkerOf, publicationResumes } from '../rules/publication.js';
import { awaitingExecution, reconciliationInForce } from '../rules/reconciliation.js';
import type { Session } from './store.js';
import {
  blockedFailureImpediment,
  blockedRequestToken,
  blocksReturnedFailure,
  classifyInterruption,
  harnessRateCode,
  isHarnessWait,
  returnedFailureRecovery,
  reviewIncompleteCode,
} from '../rules/recovery.js';
import { applyContinuationRequest, applyHarnessWait, applyRecoveryRequest, backoffRunning, bootDeferralRunning } from './recovery-request.js';
import { budgetEndProgress, budgetExhaustedCode, originProgress } from '../rules/budget-continuation.js';
import { impediment, type ImpedimentCode } from '../rules/impediment-owner.js';
import type { CheckoutFingerprint, InterruptionCause, SdkError, UsageQueryResult } from '../../contracts/index.js';
import { settleCancellation } from '../rules/cycles.js';

/** Ticket 25: after a Slot/reservation release, a cancelled Work's cancellation becomes `ceased` when nothing of it can still act. */
export function settleCancelled(work: WorkRecord, at: string) {
  if (settleCancellation(work, at))
    work.history.push({ at, event: 'cancellation-ceased', origin: 'controller-cycles', detail: 'own activity ceased; Slot released' });
}

/** The interruption basis still describes the Work: its current Execution ended stopped, or failed with a pending operational recovery. */
export function interruptionBasis(work: Pick<WorkRecord, 'execution' | 'pendingRecovery'>): NonNullable<ExecutionView['interruption']> | null {
  const execution = work.execution ?? null;
  if (!execution) return null;
  // Released before its start: it never ran, so the basis it was admitted with still holds.
  if (execution.state === 'released' && !execution.start) return execution.interruption ?? null;
  if (execution.state !== 'ended' || execution.slot.held || !execution.end) return null;
  if (execution.end.outcome === 'stopped')
    return { previousExecutionId: execution.executionId, reason: 'ADMINISTRATIVE_STOP', code: execution.end.code ?? 'ADMINISTRATIVE_STOP' };
  return recoveryBasis(execution.executionId, execution.end, work.pendingRecovery);
}
/** A pending recovery of an ended Execution: after a failure, or the operator's new review round after a review that ended incomplete. */
function recoveryBasis(
  previousExecutionId: string,
  end: NonNullable<ExecutionView['end']>,
  pending: WorkRecord['pendingRecovery'],
): NonNullable<ExecutionView['interruption']> | null {
  // The quota of the Harness ran out, or its provider limited the rate: the wait charges nothing, and the Builder resumes the interrupted
  // work when it ends.
  if (!pending) return end.outcome === 'failure' && isHarnessWait(end.code) ? { previousExecutionId, reason: 'OPERATIONAL_RECOVERY', code: end.code } : null;
  // A timeout is recovered only after the developer's `continue` lifted its block: the substitute has a new clock. A Question lost at the
  // end (its code) is recovered too: the Builder asks again.
  if (end.outcome === 'failure' || end.outcome === 'timeout' || lostQuestionEnd(end))
    return {
      previousExecutionId,
      reason: pending.kind === 'budget-continuation' ? 'BUDGET_CONTINUATION' : 'OPERATIONAL_RECOVERY',
      code: end.code ?? 'CONTROLLER_CRASH',
    };
  return end.outcome === 'completed' ? completedRecovery(previousExecutionId, pending.reason) : null;
}
/** A Question end waits for the answer to the Question recorded by its Execution; one without a recorded Question lost it (its code). */
export const awaitsAnswer = (end: ExecutionView['end'] | null | undefined) => end?.outcome === 'question' && Boolean(end.questionId);
const lostQuestionEnd = (end: NonNullable<ExecutionView['end']>) => end.outcome === 'question' && Boolean(end.code) && !end.questionId;
/**
 * The completed Execution is recovered like an interrupted one: its Builder resumes the preserved work and hands off again. So it is after
 * the operator's new review round and after the developer's `continue` on a publication stop (the stop's code follows the prefix).
 */
function completedRecovery(previousExecutionId: string, reason: string): NonNullable<ExecutionView['interruption']> | null {
  const code = reason === 'operator-new-review-round' ? reviewIncompleteCode : /^question-continue:(.+)$/.exec(reason)?.[1];
  return code ? { previousExecutionId, reason: 'OPERATIONAL_RECOVERY', code } : null;
}
// A substitute (interruption basis) is a recovery as much as a resume is (#29); only a first implementation is `initial`.
const admissionMode = (input: { resume?: unknown; interruption?: unknown }): ExecutionView['mode'] =>
  input.resume || input.interruption ? 'recovery' : 'initial';
const interruptionHolds = (work: WorkRecord, basis: NonNullable<ExecutionView['interruption']>) =>
  JSON.stringify(interruptionBasis(work)) === JSON.stringify(basis);

/**
 * The Slot occupancy of ONE Sandbox adapter (ADR 0011), keyed by the adapter's name, committed with every reservation/release of an
 * Execution on it. Version 2 = storage format 5; format 4 kept one installation-wide record (version 1).
 */
export const slots = defineDocFamily<{ held: Record<string, string> }, null>({
  kind: 'factory.slots',
  version: 2,
  scope: 'session',
  family: true,
  initial: () => ({ held: {} }),
  checkpointWhen: () => true,
});
type Transaction = Parameters<Parameters<Session['commit']>[0]>[0];
/** Inside a commit, the Slots of the adapter the Execution runs on (one recorded before format 5 names none and holds none). */
export const slotsOf = (tx: Transaction, execution: Pick<ExecutionView, 'adapter'>) =>
  execution.adapter ? tx.doc(slots, execution.adapter, null) : Promise.resolve({ held: {} as Record<string, string> });

/** An installation's Sandbox adapter as admission sees it: its name and its Slots. */
export type AdmissionAdapter = { adapter: string; capacity: number };

/**
 * The Slots of every adapter, read in the admission's one commit, and the adapter the Execution goes to (ADR 0011): the adapter of its
 * previous Execution when it has a free Slot, otherwise the first of the list with a free Slot (a Migration when that is not the previous
 * one). Without one, the refusal pushed on `reasons` says no adapter has a free Slot.
 */
async function admissionAdapter(tx: Transaction, adapters: readonly AdmissionAdapter[], work: WorkRecord, reasons: string[]) {
  if (!adapters.length) throw new Error('SANDBOX_ADAPTERS_EMPTY: no Sandbox adapter to admit on');
  const free = [];
  for (const item of adapters) {
    const occupancy = await tx.doc(slots, item.adapter, null);
    if (Object.keys(occupancy.held).length < item.capacity) free.push({ ...item, occupancy });
  }
  const previous = [work.execution, ...[...(work.previousExecutions ?? [])].reverse()].find(item => item?.adapter)?.adapter;
  const chosen = free.sort((a, b) => Number(b.adapter === previous) - Number(a.adapter === previous))[0];
  if (!chosen) reasons.push('NO_SLOT_AVAILABLE');
  return chosen;
}

/** The Slots held on each of `adapters`. */
export async function heldSlotsOf(session: Session, adapters: readonly string[]): Promise<Record<string, Record<string, string>>> {
  const held: Record<string, Record<string, string>> = {};
  for (const adapter of adapters) held[adapter] = (await session.snapshot(slots, adapter, BACKGROUND_CONTEXT))?.held ?? {};
  return held;
}
/** How many Slots are held on `adapters` together. */
export async function heldSlots(session: Session, adapters: readonly string[]): Promise<number> {
  return Object.values(await heldSlotsOf(session, adapters)).reduce((sum, held) => sum + Object.keys(held).length, 0);
}

/** The Execution a resumption continues from: the latest one that actually ENDED (one released before its start never ran). */
export function resumeBasis(work: Pick<WorkRecord, 'execution' | 'previousExecutions'>): ExecutionView | null {
  return [work.execution ?? null, ...[...(work.previousExecutions ?? [])].reverse()].find(item => item?.end) ?? null;
}
export type Admission = { kind: 'reserved'; execution: ExecutionView } | { kind: 'refused'; reasons: string[] };
const history = (
  work: WorkRecord,
  event: Extract<WorkRecord['history'][number], { origin: 'controller-dispatch' }>['event'],
  executionId: string,
  detail?: string,
) => work.history.push({ at: new Date().toISOString(), event, origin: 'controller-dispatch', executionId, ...(detail ? { detail } : {}) });
/** The first Execution over the trunk after Executions over a Base's branch: the Work left its stack (its Base was delivered). */
function noteStackLeft(work: WorkRecord, base: string, executionId: string) {
  const left = leftStack(work.previousExecutions ?? [], base, work.repository.base);
  if (left) history(work, 'stack-left', executionId, `${left}->${base}`);
}
/** An ended Execution whose own boot ceased and whose Slot was released no longer blocks a NEW Execution (e.g. after an answer). */
export const activeExecution = (execution: ExecutionView | null) =>
  execution !== null && execution.state !== 'released' && !(execution.state === 'ended' && !execution.slot.held);

/** The Execution record with the Factory definition commit it fixed at its dispatch (absent: a record written before it, never inferred). */
const withDefinitionCommit = (execution: ExecutionView, commit: string | undefined): ExecutionView =>
  commit === undefined ? execution : { ...execution, definitionCommit: commit };

/** A credential of this Execution still waiting (quota/credits, or only pace/unavailability) refuses the admission; never anticipated. */
function credentialHoldReasons(installation: Installation, input: { credentials?: readonly (string | null)[]; now?: number }): string[] {
  if (!input.credentials) return [];
  const hold = credentialHold(installation.credentialWaits, input.credentials, new Date(input.now ?? Date.now()).toISOString());
  return hold ? [credentialHoldReason(hold)] : [];
}

/**
 * "Admitir Execução": in ONE commit, the Work is still open, pending and the Ticket's current cycle; the global pause is off; it has no
 * impediment; the native dependency evaluation is the one produced by THIS dispatch attempt and is satisfied; a Slot is free. Writes the
 * Execution identity, its Slot, the dispatch intent, the Factory definition it fixes and the Work's own branch. Nothing external happens
 * before this commit.
 */
export async function admitExecution(
  session: Session,
  input: {
    work_id: string;
    attemptId: string;
    /** The installation's Sandbox adapters, in the order of preference, each with its Slots. */
    adapters: readonly AdmissionAdapter[];
    authorizationObservedAt: string;
    request: Omit<
      ExecutionView['request'],
      'baseCommit' | 'checkout' | 'promptSha256' | 'skillPack' | 'resume' | 'scopeUpdateIds' | 'session' | 'publication' | 'reconciliation' | 'repair'
    > & {
      /** Ticket 22: present only for a repair of the open correction (or the continuation of one after its Question); re-checked here. */
      repair?: ExecutionView['request']['repair'];
      /** Ticket 14: present only for a publication activation; re-checked against the Work's requested publication in this commit. */
      publication?: ExecutionView['request']['publication'];
      /** Ticket 21: present only for a reconciliation Execution; re-checked against the authorization in force in this commit. */
      reconciliation?: ExecutionView['request']['reconciliation'];
    };
    /** Configured limits of the repository: initialize a budget absent on an earlier Work record, and the per-Execution timeout (absent = the release default). */
    limits?: {
      correctionLimit?: number | undefined;
      recoveryLimit?: number | undefined;
      costLimitUsd?: number | undefined;
      timeoutSeconds?: number | undefined;
    };
    /** What the Work has already spent, summed from the activities it observed; absent, nothing was measured and the ceiling is never reached. */
    spent?: CostSpent;
    /** Recovery basis after an answered Question; re-checked in this commit (the answer and the previous Execution must still match). */
    resume?: NonNullable<ExecutionView['request']['resume']>;
    /** Ticket 26: basis after an interrupted Execution (operational recovery or continuation after a clean stop); re-checked here. */
    interruption?: NonNullable<ExecutionView['interruption']>;
    /** Ticket 26: calendar instant of this attempt (ms), against the persisted recovery wait. */
    now?: number;
    /** The commit of the Factory definition in force at this dispatch: the composition the Execution fixes until it ends. */
    definitionCommit?: string | undefined;
    /** The Harness credentials this Execution's Builder and Reviewers use: a wait of one of them, registered meanwhile, is never anticipated. */
    credentials?: readonly (string | null)[];
  },
): Promise<Admission> {
  return session.commit(async tx => {
    const reasons: string[] = [];
    const installation = await installationIn(tx);
    if (installationPaused(installation)) reasons.push('GLOBAL_PAUSE');
    reasons.push(...credentialHoldReasons(installation, input));
    const work = await loadWork(tx, input.work_id);
    if (!work || !(await openCurrentWork(work, tx))) return { kind: 'refused' as const, reasons: ['WORK_NOT_CURRENT'] };
    if (!work.queue.pending || activeExecution(work.execution ?? null)) reasons.push('EXECUTION_ALREADY_ACTIVE');
    const latest = work.dependencies?.latest ?? null;
    reasons.push(...dispatchBlockers({ impediments: work.impediments, evaluation: latest, currentAttempt: input.attemptId }));
    if (latest && !startable(latest) && !reasons.length) reasons.push('DEPENDENCIES_NOT_SATISFIED');
    const chosen = await admissionAdapter(tx, input.adapters, work, reasons);
    // Ticket 26: the persisted recovery wait is never anticipated, and an interruption basis must still name the Work's current Execution.
    if (backoffRunning(work, input.now ?? Date.now())) reasons.push('RECOVERY_BACKOFF');
    // Ticket 50: the persisted capacity wait after a boot refused for lack of host memory/storage is never anticipated either.
    if (bootDeferralRunning(work, input.now ?? Date.now())) reasons.push('BOOT_CAPACITY_WAIT');
    if (input.interruption && !interruptionHolds(work, input.interruption)) reasons.push('INTERRUPTION_BASIS_CHANGED');
    const previous = resumeBasis(work);
    // Every pending authorized scope change is bound to THIS Execution (ticket 11), and the resumption basis must name exactly them.
    const scopeUpdateIds = pendingScope(work).map(update => update.scopeUpdateId);
    const sameScope = JSON.stringify(input.resume?.scopeUpdateIds ?? []) === JSON.stringify(scopeUpdateIds);
    if (previous?.end && awaitsAnswer(previous.end)) {
      const question = input.resume?.questionId ? (await tx.doc(questions, input.resume.questionId, null)).question : null;
      if (
        !input.resume ||
        input.resume.reason !== 'QUESTION_ANSWERED' ||
        input.resume.previousExecutionId !== previous.executionId ||
        input.resume.questionId !== previous.end.questionId ||
        question?.state !== 'answered' ||
        question.answer?.sha256 !== input.resume.answerSha256 ||
        question.workId !== input.work_id ||
        question.executionId !== previous.executionId ||
        !sameScope
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (previous && work.publication?.state === 'reconciling' && !input.resume && input.interruption && input.request.reconciliation) {
      // Real run q21-human-v4: ticket 26's recovery of the interrupted reconciliation carries exactly its reconciliation request, bound to it.
      const inForce = reconciliationInForce(work.publication);
      if (
        !inForce ||
        inForce.state !== 'executing' ||
        inForce.executionId !== previous.executionId ||
        input.interruption.previousExecutionId !== previous.executionId ||
        JSON.stringify(previous.request.reconciliation ?? null) !== JSON.stringify(input.request.reconciliation)
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (previous && work.publication?.state === 'reconciling') {
      // Exactly the ONE divergence the reconciliation in force incorporates (its expectation and remote tip), with no scope update.
      const inForce = reconciliationInForce(work.publication);
      const asked = input.request.reconciliation;
      if (
        !input.resume ||
        input.resume.reason !== 'HUMAN_CHANGE_INCORPORATION' ||
        input.resume.previousExecutionId !== previous.executionId ||
        !inForce ||
        inForce.mode !== 'incorporate' ||
        !awaitingExecution(inForce) ||
        !asked ||
        asked.divergenceId !== inForce.divergenceId ||
        asked.authorizedRemote !== inForce.authorizedRemote ||
        JSON.stringify(asked.expected) !== JSON.stringify(inForce.expected) ||
        (input.resume.scopeUpdateIds ?? []).length
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (input.resume?.reason === 'REPAIR_REQUESTED') {
      // Ticket 22: exactly the open, not yet charged correction of effective impediments, with the reasons revalidated before admission, on
      // the session of the published verified basis (the own PR stays the same).
      const correction = work.correction;
      const asked = input.request.repair;
      const publication = work.publication;
      // Ticket 23: or a CHARGED correction continued for human requests none of its Executions received (its charge is then preserved).
      const continues =
        correction?.consumed === true &&
        correction.continuing === true &&
        undeliveredHuman(correction, [...work.previousExecutions, ...(work.execution ? [work.execution] : [])]).length > 0;
      if (
        !correction ||
        (correction.consumed && !continues) ||
        !observationDriven(correction) ||
        !asked ||
        asked.correctionId !== correction.correctionId ||
        JSON.stringify(asked.reasons) !== JSON.stringify(correction.reasons ?? []) ||
        !repairablePublication(publication, asked.reasons, ownPullRequestOf(work) !== null) ||
        input.resume.previousExecutionId !== publication!.basisExecutionId ||
        input.resume.questionId !== null ||
        !sameScope
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (previous?.end?.outcome === 'completed' && scopeUpdateIds.length) {
      // After a COMPLETED Execution only an authorized concrete scope change resumes the Work (never a later Ticket/link edit).
      if (
        !input.resume ||
        input.resume.reason !== 'SCOPE_UPDATED' ||
        input.resume.previousExecutionId !== previous.executionId ||
        input.resume.questionId !== null ||
        !sameScope
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (previous && work.publication?.state === 'requested' && publicationResumes(previous, work.publication.basisExecutionId)) {
      // Ticket 14: the publication activation carries exactly the requested basis, verified commit, branch/base, marker and lease expectation.
      const requested = work.publication;
      const asked = input.request.publication;
      if (
        !input.resume ||
        input.resume.reason !== 'PUBLICATION_REQUESTED' ||
        input.resume.previousExecutionId !== previous.executionId ||
        input.resume.questionId !== null ||
        !asked ||
        !requested.verified ||
        asked.basisExecutionId !== requested.basisExecutionId ||
        asked.head !== requested.verified.head ||
        asked.branch !== requested.branch ||
        asked.base !== requested.base ||
        asked.marker !== publicationMarkerOf(work.work_id, requested.verified) ||
        JSON.stringify(asked.expectedRemote) !== JSON.stringify(requested.expectedRemote) ||
        (asked.pullRequest ?? null) !== (requested.update ?? null) ||
        publicationAttemptedHead(work, requested, asked.head, asked) ||
        input.request.branch !== requested.branch
      )
        reasons.push('RESUME_BASIS_CHANGED');
    } else if (input.resume) reasons.push('RESUME_BASIS_CHANGED');
    // A reconciliation request travels only with its own resumption, or with the answer to a Question its own Execution asked (same request).
    if (
      input.request.reconciliation &&
      input.resume?.reason !== 'HUMAN_CHANGE_INCORPORATION' &&
      !(
        (input.resume?.reason === 'QUESTION_ANSWERED' || (!input.resume && input.interruption)) &&
        JSON.stringify(previous?.request.reconciliation ?? null) === JSON.stringify(input.request.reconciliation)
      )
    )
      reasons.push('RESUME_BASIS_CHANGED');
    // A repair request travels only with its own resumption, or with a later activation of the SAME charged correction (Question resume,
    // recovery, continuation): its reasons are exactly the correction's charged reasons plus those deferred since the charge.
    if (input.request.repair && input.resume?.reason !== 'REPAIR_REQUESTED') {
      const correction = work.correction;
      // A Question resume reads the base tip again: a conflict or strict reason on the new tip is the same reason.
      const offered = new Set(input.request.repair.reasons.map(resumedIdentity));
      const allowed = new Set([...(correction?.reasons ?? []), ...(correction?.pendingReasons ?? [])].map(resumedIdentity));
      if (
        !correction?.consumed ||
        correction.correctionId !== input.request.repair.correctionId ||
        [...offered].some(item => !allowed.has(item)) ||
        (correction.reasons ?? []).some(item => !offered.has(resumedIdentity(item)))
      )
        reasons.push('RESUME_BASIS_CHANGED');
    }
    // A publication activation started earlier and its effects are not discovered yet: nothing else runs before the discovery (spec §9.1).
    if (discoveryAhead(work.publication, input.request.repair)) reasons.push('PUBLICATION_DISCOVERY_PENDING');
    if (input.request.publication && input.resume?.reason !== 'PUBLICATION_REQUESTED') reasons.push('RESUME_BASIS_CHANGED');
    if (reasons.length || !chosen) return { kind: 'refused' as const, reasons: [...new Set(reasons)] };
    const now = new Date().toISOString();
    // Budget reservation in THIS commit (spec §3.4): the correction once, each operational recovery once, the initial implementation never.
    work.budget ??= initialBudget(input.limits ?? {}, work.repository.repository, now);
    const decision = chargeDecision(work.budget, motiveOf(work, input.resume), input.spent);
    if (refuses(decision)) return { kind: 'refused' as const, reasons: [budgetRefusal(work, decision, input.spent, now)] };
    const executionId = randomUUID();
    const charge = chargeOf(decision, now);
    if (decision.kind === 'reserve') {
      counterOf(work.budget, decision.counter).reserved = executionId;
      budgetHistory(work, 'budget-reserved', executionId, decision.counter);
    }
    const reserved: ExecutionView = {
      executionId,
      invocationId: `builder-${executionId}`,
      mode: admissionMode(input),
      state: 'reserved',
      adapter: chosen.adapter,
      slot: { held: true, capacity: chosen.capacity, reservedAt: now, releasedAt: null },
      admission: {
        attemptId: input.attemptId,
        evaluationId: latest!.evaluationId,
        authorizationObservedAt: input.authorizationObservedAt,
        activationAttemptId: null,
        activationEvaluationId: null,
      },
      dispatch: { intent: 'prepare-start-activate', phase: 'reserved', environment: null, boot: null, updatedAt: now },
      request: {
        ...requestOf(input.request),
        baseCommit: null,
        checkout: null,
        promptSha256: null,
        skillPack: null,
        resume: input.resume ?? null,
        // Review MED: a reconciliation Execution takes no scope update (they stay pending for the next activation).
        scopeUpdateIds: input.resume?.reason === 'HUMAN_CHANGE_INCORPORATION' || (input.request.reconciliation && !input.resume) ? [] : scopeUpdateIds,
        session: null,
        ...(input.request.publication ? { publication: structuredClone(input.request.publication) } : {}),
        ...(input.request.reconciliation ? { reconciliation: structuredClone(input.request.reconciliation) } : {}),
        ...(input.request.repair ? { repair: structuredClone(input.request.repair) } : {}),
      },
      credential: null,
      credentialIssuance: null,
      credentialRenewals: [],
      credentialLifecycle: { state: 'none', withdrawnAt: null, reason: null, renewal: 'enabled', renewalStop: null, workerNotice: null },
      start: null,
      end: null,
      held: null,
      completion: {
        automatic: false,
        reason: input.request.publication
          ? "Publication activation: its effects are discovered by Control after cessation (own branch tip and own draft pull request); the Builder's message is not evidence."
          : 'An ended Builder Execution never completes the Work automatically: publication requires the end-of-Execution verification and a discovery; readiness is not enabled in this Factory version.',
      },
      charge,
      timing: {
        timeoutSeconds: executionTimeoutSeconds(input.limits?.timeoutSeconds),
        clock: 'controller-monotonic',
        origin: null,
        startedAt: null,
        lastActivity: null,
        duration: null,
        timeout: null,
        overrun: null,
      },
      interruption: input.interruption ?? null,
    };
    // The Execution fixes the definition in force at this dispatch; a record written before it names none.
    const execution = withDefinitionCommit(reserved, input.definitionCommit);
    chosen.occupancy.held[executionId] = input.work_id;
    if (work.execution) work.previousExecutions = [...(work.previousExecutions ?? []), work.execution];
    noteStackLeft(work, input.request.base, executionId);
    work.execution = execution;
    work.branch = input.request.branch;
    work.queue = { ...work.queue, pending: false };
    // A refused publication's next step is taken: the Execution admitted now is the retry.
    work.impediments = work.impediments.filter(item => item.code !== notPublishableImpediment);
    markReconciliationExecution(work, execution);
    // Ticket 22: the reasons deferred since the charge are delivered by THIS activation of the same correction (same charge).
    if (input.request.repair && work.correction?.correctionId === input.request.repair.correctionId && work.correction.consumed) {
      work.correction.reasons = structuredClone(input.request.repair.reasons);
      work.correction.pendingReasons = [];
    }
    history(work, 'execution-reserved', executionId);
    return { kind: 'reserved' as const, execution: structuredClone(execution) };
  }, BACKGROUND_CONTEXT);
}

/**
 * The head was already attempted (recorded at an activation commit): never admitted again — except ONE PR-only continuation after a single
 * pushing attempt (it expected the branch absent), whose request names the remote already at that head and creates no update, and
 * the one publication activation of the basis of a correction with a developer's request, at a head an earlier basis already attempted.
 */
const publicationAttemptedHead = (
  work: WorkRecord,
  publication: NonNullable<WorkRecord['publication']>,
  head: string,
  asked?: { expectedRemote: { state: string; sha?: string }; pullRequest?: number | null },
) => {
  // Ticket 21: under an authorization of one concrete divergence only the attempts that leased exactly its remote tip count.
  const attempts = attemptsOf(publication, head);
  if (!attempts.length || feedbackPublicationDue({ correction: work.correction, publication, executions: executionsOf(work) })) return false;
  const prOnly =
    attempts.length === 1 &&
    attempts[0]!.expectedRemote?.state === 'absent' &&
    asked?.expectedRemote.state === 'present' &&
    asked.expectedRemote.sha === head &&
    (asked.pullRequest ?? null) === null;
  return !prOnly;
};
const requestOf = <T extends { publication?: unknown; reconciliation?: unknown; repair?: unknown; publishInBoot?: true }>(
  request: T,
): Omit<T, 'publication' | 'reconciliation' | 'repair' | 'publishInBoot'> & { publishInBoot?: true } => {
  const { publication: _publication, reconciliation: _reconciliation, repair: _repair, publishInBoot, ...rest } = request;
  return { ...rest, ...(publishInBoot ? { publishInBoot } : {}) };
};
/** Whether the decision refuses the charge: an exhausted counter or a reached cost ceiling. */
function refuses(decision: ChargeDecision): decision is Extract<ChargeDecision, { kind: 'exhausted' | 'cost-exhausted' }> {
  return decision.kind === 'exhausted' || decision.kind === 'cost-exhausted';
}

/**
 * The code that keeps an exhausted Work out of selection, written once in this commit. Durable and visible: no automatic loop until an
 * explicit grant (an exhausted counter) or an accepted `continue` (the cost ceiling).
 */
function budgetRefusal(
  work: WorkRecord,
  decision: Extract<ChargeDecision, { kind: 'exhausted' | 'cost-exhausted' }>,
  spent: CostSpent | undefined,
  now: string,
): string {
  if (decision.kind === 'cost-exhausted') {
    // Money already spent stops the next Execution before anything is charged; the measurement is kept so the Question says what was spent.
    const ceiling = costCeiling(work.budget!.cost!);
    work.costMeasurement = { at: now, usd: spent!.usd, ceilingUsd: ceiling, measurement: spent!.measurement, unmeasured: spent!.unmeasured };
    if (work.impediments.some(item => item.code === decision.code)) return decision.code;
    work.impediments.push(costLimitImpediment(work.work_id, now, spent!, ceiling));
    budgetHistory(work, 'budget-exhausted', null, `cost:${spent!.usd}/${ceiling}`);
    return decision.code;
  }
  if (work.impediments.some(item => item.code === decision.code)) return decision.code;
  work.impediments.push(exhaustionImpediment(decision.counter, work.work_id, now));
  const counter = counterOf(work.budget!, decision.counter);
  budgetHistory(work, 'budget-exhausted', null, `${decision.counter}:${counter.consumed}/${counter.limit + counter.granted}`);
  return decision.code;
}

/** The charge an admitted Execution carries for the budget decision. */
function chargeOf(decision: Exclude<ReturnType<typeof chargeDecision>, { kind: 'exhausted' | 'cost-exhausted' }>, now: string): ExecutionCharge {
  if (decision.kind === 'reserve') {
    const kind = decision.counter === 'corrections' ? 'correction' : decision.counter === 'continuations' ? 'continuation' : 'recovery';
    return { kind, correctionId: decision.correctionId, counter: decision.counter, state: 'reserved', settledAt: null };
  }
  if (decision.kind === 'preserve')
    return { kind: 'correction', correctionId: decision.correctionId, counter: 'corrections', state: 'preserved', settledAt: now };
  // No counter: the confirmed start marks the correction as started, nothing is consumed.
  if (decision.kind === 'free') return { kind: 'correction', correctionId: decision.correctionId, counter: null, state: 'reserved', settledAt: null };
  return { kind: 'none', correctionId: null, counter: null, state: 'none', settledAt: null };
}
/**
 * Motive of the next activation: a pending operational recovery, else the reconciliation of a human change, else the open correction
 * (charged once), else nothing to charge.
 */
function motiveOf(work: WorkRecord, resume: ExecutionView['request']['resume'] | undefined): Motive {
  // Ticket 48: a pending continuation after a budget end with progress draws on `continuations`, never on `recoveries`.
  if (work.pendingRecovery)
    return { kind: work.pendingRecovery.kind === 'budget-continuation' ? 'continuation' : 'recovery', correctionId: work.correction?.correctionId ?? null };
  // Each reconciliation of a human change spends the Work's normal budget: human pushes in series never run without a bound.
  if (resume?.reason === 'HUMAN_CHANGE_INCORPORATION') return { kind: 'reconciliation' };
  if (work.correction)
    return {
      kind: 'correction',
      correctionId: work.correction.correctionId,
      consumed: work.correction.consumed,
      free: freeCorrection(work.correction.reasons),
    };
  return { kind: 'none' };
}
export const budgetHistory = (
  work: WorkRecord,
  event: 'budget-reserved' | 'budget-consumed' | 'budget-released' | 'budget-exhausted',
  executionId: string | null,
  detail: string,
) => work.history.push({ at: new Date().toISOString(), event, origin: 'controller-budget', executionId, detail });

/**
 * The Correction a START runs: the one the Repair request of the Execution carries, whatever counter paid for the start (a recovery or a
 * continuation, when the start the correction was first charged for was refused and retried), else the one a `corrections` charge names.
 * A reservation spent without a confirmed start (an uncertain start, a refused attempt) runs no Correction and starts none.
 */
const startedCorrection = (execution: ExecutionView) =>
  execution.request.repair && execution.start
    ? execution.request.repair.correctionId
    : execution.charge?.kind === 'correction'
      ? execution.charge.correctionId
      : null;

/**
 * Consumption exactly once with the confirmed start; events, tests, pushes and renewals never charge. A Repair Execution starts its
 * Correction with the confirmed start however that start was paid: one Execution spends one unit, and the closure of a Correction reads
 * a STARTED one instead of leaving the Work waiting in the repair queue for ever.
 */
export function consumeReservation(work: WorkRecord, execution: ExecutionView, at: string) {
  const charge = execution.charge;
  if (!charge || charge.state !== 'reserved' || !work.budget) return;
  Object.assign(charge, { state: 'consumed', settledAt: at });
  if (work.correction?.correctionId === startedCorrection(execution)) work.correction.consumed = true;
  // A free correction: started, nothing consumed.
  if (!charge.counter) return;
  const counter = counterOf(work.budget, charge.counter);
  if (counter.reserved === execution.executionId) counter.reserved = null;
  counter.consumed += 1;
  if (charge.kind === 'recovery' || charge.kind === 'continuation') work.pendingRecovery = null;
  budgetHistory(work, 'budget-consumed', execution.executionId, charge.counter);
}
/** A refused automatic start attempt spends its recovery unit even though nothing started (the refusal's hold may have released it already). */
export function spendRefusedAttempt(work: WorkRecord, execution: ExecutionView, at: string) {
  const charge = execution.charge;
  if (charge?.state === 'reserved') return consumeReservation(work, execution, at);
  if (charge?.kind !== 'recovery' || charge.state !== 'released' || !work.budget) return;
  counterOf(work.budget, 'recoveries').consumed += 1;
  Object.assign(charge, { state: 'consumed', settledAt: at });
  work.pendingRecovery = null;
  budgetHistory(work, 'budget-consumed', execution.executionId, 'recoveries');
}
/** Proven non-start (spec §4.4): the reservation is released without consumption; the correction/recovery stays pending. */
export function releaseReservation(work: WorkRecord, execution: ExecutionView, at: string) {
  const charge = execution.charge;
  if (!charge || charge.state !== 'reserved' || !work.budget) return;
  if (!charge.counter) return void Object.assign(charge, { state: 'released', settledAt: at });
  const counter = counterOf(work.budget, charge.counter);
  if (counter.reserved === execution.executionId) counter.reserved = null;
  Object.assign(charge, { state: 'released', settledAt: at });
  budgetHistory(work, 'budget-released', execution.executionId, charge.counter);
}

/** The record a commit of this module leaves, with the step it took; `stale`: the commit wrote nothing. */
type WriteResult = { kind: 'advanced'; execution: ExecutionView } | { kind: 'stale' };

/** The record as its commit leaves it, detached from the document: what a caller reads when it only needs the step. */
const committedRecord = (execution: ExecutionView) => JSON.parse(JSON.stringify(execution)) as ExecutionView;

/**
 * One commit on the current Execution of the Work, shared by every writer of this module: `predicate` must still hold inside it, `change`
 * receives the record with the write stamp it takes and the transaction, and a commit that does not find the record is `stale` — nothing
 * written.
 */
async function commitOnCurrent<T extends { kind: string }>(
  session: Session,
  work_id: string,
  executionId: string,
  predicate: WorkPredicate,
  change: (execution: ExecutionView, work: WorkRecord, at: string, tx: WorkTx) => T | Promise<T>,
): Promise<T | { kind: 'stale' }> {
  const changed = await guardedChange<T>(session, work_id, allOf(currentExecution(executionId), predicate), async (work, tx) =>
    change(work.execution!, work, new Date().toISOString(), tx),
  );
  return changed === 'stale' ? { kind: 'stale' } : changed;
}

/**
 * One write of the phase table's durable rows to the current Execution of the Work: the pair the table declares is the guard, and the
 * caller's change follows it with the write stamp. A record in another pair — another process changed it — is `stale` and nothing is
 * written, history included.
 */
async function recordWrite(
  session: Session,
  work_id: string,
  executionId: string,
  named: Exclude<DurableWrite, SlotReleasingWrite>,
  change: (execution: ExecutionView, work: WorkRecord, at: string, tx: WorkTx) => void | Promise<void>,
): Promise<WriteResult> {
  return commitOnCurrent(session, work_id, executionId, workExists, async (execution, work, at, tx) => {
    if (write(execution, named, at) === 'stale') return { kind: 'stale' as const };
    await change(execution, work, at, tx);
    return { kind: 'advanced' as const, execution: committedRecord(execution) };
  });
}

/** The fixed grant purpose of an activity (spec §8): publication activations publish; every other Builder activation only reads. */
/** v2 ticket 06 (decision 1A): an Execution that publishes in its own boot holds the write grant from its start (the Builder Host refuses every push but the one leased push). */
export const purposeOf = (execution: Pick<ExecutionView, 'request'>) =>
  execution.request.publication || execution.request.publishInBoot ? ('builder-publish' as const) : ('builder-start' as const);
const blankGrant = (): CredentialGrantRecord => ({
  requestedAt: new Date().toISOString(),
  outcome: 'requested',
  code: null,
  metadata: null,
  revocation: null,
  revocationCode: null,
  risk: null,
  revocationAttemptedAt: null,
});
// Records written before ticket 20 lack these fields; every credential commit completes them in place.
function lifecycleOf(execution: ExecutionView) {
  execution.credentialRenewals ??= [];
  execution.credentialLifecycle ??= legacyCredentialLifecycle(execution);
  execution.credentialLifecycle.workerNotice ??= null;
  return execution.credentialLifecycle;
}
/** The Work's Execution is not one this process still runs (its grants and timers are live in memory). */
const notLive =
  (live: (executionId: string) => boolean) =>
  ({ execution }: WorkRecord) =>
    Boolean(execution) && !live(execution!.executionId);
/**
 * One commit of a write that records other data of the current Execution and only verifies the phase in which it is valid: the pair comes from
 * `accepts`, never from the caller, and a record in another pair — another process changed it — is `stale` and nothing is written.
 */
const onExecution = <T>(session: Session, work_id: string, executionId: string, named: DurableGuardWrite, change: (execution: ExecutionView) => T) =>
  guardedChange(
    session,
    work_id,
    allOf(currentExecution(executionId), work => accepts(work.execution!, named)),
    work => {
      const execution = work.execution!;
      lifecycleOf(execution);
      return change(execution);
    },
  );

/** Initial grant record of the current Execution: intent before the call, then outcome/metadata, in the pair the credential phase writes. Never the token. */
export async function recordIssuance(session: Session, work_id: string, executionId: string, update: Partial<CredentialGrantRecord>) {
  return onExecution(session, work_id, executionId, { kind: 'credential-issuance' }, execution => {
    if (!execution.credentialIssuance && update.outcome !== 'requested') return 'stale' as const;
    execution.credentialIssuance = { ...(execution.credentialIssuance ?? blankGrant()), ...update };
    if (update.outcome === 'issued' && execution.credentialLifecycle.state === 'none') execution.credentialLifecycle.state = 'active';
    return 'recorded' as const;
  });
}

/**
 * Renewal intent (spec §8.1: "nova issue após revalidar autorização da atividade"): in ONE commit, the Execution is the Work's current one,
 * its activity is started and not ended/held, the Work is open, the credential lifecycle is active with renewal enabled, the repository is
 * still configured for execution and the purpose is the activity's own. Eligibility for a NEXT activation (label, pause, dependencies) is
 * deliberately NOT a condition: its withdrawal does not cut an activity that is still authorized.
 */
export async function beginRenewal(
  session: Session,
  work_id: string,
  executionId: string,
  facts: { repositoryConfigured: boolean },
): Promise<{ kind: 'begun'; sequence: number } | { kind: 'refused'; reasons: string[] }> {
  const result = await guardedChange(session, work_id, currentExecution(executionId), work => {
    const execution = work.execution!;
    const lifecycle = lifecycleOf(execution);
    const reasons: string[] = [];
    // Ticket 25: a closed own PR does not cut a still-authorized activity (closure is not proof of anything about it); cancel/delivery do.
    if (work.result !== 'open' && work.result !== 'closed-unmerged') reasons.push('WORK_NOT_OPEN');
    if (!accepts(execution, { kind: 'credential-renewal' }) || execution.held) reasons.push('ACTIVITY_NOT_AUTHORIZED');
    if (lifecycle.state !== 'active') reasons.push('CREDENTIALS_WITHDRAWN');
    if (lifecycle.renewal !== 'enabled') reasons.push('RENEWAL_STOPPED');
    if (!facts.repositoryConfigured) reasons.push('REPOSITORY_NOT_CONFIGURED');
    if (execution.credential?.purpose !== purposeOf(execution)) reasons.push('PURPOSE_MISMATCH');
    if (reasons.length) return { kind: 'refused' as const, reasons };
    const sequence = execution.credentialRenewals.length + 1;
    execution.credentialRenewals.push({ ...blankGrant(), sequence, delivery: null });
    return { kind: 'begun' as const, sequence };
  });
  return result === 'stale' ? { kind: 'refused' as const, reasons: ['EXECUTION_NOT_CURRENT'] } : result;
}

/** Outcome/metadata/delivery of one renewal. Returns whether the lifecycle is still active, so a grant issued after a withdrawal is never delivered. */
export async function recordRenewal(
  session: Session,
  work_id: string,
  executionId: string,
  sequence: number,
  update: Partial<CredentialGrantRecord & { delivery: 'delivered' | 'failed' | 'not-delivered' }>,
) {
  return onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    const renewal = execution.credentialRenewals.find(item => item.sequence === sequence);
    if (!renewal) return 'stale' as const;
    Object.assign(renewal, update);
    return execution.credentialLifecycle.state === 'active' ? ('active' as const) : ('withdrawn' as const);
  });
}

/** No further renewal for this activity (failed/unknown issuance or delivery): recorded, never retried blindly, never a restart. */
export const stopRenewal = (session: Session, work_id: string, executionId: string, code: string) =>
  onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    if (execution.credentialLifecycle.renewal === 'enabled') Object.assign(execution.credentialLifecycle, { renewal: 'stopped', renewalStop: code });
    return 'recorded' as const;
  });

/** Withdrawal commit (end/external wait/cancellation/hold/owner stop): no new delivery or renewal afterwards. The first reason is kept. */
export const withdrawCredentials = (session: Session, work_id: string, executionId: string, reason: CredentialWithdrawal) =>
  onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    const lifecycle = execution.credentialLifecycle;
    if (lifecycle.state === 'withdrawn') return 'already-withdrawn' as const;
    Object.assign(lifecycle, { state: 'withdrawn', withdrawnAt: new Date().toISOString(), reason });
    return 'withdrawn' as const;
  });

const grantRecord = (execution: ExecutionView, grant: 'initial' | number) =>
  grant === 'initial' ? execution.credentialIssuance : execution.credentialRenewals.find(item => item.sequence === grant);

/** Durable revocation intent, committed BEFORE the request is sent. */
export const recordRevocationIntent = (session: Session, work_id: string, executionId: string, grant: 'initial' | number) =>
  onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    const record = grantRecord(execution, grant);
    if (!record) return 'stale' as const;
    record.revocationAttemptedAt = new Date().toISOString();
    return 'recorded' as const;
  });

/** Durable result of the withdraw-credential directive to the live worker. */
export const recordWorkerNotice = (session: Session, work_id: string, executionId: string, notice: string) =>
  onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    execution.credentialLifecycle.workerNotice = notice;
    return 'recorded' as const;
  });

/** Outcome of the single revocation attempt of one known grant. */
export const recordRevocation = (session: Session, work_id: string, executionId: string, grant: 'initial' | number, result: RevocationResult) =>
  onExecution(session, work_id, executionId, { kind: 'credential-grant' }, execution => {
    const record = grantRecord(execution, grant);
    if (!record) return 'stale' as const;
    Object.assign(record, { revocation: result.kind, revocationCode: result.code ?? null });
    return 'recorded' as const;
  });

/**
 * Boot reconciliation of grants a previous controller process held only in memory (spec §8: "valor perdido pode impedir revogação"): every
 * known grant without a revocation outcome becomes `impossible` with its external-validity risk. Nothing is recovered from logs/sessions,
 * no revocation or cessation is claimed, and no impediment, pause or dispatch reason is added because of it.
 */
export async function reconcileLostCredentials(session: Session, live: (executionId: string) => boolean): Promise<number> {
  const index = await readTicketIndex(session);
  let reconciled = 0;
  for (const id of index?.order ?? []) {
    // Grants still held in THIS process's memory (another run/Control in-process) are live, never relabelled.
    const counted = await guardedChange(session, id, notLive(live), work => {
      const execution = work.execution!;
      const lifecycle = lifecycleOf(execution);
      let count = 0;
      for (const grant of [execution.credentialIssuance, ...execution.credentialRenewals]) {
        if (!grant || grant.outcome === 'failed' || grant.outcome === 'not-attempted') continue;
        const until = grant.metadata?.expiresAt ?? `at most one hour after ${grant.requestedAt} (issuance outcome ${grant.outcome})`;
        if (grant.revocation === 'not-attempted' && !grant.risk) {
          grant.risk = `Revocation was not attempted (record from before the active credential lifecycle); the grant may have remained valid externally until ${until}. Expiry is not proof of cessation.`;
          count++;
          continue;
        }
        if (grant.revocation !== null) continue;
        if (grant.revocationAttemptedAt)
          Object.assign(grant, {
            revocation: 'unknown',
            revocationCode: 'REVOCATION_OUTCOME_LOST_AFTER_RESTART',
            risk: `A revocation was attempted at ${grant.revocationAttemptedAt} by a previous controller process whose outcome is unknown; the grant may remain valid externally until ${until}. Not repeated (the value is lost); expiry is not proof of cessation; this alone does not suspend the installation.`,
          });
        else
          Object.assign(grant, {
            revocation: 'impossible',
            revocationCode: 'VALUE_LOST_AFTER_RESTART',
            risk: `The grant value was held only in the memory of a previous controller process and is lost; it cannot be revoked and may remain valid externally (including copies made by code that received it) until ${until}. Expiry is not proof of cessation; this alone does not suspend the installation.`,
          });
        count++;
      }
      if (count && lifecycle.state !== 'withdrawn')
        Object.assign(lifecycle, { state: 'withdrawn', withdrawnAt: new Date().toISOString(), reason: 'controller-restart' });
      return count;
    });
    reconciled += counted === 'stale' ? 0 : counted;
  }
  return reconciled;
}

/** A scope update delivered by this Execution but not yet consumed (delivery alone never proves the Builder consumed it). */
/** A delivery is not consumption: unless this Execution completed, its scope updates are offered again (same concrete text). */
export function reofferUnlessCompleted(work: WorkRecord, executionId: string, outcome: string, at: string) {
  if (outcome !== 'completed')
    for (const update of deliveredBy(work, executionId)) {
      Object.assign(update, { state: 'pending', executionId: null, reoffers: (update.reoffers ?? 0) + 1 });
      work.history.push({ at, event: 'scope-update-reoffered', origin: 'controller-dispatch', scopeUpdateId: update.scopeUpdateId, detail: outcome });
    }
}
const deliveredBy = (work: WorkRecord, executionId: string) =>
  (work.scopeUpdates ?? []).filter(update => update.state === 'delivered' && update.executionId === executionId);
/** The Harness credentials an Execution used (absent: none known): its Builder's and, once it reviewed, its Reviewers'. */
export type EndCredentials = { builder: string | null; reviewers: (string | null)[] };
type HarnessFacts = {
  overage?: true | undefined;
  quotaResetsAt?: string | undefined;
  retryAfterSeconds?: number | undefined;
  usageQuery?: UsageQueryResult | undefined;
  credential?: string | undefined;
  rateStreak?: number | undefined;
  sdkError?: SdkError | undefined;
};
/** The wait facts a quota or rate limit keeps besides its reset and credential: its run, the wait its provider asked for, the usage
 * endpoint's answer and, for a Claude Code rate limit, the SDK error class that ended the session. */
const harnessQuotaFacts = (code: string | null, facts: HarnessFacts) => ({
  ...(facts.rateStreak !== undefined ? { streak: facts.rateStreak } : {}),
  ...(facts.retryAfterSeconds !== undefined ? { retryAfterSeconds: facts.retryAfterSeconds } : {}),
  ...(facts.usageQuery ? { usageQuery: facts.usageQuery } : {}),
  ...(code === harnessRateCode && facts.sdkError ? { sdkError: facts.sdkError } : {}),
});
/** The 429 its cause carries, when the cause is a provider refusal. */
const providerRefusalOf = (cause: InterruptionCause | undefined) =>
  cause?.kind === 'provider-refusal' ? { providerRefusal: { status: cause.status, message: cause.message } } : {};
/** What the Builder's Harness said at the end: paid overage, and for a quota or rate limit its reset, the wait its provider asked for, the
 * usage endpoint's answer, the 429 its cause carries, the Builder's credential and its run; a rate limit keeps the SDK error class that
 * ended the session. */
const harnessEnd = (code: string | null, facts: HarnessFacts, cause?: InterruptionCause) => ({
  ...(facts.overage ? { overage: facts.overage } : {}),
  ...(isHarnessWait(code)
    ? {
        quota: {
          resetsAt: facts.quotaResetsAt ?? null,
          credential: facts.credential ?? null,
          ...harnessQuotaFacts(code, facts),
          ...providerRefusalOf(cause),
        },
      }
    : {}),
});
/** The credentials an end records: its Builder's and, when it held review rounds, its Reviewers'. */
const endCredentials = (credentials: EndCredentials | undefined, execution: ExecutionView) =>
  credentials ? { credentials: [credentials.builder, ...(execution.review?.rounds.length ? credentials.reviewers : [])] } : {};
export const recordEnd = (
  session: Session,
  work_id: string,
  executionId: string,
  outcome: 'completed' | 'failure' | 'question' | 'timeout' | 'stopped',
  code: string | null,
  questionId: string | null = null,
  elapsedMs: number | null = null,
  /** Host-observed preserved session of the Builder (ticket 11); never invented when the completion did not carry it. */
  preserved: NonNullable<ExecutionView['end']>['session'] = null,
  /** What a failed Builder completion carried: its cause; `sessionAbsent` when its worker ended before its session file existed. `mcpCalls`:
   * the calls per MCP server its worker reported; `overage`: a request ran in paid overage. A quota or rate limit's reset, the Builder's
   * credential and the rate limits of that credential right before it (`rateStreak`); `credentials`: the Harness credentials it used. */
  {
    cause,
    sessionAbsent,
    mcpCalls,
    credentials,
    ...harness
  }: {
    cause?: InterruptionCause;
    sessionAbsent?: true;
    mcpCalls?: Record<string, number> | undefined;
    credentials?: EndCredentials;
  } & HarnessFacts = {},
) =>
  recordWrite(session, work_id, executionId, { kind: 'end' }, (execution, work, at) => {
    execution.end = {
      at,
      outcome,
      code,
      cessation: 'not-attempted',
      ...(outcome === 'question' ? { questionId } : {}),
      session: preserved,
      ...(sessionAbsent ? { sessionAbsent: true as const } : {}),
      ...(cause ? { cause } : {}),
      ...(mcpCalls ? { mcpCalls } : {}),
      ...harnessEnd(code, harness, cause),
      ...endCredentials(credentials, execution),
    };
    reofferUnlessCompleted(work, executionId, outcome, at);
    history(work, 'execution-ended', executionId, code ?? outcome);
    // The activity (and its clock) ends here, also for an external wait; a reached timeout is never bypassed by ending.
    if (execution.timing && elapsedMs !== null) {
      execution.timing.duration = { kind: 'measured', elapsedMs, endedAt: at };
      execution.timing.lastActivity = { at, elapsedMs, event: `ended-${outcome}` };
      const overrun = classifyOverrun({ timeoutSeconds: execution.timing.timeoutSeconds, measuredMs: elapsedMs, lowerBoundMs: null });
      execution.timing.overrun = execution.timing.overrun === 'proven' ? 'proven' : overrun;
      if (overrun === 'proven') markTimeout(work, execution, elapsedMs, 'measured', at);
    }
  });

/** Durable timeout record + Work impediment (once): interrupted/blocked for intervention; nothing restarts its clock. */
function markTimeout(work: WorkRecord, execution: ExecutionView, elapsedMs: number, evidence: 'measured' | 'lower-bound', at: string) {
  const timing = execution.timing!;
  timing.overrun = 'proven';
  if (timing.timeout) return;
  timing.timeout = { reachedAt: at, elapsedMs, evidence };
  if (!work.impediments.some(item => item.code === 'EXECUTION_TIMEOUT')) work.impediments.push(timeoutImpediment(timing.timeoutSeconds!, at, evidence));
  work.history.push({
    at,
    event: 'timeout-reached',
    origin: 'controller-clock',
    executionId: execution.executionId,
    detail: `${evidence}:${elapsedMs}ms>=${timing.timeoutSeconds}s`,
  });
}

/** The live timer of THIS process reached the configured timeout of the CURRENT Execution (measured monotonic elapsed value). */
export async function recordTimeout(session: Session, work_id: string, executionId: string, elapsedMs: number) {
  const reached = (work: WorkRecord) => !!work.execution?.timing && timeoutReached(work.execution.timing.timeoutSeconds, elapsedMs);
  return guardedChange(session, work_id, allOf(currentExecution(executionId), reached), work => {
    const execution = work.execution!;
    const timing = execution.timing!;
    const at = new Date().toISOString();
    markTimeout(work, execution, elapsedMs, 'measured', at);
    // The proven value is also the last durable activity of THIS origin: reconciliation after a crash must never lower it.
    if ((timing.lastActivity?.elapsedMs ?? -1) < elapsedMs) timing.lastActivity = { at, elapsedMs, event: 'timeout-reached' };
    return 'recorded' as const;
  });
}

/** Last activity observed by the controller (start, handoff, reviewers, question...): presentation and the proven lower bound after a crash. */
export async function recordActivity(session: Session, work_id: string, executionId: string, event: string, elapsedMs: number) {
  // An activity is recorded only while the started Execution is measured, and never below the last one recorded.
  const inOrder = ({ execution }: WorkRecord) =>
    !!execution?.timing?.startedAt && !execution.timing.duration && (execution.timing.lastActivity?.elapsedMs ?? 0) <= elapsedMs;
  return guardedChange(session, work_id, allOf(currentExecution(executionId), inOrder), work => {
    work.execution!.timing!.lastActivity = { at: new Date().toISOString(), elapsedMs, event };
    return 'recorded' as const;
  });
}

/**
 * Boot reconciliation of durations measured by a previous controller process (spec §5.7): a started Execution without a measured end gets
 * its proven lower bound (last durable observation of ITS origin) and a calendar estimate that is not proof. With a configured timeout, a
 * proven overrun blocks (EXECUTION_TIMEOUT) and an overrun that cannot be excluded blocks automatic resumption (TIMEOUT_OVERRUN_NOT_EXCLUDED).
 * Without timeout the gap is only observability. Never zero; never compared with this process's monotonic origin.
 */
export async function reconcileDurations(session: Session, live: (executionId: string) => boolean): Promise<number> {
  const index = await readTicketIndex(session);
  let reconciled = 0;
  for (const id of index?.order ?? []) {
    const unmeasured = ({ execution }: WorkRecord) => Boolean(execution!.timing?.startedAt) && !execution!.timing!.duration;
    const counted = await guardedChange(session, id, allOf(notLive(live), unmeasured), work => {
      const execution = work.execution!;
      const timing = execution.timing!;
      const now = new Date().toISOString();
      // A durable timeout measurement is evidence of ITS origin; the lower bound never discards it.
      const provenMs = Math.max(timing.lastActivity?.elapsedMs ?? 0, timing.timeout?.elapsedMs ?? 0);
      const estimate = Date.parse(now) - Date.parse(timing.startedAt!);
      timing.duration = { kind: 'lower-bound', provenMs, calendarEstimateMs: Number.isFinite(estimate) && estimate >= 0 ? estimate : null, reconciledAt: now };
      const overrun = classifyOverrun({ timeoutSeconds: timing.timeoutSeconds, measuredMs: null, lowerBoundMs: provenMs });
      if (overrun === 'proven') markTimeout(work, execution, provenMs, 'lower-bound', now);
      else if (timing.overrun !== 'proven') {
        timing.overrun = overrun;
        if (overrun === 'not-excludable' && !work.impediments.some(item => item.code === 'TIMEOUT_OVERRUN_NOT_EXCLUDED'))
          work.impediments.push(overrunNotExcludedImpediment(timing.timeoutSeconds!, now));
      }
      work.history.push({
        at: now,
        event: 'duration-reconciled',
        origin: 'controller-clock',
        executionId: execution.executionId,
        detail: `lower-bound:${provenMs}ms:${overrun}`,
      });
      return 1;
    });
    reconciled += counted === 'stale' ? 0 : counted;
  }
  return reconciled;
}

/** Ticket 48: what the Host observed when a Builder that ended its budget had ceased (its checkout fingerprint). */
export type BudgetEndObservation = {
  atEnd: CheckoutFingerprint | null;
  /** v2 ticket 06 (decision 2a): the Work branch on `origin` after the boot ceased, when the sandbox keeps no disk; progress is then decided from `origin` alone. */
  origin?: OriginObservation;
};

/** Slot is released only after confirmed cessation of the Execution's own boot (spec §5.3: "Slot só após cessação"). */
export async function releaseAfterCessation(
  session: Session,
  work_id: string,
  executionId: string,
  cessation: 'confirmed' | 'unconfirmed',
  budgetEnd?: BudgetEndObservation,
) {
  return guardedChange(
    session,
    work_id,
    allOf(currentExecution(executionId), work => Boolean(work.execution!.end)),
    async (work, tx) => {
      const at = new Date().toISOString();
      const execution = work.execution!;
      execution.end!.cessation = cessation;
      write(execution, { kind: 'cessation-release' }, at);
      if (budgetEnd && execution.end!.code === budgetExhaustedCode) {
        // Ticket 48: progress is decided from the Host's two fingerprints only (start recorded at preparation, end after the clean stop).
        if (budgetEnd.origin && execution.origin) execution.origin.atEnd = budgetEnd.origin;
        const progress = budgetEnd.origin
          ? originProgress(execution.origin?.atStart ?? null, budgetEnd.origin)
          : budgetEndProgress(execution.checkout?.atStart ?? null, budgetEnd.atEnd);
        execution.checkout = { atStart: execution.checkout?.atStart ?? null, atEnd: budgetEnd.atEnd, progress };
        work.history.push({
          at: new Date().toISOString(),
          event: 'budget-end-observed',
          origin: 'controller-budget',
          executionId,
          detail: (progress.kind === 'progress'
            ? `progress:${progress.commits ? 'commits' : ''}${progress.commits && progress.checkout ? '+' : ''}${progress.checkout ? 'checkout' : ''}`
            : progress.kind === 'none'
              ? 'no-progress'
              : `unknown:${progress.code}`
          ).slice(0, 512),
        });
      }
      if (cessation !== 'confirmed') return 'kept' as const;
      applyConfirmedCessation(work, execution, await slotsOf(tx, execution), at, { returned: true, installation: await installationIn(tx) });
      return 'released' as const;
    },
  );
}

/**
 * Inside a commit, after CONFIRMED cessation of an ended Execution (shared by the live release and the boot reconciliation, ticket 26): the
 * Slot is released and the outcome decides the queue — question/timeout/stopped keep the same position; completed consumes the scope updates
 * it delivered and requeues for pending ones (ticket 11); a transient failure becomes ONE operational recovery; any other returned failure
 * is recovered once or blocks visibly (acceptance finding A9, `settleReturnedFailure`, whose answer is returned).
 */
export function applyConfirmedCessation(
  work: WorkRecord,
  execution: ExecutionView,
  occupancy: SlotOccupancy,
  /** The instant of the commit: the Slot's release and every effect that follows it. */
  at: string,
  /** `returned`: the Execution itself returned its end (live); false for an end the boot reconciliation decided for an interrupted one. */
  options: { returned: boolean; installation?: Installation },
): 'recovery' | 'blocked' | null {
  const executionId = execution.executionId;
  let answered: 'recovery' | 'blocked' | null = null;
  const end = execution.end!;
  end.cessation = 'confirmed';
  write(execution, { kind: 'cessation-confirmed' }, at, occupancy);
  registerSuccessOf(options.installation, end, at);
  registerCancelledWait(options.installation, work, execution, end, at);
  // A Question wait occupies no Slot: the Work returns to its SAME category/position; its impediment (until answered) still blocks.
  // A timeout keeps the same position too, blocked by its EXECUTION_TIMEOUT impediment until an explicit decision.
  if (end.outcome === 'question' || end.outcome === 'timeout') work.queue = { ...work.queue, pending: true };
  // A COMPLETED Execution with confirmed cessation consumed the scope updates it delivered; anything still pending (accepted during the
  // activity) waited for it to cease and is the next safe activation's.
  if (end.outcome === 'completed')
    for (const update of deliveredBy(work, executionId)) {
      Object.assign(update, { state: 'consumed', consumedAt: at, consumption: 'execution-completed' });
      work.history.push({
        at,
        event: 'scope-update-consumed',
        origin: 'controller-dispatch',
        scopeUpdateId: update.scopeUpdateId,
        detail: executionId,
      });
    }
  if (end.outcome === 'completed' && pendingScope(work).length) work.queue = { ...work.queue, pending: true };
  // Ticket 26: a clean administrative stop continues in a new Execution without a recovery charge; a transient operational failure comes
  // back through the queue as ONE operational recovery after its persisted wait (same commit as the cessation, never lost by a crash).
  if (end.outcome === 'stopped') work.queue = { ...work.queue, pending: true };
  // Ticket 25: a cancelled Work never comes back through the queue (no recovery, no continuation).
  // Ticket 48: a Builder budget end WITH Host-observed progress continues on its own counter; without (or unknown) progress it recovers.
  const progress = execution.checkout?.progress ?? null;
  if (end.outcome === 'failure' && end.code === budgetExhaustedCode && progress?.kind === 'progress' && !work.cancellation) {
    applyContinuationRequest(work, {
      executionId,
      code: end.code,
      at,
      detail: `${end.code}:progress:${progress.commits ? 'commits' : ''}${progress.commits && progress.checkout ? '+' : ''}${progress.checkout ? 'checkout' : ''}`,
    });
  } else if (end.outcome === 'failure' && !work.cancellation && waitsAfterFailure(work, execution, end, at, options.installation)) {
    // The failure waits by itself: an operational recovery, or the Harness quota's reset.
    answered = 'recovery';
  } else answered = settleReturnedFailure(work, execution, at, options.returned);
  history(work, 'slot-released', executionId);
  settleCancelled(work, at);
  return answered;
}

/** An Execution that went through without a limit of its credentials starts their sequences of rate limits over; the waits running stay. */
function registerSuccessOf(installation: Installation | undefined, end: NonNullable<ExecutionView['end']>, at: string) {
  if (installation && end.credentials && !isHarnessWait(end.code)) registerHarnessSuccess(installation, end.credentials, at);
}

/** The wait of a credential is the Installation's, not the Work's: a limit that ended the Execution of a Work already cancelled is registered all the same. */
function registerCancelledWait(
  installation: Installation | undefined,
  work: WorkRecord,
  execution: ExecutionView,
  end: NonNullable<ExecutionView['end']>,
  at: string,
) {
  if (!installation || !work.cancellation || end.outcome !== 'failure' || !isHarnessWait(end.code)) return;
  registerHarnessFailure(installation, { executionId: execution.executionId, code: end.code!, quota: end.quota ?? execution.held?.quota, at });
}

/** A failed end that comes back by itself after a wait: a transient failure as ONE operational recovery, or the Harness wait at its end. */
function waitsAfterFailure(
  work: WorkRecord,
  execution: ExecutionView,
  end: NonNullable<ExecutionView['end']>,
  at: string,
  installation: Installation | undefined,
): boolean {
  // A review round the Harness quota or rate limit stopped held its reset and credential: its end is the boot reconciliation's.
  if (isHarnessWait(end.code))
    applyHarnessWait(work, { executionId: execution.executionId, code: end.code!, quota: end.quota ?? execution.held?.quota, at }, installation);
  else if (classifyInterruption(end.code).kind === 'recoverable')
    applyRecoveryRequest(work, { executionId: execution.executionId, code: end.code ?? 'CONTROLLER_CRASH', at });
  else return false;
  return true;
}

/**
 * Acceptance finding A9: a returned failure that is not transient never leaves the Work open with nothing to do. Part B: when the
 * Execution itself returned it (`returned`), ONE operational recovery is requested at once through ticket 26's ordinary path (persisted
 * wait, one `recoveries` unit at the confirmed start, the usual limit impediment when exhausted) unless `returnedFailureRecovery` says the
 * failure is deterministic or repeated. Otherwise it becomes the visible `RECOVERY_BLOCKED` of a blocked recovery, with the failure code,
 * a stable reference and ticket 41's explicit override as its exit (`resume --override-blocked-recovery <reference>`).
 */
function settleReturnedFailure(work: WorkRecord, execution: ExecutionView, at: string, returned: boolean): 'recovery' | 'blocked' | null {
  const code = blocksReturnedFailure({
    result: work.result,
    cancelling: Boolean(work.cancellation),
    pendingRecovery: Boolean(work.pendingRecovery),
    impediments: work.impediments,
    end: execution.end!,
    decided: Boolean(execution.blockedRequest),
  });
  if (!code) return null;
  const decision = returned
    ? returnedFailureRecovery({ code, previous: work.previousExecutions?.at(-1)?.end ?? null, publication: Boolean(execution.request.publication) })
    : { kind: 'block' as const, why: 'reconciled' as const };
  if (decision.kind === 'recover') {
    applyRecoveryRequest(work, { executionId: execution.executionId, code, at, reason: `returned-failure:${code}` });
    return 'recovery';
  }
  const reference = blockedRequestReference(
    blockedRequestToken({ invocationId: execution.invocationId, records: [], executionId: execution.executionId }),
    code,
  );
  // Assigned as a new object: a doc value assigned then mutated in place is not what the commit persists.
  execution.blockedRequest = { reference, code, questionId: null, records: [], at, cause: 'returned-failure', override: null };
  work.impediments.push(blockedFailureImpediment(work.work_id, reference, code, at, decision.why, execution.end?.cause));
  history(work, 'recovery-blocked', execution.executionId, code);
  return 'blocked';
}

/** What a hold keeps beside its code: the Sandbox's detail of a refusal (bounded), and a quota wait's reset and credential. */
const heldFacts = (detail: string | undefined, quota: HarnessWait | undefined) => ({
  ...(detail ? { detail: detail.slice(0, 512) } : {}),
  ...(quota ? { quota } : {}),
});

/**
 * Explicit, durable hold: the Execution stops advancing, keeps its Slot (no proof of non-start/cessation) and is never retried
 * automatically. Operator recovery is ticket 26.
 */
export async function holdExecution(
  session: Session,
  work_id: string,
  executionId: string,
  code: string,
  nextStep: string,
  /** Proven non-start (no worker was ever activated): the reservation is released without consumption; the hold still blocks retry. */
  provenNonStart = false,
  /** Ticket 50: the Sandbox's detail of a refusal (changed identity fields, divergent seed file), shown with the block. */
  detail?: string,
  /** A review round stopped by the Harness quota or rate limit: the reset, credential and run its wait takes. */
  quota?: HarnessWait,
) {
  const written = await recordWrite(session, work_id, executionId, { kind: 'hold' }, (execution, work, at) => {
    // The hold copies the phase the record carries, which the write never changes.
    execution.held = { code, phase: execution.dispatch.phase, at, nextStep, ...heldFacts(detail, quota) };
    // An explicit hold means the outcome is unknown: the scope changes it delivered are offered again, not lost.
    for (const update of deliveredBy(work, executionId)) {
      Object.assign(update, { state: 'pending', executionId: null, reoffers: (update.reoffers ?? 0) + 1 });
      work.history.push({ at, event: 'scope-update-reoffered', origin: 'controller-dispatch', scopeUpdateId: update.scopeUpdateId, detail: code });
    }
    if (provenNonStart) releaseReservation(work, execution, at);
    // The event keeps the code and, when the caller gave it, the detail (masked and bounded by the caller).
    history(work, 'execution-held', executionId, (detail ? `${code}: ${detail}` : code).slice(0, 512));
  });
  return written.kind === 'advanced' ? ('held' as const) : ('stale' as const);
}

/** What a reservation released before its start records: the hold code, the next step and the history detail. */
export type ReleasedBeforeStart = { code: string; nextStep: string; detail: string };

/**
 * The reservation the table releases before its start: the record's pair is the origin its `release-before-start` row declares, and the phase
 * is the one the row keeps. A record whose start was confirmed is never in it: the confirmed start records `started` in the same commit, so
 * the state alone says it, and every caller declares this guard instead of writing the state by hand.
 */
export const unstartedReservation = (work: Pick<WorkRecord, 'execution'>): boolean =>
  Boolean(work.execution) && accepts(work.execution!, { kind: 'release-before-start' });

/**
 * The release of a reservation that never started, applied inside a commit the caller already holds: the pair comes from the table — the
 * `release-before-start` row, in the phase the record carries — and the effects follow it: the Slot goes back, the hold record says why, the
 * reserved budget is released without consumption, and the Work returns to its queue turn. `also` records what the caller adds, before the
 * turn. A record the table does not accept is `stale`, and nothing of the release is written: another process changed it.
 */
export async function releaseUnstarted(
  execution: ExecutionView,
  work: WorkRecord,
  at: string,
  tx: WorkTx,
  released: ReleasedBeforeStart,
  also?: (work: WorkRecord, at: string) => void,
): Promise<'released' | 'stale'> {
  if (write(execution, { kind: 'release-before-start' }, at, await slotsOf(tx, execution)) === 'stale') return 'stale';
  execution.held = { code: released.code, phase: execution.dispatch.phase, at, nextStep: released.nextStep };
  // Non-start proven (refused before any worker request, own boot ceased): no consumption.
  releaseReservation(work, execution, at);
  also?.(work, at);
  work.queue = { ...work.queue, pending: true };
  history(work, 'execution-released', execution.executionId, released.detail);
  settleCancelled(work, at);
  return 'released';
}

/** One commit of the release before the start: `releaseUnstarted` applies the table's row inside it. */
async function releaseCommit(
  session: Session,
  work_id: string,
  executionId: string,
  released: ReleasedBeforeStart,
  also?: (work: WorkRecord, at: string) => void,
): Promise<WriteResult> {
  return commitOnCurrent(session, work_id, executionId, workExists, async (execution, work, at, tx) => {
    if ((await releaseUnstarted(execution, work, at, tx, released, also)) === 'stale') return { kind: 'stale' as const };
    return { kind: 'advanced' as const, execution: committedRecord(execution) };
  });
}

/** Activation refused by revalidation BEFORE any worker request, after the own boot ceased: release Slot, Work back to its FIFO turn. */
export async function releaseBeforeStart(session: Session, work_id: string, executionId: string, reasons: string[], code = 'ACTIVATION_REVALIDATION_REFUSED') {
  const released = await releaseCommit(session, work_id, executionId, { code, nextStep: reasons.join(', '), detail: reasons.join(',') });
  return released.kind === 'advanced' ? ('released' as const) : ('stale' as const);
}

/**
 * Activation refused BEFORE any credential/worker request because its resumption context is insufficient: the Work cannot be resumed with
 * what the Factory can assemble. After the own boot ceased, the Slot and the budget reservation are released (proven non-start) and the Work
 * keeps its queue position, blocked by an explicit impediment. Never an empty continue/recovery.
 */
export async function blockBeforeStart(
  session: Session,
  work_id: string,
  executionId: string,
  code: ImpedimentCode,
  nextStep: string,
  /** What else the block records on the Work, in the same commit. */
  mark?: (work: WorkRecord, at: string) => void,
) {
  const blocked = await releaseCommit(session, work_id, executionId, { code, nextStep, detail: code }, (record, since) => {
    if (!record.impediments.some(item => item.code === code)) record.impediments.push(impediment({ code, scope: 'work', since, nextStep }));
    mark?.(record, since);
  });
  return blocked.kind === 'advanced' ? ('blocked' as const) : ('stale' as const);
}

/** Lifts the `ORIGIN_BASE_ABSENT` block recorded for `branch` (its branch back on `origin`, or the Work no longer starting over it). */
export async function liftBaseAbsent(session: Session, work_id: string, branch: string) {
  return guardedChange(
    session,
    work_id,
    work => work.baseAbsent?.branch === branch,
    work => {
      work.baseAbsent = null;
      work.impediments = work.impediments.filter(item => item.code !== 'ORIGIN_BASE_ABSENT');
      return 'lifted' as const;
    },
  );
}

import type { BootRef, EnvironmentRef } from '../../sandbox/index.js';
import type {
  AccessDependencies,
  ExecutionPorts,
  ExecutionView,
  OriginObservation,
  RecoveryRecord,
  RecoveryView,
  RuntimeInventory,
  StartObservation,
  AdapterExecutionPorts,
} from '../types.js';
import { recordLossFrom } from './loss.js';
import { recordNotesOf } from './builder-notes.js';
import { readOriginTip } from './origin-read.js';
import { recordBootEnd } from './boot-swap.js';
import { bootLossCause, contactLostCode } from '../rules/boot-rotation.js';
import { channelUnrecoverableCode } from '../rules/channel-report.js';
import type { BuilderNotesObservation, QuestionObservation } from '../../workers/index.js';
import { blockedRequestReference, harnessOf } from '../../contracts/index.js';
import { classifyOverrun, overrunNotExcludedImpediment, timeoutImpediment } from '../rules/budget.js';
import {
  blockedRequestImpediment,
  blockedRequestToken,
  blockedStartImpediment,
  blockingStartRefusal,
  classifyInterruption,
  developerDecidesBlock,
  endDecision,
  interruptionSettlement,
  waitsAfterProvenAbsence,
  observedCessation,
  preparationCessation,
  recoveryImpediment,
  reviewerCredentialCode,
  reviewerCredentialImpediment,
  reviewerProviderRefusedCode,
  reviewerProviderRefusedImpediment,
  reviewerRetryLimitCode,
  reviewerRetryLimitImpediment,
  startDecision,
  withoutCessationBlock,
  automaticStartRemedy,
} from '../rules/recovery.js';
import { credentialRefusedRoles, providerRefusals, settleInterruptedReviews } from '../rules/review-recovery.js';
import { applyBootDeferral, applyRecoveryRequest } from './recovery-request.js';
import { interruptedEnd, questionRecordFound, recoveredQuestionDecision } from '../rules/questions.js';
import { allOf, currentExecution, guardedChange, readTicketIndex, readWork, type WorkRecord } from './work-record.js';
import {
  applyConfirmedCessation,
  consumeReservation,
  reofferUnlessCompleted,
  releaseReservation,
  heldSlotsOf,
  settleCancelled,
  slotsOf,
  spendRefusedAttempt,
} from './execution.js';
import { onAdapter, recordedSandbox } from './adapters.js';
import { accepts, write } from './execution-record.js';
import { intactRequest, questions, recordQuestionDocument } from './questions.js';
import { pendingReviewerReservations, settleReviewerReservations } from './review-recovery.js';
import { recoverInternalLosses } from './self-recovery.js';
import { blockUnexpectedFailure } from './unexpected-failure-block.js';
import type { Session } from './store.js';

// Ticket 26 (spec §5.2-5.4/§11.4): boot reconciliation of interrupted Executions — own survivors are stopped, never adopted; the start is
// established from durable evidence (receipt) only after the host confirmed cessation; capacity and budget follow the proven facts.

type Inventory = 'empty' | 'unknown' | RuntimeInventory;
/** Ticket 27: reads of the Records question facet per reconciliation while it is transiently unavailable. */
const questionObservationAttempts = 3;
type Cessation = RecoveryRecord['cessation'];
export type RecoveryDeps = {
  session: Session;
  ports: AdapterExecutionPorts;
  controllerRunId: string;
  inventory: Inventory;
  live(executionId: string): boolean;
  /** Final review, must-fix 1: Control's reads of `origin`, for the loss of a boot that ended while the controller was down. */
  access?: Pick<AccessDependencies, 'repositories' | 'repository'>;
};

/** Whether the Work records the loss of this boot. */
const lossRecordedOf = (work: Pick<WorkRecord, 'losses'>, execution: ExecutionView, boot: string) =>
  work.losses?.some(item => item.executionId === execution.executionId && item.boot === boot) ?? false;
/** Whether the Work's boot ledger already holds this boot. */
const bootInLedger = (work: Pick<WorkRecord, 'bootLedger'>, boot: string) => (work.bootLedger ?? []).some(item => item.boot === boot);
/** Whether the preservation gate accepted the boot of this Execution: the reconciliation owes it no loss. */
function preservedBoot(work: Pick<WorkRecord, 'preservation'>, execution: ExecutionView, boot: string): boolean {
  const preserved = work.preservation;
  return preserved?.boot === boot && preserved.executionId === execution.executionId && execution.preservationGate?.attempts.at(-1)?.outcome === 'accepted';
}

/**
 * The boot of an interrupted Execution (ADR 0011: every boot starts from the branch), when a Builder may have worked in it and no
 * preservation gate confirmed that boot. The reconciliation ends such a boot without being able to inspect it, so whatever it held beyond
 * `origin` is a loss. A loss the live path recorded whose boot has no ledger entry only awaits that entry. Null otherwise (the Execution
 * names no adapter, or one no longer configured; no activation was requested; the gate accepted there; or the boot is already in the
 * ledger).
 */
export function unconfirmedBoot(
  /** Whether the Sandbox of the Execution's adapter can be asked; when it cannot, what its boot held is never claimed lost. */
  recorded: boolean,
  work: Pick<WorkRecord, 'preservation' | 'losses' | 'bootLedger'>,
  execution: ExecutionView,
): {
  boot: string;
  environment: string | null;
  /** What the live check before the stop had found, when one was made. */
  checked: string | null;
  /** The cause the live check recorded for that loss, when it refused: the refusal code with its observation code. */
  cause: string | null;
  /** The Work already records the loss of this boot; only its ledger entry is missing. */
  lossRecorded: boolean;
} | null {
  const boot = execution.dispatch.boot;
  if (!recorded || !boot || (['reserved', 'prepared', 'booted'].includes(execution.dispatch.phase) && !execution.start)) return null;
  if (preservedBoot(work, execution, boot)) return null;
  const check = execution.bootEndCheck?.boot === boot ? execution.bootEndCheck : null;
  const lossRecorded = lossRecordedOf(work, execution, boot);
  if (lossRecorded && bootInLedger(work, boot)) return null;
  if (!lossRecorded && checkStands(execution, check)) return null;
  return { boot, environment: execution.dispatch.environment, checked: check?.reason ?? null, cause: checkCause(check), lossRecorded };
}

/** The live check of the boot stands: a finding other than unpublished, unless an unrecoverable channel is a loss by itself. */
const checkStands = (execution: ExecutionView, check: ExecutionView['bootEndCheck'] | null) =>
  check !== null && check !== undefined && check.outcome !== 'unpublished' && execution.end?.code !== channelUnrecoverableCode;

/** An Execution that still needs reconciliation: it may hold a Slot, a reservation or an activity whose cessation was never confirmed. */
export function unsettled(execution: ExecutionView | null | undefined): execution is ExecutionView {
  if (!execution || execution.state === 'released') return false;
  if (execution.state === 'ended') return execution.slot.held || execution.end?.cessation !== 'confirmed';
  return true;
}

/** The environment's current boot (published before any manager actuation) observed by the host; an active one is stopped, never adopted. */
async function observeCurrent(ports: ExecutionPorts['sandbox'], environment: EnvironmentRef, reason: string, prefix: string): Promise<Cessation> {
  if (!ports.observe) return { result: 'unconfirmed', basis: 'observe-not-composed', environment, boot: null };
  const observed = observedCessation(await ports.observe({ environment }).catch(() => null), prefix);
  if (observed.kind === 'stop') return stopBoot(ports, environment, observed.boot, reason);
  return { result: observed.result, basis: observed.basis, environment, boot: observed.boot };
}
async function stopBoot(ports: ExecutionPorts['sandbox'], environment: EnvironmentRef, boot: BootRef, reason: string): Promise<Cessation> {
  const stopped = await ports
    .stop({ environment, boot, reason })
    .catch(() => ({ status: 'indeterminate' as const, cessationConfirmed: false as const, code: 'STOP_UNAVAILABLE' }));
  return stopped.cessationConfirmed
    ? { result: 'confirmed', basis: 'sandbox-stop', environment, boot }
    : { result: 'unconfirmed', basis: `sandbox-stop:${'code' in stopped ? stopped.code : 'UNCONFIRMED'}`, environment, boot };
}

/**
 * Host cessation of the Execution's own activity (spec §5.4): boot/VMM/worker/subprocesses live in the boot's supervised group, so the
 * Sandbox host stop/observe path is the proof — never a PID, an abort, a closed channel or an expired token. Works without the old owner.
 * A preparation in flight (`reserved`) is never ASSUMED ceased: its host subprocesses run outside any supervised group, so cessation needs
 * the host evidence that none can still run — no own environment yet, or an environment observed complete (its disk work finished before
 * `ready`), and the repository's Git cache not left in preparation (its git commands run under the cache's own lock).
 */
export async function ceaseOwn(
  ports: ExecutionPorts['sandbox'],
  execution: ExecutionView,
  inventory: Inventory,
  work: Pick<WorkRecord, 'work_id' | 'repository'>,
  reason: string,
): Promise<Cessation> {
  const phase = execution.dispatch.phase;
  if (phase === 'reserved') {
    const preparation = preparationCessation({ inventory, workId: work.work_id, repositoryId: work.repository.repositoryId });
    if (preparation.kind === 'observe') return observeCurrent(ports, preparation.environment as EnvironmentRef, reason, 'preparation:');
    return { result: preparation.result, basis: preparation.basis, environment: null, boot: null };
  }
  const environment = execution.dispatch.environment as EnvironmentRef | null;
  if (!environment) return { result: 'unconfirmed', basis: 'environment-not-recorded', environment: null, boot: null };
  const boot = execution.dispatch.boot as BootRef | null;
  // Start may have been in flight without its boot recorded: observe the environment's current boot.
  return boot ? stopBoot(ports, environment, boot, reason) : observeCurrent(ports, environment, reason, '');
}

/**
 * Cessation through the adapter the Execution names; one that names none, or one the configuration no longer lists, is never stopped
 * through a guessed one: unconfirmed.
 */
async function ceaseOnRecorded(deps: Omit<RecoveryDeps, 'live'>, execution: ExecutionView, work: WorkRecord, reason: string): Promise<Cessation> {
  const { sandbox, unreachable } = recordedSandbox(deps.ports, execution);
  if (sandbox) return ceaseOwn(sandbox, execution, deps.inventory, work, reason);
  const basis = unreachable === 'SANDBOX_ADAPTER_NOT_CONFIGURED' ? 'adapter-not-configured' : 'adapter-not-recorded';
  return { result: 'unconfirmed', basis, environment: execution.dispatch.environment, boot: execution.dispatch.boot };
}
/** The adapter whose storage holds an inventoried environment: an entry that names none is the first adapter's. */
const inventoriedAdapter = (ports: AdapterExecutionPorts, entry: { adapter?: string }) => entry.adapter ?? ports.sandboxes[0]!.adapter;

/** Whether the start decision needs the receipt facet of Workers.observe (activation was requested, no start confirmed). */
const needsReceipt = (execution: ExecutionView) => !execution.start && !['reserved', 'prepared', 'booted'].includes(execution.dispatch.phase);

export async function observeReceipt(ports: Pick<ExecutionPorts, 'workers'>, workId: string, execution: ExecutionView): Promise<StartObservation | null> {
  if (!ports.workers.observeStart) return null;
  return ports.workers
    .observeStart({ workId, executionId: execution.executionId, invocationId: execution.invocationId })
    .catch(() => ({ kind: 'uncertain' as const, code: 'START_OBSERVATION_FAILED' }));
}

const addImpediment = (work: WorkRecord, impediment: WorkRecord['impediments'][number]) => {
  if (!work.impediments.some(item => item.code === impediment.code)) work.impediments.push(impediment);
};

/** A start discovered after the fact was not measured by any live clock: its duration is a lower bound and an overrun cannot be excluded. */
function boundDiscoveredDuration(work: WorkRecord, execution: ExecutionView, recordedAt: string, now: string) {
  const timing = execution.timing;
  if (!timing || timing.duration) return;
  timing.startedAt ??= recordedAt;
  const estimate = Date.parse(now) - Date.parse(timing.startedAt);
  const provenMs = timing.lastActivity?.elapsedMs ?? 0;
  timing.duration = { kind: 'lower-bound', provenMs, calendarEstimateMs: Number.isFinite(estimate) && estimate >= 0 ? estimate : null, reconciledAt: now };
  const overrun = classifyOverrun({ timeoutSeconds: timing.timeoutSeconds, measuredMs: null, lowerBoundMs: provenMs });
  timing.overrun = overrun;
  if (overrun === 'proven') {
    timing.timeout ??= { reachedAt: now, elapsedMs: provenMs, evidence: 'lower-bound' };
    addImpediment(work, timeoutImpediment(timing.timeoutSeconds!, now, 'lower-bound'));
  } else if (overrun === 'not-excludable') addImpediment(work, overrunNotExcludedImpediment(timing.timeoutSeconds!, now));
  work.history.push({
    at: now,
    event: 'duration-reconciled',
    origin: 'controller-clock',
    executionId: execution.executionId,
    detail: `lower-bound:${provenMs}ms:${overrun}`,
  });
}

/**
 * The history entry of the periodic probe that proved an Unconfirmed start absent (nothing else records a probe): only a settlement the
 * proof led to (anything but `kept`, which leaves the Hold unproven) records it.
 */
function recordProbeProof(work: WorkRecord, execution: ExecutionView, input: Pick<RecoveryRecord, 'trigger' | 'decision'>, at: string) {
  if (input.trigger !== 'probe' || input.decision === 'kept') return;
  work.history.push({
    at,
    event: 'unconfirmed-start-probed',
    origin: 'controller-recovery',
    executionId: execution.executionId,
    detail: `${execution.held?.code ?? 'START_UNCONFIRMED'}: inventory proved the Sandbox absent; nothing charged`.slice(0, 512),
  });
}

/**
 * ONE commit settling an interrupted Execution after the host observation (spec §3.4 "Confirmar efeito/cessação"): the recorded old evidence
 * is incorporated explicitly; a complete receipt confirms the start and its single consumption; proven non-start releases the reservation; an
 * uncertain start keeps it; the Slot is released only with confirmed cessation; a transient failure becomes ONE operational recovery.
 */
export async function settleInterruption(
  session: Session,
  input: {
    work_id: string;
    executionId: string;
    cessation: Cessation;
    observation: StartObservation | null;
    trigger: RecoveryRecord['trigger'];
    controllerRunId: string;
    /** Ticket 28: receipt observations of reviewer retry attempts whose recoveries reservation is outstanding (by invocation). */
    reviewerReceipts?: Record<string, StartObservation>;
    /** Ticket 27: the Builder's preserved `ask_user` request of this invocation (Records), when its notification/ACK may have been lost. */
    question?: QuestionObservation | null;
    /** The Notas do Builder the Execution preserved: an Execution this settlement ends as a loss publishes them. */
    notes?: BuilderNotesObservation | null;
  },
): Promise<RecoveryRecord['decision'] | 'stale'> {
  return guardedChange(
    session,
    input.work_id,
    allOf(currentExecution(input.executionId), work => unsettled(work.execution)),
    async (work, tx) => {
      const execution = work.execution!;
      const now = new Date().toISOString();
      let questionNote: string | null = questionNoteOf(input.question);
      const found: RecoveryRecord['found'] = {
        state: execution.state,
        phase: execution.dispatch.phase,
        held: execution.held?.code ?? null,
        end: execution.end ? `${execution.end.outcome}:${execution.end.code ?? ''}` : null,
        origin: execution.timing?.origin ?? null,
      };
      const record = async (start: RecoveryRecord['start'], decision: RecoveryRecord['decision'], code: string | null) => {
        // Assigned as a new array: a doc value assigned then mutated in place is not what the commit persists.
        execution.recovery = [
          ...(execution.recovery ?? []),
          {
            at: now,
            controllerRunId: input.controllerRunId,
            trigger: input.trigger,
            found,
            cessation: input.cessation,
            start,
            decision,
            code,
            ...(questionNote ? { question: questionNote } : {}),
          },
        ];
        recordProbeProof(work, execution, { trigger: input.trigger, decision }, now);
        work.history.push({
          at: now,
          event: 'execution-reconciled',
          origin: 'controller-recovery',
          executionId: execution.executionId,
          detail: `${decision}${code ? `:${code}` : ''}; cessation ${input.cessation.result} (${input.cessation.basis}); start ${start.kind}`,
        });
        // Ticket 25: a cancelled Work is never requeued by its reconciliation; its cancellation ceases once nothing of it can act.
        settleCancelled(work, now);
        // An internal loss this settlement found is lifted in the same commit: the Work resumes without ever waiting on it.
        await recoverInternalLosses(tx, work, /* running: this commit settles the Execution */ false, now);
        return decision;
      };
      const preActivation = ['reserved', 'prepared', 'booted'].includes(execution.dispatch.phase) && !execution.start;
      const observed = input.observation;
      // A discovered receipt must be THIS Execution's (identity of the invocation the Control reserved), never another one's.
      const matching =
        observed?.kind === 'receipt' &&
        observed.receipt.workId === input.work_id &&
        observed.receipt.executionId === execution.executionId &&
        observed.receipt.invocationId === execution.invocationId;
      let start = startDecision({
        confirmed: execution.start,
        phase: execution.dispatch.phase,
        cessation: input.cessation.result,
        observation: startObservationOf(observed, matching),
      });
      // A preserved ask_user request (or a found record) proves a worker ran: never "not started" by the missing receipt alone.
      const askedEvidence = input.question?.kind === 'question' || (input.question?.kind === 'uncertain' && questionRecordFound(input.question.code));
      if (start.kind === 'not-started' && askedEvidence) start = { kind: 'uncertain', code: 'QUESTION_WITHOUT_START_RECEIPT' };
      const settlement = interruptionSettlement({
        cessation: input.cessation.result,
        preActivation,
        start,
        heldCode: execution.held?.code ?? null,
        previousWait: work.bootDeferral,
      });
      if (settlement.decision === 'kept') {
        // Local uncertainty: this Work keeps its Slot and is blocked; independents with proven capacity may proceed.
        addImpediment(work, recoveryImpediment('RECOVERY_CESSATION_UNCONFIRMED', input.cessation.basis, now));
        if (settlement.releaseReservation) releaseReservation(work, execution, now);
        if (accepts(execution, { kind: 'recovery-held' })) {
          write(execution, { kind: 'recovery-held' }, now);
          execution.held = {
            code: 'RECOVERY_CESSATION_UNCONFIRMED',
            phase: execution.dispatch.phase,
            at: now,
            nextStep: 'Cessation of the own activity is not confirmed; no substitute starts.',
          };
        }
        return record(settlement.start, settlement.decision, settlement.code);
      }
      // This boot's host evidence confirms the cessation: an earlier unconfirmed-cessation block is lifted (the evidence is in `recovery[]`).
      work.impediments = withoutCessationBlock(work.impediments);
      // Ticket 28: an outstanding reviewer retry reservation follows the same start evidence — a receipt consumes it once, a complete listing
      // without one releases it; an uncertain start keeps it and blocks the Work for a decision (never consumed or released by guess).
      const reviewerSettlement = settleReviewerReservations(work, execution, {
        cessation: 'confirmed',
        receipt: invocationId => {
          const seen = input.reviewerReceipts?.[invocationId];
          if (seen?.kind === 'receipt')
            return seen.receipt.invocationId === invocationId && seen.receipt.executionId === execution.executionId
              ? { kind: 'receipt', id: seen.receipt.id }
              : { kind: 'uncertain', code: 'START_RECEIPT_MISMATCH' };
          return seen?.kind === 'absent'
            ? { kind: 'absent' }
            : { kind: 'uncertain', code: seen?.kind === 'uncertain' ? seen.code : 'START_RECEIPT_OBSERVATION_NOT_COMPOSED' };
        },
      });
      const keptReviewer = reviewerSettlement.find(item => item.outcome === 'kept');
      if (keptReviewer) addImpediment(work, recoveryImpediment('RECOVERY_START_UNCERTAIN', `reviewer retry ${keptReviewer.invocationId}`, now));
      const occupancy = await slotsOf(tx, execution);
      if (start.kind === 'not-started') {
        // Cessation confirmed and nothing started: Slot and reservation free, the Work keeps its queue position.
        const automatic = automaticStartOf(work, settlement.decision === 'blocked' ? settlement.code : null);
        settleRefusedCharge(work, execution, automatic, now);
        const code = execution.held?.code ?? null;
        write(execution, { kind: 'recovery-released' }, now, occupancy);
        execution.held ??= {
          code: 'INTERRUPTED_BEFORE_START',
          phase: execution.dispatch.phase,
          at: now,
          nextStep: `No worker started (${start.basis}); the reservation was released without consumption.`,
        };
        work.queue = { ...work.queue, pending: true };
        work.history.push({ at: now, event: 'slot-released', origin: 'controller-dispatch', executionId: execution.executionId });
        if (settlement.decision === 'blocked') {
          const blocked = settlement.code!;
          return record(settlement.start, settleRefusedStart(work, execution, blocked, automatic, input.cessation.result, now), blocked);
        }
        // Ticket 50: lack of host memory/storage passes on its own: same queue position behind a persisted capacity wait, nothing charged.
        // v2 (Operator decision 5): a refusal of the sandbox's service waits the same way, and its cause is the visible reason of the wait.
        // A proven absent Unconfirmed start waits the same way, with the Hold's code, until the third in a row blocks.
        if (waitsAfterProvenAbsence(code))
          applyBootDeferral(work, { executionId: execution.executionId, code: code!, detail: execution.held?.detail ?? null, at: now });
        return record(settlement.start, 'requeued', code);
      }
      if (start.kind === 'uncertain') {
        // The reservation stays (never consumed or released by guess); the capacity is free (cessation confirmed); blocked for a decision.
        if (!execution.end) {
          write(execution, { kind: 'recovery-ended' }, now);
          execution.end = { at: now, outcome: 'failure', code: start.code, cessation: 'confirmed' };
          reofferUnlessCompleted(work, execution.executionId, 'failure', now);
        }
        execution.end.cessation = 'confirmed';
        write(execution, { kind: 'recovery-stopped' }, now, occupancy);
        work.history.push({ at: now, event: 'slot-released', origin: 'controller-dispatch', executionId: execution.executionId });
        addImpediment(work, recoveryImpediment('RECOVERY_START_UNCERTAIN', start.code, now));
        return record(settlement.start, 'blocked', start.code);
      }
      if (start.source === 'receipt-discovered') {
        // "Recibo completo sincronizado confirma início e consumo único mesmo sem notificação".
        execution.start = discoveredStart(start.receiptId, observed, now);
        work.history.push({
          at: now,
          event: 'execution-started',
          origin: 'controller-dispatch',
          executionId: execution.executionId,
          detail: `${start.receiptId}:receipt-discovered`,
        });
        consumeReservation(work, execution, now);
        boundDiscoveredDuration(work, execution, observed?.kind === 'receipt' ? observed.recordedAt : now, now);
      }
      const startRecord: RecoveryRecord['start'] = settlement.start;
      settleInterruptedReviews(execution.review?.rounds ?? [], now);
      let decision: RecoveryRecord['decision'];
      let code: string | null;
      // Acceptance finding A9, part B: an end the Execution itself returned (recorded before this reconciliation) keeps its automatic recovery.
      // The record the end of the Recovery no longer takes is the one that already ended: the table, not a state compared here, says which.
      const returned = Boolean(execution.end) && !accepts(execution, { kind: 'recovery-ended' });
      if (returned && execution.end) {
        // The end was recorded earlier (with ticket 11's scope handling) but its cessation was not confirmed then.
        code = execution.end.outcome === 'failure' ? (execution.end.code ?? 'CONTROLLER_CRASH') : execution.end.outcome;
        decision = endDecision(execution.end.outcome);
      } else {
        // A Question recorded by this Execution (durable before its ACK) is the end: the Work waits for its answer, never a recovery.
        let questionId: string | null = null;
        for (const id of work.questions ?? []) {
          const question = (await tx.doc(questions, id, null)).question;
          if (question?.executionId === execution.executionId && question.workId === work.work_id) {
            questionId = id;
            break;
          }
        }
        // Ticket 27 (spec §5.5 "ACK perdido recupera ... solicitação íntegra com mesma identidade; conteúdo perdido bloqueia"): ONLY a positive
        // finding of the request the worker preserved changes the ordinary path. An intact one the Control never recorded is recorded NOW with
        // its own identity and content (unless it was refused live: that refusal stands); a found record that is not intact blocks (nothing
        // invented); a transient read failure keeps the ordinary recovery (noted in recovery[]).
        let lostQuestion: string | null = null;
        let lostRecords: { questionId: string | null; records: string[] } = { questionId: null, records: [] };
        let recovered = false;
        if (!questionId && input.question) {
          const seen = input.question;
          const document = seen.kind === 'question' ? await tx.doc(questions, seen.request.questionId, null) : null;
          const known = document?.question ?? null;
          const decided = recoveredQuestionDecision({
            workId: work.work_id,
            executionId: execution.executionId,
            observation:
              seen.kind === 'question'
                ? {
                    kind: 'question',
                    questionId: seen.request.questionId,
                    sha256: seen.request.sha256,
                    intact: intactRequest(seen.request, work.work_id),
                    refused: execution.questionRefusals?.find(item => item.questionId === seen.request.questionId)?.code ?? null,
                  }
                : seen,
            existing: known ? { workId: known.workId, executionId: known.executionId, sha256: known.content.sha256 } : null,
            result: work.result,
          });
          if (seen.kind === 'question') lostRecords = { questionId: seen.request.questionId, records: [seen.request.reference.id] };
          if (decided.kind === 'block') lostQuestion = decided.code;
          else if (decided.kind === 'skip') questionNote = `not-recorded:${decided.code}`;
          else if (decided.kind === 'honor-refusal') questionNote = `refused-live:${decided.code}`;
          else if (decided.kind === 'bind') questionId = known!.questionId;
          else if (decided.kind === 'record' && seen.kind === 'question') {
            const recorded = recordQuestionDocument(document!, work, {
              executionId: execution.executionId,
              invocationId: execution.invocationId,
              request: seen.request,
              from: 'records-recovery',
              now,
            });
            if (recorded.kind !== 'refused') {
              questionId = seen.request.questionId;
              recovered = true;
              questionNote = `recorded:${questionId}`;
            } else lostQuestion = recorded.code;
          }
        }
        const ended = interruptedEnd({ questionId, recovered, trigger: input.trigger, blocked: lostQuestion, heldCode: execution.held?.code ?? null });
        // Ticket 41: when the chosen end IS the block, the lost request keeps a stable reference, the one an explicit operator override must name
        // (nothing of it is reconstructed). An earlier operator decision on this Execution is never replaced.
        if (lostQuestion && ended.outcome === 'failure' && ended.code === lostQuestion && !execution.blockedRequest?.override) {
          execution.blockedRequest = {
            reference: blockedRequestReference(
              blockedRequestToken({ invocationId: execution.invocationId, records: lostRecords.records, executionId: execution.executionId }),
              lostQuestion,
            ),
            code: lostQuestion,
            ...lostRecords,
            at: now,
            override: null,
          };
        }
        const outcome = ended.outcome;
        code = outcome === 'question' ? 'question' : (ended.code ?? 'CONTROLLER_CRASH');
        write(execution, { kind: 'recovery-ended' }, now);
        execution.end = {
          at: now,
          outcome,
          code: outcome === 'question' ? null : code,
          cessation: 'confirmed',
          ...(ended.questionId ? { questionId: ended.questionId } : {}),
        };
        reofferUnlessCompleted(work, execution.executionId, outcome, now);
        decision = endDecision(outcome);
      }
      recordLostNotes(work, execution, input.notes, now);
      // Shared with the live release (ticket 11 scope consumption/requeue, question/timeout/stop positions, ONE operational recovery).
      const answered = applyConfirmedCessation(work, execution, occupancy, now, { returned });
      if (execution.end.outcome === 'failure') {
        const failed = failureSettlement(work, execution, answered, now);
        if (failed) return record(startRecord, failed.decision, failed.code);
      }
      return record(startRecord, decision, code);
    },
  );
}

/**
 * How a settled failure is recorded: a Contact loss block, the operational recovery of a transient failure or of an overridden block, or
 * the visible block of one that does not retry by itself. Null for a failure that recovered and has nothing else to record.
 */
function failureSettlement(
  work: WorkRecord,
  execution: ExecutionView,
  answered: 'recovery' | 'blocked' | 'contact-lost-blocked' | null,
  now: string,
): { decision: 'operational-recovery' | 'blocked'; code: string } | null {
  if (answered === 'contact-lost-blocked') return { decision: 'blocked', code: contactLostCode };
  const classified = classifyInterruption(execution.end!.code);
  if (classified.kind !== 'blocking') return null;
  if (answered === 'recovery') return { decision: 'operational-recovery', code: classified.code };
  const request = execution.blockedRequest;
  if (request?.override && request.code === classified.code) return { decision: 'operational-recovery', code: classified.code };
  const lost = request && request.code === classified.code ? request : null;
  addImpediment(work, lost ? blockedRequestImpediment(work.work_id, lost.reference, lost.code, now) : blockOf(work, execution, classified.code, now));
  return { decision: 'blocked', code: classified.code };
}

/** A loss publishes the Notas do Builder the Execution preserved, in the commit that records its end, as the live loss does. */
function recordLostNotes(work: WorkRecord, execution: ExecutionView, notes: BuilderNotesObservation | null | undefined, at: string) {
  if (execution.end?.outcome !== 'failure') return;
  recordNotesOf(work, { executionId: execution.executionId, observation: notes ?? null, at });
}

/** The Impediment of a settled failure that blocks. A reviewer stop names its two operator decisions (new review round, cancel). */
function blockOf(work: WorkRecord, execution: NonNullable<WorkRecord['execution']>, code: string, now: string) {
  if (code === reviewerRetryLimitCode) return reviewerRetryLimitImpediment(work.work_id, now);
  const rounds = execution.review?.rounds ?? [];
  if (code === reviewerCredentialCode)
    return reviewerCredentialImpediment(work.work_id, credentialRefusedRoles(rounds), now, providerRefusals(rounds, 'WORKER_CREDENTIAL_REFUSED'));
  if (code === reviewerProviderRefusedCode) return reviewerProviderRefusedImpediment(work.work_id, providerRefusals(rounds, 'WORKER_PROVIDER_REFUSED'), now);
  return recoveryImpediment('RECOVERY_BLOCKED', code, now);
}

/** Ticket 27: what the reconciliation found of the Builder's preserved `ask_user` request, as its recovery record notes it. */
function questionNoteOf(question: QuestionObservation | null | undefined): string | null {
  if (!question) return null;
  if (question.kind === 'question') return `found:${question.request.questionId}`;
  if (question.kind === 'absent') return 'absent';
  return `${questionRecordFound(question.code) ? 'found' : 'unresolved'}:${question.code}`;
}

/** The Harness a discovered start receipt names. */
const receiptHarness = (observed: StartObservation | null | undefined) => harnessOf(observed?.kind === 'receipt' ? observed.receipt.harness : undefined);
/** The start a discovered receipt confirms: its Harness and, when the receipt gives one, the profile the Execution ran. */
function discoveredStart(receiptId: string, observed: StartObservation | null | undefined, now: string) {
  const profile = observed?.kind === 'receipt' ? observed.receipt.profile : undefined;
  return { receiptId, confirmedAt: now, harness: receiptHarness(observed), ...(profile ? { profile } : {}) };
}

/** The start observation `startDecision` weighs: only a receipt of THIS Execution (`matching`) is one. */
function startObservationOf(observed: StartObservation | null, matching: boolean): Parameters<typeof startDecision>[0]['observation'] {
  if (observed === null) return null;
  if (observed.kind === 'receipt')
    return matching ? { kind: 'receipt', receiptId: observed.receipt.id } : { kind: 'uncertain', code: 'START_RECEIPT_MISMATCH' };
  return observed.kind === 'absent' ? { kind: 'absent' } : { kind: 'uncertain', code: observed.code };
}

/** Cessation + receipt observation + settlement of ONE interrupted Execution (boot reconciliation or an administrative stop before its start). */
export async function reconcileExecution(
  deps: Omit<RecoveryDeps, 'live'>,
  work: WorkRecord,
  trigger: RecoveryRecord['trigger'],
  cessation?: Cessation,
  /** The reason given to the sandbox when the own survivor is stopped (`loss`: its record of the boot then agrees with Control's). */ stopReason = 'controller recovery: own survivor stopped, not adopted',
) {
  const execution = work.execution!;
  const ceased = cessation ?? (await ceaseOnRecorded(deps, execution, work, stopReason));
  const observation = ceased.result === 'confirmed' && needsReceipt(execution) ? await observeReceipt(deps.ports, work.work_id, execution) : null;
  // Ticket 28: the start receipt of each reviewer retry still holding a recoveries reservation (only after confirmed cessation).
  const reviewerReceipts: Record<string, StartObservation> = {};
  if (ceased.result === 'confirmed' && deps.ports.workers.observeStart) {
    for (const pending of pendingReviewerReservations(execution).slice(0, 8)) {
      reviewerReceipts[pending.invocationId] = await deps.ports.workers
        .observeStart({ workId: work.work_id, executionId: execution.executionId, invocationId: pending.invocationId })
        .catch(() => ({ kind: 'uncertain' as const, code: 'START_OBSERVATION_FAILED' }));
    }
  }
  // Ticket 27: the Builder's preserved ask_user request (only after confirmed cessation, when no end was recorded: a lost notification/ACK).
  // A 'booted' phase is observed too: a lost start receipt never hides a preserved question. Transient read failures are retried (bounded).
  let asked: QuestionObservation | null = null;
  if (ceased.result === 'confirmed' && !execution.end && deps.ports.workers.observeQuestion && !['reserved', 'prepared'].includes(execution.dispatch.phase)) {
    for (let attempt = 0; attempt < questionObservationAttempts; attempt++) {
      asked = await deps.ports.workers
        .observeQuestion({ workId: work.work_id, executionId: execution.executionId, invocationId: execution.invocationId })
        .catch(() => ({ kind: 'uncertain' as const, code: 'QUESTION_OBSERVATION_FAILED' }));
      if (asked.kind !== 'uncertain' || questionRecordFound(asked.code)) break;
    }
  }
  const notes = await notesOf(deps, work, ceased);
  return {
    cessation: ceased,
    decision: await settleInterruption(deps.session, {
      work_id: work.work_id,
      executionId: execution.executionId,
      cessation: ceased,
      observation,
      trigger,
      controllerRunId: deps.controllerRunId,
      reviewerReceipts,
      question: asked,
      notes,
    }),
  };
}

/**
 * The Notas do Builder one Execution preserved (Records), read only once its cessation is confirmed and only where a worker could have run: the
 * same reading serves the live loss, so an Execution lost before its restart still publishes what the Builder recorded.
 */
async function notesOf(deps: Omit<RecoveryDeps, 'live'>, work: WorkRecord, ceased: Cessation): Promise<BuilderNotesObservation | null> {
  const { observeBuilderNotes } = deps.ports.workers;
  if (ceased.result !== 'confirmed' || !observeBuilderNotes || ['reserved', 'prepared'].includes(work.execution!.dispatch.phase)) return null;
  return observeBuilderNotes({ workId: work.work_id, executionId: work.execution!.executionId }).catch(() => ({
    kind: 'uncertain' as const,
    code: 'BUILDER_NOTES_UNREADABLE',
  }));
}

/** The cause the live check recorded of its refusal, when it made one. */
const checkCause = (check: ExecutionView['bootEndCheck'] | null) => check?.cause ?? null;

/** The code the reconciled Execution ended with, once settled: the recorded end, else the snapshot's. */
function settledEndCode(work: WorkRecord | null | undefined, execution: ExecutionView): string | null | undefined {
  const settled = work?.execution;
  return settled?.executionId === execution.executionId ? settled.end?.code : execution.end?.code;
}

/**
 * The cause a reconciled loss records: an unrecoverable channel names itself; else the refusal the live check recorded, else the code the
 * boot ended with once its Execution settled.
 */
function reconciledLossCause(work: WorkRecord | null | undefined, execution: ExecutionView, recorded: string | null): string {
  return bootLossCause({ endCode: settledEndCode(work, execution), checkCause: recorded });
}

/** The swap that started the boot being reconciled, if one did (`begin = planned-swap`). */
const swappedInto = (execution: ExecutionView, boot: string) => execution.swaps?.findLast(item => item.outcome?.toBoot === boot)?.outcome ?? null;
/** The origin tip the lost boot started from: the commit of the swap that started it, else the Execution's start read. */
function bootStartTip(execution: ExecutionView, swapped: { commit?: string } | null): OriginObservation {
  if (swapped?.commit) return { state: 'present', sha: swapped.commit };
  return execution.origin?.atStart ?? { state: 'unknown', code: 'ORIGIN_NOT_READ' };
}

/** The Work's loss of the reconciled boot: recorded now when the live stop could not, the one the live path recorded otherwise. */
async function reconcileLoss(
  session: Session,
  access: NonNullable<RecoveryDeps['access']>,
  work: WorkRecord,
  execution: ExecutionView,
  lost: { boot: string; environment: string | null; checked: string | null; lossRecorded: boolean },
): Promise<'recorded' | 'stale'> {
  if (lost.lossRecorded) return 'recorded';
  return (
    await recordLossFrom(
      { session, access },
      work,
      execution,
      { environment: lost.environment, boot: lost.boot },
      {
        reason: lost.checked ?? 'The controller was not running when this boot ended; it was ended at the next controller start without inspection.',
        terminatedAt: null,
      },
      execution.timing?.lastActivity?.elapsedMs ?? null,
      lost.checked ? 'ended-unpublished' : 'not-inspected',
    )
  ).outcome;
}

/**
 * The loss of a boot the reconciliation ended without inspecting it, recorded from what Control knows (the Work branch tip and the marker
 * refs by its own reads of `origin`, the last gate-confirmed commit), and the boot in the Work's ledger. A loss the live path recorded
 * whose boot has no ledger entry only awaits that entry here. An Execution that proved never to have started has no end and records
 * nothing.
 */
async function recordReconciledLoss(
  deps: Omit<RecoveryDeps, 'live'>,
  work: WorkRecord,
  execution: ExecutionView,
  lost: { boot: string; environment: string | null; checked: string | null; cause: string | null; lossRecorded: boolean },
) {
  const access = deps.access;
  if (!access) return;
  const branch = execution.request.branch;
  if ((await reconcileLoss(deps.session, access, work, execution, lost)) !== 'recorded') return;
  const swapped = swappedInto(execution, lost.boot);
  const startTip = bootStartTip(execution, swapped);
  const settled = await readWork(deps.session, work.work_id);
  const cause = reconciledLossCause(settled, execution, lost.cause);
  await recordBootEnd(
    deps.session,
    work.work_id,
    {
      boot: lost.boot,
      executionId: execution.executionId,
      begin: swapped ? 'planned-swap' : 'start',
      end: 'loss',
      startTip,
      endTip: await readOriginTip(access, work, branch),
      at: new Date().toISOString(),
      cause,
    },
    branch,
  );
}

/**
 * Boot reconciliation (spec §5.2 steps 3-5) with the dispatch barrier still closed: every interrupted Execution of the authority, then a sweep of
 * the listed own environments (a survivor of a settled Work is stopped, never adopted), unknown resources and Slots without a current
 * Execution. Returns what keeps dispatch globally closed and the repositories whose host Git cache was being prepared.
 */
export async function reconcileBoot(deps: RecoveryDeps): Promise<RecoveryView> {
  const at = new Date().toISOString();
  const index = await readTicketIndex(deps.session);
  const known = new Map<string, WorkRecord>();
  let reconciled = 0,
    ceased = 0,
    unconfirmed = 0;
  for (const id of index?.order ?? []) {
    const work = (await readWork(deps.session, id)) ?? null;
    if (!work) continue;
    known.set(id, work);
    if (!unsettled(work.execution) || deps.live(work.execution.executionId)) continue;
    const lost = unconfirmedBoot(recordedSandbox(deps.ports, work.execution).sandbox !== null, work, work.execution);
    const { cessation, decision } = await reconcileExecution(deps, work, 'boot', undefined, lost ? 'loss' : undefined);
    if (lost && cessation.result === 'confirmed' && decision !== 'stale')
      await recordReconciledLoss(deps, work, work.execution, lost).catch(() => {
        // The reconciliation of the Execution is already recorded; the loss next to it is detail, and the next boot reads the
        // Execution as settled.
      });
    reconciled++;
    if (cessation.result === 'confirmed') ceased++;
    else unconfirmed++;
  }
  const global: string[] = [];
  const listed = typeof deps.inventory === 'object' ? deps.inventory : null;
  for (const entry of listed?.environments ?? []) {
    const owner = entry.workId ? known.get(entry.workId) : undefined;
    if (!owner) {
      global.push(`UNKNOWN_RESOURCE:environment:${entry.environment}`);
      continue;
    }
    const current = (await readWork(deps.session, owner.work_id)) ?? owner;
    if (unsettled(current.execution)) continue; // its reconciliation above kept the Work's Slot/impediment
    // The survivor is observed and stopped by the adapter whose storage the inventory found it in.
    const { sandbox } = onAdapter(deps.ports, inventoriedAdapter(deps.ports, entry));
    if (!sandbox.observe) {
      global.push(`ENVIRONMENT_OBSERVATION_NOT_COMPOSED:${entry.environment}`);
      continue;
    }
    const environment = entry.environment as EnvironmentRef;
    const observed = await sandbox.observe({ environment }).catch(() => null);
    if (observed?.cessationConfirmed) continue;
    // An active own boot without a current Execution is a survivor: stopped, never adopted. Unconfirmed activity is never free capacity.
    const stopped = observed?.boot
      ? await sandbox.stop({ environment, boot: observed.boot, reason: 'controller recovery: survivor without Execution stopped' }).catch(() => null)
      : null;
    if (stopped?.cessationConfirmed) {
      ceased++;
      continue;
    }
    global.push(`UNACCOUNTED_ACTIVITY:${entry.environment}`);
  }
  for (const item of listed?.unknown ?? []) global.push(`UNKNOWN_RESOURCE:${item}`);
  for (const item of listed?.cache ?? []) if (item.repositoryId === null && item.state !== 'idle') global.push('UNKNOWN_RESOURCE:cache');
  const occupancy = await heldSlotsOf(
    deps.session,
    deps.ports.sandboxes.map(item => item.adapter),
  );
  for (const [adapter, held] of Object.entries(occupancy))
    for (const [executionId, workId] of Object.entries(held)) {
      const execution = (await readWork(deps.session, workId))?.execution;
      if (execution?.executionId !== executionId || !execution.slot.held || execution.adapter !== adapter)
        global.push(`SLOT_WITHOUT_CURRENT_EXECUTION:${executionId}`);
    }
  return {
    at,
    inventory: typeof deps.inventory === 'object' ? 'listed' : deps.inventory,
    reconciled,
    ceased,
    unconfirmed,
    global,
    cachePreparing: (listed?.cache ?? []).filter(item => item.state !== 'idle').map(item => item.repositoryId),
    cache: (listed?.cache ?? [])
      .filter(item => item.state !== 'idle')
      .map(item => ({ repositoryId: item.repositoryId, state: item.state, nextStep: item.nextStep ?? null })),
  };
}

type AutomaticStart = ReturnType<typeof automaticStartRemedy>;

/** The automatic retry of a start refused with `code` on an open Work that is not being cancelled; null for any other end. */
function automaticStartOf(work: WorkRecord, code: string | null): AutomaticStart {
  if (!blockingStartRefusal(code) || work.result !== 'open' || work.cancellation) return null;
  return automaticStartRemedy(code);
}

/**
 * A refused automatic attempt is always bounded by the budget (the budget, not the operator, bounds the retries), whatever the charge of the
 * refused Execution. A `recovery` still spends its unit even though nothing started. Any other charge releases its reservation without
 * consumption (no start happened) and gives way to an ordinary operational recovery: a pending continuation is dropped, so the request the
 * retry makes opens a recovery with its wait and the next activation draws on `recoveries`, never on `continuations` again for free.
 */
function settleRefusedCharge(work: WorkRecord, execution: ExecutionView, automatic: AutomaticStart, at: string) {
  if (automatic && execution.charge?.kind === 'recovery') return spendRefusedAttempt(work, execution, at);
  releaseReservation(work, execution, at);
  if (automatic && work.pendingRecovery?.kind === 'budget-continuation') work.pendingRecovery = null;
}

/**
 * A refused start that blocks: retried by the Factory through ONE operational recovery when it can (the base prepared again); otherwise it keeps its code and the Sandbox's detail, with the explicit operator retry as its exit.
 */
function settleRefusedStart(
  work: WorkRecord,
  execution: ExecutionView,
  blocked: string,
  automatic: AutomaticStart,
  cessation: 'confirmed' | 'unconfirmed',
  at: string,
): 'requeued' | 'blocked' {
  if (automatic?.kind === 'retry') {
    const request_id = `automatic:${execution.executionId}`;
    work.environmentRetry = { request_id, executionId: execution.executionId, at };
    // The wait of a Contact loss is spent once its boot is refused: the retry is an ordinary operational recovery, charged and bounded.
    if (work.pendingRecovery?.kind === 'contact-loss') work.pendingRecovery = null;
    applyRecoveryRequest(work, {
      executionId: execution.executionId,
      code: blocked,
      at,
      reason: `start-remedy:${blocked}:prepare-again`,
    });
    return 'requeued';
  }
  if (blockingStartRefusal(blocked)) {
    const detail = execution.held?.detail ?? null;
    execution.blockedStart = { code: blocked, detail, at, cessation, retry: null };
    addImpediment(work, blockedStartImpediment(work.work_id, blocked, detail, at));
  } else if (developerDecidesBlock(blocked)) blockUnexpectedFailure(work, execution, blocked, at);
  else addImpediment(work, recoveryImpediment('RECOVERY_BLOCKED', blocked, at));
  return 'blocked';
}

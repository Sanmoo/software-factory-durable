import { harnessOf, type BuilderGrantMetadata, type Harness, type StartProfile } from '../../contracts/index.js';
import { installationPaused } from '../rules/admission.js';
import { dispatchBlockers, startable } from '../rules/dependencies.js';
import {
  advance,
  durableChangeOf,
  durablePairAccepted,
  durablePairAfter,
  durableWriteOf,
  type DurableChange,
  type DurablePair,
  type DurableWrite,
  type ExecutionPhase,
  type PhaseStep,
  type RecordingEvent,
} from '../rules/execution-phases.js';
import type { ExecutionView } from '../types.js';
import { installationIn } from './documents.js';
import { consumeReservation, purposeOf } from './execution.js';
import { markPublicationAttempt } from './publication.js';
import { allOf, currentExecution, guardedChange, type WorkPredicate, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The durable writer of the Execution phase machine. The caller delivers an event; the table of `control/rules` says which pair of the
// record (state, recorded phase) it writes, and nothing here chooses a transition. A caller never passes the pair: it passes the phase its
// machine delivers the event from, and the facts the event records.

/** The facts the confirmation of the activation records with its pair: the attempt, the token-free grant and the prompt it was planned with. */
export type ActivationConfirmation = {
  /** The attempt of THIS activation: the dependency evaluation the record must carry is its own. */
  attemptId: string;
  /** The token-free metadata of the grant issued for the activation. */
  credential: BuilderGrantMetadata;
  promptSha256: string;
  /** A resumption's continue/replace decision. */
  session: NonNullable<ExecutionView['request']['session']> | null;
  /** The fixed new-boot notice the prompt starts with, when one is due. */
  bootNotice: ExecutionView['bootNotice'] | null;
};

/** The start receipt the working Builder reported, as the Workers recorded it. */
export type StartReceipt = {
  workId: string;
  id: string;
  executionId: string;
  invocationId: string;
  harness?: Harness | undefined;
  profile?: StartProfile | undefined;
};

/** The start receipt and the identity of the process that observed the monotonic clock of this Execution. */
export type StartConfirmation = { receipt: StartReceipt; origin: string | null };

/** The replacement session a preserved one the Workers refused leaves recorded in the activation it falls back from. */
export type RefusedSession = { session: NonNullable<ExecutionView['request']['session']>; promptSha256: string };

/** One event delivered to the writer, with the facts it records and, for the preparation and the boot, the fields it settles. */
export type PhaseEventWrite =
  | {
      /** The phase the machine delivers `event` from. */
      phase: ExecutionPhase;
      event: { kind: 'prepared' } | { kind: 'booted' };
      /** The Execution fields the event records, in the commit of the pair. */
      execution?: (execution: ExecutionView) => void;
      /** The Work facts the event settles, in the commit of the pair. */
      work?: (work: WorkRecord) => void;
    }
  | { phase: ExecutionPhase; event: { kind: 'credential-confirmed'; resume: boolean }; activation: ActivationConfirmation }
  | { phase: ExecutionPhase; event: { kind: 'activated' }; start: StartConfirmation }
  | { phase: ExecutionPhase; event: { kind: 'session-refused' }; refusal: RefusedSession };

export type PhaseEventRecord =
  | { kind: 'recorded'; step: PhaseStep }
  /** The activation was refused: its reasons, with nothing written. */
  | { kind: 'refused'; reasons: string[] }
  /** The start receipt is not consumable for this Execution: already consumed, or another one's. */
  | { kind: 'held'; receipt: 'already-confirmed' | 'conflict' }
  /** The record another process changed, or not in the pair the table expects: nothing written. */
  | { kind: 'stale' };

type DispatchEvent = Extract<WorkRecord['history'][number], { origin: 'controller-dispatch' }>['event'];

/** The Work history entry each recording event leaves. */
const historyEvent: Record<RecordingEvent['kind'], DispatchEvent> = {
  prepared: 'execution-prepared',
  booted: 'execution-booted',
  'credential-confirmed': 'activation-requested',
  activated: 'execution-started',
  'session-refused': 'session-resumption-refused',
};

const pairOf = (execution: ExecutionView): DurablePair => ({ state: execution.state, phase: execution.dispatch.phase });

/** The Work history entry of one event, in the commit that records it. */
const note = (work: WorkRecord, event: DispatchEvent, executionId: string, at: string, detail?: string) =>
  work.history.push({ at, event, origin: 'controller-dispatch', executionId, ...(detail ? { detail } : {}) });

/**
 * The pair change `event` applies to the record, or null when the record holds another pair: another process changed it, and nothing of it
 * is written.
 */
function pairChangeOf(execution: ExecutionView, transition: Pick<PhaseEventWrite, 'phase' | 'event'>): DurableChange | null {
  const change = durableChangeOf(transition.phase, transition.event);
  return durablePairAccepted(change.from, pairOf(execution)) ? change : null;
}

/** The record leaves `change`, from the pair it holds, at `at`: the state, the recorded phase and the write stamp of the record. */
function takePair(execution: ExecutionView, change: DurableChange, pair: DurablePair, at: string) {
  const to = durablePairAfter(change, pair);
  execution.state = to.state;
  execution.dispatch.phase = to.phase;
  execution.dispatch.updatedAt = at;
}

/**
 * The transition applied to the record inside a commit the caller already holds: the pair the table expects must be the record's own, which
 * then takes the destination pair at `at`. `stale` writes nothing: another process changed the record.
 */
export function applyPhaseTransition(execution: ExecutionView, transition: Pick<PhaseEventWrite, 'phase' | 'event'>, at: string): 'applied' | 'stale' {
  const change = pairChangeOf(execution, transition);
  if (!change) return 'stale';
  takePair(execution, change, pairOf(execution), at);
  return 'applied';
}

/**
 * The write applied to the record inside a commit the caller already holds, from wherever the machine in memory is: the pair the table
 * declares must be the record's own, which then takes the destination pair at `at` — the hold and the release keep the phase the record
 * carries, which the caller copies to its own record afterwards. `stale` writes nothing: the table does not hold this record, which is what
 * another process changing it leaves.
 */
export function applyDurableWrite(execution: ExecutionView, write: DurableWrite, at: string): 'applied' | 'stale' {
  const pair = pairOf(execution);
  const change = durableWriteOf(write, pair);
  if (!change) return 'stale';
  takePair(execution, change, pair, at);
  return 'applied';
}

/**
 * The guarded commit of one event, for a caller outside Control's own commit: the Execution must still be the Work's current one and the
 * record must be in the pair the table expects. The pair, the facts of the event, the Work facts and the history entry are one commit; a
 * record another process changed leaves `stale` and nothing written.
 */
export async function recordPhaseEvent(session: Session, work_id: string, executionId: string, write: PhaseEventWrite): Promise<PhaseEventRecord> {
  // An event the phase does not accept is a program error, refused before any commit.
  const step = advance(write.phase, write.event);
  const at = new Date().toISOString();
  const recorded = await guardedChange<PhaseEventRecord>(session, work_id, guardOf(executionId, work_id, write), async (work, tx) => {
    const execution = work.execution!;
    if ('activation' in write) return confirmActivation(execution, work, write, step, at, installationPaused(await installationIn(tx)));
    if ('start' in write) return confirmStart(execution, work, write, step, at);
    if ('refusal' in write) return refuseSession(execution, work, write, step, at);
    const applied = applyPhaseTransition(execution, write, at);
    if (applied === 'stale') return { kind: 'stale' as const };
    write.execution?.(execution);
    write.work?.(work);
    note(work, historyEvent[write.event.kind], executionId, at);
    return { kind: 'recorded' as const, step };
  });
  return recorded === 'stale' ? { kind: 'stale' } : recorded;
}

/** The Work the write belongs to: the current Execution, and for a start receipt only the Work that receipt names. */
function guardOf(executionId: string, work_id: string, write: PhaseEventWrite): WorkPredicate {
  if ('start' in write) return allOf(currentExecution(executionId), () => write.start.receipt.workId === work_id);
  return currentExecution(executionId);
}

/** Why the activation is refused at its confirmation: the same checks as the revalidation, against THIS attempt and this credential. */
function activationRefusals(execution: ExecutionView, work: WorkRecord, attemptId: string, credential: BuilderGrantMetadata, paused: boolean): string[] {
  const reasons = paused ? ['GLOBAL_PAUSE'] : [];
  // A Work delivered meanwhile is never activated: no new agent action after delivery.
  if (work.result !== 'open') reasons.push('WORK_NOT_OPEN');
  reasons.push(...dependencyRefusals(work, attemptId, reasons.length));
  if (!execution.slot.held) reasons.push('SLOT_NOT_HELD');
  // Only a publication activation holds a publication grant, and it always does.
  if (credential.purpose !== purposeOf(execution)) reasons.push('CREDENTIAL_PURPOSE_MISMATCH');
  return reasons;
}

/** The Dependency reasons of the activation: the blockers of the latest evaluation of THIS attempt, and its conclusion when nothing else refused. */
function dependencyRefusals(work: WorkRecord, attemptId: string, others: number): string[] {
  const reasons = dispatchBlockers({ impediments: work.impediments, evaluation: work.dependencies?.latest ?? null, currentAttempt: attemptId });
  const latest = work.dependencies?.latest ?? null;
  if (!(latest && startable(latest)) && !reasons.length && !others) reasons.push('DEPENDENCIES_NOT_SATISFIED');
  return reasons;
}

/** The activation confirmed with its grant: the attempt and its evaluation, the token-free credential, the prompt and the boot notice. */
function confirmActivation(
  execution: ExecutionView,
  work: WorkRecord,
  write: Extract<PhaseEventWrite, { activation: ActivationConfirmation }>,
  step: PhaseStep,
  at: string,
  paused: boolean,
): PhaseEventRecord {
  const { attemptId, credential, promptSha256, session, bootNotice } = write.activation;
  // A record another process changed is never refused for reasons: nothing of it is written.
  if (!pairChangeOf(execution, write)) return { kind: 'stale' };
  const reasons = activationRefusals(execution, work, attemptId, credential, paused);
  // A refused activation writes nothing: its grant is withdrawn and the Execution released before any launch.
  if (reasons.length) return { kind: 'refused', reasons };
  applyPhaseTransition(execution, write, at);
  execution.admission.activationAttemptId = attemptId;
  execution.admission.activationEvaluationId = work.dependencies!.latest!.evaluationId;
  execution.credential = credential;
  execution.request.promptSha256 = promptSha256;
  execution.request.session = session;
  // The boot this Builder session is activated in is the last one it saw.
  if (execution.dispatch.boot) execution.sessionBoot = execution.dispatch.boot;
  if (bootNotice) execution.bootNotice = bootNotice;
  note(work, historyEvent[write.event.kind], execution.executionId, at);
  // The attempt is durable BEFORE any launch: a lost receipt or crash can never lead to a blind second publication.
  markPublicationAttempt(work, execution, at);
  return { kind: 'recorded', step };
}

/** The start its receipt confirms, consumed once: the start record, the single consumption, the clock and the scope deliveries. */
function confirmStart(
  execution: ExecutionView,
  work: WorkRecord,
  write: Extract<PhaseEventWrite, { start: StartConfirmation }>,
  step: PhaseStep,
  at: string,
): PhaseEventRecord {
  const { receipt, origin } = write.start;
  if (receipt.executionId !== execution.executionId || receipt.invocationId !== execution.invocationId) return { kind: 'held', receipt: 'conflict' };
  if (execution.start) return { kind: 'held', receipt: execution.start.receiptId === receipt.id ? 'already-confirmed' : 'conflict' };
  if (applyPhaseTransition(execution, write, at) === 'stale') return { kind: 'stale' };
  execution.start = { receiptId: receipt.id, confirmedAt: at, harness: harnessOf(receipt.harness), ...(receipt.profile ? { profile: receipt.profile } : {}) };
  note(work, historyEvent[write.event.kind], execution.executionId, at, receipt.id);
  // The single consumption of the reservation, in the commit of the confirmed start.
  consumeReservation(work, execution, at);
  if (execution.timing) Object.assign(execution.timing, { origin, startedAt: at, lastActivity: { at, elapsedMs: 0, event: 'started' } });
  deliverScopeUpdates(work, execution, at);
  return { kind: 'recorded', step };
}

/**
 * The scope changes bound at admission were sent in THIS activation's first prompt: delivered (context), never proof of consumption. A
 * delivery that is never consumed is offered again unless the Execution completed.
 */
function deliverScopeUpdates(work: WorkRecord, execution: ExecutionView, at: string) {
  for (const update of work.scopeUpdates ?? []) {
    if (update.state !== 'pending' || !(execution.request.scopeUpdateIds ?? []).includes(update.scopeUpdateId)) continue;
    Object.assign(update, { state: 'delivered', executionId: execution.executionId, deliveredAt: at });
    work.history.push({
      at,
      event: 'scope-update-delivered',
      origin: 'controller-dispatch',
      scopeUpdateId: update.scopeUpdateId,
      detail: execution.executionId,
    });
  }
}

/** ADR-0016: the replacement session recorded under the refusal, in the commit of the pair the activation keeps. */
function refuseSession(
  execution: ExecutionView,
  work: WorkRecord,
  write: Extract<PhaseEventWrite, { refusal: RefusedSession }>,
  step: PhaseStep,
  at: string,
): PhaseEventRecord {
  if (applyPhaseTransition(execution, write, at) === 'stale') return { kind: 'stale' };
  execution.request.session = write.refusal.session;
  execution.request.promptSha256 = write.refusal.promptSha256;
  note(work, historyEvent[write.event.kind], execution.executionId, at, write.refusal.session.reason);
  return { kind: 'recorded', step };
}

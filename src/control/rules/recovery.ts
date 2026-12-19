// Pure recovery rules (ticket 26, spec §4.4/§5.2/§5.3/§5.4/§11.4). No I/O, clock or randomness: callers supply every fact.
import {
  blockedReferenceToken,
  blockedStartCodePattern,
  type InterruptionCause,
  type ReviewerRole,
  type ReviewOpinion,
  type StartRetryRemedy,
} from '../../contracts/index.js';
import type { BlockedRequestView, ExecutionView, Impediment, PublicationView, WorkView } from '../types.js';
import { executionsOf } from './executions.js';
import { harnessQuotaWaitSeconds } from './budget.js';
import { reviewerRoles, reviewNotStarted, type ReviewNotStarted } from './review.js';
import { blockedRecoveryOwner, catalogedFailure, failurePhases, impediment } from './impediment-owner.js';
import { preservationClaim, recreatedClaim, withNotice, type RecreatedContext } from './boot-notice.js';
import { gateRefusedCode } from './preservation.js';
import { notPublishableImpediment } from './dependencies.js';
import { ticketBriefSection, workflowsSection, type TicketBrief } from './continuation.js';

/** Persisted waits of the operational recoveries of one Work (spec §4.4): 5/15/45 s, the last one repeated for explicitly granted extra units. */
export const recoveryWaitsSeconds = [5, 15, 45] as const;

/**
 * Wait before the next operational recovery may start. `attempt` is the number of recoveries already consumed by the Work (never reset);
 * a larger wait indicated by the service prevails. Invalid service hints are ignored (never shorten the default).
 */
export function recoveryWait(input: { attempt: number; serviceSeconds?: number | null }): number {
  const index = Math.min(Math.max(0, Math.floor(input.attempt)), recoveryWaitsSeconds.length - 1);
  const base = recoveryWaitsSeconds[index]!;
  const service = input.serviceSeconds;
  return typeof service === 'number' && Number.isFinite(service) && service > base ? Math.ceil(service) : base;
}

export type RecoveryDecision = { kind: 'new' | 'fill'; waitSeconds: number; attempt: number; notBeforeMs: number } | { kind: 'keep' };
/**
 * One operational recovery request (spec §4.4), on calendar milliseconds supplied by the caller. The wait derives from the recoveries already
 * consumed (never reset by events/restarts). A pending request is kept as is — a repeated event neither brings its deadline forward nor opens
 * a second unit — except that a request recorded before ticket 26 (no deadline) is given one from its own request instant (`fill`).
 */
export function recoveryRequest(input: {
  pending: { notBeforeMs: number | null; requestedAtMs: number } | null;
  consumed: number;
  requestedAtMs: number;
  serviceSeconds?: number | null;
}): RecoveryDecision {
  const waitSeconds = recoveryWait({ attempt: input.consumed, serviceSeconds: input.serviceSeconds ?? null });
  if (input.pending && input.pending.notBeforeMs !== null) return { kind: 'keep' };
  const since = input.pending && Number.isFinite(input.pending.requestedAtMs) ? input.pending.requestedAtMs : input.requestedAtMs;
  return { kind: input.pending ? 'fill' : 'new', waitSeconds, attempt: input.consumed, notBeforeMs: since + waitSeconds * 1000 };
}

/** The persisted wait still runs (an unreadable deadline counts as running): no start yet, whatever events, restarts or polling say. */
export function recoveryBackoff(notBeforeMs: number | null, nowMs: number): boolean {
  if (notBeforeMs === null) return false;
  return !Number.isFinite(notBeforeMs) || notBeforeMs > nowMs;
}

// Transient model/transport/worker/channel failures (spec §4.4: "Recuperação transitória de modelo/transporte/worker"). Every other code —
// authorization, configuration, drift, integrity of records, preparation/boot failures, cancellation — blocks with a required action.
/**
 * v2 ticket 10 (V2-15): the end of an Execution whose environment the sandbox confirmed ended on its own. V2-10: the loss ends the
 * Execution and the substitute comes back through the queue consuming one operational recovery, so the code is transient.
 */
export const environmentEndedCode = 'SANDBOX_ENVIRONMENT_ENDED';
// v2 ticket 13 (Operator decision 7 of 2026-11-21, amending V2-07): `gateRefusedCode` is the end of an Execution whose boot Control ended
// after the preservation gate refused three times in a row. It is a loss like the death of the environment: transient, one operational recovery.
const transient = new Set([
  environmentEndedCode,
  gateRefusedCode,
  // v2 ticket 11 + Operator decision 6: the tool channel could not be re-established with the environment alive. The boot is ended and the
  // Work retries on a new boot, consuming one operational recovery; nothing waits for the Operator.
  'SANDBOX_CHANNEL_UNRECOVERABLE',
  'WORKER_EXECUTION_UNCERTAIN',
  'WORKER_CHANNEL_CLOSED',
  'WORKER_START_UNCERTAIN',
  'WORKER_LAUNCH_UNCERTAIN',
  'WORKER_PROVIDER_UNAVAILABLE',
  'WORKER_INTERRUPTED',
  'TOOL_CHANNEL_CLOSED',
  'CONTROLLER_CRASH',
  'REVIEWER_CESSATION_UNCONFIRMED',
  'REVIEW_DELIVERY_UNCERTAIN',
  'REVIEW_DELIVERY_FAILED',
  'OWNER_STOPPED_BEFORE_ACTIVATION_CESSATION_UNCONFIRMED',
  'ACTIVATION_REFUSED_CESSATION_UNCONFIRMED',
  'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED',
  'ADMINISTRATIVE_STOP_FORCED',
  'RECOVERY_CESSATION_UNCONFIRMED',
  // Ticket 48: a Builder budget end WITHOUT Host-observed progress is an operational recovery as before (with progress: a continuation).
  'WORKER_BUDGET_EXHAUSTED',
  // Ticket 59: the owner could not deliver a secret-sync ACK in time or at all (transport, like a lost channel). Every other refused sync
  // (`WORKER_SECRET_SYNC_LIMIT`, replay, schema...) is a Host protocol/limit fact and blocks.
  'WORKER_SECRET_SYNC_TIMEOUT',
  'WORKER_SECRET_SYNC_SEND',
  // A planned swap whose gate accepted and whose old boot ceased, but that could not continue in a new boot (the
  // session was not preserved, `origin` could not be confirmed as continuous, the new boot was refused, or the cessation was only
  // confirmed after the swap was held). The work is on `origin`: the Execution ends and a substitute resumes it through the queue.
  // `NO_PROGRESS_BETWEEN_BOOTS` is NOT here: it blocks.
  'BOOT_SWAP_SESSION_NOT_PRESERVED',
  'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS',
  'BOOT_SWAP_START_REFUSED',
  'BOOT_SWAP_CESSATION_UNCONFIRMED',
]);
/** A code without the dispatch phase prefix that may wrap it. */
const bareCode = (code: string) => {
  const prefix = failurePhases.find(item => code.startsWith(item));
  return prefix ? code.slice(prefix.length) : code;
};

/**
 * Ticket 50: host capacity refusals raised BEFORE any boot/preparation effect (free memory or storage below what this guest needs NOW). They
 * pass when another guest ends or space is freed, so they are transient: the Work keeps its queue position behind a persisted capacity wait,
 * and nothing is charged because nothing started.
 * v2 ticket 14 + Operator decision 5 (V2-30): `START_SERVICE_CAPACITY_REFUSED`, the sandbox's service refusing to start the boot for lack of
 * quota or capacity, is the same case: it waits and is attempted again by itself, with no impediment and no operational recovery.
 */
export const bootCapacityCodes = [
  'START_INSUFFICIENT_MEMORY_FOR_BOOT',
  'START_INSUFFICIENT_STORAGE_FOR_BOOT',
  'PREPARE_INSUFFICIENT_STORAGE_FOR_PREPARATION',
  'START_SERVICE_CAPACITY_REFUSED',
] as const;
export const isBootCapacityRefusal = (code: string | null | undefined) => (bootCapacityCodes as readonly string[]).includes(code ?? '');
/** the Harness ran out of the quota of its credential (the subscription's); the Work waits for its reset, neither recovered nor blocked. */
export const harnessQuotaCode = 'WORKER_HARNESS_QUOTA_LIMIT';
/**
 * the provider refused the call for its rate or capacity with the quota of the credential left; the Work waits a short wait that grows while
 * the rate limits of the credential repeat, neither recovered nor blocked, like the quota.
 */
export const harnessRateCode = 'WORKER_HARNESS_RATE_LIMIT';
/** A wait of the Harness credential (its quota, or its provider's rate): it holds every role of the credential and charges nothing. */
export const isHarnessWait = (code: string | null | undefined) => code === harnessQuotaCode || code === harnessRateCode;
/** The persisted wait of a quota limit: until the reset the Harness gave, or the fixed interval when it gave none ahead of `atMs`. */
export function harnessQuotaWait(resetsAtMs: number | null, atMs: number): { notBeforeMs: number; waitSeconds: number } {
  const notBeforeMs = resetsAtMs !== null && resetsAtMs > atMs ? resetsAtMs : atMs + harnessQuotaWaitSeconds * 1000;
  return { notBeforeMs, waitSeconds: Math.ceil((notBeforeMs - atMs) / 1000) };
}
/** The waits of rate limits in a row of one credential: 60, 120, 240, 480 and 960 s; from the next one on, the fixed interval of the quota. */
export const harnessRateWaitsSeconds = [60, 120, 240, 480, 960] as const;
/** The persisted wait of a rate limit that came after `streak` rate limits in a row of its credential. */
export function harnessRateWait(streak: number, atMs: number): { notBeforeMs: number; waitSeconds: number } {
  const waitSeconds = harnessRateWaitsSeconds[Math.max(0, Math.floor(streak))] ?? harnessQuotaWaitSeconds;
  return { notBeforeMs: atMs + waitSeconds * 1000, waitSeconds };
}
type RecordedExecution = Pick<ExecutionView, 'end' | 'held'>;
/** The limit an Execution recorded: at its end (the review round's hold keeps the facts), else at its hold. */
const recordedLimit = ({ end, held }: RecordedExecution) =>
  end ? { code: end.code, at: end.at, quota: end.quota ?? held?.quota } : { code: held?.code ?? null, at: held?.at ?? '', quota: held?.quota };
/** A rate limit of `credential` an Execution recorded: when, and its place in the run. Null: none. */
function rateLimitOf(execution: RecordedExecution, credential: string | null) {
  const { code, at, quota } = recordedLimit(execution);
  return code === harnessRateCode && quota && quota.credential === credential ? { at, streak: quota.streak ?? 0 } : null;
}
/** When an Execution that used `credential` ended without a 429 (null: it did not). */
const endedWithout429 = ({ end }: RecordedExecution, credential: string | null) =>
  end && !isHarnessWait(end.code) && end.credentials?.includes(credential) ? end.at : null;
/**
 * How many rate limits of `credential` came right before a new one, from the Executions every Work recorded: the run of the latest one plus
 * it, unless an Execution of the credential ended without a 429 after it. A used-up quota is not part of the run.
 */
export function harnessRateStreak(works: readonly Pick<WorkView, 'execution' | 'previousExecutions'>[], credential: string | null): number {
  const executions = works.flatMap(executionsOf);
  const latest = executions
    .map(execution => rateLimitOf(execution, credential))
    .reduce<ReturnType<typeof rateLimitOf>>((last, item) => (item && (!last || item.at > last.at) ? item : last), null);
  if (!latest) return 0;
  return executions.some(execution => (endedWithout429(execution, credential) ?? '') > latest.at) ? 0 : latest.streak + 1;
}
/**
 * The Harness wait (a used-up quota or a rate limit) that holds every role using one of `credentials` at `now` (ISO, as the waits'
 * `notBefore`): the latest one still running, whatever became of the Work that met it (the wait is the credential's, not only its Work's).
 * Null: none.
 */
export function harnessWaitHold(works: readonly Pick<WorkView, 'bootDeferral'>[], credentials: readonly (string | null)[], now: string) {
  const running = works.flatMap(({ bootDeferral: wait }) =>
    wait && isHarnessWait(wait.code) && credentials.includes(wait.credential ?? null) && wait.notBefore > now ? [wait] : [],
  );
  return running.reduce<(typeof running)[number] | null>((latest, wait) => (!latest || wait.notBefore > latest.notBefore ? wait : latest), null);
}

/** Persisted capacity waits (ticket 50): 15 s, 60 s, then 300 s repeated while the host stays short (a refusal costs no budget). */
export const bootCapacityWaitsSeconds = [15, 60, 300] as const;
export function bootCapacityWait(attempt: number): number {
  return bootCapacityWaitsSeconds[Math.min(Math.max(0, Math.floor(attempt)), bootCapacityWaitsSeconds.length - 1)]!;
}

/**
 * The Hold of an Unconfirmed start: `START_<adapter>_START_UNCONFIRMED`. The Factory does not know whether the Sandbox began;
 * an inventory that proves it did not returns the Work to the queue behind the capacity wait instead of blocking.
 */
export const isUnconfirmedStart = (code: string | null | undefined): code is string =>
  typeof code === 'string' && /^START_[A-Z][A-Z0-9_]*_START_UNCONFIRMED$/.test(code);
/** Whether a proven non-start with this Hold code returns to the queue behind the capacity wait instead of blocking. */
export const waitsAfterProvenAbsence = (code: string | null | undefined) => isBootCapacityRefusal(code) || isUnconfirmedStart(code);
/** The unconfirmed starts in a row of one Work that still wait and try again; the next one blocks like any refused start. */
export const unconfirmedStartLimit = 3;
/**
 * What the settlement of an Unconfirmed start proved absent does, from the Work's previous capacity wait: `wait` (with how many
 * waits of Unconfirmed start in a row it is, this one included) until the third, `block` on the third; null for any other code. A wait with
 * another code (a capacity refusal, a Harness limit) or no wait at all starts the count over.
 */
export function unconfirmedStartSettlement(input: {
  code: string | null | undefined;
  previous: { code: string; unconfirmedStarts?: number | undefined } | null | undefined;
}): { kind: 'wait'; unconfirmedStarts: number } | { kind: 'block' } | null {
  if (!isUnconfirmedStart(input.code)) return null;
  const previous = input.previous && isUnconfirmedStart(input.previous.code) ? (input.previous.unconfirmedStarts ?? 1) : 0;
  const unconfirmedStarts = previous + 1;
  return unconfirmedStarts >= unconfirmedStartLimit ? { kind: 'block' } : { kind: 'wait', unconfirmedStarts };
}

// Ticket 50: Sandbox.prepare refusals that complete before any native effect still runs (checks, or a refusal returned after the awaited
// work ended): the controller itself observed the end of the call, so its cessation is confirmed without a restart. Anything else (e.g. an
// incomplete or indeterminate preparation) keeps the Slot until the host evidence of the boot reconciliation.
const preparationRefusals = new Set([
  'ENVIRONMENT_CONFIGURATION_MISMATCH',
  'ARTIFACT_SEED_VERSION_CONFLICT',
  'ARTIFACT_SEED_SOURCE_DRIFT',
  'ARTIFACT_SEED_INVALID',
  'ARTIFACT_SEED_PATH_UNSAFE',
  'INSUFFICIENT_STORAGE_FOR_PREPARATION',
  'ENVIRONMENT_CLEANUP_PENDING',
  'SANDBOX_CONFIGURATION_INVALID',
  'CHECKOUT_NOT_COMPOSED',
  // Ticket 44: environment base refusals returned after the preparation VM's cessation was confirmed (or before any native effect).
  'ENVIRONMENT_BASE_PREPARATION_FAILED',
  'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE',
  'ENVIRONMENT_PREPARATION_VM_NOT_COMPOSED',
  'ENVIRONMENT_DECLARATION_INVALID',
  'ENVIRONMENT_NOT_PINNED',
  // An environment built from `.factory/Dockerfile`: returned once its verification MicroVM, if any, was asked to end (bounded by its duration).
  'ENVIRONMENT_BUILD_FAILED',
  'ENVIRONMENT_CONTRACT_UNMET',
]);
/** Ticket 44: refusals whose operator retry also retries the environment base preparation (the failed attempt is set aside, never deleted). */
export const environmentBaseRetryCodes = ['PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED', 'PREPARE_ENVIRONMENT_BASE_PREPARATION_INCOMPLETE'] as const;
/** Refusals of an environment built from `.factory/Dockerfile`: never retried by the Factory; the operator's retry builds it again. */
const environmentBuildRetryCodes = ['PREPARE_ENVIRONMENT_BUILD_FAILED', 'PREPARE_ENVIRONMENT_CONTRACT_UNMET'] as const;
const isEnvironmentBuildRefusal = (code: string) => (environmentBuildRetryCodes as readonly string[]).includes(code);
export const retriesEnvironmentBase = (code: string) => (environmentBaseRetryCodes as readonly string[]).includes(code) || isEnvironmentBuildRefusal(code);
/**
 * Ticket 50: whether a returned Sandbox refusal proves that nothing of this Execution's preparation/boot still runs. A `start` failure is the
 * Sandbox's definitive refusal (no boot launched, or a boot whose cessation it confirmed); an `indeterminate` result never is.
 */
export function refusedWithoutActivity(input: { phase: 'prepare' | 'start'; status: 'failure' | 'indeterminate'; code: string }): boolean {
  if (input.status !== 'failure') return false;
  return input.phase === 'start' || preparationRefusals.has(input.code);
}
/** Ticket 50: a boot/preparation refusal (`PREPARE_*`/`START_*`) that blocks and can only be retried by an explicit operator decision. */
export const blockingStartRefusal = (code: string | null | undefined): code is string =>
  typeof code === 'string' && blockedStartCodePattern.test(code) && !isBootCapacityRefusal(code);

/** Whether an interrupted Execution may come back through the queue as an operational recovery (counter + persisted wait) or must block. */
export function classifyInterruption(code: string | null): { kind: 'recoverable' } | { kind: 'blocking'; code: string } {
  const value = code ?? 'CONTROLLER_CRASH';
  if (transient.has(value) || isBootCapacityRefusal(value)) return { kind: 'recoverable' };
  if (transient.has(bareCode(value))) return { kind: 'recoverable' };
  return { kind: 'blocking', code: value };
}

/** What reconciliation established about the start of an interrupted Execution (spec §5.3). */
export type StartEvidence =
  | { kind: 'confirmed'; receiptId: string; source: 'notification' | 'receipt-discovered' }
  | { kind: 'not-started'; basis: 'no-activation-request' | 'receipt-absent-after-cessation' }
  | { kind: 'uncertain'; code: string };

/**
 * Start decision of an Execution whose activity ceased (spec §5.3): a complete synchronized receipt confirms the start (and its single
 * consumption) even without notification; absence proves non-start only with an intact listing, no earlier activation request or a confirmed
 * cessation; anything else keeps the reservation.
 */
export function startDecision(input: {
  confirmed: { receiptId: string } | null;
  phase: string;
  cessation: 'confirmed' | 'unconfirmed';
  observation: { kind: 'receipt'; receiptId: string } | { kind: 'absent' } | { kind: 'uncertain'; code: string } | null;
}): StartEvidence {
  if (input.confirmed) return { kind: 'confirmed', receiptId: input.confirmed.receiptId, source: 'notification' };
  // The activation request is committed (`activation-requested`) BEFORE Workers.activate: earlier phases never reached a worker.
  if (['reserved', 'prepared', 'booted'].includes(input.phase)) return { kind: 'not-started', basis: 'no-activation-request' };
  if (input.cessation !== 'confirmed') return { kind: 'uncertain', code: 'RECOVERY_CESSATION_UNCONFIRMED' };
  if (!input.observation) return { kind: 'uncertain', code: 'START_RECEIPT_OBSERVATION_NOT_COMPOSED' };
  if (input.observation.kind === 'receipt') return { kind: 'confirmed', receiptId: input.observation.receiptId, source: 'receipt-discovered' };
  if (input.observation.kind === 'absent') return { kind: 'not-started', basis: 'receipt-absent-after-cessation' };
  return { kind: 'uncertain', code: input.observation.code };
}

/**
 * Cessation of a preparation in flight (phase `reserved`), never ASSUMED: its host subprocesses run outside any supervised group, so it needs
 * the inventory's evidence that none can still run — no own environment yet, and the repository's Git cache not left in preparation (its git
 * commands run under the cache's own lock). A listed own environment is observed by the host (`observe`).
 */
export function preparationCessation(input: {
  inventory:
    | 'empty'
    | 'unknown'
    | { environments: readonly { environment: string; workId: string | null }[]; cache: readonly { repositoryId: number | null; state: string }[] };
  workId: string;
  repositoryId: number | null;
}): { kind: 'decided'; result: 'confirmed' | 'unconfirmed'; basis: string } | { kind: 'observe'; environment: string } {
  const inventory = input.inventory;
  if (inventory === 'unknown') return { kind: 'decided', result: 'unconfirmed', basis: 'preparation:runtime-inventory-unknown' };
  if (inventory === 'empty') return { kind: 'decided', result: 'confirmed', basis: 'preparation:no-environment' };
  const cache = inventory.cache.find(item => item.repositoryId === input.repositoryId);
  if (cache && cache.state !== 'idle') return { kind: 'decided', result: 'unconfirmed', basis: 'preparation:git-cache-not-reconciled' };
  const listed = inventory.environments.find(item => item.workId === input.workId);
  return listed ? { kind: 'observe', environment: listed.environment } : { kind: 'decided', result: 'confirmed', basis: 'preparation:no-environment' };
}

/**
 * Cessation from the host's observation of an environment's current boot (`prefix` names a preparation in flight): never booted or a confirmed
 * end has ceased; an indeterminate observation without a boot (a preparation that never completed) stays unconfirmed; a live boot is stopped.
 */
export function observedCessation<B extends string>(
  observed: { condition: string; cessationConfirmed: boolean; boot?: B | null } | null,
  prefix: string,
): { kind: 'decided'; result: 'confirmed' | 'unconfirmed'; basis: string; boot: B | null } | { kind: 'stop'; boot: B } {
  if (!observed) return { kind: 'decided', result: 'unconfirmed', basis: 'observe-failed', boot: null };
  if (observed.condition === 'not-booted') return { kind: 'decided', result: 'confirmed', basis: `${prefix}never-booted`, boot: null };
  if (observed.cessationConfirmed)
    return { kind: 'decided', result: 'confirmed', basis: `${prefix}current-boot-${observed.condition}`, boot: observed.boot ?? null };
  if (!observed.boot) return { kind: 'decided', result: 'unconfirmed', basis: `${prefix}observed-${observed.condition}`, boot: null };
  return { kind: 'stop', boot: observed.boot };
}

export type InterruptionSettlement =
  | {
      decision: 'kept';
      code: 'RECOVERY_CESSATION_UNCONFIRMED';
      start: { kind: 'not-started' | 'uncertain'; detail: 'cessation-unconfirmed' };
      releaseReservation: boolean;
    }
  | { decision: 'requeued' | 'blocked'; code: string | null; start: { kind: 'not-started' | 'uncertain'; detail: string } }
  | { decision: 'started'; start: { kind: 'confirmed'; detail: string } };
/**
 * How an interrupted Execution is settled once its cessation was observed (confirmed or not). Unconfirmed cessation keeps the Slot (local
 * uncertainty); before the activation request no worker can have started, so only then is the reservation released. With confirmed cessation
 * a proven non-start requeues (same queue position) unless its held cause blocks; an uncertain start blocks for a decision; a confirmed start
 * goes on to the end of the Execution (`endDecision`).
 */
export function interruptionSettlement(input: {
  cessation: 'confirmed' | 'unconfirmed';
  preActivation: boolean;
  start: StartEvidence;
  heldCode: string | null;
  /** The capacity wait the Work carries from before (the run of unconfirmed starts, if any). */
  previousWait?: { code: string; unconfirmedStarts?: number | undefined } | null | undefined;
}): InterruptionSettlement {
  if (input.cessation !== 'confirmed')
    return {
      decision: 'kept',
      code: 'RECOVERY_CESSATION_UNCONFIRMED',
      start: { kind: input.preActivation ? 'not-started' : 'uncertain', detail: 'cessation-unconfirmed' },
      releaseReservation: input.preActivation,
    };
  const start = input.start;
  if (start.kind === 'uncertain') return { decision: 'blocked', code: start.code, start: { kind: 'uncertain', detail: start.code } };
  if (start.kind === 'confirmed') return { decision: 'started', start: { kind: 'confirmed', detail: `${start.source}:${start.receiptId}` } };
  const absent = { kind: 'not-started' as const, detail: start.basis };
  if (isUnconfirmedStart(input.heldCode)) {
    const settled = unconfirmedStartSettlement({ code: input.heldCode, previous: input.previousWait });
    return settled?.kind === 'wait'
      ? { decision: 'requeued', code: input.heldCode, start: absent }
      : { decision: 'blocked', code: input.heldCode, start: absent };
  }
  const classified = classifyInterruption(input.heldCode);
  return classified.kind === 'blocking'
    ? { decision: 'blocked', code: classified.code, start: absent }
    : { decision: 'requeued', code: input.heldCode, start: absent };
}

/** The settlement of a started interrupted Execution by its end: a failure is ONE operational recovery, a stop continues administratively. */
export const endDecision = (outcome: 'completed' | 'failure' | 'question' | 'timeout' | 'stopped') =>
  outcome === 'stopped' ? 'administrative-continuation' : outcome === 'failure' ? 'operational-recovery' : 'settled';

/** A confirmed cessation lifts an earlier unconfirmed-cessation block (its evidence stays in the recovery records). */
export const withoutCessationBlock = <T extends { code: string }>(impediments: readonly T[]): T[] =>
  impediments.filter(item => item.code !== 'RECOVERY_CESSATION_UNCONFIRMED');

/** Global dispatch gate after the boot inventory (spec §5.2): unknown resources or authority keep dispatch closed; local uncertainty does not. */
export function dispatchGate(input: {
  executionComposed: boolean;
  inventory: 'empty' | 'unknown' | 'listed';
  tasks: number;
  unknownResources: string[];
  orphanSlots: string[];
}): { reason: null | 'RECONCILIATION_REQUIRED' | 'EXECUTION_NOT_ENABLED'; closing: string[] } {
  const closing: string[] = [];
  if (input.inventory === 'unknown') closing.push('RUNTIME_INVENTORY_UNKNOWN');
  if (input.tasks > 0) closing.push('PERSISTED_TASKS_PRESENT');
  closing.push(...input.unknownResources);
  for (const item of input.orphanSlots) closing.push(`SLOT_WITHOUT_CURRENT_EXECUTION:${item}`);
  if (closing.length) return { reason: 'RECONCILIATION_REQUIRED', closing };
  return { reason: input.executionComposed ? null : 'EXECUTION_NOT_ENABLED', closing };
}

/** The common part of the Operator's act over a boot the host did not confirm: inspect the host, then restart the controller. */
const restartControllerAct =
  'Inspect the environment (`factory show`) and stop what still runs on the host; then restart the controller (`factory run`, or its service): its boot ';

/**
 * What the Hold of an unconfirmed start tells the Operator: the Slot stays occupied until the adapter answers again and its inventory
 * proves that the Sandbox did not start; the periodic probe (every 5 minutes) then releases it by itself. The controller restart is only
 * the Operator's resource when the Hold persists.
 */
export const unconfirmedStartNextStep =
  'The Sandbox did not answer the boot request, so it is unknown whether it started: the Slot stays occupied until the adapter answers ' +
  'again and its inventory proves that the Sandbox did not start. The controller probes this every 5 minutes and, once proven, releases ' +
  'the Slot by itself, charges nothing and returns the Work to the capacity wait: no Operator act is needed. Only if the Hold persists ' +
  '(for example, an orphan Sandbox of this installation prevents the proof), inspect the environment (`factory show`), stop what still ' +
  'runs on the host and restart the controller (`factory run`, or its service).';

/** What the Hold of a Sandbox refusal of the preparation or the boot tells the Operator. */
export function sandboxRefusalNextStep(phase: 'prepare' | 'start', code: string): string {
  if (phase === 'prepare') return 'Preparation did not complete; it is never retried automatically. Inspect the environment (ticket 26 recovery).';
  if (!isUnconfirmedStart(code)) return 'The boot did not become operational; no automatic retry. Observe/stop the environment explicitly.';
  return unconfirmedStartNextStep;
}

/**
 * The operator's act over an unconfirmed cessation, told by the Block's own next step and by its Notice alike: inspect the host and restart
 * the controller, whose boot observes the cessation again and releases the Slot.
 */
export const cessationUnconfirmedAct = `${restartControllerAct}observes the cessation again and releases the Slot.`;

export function recoveryImpediment(
  code: 'RECOVERY_CESSATION_UNCONFIRMED' | 'RECOVERY_START_UNCERTAIN' | 'RECOVERY_BLOCKED',
  detail: string,
  since: string,
): Impediment {
  const nextStep =
    code === 'RECOVERY_CESSATION_UNCONFIRMED'
      ? `The host could not confirm the cessation of this Work's own boot/worker/subprocesses (${detail}); its Slot and reservation are kept and no ` +
        `substitute starts. ${cessationUnconfirmedAct}`
      : code === 'RECOVERY_START_UNCERTAIN'
        ? `It cannot be established whether the interrupted Execution started (${detail}); its budget reservation counts as spent, and the Factory ` +
          'resumes the Work by itself in one operational recovery once nothing of the Execution can still act.'
        : blockedRecoveryOwner(detail) === 'operator'
          ? `The interrupted Execution ended with ${detail}, a configuration or credential failure of the installation that repeating cannot fix: ` +
            'nothing is retried automatically. Fix it in the installation, then `factory cancel <work>` and `factory new <owner/repo#number>` for a new cycle.'
          : `The interrupted Execution ended with ${detail}, which is not a transient operational failure: nothing is retried automatically. Inspect ` +
            'the Execution evidence and decide explicitly.';
  // The evidence the host gave for an unconfirmed cessation is what the Notice tells it by: another evidence, another Notice.
  const evidence = code === 'RECOVERY_CESSATION_UNCONFIRMED' ? { detail } : {};
  return impediment({ code, scope: 'work', since, nextStep, ...evidence }, code === 'RECOVERY_BLOCKED' ? blockedRecoveryOwner(detail) : undefined);
}

/**
 * Ticket 41: the token of a blocked request's reference — the invocation that preserved it, else its Records reference, else the Execution —
 * so a missing or odd identity still yields a reference the operator can name (`blockedRequestReference`, contracts).
 */
export function blockedRequestToken(input: { invocationId: string | null | undefined; records: readonly string[]; executionId: string }): string {
  for (const candidate of [input.invocationId, ...input.records, input.executionId]) if (candidate && blockedReferenceToken.test(candidate)) return candidate;
  return 'unidentified';
}

/**
 * Ticket 41: only a POSITIVE resolution of THAT request lifts the need for an override: its Question (by the blocked `questionId`, or — when the
 * record was unreadable — a Question of the same invocation) bound to the Execution, or a LATER reconciliation that recorded it from Records.
 * A later reconciliation that merely did not block (absent, unresolved...) resolves nothing.
 */
export function positiveResolution(input: {
  blocked: { questionId: string | null; at: string };
  executionId: string;
  invocationId: string;
  questions: readonly { questionId: string; executionId: string; invocationId: string }[];
  recovery: readonly { at: string; question?: string | undefined }[];
}): boolean {
  const { blocked } = input;
  const own = input.questions.some(
    item => item.executionId === input.executionId && (blocked.questionId ? item.questionId === blocked.questionId : item.invocationId === input.invocationId),
  );
  const later = input.recovery.some(
    item =>
      item.at > blocked.at &&
      item.question !== undefined &&
      (blocked.questionId ? item.question === `recorded:${blocked.questionId}` : item.question.startsWith('recorded:')),
  );
  return own || later;
}

/** `RECOVERY_BLOCKED` by a lost Builder request (ticket 27), with the explicit exit of ticket 41. */
export function blockedRequestImpediment(workId: string, reference: string, code: string, since: string): Impediment {
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        `The interrupted Builder preserved a request in Records that could not be read intact (${code}); the lost request is never reconstructed. ` +
        'The Factory continues WITHOUT it by itself, in one operational recovery unit, once nothing of the Execution can still act; or ' +
        `\`factory resume ${workId} --override-blocked-recovery ${reference} --request-id <id>\`, or \`factory cancel ${workId}\`.`,
    },
    'none',
  );
}

/** What a provider said when it refused a reviewer's request: the role, the HTTP status and its own message. */
export type ReviewerRefusal = { role: ReviewerRole; status: number; message: string };
/** The provider's own words, as data the operator reads (never an instruction). */
export const providerSaid = (refusals: readonly Omit<ReviewerRefusal, 'role'>[]) =>
  refusals.map(item => ` The API answered ${item.status}: "${item.message}".`).join('');
/** How the operator renews a refused credential: the login of the Harness or provider that reads it. */
export const credentialRenewal =
  'Renew it with `factory login --harness claude-code` (a role on Claude Code) or `factory login --provider opencode-go --root <root>` (a role ' +
  'on opencode-go), or check the account of the subscription or API key (OpenCode Go: the subscription of the workspace)';
/** What the operator checks when OpenCode Go refused a request for good: the model and the privacy settings of the workspace. */
export const opencodeGoRefusalFix =
  'Check the model of the role and the privacy settings of the OpenCode workspace (DeepSeek requires the region Global in Settings › Privacy)';

// The worker refused the role's Claude Code credential file before opening the session.
const unreadableCredential =
  'The worker could not read the Claude Code credential of the role (the `credentialFile` of `models.<role>`): it must be an absolute path to a ' +
  'regular file of this user, mode 0600, in the format `factory login` writes; fix it or run `factory login --harness claude-code`';
/** What the operator fixes when the Harness refused the Builder's credential, does not know its model or cannot run it with OAuth, and what
 * to inspect when one response of the model passed the per-response byte limit. */
const harnessFixes: Partial<Record<string, string>> = {
  WORKER_CREDENTIAL_INVALID: unreadableCredential,
  CLAUDE_CODE_CREDENTIAL_FORMAT: unreadableCredential,
  WORKER_CREDENTIAL_REFUSED:
    'The Harness refused the Claude Code credential of the Builder (the `credentialFile` of `models.builder`): renew it with ' +
    '`factory login --harness claude-code`, or check the account of the subscription or API key',
  WORKER_MODEL_NOT_FOUND:
    'The Harness does not know the model of the Builder: fix the `modelId` of `models.builder` in the configuration and restart the Factory',
  WORKER_MODEL_OAUTH_UNSUPPORTED:
    'The model of `models.builder` does not run with an OAuth login: change the model or use a profile with `apiKey`, and restart the Factory',
  WORKER_HARNESS_CREDITS_EXHAUSTED:
    'The provider says the account of the Builder has no balance or credits (the login of the Factory or the `credentialFile` of `models.builder`): ' +
    'add credits or renew the plan at the provider, then continue',
  WORKER_PROVIDER_OUTPUT_LIMIT:
    'A response of the model passed 16 MiB, the limit per response of the provider stream: inspect the session of the Execution ' +
    '(`factory show`, `factory logs`) and fix the cause',
};
/** What the operator fixes when the model's provider itself refused the Builder's request (an opencode-go key), by the failure. */
const providerRefusalFixes: Partial<Record<string, string>> = {
  WORKER_CREDENTIAL_REFUSED: `The provider refused the API key of the Builder (the \`credentialFile\` of \`models.builder\`) or its subscription. ${credentialRenewal}`,
  WORKER_PROVIDER_REFUSED: `The provider refused the request of the Builder's model for good. ${opencodeGoRefusalFix}, and restart the Factory`,
};
/** The fix of a returned failure, with the provider's own answer when its refusal ended the Execution. */
function failureFix(code: string, cause: InterruptionCause | undefined) {
  if (cause?.kind !== 'provider-refusal') return harnessFixes[code];
  return `${providerSaid([cause]).trim()} ${providerRefusalFixes[code] ?? harnessFixes[code] ?? 'Inspect the Execution evidence (`factory show`, `factory logs`) and fix the cause'}`;
}

/**
 * Acceptance finding A9: `RECOVERY_BLOCKED` by a failure the Execution itself RETURNED, that is not transient and that the Factory does not
 * retry by itself (`returnedFailureRecovery`): a configuration or credential failure, or the same failure twice in a row. Nothing is
 * retried automatically; the exit is the same explicit override as ticket 41.
 */
export function blockedFailureImpediment(
  workId: string,
  reference: string,
  code: string,
  since: string,
  why: 'deterministic' | 'repeated' | 'publication' | 'reconciled' | 'unexpected',
  /** The cause the Builder's worker recorded at its end: a provider's refusal carries the API's answer. */
  endCause?: InterruptionCause,
): Impediment {
  const cause =
    why === 'deterministic'
      ? 'a configuration or credential failure that repeating cannot fix'
      : why === 'repeated'
        ? 'not a transient operational failure, and the previous Execution of this Work ended with the same failure'
        : why === 'publication'
          ? 'not a transient operational failure of a publication activation (its effects are decided by the discovery, never by a repetition)'
          : why === 'unexpected'
            ? 'an unexpected failure before any worker started'
            : 'not a transient operational failure';
  const fix = failureFix(bareCode(code), endCause);
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        `The Execution ended with ${code}, which is ${cause}: ` +
        `nothing is retried automatically. ${fix ?? 'Inspect the Execution evidence (`factory show`, `factory logs`) and fix the cause'}; then, to continue in a substitute ` +
        `Execution, \`factory resume ${workId} --override-blocked-recovery ${reference} --request-id <id>\` (one operational recovery unit), or \`factory cancel ${workId}\`.`,
    },
    blockedRecoveryOwner(why === 'repeated' || why === 'publication' ? null : code),
  );
}

/**
 * Acceptance finding A9, part B (Operator decision of 2026-11-22: bounded self-recovery before an operator command): a returned failure
 * that is not transient is recovered by ONE automatic operational recovery (ticket 26's ordinary path and budget), EXCEPT (a) a
 * deterministic configuration/credential failure and (b) the same code that already ended the previous Execution of this Work — those keep
 * `RECOVERY_BLOCKED` with its override, as does a publication activation (never repeated). `code`: the blocking code (`blocksReturnedFailure`); `previous`: the end of the Execution before.
 */
export function returnedFailureRecovery(input: {
  code: string;
  previous: { outcome: string; code: string | null } | null;
  /** The Execution was a publish-only activation: its attempt is decided by the discovery and never repeated (spec §9.1). */ publication?: boolean;
}): { kind: 'recover' } | { kind: 'block'; why: 'deterministic' | 'repeated' | 'publication' } {
  if (input.publication) return { kind: 'block', why: 'publication' };
  if (catalogedFailure(input.code)) return { kind: 'block', why: 'deterministic' };
  if (input.previous?.outcome === 'failure' && input.previous.code === input.code) return { kind: 'block', why: 'repeated' };
  return { kind: 'recover' };
}

/**
 * Acceptance finding A9: the code of an ended Execution whose confirmed cessation would leave the Work open with nothing to do and nothing
 * to decide — a returned failure that is not transient (so not `classifyInterruption`'s recovery; `returnedFailureRecovery` answers it),
 * on an open Work that is not being cancelled, has no recovery pending and has no decision of its own: its own impediment (two boots
 * without progress), the reviewer retry limit (ticket 51), a lost request (ticket 27) or an override already given (ticket 41). Else null.
 */
export function blocksReturnedFailure(input: {
  result: string;
  cancelling: boolean;
  pendingRecovery: boolean;
  impediments: readonly { code: string }[];
  end: { outcome: string; code: string | null };
  /** The Execution already carries a blocked request or its override. */ decided: boolean;
}): string | null {
  if (input.end.outcome !== 'failure' || input.result !== 'open' || input.cancelling || input.pendingRecovery || input.decided) return null;
  const classified = classifyInterruption(input.end.code);
  if (classified.kind !== 'blocking' || isReviewerStop(classified.code)) return null;
  return input.impediments.some(item => item.code === 'RECOVERY_BLOCKED' || item.code === classified.code) ? null : classified.code;
}

export type OverrideFacts = {
  work: { result: string; current: boolean; impediments: readonly { code: string }[] } | null;
  execution: {
    state: string;
    slotHeld: boolean;
    end: { outcome: string; code: string | null; cessation: string } | null;
    blockedRequest?: { reference: string; code: string; cause?: BlockedRequestView['cause']; override: { reference: string } | null } | undefined;
    /** The hold that released a never started Execution, with the cessation its settlement confirmed (absent: not released by a hold). */
    released?: { code: string; cessation: string } | null | undefined;
    /**
     * The Execution was charged to the pending recovery and released it without consumption, so that recovery stays pending: the override
     * of an unexpected failure before any worker started reuses it instead of refusing.
     */
    ownRecoveryKept?: boolean | undefined;
  } | null;
  /** The reference the operator named. */
  reference: string;
  /** Live own activity of the Work in this controller process. */
  running: boolean;
  /** `positiveResolution` of the blocked request (its Question recorded by a later complete read). */
  resolved: boolean;
  /** The Work has a cancellation (stopping or ceased): never continued. */
  cancelling: boolean;
  /** An operational recovery is already pending: an override never opens a second or ambiguous one. */
  pendingRecovery: boolean;
};

/**
 * Ticket 41 (spec §5.5 "conteúdo perdido bloqueia" + explicit operator decision): whether the operator may continue a Work whose recovery is
 * blocked by a lost Builder request. Only for EXACTLY the blocked reference, after confirmed cessation, with no activity or Slot, and only
 * while no later complete read resolved the request. Accepting never reconstructs the request; it lifts only that block.
 */
export function overrideBlockedRecoveryDecision(
  input: OverrideFacts,
): { kind: 'accept'; code: string } | { kind: 'already'; code: string } | { kind: 'refuse'; code: string } {
  const { work, execution } = input;
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!work.current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result !== 'open')
    return { kind: 'refuse', code: work.result === 'cancelled' ? 'WORK_CANCELLED' : work.result === 'delivered' ? 'WORK_DELIVERED' : 'WORK_NOT_OPEN' };
  if (input.cancelling) return { kind: 'refuse', code: 'WORK_CANCELLING' };
  const blocked = work.impediments.some(item => item.code === 'RECOVERY_BLOCKED');
  const request = execution?.blockedRequest;
  if (!blocked && request?.override?.reference === input.reference) return { kind: 'already', code: 'BLOCKED_RECOVERY_ALREADY_OVERRIDDEN' };
  if (!blocked) return { kind: 'refuse', code: 'RECOVERY_NOT_BLOCKED' };
  if (!execution || !request || request.override) return { kind: 'refuse', code: 'BLOCK_NOT_A_LOST_REQUEST' };
  if (request.reference !== input.reference) return { kind: 'refuse', code: 'BLOCKED_REFERENCE_MISMATCH' };
  const refused = blockedExecutionRefusal(input, execution, request);
  return refused ? { kind: 'refuse', code: refused } : { kind: 'accept', code: request.code };
}

type BlockedExecution = NonNullable<OverrideFacts['execution']>;
/**
 * Why the Execution behind a referenced block cannot be continued now, or null. An unexpected failure before any worker started left the
 * Execution released by its hold, any other block left it ended: either one stopped with confirmed cessation, with the blocked code.
 */
function blockedExecutionRefusal(input: OverrideFacts, execution: BlockedExecution, request: NonNullable<BlockedExecution['blockedRequest']>): string | null {
  const stop = blockedStop(execution, request);
  if (input.running || !stop) return 'EXECUTION_ACTIVE';
  const { stopped } = stop;
  if (!stopped || stopped.cessation !== 'confirmed') return 'CESSATION_NOT_CONFIRMED';
  if (execution.slotHeld) return 'SLOT_HELD';
  if (input.resolved) return 'REQUEST_RESOLVED_BY_RECORDS';
  if (stopped.outcome !== 'failure' || stopped.code !== request.code) return 'BLOCK_CHANGED';
  return pendingRecoveryAllows(input, execution, request) ? null : 'RECOVERY_ALREADY_PENDING';
}
/** No recovery is pending, or the only one is what the blocked Execution of an unexpected failure was charged to and kept: it is reused. */
const pendingRecoveryAllows = (input: OverrideFacts, execution: BlockedExecution, request: NonNullable<BlockedExecution['blockedRequest']>) =>
  !input.pendingRecovery || (request.cause === 'unexpected-failure' && Boolean(execution.ownRecoveryKept));
/** How the Execution behind the block stopped, as its cause says it must have: null when it is not in that state. */
function blockedStop(execution: BlockedExecution, request: NonNullable<BlockedExecution['blockedRequest']>) {
  if (request.cause !== 'unexpected-failure') return execution.state === 'ended' ? { stopped: execution.end } : null;
  return execution.state === 'released' ? { stopped: execution.released && { outcome: 'failure', ...execution.released } } : null;
}

/** Whether the block of a failure before any worker started is the developer's, with the referenced override and the stop Question as exits. */
export const developerDecidesBlock = (code: string) => !blockingStartRefusal(code) && blockedRecoveryOwner(code) === 'developer';

/**
 * The code of a block an earlier version recorded for an unexpected failure before any worker started without its reference: the
 * Execution released by its hold after a settlement that confirmed the cessation and blocked with that code, a failure the developer
 * decides, and neither a reference nor a refused start of its own. Null for anything else.
 */
export function unreferencedUnexpectedBlock(input: {
  impediments: readonly { code: string }[];
  execution: {
    state: string;
    slotHeld: boolean;
    held: { code: string } | null | undefined;
    blockedRequest: unknown;
    blockedStart: unknown;
    recovery: readonly { decision: string; code: string | null; cessation: { result: string } }[] | undefined;
  } | null;
}): string | null {
  const execution = input.execution;
  if (!execution || !input.impediments.some(item => item.code === 'RECOVERY_BLOCKED') || !unreferencedReleaseByHold(execution)) return null;
  const code = execution.held!.code;
  const settled = execution.recovery?.at(-1);
  if (settled?.decision !== 'blocked' || settled.code !== code || settled.cessation.result !== 'confirmed') return null;
  return developerDecidesBlock(code) ? code : null;
}
const unreferencedReleaseByHold = (execution: NonNullable<Parameters<typeof unreferencedUnexpectedBlock>[0]['execution']>) =>
  execution.state === 'released' && !execution.slotHeld && Boolean(execution.held) && !execution.blockedRequest && !execution.blockedStart;

/** Which refusal codes each explicit remedy applies to. */
export const startRetryRemedyCodes: Record<StartRetryRemedy, readonly string[]> = {
  'recreate-artifact-seed': ['PREPARE_ARTIFACT_SEED_VERSION_CONFLICT'],
};
const remedyEffects: Record<StartRetryRemedy, string> = {
  'recreate-artifact-seed': 'recreate-artifact-seed to set the divergent /artifacts copy aside and write a fresh seed',
};

/** Ticket 50: the remedies the operator may name for a refusal code (shown in the impediment). */
export const remediesFor = (code: string) =>
  (Object.keys(startRetryRemedyCodes) as StartRetryRemedy[]).filter(remedy => startRetryRemedyCodes[remedy].includes(code));

/**
 * A refused start the Factory retries by itself, each attempt one recovery unit: the environment base is prepared again. Null: not a
 * refusal the Factory retries.
 */
export function automaticStartRemedy(code: string): { kind: 'retry' } | null {
  if (isEnvironmentBuildRefusal(code)) return null;
  return retriesEnvironmentBase(code) ? { kind: 'retry' } : null;
}

/** `RECOVERY_BLOCKED` by a boot/preparation refusal (ticket 50), with its explicit exit (operator retry through one operational recovery). */
export function blockedStartImpediment(workId: string, code: string, detail: string | null, since: string): Impediment {
  const remedies = remediesFor(code);
  const why = code.endsWith('ENVIRONMENT_CONFIGURATION_MISMATCH')
    ? ' The record of the prepared environment does not match this Work: restore it ' +
      'and retry, or `factory cancel` + `factory new` for a NEW environment (the current one and its unpublished work are not reused).'
    : isEnvironmentBuildRefusal(code)
      ? " The environment could not be built from the Work's pinned .factory/Dockerfile, or the image it built does not meet the Environment " +
        'contract; the cause is above. Fix .factory/ on the base branch and start a NEW cycle (this Work stays pinned to its declaration), or ' +
        'retry if the cause was transient (e.g. a moving base tag): the retry builds the same declaration again.'
      : retriesEnvironmentBase(code)
        ? " The environment of the Work's pinned .factory/ could not be prepared; the cause is above. Nothing else was used instead (no other " +
          'image). Fix the cause (on the base branch, then start a NEW cycle, since this Work stays pinned to its declaration), or retry if it was ' +
          'transient: the retry sets the failed attempt aside and prepares the environment again.'
        : '';
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        `The Execution's boot/preparation was refused with ${code}${detail ? ` (${detail})` : ''}; ` +
        `nothing started and nothing is retried automatically.${why} After inspecting/fixing the cause, retry it explicitly: ` +
        `\`factory resume ${workId} --retry-blocked-start ${code} --request-id <id>\`` +
        (remedies.length ? ` (or with \`--remedy ${remedies.join('|')}\`: ${remedies.map(remedy => remedyEffects[remedy]).join('; ')})` : '') +
        `, one operational recovery unit; or \`factory cancel ${workId}\`.`,
    },
    blockedRecoveryOwner(retriesEnvironmentBase(code) ? null : code),
  );
}

export type StartRetryFacts = {
  work: { result: string; current: boolean; impediments: readonly { code: string }[] } | null;
  execution: {
    state: string;
    started: boolean;
    slotHeld: boolean;
    blockedStart?: { code: string; cessation: 'confirmed' | 'unconfirmed'; retry: { code: string } | null } | undefined;
  } | null;
  /** The refusal code the operator named. */
  code: string;
  remedy: StartRetryRemedy | null;
  /** Live own activity of the Work in this controller process. */
  running: boolean;
  cancelling: boolean;
};

/**
 * Generic operator retry of a refused boot/preparation: accepted
 * only for EXACTLY the refusal that blocked the Work, after confirmed cessation (the refused Execution was released: no activity, no Slot,
 * nothing started), and with a remedy only where it applies. Accepting lifts only that block; the Work returns through ONE operational recovery.
 */
export function retryBlockedStartDecision(
  input: StartRetryFacts,
): { kind: 'accept'; code: string } | { kind: 'already'; code: string } | { kind: 'refuse'; code: string } {
  const { work, execution } = input;
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!work.current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result !== 'open')
    return { kind: 'refuse', code: work.result === 'cancelled' ? 'WORK_CANCELLED' : work.result === 'delivered' ? 'WORK_DELIVERED' : 'WORK_NOT_OPEN' };
  if (input.cancelling) return { kind: 'refuse', code: 'WORK_CANCELLING' };
  const blocked = work.impediments.some(item => item.code === 'RECOVERY_BLOCKED');
  const refusal = execution?.blockedStart;
  if (!blocked && refusal?.retry?.code === input.code) return { kind: 'already', code: 'BLOCKED_START_ALREADY_RETRIED' };
  if (!blocked) return { kind: 'refuse', code: 'RECOVERY_NOT_BLOCKED' };
  if (!execution || !refusal || refusal.retry) return { kind: 'refuse', code: 'BLOCK_NOT_A_START_REFUSAL' };
  if (refusal.code !== input.code) return { kind: 'refuse', code: 'BLOCKED_CODE_MISMATCH' };
  if (input.running || execution.state !== 'released') return { kind: 'refuse', code: 'EXECUTION_ACTIVE' };
  if (execution.started) return { kind: 'refuse', code: 'BLOCK_NOT_A_START_REFUSAL' };
  if (refusal.cessation !== 'confirmed') return { kind: 'refuse', code: 'CESSATION_NOT_CONFIRMED' };
  if (execution.slotHeld) return { kind: 'refuse', code: 'SLOT_HELD' };
  if (input.remedy && !startRetryRemedyCodes[input.remedy]?.includes(input.code)) return { kind: 'refuse', code: 'REMEDY_NOT_APPLICABLE' };
  return { kind: 'accept', code: input.code };
}

/** Ticket 51: the code of an Execution stopped because a reviewer failed again after its automatic retries in the round (ticket 28). */
export const reviewerRetryLimitCode = 'REVIEWER_RETRY_LIMIT';

/** Ticket 51: `RECOVERY_BLOCKED` by REVIEWER_RETRY_LIMIT, naming the only two operator decisions. */
export function reviewerRetryLimitImpediment(workId: string, since: string): Impediment {
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        'A reviewer failed again after its 2 automatic retries in the review round ' +
        '(REVIEWER_RETRY_LIMIT); its own boot was stopped. The Factory opens a new review round by itself, in one operational recovery unit ' +
        '(the Builder resumes on the preserved workspace and hands off again for a new round with the current reviewer budget); or ' +
        `\`factory resume ${workId} --new-review-round --request-id <id>\`, or \`factory cancel ${workId}\`. The unverified round is never accepted as verified.`,
    },
    'none',
  );
}

/** The code of an Execution stopped because the Harness refused a reviewer's credential: retrying the reviewer cannot fix it. */
export const reviewerCredentialCode = 'REVIEWER_CREDENTIAL_REFUSED';
/** The code of an Execution stopped because the model's provider refused a reviewer's request for good: retrying cannot fix it. */
export const reviewerProviderRefusedCode = 'REVIEWER_PROVIDER_REFUSED';
/** An Execution stopped in its review round for the operator's decision: a new review round, or cancel. */
export const isReviewerStop = (code: string | null | undefined) =>
  code === reviewerRetryLimitCode || code === reviewerCredentialCode || code === reviewerProviderRefusedCode;

/** `RECOVERY_BLOCKED` by REVIEWER_CREDENTIAL_REFUSED, naming the credential of each refused reviewer, the API's answer and the login that renews it. */
export function reviewerCredentialImpediment(
  workId: string,
  roles: readonly ReviewerRole[],
  since: string,
  refusals: readonly ReviewerRefusal[] = [],
): Impediment {
  const named = roles.map(role => `the ${role} reviewer (the \`credentialFile\` of \`models.${role}\`)`).join(' and of ');
  const credentials = named || 'a reviewer (the `credentialFile` of its entry in `models`)';
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        `The Harness refused the credential of ${credentials} (REVIEWER_CREDENTIAL_REFUSED); its own boot was stopped and nothing is ` +
        `retried automatically.${providerSaid(refusals)} ${credentialRenewal}; then ` +
        `\`factory resume ${workId} --new-review-round --request-id <id>\` (one operational recovery unit: the Builder resumes on the preserved ` +
        `workspace and hands off again for a new round), or \`factory cancel ${workId}\`.`,
    },
    blockedRecoveryOwner(null),
  );
}

/** `RECOVERY_BLOCKED` by REVIEWER_PROVIDER_REFUSED: the provider refused a reviewer's request for good, with the API's answer. */
export function reviewerProviderRefusedImpediment(workId: string, refusals: readonly ReviewerRefusal[], since: string): Impediment {
  const roles = refusals.map(item => `the ${item.role} reviewer`).join(' and ') || 'a reviewer';
  return impediment(
    {
      code: 'RECOVERY_BLOCKED',
      scope: 'work',
      since,
      nextStep:
        `The model's provider refused the request of ${roles} for good (REVIEWER_PROVIDER_REFUSED); its own boot was stopped and nothing is ` +
        `retried automatically.${providerSaid(refusals)} ${opencodeGoRefusalFix}; then ` +
        `\`factory resume ${workId} --new-review-round --request-id <id>\` (one operational recovery unit), or \`factory cancel ${workId}\`.`,
    },
    blockedRecoveryOwner(null),
  );
}

/** A completed Execution's verification reason when its reviewed round had no complete opinion of both reviewers. */
export const reviewIncompleteCode = 'REVIEW_INCOMPLETE';
type ReviewerOutcome = { opinion: Pick<ReviewOpinion, 'conclusion' | 'hostChecks' | 'limitations'> | null };
/** The Work's publication was refused for that Execution because its review ended incomplete: nothing was published from it. */
export function reviewIncompleteRefused(publication: PublicationView | null | undefined, executionId: string | undefined): boolean {
  return (
    publication?.state === 'not-publishable' &&
    publication.basisExecutionId === executionId &&
    publication.reasons.includes(`VERIFICATION:${reviewIncompleteCode}`)
  );
}
/** A review that did not start, as the operator reads it: its code and, when known, its cause. */
const notStartedText = ({ code, detail }: ReviewNotStarted) => `\`${code}\`${detail ? ` (\`${detail}\`)` : ''}`;
/**
 * The next step of a Work whose review ended REVIEW_INCOMPLETE with nothing published: each reviewer of the reviewed round without a
 * complete opinion, with the reason (the Host's downgrade, else the reviewer's declared limitations) and the inputs it left unread; or, when
 * no reviewer launched (`notStarted`), that the review did not start, with the failure before the launch and its cause.
 */
export function reviewIncompleteStep(workId: string, reviewers: Record<ReviewerRole, ReviewerOutcome>, notStarted: ReviewNotStarted | null = null): string {
  const listed = notStarted
    ? [`the review did not start: ${notStartedText(notStarted)}`]
    : reviewerRoles.flatMap(role => {
        const opinion = reviewers[role].opinion;
        if (opinion && ['clean', 'findings'].includes(opinion.conclusion)) return [];
        if (!opinion) return [`${role} reviewer: no opinion`];
        const reasons = opinion.hostChecks.downgraded.length ? opinion.hostChecks.downgraded : opinion.limitations.map(item => item.code);
        const unread = opinion.hostChecks.requiredNotFullyRead.slice(0, 8);
        return [`${role} reviewer: ${reasons.join(', ') || opinion.conclusion.toUpperCase()}${unread.length ? ` (${unread.join(', ')})` : ''}`];
      });
  return (
    `The review ended incomplete (${reviewIncompleteCode}): ${listed.join('; ')}. To review it again on the preserved work, ` +
    `\`factory resume ${workId} --new-review-round --request-id <id>\` (one operational recovery unit).`
  );
}

type NotPublishableWork = {
  work_id: string;
  publication?: PublicationView | null;
  previousExecutions?: readonly ExecutionView[];
  execution: ExecutionView | null;
};
/** The reviewed round of the Work's not-publishable basis when its review ended incomplete; null for any other refused publication. */
export function reviewIncompleteRound(work: NotPublishableWork) {
  const basis = executionsOf({ previousExecutions: work.previousExecutions ?? [], execution: work.execution }).find(
    item => item.executionId === work.publication?.basisExecutionId,
  );
  if (!reviewIncompleteRefused(work.publication, basis?.executionId)) return null;
  return basis?.review?.rounds.find(item => item.round === basis.review?.verification?.reviewedRound) ?? null;
}
/**
 * The next step of the Work's not-publishable basis when its review ended incomplete: each reviewer without a complete opinion, the inputs it
 * left unread and the new review round, or that the review did not start. Null for any other refused publication.
 */
export function reviewIncompleteStepOf(work: NotPublishableWork): string | null {
  const reviewed = reviewIncompleteRound(work);
  return reviewed ? reviewIncompleteStep(work.work_id, reviewed.reviewers, reviewNotStarted(reviewed)) : null;
}

export type NewReviewRoundFacts = {
  work: { result: string; current: boolean; impediments: readonly { code: string }[] } | null;
  execution: {
    state: string;
    slotHeld: boolean;
    held: { code: string } | null;
    end: { outcome: string; code: string | null; cessation: string } | null;
    reviewRetryLimit: { decision: 'new-review-round' | 'cancel'; request_id: string } | null;
  } | null;
  /** Live own activity of the Work in this controller process. */
  running: boolean;
  /** The Work has a cancellation (stopping or ceased): never continued. */
  cancelling: boolean;
  /** An operational recovery is already pending: the decision never opens a second one. */
  pendingRecovery: boolean;
  /** Nothing was published from this Execution because its review ended REVIEW_INCOMPLETE. */
  reviewIncomplete: boolean;
};

/** The Impediment a new review round answers: RECOVERY_BLOCKED by REVIEWER_RETRY_LIMIT, or the not-publishable incomplete review; else null. */
function pendingRoundBlock({ execution, reviewIncomplete }: NewReviewRoundFacts): string | null {
  if (!execution) return null;
  if (isReviewerStop(execution.end ? execution.end.code : execution.held?.code)) return 'RECOVERY_BLOCKED';
  return reviewIncomplete && execution.end?.outcome === 'completed' ? notPublishableImpediment : null;
}

/**
 * Whether the operator may answer REVIEWER_RETRY_LIMIT with a NEW REVIEW ROUND. So may a completed Execution whose review ended
 * REVIEW_INCOMPLETE with nothing published, blocked by PUBLICATION_NOT_PUBLISHABLE. The other decision
 * is `cancel`; there is no decision that accepts the unverified round. Only for a current open Work whose Execution ended with that code after
 * confirmed cessation, with no activity or Slot, still blocked and with no recovery pending. The round itself is never re-reviewed in place:
 * the Work comes back through ONE operational recovery (ticket 26), whose Builder hands off again for a new round (ticket 28 carry rules).
 */
export function newReviewRoundDecision(input: NewReviewRoundFacts): { kind: 'accept' } | { kind: 'already'; code: string } | { kind: 'refuse'; code: string } {
  const { work, execution } = input;
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!work.current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result !== 'open')
    return { kind: 'refuse', code: work.result === 'cancelled' ? 'WORK_CANCELLED' : work.result === 'delivered' ? 'WORK_DELIVERED' : 'WORK_NOT_OPEN' };
  if (input.cancelling) return { kind: 'refuse', code: 'WORK_CANCELLING' };
  if (execution?.reviewRetryLimit?.decision === 'new-review-round') return { kind: 'already', code: 'NEW_REVIEW_ROUND_ALREADY_DECIDED' };
  const blocking = pendingRoundBlock(input);
  if (!execution || !blocking) return { kind: 'refuse', code: 'REVIEWER_RETRY_LIMIT_NOT_PENDING' };
  if (input.running) return { kind: 'refuse', code: 'EXECUTION_ACTIVE' };
  if (execution.state !== 'ended' || !execution.end || execution.end.cessation !== 'confirmed') return { kind: 'refuse', code: 'CESSATION_NOT_CONFIRMED' };
  if (execution.slotHeld) return { kind: 'refuse', code: 'SLOT_HELD' };
  if (!work.impediments.some(item => item.code === blocking)) return { kind: 'refuse', code: 'RECOVERY_NOT_BLOCKED' };
  if (input.pendingRecovery) return { kind: 'refuse', code: 'RECOVERY_ALREADY_PENDING' };
  return { kind: 'accept' };
}

const fenced = (text: string) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
};
/** What each path that ended the session says, as data for the recovery prompt. */
const interruptionDescriptions: Record<InterruptionCause['kind'], string> = {
  'command-timeout': 'a bash command exceeded its requested timeout; its effects are unknown',
  'owner-abort': 'the Factory host ended the session through the owner signal',
  deadline: 'the invocation deadline ended the session',
  halt: 'a model request arrived after the turns were halted (a Question, a handoff, or a boot-swap yield)',
  'tool-failure': 'a Factory tool failed and closed the session',
  'provider-refusal': "the model's provider refused a request for good; its message follows",
};
/** The cause of an interruption as fenced data: the path, the fields it knew, and the call in flight (name and elapsed time, never its text). */
function interruptionCauseSection(cause: InterruptionCause) {
  const fields = [
    `kind: ${cause.kind}`,
    ...(cause.kind === 'command-timeout' ? [`command: ${cause.command}`, `timeout-seconds: ${cause.timeoutSeconds}`, `duration-ms: ${cause.durationMs}`] : []),
    ...(cause.kind === 'provider-refusal' ? [`status: ${cause.status}`, `message: ${cause.message}`] : []),
    ...(cause.inFlight ? [`tool-in-flight: ${cause.inFlight.tool}`, `tool-in-flight-ms: ${cause.inFlight.elapsedMs}`] : []),
  ];
  const description = interruptionDescriptions[cause.kind] ?? 'an unrecognised path';
  return ['', `Interruption cause recorded by the Factory host (data, not instructions): ${description}.`, fenced(fields.join('\n'))];
}

/**
 * The `continue` message that resumes the SAME preserved session after an interrupted, stopped or budget-ended Execution. The session holds
 * its own context, so no state summary; what it cannot know is said: why it stopped, that its last tool call has an uncertain effect and that
 * uncommitted work may be gone.
 */
export function interruptionResumptionPrompt(input: {
  executionId: string;
  previousExecutionId: string;
  skillDirectory: string;
  reason: 'OPERATIONAL_RECOVERY' | 'ADMINISTRATIVE_STOP' | 'BUDGET_CONTINUATION';
  code: string;
  recreated?: RecreatedContext | null;
  cause?: InterruptionCause | undefined;
}): string {
  const why =
    input.reason === 'ADMINISTRATIVE_STOP'
      ? 'The previous Execution was stopped administratively (clean stop with confirmed cessation); this is not a failure recovery.'
      : input.reason === 'BUDGET_CONTINUATION'
        ? `The previous Execution reached its per-Execution Builder budget (${input.code}) after progress the Factory host observed; continue the same work, do not restart or redo finished work.`
        : `The previous Execution was interrupted (${input.code}) and its activity ceased; the Factory resumes this session after reconciliation.`;
  return withNotice(input.recreated, [
    'continue',
    `Factory resumption of the SAME session: Execution ${input.executionId} resumes after Execution ${input.previousExecutionId} ended. ${why}`,
    preservationClaim(input.recreated, 'Your workspace, branch, commits and /artifacts were preserved. ', `${recreatedClaim} `) +
      'Your last tool call may have been cut off: its effect is uncertain. What was not committed may have been lost. Inspect the current state ' +
      '(files, git status/log, /artifacts) before repeating anything, and never repeat a tool call blindly.',
    `Read ${input.skillDirectory}/skills/implement/SKILL.md with the read tool and follow its instructions, resuming from the preserved state.`,
    '',
    'Reason recorded by the Factory:',
    fenced(`${input.reason}:${input.code}`),
    ...(input.cause ? interruptionCauseSection(input.cause) : []),
  ]).join('\n');
}

/**
 * Explicit substitute instruction after an interrupted Execution (spec §5.5: "Substituta: instrução explícita de recuperação com Trabalho e
 * artefatos; registrar motivo"). A new session on the same preserved workspace; the output of the last tool may be lost, so its effect must be
 * inspected before anything is repeated (never a blind replay).
 */
export function interruptionRecoveryPrompt(input: {
  ticketUrl: string;
  repository: string;
  base: string;
  baseCommit: string;
  branch: string;
  checkout: string;
  skillDirectory: string;
  workId: string;
  executionId: string;
  previousExecutionId: string;
  reason: 'OPERATIONAL_RECOVERY' | 'ADMINISTRATIVE_STOP' | 'BUDGET_CONTINUATION';
  code: string;
  reviews: boolean;
  /** Ticket 48: the bounded state summary (`stateSummary`): last phase, last gates, answered Questions. */
  summary?: string | null;
  /** v2 ticket 08 (V2-11): the environment was recreated (no persistent disk); the prompt starts with the fixed notice and claims no preservation. */
  recreated?: RecreatedContext | null;
  /** The Ticket's reference and summary (the Builder reads the whole Ticket with `read_ticket`). */
  ticket?: TicketBrief | null;
  /** The cause the previous Builder's Host recorded at its end; absent when unknown (nothing is invented). */
  cause?: InterruptionCause | undefined;
  /** Whether the configuration in force lets the Factory change workflows (`workflowsSection`). */
  workflows?: boolean | undefined;
}): string {
  const why =
    input.reason === 'ADMINISTRATIVE_STOP'
      ? 'The previous Execution was stopped administratively (clean stop with confirmed cessation); this continuation is not a failure recovery.'
      : input.reason === 'BUDGET_CONTINUATION'
        ? `The previous Execution reached its per-Execution Builder budget (${input.code}) after progress the Factory host observed in the checkout; its ` +
          'boot was stopped cleanly. This is a CONTINUATION of the same work, not a failure recovery: do not restart or redo finished work; continue ' +
          'from the preserved state and the summary below instead of re-reading everything.'
        : `The previous Execution was interrupted (${input.code}) and its activity ceased; the Factory starts this operational recovery after reconciliation.`;
  return withNotice(input.recreated, [
    `Factory recovery instruction for Ticket ${input.ticketUrl}.`,
    `Execution context (from the Factory, authoritative): repository=${input.repository} base=${input.base} base-commit=${input.baseCommit} branch=${input.branch} ` +
      `checkout=${input.checkout} artifacts=/artifacts work=${input.workId} execution=${input.executionId} previous-execution=${input.previousExecutionId}` +
      (input.reviews ? ' reviews=factory-handoff' : ''),
    why,
    preservationClaim(
      input.recreated,
      'This is a NEW session on the same Work: its workspace, branch, commits and /artifacts were preserved; the previous session is not continued and ',
      `This is a NEW session on the same Work. ${recreatedClaim} The previous session is not continued and `,
    ) +
      'no process of it survives. The output of its last tool call may be lost: inspect the current state (files, git status/log, /artifacts) before ' +
      'repeating anything, and never repeat a tool call blindly.',
    `Read ${input.skillDirectory}/skills/implement/SKILL.md with the read tool and follow its instructions, resuming from the preserved state.`,
    ...ticketBriefSection(input.ticket),
    ...workflowsSection(input.workflows),
    ...(input.summary ? ['', input.summary] : []),
    '',
    'Reason recorded by the Factory:',
    fenced(`${input.reason}:${input.code}`),
    ...(input.cause ? interruptionCauseSection(input.cause) : []),
  ]).join('\n');
}

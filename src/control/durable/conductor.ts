import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { skillPackSeedPrefix, type ChannelReport, type PinnedEnvironment } from '../../contracts/index.js';
import type { BootRef, EnvironmentRef } from '../../sandbox/index.js';
import type { PreservationObservation, PushPolicy } from '../../contracts/index.js';
import { inheritedFindings, inheritedRounds, reviewerRoles } from '../rules/review.js';
import { recordVerification } from './review.js';
import { heldRoundStop, reviewerCredential } from '../rules/review-recovery.js';
import type {
  AccessDependencies,
  ConfiguredRepository,
  CredentialWithdrawal,
  LossRecord,
  DependencyEvaluation,
  ExecutionPorts,
  ExecutionView,
  FactoryAppIdentity,
  OriginObservation,
  PreservationOccasion,
  PublicationView,
  HarnessWait,
  AdapterExecutionPorts,
  PollingClock,
} from '../types.js';
import { stackedBase, startable } from '../rules/dependencies.js';
import { nothingToPublish } from '../rules/nothing-to-publish.js';
import { recordEnvironment } from './admission.js';
import { currentExecution, guardedChange, readWork, type WorkRecord } from './work-record.js';
import type { OwnerStop } from './owner-stop.js';
import { discoveryWork } from './discovery.js';
import type { DiscoveryOutcome, DiscoveryReading, DiscoveryRun, DiscoveryWork } from './discovery.js';
import {
  beginRenewal,
  blockBeforeStart,
  holdExecution,
  recordActivity,
  recordEnd,
  recordIssuance,
  recordRenewal,
  recordRevocation,
  recordRevocationIntent,
  recordTimeout,
  recordWorkerNotice,
  releaseAfterCessation,
  releaseBeforeStart,
  stopRenewal,
  withdrawCredentials,
} from './execution.js';
import { recordPhaseEvent } from './execution-phases.js';
import { ticketDocumentOf } from './ticket-comments.js';
import { timeoutReached } from '../rules/budget.js';
import {
  advance,
  maskedFailureDetail,
  phaseCode,
  type ExecutionInterruption,
  type ExecutionPhase,
  type OriginBlock,
  type PhaseAction,
  type PhaseEvent,
  type SandboxRefusal,
} from '../rules/execution-phases.js';
import { intactRequest, readQuestion, recordContentLost, registerQuestion } from './questions.js';
import {
  bootNoticeDue,
  lastSessionBoot,
  newBootNotice,
  originContinuity,
  recreatedContext,
  startsFromCheckpoint,
  unreviewedAtStart,
  type OriginContinuity,
} from '../rules/boot-notice.js';
import { guestCheckoutPath } from '../rules/continuation.js';
import {
  publicationAttempted,
  publicationFindings,
  publicationRepair,
  publicationReviewerNotes,
  publicationPrompt,
  preservedTip,
} from '../rules/publication.js';
import { pendingWorkflowPatch, pendingWorkflowPatchOf } from '../rules/workflow-patch.js';
import {
  descriptionCheckOf,
  descriptionCorrectionPrompt,
  descriptionGate,
  type DescriptionCheck,
  type DescriptionCorrected,
  type DescriptionCorrection,
  type DescriptionCorrectionRefusal,
} from '../rules/description-gate.js';
import { recordBootEndCheck, recordGateCheck, recordGateCheckpoint, recordGateCorrection } from './preservation.js';
import { beginSwap, completeSwap, endSwap, recordBootEnd, recordSwapContinuation, recordSwapNotice, recordSwapStartWait } from './boot-swap.js';
import { bootRotation, bootSchedule, continuedBy, deferredRoundPrompt, lossCause, type SwapEffects } from '../rules/boot-rotation.js';
import { inheritedFindings as findingsOf, inheritedRounds as roundsInherited } from '../rules/review.js';
import { recordLossFrom } from './loss.js';
import { readOriginOf } from './origin-read.js';
import { channelWorkspaceNote, gateLossReason, gateRefusedCode, unpublishedLossReason, type GateRefusal } from '../rules/preservation.js';
import {
  humanTips,
  ownRangeOf,
  preservationGate,
  preservedHeads,
  type GateCorrected,
  type GateCorrection,
  type GateOriginRead,
  type OwnRange,
  verifiedHeads,
} from '../rules/preservation-gate.js';
import { credentialLifecycle as credentialRules } from '../rules/credential-lifecycle.js';
import { followRewrittenHistory, settleBranchAbsent } from './origin-divergence.js';
import { acceptCancel } from './cycles.js';
import {
  beginLivePublication,
  blockLivePublication,
  evaluateLivePublication,
  recordDescription,
  settleLivePublication,
  recordLivePublicationSession,
  publicationRemote,
} from './publication.js';
import { purposeOf } from './execution.js';
import { onAdapter, recordedSandbox, type RecordedSandbox } from './adapters.js';
import type { SessionRef } from '../types.js';
import { environmentEndedCode, harnessRateCode, harnessRateStreak, refusedWithoutActivity, sandboxRefusalNextStep } from '../rules/recovery.js';
import { readEnvironmentAt } from './environment-read.js';
import { environmentCommit, startedBase } from '../rules/environment.js';
import { channelLossReason, channelUnrecoverableCode, failureCodeAfter } from '../rules/channel-report.js';
import { recordChannelReport, recordChannelReportUnread } from './channel-report.js';
import { budgetExhaustedCode } from '../rules/budget-continuation.js';
import { reconcileExecution } from './recovery.js';
import type { ActivationDelivery, HandoffEvent, WorkerCompletion, WorkerQuestion } from '../../workers/index.js';
import { ownMergeTarget, readOwnMergeOf } from './own-merge.js';
import type { Session } from './store.js';
import { recordBuilderNotes } from './builder-notes.js';
import { createReviewRound } from './review-round.js';
import { reviewBase } from '../rules/repair.js';
import { deliveredBaseOf, deliveredBaseUnreadOf, trunkMove, type TrunkMove } from '../rules/base-merge.js';
import { createActivationPlan, observedSessionPolicies, visualEvidenceOf } from './activation-plan.js';
import { executionSkillDirectory } from '../rules/skill-directory.js';
import { codeOf } from '../rules/effect-failures.js';
import {
  builderActivationPolicies,
  fixedPrompt,
  publicationPush,
  wipPush,
  type BuilderActivation,
  type BuilderActivationPolicies,
  type BuilderPrompt,
  type PublicationTarget,
  type PushFamily,
} from '../rules/builder-activation.js';

/** Publish-only Builder policies (review HIGH 1): the same pack/budget/output policy, without the edit tool (and never the handoff). */
export const publishOnly = (policies: ExecutionPorts['builder']): ExecutionPorts['builder'] => {
  const { editSourceMaxBytes: _edit, ...rest } = policies;
  return rest;
};
/** The GitHub failure behind an origin read that did not conclude, and the window GitHub gave, as the read carries them. */
const causeOf = ({ cause, waitSeconds }: { cause?: string; waitSeconds?: number }) => ({
  ...(cause === undefined ? {} : { cause }),
  ...(waitSeconds === undefined ? {} : { waitSeconds }),
});
/** The MCP sources of an Execution's Builder: only for the one that does the work, never for the activation that publishes. */
export const workingMcp = (request: { policies: { mcp?: ExecutionView['request']['policies']['mcp'] | undefined }; publication?: unknown }) =>
  request.policies.mcp && !request.publication ? { mcp: request.policies.mcp } : {};
// What a failed Builder completion carried (its interruption cause, shown to the next recovery; whether its session never existed), recorded at its end.
const failureEnd = (completed: WorkerCompletion) => (completed.status === 'failure' ? completed : {});
/** The session recorded at the end: the one the gate left for a completed activation, the one a failed Builder left (measured, and resumed by a recovery on a preserved environment). */
const endedSession = (completed: WorkerCompletion, returned: SessionRef | null) =>
  completed.status === 'success' ? returned : completed.status === 'failure' ? (completed.session ?? null) : null;
/** Whether a request of the Builder's Harness ran in paid overage in some activation of one Execution. */
const anyOverage = (seen: true | undefined, more: true | undefined) => seen ?? more;
/** The calls per MCP server of the activations of one Execution, summed (a boot swap continues the same work in a new activation). */
const summedCalls = (sum: Record<string, number> | undefined, more: Record<string, number> | undefined) => {
  if (!more) return sum;
  const total = { ...sum };
  for (const [server, count] of Object.entries(more)) total[server] = (total[server] ?? 0) + count;
  return total;
};
/** The Workers' refusal of a session it was asked to continue (missing, damaged or incompatible copy): the caller may fall back to a fresh one. */
const sessionRefusal = (code: string) => /^(WORKER_)?SESSION_/.test(code);
/**
 * What a dropped tool channel left on a boot, as its adapter reports it. A boot whose adapter is not recorded, or no longer configured,
 * cannot be asked: what its channel left is unknown, never an empty report.
 */
async function channelReportOf(
  recorded: RecordedSandbox,
  environment: EnvironmentRef,
  boot: BootRef,
): Promise<{ report: ChannelReport | null; unread: string | null }> {
  if (!recorded.sandbox) return { report: null, unread: recorded.unreachable };
  return recorded.sandbox.channelReport({ environment, boot }).then(
    report => ({ report, unread: null }),
    () => ({ report: null, unread: 'CHANNEL_REPORT_UNREADABLE' }),
  );
}
/**
 * The guest's workspace as the sandbox's fixed program observes it for the preservation gate, through the adapter the Execution names; it
 * never throws. Without a Sandbox to ask (no adapter recorded, or one no longer configured) the observation is unavailable.
 */
export async function observePreservation(
  ports: AdapterExecutionPorts,
  repositories: AccessDependencies['repositories'],
  work: Pick<WorkRecord, 'repository'>,
  at: {
    environment: EnvironmentRef;
    boot: BootRef;
    branch: string;
    adapter: string | undefined;
    /** The Execution's base commit, when the repository does not let the Factory change workflows. */
    workflowsBase?: string | undefined;
  },
): Promise<PreservationObservation> {
  const configured = repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
  const { sandbox, unreachable } = recordedSandbox(ports, at);
  if (!configured) return { status: 'unavailable', code: 'REPOSITORY_NOT_CONFIGURED' };
  if (!sandbox) return { status: 'unavailable', code: unreachable };
  return sandbox
    .preservationGate({
      environment: at.environment,
      boot: at.boot,
      repository: work.repository.repository,
      installationId: configured.installationId,
      branch: at.branch,
      ...(at.workflowsBase ? { workflowsBase: at.workflowsBase } : {}),
    })
    .catch(() => ({ status: 'unavailable' as const, code: 'PRESERVATION_OBSERVATION_FAILED' }));
}
/** A Builder activation as the Workers launched it. */
type Handle = Awaited<ReturnType<ExecutionPorts['workers']['activate']>>;
/** The end of a boot by its own clock, with the environment still alive (the service deletes it later). */
const bootDurationReached = 'BOOT_DURATION_REACHED';
// Executions whose grants are held in THIS process's memory: boot reconciliation of another run/Control in-process never relabels them.
const liveExecutions = new Set<string>();
export const isLiveCredentialExecution = (executionId: string) => liveExecutions.has(executionId);
/** Executions measured by THIS process (credentials and duration evidence of another process are reconciled at boot, never these). */
export const isLiveExecution = isLiveCredentialExecution;
/** How the dispatcher follows ONE Execution running in THIS process. Its result is recorded in the store, never returned here. */
export type ExecutionHandle = {
  readonly executionId: string;
  /** Ends when the Execution ends. */
  readonly done: Promise<void>;
  /** Interrupts the activity scope; the first reason is kept. `not-running` once the Execution ended. */
  interrupt(reason: 'delivered' | 'cancelled'): 'interrupted' | 'not-running';
  /** Withdraws the credentials (worker notified, revocation attempted); `not-active` before issuance or once ended. */
  withdraw(reason: Extract<CredentialWithdrawal, 'external-wait' | 'cancelled'>): Promise<'withdrawn' | 'not-active'>;
  /** Live monotonic duration since the start commit, or null before it or once ended. */
  elapsed(): number | null;
};
/**
 * The in-memory state of ONE Execution running in THIS process: never persisted, since a restarted Control ceases the
 * interrupted Execution and settles it from durable evidence instead of adopting it.
 */
type ExecutionState = {
  /** Changed only by the phase machine (`execution-phases.ts`). */
  phase: ExecutionPhase;
  /**
   * The phase the machine was in when it delivered the event being handled: the record of a transition the action completes (the start its
   * receipt confirms) is written from it.
   */
  from: ExecutionPhase;
  environment: EnvironmentRef | undefined;
  boot: BootRef | undefined;
  lifecycle: ReturnType<typeof credentialLifecycle> | undefined;
  /**
   * Set only once the Host actually activated the Builder: before that no worker request exists, so a failure or an owner stop
   * is a PROVEN non-start (no consumption) and never an uncertain outcome.
   */
  activated: boolean;
  /** Whether Sandbox.start was ever requested by this Execution (before it, no boot of it can exist). */
  startRequested: boolean;
  /**
   * Why the activity scope was interrupted — the timeout (default) or a confirmed delivery (merge observed meanwhile);
   * `cancelled` — the operator cancelled the Work (its credentials were withdrawn first); `environment-ended` — the sandbox confirmed
   * that the environment of the own boot ended on its own. The first reason is kept.
   */
  interruption: ExecutionInterruption;
  environmentWatch: AbortController;
  environmentEnd: { reason: string | null; terminatedAt: string | null } | null;
  /** Cleared when the Execution ends: the handle then reports it as not running. */
  following: boolean;
  startMono: number | null;
  timer: Promise<void> | undefined;
  /**
   * The review loop of this Execution: an interruption/stop waits for it to settle (a reviewer retry that was never launched releases
   * its reservation) before the end is recorded.
   */
  reviewTask: Promise<boolean> | undefined;
  endCode: string | null;
  /** The refusals that end this Execution's boot as a loss, with the diagnostic of the last one. */
  gateLoss: { occasion: PreservationOccasion; refusal: GateRefusal; refusals: number } | null;
  /**
   * Set when this Execution failed because its tool channel could not be recovered with the environment alive. The environment is not
   * assumed unreachable for that: the check before the stop still tries it, over a channel of the Factory's own.
   */
  channelLost: { at: string; attempts: number } | null;
  /**
   * Control is about to end this boot ITSELF outside a return of control (a failure, a budget end, a timeout, a stop of the
   * controller). That destroys whatever is not on `origin`, so the environment, still alive, is checked ONCE with the same preservation
   * check, and nobody is left to correct a refusal. Published and clean is no loss: the commit is confirmed and the next boot continues
   * from it. Work left uncommitted is saved by the Factory's own checkpoint (the gate's `checkOnce`), which then counts as published. Anything
   * else, and anything the checkpoint could not save, is a loss, declared under `why`; it is recorded by `settleUnpublished` once the
   * Execution's end is on the record. Before any Builder ran, the boot holds nothing but its clone.
   */
  unpublished: { reason: string; refusal: GateRefusal } | null;
  /** The commit the Factory's own checkpoint published and the gate accepted in this boot (what the loss of an unrecoverable channel says it saved). */
  checkpointSaved: string | null;
  /** What the preparation established for the boot and the activation: null before it. */
  prepared: PreparedStart | null;
  /** The skill pack the Builder gets: the one the preparation wrote, else the one written into the boot. */
  pack: { name: string; manifestSha256: string } | undefined;
  /** The `/artifacts` the boot restored and lost. */
  artifacts: BootArtifacts;
  /** What the revalidation before the activation decided: null before it. */
  revalidated: {
    /** The attempt of the fresh dependency evaluation the activation is confirmed under. */
    attemptId: string;
    plan: ReadyPlan;
    /** The notice of a boot different from the last one the Builder session saw, null when none is due. */
    noticed: BootNotice | null;
  } | null;
  /** The grant issued for the activation: null before its issuance. */
  grant: Awaited<ReturnType<ReturnType<typeof credentialLifecycle>['issueInitial']>> | null;
  /** The working Builder activation, once its grant was attached to it: null before it and once its activation was released. */
  builder: Handle | null;
  /** Whether the Workers refused the preserved session: the activation then opens a new session with the plan's fallback (ADR 0016). */
  sessionRefused: boolean;
  /**
   * The first review round of the working activation. Round numbers continue the earlier Executions of this Work (their
   * /artifacts/review/r<N> directories are preserved; without a persistent disk they are not sent back to a new boot, and the
   * numbering still never reuses a round), then the rounds before a planned swap.
   */
  firstRound: number;
  /** The calls per MCP server of the working activations, summed across planned swaps. */
  mcpCalls: Record<string, number> | undefined;
  /** Whether a request of the working activations ran in paid overage. */
  overage: true | undefined;
  /** The completion of the working activation that yielded its boot for a planned swap. */
  yielded: Extract<WorkerCompletion, { status: 'boot-swap' }> | null;
  /** How the working Builder ended: null before it. */
  completed: Exclude<WorkerCompletion, { status: 'boot-swap' }> | null;
  /** The session that returned control: the preservation gate returns a refusal to it, and the end records it as the gate left it. */
  returned: { session: SessionRef | null };
};
/** Where the boot of an Execution starts from: what `origin` held, the commit cloned and how it continues the Work's earlier boots. */
type PreparedStart = {
  checkout: { baseCommit: string; branch: string; path: string; reused: boolean };
  clone: { repository: string; installationId: ConfiguredRepository['installationId']; commit: string; branch: string };
  continuity: StartContinuity;
  move: TrunkMove | null;
  originAtStart: OriginObservation;
};
/**
 * How the boot continues the Work branch on `origin`: `rewritten` = the history changed and the remote is followed; `restarted` = the branch
 * was gone and the accepted answer restarts the Work from the base.
 */
type StartContinuity =
  | Extract<OriginContinuity, { outcome: 'continuous' | 'unconfirmed' }>
  | { outcome: 'rewritten'; startCommit: string; confirmed: string; current: string }
  | { outcome: 'restarted'; startCommit: string; confirmed: string };
type BootArtifacts = Extract<Awaited<ReturnType<ExecutionPorts['sandbox']['start']>>, { status: 'success' }>['artifacts'];
type ActivationPlan = ReturnType<typeof createActivationPlan>['activationPlan'];
type ReadyPlan = Extract<Awaited<ReturnType<ActivationPlan>>, { kind: 'ready' }>;
type BootNotice = { record: NonNullable<ExecutionView['bootNotice']>; context: ReturnType<typeof recreatedContext> };
/** The credential lifecycle of ONE active Execution (`credential-lifecycle.ts`), its effects bound to the store, the ports and the calendar. */
function credentialLifecycle(deps: {
  session: Session;
  ports: ExecutionPorts;
  work_id: string;
  executionId: string;
  repositoryConfigured(): boolean;
  context: Parameters<ExecutionPorts['credentials']['issue']>[0];
  stopping: AbortSignal;
}) {
  const { session, ports, work_id, executionId } = deps;
  return credentialRules({
    marginMs: Math.max(0, (ports.credentialRenewal?.beforeExpirySeconds ?? 600) * 1000),
    stopping: deps.stopping,
    effects: {
      issue: () => ports.credentials.issue(deps.context),
      revoke: grant => ports.credentials.revoke(grant),
      deliver: (worker, directive) => ports.workers.deliver(worker, directive),
      beginRenewal: () => beginRenewal(session, work_id, executionId, { repositoryConfigured: deps.repositoryConfigured() }),
      recordRenewal: (sequence, update) => recordRenewal(session, work_id, executionId, sequence, update),
      stopRenewal: code => stopRenewal(session, work_id, executionId, code),
      withdraw: reason => withdrawCredentials(session, work_id, executionId, reason),
      recordRevocationIntent: ref => recordRevocationIntent(session, work_id, executionId, ref),
      recordRevocation: (ref, result) => recordRevocation(session, work_id, executionId, ref, result),
      recordWorkerNotice: notice => recordWorkerNotice(session, work_id, executionId, notice),
      now: () => (ports.calendar ?? Date).now(),
      ms: instant => Date.parse(instant),
      sleep: ports.calendar?.sleep ?? ((ms, signal) => delay(ms, undefined, { signal })),
    },
  });
}
/** How long an administrative stop waits for the session its Builder left (a local read) before ending without it. */
const leftSessionWaitMs = 2000;
/**
 * The session the Builder of `execution` left in its ceased `boot`. The stop closed the worker's channel before its completion could come
 * back, so the Host looks it up in the boot. Bounded: a lookup that fails or does not answer only leaves the end without a session.
 */
const leftSessionOf = async (ports: Pick<ExecutionPorts, 'workers' | 'reviews'>, workId: string, boot: string, execution: ExecutionView) =>
  (await Promise.race([
    ports.workers
      .observeLeftSession?.({
        workId,
        boot,
        executionId: execution.executionId,
        invocationId: execution.invocationId,
        launch: { ...observedSessionPolicies(execution.request.policies), handoff: Boolean(ports.reviews) },
      })
      .catch(() => null),
    new Promise<null>(resolve => setTimeout(resolve, leftSessionWaitMs, null).unref()),
  ])) ?? null;
/** What one Builder activation is launched with; the Execution fills in the rest of its policies. */
type BuilderLaunch = {
  invocationId: string;
  environment: EnvironmentRef;
  boot: BootRef;
  /** Written for the push the activation receives: `activateBuilder` chooses that push and calls it with it. */
  prompt: BuilderPrompt;
  continuation: SessionRef | null;
  credential: NonNullable<ActivationDelivery['credential']>;
} & (
  | { kind: 'working' | 'swapNotice' }
  /** The successor hands off from the rounds the swap read. */
  | { kind: 'swapSuccessor'; rounds: { first: number; findings: ReturnType<typeof inheritedFindings> } }
  | { kind: 'bootPublication' | 'descriptionCorrection'; publication: PublicationTarget }
  /** The push the Preservation gate allowed the correction. */
  | { kind: 'preservationCorrection'; correction: PushPolicy }
);
/** The dispatcher's dependencies and the owner-stop seam the conductor of an Execution runs on. */
export type ConductorDependencies = {
  session: Session;
  access: AccessDependencies;
  /** The composition of the definition in force: what a cycle of the owner uses until the next application replaces it. */
  ports: AdapterExecutionPorts;
  /**
   * The composition the Execution FIXED at its dispatch: an Execution runs, to its end, the models, the Harness, the timeouts, the budgets,
   * the MCP Profiles and the repository access it fixed, even when a newer definition was applied meanwhile. The caller resolves what an
   * Execution without a fixed definition runs (the definition in force), so no other layer repeats that rule.
   */
  portsFor(execution: ExecutionView): AdapterExecutionPorts;
  /** The repository access of the definition the Execution fixed, as resolved by the same caller. */
  accessFor(execution: ExecutionView): AccessDependencies;
  readWorks(): Promise<WorkRecord[]>;
  paused(): Promise<boolean>;
  questionRecorded?(): void;
  controllerRunId?: string;
  /** Live duration/timeout clock: local monotonic. */
  clock: PollingClock;
  /** The owner stop, the same instance as the dispatcher's: no new effect starts after it. */
  ownerStop: OwnerStop;
  observe(work_id: string | null, outcome: string, reasons?: string[]): void;
  revalidateAuthorization(work: WorkRecord): Promise<{ ok: true; observedAt: string } | { ok: false; reasons: string[] }>;
  freshEvaluation(work: WorkRecord): Promise<{ attemptId: string; evaluation: DependencyEvaluation }>;
  appIdentity(): Promise<FactoryAppIdentity | null>;
  /** The Discovery of the Publication context: the boot says when a live basis is discovered, never how. */
  discover(work: DiscoveryWork, run: DiscoveryRun): Promise<DiscoveryOutcome>;
  /** The same read and decision of that Discovery, recorded by nothing: what the Description gate reduces to the own PR's description. */
  observeDiscovery(work: DiscoveryWork, run: DiscoveryRun): Promise<DiscoveryReading>;
  configuredScope(work: WorkRecord): ConfiguredRepository | undefined;
};

/** What the phase actions of ONE Execution act on: the Execution as it was admitted, the conductor's dependencies and its own effects. */
type PhasePorts = Pick<
  ConductorDependencies,
  'session' | 'access' | 'ownerStop' | 'observe' | 'revalidateAuthorization' | 'freshEvaluation' | 'paused' | 'clock' | 'controllerRunId' | 'readWorks'
> & {
  work: WorkRecord;
  execution: ExecutionView;
  /** The dispatch pass that reserved the Execution. */
  pass: string;
  configured: ConfiguredRepository;
  /** The ports of the adapter the Execution was admitted on. */
  adapter: ExecutionPorts;
  bootClock: ReturnType<typeof bootRotation>;
  activationPlan: ActivationPlan;
  watchEnvironment(): void;
  /** Whether the activity scope of the Execution was interrupted. */
  interrupted(): boolean;
  /** Holds the Execution and withdraws its credentials; `detail` is what the hold records and the history shows. */
  hold(code: string, nextStep: string, provenNonStart?: boolean, detail?: string): Promise<void>;
  /** A preparation or a boot the Sandbox refused: held, then settled at once when nothing of it can still run. */
  sandboxRefused(phase: 'prepare' | 'start', refusal: SandboxRefusal): Promise<void>;
  questionRecorded(): void;
  /** Launches the working Builder on the boot with the activation's grant: `continuation` resumes a preserved session. */
  launchBuilder(prompt: BuilderPrompt, continuation: SessionRef | null): Promise<Handle>;
  /** The text the working Builder launched with `prompt` and `continuation` receives, as `launchBuilder` writes it. */
  workingPrompt(prompt: BuilderPrompt, continuation: SessionRef | null): string;
  /** Settles the wait of a Question for the start commit of this Execution. */
  startCommitted(confirmed: boolean): void;
  /** Arms the timeout of the Execution, from its start. */
  armTimeout(timeoutSeconds: number | null): void;
  /** Stops the timeout clock of the Execution. */
  stopTimer(): void;
  /** Waits for `promise` within the activity scope: an interruption or an owner stop ends the wait. */
  wait<T>(promise: Promise<T>): Promise<T>;
  /** The duration measured since the start, null before it. */
  elapsed(): number | null;
  /** One review round of a handoff of the working Builder; false when a reviewer stop ended the rounds. */
  reviewRound(working: Handle, event: HandoffEvent, first: number): Promise<boolean>;
  /** The Factory's single check of the workspace before Control ends the boot itself. */
  checkBeforeStop(why: string): Promise<void>;
  /** The reason the sandbox is given for the stop. */
  stopReasonOf(ordinary: string): string;
  /** The declared loss and the boot ledger, after the end was recorded and the boot stopped. */
  settleUnpublished(stop: { cessationConfirmed: boolean } | undefined): Promise<void>;
  /** The ordinary reconciliation of the Execution, with its cessation. */
  reconcile(
    shown: WorkRecord,
    trigger: Parameters<typeof reconcileExecution>[2],
    cessation: Parameters<typeof reconcileExecution>[3],
  ): ReturnType<typeof reconcileExecution>;
  /** The preservation gate before the Execution returns control. */
  gateBeforeReturn(occasion: PreservationOccasion, returned: { session: SessionRef | null }): Promise<'accepted' | 'lost' | 'stale'>;
  /** Ends the boot as a loss under `code`. */
  endAsLoss(code: string): Promise<void>;
  /** Whether the Execution starts the substitute session of a loss. */
  substitute: boolean;
  preservation: ReturnType<typeof preservationGate>;
  /** What a dropped tool channel left on the boot, recorded. */
  channelReport(): Promise<ChannelReport | null>;
  questionUncertain(): Promise<void>;
  /** The publication of a live basis in the boot that verified it. */
  publishInBoot(checkoutPath: string): Promise<void>;
  /**
   * The Description gate of the publication an Execution of its own carries out, after the Builder activation that published it ended
   * successfully: it reads the description of the own pull request and returns a refusal to `session` until it conforms or three in a row
   * block the publication.
   */
  gatePublishedDescription(session: SessionRef | null): Promise<void>;
  /** What the planned swap of the boot touches besides the boot clock. */
  swapEffects: SwapEffects;
  /** Releases the working Builder's activation in this process: its clock, a Question waiting for the start commit, and its channel. */
  releaseActivation(): void;
  /** The administrative stop of the own boot, once its cessation was confirmed: whether its clean end was recorded. */
  administrativeStop(forced: boolean): Promise<boolean>;
  /** Records the loss of the boot of the Execution. */
  recordLoss(
    at: { environment: string | null; boot: string },
    observed: { reason: string | null; terminatedAt: string | null },
    cause?: LossRecord['cause'],
  ): Promise<unknown>;
  /** What the Factory's check found in the workspace of the boot. */
  workspaceNote(): ReturnType<typeof channelWorkspaceNote>;
  /** Control's read of the Work branch on `origin`. */
  readBranch(): ReturnType<typeof readOriginOf>;
};
/** A phase action: one step of the Execution over its state, and the event the phase machine takes next. */
type PhaseHandler = (execution: ExecutionState, ports: PhasePorts) => Promise<PhaseEvent>;
/** A terminal phase action: the end of the Execution for the event that led to it. */
type PhaseEnding = (execution: ExecutionState, ports: PhasePorts, event: PhaseEvent) => Promise<void>;

/** The boot of the prepared Execution, at the commit its preparation named. */
async function startBoot(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const { session, work, execution, adapter, bootClock } = ports;
  const { clone, originAtStart } = state.prepared!;
  ports.ownerStop.check();
  state.startRequested = true;
  bootClock.starting(originAtStart, clone.commit);
  const started = await adapter.sandbox.start({
    environment: state.environment!,
    configuration: adapter.configuration,
    ...(ports.pass ? { pass: ports.pass } : {}),
    checkout: clone,
  });
  if (started.status !== 'success') return { kind: 'refused', sandbox: started };
  state.boot = started.boot;
  state.artifacts = started.artifacts;
  ports.watchEnvironment();
  // The boot's own clock starts with it.
  bootClock.arm();
  // A boot without a persistent disk starts empty; the skill pack is the one written into THIS boot.
  const bootPack = started.seeds?.find(seed => seed.name.startsWith(skillPackSeedPrefix));
  if (!state.pack && bootPack) state.pack = bootPack;
  const booted = await recordPhaseEvent(session, work.work_id, execution.executionId, {
    phase: state.phase,
    event: { kind: 'booted' },
    execution: current => {
      current.dispatch.boot = started.boot;
      if (bootPack) current.request.skillPack = { name: bootPack.name, manifestSha256: bootPack.manifestSha256 };
    },
    // An operational boot ends a run of capacity refusals: the next one waits again from the first wait.
    work: current => {
      if (current.bootDeferral) current.bootDeferral = null;
    },
  });
  return booted.kind === 'recorded' ? { kind: 'booted' } : { kind: 'stale' };
}

/** The Executions of the Work before `executionId`: `work` is the record read before it was admitted, whose `execution` is the previous one. */
const earlierExecutions = (work: WorkRecord, executionId: string) => [
  ...(work.previousExecutions ?? []),
  ...(work.execution && work.execution.executionId !== executionId ? [work.execution] : []),
];
/** The first review round after the rounds of `executions`: round numbers are never reused. */
const firstRoundAfter = (executions: readonly ExecutionView[]) =>
  1 + Math.max(0, ...executions.flatMap(item => item.review?.rounds ?? []).map(item => item.round));
/** Whether an earlier boot took `/artifacts` versions with it. */
const artifactsLostIn = (artifacts: BootArtifacts) => (artifacts?.lost.length ?? 0) > 0;
/** What a boot notice says of how the boot continues the Work branch on `origin`. */
const noticedContinuity = (continuity: StartContinuity) => {
  const continuous = continuity.outcome === 'continuous' ? continuity : null;
  return {
    confirmed: continuity.outcome !== 'unconfirmed' ? continuity.confirmed : null,
    commits: continuous ? continuous.commits : [],
    truncated: continuous !== null && continuous.truncated,
  };
};
/** What a boot notice says of a Work branch whose history was rewritten, or that restarted from the base. */
const noticedOrigin = (continuity: StartContinuity, base: string) =>
  continuity.outcome === 'rewritten'
    ? { origin: { kind: 'rewritten' as const, confirmed: continuity.confirmed, current: continuity.current } }
    : continuity.outcome === 'restarted'
      ? { origin: { kind: 'restarted' as const, confirmed: continuity.confirmed, base } }
      : {};
/**
 * The notice the first activation in this boot starts with, when the boot differs from the last one a Builder session of this Work saw
 * (a planned swap and a substitute ask the same question).
 */
function bootNoticeOf(state: ExecutionState, { work, execution }: PhasePorts): BootNotice | null {
  const { checkout, clone, continuity } = state.prepared!;
  const lastSeen = lastSessionBoot([...earlierExecutions(work, execution.executionId), execution]);
  if (!bootNoticeDue({ lastSeen, boot: state.boot! })) return null;
  const restored = state.artifacts?.restored ?? [];
  const lost = artifactsLostIn(state.artifacts);
  const { confirmed, commits, truncated } = noticedContinuity(continuity);
  return {
    record: {
      boot: state.boot as string,
      previousBoot: lastSeen!,
      startCommit: clone.commit,
      confirmed,
      commits: commits.length,
      restored: [...restored],
      lost,
      ...(continuity.outcome === 'rewritten' || continuity.outcome === 'restarted' ? { origin: continuity.outcome } : {}),
    },
    context: recreatedContext(
      newBootNotice({
        branch: clone.branch,
        checkout: checkout.path,
        startCommit: clone.commit,
        confirmed,
        commits,
        truncated,
        checkpoint: startsFromCheckpoint(work.preservation, clone.commit),
        unreviewed: unreviewedAtStart(work.preservation, clone.commit),
        artifacts: { restored, lost },
        ...noticedOrigin(continuity, execution.request.base),
      }),
    ),
  };
}
/** The first prompt and, for a resumption, the continue/replace decision, on the boot as the preparation and the boot left it. */
function planActivation(state: ExecutionState, ports: PhasePorts, noticed: BootNotice | null) {
  const { checkout, clone, continuity, move } = state.prepared!;
  const recreated = {
    continuity: continuity.outcome,
    notice: noticed?.context ?? null,
    environment: state.environment!,
    startCommit: clone.commit,
    artifactsLost: artifactsLostIn(state.artifacts),
  };
  const pack = state.pack ? { name: state.pack.name, manifestSha256: state.pack.manifestSha256 } : null;
  return ports.activationPlan(ports.work, ports.execution, { checkout, trunkMove: move, recreated, configured: ports.configured }, pack);
}

/**
 * The revalidation immediately before the activation: authorization and a FRESH dependency evaluation of THIS attempt, the global pause,
 * then the activation planned BEFORE any credential is issued.
 */
async function revalidateActivation(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const { work } = ports;
  ports.ownerStop.check();
  const authorization = await ports.revalidateAuthorization(work);
  const { attemptId, evaluation } = await ports.freshEvaluation(work);
  if (!authorization.ok) return { kind: 'refused', reasons: authorization.reasons };
  // Cheap pre-check so no credential is issued for a refused activation; the commit below re-checks the same facts.
  if (!startable(evaluation)) return { kind: 'refused', reasons: [`DEPENDENCIES_${evaluation.conclusion.toUpperCase()}`] };
  if (await ports.paused()) return { kind: 'refused', reasons: ['GLOBAL_PAUSE'] };
  const noticed = bootNoticeOf(state, ports);
  const plan = await planActivation(state, ports, noticed);
  if (plan.kind === 'refused') return { kind: 'refused', reasons: plan.reasons };
  if (plan.kind === 'insufficient') return { kind: 'blocked', reasons: plan.reasons };
  // Cancelled (or delivered) meanwhile: refused BEFORE any credential is issued (the commit below re-checks it anyway).
  if (ports.interrupted() || (await readWork(ports.session, work.work_id))?.result !== 'open') return { kind: 'refused', reasons: ['WORK_NOT_OPEN'] };
  state.revalidated = { attemptId, plan, noticed };
  return { kind: 'revalidated' };
}

/** The credential of the activation: its issuance, recorded before and after the call, then the activation confirmed with its grant. */
async function issueCredential(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const { session, work, execution } = ports;
  const { executionId } = execution;
  const { attemptId, plan, noticed } = state.revalidated!;
  ports.ownerStop.check();
  // Durable issuance intent BEFORE the call: an issued token is never unknown to the authority.
  if ((await recordIssuance(session, work.work_id, executionId, { requestedAt: new Date().toISOString(), outcome: 'requested' })) !== 'recorded')
    return { kind: 'stale' };
  const lifecycle = (state.lifecycle = activationLifecycle(ports));
  liveExecutions.add(executionId);
  let grant;
  try {
    grant = await lifecycle.issueInitial();
  } catch (error) {
    const code = codeOf(error, 'CREDENTIAL_ISSUANCE_FAILED');
    await recordIssuance(session, work.work_id, executionId, {
      outcome: (error as { outcome?: string }).outcome === 'known-rejected' ? 'failed' : 'unknown',
      code,
    });
    throw error;
  }
  await recordIssuance(session, work.work_id, executionId, { outcome: 'issued', metadata: grant.metadata });
  state.grant = grant;
  // Withdrawn while issuing: the Builder is never activated with that grant.
  if (lifecycle.withdrawn) return { kind: 'withdrawn' };
  const promptSha256 = createHash('sha256').update(ports.workingPrompt(plan.prompt, plan.continuation)).digest('hex');
  const confirmed = await recordPhaseEvent(session, work.work_id, executionId, {
    phase: state.phase,
    event: { kind: 'credential-confirmed', resume: Boolean(plan.continuation) },
    activation: { attemptId, credential: grant.metadata, promptSha256, session: plan.decision ?? null, bootNotice: noticed?.record ?? null },
  });
  if (confirmed.kind !== 'recorded') {
    // The grant is revoked BEFORE the Execution ends.
    await lifecycle.withdraw('refused', { notifyWorker: false });
    return confirmed.kind === 'refused' ? { kind: 'refused', reasons: confirmed.reasons } : { kind: 'stale' };
  }
  return { kind: 'credential-confirmed', resume: Boolean(plan.continuation) };
}
/** The credential lifecycle of the activation, registered BEFORE issuing: a concurrent withdrawal sees the issuance in flight and revokes its grant. */
function activationLifecycle({ session, access, ownerStop, work, execution, configured, adapter }: PhasePorts) {
  return credentialLifecycle({
    session,
    ports: adapter,
    work_id: work.work_id,
    executionId: execution.executionId,
    stopping: ownerStop.signal,
    // The purpose is Control's, fixed by the activity (publication activations only); never chosen by the model.
    context: {
      workId: work.work_id,
      executionId: execution.executionId,
      repository: { repository: configured.repository, installationId: configured.installationId },
      purpose: purposeOf(execution),
    },
    repositoryConfigured: () =>
      access.repositories.some(
        scope => scope.repository.toLowerCase() === configured.repository.toLowerCase() && scope.installationId === configured.installationId,
      ),
  });
}

/** A refusal at the revalidation of the activation: released before the start once the boot ceased, else held with the Slot kept. */
async function refuseActivation(ports: PhasePorts, reasons: string[]) {
  const stop = await ports.bootClock.stop('activation revalidation refused');
  if (stop?.cessationConfirmed) await releaseBeforeStart(ports.session, ports.work.work_id, ports.execution.executionId, reasons);
  else
    await ports.hold(
      'ACTIVATION_REFUSED_CESSATION_UNCONFIRMED',
      `Refused before activation (${reasons.join(', ')}) but the boot cessation is not confirmed; Slot kept.`,
    );
  ports.observe(ports.work.work_id, 'released-before-start', reasons);
}
/** A refusal of the preparation, before any boot: the Execution is released before its start. */
async function releaseBeforeBoot(ports: PhasePorts, reasons: string[]) {
  await releaseBeforeStart(ports.session, ports.work.work_id, ports.execution.executionId, reasons);
  ports.observe(ports.work.work_id, 'released-before-start', reasons);
}
const endRefused: PhaseEnding = async (state, ports, event) => {
  if (event.kind !== 'refused') return;
  if ('sandbox' in event) await ports.sandboxRefused(state.phase === 'prepare' ? 'prepare' : 'start', event.sandbox);
  else if (state.phase === 'prepare') await releaseBeforeBoot(ports, event.reasons);
  else await refuseActivation(ports, event.reasons);
};
/**
 * The Base's branch the Work starts over is gone from `origin` and the Base is not merged: the Execution is released before its start and
 * the Work blocked for the developer until the branch is back or it starts over another branch.
 */
async function blockOverAbsentBase(ports: PhasePorts, { branch, base }: { branch: string; base: string }) {
  const nextStep =
    `The branch ${branch} of the Base ${base}, which this Work starts over, is no longer on origin and ${base} was not merged: ` +
    `change the Dependency to another Base, remove it or close ${base} as completed (to start over the trunk), remove the admission ` +
    `label (to cancel the Work), or push ${branch} back. Read again on each pass.`;
  const blocked = await blockBeforeStart(ports.session, ports.work.work_id, ports.execution.executionId, 'ORIGIN_BASE_ABSENT', nextStep, (record, at) => {
    record.baseAbsent = { branch, base, since: at };
  });
  ports.observe(ports.work.work_id, blocked === 'blocked' ? 'blocked-before-start' : 'stale', ['ORIGIN_BASE_ABSENT']);
}
/** A Work branch on `origin` that does not continue the confirmed commit under another branch name: nothing the Operator decided about, an explicit block. */
async function blockDivergent(ports: PhasePorts, { code, current, confirmed }: Extract<OriginBlock, { cause: 'divergent' }>) {
  const nextStep =
    `The resumption context is insufficient (${code}): the Work branch ${ports.execution.request.branch} on origin ` +
    `${current ? `is at ${current}, which does not continue` : 'does not continue'} ${confirmed}, the commit the Factory ` +
    'confirmed before the previous boot ended. No environment was started and no Builder was activated; nothing was written. The Factory asks on the ' +
    'Ticket whether to try again (`continue`) or end the Work (`end`).';
  await blockBeforeStart(ports.session, ports.work.work_id, ports.execution.executionId, 'RECOVERY_CONTEXT_INSUFFICIENT', nextStep);
  ports.observe(ports.work.work_id, 'recovery-context-insufficient', [code]);
}
/** Insufficient recovery context blocks explicitly (before any credential), never a `continue`/recovery without context. */
const endBlocked: PhaseEnding = async (_state, ports, event) => {
  if (event.kind === 'blocked' && 'origin' in event)
    return event.origin.cause === 'base-absent' ? blockOverAbsentBase(ports, event.origin) : blockDivergent(ports, event.origin);
  const reasons = event.kind === 'blocked' ? event.reasons : [];
  const stop = await ports.bootClock.stop('recovery context insufficient');
  const nextStep = `The resumption context is insufficient (${reasons.join(', ')}); no Builder was activated. The Factory asks on the Ticket whether to try again after the Ticket is shortened (\`continue\`) or end the Work (\`end\`).`;
  const code = 'RECOVERY_CONTEXT_INSUFFICIENT';
  if (stop?.cessationConfirmed) await blockBeforeStart(ports.session, ports.work.work_id, ports.execution.executionId, code, nextStep);
  // Still a proven non-start (refused before any credential or worker request): the reservation is released; the Slot is kept.
  else await ports.hold(`${code}_CESSATION_UNCONFIRMED`, nextStep, true);
  ports.observe(ports.work.work_id, 'recovery-context-insufficient', reasons);
};
/** Withdrawn while issuing or before activation: the Builder is never activated with that grant; the own boot is stopped and held. */
const endWithdrawn: PhaseEnding = async (state, ports) => {
  // A cancellation before activation is a proven non-start; the Slot is released once the own boot cessation is confirmed.
  if (ports.interrupted() && state.interruption === 'cancelled') return refuseActivation(ports, ['WORK_CANCELLED']);
  await ports.bootClock.stop('credentials withdrawn before activation');
  await ports.hold(
    'ACTIVATION_CREDENTIALS_WITHDRAWN',
    'The activity credentials were withdrawn before activation; the Builder was not activated. No charge was consumed; the Slot is kept (ticket 26).',
    true,
  );
};
/** No launch of the working Builder once the owner stopped or the credentials were withdrawn. */
const withdrawnBeforeLaunch = (state: ExecutionState, ports: PhasePorts): PhaseEvent | null => {
  ports.ownerStop.check(); // owner stop: the loop's catch withdraws and attempts revocation
  return state.lifecycle!.withdrawn ? { kind: 'withdrawn' } : null;
};
/** The working Builder launched: its grant reaches it from now on, and its start receipt is awaited next. */
async function launched(state: ExecutionState, handle: Handle): Promise<PhaseEvent> {
  state.activated = true;
  await state.lifecycle!.attach(handle.worker);
  state.builder = handle;
  return { kind: 'activated' };
}
/** A new session of the working Builder: the plan's prompt, or its fallback once the Workers refused the preserved session (ADR 0016). */
async function launchNewSession(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const { plan } = state.revalidated!;
  if (state.sessionRefused) return launched(state, await ports.launchBuilder(plan.fallback!.prompt, null));
  const withdrawn = withdrawnBeforeLaunch(state, ports);
  return withdrawn ?? launched(state, await ports.launchBuilder(plan.prompt, plan.continuation));
}
/** ADR 0016: a recovery on a preserved environment continues the session the previous Execution recorded. */
async function launchPreservedSession(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const withdrawn = withdrawnBeforeLaunch(state, ports);
  if (withdrawn) return withdrawn;
  const { plan } = state.revalidated!;
  const handle = await ports.launchBuilder(plan.prompt, plan.continuation).catch(error => refuseSession(state, ports, error));
  return handle ? launched(state, handle) : { kind: 'session-refused' };
}
/** A recovery whose preserved session the Workers refuse starts a new session with the recovery instruction, and records the refusal. */
async function refuseSession(state: ExecutionState, ports: PhasePorts, error: unknown): Promise<null> {
  const { session, work, execution } = ports;
  const { fallback } = state.revalidated!.plan;
  if (!fallback || ports.interrupted() || ports.ownerStop.signal.aborted || !sessionRefusal(codeOf(error, ''))) throw error;
  const code = codeOf(error, 'SESSION_RESUMPTION_REFUSED');
  const sha256 = createHash('sha256').update(ports.workingPrompt(fallback.prompt, null)).digest('hex');
  const refused = await recordPhaseEvent(session, work.work_id, execution.executionId, {
    phase: state.phase,
    event: { kind: 'session-refused' },
    refusal: { session: { ...fallback.decision, reason: code }, promptSha256: sha256 },
  });
  if (refused.kind !== 'recorded') throw error;
  ports.observe(work.work_id, 'recovery-session-refused', [code]);
  state.sessionRefused = true;
  return null;
}
/** The start receipt of the working Builder, consumed once: the Execution starts, or is held when the receipt is not consumable. */
async function confirmStartReceipt(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const { session, work, execution } = ports;
  const start = await ports.ownerStop.until(state.builder!.started);
  // The local monotonic clock of this Execution starts with the start receipt observation (never another process's origin).
  const startMark = ports.clock.monotonic();
  let consumed: Awaited<ReturnType<typeof recordPhaseEvent>> | undefined;
  try {
    consumed = await recordPhaseEvent(session, work.work_id, execution.executionId, {
      phase: state.from,
      event: { kind: 'activated' },
      start: { receipt: { ...start.receipt, ...start.invocation, harness: start.harness, profile: start.profile }, origin: ports.controllerRunId ?? null },
    });
  } finally {
    ports.startCommitted(consumed?.kind === 'recorded');
  }
  if (consumed?.kind !== 'recorded') return { kind: 'held', receipt: consumed?.kind === 'held' ? consumed.receipt : 'stale' };
  state.startMono = startMark;
  ports.armTimeout(execution.timing?.timeoutSeconds ?? null);
  ports.observe(work.work_id, 'started');
  return working(state, ports);
}
/**
 * The Builder activation that does the work, once per boot of this Execution, followed by the boot clock. On a
 * sandbox that declares a boot duration it may end `boot-swap` (it yielded at a call boundary): the swap then continues the SAME session in
 * a new boot and the machine goes round. Everywhere else it runs exactly once.
 */
function working(state: ExecutionState, ports: PhasePorts): PhaseEvent {
  const handle = state.builder!;
  ports.bootClock.working({ worker: handle.worker, invocationId: ports.execution.invocationId });
  return { kind: 'working', review: Boolean(ports.adapter.reviews && handle.handoffs) };
}
/** The review rounds of the working Builder's handoffs, until it hands off no more; `settled` when a reviewer stop ended them. */
async function reviewHandoffs(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const builder = state.builder!;
  const handoffs = builder.handoffs!;
  const first = state.firstRound;
  // The grant keeps its time-based renewal while the Builder is suspended for review (tools stay refused by its Host);
  // reviewers never receive it.
  const reviewed = (state.reviewTask = (async () => {
    for (let event = await ports.wait(handoffs.next()); event; event = await ports.wait(handoffs.next())) {
      if (!(await ports.reviewRound(builder, event, first))) return false;
    }
    return true;
  })());
  if (await ports.wait(state.lifecycle!.renewWhile(reviewed))) return { kind: 'reviewed' };
  await settleReviewerStop(state, ports);
  return { kind: 'settled' };
}
/**
 * A reviewer stop (REVIEWER_RETRY_LIMIT, or a refused reviewer credential) waits for an operator decision (new review round or cancel) with
 * nothing running: the own boot (suspended Builder) is stopped now and the Execution settled like an interruption, so its Slot is released
 * and it never stays held. Unconfirmed cessation keeps it held (RECOVERY_CESSATION_UNCONFIRMED) for the next boot, as usual.
 */
async function settleReviewerStop(state: ExecutionState, ports: PhasePorts) {
  const shown = await readWork(ports.session, ports.work.work_id);
  const stopped = heldRoundStop(shown, ports.execution.executionId);
  // The hold of the round left the credentials in force for the check below; the withdrawal is this settle's, right after it.
  const withdraw = () => state.lifecycle?.withdraw('held', { notifyWorker: true });
  if (!stopped) {
    await withdraw();
    return;
  }
  ports.stopTimer();
  // The Factory's ONE check of the workspace runs while the Builder's grant is still in force: the work that is not on origin is
  // published by its checkpoint, not lost. The credentials are withdrawn only after it, and the suspended Builder never resumes.
  await ports.checkBeforeStop(stopped.why);
  await withdraw();
  const stop = await ports.bootClock.stop(ports.stopReasonOf(`${stopped.code}: waiting for ${stopped.waiting}`));
  const { decision } = await ports
    .reconcile(shown!, 'review-retry-limit', {
      result: stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed',
      basis: stop?.cessationConfirmed ? 'sandbox-stop' : `sandbox-stop:${stop && 'code' in stop ? stop.code : 'UNCONFIRMED'}`,
      environment: state.environment!,
      boot: state.boot!,
    })
    .catch(() => ({ decision: 'stale' as const }));
  await ports.settleUnpublished(stop);
  ports.observe(ports.work.work_id, 'review-retry-limit-settled', [String(decision)]);
}
/**
 * The completion of the working Builder: a yielded boot asks for a planned swap; a verified commit is published in this boot first;
 * anything else records the end of the work next.
 */
async function awaitCompletion(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  // Renewal happens only while waiting for THIS activity; it never restarts, replays or recovers the Builder.
  const outcome: WorkerCompletion = await ports.wait(state.lifecycle!.renewWhile(state.builder!.completed));
  ports.bootClock.working(null);
  state.mcpCalls = summedCalls(state.mcpCalls, outcome.mcpCalls);
  state.overage = anyOverage(state.overage, outcome.overage);
  if (outcome.status === 'boot-swap') {
    state.yielded = outcome;
    return { kind: 'boot-swap' };
  }
  state.completed = outcome;
  // The activity ended: its clock stops (also before an external wait). An Execution that publishes in this boot keeps its
  // clock until the publication activation ended too (stopped at the release of the activation).
  // So does one that returns control on a sandbox that starts from the branch, until its preservation gate ended.
  if (outcome.status === 'failure') ports.stopTimer();
  // The session that returned control: the preservation gate returns a refusal to it, and the end records it as the gate left it.
  state.returned = { session: outcome.status === 'failure' ? null : (outcome.session ?? null) };
  await gatePublicationDescription(state, ports, outcome);
  if (outcome.status !== 'success' || !ports.adapter.reviews?.rounds) return { kind: 'returned' };
  // A result with no difference from its base is neither verified nor published: the Work stops with `NOTHING_TO_PUBLISH` once it ends.
  if (await emptyResult(ports)) return { kind: 'returned' };
  await verifyRounds(state, ports);
  // The verified commit exists only in this boot's guest; it is published NOW, by a
  // publish-only Builder activation of this same Execution and boot, under the MVP publication rules.
  return ports.execution.request.publishInBoot ? { kind: 'publishing' } : { kind: 'returned' };
}
/**
 * An Execution of its own published the Work: in THIS Execution, and while its Builder can still correct it, the description of the own pull
 * request goes through the Description gate before the end.
 */
async function gatePublicationDescription(state: ExecutionState, ports: PhasePorts, outcome: WorkerCompletion) {
  if (outcome.status !== 'success' || !ports.execution.request.publication) return;
  await ports.gatePublishedDescription(state.returned?.session ?? null);
}
/** Whether the Execution ended with a final capture that has no difference from its base, as Control recorded it. */
async function emptyResult(ports: PhasePorts): Promise<boolean> {
  const shown = (await ports.readWorks()).find(item => item.work_id === ports.work.work_id)?.execution;
  return shown?.executionId === ports.execution.executionId && nothingToPublish(shown);
}
/**
 * Control's presence/correlation verification of opinions, treatments and the declared gates, committed BEFORE the end.
 * It does not gate completion (a `completed` Execution may be `not-verified`); GitHub readiness must consume it.
 * Preserved-source authorizations are confirmed by the Host first (confined no-follow read); unverified ones never count.
 */
async function verifyRounds(state: ExecutionState, ports: PhasePorts) {
  const { work, adapter } = ports;
  const references = preservedSources((await ports.readWorks()).find(item => item.work_id === work.work_id));
  const sources: string[] = [];
  for (const reference of references) {
    const result = adapter.sandbox.verifyPreservedSource
      ? await adapter.sandbox
          .verifyPreservedSource({ environment: state.environment!, reference })
          .catch(() => ({ status: 'invalid' as const, code: 'PRESERVED_SOURCE_UNAVAILABLE' }))
      : { status: 'invalid' as const, code: 'PRESERVED_SOURCE_NOT_COMPOSED' };
    if (result.status === 'verified') sources.push(reference);
  }
  await recordVerification(ports.session, work.work_id, ports.execution.executionId, { sources });
}
/** The preserved sources the review rounds of the Work's current Execution (and those it inherited) declare as authorizations. */
function preservedSources(fresh: WorkRecord | undefined) {
  const shown = fresh?.execution;
  const inherited = shown ? inheritedRounds(shown, fresh?.previousExecutions ?? []) : [];
  return [
    ...new Set(
      [...inherited, ...(shown?.review?.rounds ?? [])]
        .flatMap(item => item.declarations?.treatments ?? [])
        .flatMap(entry => (entry.authorization?.kind === 'preserved-source' ? [entry.authorization.reference.split('#')[0]!] : [])),
    ),
  ].slice(0, 32);
}
/** The publication of the verified commit in this boot; a publication that fails is observed and the Execution still ends. */
async function publishVerified(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  try {
    await ports.publishInBoot(state.prepared!.checkout.path);
  } catch (error) {
    if (ports.interrupted() || ports.ownerStop.signal.aborted) throw error;
    ports.observe(ports.work.work_id, 'in-boot-publication-failed', [codeOf(error, 'IN_BOOT_PUBLICATION_FAILED')]);
  }
  return { kind: 'published' };
}
/**
 * The end of the work, recorded once what the guest holds is on `origin`: `ended`, with the activation released, or `settled` when the
 * preservation gate or the Factory's check already ended the Execution.
 */
async function endExecution(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const completed = state.completed!;
  const ended = completed.status === 'question' ? await endWithQuestion(state, ports, completed) : await endWithCompletion(state, ports, completed);
  if (!ended) return { kind: 'settled' };
  ports.releaseActivation();
  // A boot ended as a loss keeps its credentials until the stop returned: the sandbox's terminate hook may still push the loss marker.
  if (!(state.unpublished || state.channelLost)) await state.lifecycle!.withdraw('ended', { notifyWorker: false });
  return { kind: 'ended' };
}
/** Before the boot ends for a wait, the workspace must be on `origin`; a `lost` gate ends the boot as a loss. */
async function gateAccepted(state: ExecutionState, ports: PhasePorts, occasion: 'question' | 'ci-wait') {
  const gated = await ports.gateBeforeReturn(ports.substitute ? 'substitute-end' : occasion, state.returned);
  // The unpublished work is lost (a Question stays recorded and pending, and the substitute waits for the answer).
  if (gated === 'lost') await ports.endAsLoss(gateRefusedCode);
  return gated === 'accepted';
}
/** Only a record of THIS Work and THIS Execution may ever be bound to the end (and later to a recovery). */
const ownQuestion = (question: Awaited<ReturnType<typeof readQuestion>>, ports: PhasePorts) =>
  question !== null && question.workId === ports.work.work_id && question.executionId === ports.execution.executionId;
/** A Builder that asked: its Question recorded, then the end bound to it once the gate accepted. */
async function endWithQuestion(state: ExecutionState, ports: PhasePorts, completed: Extract<WorkerCompletion, { status: 'question' }>) {
  const { session, work, execution } = ports;
  const request = completed.question;
  const code = await recordCompletedQuestion(ports, request);
  if (!(await gateAccepted(state, ports, 'question'))) return false;
  ports.stopTimer();
  const bound = ownQuestion(await readQuestion(session, request.questionId), ports);
  await recordEnd(session, work.work_id, execution.executionId, 'question', code, bound ? request.questionId : null, ports.elapsed(), state.returned.session, {
    mcpCalls: state.mcpCalls,
    overage: state.overage,
  });
  return true;
}
/**
 * Lost ACK/notification: the completion repeats the SAME identity and content; a missing record is registered once from it. Content not
 * intact and no record: explicit impediment, nothing invented or published. Returns the code the end is recorded under.
 */
async function recordCompletedQuestion(ports: PhasePorts, request: WorkerQuestion & { acknowledged: boolean }): Promise<string | null> {
  const { session, work, execution } = ports;
  const { executionId } = execution;
  const known = await readQuestion(session, request.questionId);
  if (!intactRequest(request, work.work_id)) {
    if (ownQuestion(known, ports)) return null;
    await recordContentLost(session, work.work_id, executionId, request.questionId);
    return 'QUESTION_CONTENT_LOST';
  }
  const outcome = await registerQuestion(session, {
    work_id: work.work_id,
    executionId,
    invocationId: execution.invocationId,
    request,
    from: 'worker-completion',
  });
  if (outcome.kind === 'recorded') ports.questionRecorded();
  if (outcome.kind !== 'refused') return null;
  // Conflict: the existing record is kept untouched; this Work is blocked explicitly. Any other refusal leaves no record.
  await recordContentLost(
    session,
    work.work_id,
    executionId,
    request.questionId,
    outcome.code === 'QUESTION_ID_CONFLICT' ? 'QUESTION_ID_CONFLICT' : 'QUESTION_NOT_RECORDED',
    outcome.code === 'QUESTION_ID_CONFLICT'
      ? 'the identity is already recorded with other content or for another Work/Execution'
      : `it could not be recorded (${outcome.code})`,
  );
  return outcome.code;
}
/**
 * The Notas do Builder the Builder invocation preserved in the Work's Records, recorded on the Work as comments to publish before the end
 * of the Execution. Informative: an unreadable set is recorded as well, and nothing here ever holds the Work, the pull request or the end.
 */
async function carryBuilderNotes(input: { session: Session; work: WorkRecord; execution: ExecutionView; workers: ExecutionPorts['workers'] }): Promise<void> {
  const observe = input.workers.observeBuilderNotes;
  if (!observe) return;
  const { work, execution } = input;
  const observation = await observe({ workId: work.work_id, executionId: execution.executionId }).catch(() => ({
    kind: 'uncertain' as const,
    code: 'BUILDER_NOTES_UNREADABLE',
  }));
  await recordBuilderNotes(input.session, { work_id: work.work_id, executionId: execution.executionId, observation }).catch(() => {
    // The notes are informative and never hold the end; a set not recorded now is still in the Execution that preserved it.
  });
}
/** A Builder that completed or failed: its end recorded once the gate accepted a completion and the Factory checked a failed boot. */
async function endWithCompletion(state: ExecutionState, ports: PhasePorts, completed: Exclude<WorkerCompletion, { status: 'question' | 'boot-swap' }>) {
  const { session, work, execution } = ports;
  // A completed Execution returns control to the waits on GitHub (CI, readiness) and its boot ends: gate first.
  if (completed.status === 'success' && !(await gateAccepted(state, ports, 'ci-wait'))) return false;
  const failureCode = completed.status === 'success' ? null : await failureCodeOf(state, ports, completed);
  if (!(await checkFailedActivation(state, ports, failureCode))) return false;
  // Only an Execution that ended normally publishes its notes; the ended activation's preserved ones are recorded first.
  if (completed.status === 'success') await carryBuilderNotes({ session, work, execution, workers: ports.adapter.workers });
  ports.stopTimer();
  const builder = ports.adapter.builderCredential ?? null;
  // A rate limit of the Builder's credential counts the rate limits of that credential right before it, from what every Work recorded.
  const rateStreak = failureCode === harnessRateCode ? harnessRateStreak(await ports.readWorks(), builder) : undefined;
  const credentials = { builder, reviewers: reviewerRoles.map(role => reviewerCredential(ports.adapter.reviewerCredentials, role)) };
  await recordEnd(
    session,
    work.work_id,
    execution.executionId,
    completed.status === 'success' ? 'completed' : 'failure',
    failureCode,
    null,
    ports.elapsed(),
    endedSession(completed, state.returned.session),
    { ...failureEnd(completed), mcpCalls: state.mcpCalls, overage: state.overage, credential: ports.adapter.builderCredential, rateStreak, credentials },
  );
  if (completed.status === 'failure') {
    state.endCode = failureCode;
    await ports.questionUncertain();
  }
  return true;
}
/** A failure caused by a tool channel that could not be recovered ends under that name (transient). */
async function failureCodeOf(state: ExecutionState, ports: PhasePorts, completed: Extract<WorkerCompletion, { status: 'failure' }>) {
  const reported = await ports.channelReport();
  const failureCode = failureCodeAfter(completed.code, reported);
  if (failureCode === channelUnrecoverableCode) state.channelLost = reported?.unrecoverable ?? null;
  return failureCode;
}
/**
 * A failed activation's boot is about to be ended by Control: the Factory checks its workspace first. False when that check already
 * ended the Execution. A substitute activation that FAILED with its environment alive is checked once too. Nobody is left to correct a
 * refusal (the Builder is what failed): work left uncommitted is saved by the Factory's own checkpoint, and what it cannot save is a loss,
 * visible, under the failure's own code. (A channel that could not be recovered is already a loss of its own, recorded at the stop.)
 */
async function checkFailedActivation(state: ExecutionState, ports: PhasePorts, failureCode: string | null): Promise<boolean> {
  if (state.completed!.status !== 'failure' || ports.interrupted()) return true;
  const code = failureCode ?? 'UNEXPECTED_FAILURE';
  if (ports.substitute && !state.channelLost && state.environment && state.boot) return checkFailedSubstitute(state, ports, code);
  // Final review, must-fix 1: so is every other failed activation (a budget end included): its boot is about to be ended by Control.
  await ports.wait(ports.checkBeforeStop(`the Builder activation failed: ${code}`));
  return true;
}
/** The single check of a failed substitute activation's workspace: what the Factory's checkpoint cannot save ends the boot as a loss under `code`. */
async function checkFailedSubstitute(state: ExecutionState, ports: PhasePorts, code: string): Promise<boolean> {
  const checked = await ports.wait(ports.preservation.checkOnce('substitute-end'));
  if (checked.outcome !== 'checked') return false;
  const { refusal, saved } = checked;
  if (saved) state.checkpointSaved = saved;
  if (!refusal) return true;
  state.gateLoss = { occasion: 'substitute-end', refusal, refusals: 1 };
  await ports.endAsLoss(code);
  await ports.questionUncertain();
  return false;
}
/** The planned swap of the boot continues the same session in a new boot; `settled` when the swap ended the Execution. */
async function swapBoot(state: ExecutionState, ports: PhasePorts): Promise<PhaseEvent> {
  const swapped = await ports.bootClock.swap(state.yielded!, ports.swapEffects);
  if (swapped.kind === 'return') return { kind: 'settled' };
  state.builder!.close();
  state.builder = swapped.handle;
  state.firstRound = swapped.firstRound;
  return working(state, ports);
}
/** The stop of the boot after the end was recorded, and the Slot released after it. */
const stopBoot: PhaseEnding = async (state, ports) => {
  const { session, work, execution } = ports;
  const lossStop = Boolean(state.unpublished || state.channelLost);
  // The budget end stops through the same clean stop as every end (guest shutdown, root read-only, then the VMM).
  const stop = await ports.bootClock.stop(ports.stopReasonOf('builder execution ended'));
  if (lossStop) await state.lifecycle!.withdraw('ended', { notifyWorker: false });
  await noteBootEnd(state, ports, stop);
  const budgetEnd = await budgetEndOf(state, ports, stop);
  await releaseAfterCessation(session, work.work_id, execution.executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed', budgetEnd);
  ports.observe(work.work_id, stop?.cessationConfirmed ? 'ended-slot-released' : 'ended-cessation-unconfirmed');
};
/** The loss of the stopped boot, when it ended with work that is not on `origin`, and the boot in the Work's ledger. */
async function noteBootEnd(state: ExecutionState, ports: PhasePorts, stop: Awaited<ReturnType<PhasePorts['bootClock']['stop']>>) {
  // The environment was alive and its tool channel gone, so ending its boot loses what it held and `origin` does not, unless the
  // check made before the stop (the Factory's own channel, and its checkpoint) found it on `origin`: the reason says which. One loss
  // either way: the session is not continued and its calls in flight have an uncertain effect. Recorded before the Slot is released,
  // so before the substitute can start.
  if (state.boot && state.channelLost)
    await ports
      .recordLoss(
        { environment: state.environment ?? null, boot: state.boot },
        { reason: channelLossReason(state.channelLost, ports.workspaceNote()), terminatedAt: null },
      )
      .catch(() => {
        // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
        // detail, and the Slot is released either way.
      });
  // Every ended boot of the Work enters its ledger. An ordinary end breaks a sequence of boots without progress;
  // a boot ended with its channel unrecoverable, or with unpublished work, is a loss like any other.
  if (state.channelLost) {
    if (stop?.cessationConfirmed) await ports.bootClock.noteEnd('loss', { code: channelUnrecoverableCode });
  } else await ports.settleUnpublished(stop);
}
/** The refusal of the check made before the stop, when the boot ends as a loss of unpublished work. */
const unpublishedLossRefusal = (state: ExecutionState) => (state.unpublished ? state.unpublished.refusal : null);
/** The record of the single check before the stop: the cause of a refusal is what a later reconciliation records of this loss. */
function bootEndCheckOf(boot: string, refusal: GateRefusal | null, reason: string | null) {
  return {
    boot,
    outcome: refusal ? ('unpublished' as const) : ('published' as const),
    reason,
    ...(refusal ? { cause: lossCause({ refusal }) } : {}),
  };
}
/** After a budget end whose boot ceased, the Host fingerprints the checkout again; progress decides continuation vs recovery. */
async function budgetEndOf(state: ExecutionState, ports: PhasePorts, stop: Awaited<ReturnType<PhasePorts['bootClock']['stop']>>) {
  if (state.endCode !== budgetExhaustedCode || !stop?.cessationConfirmed || !state.environment || state.unpublished) return undefined;
  return {
    // The boot left nothing on the host; progress is the Work branch tip on `origin` having advanced.
    // (A budget end that left unpublished work is a loss: one operational recovery and a substitute session.)
    atEnd: null,
    origin: await ports.readBranch().then(read => (read.kind === 'observed' ? read.branch : { state: 'unknown' as const, code: read.code })),
  };
}
/** A start receipt that is not consumable for this Execution: held. */
const endHeld: PhaseEnding = async (_state, ports, event) => {
  try {
    if (event.kind === 'held')
      await ports.hold(`START_RECEIPT_${event.receipt.toUpperCase().replaceAll('-', '_')}`, 'Start receipt was not consumable for this Execution.');
  } finally {
    ports.releaseActivation();
  }
};
/** A rewritten history the preparation did not follow: requeued as one operational recovery, or a record changed under it. */
const rewriteNotFollowed = (followed: 'requeued' | 'stale', code: string): PhaseEvent =>
  followed === 'requeued'
    ? { kind: 'settled', observed: { outcome: 'origin-rewrite-requeued', reasons: [code] } }
    : { kind: 'stale', observed: { outcome: 'stale', reasons: [code] } };
/** An absent Work branch the preparation does not restart: asked, waiting or ended by the answer, or a record changed under it. */
const branchAbsentEnd = (kind: 'asked' | 'waiting' | 'end' | 'stale', code: string): PhaseEvent => {
  const observed = { outcome: `origin-branch-absent-${kind}`, reasons: [code] };
  return kind === 'stale' ? { kind: 'stale', observed } : { kind: 'settled', observed };
};
/** The own boot's cessation, as the release of the Slot records it. */
const cessationOf = (stop: { cessationConfirmed: boolean } | undefined) => (stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed');
/** Releases the Slot after the stop of the own boot (cleanup waits for a confirmed cessation). */
const releaseAfterStop = (ports: PhasePorts, stop: { cessationConfirmed: boolean } | undefined) =>
  releaseAfterCessation(ports.session, ports.work.work_id, ports.execution.executionId, cessationOf(stop)).catch(() => {
    // A Slot whose release was not recorded stays held, and the next controller boot reconciles an Execution whose end was not
    // recorded and frees it.
  });
/**
 * The interrupted activity settles first: its timeout clock and the review loop (a reviewer retry never launched releases its reservation).
 * The clock is STOPPED here, never awaited as it runs: an Execution interrupted by the cancellation of its Work, or by the end of its
 * environment, has no duration left to reach, and waiting for the limit would hold the end (and its Slot) for the whole remainder.
 */
async function activitySettled(state: ExecutionState, ports: PhasePorts) {
  ports.stopTimer();
  await state.timer?.catch(() => {
    // The timer was stopped above: its failure has no duration left to act on, and the end goes on.
  });
  await state.reviewTask?.catch(() => {
    // The review loop records its own failures on the round; here it only has to be settled before the end.
  });
}
/**
 * The prohibition is durable and the credentials were withdrawn BEFORE this interruption (SDK abort through
 * the activity signal). A request already sent may conclude; nothing is rolled back. The end is recorded, the own boot stopped and the
 * Slot released ONLY after confirmed cessation; otherwise it stays held and the next boot reconciles it.
 */
const endCancelled: PhaseEnding = async (state, ports) => {
  const { session, work, execution } = ports;
  await activitySettled(state, ports);
  await state.lifecycle?.withdraw('cancelled', { notifyWorker: true }).catch(() => {
    // The withdrawal records each revocation outcome itself; the end goes on whatever it answers.
  });
  const ended = await recordEnd(session, work.work_id, execution.executionId, 'stopped', 'WORK_CANCELLED', null, ports.elapsed()).catch(() => ({
    kind: 'stale' as const,
  }));
  const stop = await ports.bootClock.stop('work cancelled');
  if (ended.kind === 'advanced') await releaseAfterStop(ports, stop);
  else
    await ports
      .hold(
        'CANCELLED_START_UNCONFIRMED',
        'Cancelled while the start of the activity was not confirmed; the Slot is kept and the next controller boot reconciles it (ticket 26).',
      )
      .catch(() => {
        // The hold keeps the Slot; when its commit fails too, the next controller boot reconciles an Execution whose end was not
        // recorded.
      });
  ports.observe(work.work_id, stop?.cessationConfirmed && ended.kind === 'advanced' ? 'cancelled-slot-released' : 'cancelled-cessation-unconfirmed', [
    'WORK_CANCELLED',
  ]);
};
/**
 * The own PR was merged while this activity ran. Delivery is already recorded; the agent takes no new action: its
 * credentials are withdrawn/revoked, its own boot stopped and the Slot released only after confirmed cessation (cleanup waits for it).
 */
const endDelivered: PhaseEnding = async (state, ports) => {
  const { session, work, execution } = ports;
  await state.lifecycle?.withdraw('delivered', { notifyWorker: true }).catch(() => {
    // The withdrawal records each revocation outcome itself; the delivery is already recorded and the end goes on.
  });
  await recordEnd(session, work.work_id, execution.executionId, 'failure', 'WORK_DELIVERED', null, ports.elapsed()).catch(() => {
    // The delivery is already recorded; the next controller boot reconciles an Execution whose end was not recorded.
  });
  const stop = await ports.bootClock.stop('work delivered');
  await releaseAfterStop(ports, stop);
  ports.observe(work.work_id, stop?.cessationConfirmed ? 'delivered-slot-released' : 'delivered-cessation-unconfirmed', ['WORK_DELIVERED']);
};
/**
 * The environment is gone. The interruption already aborted every worker of this Execution (no model request
 * and no tool call follows; the sandbox denies them on its side too). The observed reason and the end are recorded, the own boot is
 * settled through the sandbox's Stop (it confirms from the service and collects nothing: there is nothing left) and the Slot is
 * released after that confirmation. It is a loss: the substitute returns through the queue as an operational recovery.
 */
const endEnvironmentEnded: PhaseEnding = async (state, ports) => {
  const { session, work, execution } = ports;
  const observed = state.environmentEnd as { reason: string | null; terminatedAt: string | null } | null;
  await activitySettled(state, ports);
  // The boot's own clock ended it, and the service deletes the environment only later: the Factory's one check, with its
  // checkpoint, runs while the Builder's grant is in force. An end the service observed left nothing to check.
  if (observed?.reason === bootDurationReached)
    await ports.checkBeforeStop('the boot reached its maximum duration').catch(() => {
      // The boot ends whatever the check answers: what it could not save is what the end without it loses.
    });
  await state.lifecycle?.withdraw('ended', { notifyWorker: false }).catch(() => {
    // The withdrawal records each revocation outcome itself; the environment is already gone.
  });
  if (state.boot && observed)
    await recordEnvironmentEnd(session, work.work_id, execution.executionId, state.boot, observed).catch(() => {
      // The observed reason is informative; the end recorded next carries the code of the environment end.
    });
  // A swap that was open when the boot ended is a loss, and the lost boot enters the Work's ledger.
  await ports.bootClock.noteEnd('loss', { refusal: unpublishedLossRefusal(state) });
  // A loss publishes the Notas do Builder the Execution preserved: what the Builder recorded is a fact, like a measurement already made.
  await carryBuilderNotes({ session, work, execution, workers: ports.adapter.workers });
  const ended = await recordEnd(session, work.work_id, execution.executionId, 'failure', environmentEndedCode, null, ports.elapsed()).catch(() => ({
    kind: 'stale' as const,
  }));
  await ports.questionUncertain().catch(() => {
    // The Question stays recorded and publishable; only the mark of its uncertain Execution is missing.
  });
  const stop = await ports.bootClock.stop('environment ended');
  if (ended.kind === 'advanced') await environmentLoss(state, ports, observed, stop);
  else
    await ports
      .hold(
        'ENVIRONMENT_ENDED_START_UNCONFIRMED',
        'The environment ended while the start of the activity was not confirmed; the Slot is kept and the next controller boot reconciles it (ticket 26).',
      )
      .catch(() => {
        // The hold keeps the Slot; when its commit fails too, the next controller boot reconciles an Execution whose end was not
        // recorded.
      });
  ports.observe(
    work.work_id,
    stop?.cessationConfirmed && ended.kind === 'advanced' ? 'environment-ended-slot-released' : 'environment-ended-cessation-unconfirmed',
    [environmentEndedCode],
  );
};
/**
 * Without a persistent disk the death is a LOSS, recorded on the Work before the Slot is released (so before
 * any substitute can start): what Control itself reads on `origin` now (the Work branch tip and whether the terminate hook left a
 * marker ref), never the guest's word. The old session stays where it was recorded, as evidence; nothing continues it.
 */
async function environmentLoss(
  state: ExecutionState,
  ports: PhasePorts,
  observed: { reason: string | null; terminatedAt: string | null } | null,
  stop: { cessationConfirmed: boolean } | undefined,
) {
  // The loss says what the Factory's check before it saved, when it ran.
  const note = observed?.reason === bootDurationReached ? ports.workspaceNote() : null;
  const reason = note ? { ...observed!, reason: `${observed!.reason}: ${note}` } : observed;
  if (state.boot && reason)
    await ports.recordLoss({ environment: state.environment ?? null, boot: state.boot }, reason).catch(() => {
      // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
      // detail, and the Slot is released either way.
    });
  await releaseAfterStop(ports, stop);
}
/**
 * Timeout: recorded before the interruption; credentials withdrawn, own boot stopped, Slot only after cessation.
 * Blocked by EXECUTION_TIMEOUT for intervention: no retry, no new clock for it.
 */
const endByTimeout: PhaseEnding = async (state, ports) => {
  const { session, work, execution } = ports;
  await activitySettled(state, ports);
  await ports.checkBeforeStop('the Execution reached its timeout').catch(() => {
    // The boot ends whatever the check answers: what it could not save is what the end without it loses.
  });
  if (!state.unpublished)
    await state.lifecycle?.withdraw('timeout', { notifyWorker: false }).catch(() => {
      // The withdrawal records each revocation outcome itself; the timeout is already recorded.
    });
  await recordEnd(session, work.work_id, execution.executionId, 'timeout', 'EXECUTION_TIMEOUT', null, ports.elapsed()).catch(() => {
    // The timeout was recorded when the clock reached it; the next controller boot reconciles an Execution whose end was not
    // recorded.
  });
  const stop = await ports.bootClock.stop(ports.stopReasonOf('execution timeout'));
  await state.lifecycle?.withdraw('timeout', { notifyWorker: false }).catch(() => {
    // The withdrawal records each revocation outcome itself; the end goes on.
  });
  await ports.settleUnpublished(stop).catch(() => {
    // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
    // detail, and the Slot is released either way.
  });
  await releaseAfterStop(ports, stop);
  ports.observe(work.work_id, stop?.cessationConfirmed ? 'timeout-slot-released' : 'timeout-cessation-unconfirmed', ['EXECUTION_TIMEOUT']);
};
/** The owner stopped the controller: the review loop settles, then the host channel closes (worker revoked); the grants are still in memory, so their revocation is attempted. */
async function ownerStopped(state: ExecutionState, ports: PhasePorts, administrative: boolean) {
  await state.reviewTask?.catch(() => {
    // The review loop records its own failures on the round; here it only has to be settled before the stop.
  });
  // Final review, must-fix 1: a graceful stop of the controller ends this boot too. Checked first, while the environment is alive.
  if (administrative)
    await ports.checkBeforeStop('the controller was stopped').catch(() => {
      // The controller stops whatever the check answers: what it could not save is what the stop without it loses.
    });
  if (!state.unpublished)
    await state.lifecycle?.withdraw('owner-stopped', { notifyWorker: false }).catch(() => {
      // The withdrawal records each revocation outcome itself; the controller stops either way.
    });
}
/**
 * Administrative stop of a requested/started activity. Clean only after the host confirmed cessation and the
 * end was persisted; it then continues in a new Execution without a recovery charge. Otherwise it stays an interruption.
 */
const stopAdministratively: PhaseEnding = async (state, ports) => {
  await ownerStopped(state, ports, true);
  const stop = await ports.bootClock.stop(ports.stopReasonOf('administrative stop'));
  await state.lifecycle?.withdraw('owner-stopped', { notifyWorker: false }).catch(() => {
    // The withdrawal records each revocation outcome itself; the controller stops either way.
  });
  const forced = stop?.status === 'success' && stop.termination === 'forced';
  const settled = stop?.cessationConfirmed ? await ports.administrativeStop(forced).catch(() => false) : false;
  // An end that could not be recorded here leaves the loss to the reconciliation of the next controller start.
  await ports.settleUnpublished(stop).catch(() => {
    // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
    // detail, and the Slot is released either way.
  });
  if (forced) await forcedStop(ports);
  else if (!settled) {
    ports.ownerStop.countUncertain();
    await ports
      .hold(
        'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED',
        'The owner stopped; the cessation of this activity (or its durable end) is not confirmed. ' +
          'The next controller boot reconciles it as an interruption (failure treatment, not a clean stop).',
      )
      .catch(() => {
        // The stop is already counted as uncertain; when the hold commit fails too, the next controller boot reconciles it as an
        // interruption.
      });
  }
  ports.observe(ports.work.work_id, 'owner-stopped', [state.phase]);
};
/** An own boot terminated forcibly (grace period expired): not a clean stop. */
async function forcedStop(ports: PhasePorts) {
  ports.ownerStop.countUncertain();
  if ((await readWork(ports.session, ports.work.work_id))?.execution?.state !== 'ended')
    await ports
      .hold(
        'ADMINISTRATIVE_STOP_FORCED',
        'The own boot had to be terminated forcibly (grace period expired): not a clean stop; the next controller boot reconciles it as an interruption.',
      )
      .catch(() => {
        // The stop is already counted as uncertain; when the hold commit fails too, the next controller boot reconciles it as an
        // interruption.
      });
}
/**
 * Stopped before the activation phase: no worker request exists. Nothing is retried because nothing started. If nothing was booted or
 * the own boot cessation is proven, the Slot is released and the Work returns to its queue position; otherwise the reservation is still
 * released without consumption but the Slot is kept under hold.
 */
const stopBeforeActivation: PhaseEnding = async (state, ports) => {
  await ownerStopped(state, ports, false);
  const stop = await ports.bootClock.stop('owner stopped before activation');
  if (state.environment === undefined || !state.startRequested || stop?.cessationConfirmed) {
    await releaseBeforeStart(
      ports.session,
      ports.work.work_id,
      ports.execution.executionId,
      ['OWNER_STOPPED_BEFORE_ACTIVATION'],
      'OWNER_STOPPED_BEFORE_ACTIVATION',
    ).catch(() => {
      // A reservation whose release was not recorded stays held, and the next controller boot reconciles an Execution whose end
      // was not recorded and frees it.
    });
  } else {
    ports.ownerStop.countUncertain();
    await ports
      .hold(
        'OWNER_STOPPED_BEFORE_ACTIVATION_CESSATION_UNCONFIRMED',
        'The owner stopped before activation; no worker was launched and the reservation was released without consumption. The own boot cessation is not confirmed, so the Slot is kept (ticket 26).',
        true,
      )
      .catch(() => {
        // The stop is already counted as uncertain; when the hold commit fails too, the next controller boot reconciles it as an
        // interruption.
      });
  }
  ports.observe(ports.work.work_id, 'owner-stopped', [state.phase]);
};
/** What the hold of an unexpected failure tells the Operator to do, by whether it proved that no worker started. */
const holdNextStep = (provenNonStart: boolean) =>
  provenNonStart
    ? 'No worker was launched; the reservation was released without consumption. The Slot stays occupied until the cessation of the boot ' +
      'is confirmed, by this stop or by a controller restart. Never retried automatically.'
    : 'Execution outcome is uncertain at this phase; never retried automatically. Operator recovery (ticket 26).';
/** What settling a hold at once needs: the held Execution and the ordinary reconciliation of its stop. */
type HoldSettlement = Pick<PhasePorts, 'session' | 'work' | 'execution' | 'reconcile'>;
/**
 * The ordinary reconciliation of a hold whose cessation a path proved, under `trigger` and `cessation`: the Slot returns and the Work blocks
 * with the hold's code. A record that is no longer this held Execution is left to the next controller boot.
 */
async function settleConfirmedHold(
  ports: HoldSettlement,
  trigger: Parameters<typeof reconcileExecution>[2],
  cessation: Parameters<typeof reconcileExecution>[3],
) {
  const shown = await readWork(ports.session, ports.work.work_id);
  if (shown?.execution?.executionId !== ports.execution.executionId || shown.execution.state !== 'held') return;
  await ports.reconcile(shown, trigger, cessation).catch(() => {
    /* the hold stands; the next controller boot reconciles it */
  });
}
/**
 * The boot of a failure that proved no worker started is stopped right after it; confirmed cessation lets the ordinary reconciliation settle
 * the hold at once. An unconfirmed cessation keeps the hold for the next boot.
 */
async function settleHeldBoot(state: ExecutionState, ports: PhasePorts, code: string) {
  if (!state.boot) return;
  const stop = await ports.bootClock.stop(ports.stopReasonOf(`${code}: no worker was launched`));
  if (!stop?.cessationConfirmed) return;
  await settleConfirmedHold(ports, 'unexpected-failure', {
    result: 'confirmed',
    basis: `unexpected-failure:${code}`.slice(0, 160),
    environment: state.environment ?? null,
    boot: state.boot,
  });
}
/** An unexpected error: held under the code of the phase it happened in, never retried automatically. */
const holdFailure: PhaseEnding = async (state, ports, event) => {
  if (event.kind !== 'failed') return;
  const code = phaseCode(state.phase, event.code);
  await ports.hold(code, holdNextStep(event.provenNonStart), event.provenNonStart, maskedFailureDetail(event.message)).catch(() => {
    // The hold withdraws the credentials even when its commit fails; the next controller boot reconciles an Execution whose
    // end was not recorded.
  });
  if (event.provenNonStart) await settleHeldBoot(state, ports, code);
};
/** The observation of an end the preparation named, else `otherwise`. */
const observeEnd = (ports: PhasePorts, event: PhaseEvent, otherwise: string | null) => {
  const observed = 'observed' in event ? event.observed : undefined;
  if (observed) ports.observe(ports.work.work_id, observed.outcome, observed.reasons);
  else if (otherwise) ports.observe(ports.work.work_id, otherwise);
};
/** The other actions of the phase machine and their handlers: with the endings, every action has exactly one, checked by the compiler. */
const phaseHandlers: Record<Exclude<PhaseAction, EndingAction>, PhaseHandler> = {
  'start-boot': startBoot,
  'revalidate-activation': revalidateActivation,
  'issue-credential': issueCredential,
  'launch-new-session': launchNewSession,
  'launch-preserved-session': launchPreservedSession,
  'confirm-start': confirmStartReceipt,
  'review-handoffs': reviewHandoffs,
  'await-completion': awaitCompletion,
  'swap-boot': swapBoot,
  'publish-in-boot': publishVerified,
  'end-execution': endExecution,
};
/** The terminal actions of the phase machine: each ends the Execution. */
const phaseEndings = {
  'end-stale': async (_state, ports, event) => observeEnd(ports, event, 'stale'),
  'end-refused': endRefused,
  'end-blocked': endBlocked,
  'end-withdrawn': endWithdrawn,
  'end-held': endHeld,
  'end-settled': async (_state, ports, event) => {
    ports.releaseActivation();
    observeEnd(ports, event, null);
  },
  'stop-boot': stopBoot,
  'administrative-stop': stopAdministratively,
  'stop-before-activation': stopBeforeActivation,
  'end-cancelled': endCancelled,
  'end-delivered': endDelivered,
  'end-environment-ended': endEnvironmentEnded,
  'end-by-timeout': endByTimeout,
  hold: holdFailure,
} satisfies Partial<Record<PhaseAction, PhaseEnding>>;
type EndingAction = keyof typeof phaseEndings;
const endsExecution = (action: PhaseAction): action is EndingAction => action in phaseEndings;

/** The conductor's effects over the dispatcher's dependencies, and how it opens each Execution. */
function conductorOf(deps: ConductorDependencies) {
  const { session, ports, clock, ownerStop, observe, appIdentity, discover, observeDiscovery, configuredScope } = deps;
  /** The gate's own read of `origin`: a read that did not conclude is the Work branch tip `unknown`, with GitHub's cause and window. */
  async function readGateOrigin(
    access: AccessDependencies,
    work: WorkRecord,
    branch: string,
    read: { compareFrom: string | undefined; activity: boolean },
  ): Promise<GateOriginRead> {
    const result = await readOrigin(access)(work, branch, read.compareFrom, work.repository.base, { activity: read.activity }).catch(() => null);
    if (result?.kind === 'observed') return { origin: result.branch, comparison: result.comparison, activity: result.activity };
    const origin: OriginObservation = result ? { state: 'unknown', code: result.code, ...causeOf(result) } : { state: 'unknown', code: 'ORIGIN_NOT_READ' };
    return { origin, comparison: null, activity: undefined };
  }
  /**
   * The merge and automatic checkpoint commits of the Work's own range on origin: GitHub's comparison of the base tip Control reads with
   * `commit`, the Work branch tip the gate accepted. A read that does not conclude is unknown.
   */
  async function readOwnRange(access: AccessDependencies, work: WorkRecord, branch: string, base: string, commit: string): Promise<OwnRange> {
    const tips = await readOrigin(access)(work, branch, undefined, base).catch(() => null);
    if (tips?.kind !== 'observed') {
      const code = tips?.code ?? 'ORIGIN_NOT_READ';
      return { merges: { state: 'unknown', code }, checkpoints: { state: 'unknown', code } };
    }
    const compared = await readOrigin(access)(work, branch, tips.base, base).catch(() => null);
    return ownRangeOf(compared?.kind === 'observed' ? compared.comparison : null, tips.base, commit);
  }
  /** v2 ticket 12 (V2-16/V2-17): the loss of the environment of `execution`, recorded from Control's own reads of `origin` (`loss.ts`). */
  async function recordLossOf(
    access: AccessDependencies,
    work: WorkRecord,
    execution: ExecutionView,
    at: { environment: string | null; boot: string },
    observed: { reason: string | null; terminatedAt: string | null },
    executionMs: number | null,
    cause?: LossRecord['cause'],
  ) {
    const recorded = await recordLossFrom({ session, access }, work, execution, at, observed, executionMs, cause);
    if (recorded.outcome === 'recorded') observe(work.work_id, 'loss-recorded', [at.boot, recorded.marker]);
    return recorded.outcome;
  }
  const readOrigin =
    (access: AccessDependencies) =>
    (work: WorkRecord, branch: string, compareFrom?: string, base = work.repository.base, options: { activity?: boolean } = {}) =>
      readOriginOf(access, work, branch, compareFrom, base, options.activity);

  /**
   * A Work whose Base was delivered while its commits stood only on its branch continues that branch onto the trunk: reviewed against the
   * Base's merge commit, where its own commits are replayed. `before`: its earlier Executions, oldest first;
   * `baseCommit`: the merge commit of the move, else `otherwise` (the base the checkout is built on without a move).
   */
  const trunkMoveOf = async (
    work: WorkRecord,
    execution: ExecutionView,
    before: readonly ExecutionView[],
    continuity: { outcome: string; startCommit?: string | null },
    otherwise: string,
  ) => {
    const move = trunkMove({
      executions: before,
      base: execution.request.base,
      repository: work.repository,
      bases: await deps.readWorks(),
      continued: continuity.outcome !== 'restarted' && Boolean(continuity.startCommit),
    });
    return { move, baseCommit: move?.onto ?? otherwise };
  };
  /** The history entry of a move onto the trunk, when the Execution makes one. */
  const noteTrunkMove = (work: WorkRecord, executionId: string, move: TrunkMove | null) => {
    if (move)
      work.history.push({
        at: new Date().toISOString(),
        event: 'trunk-move',
        origin: 'controller-dispatch',
        executionId,
        detail: `${move.baseWork}:${move.upstream}->${move.onto}`,
      });
  };
  /**
   * The remedy the Operator accepted with a retry, applied by THIS preparation in its own commit: the divergent copies the relevant
   * environment replaced are on the history, and the Work stops waiting for the remedy.
   */
  const applyStartRemedy = (
    work: WorkRecord,
    executionId: string,
    remedy: WorkRecord['startRemedy'] | null,
    seeds: readonly { name: string; replaced?: string }[],
  ) => {
    if (!remedy || work.startRemedy?.request_id !== remedy.request_id) return;
    const replaced = seeds.filter(seed => seed.replaced).map(seed => `${seed.name}->${seed.replaced}`);
    work.history.push({
      at: new Date().toISOString(),
      event: 'start-remedy-applied',
      origin: 'controller-recovery',
      executionId,
      detail: `${remedy.request_id}:${remedy.remedy}:${replaced.length ? replaced.join(',') : 'no divergent copy found'}`.slice(0, 512),
    });
    work.startRemedy = null;
  };
  /**
   * Reads what a dropped tool channel left unconfirmed on a boot and records it durably (idempotent). `unread`: the code of a read or a record that FAILED: visible on the Work's history, and
   * never the same as an empty report.
   */
  async function readChannelReport(
    work_id: string,
    executionId: string,
    environment: EnvironmentRef,
    boot: BootRef,
    /** The adapter the boot ran on. */ adapter: string | undefined,
  ): Promise<{ report: ChannelReport | null; unread: string | null }> {
    const read = await channelReportOf(recordedSandbox(ports, { adapter }), environment, boot);
    const { report } = read;
    let { unread } = read;
    if (report) {
      const recorded = await recordChannelReport(session, work_id, executionId, boot, report).catch(() => 'failed' as const);
      if (recorded === 'failed' || recorded === 'stale') unread = 'CHANNEL_REPORT_NOT_RECORDED';
    }
    if (unread) {
      observe(work_id, 'channel-report-unread', [boot, unread]);
      await recordChannelReportUnread(session, work_id, executionId, boot, unread).catch(() =>
        observe(work_id, 'channel-report-unread-not-recorded', [boot, unread!]),
      );
    }
    return { report, unread };
  }
  const { activationPlan } = createActivationPlan({ session, ports, readChannelReport, configuredScope, observe });
  /**
   * The declaration an Execution prepares its guest from, read again before every preparation at the base its checkout is built on
   * (`environmentCommit`; null: the tip of the Execution's base branch, a Stacked Work's Base branch included) and recorded on the Work, so that the declaration and the checkout never differ. A legacy Work keeps its generic
   * guest (null). A declaration that is unread, missing or invalid releases the Execution before its start: the one pinned before is never
   * used instead, and the impediment recorded with it keeps the Work from starting until polling reads a valid one: `unpinned` names why.
   */
  async function executionEnvironment(
    work: WorkRecord,
    configured: ConfiguredRepository,
    base: string,
  ): Promise<PinnedEnvironment | null | { unpinned: string[] }> {
    if (!work.environment) return null;
    const commit = environmentCommit(work);
    const pinned = work.environment.state === 'pinned' ? work.environment.pin : null;
    // A Recovery or resumption that continues the base its pinned declaration was read at has nothing new to read.
    if (pinned?.commit === commit) return pinned;
    const observation = await readEnvironmentAt(deps.access.repository, configured, commit, base);
    const recorded = observation.kind === 'unavailable' ? null : await recordEnvironment(session, work.work_id, observation, 'controller-dispatch');
    if (recorded?.environment?.state === 'pinned') return recorded.environment.pin;
    return { unpinned: [observation.kind === 'unavailable' ? observation.code : 'ENVIRONMENT_NOT_PINNED'] };
  }

  /**
   * The Base this Stacked Work starts over, whether it is merged on GitHub (any method): Delivered in Control's record, else its own pull
   * request read now. Null when that is not known: no Base on record, or a read that did not conclude.
   */
  async function baseMerged(access: AccessDependencies, work: WorkRecord): Promise<{ merged: boolean; label: string } | null> {
    const id = stackedBase(work);
    const base = (await deps.readWorks()).find(item => item.work_id === id);
    if (!base) return null;
    const merged = base.result === 'delivered' ? true : await ownMerged(access, base);
    return merged === null ? null : { merged, label: work.stack?.ticket ?? work.dependencies?.latest?.stackedOn?.label ?? base.ticket.url };
  }
  /** Whether the Work's own pull request is merged on GitHub, by a read now; null when it does not conclude. */
  async function ownMerged(access: AccessDependencies, work: WorkRecord): Promise<boolean | null> {
    const target = ownMergeTarget(work, access.repositories);
    const read = target ? await readOwnMergeOf(access.repository, target) : null;
    return read?.kind === 'observed' ? read.pullRequest.merged : null;
  }
  /** The Base of this Stacked Work whose branch `branch` (not the trunk) is gone from `origin`, when that Base is known and not merged. */
  async function unmergedBaseOf(access: AccessDependencies, work: WorkRecord, branch: string): Promise<string | null> {
    if (branch === work.repository.base) return null;
    const merge = await baseMerged(access, work);
    return merge && !merge.merged ? merge.label : null;
  }
  /**
   * A read of `origin` that did not observe the start: a refusal before the start, a block when the Base's branch is gone and the Base not
   * merged. A merged Base, or one not known, is a refusal: the Base's delivery moves the Work onto the trunk.
   */
  async function originUnread(access: AccessDependencies, work: WorkRecord, branch: string, code: string): Promise<PhaseEvent> {
    const base = code === 'ORIGIN_BASE_ABSENT' ? await unmergedBaseOf(access, work, branch) : null;
    return base ? { kind: 'blocked', origin: { cause: 'base-absent', branch, base } } : { kind: 'refused', reasons: [code] };
  }

  /** Opens the Execution `execution` of `work`: its state, its handle and its steps, nothing run yet. */
  function execute(work: WorkRecord, execution: ExecutionView, pass: string) {
    const { executionId } = execution;
    // The composition this Execution fixed at its dispatch: a later application never reaches it.
    const fixation = () => deps.portsFor(execution);
    // The repository access of the definition it fixed: its scope, its installation and its credentials are the ones of the dispatch.
    const access = () => deps.accessFor(execution);
    // Every Sandbox operation of this Execution goes to the adapter it was admitted on.
    const ports = onAdapter(fixation(), execution.adapter);
    const configured = access().repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase())!;
    // The review round of this Execution runs the Reviewer profiles and the access it fixed, never the ones applied later.
    const reviewRound = createReviewRound({
      session,
      access: access(),
      ports: fixation(),
      readWorks: () => deps.readWorks(),
      clock,
      ownerStop,
      observe,
    });
    const earlier = earlierExecutions(work, executionId);
    const state: ExecutionState = {
      phase: 'prepare',
      from: 'prepare',
      environment: undefined,
      boot: undefined,
      lifecycle: undefined,
      activated: false,
      startRequested: false,
      interruption: 'timeout',
      environmentWatch: new AbortController(),
      environmentEnd: null,
      following: true,
      startMono: null,
      timer: undefined,
      reviewTask: undefined,
      endCode: null,
      gateLoss: null,
      channelLost: null,
      unpublished: null,
      checkpointSaved: null,
      prepared: null,
      pack: undefined,
      artifacts: undefined,
      revalidated: null,
      grant: null,
      builder: null,
      sessionRefused: false,
      firstRound: firstRoundAfter(earlier),
      mcpCalls: undefined,
      overage: undefined,
      yielded: null,
      completed: null,
      returned: { session: null },
    };
    // A Question recorded by THIS Execution whose activation then failed or became uncertain: explicit impediment, never a silent wait.
    const questionUncertain = async () => {
      for (const id of (await readWork(session, work.work_id))?.questions ?? []) {
        const question = await readQuestion(session, id);
        if (question?.executionId !== executionId || question.workId !== work.work_id) continue;
        await recordContentLost(
          session,
          work.work_id,
          executionId,
          id,
          'QUESTION_RECORDED_EXECUTION_UNCERTAIN',
          'the activation then ended with a failure or uncertain outcome (the Question stays recorded and publishable)',
          id,
        );
      }
    };
    /** Refusals the Host raises BEFORE any launch request: they prove no worker ran. Anything else at the activation phase may have. */
    const provenNonStartOf = (error: unknown) =>
      !state.activated &&
      (state.phase !== 'activate' ||
        (error instanceof Error &&
          [
            'WORKER_LAUNCH_INVALID',
            'STALE_TOOL_CONTEXT',
            'WORKER_EXECUTION_NOT_ENABLED',
            'WORKER_PROFILE_NOT_CONFIGURED',
            'WORKER_POLICY_ROLE_DENIED',
          ].includes(error.message)));
    /** The durable hold of the Execution, and its event: the withdrawal of its credentials is the caller's. */
    const recordHold = async (code: string, nextStep: string, provenNonStart: boolean, detail?: string, quota?: HarnessWait) => {
      await holdExecution(session, work.work_id, executionId, code, nextStep, provenNonStart, detail, quota);
      observe(work.work_id, 'held', [code]);
    };
    // A held Execution is not authorized to advance: its credentials are withdrawn and known grants revocation is attempted, even if the
    // hold commit itself fails.
    const hold = async (code: string, nextStep: string, provenNonStart = false, detail?: string, quota?: HarnessWait) => {
      try {
        await recordHold(code, nextStep, provenNonStart, detail, quota);
      } finally {
        await state.lifecycle?.withdraw('held', { notifyWorker: true });
      }
    };
    /**
     * The hold of a review round, whose boot Control ends right after it (`settleReviewerStop`). Its withdrawal is the settle's, right
     * after the Factory's ONE check of the workspace: that check runs while the Builder's grant is still in force, so the work that is not
     * on `origin` is published by its checkpoint instead of being lost, and no reviewer ever receives that grant.
     */
    const holdInReview = (code: string, nextStep: string, quota?: HarnessWait) => recordHold(code, nextStep, false, undefined, quota);
    /** The ordinary reconciliation of this Execution's hold, on the port the conductor and its phase actions share. */
    const reconcile: PhasePorts['reconcile'] = (shown, trigger, cessation) =>
      reconcileExecution({ session, ports: fixation(), controllerRunId: deps.controllerRunId ?? 'unknown', inventory: 'empty' }, shown, trigger, cessation);
    /**
     * Ticket 50: a boot/preparation the Sandbox REFUSED (a returned definitive refusal: nothing of it still runs) is settled at once by the
     * ordinary reconciliation with that confirmed cessation — Slot freed, proven non-start — instead of waiting for a controller restart: a
     * capacity refusal returns to the queue behind its wait, any other one blocks with the explicit operator retry. Indeterminate results keep
     * the hold (host evidence at the next boot).
     */
    const refused = async (phaseOf: 'prepare' | 'start', result: SandboxRefusal) => {
      const code = phaseCode(phaseOf, result.code);
      await hold(code, sandboxRefusalNextStep(phaseOf, code), true, result.detail);
      if (!refusedWithoutActivity({ phase: phaseOf, status: result.status, code: result.code })) return;
      await settleConfirmedHold({ session, work, execution, reconcile }, 'start-refused', {
        result: 'confirmed',
        basis: `${phaseOf}-refused:${result.code}`.slice(0, 160),
        environment: phaseOf === 'start' ? (state.environment ?? null) : null,
        boot: (result.boot ?? null) as BootRef | null,
      });
    };
    // Activity scope of THIS Execution: the timeout interrupts it (Builder and reviewers) without stopping the owner.
    const interrupt = new AbortController();
    const activitySignal = AbortSignal.any([ownerStop.signal, interrupt.signal]);
    const interrupted = () => interrupt.signal.aborted;
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      ownerStop.until(
        new Promise<T>((resolve, reject) => {
          const abort = () => reject(new Error('EXECUTION_TIMEOUT'));
          interrupt.signal.addEventListener('abort', abort, { once: true });
          promise.then(
            value => {
              interrupt.signal.removeEventListener('abort', abort);
              resolve(value);
            },
            error => {
              interrupt.signal.removeEventListener('abort', abort);
              reject(error);
            },
          );
          // Already interrupted: the promise is still followed above, so its own end never becomes an unhandled rejection.
          if (interrupt.signal.aborted) abort();
        }),
      );
    const elapsed = () => (state.startMono === null ? null : Math.max(0, clock.monotonic() - state.startMono));
    const handle: Omit<ExecutionHandle, 'done'> = {
      executionId,
      interrupt(reason) {
        if (!state.following) return 'not-running';
        if (!interrupt.signal.aborted) state.interruption = reason;
        interrupt.abort();
        return 'interrupted';
      },
      async withdraw(reason) {
        if (!state.following || !state.lifecycle) return 'not-active';
        await state.lifecycle.withdraw(reason, { notifyWorker: true });
        return 'withdrawn';
      },
      elapsed: () => (state.following ? elapsed() : null),
    };
    const activity = async (event: string) => {
      const ms = elapsed();
      if (ms !== null)
        await recordActivity(session, work.work_id, executionId, event, ms).catch(() => {
          // The last activity is informative: the timeout clock reads the elapsed time, not this record.
        });
    };
    const timerStop = new AbortController();
    // Timer independent of logs/activity: on the configured limit it records the timeout durably, then interrupts the activity.
    const armTimeout = (timeoutSeconds: number | null) => {
      if (timeoutSeconds === null) return; // no timeout: no implicit cut of any length
      state.timer = (async () => {
        const signal = AbortSignal.any([timerStop.signal, ownerStop.signal]);
        while (!signal.aborted) {
          const ms = elapsed()!;
          if (timeoutReached(timeoutSeconds, ms)) {
            await recordTimeout(session, work.work_id, executionId, ms).catch(() => {
              // The interruption follows anyway, and the end by timeout records the timeout with its code.
            });
            interrupt.abort();
            return;
          }
          await clock.sleep(timeoutSeconds * 1000 - ms, signal);
        }
      })();
    };
    // Clean administrative stop after confirmed cessation (one end commit with the measured duration, then the Slot release commit). Before a
    // confirmed start, the receipt facet decides whether it started (consumed once) or not (reservation released): never by guess.
    // A FORCED termination (grace period expired) is not a clean stop: it keeps the failure treatment (one operational recovery).
    const administrativeStop = async (current: WorkRecord, id: string, env: EnvironmentRef, ownBoot: BootRef, forced: boolean): Promise<boolean> => {
      const shown = await readWork(session, current.work_id);
      if (shown?.execution?.executionId !== id) return false;
      if (shown.execution.state === 'started') {
        const left = await leftSessionOf(ports, current.work_id, ownBoot, shown.execution);
        const ended = forced
          ? await recordEnd(session, current.work_id, id, 'failure', 'ADMINISTRATIVE_STOP_FORCED', null, elapsed(), left)
          : await recordEnd(session, current.work_id, id, 'stopped', 'ADMINISTRATIVE_STOP', null, elapsed(), left);
        if (ended.kind !== 'advanced') return false;
        if (forced) {
          await releaseAfterCessation(session, current.work_id, id, 'confirmed');
          return false;
        }
        return (await releaseAfterCessation(session, current.work_id, id, 'confirmed')) === 'released';
      }
      if (forced) return false; // held below; the next boot reconciles it with the failure treatment
      const { decision } = await reconcileExecution(
        { session, ports: fixation(), controllerRunId: deps.controllerRunId ?? 'unknown', inventory: 'empty' },
        shown,
        'administrative-stop',
        { result: 'confirmed', basis: 'sandbox-stop', environment: env, boot: ownBoot },
      );
      return decision !== 'stale' && decision !== 'kept' && decision !== 'blocked';
    };
    // v2 ticket 13 (V2-05 item 3, V2-19): this Execution starts the SUBSTITUTE session of a loss: the gate precedes the end of its activation.
    const substitute = Boolean(execution.interruption && (work.losses ?? []).some(loss => loss.executionId === execution.interruption!.previousExecutionId));
    /**
     * The preservation gate of this Execution (`preservation-gate.ts`), over the guest's workspace as the sandbox's fixed program observes
     * it and Control's own reads of `origin`. Its waits are this Execution's: an interruption ends them.
     */
    const preservation = preservationGate({
      branch: execution.request.branch,
      base: execution.request.base,
      remote: publicationRemote(work.repository.repository),
      publication: Boolean(execution.request.publication),
      // With `workflows: false`, a commit to send that changes `.github/workflows/` is refused (GitHub would refuse its push).
      workflows: configured.workflows,
      effects: {
        observe: () =>
          observePreservation(deps.ports, deps.access.repositories, work, {
            environment: state.environment!,
            boot: state.boot!,
            branch: execution.request.branch,
            adapter: execution.adapter,
            ...(configured.workflows ? {} : { workflowsBase: state.prepared?.checkout.baseCommit ?? execution.request.baseCommit ?? undefined }),
          }),
        readOrigin: read => readGateOrigin(access(), work, execution.request.branch, read),
        compare: (from, base) =>
          readOrigin(access())(work, execution.request.branch, from, base).then(
            read => (read.kind === 'observed' ? read.comparison : null),
            () => null,
          ),
        tipFacts: async () => {
          const current = await readWork(session, work.work_id);
          return { human: humanTips(current?.publication), preserved: current ? preservedHeads(current) : [], app: await appIdentity() };
        },
        // The methods of the Work's latest checks evaluation: the Factory's last read of them, unknown before its pull request is read.
        mergeMethods: async () =>
          (await readWork(session, work.work_id))?.checks?.latest.acceptedMergeMethods ?? {
            state: 'unknown',
            code: 'MERGE_METHODS_NOT_READ',
            nextStep: 'the methods are read with the checks of the Work pull request',
          },
        ownRange: commit => readOwnRange(access(), work, execution.request.branch, execution.request.base, commit),
        verifiedHeads: async () => verifiedHeads((await readWork(session, work.work_id))?.publication),
        handoffRefused: async () => {
          const shown = (await readWork(session, work.work_id))?.execution;
          return shown?.executionId === executionId && (shown.review?.rounds ?? []).some(round => round.kind === 'refusal');
        },
        recordCheck: check => recordGateCheck(session, work.work_id, executionId, { ...check, boot: state.boot!, branch: execution.request.branch }),
        recordCorrection: correction => recordGateCorrection(session, work.work_id, executionId, correction),
        grant: () => state.lifecycle?.current ?? null,
        pullRequest: async () => {
          const fresh = await readWork(session, work.work_id);
          return Boolean(fresh?.pullRequest || fresh?.publication?.pullRequest || fresh?.execution?.inBootPublication);
        },
        checkpoint: ({ lease, published, grant }) =>
          ports.sandbox
            .checkpoint({
              environment: state.environment!,
              boot: state.boot!,
              repository: work.repository.repository,
              branch: execution.request.branch,
              lease,
              published,
              credential: grant.delivery,
            })
            .catch(() => ({ status: 'unavailable' as const, code: 'CHECKPOINT_FAILED' })),
        recordCheckpoint: outcome => recordGateCheckpoint(session, work.work_id, executionId, outcome),
        correct: request => correctPreservation(request),
        sleep: ms => clock.sleep(ms, activitySignal),
        wait,
        checkStop: ownerStop.check,
        id: randomUUID,
        activity,
        observed: (event, detail) => observe(work.work_id, event, detail),
      },
    });
    /**
     * No Builder session is left to be asked to correct a refusal: Control is about to end the boot itself. Work that nobody committed
     * is not lost for that, with the environment still alive: the gate's single check saves it by the Factory's checkpoint. What it
     * cannot save is the loss this boot ends with.
     */
    const checkBeforeStop = async (why: string) => {
      if (!state.environment || !state.boot || !state.activated || state.unpublished || state.gateLoss || bootClock.ceased) return;
      const checked = await preservation.checkOnce('boot-end', bootClock.startCommit ?? undefined);
      if (checked.outcome === 'stale') return;
      if (checked.outcome === 'nothing-unpublished') {
        observe(work.work_id, 'boot-end-nothing-unpublished', [bootClock.startCommit!]);
        await recordBootEndCheck(session, work.work_id, executionId, { boot: state.boot, outcome: 'nothing-unpublished', reason: null }).catch(
          () => 'stale' as const,
        );
        return;
      }
      const { refusal, saved } = checked;
      if (saved) state.checkpointSaved = saved;
      if (refusal) state.unpublished = { reason: unpublishedLossReason({ why, refusal }), refusal };
      await recordBootEndCheck(session, work.work_id, executionId, bootEndCheckOf(state.boot, refusal, state.unpublished?.reason ?? null)).catch(
        () => 'stale' as const,
      );
    };
    /**
     * A handoff that arrives once the working Builder was asked to yield opens no round, since the boot may end before the round
     * does. Nothing is recorded, so the number stays free: the Builder resumes only to yield and hands off again in the new boot. The
     * Host's closing capture still opens its round.
     */
    const deferRound = async (builder: Handle, event: HandoffEvent) => {
      const delivered = await wait(
        ports.workers.deliver(builder.worker, { kind: 'review-results', round: event.round, prompt: deferredRoundPrompt(event.round) }),
      );
      observe(work.work_id, 'review-round-deferred', [String(event.round), delivered.status === 'failure' ? delivered.code : delivered.status]);
      return true;
    };
    /** What the Factory's check found in the workspace of this boot, said in the loss of a tool channel that could not be recovered. */
    const workspaceNote = () => channelWorkspaceNote({ saved: state.checkpointSaved, refusal: state.unpublished?.refusal ?? null });
    /** The reason the sandbox is given for the stop: `loss` when the boot ends with work that is not on `origin` (its own record of the boot then agrees with Control's, and its loss marker holder stays armed). */
    const stopReasonOf = (ordinary: string) => (state.unpublished || state.channelLost ? 'loss' : ordinary);
    /** After the end of the Execution was recorded and its boot stopped: the declared loss on the Work, and the boot in the ledger (V2-14). */
    const settleUnpublished = async (stop: { cessationConfirmed: boolean } | undefined) => {
      const lost = state.unpublished;
      if (lost && state.boot)
        await recordLossOf(
          access(),
          work,
          execution,
          { environment: state.environment ?? null, boot: state.boot },
          { reason: lost.reason, terminatedAt: null },
          elapsed(),
          'ended-unpublished',
        ).catch(() => {
          // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
          // detail, and the Slot is released either way.
        });
      if (stop?.cessationConfirmed) {
        if (lost) await bootClock.noteEnd('loss', { refusal: lost.refusal });
        else await bootClock.noteEnd('end');
      }
    };
    /**
     * The live basis evaluated for its publication in this boot, unless the Base the Execution started over was delivered meanwhile — its
     * merge commit read or not: then nothing is published over that Base's branch, and after the boot the Work is rebased onto the trunk,
     * waiting for the commit first when GitHub did not give it.
     */
    const liveBasis = async () => {
      const listing = await deps.readWorks();
      const unread = deliveredBaseUnreadOf(execution.request.base, work.repository, listing);
      if (unread) {
        observe(work.work_id, 'publication-base-merge-unread', [unread.branch]);
        return 'stale' as const;
      }
      if (!deliveredBaseOf(execution.request.base, work.repository, listing)) return evaluateLivePublication(session, work.work_id, executionId);
      observe(work.work_id, 'publication-base-delivered', [execution.request.base]);
      return 'stale' as const;
    };
    /**
     * The discovery read of the live basis, recorded by the Discovery operation of the Publication context: the publication of the boot when
     * it asked for one (nothing is queued for a live basis), null when nothing is published. An undecided read of a live basis is blocked by
     * the operation itself: never queued for after the stop.
     */
    const recordedLivePublication = async (fresh: WorkRecord): Promise<PublicationView | null> => {
      const target = discoveryWork(fresh);
      if (!target) return null;
      const outcome = await discover(target, { trigger: 'verified', attempted: false, live: true, listing: await deps.readWorks() });
      observe(work.work_id, outcome.kind === 'stale' ? 'publication-stale' : `publication-${outcome.decision.outcome}`, outcome.decision.reasons);
      if (outcome.kind !== 'recorded') return null;
      const recorded = outcome.publication;
      return recorded.state === 'requested' && recorded.verified && recorded.expectedRemote ? recorded : null;
    };

    /**
     * The publish-only Builder activation of this boot, launched and awaited: how its end is recorded, and the session that published.
     * Null: it succeeded without a session to continue (the Description gate then opens a fresh one). Undefined: anything else, which
     * nothing gates.
     */
    const runPublication = async (input: {
      invocationId: string;
      prompt: BuilderPrompt;
      grant: NonNullable<NonNullable<typeof state.lifecycle>['current']>;
      publication: PublicationTarget;
    }): Promise<SessionRef | null | undefined> => {
      let publisher: Handle;
      try {
        publisher = await activateBuilder({
          kind: 'bootPublication',
          invocationId: input.invocationId,
          environment: state.environment!,
          boot: state.boot!,
          prompt: input.prompt,
          continuation: null,
          credential: input.grant.delivery,
          publication: input.publication,
        });
      } catch (error) {
        if (interrupted() || ownerStop.signal.aborted) throw error;
        await settleLivePublication(session, work.work_id, executionId, { status: 'not-started', code: codeOf(error, 'PUBLICATION_ACTIVATION_FAILED') });
        return undefined;
      }
      // Renewals of the grant now reach the publishing Builder.
      await state.lifecycle!.attach(publisher.worker);
      try {
        await wait(publisher.started);
        await activity('publication-activation-started');
        const result = await wait(state.lifecycle!.renewWhile(publisher.completed));
        await settleLivePublication(session, work.work_id, executionId, {
          status: result.status === 'success' ? 'completed' : 'failure',
          code: result.status === 'failure' ? result.code : result.status === 'question' ? 'PUBLICATION_ACTIVATION_ASKED' : null,
        });
        observe(work.work_id, 'in-boot-publication-ended', [result.status]);
        return result.status === 'success' ? (result.session ?? null) : undefined;
      } finally {
        publisher.close();
      }
    };
    /**
     * The publication of a LIVE basis in the boot that verified it (Operator decision 1A). Evaluate the basis, discover the own publication
     * with Control's read of `origin`, and when nothing is published request it from a publish-only Builder activation of THIS Execution
     * (own invocation, the one leased push, `gh` for the draft pull request). Its effects are never assumed: the ordinary discovery after
     * cessation links the pull request only at exactly the verified head. When that activation succeeded, the Description gate reads the
     * description of the own pull request and returns a refusal to it while its Builder can still correct it.
     */
    const publishInBoot = async (checkoutPath: string) => {
      const evaluated = await liveBasis();
      if (evaluated === 'stale' || evaluated.state !== 'awaiting-discovery' || !evaluated.verified) {
        observe(work.work_id, 'publication-evaluated', evaluated === 'stale' ? ['STALE'] : evaluated.reasons);
        return;
      }
      const fresh = await readWork(session, work.work_id);
      if (!fresh?.publication?.verified || !state.environment || !state.boot) return;
      const recorded = await recordedLivePublication(fresh);
      if (!recorded?.verified || !recorded.expectedRemote) return;
      const facts = {
        reason: 'SAME_BOOT_PUBLICATION',
        executionId,
        previousExecutionId: executionId,
        skillDirectory: executionSkillDirectory(execution),
        repository: work.repository.repository,
        base: recorded.base,
        branch: recorded.branch,
        head: recorded.verified.head,
        marker: recorded.marker,
        ticket: work.ticket,
        workId: work.work_id,
        checkout: checkoutPath,
        expectedRemote: recorded.expectedRemote,
        pullRequest: recorded.update ?? null,
        remote: publicationRemote(work.repository.repository),
        verified: { reviewedRound: recorded.verified.reviewedRound, gates: recorded.verified.gates, requiredChecks: recorded.verified.requiredChecks },
        findings: publicationFindings(fresh, recorded.verified.executionId),
        notes: publicationReviewerNotes(fresh, recorded.verified.executionId),
        visualEvidence: visualEvidenceOf(configured),
        repair: publicationRepair({ ...fresh, publication: recorded }, recorded.verified.executionId),
        workflowPatch: pendingWorkflowPatch(fresh.publication.workflowPatch),
      };
      const prompt: BuilderPrompt = push => publicationPrompt({ ...facts, push });
      const grant = state.lifecycle?.current;
      if (!grant) {
        await blockLivePublication(session, work.work_id, executionId, ['CREDENTIALS_WITHDRAWN']);
        return;
      }
      ownerStop.check();
      const invocationId = randomUUID();
      const request = await beginLivePublication(session, work.work_id, executionId, invocationId);
      if (request === 'stale') return;
      await publishGated(checkoutPath, { invocationId, prompt, grant, publication: request });
    };
    /**
     * The publication activation, then the Description gate of what it published; the session it left, as the corrections of the gate left
     * it, is recorded for the usage of the Work, as the end records the working session.
     */
    const publishGated = async (
      checkoutPath: string,
      input: Parameters<typeof runPublication>[0] & { publication: PublicationTarget & { marker: string; base: string } },
    ) => {
      const published = await runPublication(input);
      if (published === undefined) return;
      const left = await gateDescription({ checkoutPath, publication: input.publication, session: published });
      if (left) await recordLivePublicationSession(session, work.work_id, executionId, left);
    };
    /**
     * The Builder activation a gate refusal is returned to, in THIS Execution and boot (own invocation, no handoff). It goes to the session
     * that returned control when the Host preserved it; when that session cannot be continued (none was returned, or the Host refuses the
     * continuation) a fresh session gets the same self-contained instruction.
     */
    const gateCorrection = async (input: {
      invocationId: string;
      prompt: BuilderPrompt;
      session: SessionRef | null;
      grant: NonNullable<NonNullable<typeof state.lifecycle>['current']>;
      /** The kind of correction, with what its push is made of: the push its gate allowed, or the publication it corrects. */
      activation: { kind: 'preservationCorrection'; correction: PushPolicy } | { kind: 'descriptionCorrection'; publication: PublicationTarget };
      /** How the Work sees the correction: the fresh session it opened, when it started, and the code of a failure. */
      freshEvent: string;
      startedEvent: string;
      failureCode: string;
    }): Promise<GateCorrected> => {
      const launch = (session: SessionRef | null) =>
        activateBuilder({
          ...input.activation,
          invocationId: input.invocationId,
          environment: state.environment!,
          boot: state.boot!,
          prompt: input.prompt,
          continuation: session,
          credential: input.grant.delivery,
        });
      let continuing = input.session;
      const launched = await launch(continuing)
        .catch(error => {
          if (!continuing || interrupted() || ownerStop.signal.aborted || !sessionRefusal(codeOf(error, ''))) throw error;
          observe(work.work_id, input.freshEvent, [codeOf(error, 'CONTINUATION_REFUSED')]);
          continuing = null;
          return launch(null);
        })
        .catch(error => {
          if (interrupted() || ownerStop.signal.aborted) throw error;
          return codeOf(error, input.failureCode);
        });
      if (typeof launched === 'string') return { status: 'not-started', code: launched, session: input.session };
      await state.lifecycle!.attach(launched.worker);
      try {
        await wait(launched.started);
        await activity(input.startedEvent);
        const result = await wait(state.lifecycle!.renewWhile(launched.completed));
        return {
          status: result.status === 'success' ? 'completed' : result.status === 'boot-swap' ? 'failure' : result.status,
          code: result.status === 'failure' ? result.code : null,
          session: correctedSession(continuing, input.session, result),
          // A fresh session is not the one the Execution records otherwise: it is recorded with the correction, for the usage of the Work.
          ...(continuing ? {} : { fresh: { session: result.session ?? null } }),
        };
      } finally {
        launched.close();
      }
    };
    /** A refusal of the preservation gate, returned to the working session with the push its gate allowed. */
    const correctPreservation = ({
      pushPolicy,
      ...request
    }: GateCorrection<NonNullable<NonNullable<typeof state.lifecycle>['current']>>): Promise<GateCorrected> =>
      gateCorrection({
        ...request,
        activation: { kind: 'preservationCorrection', correction: pushPolicy },
        freshEvent: 'preservation-correction-fresh-session',
        startedEvent: 'preservation-correction-started',
        failureCode: 'PRESERVATION_ACTIVATION_FAILED',
      });
    /** A refusal of the Description gate, returned with the push of the publication it corrects. */
    const correctDescription = (
      request: DescriptionCorrection<NonNullable<NonNullable<typeof state.lifecycle>['current']>>,
      publication: PublicationTarget,
    ): Promise<DescriptionCorrected> =>
      gateCorrection({
        ...request,
        prompt: fixedPrompt(request.prompt),
        activation: { kind: 'descriptionCorrection', publication },
        freshEvent: 'description-correction-fresh-session',
        startedEvent: 'description-correction-started',
        failureCode: 'DESCRIPTION_CORRECTION_ACTIVATION_FAILED',
      });
    /**
     * The session that returned control, as a correction left it: the correction is part of that session from here on (only when it was
     * the one continued), and a session the Host could not continue is not tried again (the next refusal goes to a fresh one).
     */
    const correctedSession = (continuing: SessionRef | null, returned: SessionRef | null, result: Awaited<Handle['completed']>): SessionRef | null => {
      if (continuing && result.status !== 'failure' && result.session) return continuedBy(continuing, result.session);
      if (continuing && result.status === 'failure' && sessionRefusal(result.code)) return null;
      return returned;
    };
    /**
     * The Description gate of the publication the Builder made in this boot (`description-gate.ts`): Control reads the description of the
     * own pull request with the same discovery read the ordinary pass makes and, when it is outside the conformance rules, returns the reasons
     * to the session that published (a fresh one when it cannot be continued) until the description conforms or three refusals in a row block
     * the publication as the ordinary discovery does, Impediment and Question included. It gives back the session as its corrections left it.
     */
    const gateDescription = async (input: {
      checkoutPath: string;
      /** The publication the gate checks: its marker, its verified commit, the branch and base it targets and the remote tip its push leases. */
      publication: PublicationTarget & { marker: string; base: string };
      session: SessionRef | null;
    }): Promise<SessionRef | null> => {
      let left = input.session;
      const facts = {
        workId: work.work_id,
        repository: work.repository.repository,
        base: input.publication.base,
        branch: input.publication.branch,
        head: input.publication.head,
        marker: input.publication.marker,
        ticket: work.ticket,
        skillDirectory: executionSkillDirectory(execution),
        checkout: input.checkoutPath,
        workflowPatch: pendingWorkflowPatchOf(await readWork(session, work.work_id)),
      };
      const outcome = await descriptionGate<NonNullable<NonNullable<typeof state.lifecycle>['current']>>({
        check: () => descriptionRead(),
        recordRefusal: refusal => recordDescription(session, work.work_id, executionId, { kind: 'refused', ...refusal }),
        recordCorrection: correction => recordDescription(session, work.work_id, executionId, { kind: 'correction', ...correction }),
        recordBlocked: reasons => recordDescription(session, work.work_id, executionId, { kind: 'blocked', reasons }),
        grant: () => state.lifecycle?.current ?? null,
        correct: async request => {
          const corrected = await correctDescription(request, input.publication);
          left = corrected.session;
          return corrected;
        },
        wait,
        checkStop: ownerStop.check,
        id: randomUUID,
        activity,
      }).gate({ session: input.session, prompt: (request: DescriptionCorrectionRefusal) => descriptionCorrectionPrompt({ ...request, facts }) });
      observe(work.work_id, `publication-description-${outcome.outcome}`, 'code' in outcome ? [outcome.code] : []);
      return left;
    };
    /**
     * The Description gate of the publication THIS Execution carries out in an Execution of its own: the same loop and the same instruction as
     * the gate of the boot that verified the content, over the publication the Execution was admitted with, and with the push of that
     * publication. Its count belongs to this publication, so a later publication Execution counts from zero.
     */
    const gatePublishedDescription = async (session: SessionRef | null) => {
      await gateDescription({
        checkoutPath: state.prepared!.checkout.path,
        publication: execution.request.publication!,
        session,
      });
    };
    /** The discovery read of the own publication, reduced to what it decided about the description of the own pull request. */
    const descriptionRead = async (): Promise<DescriptionCheck> => {
      try {
        const fresh = await readWork(session, work.work_id);
        if (!fresh?.publication?.verified) return { outcome: 'undecided', code: 'PUBLICATION_VERIFIED_COMMIT_UNKNOWN' };
        const target = discoveryWork(fresh);
        if (!target) return { outcome: 'undecided', code: 'PUBLICATION_VERIFIED_COMMIT_UNKNOWN' };
        // A reading, never a recording: the gate reads the description of the own pull request, the discovery of the pass records.
        const { decision } = await observeDiscovery(target, {
          trigger: 'verified',
          attempted: publicationAttempted(fresh),
          live: true,
          listing: await deps.readWorks(),
        });
        return descriptionCheckOf(decision);
      } catch (error) {
        if (interrupted() || ownerStop.signal.aborted) throw error;
        return { outcome: 'undecided', code: 'DESCRIPTION_READ_FAILED' };
      }
    };
    /**
     * The preservation gate before this Execution returns control with its boot about to end (`preservation-gate.ts`). The same function
     * serves the planned swap and the substitute session. A `lost` gate is the caller's to end as a loss (`endAsLoss`).
     */
    const gateBeforeReturn = async (
      occasion: PreservationOccasion,
      /** Final review, should-fix 6 (V2-07): the session that returned control; a refusal is returned to IT. Updated to the session as each correction left it. */
      returned: { session: SessionRef | null } = { session: null },
    ): Promise<'accepted' | 'lost' | 'stale'> => {
      if (!state.environment || !state.boot) return 'stale';
      const gated = await preservation.gate(occasion, returned);
      // No hold for the Operator: the caller ends the boot now, as a loss.
      if (gated.outcome === 'lost') state.gateLoss = { occasion: gated.occasion, refusal: gated.refusal, refusals: gated.refusals };
      return gated.outcome;
    };
    /**
     * v2 ticket 13, Operator decision 7 (amends V2-07): the gate did not accept what the guest holds, so the loss path applies at once
     * instead of a block that waits for the Operator. The Execution ends as a failure under `code`, its boot is ended as a loss (the
     * credentials stay until the stop returned, so the sandbox's terminate hook may still push the loss marker, best effort), the loss is
     * recorded on the Work with the diagnostic of the last refusal, and the Slot is released: a substitute session then resumes from the
     * last push through the queue, on one operational recovery. The budget of recoveries and V2-14 remain the limits against loops.
     */
    const endAsLoss = async (code: string) => {
      timerStop.abort();
      const reason = gateLossReason(state.gateLoss!);
      if (state.boot)
        await recordEnvironmentEnd(session, work.work_id, executionId, state.boot, { reason, terminatedAt: null }).catch(() => {
          // The reason is informative; the end recorded next carries the code of the refusal.
        });
      // v2 ticket 09 (V2-13, V2-14): a planned swap that was open ends as lost, and the lost boot enters the Work's ledger.
      await bootClock.noteEnd('loss', { code, refusal: state.gateLoss!.refusal });
      await carryBuilderNotes({ session, work, execution, workers: ports.workers });
      const ended = await recordEnd(session, work.work_id, executionId, 'failure', code, null, elapsed()).catch(() => ({ kind: 'stale' as const }));
      const stop = await bootClock.stop('loss');
      await state.lifecycle?.withdraw('ended', { notifyWorker: false }).catch(() => {
        // The withdrawal records each revocation outcome itself; the boot is already stopped.
      });
      if (state.boot && ended.kind === 'advanced')
        await recordLossOf(
          access(),
          work,
          execution,
          { environment: state.environment ?? null, boot: state.boot },
          { reason, terminatedAt: null },
          elapsed(),
          'preservation-gate-refused',
        ).catch(() => {
          // The end of the Execution, recorded with its own code, is what the Operator sees of this boot; the loss next to it is
          // detail, and the Slot is released either way.
        });
      if (ended.kind === 'advanced')
        await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {
          // A Slot whose release was not recorded stays held, and the next controller boot reconciles an Execution whose end was not
          // recorded and frees it.
        });
      observe(work.work_id, stop?.cessationConfirmed && ended.kind === 'advanced' ? 'gate-loss-slot-released' : 'gate-loss-cessation-unconfirmed', [
        state.gateLoss!.refusal.code,
      ]);
    };
    // What a dropped tool channel left unconfirmed on this boot, recorded durably before the end and before the stop (idempotent). A report
    // that cannot be read is retried at the stop.
    const channelReport = async () =>
      state.environment && state.boot ? (await readChannelReport(work.work_id, executionId, state.environment, state.boot, execution.adapter)).report : null;
    // v2 ticket 10 (V2-15): the sandbox watches the environment (Control keeps no watchdog over silent work). Its confirmed cessation
    // interrupts the whole activity scope of this Execution: Builder, reviewers and the publication activation. One watch per boot.
    const watchEnvironment = () => {
      state.environmentWatch.abort();
      const watch = (state.environmentWatch = new AbortController());
      if (!state.environment || !state.boot) return;
      void ports.sandbox
        .awaitEnvironmentEnd({ environment: state.environment, boot: state.boot, signal: AbortSignal.any([watch.signal, ownerStop.signal]) })
        .then(
          observed => {
            if (!observed || watch.signal.aborted || interrupt.signal.aborted) return;
            state.environmentEnd = observed;
            state.interruption = 'environment-ended';
            interrupt.abort();
          },
          () => {
            // A watch that failed only stops watching: the timeout and the tool channel still end the activity of a boot that ended.
          },
        );
    };
    // The clock of the CURRENT boot, from the sandbox's boot duration. It is not the Execution timeout: that clock
    // keeps running across a swap.
    const bootClock = bootRotation({
      schedule: bootSchedule(ports.sandbox.bootDuration),
      executionId,
      branch: execution.request.branch,
      checkoutPath: guestCheckoutPath,
      scope: activitySignal,
      effects: {
        monotonic: () => clock.monotonic(),
        sleep: (ms, signal) => clock.sleep(ms, signal),
        own: () => (state.environment && state.boot ? { environment: state.environment, boot: state.boot } : null),
        deliver: (worker, directive) => ports.workers.deliver(worker, directive),
        interruptCalls: input => ports.sandbox.interruptCalls?.(input),
        channelReport,
        stop: input => ports.sandbox.stop(input),
        durationReached: () => {
          state.environmentEnd = { reason: bootDurationReached, terminatedAt: null };
          state.interruption = 'environment-ended';
          interrupt.abort();
        },
        readTip: () => readOrigin(access())(work, execution.request.branch, undefined, execution.request.base),
        endSwap: outcome => endSwap(session, work.work_id, executionId, outcome),
        recordBootEnd: entry => recordBootEnd(session, work.work_id, entry, execution.request.branch),
        at: () => new Date().toISOString(),
        observe: (event, reasons) => observe(work.work_id, event, reasons),
      },
    });
    /**
     * The preparation of the Execution, before the first step of its phase machine: the declaration, `origin` and the environment the boot
     * starts from, or the end it leads to before any boot (refused, blocked, or settled when asked or requeued).
     */
    const prepare = async (): Promise<PhaseEvent> => {
      ownerStop.check();
      // Ticket 50: an operator remedy accepted with a retry (recreate the divergent artifact seeds) is applied by THIS preparation only.
      const remedy = work.startRemedy ?? null;
      const pinned = await executionEnvironment(work, configured, execution.request.base);
      if (pinned && 'unpinned' in pinned) return { kind: 'refused', reasons: pinned.unpinned };
      const environmentRetry = work.environmentRetry ?? null;
      const prepared = await ports.sandbox.prepare({
        workId: work.work_id,
        configuration: ports.configuration,
        checkout: {
          repository: work.repository.repository,
          repositoryId: work.repository.repositoryId,
          installationId: configured.installationId,
          base: execution.request.base,
          branch: execution.request.branch,
        },
        ...(remedy?.remedy === 'recreate-artifact-seed' ? { recreateSeeds: remedy.seeds } : {}),
        ...(pinned ? { environment: { ...pinned, repository: work.repository.repository, repositoryId: work.repository.repositoryId } } : {}),
        ...(environmentRetry ? { retryEnvironmentBase: true } : {}),
      });
      if (prepared.status !== 'success') return { kind: 'refused', sandbox: prepared };
      state.environment = prepared.environment;
      const seeds = 'seeds' in prepared ? prepared.seeds : [];
      const pack = seeds.find(seed => seed.name.startsWith(skillPackSeedPrefix));
      // v2 ticket 06 (V2-02/V2-08): without a host checkout the clone happens in the guest, from `origin`. Control names the commit from its
      // OWN read of `origin`: the Work branch tip when the branch exists, else the tip of the base. An unread origin starts nothing.
      // v2 ticket 13 (Operator decision 8): `rewritten` = the history changed and the remote is followed; `restarted` = the branch was gone and
      // the accepted answer restarts the Work from the base.
      let continuity: StartContinuity | null = null;
      // v2 ticket 08 (V2-11): continuity is a fact of `origin`. With a commit the preservation gate confirmed, the Work branch tip must be
      // that commit or descend from it (whoever pushed on top of it); the boot then starts at the tip.
      const preserved = work.preservation ?? null;
      const origin = await readOrigin(access())(
        work,
        execution.request.branch,
        preserved?.branch === execution.request.branch ? preserved.commit : undefined,
        execution.request.base,
      );
      if (origin.kind !== 'observed') return originUnread(access(), work, execution.request.base, origin.code);
      // A checkout that starts from the base starts at the commit its declaration was read at.
      const startBase = pinned?.commit ?? origin.base;
      const read = originContinuity({ preserved, branch: execution.request.branch, origin: origin.branch, comparison: origin.comparison });
      // An ancestry that could not be read decides nothing: nothing starts and the Work returns to the queue (a safe read is repeated).
      if (read.outcome === 'unknown') return { kind: 'refused', reasons: [read.code] };
      // Operator decision 8 of 2026-11-21 (amends V2-11 on this profile; a sandbox with a persistent disk keeps MVP §10.1). Rewritten
      // history: the Factory follows the remote with a SUBSTITUTE session on one operational recovery, without a Question. Branch absent:
      // an ordinary Question (restart from the base, or end the Work) whose answer decides. Either is settled BEFORE any boot.
      if (read.outcome === 'divergent' && read.code === 'ORIGIN_HISTORY_REWRITTEN' && read.current) {
        const followed = await followRewrittenHistory(session, work.work_id, executionId, {
          branch: execution.request.branch,
          confirmed: read.confirmed,
          current: read.current,
        });
        if (followed !== 'followed') return rewriteNotFollowed(followed, read.code);
        continuity = { outcome: 'rewritten', startCommit: read.current, confirmed: read.confirmed, current: read.current };
      } else if (read.outcome === 'divergent' && read.code === 'ORIGIN_BRANCH_ABSENT') {
        const settled = await settleBranchAbsent(session, work.work_id, executionId, {
          branch: execution.request.branch,
          confirmed: read.confirmed,
          base: execution.request.base,
        });
        if (settled.kind === 'asked') deps.questionRecorded?.();
        // "End the Work": the ordinary cancellation, by the answer (nothing of this Execution ever started).
        if (settled.kind === 'end')
          await acceptCancel(
            session,
            { request_id: `origin-branch-absent-${settled.questionId}`, operation: 'cancel', work_id: work.work_id, origin: 'local-cli' },
            { questionId: settled.questionId },
          ).catch(error => observe(work.work_id, 'origin-branch-absent-end-not-recorded', [codeOf(error, 'CANCEL_NOT_RECORDED')]));
        if (settled.kind !== 'restart') return branchAbsentEnd(settled.kind, read.code);
        continuity = { outcome: 'restarted', startCommit: startBase, confirmed: read.confirmed };
      } else if (read.outcome === 'divergent') {
        // A confirmation of another branch name is nothing the Operator decided about: explicit block, as before.
        return { kind: 'blocked', origin: { cause: 'divergent', code: read.code, current: read.current ?? null, confirmed: read.confirmed } };
      } else continuity = read;
      // The checkout stays on the base the Work started from; a later Execution starts at whatever the Work branch holds on `origin`.
      // (`work` is the record read before this Execution was admitted: its `execution` is the previous one.) A Work restarted from the base
      // (decision 8) is built on the base it restarted from, from then on; the review capture chooses its base on its own (`reviewBase`).
      const before = [...(work.previousExecutions ?? []), ...(work.execution && work.execution.executionId !== executionId ? [work.execution] : [])];
      const firstBase = continuity.outcome === 'restarted' ? startBase : startedBase(before);
      const { move, baseCommit } = await trunkMoveOf(work, execution, before, continuity, firstBase ?? startBase);
      const checkout = { baseCommit, branch: execution.request.branch, path: guestCheckoutPath, reused: false };
      const clone = {
        repository: work.repository.repository,
        installationId: configured.installationId,
        commit: continuity.startCommit ?? startBase,
        branch: execution.request.branch,
      };
      const originAtStart: OriginObservation = origin.branch;
      const recorded = await recordPhaseEvent(session, work.work_id, executionId, {
        phase: state.phase,
        event: { kind: 'prepared' },
        execution: current => {
          current.dispatch.environment = prepared.environment;
          current.origin = { atStart: originAtStart, startCommit: clone.commit };
          current.request.baseCommit = checkout.baseCommit;
          current.request.checkout = checkout.path;
          current.request.skillPack = pack ? { name: pack.name, manifestSha256: pack.manifestSha256 } : null;
          // What this environment was created from (declaration hash + resolved manifest), recorded with the Execution.
          if ('base' in prepared && prepared.base) current.request.environment = prepared.base;
        },
        work: current => {
          noteTrunkMove(current, executionId, move);
          if ('base' in prepared && prepared.base)
            current.history.push({
              at: new Date().toISOString(),
              event: 'environment-evaluated',
              origin: 'controller-dispatch',
              detail: `environment-base:${prepared.base.base}:${prepared.base.declarationSha256}:${prepared.base.manifestSha256}:${prepared.base.reused ? 'reused' : 'created'}`,
            });
          if (environmentRetry && current.environmentRetry?.request_id === environmentRetry.request_id) current.environmentRetry = null;
          applyStartRemedy(current, executionId, remedy, seeds);
        },
      });
      if (recorded.kind !== 'recorded') return { kind: 'stale' };
      state.pack = pack;
      state.prepared = { checkout, clone, continuity, move, originAtStart };
      return { kind: 'prepared' };
    };
    // ask_user: the ACK is sent only after the durable commit of Question + impediment + publication intent.
    // A question can only follow the start: wait until THIS process committed "Confirmar início" (message order is not commit order).
    let startCommitted!: (confirmed: boolean) => void;
    const startConfirmed = new Promise<boolean>(resolve => {
      startCommitted = resolve;
    });
    const onQuestion = async (request: WorkerQuestion) => {
      if (!(await ownerStop.until(startConfirmed))) return { status: 'refused' as const, code: 'START_NOT_CONFIRMED' };
      const outcome = await registerQuestion(session, {
        work_id: work.work_id,
        executionId,
        invocationId: execution.invocationId,
        request,
        from: 'worker-notification',
      });
      if (outcome.kind === 'refused') return { status: 'refused' as const, code: outcome.code };
      await activity('question-recorded');
      deps.questionRecorded?.();
      // The activity now waits for an external answer: its credentials are withdrawn (no renewal) and revoked, independently of the ACK.
      // On a sandbox that starts from the branch the grant stays until the preservation gate accepted (a refusal returns to the Builder, which
      // publishes with it); it is withdrawn when the Execution ends or is held.
      return { status: 'recorded' as const };
    };
    // Real run R-CAND v2: a continuation after a Question may treat the findings its predecessor delivered (its session holds them); its handoff
    // must know them (otherwise HANDOFF_TREATMENT_UNKNOWN_FINDING refuses every treatment of the earlier round).
    const delivered = inheritedFindings(inheritedRounds(execution, earlier));
    // The review capture is diffed against the base a repair updates onto, else the base the Work's content was last reviewed on: never
    // the stale prepared base after a repair took the branch onto a newer one.
    const preserve = preservedTip(execution.request);
    const handoffPolicy = (first: number, findings: typeof delivered) =>
      ports.reviews
        ? {
            handoff: {
              baseCommit: reviewBase({
                repair: execution.request.repair ?? null,
                move: state.prepared!.move,
                restarted: state.prepared!.continuity.outcome === 'restarted',
                prepared: state.prepared!.checkout.baseCommit,
                executions: earlier,
              }),
              branch: execution.request.branch,
              ...(ports.reviews.rounds ? { rounds: { first, max: ports.reviews.rounds.max, ...(findings.length ? { delivered: findings } : {}) } } : {}),
              // Every capture of a reconciliation Execution checks that the authorized remote tip is still an ancestor of HEAD;
              // so does every capture of a repair over a commit someone else pushed (the repair merges the base, never rewrites it).
              ...(preserve ? { preserve } : {}),
            },
          }
        : {};
    /**
     * The one place where a prompt meets its push: the table (`builder-activation.ts`) decides the family of the push of the launch's kind,
     * the Execution and the launch fill it in (`pushOf`), and the prompt is written for that same push, the one the activation receives.
     */
    const prompted = (launch: BuilderLaunch) => {
      const policies = builderActivationPolicies(activationOf(launch));
      const pushPolicy = pushOf(policies.push, launch);
      return { policies, pushPolicy, prompt: launch.prompt(pushPolicy) };
    };
    /**
     * The one assembly of every Builder activation of this Execution: the table (`builder-activation.ts`) decides the policies of its kind,
     * and the Execution fills them in (its tools, Budget, MCP Profiles, Ticket, push target and review rounds). ADR 0011: on a sandbox that
     * starts from the branch a working Builder may publish work in progress at ANY time, with its one push (HEAD to the Work branch, no
     * force); the head named there is unused by that push.
     */
    const activateBuilder = async (launch: BuilderLaunch) => {
      const { policies, pushPolicy, prompt } = prompted(launch);
      const invocation = {
        context: {
          workId: work.work_id,
          executionId,
          invocationId: launch.invocationId,
          role: 'builder' as const,
          environmentRef: launch.environment,
          bootRef: launch.boot,
          phaseId: policies.phaseId,
        },
        prompt,
        signal: activitySignal,
        factoryBase: execution.request.base,
        ...grantedBy(policies, launch, pushPolicy),
        ...(launch.continuation ? { continuation: { session: launch.continuation } } : {}),
      };
      const delivery = { credential: launch.credential };
      return policies.question ? ports.workers.activate(invocation, delivery, { question: onQuestion }) : ports.workers.activate(invocation, delivery);
    };
    /** The row of the table a launch reads: its kind, in this Execution. */
    const activationOf = (launch: BuilderLaunch): BuilderActivation => {
      const publication = Boolean(execution.request.publication);
      return launch.kind === 'working' ? { kind: 'working', publication, phase: workingPhaseOf(launch.continuation) } : { kind: launch.kind, publication };
    };
    /** The policies the table gives, filled from the Execution. */
    const grantedBy = (policies: BuilderActivationPolicies, launch: BuilderLaunch, pushPolicy: PushPolicy) => {
      const { request } = execution;
      const rounds = 'rounds' in launch ? launch.rounds : { first: state.firstRound, findings: delivered };
      return {
        ...(policies.base === 'edit' ? ports.builder : publishOnly(ports.builder)),
        // The repository's Builder budget adjustment recorded with this Execution's policies.
        ...(policies.budget && request.policies.builderBudget ? { builderBudget: { ...request.policies.builderBudget } } : {}),
        ...(policies.mcp && request.policies.mcp ? { mcp: request.policies.mcp } : {}),
        ...(policies.ticket ? { ticketDocument: ticketDocumentOf(work.ticket, request) } : {}),
        pushPolicy,
        ...(policies.handoff ? handoffPolicy(rounds.first, rounds.findings) : {}),
      };
    };
    /** The facts the phase of the working activation is read from. */
    const workingPhaseOf = (continuation: SessionRef | null) => {
      const { resume } = state.revalidated!.plan;
      return {
        reconciliation: Boolean(execution.request.reconciliation),
        resumeReason: resume?.reason ?? null,
        recovery: Boolean(resume || execution.interruption),
        continuation: continuation !== null,
      };
    };
    /** The push of a family, filled from the Execution, the publication it makes or the push the correction's gate allowed. */
    // A family the launch carries no data for is a mismatch between the table and the launch: it is refused, never replaced by another push.
    // The `publication` family always leases the remote tip recorded with the Publication, even for a correction of the Preservation gate:
    // the push sends the verified head, never HEAD, so neither the lease the gate read nor the human ancestor it checks applies to it, and a
    // tip the gate read later (someone else's push) is never replaced by a Publication that was verified over another one.
    const pushOf = (family: PushFamily, launch: BuilderLaunch): PushPolicy => {
      const remote = publicationRemote(work.repository.repository);
      if (family === 'wip') return wipPush({ branch: execution.request.branch, head: state.prepared!.checkout.baseCommit, remote });
      if (family === 'correction') {
        if (!('correction' in launch)) throw new Error('BUILDER_ACTIVATION_PUSH_MISSING');
        return launch.correction;
      }
      const publication = 'publication' in launch ? launch.publication : execution.request.publication;
      if (!publication) throw new Error('BUILDER_ACTIVATION_PUSH_MISSING');
      return publicationPush(publication, { remote, visualEvidenceWork: visualEvidenceOf(configured) ? work.work_id : null });
    };
    /** The working activation of this Execution, with its plan's prompt. */
    const workingLaunch = (prompt: BuilderPrompt, continuation: SessionRef | null): BuilderLaunch => ({
      kind: 'working',
      invocationId: execution.invocationId,
      environment: state.environment!,
      boot: state.boot!,
      prompt,
      continuation,
      credential: state.grant!.delivery,
    });
    const launchBuilder = (prompt: BuilderPrompt, continuation: SessionRef | null) => activateBuilder(workingLaunch(prompt, continuation));
    const workingPrompt = (prompt: BuilderPrompt, continuation: SessionRef | null) => prompted(workingLaunch(prompt, continuation)).prompt;
    /** What the planned swap of this Execution's boot touches besides the boot clock (`boot-rotation.ts`). */
    const swapEffects: SwapEffects = {
      beginSwap: input => beginSwap(session, work.work_id, executionId, input),
      invocationId: () => execution.invocationId,
      setInvocation: invocationId => {
        execution.invocationId = invocationId;
      },
      newId: randomUUID,
      activity,
      credential: () => state.lifecycle?.current,
      pullRequest: async () => {
        const fresh = await readWork(session, work.work_id);
        return Boolean(fresh?.pullRequest || fresh?.publication?.pullRequest || fresh?.execution?.inBootPublication);
      },
      recordNotice: notice => recordSwapNotice(session, work.work_id, executionId, notice),
      checkStop: ownerStop.check,
      interrupted,
      activateNotice: ({ environment: own, boot: oldBoot, invocationId, prompt, session: continued, credential }) =>
        activateBuilder({
          kind: 'swapNotice',
          invocationId,
          environment: own,
          boot: oldBoot,
          prompt,
          continuation: continued,
          credential: credential.delivery,
        }),
      activateSuccessor: ({ invocationId, boot: next, prompt, first, findings, session: continued, credential }) =>
        activateBuilder({
          kind: 'swapSuccessor',
          invocationId,
          environment: state.environment!,
          boot: next,
          prompt: fixedPrompt(prompt),
          continuation: continued,
          credential: credential.delivery,
          rounds: { first, findings },
        }),
      attach: worker => state.lifecycle!.attach(worker),
      wait,
      renewWhile: promise => state.lifecycle!.renewWhile(promise),
      gate: gateBeforeReturn,
      endAsLoss,
      preservation: async () => (await readWork(session, work.work_id))?.preservation ?? null,
      unwatch: () => state.environmentWatch.abort(),
      hold: (code, nextStep, detail) => hold(code, nextStep, false, detail),
      settleHeld: basis =>
        settleConfirmedHold({ session, work, execution, reconcile }, 'planned-swap', {
          result: 'confirmed',
          basis,
          environment: state.environment ?? null,
          boot: state.boot ?? null,
        }),
      stopTimeout: () => timerStop.abort(),
      recordEnd: async (code, continued) => {
        await recordEnd(session, work.work_id, executionId, 'failure', code, null, elapsed(), continued);
        state.endCode = code;
      },
      withdraw: () => state.lifecycle!.withdraw('ended', { notifyWorker: false }),
      release: () => releaseAfterCessation(session, work.work_id, executionId, 'confirmed'),
      readFrom: commit => readOrigin(access())(work, execution.request.branch, commit),
      start: commit =>
        ports.sandbox.start({
          environment: state.environment!,
          configuration: ports.configuration,
          ...(pass ? { pass } : {}),
          checkout: { repository: work.repository.repository, installationId: configured.installationId, commit, branch: execution.request.branch },
          reason: 'planned-swap',
        }),
      recordStartWait: input => recordSwapStartWait(session, work.work_id, executionId, input),
      capacitySleep: ms => clock.sleep(ms, activitySignal),
      booted: next => {
        state.boot = next;
        watchEnvironment();
      },
      completeSwap: input => completeSwap(session, work.work_id, executionId, input),
      rounds: async () => {
        const shown = (await readWork(session, work.work_id))?.execution;
        return {
          first: firstRoundAfter([...earlier, ...(shown ? [shown] : [])]),
          findings: findingsOf([
            ...roundsInherited(execution, earlier),
            ...(shown?.review?.rounds ?? []).filter(round => (round.kind ?? 'review') === 'review' && round.delivery?.outcome === 'delivered'),
          ]),
        };
      },
      recordContinuation: input => recordSwapContinuation(session, work.work_id, executionId, input),
    };
    /** The end of the working Builder's activation in this process: its clock, a Question still waiting for the start commit, and its channel. */
    const releaseActivation = () => {
      const builder = state.builder;
      if (!builder) return;
      state.builder = null;
      timerStop.abort();
      startCommitted(false);
      builder.close();
    };
    const phasePorts: PhasePorts = {
      session,
      access: access(),
      ownerStop,
      observe,
      revalidateAuthorization: current => deps.revalidateAuthorization(current),
      freshEvaluation: current => deps.freshEvaluation(current),
      paused: () => deps.paused(),
      work,
      execution,
      pass,
      configured,
      adapter: ports,
      bootClock,
      activationPlan,
      watchEnvironment,
      interrupted,
      hold,
      sandboxRefused: refused,
      clock,
      ...(deps.controllerRunId === undefined ? {} : { controllerRunId: deps.controllerRunId }),
      readWorks: () => deps.readWorks(),
      questionRecorded: () => deps.questionRecorded?.(),
      launchBuilder,
      workingPrompt,
      startCommitted: confirmed => startCommitted(confirmed),
      armTimeout,
      stopTimer: () => timerStop.abort(),
      wait,
      elapsed,
      reviewRound: (builder, event, first) =>
        bootClock.yieldConfirmed && !event.closing
          ? deferRound(builder, event)
          : reviewRound(
              work,
              execution,
              state.environment!,
              state.boot!,
              builder,
              event,
              (code, nextStep, quota) => holdInReview(code, nextStep, quota),
              { wait, signal: activitySignal, interrupted, activity },
              first,
            ),
      checkBeforeStop,
      stopReasonOf,
      settleUnpublished,
      reconcile,
      gateBeforeReturn,
      endAsLoss,
      substitute,
      preservation,
      channelReport,
      questionUncertain,
      publishInBoot,
      gatePublishedDescription,
      swapEffects,
      releaseActivation,
      administrativeStop: forced => administrativeStop(work, executionId, state.environment!, state.boot!, forced),
      recordLoss: (at, observed, cause) => recordLossOf(access(), work, execution, at, observed, elapsed(), cause),
      workspaceNote,
      readBranch: () => readOrigin(access())(work, execution.request.branch, undefined, execution.request.base),
    };
    /** One step of the phase machine: the phase change, then the action it names. Null once a terminal action ended the Execution. */
    const step = async (event: PhaseEvent): Promise<PhaseEvent | null> => {
      const next = advance(state.phase, event);
      state.from = state.phase;
      state.phase = next.phase;
      if (endsExecution(next.action)) {
        await phaseEndings[next.action](state, phasePorts, event);
        return null;
      }
      return phaseHandlers[next.action](state, phasePorts);
    };
    /** Releases what THIS process holds for the Execution once it ended. */
    const close = () => {
      timerStop.abort();
      state.environmentWatch.abort();
      bootClock.disarm();
      state.following = false;
      liveExecutions.delete(executionId);
    };
    /**
     * The event of an error the loop caught: an interruption or an owner stop arrives in the middle of any wait; anything else is unexpected.
     * A Question this Execution recorded before it failed or its owner stopped becomes an explicit impediment first.
     */
    const caught = async (error: unknown): Promise<PhaseEvent> => {
      if (interrupted() && !ownerStop.signal.aborted) return { kind: 'interrupted', by: state.interruption };
      await questionUncertain().catch(() => {
        // The Question stays recorded and publishable; only the mark of its uncertain Execution is missing.
      });
      if (ownerStop.signal.aborted) return { kind: 'owner-stop', activated: state.activated };
      return {
        kind: 'failed',
        code: codeOf(error, 'UNEXPECTED_FAILURE'),
        provenNonStart: provenNonStartOf(error),
        message: error instanceof Error ? error.message : String(error),
      };
    };
    const run = async () => {
      try {
        let event: PhaseEvent | null = await prepare();
        while (event) event = await step(event);
      } catch (error) {
        releaseActivation();
        await step(await caught(error));
      } finally {
        close();
      }
    };
    return { handle, state, prepare, step, run, close };
  }

  return execute;
}

/**
 * The conductor of an Execution: it owns the Execution's in-memory state, applies its effects and composes
 * the credential, the boot, the preservation gate, the phase machine, the review round and the activation plan. The dispatcher keeps the
 * pass, the admission, the Slots and the supervision, and follows each running Execution by the handle `conduct` returns.
 */
export function createConductor(deps: ConductorDependencies) {
  const open = conductorOf(deps);
  /** Starts the Execution `execution` of `work`, reserved by the dispatch pass `pass`; its result is recorded in the store, never returned. */
  return function conduct(work: WorkRecord, execution: ExecutionView, pass: string): ExecutionHandle {
    const opened = open(work, execution, pass);
    return { ...opened.handle, done: opened.run() };
  };
}

/**
 * v2 ticket 10 (V2-15): Control's durable record that the sandbox confirmed the end of the environment of an Execution's boot, with the
 * reason the sandbox observed. Written before the end of the Execution; the loss record (ticket 12) and the consumption (ticket 14) read it.
 */
function recordEnvironmentEnd(
  session: Session,
  work_id: string,
  executionId: string,
  boot: string,
  observed: { reason: string | null; terminatedAt: string | null },
) {
  return guardedChange(session, work_id, currentExecution(executionId), work => {
    const execution = work.execution!;
    execution.environmentEnd ??= { at: new Date().toISOString(), boot, reason: observed.reason?.slice(0, 512) ?? null, terminatedAt: observed.terminatedAt };
    return 'recorded' as const;
  });
}
/**
 * The Execution `execution` of `work` opened as `conduct` opens it, without running it: `prepare` and `step` run its preparation and one
 * step of its phase machine at a time, and `close` releases it. The seam of the tests of one phase action.
 */
export const openExecution = (deps: ConductorDependencies, work: WorkRecord, execution: ExecutionView, pass: string) =>
  conductorOf(deps)(work, execution, pass);

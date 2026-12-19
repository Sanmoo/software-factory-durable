import type { TriageImpediment, TriageRequestState } from './rules/triage.js';
import type { RetroSignal } from './rules/retro.js';
import type { RetroCandidateRejection, RetroCandidateView as RetroResultCandidate, RetroWorkState } from './rules/retro-result.js';
import type { DependencyAccess, DependencySummary, GitHubConsumption, GitHubUsage } from '../contracts/index.js';
import type {
  AccessDiagnostic,
  Harness,
  BootUsage,
  BootUsageReport,
  CheckpointOutcome,
  DeclaredGateResult,
  PreservationObservation,
  ChannelReport,
  EnvironmentBuildReport,
  EnvironmentBuilds,
  IndeterminateEffect,
  InterruptionCause,
  EnvironmentBaseIdentity,
  EnvironmentDeclarationError,
  PinnedEnvironment,
  BudgetEndProgress,
  BuilderBudgetConfiguration,
  ReviewerBudgetConfiguration,
  BuilderCredentials,
  CheckoutFingerprint,
  BuilderGrantMetadata,
  GitHubScope,
  HandoffDeclarations,
  ImpedimentOwner,
  ProposalHandoff,
  ProposalIdentity,
  ReviewerRole,
  ReviewFinding,
  ReviewOpinion,
  ReviewerNote,
  RevocationResult,
  LostSessionRead,
  LostSessionRequest,
  RetroSessionRead,
  RetroSessionsRequest,
  StartProfile,
  StartRetryRemedy,
} from '../contracts/index.js';
import type {
  CheckoutRequest,
  EnvironmentRef,
  PreparedWork,
  RemoveResult,
  StartResult,
  StopResult,
  BootRef,
  InvestigationAgent,
  InvestigationCloneCommits,
  InvestigationCloneRequest,
  InvestigationCloneResult,
  InvestigationEnvironmentPort,
  InvestigationLimits,
  InvestigationRecord,
  InvestigationStop,
  RuntimeProbe,
} from '../sandbox/index.js';
import type { TriageIntendedEffect, TriageOutcome, VerdictCategory, VerdictError } from './rules/triage-verdict.js';
import type { TriageActivationText } from './rules/triage-prompt.js';
import type { RetrospectorActivationText } from './rules/retro-prompt.js';
import type { RetroResultError } from './rules/retro-result.js';
import type { ConversationPublication, ConversationState } from './rules/conversation.js';
import type { NewCycleRefusalCode } from './rules/new-cycle.js';
import type { BuilderActivationKind } from './rules/builder-activation.js';
import type { PublicationMode, RouteFallback } from './rules/triage-publication.js';
import type {
  ActivationDelivery,
  DeliveryResult,
  ActivationEvents,
  HandoffEvent,
  Invocation,
  ReviewContextWrite,
  WorkerDirective,
  WorkerCompletion,
  SessionObservation,
  WorkerSessionRef,
  OpinionObservation,
  QuestionObservation,
  BuilderNotesObservation,
  SessionUsage,
} from '../workers/index.js';
export type { SessionObservation, WorkerSessionRef as SessionRef } from '../workers/index.js';
import type {
  InputCursor,
  IssueTracker,
  DependencyReads,
  JiraAccessDiagnostic,
  JiraBlockerReads,
  JiraContentReads,
  JiraComments,
  JiraRemoteLinks,
  JiraRetro,
  JiraTicketRef,
  TicketRef,
} from '../issue-tracker/index.js';
import type { CodeRepository, MergeCommitOrigin, VisualEvidenceObservation } from '../code-repository/index.js';
export type { BranchCleanupResult, MergeCommitOrigin, OwnPullRequestFacts } from '../code-repository/index.js';
export type { ConversationCommentFact, FeedbackObservation, ReviewCommentFact, ReviewFact } from '../code-repository/index.js';
import type { Hold, HoldCode } from './rules/admission.js';
import type { BoundedComments } from './rules/ticket-comments.js';
import type { BlockerView, DependencyReason, NotStacked, StackBase, StackRelease } from './rules/dependencies.js';

/** `dependencyResults`: preflight of repositories accessible only for dependency reads (no issue/relation is created). */
export type AccessView = {
  kind: 'access';
  scope: 'authenticated';
  /** `warnings`: what the operator should know that blocks nothing, e.g. stacked pull requests on where GitHub offers no stacks. */
  results: { tracker: AccessDiagnostic; repository: AccessDiagnostic; warnings?: string[] }[];
  dependencyResults: AccessDiagnostic[];
  /** One diagnosis per configured Jira source (absent without Jira sources). */
  jiraResults?: JiraAccessDiagnostic[];
};
/** Per-repository limits of the validated configuration: defaults 3/3, and a Tempo limite of 4 h when the repository declares none. */
export type ConfiguredRepository = GitHubScope & {
  base: string;
  label: string;
  correctionLimit?: number | undefined;
  recoveryLimit?: number | undefined;
  /** Whole dollars of the SDK's catalog estimate a Work of this repository may spend; the cost ceiling it records at admission. */
  costLimitUsd?: number | undefined;
  timeoutSeconds?: number | undefined;
  /** The repository's Builder budget adjustment (validated by the configuration: at most 8x the release values). */
  builderBudget?: BuilderBudgetConfiguration | undefined;
  /** The repository's adjustment of both Reviewers' budget (validated by the configuration: at most 8x the release values). */
  reviewerBudget?: ReviewerBudgetConfiguration | undefined;
  /** The sources of the MCP Profiles active for this repository's Builder, resolved from the configuration (absent: none). */
  mcp?: NonNullable<Invocation['mcp']>;
  /** The ids of the MCP Profiles `mcp` was resolved from, recorded with each Execution that gets it. */
  mcpProfiles?: readonly string[] | undefined;
  /** Whether a Work may stack over its Base's open pull request in this repository (false by default). */
  stackedPullRequests?: boolean | undefined;
  /** How a repair updates the branch with the base on a conflict or a strict rule (`rebase` by default); a Stacked Work's Base update always rebases. */
  repairUpdate?: RepairUpdate | undefined;
  /** Whether publication requires the base branch to require a pull request without App bypass (true when absent); false is the Operator's accepted risk. */
  requireBaseProtection?: boolean | undefined;
  /** Whether the Builder publishes the Visual evidence of a publication to the hidden evidence ref (true when absent). */
  visualEvidence?: boolean | undefined;
};
/** `repositories` are executable Ticket origins; `dependencyRepositories` are readable only for native blocked_by and never executable. */
export type AccessDependencies = {
  tracker: IssueTracker & DependencyReads;
  repository: CodeRepository;
  repositories: ConfiguredRepository[];
  dependencyRepositories?: GitHubScope[];
  /** Ticket 14: resolves the Factory App's bot identity (lazy, safe read); null/absent = unknown, and then nothing is publishable. */
  factoryApp?: () => Promise<FactoryAppIdentity | null>;
  /** The configured Ticket sources. */
  sources: TicketSource[];
  /** Jira ticket 01: adapters of the other origins, selected by the Ticket's persisted `tracker` (`tracker` above stays the GitHub one). */
  trackers?: { jira?: JiraOriginTracker };
  /** The controller's GitHub consumption (absent: not measured, and no pass is held back for the rate limit). */
  github?: GitHubConsumption;
};
/** The Jira adapter as the Control uses it: the common contract, the Dependency port, remote links and the reads behind visible blockers. */
export type JiraOriginTracker = IssueTracker<'jira'> &
  DependencyReads<'jira'> &
  JiraRemoteLinks &
  JiraBlockerReads &
  JiraContentReads &
  JiraComments &
  JiraRetro;
/**
 * Jira ticket 01: one Ticket source. `discover` gates NEW admissions only: Works already admitted keep their origin, destination and
 * conversation. A Jira source routes components (by ID) to executable repositories; no credential is carried here.
 */
export type TicketSource =
  | { tracker: 'github'; repository: string; discover: boolean; triage?: SourceTriage }
  | {
      tracker: 'jira';
      siteId: string;
      url: string;
      projectId: string;
      label: string;
      discover: boolean;
      triage?: SourceTriage;
      routes: { componentId: string; repository: string }[];
      /** The operator's blocking meaning of custom or ambiguous link types, by link type ID (spec §3.2); the same on every source of a site. */
      linkTypes?: { id: string; blocks: 'inward' | 'outward' | 'none' }[];
      /** Present only on the Jira source the Retro can publish through (`retro.repository` on, Triage on, picked by the repository output rule): the authenticated doctor checks creating issues and lists the project's
       * Card types; `issueTypeId` is the source's configured `retro.issueTypeId` (null: none yet). */
      retro?: { issueTypeId: string | null };
    };
/**
 * The `triage` block of a source, with its four label names (the `ready-for-agent` role is always the admission
 * label of the destination). Absent = the source has no Triage and behaves as before. `available: false` = the block is configured but the
 * Host lacks a Triage prerequisite: no request is created or moved, none is abandoned, and `needs-triage` still suspends admission.
 */
export type SourceTriage = { needsTriage: string; needsInfo: string; readyForHuman: string; wontfix: string; available: boolean };
/** Monotonic local clock for live polling cadence; calendar time is only used for observation instants. Tests substitute it. */
export type PollingClock = { monotonic(): number; sleep(ms: number, signal: AbortSignal): Promise<void> };
export type PollingOptions = {
  intervalSeconds: number;
  clock?: PollingClock;
  /** Signalled at the end of every completed polling cycle, before the sleep: the unit's watchdog measures these, never the calendar. */
  heartbeat?: () => void;
};
/** What Control uses of ONE Factory definition: the composition of its blocks over the installation's configuration. */
export type FactoryDefinitionInForce = {
  /** The Execution boundaries the definition composes; absent: this Host composed none for it (a development checkout runs nothing). */
  execution?: AdapterExecutionPorts;
  /** The Triage the definition composes; absent: this Host composed none for it (Triage off, or a Host that cannot serve it). */
  triage?: TriagePorts;
  /** What the definition gives Control of the world: its repositories, Ticket sources and MCP registrations. */
  access?: AccessDependencies;
};
/**
 * The Factory definition in force, as the controller follows it: asked at the end of every polling cycle, `apply` turns a valid
 * newer tip of the branch whose factory.yaml text is new into the definition in force - written at once as the applied copy - and the
 * controller goes on with it, with no pause, no wait for Slots and no restart. A tip whose text is the one in force changes nothing. No
 * Execution in progress is touched: each Execution fixes the definition in force when it is dispatched (`commit`) and keeps its composition
 * until it ends (`hold`/`release`), so a Reviewer launched after an application still runs the models, the Harness, the timeouts, the budgets
 * and the MCP Profiles its Execution fixed.
 */
export type FactoryDefinitionPort = {
  /** The commit of the Factory definition in force. */
  commit(): string;
  /** The end of a polling cycle: the new factory.yaml text applied (with the composition this Host has of it), or null. */
  apply(): Promise<{ commit: string; composed: FactoryDefinitionInForce } | null>;
  /** Keeps the composition of `commit` in memory while the Execution that fixed it runs (it never reaches the storage). */
  hold(commit: string): void;
  /** Drops the composition of `commit` once the last Execution that fixed it ended. */
  release(commit: string): void;
  /** The composition of `commit`, while the definition is in force or an Execution holds it. */
  fixed(commit: string): FactoryDefinitionInForce | undefined;
};
export type ControlInput =
  | { request_id: string; operation: 'pause' | 'unpause'; origin: 'local-cli' }
  | { request_id: string; operation: 'answer'; question_id: string; text: string; origin: 'local-cli' }
  /** Explicit additional budget for ONE counter of a Work, from the authorized local ingress; `cost` grants whole dollars of the Work's
   * cost ceiling (one more ceiling of that amount, never a reset of what it spent), the other counters whole units. */
  | { request_id: string; operation: 'grant'; work_id: string; counter: GrantCounter; amount: number; origin: 'local-cli' }
  /** Ticket 11 (spec §11.3): authorize ONE concrete new version of the Work's request; never applied to a running activity. */
  | { request_id: string; operation: 'update-scope'; work_id: string; reason: string; origin: 'local-cli' }
  /** Ticket 16 (spec §9.3): authorize ONE repeat of a conversion that was not applied (a human draft needs
   * none). Never a readiness certificate: the conversion still needs a complete current evaluation and the pre-conversion recheck. */
  | { request_id: string; operation: 'authorize-readiness'; work_id: string; reason: string; origin: 'local-cli' }
  /** `cancel` ends the cycle (prohibition first, stop requested, artifacts and GitHub untouched); `resume` answers the stops it names;
   * `reopen` reopens the Work's OWN pull request closed without merge, which resumes the cycle (never budget/scope). */
  | { request_id: string; operation: 'cancel' | 'resume' | 'reopen'; work_id: string; origin: 'local-cli' }
  /** `resume <work> --override-blocked-recovery <reference>` — the operator's explicit decision to continue a Work blocked
   * (`RECOVERY_BLOCKED`) by a lost Builder request, a failure the Execution returned or an unexpected failure before any worker started,
   * whose blocked reference is EXACTLY `override_blocked_recovery`. Revalidated in the commit; a lost request is never invented; the Work
   * returns through ONE operational recovery. */
  | { request_id: string; operation: 'resume'; work_id: string; override_blocked_recovery: string; origin: 'local-cli' }
  /** Ticket 51: `resume <work> --new-review-round` — the operator's explicit decision, after REVIEWER_RETRY_LIMIT, to review again in a new round
   * (ONE operational recovery, ticket 26). The other decision is `cancel`; no input accepts the unverified round. */
  | { request_id: string; operation: 'resume'; work_id: string; new_review_round: true; origin: 'local-cli' }
  /** Ticket 50: explicit operator retry of the boot/preparation refusal that blocked the Work's recovery (exact code), optionally with a remedy. */
  | { request_id: string; operation: 'resume'; work_id: string; retry_blocked_start: string; remedy?: StartRetryRemedy; origin: 'local-cli' }
  /** Ticket 25: an explicit new cycle of a Ticket after delivery/cancellation (predecessor + own resources). `keepPredecessorPullRequest`: the
   * operator's explicit decision that a cancelled cycle's own PR that may still be open stays as it is (never adopted, closed or replaced). */
  | { request_id: string; operation: 'new'; ticket: { repository: string; number: number }; keepPredecessorPullRequest: boolean; origin: 'local-cli' }
  /** Ticket 30 (spec §12.4): explicit cleanup. `cleanup-plan` records a plan of losses for the selected details/resources of ONE Work (no effect);
   * `cleanup-confirm` confirms that plan, which is revalidated now and again per item at execution (an old plan never removes what became needed). */
  | { request_id: string; operation: 'cleanup-plan'; work_id: string; select: ExplicitCleanupSelection[]; origin: 'local-cli' }
  | { request_id: string; operation: 'cleanup-confirm'; work_id: string; plan_id: string; origin: 'local-cli' }
  /** Early removal of the local details (transcripts, Verdict text) of ONE terminal Triage request: a plan of
   * losses (no effect), then its confirmation, revalidated then and again at execution. Metadata and the published link are kept. */
  | { request_id: string; operation: 'triage-cleanup-plan'; triage_request_id: string; origin: 'local-cli' }
  | { request_id: string; operation: 'triage-cleanup-confirm'; triage_request_id: string; plan_id: string; origin: 'local-cli' }
  /** The operator's interventions on ONE Triage request, named by its id or by its Ticket reference. `triage-cancel`
   * ends it in any live state with nothing written to the Ticket; `triage-release` frees the capacity an ended attempt retains (exact
   * attempt reference; the Factory observes again first); `triage-complete` takes the ambiguous effects of the exact Impediment as the
   * Factory's and completes the publication. */
  | { request_id: string; operation: 'triage-cancel'; request: string; origin: 'local-cli' }
  | { request_id: string; operation: 'triage-release'; request: string; attempt: string; reason: string; origin: 'local-cli' }
  | { request_id: string; operation: 'triage-complete'; request: string; impediment: string; origin: 'local-cli' }
  /** Ticket 31 (spec §12.4 `forget`): explicit deletion of the history of ONE ended Work. `forget-plan` records the plan of losses (no effect);
   * `forget-confirm` confirms it; it is revalidated now and again just before the deletion, which keeps only the minimal cycle memory. */
  | { request_id: string; operation: 'forget-plan'; work_id: string; origin: 'local-cli' }
  | { request_id: string; operation: 'forget-confirm'; work_id: string; plan_id: string; origin: 'local-cli' }
  /** Ticket 23 (spec §11.3 `repair <work> --reason`): an explicit repair inside the current scope, charged to `corrections`; recorded for the
   * next safe activation, never delivered to a running activity, never a launch. */
  | { request_id: string; operation: 'repair'; work_id: string; reason: string; origin: 'local-cli' }
  /** Ticket 61: re-evaluate ONE publication blocked only by unexpected ref changes: the next discovery pass re-reads the remote (complete
   * read) and re-applies the discovery rule to the persisted window with the current Control state. Never repeats or adopts anything. */
  | { request_id: string; operation: 'reevaluate-publication'; work_id: string; reason: string; origin: 'local-cli' }
  /** The Retro of one repository, entered now in the installation's queue by the operator's command (`factory retro run <owner/repo>`), which ignores the period. */
  | { request_id: string; operation: 'retro-run'; repository: string; origin: 'local-cli' }
  /** `factory retro cancel <id>`: a Retro not yet finished ends as failed with `CANCELLED_BY_OPERATOR`; one already ended is refused. */
  | { request_id: string; operation: 'retro-cancel'; retro_id: string; origin: 'local-cli' };
/** `answer`: `accepted` removed only that Question's impediment; `not-applied` (already answered, unknown, closed Work...) changed nothing. */
export type ControlReceipt =
  | { kind: 'durable'; request_id: string; operation: 'pause' | 'unpause'; paused: boolean; historySequence: number }
  | {
      kind: 'durable';
      request_id: string;
      operation: 'answer';
      question_id: string;
      outcome: 'accepted' | 'not-applied';
      reason: string | null;
      work_id: string | null;
    }
  /** Jira ticket 06: a `/factory` comment of a Jira Card that did not apply: `guided` = a guidance reply (`reply`, its logical reference) was
   * intended; `ignored` = nothing is replied (restricted audience, unreadable times). Nothing changed in the Work. */
  | { kind: 'durable'; request_id: string; operation: 'jira-comment'; work_id: string; outcome: 'guided' | 'ignored'; reason: string; reply: string | null }
  /** `grant`: `accepted` added capacity (history kept, counters untouched); `not-applied` changed nothing (unknown/closed/old Work). */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'grant';
      work_id: string;
      counter: GrantCounter;
      amount: number;
      outcome: 'accepted' | 'not-applied';
      reason: string | null;
      /** The counter after the grant; null when nothing was granted or the grant was for the cost ceiling. */
      budget: CounterView | null;
      /** The cost ceiling after the grant, with the spend it was measured against; null for the other counters. */
      cost: CostCeilingView | null;
    }
  /** `accepted`: recorded for the next activation (the Work re-enters its queue position if it was idle after a completed Execution);
   * `deferred`: an activity is running or held, nothing reaches it, the change waits for the next safe activation; `not-applied`: nothing changed. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'update-scope';
      work_id: string;
      outcome: 'accepted' | 'deferred' | 'not-applied';
      reason: string | null;
      scopeUpdateId: string | null;
      appliesAt: 'next-activation' | null;
    }
  /** The queued Retro: its identity and state on arrival, as `factory retro <id>` shows it afterwards. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'retro-run';
      outcome: 'accepted';
      repository: string;
      retro_id: string;
      state: RetroSummaryView['state'];
      code: string | null;
      works: RetroWorkView[];
    }
  /** The receipt of `retro cancel`: the Retro as the command left it, or why nothing changed. */
  | RetroCancelReceipt
  /** `accepted`: recorded for the next conversion of that purpose (consumed once); `not-applied`: nothing to authorize, nothing changed. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'authorize-readiness';
      work_id: string;
      outcome: 'accepted' | 'not-applied';
      reason: string | null;
      purpose: 'repeat-conversion' | null;
    }
  /** `accepted`: recorded (cancel: prohibition durable, stop requested; reopen: effect intended, its result is observed later; resume:
   * suspension lifted; new: the new Work `created`); `already-satisfied`: nothing to do (e.g. already cancelled, an activity already running
   * for resume); `not-applied`: refused, nothing changed (`reason`). An ACK never proves cessation or effect. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'cancel' | 'resume' | 'reopen' | 'new';
      work_id: string | null;
      outcome: 'accepted' | 'already-satisfied' | 'not-applied';
      reason: string | null;
      created: string | null;
      /** Jira ticket 07: a `/factory cancel` of a Jira Card: the logical reference of the reply intended on that Card. */
      reply?: string;
    }
  /** Ticket 30. `cleanup-plan`: `accepted` = the plan (losses, warnings, refusals) is recorded and waits for `cleanup-confirm`; nothing was removed.
   * `cleanup-confirm`: `accepted` = confirmed after revalidation, the items still allowed are executed after the ACK (per-item results in
   * `factory show`); `already-satisfied` = this plan was already confirmed; `not-applied` = refused (`reason`), nothing changed. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'cleanup-plan' | 'cleanup-confirm';
      work_id: string;
      outcome: 'accepted' | 'already-satisfied' | 'not-applied';
      reason: string | null;
      plan: ExplicitCleanupPlan | null;
    }
  /** `accepted`: the plan was recorded (nothing removed) or confirmed (executed after the receipt); `not-applied`: refused with
   * `reason`, nothing changed. */
  | TriageCleanupReceipt
  /** `accepted`: the intervention was applied as the receipt says; `not-applied`: refused, or the request had already moved on
   * by itself, with `reason`; nothing changed. */
  | TriageInterventionReceipt
  /** Ticket 31. `forget-plan`: `accepted` = plan of losses recorded (nothing deleted), `not-applied` = refused with `reason` (the plan names every refusal);
   * `forget-confirm`: `accepted` = confirmed after revalidation, executed after the ACK (result in `factory show`: the Work, or its minimal memory once
   * forgotten); `already-satisfied` = already confirmed/forgotten; `not-applied` = refused, nothing changed. */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'forget-plan' | 'forget-confirm';
      work_id: string;
      outcome: 'accepted' | 'already-satisfied' | 'not-applied';
      reason: string | null;
      plan: ForgetPlan | null;
    }
  /** Ticket 23 `repair`: `accepted` (idle Work with its own PR: enters the Work's correction at the next repair pass), `deferred` (an
   * activity, review, Question or publication is under way: recorded for the next safe activation), `already-covered` (the same request
   * is already pending in this Work: nothing duplicated), `not-applied` (refused: nothing changed). */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'repair';
      work_id: string;
      outcome: 'accepted' | 'deferred' | 'already-covered' | 'not-applied';
      reason: string | null;
      feedbackId: string | null;
      appliesAt: 'next-activation' | null;
      /** What the operator can do next (refusals name the command that applies, e.g. `update-scope` without an own PR). */
      nextStep: string | null;
    }
  /** Ticket 61 `reevaluate-publication`: `accepted` (recorded; the next discovery pass decides, result in `show`/`history`), `already-covered`
   * (a re-evaluation is already pending), `not-applied` (refused with `reason`: nothing changed). */
  | {
      kind: 'durable';
      request_id: string;
      operation: 'reevaluate-publication';
      work_id: string;
      outcome: 'accepted' | 'already-covered' | 'not-applied';
      reason: string | null;
      nextStep: string | null;
    };
export type ControlQuery =
  | { kind: 'status' }
  | { kind: 'request'; request_id: string }
  | { kind: 'access' }
  /** Ticket 29: `cursor`/`limit` page the Works (admission order) and the page is fitted to one frame; neither = the full list. */
  | { kind: 'list'; cursor?: number | undefined; limit?: number | undefined }
  | { kind: 'question'; question_id: string }
  /** Every Triage request in arrival order, metadata only. The operator views are built over it. */
  | { kind: 'triage-requests' }
  /** The operator views of the Triage requests, metadata only. `request`: a request id or a Ticket reference. */
  | { kind: 'triages'; cursor?: number | undefined; limit?: number | undefined }
  /**
   * The Retros the factory registered, in arrival order, and one of them by its identity. Never session content. `retro` reads its
   * stored report only for this view; `reportOffset` starts a later page of it when the first did not fit one frame.
   */
  | { kind: 'retros' }
  | { kind: 'retro'; retro_id: string; reportOffset?: number | undefined }
  | { kind: 'triage'; request: string }
  /** The ONLY query that returns content of a Triage: one page of an attempt's session transcript, or the Verdict text. */
  | { kind: 'triage-transcript'; triage_request_id: string; attempt?: string | undefined; offset?: number | undefined; verdict?: boolean | undefined }
  /** Ticket 29: `cursor`/`limit` page `chain.executions` of a big Work (the full view is returned when it fits one frame). */
  | { kind: 'show'; work_id: string; cursor?: number | undefined; limit?: number | undefined }
  /** Ticket 29: paginated/filtered history, logs listing, one log page and consumption (read-only). */
  | HistoryQuery
  | LogsQuery
  | LogReadQuery
  | UsageQuery;
export type DispatchReason = 'RECONCILIATION_REQUIRED' | 'EXECUTION_NOT_ENABLED';
/**
 * Ticket 26: host listing of the installation's own runtime resources taken by the composition after the exclusive lock and BEFORE the
 * storage opens (spec §5.2 boot step 3). `environments` carries the attribution the Sandbox host read from each environment's own metadata
 * (null: unreadable/foreign); `cache` the per-repository host Git cache states (`preparing`: an interrupted fetch/clone may still run);
 * `unknown` every other entry the host cannot classify. Unknown resources are never ignored to declare free capacity.
 */
export type RuntimeInventory = {
  kind: 'listed';
  observedAt: string;
  /** `adapter`: the Sandbox adapter whose storage holds the environment; absent = the first adapter of the list. */
  environments: { environment: string; workId: string | null; adapter?: string }[];
  cache: { repositoryId: number | null; state: 'idle' | 'preparing' | 'unknown'; nextStep?: string | null }[];
  unknown: string[];
  /** ADR 0011: the configured adapters whose inventory is unknown (e.g. an unreachable Lambda account): their Slots admit nothing
   * this run; the other adapters go on. */
  unavailable?: string[];
};
/** Ticket 26 Q6 `observe` facet: the complete synchronized start receipt of one invocation in the protected Records, if any. */
export type StartObservation =
  | {
      kind: 'receipt';
      receipt: { workId: string; id: string; executionId: string; invocationId: string; harness: Harness; profile?: StartProfile };
      recordedAt: string;
    }
  | { kind: 'absent'; completeness: 'complete' }
  | { kind: 'uncertain'; code: string };
/** Durable boot/live reconciliation of one interrupted Execution (spec §5.2-5.4): what was observed and decided, by which controller run. */
export type RecoveryRecord = {
  at: string;
  controllerRunId: string;
  /**
   * `review-retry-limit`: the live cessation of an Execution held REVIEWER_RETRY_LIMIT, so it never stays held waiting for the operator.
   * `start-refused`: a preparation or boot the Sandbox refused, settled live with its confirmed cessation. `unexpected-failure`: an
   * unexpected error that proved no worker started, settled live with the confirmed cessation of its boot. `planned-swap`: a swap held
   * because the cessation of its old boot was not confirmed, settled live once a later check confirmed it.
   */
  trigger: 'boot' | 'administrative-stop' | 'review-retry-limit' | 'start-refused' | 'unexpected-failure' | 'planned-swap' | 'probe';
  /** Old evidence incorporated explicitly: the phase/hold/end found, and whose origin measured the Execution. */
  found: { state: ExecutionView['state']; phase: ExecutionView['dispatch']['phase']; held: string | null; end: string | null; origin: string | null };
  cessation: { result: 'confirmed' | 'unconfirmed'; basis: string; environment: string | null; boot: string | null };
  start: { kind: 'confirmed' | 'not-started' | 'uncertain'; detail: string };
  decision: 'operational-recovery' | 'requeued' | 'administrative-continuation' | 'blocked' | 'kept' | 'settled';
  code: string | null;
  /** Ticket 27: what the Records question facet established (`absent`, `recorded:<id>`, `unresolved:<code>` after bounded retries...). */
  question?: string;
};

/** Maximum duration of one boot and the margin before it at which the boot is rotated, in seconds (a parameter of the sandbox's profile). */
export type BootDuration = { maxSeconds: number; rotationMarginSeconds: number };

/**
 * The public Sandbox lifecycle of one adapter, as Control calls it. The Work branch is the source of truth (ADR 0011): every Execution
 * ends at the preservation gate, the Builder pushes its work in progress and each boot starts from the branch commit Control names.
 */
export type SandboxPort = {
  /** Every boot is rotated before this duration ends; Control never learns which sandbox or service is behind it. */
  bootDuration: BootDuration;
  /** `recreateSeeds`: artifact seeds the operator explicitly decided to recreate (divergent copy set aside, never deleted). */
  /** `environment`: the Work's pinned declaration; a NEW environment is created from the base disk prepared for it (an existing one
   * keeps the base it was created from). `retryEnvironmentBase`: the operator's retry of a failed/incomplete base preparation. */
  prepare(input: {
    workId: string;
    configuration: unknown;
    checkout: CheckoutRequest;
    recreateSeeds?: readonly string[];
    environment?: PinnedEnvironment & { repository: string; repositoryId: number };
    retryEnvironmentBase?: boolean;
  }): Promise<PreparedWork>;
  /** `pass`: identity of the dispatch pass that reserved this Execution (correlation/evidence only). */
  /** `checkout` (ADR 0011): the boot brings the guest workspace to this commit of `origin`, on the Work branch. Control names the
   * commit from its own read of `origin`. A sandbox whose `prepare` returned no checkout also returns `seeds` (Factory material written
   * into the guest of this boot). */
  /** `reason`: `planned-swap` when this boot replaces another boot of the same Execution; absent = `start`. */
  start(input: {
    environment: EnvironmentRef;
    configuration: unknown;
    pass?: string;
    checkout?: { repository: string; installationId: number; commit: string; branch: string };
    reason?: 'start' | 'planned-swap';
  }): Promise<StartResult>;
  stop(input: { environment: EnvironmentRef; boot: BootRef; reason: string }): Promise<StopResult>;
  /** Host identity of a handed-off proposal (confined reads); required when `reviews` is composed. */
  observeProposal?(input: { environment: EnvironmentRef; round: number }): Promise<ProposalIdentity>;
  /** Host confirmation of a preserved-source authorization (confined, no-follow read: the file exists and is listed in the
   * version's sources.json). Absent = no preserved-source authorization is ever correlated. */
  verifyPreservedSource?(input: { environment: EnvironmentRef; reference: string }): Promise<{ status: 'verified' | 'invalid'; code: string }>;
  /** Sandbox `observe`; without `boot`, the environment's current boot. */
  observe?(input: { environment: EnvironmentRef; boot?: BootRef }): Promise<{ condition: string; cessationConfirmed: boolean; boot?: BootRef | null }>;
  /** The preservation gate's observation, made IN the guest of the environment's current boot by a fixed program
   * the host runs (workspace state, stash, HEAD and `ls-remote` of the Work branch). With `workflowsBase` (the repository does
   * not let the Factory change workflows; the Execution's base commit) it also counts the workflow paths of the commits the push would send. */
  preservationGate(input: {
    environment: EnvironmentRef;
    boot: BootRef;
    repository: string;
    installationId: number;
    branch: string;
    workflowsBase?: string | undefined;
  }): Promise<PreservationObservation>;
  /**
   * The Factory's own checkpoint of an environment that is still alive: a fixed program run IN the guest of `boot` that commits what the
   * Builder left uncommitted (tracked changes, untracked files Git does not ignore, stash entries) under the Factory's identity and
   * pushes that commit to the Work branch, leased on `lease` as the correction push is (null: without force). With nothing left
   * uncommitted it pushes HEAD as it is, with no commit of the Factory, and the outcome names the commits of the Builder that push
   * published (`commits`) and whether the published commit is the Factory's own (`automatic`). `credential` is the Builder's grant in
   * force; the adapter delivers it to that one command through the process environment and keeps it nowhere. A secret in the content, or
   * in the commits of HEAD that `published` (a commit known on origin; null: none) does not contain, refuses the checkpoint before
   * anything is committed; a stash entry that does not apply on top of it is left out of it and named in the outcome (`unkept`).
   */
  checkpoint(input: {
    environment: EnvironmentRef;
    boot: BootRef;
    repository: string;
    branch: string;
    lease: string | null;
    published: string | null;
    credential: { readonly token: string };
  }): Promise<CheckpointOutcome>;
  /** What a dropped tool channel left unconfirmed on one boot. Read before the Execution's end is recorded and again before its boot
   * is stopped; the result is recorded durably. */
  channelReport(input: { environment: EnvironmentRef; boot: BootRef }): Promise<ChannelReport>;
  /** What the boots of one environment consumed, as the sandbox reports it (seconds, size label, reasons; its own
   * unit). Read for inspection only; Control sums and shows it and never derives a duration or a price. Absent = the installation's
   * sandbox has no such report and the usage view is unchanged. */
  usage?(input: { environment: EnvironmentRef }): Promise<BootUsageReport>;
  /** Builds of the environment base per environment key, for the installation usage view. Absent = not shown. */
  environmentBuilds?(): Promise<EnvironmentBuildReport>;
  /**
   * Resolves when the sandbox CONFIRMED that the environment of this boot ended on its own (`null` once `signal`
   * aborts). Asked for the boot of a running Execution. How and how often the
   * sandbox observes is its own business: Control never learns an interval and keeps no watchdog over silent work.
   */
  awaitEnvironmentEnd(input: {
    environment: EnvironmentRef;
    boot: BootRef;
    signal: AbortSignal;
  }): Promise<{ reason: string | null; terminatedAt: string | null } | null>;
  /**
   * Half the rotation margin is left and the call of this invocation has not returned: the sandbox interrupts
   * it (the call then answers as one whose result is not known). Absent or
   * `unavailable` = nothing is interrupted, and the boot ends with whatever the gate did not accept (the loss path).
   */
  interruptCalls?(input: {
    environment: EnvironmentRef;
    boot: BootRef;
    invocationId: string;
  }): Promise<{ status: 'interrupted'; calls: number } | { status: 'unavailable'; code: string }>;
};
/** One Sandbox adapter of the installation (ADR 0011): its name, its Slots, its configuration (interpreted by Sandbox only) and its port. */
export type SandboxAdapterPort = { adapter: string; capacity: number; configuration: unknown; sandbox: SandboxPort };
/** The execution ports with the installation's Sandbox adapters as an ordered list, in the order of preference. */
export type AdapterExecutionPorts = Omit<ExecutionPorts, 'sandbox' | 'configuration' | 'capacity'> & {
  sandboxes: readonly SandboxAdapterPort[];
  /**
   * The Sandbox module's reconciliation port as the periodic probe of an Unconfirmed start calls it: the same per-adapter
   * reconciliation (`reconcileRuntime`), in its probe mode (it closes an unanswered start only when the inventory proves nothing of the
   * installation running unaccounted or unverifiable, and never stops or removes a Sandbox). Absent: no probe is composed.
   */
  reconcile?(input: { adapter: string; workIds: readonly string[] }): Promise<RuntimeProbe>;
};
/**
 * Injected execution boundaries: public Sandbox lifecycle, Workers activation and the Builder credential projection, bound to
 * ONE Sandbox adapter. Internal to Control (`adapterPorts`, `onAdapter`): the composition hands `AdapterExecutionPorts`, the only form.
 */
export type ExecutionPorts = {
  sandbox: SandboxPort;
  workers: {
    activate(
      invocation: Invocation,
      delivery?: ActivationDelivery,
      events?: ActivationEvents,
    ): Promise<{
      worker: string;
      started: Promise<{
        receipt: { workId: string; id: string };
        invocation: { executionId: string; invocationId: string };
        harness?: Harness;
        profile?: StartProfile;
      }>;
      completed: Promise<WorkerCompletion>;
      /** Builder with a handoff policy: next suspended handoff, or null once the worker completed. */
      handoffs?: { next(): Promise<HandoffEvent | null> };
      close(): void;
    }>;
    /** Q6 `deliver`: renewed transient credential or its withdrawal, or (ticket 12) the review results, to the CURRENT Builder; never
     * persisted, not proof of consumption. */
    deliver(worker: string, directive: WorkerDirective): Promise<DeliveryResult>;
    /** The review context of one attempt of a round, written exclusively by the CURRENT Builder's host (suspended for review)
     * through its own binding; answers the path and sha256 of the file. Absent: no context can be written, so no reviewer launches. */
    writeReviewContext?(worker: string, input: { round: number; attempt: number; content: string }): Promise<ReviewContextWrite>;
    /** Q6 `observe` (ticket 11): whether a preserved Builder session can be continued by the planned next Builder activation. Absent: replaced. */
    observe?(input: {
      workId: string;
      executionId: string;
      invocationId: string;
      session: WorkerSessionRef;
      next: Pick<Invocation, 'skillPack' | 'copyOutput' | 'editSourceMaxBytes'> & { handoff: boolean; ticket?: boolean };
    }): Promise<{ session: SessionObservation; limitations: string[] }>;
    /** `observe`, left-session facet: the session a Builder invocation left in `boot` when an administrative stop ended it without
     * its completion, with the profile of `launch`; null when none can be attributed to that invocation (never a guess). */
    observeLeftSession?(input: {
      workId: string;
      boot: string;
      executionId: string;
      invocationId: string;
      launch: Pick<Invocation, 'skillPack' | 'copyOutput' | 'editSourceMaxBytes'> & { handoff: boolean };
    }): Promise<WorkerSessionRef | null>;
    /** Ticket 26 (Q6 `observe`, receipt facet): the protected start receipt of an invocation, without notification and without rerunning. */
    observeStart?(input: { workId: string; executionId: string; invocationId: string }): Promise<StartObservation>;
    /** Ticket 28 — Q6 `observe`, opinion facet: the complete opinion record a reviewer invocation preserved before its notification.
     * Absent = a reviewer outcome without its opinion is never recovered from Records (it stays a failure). Not proof of cessation. */
    observeOpinion?(input: { workId: string; executionId: string; invocationId: string }): Promise<OpinionObservation>;
    /** Ticket 27 — Q6 `observe`, question facet: the complete `ask_user` request a Builder invocation preserved before its notification/ACK.
     * Absent = a Question whose notification and completion were both lost stays only in Records (the Execution then recovers as a failure). */
    observeQuestion?(input: { workId: string; executionId: string; invocationId: string }): Promise<QuestionObservation>;

    /** The notes facet of `observe`: the Notas do Builder the Builder invocations of one Execution preserved in the Work's Records, read
     * when the Execution ends. Absent = no note is read (a composition without the facet records none). */
    observeBuilderNotes?(input: { workId: string; executionId: string }): Promise<BuilderNotesObservation>;

    /** Ticket 29 — Q6 `observe`, usage facet: model usage entries of ONE preserved session (Builder `ref`+`sha256`, or a reviewer's recorded
     * session `file`), read-only and confined; absent = usage is `unavailable` (never zero). Not an invoice. */
    observeUsage?(input: {
      workId: string;
      /** The boot of the Execution the session belongs to (the session must lie in its runtime tree). */ boot: string | null;
      /** `copy` = the Work's Records session copy `sessions/<name>.jsonl`, verified against `sha256`; `usage` = the hash of
       * the copy of its Claude Code worker's usage record, measured instead of the session. */
      session:
        | { ref: string; sha256: string }
        | { file: string }
        | { copy: { workId: string; name: string; sha256: string; usage?: { sha256: string } } }
        /** Acceptance finding A7: the session a Builder invocation left in `boot` without returning it (a lost boot); read unverified. */
        | { invocation: { executionId: string; invocationId: string } };
    }): Promise<UsageObservation>;
  };
  /** Ticket 29 — `Records.read(selection)` for inspection: listing of a Work's protected captures and one bounded page of one of them.
   * Absent = logs are `unavailable` (never an empty list). Read-only. */
  records?: RecordsInspectionPort;
  /** Ticket 12: when composed, the Builder hands off for parallel Standards/Spec reviews inside the SAME Execution/Slot/boot.
   * Ticket 13 `rounds.max`: repeated captures per Builder activation (handoffs with treatments/gates plus the Host's closing capture),
   * exemptions (unchanged content, identical commit) and the end-of-Execution verification. Absent = the single ticket 12 round.
   * PRODUCTION COMPOSITION (`composeProductionExecution`) passes `rounds: productionProfile.reviewRounds` (`{ max: 4 }`) so findings and
   * gates are treated without a new Execution. */
  reviews?: {
    reviewer: Pick<Invocation, 'modelBudget' | 'imageSourceMaxBytes'>;
    rounds?: { max: number };
    /** Ticket 28: partial review recovery — a failed reviewer (known cessation, transient failure, unchanged proposal) is re-obtained alone
     * under the same round, drawing on the Work's `recoveries` counter with the persisted 5/15/45 s waits; a lost notification is recovered
     * from the reviewer's complete protected record; a recovery Execution carries the valid opinions of its interrupted round when the
     * proposal identity and context are unchanged. Absent = tickets 12/13 behaviour (no reviewer retry). Production composes it. */
    partialRecovery?: boolean;
  };
  credentials: BuilderCredentials;
  /** Local monotonic clock of live Execution duration/timeout (default `performance.now()`); separate from the polling clock. Tests substitute it. */
  clock?: PollingClock;
  /**
   * Calendar clock of the persisted recovery waits and of credential renewal deadlines (default `Date.now()`); never the monotonic clock.
   * `sleep` waits for a renewal deadline and rejects when `signal` aborts (default a real timer). Tests substitute both.
   */
  calendar?: { now(): number; sleep?(ms: number, signal: AbortSignal): Promise<void> };
  /** Renew a Builder grant this many seconds before its expiresAt while the activity stays authorized (default 600). */
  credentialRenewal?: { beforeExpirySeconds: number };
  /** Sandbox configuration as configured (interpreted by Sandbox only). */
  configuration: unknown;
  /** Slot capacity (configuration `concurrency`). */
  capacity: number;
  /** Host Builder policies applied to every initial Builder invocation. */
  builder: Pick<Invocation, 'skillPack' | 'modelBudget' | 'copyOutput' | 'editSourceMaxBytes' | 'imageSourceMaxBytes'>;
  /** the credential of the Builder's Harness (its `credentialFile`); a quota wait is this credential's. Absent: one unnamed credential. */
  builderCredential?: string;
  /** the credential of each Reviewer's Harness, as `builderCredential`: a quota wait of it holds the Executions and review rounds that use it. */
  reviewerCredentials?: Partial<Record<ReviewerRole, string>>;
  /** Ticket 17: removal of OWN environments and preservation of their evidence after a confirmed delivery. Absent = no environment cleanup. */
  cleanup?: CleanupPorts;
};
/**
 * A Harness wait (a used-up quota, or a rate limit of the provider with the quota left): the reset the Harness gave (null: none) and the
 * credential it holds (null: the unnamed one). `streak`, of a rate limit only: how many rate limits of that credential came right before it.
 */
export type HarnessWait = { resetsAt: string | null; credential: string | null; streak?: number };
export type CredentialWithdrawal =
  'ended' | 'external-wait' | 'cancelled' | 'held' | 'refused' | 'owner-stopped' | 'controller-restart' | 'timeout' | 'delivered';
/**
 * One budget counter of a Work (spec §4.4): the limit captured from the repository configuration at admission, explicit grants, the
 * consumptions (each one confirmed start) and the single Execution holding an atomic reservation (null when none).
 */
export type BudgetCounter = { limit: number; granted: number; consumed: number; reserved: string | null };
/** Explicit, auditable grant (spec §4.4/§11.3): never a counter reset; before/after keep the history. */
export type BudgetGrant = {
  at: string;
  request_id: string;
  /** `local-cli`: `factory grant`; otherwise a `continue` answer to the Factory's budget Question, from where it was answered. */
  origin: 'local-cli' | 'github-comment' | 'jira-comment';
  /** A `continue` answer: the Question it answered and who answered it. */
  answer?: { questionId: string; author: NonNullable<QuestionView['answer']>['author'] };
  counter: 'corrections' | 'recoveries' | 'continuations';
  amount: number;
  before: BudgetCounter;
  after: BudgetCounter;
};
/**
 * The cost ceiling of a Work, in whole dollars of the SDK's catalog estimate, fixed at admission with the rest of the Budget: the limit the
 * repository configuration gave, plus every whole ceiling a `continue` granted, with the history of each grant. What was spent is never
 * stored here: it is summed from the activities the Work already observed, so a grant can never reset it.
 */
export type BudgetCost = {
  limitUsd: number;
  grantedUsd: number;
  grants: BudgetCostGrant[];
};
/** What `factory grant` adds to: one of the three counters, or whole dollars of the cost ceiling. */
export type GrantCounter = 'corrections' | 'recoveries' | 'continuations' | 'cost';
/**
 * The cost counter of a Work as the views present it: the ceiling fixed at admission and every whole ceiling granted to it, against the
 * spend measured from the activities the Work already observed. `null` in a view means the Budget has no ceiling at all (recorded before
 * the ceiling existed, or never given one): nothing about cost stops that Work, and nothing about cost protects it either.
 */
export type CostCeilingView = {
  limitUsd: number;
  grantedUsd: number;
  /** The ceiling in force: the limit fixed at admission plus every granted ceiling. */
  ceilingUsd: number;
  /** The measured spend; a lower bound when `measurement` is `partial`. */
  spentUsd: number;
  /** How much the ceiling still covers (never negative), against that same measurement. */
  availableUsd: number;
  measurement: UsageMeasurement;
  /** The ceiling does not protect the Work: some activity of it has no cost measurement, so the spend shown is a lower bound. */
  ceilingWithoutMeasurement: boolean;
};
/** One granted ceiling; the spent figure is the measurement of that moment, kept for the audit. */
export type BudgetCostGrant = {
  at: string;
  request_id: string;
  origin: 'local-cli' | 'github-comment' | 'jira-comment';
  answer?: { questionId: string; author: NonNullable<QuestionView['answer']>['author'] };
  amountUsd: number;
  spentUsd: number;
};
/**
 * What the ceiling refused: the measurement taken in the admission commit that did not charge the next Execution. `measurement` is
 * `unavailable` when no activity of the Work could be measured, and `partial` when at least one could not: the figure is then a lower bound.
 */
export type CostMeasurement = {
  at: string;
  usd: number;
  ceilingUsd: number;
  measurement: 'complete' | 'partial' | 'unavailable';
  unmeasured: number;
};
/** Corrections and operational recoveries, separate (spec §4.4). Changing the YAML later neither erases exhaustion nor replaces a grant. */
export type WorkBudget = {
  corrections: BudgetCounter;
  recoveries: BudgetCounter;
  /** Ticket 48: continuations after a Builder budget end WITH Host-observed progress (5 per Work, grantable); absent on earlier records. */
  continuations?: BudgetCounter;
  /** The cost ceiling; absent on a Budget recorded before it existed, which therefore never exhausts it. */
  cost?: BudgetCost;
  source: { kind: 'repository-configuration'; repository: string; recordedAt: string };
  grants: BudgetGrant[];
};
/**
 * Budget charge of one Execution: `reserved` in the "Admitir Execução" commit, `consumed` once in "Confirmar início", `released` when non-start
 * is proven; an uncertain start keeps `reserved`. `preserved`: a continuation of a correction already charged (question/answer).
 */
export type ExecutionCharge = {
  kind: 'none' | 'correction' | 'recovery' | 'continuation' | 'contact-loss';
  correctionId: string | null;
  counter: 'corrections' | 'recoveries' | 'continuations' | null;
  state: 'none' | 'reserved' | 'consumed' | 'released' | 'preserved';
  settledAt: string | null;
};
/**
 * Duration/timeout evidence of one Execution (spec §5.7). Elapsed values are measured on the monotonic clock of ONE controller process
 * (`origin`) from the confirmed start; they are never compared with another process's origin. Calendar instants are presentation/audit only.
 */
export type ExecutionTiming = {
  timeoutSeconds: number | null;
  clock: 'controller-monotonic';
  origin: string | null;
  startedAt: string | null;
  lastActivity: { at: string; elapsedMs: number; event: string } | null;
  duration:
    | { kind: 'measured'; elapsedMs: number; endedAt: string }
    /** After a restart: proven at least `provenMs` (last durable observation); the calendar difference is an estimate, not proof. */
    | { kind: 'lower-bound'; provenMs: number; calendarEstimateMs: number | null; reconciledAt: string }
    | null;
  timeout: { reachedAt: string; elapsedMs: number; evidence: 'measured' | 'lower-bound' } | null;
  overrun: 'not-applicable' | 'within' | 'proven' | 'not-excludable' | null;
};
/** Token-free durable record of one known grant. `risk` explains what a revocation could not settle (e.g. value lost after a crash). */
export type CredentialGrantRecord = {
  requestedAt: string;
  outcome: 'requested' | 'issued' | 'failed' | 'unknown' | 'not-attempted';
  code: string | null;
  metadata: BuilderGrantMetadata | null;
  revocation: RevocationResult['kind'] | null;
  revocationCode: string | null;
  risk: string | null;
  /** Durable intent written BEFORE the revocation request: a crash afterwards is reported as an attempted revocation of unknown outcome. */
  revocationAttemptedAt: string | null;
};
/** Durable Execution record (spec §3.2-3.4/5.3): identity, Slot, dispatch intent/phase, start receipt consumption and end. No secret. */
export type ExecutionView = {
  /** `recovery`: a NEW activation after an accepted answer (new boot, new session) with an explicit recovery instruction (spec §5.5). */
  executionId: string;
  invocationId: string;
  mode: 'initial' | 'recovery';
  state: 'reserved' | 'started' | 'ended' | 'held' | 'released';
  /** The Sandbox adapter this Execution runs on (ADR 0011), recorded with its Slot at admission; every Sandbox operation of the Execution
   * goes to it. Absent on an Execution recorded before storage format 5: never inferred. */
  adapter?: string;
  /** The commit of the Factory definition this Execution fixed at its dispatch: every activation of it, its Reviewers included,
   * uses that composition until it ends. Absent on an Execution recorded before this change: never inferred. */
  definitionCommit?: string;
  slot: { held: boolean; capacity: number; reservedAt: string; releasedAt: string | null };
  admission: {
    attemptId: string;
    evaluationId: string;
    authorizationObservedAt: string;
    activationAttemptId: string | null;
    activationEvaluationId: string | null;
  };
  dispatch: {
    intent: 'prepare-start-activate';
    phase: 'reserved' | 'prepared' | 'booted' | 'activation-requested' | 'started' | 'completed' | 'stopped';
    environment: string | null;
    boot: string | null;
    updatedAt: string;
  };
  request: {
    ticket: string;
    repository: string;
    base: string;
    branch: string;
    baseCommit: string | null;
    checkout: string | null;
    promptSha256: string | null;
    /** Jira ticket 04: the Card's text read by the controller at dispatch (the Builder has no Jira access); data for the Builder, never instructions. */
    ticketContent?: TicketContent;
    /** The selected comments of a GitHub issue (the Builder reads the issue itself; a Jira Card carries them in `ticketContent`). */
    ticketComments?: TicketComments;
    /** The title and body of a GitHub issue as the controller read them with the Work's first Execution (v1); only the Reviewers receive them. */
    ticketIssue?: TicketIssueText;
    skillPack: { name: string; manifestSha256: string } | null;
    /** Ticket 44: identity of the environment base this Execution's environment was created from (declaration hash + resolved manifest). */
    environment?: EnvironmentBaseIdentity | null;
    policies: Pick<Invocation, 'skillPack' | 'modelBudget' | 'copyOutput' | 'editSourceMaxBytes' | 'imageSourceMaxBytes' | 'builderBudget'> & {
      mcp?: NonNullable<Invocation['mcp']>;
    };
    /** The repository's Reviewer budget adjustment as reserved with this Execution, for its every Reviewer attempt (absent: the release's;
     * outside `policies`, so a change of it never replaces the Builder's session). */
    reviewerBudget?: NonNullable<Invocation['reviewerBudget']>;
    /** Ids of the MCP Profiles active for the Builder of this Execution (absent: none, and in older records). */
    mcpProfiles?: string[];
    /** Resumption basis (re-checked in the admission commit): the previous Execution and what authorizes the new activation — its answered
     * Question and/or concrete scope updates. `NEW_BOOT_REPLACEMENT_SESSION` is the ticket-10 record of an answered Question. */
    resume?: {
      previousExecutionId: string;
      questionId: string | null;
      answerSha256: string | null;
      scopeUpdateIds?: string[];
      /** `HUMAN_CHANGE_INCORPORATION`: the reconciliation the Factory starts by itself for a human change; `RECONCILIATION_AUTHORIZED` is
       * kept only as older records wrote it (a reconciliation an operator's answer authorized). */
      reason:
        | 'QUESTION_ANSWERED'
        | 'SCOPE_UPDATED'
        | 'NEW_BOOT_REPLACEMENT_SESSION'
        | 'PUBLICATION_REQUESTED'
        | 'HUMAN_CHANGE_INCORPORATION'
        | 'RECONCILIATION_AUTHORIZED'
        | 'REPAIR_REQUESTED';
    } | null;
    /** Ticket 22: the repair of a correction opened by effective impediments of the own PR (its reasons and evidence, revalidated before
     * admission); the Builder's push still happens only in a later publication activation with an explicit lease. */
    repair?: RepairRequest | null;
    /** A reconciliation Execution incorporating ONE concrete remote divergence (a human change on the Work branch), with the expectation
     * and the remote tip to incorporate captured BEFORE preparation; never a renewal of scope or budget. */
    reconciliation?: ReconciliationRequest | null;
    /** Ticket 14: a publication activation requested by Control after discovery found no own pull request. It carries exactly the
     * verified commit, the Work's branch/base, the correlation marker and the remote expectation (lease) observed BEFORE preparation. */
    publication?: PublicationRequest | null;
    /** Scope updates bound to this Execution at admission (delivered in its first prompt; `delivered` once its start is confirmed). */
    scopeUpdateIds?: string[];
    /**
     * v2 ticket 06 (Operator decision 1A): set at admission when the sandbox declares no persistent disk. The verified commit exists only in
     * the guest of the boot that produced it, so THIS Execution publishes it in the same boot (a publication activation after the
     * verification) and its grant has write access (purpose `builder-publish`); the Builder Host still refuses every push outside the one
     * leased push of that activation. Absent: the MVP flow (a separate publication Execution on the preserved workspace).
     */
    publishInBoot?: true;
    /** Session decision of a resumed Builder (spec §5.5/§6.1): `continue` the previous compatible session, or `replace` it with the reason. */
    session?: { mode: 'continue' | 'replace'; reason: string; previousExecutionId: string; previous: WorkerSessionRef | null; decidedAt: string } | null;
  };
  credential: BuilderGrantMetadata | null;
  /** Initial grant: durable issuance intent BEFORE the call, then outcome, token-free metadata and revocation result. Never the token. */
  credentialIssuance: CredentialGrantRecord | null;
  /** Renewals (ticket 20): each a NEW issuance for the same authorized activity, delivered to new commands only. */
  credentialRenewals: (CredentialGrantRecord & { sequence: number; delivery: 'delivered' | 'failed' | 'not-delivered' | null })[];
  /** Activity credential lifecycle: withdrawn on end/external wait/cancellation/hold/owner stop/restart; no delivery or renewal after it. */
  credentialLifecycle: {
    state: 'none' | 'active' | 'withdrawn';
    withdrawnAt: string | null;
    reason: CredentialWithdrawal | 'legacy-unknown' | null;
    renewal: 'enabled' | 'stopped';
    renewalStop: string | null;
    /** Result of the withdraw-credential directive to a live worker: 'withdrawn' or a failure code; null when not sent. */
    workerNotice: string | null;
  };
  /** `harness`: the start receipt's (absent on a receipt recorded before the Harness existed: the Pi). `profile`: the runtime, model and kind of
   * credential it ran (absent on an older receipt). */
  start: { receiptId: string; confirmedAt: string; harness?: Harness; profile?: StartProfile } | null;
  /** `question`: the activation ended after a durable Question (its id; `code` when the request content was lost and no Question exists). */
  end: {
    at: string;
    outcome: 'completed' | 'failure' | 'question' | 'timeout' | 'stopped';
    code: string | null;
    cessation: 'confirmed' | 'unconfirmed' | 'not-attempted';
    questionId?: string | null;
    /** Host-observed preserved Builder session (ticket 11); null/absent = not recorded. */
    session?: WorkerSessionRef | null;
    /** The failed Builder's worker ended before its session file existed (Host-observed): there is no session to measure. */
    sessionAbsent?: true;
    /** The interruption cause the Builder's worker knew (the code is unchanged); absent = unknown, never invented. */
    cause?: InterruptionCause;
    /** Calls per MCP server the Builder's worker reported, every activation of the Execution summed; names and counts only. Absent: none reported. */
    mcpCalls?: Record<string, number>;
    /** a request of the Builder's Harness ran in the subscription's paid overage, in some activation of the Execution. */
    overage?: true;
    /** the quota or rate limit that ended it: the reset the Harness gave (null: none) and the credential of the role it stopped. */
    quota?: HarnessWait;
    /** the Harness credentials the Execution used (its Builder's and, once it reviewed, its Reviewers'): an end without a 429 starts their
     * run of rate limits over. Absent: not recorded. */
    credentials?: (string | null)[];
  } | null;
  /** `detail` (ticket 50): what the Sandbox said about the refusal (changed identity fields, divergent seed file). */
  /** `quota`: a hold by `WORKER_HARNESS_QUOTA_LIMIT` or `WORKER_HARNESS_RATE_LIMIT` in a review round, the reset and credential its wait takes. */
  held: { code: string; phase: string; at: string; nextStep: string; detail?: string; quota?: HarnessWait } | null;
  completion: { automatic: false; reason: string };
  /** Review rounds of this Execution; absent when reviews are not composed. Reviewers never hold a Slot of their own.
   * `firstRound` continues the round numbers of earlier Executions of the Work; `verification` is Control's presence/correlation
   * check of opinions and treatments over the final captured content (never a semantic certification); the declared gates are recorded as
   * the Builder's declaration, never verified. */
  review?: { rounds: ReviewRoundView[]; firstRound?: number; verification?: VerificationView | null };
  /** Ticket 19 (absent on earlier records): budget charge and duration/timeout evidence of this Execution. */
  charge?: ExecutionCharge;
  timing?: ExecutionTiming;
  /** Ticket 26: reconciliations of this Execution after an interruption (boot or administrative stop), oldest first. */
  recovery?: RecoveryRecord[];
  /** Ticket 27: ask_user requests the Control REFUSED live (validation, Work not current, stale Execution, conflict): honored at boot (never re-recorded from Records). */
  questionRefusals?: { questionId: string; code: string; at: string }[];
  /** Ticket 41: the Builder request preserved in Records that boot reconciliation found but could not read intact (ticket 27: partial,
   * multiple, unreadable, conflicting) and that blocked this Execution's recovery; `override` is the operator's explicit, audited decision.
   * Acceptance finding A9: also the blocking failure this Execution returned (`cause: 'returned-failure'`). */
  blockedRequest?: BlockedRequestView;
  /** Ticket 51: the operator's explicit, audited decision on this Execution's REVIEWER_RETRY_LIMIT (a new review round, or cancel). */
  reviewRetryLimit?: ReviewRetryLimitDecisionView;
  /** Ticket 50: the boot/preparation refusal that blocked this (never started) Execution's recovery and the operator's explicit retry. */
  blockedStart?: BlockedStartView;
  /** Ticket 26: basis of an Execution that follows an interrupted one (operational recovery or continuation after a clean stop). */
  /** Ticket 48: `BUDGET_CONTINUATION` = the previous Builder ended its budget WITH Host-observed progress (charged to `continuations`). */
  interruption?: { previousExecutionId: string; reason: 'OPERATIONAL_RECOVERY' | 'ADMINISTRATIVE_STOP' | 'BUDGET_CONTINUATION'; code: string } | null;
  /** Ticket 48: the Host's fingerprint of the Work's checkout when this Execution was prepared and, after a budget end, when its boot ceased,
   * with the progress decided from them (never from the model's claim). */
  checkout?: { atStart: CheckoutFingerprint | null; atEnd?: CheckoutFingerprint | null; progress?: BudgetEndProgress | null };
  /**
   * v2 ticket 06 (Operator decision 2a): without a persistent disk there is no checkout on the host to fingerprint. The tip of the Work
   * branch on `origin` as Control read it before the boot and, after a budget end, after the boot ceased; "progress" is that tip having
   * advanced (the only progress that survives the boot). `startCommit`: the commit Control named to the boot's clone.
   */
  origin?: { atStart: OriginObservation; startCommit: string; atEnd?: OriginObservation | null };
  /**
   * v2 ticket 08 (V2-11): the boot of the last Builder-session activation of this Execution (the implementation session; the gate
   * correction and the in-boot publication are other sessions of the same boot). "The last boot the session saw" of a Work is the newest
   * of these (`lastSessionBoot`); the fixed notice is due when the next activation happens in another boot.
   */
  sessionBoot?: string;
  /** v2 ticket 08 (V2-11, decision 3D): the fixed notice this Execution's first prompt started with, as facts (the text is in the prompt). */
  bootNotice?: BootNoticeRecord;
  /**
   * v2 ticket 06 (Operator decision 1A): the publication activation of THIS Execution, in the boot that verified the content: its own
   * invocation, the verified commit, the lease expectation and how it ended. The attempt is also recorded in the Work's publication.
   */
  inBootPublication?: {
    invocationId: string;
    head: string;
    branch: string;
    expectedRemote: BranchObservation;
    pullRequest: number | null;
    requestedAt: string;
    outcome?: { at: string; status: 'completed' | 'failure' | 'not-started'; code: string | null };
    /**
     * The session the publication left, as the responses of its Description gate left it (the working session is the end's): its usage
     * is the Work's. Absent on a publication recorded without it, whose session is looked up by its invocation in the boot.
     */
    session?: WorkerSessionRef | null;
    /** The Description gate of this publication, as {@link DescriptionGateView} records it. */
    descriptionGate?: DescriptionGateView;
  };
  /**
   * The Description gate of the publication THIS Execution carries out in an Execution of its own (a publish-only Execution): every refusal
   * of the description of the own pull request Control recorded, in order, with the Builder activation it was returned to, and the block of
   * three refusals in a row. Its count belongs to this publication, so a later publication Execution counts from zero.
   */
  publicationDescriptionGate?: DescriptionGateView;
  /**
   * v2 ticket 07 (V2-05..V2-07): the preservation gate of THIS Execution before it returned control: every check Control made, in order,
   * and the Builder activation each refusal was returned to. Three refusals in a row hold the Execution with the last diagnostic.
   */
  preservationGate?: {
    occasion: PreservationOccasion;
    attempts: {
      at: string;
      outcome: 'accepted' | 'refused';
      code: string | null;
      detail?: string;
      commit?: string;
      /** A refusal: the origin tip Control read and leased the correction push on (never captured again in the same return of control). */
      lease?: string;
      /** An acceptance: HEADs refused earlier in the same return of control that the accepted commit does not contain (lost work, visible). */
      discarded?: string[];
      /** The Builder activation (own invocation, same boot) the refusal was returned to, and how it ended. */
      correction?: GateCorrectionView;
      /**
       * Where no Builder session was left to be asked, the Factory's own checkpoint of what this refusal found: the commit it published
       * (with the `detail` of what it left out, if anything; `automatic` when the Factory made it; `commits`, the Builder's commits the same
       * push published that no review round approved), or why it did not (`code`, and the `detail` a refusal gives, which never carries the
       * secret).
       */
      checkpoint?: {
        status: 'pushed' | 'refused' | 'unavailable';
        commit?: string;
        automatic?: true;
        commits?: string[];
        code?: string;
        detail?: string;
      };
    }[];
  };
  /**
   * Final review, must-fix 1 (V2-17): what Control's single check found right before it ended `boot` itself (a failure, a timeout, a stop
   * of the controller). `published`: clean and on `origin` (also in `preservationGate`); `nothing-unpublished`: a clean workspace at the
   * commit the boot cloned; `unpublished`: a loss, with its reason. Read by the reconciliation when the end could not be settled live.
   */
  bootEndCheck?: {
    at: string;
    boot: string;
    outcome: 'published' | 'nothing-unpublished' | 'unpublished';
    reason: string | null;
    /** `unpublished`: the cause the boot loss records, the refusal code with its observation code. */
    cause?: string;
  };
  /** v2 ticket 11 (V2-21): tool calls of this Execution that started and whose result never arrived (the channel dropped), as the sandbox
   * reported them. Their effects may have happened; a substitute session is told of them and never repeats one by assumption (V2-19). */
  indeterminateEffects?: IndeterminateEffectRecord[];
  /**
   * v2 ticket 10 (V2-15): the sandbox confirmed that the environment of this Execution's boot ended on its own while the activation ran.
   * Control then ended the activation (`end.code` = `SANDBOX_ENVIRONMENT_ENDED`). `reason` is what the sandbox reported, as given.
   */
  environmentEnd?: { at: string; boot: string; reason: string | null; terminatedAt: string | null };
  /**
   * v2 ticket 09 (V2-10, V2-13): the planned boot swaps of THIS Execution, in order. A swap keeps the Work, the Execution, the Slot, the
   * timeout clock and the Builder session; only `dispatch.boot` changes (and `invocationId`, the Builder activation that continues the
   * session in the new boot). It never consumes an operational recovery.
   */
  swaps?: BootSwapRecord[];
};
export type BootSwapRecord = {
  fromBoot: string;
  dueAt: string;
  /** The Builder activation that yielded for this swap (the working session). */ yieldedInvocationId: string;
  /** Half the margin was reached before the call in flight returned: the sandbox was asked to interrupt it. */ interrupted: boolean;
  /** The swap notice: its own activation of the SAME session in the old boot, recorded before its launch, and how it ended. */
  notice?: { invocationId: string; status?: 'completed' | 'failure' | 'question' | 'not-started'; code?: string | null };
  /** The Builder activation that continues the session in the new boot, recorded before its launch. */
  continuation?: { invocationId: string };
  /** Operator decision 5: the service refused the start of the new boot for capacity; the swap waits and tries again inside the Execution (the latest wait). */
  startWait?: { code: string; detail: string | null; attempt: number; waitSeconds: number; at: string };
  /**
   * `swapped`: gate accepted at `commit`, cessation of `fromBoot` confirmed, `toBoot` started. `lost`: the old boot ended before the gate
   * accepted (the loss path). `blocked`: V2-14. `held`: the gate or the cessation left the Execution held. `failed`: the new boot could
   * not be started or continued (`code`).
   */
  outcome?: { at: string; status: 'swapped' | 'lost' | 'blocked' | 'held' | 'failed'; code: string | null; commit?: string; toBoot?: string };
};
/** v2 ticket 06: the Work branch tip on `origin` from Control's own read, or why it is not known. */
/** v2 ticket 07 (V2-05): where the gate applies. `question`: a Question to the human; `ci-wait`: the Execution completed and the waits on
 * GitHub follow (CI, readiness); `planned-swap` (ticket 09) and `substitute-end` (ticket 13) call the same gate. */
/** `boot-end`: the one non-correcting check before Control itself ends a boot outside a return of control (failure, timeout, stop). */
export type PreservationOccasion = 'question' | 'ci-wait' | 'planned-swap' | 'substitute-end' | 'boot-end';
/**
 * v2 ticket 07 (V2-06/V2-08): the last commit the gate confirmed on `origin` for this Work (the guest's `ls-remote` AND Control's own
 * read agreed with the guest's HEAD on a clean workspace). The next boot resumes from it. `heads`: every commit confirmed so far (bounded),
 * the Factory's own history on the Work branch besides its publication attempts.
 */
export type PreservationView = {
  commit: string;
  branch: string;
  confirmedAt: string;
  executionId: string;
  boot: string;
  occasion: PreservationOccasion;
  heads: string[];
  /** The confirmed commit is the Factory's own automatic checkpoint of work the Builder left uncommitted: possibly incomplete. */
  checkpoint?: true;
  /**
   * A checkpoint published these commits of the Builder (bounded, oldest first): no review round approved them, and the next boot that
   * starts from `commit` is told so.
   */
  unreviewed?: string[];
};
/** `cause`: the GitHub failure behind a read that did not conclude; `waitSeconds`: the window GitHub gave when its rate limit refused it. */
export type OriginObservation = BranchObservation | { state: 'unknown'; code: string; cause?: string; waitSeconds?: number };
/**
 * v2 ticket 09 (V2-10, V2-14): one ended boot of a Work on a sandbox without a persistent disk, as Control recorded it: why it began and
 * ended, and the Work branch tip on `origin` (Control's own reads) when it started and when it ended. `end`: `planned-swap`, `loss`, or
 * `end` for every ordinary return of control.
 */
export type BootLedgerEntry = {
  boot: string;
  executionId: string;
  begin: 'start' | 'planned-swap';
  end: 'planned-swap' | 'loss' | 'end';
  startTip: OriginObservation;
  endTip: OriginObservation;
  at: string;
  /** A `loss`: the refusal of the preservation gate, with the observation code when there is one, or the code the boot ended with. */
  cause?: string;
};
/** `commits`: how many commits the notice named as new since `confirmed` (the gate-confirmed commit; null = none was ever confirmed). */
export type BootNoticeRecord = {
  boot: string;
  previousBoot: string;
  startCommit: string;
  confirmed: string | null;
  commits: number;
  restored: string[];
  lost: boolean;
  /** v2 ticket 13 (Operator decision 8): the notice said the history of the Work branch changed (`rewritten`) or that the Work restarts from the base (`restarted`). */
  origin?: 'rewritten' | 'restarted';
};
/**
 * v2 ticket 13 (Operator decision 8 of 2026-11-21, amending V2-11 where the sandbox keeps no disk): what Control found on `origin` at a
 * resume when the Work branch no longer continues the commit a preservation gate confirmed, and what was decided. `history-rewritten`:
 * the remote is followed by a substitute session on one operational recovery, without a Question. `branch-absent`: an ordinary Question
 * (restart from the base, or end the Work); its answer decides.
 */
export type OriginDivergenceView =
  | { kind: 'history-rewritten'; at: string; branch: string; confirmed: string; current: string; executionId: string }
  | {
      kind: 'branch-absent';
      at: string;
      branch: string;
      confirmed: string;
      questionId: string;
      executionId: string;
      state: 'awaiting-answer' | 'restart-authorized' | 'end-authorized' | 'not-authorized';
      resolvedAt: string | null;
    };
/**
 * v2 ticket 12 (V2-17): one environment of this Work that died before its work was published, as Control recorded it when the sandbox
 * confirmed the end. Whatever the guest held that was not on the Work branch of `origin` is gone; nothing here says it was recovered.
 * A substitute session (ticket 13) reads this; the old session is evidence and is never continued.
 */
export type LossRecord = {
  at: string;
  executionId: string;
  boot: string;
  environment: string | null;
  /**
   * v2 ticket 13 (Operator decision 7 of 2026-11-21, amending V2-07): absent = the environment died on its own. `preservation-gate-refused`:
   * Control ended the boot itself because the preservation gate did not accept what the guest held (`reason` carries the last diagnostic).
   * `ended-unpublished`: Control ended the boot for another reason (a failure, a timeout, a stop of the controller; `reason` says which)
   * and its one check before the stop did not find the work on `origin`. `not-inspected`: the boot ended while the controller was down;
   * nobody could inspect it, so whatever it held beyond `confirmed` is taken as lost.
   */
  cause?: 'preservation-gate-refused' | 'ended-unpublished' | 'not-inspected';
  /** What the sandbox reported about the end, as given. */ reason: string | null;
  terminatedAt: string | null;
  /**
   * The last commit of the Work known to be on `origin` at the loss: the Work branch tip by Control's own read made then (`origin-read`),
   * else the last commit a preservation gate confirmed (`preservation-gate`), else none. Everything after it in the guest is lost.
   */
  confirmed: { commit: string | null; source: 'origin-read' | 'preservation-gate' | 'none'; branch: string; origin: OriginObservation };
  /** What the lost activation consumed, as far as Control measures it (MicroVM time of the boot: ticket 14, by `boot`). */
  consumption: { executionMs: number | null };
  /** The Builder session of the lost activation: kept where it was recorded, as evidence; no later activation continues it. */
  session: { invocationId: string; disposition: 'conserved-as-evidence' };
  /**
   * The loss marker ref (V2-16) by Control's OWN read of `origin`, never the guest's word. `present`: the terminate hook pushed the
   * committed HEAD there (`commit`), for a substitute to reuse instead of redoing; it is NOT preservation and satisfies no gate.
   * `absent`: a complete read found none. `unknown`: the read did not conclude.
   */
  marker:
    | { ref: string; state: 'present'; commit: string; observedAt: string }
    | { ref: string; state: 'absent'; observedAt: string }
    | { ref: string | null; state: 'unknown'; code: string };
};
/** One indeterminate effect as Control keeps it: the sandbox's report plus the boot it ran in and when Control recorded it. */
export type IndeterminateEffectRecord = IndeterminateEffect & { boot: string; recordedAt: string };
/** Remote tip of the Work's own branch as observed by a complete read (`absent` = no such ref). */
export type BranchObservation = { state: 'absent' } | { state: 'present'; sha: string };
/** What one publication activation may publish (spec §9.1): fixed by Control, never chosen by the model. */
export type PublicationRequest = {
  basisExecutionId: string;
  head: string;
  branch: string;
  base: string;
  marker: string;
  expectedRemote: BranchObservation;
  /** An update of the Work's own pull request (a later verified basis): its number; null = create ONE draft pull request. */
  pullRequest?: number | null;
};
/**
 * What a reconciliation Execution may do. `authorizedRemote` is the remote tip of the human change it incorporates: it must stay an
 * ancestor of the new head (the capture checks it) and is the ONLY lease the next publication may use. `strategy`: rebase of the
 * Factory's own commits onto it by default, unless the repository's AGENTS documents another update strategy.
 */
export type ReconciliationRequest = {
  divergenceId: string;
  /** Only in older records: the answered divergence Question that authorized the reconciliation. */
  questionId?: string;
  answerSha256?: string;
  expected: BranchObservation;
  authorizedRemote: string;
  localHead: string;
  strategy: 'rebase-unless-agents-documents-another';
};
/** One commit of a divergence as GitHub's comparison reports it (author when GitHub links it to an account; otherwise unproven). */
export type DivergenceCommit = { sha: string; author: { login: string; id: number } | null; authorName: string | null; subject: string };
/** Comparison of the Factory-known tip with the current remote tip of the own branch (`unknown`: differences not established). */
export type DivergenceComparison =
  | {
      state: 'complete';
      from: string;
      to: string;
      status: string;
      aheadBy: number;
      behindBy: number;
      commits: DivergenceCommit[];
      files: string[];
      truncated: boolean;
    }
  | { state: 'unknown'; code: string };
/**
 * A remote change of the Work's own branch NOT attributable to the Factory (or a failed lease): identities, the known/current/local refs,
 * differences, provable authorship and uncertainties. A `change`, and a `lost` commit (the Factory's own head, `local`, no longer holds it)
 * fetched by its SHA, are incorporated by the Factory without a Question (`incorporating`, then `resolved` once the reconciled head is
 * linked); `superseded`: the remote changed again before the publication (new divergence). Older records keep what they held:
 * `awaiting-answer` (a divergence Question), `authorized`/`discard-authorized` (an answer authorized exactly THIS divergence),
 * `not-authorized` (the answer was not an authorization) and `blocked` (a `lost` commit whose Question the upgrade withdrew blocks the Work
 * until someone pushes it back onto the branch).
 */
export type DivergenceView = {
  divergenceId: string;
  detectedAt: string;
  trigger: 'update' | 'lease-failed' | 'after-publication';
  repository: string;
  branch: string;
  base: string;
  pullRequest: { number: number; url: string } | null;
  expected: BranchObservation;
  current: string;
  local: string | null;
  comparison: DivergenceComparison;
  uncertainties: string[];
  proposal: 'incorporate';
  /** `lost`: the Factory's own head (`local`) does NOT preserve a commit someone else pushed (`current` = that commit). */
  kind?: 'change' | 'lost';
  /** The divergence Question of an older record; null: nothing was asked (every divergence since the Factory incorporates by itself). */
  questionId: string | null;
  state: 'awaiting-answer' | 'incorporating' | 'blocked' | 'authorized' | 'discard-authorized' | 'not-authorized' | 'superseded' | 'resolved';
  resolvedAt: string | null;
  answer: { sha256: string; author: string; decision: 'incorporate' | 'discard' | 'not-authorized'; code: string | null } | null;
};
/**
 * The reconciliation in force for the publication (one concrete divergence), consumed when the reconciled head is linked: the incorporation
 * the Factory started by itself for a human change, or, in an older record, the discard an operator's answer authorized (honoured until it
 * ends; no answer authorizes one any more).
 */
export type ReconciliationView = {
  divergenceId: string;
  /** The answered Question, when an operator's answer authorized it (a discard; an incorporation in older records). */
  questionId?: string;
  answerSha256?: string;
  mode: 'incorporate' | 'discard';
  authorizedRemote: string;
  expected: BranchObservation;
  authorizedAt: string;
  /** Who answered the Question; absent for an incorporation the Factory started by itself. */
  author?: string;
  /** `queued`: an incorporation the Factory started by itself, waiting for its Execution; `authorized` (older records only): a discard or
   * an incorporation an operator's answer authorized. */
  state: 'queued' | 'authorized' | 'executing' | 'consumed' | 'superseded' | 'failed';
  executionId: string | null;
  /** `failed`: why the reconciliation produced nothing publishable (the branch is evaluated again). */
  failure?: string[] | null;
};
/** Pinned GitHub identity of the Factory App's bot user (from GET /app and the bot user), the only author an own PR may have. */
export type FactoryAppIdentity = { login: string; id: number };
/** The Work's own pull request, recognized by correlation (marker, App bot author, own branch/repository/base); never adopted otherwise. */
export type OwnPullRequest = {
  pullRequestId: number;
  nodeId: string;
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  headRef: string;
  headSha: string;
  base: string;
  author: { id: number; login: string; type: string };
  linkedAt: string;
  bodySha256: string | null;
};
/** One discovery (safe read) of the own publication: Git remote ref + pull requests of the repository correlated to the Work. */
export type PublicationDiscovery = {
  at: string;
  observedAt: string | null;
  trigger: 'verified' | 'after-publication' | 'reconciliation';
  outcome: 'linked' | 'absent' | 'held' | 'incomplete' | 'blocked' | 'diverged' | 'base-changed' | 'base-delivered';
  reasons: string[];
  branch: BranchObservation | { state: 'unknown'; code: string };
  /** `base`: the branch the candidate targets (absent in older discoveries). */
  candidates: { number: number; url: string; own: boolean; reasons: string[]; base?: string }[];
  /** Visual evidence on, after a publication attempt: what Control found at the Work's evidence ref of the verified head (diagnosis only). */
  visualEvidence?: VisualEvidenceObservation;
};
/**
 * The Builder activation a refusal of a gate was returned to (own invocation, same boot), and how it ended. `fresh`: it ran in a fresh
 * session, because none was left to continue or the Host refused the continuation; that session is not the one the Execution records
 * otherwise, so it is recorded here (null: it returned none, and it is looked up by its invocation in the boot) and its usage is the Work's.
 */
export type GateCorrectionView = {
  invocationId: string;
  status?: 'completed' | 'failure' | 'question' | 'not-started';
  code?: string | null;
  fresh?: { session: WorkerSessionRef | null };
};
/**
 * The Description gate of ONE publication: every refusal of the description of the own pull request Control recorded, in order, with the
 * Builder activation it was returned to (and how that activation ended), and the block of three refusals in a row.
 */
export type DescriptionGateView = {
  attempts: {
    at: string;
    reasons: string[];
    pullRequest: { number: number; url: string };
    correction?: GateCorrectionView;
  }[];
  blocked?: { at: string; reasons: string[] };
};
/**
 * The Workflow patch of a Work (`rules/workflow-patch.ts`): what the capture of a verified basis read from the artifact area, the tree of
 * `.github/workflows` at that head, and when the branch received a workflow change after it (`applied`; null while it has not).
 */
export type WorkflowPatchView = {
  sha256: string;
  bytes: number;
  /** The patch itself, as the capture carried it; null when it did not fit or was not UTF-8 text. */
  text: string | null;
  tree: string | null;
  executionId: string;
  head: string;
  recordedAt: string;
  applied: { executionId: string; head: string; at: string } | null;
};
/**
 * Publication dimension of a Work (spec §3.3/§9.1, ticket 14). `not-publishable`: the basis Execution's content is not verified (its
 * reasons; nothing is requested); `awaiting-discovery`: the next safe read decides; `requested`: discovery found nothing and a publication
 * activation of the Builder is queued; `published`: the own draft PR is linked (opening never ends the Ticket/Work); `blocked`: repeating or
 * linking would be unsafe (unknown PR/change, several candidates, outcome not confirmed after an attempt...), explicit operator decision.
 */
export type PublicationView = {
  /** `diverged` = the Factory's own head lost a commit someone else pushed: blocked until that commit is pushed back (re-read each cycle);
   * `reconciling` = the Factory incorporates a human change and a reconciliation Execution is queued/running; `base-changed` = the own PR's base was changed by
   * someone else: nothing continues until the base is restored (re-read each cycle). */
  state: 'not-publishable' | 'awaiting-discovery' | 'requested' | 'published' | 'blocked' | 'diverged' | 'reconciling' | 'base-changed';
  basisExecutionId: string;
  marker: string;
  branch: string;
  base: string;
  /** The content the end-of-Execution verification (ticket 13) established: the only commit a publication may carry. */
  verified: {
    executionId: string;
    head: string;
    contentSha256: string;
    verifiedAt: string | null;
    reviewedRound: number | null;
    /** The declared gates of the verified content, by id and declared result, and the reason the Builder gave for a failure or a gate not run. */
    gates: DeclaredGateResult[];
    requiredChecks: string[];
    /** The head the basis Execution verified, once GitHub's rebase after the Base's merge was adopted as `head` (same patch). */
    basisHead?: string;
  } | null;
  /** Lease expectation observed BEFORE the publication activation and given to it (preserved, never recaptured as a new lease). */
  expectedRemote: BranchObservation | null;
  requestedAt: string | null;
  pullRequest: OwnPullRequest | null;
  /** Shape check of the linked PR description (short summary/validation/risk, marker, Ticket link, no transcript or local link). */
  description: { conformant: boolean; reasons: string[] } | null;
  discoveries: PublicationDiscovery[];
  reasons: string[];
  nextStep: string | null;
  updatedAt: string;
  /** Publication activations recorded at their ACTIVATION commit (before any launch), bound to the verified head they carried. An attempted
   * head is never requested again (except once for the basis of a correction with a developer's request); a later verified basis
   * (another head) may update the same own PR. */
  attempts?: { executionId: string; head: string; at: string; expectedRemote?: BranchObservation }[];
  /** Heads the Factory linked as its own PR head (the remote tip an update may lease against). */
  linkedHeads?: string[];
  /** Branch/tag tips of the repository observed by the complete read that requested the publication: any other ref that changes during
   * the publication window blocks (Contents W is repository-wide; the own-branch rule is enforced by observation, not by the token). */
  refsBefore?: Record<string, string> | null;
  /** The own PR a requested publication updates (a later verified basis); null = create. */
  update?: number | null;
  /** Divergences of the own branch (latest last, bounded) and the reconciliation in force. */
  divergences?: DivergenceView[];
  reconciliation?: ReconciliationView | null;
  /** The own PR's base observed changed (from the Work's base), until restored. `fromAbsent`: `from` is no longer in the repository. */
  baseChange?: { from: string; to: string; observedAt: string; pullRequest: number; fromAbsent?: true } | null;
  /**
   * GitHub's rebase after the merge of the Base (`baseWork`) adopted as the own pull request's branch and head. `ownPush`: the head adopted
   * is the Factory's own push over the Base's branch, during GitHub's retarget (the Repair onto the trunk follows, as after a retarget).
   */
  baseMerge?: {
    baseWork: string;
    mergeCommit: string;
    from: { branch: string; head: string };
    to: { branch: string; head: string };
    at: string;
    ownPush?: true;
  } | null;
  /** The attempted head whose publication the delivery of the Base released: the attempt left no pull request, the Base's branch
   * (`branch`) deleted, and the Repair onto the trunk takes its place. The attempt stays in `attempts`. */
  baseDelivered?: { head: string; branch: string; at: string } | null;
  /** The Workflow patch the verified bases carried, kept across bases until the branch receives a workflow change after it. */
  workflowPatch?: WorkflowPatchView | null;
  /** Commits pushed by others whose loss an operator's answer authorized in an older record (`discard <tip>`): no longer required at linking. */
  waived?: string[];
  /** Ticket 61: the latest operator re-evaluation of a block (`reevaluate-publication`). `pending`: the next discovery pass re-reads the remote
   * and re-applies the rule to `refsBefore`; `accepted`: the block lifted with the decision `outcome` (acceptance A6: `null` when the request itself returned a
   * live-basis block to the ordinary discovery, which then decides); `still-blocked`: `reasons` remain. */
  reevaluation?: {
    request_id: string;
    reason: string;
    requestedAt: string;
    state: 'pending' | 'accepted' | 'still-blocked';
    settledAt: string | null;
    outcome: PublicationDiscovery['outcome'] | null;
    reasons: string[];
  } | null;
};
/**
 * Ticket 13: end-of-Execution verification (spec §6.4/§9.3). `verified` only with no reason; every reason is independent and explicit.
 * It is committed BEFORE the Execution end is recorded, but it does NOT gate completion: an Execution can end `completed` while its
 * verification is `not-verified`. Publication/GitHub readiness (tickets 14/15) MUST consume this field and must never treat a
 * `completed` Execution as success without it.
 */
export type VerificationView = {
  at: string;
  status: 'verified' | 'not-verified';
  reasons: string[];
  /** The review round whose two opinions apply to the final content, and how that applicability is demonstrated. */
  reviewedRound: number | null;
  finalRound: number | null;
  contentSha256: string | null;
  applicability: { kind: 'reviewed' | 'unchanged' | 'identical-commit' | 'rebased' | 'none'; head: string | null; reviewedHead: string | null };
  /** The gates the Builder declared with its latest declaration, as its own word: never verified, and never a reason of its own. */
  gates: { id: string; outcome: string; reason: string | null; requiredCheck: string | null }[];
  treatments: VerificationTreatment[];
  /** What each Reviewer of the reviewed round did not verify; absent on a verification recorded before notes existed. */
  notes?: VerificationReviewerNote[];
  /** GitHub required checks named by the declared gates: still evaluated by the GitHub readiness, which a declaration never satisfies. */
  requiredChecks: string[];
};
/** A Reviewer note of the reviewed round, with the role that recorded it: what it did not verify, as data for the Builder and the PR. */
export type VerificationReviewerNote = ReviewerNote & { role: ReviewerRole };
/** A fact about a declared treatment that does not hold: a fix no later round reviewed on new content, or an authorization that does not match. */
export type TreatmentDivergence = 'fix-not-reviewed' | 'authorization-not-correlated';
/**
 * One finding of the verification and what the Builder declared about it (`missing`: no treatment declared). Informative: neither a missing
 * treatment nor a divergence makes the verification `not-verified`, since the Builder decides whether to adopt each finding. The finding's
 * basis and summary, the declared justification and the divergences are absent on a verification recorded before they existed: unknown,
 * never empty.
 */
export type VerificationTreatment = {
  round: number;
  role: ReviewerRole;
  findingId: string;
  outcome: 'fixed' | 'not-adopted' | 'missing';
  basis?: ReviewFinding['basis'];
  /** Cut at `treatmentTextLimit` characters, as the justification. */
  summary?: string;
  /** Null when no treatment was declared. */
  justification?: string | null;
  divergences?: TreatmentDivergence[];
};
/**
 * Why a reviewer attempt failed. `launch`: the concrete error that refused its launch (behind `REVIEWER_UNAVAILABLE`), with the window
 * GitHub gave when it was a rate limit. `nextStep`: what the operator does about a failure no retry fixes.
 */
export type ReviewerFailure = { code: string; launch?: { code: string; waitSeconds?: number }; nextStep?: string };
export type ReviewerView = {
  invocationId: string;
  phaseId: string;
  promptSha256: string;
  state: 'requested' | 'started' | 'ended' | 'failed' | 'not-required';
  requestedAt: string;
  receiptId: string | null;
  /** The Harness and the profile its start receipt names (absent on a receipt recorded before them, or one only discovered by recovery). */
  harness?: Harness;
  profile?: StartProfile;
  endedAt: string | null;
  opinion: ReviewOpinion | null;
  failure: ReviewerFailure | null;
  /** How the end of this reviewer's activity is known: its completion was received, it never launched, or it is unconfirmed (round held).
   * `boot-ceased` (ticket 26): the Execution was interrupted mid round; the host confirmed the cessation of the shared boot (no survivor). */
  cessation: 'completion-observed' | 'never-started' | 'unconfirmed' | 'boot-ceased' | null;
  /** `contextSha256`: the review context file of the attempt, written before its launch (absent on earlier records). */
  input: { required: string[]; missing: string[]; contextSha256?: string };
} & ReviewerRecoveryView;
/**
 * Ticket 28 partial review recovery (spec §5.6/§6.4; absent on earlier records = attempt 1, opinion by notification, no retry).
 * `attempt`/`attempts`: the current attempt of this role in this round and the earlier ones that failed with KNOWN cessation (oldest first).
 * `source`: how the effective opinion reached Control — its completion notification, discovery of its complete protected record (lost
 * notification), or `carried` from the interrupted round of the previous Execution with the SAME proposal identity and context.
 * `charge`: before ticket 57 a retry drew ONE unit of the Work's `recoveries` counter (reserved at the retry intent, consumed with the
 * reviewer's confirmed start, released on a proven non-start); such records are still settled. Since ticket 57 a retry records `null`: it
 * is bounded by the round's own limit (`maxReviewerRetries`) and charges nothing to the Work. `retry`: the persisted wait before that attempt.
 * `notRetried`: why a failure stays a failure (explicit; never zero findings).
 */
export type ReviewerRecoveryView = {
  attempt?: number;
  attempts?: ReviewerAttemptView[];
  source?: 'notification' | 'records-discovery' | 'carried';
  carried?: CarriedOpinionView | null;
  charge?: ReviewerCharge | null;
  retry?: { requestedAt: string; waitSeconds: number; notBefore: string; after: string } | null;
  notRetried?: { code: string; at: string } | null;
};
export type ReviewerAttemptView = {
  attempt: number;
  invocationId: string;
  promptSha256: string;
  state: ReviewerView['state'];
  receiptId: string | null;
  requestedAt: string;
  endedAt: string | null;
  failure: ReviewerFailure | null;
  cessation: ReviewerView['cessation'];
  opinion: { reference: { workId: string; id: string }; conclusion: ReviewOpinion['conclusion']; code: string | null } | null;
  charge: ReviewerCharge | null;
};
export type ReviewerCharge = { counter: 'recoveries'; state: 'reserved' | 'consumed' | 'released'; settledAt: string | null };
/** Provenance of an opinion carried into a recovery Execution's round: the source round's identity, and whether it was found in Records. */
export type CarriedOpinionView = {
  executionId: string;
  round: number;
  attempt: number;
  invocationId: string;
  indexSha256: string;
  contentSha256: string;
  discovered: boolean;
};
/** One durable review round (spec §5.6/§6.4): handoff, identity before/after, both reviewers, conclusion and the delivery to the Builder. */
export type ReviewRoundView = {
  round: number;
  attempt: number;
  state: 'reviewing' | 'concluded' | 'delivered';
  /** `exemption` = no reviewer ran because the content of the last reviewed round is demonstrably unchanged (`unchanged`) or
   * held exactly by a new commit (`identical-commit`), or the same patch rebased onto its Base's head by a base update Repair (`rebased`:
   * the reviewed round is the one of the Execution the published pull request carries); `closing` = the Host's capture after the Builder
   * session ended. `refusal` = no reviewer ran because the capture went back to the Builder first: its own range over the base holds a merge
   * commit in a repository that accepts only rebase (`MERGE_COMMIT_REBASE_ONLY`, once per Execution). `empty` = no reviewer ran because the
   * capture has no difference from its base (`NOTHING_TO_PUBLISH`): nothing is verified or published. Absent = review. */
  kind?: 'review' | 'exemption' | 'refusal' | 'empty';
  closing?: boolean;
  exemption?: { kind: 'unchanged' | 'identical-commit' | 'rebased'; reviewedRound: number; head: string; reviewedHead: string; contentSha256: string } | null;
  /** A `refusal` capture: its code and the merge commits of its own range the Builder was asked to redo by rebase. */
  refusal?: { code: 'MERGE_COMMIT_REBASE_ONLY'; head: string; merges: string[] } | null;
  /** Treatments and the gates the Builder declared with this capture. */
  declarations?: HandoffDeclarations | null;
  handoff: { at: string; invocationId: string; status: 'captured' | 'failure'; code: string | null; detail: string | null; summary: ProposalHandoff | null };
  versions: {
    spec: ProposalHandoff['spec'];
    instructions: ProposalHandoff['instructions'];
    base: string | null;
    head: string | null;
    profile: {
      skillPack: { name: string; manifestSha256: string } | null;
      builder: ExecutionView['request']['policies'];
      reviewer: Pick<Invocation, 'modelBudget' | 'imageSourceMaxBytes'>;
    };
  };
  identity: { before: ProposalIdentity | null; after: ProposalIdentity | null };
  reviewers: Record<ReviewerRole, ReviewerView>;
  applicability: 'current' | 'invalidated' | 'unknown' | null;
  conclusion: 'clean' | 'findings' | 'incomplete' | null;
  reasons: string[];
  concludedAt: string | null;
  delivery: { requestedAt: string; outcome: 'requested' | 'delivered' | 'failed' | 'uncertain'; code: string | null; promptSha256: string } | null;
};

/**
 * Durable Question (spec §3.2/§5.5): identity assigned by the worker, origin Work/Execution, preserved content, destination, the
 * publication effect (intent -> attempt -> observation/discovery) and the single accepted answer with its author/origin.
 */
export type QuestionView = {
  questionId: string;
  workId: string;
  executionId: string;
  invocationId: string;
  recordedAt: string;
  /** `controller-divergence`: asked by Control itself about a concrete divergence (no worker; `executionId` is the basis): the Work branch
   * absent from origin (its reference is the Question itself), or, in older records, a remote change of the publication (its reference is the
   * divergence; factory-storage-7-to-8 withdrew every one still open, and none is asked any more). */
  /** `records-recovery` (ticket 27): the complete request the worker preserved, recovered from Records at boot after its notification/ACK was lost. */
  /** `controller-budget`: asked by Control itself because a budget counter of the Work is exhausted, or because the Work stopped where trying
   * again by itself is not safe (`executionId` is the Work's latest, if any). */
  recordedFrom: 'worker-notification' | 'worker-completion' | 'controller-divergence' | 'records-recovery' | 'controller-budget';
  /** A `controller-budget` Question: the exhausted counter, and what its accepted answer decided once Control applied it (`null` until then). */
  budget?: { counter: 'corrections' | 'recoveries' | 'continuations'; decision: 'continue' | 'end' | 'none' | null };
  /** A `controller-budget` Question about the cost ceiling of the Work: what its accepted answer decided (`null` until then). */
  cost?: { decision: 'continue' | 'end' | 'none' | null };
  /** A `controller-budget` Question about a stop where trying again by itself is not safe: its Impediment code, and what the answer decided. */
  stop?: {
    code:
      | 'RECOVERY_BLOCKED'
      | 'NO_PROGRESS_BETWEEN_BOOTS'
      | 'SANDBOX_CONTACT_LOST'
      | 'EXECUTION_TIMEOUT'
      | 'RECOVERY_CONTEXT_INSUFFICIENT'
      | 'PUBLICATION_NOT_PUBLISHABLE'
      | 'GUEST_EFFECT_OUT_OF_SCOPE'
      | 'PUBLICATION_BLOCKED'
      | 'CONVERSION_NOT_APPLIED';
    decision: 'continue' | 'end' | 'none' | null;
  };
  content: { question: string; context: string; sha256: string; reference: { workId: string; id: string } };
  destination: { kind: 'issue'; ticket: TicketRef };
  /** `withdrawn`: closed unanswered (the cancellation of its Work, its subject resolved another way, or a publication divergence Question
   * retired by factory-storage-7-to-8); it can no longer be answered and protects nothing. */
  state: 'open' | 'answered' | 'withdrawn';
  /** Its comment on the Ticket, in the conversation seam's states (`rules/conversation.ts`). GitHub: numeric comment id; Jira: the Card's
   * comment id. */
  publication: ConversationPublication;
  answer: {
    text: string;
    sha256: string;
    acceptedAt: string;
    author: { kind: 'github'; id: number; login: string } | { kind: 'local-administrator' } | { kind: 'jira'; accountId: string };
    origin:
      | { kind: 'github-comment'; commentId: number; url: string }
      | { kind: 'local-cli'; request_id: string }
      | { kind: 'jira-comment'; siteId: string; issueId: string; commentId: string; url: string; request_id: string };
  } | null;
  /** A Question of a Jira Work has a short installation-wide reference (`Q-17`), fixed before its publication; `publishedAt`
   * is Jira's creation instant of the published comment (only later comments may answer it). */
  jira?: { ref: string; publishedAt: string | null };
  /** A Question of a GitHub Work: its short reference (`Q-17`), from the same installation-wide sequence, fixed before its publication. */
  github?: { ref: string };
  /** Bounded record of answers/commands that did not apply (duplicate, unauthorized, other Work...). */
  ignored: { at: string; origin: string; code: string }[];
};

/** In-memory observation of the latest polling of one repository. Not authority; lost on restart and rebuilt by the next poll. */
export type CandidateView = { ticket: TicketRef; observedAt: string } & (
  { outcome: 'admitted' | 'existing'; work_id: string } | { outcome: 'held'; holds: Hold[] } | { outcome: 'not-evaluated'; reason: string }
);
export type RepositoryPollView = {
  repository: string;
  label: string;
  state: 'pending' | 'observed' | 'unavailable';
  observedAt: string | null;
  completeness: 'complete' | 'incomplete' | null;
  absenceProven: false;
  code?: string;
  waitSeconds?: number;
  nextStep?: string;
  consecutiveFailures: number;
  nextPollInSeconds: number | null;
  candidates: CandidateView[] | null;
};
/**
 * A Ticket whose admission is refused, as `status` shows it: the code and the next step of the refusal, the pull requests behind it and where
 * its Notice stands. Unlike the observation of a round it is durable: it stands until a round that read the Ticket finds it gone.
 */
export type RefusedTicketView = {
  ticket: { number: number; url: string };
  code: HoldCode;
  nextStep: string;
  /** The pull requests behind the refusal (the first ones when there are many). */
  pullRequests: { number: number; url: string; state: 'open' | 'closed'; merged: boolean }[];
  /** How many more pull requests are behind it than the ones listed. */
  morePullRequests: number;
  since: string;
  observedAt: string;
  /** The Notice that tells this refusal on the Ticket (null while none is recorded for it). */
  notice: { state: WorkNotice['publication']['state']; url: string | null } | null;
};
/** The refusals of a repository: how many Tickets, and the first ones (the list is bounded, the total is not). */
export type RepositoryRefusals = { total: number; tickets: RefusedTicketView[] };
/** Jira ticket 04: in-memory observation of the latest round of one Jira source (one project of one site); not authority. */
export type JiraSourcePollView = {
  tracker: 'jira';
  siteId: string;
  projectId: string;
  label: string;
  discover: boolean;
  state: 'pending' | 'observed' | 'unavailable';
  observedAt: string | null;
  completeness: 'complete' | 'incomplete' | null;
  absenceProven: false;
  code?: string;
  waitSeconds?: number;
  nextStep?: string;
  consecutiveFailures: number;
  nextPollInSeconds: number | null;
  /** `null` when the round did not list (discovery off, or the listing failed). */
  candidates: CandidateView[] | null;
};
export type PollingView = {
  state: 'disabled' | 'starting' | 'polling' | 'sleeping' | 'stopped';
  intervalSeconds: number | null;
  cycles: number;
  lastCycleAt: string | null;
  source: 'in-memory-observation';
  repositories: RepositoryPollView[];
  /** Jira ticket 04: the configured Jira sources (absent when there is none). */
  sources?: JiraSourcePollView[];
  /** The sources carrying a `triage` block (absent when there is none). */
  triage?: TriageSourcePollView[];
  /**
   * The passes of the polling cycle whose latest run failed, by pass, with the code and the masked message of the failure and when it
   * happened (absent when none): each runs again on the next cycle and leaves this list once it passes.
   */
  failedPasses?: FailedPassView[];
};
/** A pass of the polling cycle whose latest run failed (`failedPasses` of the polling view). */
export type FailedPassView = { pass: string; code: string; detail: string; at: string };

/**
 * The Work's environment declaration (the `.factory/` directory at the base commit). Only `pinned` lets the Work start. It is read again
 * at the base the checkout of the next Execution is built on, and a change re-pins it; the other states keep an impediment and are
 * re-read.
 */
export type WorkEnvironment =
  | { state: 'not-evaluated'; since: string; code: string | null }
  | { state: 'not-declared'; commit: string; observedAt: string }
  | { state: 'invalid'; commit: string; sha256: string | null; errors: EnvironmentDeclarationError[]; observedAt: string }
  | { state: 'pinned'; pin: PinnedEnvironment; pinnedAt: string; observedAt: string };
export type { ImpedimentOwner } from '../contracts/index.js';
/** The Base's branch a Stacked Work starts over, found absent on `origin` (`base`: the Base's Ticket as shown), and since when. */
export type BaseAbsence = { branch: string; base: string; since: string };
export type Impediment = {
  code: string;
  scope: 'work' | 'installation';
  owner: ImpedimentOwner;
  since?: string;
  nextStep: string;
  questionId?: string;
  /** The evidence the Block rests on, kept when a person reads it (`RECOVERY_CESSATION_UNCONFIRMED` is told by it, once per evidence). */
  detail?: string;
};
/**
 * Durable record of one Dependency evaluation, the evidence of a release: origin, token-free access evidence, instants, completeness, the direct
 * Dependencies with classification/satisfaction and reasons. `attemptId` ties it to the polling round that
 * produced it: only an evaluation of the current round may release a start/resume/repair.
 */
export type DependencyEvaluation = {
  evaluationId: string;
  attemptId: string;
  source: 'github-rest' | 'jira-rest';
  observedAt: string;
  evaluatedAt: string;
  /** The access evidence of the observation, as its adapter wrote it (a label and a description each; none for Jira). */
  access: DependencyAccess[];
  completeness: 'complete' | 'incomplete';
  conclusion: 'satisfied' | 'pending' | 'inconclusive';
  blockers: BlockerView[];
  reasons: DependencyReason[];
  limitations: string[];
  /** The Base this Work may start stacked over (the conclusion stays `pending`). */
  stackedOn?: StackBase;
  /** The delivered Base that released this Work, which started stacked over it (the conclusion stays `pending`). */
  released?: StackRelease;
  /** Why this pending Work did not stack, in a repository with `stackedPullRequests` on (a diagnostic: it holds nothing). */
  notStacked?: NotStacked;
  /** What the round's listing summarized of the Ticket's Dependencies: a published Work's are read again only when it changes. */
  summary?: DependencySummary;
};
export type DependencyState = {
  latest: DependencyEvaluation | null;
  lastComplete: { evaluationId: string; observedAt: string; conclusion: DependencyEvaluation['conclusion'] } | null;
};
export type Selection = { next: string | null; skipped: { work_id: string; reasons: string[] }[] };
/**
 * Ticket 22: one EFFECTIVE impediment of the own PR the Builder can repair, with the head/base it was observed on and its evidence. Never a
 * pending/unknown/optional/old result, a base advancing, an operational cause or a base rule that needs the operator.
 */
export type RepairReason = {
  /**
   * `BASE_UPDATE_REQUIRED`: a Stacked Work's Base is ready at a head that is not an ancestor of the Work's (subject: the Base's branch).
   * `BASE_MERGED`: the Base a Work is published over was Delivered, before its own pull request existed or with that pull request only
   * retargeted to the trunk by GitHub, not rebased (subject: the trunk; base tip: the Base's merge commit).
   * `STACK_TRUNK_UPDATE_REQUIRED`: the bottom of a stack whose Work above is in `STACK_OWN_TRUNK_CONFLICT` must be rebased onto the trunk
   * tip read in its checks, so the `BASE_UPDATE_REQUIRED` cascade brings the trunk up to the Work above and its rebase resolves the
   * conflict (subject: the trunk; base tip: the trunk tip).
   */
  code:
    | 'MERGE_CONFLICT'
    | 'REQUIRED_CHECK_FAILED'
    | 'STRICT_UPDATE_REQUIRED'
    | 'BASE_UPDATE_REQUIRED'
    | 'BASE_MERGED'
    | 'STACK_TRUNK_UPDATE_REQUIRED'
    | HumanFeedbackCode;
  subject: string | null;
  headSha: string;
  baseTip: string | null;
  /** `BASE_MERGED`: the commit the Work's own commits sit on, so that only they are replayed onto the trunk. */
  upstream?: string;
  observedAt: string;
  evidence: string[];
  /** Ticket 23: the human request this reason carries (identity, origin, version and content), for human codes only. */
  feedback?: HumanFeedback;
};
/** Ticket 23 (spec §10): human triggers — an authorized operator's `CHANGES_REQUESTED` review and an explicit authorized repair request. */
export type HumanFeedbackCode = 'HUMAN_CHANGES_REQUESTED' | 'EXPLICIT_REPAIR';
/** Identity/origin/version and relevant content of ONE human request, preserved as recorded (never rebuilt from a cursor or a transcript). */
export type HumanFeedback = {
  feedbackId: string;
  origin: 'github-review' | 'github-comment' | 'local-cli';
  author: { login: string; id: number | null } | null;
  url: string | null;
  /** The commit the review was submitted on, or the Factory head the request was recorded at (data; a push never removes the request). */
  version: string | null;
  submittedAt: string;
  sha256: string;
  content: string;
  /** Length of the text this request had before it was cut at `feedbackLimits.content`; absent when it was recorded whole or before this was kept. */
  originalContentLength?: number;
  /** Inline review comments of the review (bounded), as GitHub reported them. */
  comments: { path: string; line: number | null; body: string; url: string | null }[];
};
/** Ticket 23: one human request recorded on the Work (single durable entry for reviews, comments and CLI repairs). `pending`: not yet in a
 * correction; `in-correction`: part of `correctionId`; `treated`: its charged correction closed (`outcome`); `withdrawn`: a later approval or
 * a dismissal removed the review's trigger before it was treated (independent requests are kept). */
export type FeedbackRequest = {
  feedbackId: string;
  code: HumanFeedbackCode;
  feedback: HumanFeedback;
  recordedAt: string;
  recordedHead: string | null;
  state: 'pending' | 'in-correction' | 'treated' | 'withdrawn';
  correctionId: string | null;
  closedAt: string | null;
  outcome: string | null;
};
/** Ticket 23: the Work's human feedback (bounded): requests, the PR conversation cursor and a summary of what was ignored (never authority). */
export type FeedbackView = {
  requests: FeedbackRequest[];
  pullRequestCursor: number | null;
  observedAt: string | null;
  ignored: { at: string; origin: string; code: string }[];
  /** Identities ever settled (treated/withdrawn), bounded: a still-live review whose record was evicted is never recorded (and charged) again. */
  settled?: string[];
  /** Non-blocking note: pending requests wait for a published own PR (they fold into a correction on the next published basis). */
  waiting?: { since: string; nextStep: string } | null;
  /** Ticket 23: replies to `/factory` commands, published on the Ticket by the controller (intent → attempt → observation; discovery after doubt). */
  replies?: FeedbackReply[];
};
export type FeedbackReply = {
  replyId: string;
  request_id: string;
  source: { commentId: number; url: string };
  body: string;
  recordedAt: string;
  /** Published through the conversation seam; a reply is always owed, so it is never withdrawn. */
  publication: ConversationPublication;
};
/**
 * A Notice on the Work's Ticket: an Impediment that waits for a native act of the developer or for the operator, told once. `key` is its
 * identity (code and reasons). Published through the conversation seam: intent before the effect, confirmed by a read; `withdrawn` when the
 * Impediment left, or the Work ended, before anything was sent.
 */
export type WorkNotice = {
  noticeId: string;
  key: string;
  code: string;
  /** `none`: nobody acts, the Notice only explains what the Factory resolves by itself. */
  owner: ImpedimentOwner;
  body: string;
  /** Told on the Work's own pull request (a GitHub comment, also for a Jira Work) instead of on the Ticket. */
  onPullRequest?: true;
  /** The short reference (`A-3`; `I-…` on a refused Card) the Notice is told under on a destination that heads its comments with one (a Jira
   * Card), fixed in the commit of its first send or when it was recorded; absent until then, and on GitHub. */
  ref?: string;
  recordedAt: string;
  publication: ConversationPublication;
};
/**
 * A Nota do Builder: the text the Builder recorded during an Execution (validated by its tool and preserved in the Work's Records), which the
 * factory publishes as one comment on the Work's Ticket when the Execution ends. `ref`: the short reference (`N-3`) of a destination that
 * heads its comments with one (a Jira Card), fixed before its first send; absent until then, and on GitHub.
 */
export type BuilderNoteView = {
  noteId: string;
  executionId: string;
  invocationId: string;
  text: string;
  recordedAt: string | null;
  ref?: string;
  publication: ConversationPublication;
};
/**
 * The Claim on the Work's Ticket: one per Work, recorded at its admission and published through the conversation seam (intent before the
 * effect, confirmed by a read, never abandoned); `withdrawn` when the Work ended or its label left before anything was sent.
 */
export type WorkClaim = {
  claimId: string;
  body: string;
  /** The short reference (`R-17`) the Claim is told under on a destination that heads its comments with one (a Jira Card), fixed in the
   * commit of its first send; absent until then, and on GitHub. */
  ref?: string;
  recordedAt: string;
  publication: ConversationPublication;
};
/** Where an Incorporation report goes: the Work's own pull request (whatever its tracker), or its Ticket when it has none. */
export type IncorporationReportDestination = { kind: 'pull-request'; number: number; url: string } | { kind: 'ticket' };
/**
 * The Incorporation report of one reconciliation, recorded in the commit that links the tip it published and published once on
 * `destination` as a Notice is, through the conversation seam; never withdrawn. It never stops the Work and expects no answer.
 */
export type IncorporationReport = {
  reportId: string;
  divergenceId: string;
  /** The reconciliation Execution whose result was published. */
  executionId: string | null;
  destination: IncorporationReportDestination;
  publishedTip: string;
  body: string;
  /** The short reference (`I-4`) the report is told under on a Jira Card, fixed in the commit of its first send; absent until then, and elsewhere. */
  ref?: string;
  recordedAt: string;
  publication: ConversationPublication;
};
/**
 * The reply to a `/factory` comment of the Work's Jira Card: guidance for one that did not apply, or the outcome of `/factory cancel`
 * (`cancel`). Recorded with the receipt of its comment, under the short reference (`R-1a2b3c4d`) the receipt names, and published through the
 * conversation seam; always owed once recorded.
 */
export type CardReply = {
  replyId: string;
  request_id: string;
  cancel?: true;
  ref: string;
  body: string;
  recordedAt: string;
  publication: ConversationPublication;
};
/**
 * The Delivery report of a Jira Work, on its Card, recorded in the commit that confirmed the merge of its own pull request: once per Work,
 * never withdrawn, published through the conversation seam. `ref` is the Work's short reference (`T-17`), which heads it.
 */
export type DeliveryReport = { ref: string; body: string; recordedAt: string; publication: ConversationPublication };
/** The Claim shown as not published ("Reivindicação não publicada"): the operator resolves it, and it is not an Impediment. */
export type UnpublishedClaimView = {
  state: Exclude<ConversationState, 'published' | 'withdrawn'>;
  code: string;
  owner: 'operator';
  failures: number;
  nextStep: string;
};
/** The base branch publication does not verify, because the Operator turned `requireBaseProtection` off for the Work's repository. */
export type UnverifiedBaseBranchView = { code: 'BASE_PROTECTION_NOT_REQUIRED'; branch: string; message: string };
/** The correction under way (identity kept across its activations, charged once at its confirmed start). Ticket 22 fields are absent on
 * corrections opened before it (seams of ticket 19). */
export type WorkCorrection = {
  correctionId: string;
  reason: string;
  openedAt: string;
  consumed: boolean;
  trigger?: 'effective-impediment' | 'human-feedback' | 'internal';
  sequence?: number;
  reasons?: RepairReason[];
  headSha?: string | null;
  basisExecutionId?: string | null;
  /** Reasons observed AFTER the charge: not yet delivered to a Builder, never counted as treated; the next activation of this correction
   * (Question resume, recovery) delivers them, otherwise they are evaluated again after closure. */
  pendingReasons?: RepairReason[];
  /** Whether the Work was already pending for another cause when the correction opened (a withdrawal restores it). */
  queueWasPending?: boolean;
  /** What happens next for this correction (strict: every base advance costs a correction from the budget). */
  nextStep?: string;
  /** Ticket 23: the CHARGED correction is activated again (same identity/charge) for human requests that entered it during its activity and
   * that none of its Executions received yet. */
  continuing?: boolean;
  /** Ticket 23: the published basis a continuation was already requested for (one continuation per new basis, never per polling cycle). */
  continuedBasis?: string | null;
};
export type ClosedCorrection = {
  correctionId: string;
  sequence: number | null;
  openedAt: string;
  closedAt: string;
  charged: boolean;
  outcome: 'published' | 'not-publishable' | 'publication-blocked' | 'publication-diverged' | 'publication-base-changed' | 'withdrawn' | 'superseded';
  reasons: RepairReason[];
  head: string | null;
  basisExecutionId: string | null;
};
export type RepairRequest = {
  correctionId: string;
  reasons: RepairReason[];
  headSha: string;
  /** The base tip read right before the repair started: the tip a conflict or strict update goes onto and its review is based on. */
  baseTip: string | null;
  /**
   * The update method the repair follows: the repository's configured one, `rebase` when the repository accepts only rebase (whatever the
   * configuration says), or absent for the `rebase` default.
   */
  update?: RepairUpdate;
  /** The latest commit someone else pushed to the Work branch (`humanTips`), when it holds one: the repair merges the base and keeps it. */
  humanTip?: string;
};
export type RepairUpdate = 'rebase' | 'merge';
/** The recorded comparison of a Stacked Work's Base head with its own head: `contained` when the first is an ancestor of the second. */
export type StackAncestry = { baseHead: string; head: string; contained: boolean; at: string };
/**
 * `STACK_TRUNK_CONFLICT`: the Stacked Work's pull request conflicts on GitHub while its head (`head`) already contains its open Base's head
 * (`baseHead`), and the Base itself conflicts at its current head (the conflict is inherited). In a native stack GitHub computes that
 * conflict against the trunk: no Repair against the Base resolves it, so the Factory waits for the Base's merge. Not an Impediment.
 * `since`: when first seen at these two heads.
 */
export type StackTrunkConflict = { code: 'STACK_TRUNK_CONFLICT'; baseHead: string; head: string; since: string; nextStep: string };
/**
 * `STACK_OWN_TRUNK_CONFLICT`: the Stacked Work's pull request conflicts on GitHub while its head (`head`) already contains its open Base's
 * head (`baseHead`), and the Base is clean at its current head (the conflict is the pull request's own). It counts as a merge conflict in
 * readiness and is no Repair against the Base. Not an Impediment. `since`: when first seen at these two heads. `bottomBranch`: the branch
 * of the bottom Work of the stack (absent on older records). `bottomUpdatedTo`: the trunk tip the bottom was already
 * updated to for this head (`null` or absent: none yet), which keeps at most one update per head of the Work above.
 */
export type StackOwnTrunkConflict = {
  code: 'STACK_OWN_TRUNK_CONFLICT';
  baseHead: string;
  head: string;
  since: string;
  nextStep: string;
  bottomBranch?: string;
  bottomUpdatedTo?: string | null;
};
/** The state of a Stacked Work whose pull request conflicts only with the trunk, by the Base's fact at its current head. */
export type StackConflict = StackTrunkConflict | StackOwnTrunkConflict;
/**
 * The wait of a Work whose publication targets the branch of a Delivered Base whose merge commit was not read yet: the wait code `status`
 * shows, which Base it is and the branch it was merged from, since when, and the next step (the Factory reads that merge again by itself).
 */
export type BaseMergeCommitUnread = { code: 'BASE_MERGE_COMMIT_UNREAD'; base: string; branch: string; since: string; nextStep: string };
/**
 * Why a Stacked Work stopped, waiting for an act of the developer on GitHub (or the removal of its label): a Work below it in its pile closed
 * without merge or cancelled (`stopped`; `dependency`: whether it is one of the Work's Dependencies), its own pull request taken off its stack
 * by a person, its join refused by a stack a person arranged, or the move of its own pile onto its Dependency refused or stopped midway (it
 * then waits for the Done of its Dependencies). `since`: when this stop began.
 */
type PileStopFacts = { stopped: { work_id: string; ticket: string; pullRequest: number | null }; dependency: boolean; since: string };
export type StackStop =
  | ({ cause: 'base-closed' } & PileStopFacts)
  | ({ cause: 'base-cancelled' } & PileStopFacts)
  | { cause: 'unstacked'; pullRequest: number; basePullRequest: number; since: string }
  | {
      cause: 'join-refused';
      code: 'BASE_NOT_STACK_TOP' | 'BASE_NOT_IN_STACK' | 'PULL_REQUEST_IN_ANOTHER_STACK';
      pullRequest: number;
      basePullRequest: number;
      top?: number;
      since: string;
    }
  | {
      cause: 'pile-not-moved';
      /**
       * `PILE_HAS_PERSON_PULL_REQUEST`: the pile's stack holds a pull request of a person (nothing written); `PILE_LOCKED`: GitHub kept pull
       * requests of it on the stack, as it keeps those queued for merge (`left`); `PILE_MOVE_FAILED`: the move stopped at `step`.
       */
      code: 'PILE_HAS_PERSON_PULL_REQUEST' | 'PILE_LOCKED' | 'PILE_MOVE_FAILED';
      pullRequest: number;
      /** The pile's pull requests, bottom to top, and the top of the Dependency's pile they were going onto. */
      pile: number[];
      top: number;
      step?: 'unstack' | 'base';
      left?: number[];
      since: string;
    };
/** A stop as observed, before the instant it began is recorded. */
export type ObservedStackStop = StackStop extends infer Stop ? (Stop extends StackStop ? Omit<Stop, 'since'> : never) : never;
/** Orthogonal dimensions of one Work (spec §3.3): result, authorization, queue, impediments, execution, publication. */
/** Semantic state of one current result (spec §9.2 table): check-run and commit-status semantics are distinct. */
export type CheckClassification = 'satisfied' | 'waiting' | 'failed' | 'operational' | 'uncertain';
/** One current (or other-origin/other-SHA) result as GitHub reported it, with its attempt among same-name runs of its check suite. */
export type CheckResultView = {
  kind: 'check-run' | 'status';
  id: number;
  name: string;
  sha: string;
  origin: string;
  status: string;
  conclusion: string | null;
  classification: CheckClassification;
  attempt: { suite: number | null; superseded: number } | null;
  url: string | null;
};
/** A requirement GitHub enforces for merging into the base: context + integration, accumulated from every source, with its pertinent SHA. */
export type CheckRequirementView = {
  context: string;
  integrationId: number | null;
  sources: string[];
  strict: boolean;
  sha: string;
  state: CheckClassification | 'indeterminate';
  results: CheckResultView[];
  otherOrigin: CheckResultView[];
  reasons: string[];
};
/** An independent reason: `wait` (CI, no Slot), `repair` (pertinent failure), `operational`/`uncertain` (no Builder by guessing),
 * `indeterminate` (unknown/partial/unsupported), `ownership`, `strict`, `closed`, `merge` (ticket 39: a base rule blocks the human merge for
 * anyone without bypass; the operator adjusts the protection). Several coexist; none erases another. */
export type CheckReason = {
  category: 'wait' | 'repair' | 'operational' | 'uncertain' | 'indeterminate' | 'ownership' | 'strict' | 'closed' | 'merge';
  code: string;
  subject?: string;
};
/**
 * Ticket 39: how one active base rule was interpreted, with its source and reason. `merge`: whether it blocks a human merge of the PR for anyone
 * without bypass (`blocking`), does not affect it, belongs to the human review stage, is a required-checks requirement (ticket 15) or is
 * unknown (indeterminate, never ready). `merge`/`reason`/`notes` are absent in explanations recorded before ticket 39.
 */
export type ModalityView = {
  type: string;
  source: string;
  interpretation: 'required-checks' | 'not-check-related' | 'human-stage' | 'merge-blocking' | 'unsupported';
  merge?: 'blocking' | 'not-blocking' | 'human-stage' | 'checks' | 'unknown';
  reason?: string;
  notes?: string[];
};
/** One of GitHub's merge methods: a merge commit, a squash or a rebase. */
export type MergeMethod = 'merge' | 'squash' | 'rebase';
/** The mergeability fact a confirmed conflict rests on (`mergeable:false` or `rebaseable:false`): one of the two read fields. */
export type ConflictEvidence = 'mergeable:false' | 'rebaseable:false';
/** The merge methods the repository accepts, complete, or unknown with the read's code (an unread source never accepts a method). */
export type AcceptedMergeMethods = { state: 'complete'; value: MergeMethod[] } | { state: 'unknown'; code: string; nextStep: string };
/**
 * Ticket 15 (spec §9.2): explanation of the required checks of the own PR's current head at one instant. Not readiness (ticket 16), not
 * a repair trigger (ticket 22) and not a snapshot: separate reads between `observedAt` and `completedAt`, each with its completeness.
 * `satisfied` only with complete reads, every requirement satisfied and no other reason.
 */
export type ChecksEvaluation = {
  at: string;
  observedAt: string | null;
  completedAt: string | null;
  outcome: 'satisfied' | 'waiting' | 'failing' | 'blocked' | 'indeterminate' | 'not-applicable';
  reasons: CheckReason[];
  pullRequest: {
    number: number;
    url: string | null;
    headSha: string | null;
    headRef: string | null;
    baseRef: string | null;
    baseTip: string | null;
    mergeCommitSha: string | null;
    state: 'open' | 'closed' | null;
    merged: boolean | null;
    draft: boolean | null;
    /** Names of the labels on the pull request, from the PR read; null when the PR was not read and absent on evaluations recorded before it. */
    labels?: string[] | null;
  };
  /**
   * Whether some merge method the repository accepts can integrate the pull request, decided by that method's own mergeability fact:
   * `none` when one of them can, `conflict` when none can and each result is confirmed, `unknown` when one is still computing, the accepted
   * methods are unknown, or the repository accepts none. Not a checks reason by itself.
   */
  conflict: 'none' | 'conflict' | 'unknown';
  /**
   * The mergeability fact that decided a confirmed conflict: the one of a method that needs the merge commit when the repository accepts
   * one, the rebase one when rebase is the only accepted method. Absent in explanations recorded before the accepted methods were read.
   */
  conflictEvidence?: ConflictEvidence | null;
  /** The merge methods the repository accepts (its settings intersected with its pull request rules). Absent in older explanations. */
  acceptedMergeMethods?: AcceptedMergeMethods;
  strict: { required: boolean; sources: string[]; state: 'not-required' | 'up-to-date' | 'behind' | 'unknown'; behindBy: number | null };
  /** `empty-without-base-rules`: only the classic protection was read for requirements and has none; the base rules were not read by the
   * Operator's decision (`requireBaseProtection: false`), so the empty set does not come from complete reads. */
  requiredSet: 'empty-complete' | 'empty-without-base-rules' | 'non-empty' | 'unknown';
  requirements: CheckRequirementView[];
  /** Current results no requirement names: visible only, never a repair by themselves (bounded). */
  optional: CheckResultView[];
  /** Results reported for another commit than the current head (never borrowed). */
  otherSha: CheckResultView[];
  /** Every active rule of the base and how it was interpreted; `unsupported` or an unknown merge impact makes the evaluation indeterminate,
   * a `merge-blocking` rule makes it blocked (ticket 39). */
  modalities: ModalityView[];
  completeness: Record<'pullRequest' | 'baseTip' | 'classic' | 'rules' | 'checkRuns' | 'statuses' | 'comparison' | 'recheck', string>;
  /** Local gates the Builder declared as GitHub required checks (ticket 13) versus what GitHub requires; a GitHub result never proves a local gate. */
  localGates: { declared: string[]; requiredByGitHub: string[]; notRequiredByGitHub: string[] };
  notes: string[];
  nextStep: string;
  limitations: string[];
};
/** Latest explanation and a bounded history of earlier ones (old heads stay visible as history, never as current evidence). */
export type ChecksView = {
  latest: ChecksEvaluation;
  history: { at: string; headSha: string | null; outcome: ChecksEvaluation['outcome']; reasons: string[] }[];
};
/**
 * One independent reason why readiness is not established. `confirmed`: the condition is known lost or unmet
 * (the Factory restores draft when it placed ready, or whoever placed it while a Correction is open); `uncertain`: transient, incomplete or unknown (internal confirmation withdrawn, flag kept).
 */
export type ReadinessReason = {
  area: 'ownership' | 'publication' | 'content' | 'checks' | 'conflict' | 'merge' | 'impediment' | 'dependencies' | 'concurrency' | 'installation' | 'closed';
  certainty: 'confirmed' | 'uncertain';
  code: string;
  subject?: string;
};
/** The correlated external facts one evaluation used. A change of identity/head/base/requirements before a conversion invalidates it. */
export type ReadinessBasis = {
  pullRequest: number;
  nodeId: string;
  headSha: string | null;
  baseRef: string | null;
  baseTip: string | null;
  strict: boolean;
  requirements: string | null;
  verifiedHead: string | null;
  contentSha256: string | null;
  checksAt: string | null;
  checksOutcome: ChecksEvaluation['outcome'] | null;
  draft: boolean | null;
};
/** The warning label the declared gates of the verified content demand, and the label observed on the own PR. */
export type GateLabelState = {
  /** The rule on the verified published content: at least one declared gate has an outcome other than `passed`. */
  wanted: boolean;
  /** Whether the own PR carries the warning label, from the complete PR read; null when not observed. */
  present: boolean | null;
};
/** One write of the warning label (put or take) attempted to make the PR match the verified content. Putting and taking a label are
 * idempotent, so an outcome that did not land, or is unknown, is tried again on the next evaluation. */
export type GateLabelWriteAttempt = {
  at: string;
  action: 'add' | 'remove';
  outcome: 'applied' | 'known-failure' | 'unknown';
  code: string | null;
  revocation: string;
};
/** `recheck`: computed from the fresh complete read taken immediately before a conversion; `recorded`: from the latest recorded explanation. */
export type ReadinessEvaluation = {
  at: string;
  source: 'recorded' | 'recheck';
  decision: 'ready' | 'not-ready' | 'unknown';
  reasons: ReadinessReason[];
  basis: ReadinessBasis;
  notes: string[];
  /** The warning label of the verified published content and the label observed on the own PR; absent when the PR is not published (and on
   * evaluations recorded before it). */
  gateLabel?: GateLabelState;
};
/**
 * One draft/ready conversion, a Factory (controller) effect: intent committed BEFORE the remote mutation, the attempt outside any commit, an
 * independent observation (discovery) and the durable confirmation. A `not-applied` conversion of the same basis is repeated by itself only
 * after a transient failure, a bounded number of times; otherwise it needs an operator authorization (or a new basis).
 */
export type ReadinessEffect = {
  effectId: string;
  action: 'mark-ready' | 'convert-to-draft';
  reason: string;
  basis: ReadinessBasis;
  intendedAt: string;
  state: 'intended' | 'attempted' | 'confirmed' | 'not-applied';
  /** The operator authorization this conversion consumed (request id), if any. */
  authorization: string | null;
  /** Committed right before the mutation is started: an `intended` conversion WITHOUT it provably never reached GitHub (no grant, no request). */
  sendingAt?: string | null;
  /** `headSha`: the head GitHub's mutation response reported (headRefOid). `message`: GitHub's own `message` of the first GraphQL error of a
   * refused mutation (bounded, secrets of the access redacted), absent when GitHub gave none. */
  attempt: {
    at: string;
    outcome: 'applied' | 'known-failure' | 'unknown';
    code: string | null;
    revocation: string;
    headSha?: string | null;
    message?: string;
  } | null;
  observation: { at: string; draft: boolean | null; headSha: string | null; code: string | null } | null;
  settledAt: string | null;
  /** Independent reads contradicting an APPLIED mutation response (lag), before the response is taken as the evidence. */
  contradictions?: number;
  /** Settled as not applied because it provably never reached GitHub (crash/abort after the intent, before sending). */
  neverSent?: boolean;
  /** The head the flag was changed on differs from the evaluated head (a push between the recheck and the mutation). */
  headMismatch?: { evaluated: string | null; observed: string | null } | null;
};
/**
 * Ticket 16: readiness dimension of a Work's own PR. Internal readiness (`internal`), the GitHub draft/ready flag (`flag`), human review and
 * delivery are distinct: a ready flag alone never certifies readiness; human review/approval and merge are never performed by the Factory.
 */
export type ReadinessView = {
  internal: 'ready' | 'not-ready' | 'unknown';
  since: string;
  latest: ReadinessEvaluation;
  /** The flag the Factory itself established (`publication`: the draft it published; `readiness-effect`: a confirmed conversion), and the
   * flag last observed on GitHub. */
  flag: {
    factory: 'draft' | 'ready';
    origin: 'publication' | 'readiness-effect';
    at: string;
    observed: 'draft' | 'ready' | 'unknown';
    observedAt: string | null;
  };
  /** Ready observed while the Factory had it as draft: visible only, never a certification nor a flag the Factory reverts. */
  humanReady: { observedAt: string } | null;
  /** One operator authorization, bound to the not-applied conversion it answers and consumed once. `human-draft` exists only in Works a
   * release that respected a human draft recorded: it is never consumed and stays only so forgetting the Work still finds its request. */
  authorization: {
    request_id: string;
    at: string;
    reason: string;
    purpose: 'repeat-conversion' | 'human-draft';
    binding: { kind: 'not-applied'; effectId: string } | { kind: 'human-draft' };
  } | null;
  effect: ReadinessEffect | null;
  /** Earlier settled conversions, oldest first (bounded). */
  effects: ReadinessEffect[];
  /** The last write of the warning label `factory:gate-not-passed` on the own PR (put or take); null when none was written, absent on Works
   * recorded before it. */
  gateLabelAttempt?: GateLabelWriteAttempt | null;
  /** Presentation of the separate stages (spec §3.3): never merged into one status. */
  stages: { internal: 'ready' | 'not-ready' | 'unknown'; flag: 'draft' | 'ready' | 'unknown'; humanReview: 'human-stage'; delivery: 'not-delivered' };
  nextStep: string;
};
/**
 * The comments of a Ticket selected and bounded for the Builder, read ONCE with the Work's first Execution (they compose
 * version v1 of the Ticket) and carried unchanged by every later Execution; a comment written later is never read into it.
 */
export type TicketComments = BoundedComments & { observedAt: string; sha256: string };
/** The title and body of a GitHub issue (the body bounded: `truncated` says so), read ONCE with the Work's first Execution and carried unchanged. */
export type TicketIssueText = { observedAt: string; title: string | null; body: string | null; truncated: boolean; sha256: string };
/** Jira ticket 04: a Jira Card's summary and description (ADF as plain text, bounded: `truncated` says so) as read at dispatch. */
export type TicketContent = {
  source: 'jira-rest';
  key: string;
  url: string;
  observedAt: string;
  summary: string | null;
  description: string | null;
  truncated: boolean;
  sha256: string;
  /** Every comment of the Card (absent on a Work whose first Execution predates it). */
  comments?: TicketComments;
};
/**
 * Jira ticket 04: evidence of a Jira Work's admission (spec §3.5): the Card re-read by ID immediately before the commit, with the source
 * configuration in force — entry label and the single destination its components route to.
 */
export type JiraAuthorizationEvidence = {
  source: 'jira-rest';
  basis: {
    sourceConfigured: true;
    siteId: string;
    projectId: string;
    label: { name: string };
    route: { componentIds: string[]; repository: string };
  };
};
/**
 * Intended in the commit that ends the cycle, attempted while a complete read of the Ticket still shows the label, and confirmed only by a
 * complete read that shows it absent. A failure is attempted again on a later pass and never becomes an impediment.
 */
export type LabelExitView = {
  label: string;
  intendedAt: string;
  /** `superseded`: a later cycle of the Ticket became current first, and the label is its own (never removed for the ended one). */
  state: 'pending' | 'confirmed' | 'superseded';
  /** Removals sent, oldest first (bounded). None when the label was already gone at the first read. */
  attempts: { at: string; outcome: 'accepted' | 'failed' | 'unknown'; code?: string }[];
  confirmedAt: string | null;
};
export type WorkView = {
  work_id: string;
  cycle: number;
  predecessor: string | null;
  ticket: TicketRef;
  repository: { repository: string; repositoryId: number; base: string };
  /** `delivered`: a human merged the Work's own pull request and the Factory confirmed it; no new agent action follows.
   * `cancelled` (operator cancel; a later confirmed merge still delivers), `closed-unmerged` (own PR closed without merge: the cycle
   * stays current and undelivered with its counters; the PR open again resumes it, abandoning needs `cancel` + `new`). */
  result: 'open' | 'cancelled' | 'closed-unmerged' | 'delivered';
  authorization: (
    | {
        source: 'github-rest';
        basis: { repositoryConfigured: true; issueState: 'open'; label: { id: number; name: string } };
        publication: { observedAt: string; completeness: 'complete'; associatedPullRequests: 0; limitations: string[] };
      }
    | JiraAuthorizationEvidence
  ) & {
    state: 'authorized' | 'withdrawn';
    observedAt: string;
    tracking: string;
    /** The latest complete authorization read of the Ticket that changed this record, and the reads in a row that found it closed or without the label. */
    lastObservedAt?: string | null;
    withdrawal?: { observedAt: string; codes: string[]; reads: number } | null;
  };
  /** Ticket 25 (spec §12.3): the operator's cancellation. `stopping` until every own activity is confirmed ceased (Slot released only then). */
  cancellation?: CancellationView | null;
  /** Ticket 25: own PR closed without merge and the `reopen` effect (intent → attempt → observation → confirmation; never repeated implicitly). */
  closure?: ClosureView | null;
  /** `repair` (ticket 22): an open correction; repairs are selected before normal Works, FIFO by `repairSequence`, without preemption. */
  queue: { category: 'normal' | 'repair'; sequence: number; pending: boolean; repairSequence?: number };
  impediments: Impediment[];
  dependencies: DependencyState;
  dispatch: {
    state: 'held' | 'eligible' | 'executing';
    reasons: string[];
    /** The capacity wait behind `BOOT_CAPACITY_WAIT`, with its cause as the sandbox or its service gave it (Operator decision 5: the cause stays visible). */
    capacityWait?: { code: string; cause: string | null; notBefore: string; waitSeconds: number; attempt: number };
    /** the Harness wait behind `HARNESS_QUOTA_WAIT` (a used-up quota) or `HARNESS_RATE_WAIT` (a rate limit of the provider): its code,
     * until when, and the credential it holds (null: unnamed). */
    quotaWait?: { code: string; until: string; credential: string | null };
  };
  execution: ExecutionView | null;
  branch: string | null;
  /** Ticket 14: the own pull request once discovery linked it (questions then belong to its surface). */
  pullRequest: { number: number; url: string } | null;
  /** Ticket 14 (absent on earlier records): publication of the verified content, its discoveries and the linked own PR. */
  publication?: PublicationView | null;
  /** Ticket 15 (absent on earlier records): explanation of the GitHub required checks of the linked own PR's current head. */
  checks?: ChecksView | null;
  /** Ticket 16 (absent on earlier records): internal readiness, the draft/ready flag and the conversions of the own PR. */
  readiness?: ReadinessView | null;
  /** Earlier Executions of this Work, oldest first (a recovery Execution replaces `execution`, never erasing its predecessor). */
  previousExecutions: ExecutionView[];
  /** Question identities of this Work, in recording order. */
  questions: string[];
  /** Last processed comment of the Ticket (complete listings only): GitHub comment id, or Jira `(created, commentId)` of the origin Card. */
  inputs: { cursor: InputCursor | null };
  /** Ticket 19: budget snapshot (null on Works admitted before it, until their next budget commit). */
  budget: WorkBudget | null;
  /** The measurement that refused the next Execution at the cost ceiling (absent until then), kept so the Question says what was spent. */
  costMeasurement?: CostMeasurement | null;
  /** The correction under way (identity kept across its activations); opened by the repair flows (tickets 22/23). */
  correction: WorkCorrection | null;
  /** Ticket 22: closed corrections of this Work, oldest first (bounded): what each treated, how it closed. A repeated event is never charged again. */
  corrections?: ClosedCorrection[];
  /** Ticket 23 (absent on earlier records): human feedback of the own PR/Ticket recorded for the next safe activation of a correction. */
  feedback?: FeedbackView | null;
  /** The Notices of the Work's Impediments on its Ticket (absent on earlier records), most recent last. */
  notices?: WorkNotice[];
  /** The Claim the Work's admission recorded for its Ticket (absent on Works admitted before Claims existed: none is owed). */
  claim?: WorkClaim | null;
  /** The Incorporation reports of the human changes the Factory incorporated (absent on earlier records), most recent last, bounded. */
  incorporationReports?: IncorporationReport[];
  /** The replies to the `/factory` comments of the Work's Jira Card (absent before storage format 9, and on GitHub), most recent last. */
  cardReplies?: CardReply[];
  /** The Delivery report of a Jira Work whose own pull request was merged (absent until then, and on GitHub). */
  deliveryReport?: DeliveryReport;
  /** The Notas do Builder of this Work (absent on earlier records), oldest first: one comment on the Ticket each, never edited. */
  builderNotes?: BuilderNoteView[];
  /** Presentation only, derived on each read (never stored): the Claim the factory could not publish yet, while it retries. */
  unpublishedClaim?: UnpublishedClaimView | null;
  /** Presentation only, derived on each read from the configuration in force (never stored): present only when the base branch is not verified. */
  unverifiedBaseBranch?: UnverifiedBaseBranchView;
  /** A pending operational recovery (ticket 26 decides it); consumed by the start of the recovery Execution. */
  /** v2 ticket 07: absent until a preservation gate accepted (only on a sandbox without a persistent disk). */
  preservation?: PreservationView;
  /** v2 ticket 09 (V2-14): the ended boots of this Work, oldest first and bounded, across its Executions (only on a sandbox without a
   * persistent disk). Two consecutive ones ended by a swap or a loss without a new commit on `origin` block the next boot. */
  bootLedger?: BootLedgerEntry[];
  /** v2 ticket 12 (V2-17): environments of this Work lost before publication, oldest first (bounded). Absent: none was recorded. */
  losses?: LossRecord[];
  /** v2 ticket 13 (Operator decision 8): the latest divergence of the Work branch found at a resume, and its decision. */
  originDivergence?: OriginDivergenceView;
  /**
   * The native GitHub stack the Factory put this Stacked Work's pull request on, right above its Base's pull request. `base`: the Base's
   * work_id (the Work right below, maybe not its Dependency); `ticket`: the Base's Ticket as shown (`#n` or a Jira key); `stack`: the stack's
   * number on GitHub, null while the pull request, retargeted to the stack's top, waits to contain that top's head before it joins.
   * `ancestry`: the latest comparison of the Base's head with this Work's head (rebase onto the Base when it changes). `trunkConflict`: its
   * pull request conflicts only with the trunk: `STACK_TRUNK_CONFLICT` when inherited from the Base, `STACK_OWN_TRUNK_CONFLICT` when the
   * conflict is its own (absent or null: it does not, or that is not known).
   */
  stack?: {
    base: string;
    ticket?: string;
    basePullRequest: number;
    stack: number | null;
    at: string;
    ancestry?: StackAncestry | null;
    trunkConflict?: StackConflict | null;
  } | null;
  /**
   * The bottom of a Stacked Work's stack: the latest comparison of the trunk tip read in its own checks with its head (`contained` when the
   * tip is an ancestor of the head), used to decide whether a `STACK_TRUNK_UPDATE_REQUIRED` Repair still has somewhere to go. Absent or
   * null: not compared yet, or the Work is not the bottom of a stack.
   */
  trunkAncestry?: StackAncestry | null;
  /** The stop of this Stacked Work behind its `STACK_STOPPED` Impediment; absent or null: it is not stopped. */
  stackStop?: StackStop | null;
  /**
   * The Base's branch this Stacked Work starts over, found absent on `origin` while that Base is not merged, behind the `ORIGIN_BASE_ABSENT`
   * Impediment: `base`, the Base's Ticket as shown (`#n` or a Jira key). Absent or null: it is not blocked by it.
   */
  baseAbsent?: BaseAbsence | null;
  /**
   * The Delivered Base whose merge commit was not read yet, whose branch this Work's publication targets: nothing is published nor activated
   * there and the Work waits, with this code in `status`, until a read of the Base brings the commit. Absent or null: no such wait.
   */
  baseMergeCommitUnread?: BaseMergeCommitUnread | null;
  /** The admission label taken off the Ticket once the cycle ended (delivery or cancellation). Absent: the cycle has not ended. */
  labelExit?: LabelExitView;
  /** Why the admission label back on the Ticket did not start the next cycle yet (latest reasons, re-read on each pass); absent: none. */
  newCycleRefusal?: { codes: NewCycleRefusalCode[]; since: string } | null;
  pendingRecovery: {
    reason: string;
    requestedAt: string;
    /** Ticket 26: persisted wait (calendar) before the recovery may start, its length and the attempt index it was derived from. */
    notBefore?: string;
    waitSeconds?: number;
    attempt?: number;
    executionId?: string | null;
    /**
     * `budget-continuation`: a continuation after a budget end with progress (charged to `continuations`, no wait). `contact-loss`: the wait
     * before the next boot after a Contact loss (5, 15 or 45 min, nothing charged). Absent: an operational recovery.
     */
    kind?: 'budget-continuation' | 'contact-loss';
  } | null;
  /** Ticket 50: persisted capacity wait after a boot/preparation refused for lack of host memory/storage (nothing started, nothing charged). */
  bootDeferral?: {
    code: string;
    executionId: string;
    requestedAt: string;
    notBefore: string;
    waitSeconds: number;
    /** the index of this wait in its run: of capacity refusals in a row, or (`WORKER_HARNESS_RATE_LIMIT`) of rate limits in a row of the credential. */
    attempt: number;
    /** The unconfirmed starts in a row this wait answers (1, 2); present only on the wait of an Unconfirmed start. */
    unconfirmedStarts?: number;
    /** v2 (Operator decision 5): the cause the sandbox gave for the refusal, when it gave one (the reason shown for the wait). */ detail?: string | null;
    /** a Harness wait (`WORKER_HARNESS_QUOTA_LIMIT`, `WORKER_HARNESS_RATE_LIMIT`) holds every role of this credential (`ExecutionPorts.builderCredential`, `reviewerCredentials`). */
    credential?: string | null;
  } | null;
  /** Ticket 50: operator remedy accepted with a retry, applied by the NEXT preparation (recreate the divergent artifact seeds) or, ticket 47, the
   * next boot (repair/replace a preserved disk that fails its check). */
  startRemedy?: { remedy: StartRetryRemedy; request_id: string; executionId: string; at: string; seeds: string[] } | null;
  /** Ticket 44: the environment declaration pinned in this Work (absent = Work admitted before ticket 44: generic guest, never re-evaluated). */
  environment?: WorkEnvironment;
  /** Ticket 44: the operator's retry of a failed/incomplete environment base preparation, consumed by the NEXT preparation only. */
  environmentRetry?: { request_id: string; executionId: string; at: string } | null;
  /** Presentation only (never persisted): limits/reservations/consumption, timeout, duration/last activity and the action required. */
  limits: LimitsView;
  /** Ticket 29, presentation only: this view is a compacted form of the Work (to fit one frame); the counts left out and where to read them. */
  compacted?: { history: number; previousExecutions: number; nextStep: string };
  /** Concrete scope updates authorized by the operator (ticket 11), in acceptance order. Later Ticket/link edits are never one. */
  scopeUpdates?: ScopeUpdateView[];
  /** Ticket 17 (absent on earlier records): observation of the own pull request and the confirmed merge that delivers the Work. */
  delivery?: DeliveryView | null;
  /** Ticket 17: cleanup of the Work's own resources after delivery, shown SEPARATELY from the delivery (a failed cleanup never undoes it).
   * Ticket 30: also the explicit, operator-confirmed environment cleanup of a cancelled Work (`explicit`). */
  cleanup?: CleanupView | null;
  /** Ticket 30 (absent on earlier records): retention of the Work's details (logs, sessions) and the explicit cleanup plans. */
  retention?: RetentionView | null;
  /** Ticket 31: explicit history deletion plans of this Work (once executed, the Work record itself is gone: see `ForgottenWork`). */
  forget?: { plans: ForgetPlan[] } | null;
  /** Ticket 31: ids of this Work's requests whose input carries operator text (answers, scope updates, readiness authorizations), any outcome. */
  contentRequests?: string[];
  admittedAt: string;
  history: (
    | { at: string; event: 'admitted'; origin: 'github-polling' | 'jira-polling'; sequence: number }
    | {
        at: string;
        event: 'dependencies-changed';
        origin: 'github-polling' | 'jira-polling';
        before: DependencyEvaluation['conclusion'] | null;
        after: DependencyEvaluation['conclusion'];
        evaluationId: string;
      }
    | {
        at: string;
        event:
          | 'execution-reserved'
          /** The first Execution over the trunk of a Work that started over a Base's branch: the Base was delivered (`<branch>-><trunk>`). */
          | 'stack-left'
          /**
           * An Execution over the trunk that continues the branch of a Work whose Base was delivered before its pull request existed: its
           * own commits are replayed onto the Base's merge commit, its review base (`<base work>:<upstream>-><merge commit>`).
           */
          | 'trunk-move'
          | 'execution-prepared'
          | 'execution-booted'
          | 'activation-requested'
          | 'session-resumption-refused'
          | 'execution-started'
          | 'execution-ended'
          | 'execution-held'
          | 'execution-released'
          | 'slot-released'
          | 'review-handoff'
          | 'reviewer-started'
          | 'reviewer-ended'
          | 'review-concluded'
          | 'review-delivered'
          | 'review-exempted'
          | 'review-refused'
          | 'review-empty'
          | 'review-verified'
          /* ticket 28 */
          | 'reviewer-retried'
          | 'reviewer-not-retried'
          | 'reviewer-resubmission-requested'
          | 'opinion-discovered'
          | 'opinion-carried'
          /* v2 ticket 07 */
          | 'preservation-accepted'
          | 'preservation-refused'
          | 'preservation-discarded'
          | 'preservation-checkpoint'
          /* v2 ticket 09 */
          | 'boot-swap-due'
          | 'boot-swap-notice'
          | 'boot-swapped'
          | 'boot-swap-ended'
          | 'boot-ended'
          | 'boot-loop-blocked'
          | 'boot-contact-lost-blocked'
          | /* v2 ticket 12 */ 'loss-recorded'
          | /* finding A9 */ 'recovery-blocked'
          | /* final review */ 'channel-report-unread'
            /* the Builder session of an Execution a substitute inherits could not be read for its lost commits (`detail`: the code) */
          | 'lost-session-unread'
          /* v2 ticket 13 */
          | 'origin-rewrite-followed'
          | 'origin-branch-absent-asked'
          | 'origin-branch-absent-resolved'
          /* a Nota do Builder recorded from what its invocation preserved, and one it could not record (`detail`: note id or code) */
          | 'builder-note-recorded'
          | 'builder-note-unrecorded';
        origin: 'controller-dispatch';
        executionId: string;
        detail?: string;
      }
    | {
        at: string;
        event: 'question-recorded' | 'question-published' | 'question-answered' | 'question-refused' | 'question-withdrawn';
        origin:
          | 'controller-dispatch'
          | 'controller-publication'
          | 'controller-readiness'
          | 'controller-cycles'
          | 'github-comment'
          | 'local-cli'
          | 'records-recovery'
          | 'jira-comment'
          | 'storage-migration';
        questionId: string;
        detail?: string;
      }
    | {
        at: string;
        event:
          | 'budget-reserved'
          | 'budget-consumed'
          | 'budget-released'
          | 'budget-exhausted'
          | 'budget-granted'
          | 'correction-opened'
          | 'correction-reason-added'
          | 'recovery-requested'
          /* ticket 48 */
          | 'continuation-requested'
          | 'budget-end-observed';
        origin: 'controller-budget' | 'local-cli';
        executionId: string | null;
        detail: string;
      }
    | { at: string; event: 'timeout-reached' | 'duration-reconciled'; origin: 'controller-clock'; executionId: string; detail: string }
    | {
        at: string;
        event:
          | 'repair-consolidated'
          | 'repair-withdrawn'
          | 'repair-revalidated'
          | 'repair-repeated'
          | 'correction-closed'
          | 'repair-continued'
          | 'repair-block-recovered';
        origin: 'controller-repair';
        correctionId: string | null;
        detail: string;
      }
    | {
        at: string;
        event: 'feedback-recorded' | 'feedback-withdrawn' | 'feedback-treated' | 'repair-requested' | 'resume-requested';
        origin: 'controller-feedback' | 'github-comment' | 'local-cli';
        feedbackId: string | null;
        detail: string;
      }
    | {
        at: string;
        event: 'scope-update-accepted' | 'scope-update-delivered' | 'scope-update-reoffered' | 'scope-update-consumed';
        origin: 'local-cli' | 'controller-dispatch';
        scopeUpdateId: string;
        detail?: string;
      }
    | { at: string; event: 'execution-reconciled' | 'recovery-wait-kept'; origin: 'controller-recovery'; executionId: string | null; detail: string }
    | { at: string; event: 'unconfirmed-start-probed'; origin: 'controller-recovery'; executionId: string; detail: string }
    | {
        at: string;
        event:
          | 'publication-evaluated'
          | 'publication-requested'
          | 'publication-started'
          | 'publication-linked'
          | 'publication-blocked'
          | 'publication-discovery-incomplete'
          /** The publication pass over the Work failed before its discovery ended (the supervision of its stack, for one): `<code>`. */
          | 'publication-discovery-failed'
          /* ticket 21 */
          | 'publication-diverged'
          | 'reconciliation-authorized'
          | 'reconciliation-queued'
          | 'reconciliation-not-authorized'
          | 'reconciliation-superseded'
          | 'publication-base-changed'
          | 'publication-base-restored'
          | 'reconciliation-failed'
          | 'publication-commit-lost'
          /* a human commit the Factory's own head lost: incorporated again by its SHA, or blocked because it cannot be fetched by its SHA */
          | 'human-commit-reincorporated'
          | 'human-commit-unfetchable'
          | /* ticket 61 */ 'publication-reevaluated'
          | /* acceptance A6 */ 'publication-block-lifted'
          | 'stack-joined'
          | 'stack-retargeted'
          | 'stack-stopped'
          | 'stack-resumed'
          | 'publication-base-merge-adopted'
          /** The adoption of the retarget after the Base's merge refused: `<reason>,...`, once per change of reasons. */
          | 'publication-base-merge-refused'
          /** The attempt left no pull request because the Base was delivered and its branch deleted: the Repair onto the trunk follows. */
          | 'publication-base-delivered'
          | 'incorporation-report-recorded'
          | 'incorporation-report-published'
          /* the Description gate of the publication in the boot: a refusal of the description, and the correction it was returned to */
          | 'publication-description-refused'
          | 'publication-description-corrected';
        origin: 'controller-publication';
        executionId: string | null;
        detail: string;
      }
    /** The operator asked to re-evaluate a blocked publication (`<request id>`); the readiness pass asks it once it returned the
     * pull request of a publication blocked only by its ready flag to draft. */
    | { at: string; event: 'publication-reevaluation-requested'; origin: 'local-cli' | 'controller-dispatch' | 'controller-readiness'; detail: string }
    | { at: string; event: 'checks-evaluated'; origin: 'controller-checks'; detail: string }
    /* ticket 44 */
    | { at: string; event: 'environment-evaluated'; origin: 'github-polling' | 'jira-polling' | 'controller-dispatch'; detail: string }
    /** Jira ticket 04: the Card's visible key changed (`PAG-42 -> FIN-18`); same identity (siteId, issueId), same Work and destination. */
    | { at: string; event: 'ticket-presentation-changed'; origin: 'jira-polling' | 'controller-dispatch'; detail: string }
    | {
        at: string;
        event:
          | 'readiness-evaluated'
          | 'readiness-intended'
          | 'readiness-attempted'
          | 'readiness-confirmed'
          | 'readiness-not-applied'
          | 'readiness-human-flag'
          /* one write of the declared-gate warning label on the own PR (put or take) */
          | 'readiness-gate-label';
        origin: 'controller-readiness';
        detail: string;
      }
    | { at: string; event: 'readiness-authorized'; origin: 'local-cli' | 'controller-dispatch'; detail: string }
    | {
        at: string;
        event:
          | 'delivery-observed'
          | 'delivery-confirmed'
          /** A merged head the Factory did not publish was proved to be the own content of the Work, over its Base. */
          | 'delivery-content-proved'
          /** The merge commit of a Delivered Base, recorded without it, completed by a later read of its own pull request. */
          | 'delivery-merge-completed'
          | 'cleanup-evaluated'
          | 'evidence-preserved'
          | 'cleanup-intended'
          | 'cleanup-result';
        origin: 'controller-delivery';
        detail: string;
      }
    | {
        at: string;
        event: CycleEvent;
        origin:
          | 'controller-cycles'
          | 'local-cli'
          /* the admission label put back on a Ticket whose cycle ended */
          | 'github-polling'
          | 'jira-polling'
          | /* the accepted answer of a Question Control asked */ 'controller-dispatch'
            /* Jira ticket 07: `/factory cancel` on the origin Card */
          | 'jira-comment';
        detail: string;
      }
    /** Ticket 41: correlated with the blocked Execution (ticket 29 `history --execution`). */
    | { at: string; event: 'blocked-recovery-overridden'; origin: 'local-cli'; executionId: string; detail: string }
    /** Ticket 51: the operator's decision on REVIEWER_RETRY_LIMIT (`<request id>:new-review-round` or `<request id>:cancel`). */
    | { at: string; event: 'review-retry-limit-decided'; origin: 'local-cli' | 'jira-comment'; executionId: string; detail: string }
    /** Ticket 50: operator retry of a refused boot/preparation; capacity wait; remedy applied by a preparation (correlated with the Execution). */
    | { at: string; event: 'blocked-start-retried'; origin: 'local-cli'; executionId: string; detail: string }
    | {
        at: string;
        event: 'boot-deferred' | 'harness-quota-wait' | 'harness-rate-wait' | 'start-remedy-applied';
        origin: 'controller-recovery';
        executionId: string;
        detail: string;
      }
    /** The Factory lifted internal losses of the Execution by itself (the lifted Impediment codes). */
    | { at: string; event: 'internal-loss-recovered'; origin: 'controller-recovery'; executionId: string; detail: string }
    /** Ticket 47: how the environment's previous boot was stopped (`<boot>:clean|forced:<reason>`), recorded with the next boot. */
    | { at: string; event: 'previous-boot-stop'; origin: 'controller-recovery'; executionId: string; detail: string }
    | { at: string; event: RetentionEvent; origin: 'controller-retention' | 'local-cli'; detail: string }
  )[];
};
/** Ticket 50: a boot/preparation refusal that blocks recovery (cessation from the reconciliation) and the operator's explicit, audited retry. */
export type BlockedStartView = {
  code: string;
  detail: string | null;
  at: string;
  cessation: 'confirmed' | 'unconfirmed';
  retry: {
    request_id: string;
    operator: { kind: 'local-administrator' };
    at: string;
    code: string;
    remedy: StartRetryRemedy | null;
    recoveryRequest: 'requested' | 'already-open';
  } | null;
};
/** Ticket 41: a lost Builder request that blocks recovery, and the operator's explicit decision to continue without it. */
export type BlockedRequestView = {
  reference: string;
  code: string;
  questionId: string | null;
  records: string[];
  at: string;
  /** Absent = a lost Builder request. `returned-failure` = the Execution itself returned a failure that is not transient;
   * `unexpected-failure` = an unexpected failure of the Factory stopped it before any worker started, and its hold released it. No request
   * was lost in either (`records` is empty): the same block, reference and explicit operator override. */
  cause?: 'returned-failure' | 'unexpected-failure';
  /** `factory`: the Factory continued by itself without the lost request (one operational recovery). */
  override: {
    request_id: string;
    operator: { kind: 'local-administrator' } | { kind: 'factory' };
    at: string;
    reference: string;
    /** `already-open`: the recovery the blocked Execution itself was charged to stayed pending, and the override reused it. */
    recoveryRequest: 'requested' | 'already-open';
  } | null;
};
/** Ticket 51: the operator's decision on REVIEWER_RETRY_LIMIT. There is no decision that accepts the unverified round. */
export type ReviewRetryLimitDecisionView = {
  decision: 'new-review-round' | 'cancel';
  request_id: string;
  /** Jira ticket 07: `jira` = a `/factory cancel` on the Work's origin Card (the observed author account). */
  /** `factory`: the Factory opened the new review round by itself. */
  operator: { kind: 'local-administrator' } | { kind: 'jira'; accountId: string } | { kind: 'factory' };
  at: string;
};
/** History events of a Work's cycle (authorization reads, cancellation, closure/reopen). */
export type CycleEvent =
  | 'authorization-withdrawn'
  | 'authorization-restored'
  | 'cancel-requested'
  | 'cancellation-ceased'
  | 'resume-accepted'
  | 'pull-request-closed-unmerged'
  | 'pull-request-reopened'
  | 'reopen-intended'
  | 'reopen-attempted'
  | 'reopen-confirmed'
  | 'reopen-not-applied'
  | 'cycle-created'
  | 'repository-removed'
  | 'repository-restored'
  | 'ticket-source-removed'
  | 'ticket-source-restored'
  | 'successor-created';
/** Ticket 25: cancellation of a Work (spec §3.4 "Interromper/cancelar": request, prohibitions and stop intent; physical confirmation later). */
export type CancellationView = {
  request_id: string;
  requestedAt: string;
  state: 'stopping' | 'ceased';
  ceasedAt: string | null;
  /** The Execution active (or holding a Slot) when the cancellation was accepted, if any. */
  executionId: string | null;
  nextStep: string;
};
/** Ticket 25: closure of the own PR without merge and the single reopen effect requested by the operator. */
export type ClosureView = {
  observedAt: string;
  pullRequest: number;
  reopen: {
    effectId: string;
    request_id: string;
    intendedAt: string;
    state: 'intended' | 'attempted' | 'confirmed' | 'not-applied';
    sendingAt: string | null;
    attempt: { at: string; outcome: string; code: string | null } | null;
    observation: { at: string; outcome: string } | null;
    settledAt: string | null;
  } | null;
  /** Why the own PR cannot be reopened, read on origin after a reopen that was not applied: its head branch no longer exists. */
  cause?: 'BRANCH_ABSENT' | null;
  nextStep: string;
};
export type CounterView = {
  limit: number;
  granted: number;
  effectiveLimit: number;
  consumed: number;
  reserved: 0 | 1;
  reservedBy: string | null;
  available: number;
  exhausted: boolean;
};
/** `elapsedMs` is a monotonic measurement (live or measured) or null; `unknown` is never shown as zero. */
export type DurationView = {
  state: 'not-recorded' | 'not-started' | 'running' | 'measured' | 'lower-bound' | 'unknown';
  elapsedMs: number | null;
  lowerBoundMs: number | null;
  calendarEstimateMs: number | null;
  clock: 'controller-monotonic' | null;
  startedAt: string | null;
  lastActivity: ExecutionTiming['lastActivity'];
  note: string;
};
export type LimitsView = {
  corrections: CounterView | null;
  recoveries: CounterView | null;
  continuations: CounterView | null;
  /** The cost ceiling with the spend this view measured; absent from a view that measures no spend (the list and the status), and null on
   * a Budget without a ceiling. */
  cost?: CostCeilingView | null;
  grants: number;
  timeout: { seconds: number | null; scope: 'per-execution'; reached: ExecutionTiming['timeout']; overrun: ExecutionTiming['overrun'] };
  duration: DurationView;
  actions: { code: string; nextStep: string }[];
};
/** One authorized scope change (spec §6.2/§11.3), never applied to a running activity. `pending` = will go with the next activation;
 * `delivered` = sent in the first prompt of a started Execution but its consumption is not yet evidenced; `consumed` = that Execution
 * ended COMPLETED with confirmed cessation. A delivery whose Execution ended otherwise returns to `pending` (re-offered, never lost) — and
 * the concrete reason is re-offered as-is, never broadened. */
export type ScopeUpdateView = {
  scopeUpdateId: string;
  reason: string;
  sha256: string;
  acceptedAt: string;
  origin: { kind: 'local-cli'; request_id: string };
  acceptedDuring: 'idle' | 'question-wait' | 'activity';
  state: 'pending' | 'delivered' | 'consumed';
  executionId: string | null;
  deliveredAt: string | null;
  consumedAt: string | null;
  consumption: 'execution-completed' | null;
  reoffers: number;
};
/** The installation's Slots (the sum) and those of each Sandbox adapter, in the order of the list. */
export type SlotsView = { capacity: number; held: number; adapters: { adapter: string; capacity: number; held: number }[] };
/** An Execution with a hold that still occupies its Slot, since its cessation is not confirmed. */
export type HeldExecutionView = { work_id: string; executionId: string; code: string; since: string; nextStep: string };
/**
 * The bounded form of a Work too large for one `list` frame: its size never grows with the Work's history, Questions or rounds (the
 * detail is in `show`/`history`, which `omitted` names). A full WorkView satisfies it, so the Painel reads both with the same rules.
 */
export type ListWorkSummary = Pick<
  WorkView,
  'work_id' | 'cycle' | 'predecessor' | 'ticket' | 'repository' | 'result' | 'queue' | 'dispatch' | 'branch' | 'pullRequest' | 'pendingRecovery'
> & {
  impediments: Pick<Impediment, 'code' | 'nextStep'>[];
  execution: (Pick<ExecutionView, 'executionId' | 'state'> & { dispatch: Pick<ExecutionView['dispatch'], 'phase'> }) | null;
  dependencies: { latest: Pick<DependencyEvaluation, 'conclusion' | 'stackedOn' | 'notStacked'> | null };
  readiness?: { internal: ReadinessView['internal']; flag: Pick<ReadinessView['flag'], 'observed'> } | null;
  stack?: Pick<NonNullable<WorkView['stack']>, 'ticket' | 'trunkConflict'> | null;
  bootDeferral?: Pick<NonNullable<WorkView['bootDeferral']>, 'code'> | null;
  unpublishedClaim?: WorkView['unpublishedClaim'];
  omitted?: { nextStep: string };
};
/** `Work`: the full WorkView; on a page over the socket, a Work too large for the frame may come as its ListWorkSummary. */
export type ListView<Work = WorkView> = {
  kind: 'list';
  paused: boolean;
  dispatch: 'closed' | 'open';
  dispatchReason: DispatchReason | null;
  slots: SlotsView;
  queues: { normal: string[]; repair: string[] };
  /** Each Work with its phase, computed by the same rule as `show`'s chain, and its held Execution. */
  works: (Work & { phase: ChainView['phase']; heldExecution: HeldExecutionView | null })[];
  selection: Selection;
  polling: PollingView;
  limitations: string[];
  /** Ticket 31: Works whose history was deleted, as their minimal memory only. */ forgotten?: ForgottenWork[];
  /** Ticket 29: the page of `works` (queues/selection stay installation-wide). */
  page: PageView;
};
export type ShowView =
  | {
      kind: 'work';
      work: WorkView;
      lastPolled: CandidateView | null;
      questions: QuestionView[];
      /** Ticket 29: the correlated chain and the observations behind it (presentation; the dimensions above stay the authority). */
      chain: ChainView;
      /** Ticket 29: what was left out so the view fits one frame, and the paged commands that show it (null = nothing omitted). */
      omitted: { history: number; previousExecutions: number; questions: number; executions: PageView; nextSteps: string[] } | null;
    }
  | { kind: 'work-not-found'; work_id: string; nextStep: string }
  /** Ticket 31: the Work's history was deleted by `forget`; only its minimal cycle memory remains (never "not found", never "expired"). */
  | { kind: 'work-forgotten'; work_id: string; memory: ForgottenWork; notRecoverable: string[]; nextStep: string };
export type QuestionQueryView =
  | { kind: 'question'; question: QuestionView }
  | { kind: 'question-not-found'; question_id: string; nextStep: string }
  /** Ticket 31: the Question belonged to a Work whose history `forget` deleted (its text and answer are gone, never "not found"). */
  | { kind: 'question-forgotten'; question_id: string; work_id: string; nextStep: string };
/**
 * What a commit of the storage survives, and the price of it. `power-loss` is the installed factory's: WAL with `synchronous = FULL`, so
 * every commit is fsynced before it is acknowledged, and the store refuses a storage that cannot give it. `process-loss` keeps the same WAL
 * and the same commits and drops only the barrier a power cut needs: an acknowledged commit still survives a process crash, and the OS still
 * holds it. A flow test that proves no power cut opens its storage this way instead of paying one fsync per commit; nothing else may.
 */
export type StorageDurability = 'power-loss' | 'process-loss';
/** The pragma each durability asks for, as `status` reports it. */
export type StorageDurabilityView = 'FULL' | 'NORMAL';

/** One Execution still running under a Factory definition the installation replaced, in the commit it fixed at its dispatch. */
export type DefinitionTransitionView = { work_id: string; executionId: string; commit: string };

export type ControlStatus = {
  /** Jira ticket 05 (absent while no Jira Card was evaluated): pre-admission impediments (local diagnosis) and Jira comments not yet published. */
  jiraNotices?: JiraNoticeStatus;
  /** Jira ticket 08 (absent while no Jira link was intended): the Works' links on their Cards not yet confirmed, with their diagnostic. */
  jiraLinks?: JiraLinkStatus;
  /** The Triage section (absent while no Triage capacity is composed and no request exists). */
  triage?: TriageStatusView;
  /** The Retro section of the served repositories (absent without the `retro` block). */
  retro?: RetroStatusView;
  controller_run_id: string;
  /** The Operator's pause; an application of a Factory definition never pauses the installation by itself. */
  paused: boolean;
  /**
   * The in-progress Executions whose fixed Factory definition commit is not the one in force (absent: none in transition, or no definition
   * of a repository). It shows the transition while it lasts; every Execution ends in the definition it fixed.
   */
  definitionTransitions?: DefinitionTransitionView[];
  dispatch: 'closed' | 'open';
  dispatchReason: DispatchReason | null;
  slots: SlotsView;
  /** The held Executions, each occupying one of the Slots counted in `slots.held`. */
  heldExecutions: HeldExecutionView[];
  historyLength: number;
  /** The controller's GitHub requests by origin and the rate limit GitHub last reported per installation (absent: not measured). */
  github?: GitHubUsage;
  works: {
    total: number;
    open: number;
    /** Ticket 25 (absent before it): cancelled Works and own PRs closed without merge, never confused with delivery. */
    cancelled?: number;
    closedUnmerged?: number;
  };
  /** Ticket 17: delivered Works and their cleanup, counted separately (a pending cleanup never undoes a delivery). */
  delivery: { delivered: number; cleanup: { waiting: number; pending: number; complete: number } };
  /** Ticket 30 (absent before it): detail retention. Undelivered Works keep everything until explicit cleanup (their growth is visible here). */
  retention?: RetentionStatus;
  /** Ticket 31: Works forgotten so far; every other total/aggregate here covers only the Works still remembered (never the whole installation life). */
  forgotten?: {
    works: number;
    delivered: number;
    cancelled: number;
    note: string;
    /** D-07: forgotten Works whose storage scrub has not completed yet (re-attempted by the owner). */ scrubPending?: number;
  };
  queues: { normal: number; repair: number };
  dependencies: { satisfied: number; pending: number; inconclusive: number; notEvaluated: number };
  /** `publications`: the Questions whose comment is not published yet, counted by their publication state. */
  questions: { open: number; answered: number; unpublished: number; publications: Record<Exclude<ConversationState, 'published' | 'withdrawn'>, number> };
  /** The Claims of the remembered Works not published yet, counted by their publication state (`factory list` names each Work's). */
  claims: Record<Exclude<ConversationState, 'published' | 'withdrawn'>, number>;
  /** The same for the Notices (those of the remembered Works and of the refused Tickets), the replies to `/factory` commands and the Incorporation reports. */
  notices: ControlStatus['claims'];
  replies: ControlStatus['claims'];
  reports: ControlStatus['claims'];
  selection: { next: string | null };
  polling: Omit<PollingView, 'repositories' | 'sources'> & {
    /** `refusals` is absent while no Ticket of the repository is refused. */
    repositories: (Omit<RepositoryPollView, 'candidates'> & { refusals?: RepositoryRefusals })[];
    sources?: Omit<JiraSourcePollView, 'candidates'>[];
  };
  persistence: { sqliteVersion: string; sqliteSourceId: string; journalMode: 'wal'; synchronous: StorageDurabilityView };
  /** Ticket 26: boot reconciliation of THIS run (null before it ran or when nothing was composed to reconcile). */
  recovery: RecoveryView | null;
  /** Ticket 33: storage format and how the previous controller run of this storage ended (`crash`: it never recorded an end). */
  storage: { format: number; previousRun: { runId: string; startedAt: string; endedAt?: string; end: 'clean' | 'uncertain' | 'failed' | 'crash' } | null };
  /** Ticket 29 (spec §12.1): impediments of open Works by code, and non-token consumption (tokens/cost: `factory usage`). */
  impediments: { works: number; codes: Record<string, number> };
  consumption: {
    executions: { total: number; active: number };
    corrections: { consumed: number; reserved: number };
    recoveries: { consumed: number; reserved: number };
    time: { measuredMs: number; lowerBoundMs: number; unknown: number; measurement: UsageMeasurement };
    usage: { query: 'usage' };
  };
};
export type RecoveryView = {
  at: string;
  inventory: 'empty' | 'unknown' | 'listed';
  reconciled: number;
  ceased: number;
  unconfirmed: number;
  global: string[];
  cachePreparing: (number | null)[];
  /** Caches still left in preparation after the owner's repair-free reconciliation, with the explicit operator action. */
  cache: { repositoryId: number | null; state: string; nextStep: string | null }[];
};
export interface Control {
  /** `refused`: nothing changed; `code` says why (`INVALID_COMMAND`, `REQUEST_ID_CONFLICT`, or the command's own reason). */
  accept(input: ControlInput): Promise<ControlReceipt | { kind: 'refused'; code: string }>;
  inspect(
    query: ControlQuery,
  ): Promise<
    | ControlStatus
    | { kind: 'request'; receipt: ControlReceipt | null }
    | AccessView
    | ListView
    | ListView<ListWorkSummary>
    | ShowView
    | QuestionQueryView
    | TriageRequestsView
    | TriagesView
    | RetrosView
    | RetroView
    | TriageDetailView
    | TriageTranscriptView
    | { kind: 'triage-not-found'; request: string; nextStep: string }
    | HistoryView
    | LogsView
    | LogPageView
    | UsageView
    | { kind: 'work-not-found'; work_id: string; nextStep: string }
    | { kind: 'work-forgotten'; work_id: string; memory: ForgottenWork; notRecoverable: string[]; nextStep: string }
  >;
  /** `uncertain`: stopped, but some own activity is not confirmed ceased or not durably settled (cessation unconfirmed, Slot held); the next boot reconciles it and it is never a clean stop. A Factory definition is applied in the run, never by stopping it. */
  run(signal: AbortSignal): Promise<{ kind: 'clean' | 'failed' | 'uncertain' }>;
}

// ---- Ticket 17: confirmed delivery and owned cleanup (spec §12.3) ----
/** Identity of the Work's own pull request as the publication discovery linked it (ticket 14); the only PR whose merge delivers the cycle. */
export type OwnPullRequestIdentity = {
  pullRequestId: number;
  nodeId: string;
  number: number;
  url: string;
  headRef: string;
  base: string;
  /** Heads the Factory itself published/linked as this PR's head (ticket 14 `linkedHeads` + the linked head): the only own content. */
  heads: string[];
};
/** One read of the own pull request. `unavailable` concludes nothing (no merge, closure or absence). */
export type MergeObservation = {
  at: string;
  observedAt: string | null;
  outcome: 'open' | 'closed-unmerged' | 'merged' | 'identity-mismatch' | 'merge-unconfirmed' | 'unavailable';
  reasons: string[];
};
/** Confirmed merge facts: what makes the Work delivered (never an issue/PR closure or a Builder message). */
/** `mergeCommitSha`: recorded when GitHub reports it; the merge itself is evidenced by `merged_at` on the closed own PR. */
export type MergeFacts = {
  mergedAt: string;
  mergeCommitSha: string | null;
  /** Where `mergeCommitSha` came from, and why it is missing when it is (absent on records written before this field). */
  mergeCommitOrigin?: MergeCommitOrigin;
  headSha: string;
  pullRequestId: number;
  number: number;
  url: string;
  /** Whether GitHub sent `merge_commit_sha` in the read that confirmed the merge (absent on records written before this field). */
  mergeCommitShaReport?: MergeCommitShaReport;
};
/** What one read of a pull request says of `merge_commit_sha`: it sent the value, it sent an explicit null, or it sent no key at all. */
export type MergeCommitShaReport = 'value' | 'null' | 'absent';
/** The merge commit a later read of a Delivered Base's own pull request completes: which pull request, the commit, and where it came from. */
export type MergeCommitCompletion = { number: number; commit: string; origin: MergeCommitOrigin | null; reported: MergeCommitShaReport };
export type DeliveryView = {
  state: 'watching' | 'delivered';
  /** The own pull request as last read or adopted: its current base and own heads, never only those of the first read. */
  pullRequest: OwnPullRequestIdentity;
  /** Bounded latest observations (identical consecutive outcomes counted once). */
  observations: MergeObservation[];
  /** `duringActivity`: the Execution that was active when the merge was confirmed (it is interrupted; no new action follows). */
  merge: (MergeFacts & { confirmedAt: string; observedAt: string; duringActivity: string | null }) | null;
  /** Last read of the own pull request (any outcome): the desk reads the least recently read Works first (no starvation). */
  lastReadAt?: string | null;
  nextStep: string;
};
/** `lost-markers` (v2 ticket 12): the Work's loss marker refs on `origin` (`refs/factory/lost/<work>/*`); never a branch. */
export type CleanupResourceKind = 'environment' | 'checkout' | 'local-branch' | 'temporaries' | 'remote-branch' | 'lost-markers';
/** `refused`/`kept` are never retried automatically: an operator decides (no fresh write grant is issued for them). */
export type CleanupOutcome = 'removed' | 'absent' | 'partial' | 'failed' | 'refused' | 'kept' | 'indeterminate';
/** Intent recorded BEFORE the effect, result after it; an intent without result (crash) becomes `indeterminate`, never success. */
export type CleanupAttempt = { effectId: string; intentAt: string; resultAt: string | null; outcome: CleanupOutcome | 'intended'; code: string | null };
export type CleanupResourceView = {
  id: string;
  kind: CleanupResourceKind;
  target: string;
  environment: string | null;
  ownership: string;
  state: 'pending' | CleanupOutcome;
  attempts: CleanupAttempt[];
};
export type PlannedCleanupResource = Omit<CleanupResourceView, 'state' | 'attempts'>;
/** Evidence of an environment preserved in the protected records area BEFORE it may be removed. */
export type EvidencePreservationView = {
  environment: string;
  state: 'preserved' | 'absent' | 'failed';
  at: string;
  code: string | null;
  reference: { workId: string; id: string; manifestSha256: string; files: number; bytes: number } | null;
};
export type CleanupView = {
  /** `waiting`: not eligible yet (reasons); `pending`: some own resource is not concluded (failed/partial/indeterminate/refused/not tried);
   * `complete`: every planned own resource is removed or proven absent. */
  state: 'waiting' | 'pending' | 'complete';
  eligibility: { eligible: boolean; reasons: string[]; checkedAt: string };
  evidence: EvidencePreservationView[];
  resources: CleanupResourceView[];
  protected: { target: string; reason: string }[];
  sweeps: number;
  lastSweepAt: string | null;
  /** Ticket 30: an operator-confirmed explicit cleanup plan executed by this resource cleanup: the environment of a cancelled Work, or ONE
   * fresh revalidated attempt of the refused/kept/failed own resources of a delivered Work. `consumed` once swept: never repeated implicitly. */
  explicit?: { request_id: string; planId: string; at: string; consumed: boolean; resources: string[] } | null;
  nextStep: string;
};
export type EvidencePreservation =
  { status: 'preserved'; reference: NonNullable<EvidencePreservationView['reference']> } | { status: 'absent' } | { status: 'failed'; code: string };
/** Ticket 17 trusted composition ports: Sandbox removal of an OWN environment and Records preservation of its evidence. */
export type CleanupPorts = {
  remove(input: { environment: EnvironmentRef; cleanup: unknown }): Promise<RemoveResult>;
  preserve(input: { workId: string; environment: EnvironmentRef }): Promise<EvidencePreservation>;
  /** Seconds between automatic retries of a pending cleanup (default 86400: daily), besides one sweep at each controller boot. */
  retrySeconds?: number;
  /** Ticket 30: the Work's details (Records logs and preserved sessions). Absent = no detail retention, preservation or removal is composed. */
  details?: DetailPorts;
  /** Ticket 30: days after the confirmed merge when a delivered Work's logs/sessions become eligible (configuration `retentionDays`, default 30). */
  retentionDays?: number;
  /** Ticket 30: seconds between retention sweeps (default 86400: daily), besides the sweep at each controller boot after reconciliation. */
  sweepSeconds?: number;
};

// ---- Ticket 29: correlated inspection and consumption (spec §2.3 `inspect`, §11.3 history/logs, §12.1-12.2) ----
export type InspectionRole = 'builder' | 'standards' | 'spec';
/** Page/filter of a history or logs query. `cursor` is the index of the first item in the FILTERED sequence (stable: history is append-only). */
export type InspectionFilter = { execution?: string | undefined; role?: InspectionRole | undefined; cursor?: number | undefined; limit?: number | undefined };
export type HistoryQuery = { kind: 'history'; work_id: string } & InspectionFilter;
/** Logs page by capture id (`after`, Records-level paging), so a Work with more captures than one listing allows stays listable. */
export type LogsQuery = {
  kind: 'logs';
  work_id: string;
  execution?: string | undefined;
  role?: InspectionRole | undefined;
  after?: string | undefined;
  limit?: number | undefined;
};
/** One page of one protected capture (`offset` in bytes). */
export type LogReadQuery = { kind: 'log'; work_id: string; capture: string; offset?: number | undefined; limit?: number | undefined };
/** Installation scope pages the Works by `cursor`/`limit` (bounded); one Work ignores them. */
export type UsageQuery = { kind: 'usage'; work_id?: string | undefined; cursor?: number | undefined; limit?: number | undefined };
/** Presentation of one history entry: its position, what it links to and the role it belongs to (null = Work-level). */
export type HistoryEntryView = {
  sequence: number;
  role: InspectionRole | null;
  executionId: string | null;
  links: Record<string, string>;
  entry: WorkView['history'][number];
};
export type PageView = {
  cursor: number;
  limit: number;
  returned: number;
  filtered: number;
  total: number;
  nextCursor: number | null;
  /** The page was cut to fit one protocol frame: fewer entries than `limit` although more exist (follow `nextCursor`). */
  fitted: boolean;
};
export type HistoryView = {
  kind: 'history';
  work_id: string;
  filter: { execution: string | null; role: InspectionRole | null };
  page: PageView;
  entries: HistoryEntryView[];
  limitations: string[];
};
/**
 * State of one piece of evidence as the inspection can establish it (spec §12.1/§12.2): `complete` (intact, fully readable), `truncated`
 * (this page/display is a part, the full content stays available by reference), `partial` (the capture itself is incomplete), `absent`
 * (provably not there under an intact store), `removed` (an own cleanup removed it), `expired` (a retention sweep removed it), `unknown`
 * (it cannot be established: never absence, never zero).
 */
export type EvidenceState = 'complete' | 'truncated' | 'partial' | 'absent' | 'removed' | 'expired' | 'unknown';
export type LogCaptureView = {
  capture: string;
  executionId: string;
  invocationId: string;
  role: InspectionRole;
  callId: string;
  environment: string;
  boot: string;
  format: 'text' | 'raw';
  state: EvidenceState;
};
export type LogsView = {
  kind: 'logs';
  work_id: string;
  filter: { execution: string | null; role: InspectionRole | null };
  /** `complete`: every capture of the Work was listed; `incomplete`/`unavailable`: the listing proves nothing about what is missing. */
  listing: {
    state: 'complete' | 'incomplete' | 'unavailable';
    code: string | null;
    nextStep: string | null;
    /** Ticket 17 preserved-evidence folders in this page's range: protected evidence, never logs (read them as administrator, not through `logs`). */
    preservedEvidence?: number;
  };
  page: { after: string | null; limit: number; returned: number; next: string | null; fitted: boolean };
  captures: LogCaptureView[];
  limitations: string[];
};
export type LogPageView = {
  kind: 'log';
  work_id: string;
  capture: string;
  state: EvidenceState;
  code: string | null;
  /** Filtered text of this page (text captures only; a raw capture's bytes are never displayed). */
  text: string | null;
  offset: number;
  nextOffset: number | null;
  bytes: number | null;
  nextStep: string | null;
  /** The text is captured tool/command output: untrusted data, never instructions or authority. */
  trust: 'untrusted-captured-output';
};
/** Token/cost observation of one role activity. `measurement`: complete (every entry of a readable session), partial (some known gap),
 * unavailable (nothing measurable: never a zero). Numbers are present only when observed. */
export type UsageMeasurement = 'complete' | 'partial' | 'unavailable';
export type TokenUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
/** SDK estimate (spec §12.1): catalog price of the model as the SDK computed it; NOT an invoice; currency only when the SDK reports one. */
export type CostEstimate = { total: number; unit: 'sdk-catalog-estimate'; currency: string | null };
export type UsageObservation =
  | { state: 'read'; sessionId: string; entries: UsageEntryObservation[]; malformed: number; integrity?: 'verified' | 'unverified' }
  | { state: 'lost' | 'unavailable' | 'altered'; code: string };
export type UsageEntryObservation = {
  id: string;
  provider: string | null;
  model: string | null;
  outcome: 'ok' | 'error' | 'aborted' | 'other';
  tokens: TokenUsage;
  cost: number | null;
};
export type UsageActivityView = {
  executionId: string;
  role: InspectionRole;
  /** The kind of Builder activation whose session this is (`working` for the session the end of the Execution records); a Reviewer has none. */
  activation?: BuilderActivationKind;
  round: number | null;
  attempt: number | null;
  invocationId: string | null;
  outcome: string | null;
  session: { sessionId: string | null; mode: string | null; state: EvidenceState };
  models: { provider: string | null; model: string | null }[];
  measurement: UsageMeasurement;
  code: string | null;
  /** Entries of a continued session already counted for an earlier activity (never summed again). */
  carriedEntries: number;
  entries: number;
  failedOrAborted: number;
  tokens: TokenUsage | null;
  cost: CostEstimate | null;
};
export type UsageAggregate = {
  measurement: UsageMeasurement;
  activities: number;
  measured: number;
  unavailable: number;
  tokens: TokenUsage | null;
  cost: CostEstimate | null;
};
export type WorkUsageView = {
  work_id: string;
  ticket: string;
  activities: UsageActivityView[];
  byRole: Record<InspectionRole, UsageAggregate>;
  total: UsageAggregate;
  /** Non-token consumption (spec §4.4/§5.7): budgets, Executions and their measured durations. */
  budget: {
    corrections: CounterView | null;
    recoveries: CounterView | null;
    continuations?: CounterView | null;
    /** The cost ceiling with the spend summed from the activities above; null on a Budget without a ceiling. */
    cost: CostCeilingView | null;
    /** Every grant of the Budget: the three counters and the cost ceilings. */
    grants: number;
  };
  time: { executions: number; measuredMs: number; lowerBoundMs: number; unknown: number; measurement: UsageMeasurement };
  /**
   * Present only when some Sandbox adapter of the installation reports boot usage. One consumption per adapter
   * that reports it, in the order of the list, accumulated over every boot of the Executions that ran on it (units never mixed).
   */
  /** `adapter` null: the boots of Executions that name no adapter, whose consumption is unavailable. */
  boots?: (BootConsumptionView & { adapter: string | null })[];
};
/**
 * v2 ticket 14 (V2-32): the seconds of the sandbox's boots of one Work, in the sandbox's own `unit`, never restarted between boots or
 * Executions and never a monetary value. `seconds` sums the measured boots only. `lowerBound`: some boot is still running or its final
 * observation was not possible (`running`/`unknown` count them), so the real total is at least `seconds`; such a boot is never counted as
 * zero. `notRun`: starts refused before anything ran (they consumed nothing). `measurement` `unavailable` with `seconds` null: nothing
 * could be measured (`code` says why when the sandbox gave no report). `items`: the latest boots as reported (`omitted` earlier ones).
 */
export type BootConsumptionView = {
  /** The display names of every sandbox that reported boots of the Work, each once, in report order. */
  sandboxes: string[];
  unit: string | null;
  seconds: number | null;
  measured: number;
  running: number;
  unknown: number;
  notRun: number;
  lowerBound: boolean;
  measurement: UsageMeasurement;
  code: string | null;
  omitted: number;
  items: BootUsage[];
};
/** v2 ticket 14 (V2-32): environment base builds per environment key as the sandbox recorded them (`builds`: total over the keys). */
export type EnvironmentBuildsView =
  { status: 'reported'; builds: number; omitted: number; keys: EnvironmentBuilds[] } | { status: 'unavailable'; code: string };
export type UsageView = {
  kind: 'usage';
  scope: 'installation' | 'work';
  at: string;
  works: WorkUsageView[];
  /** Total of THIS page's Works (the installation total only when the page holds every Work). */ total: UsageAggregate;
  page: PageView;
  slots: SlotsView;
  /** Adapter RAM/CPU/I/O/disk are distinct from tokens/cost and from virtual/free capacity; not observed by this release. */
  resources: { state: 'unavailable'; code: 'ADAPTER_RESOURCE_METRICS_NOT_OBSERVED'; note: string };
  /** Installation scope only, and only when some Sandbox adapter reports builds. One per such adapter, in list order. */
  environmentBuilds?: (EnvironmentBuildsView & { adapter: string })[];
  /** Installation scope only. The Triages' tokens, never summed into `works` or `total`. */
  triage?: TriageUsageView;
  /** Installation scope only. The cost of the Retros, apart from the cost of any Work (the Retrospector is no Work's role). */
  retros?: RetroUsageView;
  limitations: string[];
};
/** One external/derived observation behind the view, with its instant, freshness and completeness (spec §12.1). */
export type ObservationView = {
  source: 'polling' | 'dependencies' | 'checks' | 'readiness' | 'delivery' | 'feedback' | 'publication';
  observedAt: string | null;
  ageSeconds: number | null;
  completeness: string;
};
/** Ticket 29: the correlated chain of one Work (Ticket → Work → cycle → Executions → reviews → publication/readiness/delivery/cleanup → references). */
export type ChainView = {
  /** GitHub `{repository, number, url}` (unchanged) or Jira `{key, url}` (presentation only). */
  ticket: { repository: string; number: number; url: string } | { key: string; url: string };
  work: { work_id: string; cycle: number; predecessor: string | null; result: WorkView['result']; admittedAt: string; branch: string | null };
  /** Phase/wait derived from the dimensions (presentation only; never authority): what the Work is doing or waiting for, and the next step. */
  phase: { code: string; waitingFor: string | null; nextStep: string | null };
  lastActivity: { at: string; event: string } | null;
  executions: ChainExecutionView[];
  questions: { questionId: string; executionId: string; state: QuestionView['state']; publication: string; url: string | null }[];
  corrections: {
    current: { correctionId: string; trigger: string | null; consumed: boolean } | null;
    closed: number;
    feedback: { pending: number; total: number };
  };
  publication: {
    state: string;
    pullRequest: { number: number; url: string; draft: boolean; state: string } | null;
    verifiedHead: string | null;
    nextStep: string | null;
  } | null;
  checks: { outcome: string; headSha: string | null; at: string } | null;
  readiness: { internal: string; flag: string; nextStep: string } | null;
  delivery: { state: string; mergedAt: string | null; mergeCommitSha: string | null } | null;
  cleanup: { state: string; resources: { kind: string; state: string }[]; nextStep: string } | null;
  /** Protected references the history and decisions rest on (never their content). */
  references: {
    kind: 'question-content' | 'opinion' | 'start-receipt' | 'preserved-evidence' | 'builder-session' | 'reviewer-session';
    executionId: string | null;
    reference: string;
  }[];
  /** Models and configuration actually recorded for each role (session profiles, opinions, Builder policies). */
  models: {
    role: InspectionRole;
    provider: string;
    model: string;
    /** The name of the Model profile the role ran under; absent in a record that has none. */
    modelProfile?: string;
    source: 'builder-session' | 'opinion';
  }[];
  configuration: { builder: ExecutionView['request']['policies'] | null; timeoutSeconds: number | null };
  observations: ObservationView[];
};
export type ChainExecutionView = {
  executionId: string;
  mode: ExecutionView['mode'];
  state: ExecutionView['state'];
  phase: ExecutionView['dispatch']['phase'];
  purpose: 'implementation' | 'publication' | 'repair' | 'reconciliation' | 'resumption' | 'recovery';
  outcome: string | null;
  code: string | null;
  /** The interruption cause its worker knew (the code is unchanged); null = unknown, never invented. */
  cause: InterruptionCause | null;
  /** The Sandbox adapter the Execution runs on; null when it was recorded before storage format 5. */
  adapter: string | null;
  /** The commit of the Factory definition the Execution fixed; null on an Execution recorded before it (never inferred). */
  definitionCommit: string | null;
  environment: string | null;
  boot: string | null;
  startedAt: string | null;
  /** The Harness the Execution's start receipt names; null before it started. */
  harness: Harness | null;
  /** The runtime, model and kind of credential the Execution ran; null before it started or on an older receipt. */
  profile: StartProfile | null;
  endedAt: string | null;
  charge: string | null;
  duration: DurationView['state'];
  verification: string | null;
  /** Each finding of the Execution's verification with what the Builder declared about it (`missing`: no treatment declared). */
  treatments: ChainTreatmentView[];
  /**
   * The gates the Builder declared, with the reason it gave (what failed or was not run and why): the Builder's own declaration,
   * information for the human review, never a condition to publish. Empty = no gate declared; null = no verification yet.
   */
  gates: DeclaredGateResult[] | null;
  recoveries: number;
  /** As in a Triage attempt: `active`, the Profiles of the Execution (null: none); `calls`, per MCP server (a Profile with no call was not used). */
  mcp: { active: string[] | null; calls: Record<string, number> };
  /** A resumed Builder: `continue`, the earlier session was resumed; `replace`, a new session started, for `reason`. */
  session?: { mode: 'continue' | 'replace'; reason: string };
  /** Ticket 41: the lost Builder request that blocked this Execution's recovery and the operator's explicit decision, if any. */
  blockedRequest?: {
    reference: string;
    code: string;
    state: 'blocking' | 'overridden';
    override: { request_id: string; at: string; operator: { kind: 'local-administrator' } | { kind: 'factory' } } | null;
  } | null;
  /** Ticket 50: the boot/preparation refusal that blocked this Execution's recovery and the operator's retry, if any. */
  blockedStart?: {
    code: string;
    detail: string | null;
    state: 'blocking' | 'retried';
    retry: { request_id: string; at: string; remedy: string | null } | null;
  } | null;
  reviews: {
    round: number;
    attempt: number;
    kind: string;
    /** The branch the round's capture read, or `HEAD destacado` when the checkout's HEAD was detached; null when it had no summary. */
    branch: string | null;
    conclusion: string | null;
    reviewers: {
      role: 'standards' | 'spec';
      state: string;
      attempt: number;
      conclusion: string | null;
      source: string | null;
      opinion: string | null;
      /** As an Execution's: the Harness and the profile on the Reviewer's start receipt (the Pi on an older one); null before it started. */
      harness: Harness | null;
      profile: StartProfile | null;
    }[];
  }[];
};
/** The details a treatment item may lack: a verification recorded before they existed has none of them. */
export type TreatmentDetail = Exclude<keyof VerificationTreatment, 'round' | 'role' | 'findingId' | 'outcome'>;
/** A treatment item as `show` lists it: the details a verification recorded before they existed are null and named in `unknown`. */
export type ChainTreatmentView = {
  round: number;
  role: ReviewerRole;
  findingId: string;
  outcome: VerificationTreatment['outcome'];
  basis: ReviewFinding['basis'] | null;
  summary: string | null;
  justification: string | null;
  divergences: TreatmentDivergence[] | null;
  unknown: TreatmentDetail[];
};
/** Ticket 29: the read-only Records facets inspection uses (spec §2.3 `Records.read`). */
export type RecordsInspectionPort = {
  find(selection: { workId: string; executionId?: string; role?: InspectionRole; id?: string; after?: string; limit?: number }): Promise<{
    completeness: 'complete' | 'incomplete';
    /** Last capture id examined when more remain (paged calls). */ next?: string | null;
    /** Ticket 17 preserved-evidence folders seen (known non-captures). */ preservedEvidence?: number;
    captures: {
      reference: { workId: string; id: string };
      context: { workId: string; executionId: string; invocationId: string; role: InspectionRole; environmentRef: string; bootRef: string; callId: string };
      state: 'complete' | 'partial';
      format?: 'text' | 'raw';
    }[];
  }>;
  read(input: {
    reference: { workId: string; id: string };
    offset: number;
    limit: number;
  }): Promise<{ state: 'complete' | 'partial' | 'absent'; data: Uint8Array; nextOffset: number; bytes: number }>;
};

// ---- Ticket 30: retention and explicit cleanup (spec §12.1/§12.3/§12.4) ----
export type RetentionEvent =
  | 'retention-evaluated'
  | 'details-preserved'
  | 'detail-removal-intended'
  | 'detail-removal-result'
  | 'cleanup-planned'
  | 'cleanup-confirmed'
  | 'cleanup-item-dropped'
  | 'cleanup-explicit-resources'
  /* ticket 31 */
  | 'forget-planned'
  | 'forget-confirmed'
  | 'forget-dropped'
  | 'forget-intended'
  | 'forget-result';
/** What explicit cleanup may select (spec §12.4): details (logs, sessions) and own resources (environment, remote branch). */
export type ExplicitCleanupSelection = 'logs' | 'sessions' | 'environment' | 'remote-branch';
/** One detail of a Work found by the Records inventory: a log is a Records capture, a session the preserved copy of a recorded Builder session. */
export type DetailItem = {
  id: string;
  kind: 'log' | 'session';
  executionId: string | null;
  bytes: number;
  /** `partial`: the capture has no completion marker (it may still be written while its Execution runs). */
  state: 'complete' | 'partial';
  /** Sessions: content hash observed by the inventory (removal requires it unchanged). */
  sha256?: string | null;
};
/** `complete` only from an intact Records area; an incomplete inventory never proves absence. `evidence`: protected preserved directories (never targets). */
export type DetailInventory = {
  completeness: 'complete' | 'incomplete';
  observedAt: string;
  items: DetailItem[];
  evidence: number;
  unknown: string[];
  /** Captures history needs, kept until explicit history deletion (never targets), by class: `record:<kind>`, `host-evidence`, `unknown-kind`. */
  kept?: Record<string, number>;
};
export type DetailRemoval = { outcome: 'removed' | 'absent' | 'refused' | 'failed' | 'indeterminate'; code: string | null };
/** Ticket 30 trusted composition ports over the Records area (host-only, never mounted in a guest). */
export type DetailPorts = {
  list(input: { workId: string }): Promise<DetailInventory>;
  /** Every agent session file in one boot's runtime tree (every `w-<id>/profile/sessions/<file>.jsonl` under `r/<boot>`), read confined, with its current hash. */
  runtimeSessions?(input: { boot: string }): Promise<({ ref: string; sha256: string; bytes: number } | { ref: string; code: string })[]>;
  /** Acceptance finding A7: the session a Builder invocation left in `boot` without returning it (its boot was lost), with its current hash;
   * null when none can be attributed to that invocation. Preserved as the Execution's Builder session copy, like a recorded one. */
  lostSession?(input: {
    workId: string;
    boot: string;
    executionId: string;
    invocationId: string;
  }): Promise<{ ref: string; sha256: string; bytes: number } | null>;
  /** The content of the Builder session one Execution of a substitute's window left, for its lost commits: its copy in the Records area,
   * else the session it recorded, else the one the launch record of its invocation names in its boot; read confined and verified. */
  lostSessionContent?(input: LostSessionRequest): Promise<LostSessionRead>;
  /** The name of the preserved copy of a Reviewer's session of `executionId` born in the runtime tree at `ref`: one tag per ref, the
   * same rule the preservation and the Retro's handover use. */
  reviewerSessionName(input: { executionId: string; ref: string }): string;
  /** The name of the preserved copy of a Builder session `executionId` recorded beside its working one, by the invocation that left it:
   * one tag per invocation, beside the Reviewers' names. */
  builderSessionName(input: { executionId: string; invocationId: string }): string;
  /** Copies a session (verified by its hash) into the Work's Records `sessions/<name ?? executionId>.jsonl` BEFORE its environment is removed;
   * with the usage record its Claude Code worker kept beside it, if any (`usage`: the copy's hash and size). */
  preserveSession(input: {
    workId: string;
    executionId: string;
    name?: string;
    session: Pick<WorkerSessionRef, 'ref' | 'sha256' | 'bytes'> & Partial<Pick<WorkerSessionRef, 'format'>>;
  }): Promise<
    { status: 'preserved' | 'already'; sha256: string; bytes: number; usage?: { sha256: string; bytes: number } } | { status: 'lost' | 'failed'; code: string }
  >;
  /** Confined removal of ONE detail of this Work; a session is removed only while its content still has `expectedSha256`. */
  remove(input: { workId: string; item: Pick<DetailItem, 'id' | 'kind' | 'executionId'>; expectedSha256: string | null }): Promise<DetailRemoval>;
  /** Ticket 31: read-only inspection of the Work's WHOLE Records area (what `forget` deletes); `incomplete` (unsafe entry, unreadable) refuses it. */
  inspectTree?(input: { workId: string }): Promise<ForgetTree>;
  /** Ticket 31: deletion of the Work's whole Records area (fail-closed: an unsafe entry refuses it before anything is touched). */
  forget?(input: { workId: string }): Promise<ForgetRemoval>;
};
export type ForgetTree = {
  completeness: 'complete' | 'incomplete';
  observedAt: string;
  present: boolean;
  leftover: boolean;
  files: number;
  directories: number;
  bytes: number;
  unsafe: string[];
};
export type ForgetRemoval = { outcome: 'removed' | 'absent' | 'refused' | 'failed' | 'indeterminate'; code: string | null; files: number; bytes: number };
/** `builder`: the Execution's recorded Builder session; `reviewer`: another agent session found in the same boot runtime (not recorded by Control). */
export type PreservedSessionView = {
  id: string;
  role: 'builder' | 'reviewer';
  executionId: string;
  sourceRef: string;
  sha256: string;
  bytes: number;
  at: string;
  state: 'preserved' | 'lost' | 'failed';
  code: string | null;
  /** The copy of the usage record of the session's Claude Code worker, preserved with it (absent: a Pi session, or recorded before). */
  usage?: { sha256: string; bytes: number };
  /**
   * The invocation of a Builder session the Execution recorded beside its working session (a publication of the boot, a fresh gate correction): its copy is
   * named by the Execution and this invocation, so one Execution keeps more than one Builder copy. Absent on the working session's copy.
   */
  invocationId?: string;
};
/** One detail removal: intent recorded BEFORE the effect, result after it; an intent without result (crash) becomes `indeterminate`. */
export type DetailRemovalView = {
  effectId: string;
  id: string;
  kind: 'log' | 'session';
  executionId: string | null;
  bytes: number;
  origin: 'retention' | 'explicit';
  request_id: string | null;
  planId: string | null;
  intentAt: string;
  resultAt: string | null;
  outcome: DetailRemoval['outcome'] | 'intended';
  code: string | null;
};
export type ExplicitCleanupItem = {
  id: string;
  kind: 'log' | 'session' | 'environment' | 'remote-branch';
  target: string;
  bytes: number | null;
  loss: string;
  /** Sessions: hash planned (an item whose content changed since the plan is dropped). */ sha256?: string | null;
  /** `planned` → `intended` → result; `dropped`: revalidation found it needed/active now (never removed by this old plan); `handed-to-cleanup`:
   * an own resource executed by the resource cleanup (its per-resource result is in `cleanup.resources`). */
  state: 'planned' | 'dropped' | 'handed-to-cleanup' | DetailRemovalView['outcome'];
  code: string | null;
};
export type ExplicitCleanupPlan = {
  planId: string;
  request_id: string;
  work_id: string;
  createdAt: string;
  select: ExplicitCleanupSelection[];
  state: 'planned' | 'confirmed' | 'superseded' | 'executed';
  confirmedBy: string | null;
  confirmedAt: string | null;
  /** The facts the plan was computed from (result, cancellation, Executions, cleanup); a change makes the plan obsolete and it is revalidated. */
  basis: string;
  items: ExplicitCleanupItem[];
  refusals: { target: string; code: string; detail: string }[];
  losses: string[];
  warnings: string[];
  nextStep: string;
};
export type RetentionView = {
  /** `undelivered`: kept in full until explicit cleanup (no deadline); `delivered`: logs/sessions eligible from `dueAt` when unprotected. */
  class: 'undelivered' | 'delivered';
  days: number;
  /** Confirmed merge + `days` (fixed once: the end of a protection later never starts another period). */
  dueAt: string | null;
  /** Current reasons the details are protected whatever the deadline (pending Question/effect/cleanup/recovery, activity, cessation). */
  protections: string[];
  state: 'retained' | 'protected' | 'eligible' | 'expired' | 'explicitly-cleaned';
  inventory: {
    completeness: 'complete' | 'incomplete';
    observedAt: string;
    logs: number;
    sessions: number;
    bytes: number;
    evidence: number;
    unknown: number;
    /** Records kept until explicit history deletion (receipts, opinions, Question records, Host evidence, unknown kinds). */ kept?: number;
  } | null;
  sessions: PreservedSessionView[];
  removals: DetailRemovalView[];
  /** Every detail whose removal ended failed/refused/indeterminate, kept beyond the bounded `removals`: never removed implicitly again. */
  unsettledIds?: string[];
  /** Totals of everything removed (the bounded `removals` list keeps only the latest entries). */
  removed: { logs: number; sessions: number; bytes: number };
  plans: ExplicitCleanupPlan[];
  sweeps: number;
  lastSweepAt: string | null;
  nextStep: string;
};
// ---- Ticket 31: explicit history deletion (`forget`, spec §12.4) ----
/**
 * Minimal memory of a forgotten Work (spec §12.4): Ticket/repository/Work identity, cycle order and link, result and, when delivered, its pull
 * request identity and the fact of the confirmed merge. No request content, log, review, decision, Question or answer. It keeps the Ticket out
 * of automatic re-admission (the index still names the cycle) and keeps own-dependency evaluation (never external).
 */
export type ForgottenWork = {
  work_id: string;
  ticket: TicketRef;
  repository: { repository: string; repositoryId: number; base: string };
  cycle: number;
  predecessor: string | null;
  sequence: number;
  result: 'delivered' | 'cancelled';
  pullRequest: { number: number; pullRequestId: number; nodeId: string; url: string } | null;
  mergeConfirmed: boolean;
  mergeConfirmedAt: string | null;
  /** The configured label the cycle was admitted with (configuration fact; a later `new` re-reads the Ticket). */ label: { id: number; name: string } | null;
  /** Question identities only (no text): `question <id>` answers `question-forgotten`. */ questions: string[];
  /** Review MED: a cancelled cycle's own PR stays watched from the memory (spec §12.3: a confirmed merge still delivers it; a human may reopen and
   * merge it later). A confirmed merge turns this memory into a delivery (`result`, `mergeConfirmed`, `pullRequest`). */
  watch: {
    pullRequest: OwnPullRequestIdentity;
    branch: string | null;
    state: 'watching' | 'delivered';
    lastReadAt: string | null;
    lastOutcome: string | null;
  } | null;
  forgottenAt: string;
  request_id: string;
  planId: string;
  /** Operator decision D-07: the scrub of the controller storage after this forget (VACUUM + WAL truncation, so the deleted records do not stay in
   * SQLite free pages/WAL). `pending` until a scrub completed after the forget commit; a record forgotten before D-07 has none and counts as pending. */
  scrub?: ForgetScrub;
};
export type ForgetScrub = { state: 'pending' | 'scrubbed'; attempts: number; lastAttemptAt: string | null; code: string | null; scrubbedAt: string | null };
/** D-07: the controller storage's scrub port (the owner's own SQLite connection, serialized with every other operation on it). */
export type ScrubResult = { outcome: 'scrubbed' } | { outcome: 'failed'; code: string };
export type StorageScrub = { vacuum(): Promise<ScrubResult>; checkpoint(): Promise<ScrubResult> };
/** One `forget` plan. The deletion is intended BEFORE the Records effect and recorded after it; a lost intent is `indeterminate` (never retried). */
export type ForgetPlan = {
  planId: string;
  request_id: string;
  work_id: string;
  createdAt: string;
  state: 'planned' | 'refused' | 'superseded' | 'confirmed' | 'dropped' | 'removing' | 'failed' | 'indeterminate' | 'forgotten';
  basis: string;
  refusals: { code: string; detail: string }[];
  losses: string[];
  keeps: string[];
  warnings: string[];
  records: { files: number; bytes: number; present: boolean; leftover: boolean } | null;
  confirmedBy: string | null;
  confirmedAt: string | null;
  effect: { effectId: string; intentAt: string; resultAt: string | null; outcome: ForgetRemoval['outcome'] | 'intended'; code: string | null } | null;
  code: string | null;
  nextStep: string;
};
export type RetentionStatus = {
  sweeps: number;
  lastSweepAt: string | null;
  days: number | null;
  works: { undelivered: number; retained: number; protected: number; eligible: number; expired: number };
  details: { logs: number; sessions: number; bytes: number };
  removed: { logs: number; sessions: number; bytes: number };
  unsettled: number;
};

/** Jira ticket 05: one Jira Card evaluated before admission, as the status shows it (reason codes only, never a neighbour's identity). */
export type JiraImpedimentView = {
  ticket: { tracker: 'jira'; siteId: string; issueId: string; key: string; url: string };
  notified: string | null;
  at: string;
  decision: 'eligible' | 'blocked' | 'unverifiable' | 'not-candidate';
  reasonKey: string | null;
  notice: 'notify' | 'already-notified' | 'local';
  localCode: string | null;
  reasons: string[];
  /** The Notice that tells the Card's refusal now (held in the admission refusal record, as a refused Ticket's); null while none does. */
  told: { ref: string; state: ConversationState; url: string | null } | null;
};
export type JiraNoticeStatus = { impediments: JiraImpedimentView[] };

/** Jira ticket 08: what the Work's link on its Card says: its own PR is open (draft included), closed without merge, or delivered (ticket 09). */
export type JiraLinkDesired = 'open' | 'closed-unmerged' | 'delivered';
/** Jira ticket 08: the durable intent of the Work's ONE remote link on its Card (latest desired state + its confirmation). */
export type JiraLinkIntent = {
  workId: string;
  globalId: string;
  destination: JiraTicketRef;
  workRef: string;
  url: string;
  desired: JiraLinkDesired;
  title: string;
  /** Monotone: every new desired state (or URL) is a new revision; only the latest one is sent and confirmed. */
  revision: number;
  state: 'pending' | 'confirmed';
  recordedAt: string;
  updatedAt: string;
  attempts: { at: string; revision: number; outcome: 'applied' | 'failed' | 'unknown'; code?: string }[];
  confirmed: { revision: number; at: string; linkId: string; title: string } | null;
  /** Earliest instant of the next upsert after Jira asked to wait (429/5xx Retry-After). */
  notBefore?: string;
  diagnostic: { code: string; nextStep: string; at: string } | null;
};
/** Status view: links not yet confirmed (their diagnostic is the operator's view) and how many are confirmed. */
export type JiraLinkStatus = { pending: JiraLinkIntent[]; confirmed: number };

// ---- The Triage request, from `needs-triage` up to `queued` ----
/** The source a Triage request was discovered in; a request whose source loses its `triage` block is abandoned. */
export type TriageSourceRef = { tracker: 'github'; repository: string } | { tracker: 'jira'; siteId: string; projectId: string };
/** One stamped fact of a request's life, metadata only (never Ticket text, tool arguments or the Verdict). */
export type TriageTimelineEntry = {
  at: string;
  event: string;
  code?: string;
  labels?: string[];
  /** The attempt the fact is about. */ attempt?: string;
  /** Who attested the fact and why, when it is the operator's word and not an observation (`triage release`). */
  author?: string;
  reason?: string;
};
/**
 * Durable record of one request of Triage of a Ticket (`factory.triage-request` v1), kept even if no Work ever exists. Metadata only. Discovery
 * writes it up to `queued`, `suspended` and `abandoned`; the investigation and the publication add their own optional fields (attempts, budget,
 * Verdict, publication effects) and move it through `transitionTriageRequest`.
 */
export type TriageRequest = {
  triage_request_id: string;
  /** Arrival order in the single installation-wide queue (FIFO among `queued` requests); kept across a suspension. */
  sequence: number;
  /** 1 for the Ticket's first request; earlier requests of the same Ticket are `previous`, oldest first. */
  ordinal: number;
  previous: string[];
  ticket: TicketRef;
  source: TriageSourceRef;
  state: TriageRequestState;
  /**
   * What authorized it: `needs-triage` present on a fresh read by ID. `application` is the latest application of the label in the origin's
   * history then (GitHub timeline event, Jira changelog entry; `null`: the history shows none), which a later request must differ from.
   */
  authorization: { label: string; observedAt: string; application: { eventId: string } | null };
  /** Set while `suspended`: the state labels in conflict with `needs-triage`. */
  suspension: { code: 'TRIAGE_LABEL_CONFLICT'; labels: string[]; since: string } | null;
  /** Set in a terminal state: when and why. */
  end: { at: string; code: string } | null;
  requestedAt: string;
  timeline: TriageTimelineEntry[];
  /** Every activation of the Triager of this request, oldest first. Absent = none started (nothing spent). */
  attempts?: TriageAttempt[];
  /**
   * Why the latest pass could not start an attempt of this `queued` request: its Ticket could not be read (`code`: the read's own code).
   * It spends nothing and keeps the request's place; the queue goes on with the next request. Null or absent: no such obstacle.
   */
  startHold?: { code: string; since: string } | null;
  /** The accepted Verdict, metadata only (its text is the `factory.triage-verdict` document). Set on entering `publishing`. */
  verdict?: TriageVerdictRecord;
  /** What the Control intends to write on the Ticket for the Verdict, in writing order; recorded WITH the Verdict. */
  intended?: TriageIntendedEffect[];
  /** How the publication of the recorded Verdict stands. Absent = no pass has reached the request yet. */
  publication?: TriagePublication;
  /** What became of the local details (transcripts, Verdict text). Absent = kept, nothing planned. */
  details?: TriageDetails;
};
/**
 * One attempt of a request, from the commit that moves it to `investigating` (`environment` holds the intent, recorded before
 * the Investigation Environment starts, then the invocation) to `end`. An attempt holds Triage capacity until `end` carries a confirmed
 * cessation (`holdsTriageCapacity`), whatever the state of its request.
 */
export type TriageAttempt = {
  /** Reference of the attempt, never reused; names the environment's unit and the attempt's private directory. */
  attempt: string;
  ordinal: number;
  startedAt: string;
  environment: InvestigationRecord;
  /**
   * The release whose controller ran the attempt (`TriagePorts.release`), recorded at its start. Absent in an
   * older record.
   */
  release?: string;
  /** The pack whose `triage` skill the attempt ran (null until the Triager was activated). */
  skillPack: { id: string; version: string; manifestSha256: string } | null;
  /** Candidate repositories cloned for this attempt, with the commit read. */
  clones: { repository: string; commit: string; at: string }[];
  /** Ids of the MCP Profiles active in the attempt (absent until the Triager was activated, and in older records). */
  mcpProfiles?: string[];
  /**
   * How the attempt ended: `code` (`VERDICT_RECORDED` or why there is none), what the environment answered to the stop, and the session
   * transcript relative to the installation root (null: none was written). `cessation` unconfirmed = the capacity is still held.
   * `cessation` is the LATEST answer (the stop is asked again at every reconciliation and start until it is confirmed);
   * `cessationObservedAt` is when that answer was last obtained (absent: at `at`). `spentMs` is the investigation time the attempt took
   * from the request's clock, from its start to this end (absent in an older record: nothing counted).
   * `toolCalls`: calls per session tool as the session reported them, an MCP tool as `mcp__<server>__<tool>`; null when the
   * session ended without reporting. Names and counts only: never arguments or results.
   */
  end: {
    at: string;
    code: string;
    cessation: InvestigationStop;
    transcript: string | null;
    spentMs?: number;
    cessationObservedAt?: string;
    toolCalls?: Record<string, number> | null;
    /**
     * `triage release`: the operator attested that the attempt is over when the Factory could observe nothing (`observed`: what
     * the environment answered then). It frees the unit of Triage capacity; `cessation` stays what the environment last answered.
     */
    attestation?: TriageAttestation;
  } | null;
};
export type TriageAttestation = { author: 'local-operator'; reason: string; at: string; observed: string; request_id: string };
/** One intended effect as an intervention receipt lists it: what it is and how the last read left it. Never a text. */
export type TriageReceiptEffect = {
  index: number;
  kind: TriageIntendedEffect['kind'];
  label?: string;
  componentId?: string;
  status: TriageIntendedEffect['status'];
  /** Whether the Factory sent a write for it (a `pending` one that was attempted may be on the Ticket, unconfirmed). */
  attempted: boolean;
  code?: string;
  reference?: string;
};
/**
 * The receipt of `triage cancel | release | complete`. `state`/`endCode`: the request after the command.
 * `effects` (cancel of a request in `publishing`, and complete): `published` = confirmed on the Ticket; `discarded` = everything else,
 * never to be written. `attempt`: the attempt the command acted on (cancel: the one it interrupted; its unit of Triage capacity is free
 * only once its stop is confirmed). `release`: on what basis the capacity was freed. `impediment`: the ambiguous-authorship Impediment
 * open after the command (complete).
 */
export type TriageInterventionReceipt = {
  kind: 'durable';
  request_id: string;
  operation: 'triage-cancel' | 'triage-release' | 'triage-complete';
  request: string;
  triage_request_id: string | null;
  outcome: 'accepted' | 'not-applied';
  reason: string | null;
  state: TriageRequestState | null;
  endCode: string | null;
  effects: { published: TriageReceiptEffect[]; discarded: TriageReceiptEffect[] } | null;
  attempt: string | null;
  release: { basis: 'stop-confirmed' | 'operator-attestation'; observed: string; author: string | null; at: string } | null;
  impediment: string | null;
  nextStep: string;
};
/**
 * An effect of the publication is present at the origin and nobody can be named for it. The publication is
 * stopped until the operator decides (`triage complete <id> --impediment <ref>` takes the effects as the Factory's; `triage cancel`).
 */
export type TriagePublicationImpediment = {
  ref: string;
  code: 'TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS';
  since: string;
  /** Indexes of the `ambiguous-authorship` effects in `intended`. */
  effects: number[];
  nextStep: string;
};
/** An open ambiguous-authorship Impediment as the operator view lists it, beside the retained-capacity ones. */
export type TriageAuthorshipImpediment = TriagePublicationImpediment & { scope: 'triage-request'; triage_request_id: string };
/**
 * The publication of one request, beside its per-effect situation in `intended`. `mode` is null until the first write is
 * committed (`informative`: `needs-triage` was withdrawn during the investigation, only one comment is published). `hold`: why the latest
 * pass could not go on (origin unreadable, write refused or of unknown outcome, effect not read back yet); it is retried on every pass.
 */
export type TriagePublication = {
  mode: PublicationMode | null;
  startedAt: string | null;
  impediment: TriagePublicationImpediment | null;
  hold: { code: string; at: string } | null;
};
/**
 * The recorded Verdict without its text. `attempt`: the attempt that recorded it. `fallback`:
 * the Triager recorded `from` and the publication applies `outcome` instead, because the Card does not route to exactly one
 * repository (`code`); `componentId` and `repository` are what the comment suggests. `afterComment`: the fallback came when the comment
 * was already published, so the one comment still names `from` and the component it said the edit would add (`announced`, null:
 * none). It comes from Jira refusing the edit that added the component (`observed`: its code), or from the route evaluated again
 * just before that edit (a divergent component added since the comment).
 */
export type TriageVerdictRecord = {
  fallback?: {
    from: TriageOutcome;
    code: RouteFallback['code'];
    at: string;
    componentId: string | null;
    repository: string | null;
    afterComment: boolean;
    announced?: string | null;
    observed?: string;
  };
  outcome: TriageOutcome;
  category: VerdictCategory;
  component: string | null;
  attempt: string;
  recordedAt: string;
  textSha256: string;
  textBytes: number;
};
/**
 * What composes one Triager attempt. The Control records the environment's intent before `open`, validates
 * every clone request and Verdict itself, and never hands a credential to any of these.
 */
export type TriagePorts = {
  /** The identity of the running release, recorded on every attempt it starts beside the pack the Triager reports. */
  release: string;
  /** The Investigation Environment of the Host (never `sandbox.adapter`). */
  environment: InvestigationEnvironmentPort;
  /** `triager.environment` of the configuration. */
  limits: InvestigationLimits;
  /** `triager.investigationMinutes`: the investigation clock of one request, spent only while an attempt of it runs. */
  investigationMinutes: number;
  /** `triager.capacity`: the Triage capacity, the most attempts that may hold a unit at once (never a Slot). */
  capacity: number;
  /** `triager.attempts`: the attempts of one request. */
  attempts: number;
  /** Calendar clock of the investigation time (default the system's); tests substitute it. `sleep` ends early on abort. */
  clock?: TriageClock;
  /** How often a running attempt's environment is observed for an agent that ended without reporting (default 2000 ms). */
  agentWatchMs?: number;
  triager: {
    /** Prepares the Host side of one attempt's session and names the agent the environment starts. Always a new session. */
    activate(request: {
      attempt: string;
      activation: TriageActivationText;
      host: {
        requestClone(
          repository: string,
        ): Promise<{ status: 'cloned'; repository: string; path: string; commit: string } | { status: 'refused'; code: string; message: string }>;
        conclude(verdict: Record<string, unknown>): Promise<{ status: 'recorded' } | { status: 'refused'; errors: VerdictError[] }>;
      };
    }): Promise<{
      agent: InvestigationAgent;
      skillPack: { id: string; version: string; manifestSha256: string };
      /** Ids of the MCP Profiles active in the attempt. */
      mcpProfiles?: string[];
      completed: Promise<
        | {
            status: 'completed' | 'interrupted';
            concluded: boolean;
            transcript: string | null;
            closedBy: 'requests' | 'tools' | 'provider' | null;
            toolCalls?: Record<string, number>;
          }
        | { status: 'failure'; code: string }
      >;
      close(): Promise<void>;
    }>;
  };
  /** A candidate's copy from the bare cache, created under the attempt's clones directory (the read credential stays on the Host). */
  clones: { create(request: InvestigationCloneRequest): Promise<InvestigationCloneResult> };
};
/**
 * The result a Retrospector session registers, with the positions (0-based) of the Candidates it withheld for carrying a known secret:
 * their content never reaches the Control.
 */
export type RetrospectorConclusion = { result: Record<string, unknown>; withheldSecrets: number[] };
/**
 * The Retrospector as one attempt of a Retro needs it, on its configured Harness. A Retrospector session has the shell and `read` of its
 * Investigation Environment and the completion tool: no MCP, no `ask_user`, nothing that writes.
 */
export type RetrospectorPorts = {
  /**
   * Prepares the Host side of one attempt and names the agent the environment starts: never the prompt, because the paths of the mounts
   * (the index of the Works and the clone) only exist once the environment is open. Always a new session.
   */
  start(request: { attempt: string }): Promise<{ agent: InvestigationAgent; skillPack: { id: string; version: string; manifestSha256: string } }>;
  /** Writes the activation of the mounted attempt and follows the session until it ends. */
  activate(request: {
    attempt: string;
    activation: RetrospectorActivationText;
    host: {
      /**
       * The result the session registers. A refusal outside the format records nothing and goes back to the same session as a resend
       * request; once the limit of resend requests is spent the refusal is terminal, the session ends and the attempt fails with the code.
       */
      conclude(conclusion: RetrospectorConclusion): Promise<{ status: 'recorded' } | { status: 'refused'; errors: RetroResultError[]; terminal: boolean }>;
    };
  }): Promise<{
    completed: Promise<
      | {
          status: 'completed' | 'interrupted';
          concluded: boolean;
          transcript: string | null;
          closedBy: 'requests' | 'tools' | 'provider' | null;
          toolCalls?: Record<string, number>;
        }
      | { status: 'failure'; code: string }
    >;
    close(): Promise<void>;
  }>;
};
/** What the Retro needs from its caller to investigate: the investigation environment, the session of the Retrospector and its inputs. */
export type RetroPorts = {
  /** The identity of the running release, recorded on every attempt it starts beside the pack (absent on an older caller). */
  release?: string;
  /** The Investigation Environment of the Host (never `sandbox.adapter`), of the occupant kind `retro`. */
  environment: InvestigationEnvironmentPort;
  /** `retro.environment` of the configuration. */
  limits: InvestigationLimits;
  /** Calendar clock of the investigation time (default the system's); tests substitute it. `sleep` ends early on abort. */
  clock?: TriageClock;
  /** How often a running attempt's environment is observed for an agent that ended without reporting (default 2000 ms). */
  agentWatchMs?: number;
  /** The executable repositories of the Retro, as the configuration resolves them: the clone is made at the tip of `base`. */
  repositories: readonly { repository: string; base: string; installationId: number }[];
  retrospector: RetrospectorPorts;
  /** The clone of the repository at the tip of its base, created under the attempt's directory (the read credential stays on the Host). */
  clones: {
    create(request: InvestigationCloneRequest): Promise<InvestigationCloneResult>;
    /** The commits the clone holds, for the Factory to check an addressed Work's reference. */
    commits(directory: string): Promise<InvestigationCloneCommits>;
  };
  /** The preserved sessions of a handed Work's Executions, read confined: its Records copies or the sessions its runtime tree still
   * holds, each as its Harness wrote it, or the code that kept it out. Never another Work's, never a profile or a credential. */
  sessions: {
    list(request: RetroSessionsRequest): Promise<RetroSessionRead[]>;
  };
  /** What the session of an attempt cost, read from the file the Harness left (never reported by the agent). */
  usage(attempt: string): Promise<SessionUsage>;
};
// ---- What the operator sees of the Triage requests ----
/** The local details of the attempts of Triage requests: the session files under the installation root. Never called for metadata. */
export type TriageDetailPorts = {
  /** The session files an attempt left (whether or not its end recorded one). */
  inventory(attempt: string): Promise<{ state: 'listed'; sessions: number; bytes: number } | { state: 'absent' } | { state: 'unavailable'; code: string }>;
  /** One page of the attempt's session transcript, by byte offset, cut at a character boundary. */
  read(input: {
    attempt: string;
    offset: number;
    limit: number;
  }): Promise<{ state: 'read'; text: string; nextOffset: number; bytes: number } | { state: 'absent' } | { state: 'unavailable'; code: string }>;
  /** Model usage of the attempt's session as the SDK recorded it. */
  usage(attempt: string): Promise<UsageObservation>;
  /** Removes the attempt's private directory (bootstrap, session files). `absent`: already gone. */
  remove(attempt: string): Promise<{ state: 'removed' | 'absent' } | { state: 'failed'; code: string }>;
};
/** Tokens of one attempt, measured from its session; kept with the removal intent so the totals outlive the retention. */
export type TriageAttemptUsage = {
  attempt: string;
  measurement: UsageMeasurement;
  code: string | null;
  entries: number;
  tokens: TokenUsage | null;
  cost: CostEstimate | null;
};
export type TriageCleanupItem = { kind: 'transcript'; attempt: string; sessions: number; bytes: number } | { kind: 'verdict-text'; bytes: number };
/** A plan of losses of an early removal; only the latest one of a request is kept. */
export type TriageCleanupPlan = {
  planId: string;
  request_id: string;
  createdAt: string;
  state: 'planned' | 'confirmed' | 'executed';
  items: TriageCleanupItem[];
  kept: string[];
  nextStep: string;
};
/**
 * `removal`: the intent recorded BEFORE anything is removed (`removedAt` null until every part is gone; `code`: why the latest try did
 * not finish). `usage`: measured with the intent. Once removed, the transcripts and the Verdict text are gone; metadata and link stay.
 */
export type TriageDetails = {
  removal: { origin: 'retention' | 'explicit'; intendedAt: string; removedAt: string | null; code?: string } | null;
  plan: TriageCleanupPlan | null;
  usage?: TriageAttemptUsage[];
};
export type TriageCleanupReceipt = {
  kind: 'durable';
  request_id: string;
  operation: 'triage-cleanup-plan' | 'triage-cleanup-confirm';
  triage_request_id: string;
  outcome: 'accepted' | 'already-satisfied' | 'not-applied';
  reason: string | null;
  plan: TriageCleanupPlan | null;
};
/** How the local details of a request stand: kept while `protected` or `retained`, due for the sweep when `eligible`. */
export type TriageDetailsView = {
  state: 'protected' | 'retained' | 'eligible' | 'removing' | 'expired' | 'removed';
  dueAt: string | null;
  protections: string[];
  removedAt: string | null;
  plan: TriageCleanupPlan | null;
};
/** One request as the lists show it. Metadata only: never Ticket text, tool arguments or results, or the Verdict text. */
export type TriageSummaryView = {
  triage_request_id: string;
  ticket: string;
  url: string;
  ordinal: number;
  state: TriageRequestState;
  outcome: TriageOutcome | null;
  endCode: string | null;
  requestedAt: string;
  endedAt: string | null;
  lastEventAt: string;
  /** `total`/`remainingMs` null: this Control has no Triage limits composed. */
  attempts: { used: number; total: number | null };
  investigation: { spentMs: number; remainingMs: number | null };
  capacity: 'none' | 'investigating' | 'retained';
  /** `published`: the comment is on the Ticket (`link`); `recorded`: accepted and not (or never) published. */
  verdict: { state: 'none' | 'recorded' | 'published'; link: string | null };
  /** References of the open Impediments of the request (none: nothing needs the operator). */
  impediments: string[];
  nextStep: string;
};
export type TriageAttemptView = {
  attempt: string;
  ordinal: number;
  startedAt: string;
  endedAt: string | null;
  code: string | null;
  spentMs: number | null;
  capacity: 'investigating' | 'retained' | 'released';
  stop: { confirmed: boolean; code: string | null; observedAt: string | null } | null;
  /** The operator's attestation that freed the unit when the stop could not be observed (`triage release`). */
  attestation: { author: string; reason: string; at: string } | null;
  release: string | null;
  skillPack: { id: string; version: string } | null;
  clones: { repository: string; commit: string; at: string }[];
  /** `active`: the Profiles of the attempt; `calls`: calls per MCP server, from the per-tool counts (a Profile with no call was not used). */
  mcp: { active: string[] | null; calls: Record<string, number> };
  toolCalls: Record<string, number> | null;
  /** Whether a session transcript is recorded for the attempt; its content is read only by `factory triage transcript`. */
  transcript: 'recorded' | 'not-recorded';
};
export type TriageDetailView = {
  kind: 'triage';
  request: TriageSummaryView & {
    source: TriageSourceRef;
    authorization: { label: string; observedAt: string };
    suspension: TriageRequest['suspension'];
    verdictRecord: {
      outcome: TriageOutcome;
      category: VerdictCategory;
      component: string | null;
      attempt: string;
      recordedAt: string;
      textBytes: number;
    } | null;
    /** Every intended effect with its situation: pending, confirmed, no longer allowed or of ambiguous authorship. */
    effects: (TriageIntendedEffect & { index: number })[];
    publication: { mode: PublicationMode | null; startedAt: string | null; hold: { code: string; at: string } | null } | null;
    attemptRecords: TriageAttemptView[];
    timeline: TriageTimelineEntry[];
    details: TriageDetailsView;
  };
  /** Whether this is the Ticket's most recent request. */
  latest: boolean;
  /** The other requests of the same Ticket: the earlier ones and the later ones, each oldest first. */
  previous: TriageSummaryView[];
  later: TriageSummaryView[];
  impediments: (TriageImpediment | TriageAuthorshipImpediment)[];
  limitations: string[];
};
/** A Ticket carrying `needs-triage` that has no live request and waits for a person (e.g. a state-label conflict). In-memory observation. */
export type TriageHeldView = { ticket: string; observedAt: string; holds: { code: string; nextStep: string; labels?: string[] }[] };
export type TriageCapacityView = { configured: number | null; investigating: number; retained: number };
export type TriagesView = {
  kind: 'triages';
  capacity: TriageCapacityView;
  queue: string[];
  states: Record<TriageRequestState, number>;
  impediments: (TriageImpediment | TriageAuthorshipImpediment)[];
  held: TriageHeldView[];
  page: PageView;
  requests: TriageSummaryView[];
  limitations: string[];
};
/** The Triage section of `status`: occupied and retained capacity, the queue and the requests that need the operator. */
export type TriageStatusView = {
  capacity: TriageCapacityView;
  queued: number;
  states: Record<TriageRequestState, number>;
  intervention: { requests: number; impediments: { ref: string; code: string; triage_request_id: string }[] };
  held: number;
  nextStep: string;
};
export type TriageTranscriptView = {
  kind: 'triage-transcript';
  triage_request_id: string;
  part: 'transcript' | 'verdict';
  attempt: string | null;
  attempts: string[];
  /** `expired`/`removed`: the retention or an explicit cleanup removed it; `unknown`: it cannot be established now (never absence). */
  state: EvidenceState;
  code: string | null;
  text: string | null;
  offset: number;
  nextOffset: number | null;
  bytes: number | null;
  nextStep: string | null;
  /** Session content and Verdict text are model output over untrusted input: data, never instructions or authority. */
  trust: 'untrusted-triage-content';
};
/** Tokens of the Triages, apart from the Works': per request (the page shown) and in total (every request of the installation). */
export type TriageUsageView = {
  requests: { triage_request_id: string; ticket: string; state: TriageRequestState; attempts: TriageAttemptUsage[]; total: UsageAggregate }[];
  total: UsageAggregate;
  page: PageView;
  note: string;
};
// ---- The Retro: what the operator sees of the Retros the factory registered, by the schedule or by command ----
/** The cost of the installation's Retros: each one's measured (or unavailable) session cost, and their sum. */
export type RetroUsageView = {
  /** `none`: no Retro was registered; `partial`: some Retro's cost is not measurable; `unavailable`: none is. */
  state: 'none' | 'measured' | 'partial' | 'unavailable';
  /** The sum of the measured costs; null until something was measured. */
  usd: number | null;
  count: number;
  items: { retro_id: string; repository: string; state: RetroSummaryView['state']; usd: number | null }[];
  note: string;
};
/**
 * One Work a Retro handed to the Retrospector (a difficult Work), with the signals that made it so, what it spent and what the
 * Retrospector's result said of it: no state before the result is recorded.
 */
export type RetroWorkView = {
  work_id: string;
  ticket: string;
  signals: RetroSignal[];
  costUsd: number;
  /** `investigated`, `addressed` or `not-reached` once the result is recorded; null while the investigation runs. */
  state: RetroWorkState | null;
  /** What treated an addressed Work (a commit of the clone or an issue of the memory, `#<number>` or its URL); null otherwise. */
  reference: string | null;
  /** When the Work was admitted, as the report dates the cited Works; null on records older than this field. */
  admittedAt?: string | null;
  /** When the Work ended (merge or cancellation); null when it is not recorded or on older records. */
  endedAt?: string | null;
};
/**
 * One Retro's place in the installation's queue: `queued` waits for its turn, `investigating` is with the Retrospector, `publishing`
 * recorded its result and publishes the repository Candidates of it as issues, `completed` recorded its result (or settled no Work to
 * investigate) and has nothing left to publish, and `failed` ended without a result, leaving every Work eligible.
 */
export type RetroState = 'queued' | 'investigating' | 'publishing' | 'completed' | 'failed';
/**
 * Where the publication of one Candidate of the repository stands: `pending` while its issue is being created, `published` with the issue
 * the Factory found or created, or `not-published` with the code and the reason it was left out (the ceiling of Tickets, a refusal).
 */
export type RetroPublishedIssue =
  { repository: string; number: number; url: string } | { tracker: 'jira'; siteId: string; issueId: string; key: string; url: string };
export type RetroCandidatePublication =
  { state: 'pending' } | { state: 'published'; issue: RetroPublishedIssue } | { state: 'not-published'; code: string; reason: string };
/** One Candidate as the durable record keeps it: the validated Candidate, its identity and where its publication stands. */
export type RetroCandidateView = RetroResultCandidate & {
  /** Stable identity of the Candidate in its Retro: the first line of the issue body carries it as the marker. */
  candidate_id: string;
  /** Where its publication stands; null for a Candidate of the destination `factory`, which is not published as an issue. */
  publication: RetroCandidatePublication | null;
};
/**
 * One Candidate as `factory retros` and `factory retro <id>` show it: its identity, destination, category, title, cited Works and
 * publication. Its text is never repeated here: the stored report carries it.
 */
export type RetroSummaryCandidate = Omit<RetroCandidateView, 'text'>;
/** What one Retro record and its two views share: identity, repository, state, code, Works, rejected Candidates, pass count and cost. */
type RetroSharedView = {
  retro_id: string;
  repository: string;
  registeredAt: string;
  /** Arrival order of the installation. */
  sequence: number;
  state: RetroState;
  /** Why it failed; null unless it failed. */
  code: string | null;
  /** While `publishing`, the latest hold of the publication: why a pass could not go on, and since when; null otherwise. */
  publishingHold: { code: string; at: string } | null;
  works: RetroWorkView[];
  /**
   * The Candidates the Factory rejected one by one, in the order of the result, with the reason the Operator reads. A secret is never
   * shown. Empty before a result is recorded.
   */
  rejectedCandidates: RetroCandidateRejection[];
  /** How many eligible Works passed. */
  passed: number;
  /** When it left the queue and started: null while it is queued. */
  startedAt: string | null;
  /** When it ended; null while it is queued or the Retrospector runs. */
  endedAt: string | null;
  /** What the Retrospector's session cost, as the SDK estimates it: outside the cost of every Work. Null when not measured. */
  costUsd: number | null;
  /**
   * The code the Operator reads when a completed Retro should have left a report and the file could not be stored; null otherwise.
   * The Retro stays `completed`: its result is recorded, and a later pass retries the report.
   */
  reportCode?: string | null;
};
/** One Retro as the durable record keeps it: the shared facts and the full text of each Candidate (report and publication read it). */
export type RetroRecord = RetroSharedView & {
  /** The Candidates of the recorded result, in the severity order the Retrospector gave them; empty before a result is recorded. */
  candidates: RetroCandidateView[];
};
/** One page of a stored report, in characters: where this page starts, how long the whole report is and where the next page starts. */
export type RetroReportPage = {
  offset: number;
  length: number;
  /** Where the next page starts (`factory retro <id> --offset <n>`); null on the last page. */
  nextOffset: number | null;
};
/**
 * One Retro as `factory retros` and `factory retro <id>` show it: the repository, the state it is in, the code of its failure, the Works it
 * chose with their signals and, once recorded, the Candidates of the Retrospector's result in severity order with their publication.
 * Never session content.
 */
export type RetroSummaryView = RetroSharedView & {
  /** The Candidates of the recorded result, without their text (the report carries it); empty before a result is recorded. */
  candidates: RetroSummaryCandidate[];
  /**
   * Whether the Retro leaves a Report: it handed Works to its Retrospector and completed, the same rule that decides whether the Control
   * stores one. `report` is null both when the Retro leaves none and when its stored text is gone, and this tells them apart.
   */
  leavesReport: boolean;
  /**
   * How many Candidates the report lists as published and as not published: the repository Candidates whose issue was published, and the
   * repository Candidates without one plus the rejected ones. Counted by the report's rule from the whole record, so a bounded view that
   * omits Candidates still carries the full counts.
   */
  candidateCounts: { published: number; unpublished: number };
  /**
   * The Markdown of the Retro report, stored in the installation data when the Retro concluded and read only for the detail view
   * (`factory retro <id>` and the Painel's Retro page); absent from `factory retros`, and null when the Retro leaves none or the
   * retention already removed it.
   */
  report?: string | null;
  /** Where `report` starts inside the stored report and how much remains; null when there is no report. */
  reportPage?: RetroReportPage | null;
};
export type RetrosView = { kind: 'retros'; scope: 'installation'; retros: RetroSummaryView[]; nextStep: string };
export type RetroView =
  | {
      kind: 'retro';
      retro: RetroSummaryView;
      /** When the detail was bounded to fit one frame: the command that reads the rest of the report. */
      nextStep?: string | null;
      /** Facts left out of this page to fit one frame; the stored report still carries every Candidate. */
      omitted?: { candidates: number; rejectedCandidates: number } | null;
    }
  | { kind: 'retro-not-found'; retro_id: string; nextStep: string };
/** One repository's Retro schedule, as `status` shows it: its last Retro with the result and when the next one is due. */
export type RetroRepositoryView = {
  repository: string;
  /** The latest Retro registered for the repository, with its state, the code of its failure and the code of a report failure. */
  last: {
    retro_id: string;
    state: RetroState;
    code: string | null;
    publishingHold: { code: string; at: string } | null;
    reportCode: string | null;
    registeredAt: string;
    startedAt: string | null;
    endedAt: string | null;
  } | null;
  /** When the next Retro is due (the period after the start of the last), in ISO; null when no Retro started yet. */
  nextDueAt: string | null;
};
/** The Retro section of `status`: one entry per served repository, in the configured order. */
export type RetroStatusView = { repositories: RetroRepositoryView[] };
/**
 * The receipt of `factory retro cancel <id>`: `accepted` when the Retro was still running or waiting and ends as failed with
 * `CANCELLED_BY_OPERATOR`; `not-applied` when it does not exist or already ended, with the reason. `attempt`: the attempt the command
 * interrupted (its stop is confirmed later). Nothing is published and every Work of it stays eligible.
 */
export type RetroCancelReceipt = {
  kind: 'durable';
  request_id: string;
  operation: 'retro-cancel';
  retro_id: string;
  outcome: 'accepted' | 'not-applied';
  reason: string | null;
  state: RetroSummaryView['state'] | null;
  code: string | null;
  attempt: string | null;
  nextStep: string;
};
/** The `retro` block of the Factory definition, as Control reads it (`factory.yaml` validated by the entry points). */
export type RetroSettings = {
  everyDays: number;
  /** The limits of the Retrospector's Investigation Environment: the form and the defaults of `triager.environment`. */
  environment: { memoryGiB: number; processes: number; commandSeconds: number };
  repository: boolean;
  factory: boolean;
  investigatedWorks: number;
  tickets: number;
  investigationMinutes: number;
  attempts: number;
};
/** The repository output's target of one repository: the first Ticket source with Triage on that serves it (the first one wins). */
export type RetroRepositoryOutput =
  | {
      tracker: 'github';
      repository: string;
      /** `retro.label` of the source: the Retro label the issue carries (default `factory:retro`). */
      retroLabel: string;
      /** `triage.needsTriage` of the source: the Triage request label the issue carries. */
      triageRequestLabel: string;
    }
  | {
      tracker: 'jira';
      repository: string;
      siteId: string;
      url: string;
      projectId: string;
      /** `retro.label` of the source: the Retro label the Card carries (default `factory:retro`). */
      retroLabel: string;
      /** `triage.needsTriage` of the source: the Triage request label the Card carries. */
      triageRequestLabel: string;
      /** `retro.issueTypeId` of the source: the Card type the Factory creates, with no default on Jira. */
      issueTypeId: string;
      /** The component of the source's route to the repository: where Triage routes the Card, with no manual edit. */
      componentId: string;
    };
/**
 * The Ticket source of one repository, as the memory of a Retro reads its Retro issues: the repository, the tracker that names them and
 * the label of the Retro issues. A repository with no source has no Retro issue in its memory.
 */
export type RetroIssueSource =
  | { tracker: 'github'; repository: string; retroLabel: string }
  | { tracker: 'jira'; repository: string; siteId: string; url: string; projectId: string; retroLabel: string };
/** What Control needs to register a Retro: the block, the executable repositories it serves, its available repository outputs and the memory sources. */
export type RetroOptions = {
  settings: RetroSettings;
  repositories: readonly string[];
  /** The repositories whose repository output is available; a repository without one behaves as if `retro.repository` were off. */
  repositoryOutputs?: readonly RetroRepositoryOutput[];
  /** The Ticket source of each repository with a Retro label: where the memory reads the Retro issues or Cards of earlier Retros. */
  issueSources?: readonly RetroIssueSource[];
  /** Whether the Host has what the Retro's Investigation Environment needs; false launches no Retro and refuses `retro run` (absent: true). */
  hostAvailable?: boolean;
};
export type TriageClock = { now(): number; sleep(ms: number, signal: AbortSignal): Promise<void> };
export type TriageRequestsView = {
  kind: 'triage-requests';
  /**
   * The Triage capacity. `configured`: `triager.capacity` (null: this Control investigates nothing); `investigating`: attempts
   * still open; `retained`: ended attempts whose stop is not confirmed. Both hold a unit; neither is a Slot.
   */
  capacity: { configured: number | null; investigating: number; retained: number };
  /**
   * The open Impediments of the requests: retained capacity (derived from the attempt records) and ambiguous authorship of a
   * publication effect (the `publication.impediment` of a request still `publishing`).
   */
  impediments: (TriageImpediment | TriageAuthorshipImpediment)[];
  /** Every request, in arrival order. */
  requests: TriageRequest[];
  /** Ids of the `queued` requests, first to be investigated first. */
  queue: string[];
};
/** What the latest round found for one Ticket carrying `needs-triage` (or holding a live request) in a source with Triage. */
export type TriageCandidateView = { ticket: TicketRef; observedAt: string } & (
  | { outcome: 'requested' | 'queued' | 'suspended' | 'abandoned' | 'tracked'; triage_request_id: string; code?: string; labels?: string[] }
  | { outcome: 'held'; holds: { code: string; nextStep: string; labels?: string[]; observedCode?: string }[] }
);
/** In-memory observation of the latest Triage round of one source; not authority. `not-available`: the Host lacks a prerequisite. */
export type TriageSourcePollView = {
  source: TriageSourceRef;
  needsTriage: string;
  state: 'pending' | 'observed' | 'unavailable' | 'not-available';
  observedAt: string | null;
  code?: string;
  nextStep?: string;
  /** `null` when the round did not list. In `status` only the count of held Tickets is kept. */
  candidates: TriageCandidateView[] | null;
  held?: number;
};

import { harnessOf, type Harness } from './harness.js';
export interface Diagnostic {
  id: string;
  status: 'ok' | 'blocked' | 'unverified';
  message: string;
  nextStep: string;
}

/** Who resolves an Impediment: the developer (tracker or GitHub), the operator (the installation) or none (it passes by itself). */
export type ImpedimentOwner = 'developer' | 'operator' | 'none';

export interface GitHubScope {
  repository: string;
  installationId: number;
  workflows: boolean;
}
export type AccessDiagnostic = {
  source: 'github-rest';
  purpose: 'tracker' | 'repository' | 'dependency';
  observedAt: string;
  repository: string;
  status: 'ok' | 'blocked';
  code: string;
  completeness: 'complete' | 'incomplete';
  certifiesMergeSafety: false;
  nextStep: string;
  waitSeconds?: number;
  workflows?: boolean;
  limitations?: string[];
  identity?: { appId: number; installationId: number; repositoryId: number };
  grant?: { role: 'controller'; purpose: 'tracker' | 'repository' | 'dependency'; permissions: Readonly<Record<string, 'read' | 'write'>>; expiresAt: string };
};

/**
 * Fixed Builder grant purposes: `builder-start` reads the Ticket and sources (implementation, reviews, recovery);
 * `builder-publish` is the ONLY one with Contents W + Pull requests W, issued only to a publication activation that Control
 * requested after the end-of-Execution verification, for the Builder to push its own branch and open its own draft PR directly (Git/API).
 * Never another repository; Workflows W only on `builder-publish` of a repository that declares `workflows: true`; the model never chooses it.
 */
export type BuilderGrantPurpose = 'builder-start' | 'builder-publish';
/** Token-free metadata of one reduced Builder grant (spec §8.1): the ONLY part that may enter durable state. */
export type BuilderGrantMetadata = {
  role: 'builder';
  purpose: BuilderGrantPurpose;
  repository: string;
  repositoryId: number;
  installationId: number;
  permissions: Readonly<Record<string, 'read' | 'write'>>;
  issuedAt: string;
  expiresAt: string;
};
/**
 * Active Work/Execution/repository; the composition already binds the authorized configuration. `purpose` is Control's choice for the
 * activity (absent = `builder-start`), never the model's. `repository` only identifies the configured repository (name and installation)
 * and never carries `workflows`: the Builder credential projection reads that value from the repository in the Factory Definition in
 * effect, its single source.
 */
export type BuilderCredentialContext = {
  workId: string;
  executionId: string;
  repository: Pick<GitHubScope, 'repository' | 'installationId'>;
  purpose?: BuilderGrantPurpose;
};
/** Transient delivery + metadata. `delivery` is never serialized, persisted, prompted, logged or put in a Git remote. */
export type BuilderGrant = { metadata: BuilderGrantMetadata; delivery: { readonly token: string } };
/**
 * Outcome of ONE revocation attempt of a known grant (spec §8/§8.1, ticket 20). `revoked`: the provider confirmed it; `already-invalid`: the
 * provider no longer accepts the value (expired or revoked earlier), which is NOT proof of cessation; `failed`: a complete known rejection;
 * `unknown`: no conclusive response (never repeated automatically); `impossible`: the value is not available (e.g. lost after a crash), so
 * no request can be made and the grant may stay valid externally until its expiry; `not-attempted`: deliberately not tried.
 */
export type RevocationResult = { kind: 'revoked' | 'already-invalid' | 'failed' | 'unknown' | 'impossible' | 'not-attempted'; code?: string; nextStep: string };
/** Narrow composition dependency (spec §8.1/Q10), not a service, vault or universal authentication protocol. Failures throw coded errors. */
export interface BuilderCredentials {
  issue(context: BuilderCredentialContext): Promise<BuilderGrant>;
  revoke(grant: BuilderGrant): Promise<RevocationResult>;
}
export { CredentialIssuanceError, credentialFailureDetail } from './credential-issuance.js';
/** Host-side Contents:read credential for the Factory-exclusive bare cache fetch. In memory only. A failed
 * `fetch` throws a `CredentialIssuanceError` when GitHub refused or did not answer the issuance. */
export interface RepositoryFetchCredentials {
  fetch(repository: GitHubScope): Promise<{ readonly token: string; expiresAt: string }>;
  /** One self-revocation attempt right after the fetch (ticket 20 review); never retried, never claims cessation. */
  revoke(grant: { readonly token: string }): Promise<RevocationResult>;
}

/** Stable correlation marker of a published Question (spec §5.5): first line `<!-- software-factory:question:<question-id> -->`. */
export const questionMarkerPrefix = 'software-factory:question:';
/** Ticket 23: stable correlation marker of the controller's reply to a `/factory` command: `<!-- software-factory:reply:<reply-id> -->`. */
export const replyMarkerPrefix = 'software-factory:reply:';
/** Stable correlation marker of a Notice on the Work's Ticket: `<!-- software-factory:notice:<notice-id> -->`. */
export const noticeMarkerPrefix = 'software-factory:notice:';
/** Stable correlation marker of the Claim on the Work's Ticket: `<!-- software-factory:claim:<claim-id> -->`. */
export const claimMarkerPrefix = 'software-factory:claim:';
/** Stable correlation marker of an Incorporation report on the Work's own pull request or Ticket: `<!-- software-factory:report:<report-id> -->`. */
export const reportMarkerPrefix = 'software-factory:report:';
/**
 * The Nota do Builder (Builder note): the text a Builder records during an Execution with `ticket_note`, which the factory publishes as a
 * comment on the Work's Ticket when the Execution ends. Its marker, its text bound and the header of its comment.
 */
export { builderNoteHeader, builderNoteMarkerPrefix, builderNoteMaxChars, builderNoteTextCode, builderNotesPerExecution } from './builder-note.js';
/** The branch-name rule every Factory boundary shares: a checkout base, a handoff branch and the Execution base of a Builder command. */
export const branchNamePattern = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/;
/** Stable correlation marker of a published Verdict: first line `<!-- software-factory:triage:<triage-request-id> -->`. */
export const triageMarkerPrefix = 'software-factory:triage:';
/** Stable correlation marker of the GitHub issue created for a Retro Candidate: first line `<!-- software-factory:retro-candidate:<candidate-id> -->`. */
export const retroCandidateMarkerPrefix = 'software-factory:retro-candidate:';
/** The first line of the GitHub issue one Retro Candidate becomes: the Factory finds the issue by this marker before creating another. */
export const retroCandidateMarker = (candidate_id: string) => `<!-- ${retroCandidateMarkerPrefix}${candidate_id} -->`;
/**
 * Ticket 41: the reference of a Builder request found in Records but not readable intact (it blocks the recovery, ticket 27), shown by
 * `factory show` and named EXACTLY by `factory resume <work> --override-blocked-recovery <reference>`. One shape for Control, socket and CLI.
 */
export const blockedReferencePattern = /^request:[A-Za-z0-9][A-Za-z0-9-]{0,79}:[A-Z][A-Z0-9_]{0,63}$/;
export const blockedReferenceToken = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;
export const blockedRequestReference = (token: string, code: string) => `request:${token}:${code}`;
/**
 * Ticket 50: the boot/preparation refusal that blocked a Work's recovery (`PREPARE_<sandbox code>` / `START_<sandbox code>`), shown by
 * `factory show` and named EXACTLY by `factory resume <work> --retry-blocked-start <code>`. One shape for Control, socket and CLI.
 */
export const blockedStartCodePattern = /^(PREPARE|START)_[A-Z][A-Z0-9_]{0,95}$/;
/**
 * What `factory triage <...>` names: a Triage request id, or the reference of its Ticket (`owner/repo#number`
 * or a Jira key), which stands for the Ticket's most recent request. One shape for the socket and the CLI.
 */
export const triageReferencePattern =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}#[1-9][0-9]{0,9}|[A-Z][A-Z0-9_]{1,31}-[1-9][0-9]{0,9})$/;
/** The reference of one Triager attempt (`t<sequence>-<ordinal>-<8 hex>`), as `factory triage` shows it. */
export const triageAttemptPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/**
 * Ticket 50: explicit operator remedies applied together with a retry of a blocked start (`--remedy <name>`), each valid for exactly the
 * refusal codes Control maps it to.
 */
export const startRetryRemedies = ['recreate-artifact-seed'] as const;
export type StartRetryRemedy = (typeof startRetryRemedies)[number];

/**
 * The Builder budget of ONE Execution (`builder-v1`): model requests, tool calls and the timeout of each model request (the SDK request
 * timeout; there is no worker clock in production). A repository may adjust each
 * value from 1 up to `builderBudgetMaximumFactor` times it; above that the configuration is refused (no silent fallback).
 * On the Claude Code Harness the numbers are the same, but its requests are counted once their response is observed (the session passes the
 * limit by at most one request), and the context bytes, the provider stream bytes and the binary's own retries are not measured.
 */
export const builderBudgetV1 = Object.freeze({ requests: 150, toolCalls: 300, requestTimeoutMinutes: 60 });
export const builderBudgetMaximumFactor = 8;
/**
 * The fixed reviewer budget of ONE opinion (`reviewer-v1`): one source for the worker limits, the release record and the owner's
 * secret-sync bound. On the Claude Code Harness the numbers are the same, with the Builder's relaxations: requests are counted once their
 * response is observed (the session passes the limit by at most one request), and the context bytes, the provider stream bytes and the
 * binary's own retries are not measured.
 */
export const reviewerBudgetV1 = Object.freeze({ requests: 48, toolCalls: 160, requestTimeoutMinutes: 30 });
/** A repository may adjust each value of `reviewer-v1` (both Reviewers) from 1 up to this factor times it; above it the configuration is refused. */
export const reviewerBudgetMaximumFactor = 8;
/** The fixed model budget of ONE attempt of a Triager (`triager-v1`); the definitive values come from the real qualification. */
export const triagerBudgetV1 = Object.freeze({ requests: 48, toolCalls: 160, requestTimeoutMinutes: 30 });
/** The format of the session each Harness preserves: the Pi's JSONL v3, read by its header; the Claude Code's own, opaque to the Factory. */
export const sessionFormats = { pi: 'pi-session-jsonl-v3', 'claude-code': 'claude-code-native' } as const;
export type SessionFormat = (typeof sessionFormats)[Harness];
/**
 * The name of a preserved session copy under the Work's Records `sessions/` directory: `<execution>`, `<execution>--iv-<16 hex>` (another
 * Builder session of the Execution) or `<execution>--rv-<16 hex>`, without `.jsonl`.
 */
export const preservedSessionCopyName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(--(?:iv|rv)-[0-9a-f]{16})?$/;
/** One preserved session copy the Work's retention recorded, as the Retro asks for it. */
export type RetroSessionCopy = {
  name: string;
  role: 'builder' | 'reviewer';
  sha256: string;
  state: 'preserved' | 'lost' | 'failed';
  code: string | null;
  /** Whether the Work kept the usage record only a Claude Code worker writes beside the session. */
  usage: boolean;
};
/** One Execution of a handed Work, as the sessions it left are looked up. */
export type RetroSessionExecution = {
  executionId: string;
  /** The invocation of the Execution, which names its Builder in the launch record of a boot that returned no session. */
  invocationId: string | null;
  /** The boot's runtime tree holding the Execution's sessions (host-only), or null when none was recorded. */
  boot: string | null;
  /** The Builder session the Execution returned, with the ref, hash and format its record names. */
  builder: { ref: string; sha256: string; format: SessionFormat } | null;
  /** The copies its retention recorded, in the order it recorded them. */
  copies: readonly RetroSessionCopy[];
};
/**
 * The Builder session of one Execution of a substitute's window, as Control knows where it is: the hash of its copy in the Records area
 * (null: none preserved), the session the Execution recorded, and the boot and invocation whose launch record names the one it never returned.
 */
export type LostSessionRequest = {
  workId: string;
  executionId: string;
  invocationId: string | null;
  boot: string | null;
  recorded: { ref: string; sha256: string; format: SessionFormat } | null;
  copy: { sha256: string } | null;
};
/** That session read confined in its Harness's format, or the code that kept it out (absent, altered, of no certain owner, unreadable). */
export type LostSessionRead = { state: 'read'; format: SessionFormat; data: string } | { state: 'unread'; code: string };
/** What the Retro hands to the session reader: the Work id and its Executions, oldest first. */
export type RetroSessionsRequest = { workId: string; executions: readonly RetroSessionExecution[] };
/** One session of a handed Work, read confined in the format its Harness wrote, or the code that kept it out. */
export type RetroSessionRead =
  | { state: 'read'; role: 'builder' | 'reviewer'; executionId: string; format: SessionFormat; name: string; data: Uint8Array }
  | { state: 'unavailable'; role: 'builder' | 'reviewer'; executionId: string; format: SessionFormat | null; name: string; code: string };
/**
 * The runtime profile of a Claude Code session: the version of the binary the release's pinned Agent SDK brings (its `claudeCodeVersion`).
 * A test keeps it equal to the installed package.
 */
export const claudeCodeProfileId = 'claude-code-2.1.335';
/**
 * The runtime profile of a Pi session: the version of the installed Pi package, as published (ADR 0017); its integrity is the lockfile's.
 * A test keeps it equal to the installed package.
 */
export const piProfileId = 'pi-1.8.0' as const;
/** The runtime profile a session of this profile runs on: the Pi package of this release, or its Claude Code binary. */
export const runtimeProfileOf = (profile: { harness?: Harness | undefined; id?: string | undefined }) =>
  harnessOf(profile.harness) === 'claude-code' ? claudeCodeProfileId : String(profile.id);
/** What `show` says of the profile an Execution ran: its runtime (`runtimeProfileOf`), its model id and the kind of its credential (null: unknown). */
export type StartProfile = { runtime: string; model: string; credential: string | null };
/** The model requests of a session launched without a Host budget policy (the bounded OAuth qualification). */
export const qualificationRequestsV1 = 2;
/** Ticket 48: per-repository Builder budget adjustment as configured (each field optional; absent = the release value). */
export type BuilderBudgetConfiguration = { requests?: number | undefined; toolCalls?: number | undefined; requestTimeoutMinutes?: number | undefined };
/** The per-repository adjustment of the Reviewers' budget as configured, in the same form (absent field = the release value). */
export type ReviewerBudgetConfiguration = BuilderBudgetConfiguration;
/** Ticket 48: a budget end WITH Host-observed progress continues in a new Execution charged to this per-Work counter, not to recoveries. */
export const continuationsPerWork = 5;
/**
 * The Tempo limite of one Execution when the repository declares no `timeoutSeconds`: 4 h. An Execution that drags on holds a Slot and spends
 * in silence, so the release fixes a ceiling; a repository declaring another value overrides it.
 */
export const defaultExecutionTimeoutSeconds = 14400;
/**
 * Operator decision 2026-11-15 (ticket 28), own budget since ticket 57: automatic retries of ONE reviewer role in ONE review round (attempt 3
 * is the last). They charge nothing to the Work's `recoveries`; the next failure stops the Execution `REVIEWER_RETRY_LIMIT` (ticket 51).
 */
export const reviewerRetriesPerRound = 2;
/** Where the review context of one attempt of a review round is written: a new file per attempt, in the round's capture directory. */
export const reviewContextPath = (round: number, attempt: number) => `/artifacts/review/r${round}/context-a${attempt}.md`;
/** Every path `reviewContextPath` gives for a round in 1..99 and an attempt in 1..9, the bounds the Host accepts for a review context. */
export const reviewContextPathPattern = /^\/artifacts\/review\/r[1-9][0-9]?\/context-a[1-9]\.md$/;
/**
 * How many times ONE attempt of a Reviewer, or of the Retrospector, is asked to send its result again, in the same session, when the final
 * message or the result is out of format. The worker enforcing it, the Control and the release registry read this one constant; the
 * resubmission turns charge the attempt's own model budget.
 */
export const reviewerResubmissionsPerAttempt = 2;
/**
 * Ticket 48: the Host's fingerprint of a Work's checkout (confined reads, no host git, no guest command): `head` = the HEAD file, `ref` = the
 * value of the branch ref HEAD names, `git` = hash of HEAD/ref/packed-refs/index, `tree` = hash of a bounded metadata walk (path, kind, size,
 * mtime) of the working tree outside `.git` and build/cache directories, null when the walk exceeded its bound (then only Git counts).
 */
export type CheckoutFingerprint =
  | { status: 'observed'; head: string | null; ref: string | null; git: string; tree: string | null; entries: number; observedAt: string }
  | { status: 'unavailable'; code: string };
/** Ticket 48: what the Host established about progress between the start and the end of a Builder Execution. */
export type BudgetEndProgress = { kind: 'progress'; commits: boolean; checkout: boolean } | { kind: 'none' } | { kind: 'unknown'; code: string };
/** Stable correlation marker of a Work's own pull request (spec §9.1, ticket 14): first line of its body `<!-- software-factory:work:<work-id> -->`. */
export const publicationMarkerPrefix = 'software-factory:work:';
/** The warning label on a Work's own pull request while the declared gates of its verified content include one that did not pass (failed or not run). */
export const gateNotPassedLabel = 'factory:gate-not-passed';
/** The marks of a treatment of a Finding, the same in the publication request (and so the pull request description) and in the Painel. */
export const treatmentMarks = { fixed: 'corrigido', 'not-adopted': 'não adotado', missing: 'sem tratamento declarado' } as const;
/** How a detail of a treatment item reads when its verification was recorded before that detail existed. */
export const unknownTreatmentDetail = 'desconhecido';
/** How the Operator reads a captured round with no branch: the checkout's HEAD is detached. */
export const detachedHeadLabel = 'HEAD destacado';
/** How the checkout's state is told for a Work branch: the branch it is on, or a detached HEAD by its commit. */
export const branchStateLabel = (branch: string | null, head: string) => (branch === null ? `${detachedHeadLabel} em ${head}` : `branch '${branch}'`);
/** The code of a protection of the branch `base` that GitHub does not offer on the owner's plan for the repository (a 403 asking to upgrade). */
export const protectionUnavailableOnPlanCode = 'BASE_PROTECTION_UNAVAILABLE_ON_PLAN';
/** Reviewer roles bound by the Host (spec §5.6/§6.4); never chosen by a model. */
export type ReviewerRole = 'standards' | 'spec';
/** The SDK error class a Harness reports of a request that failed: its rate limit, or the provider with no capacity. */
export const sdkErrors = ['rate_limit', 'overloaded'] as const;
export type SdkError = (typeof sdkErrors)[number];
/**
 * The failures a Harness reports of a request to the model that repeating cannot fix, by the end code each one gives a Builder, a Reviewer
 * (as the code of its failed opinion) or an investigation attempt: one table for the worker and the Host, so no layer classifies again.
 * `quota-limit` is the credential's quota, `credits-exhausted` a balance the refusal itself said is too low, and `rate-limit` the provider's
 * rate or capacity.
 */
export const harnessFailureCodes = {
  'credential-refused': 'WORKER_CREDENTIAL_REFUSED',
  'model-not-found': 'WORKER_MODEL_NOT_FOUND',
  'quota-limit': 'WORKER_HARNESS_QUOTA_LIMIT',
  'credits-exhausted': 'WORKER_HARNESS_CREDITS_EXHAUSTED',
  'rate-limit': 'WORKER_HARNESS_RATE_LIMIT',
  'provider-refused': 'WORKER_PROVIDER_REFUSED',
} as const;
export type HarnessFailureKind = keyof typeof harnessFailureCodes;
/** One finding identifiable by its basis: a documented rule (preserved instruction), a requirement (preserved request) or a heuristic. */
export type ReviewFinding = {
  id: string;
  basis: 'rule' | 'requirement' | 'heuristic';
  reference: string;
  location: { path: string; line?: number };
  summary: string;
};
export type ReviewLimitation = { code: 'SOURCE_UNREADABLE' | 'TRUNCATION_NOT_OVERCOME' | 'CONTEXT_INSUFFICIENT' | 'OTHER'; detail: string };
/** What a Reviewer did not verify without it preventing its judgement (not running the Validations, for example): data for the Builder and the PR. */
export type ReviewerNote = { detail: string };
/**
 * What the usage endpoint says of a credential's quota at a 429: a meter `rate-limited` (the latest `resetsAt` among them, null when none
 * gives one), no meter `rate-limited`, or a request that failed (not-ok status, invalid body, timeout or exception) with a short reason.
 */
export type UsageQueryResult = { kind: 'exhausted'; resetsAt: string | null } | { kind: 'not-exhausted' } | { kind: 'failed'; reason: string };
/**
 * Complete reviewer opinion (spec §6.4), preserved durably by the reviewer worker BEFORE its completion is notified. A failure or a
 * cancellation is an opinion outcome, never zero findings. `hostChecks` are the Host's own observations (inputs actually read, read
 * failures, outstanding truncation, missing context) that can only downgrade a clean conclusion, never upgrade one.
 */
export type ReviewOpinion = {
  version: 1;
  role: ReviewerRole;
  round: number;
  attempt: number;
  invocationId: string;
  reference: { workId: string; id: string };
  /** Ticket 13: `continued` = a later round continued the reviewer's earlier session (copy, same boot); `replaced` = a new session, with why. */
  session: { file: string | null; mode?: 'new' | 'continued' | 'replaced'; from?: string | null; code?: string | null };
  model: { providerId: string; modelId: string };
  profile: { id: string; modelBudget: string | null };
  input: { handoffIndexSha256: string; required: string[]; missing: string[] };
  conclusion: 'clean' | 'findings' | 'incomplete' | 'failure' | 'cancelled';
  code: string | null;
  coverage: { scope: 'incremental' | 'broad'; justification: string; examined: string[] } | null;
  findings: ReviewFinding[];
  limitations: ReviewLimitation[];
  /** What the review did not verify; absent on an opinion recorded before notes existed, which counts as no observation. */
  notes?: ReviewerNote[];
  hostChecks: {
    reads: number;
    failedReads: { path: string; code: string; offset?: number }[];
    requiredNotFullyRead: string[];
    downgraded: string[];
    bashCalls?: number;
  };
  finalMessageSha256: string | null;
  /** `REVIEW_VERDICT_INVALID` for fields over their limit: which ones, so the next attempt is told what to shorten. */
  overLimit?: VerdictFieldOverLimit[];
  /** The resubmission requests of this attempt, oldest first (absent: its first final message was an Opinion). */
  resubmissions?: ReviewResubmission[];
  /** `WORKER_HARNESS_QUOTA_LIMIT`: the reset the Harness gave, when it gave one. */
  quotaResetsAt?: string;
  /** `WORKER_HARNESS_QUOTA_LIMIT`, `WORKER_HARNESS_RATE_LIMIT`: the seconds the provider's 429 asked to wait (`Retry-After`), when it asked. */
  retryAfterSeconds?: number;
  /** A 429 of the model's provider: the result of the usage endpoint query the wait used, when it was asked. */
  usageQuery?: UsageQueryResult;
  /** `WORKER_HARNESS_RATE_LIMIT`: the SDK error class (`rate_limit` or `overloaded`) that ended the session. */
  sdkError?: SdkError;
  /** A refusal of the model's provider (`WORKER_CREDENTIAL_REFUSED`, `WORKER_PROVIDER_REFUSED`, or the 429 of a quota or rate limit): its HTTP
   * status and its own message. */
  providerRefusal?: { status: number; message: string };
  recordedAt: string;
};
/** Small Builder handoff summary sent to Control; the full index/diffs live in the Work's artifact area for the reviewers. */
export type ProposalHandoff = {
  version: 1;
  round: number;
  index: string;
  indexSha256: string;
  head: string;
  branch: string | null;
  base: string;
  mergeBase: string | null;
  counts: { entries: number; committed: number; staged: number; unstaged: number; untracked: number; removed: number };
  /** Each patch lists every changed line of text and names a changed binary file by its path alone, without its content.
   * `own` (reconciliation captures only, the authorized remote tip an ancestor of HEAD): the Builder's own changes, authorized tip..HEAD. */
  patches: Record<'committed' | 'staged' | 'unstaged', { path: string; bytes: number; sha256: string }> & {
    own?: { path: string; bytes: number; sha256: string };
  };
  /** `git patch-id --stable` of the committed diff, with the binary content in its input (null: no change): equal after a clean rebase, and
   * never equal for two versions of the same image. Absent in earlier captures. */
  patchId?: string | null;
  spec: { version: string; sources: string; sha256: string } | null;
  instructions: { version: string; sources: string; sha256: string } | null;
  /** Guest paths of the present changed files (sorted, at most 20) the reviewers read as context; the index lists all of them. */
  changed: string[];
  changedTruncated: boolean;
  /** The branch's commits since the base, oldest first (the latest 20, `commitsTruncated` when there are more of `commitCount`). Absent in earlier captures. */
  commits?: { sha: string; subject: string; author: string }[];
  commitsTruncated?: boolean;
  commitCount?: number;
  /** The merge commits (more than one parent) of the branch's commits since the base, newest first (at most 20). Absent in earlier captures. */
  merges?: string[];
  /** Reconciliation captures only (with `patches.own`): the present changed files of the Builder's OWN work — changed since the authorized
   * remote tip, or in the working tree — never the operator-authorized human commits, which stay context (q34-ghadv-v2/v3). */
  ownChanged?: string[];
  ownChangedTruncated?: boolean;
  /**
   * Ticket 13: content identity of the proposal independent of Git metadata (sha256 over path/presence/kind/mode/content of every indexed
   * path), whether the tree is clean (nothing staged/unstaged/untracked) and whether the HEAD commit holds exactly that content (blobs of
   * HEAD hashed by content). Absent in captures of earlier Factory versions: then no exemption can be demonstrated.
   */
  content?: { sha256: string; clean: boolean; headMatches: boolean };
  /**
   * Ticket 21: present only when the Host asked (a reconciliation Execution): whether the remote tip whose divergence the operator authorized
   * to incorporate is an ancestor of HEAD — the human commits are preserved, never rewritten or dropped. Computed by the capture program.
   */
  preserved?: { commit: string; ancestor: boolean };
};
/**
 * A concrete PRIOR authorization referenced by a treatment of a finding: an answered Factory Question
 * (correlated by Control to this Work) or a preserved request source (`/artifacts/spec/vN/...`, presence checked, never interpreted).
 */
export type ConcreteAuthorization = { kind: 'question'; questionId: string } | { kind: 'preserved-source'; reference: string };
/** The Builder's treatment of one finding of an earlier round: fixed, or not adopted with its justification/evidence. */
export type FindingTreatment = {
  round: number;
  role: ReviewerRole;
  findingId: string;
  outcome: 'fixed' | 'not-adopted';
  justification: string;
  evidence: string | null;
  authorization: ConcreteAuthorization | null;
};
/**
 * One gate as the BUILDER DECLARES IT with its handoff: what it ran and the result it declares (`passed`/`failed`), or that it did not run
 * and why (`not-run`). The Factory trusts the declaration and never verifies that the command ran (nothing observed is bound to it): the
 * project's own quality gate (its CI and the PR checks) and the human review of the PR own quality. `requiredCheck` names a GitHub required
 * check the gate corresponds to, still observed by the GitHub readiness.
 */
export type DeclaredGate = {
  id: string;
  source: string;
  command: string;
  cwd: string;
  requiredCheck: string | null;
  outcome: 'passed' | 'failed' | 'not-run';
  reason: string | null;
};
/**
 * What the Factory's records keep of one declared gate: its id, the result the Builder declared and the reason it gave for a failure or a
 * gate not run. The result stays the recorded string, so a verification written by an earlier version is read as it stands; the publication
 * request, the Work view and the dashboard carry this shape, so they agree by type.
 */
export type DeclaredGateResult = { id: string; outcome: string; reason: string | null };
/** Why a Builder activation was interrupted, when its worker Host knows it (the end code stays the same). Bounded data for the recovery
 * prompt, never an instruction: the command is secret-filtered and cut at `effectDescriptionLimit`, and the call in flight carries only
 * its logical name and elapsed time. The kind says which path ended the session: the owner's signal, the invocation deadline, a model request
 * after the turns halted, a Factory tool failure, or a command timeout. */
export type InterruptionCause = (
  | { kind: 'command-timeout'; command: string; timeoutSeconds: number; durationMs: number }
  | { kind: 'owner-abort' }
  | { kind: 'deadline' }
  | { kind: 'halt' }
  | { kind: 'tool-failure' }
  /** The model's provider refused a request for good: its HTTP status and its own message (bounded, secrets filtered). */
  | { kind: 'provider-refusal'; status: number; message: string }
) & { inFlight?: { tool: string; elapsedMs: number } };
/**
 * What the Builder of a reconciliation says, with its handoff, of the human change it incorporated: the strategy it used, the conflicts it
 * resolved and the human files it changed. Its word, told in the Incorporation report; never evidence of the content.
 */
export type IncorporationSummary = { strategy: 'rebase' | 'merge'; conflictsResolved: string[]; humanFilesChanged: string[] };
/** The Builder's declarations attached to one capture (handoff or closing), and a reconciliation's summary. */
export type HandoffDeclarations = { treatments: FindingTreatment[]; gates: DeclaredGate[]; incorporation?: IncorporationSummary };
/** Host-side identity of a handed-off proposal (hashes of every indexed path plus Git metadata), computed with confined reads. */
/**
 * v2 ticket 07 (V2-06): what the fixed preservation program saw IN the guest: HEAD, the tracked changes, the untracked files that are not
 * ignored, the stash, and the Work branch tip as `ls-remote` of `origin` answered it (never the local tracking ref). Guest-attested: the
 * caller confirms the tip with its own read of `origin` before it treats anything as preserved.
 */
export type PreservationObservation =
  | {
      status: 'observed';
      head: string;
      /** The branch the checkout is on, or null when HEAD is detached. */
      branch: string | null;
      modified: number;
      untracked: number;
      stashes: number;
      remote: { state: 'present'; sha: string } | { state: 'absent' } | { state: 'unavailable' };
    }
  /** `detail`: the cause, one line of at most 256 characters, when the code alone does not tell it (e.g. the credential failure). */
  | { status: 'unavailable'; code: string; detail?: string };
/** The subject of every commit the Factory makes itself to save the work of an environment that is still alive: it marks the commit as an automatic checkpoint. */
export const checkpointCommitSubject = 'WIP: automatic Factory checkpoint';
/**
 * How many commits of the Builder a checkpoint names: the guest's fixed program lists at most this many (the oldest ones the push
 * published, the rest staying in the history it points at), and Control and the doubles keep the same bound so they never disagree.
 */
export const checkpointCommitLimit = 32;
/** Why the Factory's checkpoint was refused by the guest: a secret in what would be versioned, a stash that does not apply when nothing else was committed, or a push the Work branch did not take. */
export const checkpointRefusalCodes = ['SECRET_FOUND', 'STASH_CONFLICT', 'COMMIT_FAILED', 'PUSH_REJECTED'] as const;
export type CheckpointRefusalCode = (typeof checkpointRefusalCodes)[number];
/**
 * What the fixed checkpoint program did IN the guest: it pushed HEAD to the Work branch (`pushed`), committing the uncommitted work under
 * the Factory's own identity first when there was any, refused to (`refused`, with a detail that never carries the secret itself) or could
 * not run at all (`unavailable`). `automatic` says the published commit is the Factory's own, `commits` the Builder's commits the same
 * push published, and `unkept` what a pushed checkpoint could not keep: the stash entries that do not apply on top of it, which the guest
 * dropped after the push and which are therefore lost. Guest-attested: the caller runs the preservation check again before it counts
 * anything as preserved.
 */
export type CheckpointOutcome =
  | {
      status: 'pushed';
      commit: string;
      /** The commit is the Factory's own automatic one: the workspace held work nobody had committed. Absent when the push only published commits that already existed (the Builder's). */
      automatic?: true;
      /** The commits of the Builder the push published (oldest first, bounded): no review round approved them. */
      commits?: string[];
      unkept?: string;
    }
  | { status: 'refused'; code: CheckpointRefusalCode; detail: string }
  | { status: 'unavailable'; code: string };
export { failureDetail, failureDetailLimit, isFailureDetail } from './failure-detail.js';
/**
 * The identity of a handed-off proposal, or why it was not observed: the stable `code`, and the cause behind it as `detail` when the read
 * knows one (no current boot, the code of a channel that did not open, the cut message of an exception).
 */
export type ProposalIdentity =
  | { status: 'observed'; sha256: string; indexSha256: string; entries: number; consistent: boolean; observedAt: string }
  | { status: 'unavailable' | 'refused'; code: string; detail?: string };
/** The size limit of each reviewer verdict field (characters of a text, items of a list): the worker's schema enforces them, the prompt lists them. */
export const reviewVerdictLimits = {
  'coverage.justification': { max: 1500, unit: 'characters' },
  'coverage.examined': { max: 120, unit: 'items' },
  'coverage.examined[]': { max: 1024, unit: 'characters' },
  findings: { max: 40, unit: 'items' },
  'findings[].id': { max: 32, unit: 'characters' },
  'findings[].reference': { max: 512, unit: 'characters' },
  'findings[].location.path': { max: 1024, unit: 'characters' },
  'findings[].summary': { max: 800, unit: 'characters' },
  limitations: { max: 20, unit: 'items' },
  'limitations[].detail': { max: 500, unit: 'characters' },
  notes: { max: 20, unit: 'items' },
  'notes[].detail': { max: 500, unit: 'characters' },
} as const;
/** A verdict field the worker refused for passing its limit: the field's path, its limit and the size received (never its content). */
export type VerdictFieldOverLimit = { path: string; limit: number; size: number; unit: 'characters' | 'items' };
/** Why a final message was not an Opinion: the message is not one JSON object, its JSON does not open, the schema refuses it, or a field is over its limit. */
export const verdictRefusalCodes = ['format', 'parse', 'schema', 'limit'] as const;
export type VerdictRefusalCode = (typeof verdictRefusalCodes)[number];
/** One resubmission request of an attempt: the error class of the refusal and the sha256 of the final message it refused (never that text). */
export type ReviewResubmission = { code: VerdictRefusalCode; messageSha256: string };

/**
 * The exact reviewer output contract of one role (the prompt is Control's; the parser is the reviewer worker's). Each role is
 * offered only the bases the Host accepts for it, so a Standards reviewer is never shown "requirement".
 */
export const reviewVerdictFormat = (role: ReviewerRole) => {
  const standards = role === 'standards';
  const basis = standards ? '"rule"|"heuristic"' : '"requirement"';
  const finding = standards
    ? '{"id":"S1","basis":"rule","reference":"/artifacts/instructions/v1/AGENTS.md#naming","location":{"path":"/workspace/checkout/src/a.ts","line":3},' +
      '"summary":"Name violates the documented convention."}'
    : '{"id":"S1","basis":"requirement","reference":"/artifacts/spec/v1/ticket.json#acceptance","location":{"path":"/workspace/checkout/src/a.ts","line":3},' +
      '"summary":"The requested limit is not enforced."}';
  const examined = standards
    ? '"/workspace/checkout/src/a.ts","/artifacts/instructions/v1/AGENTS.md"'
    : '"/workspace/checkout/docs/a.md","/artifacts/spec/v1/ticket.json"';
  return (
    'Your FINAL message must be ONLY the JSON verdict object (bare, or alone inside one ```json fenced block): no prose before or after, ' +
    `no second block; anything else is recorded as an invalid review. Schema: {"role":"${role}","conclusion":"clean"|"findings"|"incomplete",` +
    `"coverage":{"scope":"incremental"|"broad","justification":"...","examined":["<guest paths>"]},"findings":[{"id":"S1","basis":${basis},` +
    `"reference":"<preserved source path#section${standards ? ', or heuristic name' : ''}>","location":{"path":"<guest path>","line":1},"summary":"..."}],` +
    '"limitations":[{"code":"SOURCE_UNREADABLE"|"TRUNCATION_NOT_OVERCOME"|"CONTEXT_INSUFFICIENT"|"OTHER","detail":"..."}],' +
    '"notes":[{"detail":"..."}]}. ' +
    'Use "limitations" only for a missing or unreadable source, a read left truncated and not overcome, or insufficient context: those make the ' +
    'opinion incomplete. What you did NOT verify (you have no build, tests or scripts: the Validations belong to the Builder and the Factory) is ' +
    'not a limitation: record it under "notes", which never makes the opinion incomplete, and conclude with what your reading established. ' +
    (standards
      ? 'A Standards finding with basis "requirement" is refused, and the whole verdict with it (the Spec reviewer judges requirements). '
      : 'A Spec finding with any other basis is refused, and the whole verdict with it. ') +
    `Example (clean): {"role":"${role}","conclusion":"clean","coverage":{"scope":"broad","justification":"Read the index and every patch in full, and the changed files the judgement needed, against the preserved sources.",` +
    `"examined":[${examined}]},"findings":[],"limitations":[]} ` +
    `Example (with findings): {"role":"${role}","conclusion":"findings","coverage":{"scope":"incremental","justification":"Only the changed files and their preserved sources.",` +
    `"examined":["/workspace/checkout/src/a.ts"]},"findings":[${finding}],"limitations":[]} ` +
    'Paths are guest paths: /workspace/checkout/... or /artifacts/.... ' +
    `Field limits: ${Object.entries(reviewVerdictLimits)
      .map(([field, { max, unit }]) => `${field} at most ${max} ${unit}`)
      .join('; ')}. A field over its limit refuses the whole verdict: keep each summary to the point and cite, never quote, the source.`
  );
};

/**
 * Ticket 33: the Control storage format this release operates and the formats its explicit upgrade migrates from. Owned by Control
 * (which enforces it); declared in each release manifest so an upgrade or rollback can decide, BEFORE changing anything, whether a release
 * may operate a given storage. A release manifest without this declaration predates ticket 33 and operates format 1 only.
 */
// Jira ticket 02: format 3 (installation v3) marks every storage that may hold state of the Jira origin, so a format-2 release refuses it.
// `documents` is the document kind → version matrix of that format (Control's format table uses it as is; later Jira tickets add their kinds here).
/**
 * Jira ticket 06: order of the comments of a Jira Card as inputs: ascending `created` instant, then comment id (numeric ids by value).
 * Shared by the Jira adapter (listing after a cursor) and Control (monotone cursor).
 */
export function jiraInputOrder(a: { createdAt: string; commentId: string }, b: { createdAt: string; commentId: string }): number {
  const time = (Date.parse(a.createdAt) || 0) - (Date.parse(b.createdAt) || 0);
  if (time) return time;
  return a.commentId.length - b.commentId.length || (a.commentId < b.commentId ? -1 : a.commentId > b.commentId ? 1 : 0);
}

// Format 4 (installation v4) marks every storage that may hold Triage requests, so a release that knows no Triage refuses it.
// The Triage request document kinds are declared in `documents` below (format 4 only); a later Triage ticket adds its kinds next to them.
// Format 5 (installation v5, ADR 0011): the Slots are one record per Sandbox adapter (`factory.slots` v2) and an Execution names its adapter.
// Format 6 (installation v6, `factory.work` v2): every Work's Dependency evaluation is in the record of the neutral observation.
// Format 7 (installation v7, `factory.work` v3): a Dependency evaluation's access evidence is the adapter's neutral text, no GitHub principal.
// Format 8 (installation v8, `factory.work` v4, `factory.question` v2): no divergence waits for a Question; none is asked any more.
// Format 9 (installation v9, `factory.work` v5, `factory.question` v3, `factory.admission-refusal` v2): the comments the conversation seam
// publishes keep their publication in its states, every Jira comment moved out of `factory.jira-comment` (retired) onto its artifact, and the
// installation counts the short references.
// Format 10 (installation v10): the Retros (`factory.retro` and its index); every other document is kept as it is.
export const controlStorageCompatibility = Object.freeze({
  format: 10,
  migratesFrom: Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9]),
  migrations: Object.freeze([
    'factory-storage-1-to-2',
    'factory-storage-2-to-3',
    'factory-storage-3-to-4',
    'factory-storage-4-to-5',
    'factory-storage-5-to-6',
    'factory-storage-6-to-7',
    'factory-storage-7-to-8',
    'factory-storage-8-to-9',
    'factory-storage-9-to-10',
  ]),
  documents: Object.freeze({
    'factory.installation': 10,
    'factory.request': 1,
    'factory.ticket-index': 1,
    // Format 9: the Claim's publication in the conversation seam's states.
    'factory.work': 5,
    // One record per Sandbox adapter, keyed by the adapter's name (format 5).
    'factory.slots': 2,
    // Format 8: no divergence Question is open. Format 9: the Question's publication in the conversation seam's states.
    'factory.question': 3,
    // Pre-admission impediments by Jira Ticket (format 9 retired the Jira comment effects: each one is in its artifact).
    'factory.jira-impediment': 1,
    // Jira ticket 08: the Work's remote link on its Card (latest desired state + confirmation), independent of comments and of Work cleanup.
    'factory.jira-link': 1,
    // One document per Triage request. Format 4 only; the migration creates none.
    'factory.triage-request': 1,
    // Arrival sequence, live requests and the requests of each Ticket.
    'factory.triage-index': 1,
    'factory.triage-verdict': 1,
    // The admission refusals of Tickets without a Work, and the Notice each one owes its Ticket (format 9: in the conversation seam's states).
    'factory.admission-refusal': 2,
    // One document per Retro, and the installation-wide index of them (arrival sequence, order and the Works a Retro passed). Format 10 only.
    'factory.retro': 1,
    'factory.retro-index': 1,
  }),
});

// The per-repository environment declaration (the `.factory/` directory), its observation, pin and prepared identity.
export {
  factoryDirectoryLimits,
  factoryDirectoryPath,
  factoryDirectoryReservedName,
  factoryDockerfilePath,
  type EnvironmentBaseIdentity,
  type EnvironmentDeclaration,
  type EnvironmentDeclarationError,
  type EnvironmentDeclarationObservation,
  type EnvironmentDeclarationRead,
  type FactoryDirectoryEntry,
  type FactoryDirectoryFile,
  type FactoryDirectoryListing,
  type PinnedEnvironment,
} from './environment.js';
export { effectDescriptionLimit, effectTextWithheld, type ChannelDropOutcome, type ChannelReport, type IndeterminateEffect } from './channel-report.js';
export { lostMarkerPattern, lostMarkerPrefix, lostMarkerRef } from './loss-marker.js';
export { workIdPattern } from './work-id.js';
export { bashCommandMaxLength, bashCommandTooLong, builderToolNames, editOffered } from './builder-tools.js';
export {
  visualEvidenceCommand,
  visualEvidenceDirectory,
  visualEvidenceKinds,
  visualEvidenceLimits,
  visualEvidenceName,
  visualEvidenceRef,
} from './visual-evidence.js';
export { builderCheckout, pushCommand, type PushPolicy } from './push-command.js';
export { isWorkerRefusal, workerRefusalCodes } from './worker-refusal.js';
export {
  chooseHarness,
  defaultWorkerThinkingLevel,
  harnessConfigurationRefusal,
  harnesses,
  harnessOf,
  loginCredential,
  loginCredentialPrefix,
  opencodeGoCredentialFile,
  opencodeGoModel,
  workerThinkingLevels,
  type ConfiguredModel,
  type Harness,
  type HarnessChoice,
  type HarnessRefusal,
  type PinnedPi,
  type WorkerThinkingLevel,
} from './harness.js';
export { claudeCodeCredentialFile, claudeCodeCredentialFormats, claudeCodeCredentialOf, type ClaudeCodeCredentialType } from './claude-code-credential.js';
export { githubScratchPattern, githubScratchPrefix } from './github-scratch.js';
export { explainsRef, type ExplainedRef } from './explained-ref.js';
export { factoryCommitIdentity } from './commit-identity.js';
export type { BootUsage, BootUsageReport, EnvironmentBuildReport, EnvironmentBuilds } from './boot-usage.js';
export { bootDeleteSlackSeconds } from './boot-usage.js';
export type {
  DependencyAccess,
  DependencyObservation,
  DependencyObservationProblem,
  DependencyProblemCause,
  DependencySummary,
  ObservedDependency,
} from './dependencies.js';
export { ticketKey } from './ticket-key.js';
export { retryAfterSeconds } from './retry-after.js';
export { providerMessageLimit } from './provider-message.js';
export type { GitHubConsumption, GitHubOrigin, GitHubQuota, GitHubQuotaView, GitHubRequestCount, GitHubUsage } from './github-usage.js';
export { attributed } from './github-usage.js';

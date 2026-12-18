import https from 'node:https';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, mkdtemp, rm } from 'node:fs/promises';
import { join, isAbsolute } from 'node:path';
import { sign } from 'node:crypto';
import { z } from 'zod';
import type {
  AccessDiagnostic,
  BuilderCredentials,
  GitHubConsumption,
  GitHubOrigin,
  GitHubScope,
  RepositoryFetchCredentials,
  RevocationResult,
} from '../../contracts/index.js';
import { branchNamePattern, CredentialIssuanceError, githubScratchPrefix, lostMarkerPattern } from '../../contracts/index.js';
import {
  AccessFailure,
  grantOf,
  httpResponse,
  InvalidGitHubObservation,
  knownWriteFailure,
  answeredStatus,
  githubMessageOf,
  mutationOutcome,
  nextPage,
  permissionSchema,
  planUnavailable,
  repositorySchema,
  responseBody,
  responseDeferral,
  revocationOf,
  validPullMutation,
  version,
  type Grant,
} from './responses.js';
import { createUsageLedger } from './usage.js';
export { AccessFailure, InvalidGitHubObservation, planUnavailable };

const permissions = {
  tracker: { metadata: 'read', issues: 'write' },
  repository: { metadata: 'read', contents: 'read', pull_requests: 'write', checks: 'read', statuses: 'read', actions: 'read', administration: 'read' },
  // Reduced polling/admission purposes: read-only, narrower than the diagnostic ceilings above.
  'tracker-read': { metadata: 'read', issues: 'read' },
  'repository-read': { metadata: 'read', pull_requests: 'read' },
  // Issue timeline (GitHub-native PR association) is an issues endpoint: issues:read, no pull request or write access.
  'association-read': { metadata: 'read', issues: 'read' },
  // Native blocked_by traversal (spec §4.2): issue + dependency reads only, in executable AND dependency-only repositories.
  'dependency-read': { metadata: 'read', issues: 'read' },
  // Preflight of a repository accessible only for dependency reads: never the tracker ceiling (issues:write).
  dependency: { metadata: 'read', issues: 'read' },
  // Initial Builder grant of ticket 09 (spec §8 ceiling Contents W/PR W is NOT needed before publication, ticket 14): read the Ticket and
  // repository sources of ITS repository only. Never Workflows, never another repository.
  'builder-start': { metadata: 'read', contents: 'read', issues: 'read' },
  // Publication activation (the Builder's ceiling: Contents W, Pull requests W): the Builder pushes ITS branch and opens ITS
  // draft PR directly with Git/gh in the guest. Issued only after Control's verification and discovery; never another repository, and
  // Workflows W only when the repository declares `workflows: true` (`workflowPurposes`).
  'builder-publish': { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' },
  // Discovery of the own publication (ticket 14): remote refs of the own branch (Contents R) + pull requests (R).
  'publication-read': { metadata: 'read', contents: 'read', pull_requests: 'read', administration: 'read' },
  // Host fetch into the Factory-exclusive bare cache (spec §8: clone/fetch uses Contents R).
  'repository-fetch': { metadata: 'read', contents: 'read' },
  // Controller publication of a durable Question on its Ticket issue (spec §5.5): one POST of an issue comment, nothing else.
  'question-publish': { metadata: 'read', issues: 'write' },
  // Controller publication of a Notice on its Ticket issue: one POST of an issue comment, nothing else.
  'notice-publish': { metadata: 'read', issues: 'write' },
  // One write of a Triage publication on its Ticket issue (a label added or removed by relative operation, or the
  // `not_planned` closing), each under its own single-use grant. Never a replacement of the label set, the body or any other field.
  'triage-publish': { metadata: 'read', issues: 'write' },
  // The GitHub issue of one Retro Candidate: ONE fresh single-use grant for this repository, which creates the missing labels the issue
  // names and the issue itself, and is revoked right after. Never cached, never reused for another Candidate or another repository.
  'retro-publish': { metadata: 'read', issues: 'write' },
  // The end of a Work's cycle takes the admission label off its Ticket issue: one DELETE of that one label, nothing else.
  'admission-label-remove': { metadata: 'read', issues: 'write' },
  // Ticket 15 required-checks explanation (spec §9.2), GET only: the own PR (Pull requests R), base branch tip/protection summary and
  // comparison (Contents R), classic required status checks (Administration R), check-runs (Checks R), commit statuses (Statuses R).
  'checks-read': { metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', administration: 'read' },
  // The repository's merge methods, which GitHub reports only to a token whose grant has Contents W (a read grant gets the repository without
  // them, and every method would stay unknown): ONE GET under the narrowest write grant, never borrowed by another read.
  'merge-settings-read': { metadata: 'read', contents: 'write' },
  // Readiness conversion, a controller effect: ONE draft/ready GraphQL mutation of the own PR, a fresh grant per conversion, used for that
  // mutation only and revoked right after. Pull requests W carries the mutation; Contents W is required beside it because on a PRIVATE
  // repository the service refuses both draft/ready mutations with FORBIDDEN without it (Contents R is not enough), while a public
  // repository implies the read. Still narrower than the publishing grant: no issue, admin or list access.
  'readiness-write': { metadata: 'read', contents: 'write', pull_requests: 'write' },
  // A Stacked Work's pull request joins its Base's in a native stack: ONE POST to the stacks API (create, or add on top), or ONE PATCH of its
  // own pull request's base to the stack's top branch; nothing else.
  'stack-write': { metadata: 'read', pull_requests: 'write' },
  // Ticket 25 `reopen <work>` (spec §11.3), a controller effect: ONE reopenPullRequest GraphQL mutation of the Work's OWN pull request closed
  // without merge, fresh single-use grant revoked right after. Pull requests W only; never merge, review or any other state change.
  'pull-request-reopen': { metadata: 'read', pull_requests: 'write' },
  // The warning label of a declared gate that did not pass on the Work's OWN pull request: ONE relative label POST (put) or ONE DELETE
  // (take) per write, fresh single-use grant used for that write only and revoked right after. Pull requests W carries the label write;
  // metadata R is all else. Putting and taking a label are idempotent.
  'readiness-label': { metadata: 'read', pull_requests: 'write' },
  // Ticket 17: observation of the Work's own pull request (merge confirmation) and of its own branch tip. Read-only.
  'delivery-read': { metadata: 'read', contents: 'read', pull_requests: 'read' },
  // Ticket 23: human feedback of the own pull request (reviews, inline review comments and the PR conversation), GET only.
  'feedback-read': { metadata: 'read', pull_requests: 'read', issues: 'read' },
  // Ticket 17 (spec §8: "cleanup de branch remota própria recebe token próprio com Contents W"): ONE single-use grant per cleanup attempt,
  // never reused for tracking; the session can send only the closed DELETE of the selected own branch ref.
  'branch-cleanup': { metadata: 'read', contents: 'write', pull_requests: 'read' },
  // The base branch tip and the `.factory/` directory at that commit (Contents R), read by the controller host when a Work is created;
  // the directory is only listed and checked, never executed on the host.
  'environment-read': { metadata: 'read', contents: 'read' },
  // The tip of the Factory definition's branch and its factory.yaml, read by the controller at the start (Contents R).
  'definition-read': { metadata: 'read', contents: 'read' },
} as const;
/** The only two GraphQL documents the controller sends (ticket 16): the draft flag of one pull request, correlated by the effect identity.
 * Never review, approval, merge or any other mutation. */
export const draftMutations = {
  markPullRequestReadyForReview:
    'mutation($id: ID!, $cid: String) { markPullRequestReadyForReview(input: {pullRequestId: $id, clientMutationId: $cid}) { clientMutationId pullRequest { id number isDraft headRefOid } } }',
  convertPullRequestToDraft:
    'mutation($id: ID!, $cid: String) { convertPullRequestToDraft(input: {pullRequestId: $id, clientMutationId: $cid}) { clientMutationId pullRequest { id number isDraft headRefOid } } }',
  // Ticket 25: reopen of the Work's own pull request closed without merge (`factory reopen`), under its own single-use grant.
  reopenPullRequest:
    'mutation($id: ID!, $cid: String) { reopenPullRequest(input: {pullRequestId: $id, clientMutationId: $cid}) { clientMutationId pullRequest { id number isDraft headRefOid state } } }',
} as const;
type Purpose = keyof typeof permissions;
/**
 * The purposes whose grant also carries Workflows W when the repository declares `workflows: true`, so that a Work that changes
 * `.github/workflows/` is published like any other: the Builder's publication grant, the one the Factory's Checkpoint pushes with too.
 * Every other purpose reads or writes nothing under `.github/workflows/` and never carries it, whatever the repository declares.
 */
const workflowPurposes: ReadonlySet<Purpose> = new Set<Purpose>(['builder-publish']);
/** The permissions a grant of `purpose` asks for, and must come back with, in the repository of `scope`. */
const permissionsOf = (scope: GitHubScope, purpose: Purpose): Readonly<Record<string, 'read' | 'write'>> =>
  scope.workflows && workflowPurposes.has(purpose) ? { ...permissions[purpose], workflows: 'write' } : permissions[purpose];
/** The origin a request is counted under when no pass attributed it: the one its grant purpose serves. */
const origins: Record<Purpose, GitHubOrigin> = {
  tracker: 'diagnostics',
  repository: 'diagnostics',
  dependency: 'diagnostics',
  'tracker-read': 'polling',
  'repository-read': 'polling',
  'association-read': 'polling',
  'dependency-read': 'polling',
  'environment-read': 'polling',
  'definition-read': 'polling',
  'builder-start': 'agents',
  'builder-publish': 'agents',
  'repository-fetch': 'agents',
  'publication-read': 'publication',
  'stack-write': 'publication',
  'pull-request-reopen': 'publication',
  'checks-read': 'readiness',
  'merge-settings-read': 'readiness',
  'readiness-write': 'readiness',
  'readiness-label': 'readiness',
  'feedback-read': 'feedback',
  'delivery-read': 'delivery',
  'branch-cleanup': 'delivery',
  'admission-label-remove': 'delivery',
  'question-publish': 'questions',
  'notice-publish': 'notices',
  'triage-publish': 'triage',
  'retro-publish': 'triage',
};
/** Payloads kept for conditional requests; the oldest goes first. */
const conditionalEntries = 500;
const validEtag = (etag: string | undefined): etag is string => etag !== undefined && /^(W\/)?"[\x21\x23-\x7e]{0,200}"$/.test(etag);
type DiagnosticPurpose = 'tracker' | 'repository' | 'dependency';
export type ReadPurpose =
  | 'tracker-read'
  | 'repository-read'
  | 'association-read'
  | 'dependency-read'
  | 'publication-read'
  | 'checks-read'
  | 'merge-settings-read'
  | 'delivery-read'
  | 'feedback-read'
  | 'environment-read'
  | 'definition-read';
/** The read purposes whose grant is read-only: token-free metadata of each (principal/scope evidence; never the token).
 * `merge-settings-read` is the one read whose grant carries a write level (GitHub serves the merge methods only to Contents W), so it is
 * deliberately not listed here: a dependency/polling principal stays provably read-only. */
type ReadOnlyPurpose = Exclude<ReadPurpose, 'merge-settings-read'>;
export const readPermissions: Readonly<Record<ReadOnlyPurpose, Readonly<Record<string, 'read'>>>> = {
  'tracker-read': permissions['tracker-read'],
  'repository-read': permissions['repository-read'],
  'association-read': permissions['association-read'],
  'dependency-read': permissions['dependency-read'],
  'publication-read': permissions['publication-read'],
  'checks-read': permissions['checks-read'],
  'delivery-read': permissions['delivery-read'],
  'feedback-read': permissions['feedback-read'],
  'environment-read': permissions['environment-read'],
  'definition-read': permissions['definition-read'],
};
/** A token issuance that failed; a known rejection keeps the HTTP status and GitHub's own `message` of the answer that refused it. */
class TokenIssuanceFailure extends AccessFailure {
  constructor(
    readonly outcome: 'known-rejected' | 'unknown',
    code: string,
    waitSeconds?: number,
    answer?: { status: number; githubMessage: string | undefined },
  ) {
    super(
      code,
      waitSeconds,
      outcome === 'unknown'
        ? 'Token issuance outcome is unknown. Do not repeat POST automatically; operator must reconcile the possible live grant and expiry before a deliberate new issuance.'
        : undefined,
      answer?.status,
      answer?.githubMessage,
    );
  }
}
/**
 * The failure of a token issuance: a complete 4xx answer is a known rejection, with the code of the error, the HTTP status and GitHub's
 * `message`; anything else (no answer, an incomplete one, a success that could not be used) leaves the outcome unknown.
 */
function issuanceFailure(error: unknown, answer: { status: number; body: string } | undefined): TokenIssuanceFailure {
  if (answer === undefined || answer.status < 400 || answer.status >= 500) return new TokenIssuanceFailure('unknown', 'GITHUB_TOKEN_ISSUANCE_UNKNOWN');
  const typed = error instanceof AccessFailure ? error : undefined;
  return new TokenIssuanceFailure('known-rejected', typed?.code ?? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN', typed?.waitSeconds, {
    status: answer.status,
    githubMessage: githubMessageOf(answer.body),
  });
}
/** An access check that could not verify the capability it exists for: reported blocked/incomplete, never ok. */
export class UnverifiedGitHubAccess extends AccessFailure {
  constructor(code: string, nextStep: string) {
    super(code, undefined, nextStep);
  }
}
export interface GitHubSession {
  repositoryId: number;
  get(endpoint: string): Promise<unknown>;
  /** Complete listing of every Link page, or a failure; never a partial array. Query parameters other than paging are preserved.
   * `maxPages` (default 100): more pages than that is INCOMPLETE_GITHUB_QUERY, never a truncated result.
   * `items` (ticket 15): pages are objects `{ total_count, <items>: [...] }` (e.g. check-runs); a total_count that changes between pages or
   * differs from the collected count is INCOMPLETE_GITHUB_QUERY.
   * `perPage` (1..100, default 100): the page size asked for, smaller when 100 items of the endpoint may pass the 2 MiB a `gh` answer may have. */
  list(endpoint: string, options?: { maxPages?: number; items?: string; perPage?: number }): Promise<unknown[]>;
}
/** Read outcome for controller polling: an observation or a typed failure, never a fabricated empty result. */
export type GitHubRead<T> =
  { ok: true; observedAt: string; repositoryId: number; value: T } | { ok: false; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
/** Every operation of the access that may send a request (the consumption and the App id send none). */
type GitHubOperation = Exclude<keyof GitHubAccess, keyof GitHubConsumption | 'appId'>;
export interface GitHubAccess extends GitHubConsumption {
  diagnose(scope: GitHubScope, purpose: DiagnosticPurpose, inspect: (session: GitHubSession) => Promise<void | string[]>): Promise<AccessDiagnostic>;
  /** GET-only reads under a reduced in-memory grant reused until near expiry; honours rate-limit windows without sending requests. */
  read<T>(scope: GitHubScope, purpose: ReadPurpose, inspect: (session: GitHubSession) => Promise<T>): Promise<GitHubRead<T>>;
  /** One NEW reduced grant whose token leaves this module transiently (Builder delivery or host cache fetch). Never cached or retried;
   * an unknown issuance outcome throws GITHUB_TOKEN_ISSUANCE_UNKNOWN. The token is registered for filtering before it is returned. */
  transient(scope: GitHubScope, purpose: TransientPurpose): Promise<TransientGrant>;
  /** One self-revocation (`DELETE /installation/token` through gh, authenticated by the token itself) of a transient grant. Never retried;
   * distinguishes revoked / already-invalid / failed / unknown / impossible (no value). Never returns or logs the token. */
  revoke(token: string): Promise<RevocationResult>;
  /** The configured App identity: comments it performed carry `performed_via_github_app.id === appId` (question discovery). */
  readonly appId: number;
  /** Ticket 14: the App's bot user (`<slug>[bot]` from GET /app, its user id read with an installation token of `scope`); null when unknown. */
  appIdentity(scope: GitHubScope, purpose?: 'publication-read' | 'tracker-read'): Promise<{ login: string; id: number } | null>;
  /**
   * The Question write: one POST of an issue comment under a fresh reduced `question-publish` grant (issues:write, this repository only), or
   * `notice-publish` for a Notice. Never retried. `unknown` (transport loss, 5xx, unexpected success payload) means the comment may exist:
   * discover it before posting again.
   */
  comment(scope: GitHubScope, issueNumber: number, body: string, purpose?: 'question-publish' | 'notice-publish'): Promise<GitHubWrite>;
  /**
   * One write of a Triage publication on an issue: its comment, one label added or removed by relative operation (never the
   * whole set), or the `not_planned` closing. Same guarantees as `comment`: a fresh single-use grant, never retried, `unknown` when the
   * write may have been applied.
   */
  triageWrite(scope: GitHubScope, issueNumber: number, write: GitHubTriageWrite): Promise<GitHubWrite>;
  /**
   * A native stack of pull requests: one POST creating it from `pullRequests` (bottom to top), or adding them on top of stack `stack`. Same
   * guarantees as `comment`; `unknown` means the stack may have changed: read it before any new write.
   */
  stackWrite(
    scope: GitHubScope,
    write: { kind: 'create'; pullRequests: number[] } | { kind: 'add'; stack: number; pullRequests: number[] } | { kind: 'unstack'; stack: number },
  ): Promise<GitHubWrite>;
  /** A Stacked Work's own pull request retargeted to the branch of the stack's top before it joins: one PATCH of its base, same guarantees as `comment`. */
  pullBaseWrite(scope: GitHubScope, pullRequest: number, base: string): Promise<GitHubWrite>;
  /** The admission label taken off an issue at the end of a Work's cycle: one relative removal, same guarantees as `comment`. */
  removeAdmissionLabel(scope: GitHubScope, issueNumber: number, label: string): Promise<GitHubWrite>;
  /**
   * The issue of one Retro Candidate: ONE fresh single-use `retro-publish` grant (issues:write, this repository only) creates the labels
   * the issue names that the repository lacks, then the issue, and is revoked right after whatever the outcome. Never retried. `value`
   * is the created issue; `unknown` means it may exist: find the Candidate's marker before any new creation.
   */
  createIssue(scope: GitHubScope, issue: { title: string; body: string; labels: readonly string[] }): Promise<GitHubWrite>;
  /**
   * Ticket 16: ONE GraphQL draft/ready mutation of one pull request node of `scope` (markPullRequestReadyForReview / convertPullRequestToDraft)
   * under a fresh single-use `readiness-write` grant used for nothing else and revoked right after. Never retried. `unknown` (transport loss,
   * 5xx, unexpected payload) means the flag may have changed: read the pull request before any repetition.
   */
  setDraft(scope: GitHubScope, pullRequest: { number: number; nodeId: string }, draft: boolean, clientMutationId: string): Promise<GitHubWrite>;
  /** Ticket 25: ONE `reopenPullRequest` mutation of one pull request node of `scope` under a fresh single-use `pull-request-reopen` grant, revoked
   * right after. Never retried; `unknown` means it may be open: read the pull request before any repetition. */
  reopen(scope: GitHubScope, pullRequest: { number: number; nodeId: string }, clientMutationId: string): Promise<GitHubWrite>;
  /**
   * Put or take the declared-gate warning label on one pull request of `scope` (one relative label POST when `present`, one DELETE when not),
   * under a fresh single-use `readiness-label` grant (metadata R, pull requests W) used for that write only and revoked right after. Both directions are idempotent: taking a label that is no longer there is the desired state (GitHub's
   * 404 is applied), and putting a label that does not exist yet creates it. Never retried here; `unknown` means it may have been applied.
   */
  setGateLabel(scope: GitHubScope, pullRequest: { number: number }, label: string, present: boolean): Promise<GitHubWrite>;
  /**
   * Ticket 17: one FRESH single-use `branch-cleanup` grant for THIS repository (never cached, never the tracking token). `operate` reads with
   * GET and may send at most one closed ATOMIC conditional deletion of one branch ref (`deleteRefIfAt`, GraphQL `updateRefs` with
   * `beforeOid`); the grant is revoked right after, whatever happened. `unknown` only when that request left and its outcome is not conclusive.
   */
  cleanup<T>(scope: GitHubScope, operate: (session: GitHubCleanupSession) => Promise<T>): Promise<GitHubCleanup<T>>;
}
/**
 * Read session plus the single closed ATOMIC ref deletion of a cleanup attempt: GitHub deletes `refs/heads/<branch>` only if it still points
 * to `beforeOid` (GraphQL `updateRefs`, force false), otherwise changes nothing. A second call is refused locally (nothing sent).
 * `unavailable`: the token/schema offers no such mutation (nothing changed): the caller keeps the branch, never falls back to a plain DELETE.
 */
export interface GitHubCleanupSession extends GitHubSession {
  deleteRefIfAt(
    input:
      | { repositoryNodeId: string; branch: string; beforeOid: string }
      /** v2 ticket 12: the same closed deletion for ONE loss marker ref (`refs/factory/lost/<work>/<boot>`), never any other ref outside `refs/heads/`. */
      | { repositoryNodeId: string; lostMarker: string; beforeOid: string },
  ): Promise<{ kind: 'deleted' } | { kind: 'rejected' | 'unavailable'; code: string }>;
}
export type GitHubCleanup<T> =
  | { ok: true; observedAt: string; repositoryId: number; value: T; sent: boolean; revocation: TokenRevocation }
  | {
      ok: false;
      outcome: 'known-failure' | 'unknown';
      observedAt: string;
      code: string;
      waitSeconds?: number;
      nextStep: string;
      sent: boolean;
      revocation: TokenRevocation;
    };
/** `revocation`: outcome of the self-revocation (DELETE /installation/token) of the single-use grant after the POST attempt. */
export type TokenRevocation = RevocationResult['kind'] | 'not-issued';
const validLabel = (label: unknown) => typeof label === 'string' && /^[^\u0000-\u001f\u007f]{1,256}$/.test(label);
/** What the caller reads beside a write that was refused locally, answered with an unexpected status, or lost. */
const writeSteps = {
  comment: {
    invalid: 'Comment rejected locally; nothing was sent.',
    unexpected: 'The comment may exist; discover it by its marker before any new publication.',
    unknown: 'Publication outcome is unknown: the comment may exist. Discover it by its marker before any new publication; never repost blindly.',
  },
  change: {
    invalid: 'Write rejected locally; nothing was sent.',
    unexpected: 'The change may have been applied; read the issue again before any new write.',
    unknown: 'The outcome of the write is unknown: the change may have been applied. Read the issue again before any new write.',
  },
};
export type GitHubTriageWrite =
  { kind: 'comment'; body: string } | { kind: 'add-label'; label: string } | { kind: 'remove-label'; label: string } | { kind: 'close'; reason: 'not_planned' };
export type GitHubWrite =
  | { ok: true; observedAt: string; repositoryId: number; value: unknown; revocation: TokenRevocation }
  | {
      ok: false;
      outcome: 'known-failure' | 'unknown';
      observedAt: string;
      code: string;
      waitSeconds?: number;
      nextStep: string;
      revocation: TokenRevocation;
      /** GitHub's status when it answered the write with a failure. */
      status?: number;
      /** GitHub's own `message` of the first GraphQL error of a refused mutation (at most 512 characters, the access's secrets redacted). */
      message?: string;
    };
export type TransientPurpose = 'builder-start' | 'builder-publish' | 'repository-fetch';
export type TransientGrant = { token: string; expiresAt: string; repositoryId: number; permissions: Readonly<Record<string, 'read' | 'write'>> };

/** The `per_page` a listing asks for: the caller's size (1..100), 100 by default; any other is INVALID_ENDPOINT. */
function pageSizeOf(options?: { perPage?: number }): string {
  const size = options?.perPage ?? 100;
  if (!Number.isInteger(size) || size < 1 || size > 100) throw new AccessFailure('INVALID_ENDPOINT');
  return String(size);
}

const unknownIssuanceStep =
  'Token issuance outcome is unknown. Do not repeat POST automatically; operator must reconcile the possible live grant and expiry before a deliberate new issuance (controller restart).';

/** One `gh` invocation as the process would receive it: its arguments, environment, working directory and standard input. */
export type GhInvocation = { argv: readonly string[]; env: Readonly<Record<string, string>>; cwd: string; input?: string };
/** What the `gh` process gives back: its standard output and exit code. */
export type GhOutcome = { stdout: string; code: number };
/** Answers a `gh` invocation in place of the process (tests: no process per request). A rejection is a transport failure, like a process
 * that could not run; the 15 s and 2 MiB limits of the process are the port's own to keep. */
export type GhPort = (invocation: GhInvocation) => Promise<GhOutcome>;

/** GitHub's message of a refused mutation, when it gave one. */
const messageOf = (outcome: { message?: string }) => (outcome.message === undefined ? {} : { message: outcome.message });

/** Controller composition only. No discovery, I/O or credential access occurs on import/construction.
 * Production runs the `gh` process (`executable`, default `gh` on PATH); `gh` answers the same invocations without a process. */
export function createGitHubAccess(options: { root: string; appId: number; privateKeyFile: string; executable?: string; gh?: GhPort }): GitHubAccess {
  const secrets = new Set<string>();
  const filter = (text: string) => {
    for (const secret of secrets) text = text.split(secret).join('[REDACTED]');
    return text;
  };
  // In-memory only: reduced grants per repository/purpose, unknown-issuance latches, and rate-limit windows per installation.
  const grants = new Map<string, Grant>();
  // The App slug observed by GET /app (identity check of every issuance): the only non-repository endpoint a session may read is its bot user.
  let appSlug: string | undefined;
  const botEndpoint = (slug: string) => `/users/${encodeURIComponent(`${slug}[bot]`)}`;
  const unknownIssuance = new Set<string>();
  const rateWindows = new Map<number, number>();
  const rateLimit = (scope: GitHubScope, waitSeconds: number) => {
    const until = Date.now() + waitSeconds * 1000;
    rateWindows.set(scope.installationId, Math.max(rateWindows.get(scope.installationId) ?? 0, until));
  };
  // Every request through gh is counted under the origin of the operation that sent it (the App's own JWT requests have a limit of their
  // own and are not counted). `installationId` is the installation the operation's scope names.
  const ledger = createUsageLedger(() => Date.now());
  const attribution = new AsyncLocalStorage<{ origin: GitHubOrigin; installationId?: number }>();
  const within = <T>(scope: GitHubScope | undefined, purpose: Purpose, run: () => Promise<T>): Promise<T> =>
    attribution.run({ origin: attribution.getStore()?.origin ?? origins[purpose], ...(scope ? { installationId: scope.installationId } : {}) }, run);
  // The last payload of each GET by installation and endpoint, with its ETag: the next read sends If-None-Match, and a 304 (not counted
  // against the limit) gives the same payload back.
  type Conditional = { etag: string; result: { body: unknown; status: number; next?: string } };
  const conditional = new Map<string, Conditional>();

  function validate(scope: GitHubScope) {
    if (
      !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(scope.repository) ||
      scope.repository.split('/').some(part => part === '.' || part === '..') ||
      !Number.isSafeInteger(scope.installationId) ||
      scope.installationId <= 0 ||
      typeof scope.workflows !== 'boolean' ||
      !Number.isSafeInteger(options.appId) ||
      options.appId <= 0 ||
      !/^credentials\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(options.privateKeyFile) ||
      (options.executable !== undefined && !isAbsolute(options.executable))
    )
      throw new AccessFailure('INVALID_ACCESS_CONFIGURATION');
  }

  /** `graphql`: GraphQL has no REST API version (a selected-version header, when present, must still match) and reports its errors in a 200
   * body (gh then exits non-zero): the caller inspects that body. */
  function parseResponse(
    scope: GitHubScope,
    output: { stdout: string; failed: boolean },
    endpoint: string,
    repositoryId?: number,
    graphql = false,
  ): { body: unknown; status: number; next?: string } {
    const response = httpResponse(output.stdout);
    const deferral = responseDeferral(response, output.failed, graphql, Date.now());
    if (deferral !== undefined && repositoryId !== undefined) rateLimit(scope, deferral);
    const body = responseBody(response);
    // Register a returned grant before validation or any subsequent use.
    if (body && typeof body === 'object' && 'token' in body && typeof body.token === 'string' && body.token) secrets.add(body.token);
    const next = nextPage(response.headers.get('link'), endpoint, scope.repository, repositoryId);
    return { body, status: response.status, ...(next ? { next } : {}) };
  }

  /** `input`: JSON body of the single closed POST operation (question comment), sent on stdin; reads are GET without input. */
  async function gh(
    scope: GitHubScope,
    directory: string,
    token: string,
    endpoint: string,
    repositoryId?: number,
    input?: string,
    method?: 'DELETE' | 'PATCH',
  ): Promise<{ body: unknown; status: number; next?: string }> {
    if (!endpoint.startsWith('/') || endpoint.startsWith('//') || /[\r\n#\\]/.test(endpoint)) throw new AccessFailure('INVALID_ENDPOINT');
    const read = method === undefined && input === undefined;
    const key = `${scope.installationId}\n${endpoint}`;
    const kept = keptFor(read, key);
    const output = await ghExec(directory, token, method ?? (input === undefined ? 'GET' : 'POST'), endpoint, input, kept?.etag);
    return settle(scope, output, { endpoint, key, read, kept }, repositoryId);
  }
  /** The payload kept for a GET of this endpoint; none for any other request. */
  const keptFor = (read: boolean, key: string) => (read ? conditional.get(key) : undefined);
  /** The answer to a request: the kept payload when a conditional read was answered 304, otherwise the new one (kept for the next read). */
  function settle(
    scope: GitHubScope,
    output: { stdout: string; failed: boolean },
    request: { endpoint: string; key: string; read: boolean; kept: Conditional | undefined },
    repositoryId?: number,
  ) {
    const { endpoint, key, read, kept } = request;
    if (kept && /^HTTP\/[\d.]+ 304 /.test(output.stdout)) return unchanged(scope, output, key, kept, repositoryId);
    const result = parseResponse(scope, output, endpoint, repositoryId);
    const etag = read && result.status === 200 ? httpResponse(output.stdout).headers.get('etag') : undefined;
    if (validEtag(etag)) keep(key, { etag, result: structuredClone(result) });
    else conditional.delete(key);
    return result;
  }
  /** The payload kept for a conditional read GitHub answered 304, after the rate limit that answer reports. */
  function unchanged(scope: GitHubScope, output: { stdout: string; failed: boolean }, key: string, kept: Conditional, repositoryId?: number) {
    const deferral = responseDeferral(httpResponse(output.stdout), output.failed, false, Date.now(), true);
    if (deferral !== undefined && repositoryId !== undefined) rateLimit(scope, deferral);
    keep(key, kept);
    return structuredClone(kept.result);
  }
  /** Keeps a payload for the next conditional read of its endpoint, as the most recent one. */
  function keep(key: string, entry: Conditional) {
    conditional.delete(key);
    conditional.set(key, entry);
    for (const oldest of conditional.keys()) {
      if (conditional.size <= conditionalEntries) break;
      conditional.delete(oldest);
    }
  }

  /** One gh request, counted under the origin and installation of the operation that sends it (an answer that is not a readable HTTP
   * response, or none, is still a request). */
  async function ghExec(
    directory: string,
    token: string,
    method: 'GET' | 'DELETE' | 'POST' | 'PATCH',
    endpoint: string,
    input?: string,
    etag?: string,
  ): Promise<{ stdout: string; failed: boolean }> {
    const context = attribution.getStore();
    const record = (stdout: string | undefined) => {
      let response;
      try {
        response = stdout === undefined ? undefined : httpResponse(stdout);
      } catch {
        response = undefined;
      }
      ledger.record(context?.installationId, context?.origin ?? 'diagnostics', response);
    };
    try {
      const output = await ghSend(directory, token, method, endpoint, input, etag);
      record(output.stdout);
      return output;
    } catch (error) {
      record(undefined);
      throw error;
    }
  }

  /** gh api under one installation token in an isolated config directory; the token is in the explicit environment only, never argv.
   * `input` (POST only): JSON body on stdin. */
  function ghSend(
    directory: string,
    token: string,
    method: 'GET' | 'DELETE' | 'POST' | 'PATCH',
    endpoint: string,
    input?: string,
    etag?: string,
  ): Promise<{ stdout: string; failed: boolean }> {
    const argv = [
      'api',
      '--hostname',
      'github.com',
      '--method',
      method,
      '--include',
      '-H',
      'Accept: application/vnd.github+json',
      '-H',
      `X-GitHub-Api-Version: ${version}`,
      ...(validEtag(etag) ? ['-H', `If-None-Match: ${etag}`] : []),
      ...(input === undefined ? [] : ['--input', '-']),
      '--',
      endpoint,
    ];
    const env = {
      PATH: process.env.PATH ?? '',
      LANG: 'C',
      LC_ALL: 'C',
      GH_TOKEN: token,
      GH_HOST: 'github.com',
      GH_CONFIG_DIR: directory,
      HOME: directory,
      XDG_CONFIG_HOME: directory,
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1',
      GH_NO_EXTENSION_UPDATE_NOTIFIER: '1',
      NO_COLOR: '1',
      GH_TELEMETRY: '0', // its state would land in the scratch directory, even after it is removed
    };
    const port = options.gh;
    if (port)
      return port({ argv, env, cwd: directory, ...(input === undefined ? {} : { input }) }).then(
        ({ stdout, code }) => {
          // As with the process: a failure that printed nothing is a transport failure.
          if (code !== 0 && !stdout) throw new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE');
          return { stdout, failed: code !== 0 };
        },
        () => {
          throw new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE');
        },
      );
    return new Promise<{ stdout: string; failed: boolean }>((resolve, reject) => {
      const child = execFile(
        options.executable ?? 'gh',
        argv,
        {
          cwd: directory,
          encoding: 'utf8',
          timeout: 15000,
          maxBuffer: 2 * 1024 * 1024,
          shell: false,
          env,
        },
        (error, stdout) => {
          // GitHub answered, but more than the process may print: repeating the same read gives the same answer, never a transport wait.
          if (error && 'code' in error && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
            reject(
              new AccessFailure(
                'GITHUB_RESPONSE_TOO_LARGE',
                undefined,
                'GitHub answered, but the response passed the 2 MiB limit of a gh answer; the network is not at fault. Repeating the same read gives the same result: the read must ask for less (a smaller page).',
              ),
            );
            return;
          }
          if (error && (!stdout || !('code' in error) || typeof error.code !== 'number')) {
            reject(new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE'));
            return;
          }
          resolve({ stdout, failed: Boolean(error) });
        },
      );
      child.stdin?.on('error', () => {
        // A command that stops reading its input reports itself through its exit, which the callback above answers.
      });
      child.stdin?.end(input);
    });
  }

  /** Reads the protected key, verifies App/installation/permissions and issues one reduced grant. Throws typed failures. */
  async function issue(scope: GitHubScope, purpose: Purpose): Promise<Grant> {
    validate(scope);
    for (const path of [options.root, join(options.root, 'credentials'), join(options.root, 'run')]) {
      const info = await lstat(path);
      if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077)
        throw new AccessFailure('UNSAFE_CREDENTIAL_PATH');
    }
    // O_NOFOLLOW plus descriptor checks prevent following a replaced key symlink.
    const file = await open(join(options.root, options.privateKeyFile), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    let key: string;
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid?.() || info.mode & 0o077 || info.nlink !== 1 || info.size > 65536)
        throw new AccessFailure('UNSAFE_CREDENTIAL_FILE');
      key = await file.readFile('utf8');
      if (!key) throw new AccessFailure('INVALID_APP_KEY');
      secrets.add(key);
    } finally {
      await file.close();
    }
    const now = Math.floor(Date.now() / 1000);
    const unsigned = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ iat: now - 60, exp: now + 540, iss: String(options.appId) })).toString('base64url')}`;
    const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
    secrets.add(jwt);
    // Only this closed operation set may carry the App JWT. No caller supplies a URL.
    async function appRequest(operation: 'identity' | 'installation' | 'issue', input?: unknown): Promise<{ body: unknown; next?: string }> {
      const issuing = operation === 'issue';
      const endpoint = operation === 'identity' ? '/app' : `/app/installations/${scope.installationId}${issuing ? '/access_tokens' : ''}`;
      // The complete answer GitHub gave, kept for the failure of an issuance it refused.
      let answer: { status: number; body: string } | undefined;
      try {
        const output = await new Promise<{ stdout: string; failed: boolean }>((resolve, reject) => {
          let settled = false;
          const fail = () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE'));
            }
          };
          const payload = input === undefined ? undefined : JSON.stringify(input);
          const req = https.request(
            {
              protocol: 'https:',
              hostname: 'api.github.com',
              port: 443,
              method: issuing ? 'POST' : 'GET',
              path: endpoint,
              rejectUnauthorized: true,
              agent: false,
              maxHeaderSize: 16384,
              headers: {
                Authorization: `Bearer ${jwt}`,
                Accept: 'application/vnd.github+json',
                'X-GitHub-Api-Version': version,
                'User-Agent': 'software-factory-controller',
                ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
              },
            },
            response => {
              const chunks: Buffer[] = [];
              let size = 0;
              response.on('error', fail);
              response.on('aborted', fail);
              response.on('data', (chunk: Buffer) => {
                size += chunk.length;
                if (size > 2 * 1024 * 1024) {
                  fail();
                  req.destroy();
                  return;
                }
                chunks.push(chunk);
              });
              response.on('end', () => {
                if (settled) return;
                if (!response.complete || !response.statusCode || response.rawHeaders.length % 2) {
                  fail();
                  return;
                }
                const headers: string[] = [];
                const names = new Set<string>();
                let contentType: string | undefined;
                for (let i = 0; i < response.rawHeaders.length; i += 2) {
                  const name = response.rawHeaders[i]!.toLowerCase(),
                    value = response.rawHeaders[i + 1]!;
                  if (!/^[a-z0-9-]+$/.test(name) || /[\r\n]/.test(value) || names.has(name)) {
                    fail();
                    return;
                  }
                  names.add(name);
                  headers.push(`${name}: ${value}`);
                  if (name === 'content-type') contentType = value;
                }
                if (contentType === undefined || !/^application\/json(?:;|$)/i.test(contentType)) {
                  fail();
                  return;
                }
                answer = { status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') };
                settled = true;
                clearTimeout(timer);
                resolve({
                  stdout: `HTTP/1.1 ${response.statusCode} Response\r\n${headers.join('\r\n')}\r\n\r\n${Buffer.concat(chunks).toString('utf8')}`,
                  failed: false,
                });
              });
            },
          );
          req.on('error', fail);
          const timer = setTimeout(() => {
            fail();
            req.destroy();
          }, 15000);
          req.end(payload);
        });
        const status = Number(/^HTTP\/1\.1 (\d{3}) /.exec(output.stdout)?.[1]);
        if (status >= 200 && status < 300 && status !== (issuing ? 201 : 200)) throw new AccessFailure('GITHUB_QUERY_FAILED');
        return parseResponse(scope, output, endpoint);
      } catch (error) {
        if (issuing) throw issuanceFailure(error, answer);
        throw error instanceof AccessFailure ? error : new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE');
      }
    }
    const app = z
      .object({
        id: z.literal(options.appId),
        slug: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
          .optional(),
      })
      .safeParse((await appRequest('identity')).body);
    if (!app.success) throw new AccessFailure('APP_IDENTITY_MISMATCH');
    if (app.data.slug) appSlug = app.data.slug;
    const installation = z
      .object({
        id: z.literal(scope.installationId),
        app_id: z.literal(options.appId),
        account: z.object({ login: z.string() }),
        suspended_at: z.null(),
        permissions: permissionSchema,
      })
      .safeParse((await appRequest('installation')).body);
    const [owner, name] = scope.repository.split('/');
    if (!installation.success || installation.data.account.login.toLowerCase() !== owner!.toLowerCase())
      throw new AccessFailure('INSTALLATION_IDENTITY_MISMATCH');
    // Workflows W is checked by its own code below (WORKFLOWS_PERMISSION_MISSING), never as a missing minimum permission.
    const missing = Object.entries(permissions[purpose]).filter(([permission, level]) => {
      const installed = installation.data.permissions[permission];
      return !installed || (level === 'write' && installed !== 'write');
    });
    if (missing.length)
      throw new AccessFailure(
        'INSUFFICIENT_APP_PERMISSIONS',
        undefined,
        `Operator must provide only the missing minimum installation permissions for ${purpose}: ${missing.map(([permission, level]) => `${permission}:${level}`).join(', ')}. Do not widen Workflows or retry issuance before correction.`,
      );
    if (scope.workflows && installation.data.permissions.workflows !== 'write') throw new AccessFailure('WORKFLOWS_PERMISSION_MISSING');
    for (const permission of ['checks', 'statuses', 'actions', 'administration', 'secrets', 'environments', 'deployments']) {
      if (installation.data.permissions[permission] === 'write') throw new AccessFailure('UNSAFE_APP_PERMISSIONS');
    }
    const required = permissionsOf(scope, purpose);
    return grantOf((await appRequest('issue', { repositories: [name], permissions: required })).body, required, scope.repository, Date.now());
  }

  function session(scope: GitHubScope, directory: string, grant: Grant): GitHubSession {
    const allowed = (endpoint: string) =>
      endpoint === `/repos/${scope.repository}` ||
      endpoint.startsWith(`/repos/${scope.repository}/`) ||
      endpoint.startsWith(`/repositories/${grant.repositoryId}/`) ||
      (appSlug !== undefined && endpoint === botEndpoint(appSlug));
    return {
      repositoryId: grant.repositoryId,
      async get(endpoint) {
        if (!allowed(endpoint)) throw new AccessFailure('CREDENTIAL_SCOPE_MISMATCH');
        return (await gh(scope, directory, grant.token, endpoint, grant.repositoryId)).body;
      },
      async list(endpoint, listOptions) {
        const values: unknown[] = [];
        const seen = new Set<string>();
        const first = new URL(endpoint, 'https://api.github.com');
        if (first.searchParams.has('page') || first.searchParams.has('per_page')) throw new AccessFailure('INVALID_ENDPOINT');
        first.searchParams.set('per_page', pageSizeOf(listOptions));
        first.searchParams.set('page', '1');
        let page: string | undefined = first.pathname + first.search;
        const key = listOptions?.items;
        if (key !== undefined && !/^[a-z_]{1,64}$/.test(key)) throw new AccessFailure('INVALID_ENDPOINT');
        let total: number | undefined;
        while (page) {
          if (!allowed(page) || seen.has(page) || seen.size >= Math.min(100, listOptions?.maxPages ?? 100)) throw new AccessFailure('INCOMPLETE_GITHUB_QUERY');
          seen.add(page);
          const response = await gh(scope, directory, grant.token, page, grant.repositoryId);
          let items: unknown = response.body;
          if (key !== undefined) {
            const wrapped =
              response.body !== null && typeof response.body === 'object' && !Array.isArray(response.body)
                ? (response.body as Record<string, unknown>)
                : undefined;
            const count = wrapped?.total_count;
            if (!wrapped || typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) throw new AccessFailure('INVALID_GITHUB_PAYLOAD');
            if (total !== undefined && total !== count) throw new AccessFailure('INCOMPLETE_GITHUB_QUERY');
            total = count;
            items = wrapped[key];
          }
          if (!Array.isArray(items)) throw new AccessFailure('INVALID_GITHUB_PAYLOAD');
          values.push(...items);
          page = response.next;
        }
        if (total !== undefined && values.length !== total) throw new AccessFailure('INCOMPLETE_GITHUB_QUERY');
        return values;
      },
    };
  }

  async function verifyRepository(scope: GitHubScope, client: GitHubSession) {
    const [owner] = scope.repository.split('/');
    const repo = repositorySchema.safeParse(await client.get(`/repos/${scope.repository}`));
    if (
      !repo.success ||
      repo.data.id !== client.repositoryId ||
      repo.data.full_name.toLowerCase() !== scope.repository.toLowerCase() ||
      repo.data.owner.login.toLowerCase() !== owner!.toLowerCase()
    )
      throw new AccessFailure('REPOSITORY_IDENTITY_MISMATCH');
  }

  const failure = (error: unknown) => ({
    code: error instanceof AccessFailure ? error.code : error instanceof InvalidGitHubObservation ? 'INVALID_GITHUB_PAYLOAD' : 'GITHUB_DIAGNOSTIC_FAILED',
    ...(error instanceof AccessFailure && error.waitSeconds !== undefined ? { waitSeconds: error.waitSeconds } : {}),
    nextStep:
      error instanceof AccessFailure && error.nextStep
        ? error.nextStep
        : error instanceof AccessFailure && error.code === 'GITHUB_RATE_LIMITED'
          ? 'Wait the reported seconds before retrying this repository/purpose; no automatic retry.'
          : 'Operator must verify the named repository, App/installation, private key, explicit Workflows setting, permissions and REST compatibility; no personal fallback or repair.',
  });

  async function revokeToken(token: string): Promise<RevocationResult> {
    // No value, no request: a lost grant (e.g. after a crash) cannot be revoked and may stay valid externally until its expiry.
    if (!token)
      return {
        kind: 'impossible',
        code: 'GRANT_VALUE_UNAVAILABLE',
        nextStep:
          'The grant value is not available (never recovered from logs/sessions); it may remain valid externally until its expiresAt. Expiry is not proof of cessation.',
      };
    secrets.add(token);
    let directory: string | undefined;
    try {
      directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
      let output;
      try {
        output = await ghExec(directory, token, 'DELETE', '/installation/token');
      } catch {
        return revocationOf(NaN, true);
      }
      return revocationOf(Number(/^HTTP\/[\d.]+ (\d{3})/.exec(output.stdout)?.[1]), output.failed);
    } catch {
      return revocationOf(NaN, true);
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  /** A DELETE of a label that is already gone (GitHub's 404) is the desired state when the request says so. */
  const absentOn404 = (error: unknown, request: { absentOn404?: boolean }) =>
    request.absentOn404 === true && error instanceof AccessFailure && error.status === 404;

  /**
   * The answer to a write that failed after being attempted: GitHub's rate limit is respected and the single-use grant revoked whatever the
   * outcome; a DELETE whose label is already gone (404) is the desired state when `absentOn404`; anything else GitHub answered 4xx changed
   * nothing (known failure), while transport loss, 5xx or an unparseable success may have applied it (unknown).
   */
  async function writeFailure(input: {
    error: unknown;
    scope: GitHubScope;
    sent: boolean;
    request: { absentOn404?: boolean; what: 'comment' | 'change' };
    observedAt: string;
    sanitize: <R>(value: R) => R;
    revoke: () => Promise<void>;
    revoked: () => TokenRevocation;
    repositoryId: number;
  }): Promise<GitHubWrite> {
    if (absentOn404(input.error, input.request)) {
      await input.revoke();
      return input.sanitize({
        ok: true as const,
        observedAt: input.observedAt,
        repositoryId: input.repositoryId,
        value: null,
        revocation: input.revoked(),
      });
    }
    noteRateLimit(input.error, input.scope);
    await input.revoke();
    const typed = failure(input.error);
    // Known: refused before sending, or GitHub answered 4xx (nothing changed). Unknown: transport loss, 5xx, unparseable success.
    const known = !input.sent || knownWriteFailure(input.error);
    const steps = writeSteps[input.request.what];
    return input.sanitize({
      ok: false as const,
      outcome: known ? ('known-failure' as const) : ('unknown' as const),
      observedAt: input.observedAt,
      ...typed,
      code: typed.code === 'GITHUB_DIAGNOSTIC_FAILED' ? 'GITHUB_WRITE_FAILED' : typed.code,
      nextStep: known ? typed.nextStep : steps.unknown,
      revocation: input.revoked(),
      ...answeredStatus(input.error),
    });
  }

  /**
   * One closed write on an issue under a fresh single-use grant of the request's purpose (issues:write, or pull_requests:write for the label of the own PR; this repository only), revoked right after whatever the
   * outcome. Never retried. `unknown` (transport loss, 5xx, unexpected success status) means the write may have been applied.
   */
  async function issueWrite(
    scope: GitHubScope,
    issueNumber: number,
    valid: boolean,
    request: {
      purpose: 'question-publish' | 'notice-publish' | 'triage-publish' | 'admission-label-remove' | 'stack-write' | 'readiness-label';
      endpoint: string;
      /** JSON body, already serialized. */
      input?: string;
      method?: 'DELETE' | 'PATCH';
      /** The success status, or each one GitHub may answer. */
      status: number | readonly number[];
      invalid: string;
      what: 'comment' | 'change';
      /** A DELETE whose label is no longer there (GitHub's 404) is the desired state: the write is applied, not failed. */
      absentOn404?: boolean;
    },
  ): Promise<GitHubWrite> {
    let directory: string | undefined;
    const observedAt = new Date().toISOString();
    const sanitized = <R>(value: R): R => JSON.parse(filter(JSON.stringify(value))) as R;
    if (rateWindowOpen(scope)) return sanitized(rateWindowRefusal(scope, observedAt));
    if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0 || !valid) {
      return { ok: false, outcome: 'known-failure', observedAt, code: request.invalid, nextStep: writeSteps[request.what].invalid, revocation: 'not-issued' };
    }
    let grant: Grant;
    // Issuance failures happen BEFORE the request: the write certainly was not applied.
    try {
      grant = await issue(scope, request.purpose);
    } catch (error) {
      const typed = failure(error);
      return sanitized({
        ok: false as const,
        outcome: 'known-failure' as const,
        observedAt,
        ...typed,
        code: error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' : typed.code,
        revocation: 'not-issued' as const,
      });
    }
    let sent = false;
    let revocation: TokenRevocation = 'unknown';
    // Single-use grant: revoke it right after the write attempt, whatever its outcome (204 = revoked; anything else is reported, never claimed).
    // Same self-revocation path as the Builder grants (distinct revoked/already-invalid/failed/unknown outcomes).
    const revoke = async () => {
      revocation = (await revokeToken(grant.token)).kind;
    };
    const steps = writeSteps[request.what];
    try {
      directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
      await verifyRepository(scope, session(scope, directory, grant));
      sent = true;
      const response = await gh(scope, directory, grant.token, request.endpoint, grant.repositoryId, request.input, request.method);
      await revoke();
      if (![request.status].flat().includes(response.status))
        return sanitized({
          ok: false as const,
          outcome: 'unknown' as const,
          observedAt,
          code: 'GITHUB_WRITE_UNEXPECTED_STATUS',
          nextStep: steps.unexpected,
          revocation,
        });
      return sanitized({ ok: true as const, observedAt, repositoryId: grant.repositoryId, value: response.body, revocation });
    } catch (error) {
      return writeFailure({
        error,
        scope,
        sent,
        request,
        observedAt,
        sanitize: sanitized,
        revoke,
        revoked: () => revocation,
        repositoryId: grant.repositoryId,
      });
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  /** The single GraphQL call site of the controller's pull request mutations (tickets 16/25): draft/ready flag or reopen of ONE own pull request
   * node, fresh single-use grant per mutation, revoked right after, never retried. */
  async function pullMutation(
    scope: GitHubScope,
    pullRequest: { number: number; nodeId: string },
    field: keyof typeof draftMutations | null,
    clientMutationId: string,
  ): Promise<GitHubWrite> {
    let directory: string | undefined;
    const observedAt = new Date().toISOString();
    const sanitized = <R>(value: R): R => JSON.parse(filter(JSON.stringify(value))) as R;
    if (!validPullMutation(pullRequest, field, clientMutationId)) {
      return {
        ok: false,
        outcome: 'known-failure',
        observedAt,
        code: 'INVALID_DRAFT_CONVERSION',
        nextStep: 'Conversion rejected locally; nothing was sent.',
        revocation: 'not-issued',
      };
    }
    if (rateWindowOpen(scope)) return sanitized(rateWindowRefusal(scope, observedAt));
    let grant: Grant;
    // Issuance failures happen BEFORE the mutation: the flag certainly did not change.
    try {
      grant = await issue(scope, field === 'reopenPullRequest' ? 'pull-request-reopen' : 'readiness-write');
    } catch (error) {
      const typed = failure(error);
      return sanitized({
        ok: false as const,
        outcome: 'known-failure' as const,
        observedAt,
        ...typed,
        code: error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' : typed.code,
        revocation: 'not-issued' as const,
      });
    }
    let revocation: TokenRevocation = 'unknown';
    let revoked = false;
    // Exactly one self-revocation attempt per conversion grant, whatever the mutation outcome.
    const revoke = async () => {
      if (revoked) return;
      revoked = true;
      revocation = (await revokeToken(grant.token)).kind;
    };
    const unknownStep =
      field === 'reopenPullRequest'
        ? 'The reopen may have been applied: read the pull request (its state) before any repetition; never resend blindly.'
        : 'The conversion may have been applied: read the pull request (its draft flag) before any repetition; never resend blindly.';
    try {
      directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
      // The single-use grant serves this one mutation only (repository identity was verified at issuance), then its self-revocation.
      let output: { stdout: string; failed: boolean };
      try {
        output = await ghExec(
          directory,
          grant.token,
          'POST',
          'graphql',
          JSON.stringify({ query: draftMutations[field], variables: { id: pullRequest.nodeId, cid: clientMutationId } }),
        );
      } catch (error) {
        await revoke();
        return sanitized({ ok: false as const, outcome: 'unknown' as const, observedAt, ...failure(error), nextStep: unknownStep, revocation });
      }
      await revoke();
      let response: { body: unknown; status: number };
      try {
        response = parseResponse(scope, output, '/graphql', grant.repositoryId, true);
      } catch (error) {
        noteRateLimit(error, scope);
        const typed = failure(error);
        // GitHub answered 4xx (nothing changed) or rate-limited: known. 5xx/unparseable: unknown.
        const known = knownWriteFailure(error);
        return sanitized({
          ok: false as const,
          outcome: known ? ('known-failure' as const) : ('unknown' as const),
          observedAt,
          ...typed,
          nextStep: known ? typed.nextStep : unknownStep,
          revocation,
        });
      }
      const outcome = mutationOutcome(response.body, field, pullRequest, clientMutationId);
      if (outcome.kind === 'refused')
        return sanitized({
          ok: false as const,
          outcome: 'known-failure' as const,
          observedAt,
          code: outcome.code,
          ...messageOf(outcome),
          nextStep: 'GitHub refused the mutation: the flag did not change. Control decides whether it is repeated.',
          revocation,
        });
      if (outcome.kind === 'unexpected')
        return sanitized({
          ok: false as const,
          outcome: 'unknown' as const,
          observedAt,
          code: 'GITHUB_WRITE_UNEXPECTED_PAYLOAD',
          nextStep: unknownStep,
          revocation,
        });
      return sanitized({
        ok: true as const,
        observedAt,
        repositoryId: grant.repositoryId,
        value: { draft: outcome.draft, headSha: outcome.headSha, ...(field === 'reopenPullRequest' ? { state: 'open' } : {}) },
        revocation,
      });
    } catch (error) {
      await revoke();
      return sanitized({ ok: false as const, outcome: 'unknown' as const, observedAt, ...failure(error), nextStep: unknownStep, revocation });
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  /** Whether an issue write carries what GitHub accepts: a bounded title and body and distinct valid labels. */
  const validIssue = (issue: { title: string; body: string; labels: readonly string[] }) =>
    typeof issue.title === 'string' &&
    issue.title.trim().length > 0 &&
    issue.title.length <= 256 &&
    typeof issue.body === 'string' &&
    issue.body.trim().length > 0 &&
    issue.body.length <= 65536 &&
    Array.isArray(issue.labels) &&
    issue.labels.length <= 20 &&
    issue.labels.every(validLabel) &&
    new Set(issue.labels.map(label => label.toLowerCase())).size === issue.labels.length;

  /** The outcome of a failure while creating a Retro issue: GitHub refused or rate-limited it (known), or it may exist (unknown). */
  const issueWriteFailure = (error: unknown, revocation: TokenRevocation, observedAt: string, unknownStep: string) => {
    const typed = failure(error);
    const known = knownWriteFailure(error);
    return {
      ok: false as const,
      outcome: known ? ('known-failure' as const) : ('unknown' as const),
      observedAt,
      ...typed,
      code: typed.code === 'GITHUB_DIAGNOSTIC_FAILED' ? 'GITHUB_WRITE_FAILED' : typed.code,
      nextStep: known ? typed.nextStep : unknownStep,
      revocation,
      ...answeredStatus(error),
    };
  };

  /** Lists the labels of the repository and creates the ones the issue names that are missing, under the publication's grant. */
  async function ensureIssueLabels(scope: GitHubScope, directory: string, grant: Grant, labels: readonly string[]): Promise<void> {
    const client = session(scope, directory, grant);
    const listed = await client.list(`/repos/${scope.repository}/labels`);
    const parsed = z.array(z.object({ name: z.string().min(1).max(256) }).passthrough()).safeParse(listed);
    if (!parsed.success) throw new InvalidGitHubObservation();
    const present = new Set(parsed.data.map(label => label.name.toLowerCase()));
    for (const label of labels) {
      if (present.has(label.toLowerCase())) continue;
      try {
        await gh(scope, directory, grant.token, `/repos/${scope.repository}/labels`, grant.repositoryId, JSON.stringify({ name: label, color: 'ededed' }));
      } catch (error) {
        // Another write created the same label between the listing and this POST: GitHub answers 422 already_exists. Any other 422
        // (an invalid name, for example) is still a refusal.
        if (!(error instanceof AccessFailure && error.status === 422 && error.validationCodes?.includes('already_exists'))) throw error;
      }
      present.add(label.toLowerCase());
    }
  }

  /** Whether the installation's rate-limit window is still open: nothing may be sent. */
  function rateWindowOpen(scope: GitHubScope): boolean {
    return (rateWindows.get(scope.installationId) ?? 0) > Date.now();
  }
  /** The refusal of an operation whose installation rate-limit window is still open: nothing was sent. */
  function rateWindowRefusal(scope: GitHubScope, observedAt: string): Extract<GitHubWrite, { ok: false }> {
    const window = rateWindows.get(scope.installationId) ?? 0;
    return {
      ok: false,
      outcome: 'known-failure',
      observedAt,
      code: 'GITHUB_RATE_LIMITED',
      waitSeconds: Math.max(1, Math.ceil((window - Date.now()) / 1000)),
      nextStep: 'Rate-limit window still open; nothing was sent.',
      revocation: 'not-issued',
    };
  }
  /**
   * Whether a failure of issuing the `retro-publish` grant is a definitive refusal (GitHub's 4xx or the installation's own
   * configuration) or something that passes by itself (transport, timeout, 5xx, malformed answer). Nothing was sent before the grant
   * exists, so a transient one is safe to try again.
   */
  function definitiveGrantRefusal(error: unknown): boolean {
    if (!(error instanceof AccessFailure)) return false;
    if (error.code === 'GITHUB_RATE_LIMITED') return false;
    if (error.status !== undefined) return error.status >= 400 && error.status < 500;
    return [
      'UNSAFE_CREDENTIAL_PATH',
      'UNSAFE_CREDENTIAL_FILE',
      'INVALID_APP_KEY',
      'APP_IDENTITY_MISMATCH',
      'INSTALLATION_IDENTITY_MISMATCH',
      'INSUFFICIENT_APP_PERMISSIONS',
      'WORKFLOWS_PERMISSION_MISSING',
      'UNSAFE_APP_PERMISSIONS',
      'INVALID_CREDENTIAL_GRANT',
    ].includes(error.code);
  }
  /** The single-use `retro-publish` grant, or the failure of issuing it: a transient one is `unknown`, so the publication retries. */
  async function retroPublishGrant(scope: GitHubScope, observedAt: string): Promise<Grant | GitHubWrite> {
    try {
      return await issue(scope, 'retro-publish');
    } catch (error) {
      const typed = failure(error);
      const unknown = error instanceof TokenIssuanceFailure ? error.outcome === 'unknown' : !definitiveGrantRefusal(error);
      return {
        ok: false,
        outcome: unknown ? 'unknown' : 'known-failure',
        observedAt,
        ...typed,
        code: error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' : typed.code,
        revocation: 'not-issued',
      };
    }
  }
  /** Notes the rate-limit window a failed request reported, so the next request of the installation waits it out. */
  function noteRateLimit(error: unknown, scope: GitHubScope) {
    if (error instanceof AccessFailure && error.code === 'GITHUB_RATE_LIMITED' && error.waitSeconds !== undefined) rateLimit(scope, error.waitSeconds);
  }

  /**
   * The GitHub issue of one Retro Candidate under ONE fresh single-use `retro-publish` grant of this repository: the labels the repository
   * lacks are created first, then the issue; the grant is revoked right after whatever the outcome. Never retried.
   */
  async function createIssue(scope: GitHubScope, draft: { title: string; body: string; labels: readonly string[] }): Promise<GitHubWrite> {
    let directory: string | undefined;
    const observedAt = new Date().toISOString();
    const sanitized = <R>(value: R): R => JSON.parse(filter(JSON.stringify(value))) as R;
    if (rateWindowOpen(scope)) return sanitized(rateWindowRefusal(scope, observedAt));
    if (!validIssue(draft))
      return {
        ok: false,
        outcome: 'known-failure',
        observedAt,
        code: 'INVALID_ISSUE',
        nextStep: 'Issue rejected locally; nothing was sent.',
        revocation: 'not-issued',
      };
    const granted = await retroPublishGrant(scope, observedAt);
    if ('ok' in granted) return sanitized(granted);
    const grant = granted;
    let revocation: TokenRevocation = 'unknown';
    // Single-use grant: revoked right after whatever happened on it (204 = revoked; anything else is reported, never claimed).
    const revoke = async () => {
      revocation = (await revokeToken(grant.token)).kind;
    };
    const unknownStep = 'The issue may have been created: find the Candidate marker before any new creation; never create blindly.';
    try {
      directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
      await verifyRepository(scope, session(scope, directory, grant));
      await ensureIssueLabels(scope, directory, grant, draft.labels);
      const response = await gh(
        scope,
        directory,
        grant.token,
        `/repos/${scope.repository}/issues`,
        grant.repositoryId,
        JSON.stringify({ title: draft.title, body: draft.body, labels: draft.labels }),
      );
      await revoke();
      return response.status === 201
        ? sanitized({ ok: true as const, observedAt, repositoryId: grant.repositoryId, value: response.body, revocation })
        : sanitized({ ok: false as const, outcome: 'unknown' as const, observedAt, code: 'GITHUB_WRITE_UNEXPECTED_STATUS', nextStep: unknownStep, revocation });
    } catch (error) {
      noteRateLimit(error, scope);
      await revoke();
      return sanitized(issueWriteFailure(error, revocation, observedAt, unknownStep));
    } finally {
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }

  const access: GitHubAccess = {
    revoke: revokeToken,
    appId: options.appId,
    usage: () => ledger.usage(),
    quota: installationId => ledger.quota(installationId),
    attribute: (origin, run) => {
      const outer = attribution.getStore();
      return attribution.run({ ...outer, origin: outer?.origin ?? origin }, run);
    },
    async appIdentity(scope, purpose = 'publication-read') {
      const read = await this.read(scope, purpose, async session => {
        if (!appSlug) throw new InvalidGitHubObservation();
        const user = z
          .object({ login: z.literal(`${appSlug}[bot]`), id: z.number().int().positive().safe(), type: z.literal('Bot') })
          .safeParse(await session.get(botEndpoint(appSlug)));
        if (!user.success) throw new InvalidGitHubObservation();
        return { login: user.data.login, id: user.data.id };
      });
      return read.ok ? read.value : null;
    },
    comment(scope, issueNumber, body, purpose = 'question-publish') {
      const valid = typeof body === 'string' && Boolean(body) && body.length <= 60000;
      return issueWrite(scope, issueNumber, valid, {
        purpose,
        endpoint: `/repos/${scope.repository}/issues/${issueNumber}/comments`,
        input: JSON.stringify({ body }),
        status: 201,
        invalid: 'INVALID_COMMENT',
        what: 'comment' as const,
      });
    },
    triageWrite(scope, issueNumber, write) {
      const issue = `/repos/${scope.repository}/issues/${issueNumber}`;
      const base = { purpose: 'triage-publish' as const, status: 200, invalid: 'INVALID_TRIAGE_WRITE', what: 'change' as const };
      if (write.kind === 'comment') return this.comment(scope, issueNumber, write.body);
      if (write.kind === 'close')
        return issueWrite(scope, issueNumber, write.reason === 'not_planned', {
          ...base,
          endpoint: issue,
          input: JSON.stringify({ state: 'closed', state_reason: 'not_planned' }),
          method: 'PATCH',
        });
      const valid = validLabel(write.label);
      if (write.kind === 'add-label')
        return issueWrite(scope, issueNumber, valid, { ...base, endpoint: `${issue}/labels`, input: JSON.stringify({ labels: [write.label] }) });
      return issueWrite(scope, issueNumber, valid && write.kind === 'remove-label', {
        ...base,
        endpoint: `${issue}/labels/${encodeURIComponent(write.label)}`,
        method: 'DELETE',
      });
    },
    stackWrite(scope, write) {
      // Unstack: 204 once the stack is dissolved, 200 with the stack GitHub kept (pull requests queued for merge stay on it).
      if (write.kind === 'unstack')
        return issueWrite(scope, write.stack, true, {
          purpose: 'stack-write',
          endpoint: `/repos/${scope.repository}/stacks/${write.stack}/unstack`,
          input: '{}',
          status: [200, 204],
          invalid: 'INVALID_STACK_WRITE',
          what: 'change',
        });
      const valid = write.pullRequests.length > 0 && write.pullRequests.every(number => Number.isSafeInteger(number) && number > 0);
      const add = write.kind === 'add';
      return issueWrite(scope, add ? write.stack : write.pullRequests[0]!, valid, {
        purpose: 'stack-write',
        endpoint: `/repos/${scope.repository}/stacks${add ? `/${write.stack}/add` : ''}`,
        input: JSON.stringify({ pull_requests: write.pullRequests }),
        status: add ? 200 : 201,
        invalid: 'INVALID_STACK_WRITE',
        what: 'change',
      });
    },
    pullBaseWrite(scope, pullRequest, base) {
      return issueWrite(scope, pullRequest, typeof base === 'string' && Boolean(base) && base.length <= 255, {
        purpose: 'stack-write',
        endpoint: `/repos/${scope.repository}/pulls/${pullRequest}`,
        input: JSON.stringify({ base }),
        method: 'PATCH',
        status: 200,
        invalid: 'INVALID_PULL_BASE',
        what: 'change',
      });
    },
    removeAdmissionLabel(scope, issueNumber, label) {
      return issueWrite(scope, issueNumber, validLabel(label), {
        purpose: 'admission-label-remove',
        endpoint: `/repos/${scope.repository}/issues/${issueNumber}/labels/${encodeURIComponent(label)}`,
        method: 'DELETE',
        status: 200,
        invalid: 'INVALID_LABEL',
        what: 'change',
      });
    },
    createIssue,
    setGateLabel(scope, pullRequest, label, present) {
      const issue = `/repos/${scope.repository}/issues/${pullRequest.number}`;
      return issueWrite(scope, pullRequest.number, typeof present === 'boolean' && validLabel(label), {
        purpose: 'readiness-label',
        endpoint: present ? `${issue}/labels` : `${issue}/labels/${encodeURIComponent(label)}`,
        ...(present ? { input: JSON.stringify({ labels: [label] }) } : { method: 'DELETE' as const }),
        status: 200,
        invalid: 'INVALID_GATE_LABEL',
        what: 'change',
        absentOn404: !present,
      });
    },
    setDraft(scope, pullRequest, draft, clientMutationId) {
      return pullMutation(
        scope,
        pullRequest,
        typeof draft !== 'boolean' ? null : draft ? 'convertPullRequestToDraft' : 'markPullRequestReadyForReview',
        clientMutationId,
      );
    },
    reopen(scope, pullRequest, clientMutationId) {
      return pullMutation(scope, pullRequest, 'reopenPullRequest', clientMutationId);
    },
    async cleanup(scope, operate) {
      let directory: string | undefined;
      const observedAt = new Date().toISOString();
      const sanitized = <R>(value: R): R => JSON.parse(filter(JSON.stringify(value))) as R;
      if (rateWindowOpen(scope)) return sanitized({ ...rateWindowRefusal(scope, observedAt), sent: false });
      let grant: Grant;
      // Issuance failures happen BEFORE any request: nothing was deleted.
      try {
        grant = await issue(scope, 'branch-cleanup');
      } catch (error) {
        const typed = failure(error);
        return sanitized({
          ok: false as const,
          outcome: 'known-failure' as const,
          observedAt,
          ...typed,
          code: error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' : typed.code,
          sent: false,
          revocation: 'not-issued' as const,
        });
      }
      let sent = false;
      let answered: number | undefined;
      let revocation: TokenRevocation = 'unknown';
      const revoke = async () => {
        revocation = (await revokeToken(grant.token)).kind;
      };
      try {
        directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
        const reads = session(scope, directory, grant);
        await verifyRepository(scope, reads);
        const own = directory;
        const value = await operate({
          ...reads,
          async deleteRefIfAt(input) {
            const { repositoryNodeId, beforeOid } = input;
            // Closed operation: one ref of THIS repository (its node id as GitHub reported it), a branch name the Factory validates (or one
            // loss marker ref of the Factory's own namespace), an exact expected tip; no other mutation, ref, path or force.
            const name =
              'lostMarker' in input
                ? lostMarkerPattern.test(input.lostMarker)
                  ? input.lostMarker
                  : null
                : branchNamePattern.test(input.branch)
                  ? `refs/heads/${input.branch}`
                  : null;
            if (sent || name === null || !/^[0-9a-f]{40}$/.test(beforeOid) || !/^[A-Za-z0-9_=-]{1,128}$/.test(repositoryNodeId))
              throw new AccessFailure('CLEANUP_OPERATION_REFUSED');
            sent = true;
            const query =
              'mutation($repositoryId: ID!, $refUpdates: [RefUpdate!]!) { updateRefs(input: { repositoryId: $repositoryId, refUpdates: $refUpdates }) { clientMutationId } }';
            const output = await ghExec(
              own,
              grant.token,
              'POST',
              '/graphql',
              JSON.stringify({
                query,
                variables: { repositoryId: repositoryNodeId, refUpdates: [{ name, beforeOid, afterOid: '0'.repeat(40), force: false }] },
              }),
            );
            const match = /^HTTP\/[\d.]+ (\d{3})[^\r\n]*\r?\n[\s\S]*?\r?\n\r?\n([\s\S]*)$/.exec(output.stdout);
            if (!match) throw new AccessFailure('INVALID_GITHUB_RESPONSE');
            const status = Number(match[1]);
            // A 5xx answer leaves the outcome unknown (the caller re-reads before anything else); any other answer is conclusive.
            if (status >= 500) throw new AccessFailure('GITHUB_QUERY_FAILED');
            answered = status;
            if (status !== 200) return { kind: 'rejected', code: `GRAPHQL_HTTP_${status}` };
            let body: unknown;
            try {
              body = JSON.parse(match[2]!);
            } catch {
              throw new AccessFailure('INVALID_GITHUB_PAYLOAD');
            }
            const parsed = z
              .object({
                data: z
                  .object({ updateRefs: z.object({}).passthrough().nullable() })
                  .nullable()
                  .optional(),
                errors: z
                  .array(
                    z.object({
                      message: z.string().optional(),
                      type: z.string().optional(),
                      extensions: z.object({ code: z.string().optional() }).passthrough().optional(),
                    }),
                  )
                  .optional(),
              })
              .safeParse(body);
            if (!parsed.success) throw new AccessFailure('INVALID_GITHUB_PAYLOAD');
            const errors = parsed.data.errors ?? [];
            if (
              errors.some(
                error => error.extensions?.code === 'undefinedField' || /doesn't exist on type 'Mutation'|Field 'updateRefs'/.test(error.message ?? ''),
              )
            ) {
              return { kind: 'unavailable', code: 'ATOMIC_DELETE_UNAVAILABLE' };
            }
            if (errors.length || !parsed.data.data?.updateRefs)
              return {
                kind: 'rejected',
                code: errors[0]?.type
                  ? `GRAPHQL_${errors[0].type
                      .replace(/[^A-Z_]/gi, '')
                      .toUpperCase()
                      .slice(0, 40)}`
                  : 'GRAPHQL_REJECTED',
              };
            return { kind: 'deleted' };
          },
        });
        await revoke();
        return sanitized({ ok: true as const, observedAt, repositoryId: grant.repositoryId, value, sent, revocation });
      } catch (error) {
        noteRateLimit(error, scope);
        await revoke();
        const typed = failure(error);
        // Known: nothing sent or the atomic deletion answered conclusively. Unknown: it left and no conclusive answer came back.
        const known = !sent || answered !== undefined;
        return sanitized({
          ok: false as const,
          outcome: known ? ('known-failure' as const) : ('unknown' as const),
          observedAt,
          ...typed,
          code: typed.code === 'GITHUB_DIAGNOSTIC_FAILED' ? 'GITHUB_CLEANUP_FAILED' : typed.code,
          nextStep: known ? typed.nextStep : 'The branch deletion may have happened: re-read the ref before any new attempt; never repeated blindly.',
          sent,
          revocation,
        });
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    },
    async transient(scope, purpose) {
      try {
        const grant = await issue(scope, purpose);
        return { token: grant.token, expiresAt: grant.expiresAt, repositoryId: grant.repositoryId, permissions: permissionsOf(scope, purpose) };
      } catch (error) {
        const typed = failure(error);
        throw new CredentialIssuanceError(
          error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' : typed.code,
          error instanceof TokenIssuanceFailure && error.outcome === 'unknown' ? 'unknown' : 'known-rejected',
          filter(typed.nextStep),
          error instanceof AccessFailure ? error.status : undefined,
          error instanceof AccessFailure && error.githubMessage !== undefined ? filter(error.githubMessage) : undefined,
        );
      }
    },
    async diagnose(scope, purpose, inspect) {
      let directory: string | undefined;
      const observedAt = new Date().toISOString();
      const result = (report: Omit<AccessDiagnostic, 'observedAt' | 'repository' | 'certifiesMergeSafety' | 'source' | 'purpose'>): AccessDiagnostic =>
        JSON.parse(
          filter(JSON.stringify({ ...report, observedAt, repository: scope.repository, source: 'github-rest', purpose, certifiesMergeSafety: false })),
        );
      try {
        const grant = await issue(scope, purpose);
        directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
        const client = session(scope, directory, grant);
        await verifyRepository(scope, client);
        const limitations = await inspect(client);
        return result({
          limitations: [
            'Reads are not an atomic remote snapshot.',
            'Write operations are not exercised; authorization is checked against returned permissions.',
            ...(limitations ?? []),
          ],
          workflows: scope.workflows,
          status: 'ok',
          code: 'OPERATIONAL_ACCESS_VERIFIED',
          completeness: 'complete',
          identity: { appId: options.appId, installationId: scope.installationId, repositoryId: grant.repositoryId },
          grant: { role: 'controller', purpose, permissions: permissions[purpose], expiresAt: grant.expiresAt },
          nextStep: 'Operational reads and declared permissions only; no remote write, merge/base/CI certification or invisible-capability proof.',
        });
      } catch (error) {
        return result({ status: 'blocked', completeness: 'incomplete', ...failure(error) });
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    },
    async read(scope, purpose, inspect) {
      let directory: string | undefined;
      const observedAt = new Date().toISOString();
      const key = `${scope.installationId}\n${scope.repository.toLowerCase()}\n${purpose}`;
      const sanitized = <R>(value: R): R => JSON.parse(filter(JSON.stringify(value))) as R;
      if (unknownIssuance.has(key)) return sanitized({ ok: false as const, observedAt, code: 'GITHUB_TOKEN_ISSUANCE_UNKNOWN', nextStep: unknownIssuanceStep });
      const window = rateWindows.get(scope.installationId) ?? 0;
      if (window > Date.now())
        return sanitized({
          ok: false as const,
          observedAt,
          code: 'GITHUB_RATE_LIMITED',
          waitSeconds: Math.max(1, Math.ceil((window - Date.now()) / 1000)),
          nextStep: 'Rate-limit window reported by GitHub is still open; no request was sent. Polling resumes after it.',
        });
      try {
        let grant = grants.get(key);
        const fresh = !grant || grant.expiry - Date.now() < 300000;
        if (fresh) {
          grants.delete(key);
          try {
            grant = await issue(scope, purpose);
          } catch (error) {
            if (error instanceof TokenIssuanceFailure && error.outcome === 'unknown') unknownIssuance.add(key);
            throw error;
          }
        }
        directory = await mkdtemp(join(options.root, 'run', githubScratchPrefix));
        const client = session(scope, directory, grant!);
        if (fresh) await verifyRepository(scope, client);
        grants.set(key, grant!);
        const value = await inspect(client);
        return sanitized({ ok: true as const, observedAt, repositoryId: grant!.repositoryId, value });
      } catch (error) {
        if (error instanceof AccessFailure && error.code === 'GITHUB_ACCESS_DENIED') grants.delete(key);
        noteRateLimit(error, scope);
        const typed = failure(error);
        return sanitized({ ok: false as const, observedAt, ...typed, code: typed.code === 'GITHUB_DIAGNOSTIC_FAILED' ? 'GITHUB_READ_FAILED' : typed.code });
      } finally {
        if (directory) await rm(directory, { recursive: true, force: true });
      }
    },
  };
  // Each operation counts its requests under its installation and the origin its purpose serves, unless a pass attributed them. Typed as
  // every operation of the access: a new one does not compile until it is counted here too.
  const counted: Pick<GitHubAccess, GitHubOperation> = {
    // A self-revocation names no installation: the token alone authenticates it.
    revoke: token => within(undefined, 'builder-start', () => access.revoke(token)),
    appIdentity: (scope, purpose = 'publication-read') => within(scope, purpose, () => access.appIdentity(scope, purpose)),
    comment: (scope, issueNumber, body, purpose = 'question-publish') => within(scope, purpose, () => access.comment(scope, issueNumber, body, purpose)),
    triageWrite: (scope, issueNumber, write) => within(scope, 'triage-publish', () => access.triageWrite(scope, issueNumber, write)),
    stackWrite: (scope, write) => within(scope, 'stack-write', () => access.stackWrite(scope, write)),
    pullBaseWrite: (scope, pullRequest, base) => within(scope, 'stack-write', () => access.pullBaseWrite(scope, pullRequest, base)),
    removeAdmissionLabel: (scope, issueNumber, label) => within(scope, 'admission-label-remove', () => access.removeAdmissionLabel(scope, issueNumber, label)),
    createIssue: (scope, issue) => within(scope, 'retro-publish', () => access.createIssue(scope, issue)),
    setGateLabel: (scope, pullRequest, label, present) => within(scope, 'readiness-label', () => access.setGateLabel(scope, pullRequest, label, present)),
    setDraft: (scope, pullRequest, draft, clientMutationId) =>
      within(scope, 'readiness-write', () => access.setDraft(scope, pullRequest, draft, clientMutationId)),
    reopen: (scope, pullRequest, clientMutationId) => within(scope, 'pull-request-reopen', () => access.reopen(scope, pullRequest, clientMutationId)),
    cleanup: (scope, operate) => within(scope, 'branch-cleanup', () => access.cleanup(scope, operate)),
    transient: (scope, purpose) => within(scope, purpose, () => access.transient(scope, purpose)),
    diagnose: (scope, purpose, inspect) => within(scope, purpose, () => access.diagnose(scope, purpose, inspect)),
    read: (scope, purpose, inspect) => within(scope, purpose, () => access.read(scope, purpose, inspect)),
  };
  return { ...access, ...counted };
}

/**
 * Builder credential projection (spec §8.1): issues for the Work's OWN configured repository only, with the fixed purpose; the caller cannot
 * request permissions. Renewal is simply a NEW `issue` after the caller revalidated the activity (no `renew` method, cache or vault).
 * `revoke` makes one self-revocation attempt of that grant's value and reports its distinct outcome; it never claims cessation.
 */
export function createBuilderCredentials(options: { github: GitHubAccess; repositories: readonly GitHubScope[] }): BuilderCredentials {
  return {
    async issue(context) {
      const configured = options.repositories.find(
        scope => scope.repository.toLowerCase() === context.repository.repository.toLowerCase() && scope.installationId === context.repository.installationId,
      );
      if (!configured)
        throw new CredentialIssuanceError(
          'BUILDER_REPOSITORY_NOT_CONFIGURED',
          'known-rejected',
          'Only configured executable repositories receive a Builder grant.',
        );
      const purpose = context.purpose ?? 'builder-start';
      if (purpose !== 'builder-start' && purpose !== 'builder-publish')
        throw new CredentialIssuanceError('BUILDER_PURPOSE_INVALID', 'known-rejected', 'Only the fixed Builder purposes exist.');
      const issuedAt = new Date().toISOString();
      // The configured `workflows` flag: the publication grant carries Workflows W only when the repository declares it.
      const grant = await options.github.transient(configured, purpose);
      return {
        delivery: Object.freeze({ token: grant.token }),
        metadata: {
          role: 'builder',
          purpose,
          repository: configured.repository,
          repositoryId: grant.repositoryId,
          installationId: configured.installationId,
          permissions: grant.permissions,
          issuedAt,
          expiresAt: grant.expiresAt,
        },
      };
    },
    async revoke(grant) {
      return options.github.revoke(typeof grant.delivery?.token === 'string' ? grant.delivery.token : '');
    },
  };
}

/** Host fetch credential for the Factory-exclusive cache (Contents R) of a configured executable repository. */
export function createRepositoryFetchCredentials(options: { github: GitHubAccess; repositories: readonly GitHubScope[] }): RepositoryFetchCredentials {
  return {
    async fetch(repository) {
      const configured = options.repositories.find(
        scope => scope.repository.toLowerCase() === repository.repository.toLowerCase() && scope.installationId === repository.installationId,
      );
      if (!configured)
        throw new CredentialIssuanceError('FETCH_REPOSITORY_NOT_CONFIGURED', 'known-rejected', 'Only configured executable repositories are fetched.');
      const grant = await options.github.transient({ ...configured, workflows: false }, 'repository-fetch');
      return Object.freeze({ token: grant.token, expiresAt: grant.expiresAt });
    },
    revoke(grant) {
      return options.github.revoke(typeof grant?.token === 'string' ? grant.token : '');
    },
  };
}

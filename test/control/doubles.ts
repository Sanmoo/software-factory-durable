// Test doubles for the IssueTracker/CodeRepository contracts and the polling clock.
// They replace GitHub only; Control, Pi Durable and SQLite stay real in every flow test.
import { createHash } from 'node:crypto';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import { githubDependencyObservation } from '../../src/issue-tracker/index.js';
import type {
  DependencyReads,
  DependencySummary,
  IssueTracker,
  GitHubTicketRef as TicketRef,
  CandidateObservation,
  TicketObservation,
  GitHubTrackerScope as TrackerScope,
  DependencyNode,
  DependencyProblem,
  ClosureEvent,
  LabelEvent,
  LabelHistoryObservation,
  TrackerComment,
  TriageWrite,
  TriageWriteResult,
} from '../../src/issue-tracker/index.js';
import type {
  BaseMergeObservation,
  BaseProtection,
  BranchComparison,
  OwnPullRequestObservation,
  OwnPullRequestFacts,
  CodeRepository,
  PatchRead,
  ConversationCommentFact,
  FeedbackObservation,
  PublicationObservation,
  PullRequestCandidate,
  PullBaseChange,
  PullRequestObservation,
  ReviewCommentFact,
  ReviewFact,
  StackMove,
} from '../../src/code-repository/index.js';
import type { PollingClock, SandboxPort } from '../../src/control/types.js';
import { remainingMs } from '../runner/budget.js';
import { resolveTicketAccess, unavailableTicketAccess } from '../../src/control/durable/ticket-access.js';
import { githubTicketAccess } from '../../src/control/durable/ticket-access-github.js';
import { explainsRef, reviewContextPath, type ChannelReport, type EnvironmentDeclarationRead, type ExplainedRef } from '../../src/contracts/index.js';
import { refActivityBound } from '../../src/code-repository/index.js';
import type { GitHubConsumption, GitHubOrigin, GitHubQuota, GitHubUsage } from '../../src/contracts/index.js';

/** Ticket 44: the declaration every double repository reports by default (JDK 25 at the base tip 'b'*40). */
/** The boot duration of the Sandbox doubles: the Lambda adapter's default profile (one hour, rotated ten minutes before its end). */
export const bootDuration = { maxSeconds: 3600, rotationMarginSeconds: 600 };
/**
 * ADR 0011: the preservation gate of a Sandbox double, for tests about something else. The scripted Builder publishes nothing, so the guest
 * is reported clean at the Work branch tip of `world`, created at the base tip when absent (as if the Builder had pushed a branch without
 * new commits).
 */
export const publishedGate =
  (world: Remote): SandboxPort['preservationGate'] =>
  async ({ branch }) => {
    const refs = (world.refs ??= {});
    const tip = (refs[branch] ??= refs.main ?? world.main ?? 'b'.repeat(40));
    return { status: 'observed', head: tip, branch, modified: 0, untracked: 0, stashes: 0, remote: { state: 'present', sha: tip } };
  };
/** The Sandbox configuration of the doubles: a Lambda profile whose AWS profile cannot exist, so nothing reaches an account. */
export const lambdaConfiguration = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory-test-absent', installation: 'factory-test' };
/** The channel report of a Sandbox double: no tool channel dropped, so nothing was left unconfirmed. */
export const emptyChannelReport = async (): Promise<ChannelReport> => ({ indeterminateEffects: [], unrecoverable: null });
/** The Factory's checkpoint of a Sandbox double: the guest cannot be reached, so nothing is checkpointed and the gate's refusal stands. */
export const unreachableCheckpoint: SandboxPort['checkpoint'] = async () => ({ status: 'unavailable', code: 'CHECKPOINT_CHANNEL_UNAVAILABLE' });
/** The environment watch of a Sandbox double: the environment never ends on its own, so the watch answers `null` once it is aborted. */
export const lastingEnvironment: SandboxPort['awaitEnvironmentEnd'] = ({ signal }) =>
  new Promise(resolve => (signal.aborted ? resolve(null) : signal.addEventListener('abort', () => resolve(null), { once: true })));
/**
 * What every Sandbox double shares with the Lambda adapter, the only one (ADR 0017): its boot duration, a preservation gate, a checkpoint,
 * a channel report that records nothing and an environment that lasts.
 */
export const lambdaSandbox = (world: Remote) => ({
  bootDuration,
  preservationGate: publishedGate(world),
  checkpoint: unreachableCheckpoint,
  channelReport: emptyChannelReport,
  awaitEnvironmentEnd: lastingEnvironment,
});
export const declaredEnvironment = {
  files: [{ path: 'Dockerfile', sha256: 'd'.repeat(64), content: Buffer.from('FROM eclipse-temurin:25-jdk\n').toString('base64') }],
};
export const declaredEnvironmentSha256 = 'e'.repeat(64);

export type RemoteIssue = {
  ref: TicketRef;
  state: 'open' | 'closed';
  labels: { id: number; name: string }[];
  pullRequest?: boolean;
  reread?: Partial<TicketRef>;
  stateReason?: string | null;
  /** Native blocked_by edges, by issue number in remote.issues. */ blockedBy?: number[];
  /** What the listing summarizes of its Dependencies instead of GitHub's counts of `blockedBy` (open/total). */
  dependencySummary?: DependencySummary;
  /** GitHub's count of the issue's sub-issues (absent: none); null: the count could not be read. */
  subIssues?: number | null;
  /** The issue's label changes as its timeline reports them (`applyLabel`/`removeLabel` keep it with `labels`). */
  labelEvents?: LabelEvent[];
  /** The closings and reopenings of the issue as its timeline reports them (`closeIssue` keeps it with `state`). */
  closures?: ClosureEvent[];
  /** The issue text as `readTicketText` reports it (absent = an issue without it). */
  title?: string | null;
  body?: string | null;
  /** The text of THIS issue cannot be read (`readTicketText` answers unavailable with this), while every other read of it works. */
  textUnreadable?: Unavailable;
};
export type Unavailable = { code: string; waitSeconds?: number };
export type Remote = {
  issues: RemoteIssue[];
  pulls: Record<number, PullRequestCandidate[]>;
  /** Ticket 14: remote tips of known branches (absent key = absent ref); `unknown` = the ref read failed. */
  refs?: Record<string, string | 'unknown'>;
  /** Ticket 14: tags (`refs/tags/<name>` → sha); main is always at 'b'*40. `refsUnknown`: the repository-wide listing fails. */
  tags?: Record<string, string>;
  refsUnknown?: boolean;
  /** Ticket 14: base protection as the adapter reports it (default: pull requests required by a ruleset the App cannot bypass). */
  baseProtection?: BaseProtection;
  listFailure?: Unavailable;
  readFailure?: Unavailable;
  /** readLabelHistory answers unavailable while set. */
  labelHistoryFailure?: Unavailable;
  publicationFailure?: Unavailable;
  /** Per-Ticket incomplete association (e.g. timeline unavailable). */
  incompleteAssociation?: Record<number, Unavailable>;
  /** readTicket throws (unexpected adapter failure). */
  readThrows?: boolean;
  /** Extra refs returned by the listing, e.g. from another repository. */
  extraListed?: TicketRef[];
  hang?: Promise<void>;
  /** Problems the dependency graph read reports for a root Ticket number (e.g. a rate-limited page). */
  dependencyProblems?: Record<number, DependencyProblem[]>;
  /** readDependencyGraph throws (unexpected adapter failure). */
  graphThrows?: boolean;
  /** Issue comments by issue number (ascending ids). postComment appends App-bot comments here. */
  comments?: Record<number, (TrackerComment & { authorAssociation?: string })[]>;
  /**
   * The Claims posted on each issue, kept apart from `comments` so a test of the other comments of the Ticket never counts them (the
   * Factory never reads a Claim back; the Ticket text leaves it out).
   */
  claims?: Record<number, TrackerComment[]>;
  /**
   * GitHub's `author_association` by author login (absent = NONE), as the comment and feedback reads report it unless the fact says its own.
   * `operator-one`, the developer of these tests, is a COLLABORATOR unless this says otherwise.
   */
  associations?: Record<string, string>;
  /** Number of next readTicketComments calls that are incomplete (unavailable). */
  incompleteTicketComments?: number;
  /**
   * Consumed one per writeTriage (absent = applied and accepted): `unknown-applied`/`unknown-not-applied` answer an
   * unknown outcome; `failed` applies nothing; `retained` is accepted by the API and never applied; `anonymous` is applied with a history
   * event that names no author.
   */
  triageWrites?: (TriageWriteFault | undefined)[];
  /** Called after each writeTriage reached the remote, before its answer: what somebody else does to the Ticket between two writes. */
  afterTriageWrite?: (write: TriageWrite, issue: RemoteIssue) => void;
  /** Consumed one per postComment: unknown outcome (created or not), known failure or GitHub's rate limit (2 min window); absent = published. */
  postOutcomes?: ('unknown-created' | 'unknown-not-created' | 'failed' | 'rate-limited')[];
  /** The same, for the Incorporation reports only (consumed one per postReport). */
  reportOutcomes?: ('unknown-created' | 'unknown-not-created' | 'failed')[];
  /** The same, for the Claims only: a Claim's POST never takes an outcome meant for another comment. */
  claimOutcomes?: ('unknown-created' | 'unknown-not-created' | 'failed' | 'rate-limited' | 'transport-failed')[];
  /** Consumed one per findClaim: the read answers unavailable with this code (and GitHub's wait); absent = a complete read. */
  claimSearches?: (Unavailable | undefined)[];
  /** Consumed one per createRetroIssue: `unknown-created`/`unknown-not-created` answer an unknown outcome, `failed` a refusal, `rate-limited` a
   * wait; absent = the issue is created and reported. */
  retroIssueOutcomes?: ('unknown-created' | 'unknown-not-created' | 'failed' | 'rate-limited')[];
  /** GitHub's wait, in seconds, of a `rate-limited` retroIssueOutcome (default 60). */
  retroIssueRateWaitSeconds?: number;
  /** Consumed one per findRetroIssue: the read answers unavailable with this code; absent = a complete listing of the repository issues. */
  retroIssueSearches?: (Unavailable | undefined)[];
  /** Consumed one per listRetroIssues: the read answers unavailable with this code; absent = the issues carrying the Retro label. */
  retroIssueListings?: (Unavailable | undefined)[];
  /** Number of next findQuestion calls that are incomplete (unavailable). */
  incompleteSearches?: number;
  /** Number of next readInputs calls that are incomplete (unavailable). */
  incompleteInputs?: number;
  /** Ticket 15: readPullRequest observations by PR number (absent = unavailable GITHUB_NOT_FOUND_OR_HIDDEN). */
  pullRequests?: Record<number, PullRequestObservation>;
  /** setDraft outcomes consumed one per call (absent = applied). `unknown-*`: the caller learns nothing; whether the flag changed is
   * decided here. An applied conversion changes `pullRequests[n].pullRequest.draft` (the next readPullRequest observes it). `known-failure`:
   * a GraphQL error with `type` (FORBIDDEN); `graphql-error`: one without `type`, with GitHub's message `draftErrorMessage`. */
  drafts?: ('applied' | 'known-failure' | 'graphql-error' | 'unknown-applied' | 'unknown-not-applied')[];
  /** GitHub's message of a `graphql-error` conversion (default: GitHub's generic one). */
  draftErrorMessage?: string;
  /** setGateLabel outcomes consumed one per call (absent = applied). `unknown-*`: the caller learns nothing; whether the label
   * changed is decided here. An applied write changes `pullRequests[n].pullRequest.labels` (the next readPullRequest observes it). */
  gateLabels?: ('applied' | 'known-failure' | 'unknown-applied' | 'unknown-not-applied')[];
  /** Ticket 21: comparisons by `from...to` (absent = one synthetic commit `to` linked to operator-one; `unknown` = the read fails). */
  comparisons?: Record<string, BranchComparison | 'unknown'>;
  /** Review HIGH: push activity of each branch (appended by the publication doubles and human pushes); `activityUnknown` fails it. */
  activity?: Record<string, { before: string; after: string; type: string; actor: { login: string; id: number } | null; at: string }[]>;
  activityUnknown?: boolean;
  /** Review HIGH: commit graph (sha -> parents) for ancestry comparisons, and the files changed between two commits (`from...to`). */
  graph?: Record<string, string[]>;
  changes?: Record<string, string[]>;
  /** Commits GitHub no longer serves by their SHA (no ref holds them and they are gone): a comparison of one answers not found. */
  unserved?: string[];
  /** Visual evidence: the hidden refs `refs/factory/evidence/<work>/<head>` → commit, with the file names of each commit. */
  visualEvidence?: Record<string, { commit: string; files: string[]; entries?: { name: string; size: number; regular: boolean }[] }>;
  /** Human feedback of own PRs by number (absent = empty complete listings); `unavailable` = the read fails. */
  feedback?: Record<
    number,
    | {
        reviews?: AssociationOptional<ReviewFact>[];
        reviewComments?: AssociationOptional<ReviewCommentFact>[];
        comments?: AssociationOptional<ConversationCommentFact>[];
      }
    | 'unavailable'
  >;
  /** Ticket 21: tip of the base `main` in the refs listing (default 'b'*40); changing it models the base merely advancing. */
  main?: string;
  /** The comparison of the trunk with a merge commit does not conclude: the reach of a stack's merge to the trunk is never read. */
  trunkReachUnread?: boolean;
  /** What readEnvironmentDeclaration observes or lists (default: `declaredEnvironment` at the tip of the branch read); not tracked in `calls`. */
  environment?: EnvironmentDeclarationRead extends infer O ? (O extends unknown ? Omit<O, 'observedAt'> : never) : never;
  environmentReads?: number;
  /** What readEnvironmentDeclaration observes at a given commit, before `environment`; and the commits it was read at (null: the base tip). */
  environmentAt?: Record<string, EnvironmentDeclarationRead extends infer O ? (O extends unknown ? Omit<O, 'observedAt'> : never) : never>;
  environmentReadsAt?: (string | null)[];
  /** The stacks API per repository: absent = native stacks offered; `unsupported` = its 404; `unavailable` = a failed read. */
  stacks?: Record<string, 'unsupported' | Unavailable>;
  /** the native stacks `joinStack` built, bottom to top. */
  nativeStacks?: number[][];
  /** `joinStack` throws this code before answering (an unexpected adapter failure, not a failed request). */
  stackJoinThrows?: string;
  /** Pull requests queued for merge: the unstack of `moveStack` leaves them on their stack (refused when it would leave every one). */
  mergeQueue?: number[];
  /** The write of `moveStack` that does not conclude (unknown outcome), after the unstack applied. */
  stackMoveFault?: 'base';
  /**
   * `readOwnMerge` reads `pullRequests` (absent: the double has no delivery read); `mergedAt` per merged pull request number; `unavailable`:
   * the pull requests whose read does not conclude.
   */
  ownMerges?: { mergedAt: Record<number, string>; unavailable?: number[] };
  /** what `readBaseMerge` observes per pull request number (absent: unavailable GITHUB_NOT_FOUND_OR_HIDDEN). */
  baseMerges?: Record<number, { events: string[]; before: PatchRead; after: PatchRead }>;
};
/** A fact as a test stores it: without `authorAssociation`, the double reports the one of `associations`. */
export type AssociationOptional<T extends { authorAssociation: string }> = Omit<T, 'authorAssociation'> & { authorAssociation?: string };
let commentSequence = 80000;
/** A comment as the tracker adapter reports it. */
export function comment(
  body: string,
  author: { id: number; login: string; type: string } = { id: 1, login: 'operator', type: 'User' },
  issue = 3,
  viaApp: number | null = null,
): TrackerComment {
  const id = ++commentSequence;
  // One clock read: two reads can straddle a millisecond and make an unedited comment look edited (COMMENT_EDITED).
  const at = new Date().toISOString();
  return {
    commentId: id,
    nodeId: `IC_${id}`,
    url: `https://github.com/acme/project/issues/${issue}#issuecomment-${id}`,
    author,
    body,
    createdAt: at,
    updatedAt: at,
    viaApp,
  };
}
export const factoryAppId = 1;
export const dependencyPrincipal = {
  installationId: 2,
  repository: 'acme/project',
  repositoryId: 3,
  role: 'executable' as const,
  purpose: 'dependency-read' as const,
  permissions: { metadata: 'read' as const, issues: 'read' as const },
};
export const scope: TrackerScope & { base: string } = {
  repository: 'acme/project',
  installationId: 2,
  workflows: false,
  label: 'ready-for-agent',
  base: 'main',
};
export function ticket(number: number, overrides: Partial<TicketRef> = {}): TicketRef {
  return {
    tracker: 'github',
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7000 + number,
    nodeId: `I_node${number}`,
    number,
    url: `https://github.com/acme/project/issues/${number}`,
    ...overrides,
  };
}
/** The tip of `main` as the refs of the double report it. */
const baseTip = (remote: Remote) => (remote.refs?.main && remote.refs.main !== 'unknown' ? remote.refs.main : 'b'.repeat(40));
export function remoteIssue(number: number, overrides: Partial<RemoteIssue> = {}): RemoteIssue {
  return { ref: ticket(number), state: 'open', labels: [{ id: 55, name: 'ready-for-agent' }], ...overrides };
}
export type TriageWriteFault = 'unknown-applied' | 'unknown-not-applied' | 'failed' | 'retained' | 'anonymous';
/** The account the Factory App writes as. */
export const factoryBot = { id: 41898282, login: 'factory-app[bot]', type: 'Bot' };
let labelEventSequence = 90000;
/** Who a timeline event names: a change by the Factory App's bot is performed through the App. */
const eventAuthor = (actor: LabelEvent['actor']) => {
  const own = actor?.id === factoryBot.id;
  return { eventId: String(++labelEventSequence), at: new Date().toISOString(), actor, viaApp: own ? factoryAppId : null, ownApp: own };
};
const labelEvent = (action: LabelEvent['action'], label: string, actor: LabelEvent['actor']): LabelEvent => ({ action, label, ...eventAuthor(actor) });
/** The issue is closed (state and timeline together), by a person unless another actor is given. */
export function closeIssue(issue: RemoteIssue, actor: ClosureEvent['actor'] = { id: 77, login: 'stranger', type: 'User' }, stateReason = 'completed') {
  issue.state = 'closed';
  issue.stateReason = stateReason;
  issue.closures = [...(issue.closures ?? []), { action: 'closed', ...eventAuthor(actor) }];
}
/** A person applies a label to the issue (label set and timeline together), as any account allowed to label would. */
export function applyLabel(issue: RemoteIssue, name: string, actor: LabelEvent['actor'] = { id: 77, login: 'stranger', type: 'User' }) {
  if (!issue.labels.some(label => label.name === name)) issue.labels = [...issue.labels, { id: 500 + issue.labels.length, name }];
  issue.labelEvents = [...(issue.labelEvents ?? []), labelEvent('added', name, actor)];
}
export function removeLabel(issue: RemoteIssue, name: string, actor: LabelEvent['actor'] = { id: 77, login: 'stranger', type: 'User' }) {
  issue.labels = issue.labels.filter(label => label.name !== name);
  issue.labelEvents = [...(issue.labelEvents ?? []), labelEvent('removed', name, actor)];
}
export function foreignPull(number: number, overrides: Partial<PullRequestCandidate> = {}): PullRequestCandidate {
  return {
    pullRequestId: 9000 + number,
    nodeId: `PR_node${number}`,
    number,
    url: `https://github.com/acme/project/pull/${number}`,
    state: 'open',
    merged: false,
    headRef: `human/${number}`,
    headRepositoryId: 3,
    author: { id: 10, login: 'someone', type: 'User' },
    association: ['closing-reference'],
    headSha: 'c'.repeat(40),
    baseRef: 'main',
    draft: false,
    body: null,
    ...overrides,
  };
}

/** The calls of the tracker double but the POSTs and reads of Claims: what a test of another comment, or of the other reads, looks at. */
export const withoutClaims = <T extends { method: string; args?: unknown }>(calls: readonly T[]) =>
  calls.filter(
    call => call.method !== 'findClaim' && !(call.method === 'postComment' && (call.args as { comment: { kind: string } }).comment.kind === 'claim'),
  );

/** The reads of an admitted Ticket over a GitHub tracker double, as the Control composes them without a Jira client. */
export const githubTicketAccessOf = (tracker: Parameters<typeof githubTicketAccess>[0]) =>
  resolveTicketAccess({ github: githubTicketAccess(tracker), jira: unavailableTicketAccess });

export function githubDoubles(remote: Remote) {
  const calls: { method: string; at: number; args?: unknown }[] = [];
  let active = 0;
  let maxActive = 0;
  const observedAt = () => new Date().toISOString();
  // Logins compare case-insensitively, as on GitHub.
  const associationOf = (author: { login: string } | null) =>
    (author &&
      Object.entries({ 'operator-one': 'COLLABORATOR', ...remote.associations }).find(([login]) => login.toLowerCase() === author.login.toLowerCase())?.[1]) ||
    'NONE';
  const associated = <T extends { author: { login: string } | null; authorAssociation?: string }>(item: T) => ({
    ...item,
    authorAssociation: item.authorAssociation ?? associationOf(item.author),
  });
  const asFact = (item: TrackerComment & { authorAssociation?: string }) => ({
    ...associated(item),
    ownApp: item.viaApp === factoryAppId && item.author.type === 'Bot',
  });
  const track = async <T>(method: string, body: () => T | Promise<T>, args?: unknown): Promise<T> => {
    calls.push({ method, at: calls.length, args });
    active++;
    maxActive = Math.max(maxActive, active);
    try {
      if (remote.hang) await remote.hang;
      return await body();
    } finally {
      active--;
    }
  };
  const failure = (repository: string, value: Unavailable) => ({
    kind: 'unavailable' as const,
    source: 'github-rest' as const,
    observedAt: observedAt(),
    repository,
    completeness: 'incomplete' as const,
    code: value.code,
    ...(value.waitSeconds !== undefined ? { waitSeconds: value.waitSeconds } : {}),
    nextStep: `synthetic ${value.code}`,
  });
  // One write on the issue, applied to the remote as GitHub would (by the App's bot), unless a fault says otherwise.
  const applyTriageWrite = (ref: TicketRef, write: TriageWrite): TriageWriteResult => {
    const fault = remote.triageWrites?.shift();
    const found = remote.issues.find(i => i.ref.number === ref.number && i.ref.repository === ref.repository);
    if (!found || fault === 'failed') return { kind: 'failed', observedAt: observedAt(), code: 'GITHUB_ACCESS_DENIED', nextStep: 'synthetic' };
    const actor = fault === 'anonymous' ? null : factoryBot;
    let created: TrackerComment | undefined;
    if (fault !== 'retained' && fault !== 'unknown-not-applied') {
      if (write.kind === 'comment') {
        created = comment(write.body, factoryBot, ref.number, factoryAppId);
        (remote.comments ??= {})[ref.number] = [...(remote.comments?.[ref.number] ?? []), created];
      } else if (write.kind === 'add-label') applyLabel(found, write.label, actor);
      else if (write.kind === 'remove-label') removeLabel(found, write.label, actor);
      else closeIssue(found, actor, write.reason);
      remote.afterTriageWrite?.(write, found);
    }
    if (fault?.startsWith('unknown')) return { kind: 'unknown', observedAt: observedAt(), code: 'GITHUB_TRANSPORT_UNAVAILABLE', nextStep: 'synthetic' };
    return { kind: 'accepted', observedAt: observedAt(), ...(created ? { comment: { commentId: created.commentId, url: created.url } } : {}) };
  };
  /** Comments of the Factory's App on issue `number` led by `marker`. */
  const ownMarked = (number: number, marker: string, kept: Remote['comments'] = remote.comments) => ({
    kind: 'observed' as const,
    source: 'github-rest' as const,
    observedAt: observedAt(),
    completeness: 'complete' as const,
    candidates: (kept?.[number] ?? [])
      .filter(item => item.viaApp === factoryAppId && item.body.startsWith(`<!-- ${marker} -->\n`))
      .map(item => ({ commentId: item.commentId, url: item.url, createdAt: item.createdAt, body: item.body.slice(marker.length + 10) })),
    limitations: ['synthetic'],
  });
  /** What the feedback read lists of pull request `number` (an unreadable one lists nothing). */
  const conversationOf = (number: number) => {
    const found = remote.feedback?.[number];
    return found && found !== 'unavailable' ? found : {};
  };
  const listed = (label: string) => remote.issues.filter(i => i.state === 'open' && i.labels.some(l => l.name === label));
  // GitHub's issue_dependencies_summary: the open and total counts of the issue's blockers.
  const summaryOf = (issue: RemoteIssue): DependencySummary => {
    if (issue.dependencySummary) return issue.dependencySummary;
    const blockers = (issue.blockedBy ?? []).map(n => remote.issues.find(i => i.ref.number === n));
    return { kind: 'read', value: `${blockers.filter(b => b?.state === 'open').length}/${blockers.length}` };
  };
  const tracker: IssueTracker & DependencyReads = {
    checkAccess() {
      throw new Error('not used by admission');
    },
    listCandidates: s =>
      track('listCandidates', (): CandidateObservation =>
        remote.listFailure
          ? failure(s.repository, remote.listFailure)
          : {
              kind: 'observed',
              source: 'github-rest',
              observedAt: observedAt(),
              repository: s.repository,
              repositoryId: 3,
              label: s.label,
              completeness: 'complete',
              candidates: [...listed(s.label).map(i => i.ref), ...(remote.extraListed ?? [])],
              dependencySummaries: Object.fromEntries(listed(s.label).map(i => [i.ref.issueId, summaryOf(i)])),
              limitations: [],
            },
      ),
    readTicket: ref =>
      track('readTicket', (): TicketObservation => {
        if (remote.readThrows) throw new Error('synthetic unexpected adapter failure');
        if (remote.readFailure) return failure(ref.repository, remote.readFailure);
        const found = remote.issues.find(i => i.ref.number === ref.number && i.ref.repository === ref.repository);
        if (!found) return failure(ref.repository, { code: 'GITHUB_NOT_FOUND_OR_HIDDEN' });
        return {
          kind: 'observed',
          source: 'github-rest',
          observedAt: observedAt(),
          completeness: 'complete',
          ticket: { ...found.ref, ...found.reread },
          state: found.state,
          stateReason: found.stateReason ?? null,
          labels: found.labels,
          pullRequest: found.pullRequest ?? false,
          subIssues: found.subIssues === undefined ? 0 : found.subIssues,
        };
      }),
    // Title and body of the issue, for the Triager's first prompt.
    readTicketText: ref =>
      track(
        'readTicketText',
        () => {
          const found = remote.issues.find(i => i.ref.number === ref.number && i.ref.repository === ref.repository);
          if (remote.readFailure || !found) return failure(ref.repository, remote.readFailure ?? { code: 'GITHUB_NOT_FOUND_OR_HIDDEN' });
          if (found.textUnreadable) return failure(ref.repository, found.textUnreadable);
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            ticket: ref,
            completeness: 'complete' as const,
            title: found.title ?? null,
            body: found.body ?? null,
          };
        },
        ref.number,
      ),
    readLabelHistory: ref =>
      track(
        'readLabelHistory',
        (): LabelHistoryObservation => {
          const found = remote.issues.find(i => i.ref.number === ref.number && i.ref.repository === ref.repository);
          if (remote.labelHistoryFailure || !found) return failure(ref.repository, remote.labelHistoryFailure ?? { code: 'GITHUB_NOT_FOUND_OR_HIDDEN' });
          return {
            kind: 'observed',
            source: 'github-rest',
            observedAt: observedAt(),
            ticket: ref,
            completeness: 'complete',
            events: structuredClone(found.labelEvents ?? []),
            closures: structuredClone(found.closures ?? []),
            limitations: [],
          };
        },
        ref.number,
      ),
    // Reachable native graph over remote.issues (same repository), each node once; problems are injected per root Ticket.
    readDependencyGraph: ref =>
      track(
        'readDependencyGraph',
        () => {
          if (remote.graphThrows) throw new Error('synthetic unexpected adapter failure');
          const nodes: DependencyNode[] = [];
          const queue = [ref.number];
          const seen = new Set(queue);
          while (queue.length) {
            const found = remote.issues.find(i => i.ref.number === queue[0]);
            queue.shift();
            if (!found) continue;
            const blockers = (found.blockedBy ?? []).map(n => remote.issues.find(i => i.ref.number === n)!);
            nodes.push({
              issueId: found.ref.issueId,
              nodeId: found.ref.nodeId,
              repository: found.ref.repository,
              repositoryId: found.ref.repositoryId,
              number: found.ref.number,
              url: found.ref.url,
              state: found.state,
              stateReason: found.stateReason ?? null,
              access: 'read',
              repositoryRole: 'executable',
              blockedBy: blockers.map(b => b.ref.issueId),
            });
            for (const blocker of blockers)
              if (!seen.has(blocker.ref.number)) {
                seen.add(blocker.ref.number);
                queue.push(blocker.ref.number);
              }
          }
          const problems = remote.dependencyProblems?.[ref.number] ?? [];
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            root: ref,
            completeness: problems.length ? ('incomplete' as const) : ('complete' as const),
            principals: [dependencyPrincipal],
            problems,
            limitations: ['synthetic graph'],
            nodes,
          };
        },
        ref,
      ),
    writeTriage: (ref, write) => track('writeTriage', () => applyTriageWrite(ref, write), { number: ref.number, write }),
    // The admission label leaving the issue at the end of a cycle: the same remote and faults (`triageWrites`) as a Triage label removal.
    removeAdmissionLabel: (ref, label) =>
      track('removeAdmissionLabel', () => applyTriageWrite(ref, { kind: 'remove-label', label }), { number: ref.number, label }),
    findRetroIssue: (scope, retroLabel, candidateId) =>
      track('findRetroIssue', () => {
        const missing = remote.retroIssueSearches?.shift();
        if (missing) return failure(scope.repository, missing);
        const marker = retroCandidateMarker(candidateId);
        const issues = remote.issues
          .filter(item => item.labels.some(label => label.name.toLowerCase() === retroLabel.toLowerCase()) && (item.body ?? '').split('\n')[0] === marker)
          .map(item => ({ repository: item.ref.repository, repositoryId: item.ref.repositoryId, number: item.ref.number, url: item.ref.url }));
        return {
          kind: 'observed' as const,
          source: 'github-rest' as const,
          observedAt: observedAt(),
          completeness: 'complete' as const,
          issues,
          limitations: ['synthetic'],
        };
      }),
    listRetroIssues: (scope, retroLabel) =>
      track('listRetroIssues', () => {
        const missing = remote.retroIssueListings?.shift();
        if (missing) return failure(scope.repository, missing);
        const issues = remote.issues
          .filter(item => item.labels.some(label => label.name.toLowerCase() === retroLabel.toLowerCase()))
          .map(item => ({ ticket: item.ref, title: item.title ?? null, state: item.state, stateReason: item.stateReason ?? null, order: item.ref.number }));
        return {
          kind: 'observed' as const,
          source: 'github-rest' as const,
          observedAt: observedAt(),
          completeness: 'complete' as const,
          issues,
          limitations: ['synthetic'],
        };
      }),
    createRetroIssue: (scope, issue) =>
      track('createRetroIssue', () => {
        const outcome = remote.retroIssueOutcomes?.shift();
        if (outcome === 'failed')
          return { kind: 'failed' as const, observedAt: observedAt(), code: 'GITHUB_ACCESS_DENIED', nextStep: 'synthetic', revocation: 'revoked' as const };
        if (outcome === 'rate-limited')
          return {
            kind: 'failed' as const,
            observedAt: observedAt(),
            code: 'GITHUB_RATE_LIMITED',
            waitSeconds: remote.retroIssueRateWaitSeconds ?? 60,
            nextStep: 'synthetic',
            revocation: 'not-issued' as const,
          };
        const examined = [...remote.issues.map(item => item.ref.number), ...Object.keys(remote.pulls).map(Number)];
        const number = Math.max(0, ...examined) + 1;
        const ref = ticket(number);
        if (outcome !== 'unknown-not-created')
          remote.issues.push({
            ref,
            state: 'open',
            labels: issue.labels.map((name, index) => ({ id: 500 + index, name })),
            title: issue.title,
            body: issue.body,
          });
        if (outcome === 'unknown-created' || outcome === 'unknown-not-created')
          return {
            kind: 'unknown' as const,
            observedAt: observedAt(),
            code: 'GITHUB_TRANSPORT_UNAVAILABLE',
            nextStep: 'synthetic',
            revocation: 'revoked' as const,
          };
        return {
          kind: 'created' as const,
          observedAt: observedAt(),
          issue: { repository: scope.repository, repositoryId: ref.repositoryId, number: ref.number, url: ref.url },
          revocation: 'revoked' as const,
        };
      }),
    // Every comment of the Ticket issue with the author's association and whether the Factory App performed it.
    readTicketComments: ref =>
      track(
        'readTicketComments',
        () => {
          if (remote.incompleteTicketComments) {
            remote.incompleteTicketComments--;
            return failure(ref.repository, { code: 'GITHUB_QUERY_FAILED' });
          }
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            ticket: ref,
            completeness: 'complete' as const,
            comments: structuredClone(remote.comments?.[ref.number] ?? []).map(asFact),
            limitations: ['synthetic'],
          };
        },
        { number: ref.number },
      ),
    readInputs: (ref, cursor) =>
      track(
        'readInputs',
        () => {
          if (remote.incompleteInputs) {
            remote.incompleteInputs--;
            return failure(ref.repository, { code: 'GITHUB_QUERY_FAILED' });
          }
          const all = remote.comments?.[ref.number] ?? [];
          const after = all.filter(item => cursor === null || item.commentId > cursor);
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            ticket: ref,
            completeness: 'complete' as const,
            comments: structuredClone(after).map(asFact),
            cursor: all.length ? Math.max(cursor ?? 0, all.at(-1)!.commentId) : cursor,
            limitations: ['synthetic'],
          };
        },
        { number: ref.number, cursor },
      ),
    findQuestion: (ref, questionId) =>
      track(
        'findQuestion',
        () => {
          if (remote.incompleteSearches) {
            remote.incompleteSearches--;
            return failure(ref.repository, { code: 'GITHUB_QUERY_FAILED' });
          }
          const candidates = (remote.comments?.[ref.number] ?? [])
            .filter(item => item.viaApp === factoryAppId && item.body.startsWith(`<!-- software-factory:question:${questionId} -->\n`))
            .map(item => ({ commentId: item.commentId, url: item.url, createdAt: item.createdAt, body: item.body.slice(item.body.indexOf('\n') + 1) }));
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            completeness: 'complete' as const,
            candidates,
            limitations: ['synthetic'],
          };
        },
        { number: ref.number, questionId },
      ),
    // The controller's replies to `/factory` commands carry their own marker; so do the Notices.
    findReply: (ref, replyId) => track('findReply', () => ownMarked(ref.number, `software-factory:reply:${replyId}`), { number: ref.number, replyId }),
    findNotice: (ref, noticeId) => track('findNotice', () => ownMarked(ref.number, `software-factory:notice:${noticeId}`), { number: ref.number, noticeId }),
    findClaim: (ref, claimId) =>
      track(
        'findClaim',
        () => {
          const fault = remote.claimSearches?.shift();
          return fault ? failure(ref.repository, fault) : ownMarked(ref.number, `software-factory:claim:${claimId}`, remote.claims);
        },
        { number: ref.number, claimId },
      ),
    findNote: (ref, noteId) => track('findNote', () => ownMarked(ref.number, `software-factory:builder-note:${noteId}`), { number: ref.number, noteId }),
    postComment: (ref, posted, effect) =>
      track(
        'postComment',
        () => {
          const outcome = (posted.kind === 'claim' ? remote.claimOutcomes : remote.postOutcomes)?.shift();
          const marker =
            posted.kind === 'question'
              ? `software-factory:question:${posted.questionId}`
              : posted.kind === 'reply'
                ? `software-factory:reply:${posted.replyId}`
                : posted.kind === 'notice'
                  ? `software-factory:notice:${posted.noticeId}`
                  : posted.kind === 'note'
                    ? `software-factory:builder-note:${posted.noteId}`
                    : `software-factory:claim:${posted.claimId}`;
          const created = comment(`<!-- ${marker} -->\n${posted.body}`, { id: 41898282, login: 'factory-app[bot]', type: 'Bot' }, ref.number, factoryAppId);
          const kept = posted.kind === 'claim' ? (remote.claims ??= {}) : (remote.comments ??= {});
          if (outcome !== 'unknown-not-created' && outcome !== 'failed' && outcome !== 'rate-limited' && outcome !== 'transport-failed')
            kept[ref.number] = [...(kept[ref.number] ?? []), created];
          if (outcome === 'failed') return { kind: 'failed' as const, observedAt: observedAt(), code: 'GITHUB_ACCESS_DENIED', nextStep: 'synthetic' };
          if (outcome === 'rate-limited')
            return { kind: 'failed' as const, observedAt: observedAt(), code: 'GITHUB_RATE_LIMITED', waitSeconds: 120, nextStep: 'synthetic' };
          if (outcome === 'transport-failed')
            return { kind: 'failed' as const, observedAt: observedAt(), code: 'GITHUB_TRANSPORT_UNAVAILABLE', nextStep: 'synthetic' };
          if (outcome) return { kind: 'unknown' as const, observedAt: observedAt(), code: 'GITHUB_TRANSPORT_UNAVAILABLE', nextStep: 'synthetic' };
          return { kind: 'published' as const, observedAt: observedAt(), commentId: created.commentId, url: created.url, createdAt: created.createdAt };
        },
        { number: ref.number, comment: posted, effect },
      ),
    // An Incorporation report: on the own pull request's conversation (what the feedback read of that pull request lists), or on the Ticket.
    findReport: (target, reportId) =>
      track(
        'findReport',
        () => {
          const marker = `<!-- software-factory:report:${reportId} -->\n`;
          const listed = target.kind === 'pull-request' ? (conversationOf(target.number).comments ?? []) : (remote.comments?.[target.ticket.number] ?? []);
          return {
            kind: 'observed' as const,
            source: 'github-rest' as const,
            observedAt: observedAt(),
            completeness: 'complete' as const,
            candidates: listed
              .filter(item => item.viaApp === factoryAppId && item.body.startsWith(marker))
              .map(item => ({ commentId: item.commentId, url: item.url, createdAt: item.createdAt, body: item.body.slice(marker.length) })),
            limitations: ['synthetic'],
          };
        },
        { target, reportId },
      ),
    postReport: (target, report, effect) =>
      track(
        'postReport',
        () => {
          const outcome = remote.reportOutcomes?.shift();
          const number = target.kind === 'pull-request' ? target.number : target.ticket.number;
          const created = comment(`<!-- software-factory:report:${report.reportId} -->\n${report.body}`, factoryBot, number, factoryAppId);
          if (target.kind === 'pull-request') created.url = `https://github.com/acme/project/pull/${number}#issuecomment-${created.commentId}`;
          if (outcome !== 'unknown-not-created' && outcome !== 'failed') {
            if (target.kind === 'ticket') (remote.comments ??= {})[number] = [...(remote.comments?.[number] ?? []), created];
            else {
              const conversation = conversationOf(number);
              (remote.feedback ??= {})[number] = { ...conversation, comments: [...(conversation.comments ?? []), { ...created, authorAssociation: 'NONE' }] };
            }
          }
          if (outcome === 'failed') return { kind: 'failed' as const, observedAt: observedAt(), code: 'GITHUB_ACCESS_DENIED', nextStep: 'synthetic' };
          if (outcome) return { kind: 'unknown' as const, observedAt: observedAt(), code: 'GITHUB_TRANSPORT_UNAVAILABLE', nextStep: 'synthetic' };
          return { kind: 'published' as const, observedAt: observedAt(), commentId: created.commentId, url: created.url, createdAt: created.createdAt };
        },
        { target, report, effect },
      ),
    // The real mapping over this double's graph: the flows see the neutral observation the Control judges.
    readDependencies: async ref => githubDependencyObservation(await tracker.readDependencyGraph(ref)),
  };
  // The pull requests whose base the Factory changed.
  const retargeted = new Set<number>();
  const changeBase = (input: { pullRequest: number; base: string }): PullBaseChange => {
    if ((remote.nativeStacks ?? []).some(stack => stack.includes(input.pullRequest)))
      return {
        kind: 'known-failure',
        observedAt: observedAt(),
        code: 'GITHUB_QUERY_FAILED',
        nextStep: 'Cannot change the base branch because the pull request is part of a stack.',
      };
    const found = remote.pullRequests?.[input.pullRequest];
    retargeted.add(input.pullRequest);
    if (found?.kind === 'observed') {
      found.pullRequest = { ...found.pullRequest, baseRef: input.base };
      if (found.recheck.state === 'complete') found.recheck.value = { ...found.recheck.value, baseRef: input.base };
    }
    return { kind: 'changed', observedAt: observedAt() };
  };
  const headOf = (number: number) => {
    const found = remote.pullRequests?.[number];
    return found?.kind === 'observed' ? found.pullRequest.headSha : undefined;
  };
  const containsBase = (pullRequest: number, basePullRequest: number) => {
    const [head, base] = [headOf(pullRequest), headOf(basePullRequest)];
    return !head || !base || head === base || reachable(remote, base, head);
  };
  const repository: CodeRepository = {
    checkAccess() {
      throw new Error('not used by admission');
    },
    readStackSupport: repo =>
      track(
        'readStackSupport',
        () => {
          const stacks = remote.stacks?.[repo.repository];
          if (stacks === undefined || stacks === 'unsupported') return { kind: stacks ?? ('supported' as const), observedAt: observedAt() };
          return { kind: 'unavailable' as const, observedAt: observedAt(), code: stacks.code, nextStep: `synthetic ${stacks.code}` };
        },
        repo.repository,
      ),
    // As GitHub's stacks API: already right above the Base is joined, on another stack or under a Base off the stack it joined is refused;
    // otherwise a new native stack [Base, top], or the top added on the stack whose top is the Base (a Base below the top is refused, naming it).
    // A pull request retargeted to the Base's branch was only seen accepted once it contains the Base's head: one that does not is refused.
    joinStack: (_repo, input) => {
      if (remote.stackJoinThrows) throw new Error(remote.stackJoinThrows);
      return track(
        'joinStack',
        () => {
          const stacks = (remote.nativeStacks ??= []);
          const refused = (code: string, top?: number) => ({
            kind: 'known-failure' as const,
            observedAt: observedAt(),
            code,
            nextStep: 'synthetic',
            ...(top === undefined ? {} : { top }),
          });
          const own = stacks.findIndex(stack => stack.includes(input.pullRequest));
          if (own >= 0)
            return stacks[own]![stacks[own]!.indexOf(input.pullRequest) - 1] === input.basePullRequest
              ? { kind: 'joined' as const, observedAt: observedAt(), stack: own + 1 }
              : refused('PULL_REQUEST_IN_ANOTHER_STACK');
          const found = stacks.findIndex(stack => stack.includes(input.basePullRequest));
          if (found < 0 && input.baseOnStack) return refused('BASE_NOT_IN_STACK');
          const top = stacks[found]?.at(-1);
          if (top !== undefined && top !== input.basePullRequest) return refused('BASE_NOT_STACK_TOP', top);
          if (retargeted.has(input.pullRequest) && !containsBase(input.pullRequest, input.basePullRequest)) return refused('PULL_REQUEST_NOT_OVER_BASE');
          if (found >= 0) stacks[found]!.push(input.pullRequest);
          else stacks.push([input.basePullRequest, input.pullRequest]);
          return { kind: 'joined' as const, observedAt: observedAt(), stack: (found >= 0 ? found : stacks.length - 1) + 1 };
        },
        input,
      );
    },
    // The stack the pull request is on (its number is its position in `nativeStacks`, from 1), or none.
    readStack: (repo, pullRequest) =>
      track(
        'readStack',
        () => {
          const failed = remote.stacks?.[repo.repository];
          if (failed !== undefined && failed !== 'unsupported')
            return { kind: 'unavailable' as const, observedAt: observedAt(), code: failed.code, nextStep: `synthetic ${failed.code}` };
          const found = (remote.nativeStacks ?? []).findIndex(stack => stack.includes(pullRequest));
          const stack = found < 0 ? null : { number: found + 1, pullRequests: [...remote.nativeStacks![found]!] };
          return { kind: 'observed' as const, observedAt: observedAt(), stack };
        },
        pullRequest,
      ),
    // The observed pull request targets the new base (its recheck too); as on GitHub, never one on a native stack.
    changePullBase: (_repo, input) => track('changePullBase', () => changeBase(input), input),
    // As GitHub's stacks API: the pile's stack undone (those queued for merge stay; none leaving is refused), then its bottom pull request retargeted.
    moveStack: (_repo, input) =>
      track(
        'moveStack',
        (): StackMove => {
          const failed = (step: 'unstack' | 'base', kind: 'known-failure' | 'unknown', code: string, left?: number[]) => ({
            kind,
            observedAt: observedAt(),
            code,
            nextStep: 'synthetic',
            step,
            ...(left ? { left } : {}),
          });
          const pile = (remote.nativeStacks ??= [])[input.stack - 1];
          if (!pile) return failed('unstack', 'known-failure', 'GITHUB_NOT_FOUND_OR_HIDDEN');
          const kept = pile.filter(number => remote.mergeQueue?.includes(number));
          if (kept.length === pile.length) return failed('unstack', 'known-failure', 'STACK_LOCKED', kept);
          pile.splice(0, pile.length, ...kept);
          if (kept.length) return failed('unstack', 'known-failure', 'STACK_LOCKED', kept);
          if (remote.stackMoveFault === 'base') return failed('base', 'unknown', 'GITHUB_WRITE_FAILED');
          const changed = changeBase({ pullRequest: input.pullRequests[0]!, base: input.base });
          return changed.kind === 'changed' ? { kind: 'moved', observedAt: observedAt() } : failed('base', changed.kind, changed.code);
        },
        input,
      ),
    ...(remote.ownMerges ? { readOwnMerge: (pr: { number: number }) => track('readOwnMerge', () => ownMerge(remote, pr.number), pr) } : {}),
    // `from...to` over the synthetic graph: `identical`, `ahead` (from is an ancestor of to) or `diverged`; `comparisons` overrides it.
    compareCommits: (_repo, from, to) =>
      track(
        'compareCommits',
        (): BranchComparison => {
          const configured = remote.comparisons?.[`${from}...${to}`];
          if (configured === 'unknown') return { state: 'unknown', code: 'GITHUB_QUERY_FAILED' };
          if (configured) return structuredClone(configured);
          const status = from === to ? 'identical' : reachable(remote, from, to) ? 'ahead' : 'diverged';
          return {
            state: 'complete',
            from,
            to,
            status,
            aheadBy: status === 'identical' ? 0 : 1,
            behindBy: status === 'diverged' ? 1 : 0,
            commits: [],
            files: [],
            truncated: false,
          };
        },
        { from, to },
      ),
    readBaseMerge: (_repo, query) =>
      track(
        'readBaseMerge',
        (): BaseMergeObservation => {
          const found = remote.baseMerges?.[query.number];
          return found
            ? { kind: 'observed', observedAt: observedAt(), ...structuredClone(found) }
            : { kind: 'unavailable', observedAt: observedAt(), code: 'GITHUB_NOT_FOUND_OR_HIDDEN', nextStep: 'synthetic' };
        },
        query,
      ),
    readEnvironmentDeclaration: async input => {
      remote.environmentReads = (remote.environmentReads ?? 0) + 1;
      (remote.environmentReadsAt ??= []).push(input.commit ?? null);
      const at = input.commit ? remote.environmentAt?.[input.commit] : undefined;
      const read = at ??
        remote.environment ?? { kind: 'declared', commit: remote.main ?? baseTip(remote), sha256: declaredEnvironmentSha256, declaration: declaredEnvironment };
      // A read at a commit observes that commit; a read without one, the tip of the branch it names when that is not the trunk.
      const branchTip = input.base === 'main' ? undefined : remote.refs?.[input.base];
      const observed = input.commit ?? (branchTip && branchTip !== 'unknown' ? branchTip : undefined);
      return { observedAt: observedAt(), ...read, ...(observed && 'commit' in read ? { commit: observed } : {}) } as EnvironmentDeclarationRead;
    },
    findPublication: correlation =>
      track(
        'findPublication',
        (): PublicationObservation =>
          remote.publicationFailure
            ? failure(correlation.repo.repository, remote.publicationFailure)
            : {
                kind: 'observed',
                source: 'github-rest',
                observedAt: observedAt(),
                repository: correlation.repo.repository,
                repositoryId: 3,
                limitations: ['synthetic'],
                issues: Object.fromEntries(
                  correlation.issueNumbers.map(n => [
                    String(n),
                    remote.incompleteAssociation?.[n]
                      ? { completeness: 'incomplete' as const, code: remote.incompleteAssociation[n].code, nextStep: 'synthetic' }
                      : { completeness: 'complete' as const, candidates: [...(remote.pulls[n] ?? [])] },
                  ]),
                ),
                // Jira ticket 08: a branch-only correlation reports every pull request of each known branch in this repository (any issue key).
                ...(correlation.issueNumbers.length
                  ? {}
                  : {
                      branchCandidates: Object.fromEntries(
                        correlation.knownBranches.map(branch => [
                          branch,
                          [
                            ...new Map(
                              Object.values(remote.pulls)
                                .flat()
                                .filter(pull => pull.headRef === branch && pull.headRepositoryId === 3)
                                .map(pull => [pull.pullRequestId, structuredClone(pull)]),
                            ).values(),
                          ],
                        ]),
                      ),
                    }),
                branches: Object.fromEntries(
                  correlation.knownBranches.map(branch => {
                    // The base branch is always there, as in the repository-wide listing.
                    const tip = remote.refs?.[branch] ?? (branch === 'main' ? (remote.main ?? 'b'.repeat(40)) : undefined);
                    return [
                      branch,
                      tip === 'unknown'
                        ? { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED', nextStep: 'synthetic' }
                        : tip
                          ? { state: 'present' as const, sha: tip }
                          : { state: 'absent' as const },
                    ];
                  }),
                ),
                ...(correlation.refs
                  ? {
                      refs: remote.refsUnknown
                        ? { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' }
                        : {
                            state: 'complete' as const,
                            refs: {
                              'refs/heads/main': remote.main ?? 'b'.repeat(40),
                              ...Object.fromEntries(
                                Object.entries(remote.refs ?? {})
                                  .filter(([, sha]) => sha !== 'unknown')
                                  .map(([name, sha]) => [`refs/heads/${name}`, sha]),
                              ),
                              ...Object.fromEntries(Object.entries(remote.tags ?? {}).map(([name, sha]) => [`refs/tags/${name}`, sha])),
                            },
                          },
                    }
                  : {}),
                ...(correlation.base !== undefined
                  ? { baseProtection: structuredClone(remote.baseProtection ?? { state: 'pull-request-required' as const, sources: ['ruleset:1'] }) }
                  : {}),
                ...comparisonOf(remote, correlation.compareFrom, correlation.knownBranches[0]),
                ...preservationOf(remote, correlation.preserve, correlation.knownBranches[0], correlation.activity),
                ...changedActivityOf(remote, correlation),
              },
        correlation,
      ),
    readPullRequest: query =>
      track(
        'readPullRequest',
        (): PullRequestObservation => {
          const found = remote.pullRequests?.[query.number];
          if (
            found?.kind === 'observed' &&
            query.unless &&
            found.pullRequest.state === 'open' &&
            found.pullRequest.headSha === query.unless.headSha &&
            found.pullRequest.baseRef === query.unless.baseRef &&
            (query.unless.draft === undefined || found.pullRequest.draft === query.unless.draft)
          )
            return {
              kind: 'unchanged',
              source: 'github-rest',
              observedAt: observedAt(),
              repository: query.repo.repository,
              headSha: found.pullRequest.headSha,
              baseRef: found.pullRequest.baseRef,
            };
          return found
            ? structuredClone(found)
            : {
                kind: 'unavailable',
                source: 'github-rest',
                observedAt: observedAt(),
                repository: query.repo.repository,
                code: 'GITHUB_NOT_FOUND_OR_HIDDEN',
                nextStep: 'synthetic',
              };
        },
        query,
      ),
    readVisualEvidence: selection =>
      track(
        'readVisualEvidence',
        () => {
          const ref = `refs/factory/evidence/${selection.workId}/${selection.head}`;
          const found = remote.visualEvidence?.[ref];
          // Each named file is a small regular blob; a test that needs other entries names them by `entries`.
          const files = found?.entries ?? found?.files.map(name => ({ name, size: 1000, regular: true }));
          return found ? { state: 'present' as const, ref, commit: found.commit, files: files! } : { state: 'absent' as const, ref };
        },
        selection,
      ),
    readFeedback: query =>
      track(
        'readFeedback',
        (): FeedbackObservation => {
          const found = remote.feedback?.[query.number];
          if (found === 'unavailable')
            return {
              kind: 'unavailable',
              source: 'github-rest',
              observedAt: observedAt(),
              repository: query.repo.repository,
              code: 'GITHUB_QUERY_FAILED',
              nextStep: 'synthetic',
            };
          return {
            kind: 'observed',
            source: 'github-rest',
            observedAt: observedAt(),
            repository: query.repo.repository,
            number: query.number,
            reviews: structuredClone(found?.reviews ?? []).map(associated),
            reviewComments: structuredClone(found?.reviewComments ?? []).map(associated),
            comments: structuredClone(found?.comments ?? []).map(associated),
            limitations: ['synthetic'],
          };
        },
        query,
      ),
    setGateLabel: (pr, label, present) =>
      track(
        'setGateLabel',
        () => {
          const outcome = remote.gateLabels?.shift() ?? 'applied';
          const found = remote.pullRequests?.[pr.number];
          if ((outcome === 'applied' || outcome === 'unknown-applied') && found?.kind === 'observed') {
            if (present) {
              if (!found.pullRequest.labels.includes(label)) found.pullRequest.labels.push(label);
            } else found.pullRequest.labels = found.pullRequest.labels.filter(item => item !== label);
          }
          if (outcome === 'applied') return { kind: 'applied' as const, observedAt: observedAt(), present, revocation: 'revoked' };
          return {
            kind: outcome === 'known-failure' ? ('known-failure' as const) : ('unknown' as const),
            observedAt: observedAt(),
            code: outcome === 'known-failure' ? 'GITHUB_ACCESS_DENIED' : 'GITHUB_TRANSPORT_UNAVAILABLE',
            nextStep: 'synthetic',
            revocation: 'revoked',
          };
        },
        { pr, label, present },
      ),
    setDraft: (pr, draft, effect) =>
      track(
        'setDraft',
        () => {
          const outcome = remote.drafts?.shift() ?? 'applied';
          const found = remote.pullRequests?.[pr.number];
          if ((outcome === 'applied' || outcome === 'unknown-applied') && found?.kind === 'observed' && found.pullRequest.nodeId === pr.nodeId)
            found.pullRequest.draft = draft;
          if (outcome === 'applied')
            return {
              kind: 'applied' as const,
              observedAt: observedAt(),
              draft,
              headSha: found?.kind === 'observed' ? found.pullRequest.headSha : 'c'.repeat(40),
              revocation: 'revoked',
            };
          if (outcome === 'graphql-error')
            return {
              kind: 'known-failure' as const,
              observedAt: observedAt(),
              code: 'GITHUB_GRAPHQL_ERROR',
              nextStep: 'synthetic',
              revocation: 'revoked',
              message: remote.draftErrorMessage ?? 'Something went wrong while executing your query. Please try again.',
            };
          return {
            kind: outcome === 'known-failure' ? ('known-failure' as const) : ('unknown' as const),
            observedAt: observedAt(),
            code: outcome === 'known-failure' ? 'GITHUB_GRAPHQL_FORBIDDEN' : 'GITHUB_TRANSPORT_UNAVAILABLE',
            nextStep: 'synthetic',
            revocation: 'revoked',
            ...(outcome === 'known-failure' ? { message: 'Resource not accessible by integration' } : {}),
          };
        },
        { pr, draft, effect },
      ),
  };
  return { tracker, repository, calls, concurrency: () => maxActive };
}

/** Controlled monotonic clock: each sleep waits for advance(), which moves time forward by the requested duration. */
export function manualClock() {
  let now = 0;
  let pending: { ms: number; resolve: () => void } | undefined;
  let waiter: { resolve: (ms: number) => void; reject: (error: Error) => void } | undefined;
  let watched: Promise<unknown> | undefined;
  let ended: Error | undefined;
  const clock: PollingClock = {
    monotonic: () => now,
    sleep(ms, signal) {
      return new Promise<void>(resolve => {
        if (pending) throw new Error('OVERLAPPING_SLEEP');
        ended = undefined;
        const done = () => {
          if (pending?.resolve === finish) pending = undefined;
          resolve();
        };
        const finish = () => {
          now += ms;
          done();
        };
        pending = { ms, resolve: finish };
        // The controller aborts this signal when it stops, failures included: a poller stopped mid-cycle never sleeps again.
        signal.addEventListener(
          'abort',
          () => {
            done();
            waiter?.reject(new Error('POLLER_STOPPED: the controller stopped, so the poller will never sleep again'));
            waiter = undefined;
          },
          { once: true },
        );
        waiter?.resolve(ms);
        waiter = undefined;
      });
    },
  };
  return {
    clock,
    /**
     * Resolves with the requested delay once the poller has finished a cycle and is sleeping. A poller stopped by its controller (a
     * storage failure, say) fails the wait at once; any other poller that never sleeps again fails it at the end of the budget.
     */
    sleeping(): Promise<number> {
      if (pending) return Promise.resolve(pending.ms);
      if (ended) return Promise.reject(ended);
      return new Promise((resolve, reject) => {
        // Unref'd: a wait nobody ends (a controller stopped while a test waited) never keeps the test process alive. The guard reads
        // real time: a flow test may freeze Date for its world's calendar, and the runner's deadline is the real epoch ms.
        const guard = remainingMs(process.env, performance.timeOrigin + performance.now());
        const timer = setTimeout(() => reject(new Error('TEST_BUDGET_EXCEEDED waiting for the poller to sleep')), guard).unref();
        waiter = {
          resolve: ms => {
            clearTimeout(timer);
            resolve(ms);
          },
          reject: error => {
            clearTimeout(timer);
            reject(error);
          },
        };
      });
    },
    /**
     * Returns the controller's run as is; once it ends, a wait for sleeping() fails at once with its outcome. It covers a controller that
     * stops before its poller ever slept, whose stop no sleep signal reports. A later watch (a restarted controller) replaces it.
     */
    watch<T>(running: Promise<T>): Promise<T> {
      watched = running;
      ended = undefined;
      const end = (outcome: unknown) => {
        if (watched !== running) return;
        ended = new Error(
          `POLLER_STOPPED: the controller run ended (${outcome instanceof Error ? outcome.message : JSON.stringify(outcome)}), so the poller will never sleep again`,
        );
        waiter?.reject(ended);
        waiter = undefined;
      };
      running.then(end, end);
      return running;
    },
    isSleeping: () => pending !== undefined,
    advance() {
      if (!pending) throw new Error('NOT_SLEEPING');
      pending.resolve();
    },
  };
}

/** Ticket 21: the comparison findPublication reports for `compareFrom...<tip of the first known branch>` when they differ. */
function comparisonOf(remote: Remote, from: string | undefined, branch: string | undefined): { comparison?: BranchComparison } {
  const to = branch === undefined ? undefined : remote.refs?.[branch];
  if (!from || !to || to === 'unknown' || to === from) return {};
  const configured = remote.comparisons?.[`${from}...${to}`];
  if (configured === 'unknown') return { comparison: { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } };
  return {
    comparison: structuredClone(
      configured ?? {
        state: 'complete',
        from,
        to,
        status: 'ahead',
        aheadBy: 1,
        behindBy: 0,
        files: ['docs/a.md'],
        truncated: false,
        commits: [{ sha: to, author: { login: 'operator-one', id: 5 }, authorName: 'Operator One', subject: 'Human edit on the Factory branch' }],
      },
    ),
  };
}

/**
 * The push activity of each branch changed since `refsSince` (the known branches and the refs Control explains excluded), as the adapter
 * reports it with `refs`: in name order, up to the reading limit of one pass, and saying how far it went when it stopped.
 */
function changedActivityOf(
  remote: Remote,
  correlation: { refs?: boolean; refsSince?: Record<string, string>; knownBranches: string[]; refsExplained?: readonly ExplainedRef[] },
) {
  if (!correlation.refs || !correlation.refsSince || remote.refsUnknown) return {};
  const since = correlation.refsSince;
  const now: Record<string, string> = Object.fromEntries(
    Object.entries(remote.refs ?? {})
      .filter(([, sha]) => sha !== 'unknown')
      .map(([name, sha]) => [`refs/heads/${name}`, sha]),
  );
  const known = new Set(correlation.knownBranches.map(branch => `refs/heads/${branch}`));
  const explained = correlation.refsExplained ?? [];
  const explainedAtTip = (ref: string) => explainsRef(explained, ref, now[ref] ?? null);
  const changed = [...new Set([...Object.keys(since), ...Object.keys(now)])]
    .filter(ref => ref.startsWith('refs/heads/') && since[ref] !== now[ref] && !known.has(ref) && !explainedAtTip(ref))
    .sort();
  const read = changed.slice(0, refActivityBound);
  const activity = (ref: string) =>
    remote.activityUnknown
      ? { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' }
      : { state: 'complete' as const, entries: structuredClone(remote.activity?.[ref.slice('refs/heads/'.length)] ?? []), truncated: false };
  return {
    refActivity: Object.fromEntries(read.map(ref => [ref, activity(ref)])),
    ...(read.length < changed.length ? { refActivityIncomplete: { read: read.length, total: changed.length } } : {}),
  };
}
/** Review HIGH: whether `ancestor` is reachable from `head` in the synthetic graph. */
export function reachable(remote: Remote, ancestor: string, head: string): boolean {
  const seen = new Set<string>();
  const queue = [head];
  while (queue.length) {
    const sha = queue.shift()!;
    if (sha === ancestor) return true;
    if (seen.has(sha)) continue;
    seen.add(sha);
    queue.push(...(remote.graph?.[sha] ?? []));
  }
  return false;
}
/** The push activity of the first known branch, with `preserve` also the comparison of each tip with its current tip (`activity`: alone). */
function preservationOf(remote: Remote, preserve: string[] | undefined, branch: string | undefined, alone: boolean | undefined) {
  if ((!preserve && !alone) || branch === undefined) return {};
  const head = remote.refs?.[branch];
  const entries = remote.activity?.[branch] ?? [];
  const activity = remote.activityUnknown
    ? { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' }
    : { state: 'complete' as const, entries: structuredClone(entries), truncated: false };
  if (!preserve || !head || head === 'unknown') return { activity };
  const ancestry: Record<string, BranchComparison> = {};
  for (const tip of new Set([...preserve, ...entries.flatMap(item => [item.before, item.after])])) {
    if (/^0{40}$/.test(tip) || tip === head) continue;
    if (remote.unserved?.includes(tip)) {
      ancestry[tip] = { state: 'unknown', code: 'GITHUB_NOT_FOUND_OR_HIDDEN' };
      continue;
    }
    const status = tip === head ? 'identical' : reachable(remote, tip, head) ? 'ahead' : 'diverged';
    ancestry[tip] = {
      state: 'complete',
      from: tip,
      to: head,
      status,
      aheadBy: 1,
      behindBy: status === 'ahead' ? 0 : 1,
      commits: [],
      files: remote.changes?.[`${tip}...${head}`] ?? [],
      truncated: false,
    };
  }
  return { activity, ancestry };
}

/**
 * Whether that merge commit reaches the trunk of the world: the same read the adapter takes (`compare` of the trunk with the merge commit),
 * answered from `graph` and the trunk's tip, or unread when the world stops answering it.
 */
function trunkReachOf(remote: Remote, merged: boolean, baseRef: string, commit: string | null): OwnPullRequestFacts['trunkReach'] {
  if (!merged || baseRef === 'main') return null;
  if (remote.trunkReachUnread) return { state: 'unread', code: 'TRUNK_COMPARE_READ_FAILED' };
  if (!commit) return { state: 'unread', code: 'MERGE_COMMIT_UNREAD' };
  return reachable(remote, commit, trunkTip(remote)) ? { state: 'on-trunk' } : { state: 'not-on-trunk' };
}

/** the own pull request as the delivery read reports it, from `pullRequests` and `ownMerges`. */
function ownMerge(remote: Remote, number: number): OwnPullRequestObservation {
  const found = remote.pullRequests?.[number];
  const at = new Date().toISOString();
  if (found?.kind !== 'observed' || remote.ownMerges?.unavailable?.includes(number))
    return { kind: 'unavailable', source: 'github-rest', observedAt: at, code: 'GITHUB_NOT_FOUND_OR_HIDDEN', nextStep: 'synthetic' };
  const pull = found.pullRequest;
  const mergedAt = remote.ownMerges?.mergedAt[number] ?? null;
  return {
    kind: 'observed',
    source: 'github-rest',
    observedAt: at,
    repositoryId: 3,
    pullRequest: {
      pullRequestId: pull.pullRequestId,
      nodeId: pull.nodeId,
      number: pull.number,
      url: pull.url,
      state: pull.state,
      draft: pull.draft,
      merged: pull.merged,
      mergedAt,
      mergeCommitSha: pull.mergeCommitSha,
      mergeCommitOrigin: pull.mergeCommitSha ? { from: 'pull-request' } : null,
      trunkReach: trunkReachOf(remote, pull.merged, pull.baseRef, pull.mergeCommitSha),
      headRef: pull.headRef,
      headSha: pull.headSha,
      headRepositoryId: pull.headRepositoryId,
      baseRef: pull.baseRef,
      baseRepositoryId: 3,
      reported: { mergeCommitSha: pull.mergeCommitSha ? 'value' : 'null', merged: 'value' },
    },
  };
}

/**
 * A person closes pull request `number` without merge, or reopens it. As GitHub shows it: a closed pull request keeps its position in its
 * stack, and the stack is as it was once it is reopened.
 */
export function setPullState(remote: Remote, number: number, state: 'open' | 'closed') {
  const found = remote.pullRequests?.[number];
  if (found?.kind !== 'observed') throw new Error(`pull request #${number} is not observed`);
  found.pullRequest = { ...found.pullRequest, state };
  if (found.recheck.state === 'complete') found.recheck.value = { ...found.recheck.value, state };
}
/** A person's unstack, as GitHub shows it: the stack is gone (its number is not reused); its pull requests stay open, with their bases. */
export function unstack(remote: Remote, number: number) {
  const stack = remote.nativeStacks?.find(item => item.includes(number));
  if (!stack) throw new Error(`pull request #${number} is on no stack`);
  stack.length = 0;
}

/** Tip of the trunk in the world: what `refs.main` or `main` declares, else the default tip of every branch. */
const trunkTip = (remote: Remote) => (remote.refs?.main && remote.refs.main !== 'unknown' ? remote.refs.main : (remote.main ?? 'b'.repeat(40)));
/** Commit `child` descends from `parent`, for the comparisons the world answers from its graph. */
function descendsFrom(remote: Remote, child: string, parent: string) {
  const graph = (remote.graph ??= {});
  graph[child] = [...new Set([...(graph[child] ?? []), parent])];
}
/**
 * a person's merge of pull request `number` as GitHub answers it. A pull request of a native stack is merged only by
 * `merge-async` (the synchronous `merge` answers 403); merging it merges every pull request below it too, each into the trunk.
 * As on GitHub, the commits reach the trunk and every pull request keeps the base it had, the ones above the bottom one included.
 */
export function mergePullRequest(remote: Remote, number: number, endpoint: 'merge' | 'merge-async'): { status: number; message?: string } {
  const stack = remote.nativeStacks?.find(item => item.includes(number));
  if (stack && endpoint === 'merge') return { status: 403, message: 'Merging stacked PRs via this endpoint is not supported' };
  const merged = stack ? stack.slice(0, stack.indexOf(number) + 1) : [number];
  // Each pull request must descend linearly from the one below it: its head reaches the head below in the commit graph.
  const headOf = (each: number) => (remote.pullRequests?.[each] as Extract<PullRequestObservation, { kind: 'observed' }> | undefined)?.pullRequest.headSha;
  if (merged.some((each, index) => index > 0 && headOf(each) !== headOf(merged[index - 1]!) && !reachable(remote, headOf(merged[index - 1]!)!, headOf(each)!)))
    return { status: 405, message: 'Stack needs to be rebased' };
  const commits = merged.map((_, index) => String(index + 6).repeat(40));
  for (const [index, each] of merged.entries()) {
    const found = remote.pullRequests?.[each];
    if (found?.kind !== 'observed') continue;
    found.pullRequest = { ...found.pullRequest, state: 'closed', merged: true, mergeCommitSha: commits[index]! };
    (remote.ownMerges ??= { mergedAt: {} }).mergedAt[each] = new Date().toISOString();
  }
  // The merge commits land in the trunk on top of each other, in the order the stack was merged.
  for (const [index, commit] of commits.entries()) if (index > 0) descendsFrom(remote, commit, commits[index - 1]!);
  const last = commits.at(-1);
  if (last) descendsFrom(remote, trunkTip(remote), last);
  return { status: 200 };
}

/** The controller's GitHub consumption as the GitHub access reports it: a quota the test sets, a fixed usage and the passes attributed. */
export function githubConsumption(quota?: GitHubQuota) {
  const usage: GitHubUsage = {
    since: '2026-12-06T22:00:00.000Z',
    byOrigin: { polling: { requests: 40, notModified: 12 }, publication: { requests: 7, notModified: 0 } },
    quotas: [],
  };
  const state = { quota, origins: [] as GitHubOrigin[] };
  const port: GitHubConsumption = {
    usage: () => usage,
    quota: () => state.quota,
    attribute: (origin, run) => {
      state.origins.push(origin);
      return run();
    },
  };
  return { port, usage, state };
}

/**
 * The controller's GitHub consumption counted on the doubles: the calls a pass attributes (`calls` of `githubDoubles`) under its origin,
 * an inner attribution keeping the outer origin, as the GitHub access counts them. Calls outside any attributed pass are not counted.
 */
export function countedConsumption(calls: readonly unknown[]): GitHubConsumption {
  const byOrigin: Partial<Record<GitHubOrigin, { requests: number; notModified: number }>> = {};
  let current: GitHubOrigin | undefined;
  return {
    usage: () => ({ since: '2026-12-06T22:00:00.000Z', byOrigin: structuredClone(byOrigin), quotas: [] }),
    quota: () => undefined,
    attribute: async (origin, run) => {
      if (current) return run();
      current = origin;
      const before = calls.length;
      try {
        return await run();
      } finally {
        current = undefined;
        const counted = (byOrigin[origin] ??= { requests: 0, notModified: 0 });
        counted.requests += calls.length - before;
      }
    },
  };
}

/** The Builder host's write of a review context, as the Workers answer it: the file of the attempt and the sha256 of its content. */
export const writtenContext = async (_worker: string, input: { round: number; attempt: number; content: string }) => ({
  status: 'written' as const,
  path: reviewContextPath(input.round, input.attempt),
  sha256: createHash('sha256').update(input.content).digest('hex'),
});

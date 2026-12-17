import { z } from 'zod';
import {
  builderNoteMarkerPrefix,
  claimMarkerPrefix,
  noticeMarkerPrefix,
  questionMarkerPrefix,
  replyMarkerPrefix,
  reportMarkerPrefix,
  retroCandidateMarker,
  type GitHubScope,
} from '../contracts/index.js';
import {
  InvalidGitHubObservation,
  UnverifiedGitHubAccess,
  readPermissions,
  type GitHubAccess,
  type GitHubRead,
  type GitHubWrite,
  type TokenRevocation,
} from '../platform/github/index.js';
import { commentFact, commentSchema, commentsAfter, ownMarked, timelineEvents } from './github-ticket-facts.js';
import {
  blockedByEdges,
  dependencyCountProblem,
  dependencySample,
  edgeRepository,
  edgeSchema,
  listedDependencySummary,
  nodeIdentityProblem,
  type Edge,
} from './github-dependencies.js';
export * from './tracker-types.js';
export { githubDependencyObservation } from './github-dependency-observation.js';
import { githubDependencyObservation } from './github-dependency-observation.js';
export * from './jira-types.js';
export { createJiraTracker, jiraInputsOf } from './jira.js';
export { jiraCommentBody, jiraCommentText, type AdfNode } from './jira-markdown.js';
export { readJiraDependencies } from './jira-dependencies.js';
import type {
  DependencyGraphObservation,
  DependencyNode,
  DependencyPrincipal,
  DependencyProblem,
  GitHubTicketRef,
  CommentEffect,
  GitHubTrackerScope,
  IssueTracker,
  DependencyReads,
  DependencySummary,
  QuestionComment,
  QuestionSearch,
  ReportTarget,
  RetroIssueMemoryFact,
  RetroIssueRef,
  RetroIssueResult,
  TicketCommentFact,
  TrackerComment,
  TrackerUnavailable,
  TriageWriteResult,
} from './tracker-types.js';

const issueSchema = z.object({
  id: z.number().int().positive().safe(),
  node_id: z.string().min(1).max(256),
  number: z.number().int().positive().safe(),
  html_url: z.string().url(),
  repository_url: z.string().url(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().nullable().optional(),
  labels: z.array(z.object({ id: z.number().int().positive().safe(), name: z.string().min(1).max(256) })),
  pull_request: z.unknown().optional(),
  // The text of the issue, read only by `readTicketText`; absent or null is a valid issue without it.
  title: z.string().max(1024).nullable().optional(),
  body: z.string().max(262144).nullable().optional(),
});
// Without GitHub's own count, a sub-issue is indistinguishable from none: the count is null, never zero.
const subIssuesSchema = z.object({ total: z.number().int().nonnegative().safe() });
const ticketSchema = issueSchema.extend({ sub_issues_summary: z.unknown().optional() });
type Issue = z.infer<typeof issueSchema>;
const maxGraphNodes = 100;
const maxCommentPages = 10;
const questionMarker = (questionId: string) => `<!-- ${questionMarkerPrefix}${questionId} -->`;
const replyMarker = (replyId: string) => `<!-- ${replyMarkerPrefix}${replyId} -->`;
const noticeMarker = (noticeId: string) => `<!-- ${noticeMarkerPrefix}${noticeId} -->`;
const claimMarker = (claimId: string) => `<!-- ${claimMarkerPrefix}${claimId} -->`;
const noteMarker = (noteId: string) => `<!-- ${builderNoteMarkerPrefix}${noteId} -->`;
const reportMarker = (reportId: string) => `<!-- ${reportMarkerPrefix}${reportId} -->`;
/** Every marker of the Factory's own comments: a body that carries one is refused before anything is sent. */
const markerPrefixes = [questionMarkerPrefix, replyMarkerPrefix, noticeMarkerPrefix, claimMarkerPrefix, reportMarkerPrefix, builderNoteMarkerPrefix];
/** The issue (a Ticket) or pull request whose conversation a comment is on: its repository identity and the path of its GitHub URL. */
type Conversation = { number: number; repositoryId: number; path: 'issues' | 'pull' };
/**
 * The conversation a ref names: a Ticket issue or, when its URL is a pull request's, that pull request, whose conversation comments GitHub
 * serves on the same issue comments endpoint (with the pull request's URL).
 */
const conversationOf = (ticket: GitHubTicketRef): Conversation => ({
  number: ticket.number,
  repositoryId: ticket.repositoryId,
  path: ticket.url.toLowerCase() === `https://github.com/${ticket.repository}/pull/${ticket.number}`.toLowerCase() ? 'pull' : 'issues',
});
/**
 * Each comment kind: its identity, whether the effect correlates to it, its marker and the write grant it borrows (the Factory writes every
 * comment with a reduced `issues:write` credential of another kind: a Notice and a Claim under the Notice's, a Question, a reply and a Nota do
 * Builder under the Question's).
 */
function commentIdentity(comment: QuestionComment, effect: CommentEffect) {
  const question = 'question-publish' as const;
  const notice = 'notice-publish' as const;
  if (comment.kind === 'question')
    return { id: comment.questionId, correlated: 'questionId' in effect && effect.questionId === comment.questionId, marker: questionMarker, grant: question };
  if (comment.kind === 'reply')
    return { id: comment.replyId, correlated: 'replyId' in effect && effect.replyId === comment.replyId, marker: replyMarker, grant: question };
  if (comment.kind === 'notice')
    return { id: comment.noticeId, correlated: 'noticeId' in effect && effect.noticeId === comment.noticeId, marker: noticeMarker, grant: notice };
  return claimOrNoteIdentity(comment, effect);
}
/**
 * The Claim and the Nota do Builder: each has its own marker but borrows another kind's write grant (the Claim the Notice's, the note the
 * Question's), because those are the Factory's comment credentials this installation holds.
 */
function claimOrNoteIdentity(comment: QuestionComment, effect: CommentEffect) {
  if (comment.kind === 'claim')
    return {
      id: comment.claimId,
      correlated: 'claimId' in effect && effect.claimId === comment.claimId,
      marker: claimMarker,
      grant: 'notice-publish' as const,
    };
  if (comment.kind === 'note')
    return {
      id: comment.noteId,
      correlated: 'noteId' in effect && effect.noteId === comment.noteId,
      marker: noteMarker,
      grant: 'question-publish' as const,
    };
  return null;
}
/** One own comment led by `marker`, as a search reports it: its identity and the text after the marker line. */
const markedCandidate = (comment: TrackerComment, marker: string) => ({
  commentId: comment.commentId,
  url: comment.url,
  createdAt: comment.createdAt,
  body: comment.body.slice(marker.length + 1),
});
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const graphLimitations = [
  'Only native blocked_by relations are read; prose, "Depends on", labels, duplicates and the inverse blocking relation are never substitutes.',
  'Reads of issues and pages are not an atomic remote snapshot; later changes are seen by the next evaluation.',
  'Equal counts (issue_dependencies_summary) do not certify the absence of relations GitHub does not show to this installation.',
];

export function createIssueTracker(options: {
  github: GitHubAccess;
  scopes?: GitHubTrackerScope[];
  dependencyScopes?: GitHubScope[];
}): IssueTracker & DependencyReads {
  // The user id of the App's bot, kept once read; while unknown, only `performed_via_github_app` identifies the App.
  let botId: number | null = null;
  const unavailable = (repository: string, read: Extract<GitHubRead<unknown>, { ok: false }>): TrackerUnavailable => ({
    kind: 'unavailable',
    source: 'github-rest',
    observedAt: read.observedAt,
    repository,
    completeness: 'incomplete',
    code: read.code,
    ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
    nextStep: read.nextStep,
  });
  const reference = (scope: GitHubScope, repositoryId: number, issue: Issue): GitHubTicketRef => {
    // GitHub owner/repository names are case-insensitive; the immutable ids carry identity.
    if (
      issue.repository_url.toLowerCase() !== `https://api.github.com/repos/${scope.repository}`.toLowerCase() ||
      issue.html_url.toLowerCase() !== `https://github.com/${scope.repository}/issues/${issue.number}`.toLowerCase()
    )
      throw new InvalidGitHubObservation();
    return {
      tracker: 'github',
      repository: scope.repository,
      repositoryId,
      issueId: issue.id,
      nodeId: issue.node_id,
      number: issue.number,
      url: issue.html_url,
    };
  };
  const configuredFor = (repository: string): { scope: GitHubScope; role: 'executable' | 'dependency-only' } | undefined => {
    const lower = repository.toLowerCase();
    const executable = options.scopes?.find(scope => scope.repository.toLowerCase() === lower);
    if (executable) return { scope: executable, role: 'executable' };
    const dependency = options.dependencyScopes?.find(scope => scope.repository.toLowerCase() === lower);
    return dependency ? { scope: dependency, role: 'dependency-only' } : undefined;
  };

  /** Breadth-first traversal; each issue id is visited once per evaluation. Each node: GET issue, then the complete blocked_by listing. */
  async function readDependencyGraph(ticket: GitHubTicketRef): Promise<DependencyGraphObservation> {
    const observedAt = new Date().toISOString();
    const nodes = new Map<number, DependencyNode>();
    const problems: DependencyProblem[] = [];
    const principals = new Map<string, DependencyPrincipal>();
    type Item = { repository: string; number: number; issueId: number; nodeId: string; edge: Edge | null };
    const queue: Item[] = [{ repository: ticket.repository, number: ticket.number, issueId: ticket.issueId, nodeId: ticket.nodeId, edge: null }];
    const seen = new Set<number>([ticket.issueId]);
    const fromEdge = (item: Item, role: DependencyNode['repositoryRole'], repositoryId: number | null): DependencyNode | undefined =>
      item.edge
        ? {
            issueId: item.edge.id,
            nodeId: item.edge.node_id,
            repository: item.repository,
            repositoryId,
            number: item.edge.number,
            url: item.edge.html_url,
            state: item.edge.state,
            stateReason: item.edge.state_reason ?? null,
            access: 'edge-only',
            repositoryRole: role,
            blockedBy: null,
          }
        : undefined;
    const unavailable = (item: Item, read: Extract<GitHubRead<unknown>, { ok: false }>, what: string): DependencyProblem => ({
      code: 'DEPENDENCY_READ_UNAVAILABLE',
      issueId: item.issueId,
      repository: item.repository,
      observedCode: read.code,
      ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
      nextStep: `${what} of ${item.repository}#${item.number} could not be read completely (${read.code}); nothing is concluded from a partial read. ${read.nextStep}`,
    });
    while (queue.length) {
      const item = queue.shift()!;
      if (nodes.size >= maxGraphNodes) {
        problems.push({
          code: 'DEPENDENCY_GRAPH_TOO_LARGE',
          issueId: item.issueId,
          repository: item.repository,
          nextStep: `More than ${maxGraphNodes} reachable issues; the traversal was not completed and does not release. Operator must reduce or inspect the graph.`,
        });
        break;
      }
      const configured = configuredFor(item.repository);
      if (!configured) {
        const node = fromEdge(item, 'not-configured', null);
        if (node) nodes.set(node.issueId, node);
        problems.push({
          code: 'DEPENDENCY_REPOSITORY_NOT_CONFIGURED',
          issueId: item.issueId,
          repository: item.repository,
          nextStep:
            `Blocker ${item.repository}#${item.number} is in a repository not configured for this installation. Add it to dependencyRepositories ` +
            '(read-only, never executable) with the App installation that can read it, or remove the relation; it is never read with another identity.',
        });
        continue;
      }
      const { scope, role } = configured;
      const principal = (repositoryId: number | null) => {
        const key = `${scope.installationId}\n${scope.repository.toLowerCase()}`;
        const known = principals.get(key);
        if (!known || (known.repositoryId === null && repositoryId !== null))
          principals.set(key, {
            installationId: scope.installationId,
            repository: scope.repository,
            repositoryId,
            role,
            purpose: 'dependency-read',
            permissions: readPermissions['dependency-read'],
          });
      };
      const issueRead = await options.github.read(scope, 'dependency-read', async session => {
        const parsed = issueSchema
          .extend({ issue_dependencies_summary: z.unknown().optional() })
          .safeParse(await session.get(`/repos/${scope.repository}/issues/${item.number}`));
        if (!parsed.success || edgeRepository(parsed.data)?.toLowerCase() !== scope.repository.toLowerCase()) throw new InvalidGitHubObservation();
        return parsed.data;
      });
      principal(issueRead.ok ? issueRead.repositoryId : null);
      if (!issueRead.ok) {
        const node = fromEdge(item, role, null);
        if (node) nodes.set(node.issueId, node);
        problems.push(unavailable(item, issueRead, 'Issue'));
        continue;
      }
      const issue = issueRead.value;
      const identityProblem = nodeIdentityProblem(item, issue, issueRead.repositoryId, ticket);
      if (identityProblem) {
        const node = fromEdge(item, role, issueRead.repositoryId);
        if (node) nodes.set(node.issueId, node);
        problems.push(identityProblem);
        continue;
      }
      const node: DependencyNode = {
        issueId: issue.id,
        nodeId: issue.node_id,
        repository: scope.repository,
        repositoryId: issueRead.repositoryId,
        number: issue.number,
        url: issue.html_url,
        state: issue.state,
        stateReason: issue.state_reason ?? null,
        access: 'edge-only',
        repositoryRole: role,
        blockedBy: null,
      };
      nodes.set(node.issueId, node);
      const listing = await options.github.read(scope, 'dependency-read', session =>
        session.list(`/repos/${scope.repository}/issues/${item.number}/dependencies/blocked_by`),
      );
      if (!listing.ok) {
        problems.push(unavailable(item, listing, 'Native blocked_by'));
        continue;
      }
      const read = blockedByEdges(scope.repository, issue, listing.value);
      const countProblem = dependencyCountProblem(scope.repository, issue, issue.issue_dependencies_summary, listing.value.length, read);
      problems.push(...read.problems, ...(countProblem ? [countProblem] : []));
      const { edges, invalid } = read;
      node.blockedBy = edges.map(edge => edge.id);
      if (!invalid) node.access = 'read';
      for (const edge of edges) {
        if (seen.has(edge.id)) continue;
        seen.add(edge.id);
        queue.push({ repository: edge.repository, number: edge.number, issueId: edge.id, nodeId: edge.node_id, edge });
      }
    }
    return {
      kind: 'observed',
      source: 'github-rest',
      observedAt,
      root: ticket,
      completeness: problems.length ? 'incomplete' : 'complete',
      principals: [...principals.values()],
      nodes: [...nodes.values()],
      problems,
      limitations: graphLimitations,
    };
  }

  const executableScope = (target: { repository: string }) =>
    options.scopes?.find(candidate => candidate.repository.toLowerCase() === target.repository.toLowerCase());
  const notConfigured = (ticket: { repository: string }): TrackerUnavailable => ({
    kind: 'unavailable',
    source: 'github-rest',
    observedAt: new Date().toISOString(),
    repository: ticket.repository,
    completeness: 'incomplete',
    code: 'REPOSITORY_NOT_CONFIGURED',
    nextStep: 'Only explicitly configured repositories are read or written.',
  });
  /** The GitHub URL of comment `id` on the conversation, as GitHub reports it (an issue's or a pull request's). */
  const commentUrl = (scope: GitHubScope, on: Conversation, id: number) =>
    `https://github.com/${scope.repository}/${on.path}/${on.number}#issuecomment-${id}`.toLowerCase();
  /** Complete comment listing of the Ticket issue, every entry validated; a single invalid entry fails the whole read (no partial result). */
  const comments = (scope: GitHubScope, ticket: GitHubTicketRef) => conversationComments(scope, conversationOf(ticket));
  /** The same listing on any conversation of the repository: a Ticket issue or a pull request. */
  const conversationComments = (scope: GitHubScope, on: Conversation) =>
    options.github.read(scope, 'tracker-read', async session => {
      if (session.repositoryId !== on.repositoryId) throw new InvalidGitHubObservation();
      // Bounded per read: more than maxCommentPages pages is incomplete (unavailable), never a truncated listing.
      const parsed = z
        .array(commentSchema)
        .safeParse(await session.list(`/repos/${scope.repository}/issues/${on.number}/comments`, { maxPages: maxCommentPages }));
      if (!parsed.success) throw new InvalidGitHubObservation();
      const seen = new Set<number>();
      const result: TicketCommentFact[] = [];
      for (const comment of parsed.data) {
        if (comment.html_url.toLowerCase() !== commentUrl(scope, on, comment.id)) throw new InvalidGitHubObservation();
        if (seen.has(comment.id)) continue;
        seen.add(comment.id);
        result.push(commentFact(comment, options.github.appId));
      }
      return result.sort((a, b) => a.commentId - b.commentId);
    });
  const ownQuestions = (list: TrackerComment[], questionId: string) => ownMarked(list, questionMarker(questionId), options.github.appId);

  /** One write on a GitHub Ticket issue, reported as the origin answered it; a write it accepted is confirmed only by a later read. */
  async function issueChange(ticket: GitHubTicketRef, send: (scope: GitHubScope) => Promise<GitHubWrite>, commented: boolean): Promise<TriageWriteResult> {
    const scope = executableScope(ticket);
    const observedAt = new Date().toISOString();
    if (!scope) return { kind: 'failed', observedAt, code: 'REPOSITORY_NOT_CONFIGURED', nextStep: 'Only configured repositories are written.' };
    const written = await send(scope);
    if (!written.ok) {
      const { code, nextStep, waitSeconds } = written;
      if (written.outcome === 'unknown') return { kind: 'unknown', observedAt: written.observedAt, code, nextStep };
      return { kind: 'failed', observedAt: written.observedAt, code, ...(waitSeconds !== undefined ? { waitSeconds } : {}), nextStep };
    }
    if (written.repositoryId !== ticket.repositoryId)
      return {
        kind: 'unknown',
        observedAt: written.observedAt,
        code: 'GITHUB_WRITE_UNVERIFIED',
        nextStep: 'GitHub accepted a write on a repository that is not the one of the Ticket; read the issue before any new write.',
      };
    const comment = commented ? commentSchema.safeParse(written.value) : undefined;
    return {
      kind: 'accepted',
      observedAt: written.observedAt,
      ...(comment?.success ? { comment: { commentId: comment.data.id, url: comment.data.html_url } } : {}),
    };
  }
  /** Comments of this installation's App led by `marker` (a reply or a Notice) on the Ticket; several candidates are reported, never chosen. */
  async function findMarked(ticket: GitHubTicketRef, id: string, marker: string, invalid: string): Promise<QuestionSearch> {
    const scope = executableScope(ticket);
    if (!scope) return notConfigured(ticket);
    return findOn(scope, conversationOf(ticket), id, marker, invalid);
  }
  /** The same search on any conversation of a configured repository (a Ticket issue or a pull request). */
  async function findOn(scope: GitHubScope, on: Conversation, id: string, marker: string, invalid: string): Promise<QuestionSearch> {
    if (!uuid.test(id)) throw new Error(invalid);
    const read = await conversationComments(scope, on);
    if (!read.ok) return unavailable(scope.repository, read);
    return {
      kind: 'observed',
      source: 'github-rest',
      observedAt: read.observedAt,
      completeness: 'complete',
      candidates: ownMarked(read.value, marker, options.github.appId).map(comment => markedCandidate(comment, marker)),
      limitations: ["Only comments performed by this installation's App with the exact marker count; a listing is not an atomic snapshot."],
    };
  }
  /** A GitHub write that failed: `unknown` may have happened; a known refusal or wait keeps its code and revocation. */
  function failedWrite(
    written: Extract<GitHubWrite, { ok: false }>,
  ):
    | { kind: 'unknown'; observedAt: string; code: string; nextStep: string; revocation: TokenRevocation }
    | { kind: 'failed'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; revocation: TokenRevocation } {
    return written.outcome === 'unknown'
      ? { kind: 'unknown', observedAt: written.observedAt, code: written.code, nextStep: written.nextStep, revocation: written.revocation }
      : {
          kind: 'failed',
          observedAt: written.observedAt,
          code: written.code,
          ...(written.waitSeconds !== undefined ? { waitSeconds: written.waitSeconds } : {}),
          nextStep: written.nextStep,
          revocation: written.revocation,
        };
  }
  /**
   * ONE POST of `marker` + `body` on the conversation under a fresh reduced grant, never retried; a write whose answer is not exactly this
   * comment on this conversation is unknown (discover before any new write).
   */
  async function postOn(
    scope: GitHubScope,
    on: Conversation,
    marker: string,
    body: string,
    grant: 'question-publish' | 'notice-publish',
  ): Promise<Awaited<ReturnType<IssueTracker['postComment']>>> {
    const written = await options.github.comment(scope, on.number, `${marker}\n${body}`, grant);
    if (!written.ok) return failedWrite(written);
    const revocation = written.revocation;
    const parsed = commentSchema.safeParse(written.value);
    if (
      !parsed.success ||
      written.repositoryId !== on.repositoryId ||
      !parsed.data.body?.startsWith(`${marker}\n`) ||
      parsed.data.html_url.toLowerCase() !== commentUrl(scope, on, parsed.data.id)
    ) {
      return {
        kind: 'unknown',
        observedAt: written.observedAt,
        code: 'GITHUB_WRITE_UNVERIFIED',
        nextStep: 'GitHub accepted a write whose result could not be verified; discover the marker before any new publication.',
        revocation,
      };
    }
    return {
      kind: 'published',
      observedAt: written.observedAt,
      commentId: parsed.data.id,
      url: parsed.data.html_url,
      createdAt: parsed.data.created_at,
      revocation,
    };
  }
  /** The issue a creation response names, when its body opens with the Candidate's marker and its identity is this repository's. */
  function createdRetroIssue(configured: GitHubTrackerScope, written: Extract<GitHubWrite, { ok: true }>, marker: string): RetroIssueResult {
    const unverified: RetroIssueResult = {
      kind: 'unknown',
      observedAt: written.observedAt,
      code: 'GITHUB_WRITE_UNVERIFIED',
      nextStep: 'GitHub accepted a write whose result could not be verified; find the Candidate marker before any new creation.',
      revocation: written.revocation,
    };
    const parsed = issueSchema.safeParse(written.value);
    if (!parsed.success || (parsed.data.body ?? '').split('\n')[0] !== marker) return unverified;
    try {
      const ref = reference(configured, written.repositoryId, parsed.data);
      return {
        kind: 'created',
        observedAt: written.observedAt,
        issue: { repository: ref.repository, repositoryId: ref.repositoryId, number: ref.number, url: ref.url },
        revocation: written.revocation,
      };
    } catch {
      return unverified;
    }
  }
  /** The repository and conversation of a report's target: the own pull request, or the Ticket issue. */
  const reportConversation = (target: ReportTarget) =>
    target.kind === 'ticket'
      ? { scope: executableScope(target.ticket), on: conversationOf(target.ticket), repository: target.ticket.repository }
      : {
          scope: executableScope(target),
          on: { number: target.number, repositoryId: target.repositoryId, path: 'pull' as const },
          repository: target.repository,
        };
  return {
    async readTicketComments(ticket) {
      const scope = executableScope(ticket);
      if (!scope) return notConfigured(ticket);
      const read = await comments(scope, ticket);
      if (!read.ok) return unavailable(scope.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        ticket,
        completeness: 'complete',
        comments: read.value,
        limitations: [
          'Complete listing at one instant, not an atomic snapshot.',
          'Comments are facts; which of them compose the Ticket text is decided by the Control.',
        ],
      };
    },
    async readInputs(ticket, cursor) {
      const scope = executableScope(ticket);
      if (!scope) return notConfigured(ticket);
      const read = await comments(scope, ticket);
      if (!read.ok) return unavailable(scope.repository, read);
      const after = commentsAfter(read.value, cursor);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        ticket,
        completeness: 'complete',
        ...after,
        limitations: [
          'Complete listing at one instant, not an atomic snapshot; edits after reading are not seen as new comments.',
          'Comments are evidence; authorization and correlation are decided by the Control.',
        ],
      };
    },
    async findQuestion(ticket, questionId) {
      const scope = executableScope(ticket);
      if (!scope) return notConfigured(ticket);
      if (!uuid.test(questionId)) throw new Error('INVALID_QUESTION_ID');
      const read = await comments(scope, ticket);
      if (!read.ok) return unavailable(scope.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        completeness: 'complete',
        candidates: ownQuestions(read.value, questionId).map(comment => markedCandidate(comment, questionMarker(questionId))),
        limitations: ["Only comments performed by this installation's App with the exact marker line count; a listing is not an atomic snapshot."],
      };
    },
    findReply: (ticket, replyId) => findMarked(ticket, replyId, replyMarker(replyId), 'INVALID_REPLY_ID'),
    findNotice: (ticket, noticeId) => findMarked(ticket, noticeId, noticeMarker(noticeId), 'INVALID_NOTICE_ID'),
    findClaim: (ticket, claimId) => findMarked(ticket, claimId, claimMarker(claimId), 'INVALID_CLAIM_ID'),
    findNote: (ticket, noteId) => findMarked(ticket, noteId, noteMarker(noteId), 'INVALID_NOTE_ID'),
    async postComment(ticket, comment, effect) {
      const scope = executableScope(ticket);
      const observedAt = new Date().toISOString();
      if (!scope) return { kind: 'failed', observedAt, code: 'REPOSITORY_NOT_CONFIGURED', nextStep: 'Only configured repositories receive Questions.' };
      const identity = commentIdentity(comment, effect);
      if (!identity || !uuid.test(identity.id) || !identity.correlated || markerPrefixes.some(prefix => comment.body.includes(prefix))) {
        return { kind: 'failed', observedAt, code: 'INVALID_QUESTION_COMMENT', nextStep: 'Rejected locally; nothing was sent.' };
      }
      return postOn(scope, conversationOf(ticket), identity.marker(identity.id), comment.body, identity.grant);
    },
    async postReport(target, report, effect) {
      const { scope, on } = reportConversation(target);
      const observedAt = new Date().toISOString();
      if (!scope) return { kind: 'failed', observedAt, code: 'REPOSITORY_NOT_CONFIGURED', nextStep: 'Only configured repositories receive reports.' };
      if (!uuid.test(report.reportId) || effect.reportId !== report.reportId || markerPrefixes.some(prefix => report.body.includes(prefix)))
        return { kind: 'failed', observedAt, code: 'INVALID_REPORT_COMMENT', nextStep: 'Rejected locally; nothing was sent.' };
      return postOn(scope, on, reportMarker(report.reportId), report.body, 'notice-publish');
    },
    async findReport(target, reportId) {
      const { scope, on, repository } = reportConversation(target);
      if (!scope) return notConfigured({ repository });
      return findOn(scope, on, reportId, reportMarker(reportId), 'INVALID_REPORT_ID');
    },
    readDependencyGraph,
    readDependencies: async ticket => githubDependencyObservation(await readDependencyGraph(ticket)),
    writeTriage(ticket, write) {
      return issueChange(ticket, scope => options.github.triageWrite(scope, ticket.number, write), write.kind === 'comment');
    },
    removeAdmissionLabel(ticket, label) {
      return issueChange(ticket, scope => options.github.removeAdmissionLabel(scope, ticket.number, label), false);
    },
    async findRetroIssue(scope, retroLabel, candidateId) {
      const configured = executableScope(scope);
      const observedAt = new Date().toISOString();
      if (!configured)
        return {
          kind: 'unavailable',
          source: 'github-rest',
          observedAt,
          repository: scope.repository,
          completeness: 'incomplete',
          code: 'REPOSITORY_NOT_CONFIGURED',
          nextStep: 'Only configured repositories receive the issues of a Retro.',
        };
      if (!uuid.test(candidateId)) throw new Error('INVALID_CANDIDATE_ID');
      const marker = retroCandidateMarker(candidateId);
      const read = await options.github.read(configured, 'tracker-read', async session => {
        const query = new URLSearchParams({ state: 'all', labels: retroLabel });
        const parsed = z.array(issueSchema).safeParse(await session.list(`/repos/${configured.repository}/issues?${query.toString()}`));
        if (!parsed.success) throw new InvalidGitHubObservation();
        const found: RetroIssueRef[] = [];
        for (const item of parsed.data) {
          if (item.pull_request !== undefined || (item.body ?? '').split('\n')[0] !== marker) continue;
          const ref = reference(configured, session.repositoryId, item);
          found.push({ repository: ref.repository, repositoryId: ref.repositoryId, number: ref.number, url: ref.url });
        }
        return found;
      });
      if (!read.ok) return unavailable(configured.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        completeness: 'complete',
        issues: read.value,
        limitations: ['Listing is not an atomic remote snapshot; only issues carrying the Retro label and the marker as their first line count.'],
      };
    },
    async listRetroIssues(scope, retroLabel) {
      const configured = executableScope(scope);
      const observedAt = new Date().toISOString();
      if (!configured)
        return {
          kind: 'unavailable',
          source: 'github-rest',
          observedAt,
          repository: scope.repository,
          completeness: 'incomplete',
          code: 'REPOSITORY_NOT_CONFIGURED',
          nextStep: 'Only configured repositories have the memory of Retro issues.',
        };
      const read = await options.github.read(configured, 'tracker-read', async session => {
        // The newest issues first, one page of GitHub's maximum size: the memory keeps the 50 most recent of them.
        const query = new URLSearchParams({ state: 'all', labels: retroLabel, sort: 'created', direction: 'desc', per_page: '100' });
        const parsed = z.array(issueSchema).safeParse(await session.get(`/repos/${configured.repository}/issues?${query.toString()}`));
        if (!parsed.success) throw new InvalidGitHubObservation();
        const found: RetroIssueMemoryFact[] = [];
        for (const item of parsed.data) {
          if (item.pull_request !== undefined) continue;
          found.push({
            ticket: reference(configured, session.repositoryId, item),
            title: item.title ?? null,
            state: item.state,
            stateReason: item.state_reason ?? null,
            order: item.number,
          });
        }
        return found;
      });
      if (!read.ok) return unavailable(configured.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        completeness: 'complete',
        issues: read.value,
        limitations: [
          'One bounded page of the most recent issues carrying the Retro label is not an atomic remote snapshot; a later change is seen by the next Retro.',
        ],
      };
    },
    async createRetroIssue(scope, issue) {
      const configured = executableScope(scope);
      const observedAt = new Date().toISOString();
      if (!configured)
        return {
          kind: 'failed',
          observedAt,
          code: 'REPOSITORY_NOT_CONFIGURED',
          nextStep: 'Only configured repositories receive the issues of a Retro.',
        };
      const marker = retroCandidateMarker(issue.candidateId);
      if (!uuid.test(issue.candidateId) || issue.body.split('\n')[0] !== marker)
        return {
          kind: 'failed',
          observedAt,
          code: 'INVALID_RETRO_ISSUE',
          nextStep: 'The issue needs the Candidate identity and its marker as the first line of the body; nothing was sent.',
        };
      const written = await options.github.createIssue(configured, { title: issue.title, body: issue.body, labels: issue.labels });
      return written.ok ? createdRetroIssue(configured, written, marker) : failedWrite(written);
    },
    async readLabelHistory(ticket) {
      const scope = executableScope(ticket);
      if (!scope) return notConfigured(ticket);
      botId ??= (await options.github.appIdentity(scope, 'tracker-read'))?.id ?? null;
      const own = { appId: options.github.appId, botId };
      const read = await options.github.read(scope, 'tracker-read', async session => {
        if (session.repositoryId !== ticket.repositoryId) throw new InvalidGitHubObservation();
        const history = timelineEvents(await session.list(`/repos/${scope.repository}/issues/${ticket.number}/timeline`), own);
        if (!history) throw new InvalidGitHubObservation();
        return history;
      });
      if (!read.ok) return unavailable(scope.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        ticket,
        completeness: 'complete',
        events: read.value.events,
        closures: read.value.closures,
        limitations: ['The timeline is read at one instant, not an atomic snapshot; who changed a label is evidence, never an authorization.'],
      };
    },
    checkAccess(scope) {
      if ('role' in scope)
        return options.github.diagnose(scope, 'dependency', async session => {
          // One bounded sample page (no full listing of the repository).
          const sample = dependencySample(scope.repository, await session.get(`/repos/${scope.repository}/issues?state=all&per_page=100`));
          if ('invalid' in sample) throw new InvalidGitHubObservation();
          if ('code' in sample) throw new UnverifiedGitHubAccess(sample.code, sample.nextStep);
          if (
            !z.array(edgeSchema.passthrough()).safeParse(await session.list(`/repos/${scope.repository}/issues/${sample.number}/dependencies/blocked_by`))
              .success
          ) {
            throw new InvalidGitHubObservation();
          }
          return [
            'Dependency-only repository: issues and native blocked_by readable on one sample; pairs, hidden relations and other repositories are not certified.',
          ];
        });
      return options.github.diagnose(scope, 'tracker', async session => {
        const issues = await session.list(`/repos/${scope.repository}/issues`);
        const issue = z.object({
          id: z.number().int().positive(),
          number: z.number().int().positive(),
          repository_url: z.literal(`https://api.github.com/repos/${scope.repository}`),
        });
        const parsed = z.array(issue.passthrough()).safeParse(issues);
        if (!parsed.success) throw new InvalidGitHubObservation();
        const sample = parsed.data.find(item => !item.pull_request);
        if (sample) {
          const dependencies = await session.list(`/repos/${scope.repository}/issues/${sample.number}/dependencies/blocked_by`);
          if (
            !z
              .array(
                z.object({
                  id: z.number().int().positive(),
                  number: z.number().int().positive(),
                  repository_url: z.string().url(),
                  state: z.enum(['open', 'closed']),
                }),
              )
              .safeParse(dependencies).success
          )
            throw new InvalidGitHubObservation();
        }
        const comments = await session.list(`/repos/${scope.repository}/issues/comments`);
        const comment = z.object({ id: z.number().int().positive(), user: z.object({ id: z.number().int().positive(), login: z.string(), type: z.string() }) });
        if (!z.array(comment).safeParse(comments).success) throw new InvalidGitHubObservation();
        return sample
          ? ['Native dependencies probed on one accessible issue only; hidden relations and other repositories are not certified.']
          : ['No issue available for a native dependency probe; native dependency access remains unverified.'];
      });
    },
    async listCandidates(scope) {
      const read = await options.github.read(scope, 'tracker-read', async session => {
        const query = new URLSearchParams({ state: 'open', labels: scope.label });
        const parsed = z
          .array(issueSchema.extend({ issue_dependencies_summary: z.unknown().optional() }))
          .safeParse(await session.list(`/repos/${scope.repository}/issues?${query.toString()}`));
        if (!parsed.success) throw new InvalidGitHubObservation();
        const candidates: GitHubTicketRef[] = [];
        const dependencySummaries: Record<number, DependencySummary> = {};
        for (const issue of parsed.data) {
          // The issues endpoint also returns pull requests; those are never Tickets. Duplicates across pages are collapsed by identity.
          if (issue.pull_request !== undefined || issue.state !== 'open' || issue.id in dependencySummaries) continue;
          dependencySummaries[issue.id] = listedDependencySummary(issue.issue_dependencies_summary);
          candidates.push(reference(scope, session.repositoryId, issue));
        }
        return { candidates, dependencySummaries };
      });
      if (!read.ok) return unavailable(scope.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        repository: scope.repository,
        repositoryId: read.repositoryId,
        label: scope.label,
        completeness: 'complete',
        candidates: read.value.candidates,
        dependencySummaries: read.value.dependencySummaries,
        limitations: ['Listing is not an atomic remote snapshot and does not admit Work; each candidate is re-read before admission.'],
      };
    },
    async readTicketText(ticket) {
      const scope = executableScope(ticket);
      if (!scope) return notConfigured(ticket);
      const read = await options.github.read(scope, 'tracker-read', async session => {
        const parsed = issueSchema.safeParse(await session.get(`/repos/${scope.repository}/issues/${ticket.number}`));
        if (!parsed.success || session.repositoryId !== ticket.repositoryId || parsed.data.id !== ticket.issueId) throw new InvalidGitHubObservation();
        return parsed.data;
      });
      if (!read.ok) return unavailable(scope.repository, read);
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        ticket,
        completeness: 'complete',
        title: read.value.title ?? null,
        body: read.value.body ?? null,
      };
    },
    async readTicket(ticket) {
      const scope = options.scopes?.find(candidate => candidate.repository.toLowerCase() === ticket.repository.toLowerCase());
      if (!scope)
        return {
          kind: 'unavailable',
          source: 'github-rest',
          observedAt: new Date().toISOString(),
          repository: ticket.repository,
          completeness: 'incomplete',
          code: 'REPOSITORY_NOT_CONFIGURED',
          nextStep: 'Only explicitly configured repositories are read; add it to the configuration and restart if intended.',
        };
      const read = await options.github.read(scope, 'tracker-read', async session => {
        const parsed = ticketSchema.safeParse(await session.get(`/repos/${scope.repository}/issues/${ticket.number}`));
        if (!parsed.success) throw new InvalidGitHubObservation();
        return { ref: reference(scope, session.repositoryId, parsed.data), issue: parsed.data };
      });
      if (!read.ok) return unavailable(scope.repository, read);
      const { ref, issue } = read.value;
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: read.observedAt,
        completeness: 'complete',
        ticket: ref,
        state: issue.state,
        stateReason: issue.state_reason ?? null,
        labels: issue.labels.map(label => ({ id: label.id, name: label.name })),
        pullRequest: issue.pull_request !== undefined,
        subIssues: subIssuesSchema.safeParse(issue.sub_issues_summary).data?.total ?? null,
      };
    },
  };
}

export { adfPlainText } from './jira-adf-text.js';
export {
  createJiraHttpTransport,
  type JiraHostSite,
  type JiraHttpExchange,
  type JiraHttpResult,
  type JiraRequest,
  type JiraResponse,
  type JiraTransport,
} from './jira-http.js';

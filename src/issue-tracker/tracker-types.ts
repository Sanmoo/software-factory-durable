// Common tracker contract and GitHub tracker types, re-exported by the module's index (Jira's own types are in jira-types.ts).
import type { AccessDiagnostic, DependencyObservation, DependencySummary, GitHubScope } from '../contracts/index.js';
export type {
  DependencyAccess,
  DependencyObservation,
  DependencyObservationProblem,
  DependencyProblemCause,
  DependencySummary,
  ObservedDependency,
} from '../contracts/index.js';
import type { TokenRevocation } from '../platform/github/index.js';
import type {
  JiraAccessDiagnostic,
  JiraLabelHistoryObservation,
  JiraBlockersObservation,
  JiraCandidateObservation,
  JiraCommentAuthor,
  JiraCommentListing,
  JiraTicketContent,
  JiraCommentResult,
  JiraInputCursor,
  JiraInputsObservation,
  JiraQuestionSearch,
  JiraTicketObservation,
  JiraTicketRef,
  JiraTrackerScope,
  JiraTriageWrite,
} from './jira-types.js';

/** Origin of GitHub Tickets: one configured repository plus its effective entry label (shape unchanged since v1). */
export type GitHubTrackerScope = GitHubScope & { label: string };
/** Scope of a Ticket origin, discriminated by provider (the GitHub variant carries no tag: persisted/configured shapes stay unchanged). */
export type TrackerScope = GitHubTrackerScope | JiraTrackerScope;
/** Repository readable ONLY for native dependency reads: never a Ticket origin, never executable. */
export type DependencyScope = GitHubScope & { role: 'dependency-only' };
/** Qualified, stable GitHub identity of a Ticket; number/url are presentation, never identity on their own. Persisted as-is (storage format 2). */
export type GitHubTicketRef = { tracker: 'github'; repository: string; repositoryId: number; issueId: number; nodeId: string; number: number; url: string };
/** Identity of a Ticket at its origin, discriminated by `tracker`. */
export type TicketRef = GitHubTicketRef | JiraTicketRef;
export type TrackerKind = TicketRef['tracker'];
export type TrackerUnavailable = {
  kind: 'unavailable';
  source: 'github-rest';
  observedAt: string;
  repository: string;
  completeness: 'incomplete';
  code: string;
  waitSeconds?: number;
  nextStep: string;
};
/** A listing never admits Work; an unavailable listing never proves the absence of candidates. */
export type CandidateObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      repository: string;
      repositoryId: number;
      label: string;
      completeness: 'complete';
      candidates: GitHubTicketRef[];
      /** What the listing says of each candidate's Dependencies, by `issueId`, so that a published Work is read again only on a change. */
      dependencySummaries: Record<number, DependencySummary>;
      limitations: string[];
    }
  | TrackerUnavailable;
/** Entry facts only: no body/spec ingestion and no persistent authorization. */
export type TicketObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      completeness: 'complete';
      ticket: GitHubTicketRef;
      state: 'open' | 'closed';
      stateReason: string | null;
      labels: { id: number; name: string }[];
      pullRequest: boolean;
      /** GitHub's own count of the issue's sub-issues (`sub_issues_summary.total`), open or closed; null when absent or unparseable. */
      subIssues: number | null;
    }
  | TrackerUnavailable;

/** One issue reached through native blocked_by; identity = GitHub issue id (globally unique) plus its repository. */
export type DependencyNode = {
  issueId: number;
  nodeId: string;
  repository: string;
  repositoryId: number | null;
  number: number;
  url: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  /** 'read' = issue and ALL its blocked_by pages read under its own repository grant; 'edge-only' = its own blockers are unknown. */
  access: 'read' | 'edge-only';
  repositoryRole: 'executable' | 'dependency-only' | 'not-configured';
  blockedBy: number[] | null;
};
/** GitHub App installation/repository scope of each read of the graph (purpose, permissions); never a token. The observation carries it as text. */
export type DependencyPrincipal = {
  installationId: number;
  repository: string;
  repositoryId: number | null;
  role: 'executable' | 'dependency-only';
  purpose: 'dependency-read';
  permissions: Readonly<Record<string, 'read'>>;
};
export type DependencyProblem = { code: string; issueId?: number; repository?: string; observedCode?: string; waitSeconds?: number; nextStep: string };
/**
 * Reachable native blocked_by graph from one Ticket. Satisfaction (own cycles/merge) is NOT decided here. Any problem makes it incomplete;
 * a complete graph is not an atomic remote snapshot and does not certify the absence of relations GitHub does not show.
 */
export type DependencyGraphObservation = {
  kind: 'observed';
  source: 'github-rest';
  observedAt: string;
  root: GitHubTicketRef;
  completeness: 'complete' | 'incomplete';
  principals: DependencyPrincipal[];
  nodes: DependencyNode[];
  problems: DependencyProblem[];
  limitations: string[];
};

/** Author of a comment as GitHub reports it (id is the identity; login/type are evidence for authorization by the Control). */
export type CommentAuthorRef = { id: number; login: string; type: string };
/** One issue comment. `viaApp`: id of the GitHub App that performed it (null for human/other comments). Never interpreted here. */
export type TrackerComment = {
  commentId: number;
  nodeId: string;
  url: string;
  author: CommentAuthorRef;
  body: string;
  createdAt: string;
  updatedAt: string;
  viaApp: number | null;
};
/** Comments after `cursor` (ascending id), from a COMPLETE listing only; an unavailable read never proves the absence of comments. */
export type InputsObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      ticket: GitHubTicketRef;
      completeness: 'complete';
      comments: TicketCommentFact[];
      cursor: number | null;
      limitations: string[];
    }
  | TrackerUnavailable;
/**
 * One comment of the Ticket issue as a fact, for the Ticket text and for the commands read from it. `authorAssociation`: GitHub's
 * `author_association` as sent (`NONE` when absent); `ownApp`: performed by THIS installation's App as its bot. Never filtered here.
 */
export type TicketCommentFact = TrackerComment & { authorAssociation: string; ownApp: boolean };
/** Every comment of the Ticket issue (ascending id), from a COMPLETE listing only; an unavailable read never proves there are none. */
export type TicketCommentsObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      ticket: GitHubTicketRef;
      completeness: 'complete';
      comments: TicketCommentFact[];
      limitations: string[];
    }
  | TrackerUnavailable;
/** Title and body of the Ticket issue as written at the origin: untrusted text for whoever composes a prompt, never interpreted here. */
export type TicketTextObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      ticket: GitHubTicketRef;
      completeness: 'complete';
      title: string | null;
      body: string | null;
    }
  | TrackerUnavailable;
/**
 * Comments of THIS installation's App carrying the stable marker of the Question; several candidates are reported, never chosen. `body`: the
 * candidate's text after the marker line, as the origin holds it now (somebody may have edited it).
 */
export type QuestionSearch =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      completeness: 'complete';
      candidates: { commentId: number; url: string; createdAt: string; body: string }[];
      limitations: string[];
    }
  | TrackerUnavailable;
/** Concrete authorized Question text; the adapter prepends the stable marker for `questionId`. No arbitrary endpoint or label/state change. */
export type QuestionComment =
  | { kind: 'question'; questionId: string; body: string }
  /** Ticket 23: the controller's reply to a `/factory` command (marker `software-factory:reply:<id>`), on the Work's Ticket. */
  | { kind: 'reply'; replyId: string; body: string }
  /** The Notice of an Impediment of the Work (marker `software-factory:notice:<id>`), on the Work's Ticket. */
  | { kind: 'notice'; noticeId: string; body: string }
  /** The Claim of the Work (marker `software-factory:claim:<id>`), on the Work's Ticket. */
  | { kind: 'claim'; claimId: string; body: string }
  /** A Nota do Builder (marker `software-factory:builder-note:<id>`), on the Work's Ticket. */
  | { kind: 'note'; noteId: string; body: string };
/** Where an Incorporation report goes on GitHub: the Work's own pull request, in a configured repository, or the Work's Ticket issue. */
export type ReportTarget = { kind: 'pull-request'; repository: string; repositoryId: number; number: number } | { kind: 'ticket'; ticket: GitHubTicketRef };
/** The Incorporation report's text (the adapter prepends the stable marker for `reportId`) and its persisted effect. */
export type ReportComment = { reportId: string; body: string };
export type ReportEffect = { effectId: string; reportId: string };
/** Identity of the publication effect already persisted by the Control (correlation, not external idempotency). */
export type CommentEffect =
  | { effectId: string; questionId: string }
  | { effectId: string; replyId: string }
  | { effectId: string; noticeId: string }
  | { effectId: string; claimId: string }
  | { effectId: string; noteId: string };
/** Known success, known failure (nothing was created) or unknown outcome (the comment may exist: discover before republishing). */
/** `revocation`: what happened to the single-use write credential after the attempt (never claimed when not observed). */
export type CommentResult = (
  | { kind: 'published'; observedAt: string; commentId: number; url: string; createdAt: string }
  | { kind: 'failed'; observedAt: string; code: string; waitSeconds?: number; nextStep: string }
  | { kind: 'unknown'; observedAt: string; code: string; nextStep: string }
) & { revocation?: TokenRevocation };

/**
 * One label change of a GitHub issue, from its timeline. `actor` and `viaApp` are who made it (the App id when performed
 * through a GitHub App), evidence for the Control; `null` when GitHub reports none. Never interpreted here.
 */
export type LabelEvent = {
  eventId: string;
  action: 'added' | 'removed';
  label: string;
  at: string;
  actor: CommentAuthorRef | null;
  viaApp: number | null;
  /** Performed by THIS installation's App as its bot (how the Control recognises a label change of its own). */
  ownApp: boolean;
};
/** One closing or reopening of a GitHub issue, from its timeline, with who made it (as in {@link LabelEvent}). */
export type ClosureEvent = {
  eventId: string;
  action: 'closed' | 'reopened';
  at: string;
  actor: CommentAuthorRef | null;
  viaApp: number | null;
  ownApp: boolean;
};
/** Every label change of a Ticket in the order the origin reports, from a COMPLETE read only (an unavailable one proves nothing). */
export type LabelHistoryObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      ticket: GitHubTicketRef;
      completeness: 'complete';
      events: LabelEvent[];
      /** Every closing and reopening of the issue, in the same order (the authorship of a `not_planned` closing). */
      closures: ClosureEvent[];
      limitations: string[];
    }
  | TrackerUnavailable;

/**
 * One write of a Triage publication on a GitHub issue. The comment body is sent as given (the Control composes it with the
 * request's marker); labels change by relative operation, never by replacing the set; the closing is always `not_planned`.
 */
export type TriageWrite =
  { kind: 'comment'; body: string } | { kind: 'add-label'; label: string } | { kind: 'remove-label'; label: string } | { kind: 'close'; reason: 'not_planned' };
/**
 * `accepted`: the origin answered success, which proves nothing until a read shows the effect. `failed`: nothing was applied. `unknown`:
 * the write may have been applied; read the Ticket before anything else.
 */
export type TriageWriteResult =
  | { kind: 'accepted'; observedAt: string; comment?: { commentId: number; url: string } }
  | { kind: 'failed'; observedAt: string; code: string; waitSeconds?: number; nextStep: string }
  | { kind: 'unknown'; observedAt: string; code: string; nextStep: string };

/** The identity of the GitHub issue the Factory created for one Retro Candidate, in the repository of its Ticket source. */
export type RetroIssueRef = { repository: string; repositoryId: number; number: number; url: string };
/**
 * The issues of the repository carrying the Retro label whose body's first line is the Candidate's marker. A complete listing, never a
 * partial one; every match is reported, and the caller links the lowest-numbered issue deterministically when there are duplicates.
 */
export type RetroIssueSearch =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      completeness: 'complete';
      issues: RetroIssueRef[];
      limitations: string[];
    }
  | TrackerUnavailable;
/** One Retro issue as the memory of a Retro reads it: its Ticket identity, title, state, closing reason and recency order. */
export type RetroIssueMemoryFact = {
  ticket: GitHubTicketRef;
  title: string | null;
  state: 'open' | 'closed';
  /** GitHub's reason for the closing (`completed`, `not_planned`, ...): null when open or when GitHub sent none. */
  stateReason: string | null;
  /** Recency order of the listing: the issue number (higher is more recent). */
  order: number;
};
/**
 * The issues of the repository carrying its Retro label, the most recent first, one bounded page: the memory of a Retrospector. A complete
 * listing or unavailable; never a partial listing inside an observation.
 */
export type RetroIssueMemoryListing =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      completeness: 'complete';
      issues: RetroIssueMemoryFact[];
      limitations: string[];
    }
  | TrackerUnavailable;
/** The issue one Retro Candidate becomes: its marker is the first line of `body`, and its labels the Retro and Triage request labels. */
export type RetroIssueWrite = { candidateId: string; title: string; body: string; labels: readonly string[] };
/**
 * `created`: the origin answered the creation and the issue carries the Candidate's marker. `failed`: nothing was created (GitHub refused it
 * before creating, or the local refusal). `unknown`: the issue may exist; find the marker before any new creation.
 */
export type RetroIssueResult =
  | { kind: 'created'; observedAt: string; issue: RetroIssueRef; revocation: TokenRevocation }
  | { kind: 'failed'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; revocation?: TokenRevocation }
  | { kind: 'unknown'; observedAt: string; code: string; nextStep: string; revocation?: TokenRevocation };

/** Author of an input, discriminated by provider (GitHub keeps its untagged `{id, login, type}`). */
export type TrackerCommentAuthor = CommentAuthorRef | JiraCommentAuthor;
/** Read position of inputs, discriminated by provider: GitHub = highest comment id (unchanged), Jira = {@link JiraInputCursor}. */
export type InputCursor = number | JiraInputCursor;

/** Per-provider shapes of the common tracker contract. A provider never simulates another's capability (no GitHub remote links). */
export type TrackerContracts = {
  github: {
    scope: GitHubTrackerScope;
    ticket: GitHubTicketRef;
    candidates: CandidateObservation;
    observation: TicketObservation;
    blockers: DependencyGraphObservation;
    inputs: InputsObservation;
    cursor: number;
    search: QuestionSearch;
    comments: TicketCommentsObservation;
    text: TicketTextObservation;
    result: CommentResult;
    access: AccessDiagnostic;
    labels: LabelHistoryObservation;
    triageWrite: TriageWrite;
  };
  jira: {
    scope: JiraTrackerScope;
    ticket: JiraTicketRef;
    candidates: JiraCandidateObservation;
    observation: JiraTicketObservation;
    blockers: JiraBlockersObservation;
    inputs: JiraInputsObservation;
    cursor: JiraInputCursor;
    search: JiraQuestionSearch;
    comments: JiraCommentListing;
    text: JiraTicketContent;
    result: JiraCommentResult;
    access: JiraAccessDiagnostic;
    labels: JiraLabelHistoryObservation;
    triageWrite: JiraTriageWrite;
  };
};

/** The Dependency port: a Ticket's direct Dependencies as the neutral observation the Control judges, whatever the tracker. */
export interface DependencyReads<P extends TrackerKind = 'github'> {
  readDependencies(ticket: TrackerContracts[P]['ticket']): Promise<DependencyObservation>;
}

/**
 * Common contract of a Ticket origin, typed per provider: the Control selects the adapter by the Ticket's persisted `tracker`, never by the
 * destination repository. Defaults to GitHub so existing consumers read unchanged.
 */
export interface IssueTracker<P extends TrackerKind = 'github'> {
  checkAccess(scope: TrackerContracts[P]['scope'] | (P extends 'github' ? DependencyScope : never)): Promise<TrackerContracts[P]['access']>;
  listCandidates(scope: TrackerContracts[P]['scope']): Promise<TrackerContracts[P]['candidates']>;
  readTicket(ticket: TrackerContracts[P]['ticket']): Promise<TrackerContracts[P]['observation']>;
  /** GitHub: native blocked_by graph. Jira: visible "is blocked by" neighbours. Neither substitutes for the other. */
  readDependencyGraph(ticket: TrackerContracts[P]['ticket']): Promise<TrackerContracts[P]['blockers']>;
  /** The Ticket's label changes (GitHub timeline, Jira changelog): the origin's evidence of a withdrawal and re-application. */
  readLabelHistory?(ticket: TrackerContracts[P]['ticket']): Promise<TrackerContracts[P]['labels']>;
  readInputs(ticket: TrackerContracts[P]['ticket'], cursor: TrackerContracts[P]['cursor'] | null): Promise<TrackerContracts[P]['inputs']>;
  findQuestion(ticket: TrackerContracts[P]['ticket'], questionId: string): Promise<TrackerContracts[P]['search']>;
  postComment(ticket: TrackerContracts[P]['ticket'], comment: QuestionComment, effect: CommentEffect): Promise<TrackerContracts[P]['result']>;
  /** Ticket 23: comments of THIS installation's App carrying the reply marker; several candidates are reported, never chosen. */
  findReply?(ticket: TrackerContracts[P]['ticket'], replyId: string): Promise<TrackerContracts[P]['search']>;
  /** GitHub only: comments of THIS installation's App carrying the Notice marker; several candidates are reported, never chosen. */
  findNotice?(ticket: TrackerContracts[P]['ticket'], noticeId: string): Promise<TrackerContracts[P]['search']>;
  /** GitHub only: comments of THIS installation's App carrying the Claim marker; several candidates are reported, never chosen. */
  findClaim?(ticket: TrackerContracts[P]['ticket'], claimId: string): Promise<TrackerContracts[P]['search']>;
  /** GitHub only: comments of THIS installation's App carrying the Nota do Builder marker; several candidates are reported, never chosen. */
  findNote?(ticket: TrackerContracts[P]['ticket'], noteId: string): Promise<TrackerContracts[P]['search']>;
  /**
   * GitHub only: the Incorporation report as ONE comment on the Work's own pull request (GitHub's issue comment endpoint serves pull requests)
   * or on its Ticket, under the Notice's grant. Never retried; `unknown` means it may exist: discover before any new POST.
   */
  postReport?(target: ReportTarget, report: ReportComment, effect: ReportEffect): Promise<CommentResult>;
  /**
   * GitHub only: the issues of a repository carrying its Retro label whose body's first line is the Candidate's marker. Complete listing or
   * unavailable; never proves absence from a partial read.
   */
  findRetroIssue?(scope: GitHubTrackerScope, retroLabel: string, candidateId: string): Promise<RetroIssueSearch>;
  /**
   * GitHub only: the issues of a repository carrying its Retro label, open and closed, the most recent first, one bounded page: the memory
   * of a Retrospector. Read-only (`tracker-read`: metadata and issues read, no write grant).
   */
  listRetroIssues?(scope: GitHubTrackerScope, retroLabel: string): Promise<RetroIssueMemoryListing>;
  /**
   * GitHub only: the issue of one Retro Candidate, under one fresh single-use `retro-publish` grant of that repository (missing labels
   * created first), revoked right after. Never retried; `unknown` means it may exist: find the marker before any new creation.
   */
  createRetroIssue?(scope: GitHubTrackerScope, issue: RetroIssueWrite): Promise<RetroIssueResult>;
  /** GitHub only: comments of THIS installation's App carrying the report marker on the target; several candidates are reported, never chosen. */
  findReport?(target: ReportTarget, reportId: string): Promise<QuestionSearch>;
  /**
   * Every comment of the Ticket with what the origin says of its author, for whoever composes the Ticket text. GitHub only
   * (the Jira adapter serves it by `JiraComments.listComments`); a tracker without it delivers no Ticket text and no Work starts on it.
   */
  readTicketComments?(ticket: TrackerContracts[P]['ticket']): Promise<TrackerContracts[P]['comments']>;
  /**
   * One write of a Triage publication. The adapter sends it and reports what the origin answered; it never decides an
   * outcome, and a write it accepted is confirmed only by a later read.
   */
  writeTriage?(ticket: TrackerContracts[P]['ticket'], write: TrackerContracts[P]['triageWrite']): Promise<TriageWriteResult>;
  /**
   * The admission label taken off the Ticket at the end of the cycle of Work `workId` (GitHub: under its own write grant; Jira: one edit
   * marked in the changelog by that Work). Same reporting as `writeTriage`.
   */
  removeAdmissionLabel?(ticket: TrackerContracts[P]['ticket'], label: string, workId: string): Promise<TriageWriteResult>;
  /** Title and body of a GitHub Ticket for the Triager's first prompt (a Card's text is `JiraContentReads.readTicketContent`). */
  readTicketText?(ticket: TrackerContracts[P]['ticket']): Promise<TrackerContracts[P]['text']>;
}

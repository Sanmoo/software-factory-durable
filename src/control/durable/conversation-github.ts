import type { CommentResult, IssueTracker, QuestionSearch, ReportTarget } from '../../issue-tracker/index.js';
import type { ConversationRead, ConversationSent } from '../rules/conversation.js';
import { githubWaitDefaultSeconds } from '../rules/github-wait.js';
import { questionCommentBody } from '../rules/questions.js';
import { builderNoteCommentBody } from '../rules/builder-notes.js';
import { sameCommentText } from '../rules/triage-publication.js';
import type { ConversationAdapter, ConversationComment, ConversationDestination } from './conversation.js';

// What GitHub gives the conversation on an issue or a pull request. A comment is the factory's when this installation's App wrote it under
// the comment's marker (the tracker adapter adds the marker on the send and recognises it on the read); its text after the marker says
// whether somebody edited it. A read GitHub refused for the factory's credential is denied; any other unavailable read is incomplete.

/** GitHub documents no size for an issue comment; the adapter sends up to 60,000 characters, the marker line included. */
const githubCommentLimit = 60000 - 100;

type GitHubTracker = Pick<IssueTracker, 'postComment' | 'findClaim' | 'findQuestion' | 'findNotice' | 'findReply' | 'findReport' | 'postReport' | 'findNote'>;

/**
 * GitHub's own wait (its rate limit or Retry-After), which holds the next send and is never a failure; a rate limit without a window waits the
 * default one. A transport that did not answer is a failure like any other: the factory's growing wait counts it.
 */
const waitOf = (failure: { code: string; waitSeconds?: number | undefined }) =>
  failure.waitSeconds ? { waitSeconds: failure.waitSeconds } : failure.code === 'GITHUB_RATE_LIMITED' ? { waitSeconds: githubWaitDefaultSeconds } : {};

type Target = ConversationDestination & { tracker: 'github' };
/** How one kind of comment is searched and sent on GitHub, under its own marker; undefined when the tracker composes none for the target. */
type Marked = {
  find(target: Target, id: string): Promise<QuestionSearch> | undefined;
  post(target: Target, comment: ConversationComment): Promise<CommentResult> | undefined;
};

/** The report's target on GitHub: its own pull request, or the Ticket. */
const reportTarget = (target: Target): ReportTarget => ('kind' in target ? target : { kind: 'ticket', ticket: target });
/** Only a report goes to a pull request: every other kind is on the Ticket. */
const onTicket = <T>(target: Target, act: (ticket: Exclude<Target, { kind: 'pull-request' }>) => T) => ('kind' in target ? undefined : act(target));

function markedKinds(tracker: GitHubTracker): Partial<Record<ConversationComment['kind'], Marked>> {
  // A refused admission's Notice is a Notice on GitHub, under the Notice's marker.
  const notice: Marked = {
    find: (target, id) => onTicket(target, ticket => tracker.findNotice?.(ticket, id)),
    post: (target, { id, effectId, body }) =>
      onTicket(target, ticket => tracker.postComment(ticket, { kind: 'notice', noticeId: id, body }, { effectId, noticeId: id })),
  };
  return {
    claim: {
      find: (target, id) => onTicket(target, ticket => tracker.findClaim?.(ticket, id)),
      post: (target, { id, effectId, body }) =>
        onTicket(target, ticket => tracker.postComment(ticket, { kind: 'claim', claimId: id, body }, { effectId, claimId: id })),
    },
    question: {
      find: (target, id) => onTicket(target, ticket => tracker.findQuestion(ticket, id)),
      post: (target, { id, effectId, body }) =>
        onTicket(target, ticket => tracker.postComment(ticket, { kind: 'question', questionId: id, body }, { effectId, questionId: id })),
    },
    note: {
      find: (target, id) => onTicket(target, ticket => tracker.findNote?.(ticket, id)),
      post: (target, { id, effectId, body }) =>
        onTicket(target, ticket => tracker.postComment(ticket, { kind: 'note', noteId: id, body }, { effectId, noteId: id })),
    },
    notice,
    refusal: notice,
    reply: {
      find: (target, id) => onTicket(target, ticket => tracker.findReply?.(ticket, id)),
      post: (target, { id, effectId, body }) =>
        onTicket(target, ticket => tracker.postComment(ticket, { kind: 'reply', replyId: id, body }, { effectId, replyId: id })),
    },
    report: {
      find: (target, id) => tracker.findReport?.(reportTarget(target), id),
      post: (target, { id, effectId, body }) => tracker.postReport?.(reportTarget(target), { reportId: id, body }, { effectId, reportId: id }),
    },
  };
}

function readOf(search: QuestionSearch, body: string): ConversationRead {
  if (search.kind !== 'observed') {
    if (search.code === 'GITHUB_ACCESS_DENIED') return { kind: 'denied', code: search.code };
    return { kind: 'incomplete', code: search.code, ...(search.waitSeconds ? { waitSeconds: search.waitSeconds } : {}) };
  }
  return {
    kind: 'complete',
    copies: search.candidates.map(copy => ({ comment: { commentId: copy.commentId, url: copy.url }, exact: sameCommentText(copy.body, body) })),
  };
}
function sentOf(result: CommentResult): ConversationSent {
  if (result.kind === 'published') return { kind: 'accepted' };
  if (result.kind === 'unknown') return { kind: 'unknown', code: result.code };
  return { kind: 'failed', code: result.code, ...waitOf(result) };
}

export function githubConversation(tracker: GitHubTracker): ConversationAdapter {
  const kinds = markedKinds(tracker);
  return {
    commentLimit: githubCommentLimit,
    format: 'markdown',
    async read(destination, comment) {
      const search = destination.tracker === 'github' ? kinds[comment.kind]?.find(destination, comment.id) : undefined;
      if (!search) return { kind: 'incomplete', code: 'CONVERSATION_READ_NOT_COMPOSED' };
      return readOf(await search, comment.body);
    },
    async send(destination, comment) {
      const sent = destination.tracker === 'github' ? kinds[comment.kind]?.post(destination, comment) : undefined;
      if (!sent) return { kind: 'failed', code: 'CONVERSATION_SEND_NOT_COMPOSED' };
      return sentOf(await sent);
    },
    questionBody: questionCommentBody,
    noteBody: ({ workId, executionId, text }) => builderNoteCommentBody({ workId, executionId, text }),
  };
}

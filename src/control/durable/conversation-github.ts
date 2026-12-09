import type { CommentResult, IssueTracker, QuestionSearch, ReportTarget } from '../../issue-tracker/index.js';
import type { ConversationRead, ConversationSent } from '../rules/conversation.js';
import { githubWaitDefaultSeconds, isGitHubWait } from '../rules/github-wait.js';
import { questionCommentBody } from '../rules/questions.js';
import { sameCommentText } from '../rules/triage-publication.js';
import type { ConversationAdapter, ConversationComment, ConversationDestination } from './conversation.js';

// What GitHub gives the conversation on an issue or a pull request. A comment is the factory's when this installation's App wrote it under
// the comment's marker (the tracker adapter adds the marker on the send and recognises it on the read); its text after the marker says
// whether somebody edited it. A read GitHub refused for the factory's credential is denied; any other unavailable read is incomplete.

/** GitHub documents no size for an issue comment; the adapter sends up to 60,000 characters, the marker line included. */
const githubCommentLimit = 60000 - 100;

type GitHubTracker = Pick<IssueTracker, 'postComment' | 'findClaim' | 'findQuestion' | 'findNotice' | 'findReply' | 'findReport' | 'postReport'>;

/** GitHub's own wait (its rate limit), which holds the next send and is never a failure; a refusal without a window waits the default one. */
const waitOf = (failure: { code: string; waitSeconds?: number | undefined }) =>
  failure.waitSeconds ? { waitSeconds: failure.waitSeconds } : isGitHubWait(failure.code) ? { waitSeconds: githubWaitDefaultSeconds } : {};

/** The report's target on GitHub: its own pull request, or the Ticket. */
const reportTarget = (destination: ConversationDestination & { tracker: 'github' }): ReportTarget =>
  'kind' in destination ? destination : { kind: 'ticket', ticket: destination };

/** The marked search of the comment's kind on its destination; null when the tracker composes none for it. */
function find(tracker: GitHubTracker, destination: ConversationDestination & { tracker: 'github' }, comment: ConversationComment) {
  if (comment.kind === 'report') return tracker.findReport?.(reportTarget(destination), comment.id) ?? null;
  if ('kind' in destination) return null;
  if (comment.kind === 'question') return tracker.findQuestion(destination, comment.id);
  // A refused admission's Notice is a Notice on GitHub, under the Notice's marker.
  const search = { claim: tracker.findClaim, notice: tracker.findNotice, refusal: tracker.findNotice, reply: tracker.findReply }[comment.kind as string];
  return search?.call(tracker, destination, comment.id) ?? null;
}
/** ONE POST of the comment under its kind's marker; null when the tracker composes none for it. */
function post(tracker: GitHubTracker, destination: ConversationDestination & { tracker: 'github' }, comment: ConversationComment) {
  const { id, effectId, body } = comment;
  if (comment.kind === 'report') return tracker.postReport?.(reportTarget(destination), { reportId: id, body }, { effectId, reportId: id }) ?? null;
  if ('kind' in destination) return null;
  if (comment.kind === 'question') return tracker.postComment(destination, { kind: 'question', questionId: id, body }, { effectId, questionId: id });
  if (comment.kind === 'claim') return tracker.postComment(destination, { kind: 'claim', claimId: id, body }, { effectId, claimId: id });
  if (comment.kind === 'notice' || comment.kind === 'refusal')
    return tracker.postComment(destination, { kind: 'notice', noticeId: id, body }, { effectId, noticeId: id });
  if (comment.kind === 'reply') return tracker.postComment(destination, { kind: 'reply', replyId: id, body }, { effectId, replyId: id });
  return null;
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
  return {
    commentLimit: githubCommentLimit,
    format: 'markdown',
    async read(destination, comment) {
      const search = destination.tracker === 'github' ? find(tracker, destination, comment) : null;
      if (!search) return { kind: 'incomplete', code: 'CONVERSATION_READ_NOT_COMPOSED' };
      return readOf(await search, comment.body);
    },
    async send(destination, comment) {
      const sent = destination.tracker === 'github' ? post(tracker, destination, comment) : null;
      if (!sent) return { kind: 'failed', code: 'CONVERSATION_SEND_NOT_COMPOSED' };
      return sentOf(await sent);
    },
    questionBody: questionCommentBody,
  };
}

import type { IssueTracker } from '../../issue-tracker/index.js';
import { githubWaitDefaultSeconds, isGitHubWait } from '../rules/github-wait.js';
import { sameCommentText } from '../rules/triage-publication.js';
import type { ConversationAdapter, ConversationComment } from './conversation.js';

// What GitHub gives the conversation on an issue. A comment is the factory's when this installation's App wrote it under the
// comment's marker (the tracker adapter adds the marker on the send and recognises it on the read); its text after the marker says
// whether somebody edited it. A read GitHub refused for the factory's credential is denied; any other unavailable read is incomplete.

/** GitHub documents no size for an issue comment; the adapter sends up to 60,000 characters, the marker line included. */
const githubCommentLimit = 60000 - 100;

type Tracker = Pick<IssueTracker, 'findClaim' | 'findQuestion' | 'postComment'>;
type Destination = Parameters<IssueTracker['postComment']>[0];

/** GitHub's own wait (its rate limit), which holds the next send and is never a failure; a refusal without a window waits the default one. */
const waitOf = (failure: { code: string; waitSeconds?: number | undefined }) =>
  failure.waitSeconds ? { waitSeconds: failure.waitSeconds } : isGitHubWait(failure.code) ? { waitSeconds: githubWaitDefaultSeconds } : {};

/** The marked comments of the comment's reference on the destination. */
function find(tracker: Tracker, destination: Destination, comment: ConversationComment) {
  if (comment.kind === 'question') return tracker.findQuestion(destination, comment.id);
  return tracker.findClaim ? tracker.findClaim(destination, comment.id) : null;
}
/** ONE POST of the comment under its marker. */
function post(tracker: Tracker, destination: Destination, comment: ConversationComment) {
  const { id, effectId, body } = comment;
  if (comment.kind === 'question') return tracker.postComment(destination, { kind: 'question', questionId: id, body }, { effectId, questionId: id });
  return tracker.postComment(destination, { kind: 'claim', claimId: id, body }, { effectId, claimId: id });
}

export function githubConversation(tracker: Tracker): ConversationAdapter {
  return {
    commentLimit: githubCommentLimit,
    format: 'markdown',
    async read(destination, comment) {
      const search = destination.tracker === 'github' ? await find(tracker, destination, comment) : null;
      if (!search) return { kind: 'incomplete', code: 'CONVERSATION_READ_NOT_COMPOSED' };
      if (search.kind !== 'observed') {
        if (search.code === 'GITHUB_ACCESS_DENIED') return { kind: 'denied', code: search.code };
        return { kind: 'incomplete', code: search.code, ...(search.waitSeconds ? { waitSeconds: search.waitSeconds } : {}) };
      }
      return {
        kind: 'complete',
        copies: search.candidates.map(copy => ({ comment: { commentId: copy.commentId, url: copy.url }, exact: sameCommentText(copy.body, comment.body) })),
      };
    },
    async send(destination, comment) {
      if (destination.tracker !== 'github') return { kind: 'failed', code: 'CONVERSATION_SEND_NOT_COMPOSED' };
      const result = await post(tracker, destination, comment);
      if (result.kind === 'published') return { kind: 'accepted' };
      if (result.kind === 'unknown') return { kind: 'unknown', code: result.code };
      return { kind: 'failed', code: result.code, ...waitOf(result) };
    },
  };
}

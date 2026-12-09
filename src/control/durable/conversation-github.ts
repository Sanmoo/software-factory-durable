import type { IssueTracker } from '../../issue-tracker/index.js';
import { sameCommentText } from '../rules/triage-publication.js';
import type { ConversationAdapter } from './conversation.js';

// What GitHub gives the conversation on an issue. A comment is the factory's when this installation's App wrote it under the
// comment's marker (the tracker adapter adds the marker on the send and recognises it on the read); its text after the marker says
// whether somebody edited it. A read GitHub refused for the factory's credential is denied; any other unavailable read is incomplete.

/** GitHub documents no size for an issue comment; the adapter sends up to 60,000 characters, the marker line included. */
const githubCommentLimit = 60000 - 100;

export function githubConversation(tracker: Pick<IssueTracker, 'findClaim' | 'postComment'>): ConversationAdapter {
  return {
    commentLimit: githubCommentLimit,
    format: 'markdown',
    async read(destination, comment) {
      if (destination.tracker !== 'github' || !tracker.findClaim) return { kind: 'incomplete', code: 'CONVERSATION_READ_NOT_COMPOSED' };
      const search = await tracker.findClaim(destination, comment.id);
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
      const result = await tracker.postComment(
        destination,
        { kind: 'claim', claimId: comment.id, body: comment.body },
        { effectId: comment.effectId, claimId: comment.id },
      );
      if (result.kind === 'published') return { kind: 'accepted' };
      if (result.kind === 'unknown') return { kind: 'unknown', code: result.code };
      return { kind: 'failed', code: result.code, ...(result.waitSeconds ? { waitSeconds: result.waitSeconds } : {}) };
    },
  };
}

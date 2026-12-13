import type { JiraOriginTracker } from '../types.js';
import {
  claimComment,
  deliveryReportComment,
  headedComment,
  incorporationReportComment,
  ledBy,
  workNoticeComment,
  type FactoryCommentContent,
} from '../rules/jira-notices.js';
import { cardStep, jiraQuestionBody, questionContent } from '../rules/jira-conversation.js';
import type { ConversationAdapter, ConversationComment, QuestionText } from './conversation.js';

// What Jira gives the conversation on a Card. The text of every comment this adapter composes is sent as ADF, one paragraph per line, led
// by the reserved header that names the comment's short reference (`[Software Factory · Reivindicação R-17]`); a comment whose text is
// written by an agent is sent converted instead, and its projection is what a read shows. Jira has no marker the factory alone can write:
// a comment is the factory's when the factory's account wrote it under that header, and exact when the text read back is the projection of
// the ADF the send carries and nobody restricted it. A read Jira refused for the factory's account is denied; any other unavailable read,
// or an account not read, is incomplete.

/** The header and lines of each kind of comment this adapter composes, as the Card shows them. */
const contents: Partial<Record<ConversationComment['kind'], (ref: string, body: string) => FactoryCommentContent>> = {
  claim: (ref, body) => claimComment({ ref, body }),
  question: questionContent,
  notice: (ref, body) => workNoticeComment({ ref, body }),
  refusal: (ref, body) => headedComment('Impedimento', { ref, body }),
  reply: (ref, body) => headedComment('Orientação', { ref, body }),
  cancellation: (ref, body) => headedComment('Cancelamento', { ref, body }),
  report: (ref, body) => incorporationReportComment({ ref, body }),
  note: (ref, body) => headedComment('Nota do Builder', { ref, body }),
  delivery: (ref, body) => deliveryReportComment({ ref, body }),
};
/** A Question's text below its header: plain paragraphs in the Card's syntax (`/factory q<n>:`), once its short reference is fixed. */
function questionBody({ questionId, question, context, ref }: QuestionText) {
  return ref ? jiraQuestionBody({ ref, question: cardStep(question, questionId, ref), context }) : '';
}
/** Characters of a comment under its reserved header: Jira holds 32,767, and the header line takes its share. */
const commentLimitUnderHeader = 32767 - 100;
/** One paragraph per line, and the adapter reads back at most 2,000 blocks of a comment: a comment not read back is never recognised. */
const jiraCommentMaxLines = 1900 - 1;

export function jiraConversation(tracker: Pick<JiraOriginTracker, 'listComments' | 'publishComment' | 'commentText' | 'readAccount'>): ConversationAdapter {
  const accounts = new Map<string, string>();
  async function account(siteId: string): Promise<{ accountId: string } | { code: string }> {
    const known = accounts.get(siteId);
    if (known) return { accountId: known };
    const observed = await tracker.readAccount(siteId);
    if (observed.kind !== 'observed') return { code: observed.code };
    accounts.set(siteId, observed.accountId);
    return { accountId: observed.accountId };
  }
  return {
    commentLimit: commentLimitUnderHeader,
    commentMaxLines: jiraCommentMaxLines,
    format: 'adf',
    referenced: true,
    async read(destination, comment) {
      const content = contents[comment.kind];
      if (destination.tracker !== 'jira' || !content) return { kind: 'incomplete', code: 'CONVERSATION_READ_NOT_COMPOSED' };
      if (!comment.ref) return { kind: 'incomplete', code: 'CONVERSATION_REFERENCE_MISSING' };
      const listing = await tracker.listComments(destination);
      if (listing.kind !== 'observed') {
        if (listing.code === 'JIRA_FORBIDDEN') return { kind: 'denied', code: listing.code };
        return { kind: 'incomplete', code: listing.code, ...(listing.waitSeconds ? { waitSeconds: listing.waitSeconds } : {}) };
      }
      const own = await account(destination.siteId);
      if ('code' in own) return { kind: 'incomplete', code: own.code };
      const { header, lines } = content(comment.ref, comment.body);
      // A copy is exact when its text is the one the send shows on the Card, which is the projection of the ADF it would carry.
      const text = tracker.commentText({ lines });
      return {
        kind: 'complete',
        copies: listing.comments
          .filter(item => item.authorAccountId === own.accountId && item.text !== null && ledBy(item.text, header))
          .map(item => ({
            comment: { commentId: item.commentId, url: `${destination.url}?focusedCommentId=${item.commentId}` },
            exact: item.text === text && !item.restricted,
            createdAt: item.createdAt,
          })),
      };
    },
    async send(destination, comment) {
      const content = contents[comment.kind];
      if (destination.tracker !== 'jira' || !content) return { kind: 'failed', code: 'CONVERSATION_SEND_NOT_COMPOSED' };
      if (!comment.ref) return { kind: 'failed', code: 'CONVERSATION_REFERENCE_MISSING' };
      const result = await tracker.publishComment(destination, { lines: content(comment.ref, comment.body).lines });
      if (result.kind === 'published') {
        if (result.authorAccountId) accounts.set(destination.siteId, result.authorAccountId);
        return { kind: 'accepted' };
      }
      if (result.kind === 'unknown') return { kind: 'unknown', code: result.code };
      return { kind: 'failed', code: result.code, ...(result.waitSeconds ? { waitSeconds: result.waitSeconds } : {}) };
    },
    questionBody,
    noteBody: ({ text }) => text,
  };
}

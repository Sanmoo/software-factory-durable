import { works } from './admission.js';
import type { JiraCommentOwner } from './jira-comments.js';

// A Question of a Jira Work is published on its origin Card through the conversation seam (`conversation.ts`), like a GitHub one.

/** Owners of the conversation effects for the single Jira comment desk: a guidance reply is posted while its Work exists. */
export const jiraConversationOwners: { reply: JiraCommentOwner } = {
  reply: {
    async wanted(tx, effect) {
      if (effect.purpose.kind !== 'reply') return 'wait';
      return (await tx.doc(works, effect.purpose.workId, null)).work ? 'post' : 'withdraw';
    },
  },
};

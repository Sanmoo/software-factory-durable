import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { claimOwed } from '../rules/claims.js';
import { claimComment } from '../rules/jira-notices.js';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import { intendJiraComment, jiraComments, type JiraCommentOwner } from './jira-comments.js';
import { mirroringOwner } from './notices.js';
import type { Session } from './store.js';

/**
 * The publication transitions of the Work's Claim, as a Notice's. Before the attempt the Work is read again: a Claim whose Work ended or
 * whose label left is `withdrawn` and never sent.
 */
export async function recordClaimPublication(session: Session, work_id: string, update: ReplyUpdate): Promise<string> {
  return session.commit(async tx => {
    const work: WorkRecord | null = (await tx.doc(works, work_id, null)).work;
    const claim = work?.claim;
    if (!work || !claim) return 'stale';
    const at = new Date().toISOString();
    const sendable = claim.publication.state === 'intended' || claim.publication.state === 'failed';
    if (update.kind === 'begin' && sendable && !claimOwed(work)) {
      Object.assign(claim.publication, { state: 'withdrawn', updatedAt: at });
      return 'withdrawn';
    }
    return commentTransition(claim.publication, update, at);
  }, BACKGROUND_CONTEXT);
}

/**
 * The Claims of Jira Works: a Claim still `intended` and without a Jira comment is, in one commit, intended as a recoverable comment on
 * its origin Card (published by the Jira comment desk pass that follows), or `withdrawn` when the Work no longer owes it.
 */
export async function prepareJiraClaims(session: Session, readWorks: () => Promise<WorkRecord[]>) {
  for (const listed of await readWorks()) {
    if (listed.ticket.tracker !== 'jira' || listed.claim?.publication.state !== 'intended') continue;
    await session.commit(async tx => {
      const work: WorkRecord | null = (await tx.doc(works, listed.work_id, null)).work;
      const claim = work?.claim;
      if (!work || work.ticket.tracker !== 'jira' || claim?.publication.state !== 'intended') return;
      const effects = Object.values((await tx.doc(jiraComments)).effects);
      if (effects.some(effect => effect.purpose.kind === 'claim' && effect.purpose.workId === work.work_id)) return;
      if (!claimOwed(work)) {
        Object.assign(claim.publication, { state: 'withdrawn', updatedAt: new Date().toISOString() });
        return;
      }
      await intendJiraComment(tx, {
        destination: work.ticket,
        purpose: { kind: 'claim', workId: work.work_id },
        refPrefix: 'R',
        sequenced: true,
        content: ref => claimComment({ ref, body: claim.body }),
      });
    }, BACKGROUND_CONTEXT);
  }
}

/**
 * Owner of the Claims on Jira Cards: posted while the Work still owes it (re-read before each attempt), withdrawn otherwise; its state is
 * mirrored on the Work's Claim. A refusal is retried by the desk with its bounded backoff, never abandoned.
 */
export const jiraClaimOwner: JiraCommentOwner = mirroringOwner(async (tx, effect) => {
  if (effect.purpose.kind !== 'claim') return null;
  const work: WorkRecord | null = (await tx.doc(works, effect.purpose.workId, null)).work;
  return work?.claim ? { publication: work.claim.publication, owed: () => claimOwed(work) } : null;
});

import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { claimOwed } from '../rules/claims.js';
import type { WorkClaim } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import type { Session } from './store.js';

/** A Claim still to publish or to discover: intended, failed (retried on each pass), or in doubt after an attempt. */
export const claimPending = (claim: WorkClaim | null | undefined): claim is WorkClaim =>
  Boolean(claim) && claim!.publication.state !== 'published' && claim!.publication.state !== 'withdrawn';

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

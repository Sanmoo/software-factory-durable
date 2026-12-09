import type { UnpublishedClaimView, WorkClaim, WorkView } from '../types.js';
import { conversationPending } from './conversation.js';

// Pure rules of the Claim on a Ticket: the comment the factory publishes when it admits a Ticket as a Work, saying it works on it while the
// admission label is there. One per Work, recorded at admission and published through the conversation seam. No I/O, clock or storage.

export type ClaimFacts = Pick<WorkView, 'result' | 'authorization' | 'cancellation'>;

/** The fixed text of the Claim, with the admission label of the Ticket's source as its admission read it. */
export function claimBody(work: Pick<ClaimFacts, 'authorization'>): string {
  const label = work.authorization.basis.label.name.replaceAll('`', "'");
  return `The Software Factory took this Ticket and works on it while it has the label \`${label}\`. To take it away from the Software Factory, remove the label.`;
}

/**
 * Whether a recorded Claim is still to be published, read again before each attempt: not once the Work ended, a read found the Ticket
 * without its label, or the operator is cancelling it. A Claim no longer owed is withdrawn and never sent.
 */
export function claimOwed(work: ClaimFacts): boolean {
  if (work.result === 'delivered' || work.result === 'cancelled') return false;
  return !work.authorization.withdrawal && !work.cancellation;
}

/** A Claim still to publish or to decide: intended, attempting, uncertain, conflicting or failed. */
export const claimPending = (claim: WorkClaim | null | undefined): claim is WorkClaim => conversationPending(claim?.publication);

const unpublishedNextStep = {
  failed: (code: string) =>
    `The factory could not publish the Claim on the Ticket (${code}) and sends it again, with a growing wait, while the Work exists: ` +
    "check the factory's credential and permission to comment on the tracker, and the tracker's availability.",
  uncertain: (code: string) =>
    `The Claim may be on the Ticket (${code}): the factory reads the Ticket again before anything else, and sends the Claim again only ` +
    'when a complete read shows none.',
  conflict: (code: string) =>
    `The factory sends nothing more for the Claim (${code}): the Ticket has several copies of it, an edited copy, or the tracker denied ` +
    "the read. Inspect the Ticket's comments and remove the extra or edited copy, or restore the factory's access to read them.",
};

/**
 * The Claim the factory could not publish yet, for the operator to see: refused (and while it is sent again), in doubt after a send, or in
 * conflict, until it is published or withdrawn with its Work. Not an Impediment: the Work goes on, and the factory keeps at it while the Work exists.
 */
export function unpublishedClaim(claim: WorkClaim | null | undefined): UnpublishedClaimView | null {
  if (!claim) return null;
  const { state, code, failures } = claim.publication;
  if (state === 'published' || state === 'withdrawn' || code === null) return null;
  // A Claim sent again after a failure stays shown until a read publishes it.
  if (state === 'intended' || state === 'attempting')
    return failures > 0 ? { state, code, owner: 'operator', failures, nextStep: unpublishedNextStep.failed(code) } : null;
  return { state, code, owner: 'operator', failures, nextStep: unpublishedNextStep[state](code) };
}

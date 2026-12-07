import type { UnpublishedClaimView, WorkClaim, WorkView } from '../types.js';

// Pure rules of the Claim on a Ticket: the comment the factory publishes when it admits a Ticket as a Work, saying it works on it while the
// admission label is there. One per Work, recorded at admission; the factory never reads it back. No I/O, clock or storage.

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

/** A Claim still to publish or to discover: intended, failed (retried on each pass), or in doubt after an attempt. */
export const claimPending = (claim: WorkClaim | null | undefined): claim is WorkClaim =>
  !!claim && claim.publication.state !== 'published' && claim.publication.state !== 'withdrawn';

/**
 * The Claim the factory tried and could not publish, for the operator to see: from its first failure until it is published, or withdrawn
 * with its Work. Not an Impediment: the Work goes on, and the factory retries on each pass while the Work exists.
 */
export function unpublishedClaim(claim: WorkClaim | null | undefined): UnpublishedClaimView | null {
  if (!claimPending(claim)) return null;
  const publication = claim.publication;
  // Jira does not count failures on the Work (its desk does), so a `failed` state is enough.
  if ((publication.failures === 0 && publication.state !== 'failed') || publication.code === null) return null;
  return {
    code: publication.code,
    owner: 'operator',
    failures: publication.failures,
    nextStep:
      `The factory could not publish the Claim on the Ticket (${publication.code}) and retries it on each pass while the Work exists: ` +
      "check the factory's credential and permission to comment on the tracker, and the tracker's availability.",
  };
}

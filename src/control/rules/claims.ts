import type { WorkView } from '../types.js';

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

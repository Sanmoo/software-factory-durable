import type { PublicationView, ReconciliationView } from '../types.js';

// Pure rules of the state of a reconciliation of the Work branch: which one is in force. No I/O, clock or randomness.

/** A reconciliation not started yet: an incorporation the Factory queued by itself, or one an operator's answer authorized. */
export const awaitingExecution = (reconciliation: Pick<ReconciliationView, 'state'>) =>
  reconciliation.state === 'queued' || reconciliation.state === 'authorized';
/** The reconciliation in force (one concrete divergence: an incorporation, or an authorized discard), if any. */
export const reconciliationInForce = (publication: Pick<PublicationView, 'reconciliation'>) => {
  const reconciliation = publication.reconciliation ?? null;
  return reconciliation && (awaitingExecution(reconciliation) || reconciliation.state === 'executing') ? reconciliation : null;
};

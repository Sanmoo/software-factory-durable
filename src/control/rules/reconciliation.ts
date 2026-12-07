import type { DivergenceView, PublicationView, ReconciliationView, WorkView } from '../types.js';
import { impediment } from './impediment-owner.js';

// Pure rules of the reconciliation of the Work branch with what others pushed onto it: which reconciliation is in force and which tip its
// publication leases, the incorporation the Factory starts by itself for a human change or a commit its own head lost, and the block of a
// lost commit an upgraded record holds. No I/O, clock or randomness: callers supply every fact, the instant included.

/** A reconciliation not started yet: an incorporation the Factory queued by itself, or, in an older record, one an answer authorized. */
export const awaitingExecution = (reconciliation: Pick<ReconciliationView, 'state'>) =>
  reconciliation.state === 'queued' || reconciliation.state === 'authorized';
/** The reconciliation in force (one concrete divergence: an incorporation, or the discard an older record authorized), if any. */
export const reconciliationInForce = (publication: Pick<PublicationView, 'reconciliation'>) => {
  const reconciliation = publication.reconciliation ?? null;
  return reconciliation && (awaitingExecution(reconciliation) || reconciliation.state === 'executing') ? reconciliation : null;
};

/** The Impediment of a Work whose own head lost a commit someone else pushed, in a record the upgrade converted (`blockLostCommit`). */
export const reconciliationImpediment = 'HUMAN_CHANGE_RECONCILIATION';

type Publication = Pick<PublicationView, 'state' | 'nextStep' | 'updatedAt' | 'reconciliation' | 'divergences'>;
type Work = Pick<WorkView, 'queue' | 'impediments' | 'history'>;
type Detected = Pick<DivergenceView, 'divergenceId' | 'current' | 'expected'>;
/** The later of two instants (ISO): a record dated by an earlier fact never moves its last update back. */
export const latest = (at: string, updatedAt: string) => (at > updatedAt ? at : updatedAt);

/**
 * The incorporation of one human change, recorded with its detection: the reconciliation in force for exactly that remote tip and a
 * reconciliation Execution queued for it. Nothing is asked; the Work's normal Execution budget pays for it.
 */
export function queueIncorporation(work: Work, publication: Publication, divergence: Detected, at: string, executionId: string | null) {
  publication.reconciliation = {
    divergenceId: divergence.divergenceId,
    mode: 'incorporate',
    authorizedRemote: divergence.current,
    expected: JSON.parse(JSON.stringify(divergence.expected)) as Detected['expected'],
    authorizedAt: at,
    state: 'queued',
    executionId: null,
  };
  Object.assign(publication, {
    state: 'reconciling',
    updatedAt: latest(at, publication.updatedAt),
    nextStep:
      `The branch holds commits the Factory did not make (${divergence.current}): a reconciliation Execution incorporates exactly that tip ` +
      '(human commits preserved, reviewed again), then the result is published with a lease on it. A later remote change is incorporated the same way.',
  });
  work.queue = { ...work.queue, pending: true };
  work.history.push({
    at,
    event: 'reconciliation-queued',
    origin: 'controller-publication',
    executionId,
    detail: `${divergence.divergenceId}:${divergence.current}`,
  });
}

/** What the developer does when the Factory's own head lost a commit someone else pushed. */
export const lostCommitStep = (tip: string) =>
  `The Factory's own head does not preserve ${tip}, a commit someone else pushed: nothing is linked or written. To keep it, push it back ` +
  'onto the branch (for example merge it again): the Factory then incorporates it like any human change. To drop it, push it back and revert ' +
  'it, or force-push the branch yourself.';

/**
 * A lost commit of a divergence Question the upgrade withdrew blocks the Work, without a Question: the divergence stays recorded
 * (`blocked`), the Impediment names what the developer does, and the branch is read again until it changes. `since`: when the block began.
 */
export function blockLostCommit(work: Work, publication: Publication, divergence: DivergenceView, at: string, executionId: string | null) {
  const nextStep = lostCommitStep(divergence.current);
  divergence.state = 'blocked';
  Object.assign(publication, { state: 'diverged', updatedAt: latest(at, publication.updatedAt), nextStep });
  const others = work.impediments.filter(item => item.code !== reconciliationImpediment);
  work.impediments = [...others, impediment({ code: reconciliationImpediment, scope: 'work', since: at, nextStep })];
  work.history.push({
    at,
    event: 'publication-commit-lost',
    origin: 'controller-publication',
    executionId,
    detail: `${divergence.divergenceId}:${divergence.current}`,
  });
}

/** The divergence a lost commit blocks the Work on, while it does. */
export const lostCommitBlock = (publication: Pick<PublicationView, 'state' | 'divergences'> | null | undefined) => {
  const divergence = publication?.state === 'diverged' ? publication.divergences?.at(-1) : undefined;
  return divergence?.state === 'blocked' ? divergence : null;
};
/** The divergence a reconciliation incorporates, as the publication records it (undefined: no reconciliation, or it is not recorded). */
export const reconciliationDivergence = <T extends Pick<DivergenceView, 'divergenceId'>>(
  publication: { divergences?: readonly T[] | null | undefined } | null | undefined,
  reconciliation: Pick<ReconciliationView, 'divergenceId'> | null | undefined,
) => (reconciliation ? publication?.divergences?.find(item => item.divergenceId === reconciliation.divergenceId) : undefined);
/** A human commit the Factory's own head lost (its own head is recorded as the local result): fetched by its SHA, then incorporated. */
export const lostCommit = <T extends Partial<Pick<DivergenceView, 'kind' | 'local'>>>(
  divergence: T | null | undefined,
): divergence is T & { kind: 'lost'; local: string } => divergence?.kind === 'lost' && Boolean(divergence.local);
/** The lost human commit the reconciliation incorporates again (the Factory's own head no longer contains it), if it is one. */
export const lostReconciliation = (publication: Pick<PublicationView, 'reconciliation' | 'divergences'>) => {
  const divergence = reconciliationDivergence(publication, publication.reconciliation);
  return lostCommit(divergence) ? divergence.current : null;
};
/** The reconciliation that incorporated a lost human `commit` again failed: nothing it could do brought the commit back. */
export const reincorporationFailed = (publication: Pick<PublicationView, 'reconciliation' | 'divergences'>, commit: string) =>
  publication.reconciliation?.state === 'failed' && lostReconciliation(publication) === commit;
/**
 * The tip the publication of the reconciliation in force leases: the human tip it incorporates or discards, or, when the Factory's own
 * head lost a human commit, that own head (origin still holds it; the lost commit is fetched by its SHA and incorporated on top of it).
 */
export const reconciliationLease = (publication: Pick<PublicationView, 'reconciliation' | 'divergences'>) => {
  const inForce = reconciliationInForce(publication);
  if (!inForce) return null;
  const divergence = reconciliationDivergence(publication, inForce);
  return lostCommit(divergence) ? divergence.local : inForce.authorizedRemote;
};
/**
 * The reconciliation a basis that produced nothing publishable settles as failed: the one in force (not concluded) for the basis's own
 * divergence, over an earlier verified result; with `lostOnly`, only one that incorporates a lost human commit again. Null otherwise.
 */
export function failingReconciliation(
  publication: Pick<PublicationView, 'reconciliation' | 'divergences' | 'verified'> | null | undefined,
  divergenceId: string | undefined,
  lostOnly: boolean,
) {
  const reconciliation = publication?.verified ? reconciliationInForce(publication) : null;
  if (!publication || !reconciliation || reconciliation.divergenceId !== divergenceId) return null;
  return !lostOnly || lostReconciliation(publication) ? reconciliation : null;
}

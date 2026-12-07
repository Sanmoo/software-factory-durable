import type { DivergenceView, PublicationView, ReconciliationView, WorkView } from '../types.js';
import { impediment } from './impediment-owner.js';

// Pure rules of the reconciliation of the Work branch with what others pushed onto it: which reconciliation is in force, the incorporation
// the Factory starts by itself for a human change, and the block of a commit its own head lost. No I/O, clock or randomness: callers supply
// every fact, the instant included.

/** A reconciliation not started yet: an incorporation the Factory queued by itself, or, in an older record, one an answer authorized. */
export const awaitingExecution = (reconciliation: Pick<ReconciliationView, 'state'>) =>
  reconciliation.state === 'queued' || reconciliation.state === 'authorized';
/** The reconciliation in force (one concrete divergence: an incorporation, or the discard an older record authorized), if any. */
export const reconciliationInForce = (publication: Pick<PublicationView, 'reconciliation'>) => {
  const reconciliation = publication.reconciliation ?? null;
  return reconciliation && (awaitingExecution(reconciliation) || reconciliation.state === 'executing') ? reconciliation : null;
};

/** The Impediment of a Work whose own head lost a commit someone else pushed. */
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
 * A lost commit blocks the Work, without a Question: the divergence stays recorded (`blocked`), the Impediment names what the developer
 * does, and the branch is read again until it changes. `since`: when the block began.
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

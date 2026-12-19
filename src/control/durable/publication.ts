import { impediment } from '../rules/impediment-owner.js';
import { createHash, randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  ControlInput,
  ControlReceipt,
  DescriptionGateView,
  DivergenceView,
  ExecutionView,
  GateCorrectionView,
  PublicationDiscovery,
  PublicationView,
  SessionRef,
} from '../types.js';
import {
  failingReconciliation,
  lostCommit,
  lostCommitBlock,
  queueIncorporation,
  reconciliationDivergence,
  reconciliationImpediment,
  reconciliationInForce,
} from '../rules/reconciliation.js';
import {
  descriptionCheck,
  descriptionReviewOf,
  descriptionVisualEvidenceOf,
  incompleteDiscoveryStep,
  type DescriptionTicket,
  guestEffectOutOfScope,
  publicationAttempted,
  basisMarker,
  publicationMarkerOf,
  workMarker,
  markerCorrection,
  publicationStep,
  headMovedByOthers,
  publishableContent,
  liveBasisRecoverable,
  refActivityIncompletePrefix,
  correctableOnGitHub,
  reevaluableReasons,
  unfetchableCommits,
  unincorporableLostCommit,
  liveBlockUnread,
  reevaluationEligibility,
  reevaluationGuidance,
  undecidedRead,
  unpublishedBeforeStop,
  unpublishedBeforeStopStep,
  verifiedHeadOnOrigin,
  type DiscoveryDecision,
} from '../rules/publication.js';
import { retryOrCancelStep } from '../rules/feedback.js';
import { reviewIncompleteStepOf } from '../rules/recovery.js';
import { notPublishableImpediment } from '../rules/dependencies.js';
import { nothingToPublish, nothingToPublishImpediment, nothingToPublishReason, nothingToPublishStep } from '../rules/nothing-to-publish.js';
import { nextWorkflowPatch, pendingWorkflowPatch, withWorkflowPatchImpediment } from '../rules/workflow-patch.js';
import { linkRequest } from './admission.js';
import { allOf, currentExecution, guardedChange, loadWork, openCurrentWork, reconcilableWork, workExists, type WorkRecord } from './work-record.js';
import { requestIn } from './documents.js';
import { withdrawFactoryQuestion } from './questions.js';
import { applyRecoveryRequest } from './recovery-request.js';
import { desireJiraLink } from './jira-links.js';
import { intendIncorporationReport } from './incorporation-reports.js';
import type { Session } from './store.js';

// Durable commits of ticket 14's publication dimension (spec §3.3/§9.1). Every remote observation happens OUTSIDE these commits; each
// commit re-checks that the Work, its basis and the Execution it observed are still the same before recording anything.

/** Appends one entry to the Work history of the publication dimension (the publication, Stack and Base steps share this origin). */
export const publicationHistory = (
  work: WorkRecord,
  event: Extract<WorkRecord['history'][number], { origin: 'controller-publication' }>['event'],
  executionId: string | null,
  detail: string,
) => work.history.push({ at: new Date().toISOString(), event, origin: 'controller-publication', executionId, detail: detail.slice(0, 512) });
const history = publicationHistory;
const executions = (work: WorkRecord) => [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])];
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
export const publicationImpediment = 'PUBLICATION_BLOCKED';
export const guestEffectImpediment = 'GUEST_EFFECT_OUT_OF_SCOPE';
/** Ticket 21: the own PR's base was changed outside the Factory: no continuation until it is restored. */
export const baseChangeImpediment = 'BASE_TARGET_CHANGED';
/** The own PR's base changed outside the Factory: the block, with a next step that follows whether that base is still in the repository. */
function recordBaseChange(
  work: WorkRecord,
  publication: PublicationView,
  decision: Extract<DiscoveryDecision, { outcome: 'base-changed' }>,
  observedAt: string,
  at: string,
) {
  publication.state = 'base-changed';
  const absent = decision.fromAbsent ? { fromAbsent: true as const } : {};
  publication.baseChange = { from: decision.from, to: decision.to, observedAt, pullRequest: decision.pullRequest.number, ...absent };
  publication.nextStep = baseChangeStep(work.work_id, decision);
  const existing = work.impediments.find(item => item.code === baseChangeImpediment);
  if (existing) existing.nextStep = publication.nextStep;
  else work.impediments.push(impediment({ code: baseChangeImpediment, scope: 'work', since: at, nextStep: publication.nextStep }));
}
/** The next step of that block: restoring the base while its branch exists, never once it is gone from the repository. */
function baseChangeStep(work_id: string, change: { pullRequest: { number: number }; from: string; to: string; fromAbsent?: true }) {
  const changed = `The own pull request #${change.pullRequest.number} now targets ${change.to} instead of ${change.from} (changed outside the Factory).`;
  if (change.fromAbsent)
    return (
      `${changed} ${change.from} is no longer in the repository, so that base cannot be restored and nothing continues on ${change.to}: the ` +
      `developer cancels the Work by removing the admission label from the Ticket, or the operator with \`factory cancel ${work_id}\` (then \`factory new\`).`
    );
  return (
    `${changed} Nothing continues until its base is restored to ${change.from} on GitHub (re-read every cycle); a different base needs a ` +
    'configuration decision of the operator.'
  );
}
/**
 * The developer's `continue` had the remote read again and the read decides nothing either: the Work comes back as one operational recovery
 * (its new verified result is published anew). A block only by an unexpected branch or pull request is corrected on GitHub instead.
 */
function recoverUndecided(work: WorkRecord, reevaluation: { reason: string } | null, reasons: readonly string[], outOfScope: readonly string[], at: string) {
  const code = publicationImpediment;
  if (reevaluation?.reason !== `question-continue:${code}` || outOfScope.length || reevaluableReasons(reasons) || work.result !== 'open') return;
  work.impediments = work.impediments.filter(item => item.code !== code);
  applyRecoveryRequest(work, { executionId: work.execution?.executionId ?? null, code, at, reason: `question-continue:${code}` });
}
/**
 * The operator's pending re-evaluation, by the read it asked for. An incomplete read decides nothing: the block and its reasons stay, and
 * the re-evaluation stays pending (read again on a later cycle).
 */
function settleReevaluation(
  work: WorkRecord,
  reevaluation: NonNullable<Publication['reevaluation']>,
  decision: DiscoveryDecision,
  read: { repeated: boolean; executionId: string | null; at: string },
): 'undecided' | 'settled' {
  if (decision.outcome === 'incomplete' || decision.outcome === 'held') {
    if (!read.repeated)
      history(work, 'publication-discovery-incomplete', read.executionId, `reevaluation:${reevaluation.request_id}:${decision.reasons.join(',')}`);
    return 'undecided';
  }
  const blocked = decision.outcome === 'blocked';
  Object.assign(reevaluation, { settledAt: read.at, outcome: decision.outcome, reasons: [...decision.reasons], state: blocked ? 'still-blocked' : 'accepted' });
  history(
    work,
    'publication-reevaluated',
    read.executionId,
    `${reevaluation.request_id}:${reevaluation.state}:${blocked ? decision.reasons.join(',') : decision.outcome}`,
  );
  return 'settled';
}
/** A read that decided a block: its impediments are this read's, and anything but another block applies as a discovery after the attempt would. */
function liftDecidedBlock(work: WorkRecord, publication: Publication, outcome: DiscoveryDecision['outcome']) {
  work.impediments = work.impediments.filter(item => item.code !== publicationImpediment && item.code !== guestEffectImpediment);
  if (outcome !== 'blocked') publication.state = 'awaiting-discovery';
}
/** A pass over a block corrected on GitHub that finds it as it was, or decides nothing: nothing changes. */
const blockAsItWas = (correcting: boolean, decision: DiscoveryDecision, publication: Publication) =>
  correcting &&
  (decision.outcome === 'incomplete' ||
    decision.outcome === 'held' ||
    (decision.outcome === 'blocked' && JSON.stringify(decision.reasons) === JSON.stringify(publication.reasons)));
/** A read that changes nothing for a lost commit's block: undecided, or the same commit still lost. */
const lostAsItWas = (lost: DivergenceView | null, decision: DiscoveryDecision) =>
  lost !== null &&
  (decision.outcome === 'incomplete' ||
    decision.outcome === 'held' ||
    (decision.outcome === 'diverged' && decision.kind === 'lost' && decision.current === lost.current));
/**
 * The branch changed since the Factory's own head lost a commit (someone pushed it back, or pushed something else): the block lifts and the
 * read decides as any other. The lost commit stays required at linking, so a new own head must contain it.
 */
function liftLostBlock(work: WorkRecord, publication: Publication, lost: DivergenceView, at: string, executionId: string | null) {
  Object.assign(lost, { state: 'superseded', resolvedAt: at });
  work.impediments = work.impediments.filter(item => item.code !== reconciliationImpediment);
  publication.state = 'awaiting-discovery';
  history(work, 'publication-block-lifted', executionId, `lost:${lost.current}`);
}
/**
 * The reconciliation in force covered exactly the publication of `head`: it is consumed and its divergence resolved (a later change needs a
 * new evaluation). A human commit the Factory's own head had lost is back in `head`, as Control's preservation check established. Null when
 * no reconciliation was in force.
 */
function concludeReconciliation(work: WorkRecord, publication: Publication, head: string, at: string, executionId: string | null) {
  const inForce = reconciliationInForce(publication);
  if (!inForce) return null;
  inForce.state = 'consumed';
  const divergence = reconciliationDivergence(publication, inForce);
  if (divergence) Object.assign(divergence, { state: 'resolved', resolvedAt: divergence.resolvedAt ?? at });
  if (lostCommit(divergence)) history(work, 'human-commit-reincorporated', executionId, `${divergence.current}->${head}`);
  return inForce;
}
/** The history of a block: the block itself (a re-evaluation records its own), and each lost human commit it names as impossible to fetch. */
function blockHistory(work: WorkRecord, reevaluated: boolean, reasons: readonly string[], executionId: string | null) {
  if (!reevaluated) history(work, 'publication-blocked', executionId, reasons.join(','));
  for (const commit of unfetchableCommits(reasons)) history(work, 'human-commit-unfetchable', executionId, commit);
}
/** What a block by a pass that reached its reading limit says: how far the pass read, and that no unread ref is named as a change. */
const readingLimitStep = (reasons: readonly string[]) => {
  const shortfalls = reasons.filter(reason => reason.startsWith(refActivityIncompletePrefix)).map(reason => reason.slice(refActivityIncompletePrefix.length));
  return shortfalls.length
    ? ` The reading limit of one pass was reached (${shortfalls.join(', ')} changed refs whose push activity was read): the refs beyond it are ` +
        'named by no unexpected change, since nothing was read of them.'
    : '';
};
/** The marker the own pull request's body must start with: the one of the reviewed head, also for a publication recorded before it was named. */
const ownMarker = (workId: string, publication: Pick<Publication, 'verified' | 'marker'>) => workMarker(workId, publication) ?? publication.marker;
/** Who corrects a block and how; where a new read may decide differently (another Work's own publication, a corrected marker) the command is named. */
function blockedNextStep(
  reasons: readonly string[],
  work: { workId: string; marker: string; base?: string },
  candidates: DiscoveryDecision['candidates'] = [],
) {
  const unfetchable = unfetchableCommits(reasons);
  if (unfetchable.length)
    return (
      `The Factory lost the human commit ${unfetchable.join(', ')} (its own head no longer contains it) and cannot fetch it by its SHA to ` +
      'incorporate it again: the developer pushes that commit to the Work branch again, and the Factory incorporates it (the remote is read again on each pass).'
    );
  return (
    `Publication is not repeated or adopted automatically (${reasons.join(', ')})` +
    (reevaluableReasons(reasons)
      ? ': the developer corrects it on GitHub.'
      : '. Operator must inspect the branch and pull requests on GitHub and decide explicitly.') +
    readingLimitStep(reasons) +
    reevaluationGuidance(reasons, work, candidates) +
    markerCorrection(reasons, work.marker)
  );
}
/** Re-derives, from the current publication, the Impediment of a refused publication without the Work's own PR. */
function syncNotPublishableImpediment(work: WorkRecord, at: string) {
  work.impediments = work.impediments.filter(item => item.code !== notPublishableImpediment && item.code !== nothingToPublishImpediment);
  const publication = work.publication;
  if (publication?.state !== 'not-publishable' || publication.pullRequest || work.result !== 'open') return;
  // A result with no difference from its base is not an unverified one: it has its own code and asks no Question.
  if (publication.reasons.includes(nothingToPublishReason)) {
    work.impediments.push(impediment({ code: nothingToPublishImpediment, scope: 'work', since: at, nextStep: nothingToPublishStep(work.work_id) }));
    return;
  }
  const incomplete = reviewIncompleteStepOf(work);
  work.impediments.push(
    impediment({
      code: notPublishableImpediment,
      scope: 'work',
      since: at,
      nextStep:
        `Nothing was published and the Work has no own pull request: the Execution content is not verified (${publication.reasons.join(', ')}). ` +
        (incomplete ? `${incomplete} Otherwise, to try again with an instruction, ` : 'To try again with an instruction, ') +
        `${retryOrCancelStep(work.work_id)}.`,
    }),
  );
}
/**
 * A Work whose publication is blocked, and whose basis Execution ended with a final capture that has no difference from its base, has
 * nothing to publish: the block is lifted for `NOTHING_TO_PUBLISH`, without reading the remote, pushing or opening a pull request. Whether
 * the publication was settled.
 */
export function settleNothingToPublish(work: WorkRecord, at: string): boolean {
  const publication = work.publication;
  const basis = publication ? executions(work).find(item => item.executionId === publication.basisExecutionId) : undefined;
  if (!publication || publication.state !== 'blocked' || publication.pullRequest || !basis || basis.request.publication || !nothingToPublish(basis)) return false;
  Object.assign(publication, {
    state: 'not-publishable',
    verified: null,
    expectedRemote: null,
    requestedAt: null,
    refsBefore: null,
    update: null,
    reasons: [nothingToPublishReason],
    reevaluation: null,
    nextStep: nothingToPublishStep(work.work_id),
    updatedAt: at,
  });
  work.impediments = work.impediments.filter(item => item.code !== publicationImpediment && item.code !== guestEffectImpediment);
  syncNotPublishableImpediment(work, at);
  history(work, 'publication-evaluated', publication.basisExecutionId, `not-publishable:${nothingToPublishReason}`);
  return true;
}
/**
 * The Workflow patch of the publication after a new basis: a verified basis reads it from its final capture (a new patch, or the workflow
 * change the branch received after it); an unverified one changes nothing.
 */
const workflowPatchOf = (earlier: WorkRecord['publication'], basis: ExecutionView, verified: boolean, at: string) =>
  verified
    ? nextWorkflowPatch(earlier?.workflowPatch, { executionId: basis.executionId, summary: basis.review?.rounds.at(-1)?.handoff.summary ?? null }, at)
    : (earlier?.workflowPatch ?? null);
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
/** `reconcile`: the discovery/observation commits, also allowed on a cancelled or closed-unmerged Work (review MED: never a request/advance). */
// Ticket 25: a cancelled Work's attempted publication is still reconciled (publicationStep gates what may happen to it).
const onWork = <T>(session: Session, work_id: string, change: (work: WorkRecord, tx: Tx) => T | Promise<T>, reconcile = false) =>
  guardedChange(session, work_id, reconcile ? reconcilableWork : openCurrentWork, change);

/**
 * A reconciliation that produced nothing publishable (e.g. FETCH_HEAD was another tip, the tip was not preserved) settles its authorization
 * as FAILED with the reasons; the earlier verified result and expectation stay, and the branch is evaluated again — a new divergence when
 * it still diverges, a Block when the commit it incorporated again was lost. Never a stalled `executing` authorization. Null when the basis is
 * not such a reconciliation.
 */
function settleFailedReconciliation(
  work: WorkRecord,
  basis: ExecutionView,
  decision: ReturnType<typeof publishableContent>,
  basisExecutionId: string,
  lostOnly = false,
): PublicationView | null {
  if (decision.ok) return null;
  const earlier = work.publication;
  const reconciliation = failingReconciliation(earlier, basis.request.reconciliation?.divergenceId, lostOnly);
  if (!earlier || !reconciliation) return null;
  Object.assign(reconciliation, { state: 'failed', failure: decision.reasons.slice(0, 16) });
  Object.assign(earlier, {
    state: 'awaiting-discovery',
    basisExecutionId,
    reasons: ['RECONCILIATION_FAILED', ...decision.reasons.slice(0, 15)],
    updatedAt: new Date().toISOString(),
    nextStep:
      `The reconciliation Execution ${basisExecutionId} produced nothing publishable (${decision.reasons.join(', ')}); the earlier verified result is kept and the ` +
      'branch is evaluated again (a new divergence when it still diverges).',
  });
  history(work, 'reconciliation-failed', basisExecutionId, decision.reasons.join(',').slice(0, 400));
  return copy(earlier);
}

/**
 * Records the publication basis of a NEW completed implementation Execution: `awaiting-discovery` with the verified content (ticket 13's
 * verification) or `not-publishable` with its reasons. Never requests anything by itself: the discovery decides.
 */
export async function evaluatePublication(session: Session, work_id: string, basisExecutionId: string): Promise<PublicationView | 'stale'> {
  return onWork(session, work_id, work => {
    const step = publicationStep(work);
    const basis = executions(work).find(item => item.executionId === basisExecutionId);
    if (step.kind !== 'evaluate' || step.basisExecutionId !== basisExecutionId || !basis) return 'stale' as const;
    const decision = publishableContent(basis);
    const now = new Date().toISOString();
    const earlier = work.publication ?? null;
    const failed = settleFailedReconciliation(work, basis, decision, basisExecutionId);
    if (failed) return failed;
    // Attempts, linked heads and the linked own PR survive a new basis: an attempted head is never requested again, and a later verified
    // head updates the same own PR instead of creating another.
    work.publication = {
      state: decision.ok ? 'awaiting-discovery' : 'not-publishable',
      basisExecutionId,
      marker: basisMarker(work.work_id, decision),
      branch: basis.request.branch,
      base: basis.request.base,
      verified: decision.ok ? decision.verified : null,
      expectedRemote: null,
      requestedAt: null,
      pullRequest: earlier?.pullRequest ?? null,
      description: earlier?.description ?? null,
      discoveries: earlier?.discoveries ?? [],
      attempts: earlier?.attempts ?? [],
      linkedHeads: earlier?.linkedHeads ?? [],
      refsBefore: null,
      update: null,
      reasons: decision.ok ? [] : decision.reasons,
      // Ticket 21: divergences and the authorization in force survive a new basis (the reconciliation Execution's basis publishes under it).
      divergences: earlier?.divergences ?? [],
      reconciliation: earlier?.reconciliation ?? null,
      baseChange: earlier?.baseChange ?? null,
      workflowPatch: workflowPatchOf(earlier, basis, decision.ok, now),
      nextStep: decision.ok
        ? 'The own publication is discovered (Git remote + pull requests) before anything is requested.'
        : 'Nothing is published: the Execution content is not verified (reasons). A new verified Execution (correction/scope update) is needed.',
      updatedAt: now,
    };
    syncNotPublishableImpediment(work, now);
    work.impediments = withWorkflowPatchImpediment(work.impediments, work.publication.workflowPatch, now);
    history(
      work,
      'publication-evaluated',
      basisExecutionId,
      `${work.publication.state}${decision.ok ? `:${decision.verified.head}` : `:${decision.reasons.join(',')}`}`,
    );
    return copy(work.publication);
  });
}

/**
 * v2 ticket 06 (Operator decision 1A): the publication basis of a LIVE Execution, on a sandbox without a persistent disk. The Builder
 * activation completed and the verification was recorded, but the boot is still up: the verified commit exists only in its guest, so the
 * basis is evaluated NOW. `awaiting-discovery` with the verified content, or `not-publishable` with its reasons; nothing is requested here.
 */
export async function evaluateLivePublication(session: Session, work_id: string, executionId: string): Promise<PublicationView | 'stale'> {
  return onWork(session, work_id, work => {
    const basis = work.execution;
    if (
      !basis ||
      basis.executionId !== executionId ||
      !basis.request.publishInBoot ||
      basis.state !== 'started' ||
      basis.end ||
      work.publication?.basisExecutionId === executionId
    )
      return 'stale' as const;
    const decision = publishableContent(basis, { live: true });
    // A lost human commit its reconciliation could not bring back is settled as a failed reconciliation: the discovery in this boot then
    // blocks the Work, instead of a not-publishable basis whose recoveries would run the same reconciliation again.
    const failed = settleFailedReconciliation(work, basis, decision, executionId, true);
    if (failed) return failed;
    const now = new Date().toISOString();
    const earlier = work.publication;
    work.publication = {
      state: decision.ok ? 'awaiting-discovery' : 'not-publishable',
      basisExecutionId: executionId,
      marker: basisMarker(work.work_id, decision),
      branch: basis.request.branch,
      base: basis.request.base,
      verified: decision.ok ? decision.verified : null,
      expectedRemote: null,
      requestedAt: null,
      pullRequest: earlier?.pullRequest ?? null,
      description: earlier?.description ?? null,
      discoveries: earlier?.discoveries ?? [],
      attempts: earlier?.attempts ?? [],
      linkedHeads: earlier?.linkedHeads ?? [],
      refsBefore: null,
      update: null,
      reasons: decision.ok ? [] : decision.reasons,
      divergences: earlier?.divergences ?? [],
      reconciliation: earlier?.reconciliation ?? null,
      baseChange: earlier?.baseChange ?? null,
      workflowPatch: workflowPatchOf(earlier, basis, decision.ok, now),
      nextStep: decision.ok
        ? 'The own publication is discovered (Git remote + pull requests) before the Builder publishes in this same boot.'
        : 'Nothing is published: the Execution content is not verified (reasons). A new verified Execution (correction/scope update) is needed.',
      updatedAt: now,
    };
    syncNotPublishableImpediment(work, now);
    work.impediments = withWorkflowPatchImpediment(work.impediments, work.publication.workflowPatch, now);
    history(
      work,
      'publication-evaluated',
      executionId,
      `${work.publication.state}${decision.ok ? `:${decision.verified.head}` : `:${decision.reasons.join(',')}`}`,
    );
    return copy(work.publication);
  });
}

/**
 * v2 ticket 06: the same-boot publication activation is ATTEMPTED from this commit, before its worker is launched: the attempt is recorded
 * with the lease it carries and the Execution names the activation's own invocation. From now on only a discovery after cessation decides.
 */
export async function beginLivePublication(
  session: Session,
  work_id: string,
  executionId: string,
  invocationId: string,
): Promise<(NonNullable<ExecutionView['inBootPublication']> & { marker: string; base: string; verified: NonNullable<PublicationView['verified']> }) | 'stale'> {
  return onWork(session, work_id, work => {
    const execution = work.execution;
    const publication = work.publication;
    if (
      !execution ||
      execution.executionId !== executionId ||
      execution.state !== 'started' ||
      execution.end ||
      execution.inBootPublication ||
      !publication?.verified ||
      publication.state !== 'requested' ||
      publication.basisExecutionId !== executionId ||
      !publication.expectedRemote
    )
      return 'stale' as const;
    const at = new Date().toISOString();
    const head = publication.verified.head;
    execution.inBootPublication = {
      invocationId,
      head,
      branch: publication.branch,
      expectedRemote: { ...publication.expectedRemote },
      pullRequest: publication.update ?? null,
      requestedAt: at,
    };
    publication.attempts = [...(publication.attempts ?? []), { executionId, head, at, expectedRemote: { ...publication.expectedRemote } }].slice(-20);
    Object.assign(publication, {
      state: 'awaiting-discovery',
      updatedAt: at,
      nextStep: 'A publication activation was requested in the boot that verified the content: its effects are discovered after its cessation, never assumed.',
    });
    work.history.push({ at, event: 'publication-started', origin: 'controller-publication', executionId, detail: head });
    return {
      ...copy(execution.inBootPublication),
      marker: publicationMarkerOf(work.work_id, publication.verified),
      base: publication.base,
      verified: copy(publication.verified),
    };
  });
}

/** v2 ticket 06: how the same-boot publication activation ended (the worker's word; the publication itself is decided by discovery). */
export async function settleLivePublication(
  session: Session,
  work_id: string,
  executionId: string,
  outcome: { status: 'completed' | 'failure' | 'not-started'; code: string | null },
) {
  return onWork(session, work_id, work => {
    const execution = work.execution;
    if (!execution || execution.executionId !== executionId || !execution.inBootPublication || execution.inBootPublication.outcome) return 'stale' as const;
    execution.inBootPublication.outcome = { at: new Date().toISOString(), ...outcome };
    return 'recorded' as const;
  });
}

/**
 * The session the publication of the boot left, as the responses of its Description gate left it, recorded before the end of its Execution
 * as the end records the working session: its usage is the Work's, read by this reference and hash.
 */
export async function recordLivePublicationSession(session: Session, work_id: string, executionId: string, left: SessionRef) {
  return onWork(session, work_id, work => {
    const execution = work.execution;
    if (!execution || execution.executionId !== executionId || !execution.inBootPublication || execution.end) return 'stale' as const;
    execution.inBootPublication.session = copy(left);
    return 'recorded' as const;
  });
}

/** A live block that no longer applies: another basis or Execution, a publication past discovery, or one already attempted. */
function liveBlockStale(work: WorkRecord, publication: NonNullable<WorkRecord['publication']>, executionId: string) {
  return (
    publication.basisExecutionId !== executionId ||
    work.execution?.executionId !== executionId ||
    (publication.state !== 'awaiting-discovery' && publication.state !== 'requested') ||
    publicationAttempted(work)
  );
}
/** Acceptance finding A6: an undecided discovery read while the verified commit is already on the Work's own branch on `origin`. */
function undecidedWithHeadOnOrigin(work: WorkRecord, publication: NonNullable<WorkRecord['publication']>, reasons: string[]) {
  return publication.state === 'awaiting-discovery' && undecidedRead(reasons) && verifiedHeadOnOrigin(publication, work.preservation);
}

/**
 * v2 ticket 06: the live discovery could not decide (incomplete or held read) while the boot was up. Acceptance finding A6: when Control's own
 * evidence shows the verified commit on the Work's own branch on `origin`, nothing is lost with the boot — the publication stays awaiting
 * discovery and the ordinary discovery re-reads after cessation. Otherwise a later publication Execution would start from an `origin`
 * that may not have the commit: the publication is blocked explicitly instead of being queued (lifted by `liftLiveBlock`).
 */
export async function blockLivePublication(session: Session, work_id: string, executionId: string, reasons: string[]): Promise<PublicationView | 'stale'> {
  return onWork(session, work_id, work => {
    const publication = work.publication;
    if (!publication || liveBlockStale(work, publication, executionId)) return 'stale' as const;
    const at = new Date().toISOString();
    if (undecidedWithHeadOnOrigin(work, publication, reasons)) {
      Object.assign(publication, {
        updatedAt: at,
        nextStep:
          `The discovery read in the boot decided nothing (${reasons.join(', ')}), but the verified commit ${publication.verified?.head ?? ''} ` +
          'is on the Work branch on origin: nothing is blocked; the safe read is retried on later cycles and a complete read decides (only the pull request is missing).',
      });
      return copy(publication);
    }
    const nextStep = unpublishedBeforeStopStep(publication.verified?.head ?? '', reasons);
    Object.assign(publication, { state: 'blocked', reasons: [unpublishedBeforeStop, ...reasons].slice(0, 16), updatedAt: at, nextStep });
    if (!work.impediments.some(item => item.code === publicationImpediment))
      work.impediments.push(impediment({ code: publicationImpediment, scope: 'work', since: at, nextStep }));
    history(work, 'publication-blocked', executionId, publication.reasons.join(','));
    return copy(publication);
  });
}
/**
 * Acceptance finding A6 (inside the caller's commit): a live-basis block whose verified commit Control now knows to be on the Work's own
 * branch (`liveBasisRecoverable`) returns to `awaiting-discovery` with the reasons of the undecided read. Nothing is requested here: the
 * ordinary discovery after cessation re-reads the remote and applies the rule in full. `by`: what lifted it (history).
 */
export function liftLiveBlock(work: WorkRecord, at: string, by: string): boolean {
  const publication = work.publication;
  if (!publication || !liveBasisRecoverable(publication, work.preservation)) return false;
  Object.assign(publication, {
    state: 'awaiting-discovery',
    reasons: publication.reasons.filter(reason => reason !== unpublishedBeforeStop),
    updatedAt: at,
    nextStep:
      `The verified commit ${publication.verified?.head ?? ''} is on the Work branch on origin: the block is lifted and the own publication is discovered again ` +
      '(a complete read decides; only the pull request is missing).',
  });
  work.impediments = work.impediments.filter(item => item.code !== publicationImpediment);
  history(work, 'publication-block-lifted', work.execution?.executionId ?? null, `${by}:${publication.verified?.head ?? ''}`);
  return true;
}

/**
 * The publication activation is ATTEMPTED from its activation commit ("activation-requested", before any launch or receipt): from now on
 * only a discovery after cessation decides, and this verified head is never requested again, whatever happens to the receipt.
 */
export function markPublicationAttempt(work: WorkRecord, execution: ExecutionView, at: string) {
  const publication = work.publication;
  const request = execution.request.publication;
  if (!request || !publication || publication.state !== 'requested' || publication.basisExecutionId !== request.basisExecutionId) return;
  publication.attempts = [
    ...(publication.attempts ?? []),
    { executionId: execution.executionId, head: request.head, at, expectedRemote: { ...request.expectedRemote } },
  ].slice(-20);
  Object.assign(publication, {
    state: 'awaiting-discovery',
    updatedAt: at,
    nextStep: 'A publication activation was requested: its effects are discovered after its cessation, never assumed.',
  });
  work.history.push({ at, event: 'publication-started', origin: 'controller-publication', executionId: execution.executionId, detail: request.head });
}

const own = (pull: NonNullable<Extract<DiscoveryDecision, { outcome: 'linked' }>['pullRequest']>, at: string): NonNullable<PublicationView['pullRequest']> => ({
  pullRequestId: pull.pullRequestId,
  nodeId: pull.nodeId,
  number: pull.number,
  url: pull.url,
  state: pull.state,
  merged: pull.merged,
  draft: pull.draft,
  headRef: pull.headRef,
  headSha: pull.headSha,
  base: pull.baseRef,
  author: { ...pull.author },
  linkedAt: at,
  bodySha256: pull.body === null ? null : createHash('sha256').update(pull.body).digest('hex'),
});

/**
 * The effects of a publish-only session beyond its scope among the `reasons` of a block after an attempt, each recorded once as an
 * impediment for the operator; none before any attempt.
 */
function guestEffectBeyondScope(work: WorkRecord, reasons: readonly string[], at: string): string[] {
  const outOfScope = publicationAttempted(work) ? guestEffectOutOfScope(reasons) : [];
  if (outOfScope.length && !work.impediments.some(item => item.code === guestEffectImpediment))
    work.impediments.push(
      impediment({
        code: guestEffectImpediment,
        scope: 'work',
        since: at,
        nextStep:
          `The publish-only session's effects exceeded its scope (${outOfScope.join(', ')}): GitHub permissions cannot separate push from merge, so Control ` +
          'verified it after the activation. Nothing is repaired or repeated; operator must inspect the repository (refs, pull requests) and decide explicitly.',
      }),
    );
  return outOfScope;
}

/** An incomplete read repeated identically. #124: the own branch seen where it was unknown is new evidence (`verifiedHeadOnOrigin`). */
const sameIncomplete = (previous: PublicationDiscovery | undefined, decision: DiscoveryDecision, branch: PublicationDiscovery['branch']) =>
  decision.outcome === 'incomplete' &&
  previous?.outcome === 'incomplete' &&
  JSON.stringify(previous.reasons) === JSON.stringify(decision.reasons) &&
  JSON.stringify(previous.branch) === JSON.stringify(branch);

/**
 * Whether a discovery may record over the publication: it awaits one, its base changed, a block or a lost commit is read again (`rereading`),
 * or someone else pushed to its branch after it was published.
 */
const discoverable = (work: WorkRecord, publication: Publication, rereading: boolean) =>
  publication.state === 'awaiting-discovery' || publication.state === 'base-changed' || rereading || headMovedByOthers(work, publication);
/** The Visual evidence fact a discovery records, when Control read it. */
const visualEvidenceFact = (input: { visualEvidence?: PublicationDiscovery['visualEvidence'] }) =>
  input.visualEvidence ? { visualEvidence: copy(input.visualEvidence) } : {};
/**
 * Records one discovery decision. Applies only when the Work is still awaiting discovery for the SAME basis and the observed Execution is
 * still its current one (no activity started meanwhile). `linked`: the own PR is associated (opening never ends the Ticket/Work);
 * `absent`: publication requested through the queue with the observed lease expectation; `blocked`: explicit impediment, never repeated
 * automatically; `incomplete`: recorded, nothing decided.
 */
export async function recordDiscovery(
  session: Session,
  work_id: string,
  input: {
    basisExecutionId: string;
    executionId: string | null;
    trigger: PublicationDiscovery['trigger'];
    observedAt: string | null;
    branch: PublicationDiscovery['branch'];
    decision: DiscoveryDecision;
    /** v2 ticket 06: the discovery of a LIVE basis (same-boot publication): the Execution is running, nothing is queued. */ live?: boolean;
    /** What Control found at the Work's Visual evidence ref, when it read it. */
    visualEvidence?: PublicationDiscovery['visualEvidence'];
  } & DescriptionTicket,
): Promise<PublicationView | 'stale'> {
  return onWork(
    session,
    work_id,
    async (work, tx) => {
      const publication = work.publication;
      if (input.live) {
        const execution = work.execution;
        if (
          !publication ||
          publication.state !== 'awaiting-discovery' ||
          publication.basisExecutionId !== input.basisExecutionId ||
          !execution ||
          execution.executionId !== input.executionId ||
          execution.executionId !== input.basisExecutionId ||
          execution.state !== 'started' ||
          execution.end
        )
          return 'stale' as const;
      }
      // Ticket 61: a blocked publication is discovered again only for the operator's pending re-evaluation.
      const reevaluation = publication?.state === 'blocked' && publication.reevaluation?.state === 'pending' ? publication.reevaluation : null;
      const reread = !!publication && liveBlockUnread(publication);
      // A block corrected on GitHub is read again on every pass, with no request; so is a commit the own head lost, until it is pushed back.
      const correcting = !reevaluation && correctableOnGitHub(publication);
      const lost = lostCommitBlock(publication);
      if (
        !publication ||
        !discoverable(work, publication, Boolean(reevaluation || reread || correcting || lost)) ||
        publication.basisExecutionId !== input.basisExecutionId ||
        (work.execution?.executionId ?? null) !== input.executionId ||
        (!input.live && publicationStep(work).kind !== 'discover')
      )
        return 'stale' as const;
      // A lost commit whose reincorporation already failed is not queued again: the Work is blocked until the developer pushes it again.
      const decision = unincorporableLostCommit(input.decision, publication);
      if (blockAsItWas(correcting, decision, publication) || lostAsItWas(lost, decision)) return copy(publication);
      const at = new Date().toISOString();
      if (lost) liftLostBlock(work, publication, lost, at, input.executionId);
      const previous = publication.discoveries.at(-1);
      const repeated = sameIncomplete(previous, decision, input.branch);
      // Bounded: the latest 20 observations (an incomplete read repeated identically is counted once).
      if (!repeated)
        publication.discoveries = [
          ...publication.discoveries,
          {
            at,
            observedAt: input.observedAt,
            trigger: input.trigger,
            outcome: decision.outcome,
            reasons: [...decision.reasons],
            branch: copy(input.branch),
            candidates: copy(decision.candidates),
            ...visualEvidenceFact(input),
          },
        ].slice(-20);
      publication.updatedAt = at;
      // #124: the re-read of a live-basis block decides only whether the verified commit is on the own branch; the next discovery decides the rest.
      if (reread) {
        liftLiveBlock(work, at, 'discovery');
        return copy(publication);
      }
      if (reevaluation && settleReevaluation(work, reevaluation, decision, { repeated, executionId: input.executionId, at }) === 'undecided')
        return copy(publication);
      if (reevaluation || correcting) liftDecidedBlock(work, publication, decision.outcome);
      publication.reasons = [...decision.reasons];
      // Ticket 21: the changed base was restored (the linked own PR targets the Work's base again): the block lifts and the decision applies.
      if (publication.state === 'base-changed' && decision.outcome !== 'base-changed' && decision.outcome !== 'incomplete') {
        history(work, 'publication-base-restored', input.executionId, `${publication.baseChange?.to ?? '?'}->${publication.base}`);
        publication.baseChange = null;
        publication.state = 'awaiting-discovery';
        work.impediments = work.impediments.filter(item => item.code !== baseChangeImpediment);
        // Review MED (AC6): the restoring read never resumes the push. The next COMPLETE read re-evaluates everything (refs, base protection,
        // comparison, preservation); the verified content/reviews/instructions are bound to the same restored base, and checks are evaluated
        // again by ticket 15 on the head GitHub reports.
        publication.nextStep = `Base restored to ${publication.base}: nothing decided on this read; the next complete discovery re-evaluates before any write.`;
        return copy(publication);
      }
      const link = async (pull: Parameters<typeof own>[0]) => {
        publication.pullRequest = own(pull, at);
        publication.description = descriptionCheck(pull.body, {
          ...(input.card ? { workId: work.work_id, card: input.card } : { workId: work.work_id, ticketNumber: input.ticketNumber! }),
          ...descriptionReviewOf(publication),
          visualEvidence: descriptionVisualEvidenceOf(work.repository.repository, input.visualEvidence),
          workflowPatch: pendingWorkflowPatch(publication.workflowPatch),
        });
        work.pullRequest = { number: pull.number, url: pull.url };
        // Jira ticket 08 (spec §5): fixing the own PR (draft included) records, in THIS commit, the intent of the Work's link on its Card.
        await desireJiraLink(tx, { work, url: pull.url, desired: 'open' });
      };
      if (decision.outcome === 'linked') {
        await link(decision.pullRequest);
        publication.state = 'published';
        publication.linkedHeads = [...new Set([...(publication.linkedHeads ?? []), decision.pullRequest.headSha])].slice(-20);
        publication.nextStep = 'Own draft pull request linked. Opening it does not end the Ticket or the Work; readiness and human merge are separate.';
        history(work, 'publication-linked', input.executionId, `#${decision.pullRequest.number}:${decision.pullRequest.headSha}`);
        const concluded = concludeReconciliation(work, publication, decision.pullRequest.headSha, at, input.executionId);
        // The developer is told what happened to their push: recorded with the link, published once after it.
        if (concluded) intendIncorporationReport(work, concluded, decision.pullRequest.headSha);
      } else if (decision.outcome === 'absent' && work.result !== 'open') {
        // Cancelled / closed-unmerged: the attempted effect is reconciled, nothing is requested again.
        const code = work.result === 'cancelled' ? 'WORK_CANCELLED' : 'PULL_REQUEST_CLOSED_UNMERGED';
        Object.assign(publication, {
          state: 'not-publishable',
          reasons: [code],
          nextStep: `The publication attempt left no own pull request and the Work is ${work.result}: nothing is requested.`,
        });
        history(work, 'publication-evaluated', input.executionId, `not-publishable:${code}`);
      } else if (decision.outcome === 'absent') {
        Object.assign(publication, {
          state: 'requested',
          expectedRemote: decision.expectedRemote,
          requestedAt: at,
          refsBefore: decision.refs,
          update: decision.update?.number ?? null,
          nextStep: decision.recovery
            ? 'The attempt pushed the own branch (absent before the window) at exactly the verified head but no pull request exists: ONE publication ' +
              'activation is queued to create only the pull request (no push). Never repeated after it.'
            : decision.update
              ? `A later verified basis: a publication activation is queued to update the own pull request #${decision.update.number} (lease on its current head).`
              : 'No own publication exists (complete read): a publication activation of the Builder is queued with the observed lease expectation.',
        });
        // A live basis is published by its own running Execution: nothing enters the queue.
        if (!input.live) work.queue = { ...work.queue, pending: true };
        history(
          work,
          'publication-requested',
          input.executionId,
          `${decision.recovery ? `${decision.recovery}:` : ''}${decision.expectedRemote.state === 'absent' ? 'remote:absent' : `remote:${decision.expectedRemote.sha}`}`,
        );
      } else if (decision.outcome === 'blocked') {
        if (decision.pullRequest) await link(decision.pullRequest);
        publication.state = 'blocked';
        publication.nextStep = blockedNextStep(
          decision.reasons,
          { workId: work.work_id, marker: ownMarker(work.work_id, publication), base: publication.base },
          decision.candidates,
        );
        if (!work.impediments.some(item => item.code === publicationImpediment))
          work.impediments.push(impediment({ code: publicationImpediment, scope: 'work', since: at, nextStep: publication.nextStep }));
        const outOfScope = guestEffectBeyondScope(work, decision.reasons, at);
        blockHistory(work, reevaluation !== null, decision.reasons, input.executionId);
        recoverUndecided(work, reevaluation, decision.reasons, outOfScope, at);
      } else if (decision.outcome === 'diverged') {
        // Never a recapture of the remote tip as a new lease: the local result and the earlier expectation stay as they are. A reconciliation
        // in force for another tip is superseded, without a block: the newer human tip is incorporated in its place.
        supersedeReconciliation(work, publication, decision.current, input.executionId);
        const divergenceId = randomUUID();
        const facts: Omit<DivergenceView, 'questionId' | 'state' | 'resolvedAt' | 'answer'> = {
          divergenceId,
          detectedAt: at,
          trigger: decision.trigger,
          repository: work.repository.repository,
          branch: publication.branch,
          base: publication.base,
          pullRequest: { number: decision.pullRequest.number, url: decision.pullRequest.url },
          expected: copy(decision.expected),
          current: decision.current,
          local: publication.verified?.head ?? null,
          comparison: copy(decision.comparison),
          uncertainties: [...decision.uncertainties],
          proposal: 'incorporate',
          kind: decision.kind ?? 'change',
        };
        history(
          work,
          'publication-diverged',
          input.executionId,
          `${decision.trigger}:${decision.expected.state === 'present' ? decision.expected.sha : 'absent'}->${decision.current}`,
        );
        // Incorporated by the Factory without a Question: a reconciliation Execution is queued at once for a human change, and for a human
        // commit the Factory's own head lost, which it fetches by its SHA.
        const detected: DivergenceView = { ...facts, questionId: null, state: 'incorporating', resolvedAt: null, answer: null };
        publication.divergences = [...(publication.divergences ?? []), detected].slice(-10);
        // The recorded divergence (the document holds a copy of the detected one).
        queueIncorporation(work, publication, publication.divergences.at(-1)!, at, input.executionId);
      } else if (decision.outcome === 'base-changed') {
        if (publication.state !== 'base-changed') history(work, 'publication-base-changed', input.executionId, `${decision.from}->${decision.to}`);
        recordBaseChange(work, publication, decision, input.observedAt ?? at, at);
      } else if (decision.outcome === 'base-delivered') {
        // The attempt stays in `attempts` and in the history; nothing is requested again against the deleted branch.
        publication.baseDelivered = { head: publication.verified!.head, branch: publication.base, at };
        publication.nextStep =
          `The publication attempt left no pull request: the Base was delivered and its branch ${publication.base} deleted meanwhile. ` +
          'The Repair onto the trunk takes its place; nothing is asked.';
        history(work, 'publication-base-delivered', input.executionId, decision.reasons.join(','));
      } else if (decision.outcome === 'held') {
        publication.nextStep =
          "A pull request associated with this Ticket is not recognised as the Factory's own: it is neither adopted nor ignored, and nothing is " +
          'requested. Operator must decide on GitHub (handle the Ticket manually, or remove the association: edit the closing keyword/reference out of that pull request, ' +
          'or unlink it from Development); the discovery re-reads it on later cycles.';
        if (!repeated) history(work, 'publication-discovery-incomplete', input.executionId, decision.reasons.join(','));
      } else {
        // A discovery that threw ends here too, with the code of its failure in the next step.
        publication.nextStep = incompleteDiscoveryStep(decision.reasons);
        if (!repeated) history(work, 'publication-discovery-incomplete', input.executionId, decision.reasons.join(','));
      }
      return copy(publication);
    },
    true,
  );
}

/** A reconciliation in force for an earlier tip ends as superseded when the branch changes again (the newer tip is incorporated instead). */
function supersedeReconciliation(work: WorkRecord, publication: NonNullable<WorkRecord['publication']>, current: string, executionId: string | null) {
  const inForce = reconciliationInForce(publication);
  if (!inForce) return;
  inForce.state = 'superseded';
  const previous = publication.divergences?.find(item => item.divergenceId === inForce.divergenceId);
  if (previous) previous.state = 'superseded';
  history(work, 'reconciliation-superseded', executionId, `${inForce.authorizedRemote}->${current}`);
}

/**
 * A publication pass over the Work that failed before its discovery ended (the supervision of its stack, for one) leaves its code on the
 * Work's history, where the Operator sees why the Work stopped moving. A failure that repeats with nothing else of the publication recorded
 * meanwhile adds nothing, so a pass that keeps failing the same way does not fill the history.
 */
export async function recordPublicationPassFailure(session: Session, work_id: string, code: string) {
  return guardedChange(session, work_id, workExists, work => {
    const last = work.history.findLast(item => item.origin === 'controller-publication');
    if (last?.event === 'publication-discovery-failed' && last.detail === code) return 'repeated' as const;
    history(work, 'publication-discovery-failed', null, code);
    return 'recorded' as const;
  });
}

/** Binds the reconciliation in force to the reconciliation Execution admitted for it (same commit as the admission). */
export function markReconciliationExecution(work: WorkRecord, execution: ExecutionView) {
  const inForce = work.publication ? reconciliationInForce(work.publication) : null;
  if (!inForce || execution.request.reconciliation?.divergenceId !== inForce.divergenceId) return;
  Object.assign(inForce, { state: 'executing', executionId: execution.executionId });
}

/** The Factory's Questions about a blocked publication, withdrawn once something else decided the block (inside the caller's commit). */
async function withdrawPublicationQuestions(tx: Tx, work: WorkRecord, origin: 'local-cli' | 'controller-readiness', at: string) {
  for (const stop of [publicationImpediment, guestEffectImpediment] as const) await withdrawFactoryQuestion(tx, work, { stop }, origin, at);
}

/**
 * The ONE pending re-evaluation of a blocked publication (inside the caller's commit): the Factory's Questions about the block are withdrawn
 * and the next discovery pass re-reads the remote (complete read required) and applies the discovery rule. Nothing is published by it.
 */
export async function requestReevaluation(
  tx: Tx,
  work: WorkRecord,
  request: { request_id: string; reason: string; origin: 'local-cli' | 'controller-readiness' },
  at: string,
) {
  const publication = work.publication!;
  await withdrawPublicationQuestions(tx, work, request.origin, at);
  publication.reevaluation = {
    request_id: request.request_id,
    reason: request.reason,
    requestedAt: at,
    state: 'pending',
    settledAt: null,
    outcome: null,
    reasons: [],
  };
  publication.updatedAt = at;
  work.history.push({ at, event: 'publication-reevaluation-requested', origin: request.origin, detail: request.request_id });
}

/** A blocked publication that already has a pending re-evaluation. */
type Publication = NonNullable<WorkRecord['publication']>;
const reevaluationPending = (publication: Publication): publication is Publication & { reevaluation: NonNullable<Publication['reevaluation']> } =>
  publication.state === 'blocked' && publication.reevaluation?.state === 'pending';

/**
 * Ticket 61 "Aceitar comando" for `reevaluate-publication <work> --reason`: records ONE pending re-evaluation of a publication blocked ONLY by
 * unexpected ref changes and/or unknown pull requests (A14) after an attempt (deduplicated by request identity). Nothing is read or decided here: the next discovery pass re-reads
 * the remote (complete read required) and re-applies the discovery rule to the persisted window with the current Control state. It never
 * repeats the publication nor adopts anything the rule does not accept.
 */
export async function acceptPublicationReevaluation(
  session: Session,
  input: Extract<ControlInput, { operation: 'reevaluate-publication' }>,
): Promise<Extract<ControlReceipt, { operation: 'reevaluate-publication' }> | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  type Receipt = Extract<ControlReceipt, { operation: 'reevaluate-publication' }>;
  return session.commit(async tx => {
    const request = await requestIn(tx, input.request_id);
    if (request.input) {
      if (JSON.stringify(request.input) !== JSON.stringify(input)) return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
      return copy(request.receipt) as Receipt;
    }
    const work = await loadWork(tx, input.work_id);
    const base = { kind: 'durable' as const, request_id: input.request_id, operation: 'reevaluate-publication' as const, work_id: input.work_id };
    const refuse = (code: string): Receipt => ({ ...base, outcome: 'not-applied', reason: code, nextStep: null });
    const publication = work?.publication ?? null;
    let receipt: Receipt;
    if (!work) receipt = refuse('WORK_NOT_FOUND');
    else if (!(await openCurrentWork(work, tx))) receipt = refuse('WORK_NOT_CURRENT');
    else if (!publication) receipt = refuse('PUBLICATION_NOT_BLOCKED');
    else if (reevaluationPending(publication)) {
      receipt = { ...base, outcome: 'already-covered', reason: null, nextStep: `Re-evaluation ${publication.reevaluation.request_id} is already pending.` };
    } else {
      const eligible = reevaluationEligibility(publication, work.preservation ?? null);
      const at = new Date().toISOString();
      if (!eligible.ok) receipt = refuse(eligible.code);
      else if (eligible.liveBasis) {
        // The Factory's Question about this block, if any, is withdrawn: the command decided it.
        await withdrawPublicationQuestions(tx, work, 'local-cli', at);
        // A6: a Work already blocked with its verified commit on the own branch: the request itself lifts the block (nothing is read here).
        work.history.push({ at, event: 'publication-reevaluation-requested', origin: 'local-cli', detail: input.request_id });
        liftLiveBlock(work, at, `reevaluation:${input.request_id}`);
        publication.reevaluation = {
          request_id: input.request_id,
          reason: input.reason,
          requestedAt: at,
          state: 'accepted',
          settledAt: at,
          outcome: null,
          reasons: [],
        };
        receipt = {
          ...base,
          outcome: 'accepted',
          reason: null,
          nextStep:
            'The verified commit is on the Work branch on origin: the block is lifted and the next discovery pass ' +
            're-reads the remote (complete read required) and applies the discovery rule; nothing is published by this command.',
        };
      } else {
        await requestReevaluation(tx, work, { request_id: input.request_id, reason: input.reason, origin: 'local-cli' }, at);
        receipt = {
          ...base,
          outcome: 'accepted',
          reason: null,
          nextStep:
            'The next discovery pass re-reads the remote (complete read required) and re-applies the ' +
            'discovery rule to the recorded window; nothing is published again.',
        };
      }
    }
    request.input = input;
    request.receipt = receipt;
    if (work) await linkRequest(tx, work.work_id, input.request_id);
    return copy(receipt);
  }, BACKGROUND_CONTEXT);
}
/** Ticket 21/18: the ONE remote token of the publish-only instruction and of the Builder push policy (same value, never two forms). */
/** The configured repository's URL (ticket 18: never the guest-writable `origin`). */
export const publicationRemote = (repository: string) => `https://github.com/${repository}.git`;

/** What the {@link recordDescription} commit records: a refusal of the description, its correction, or the block of three in a row. */
type DescriptionRecord =
  | { kind: 'refused'; attempt: number; reasons: readonly string[]; pullRequest: { number: number; url: string } }
  | ({ kind: 'correction' } & GateCorrectionView)
  | { kind: 'blocked'; reasons: readonly string[] };

/**
 * The Description gate of the publication the Execution carries out, wherever its record keeps it: the publication of the boot that verified
 * the content, or the publication of an Execution that exists only to publish (the whole object is replaced, never mutated in place).
 */
const gatedDescription = (execution: ExecutionView): DescriptionGateView =>
  (execution.inBootPublication ? execution.inBootPublication.descriptionGate : execution.publicationDescriptionGate) ?? { attempts: [] };
/** The same record written back where the publication of the Execution keeps it. */
function setGatedDescription(execution: ExecutionView, gate: DescriptionGateView) {
  if (execution.inBootPublication) execution.inBootPublication.descriptionGate = gate;
  else execution.publicationDescriptionGate = gate;
}
/**
 * The basis whose publication the Execution carries out: its own boot published the verified content it also verified, and an Execution of
 * its own publication carries the basis that content was verified in.
 */
const publicationBasis = (execution: ExecutionView) => execution.request.publication?.basisExecutionId ?? execution.executionId;
/** Whether the Execution carries out a publication the Description gate belongs to. */
const gatesItsPublication = (execution: ExecutionView) => Boolean(execution.inBootPublication || execution.request.publication);

/** A refusal of the description, or the correction it was returned to: the attempt of the same invocation, recorded once it ended. */
function recordDescriptionAttempt(
  work: WorkRecord,
  executionId: string,
  input: Extract<DescriptionRecord, { kind: 'refused' | 'correction' }>,
): 'recorded' | 'stale' {
  const execution = work.execution!;
  const gated = gatedDescription(execution);
  const at = new Date().toISOString();
  if (input.kind === 'refused') {
    setGatedDescription(execution, {
      ...gated,
      attempts: [...gated.attempts, { at, reasons: [...input.reasons], pullRequest: { ...input.pullRequest } }],
    });
    history(work, 'publication-description-refused', executionId, input.reasons.join('+'));
    return 'recorded' as const;
  }
  const last = gated.attempts.at(-1);
  if (!last || (last.correction && last.correction.invocationId !== input.invocationId)) return 'stale' as const;
  const correction = {
    invocationId: input.invocationId,
    ...(input.status ? { status: input.status } : {}),
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(input.fresh ? { fresh: { session: input.fresh.session ? copy(input.fresh.session) : null } } : {}),
  };
  setGatedDescription(execution, { ...gated, attempts: [...gated.attempts.slice(0, -1), { ...last, correction }] });
  if (input.status) history(work, 'publication-description-corrected', executionId, `${input.invocationId}:${input.status}`);
  return 'recorded' as const;
}

/**
 * Three refusals in a row: the publication is blocked with the reasons of the description, exactly as the ordinary discovery blocks it —
 * the same Impediment, the same next step and the same Question, with `continue` reading the remote again.
 */
function blockGatedDescription(work: WorkRecord, executionId: string, reasons: readonly string[]): 'recorded' | 'stale' {
  const publication = work.publication;
  const execution = work.execution!;
  if (!publication || publication.state !== 'awaiting-discovery' || publication.basisExecutionId !== publicationBasis(execution)) return 'stale' as const;
  const at = new Date().toISOString();
  setGatedDescription(execution, { ...gatedDescription(execution), blocked: { at, reasons: [...reasons] } });
  publication.state = 'blocked';
  publication.reasons = [...reasons].slice(0, 16);
  publication.updatedAt = at;
  publication.nextStep = blockedNextStep(reasons, { workId: work.work_id, marker: ownMarker(work.work_id, publication) });
  if (!work.impediments.some(item => item.code === publicationImpediment))
    work.impediments.push(impediment({ code: publicationImpediment, scope: 'work', since: at, nextStep: publication.nextStep }));
  history(work, 'publication-blocked', executionId, reasons.join(','));
  return 'recorded' as const;
}

/**
 * The Description gate of the publication the Execution carries out, in the boot that verified the content or in an Execution of its own: one
 * refusal of the description of the own pull request, recorded with the Execution it was returned to, or the block of three refusals in a row
 * (the same Impediment and the same Question the ordinary discovery puts). It applies only while that publication is still the one the
 * Execution is publishing.
 */
export async function recordDescription(session: Session, work_id: string, executionId: string, input: DescriptionRecord) {
  return guardedChange(
    session,
    work_id,
    allOf(currentExecution(executionId), work => !work.execution!.end && gatesItsPublication(work.execution!)),
    work => (input.kind === 'blocked' ? blockGatedDescription(work, executionId, input.reasons) : recordDescriptionAttempt(work, executionId, input)),
  );
}

import type { ExplainedRef } from '../../contracts/index.js';
import type { TicketRef } from '../../issue-tracker/index.js';
import type { AccessDependencies, ConfiguredRepository, FactoryAppIdentity, PublicationDiscovery, PublicationView } from '../types.js';
import { githubOnly } from '../rules/admission.js';
import { comparisonBase, knownRemote, preservationTips } from '../rules/divergence.js';
import { executionsOf } from '../rules/executions.js';
import { preservedHeads } from '../rules/preservation-gate.js';
import {
  attemptsOf,
  baseMergeRefs,
  decideDiscovery,
  explainedRefs,
  descriptionVisualEvidenceOf,
  discoveryFailureReasons,
  otherPublications,
  otherWorkBranches,
  otherWorkCleanups,
  requiresBaseProtection,
  reviewedHeadOf,
  type DescriptionTicket,
  type DiscoveryDecision,
  type DiscoveryObservation,
} from '../rules/publication.js';
import { deliveredBaseRefs } from '../rules/base-merge.js';
import { reconciliationInForce } from '../rules/reconciliation.js';
import { feedbackPublicationDue } from '../rules/repair.js';
import { visualEvidenceOf } from './activation-plan.js';
import { observeBaseMerge } from './base-merge.js';
import { blockLivePublication, recordDiscovery } from './publication.js';
import { pendingWorkflowPatch } from '../rules/workflow-patch.js';
import type { Session } from './store.js';
import type { WorkRecord } from './work-record.js';

/** The Work whose own publication a discovery decides: Control verified its basis (nothing is discovered without one). */
export type DiscoveryWork = WorkRecord & {
  publication: PublicationView & { verified: NonNullable<PublicationView['verified']> };
};

/** The Work as the operation takes it, or null when Control verified no basis for it: nothing is discovered and nothing is recorded. */
export const discoveryWork = (work: WorkRecord): DiscoveryWork | null =>
  work.publication?.verified ? { ...work, publication: { ...work.publication, verified: work.publication.verified } } : null;

/** One discovery of a Work, as its caller schedules it: what triggered it, whether it was attempted, whether the basis is still live. */
export type DiscoveryRun = {
  trigger: PublicationDiscovery['trigger'];
  /** The publication of the verified head was attempted: its effects are discovered after the attempt, never assumed. */
  attempted: boolean;
  /** The discovery of a LIVE basis: the Execution that verified it still runs, so nothing is queued and an undecided read blocks it. */
  live: boolean;
  /** Every Work of the installation, read BEFORE this Work's remote read (another Work's attempt is recorded at its activation commit). */
  listing: readonly WorkRecord[];
};

/** One discovery's read and decision, before the recording: the observation the rule read and what it decided over it. */
export type DiscoveryReading = { observation: DiscoveryObservation; observedAt: string | null; decision: DiscoveryDecision };

/**
 * What one discovery left: the publication as it now stands, nothing recorded over a Base's merge, a decision that applied to nothing, or
 * the incomplete discovery of a failure whose own recording failed too (nothing was written in that attempt).
 */
export type DiscoveryOutcome =
  | { kind: 'recorded'; publication: PublicationView; decision: DiscoveryDecision }
  | { kind: 'stale'; decision: DiscoveryDecision }
  | { kind: 'base-merge-adopted'; decision: DiscoveryDecision }
  | { kind: 'unrecorded'; decision: DiscoveryDecision };

type PublicationRead = Awaited<ReturnType<AccessDependencies['repository']['findPublication']>>;
type ObservedPublicationRead = Extract<PublicationRead, { kind: 'observed' }>;

/**
 * The discovery observation of one publication read. A Jira Work's own PR candidates are those of its own branch only; a GitHub Work's,
 * those of its issue.
 */
function discoveryObservation(read: PublicationRead, ticket: WorkRecord['ticket'], branch: string, jira: boolean): DiscoveryObservation {
  if (read.kind !== 'observed') return { kind: 'incomplete', code: read.code };
  const branchCandidates = jira ? read.branchCandidates?.[branch] : undefined;
  const issue = jira
    ? branchCandidates
      ? { completeness: 'complete' as const, candidates: branchCandidates }
      : undefined
    : read.issues[String(githubOnly(ticket).number)];
  if (!issue) return { kind: 'incomplete', code: 'PUBLICATION_NOT_REPORTED' };
  if (issue.completeness === 'incomplete') return { kind: 'incomplete', code: issue.code };
  return { kind: 'observed', repositoryId: read.repositoryId, candidates: issue.candidates, ...observedRemoteFacts(read, branch) };
}

/** The base whose protection a discovery reads: none where the Operator turned the requirement off (no call, no denied read on each pass). */
const baseProtectionRead = (configured: ConfiguredRepository, base: string) => (requiredBaseProtection(configured) ? { base } : {});
/** The requirement of the configuration in force (a repository no longer configured decides nothing: its discovery is incomplete). */
const requiredBaseProtection = (configured: ConfiguredRepository | undefined) => requiresBaseProtection(configured?.requireBaseProtection);

/**
 * After an attempt, the request's refs snapshot: the push activity of each ref changed since it is read too, except the ones Control's own
 * records explain (they are no change of the window and cost no reading).
 */
const refsSinceOf = (attempted: boolean, publication: PublicationView, explained: readonly ExplainedRef[]) =>
  attempted && publication.refsBefore ? { refsSince: publication.refsBefore, ...(explained.length ? { refsExplained: [...explained] } : {}) } : {};

/** The own branch tip, refs, base protection and comparisons a complete publication read reported (unknown, never absent, when not). */
function observedRemoteFacts(read: ObservedPublicationRead, branch: string) {
  const tip = read.branches[branch];
  return {
    branch: !tip ? { state: 'unknown' as const, code: 'BRANCH_NOT_REPORTED' } : tip.state === 'unknown' ? { state: 'unknown' as const, code: tip.code } : tip,
    refs: !read.refs
      ? { state: 'unknown' as const, code: 'REFS_NOT_REPORTED' }
      : read.refs.state === 'complete'
        ? read.refs
        : { state: 'unknown' as const, code: read.refs.code },
    baseProtection: !read.baseProtection ? { state: 'unknown' as const, code: 'BASE_PROTECTION_NOT_REPORTED' } : read.baseProtection,
    ...optionalRemoteFacts(read),
  };
}
/** The facts a complete read reports only when it made the query: a comparison, an activity, a comparison per tip, the activity of the refs. */
const optionalRemoteFacts = (read: ObservedPublicationRead) => ({
  ...(read.comparison ? { comparison: read.comparison } : {}),
  ...(read.activity ? { activity: read.activity } : {}),
  ...(read.ancestry ? { ancestry: read.ancestry } : {}),
  ...(read.refActivity ? { refActivity: read.refActivity } : {}),
  ...(read.refActivityIncomplete ? { refActivityIncomplete: read.refActivityIncomplete } : {}),
});

/** The own branch as the discovery read it. */
const observedBranch = (observation: DiscoveryObservation) =>
  observation.kind === 'observed' ? observation.branch : { state: 'unknown' as const, code: observation.code };
/** What a Work's PR description must refer to: `Closes #N` for a GitHub issue, the readable Card reference for a Jira Card. */
const descriptionTicket = (ticket: TicketRef): DescriptionTicket =>
  ticket.tracker === 'jira' ? { card: { key: ticket.key, url: ticket.url } } : { ticketNumber: ticket.number };
/** The single attempt of the verified head pushed (expected the branch absent): one PR-only continuation is still possible. */
const prOnlyRecovery = (publication: PublicationView) => {
  const attempts = publication.verified ? attemptsOf(publication, publication.verified.head) : [];
  return attempts.length === 1 && attempts[0]!.expectedRemote?.state === 'absent';
};

/**
 * The Discovery of a Work's own publication: the correlation of the remote read, the Visual evidence read, the facts the pure rule decides
 * over and the recording of that decision, in one operation. Its callers only say WHEN a discovery happens: the dispatcher after the
 * cessation of an Execution (and for the reevaluations it schedules) and the conductor for a basis still live in its boot. A discovery never
 * throws for a failure of its read, decision or recording: it ends incomplete, as a read of GitHub that failed.
 */
export function createDiscovery(deps: {
  session: Session;
  access: AccessDependencies;
  /** The pinned Factory App identity of this process: a safe read whose absence decides nothing (`own` is never inferred). */
  appIdentity(): Promise<FactoryAppIdentity | null>;
}) {
  const { session } = deps;
  const configuredScope = (work: WorkRecord) =>
    deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());

  /**
   * What Control's own records say of a comparison's refs, computed once per discovery: the other Works' own publications (another Work's own
   * branch at a recorded head is not a change), the adopted merge of the Base, and the refs those records explain — the very ones the read
   * leaves out, so that the read and the rule never disagree about them.
   */
  const recordedRefFacts = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const others = otherPublications(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId });
    const baseMerge = baseMergeRefs(work.publication?.baseMerge);
    return { others, baseMerge, explained: explainedRefs(others, baseMerge) };
  };

  /** The commits that are the Factory's own history on the Work branch: a preservation gate's, and a rewritten tip it followed. */
  const ownHistory = (work: WorkRecord) => [
    ...preservedHeads(work),
    ...(work.originDivergence?.kind === 'history-rewritten' ? [work.originDivergence.current] : []),
  ];

  /** The Execution whose verified content the Work publishes, as Control holds it with the Work. */
  const basisOf = (work: WorkRecord) =>
    [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].find(item => item.executionId === work.publication?.basisExecutionId);

  /**
   * The remote history the decision reads as the Factory's own. The reconciliation in force counts only over the basis of the reconciliation
   * Execution (the one its divergence was authorized for).
   */
  const knownOf = (work: DiscoveryWork, attempted: boolean, preserved: readonly string[]) => {
    const inForce = reconciliationInForce(work.publication);
    const reconciled = Boolean(inForce && basisOf(work)?.request.reconciliation?.divergenceId === inForce.divergenceId);
    return knownRemote(work.publication, attempted, reconciled, preserved);
  };

  /** Control's read of the Work's own publication, and the observation the rule reads it as (an incomplete read decides nothing). */
  async function readPublication(
    work: DiscoveryWork,
    configured: ConfiguredRepository | undefined,
    known: ReturnType<typeof knownOf>,
    attempted: boolean,
    explained: readonly ExplainedRef[],
  ): Promise<{ observation: DiscoveryObservation; observedAt: string | null }> {
    if (!configured) return { observation: { kind: 'incomplete', code: 'REPOSITORY_NOT_CONFIGURED' }, observedAt: null };
    const publication = work.publication;
    const compareFrom = comparisonBase(known);
    try {
      // A Jira Work's own PR is correlated by its own branch only (branch-only read: the complete listing's pull requests of that branch in
      // this repository), never by an issue number, a mirror issue's timeline or a closing keyword.
      const jira = work.ticket.tracker === 'jira';
      const read = await deps.access.repository.findPublication({
        repo: configured,
        issueNumbers: jira ? [] : [githubOnly(work.ticket).number],
        knownBranches: [publication.branch],
        refs: true,
        // A stacked pull request targets its Base's branch, but its protection is the trunk's: GitHub evaluates rules against the trunk.
        ...baseProtectionRead(configured, work.repository.base),
        ...(compareFrom ? { compareFrom } : {}),
        preserve: preservationTips(known),
        // Who moved each ref changed since the request's snapshot: only a change the guest may have made blocks.
        ...refsSinceOf(attempted, publication, explained),
      });
      return { observation: discoveryObservation(read, work.ticket, publication.branch, jira), observedAt: read.observedAt };
    } catch {
      return { observation: { kind: 'incomplete', code: 'PUBLICATION_QUERY_FAILED' }, observedAt: null };
    }
  }

  /**
   * Visual evidence on: what the Work's evidence ref of the verified head holds, read at every discovery (a re-read after a block checks
   * the body against it as the read after the attempt did). The description check compares the body's own raw links with it. Nothing
   * when not read (off, or a port without the read).
   */
  async function readVisualEvidence(work: WorkRecord, head: string, configured: ConfiguredRepository | undefined) {
    const repository = deps.access.repository;
    if (!configured || !repository.readVisualEvidence || !visualEvidenceOf(configured)) return {};
    const visualEvidence = await repository
      .readVisualEvidence({ repo: configured, repositoryId: work.repository.repositoryId, workId: work.work_id, head })
      .catch(() => ({ state: 'unknown' as const, code: 'VISUAL_EVIDENCE_QUERY_FAILED' }));
    return { visualEvidence };
  }

  /** The pure rule's decision over the facts Control read, and over the other Works' own publications (Control state). */
  const decisionOf = (
    facts: {
      work: DiscoveryWork;
      configured: ConfiguredRepository | undefined;
      app: FactoryAppIdentity | null;
      known: ReturnType<typeof knownOf>;
      preserved: readonly string[];
      observation: DiscoveryObservation;
      visualEvidence: Awaited<ReturnType<typeof readVisualEvidence>>;
      /** The other Works' publications and adopted Base merge those records hold, as the same discovery's read received them. */
      recorded: ReturnType<typeof recordedRefFacts>;
    } & DiscoveryRun,
  ) => {
    const { work, configured, known, preserved, observation } = facts;
    const publication = work.publication;
    return decideDiscovery({
      visualEvidence: descriptionVisualEvidenceOf(work.repository.repository, facts.visualEvidence.visualEvidence),
      workflowPatch: pendingWorkflowPatch(publication.workflowPatch),
      expect: {
        workId: work.work_id,
        ...descriptionTicket(work.ticket),
        branch: publication.branch,
        base: publication.base,
        repositoryId: work.repository.repositoryId,
        head: publication.verified.head,
        app: facts.app,
      },
      // ADR 0030: the marker of the own PR names the reviewed head (the one kept by an adopted rebase of the Base's delivery).
      reviewed: { head: reviewedHeadOf(publication.verified), linkedHeads: publication.linkedHeads ?? [] },
      attempted: facts.attempted,
      previousHeads: [...(publication.linkedHeads ?? []), ...preserved],
      prOnlyRecovery: prOnlyRecovery(publication),
      known,
      preservedHeads: preserved,
      // Every adapter preserves work in progress on the branch: the adapter the basis names is enough, whether or not it is still
      // configured; a record before storage format 5 names none.
      wipPushes: basisOf(work)?.adapter !== undefined,
      refsBefore: publication.refsBefore ?? null,
      observation,
      // The other Works' own publication expectations (Control state): their own branch at a recorded head is not unexpected.
      others: facts.recorded.others,
      otherBranches: otherWorkBranches(facts.listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      // The branches Control's own Cleanup deleted (or is deleting) in the same repository: what it recorded explains the deletion.
      cleanups: otherWorkCleanups(facts.listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      baseMerge: facts.recorded.baseMerge,
      // The Base whose branch the publication targets, once Delivered: its merge may have deleted that branch during the attempt.
      deliveredBase: deliveredBaseRefs(publication.base, work.repository, facts.listing),
      // The configuration in force at each decision: a restart that changes it applies from its first cycle on.
      requireBaseProtection: requiredBaseProtection(configured),
      // A developer's request publishes its Visual evidence and description even when its basis added no commit to the own PR.
      feedbackPublication: feedbackPublicationDue({ correction: work.correction, publication, executions: executionsOf(work) }),
    });
  };

  /**
   * A base change that is GitHub's rebase or retarget after the Base's merge, also around the Factory's own push, is adopted, never a block:
   * the next discovery reads on the trunk.
   */
  async function adoptedBaseMerge(work: WorkRecord, decision: DiscoveryDecision, listing: readonly WorkRecord[], configured?: ConfiguredRepository) {
    if (decision.outcome !== 'base-changed' || !configured) return false;
    const repository = deps.access.repository;
    const ownHead = decision.ownHead === true;
    const adopted = await observeBaseMerge({ session, repository, repo: configured, work, works: listing, pull: decision.pullRequest, ownHead });
    return adopted?.outcome === 'adopted';
  }

  /** Records the decision with the Visual evidence read, in the ordinary discovery and in the one of a live basis. */
  async function record(
    work: DiscoveryWork,
    run: DiscoveryRun,
    decision: DiscoveryDecision,
    observation: DiscoveryObservation,
    observedAt: string | null,
    visualEvidence: Awaited<ReturnType<typeof readVisualEvidence>>,
  ) {
    const publication = work.publication;
    const recorded = await recordDiscovery(session, work.work_id, {
      basisExecutionId: publication.basisExecutionId,
      executionId: work.execution?.executionId ?? null,
      trigger: run.trigger,
      observedAt,
      ...descriptionTicket(work.ticket),
      decision,
      live: run.live,
      branch: observedBranch(observation),
      ...visualEvidence,
    });
    if (recorded === 'stale') return { kind: 'stale' as const, decision };
    // A live basis' undecided read cannot be repeated after the stop (`origin` will not have the commit): an explicit block, never a queue.
    if (run.live && recorded.state === 'awaiting-discovery' && work.execution)
      await blockLivePublication(session, work.work_id, work.execution.executionId, decision.reasons);
    return { kind: 'recorded' as const, publication: recorded, decision };
  }

  /** The read and the decision of one discovery, before anything is recorded: the evidence read is the recording's, not a caller's. */
  async function reading(work: DiscoveryWork, run: DiscoveryRun) {
    const configured = configuredScope(work);
    const preserved = ownHistory(work);
    const known = knownOf(work, run.attempted, preserved);
    const recorded = recordedRefFacts(work, run.listing);
    const { observation, observedAt } = await readPublication(work, configured, known, run.attempted, recorded.explained);
    const visualEvidence = await readVisualEvidence(work, work.publication.verified.head, configured);
    const decision = decisionOf({
      work,
      configured,
      preserved,
      known,
      observation,
      visualEvidence,
      recorded,
      attempted: run.attempted,
      trigger: run.trigger,
      live: run.live,
      listing: run.listing,
      app: await deps.appIdentity(),
    });
    return { observation, observedAt, decision, visualEvidence };
  }

  /**
   * The same read and decision, recorded by nothing: a caller that reads the facts of the own publication without a discovery of its own (the
   * Description gate of the boot reduces the decision to the own PR's description).
   */
  async function observe(work: DiscoveryWork, run: DiscoveryRun): Promise<DiscoveryReading> {
    const { observation, observedAt, decision } = await reading(work, run);
    return { observation, observedAt, decision };
  }

  /**
   * One discovery of the Work's own publication: the read it needs, the decision over it, and what it leaves in the Work. A failure ends it
   * incomplete, with the code and detail of the failure as its reasons, recorded as any incomplete discovery (in the history once per change
   * of failure); a failure whose recording fails too is returned unrecorded, so that its caller still spaces the next attempt.
   */
  async function discover(work: DiscoveryWork, run: DiscoveryRun): Promise<DiscoveryOutcome> {
    try {
      return await discovered(work, run);
    } catch (error) {
      const decision: DiscoveryDecision = { outcome: 'incomplete', reasons: discoveryFailureReasons(error), candidates: [] };
      const observation: DiscoveryObservation = { kind: 'incomplete', code: decision.reasons[0]! };
      return record(work, run, decision, observation, null, {}).catch(() => ({ kind: 'unrecorded' as const, decision }));
    }
  }

  /** The discovery itself, whose failure `discover` turns into an incomplete discovery. */
  async function discovered(work: DiscoveryWork, run: DiscoveryRun): Promise<DiscoveryOutcome> {
    const { observation, observedAt, decision, visualEvidence } = await reading(work, run);
    const configured = configuredScope(work);
    // Only the discovery after the cessation of an Execution adopts the merge of the Base: the boot already stops before it.
    if (run.live || !(await adoptedBaseMerge(work, decision, run.listing, configured)))
      return record(work, run, decision, observation, observedAt, visualEvidence);
    return { kind: 'base-merge-adopted', decision };
  }

  return { discover, observe };
}

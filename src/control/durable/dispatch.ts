import { randomUUID } from 'node:crypto';
import type { GitHubScope } from '../../contracts/index.js';
import type { StackMove, StackMoveInput } from '../../code-repository/index.js';
import { attributed } from '../../contracts/index.js';
import type {
  AccessDependencies,
  ConfiguredRepository,
  CredentialWithdrawal,
  DependencyEvaluation,
  ExecutionView,
  FactoryAppIdentity,
  PublicationView,
  AdapterExecutionPorts,
} from '../types.js';
import { githubOnly, workBranchName } from '../rules/admission.js';
import {
  baseOfOthers,
  dispatchBlockers,
  pileMoveStop,
  publishedOverTrunk,
  selectNext,
  stackedBase,
  startBranch,
  trunkPlace,
  type StackDependencies,
  type OwnCycleFacts,
  type StackPlace,
} from '../rules/dependencies.js';
import { evaluateWorkDependencies } from './polling.js';
import { recordTicketPresentation } from './admission.js';
import { readWork, type WorkRecord } from './work-record.js';
import { admitExecution, interruptionBasis, liftBaseAbsent, resumeBasis, awaitsAnswer } from './execution.js';
import { workSpend } from './inspection.js';
import { readOriginOf } from './origin-read.js';
import { systemClock } from './polling.js';
import { ticketOf } from './ticket-comments.js';
import type { TicketAccessOf } from './ticket-access.js';
import { readSpacing } from '../rules/github-quota.js';
import { readQuestion } from './questions.js';
import { pendingScope } from './scope.js';
import {
  attemptsOf,
  baseMergeRefs,
  decideDiscovery,
  otherPublications,
  otherWorkBranches,
  otherWorkCleanups,
  publicationAttempted,
  publicationResumes,
  publicationStep,
  requiresBaseProtection,
  descriptionVisualEvidenceOf,
  type DiscoveryDecision,
  type DiscoveryObservation,
} from '../rules/publication.js';
import { awaitingExecution, reconciliationInForce } from '../rules/reconciliation.js';
import { comparisonBase, knownRemote, preservationTips } from '../rules/divergence.js';
import { preservedHeads } from '../rules/preservation-gate.js';
import { evaluatePublication, leaveStack, recordDiscovery, recordStack, recordStackStop, retargetStack } from './publication.js';
import { installationCapacity, recordedSandbox } from './adapters.js';
import { builderBudgetPolicy, reviewerBudgetPolicy } from '../rules/budget-continuation.js';
import type { Session } from './store.js';
import { feedbackPublicationDue, fingerprint, queueOrder, repairHumanTip, repairTriggers, observationDriven, ontoTrunkOnly } from '../rules/repair.js';
import { baseHeadOf, observeRepair, ontoTrunkDue, recordRepairRevalidation, settledOf } from './repair.js';
import { baseMergeCommitUnread, deliveredBaseRefs, sameBaseMergeCommitUnread } from '../rules/base-merge.js';
import { executionsOf } from '../rules/executions.js';
import { retargetedJoin } from '../rules/stack-rebase.js';
import { arrangedByPerson, pileStop, rightAbove, sameStop } from '../rules/stack-stops.js';
import type { ObservedStackStop, StackStop } from '../types.js';
import { observeFeedback } from './feedback.js';
import { isHumanReason, undeliveredHuman } from '../rules/feedback.js';
import { checksTarget, recordChecks } from './checks.js';
import { completeBaseMerges, observeBaseMerge, recordBaseMergeWait } from './base-merge.js';
import { evaluateChecks } from '../rules/checks.js';
import { visualEvidenceOf } from './activation-plan.js';
import { codeOf } from '../rules/effect-failures.js';
import { createConductor, descriptionTicket, observedBranch, publishOnly, workingMcp, type ExecutionHandle } from './conductor.js';
import { createOwnerStop } from './owner-stop.js';

export type DispatchObservation = { at: string; work_id: string | null; outcome: string; reasons: string[] };
/** Ticket 24 (review LOW): refused revalidations tolerated in ONE dispatch pass before it ends (each costs Ticket/graph reads). A refused
 * Work keeps its position, so as long as this many Works ahead keep being refused the ones behind wait: the cap bounds reads, not order. */
export const refusalsPerPass = 4;
/** The ids of the Profiles whose sources an Execution's Builder gets, recorded for the operator's audit (none for a publication). */
const activeProfiles = (policies: { mcp?: unknown }, scope: { mcpProfiles?: readonly string[] | undefined } | undefined) =>
  policies.mcp && scope?.mcpProfiles ? { mcpProfiles: [...scope.mcpProfiles] } : {};
/** The reconciliation in force is `executing`, bound to exactly the previous (reconciliation) Execution, interrupted for a recovery. */
const reconciliationInterrupted = (work: WorkRecord, previous: ExecutionView) => {
  const inForce = work.publication ? reconciliationInForce(work.publication) : null;
  const interruption = interruptionBasis(work);
  return Boolean(
    inForce &&
    inForce.state === 'executing' &&
    inForce.executionId === previous.executionId &&
    interruption &&
    interruption.previousExecutionId === previous.executionId &&
    previous.request.reconciliation?.divergenceId === inForce.divergenceId,
  );
};

type PublicationRead = Awaited<ReturnType<AccessDependencies['repository']['findPublication']>>;
type ObservedPublicationRead = Extract<PublicationRead, { kind: 'observed' }>;
/** The Work's own published pull request in its configured repository. */
type OwnPull = { configured: GitHubScope; pullRequest: number };
/** The top of a stack as another Work of the Factory: its work_id, Ticket, pull request and branch. */
type Top = { base: string; ticket: string; basePullRequest: number; branch: string };

/**
 * The discovery observation of one publication read. Jira ticket 08: a Jira Work's own PR candidates are those of its own branch only;
 * a GitHub Work's, those of its issue.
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

/** After an attempt, the request's refs snapshot: the push activity of each ref changed since it is read too. */
const refsSinceOf = (attempted: boolean, publication: PublicationView) => (attempted && publication.refsBefore ? { refsSince: publication.refsBefore } : {});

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
    ...(read.comparison ? { comparison: read.comparison } : {}),
    ...(read.activity ? { activity: read.activity } : {}),
    ...(read.ancestry ? { ancestry: read.ancestry } : {}),
    ...(read.refActivity ? { refActivity: read.refActivity } : {}),
  };
}

/**
 * Dispatch inside the existing owner loop (no scheduler/broker): after a polling iteration, while a Slot is free, the FIFO-selected Work is
 * revalidated (current Ticket authorization + a FRESH native dependency evaluation of this dispatch attempt), reserved durably, and only then
 * prepared/started/activated. Each external effect follows intent -> call -> observation -> durable confirmation. No automatic retry:
 * any failure holds the Execution explicitly with its Slot. Push/PR/reviews/readiness are not part of this increment.
 */
export function createDispatcher(deps: {
  session: Session;
  access: AccessDependencies;
  /** The reads of an admitted Ticket, from its tracker. */
  ticketAccess: TicketAccessOf;
  ports: AdapterExecutionPorts;
  /** Current polling round of the Work's evaluation source (GitHub: destination repository; Jira: origin source). */
  currentAttempt(work: WorkRecord): string | null;
  readWorks(): Promise<WorkRecord[]>;
  ownCycles(tickets: string[]): Promise<Record<string, OwnCycleFacts>>;
  stackBase?(work_id: string, result: StackDependencies): Promise<StackPlace | null>;
  record(work_id: string, evaluation: DependencyEvaluation): Promise<unknown>;
  paused(): Promise<boolean>;
  heldSlots(): Promise<number>;
  /** A Question was durably recorded: publication proceeds independently of cessation (not awaited by the ACK). */
  questionRecorded?(): void;
  /** Identity of this controller process: origin of the monotonic elapsed values it records. */
  controllerRunId?: string;
  /** Ticket 26: boot facts of this run and the persisted recovery wait, blocking a Work's start beyond its durable impediments; from all the
   * Works, the Harness quota wait of the Builder's credential. */
  runBlockers?(work: WorkRecord, works: readonly WorkRecord[]): string[];
  /** The adapters whose inventory is unknown this run; admission never reserves their Slots. */
  unavailableAdapters?: readonly string[];
}) {
  const { session, ports } = deps;
  // Live duration/timeout clock (spec §5.7): local monotonic, separate from the polling cadence and from Pi Durable's own timers.
  const clock = ports.clock ?? systemClock;
  // The Execution running in THIS process for each Work (memory only), from its reservation until it ends.
  const handles = new Map<string, ExecutionHandle>();
  const ownerStop = createOwnerStop();
  let last: DispatchObservation | null = null;
  const observe = (work_id: string | null, outcome: string, reasons: string[] = []) => {
    last = { at: new Date().toISOString(), work_id, outcome, reasons };
  };

  /** The Ticket re-read at its origin under its tracker's rule; a Card's presentation follows the key and URL read. */
  async function revalidateAuthorization(work: WorkRecord): Promise<{ ok: true; observedAt: string } | { ok: false; reasons: string[] }> {
    const confirmed = await deps.ticketAccess(work.ticket).confirmAuthorization(work, deps.access);
    if (confirmed.presentation) await recordTicketPresentation(session, work.work_id, confirmed.presentation, 'controller-dispatch').catch(() => 'unchanged');
    if (confirmed.kind === 'authorized') return { ok: true, observedAt: confirmed.observedAt };
    return { ok: false, reasons: confirmed.reasons };
  }
  async function freshEvaluation(work: WorkRecord) {
    const attemptId = randomUUID();
    const { evaluation } = await evaluateWorkDependencies(
      deps.ticketAccess,
      deps.ownCycles,
      work.ticket,
      attemptId,
      async result => (await deps.stackBase?.(work.work_id, result)) ?? null,
    );
    await deps.record(work.work_id, evaluation);
    return { attemptId, evaluation };
  }

  /**
   * Ticket 14 discovery pass (spec §9.1), in the same owner loop before selection: for each Work whose Execution ceased, record a NEW verified
   * basis, then discover the own publication (Git remote ref + correlated pull requests) with a safe read and record the decision. Never
   * while an activity of the Work is running; an incomplete read decides nothing and is simply read again on a later cycle.
   */
  // Pinned Factory App identity (review MED 3), resolved lazily by a safe read and kept for this process; unknown = nothing is own.
  let factoryApp: FactoryAppIdentity | null = null;
  const appIdentity = async () => (factoryApp ??= (await deps.access.factoryApp?.().catch(() => null)) ?? null);
  /** At most this many discovery reads (each a few GitHub requests) per tick; the rest wait for a later cycle. */
  const discoveriesPerTick = 4;
  /** At most this many deliveries read again per tick to complete a Base's merge commit (one GitHub request each). */
  const completionsPerPass = 4;
  /** The discovery pass, its GitHub requests counted as the publication's. */
  const attributedPublications = () => attributed(deps.access.github, 'publication', reconcilePublications);
  /** Per Work: a Work whose discoveries keep ending the same waits for a person or an external event, and is read less and less often. */
  const discoverySpacing = readSpacing();
  /**
   * Nothing is discovered nor requested against the branch of a delivered Base: the Repair onto the trunk takes the publication's place, and
   * while that Base's merge commit is not read yet nothing at all is done against its branch, the Work waiting for the read that brings it.
   */
  const overDeliveredBase = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const unread = baseMergeCommitUnread(work, listing);
    if (unread) observe(work.work_id, 'publication-base-merge-unread', [unread.branch]);
    const due = ontoTrunkDue(work, listing);
    if (due) observe(work.work_id, 'publication-base-delivered', [work.publication!.base]);
    return due || unread !== null;
  };
  /** Whether the Work's own publication is read in this pass (an explicit reevaluation is never held back); a Work with nothing to
   * discover forgets its spacing. */
  const discoveryDue = (
    work: WorkRecord,
    step: ReturnType<typeof publicationStep>,
    listing: readonly WorkRecord[],
  ): step is Extract<typeof step, { kind: 'discover' }> => {
    if (step.kind === 'none') discoverySpacing.forget(work.work_id);
    return (
      step.kind === 'discover' && !overDeliveredBase(work, listing) && discoverySpacing.due(work.work_id, work.publication?.reevaluation?.state === 'pending')
    );
  };
  const spaceDiscovery = (work_id: string, decision: { outcome: string; reasons: readonly string[] }) =>
    discoverySpacing.read(work_id, `${decision.outcome}:${decision.reasons.join(',')}`);
  async function reconcilePublications() {
    let reads = 0;
    let listing = await deps.readWorks();
    // The merge commit of a Delivered Base an open Stacked Work depends on is completed on demand, before anything is decided from it.
    if ((await completeBaseMerges({ session, access: deps.access, works: listing, limit: completionsPerPass })) > 0) listing = await deps.readWorks();
    for (const listed of listing) {
      if (ownerStop.signal.aborted || reads >= discoveriesPerTick) return;
      if (handles.has(listed.work_id)) continue;
      // One Work's failure is recorded and never stops the others (review LOW).
      try {
        if (await superviseBaseAbsent(listed)) reads++;
        await settleBaseMergeWait(listed, listing);
        if (await superviseStack(listed, listing)) reads++;
        if (await reconcileOne(listed, listing)) reads++;
      } catch (error) {
        observe(listed.work_id, 'publication-reconcile-failed', [codeOf(error, 'PUBLICATION_RECONCILE_FAILED')]);
      }
    }
  }
  /**
   * Records the wait of a Work whose publication targets the branch of a Delivered Base without a known merge commit, and lifts it once the
   * commit is known: written only when it changes, so a repeated pass commits nothing.
   */
  async function settleBaseMergeWait(work: WorkRecord, listing: readonly WorkRecord[]) {
    const unread = work.result === 'open' ? baseMergeCommitUnread(work, listing) : null;
    if (sameBaseMergeCommitUnread(unread, work.baseMergeCommitUnread ?? null)) return;
    const recorded = await recordBaseMergeWait(session, work.work_id, unread);
    if (recorded === 'waiting' || recorded === 'lifted') observe(work.work_id, `base-merge-unread-${recorded}`, unread ? [unread.branch] : []);
  }
  /** The single attempt of the verified head pushed (expected the branch absent): one PR-only continuation is still possible. */
  const prOnlyRecovery = (publication: NonNullable<WorkRecord['publication']>) => {
    const attempts = publication.verified ? attemptsOf(publication, publication.verified.head) : [];
    return attempts.length === 1 && attempts[0]!.expectedRemote?.state === 'absent';
  };
  /**
   * One discovery read of the Work's own publication (Git remote ref + correlated pull requests) and the pure decision over it. Shared by
   * the discovery pass after cessation and by the same-boot publication of a live basis (v2 ticket 06); it records nothing.
   */
  async function discover(
    work: WorkRecord,
    publication: PublicationView & { verified: NonNullable<PublicationView['verified']> },
    attempted: boolean,
    listing: readonly WorkRecord[],
  ) {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    const app = await appIdentity();
    // The Factory's own remote history and the reconciliation in force (its basis must be the reconciliation Execution).
    const inForce = reconciliationInForce(publication);
    const basis = [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].find(
      item => item.executionId === publication.basisExecutionId,
    );
    // v2 ticket 07: commits a preservation gate confirmed on `origin` are the Factory's own history on the Work branch (never a human change).
    // v2 ticket 13 (Operator decision 8): a rewritten tip the Factory FOLLOWED at a resume is the history the Work now builds on, by that
    // decision: it is published on top of (lease on it), never taken for an unknown change.
    const preserved = [...preservedHeads(work), ...(work.originDivergence?.kind === 'history-rewritten' ? [work.originDivergence.current] : [])];
    const known = knownRemote(publication, attempted, Boolean(inForce && basis?.request.reconciliation?.divergenceId === inForce.divergenceId), preserved);
    const compareFrom = comparisonBase(known);
    let observation: DiscoveryObservation;
    let observedAt: string | null = null;
    if (!configured) observation = { kind: 'incomplete', code: 'REPOSITORY_NOT_CONFIGURED' };
    else {
      try {
        // Jira ticket 08 (spec §5): a Jira Work's own PR is correlated by its own branch only (branch-only read: the complete listing's
        // pull requests of that branch in this repository), never by an issue number, a mirror issue's timeline or a closing keyword.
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
          ...refsSinceOf(attempted, publication),
        });
        observedAt = read.observedAt;
        observation = discoveryObservation(read, work.ticket, publication.branch, jira);
      } catch {
        observation = { kind: 'incomplete', code: 'PUBLICATION_QUERY_FAILED' };
      }
    }
    const visualEvidence = await readVisualEvidence(work, publication.verified.head, configured);
    const decision = decideDiscovery({
      visualEvidence: descriptionVisualEvidenceOf(work.repository.repository, visualEvidence.visualEvidence),
      expect: {
        workId: work.work_id,
        ...descriptionTicket(work.ticket),
        branch: publication.branch,
        base: publication.base,
        repositoryId: work.repository.repositoryId,
        head: publication.verified.head,
        app,
      },
      attempted: attempted,
      previousHeads: [...(publication.linkedHeads ?? []), ...preserved],
      prOnlyRecovery: prOnlyRecovery(publication),
      known,
      preservedHeads: preserved,
      wipPushes: recordedSandbox(ports, basis) !== null,
      refsBefore: publication.refsBefore ?? null,
      observation,
      // Ticket 61: the other Works' own publication expectations (Control state): their own branch at a recorded head is not unexpected.
      others: otherPublications(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      otherBranches: otherWorkBranches(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      // The branches Control's own Cleanup deleted (or is deleting) in the same repository: what it recorded explains the deletion.
      cleanups: otherWorkCleanups(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      baseMerge: baseMergeRefs(publication.baseMerge),
      // The Base whose branch the publication targets, once Delivered: its merge may have deleted that branch during the attempt.
      deliveredBase: deliveredBaseRefs(publication.base, work.repository, listing),
      // The configuration in force at each decision: a restart that changes it applies from its first cycle on.
      requireBaseProtection: requiredBaseProtection(configured),
      // A developer's request publishes its Visual evidence and description even when its basis added no commit to the own PR.
      feedbackPublication: feedbackPublicationDue({ correction: work.correction, publication, executions: executionsOf(work) }),
    });
    return { observation, observedAt, decision, visualEvidence };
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
  /**
   * A Stacked Work's published own pull request not yet on its native stack, and the Base it goes right above: the Base it started over,
   * or, once retargeted to the stack's top, that top as soon as the Work contains the top's current head. A Base that is itself stacked
   * joins first (`baseOnStack` once it did): until then nothing is put at the bottom of a new stack with it.
   */
  const stackToJoin = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const publication = work.publication;
    const pull = work.result === 'open' && publication?.state === 'published' ? publication.pullRequest : null;
    if (!pull || work.stack?.stack != null) return null;
    const base = joinTarget(work, listing, pull.headSha);
    const baseOnStack = base ? joinedBelow(listing, base.work_id) : null;
    return base && baseOnStack !== null ? { base, pullRequest: pull.number, baseOnStack } : null;
  };
  /** The Base the Work goes right above: the top it was retargeted to, once it contains that top's head, else the Base it started over. */
  const joinTarget = (work: WorkRecord, listing: readonly WorkRecord[], head: string) =>
    work.stack ? retargetedJoin(work.stack, baseHeadOf(listing.find(item => item.work_id === work.stack!.base)), head) : startedJoin(work);
  /** Whether the Base joined a stack itself; null while it is stacked and has not joined yet. */
  const joinedBelow = (listing: readonly WorkRecord[], work_id: string): boolean | null => {
    const below = listing.find(item => item.work_id === work_id);
    if (!below || below.stack?.stack != null) return Boolean(below);
    return stackedBase(below) === null ? false : null;
  };
  /** The Base the Work started over, while its pull request still targets that Base's branch. */
  const startedJoin = (work: WorkRecord) => {
    const base = work.dependencies?.latest?.stackedOn;
    return base && work.publication?.base === base.branch ? { work_id: base.work_id, pullRequest: base.pullRequest, ticket: base.label } : null;
  };
  /** The scope of the Work's repository, as configured. */
  const configuredScope = (work: WorkRecord) =>
    deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
  const conduct = createConductor({
    session,
    access: deps.access,
    ports,
    readWorks: () => deps.readWorks(),
    paused: () => deps.paused(),
    ...(deps.questionRecorded ? { questionRecorded: deps.questionRecorded } : {}),
    ...(deps.controllerRunId === undefined ? {} : { controllerRunId: deps.controllerRunId }),
    clock,
    ownerStop,
    observe,
    revalidateAuthorization,
    freshEvaluation,
    appIdentity,
    discover,
    configuredScope,
  });
  /**
   * A Stacked Work on each pass, before anything of its publication: a Work below it closed without merge or cancelled stops it, and nothing
   * of it joins meanwhile; once on its stack, it stops while a person keeps it off that stack; before, it joins (or is refused by a stack a
   * person arranged). Nothing is ever taken off a stack. Returns whether GitHub was read for a join.
   */
  async function superviseStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    if (work.result !== 'open') return false;
    const latest = work.dependencies?.latest;
    const pile = pileStop(work, listing, [...(latest?.blockers ?? []), ...(latest?.reasons ?? [])]);
    await settleStackStop(work, pile, ['base-closed', 'base-cancelled']);
    if (pile) return false;
    if (work.stack?.stack != null) {
      await checkOnStack(work, listing);
      return false;
    }
    return joinStack(work, listing);
  }
  /**
   * Whether the Work is still on its stack in the record (this pass's listing may predate a move of its pile), with no Work below it that
   * stopped such a move: the stack a move left midway was not undone by a person.
   */
  async function keptOnStack(work: WorkRecord): Promise<boolean> {
    let item = await readWork(session, work.work_id);
    if (item?.stack?.stack == null) return false;
    const seen = new Set<string>();
    while (item && !seen.has(item.work_id)) {
      if (item.stackStop?.cause === 'pile-not-moved') return false;
      seen.add(item.work_id);
      const base = stackedBase(item);
      item = base ? await readWork(session, base) : undefined;
    }
    return true;
  }
  /**
   * A Work blocked because its Base's branch is gone from `origin`, on each pass: the block lifts once the Work starts over another branch
   * (its Dependencies changed, its Base Delivered) or once that branch is back. Returns whether `origin` was asked.
   */
  async function superviseBaseAbsent(work: WorkRecord): Promise<boolean> {
    const absent = work.baseAbsent;
    if (work.result !== 'open' || !absent) return false;
    const moved = startBranch(work) !== absent.branch;
    const back = !moved && (await readOriginOf(deps.access, work, absent.branch, undefined, absent.branch).catch(() => null))?.kind === 'observed';
    if (moved || back) observe(work.work_id, `base-absent-${await liftBaseAbsent(session, work.work_id, absent.branch)}`, [absent.branch]);
    return !moved;
  }
  /** Records the Work's stop (a new one, or `null` lifting one of the `lifts` causes), only when it changes. */
  async function settleStackStop(work: WorkRecord, stop: ObservedStackStop | null, lifts: readonly StackStop['cause'][]) {
    const current = work.stackStop ?? null;
    if (stop ? sameStop(current, { ...stop, since: '' } as StackStop) : !current || !lifts.includes(current.cause)) return;
    const recorded = await recordStackStop(session, work.work_id, stop, lifts);
    if (recorded === 'stopped' || recorded === 'resumed') observe(work.work_id, `stack-${recorded}`, stop ? [stop.cause] : []);
  }
  /**
   * Whether the joined Work's pull request is still right above its Base's on a stack: off it (a person's unstack), the Work stops until a
   * person stacks it there again; the Factory never does. Not read once its Base is Delivered: GitHub moved it onto the trunk.
   * shortcut: one stacks read per joined Work and pass, outside the discovery reads; space them out if many Works stay stacked for long.
   */
  async function checkOnStack(work: WorkRecord, listing: readonly WorkRecord[]) {
    const target = stackReadTarget(work, listing);
    if (!target || !(await keptOnStack(work))) return;
    const read = await target.readStack(target.configured, target.pullRequest).catch(() => null);
    if (read?.kind !== 'observed') return observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
    const { pullRequest, basePullRequest } = target;
    const onStack = rightAbove(read.stack?.pullRequests ?? [], pullRequest, basePullRequest);
    await settleStackStop(work, onStack ? null : { cause: 'unstacked', pullRequest, basePullRequest }, ['unstacked']);
  }
  /** What the stack read of a joined Work needs, or null when it is not read (no published pull request, or its Base Delivered). */
  const stackReadTarget = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const stack = work.stack!;
    const pull = work.publication?.state === 'published' ? work.publication.pullRequest : null;
    const configured = configuredScope(work);
    const readStack = deps.access.repository.readStack?.bind(deps.access.repository);
    const delivered = listing.some(item => item.work_id === stack.base && item.result === 'delivered');
    if (!pull || !configured || !readStack || delivered) return null;
    return { readStack, configured, pullRequest: pull.number, basePullRequest: stack.basePullRequest };
  };
  /**
   * Puts the Stacked Work's pull request on its native stack, right above its Base; returns whether GitHub was read. When the stack's top
   * is another Work of the Factory, the pull request is retargeted to that top's branch, which becomes its Base: the stack rebase Repair
   * takes it over the top's head, and it joins on a later pass (a new top meanwhile repeats this). A refusal by a stack a person arranged
   * stops the Work until it is arranged (read again on each pass); any other failure is observed and tried again on a later tick.
   */
  async function joinStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    const join = stackToJoin(work, listing);
    if (!join) return joinFromTrunk(work, listing);
    const configured = configuredScope(work);
    if (!configured || !deps.access.repository.joinStack) return false;
    const joined = await deps.access.repository
      .joinStack(configured, { basePullRequest: join.base.pullRequest, pullRequest: join.pullRequest, baseOnStack: join.baseOnStack })
      .catch(() => ({ kind: 'unknown' as const, code: 'STACK_JOIN_FAILED', top: undefined }));
    if (joined.kind === 'joined') {
      const recorded = await recordStack(session, work.work_id, {
        base: join.base.work_id,
        ticket: join.base.ticket,
        basePullRequest: join.base.pullRequest,
        pullRequest: join.pullRequest,
        stack: joined.stack,
      });
      observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-joined', []);
      await settleStackStop(work, null, ['join-refused']);
      return true;
    }
    await refusedJoin(work, listing, { configured, pullRequest: join.pullRequest, basePullRequest: join.base.pullRequest }, joined);
    return true;
  }
  /**
   * A Work published over the trunk that may stack on its Dependency goes onto the top of that Dependency's pile, between its Executions:
   * the stack is read again and the pull request retargeted to its top, as a sibling refused on it is; the stack rebase Repair and the
   * join follow; a Work that is the Base of others takes its whole pile there (`movePile`). A person's pull request on top stops the Work, as
   * a refused join does. Returns whether GitHub was read.
   */
  async function joinFromTrunk(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    const join = trunkJoin(work);
    if (!join || !deps.access.repository.readStack) return false;
    const { base, pullRequest, configured } = join;
    const number = await stackTop(work, configured, base.pullRequest);
    const top = number === null ? null : ownTop(work, listing, number);
    if (top) {
      if (await placeOnTop(work, listing, { configured, pullRequest }, top)) await settleStackStop(work, null, ['join-refused']);
    } else if (number !== null)
      await settleStackStop(work, { cause: 'join-refused', code: 'BASE_NOT_STACK_TOP', pullRequest, basePullRequest: base.pullRequest, top: number }, []);
    return true;
  }
  /** The top pull request of the native stack the Base's is on, or the Base's own when on none; null when not read (observed). */
  async function stackTop(work: WorkRecord, configured: GitHubScope, basePullRequest: number): Promise<number | null> {
    const read = await deps.access.repository.readStack!(configured, basePullRequest).catch(() => null);
    if (read?.kind === 'observed') return read.stack?.pullRequests.at(-1) ?? basePullRequest;
    observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
    return null;
  }
  /** The Base a Work published over the trunk may stack on, its pull request and scope, while nothing of its own is under way. */
  const trunkJoin = (work: WorkRecord) => {
    const base = work.dependencies?.latest?.stackedOn;
    const pull = work.publication?.state === 'published' ? work.publication.pullRequest : null;
    const configured = configuredScope(work);
    return base && pull && configured && movable(work) ? { base, pullRequest: pull.number, configured } : null;
  };
  /** Whether the Work may leave the trunk for a pile now: published over it, settled between Executions, and its pile never refused a move. */
  const movable = (work: WorkRecord) => publishedOverTrunk(work) && settledOf(work) && work.stackStop?.cause !== 'pile-not-moved';
  /**
   * The Work goes onto the top alone, or with the pile it is the Base of (its stack read again); a pile holding a person's pull request
   * stops it. Returns whether its pull request was retargeted to the top.
   */
  async function placeOnTop(work: WorkRecord, listing: readonly WorkRecord[], own: OwnPull, top: Top): Promise<boolean> {
    let stack: { number: number; pullRequests: number[] } | null = null;
    if (baseOfOthers(work.work_id, listing)) {
      const read = await deps.access.repository.readStack!(own.configured, own.pullRequest).catch(() => null);
      if (read?.kind !== 'observed') {
        observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
        return false;
      }
      stack = read.stack;
    }
    const isOwn = (number: number) => Boolean(ownWorkOf(work.repository.repositoryId, listing, number));
    const place = trunkPlace({ pullRequest: own.pullRequest, pile: stack?.pullRequests ?? null, own: isOwn });
    if (place.place === 'enter') return retargetToTop(work, own.configured, own.pullRequest, top);
    const stop = { cause: 'pile-not-moved' as const, pullRequest: own.pullRequest, pile: stack!.pullRequests, top: top.basePullRequest };
    if (place.place === 'not-stacked') {
      await settleStackStop(work, { ...stop, code: place.code }, []);
      return false;
    }
    return movePile(work, listing, { ...own, stack: stack!.number, pile: place.pile }, top, stop);
  }
  /**
   * A Work published over the trunk that is the Base of others moves its whole pile onto the top of its Dependency's (ADR 0024): its stack is
   * undone and its pull request retargeted to the top's branch; the Works above leave that stack in the record, and the Work records the top
   * as its Base, as a retargeted sibling does. Each then joins the top's stack once it contains the head below it, after the stack rebase
   * Repair and its cascade. A stack GitHub keeps (queued for merge) or a move that stops midway stops the Work, which waits for the Done of
   * its Dependencies: nothing tries the move again.
   */
  async function movePile(
    work: WorkRecord,
    listing: readonly WorkRecord[],
    own: OwnPull & { stack: number; pile: number[] },
    top: Top,
    stop: Omit<Extract<ObservedStackStop, { cause: 'pile-not-moved' }>, 'code'>,
  ): Promise<boolean> {
    const moved = await moveStack(own.configured, { stack: own.stack, pullRequests: own.pile, base: top.branch });
    if (moved.kind === 'moved') {
      for (const number of own.pile.slice(1)) {
        const above = ownWorkOf(work.repository.repositoryId, listing, number);
        if (above) await leaveStack(session, above.work_id, own.stack);
      }
      return retargeted(work, own.pullRequest, top);
    }
    const stopped = pileMoveStop(moved);
    if (stopped) await settleStackStop(work, { ...stop, ...stopped }, []);
    else observe(work.work_id, 'stack-not-moved', [moved.code]);
    return false;
  }
  /** The move of a pile through the repository port; a throw is an outcome not known from its first write on. */
  const moveStack = (configured: GitHubScope, input: StackMoveInput): Promise<StackMove> =>
    deps.access.repository.moveStack
      ? deps.access.repository
          .moveStack(configured, input)
          .catch(() => ({ kind: 'unknown', observedAt: '', code: 'STACK_MOVE_FAILED', nextStep: '', step: 'unstack' }))
      : Promise.resolve({ kind: 'known-failure', observedAt: '', code: 'STACK_MOVE_NOT_COMPOSED', nextStep: '', step: 'unstack' });
  /** A refused join: retargeted to a top of the Factory, stopped by a stack a person arranged, or observed to be tried again. */
  async function refusedJoin(
    work: WorkRecord,
    listing: readonly WorkRecord[],
    join: { configured: GitHubScope; pullRequest: number; basePullRequest: number },
    joined: { kind: string; code: string; top?: number | undefined },
  ) {
    const top = joined.code === 'BASE_NOT_STACK_TOP' ? ownTop(work, listing, joined.top) : null;
    if (top) {
      if (await retargetToTop(work, join.configured, join.pullRequest, top)) await settleStackStop(work, null, ['join-refused']);
      return;
    }
    const code = joined.code;
    if (joined.kind !== 'known-failure' || !arrangedByPerson(code)) return observe(work.work_id, 'stack-not-joined', [code]);
    const named = joined.top === undefined ? {} : { top: joined.top };
    await settleStackStop(work, { cause: 'join-refused', code, pullRequest: join.pullRequest, basePullRequest: join.basePullRequest, ...named }, []);
  }
  /**
   * Retargets the Work's own pull request to the branch of the stack's top, and records that top as its Base. A crash or an unknown outcome
   * between the PATCH and the record leaves nothing recorded: the next pass, before any discovery or start of this Work, is refused on the
   * same top and repeats the same PATCH.
   */
  async function retargetToTop(work: WorkRecord, configured: GitHubScope, pullRequest: number, top: Top): Promise<boolean> {
    const changed = deps.access.repository.changePullBase
      ? await deps.access.repository
          .changePullBase(configured, { pullRequest, base: top.branch })
          .catch(() => ({ kind: 'unknown' as const, code: 'PULL_BASE_CHANGE_FAILED' }))
      : { kind: 'known-failure' as const, code: 'PULL_BASE_CHANGE_NOT_COMPOSED' };
    if (changed.kind === 'changed') return retargeted(work, pullRequest, top);
    observe(work.work_id, 'stack-not-retargeted', [changed.code]);
    return false;
  }
  /** Records the top the Work's pull request now targets as its Base; returns whether it was recorded. */
  async function retargeted(work: WorkRecord, pullRequest: number, top: Top): Promise<boolean> {
    const recorded = await retargetStack(session, work.work_id, { ...top, pullRequest });
    observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-retargeted', []);
    return recorded === 'recorded';
  }
  /** The stack's top pull request as another open Work of the Factory in the same repository; null when it is not (a person's pull request, left as it is). */
  const ownTop = (work: WorkRecord, listing: readonly WorkRecord[], number: number | undefined) => {
    const found = ownWorkOf(work.repository.repositoryId, listing, number);
    const top = found?.work_id === work.work_id ? undefined : found;
    const pull = top?.publication?.pullRequest;
    if (!top || !pull) return null;
    const ticket = top.ticket.tracker === 'github' ? `#${top.ticket.number}` : top.ticket.key;
    return { base: top.work_id, ticket, basePullRequest: pull.number, branch: pull.headRef };
  };
  /** The open Work of the Factory in the repository whose published pull request is `number`. */
  const ownWorkOf = (repositoryId: number, listing: readonly WorkRecord[], number: number | undefined) =>
    listing.find(
      item =>
        item.result === 'open' &&
        item.repository.repositoryId === repositoryId &&
        item.publication?.state === 'published' &&
        item.publication.pullRequest?.number === number,
    );
  /** A base change that is GitHub's rebase after the Base's merge is adopted, never a block: the next discovery reads on the trunk. */
  async function adoptedBaseMerge(work: WorkRecord, decision: DiscoveryDecision, listing: readonly WorkRecord[]): Promise<boolean> {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    if (decision.outcome !== 'base-changed' || !configured) return false;
    const adopted = await observeBaseMerge({ session, repository: deps.access.repository, repo: configured, work, works: listing, pull: decision.pullRequest });
    if (adopted?.outcome === 'adopted') observe(work.work_id, 'publication-base-merge-adopted', []);
    return adopted?.outcome === 'adopted';
  }
  /** Returns whether a discovery read was made. */
  /** `listing`: every Work of the installation, read BEFORE this Work's remote read — another Work's attempt is recorded at its activation
   * commit, before any push, so each concurrent own publication the read can observe is already in it (ticket 61). */
  async function reconcileOne(listed: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    let step = publicationStep(listed);
    if (step.kind === 'evaluate') {
      discoverySpacing.forget(listed.work_id);
      const evaluated = await evaluatePublication(session, listed.work_id, step.basisExecutionId);
      if (evaluated === 'stale' || evaluated.state !== 'awaiting-discovery') {
        observe(listed.work_id, 'publication-evaluated', evaluated === 'stale' ? ['STALE'] : evaluated.reasons);
        return false;
      }
      const attempted = publicationAttempted({ publication: evaluated });
      step = { kind: 'discover', trigger: attempted ? 'after-publication' : 'verified', attempted };
    }
    if (!discoveryDue(listed, step, listing)) return false;
    const work = await readWork(session, listed.work_id);
    const publication = work?.publication;
    if (!work || !publication?.verified || handles.has(work.work_id)) return false;
    const verifiedPublication = { ...publication, verified: publication.verified };
    const { observation, observedAt, decision, visualEvidence } = await discover(work, verifiedPublication, step.attempted, listing);
    if (await adoptedBaseMerge(work, decision, listing)) return true;
    const recorded = await recordDiscovery(session, work.work_id, {
      basisExecutionId: publication.basisExecutionId,
      executionId: work.execution?.executionId ?? null,
      trigger: step.trigger,
      observedAt,
      ...descriptionTicket(work.ticket),
      decision,
      branch: observedBranch(observation),
      ...visualEvidence,
    });
    observe(work.work_id, recorded === 'stale' ? 'publication-stale' : `publication-${decision.outcome}`, decision.reasons);
    spaceDiscovery(work.work_id, decision);
    return true;
  }

  /**
   * Ticket 22: fresh complete read of the own PR (ticket 15 explanation, recorded), then the repair observation decides again in its own
   * commit. Only a correction still open, not charged, with its reasons current proceeds to admission; a failed read decides nothing.
   */
  async function revalidateRepair(
    work: WorkRecord,
    continuation = false,
  ): Promise<
    | { kind: 'repair'; basisExecutionId: string; request: NonNullable<ExecutionView['request']['repair']> }
    | { kind: 'repair-withdrawn' | 'repair-not-revalidated'; reasons: string[] }
  > {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    const target = checksTarget(work, configured);
    if (!target || !configured) return { kind: 'repair-not-revalidated', reasons: [target ? 'REPOSITORY_NOT_CONFIGURED' : 'OWN_PULL_REQUEST_NOT_PUBLISHED'] };
    // Ticket 23: the human feedback is read again too — a review approved/dismissed just before the start withdraws ITS reason (no charge
    // when nothing remains); an unreadable feedback never confirms a review request that is still relevant.
    const feedback = await observeFeedback({ session, repository: deps.access.repository, repo: () => configured }, work);
    if (feedback !== 'observed' && (work.correction?.reasons ?? []).some(item => item.code === 'HUMAN_CHANGES_REQUESTED')) {
      return { kind: 'repair-not-revalidated', reasons: ['PULL_REQUEST_FEEDBACK_NOT_READ'] };
    }
    let observation;
    try {
      observation = await deps.access.repository.readPullRequest({
        repo: configured,
        number: target.number,
        requirementsBase: target.requirementsBase,
      });
    } catch {
      return { kind: 'repair-not-revalidated', reasons: ['PULL_REQUEST_QUERY_FAILED'] };
    }
    if (observation.kind !== 'observed')
      return { kind: 'repair-not-revalidated', reasons: [observation.kind === 'unavailable' ? observation.code : 'PULL_REQUEST_NOT_READ'] };
    const evaluation = evaluateChecks({ at: new Date().toISOString(), expect: target.expect, observation });
    if ((await recordChecks(session, work.work_id, target, evaluation)) === 'stale') return { kind: 'repair-not-revalidated', reasons: ['STALE'] };
    // An uncertain/ineligible fresh read decides nothing (never admits on stale reasons, never withdraws).
    const fresh0 = repairTriggers({ checks: evaluation, publication: work.publication, readiness: work.readiness ?? null });
    // (Ticket 23: a correction of human requests only does not depend on the checks being conclusive.)
    // (Nor does a base update of a Stacked Work, or its rebase onto the trunk: read by the repair pass from its Base and the Works' records.)
    if (
      fresh0.kind === 'none' &&
      !fresh0.certain &&
      (work.correction?.reasons ?? []).some(item => !isHumanReason(item) && item.code !== 'BASE_UPDATE_REQUIRED' && item.code !== 'BASE_MERGED')
    )
      return { kind: 'repair-not-revalidated', reasons: fresh0.why };
    // With the Works' records: a Repair onto the trunk the reasons join is decided from the delivery of the Base.
    const observed = await observeRepair(
      session,
      work.work_id,
      () => deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase()),
      await deps.readWorks(),
    );
    const fresh = await readWork(session, work.work_id);
    const correction = fresh?.correction ?? null;
    const continues =
      continuation &&
      correction?.consumed === true &&
      correction.continuing === true &&
      fresh !== undefined &&
      undeliveredHuman(correction, [...fresh.previousExecutions, ...(fresh.execution ? [fresh.execution] : [])]).length > 0;
    if (
      !fresh ||
      !correction ||
      correction.correctionId !== work.correction?.correctionId ||
      (correction.consumed && !continues) ||
      fresh.publication?.state !== 'published'
    ) {
      return { kind: 'repair-withdrawn', reasons: [observed.outcome, ...observed.reasons] };
    }
    const reasons = correction.reasons ?? [];
    if (!reasons.length) return { kind: 'repair-not-revalidated', reasons: ['REPAIR_REASONS_MISSING'] };
    await recordRepairRevalidation(
      session,
      fresh.work_id,
      correction.correctionId,
      reasons.map(item => `${item.code}${item.subject ? `:${item.subject}` : ''}@${item.headSha}`).join(','),
    );
    return {
      kind: 'repair',
      basisExecutionId: fresh.publication.basisExecutionId,
      request: {
        correctionId: correction.correctionId,
        reasons: structuredClone(reasons),
        headSha: reasons[0]!.headSha,
        baseTip: evaluation.pullRequest.baseTip,
        ...(configured.repairUpdate ? { update: configured.repairUpdate } : {}),
        ...repairHumanTip(fresh.publication),
      },
    };
  }
  /**
   * Never a publication activation against the branch of a delivered Base: until the Repair onto the trunk is opened (it takes the
   * requested publication's place), the Work waits with `BASE_DELIVERED`; while that Base's merge commit is not read yet, with
   * `BASE_MERGE_COMMIT_UNREAD`.
   */
  const publicationOverDeliveredBase = (work: WorkRecord, listing: readonly WorkRecord[]): string[] => {
    if (work.correction) return [];
    const unread = baseMergeCommitUnread(work, listing);
    if (unread) return [`BASE_MERGE_COMMIT_UNREAD:${unread.branch}`];
    return ontoTrunkDue(work, listing) ? ['BASE_DELIVERED'] : [];
  };
  /** The fresh revalidation of an open correction before its admission: without an own pull request to read for a Repair onto the trunk. */
  const revalidate = (work: WorkRecord, continuation: boolean) =>
    ontoTrunkOnly(work.correction?.reasons) ? revalidateOntoTrunk(work) : revalidateRepair(work, continuation);
  /**
   * The revalidation of a Repair onto the trunk: there is no own pull request to read, so the repair observation decides again from the
   * Works' records (the delivery of the Base is final). It goes onto the Base's merge commit, the base tip its reason recorded.
   */
  async function revalidateOntoTrunk(work: WorkRecord): Promise<Awaited<ReturnType<typeof revalidateRepair>>> {
    const observed = await observeRepair(
      session,
      work.work_id,
      () => deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase()),
      await deps.readWorks(),
    );
    const fresh = await readWork(session, work.work_id);
    const correction = fresh?.correction ?? null;
    if (
      !fresh?.publication ||
      !correction ||
      correction.correctionId !== work.correction?.correctionId ||
      correction.consumed ||
      !ontoTrunkOnly(correction.reasons)
    )
      return { kind: 'repair-withdrawn', reasons: [observed.outcome, ...observed.reasons] };
    const reasons = correction.reasons!;
    await recordRepairRevalidation(
      session,
      fresh.work_id,
      correction.correctionId,
      reasons.map(item => `${item.code}:${item.subject ?? ''}@${item.headSha}`).join(','),
    );
    return {
      kind: 'repair',
      basisExecutionId: fresh.publication.basisExecutionId,
      request: { correctionId: correction.correctionId, reasons: structuredClone(reasons), headSha: reasons[0]!.headSha, baseTip: null },
    };
  }
  const reservedIn = (tried: ReadonlySet<string>) => [...tried].filter(id => handles.has(id)).length;
  const dispatcher = {
    view: () => ({ running: handles.size, last }),
    /** Whether an activity of this Work runs in THIS process (ticket 15 tracking skips it). */
    active: (work_id: string) => handles.has(work_id),
    /** Live monotonic duration of an Execution running in THIS process, or null (then the durable evidence is presented). */
    liveElapsed(executionId: string): number | null {
      return [...handles.values()].find(handle => handle.executionId === executionId)?.elapsed() ?? null;
    },
    /** External wait / cancellation entry (tickets 10/25): withdraws the active Execution's credentials and attempts their revocation. */
    /** Ticket 17: whether an Execution of this Work runs in THIS owner (cleanup never touches a Work in use). */
    running: (work_id: string) => handles.has(work_id),
    /** Ticket 17: a confirmed delivery interrupts the Work's running activity (before activation, `confirmActivation` refuses it). */
    interruptDelivered(work_id: string): 'interrupted' | 'not-running' {
      return handles.get(work_id)?.interrupt('delivered') ?? 'not-running';
    },
    /**
     * Ticket 25: after the durable cancellation commit, the running activity of THIS owner has its credentials withdrawn (renewal stopped,
     * worker notified, revocation attempted) FIRST, then its activity scope is interrupted (SDK abort, own boot stop, Slot after cessation).
     */
    async cancel(work_id: string): Promise<'interrupted' | 'not-running'> {
      const handle = handles.get(work_id);
      if (!handle) return 'not-running';
      await handle.withdraw('cancelled').catch(() => {});
      return handle.interrupt('cancelled');
    },
    async withdraw(work_id: string, reason: Extract<CredentialWithdrawal, 'external-wait' | 'cancelled'>): Promise<'withdrawn' | 'not-active'> {
      return (await handles.get(work_id)?.withdraw(reason)) ?? 'not-active';
    },
    /**
     * One dispatch pass of the owner loop (ticket 24, spec §4.3): every free Slot is filled in THIS pass, in queue order (repairs first, FIFO in
     * each category, no preemption, no global or per-repository mutex). Each candidate is revalidated and admitted on its own; a candidate
     * refused by its own attempt is skipped for the rest of the pass, keeps its position and never blocks the independents behind it. Each
     * admission re-checks the capacity in its commit (held Slots, including uncertain ones, are never free). At most `refusalsPerPass`
     * refused attempts per pass (bounded GitHub reads); the rest waits for the next pass, in place.
     */
    async tick() {
      if (ownerStop.signal.aborted) return;
      // Discovery is tracking (safe reads), not a trigger: it runs while paused too, before any selection.
      await attributedPublications();
      const tried = new Set<string>();
      const pass = randomUUID();
      for (;;) {
        if (ownerStop.signal.aborted || (await deps.paused())) return;
        if (tried.size - reservedIn(tried) >= refusalsPerPass) {
          observe(null, 'pass-refusal-limit', [`REFUSED_${refusalsPerPass}`]);
          return;
        }
        // The first observation of the pass is kept when a later step merely finds nothing more to do.
        if ((await deps.heldSlots()) >= installationCapacity(ports)) {
          if (!tried.size) observe(null, 'no-slot-available');
          return;
        }
        if (!(await dispatchOne(tried, pass))) {
          if (!tried.size) observe(null, 'nothing-eligible');
          return;
        }
      }
    },
    async stop() {
      ownerStop.stop();
      await Promise.allSettled([...handles.values()].map(handle => handle.done));
      // Read again once every Execution has ended: their administrative stops count while they end.
      return ownerStop.stop();
    },
  };

  /** One candidate of the pass: false when none is left. A refused attempt is recorded in `tried` and observed, never retried in this pass. */
  /** Ticket 48: the repository's Builder budget adjustment, under the `builder-v1` model budget only (throws above the maximum). */
  function builderBudgetOf(configuredScope: AccessDependencies['repositories'][number] | undefined) {
    return ports.builder.modelBudget === 'builder-v1' ? builderBudgetPolicy(configuredScope?.builderBudget) : null;
  }
  /** The Builder budget adjustment and, under `reviewer-v1` only, the Reviewers' (absent: the release's); throws above either maximum. */
  function budgetsOf(configuredScope: AccessDependencies['repositories'][number] | undefined) {
    const reviewerBudget = ports.reviews?.reviewer.modelBudget === 'reviewer-v1' ? reviewerBudgetPolicy(configuredScope?.reviewerBudget) : null;
    return { builderBudget: builderBudgetOf(configuredScope), ...(reviewerBudget ? { reviewerBudget } : {}) };
  }
  /**
   * The Builder policies of an Execution: publish-only for a publication activation, with the repository's budget adjustment and, except
   * for a publication, the sources of the repository's active MCP Profiles.
   */
  function executionPolicies(
    publication: ExecutionView['request']['publication'] | undefined,
    builderBudget: ReturnType<typeof builderBudgetPolicy>,
    configuredScope: AccessDependencies['repositories'][number] | undefined,
  ) {
    return {
      ...(publication ? publishOnly(ports.builder) : ports.builder),
      ...(builderBudget ? { builderBudget } : {}),
      ...workingMcp({ policies: { mcp: configuredScope?.mcp }, publication }),
    };
  }
  async function dispatchOne(tried: Set<string>, pass: string): Promise<boolean> {
    const works = await deps.readWorks();
    // Ticket 22 (spec §4.3): repairs before normal Works, FIFO in each category, no preemption of a running activity.
    const candidates = queueOrder(
      works.filter(work => work.result === 'open' && work.queue.pending && !handles.has(work.work_id) && !tried.has(work.work_id)),
    ).map(work => ({
      work_id: work.work_id,
      blockers: dispatchBlockers({ impediments: work.impediments, evaluation: work.dependencies.latest, currentAttempt: deps.currentAttempt(work) }).concat(
        deps.runBlockers?.(work, works) ?? [],
        publicationOverDeliveredBase(work, works),
      ),
    }));
    // Ticket 22: a repair whose fresh revalidation cannot conclude (read failed, not configured, stale) or that was withdrawn is skipped for
    // THIS pass, keeping its position; the next eligible Work is tried (one impeded repair never stalls the dispatch). Ticket 24: such a
    // skip is a refused attempt of the pass (`tried`), counted against `refusalsPerPass`.
    const skipped = new Set<string>();
    let work!: WorkRecord;
    let revalidated: Extract<Awaited<ReturnType<typeof revalidateRepair>>, { kind: 'repair' }> | undefined;
    for (;;) {
      if (skipped.size && tried.size - reservedIn(tried) >= refusalsPerPass) return false;
      const next = selectNext(candidates.filter(item => !skipped.has(item.work_id))).next;
      if (!next) {
        if (skipped.size) observe(null, 'nothing-eligible', [...skipped]);
        return false;
      }
      tried.add(next);
      const candidate = works.find(item => item.work_id === next)!;
      const pending = candidate.correction;
      // Ticket 23: or the continuation of a CHARGED correction that received human requests during its activity (same charge, preserved).
      const continuation = Boolean(
        pending?.consumed &&
        pending.continuing &&
        candidate.publication?.state === 'published' &&
        undeliveredHuman(pending, [...candidate.previousExecutions, ...(candidate.execution ? [candidate.execution] : [])]).length,
      );
      if (awaitsAnswer(resumeBasis(candidate)?.end) || !pending || (pending.consumed && !continuation) || !observationDriven(pending)) {
        work = candidate;
        break;
      }
      // Ticket 22 (spec §10 step 2): immediately before admission, the requirements and reasons are read AGAIN (fresh complete read of the
      // own PR); reasons that disappeared are dropped and a correction left without any is withdrawn without charge.
      const result = await revalidate(candidate, continuation);
      if (result.kind === 'repair') {
        work = candidate;
        revalidated = result;
        break;
      }
      observe(candidate.work_id, result.kind, result.reasons);
      skipped.add(candidate.work_id);
    }
    const authorization = await revalidateAuthorization(work);
    if (!authorization.ok) {
      // Nothing starts without the Ticket's authorization; only the cycle desk's reads count towards cancelling the Work.
      observe(work.work_id, 'authorization-not-confirmed', authorization.reasons);
      return true;
    }
    // After a Question: only its accepted answer is a recovery basis; after a COMPLETED Execution: only an authorized concrete scope
    // change (ticket 11). Both are re-checked in the admission commit; a later Ticket/link edit is never one.
    const previous = resumeBasis(work);
    const scopeUpdateIds = pendingScope(work).map(update => update.scopeUpdateId);
    let resume: NonNullable<ExecutionView['request']['resume']> | undefined;
    let publication: NonNullable<ExecutionView['request']['publication']> | undefined;
    let reconciliation: NonNullable<ExecutionView['request']['reconciliation']> | undefined;
    let repair: NonNullable<ExecutionView['request']['repair']> | undefined;
    if (revalidated) {
      resume = { previousExecutionId: revalidated.basisExecutionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'REPAIR_REQUESTED' };
      repair = revalidated.request;
    }
    if (resume) {
      /* ticket 22 repair resumption decided above */
    } else if (previous?.end && awaitsAnswer(previous.end)) {
      const answered = previous.end.questionId ? await readQuestion(session, previous.end.questionId) : null;
      if (!answered?.answer || answered.workId !== work.work_id || answered.executionId !== previous.executionId) {
        observe(work.work_id, 'refused', ['QUESTION_NOT_ANSWERED']);
        return true;
      }
      resume = {
        previousExecutionId: previous.executionId,
        questionId: answered.questionId,
        answerSha256: answered.answer.sha256,
        scopeUpdateIds,
        reason: 'QUESTION_ANSWERED',
      };
      // Ticket 21: a reconciliation Execution that asked keeps its reconciliation request (the same authorization, the same preservation check).
      if (previous.request.reconciliation) reconciliation = structuredClone(previous.request.reconciliation);
      // Ticket 22: a repair Execution that asked keeps its repair request (same correction, same reasons, same charge).
      if (previous.request.repair) repair = structuredClone(previous.request.repair);
    } else if (previous && work.publication?.state === 'reconciling' && reconciliationInterrupted(work, previous)) {
      // Real run q21-human-v4: the reconciliation Execution was interrupted (transient worker failure): ticket 26's operational recovery
      // continues it with the SAME reconciliation request (preserve check, later lease) and the authorization stays bound (no resume).
      reconciliation = structuredClone(previous.request.reconciliation!);
    } else if (previous && work.publication?.state === 'reconciling') {
      // The ONE human change the reconciliation in force incorporates (re-checked in the admission commit).
      const inForce = reconciliationInForce(work.publication);
      const divergence = work.publication.divergences?.find(item => item.divergenceId === inForce?.divergenceId);
      if (!inForce || inForce.mode !== 'incorporate' || !awaitingExecution(inForce) || !divergence) {
        observe(work.work_id, 'refused', ['RECONCILIATION_NOT_AUTHORIZED']);
        return true;
      }
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds: [], reason: 'HUMAN_CHANGE_INCORPORATION' };
      reconciliation = {
        divergenceId: inForce.divergenceId,
        expected: structuredClone(inForce.expected),
        authorizedRemote: inForce.authorizedRemote,
        localHead: divergence.local ?? previous.review?.rounds.at(-1)?.handoff.summary?.head ?? '',
        strategy: 'rebase-unless-agents-documents-another',
      };
    } else if (previous?.end?.outcome === 'completed' && scopeUpdateIds.length) {
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'SCOPE_UPDATED' };
    } else if (
      previous &&
      work.publication?.state === 'requested' &&
      work.publication.verified &&
      work.publication.expectedRemote &&
      publicationResumes(previous, work.publication.basisExecutionId)
    ) {
      // Ticket 14: the requested publication activation, with exactly the recorded verified commit and lease expectation (re-checked in the commit).
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'PUBLICATION_REQUESTED' };
      publication = {
        basisExecutionId: work.publication.basisExecutionId,
        head: work.publication.verified.head,
        branch: work.publication.branch,
        base: work.publication.base,
        marker: work.publication.marker,
        expectedRemote: work.publication.expectedRemote,
        pullRequest: work.publication.update ?? null,
      };
    }
    // Ticket 22: every later activation of a CHARGED correction (Question resume, ticket 26 interruption recovery or continuation) keeps its
    // repair request — reasons, human tips, base tip — and delivers the reasons deferred since the charge (re-checked in the admission commit).
    // A human correction too: a recovery without the previous session would otherwise lose the operator's requests.
    if (!publication && !reconciliation && work.correction?.consumed && observationDriven(work.correction)) {
      const id = work.correction.correctionId;
      const last =
        repair ??
        [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].reverse().find(item => item.request.repair?.correctionId === id)?.request
          .repair;
      if (last) {
        const known = new Set(last.reasons.map(fingerprint));
        repair = {
          ...structuredClone(last),
          reasons: [...last.reasons, ...(work.correction.pendingReasons ?? []).filter(item => !known.has(fingerprint(item)))].slice(0, 16),
        };
      }
    }
    // Ticket 26: after an interrupted Execution, its basis (operational recovery or clean-stop continuation), re-checked in the commit.
    const interruption = interruptionBasis(work);
    const { attemptId } = await freshEvaluation(work);
    // Jira ticket 04 (agent context): the Builder has no Jira client or token; the controller reads the Card's text now and hands it over
    // with the request. An unreadable Card never starts on a guess.
    // So are the comments of the Ticket, read with the Work's first Execution (v1); later Executions carry the same.
    const ticketText = await ticketOf(deps.ticketAccess, work);
    if (ticketText.kind !== 'observed') {
      observe(work.work_id, 'refused', ticketText.reasons);
      return true;
    }
    const configuredScope = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    // The repository's Builder budget adjustment (validated by the configuration: at most 8x) travels with the Execution's policies,
    // and its Reviewer budget adjustment with the Execution, under `reviewer-v1` only: a later configuration change never alters them.
    let budgets: ReturnType<typeof budgetsOf>;
    try {
      budgets = budgetsOf(configuredScope);
    } catch (error) {
      observe(work.work_id, 'refused', [(error as Error).message]);
      return true;
    }
    const { builderBudget, ...reviewerBudget } = budgets;
    const policies = executionPolicies(publication, builderBudget, configuredScope);
    // Without a persistent disk the Execution publishes its verified commit in its own boot; admission keeps
    // this only when the adapter it takes declares no persistent disk.
    const publishInBoot = !publication && Boolean(ports.reviews?.rounds);
    // The money already spent by the Work, summed from the activities it observed: the cost ceiling is decided with it, in the admission commit.
    const spent = await workSpend(work, ports);
    const admission = await admitExecution(session, {
      ...(interruption ? { interruption } : {}),
      now: (ports.calendar ?? Date).now(),
      work_id: work.work_id,
      attemptId,
      // An unavailable adapter stays eligible, with its Slots closed: a Work only it can run waits for them.
      adapters: ports.sandboxes.map(item => ({
        adapter: item.adapter,
        capacity: deps.unavailableAdapters?.includes(item.adapter) ? 0 : item.capacity,
      })),
      authorizationObservedAt: authorization.observedAt,
      request: {
        ticket: work.ticket.url,
        repository: work.repository.repository,
        base: startBranch(work),
        branch: workBranchName(work.ticket, work.work_id),
        policies,
        ...reviewerBudget,
        ...ticketText.request,
        ...(publication ? { publication } : {}),
        ...(reconciliation ? { reconciliation } : {}),
        ...(repair ? { repair } : {}),
        ...(publishInBoot ? { publishInBoot: true as const } : {}),
        ...activeProfiles(policies, configuredScope),
      },
      ...(resume ? { resume } : {}),
      limits: configuredScope ?? {},
      spent,
    });
    if (admission.kind === 'refused') {
      observe(work.work_id, 'refused', admission.reasons);
      return true;
    }
    observe(work.work_id, 'reserved');
    // Ticket 24: the dispatch pass that reserved the Execution is handed to Sandbox.start as evidence.
    const handle = conduct(work, admission.execution, pass);
    handles.set(work.work_id, { ...handle, done: handle.done.finally(() => handles.delete(work.work_id)) });
    return true;
  }
  return dispatcher;
}

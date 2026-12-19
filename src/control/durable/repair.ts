import type { ClosedCorrection, ConfiguredRepository, RepairReason, StackAncestry, StackConflict, StackOwnTrunkConflict } from '../types.js';
import { exhaustionCodes } from '../rules/budget.js';
import { notPublishableImpediment, publishedOverTrunk } from '../rules/dependencies.js';
import {
  correctionClosure,
  correctionNextStep,
  fingerprint,
  observationDriven,
  repairCodes,
  repairDecision,
  repairTriggers,
  repeatedImpediment,
  unpublishedRepairClosure,
  unpublishedRepairImpediment,
  type RepairDecision,
  type TriggerOutcome,
} from '../rules/repair.js';
import { humanReasons, isHumanReason, refusedOwnRepair, undeliveredHuman } from '../rules/feedback.js';
import { reviewIncompleteStepOf } from '../rules/recovery.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { readyForHumanReview } from '../rules/readiness.js';
import {
  ancestryAnswers,
  sameConflictHeads,
  stackRebaseQuery,
  stackRebaseReason,
  stackTrunkConflict,
  stackTrunkUpdateReason,
  trunkConflictQuery,
  trunkOnlyConflict,
  type BaseHead,
} from '../rules/stack-rebase.js';
import { baseMergedReason, baseMergedTarget } from '../rules/base-merge.js';
import { executionsOf } from '../rules/executions.js';
import type { CodeRepository } from '../../code-repository/index.js';
import type { GitHubScope } from '../../contracts/index.js';
import { markInCorrection } from './feedback.js';
import { changeWork, guardedChange, loadWork, openCurrentWork, ticketIndexIn, workExists, type WorkRecord, type WorkTx } from './work-record.js';
import { closeCorrection, openCorrectionPending } from './budget.js';
import { activeExecution } from './execution.js';
import { pendingScope } from './scope.js';
import type { Session } from './store.js';

// Ticket 22 (spec §4.3, §10): the Factory follows the SAME own pull request and turns EFFECTIVE impediments of its latest recorded checks
// explanation (ticket 15) into the Work's existing correction — no extra queue, no per-event state machine, no consumption ACK. One commit
// per Work and pass; never while an Execution of the Work is active. Nothing is launched here: the dispatcher selects the repair (first,
// FIFO) and revalidates it with a fresh read before admission.

type Limits = Pick<ConfiguredRepository, 'correctionLimit' | 'recoveryLimit'>;
export type RepairObservation = { outcome: 'stale' | 'busy' | 'closed' | 'continued' | RepairDecision['kind']; correctionId: string | null; reasons: string[] };
const summary = (reasons: readonly RepairReason[]) =>
  reasons
    .map(item => `${item.code}${item.subject ? `:${item.subject}` : ''}`)
    .join(',')
    .slice(0, 200);

/** A correction that closed `not-publishable` blocks the Work with its next step, whether or not GitHub confirms a conflict. */
function blockUnpublishedRepair(work: WorkRecord, outcome: ClosedCorrection['outcome'], correctionId: string, now: string): boolean {
  if (outcome !== 'not-publishable') return false;
  if (work.impediments.some(item => item.code === notPublishableImpediment)) return false;
  work.impediments.push(
    unpublishedRepairImpediment({
      workId: work.work_id,
      correctionId,
      reasons: work.publication?.reasons ?? [],
      since: now,
      conflict: work.checks?.latest.conflict === 'conflict',
      ownPullRequest: ownPullRequestOf(work) !== null,
      reviewIncomplete: reviewIncompleteStepOf(work),
    }),
  );
  return true;
}

/** A Work whose correction closed `not-publishable` before the block existed receives it on the repair pass, once. */
function recoverUnpublishedBlock(work: WorkRecord, now: string, event: (name: 'repair-block-recovered', detail: string) => void) {
  const recovered = unpublishedRepairClosure(work);
  if (recovered && blockUnpublishedRepair(work, recovered.outcome, recovered.correctionId, now)) event('repair-block-recovered', recovered.correctionId);
}

/** Whether a human request enters the correction now: anything on a published own PR, an explicit repair on its refused one. */
function humanRequestEligible(item: { state: string; code: string }, published: boolean, refusedOwn: boolean): boolean {
  if (published) return true;
  if (item.state === 'in-correction') return true;
  return refusedOwn && item.code === 'EXPLICIT_REPAIR';
}
/**
 * Human reasons entering the correction: pending requests only on the Work's published own PR, or an explicit repair on its own PR whose last
 * publication was refused while the block stands.
 */
function humanReasonsFor(work: WorkRecord, head: string) {
  const published = work.publication?.state === 'published';
  const refusedOwn = refusedOwnRepair(work);
  const eligible = (work.feedback?.requests ?? []).filter(item => humanRequestEligible(item, published, refusedOwn));
  return humanReasons(eligible, work.correction?.correctionId ?? null, head);
}

/**
 * One repair observation of a Work, in ONE commit, from its durable facts only: close a correction whose work is reconciled; otherwise
 * decide from the recorded explanation whether to open, consolidate, withdraw (no charge) or block a repeated event. `listing`: the Works of
 * the installation, where a Delivered Base of the Work is found (Delivered is final, so a listing read before the commit is current).
 */
export async function observeRepair(
  session: Session,
  work_id: string,
  limits: (repository: string) => Limits | undefined,
  listing: readonly WorkRecord[] = [],
): Promise<RepairObservation> {
  const observed = await guardedChange(session, work_id, openCurrentWork, async (work, tx) => {
    const now = new Date().toISOString();
    const base = work.stack ? await loadWork(tx, work.stack.base) : null;
    refreshTrunkConflict(work, base, now, bottomBranchOf(work, listing));
    // An active (reserved/started/held/not ceased) Execution: new facts wait for its next safe activation (no parallel writer).
    if (activeExecution(work.execution ?? null)) return { outcome: 'busy' as const, correctionId: work.correction?.correctionId ?? null, reasons: [] };
    const event = (name: 'repair-consolidated' | 'repair-withdrawn' | 'repair-repeated' | 'repair-continued' | 'repair-block-recovered', detail: string) =>
      work.history.push({
        at: now,
        event: name,
        origin: 'controller-repair',
        correctionId: work.correction?.correctionId ?? null,
        detail: detail.slice(0, 512),
      });
    const executions = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
    const head = work.publication?.verified?.head ?? work.checks?.latest.pullRequest.headSha ?? work.publication?.pullRequest?.headSha ?? '';
    const requests = work.feedback?.requests ?? [];
    // Ticket 23 (spec §10 step 5): human requests recorded while a CHARGED correction is open entered it (commit order) and stay in the same
    // correction/charge; nothing reaches its running activity. They wait for its next safe activation (`continuing`).
    if (work.correction?.consumed) {
      const known = new Set((work.correction.reasons ?? []).map(fingerprint));
      const added = humanReasons(
        requests.filter(item => item.state === 'pending'),
        null,
        head,
      ).filter(item => !known.has(fingerprint(item)));
      if (added.length) {
        work.correction.reasons = [...(work.correction.reasons ?? []), ...added].slice(0, 32);
        markInCorrection(work, work.correction, head || null);
        adoptHuman(work);
        event('repair-consolidated', `+${summary(added)} (for its next safe activation)`);
      }
    }
    const closure = correctionClosure({
      correction: work.correction,
      execution: work.execution,
      previousExecutions: work.previousExecutions,
      publication: work.publication,
      queuePending: work.queue.pending,
    });
    if (closure.kind === 'close') {
      const correctionId = work.correction!.correctionId;
      const undelivered = undeliveredHuman(work.correction, executions);
      // Spec §10 step 6: never closed with relevant feedback of this correction still pending: activated again, same identity and charge —
      // ONCE per new published basis. An unpublishable/blocked/diverged result closes it; its undelivered requests return to pending.
      if (undelivered.length && closure.outcome === 'published' && work.correction!.continuedBasis !== closure.basisExecutionId) {
        work.correction!.continuing = true;
        work.correction!.continuedBasis = closure.basisExecutionId;
        work.queue = { ...work.queue, pending: true };
        event('repair-continued', summary(undelivered));
        return { outcome: 'continued' as const, correctionId, reasons: undelivered.map(item => item.subject ?? item.code) };
      }
      closeCorrection(work, now, closure.outcome, closure);
      blockUnpublishedRepair(work, closure.outcome, correctionId, now);
      noteWaiting(work, now);
      return { outcome: 'closed' as const, correctionId, reasons: [closure.outcome] };
    }
    // A Work whose correction closed `not-publishable` before the block existed still receives the same Impediment and next step.
    recoverUnpublishedBlock(work, now, event);
    const trunkUpdate = trunkUpdateOf(work, listing);
    const observed = observedTriggers(work, base, listing, now, trunkUpdate);
    // Human triggers join the observed ones, on the published own PR or an explicit repair on its refused one.
    const human = humanReasonsFor(work, head);
    const combined = [...(observed.kind === 'triggers' ? observed.reasons : []), ...human];
    // The checks' certainty decides only impediment reasons: a correction of human requests only, none of them left, is certainly empty.
    const humanOnlyCorrection = Boolean(work.correction?.reasons?.length) && (work.correction?.reasons ?? []).every(isHumanReason);
    const triggers: TriggerOutcome = combined.length
      ? { kind: 'triggers', reasons: combined }
      : observed.kind === 'none' && humanOnlyCorrection
        ? { ...observed, certain: true }
        : observed;
    const decision = repairDecision({ triggers, correction: work.correction, closed: work.corrections ?? [] });
    // A repeated-event block lasts while the repeated reasons are still observed; only a CERTAIN read (a new head/result) lifts it.
    const certain = triggers.kind === 'triggers' || triggers.certain;
    if (decision.kind !== 'repeated' && certain && work.impediments.some(item => item.code === repairCodes.repeated))
      work.impediments = work.impediments.filter(item => item.code !== repairCodes.repeated);
    switch (decision.kind) {
      case 'open': {
        const publication = work.publication!;
        const wasPending = work.queue.pending;
        const humanOnly = decision.reasons.every(isHumanReason);
        openCorrectionPending(
          work,
          await ticketIndexIn(tx),
          now,
          `${humanOnly ? 'human feedback' : 'effective impediment'}: ${summary(decision.reasons)}`,
          limits(work.repository.repository),
          {
            reasons: decision.reasons,
            headSha: head || decision.reasons[0]!.headSha,
            basisExecutionId: publication.basisExecutionId,
            trigger: humanOnly ? 'human-feedback' : 'effective-impediment',
          },
        );
        if (work.correction) work.correction.queueWasPending = wasPending;
        markInCorrection(work, work.correction!, head || null);
        break;
      }
      case 'consolidate':
        work.correction!.reasons = decision.reasons;
        markInCorrection(work, work.correction!, head || null);
        adoptHuman(work);
        event('repair-consolidated', `+${summary(decision.added)}${decision.dropped.length ? ` -${summary(decision.dropped)}` : ''}`);
        break;
      case 'defer':
        // Charged correction: the new reasons wait (uncharged) for its next safe activation; never recorded as treated by it.
        work.correction!.pendingReasons = [...(work.correction!.pendingReasons ?? []), ...decision.added].slice(-16);
        event('repair-consolidated', `deferred +${summary(decision.added)}`);
        break;
      case 'withdraw': {
        event('repair-withdrawn', `-${summary(decision.dropped)}`);
        const wasPending = work.correction?.queueWasPending === true;
        closeCorrection(work, now, 'withdrawn', { head: null, basisExecutionId: null });
        // Nothing of the correction remains: no charge, no pending activation (unless something else is pending), no exhaustion block for it.
        work.queue = { ...work.queue, pending: wasPending || Boolean(work.pendingRecovery) || pendingScope(work).length > 0 };
        work.impediments = work.impediments.filter(item => item.code !== exhaustionCodes.corrections);
        break;
      }
      case 'repeated':
        if (!work.impediments.some(item => item.code === repairCodes.repeated)) {
          work.impediments.push(repeatedImpediment(decision.reasons, decision.correctionIds, now));
          event('repair-repeated', `${decision.reasons.map(fingerprint).join(',')}<-${decision.correctionIds.join(',')}`);
        }
        break;
      case 'none':
        break;
    }
    await markTrunkUpdatedIf(tx, trunkUpdate, decision);
    if (work.correction && work.correction.trigger !== 'internal' && (decision.kind === 'open' || decision.kind === 'consolidate')) {
      work.correction.nextStep = correctionNextStep(work.correction.reasons ?? [], work.budget?.corrections);
    }
    noteWaiting(work, now);
    return { outcome: decision.kind, correctionId: work.correction?.correctionId ?? null, reasons: decision.kind === 'none' ? decision.why : [] };
  });
  return observed === 'stale' ? { outcome: 'stale' as const, correctionId: null, reasons: [] } : observed;
}

/**
 * The effective impediments of the own pull request, and for a Stacked Work the rebase onto its Base (`base`: the Base's record) when that
 * Base is ready at a head the Work does not contain; a comparison not yet read leaves an otherwise empty observation uncertain. Once the
 * Base it is published over was Delivered (found in `listing`), the rebase onto the trunk, which every other reason joins.
 */
function observedTriggers(
  work: WorkRecord,
  base: WorkRecord | null,
  listing: readonly WorkRecord[],
  now: string,
  trunkUpdate: { reason: RepairReason; top: WorkRecord } | null = null,
): TriggerOutcome {
  const below = baseHeadOf(base);
  const checked = trunkConflictOut(
    work,
    repairTriggers({ checks: work.checks?.latest ?? null, publication: work.publication, readiness: work.readiness ?? null }),
    below,
  );
  const merged = baseMergedReason({ ...work, executions: executionsOf(work) }, listing, now);
  // Any other reason goes with it onto the trunk; the rebase onto the merge commit is what resolves a conflict there.
  if (merged) return withTrigger(checked, merged, true);
  const stacked = stackRebaseReason(work, below);
  if (stacked.kind === 'triggers') return withTrigger(checked, stacked.reason);
  if (trunkUpdate) return withTrigger(checked, trunkUpdate.reason);
  return stacked.kind === 'unknown' && checked.kind === 'none' ? { kind: 'none', certain: false, why: ['BASE_ANCESTRY_NOT_READ'] } : checked;
}
/** The triggers read plus one more reason; `dropConflict` when the rebase onto the new base is what resolves a conflict with the old one. */
function withTrigger(checked: TriggerOutcome, reason: RepairReason, dropConflict = false): TriggerOutcome {
  const observed = checked.kind === 'triggers' ? checked.reasons : [];
  return { kind: 'triggers', reasons: [...(dropConflict ? withoutConflict(observed) : observed), reason] };
}

const withoutConflict = (reasons: readonly RepairReason[]) => reasons.filter(item => item.code !== 'MERGE_CONFLICT');

/**
 * Re-read on each observation: it ends when the pull request stops conflicting, the Base's head changes or the Base is Delivered. The
 * bottom branch of the stack names the Work its own conflict updates.
 */
function refreshTrunkConflict(work: WorkRecord, base: WorkRecord | null, now: string, bottomBranch: string | null) {
  if (!work.stack) return;
  const trunkConflict = stackTrunkConflict(work, baseHeadOf(base), now, work.stack.trunkConflict, bottomBranch);
  if (trunkConflict || work.stack.trunkConflict) work.stack.trunkConflict = trunkConflict;
}

/**
 * A conflict only with the trunk is no Repair, whatever the Base's fact (inherited, own or unknown): without other reasons nothing remains,
 * certainly. Repairs of checks and human review still apply.
 */
function trunkConflictOut(work: WorkRecord, checked: TriggerOutcome, base: BaseHead | null): TriggerOutcome {
  if (checked.kind !== 'triggers' || !trunkOnlyConflict(work, base)) return checked;
  const reasons = withoutConflict(checked.reasons);
  const conflict = work.stack ? work.stack.trunkConflict : null;
  const code = conflict ? conflict.code : 'STACK_TRUNK_CONFLICT_UNKNOWN';
  return reasons.length ? { kind: 'triggers', reasons } : { kind: 'none', certain: true, why: [code] };
}

/**
 * Whether the Work is due a Repair onto the trunk: its verified content, never published and without its own pull request, targets the
 * branch of a Base Delivered among `listing`.
 */
export const ontoTrunkDue = (work: WorkRecord, listing: readonly WorkRecord[]) =>
  baseMergedTarget({ ...work, executions: executionsOf(work) }, listing) !== null;

/** Ticket 23: human reasons folded into an INTERNAL correction make it observation-driven (mixed): its Builder receives them like any repair. */
function adoptHuman(work: WorkRecord) {
  const correction = work.correction;
  if (!correction || observationDriven(correction) || !(correction.reasons ?? []).some(isHumanReason)) return;
  correction.trigger = 'human-feedback';
  correction.basisExecutionId ??= work.publication?.basisExecutionId ?? null;
}
const waitingStep =
  "Human requests are recorded and wait for this Work's published own pull request; they enter a correction on the next published result. " +
  'Nothing is retried meanwhile. Inspect with `factory show <work>`; to change the request instead, use `factory update-scope <work> --reason <text>`.';
/** Non-blocking note (no history growth): pending human requests with no correction and no published own PR to fold them into. */
function noteWaiting(work: WorkRecord, now: string) {
  const feedback = work.feedback;
  if (!feedback) return;
  const waiting = !work.correction && work.publication?.state !== 'published' && feedback.requests.some(item => item.state === 'pending');
  if (waiting && !feedback.waiting) feedback.waiting = { since: now, nextStep: waitingStep };
  else if (!waiting && feedback.waiting) feedback.waiting = null;
}

/** The Base's fact at its current head: its latest checks evaluation speaks only for the head of its pull request. */
const baseConflictAt = (base: WorkRecord, head: string) => {
  const latest = base.checks?.latest;
  return latest && latest.pullRequest.headSha === head ? latest.conflict : ('unknown' as const);
};
/**
 * The Base of a Stacked Work as the stack rebase rule sees it: open, with its published pull request; null otherwise. Settled with no
 * correction or activity of its own under way (its head is not about to change), and ready when also ready for human review at that head:
 * a Base that is itself being rebased moves the Work above only once it is ready again (one level at a time).
 */
export function baseHeadOf(base: WorkRecord | null | undefined): BaseHead | null {
  const pull = base?.result === 'open' && base.publication?.state === 'published' ? base.publication.pullRequest : null;
  if (!base || !pull) return null;
  const settled = settledOf(base);
  return {
    work_id: base.work_id,
    settled,
    ready: settled && readyAt(base, pull.headSha),
    branch: pull.headRef,
    head: pull.headSha,
    conflict: baseConflictAt(base, pull.headSha),
  };
}
/** Nothing of the Work's own under way: no correction, no pending queue entry, no active Execution. */
export const settledOf = (base: WorkRecord) => !base.correction && !base.queue.pending && !activeExecution(base.execution ?? null);
/** Out of draft and ready at the pull request's CURRENT head (a readiness of an older head says nothing). */
const readyAt = (base: WorkRecord, head: string) => base.readiness?.latest.basis.headSha === head && readyForHumanReview(base.readiness);

/**
 * Compares the head of a Stacked Work's ready Base with the Work's head, when that comparison is not recorded yet, and records it on the
 * Work's stack (still the same heads); for the bottom of a stack whose Work above is in `STACK_OWN_TRUNK_CONFLICT`, compares the trunk tip
 * read in its checks with its own head. A failed read records nothing: the Repair waits for the next pass.
 */
async function recordStackAncestry(deps: { stacks?: StackComparison; session: Session }, work: WorkRecord, listing: readonly WorkRecord[]) {
  const target = work.stack ? baseAncestryTarget(work, listing) : bottomAncestryTarget(work, listing);
  if (target) await recordAncestry(deps, work, target);
}
type AncestryTarget = {
  query: { baseHead: string; head: string };
  sameHead: (current: WorkRecord) => boolean;
  write: (current: WorkRecord, ancestry: StackAncestry) => void;
};
function baseAncestryTarget(work: WorkRecord, listing: readonly WorkRecord[]): AncestryTarget | null {
  const stack = work.stack!;
  const query = ancestryQuery(work, baseHeadOf(listing.find(item => item.work_id === stack.base)));
  if (!query || ancestryAnswers(stack.ancestry, query)) return null;
  return {
    query,
    sameHead: current => Boolean(current.stack) && current.publication?.pullRequest?.headSha === query.head,
    write: (current, ancestry) => {
      current.stack!.ancestry = ancestry;
    },
  };
}
/** The bottom of a stack needs the trunk comparison only while a Work above it is in `STACK_OWN_TRUNK_CONFLICT`. */
function bottomAncestryTarget(work: WorkRecord, listing: readonly WorkRecord[]): AncestryTarget | null {
  if (!publishedOverTrunk(work) || !ownConflictAboveFrom(work, listing, false)) return null;
  const query = trunkAncestryQuery(work);
  if (!query || ancestryAnswers(work.trunkAncestry, query)) return null;
  return {
    query,
    sameHead: current =>
      !current.stack && current.publication?.pullRequest?.headSha === query.head && current.checks?.latest.pullRequest.baseTip === query.baseHead,
    write: (current, ancestry) => {
      current.trunkAncestry = ancestry;
    },
  };
}
async function recordAncestry(deps: { stacks?: StackComparison; session: Session }, work: WorkRecord, target: AncestryTarget) {
  const repository = deps.stacks?.repository;
  const repo = deps.stacks?.repo(work.repository.repository);
  if (!repo || !repository?.compareCommits) return;
  const compared = await repository.compareCommits(repo, target.query.baseHead, target.query.head).catch(() => null);
  if (compared?.state !== 'complete') return;
  const ancestry: StackAncestry = {
    ...target.query,
    contained: compared.status === 'ahead' || compared.status === 'identical',
    at: new Date().toISOString(),
  };
  await guardedChange(deps.session, work.work_id, target.sameHead, current => target.write(current, ancestry));
}
/** The heads to compare: for the rebase onto a ready Base, else for a conflict that may be only with the trunk. */
const ancestryQuery = (work: WorkRecord, base: BaseHead | null) => stackRebaseQuery(work, base) ?? trunkConflictQuery(work, base);
/** The trunk tip read in the bottom's checks, against its linked own head; null while the checks do not speak for that head and trunk. */
function trunkAncestryQuery(work: WorkRecord): { baseHead: string; head: string } | null {
  const publication = work.publication;
  const head = publication?.state === 'published' ? publication.pullRequest?.headSha : null;
  const latest = work.checks?.latest;
  if (!head || !latest) return null;
  if (latest.pullRequest.headSha !== head || latest.pullRequest.baseRef !== work.repository.base) return null;
  const tip = latest.pullRequest.baseTip;
  return tip ? { baseHead: tip, head } : null;
}
/** The open Work right above `work_id` on the recorded stack, or null when none or more than one stands there. */
function workAbove(work_id: string, listing: readonly WorkRecord[]): WorkRecord | null {
  const above = listing.filter(item => item.result === 'open' && item.stack?.base === work_id);
  return above.length === 1 ? above[0]! : null;
}
/** The bottom of the Work's recorded stack and the branch its pull request publishes from, or null when the records do not lead to one. */
function bottomBranchOf(work: WorkRecord, listing: readonly WorkRecord[]): string | null {
  const seen = new Set<string>();
  let current: WorkRecord | undefined = work;
  while (current?.stack) {
    if (seen.has(current.work_id)) return null;
    seen.add(current.work_id);
    current = listing.find(item => item.work_id === current!.stack!.base);
  }
  return current ? publishedBranch(current) : null;
}
const publishedBranch = (work: WorkRecord) =>
  work.publication?.state === 'published' ? (work.publication.pullRequest?.headRef ?? work.publication.branch ?? null) : null;
/**
 * The `STACK_TRUNK_UPDATE_REQUIRED` Repair the bottom Work owes, with the Work in `STACK_OWN_TRUNK_CONFLICT` above it: the Works below
 * that Work are read from the records, one level at a time, until it is found. Null for any Work that is not the bottom of such a stack.
 */
function trunkUpdateOf(work: WorkRecord, listing: readonly WorkRecord[]): { reason: RepairReason; top: WorkRecord } | null {
  if (work.result !== 'open' || !publishedOverTrunk(work)) return null;
  const own = baseHeadOf(work);
  if (!own) return null;
  const carries = carriesTrunkUpdate(work);
  const found = ownConflictAboveFrom(work, listing, carries);
  if (!found) return null;
  const reason = stackTrunkUpdateReason({
    top: { work_id: found.above.work_id, conflict: found.conflict },
    below: found.below,
    bottom: { head: own.head, trunkTip: trunkAncestryQuery(work)?.baseHead ?? null, ancestry: work.trunkAncestry ?? null },
    trunk: work.repository.base,
  });
  return reason ? { reason, top: found.above } : null;
}
/** Whether the Work's own open correction is the stack's trunk update (the trigger stays current while that correction waits to start). */
const carriesTrunkUpdate = (work: WorkRecord) => Boolean(work.correction?.reasons?.some(item => item.code === 'STACK_TRUNK_UPDATE_REQUIRED'));
type StackState = { ready: boolean; settled: boolean };
/**
 * Walks the recorded stack up from this bottom to the first Work in `STACK_OWN_TRUNK_CONFLICT`, with every Work below it read. While
 * the bottom itself carries the trunk update correction, its own correction and activity do not hold the reason back.
 */
function ownConflictAboveFrom(
  work: WorkRecord,
  listing: readonly WorkRecord[],
  selfUpdating: boolean,
): { above: WorkRecord; conflict: StackOwnTrunkConflict; below: StackState[] } | null {
  const below: StackState[] = [];
  const seen = new Set<string>();
  let current: WorkRecord | null = work;
  while (current && !seen.has(current.work_id)) {
    seen.add(current.work_id);
    below.push(stackStateOf(current, selfUpdating && current.work_id === work.work_id));
    const above = workAbove(current.work_id, listing);
    const conflict = ownConflictOf(above, selfUpdating);
    if (conflict) return { above: above!, conflict, below };
    current = above;
  }
  return null;
}
const stackStateOf = (work: WorkRecord, updating: boolean): StackState => {
  const state = baseHeadOf(work);
  return { ready: updating || Boolean(state?.ready), settled: updating || Boolean(state?.settled) };
};
const ownConflictOf = (above: WorkRecord | null, selfUpdating: boolean): StackOwnTrunkConflict | null => {
  const conflict = above?.stack?.trunkConflict;
  if (conflict?.code !== 'STACK_OWN_TRUNK_CONFLICT') return null;
  return selfUpdating ? { ...conflict, bottomUpdatedTo: null } : conflict;
};
/** Records on the Work above, for its head in `STACK_OWN_TRUNK_CONFLICT`, the trunk tip its bottom was updated to: one update per head. */
async function markTrunkUpdatedIf(tx: WorkTx, update: { reason: RepairReason; top: WorkRecord } | null, decision: RepairDecision) {
  if (decision.kind === 'withdraw') return releaseTrunkUpdates(tx, decision.dropped);
  if (!update) return;
  const seen = update.top.stack?.trunkConflict;
  if (seen?.code !== 'STACK_OWN_TRUNK_CONFLICT' || !update.reason.baseTip) return;
  const tip = update.reason.baseTip;
  await changeWork(tx, update.top.work_id, work => {
    const stack = work.stack;
    const conflict = stack?.trunkConflict;
    if (!stack || !sameOwnConflict(conflict, seen)) return false;
    work.stack = { ...stack, trunkConflict: { ...conflict, bottomUpdatedTo: tip } };
  });
}
/**
 * A trunk update withdrawn before it ran never updated the bottom: the Work above gets its update back for that head, so the conflict
 * does not wait forever for an update that did not happen.
 */
async function releaseTrunkUpdates(tx: WorkTx, dropped: readonly RepairReason[]) {
  for (const reason of dropped) {
    const top = reason.code === 'STACK_TRUNK_UPDATE_REQUIRED' ? reason.evidence?.find(item => item.startsWith('stack-top-work:')) : undefined;
    if (!top || !reason.baseTip) continue;
    await changeWork(tx, top.slice('stack-top-work:'.length), work => {
      const stack = work.stack;
      const conflict = stack?.trunkConflict;
      if (!stack || conflict?.code !== 'STACK_OWN_TRUNK_CONFLICT' || conflict.bottomUpdatedTo !== reason.baseTip) return false;
      work.stack = { ...stack, trunkConflict: { ...conflict, bottomUpdatedTo: null } };
    });
  }
}
const sameOwnConflict = (conflict: StackConflict | null | undefined, seen: StackOwnTrunkConflict): conflict is StackOwnTrunkConflict =>
  conflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && sameConflictHeads(conflict, seen);
type StackComparison = { repository: Pick<CodeRepository, 'compareCommits'>; repo(repository: string): GitHubScope | undefined };

/** History of the fresh revalidation that let the repair proceed to admission (its reasons, as read immediately before). */
export const recordRepairRevalidation = (session: Session, work_id: string, correctionId: string, detail: string) =>
  guardedChange(session, work_id, workExists, work => {
    // Deduplicated: a revalidation repeated because admission was refused (e.g. no Slot) appends nothing new.
    const last = [...work.history].reverse().find(item => item.event === 'repair-revalidated');
    if (last && 'correctionId' in last && last.correctionId === correctionId && last.detail === detail.slice(0, 512)) return;
    work.history.push({
      at: new Date().toISOString(),
      event: 'repair-revalidated',
      origin: 'controller-repair',
      correctionId,
      detail: detail.slice(0, 512),
    });
  });

/**
 * Whether the repair observation of a Work is due: a correction to follow, its own published pull request, human requests waiting, a
 * `not-publishable` closure still owed its block, or the delivery of the Base it is published over before that pull request exists.
 */
function repairDue(work: WorkRecord, listing: readonly WorkRecord[]): boolean {
  const pending = (work.feedback?.requests ?? []).some(item => item.state === 'pending') || Boolean(work.feedback?.waiting);
  if (work.correction || work.publication?.state === 'published' || pending || unpublishedRepairClosure(work)) return true;
  return ontoTrunkDue(work, listing);
}
/** The repair pass of the owner loop (after checks and readiness): one observation per open published Work not running in this owner. */
export function createRepairDesk(deps: {
  session: Session;
  readWorks(): Promise<WorkRecord[]>;
  busy(work_id: string): boolean;
  limits(repository: string): Limits | undefined;
  /** Absent: no Stacked Work is compared with its Base (nothing rebases it). */
  stacks?: StackComparison;
}) {
  return {
    async pass(signal: AbortSignal) {
      const listing = await deps.readWorks();
      for (const work of listing) {
        if (signal.aborted) return;
        if (work.result !== 'open' || deps.busy(work.work_id)) continue;
        await recordStackAncestry(deps, work, listing);
        if (!repairDue(work, listing)) continue;
        await observeRepair(deps.session, work.work_id, deps.limits, listing);
      }
    },
  };
}

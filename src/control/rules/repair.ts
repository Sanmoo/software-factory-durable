import { impediment } from './impediment-owner.js';
import type {
  AcceptedMergeMethods,
  BudgetCounter,
  ChecksEvaluation,
  ClosedCorrection,
  PublicationView,
  ReadinessView,
  RepairReason,
  RepairRequest,
  RepairUpdate,
  WorkCorrection,
} from '../types.js';
import { feedbackSection, retryOrCancelStep } from './feedback.js';
import { isHumanReason, repairEvidenceLines, repairReasonLines } from './repair-facts.js';
import { notPublishableImpediment } from './dependencies.js';
import { humanTips } from './preservation-gate.js';
import { rebaseOnly } from './checks.js';
import { notYetPublished, type TrunkMove } from './base-merge.js';
import { sinceRestart } from './environment.js';
import { appliesWorkflowPatch, workflowPatchRepairLines, type RepairWorkflowPatch } from './workflow-patch.js';

// Pure rules of ticket 22 (spec §4.3, §9.2, §9.3, §10): which observed facts of the Work's OWN pull request are EFFECTIVE impediments the
// Builder can repair (confirmed conflict, a current required check that failed, a strict requirement that effectively demands updating
// the branch), how they consolidate into the Work's correction, when a correction is withdrawn or closed, the repair queue order and the
// repair section of the Builder's prompt. No I/O, clock or randomness. Nothing here bypasses, approves or merges anything.

/** What never triggers a repair by itself (spec §10): waiting CI/review, unknown mergeability, optional/old results, base advancing (loose
 * lag), operational/uncertain causes, unsupported/merge-blocking base rules (ticket 39: operator), a human ready flag (operator). */
/** `certain`: a complete, eligible read confirmed no effective impediment (the only outcome that may withdraw or lift anything). */
export type TriggerOutcome = { kind: 'triggers'; reasons: RepairReason[] } | { kind: 'none'; why: string[]; certain: boolean };

/**
 * Whether the confirmed conflict with the base is left to the human whose commit the branch holds: rebase is the only method the repository
 * accepts and the branch holds a commit someone else pushed, which the Factory never rewrites — and a merge would fix `mergeable` without
 * making the branch replayable.
 */
export const leftToHuman = (
  checks: Pick<ChecksEvaluation, 'conflict' | 'acceptedMergeMethods'>,
  publication: Pick<PublicationView, 'divergences' | 'reconciliation'> | null | undefined,
) => checks.conflict === 'conflict' && rebaseOnly(checks.acceptedMergeMethods) && humanTips(publication).length > 0;
/** The one confirmed conflict with the base, with the fact that decided it, unless it is left to the human whose commit the branch holds. */
function mergeConflict(
  checks: ChecksEvaluation,
  publication: PublicationView | null | undefined,
): { code: 'MERGE_CONFLICT'; subject: string | null; evidence: string[] } | null {
  if (leftToHuman(checks, publication) || checks.conflict !== 'conflict') return null;
  return {
    code: 'MERGE_CONFLICT',
    subject: checks.pullRequest.baseRef,
    evidence: [checks.conflictEvidence ?? 'mergeable:false', `base-tip:${checks.pullRequest.baseTip ?? 'unknown'}`],
  };
}
const evidenceOf = (checks: ChecksEvaluation, context: string | undefined) =>
  checks.requirements
    .filter(item => item.context === context)
    .flatMap(item =>
      item.results
        .filter(result => result.classification === 'failed')
        .map(result => `${result.kind}:${result.name}:${result.conclusion ?? result.status}${result.url ? `:${result.url}` : ''}`.slice(0, 300)),
    )
    .slice(0, 4);
/** Event identity: a check failure belongs to the head; a conflict/strict update to the head AND the base tip it was observed against. */
/** Ticket 23: a human request is identified by itself, never by the head or base (a push never makes it a new or a different request). */
export const fingerprint = (reason: Pick<RepairReason, 'code' | 'subject' | 'headSha' | 'baseTip'>) =>
  isHumanReason(reason)
    ? `${reason.code}:${reason.subject ?? ''}`
    : `${reason.code}:${reason.subject ?? ''}@${reason.headSha}${reason.code === 'REQUIRED_CHECK_FAILED' ? '' : `^${reason.baseTip ?? 'unknown'}`}`;

/**
 * Effective impediments of the CURRENT explanation (ticket 15) of the Work's linked own PR at a head the Factory itself linked. Any
 * incomplete, changed, unowned or closed observation decides nothing (uncertain is never a trigger). Each trigger names its evidence.
 */
export function repairTriggers(input: {
  checks: ChecksEvaluation | null;
  publication: PublicationView | null | undefined;
  readiness?: Pick<ReadinessView, 'humanReady'> | null;
}): TriggerOutcome {
  const { checks, publication } = input;
  const pull = publication?.state === 'published' ? publication.pullRequest : null;
  if (!pull) return { kind: 'none', certain: false, why: ['OWN_PULL_REQUEST_NOT_PUBLISHED'] };
  if (!checks) return { kind: 'none', certain: false, why: ['CHECKS_NOT_EVALUATED'] };
  if (checks.pullRequest.number !== pull.number) return { kind: 'none', certain: false, why: ['CHECKS_OF_ANOTHER_PULL_REQUEST'] };
  const head = checks.pullRequest.headSha;
  if (checks.completeness.pullRequest !== 'complete' || !head) return { kind: 'none', certain: false, why: ['PULL_REQUEST_NOT_READ'] };
  // A head the Factory never linked is a human change (ticket 21), never repaired over.
  if (!publication!.linkedHeads?.includes(head) || head !== pull.headSha) return { kind: 'none', certain: false, why: ['HEAD_NOT_LINKED_BY_FACTORY'] };
  const why: string[] = [];
  if (checks.reasons.some(item => item.category === 'closed') || checks.outcome === 'not-applicable') why.push('PULL_REQUEST_CLOSED');
  if (checks.reasons.some(item => item.category === 'ownership')) why.push('OWNERSHIP_DISPUTED');
  if (checks.reasons.some(item => item.category === 'indeterminate')) why.push('EVALUATION_INDETERMINATE');
  // A human ready over the Factory's draft leaves the merge to that person: not a repair. A human draft suspends nothing.
  if (input.readiness?.humanReady) why.push('HUMAN_READY');
  if (why.length) return { kind: 'none', certain: false, why };
  const at = checks.completedAt ?? checks.at;
  const reasons: RepairReason[] = [];
  let unevidenced = false;
  const add = (code: RepairReason['code'], subject: string | null, evidence: string[]) => {
    const reason = { code, subject, headSha: head, baseTip: checks.pullRequest.baseTip, observedAt: at, evidence };
    if (!reasons.some(item => fingerprint(item) === fingerprint(reason))) reasons.push(reason);
  };
  // Confirmed (tri-state) conflict only: unknown mergeability is never a trigger. The evidence names the fact that decided it.
  const conflict = mergeConflict(checks, publication);
  if (conflict) add(conflict.code, conflict.subject, conflict.evidence);
  for (const reason of checks.reasons) {
    if (reason.category !== 'repair') continue;
    const evidence = evidenceOf(checks, reason.subject);
    if (evidence.length) add('REQUIRED_CHECK_FAILED', reason.subject ?? null, evidence);
    else unevidenced = true;
  }
  // Strict: the branch is CONFIRMED behind the current base tip of a strict requirement (complete comparison). It is an effective
  // requirement only when nothing else is still pending: while CI waits, a base that keeps advancing is not a repair (spec §9.3/§10).
  const waiting = checks.reasons.some(item => item.category === 'wait');
  if (checks.reasons.some(item => item.category === 'strict') && checks.strict.state === 'behind' && !waiting) {
    add('STRICT_UPDATE_REQUIRED', checks.pullRequest.baseRef, [
      `behind-by:${checks.strict.behindBy ?? 'unknown'}`,
      `base-tip:${checks.pullRequest.baseTip ?? 'unknown'}`,
      `sources:${checks.strict.sources.slice(0, 4).join('+')}`,
    ]);
  }
  // A failed requirement without a matching failed result to show is not evidence of a defect: uncertain, never a trigger nor a resolution.
  if (unevidenced) return { kind: 'none', certain: false, why: ['FAILURE_EVIDENCE_MISSING'] };
  if (!reasons.length) return noRemainingImpediment(checks, publication);
  return { kind: 'triggers', reasons: reasons.slice(0, 16) };
}

/**
 * Nothing is left to repair: only a complete, eligible read of the own head without any effective impediment CONFIRMS that none remains; the
 * conflict left to the human whose commit the branch holds is an impediment the Factory does not repair, so it confirms nothing and the
 * correction (if any) is kept.
 */
function noRemainingImpediment(checks: ChecksEvaluation, publication: PublicationView | null | undefined): TriggerOutcome {
  return leftToHuman(checks, publication)
    ? { kind: 'none', certain: false, why: ['HUMAN_COMMIT_ONLY_REBASE'] }
    : { kind: 'none', certain: true, why: ['NO_EFFECTIVE_IMPEDIMENT'] };
}

export type RepairDecision =
  /** Open a NEW correction (new repair sequence; charged once at its confirmed start). */
  | { kind: 'open'; reasons: RepairReason[] }
  /** Fold the reasons into the open correction: same identity, sequence and charge; no new queue entry. */
  | { kind: 'consolidate'; added: RepairReason[]; dropped: RepairReason[]; reasons: RepairReason[] }
  /** New reasons while the correction is charged: pending (uncharged) until its next safe activation delivers them, never "treated". */
  | { kind: 'defer'; added: RepairReason[] }
  /** Every reason of a correction that never started disappeared: withdrawn without charge. */
  | { kind: 'withdraw'; dropped: RepairReason[] }
  /** The same failure on the same head was already treated by a closed correction: block (operator), never spend again. */
  | { kind: 'repeated'; reasons: RepairReason[]; correctionIds: string[] }
  | { kind: 'none'; why: string[] };

/**
 * Spec §10 steps 1, 2, 5 and 7. An open correction that has not started absorbs/loses reasons and is withdrawn when none remain; one that
 * started (charged) only records new reasons (they wait for its next safe activation or for its closure). With no open correction, reasons
 * already treated by a closed correction on the SAME head are a repeated event: they block instead of opening another correction.
 */
/** Opened by the repair observation (ticket 22 impediments or ticket 23 human feedback), not by the internal seam. */
export const observationDriven = (correction: Pick<WorkCorrection, 'trigger'> | null | undefined) =>
  correction?.trigger === 'effective-impediment' || correction?.trigger === 'human-feedback';

export function repairDecision(input: { triggers: TriggerOutcome; correction: WorkCorrection | null; closed: readonly ClosedCorrection[] }): RepairDecision {
  const { correction } = input;
  const current = input.triggers.kind === 'triggers' ? input.triggers.reasons : [];
  const known = new Set([...(correction?.reasons ?? []), ...(correction?.pendingReasons ?? [])].map(fingerprint));
  // An uncertain/ineligible read decides nothing: the correction (and its queue position) is kept as it is.
  if (input.triggers.kind === 'none' && !input.triggers.certain) return { kind: 'none', why: input.triggers.why };
  if (correction && !correction.consumed) {
    const fresh = new Set(current.map(fingerprint));
    const dropped = (correction.reasons ?? []).filter(item => !fresh.has(fingerprint(item)));
    // Only a correction opened by the observation (effective impediments, ticket 23 human feedback) is withdrawn by it.
    if (!current.length) return observationDriven(correction) ? { kind: 'withdraw', dropped } : { kind: 'none', why: ['CORRECTION_NOT_OBSERVATION_DRIVEN'] };
    const added = current.filter(item => !known.has(fingerprint(item)));
    // Same reasons but newer details (base tip, evidence) are refreshed too: the repair works on what is CURRENT, never on a stale tip.
    const detail = (item: RepairReason) => JSON.stringify({ ...item, observedAt: null });
    const details = new Set((correction.reasons ?? []).map(detail));
    if (!added.length && !dropped.length && current.every(item => details.has(detail(item)))) return { kind: 'none', why: ['CORRECTION_UNCHANGED'] };
    return { kind: 'consolidate', added, dropped, reasons: current };
  }
  if (correction) {
    // Charged and not closed: new reasons are recorded for its next safe activation, never a parallel writer or a second charge.
    const added = current.filter(item => !known.has(fingerprint(item)));
    return added.length ? { kind: 'defer', added } : { kind: 'none', why: ['CORRECTION_IN_PROGRESS'] };
  }
  if (!current.length) return { kind: 'none', why: input.triggers.kind === 'none' ? input.triggers.why : [] };
  const treated = new Map<string, string>();
  // Only a correction that actually ran (charged) treated its reasons; a withdrawn one never started and spent nothing.
  for (const closed of input.closed) if (closed.charged) for (const reason of closed.reasons) treated.set(fingerprint(reason), closed.correctionId);
  const repeated = current.filter(item => treated.has(fingerprint(item)));
  const fresh = current.filter(item => !treated.has(fingerprint(item)));
  // Ticket 23: a NEW human request is never blocked by an old repeated impediment: it opens a correction with the fresh reasons only.
  if (repeated.length && !fresh.some(isHumanReason))
    return { kind: 'repeated', reasons: repeated, correctionIds: [...new Set(repeated.map(item => treated.get(fingerprint(item))!))] };
  return { kind: 'open', reasons: fresh };
}

type ExecutionFacts = {
  executionId: string;
  state: string;
  slot: { held: boolean };
  end: { outcome: string; cessation: string } | null;
  charge?: { correctionId: string | null } | null;
  request: { publication?: unknown };
};
/**
 * Spec §10 step 6: a CHARGED correction closes after its Executions ended with confirmed cessation and the publication of its result was
 * reconciled (linked, not publishable, or settled for the operator) — never waiting for remote CI. A question, failure, timeout or pending
 * publication keeps it open (same identity/charge).
 */
export function correctionClosure(input: {
  correction: WorkCorrection | null;
  execution: ExecutionFacts | null;
  previousExecutions: readonly ExecutionFacts[];
  publication: PublicationView | null | undefined;
  queuePending: boolean;
}): { kind: 'open' } | { kind: 'close'; outcome: ClosedCorrection['outcome']; head: string | null; basisExecutionId: string | null } {
  const { correction, execution, publication } = input;
  if (!correction?.consumed || !execution || input.queuePending) return { kind: 'open' };
  if (execution.state !== 'ended' || execution.slot.held || execution.end?.cessation !== 'confirmed') return { kind: 'open' };
  const own = [...input.previousExecutions, execution].filter(item => item.charge?.correctionId === correction.correctionId);
  const implementation = [...own].reverse().find(item => !item.request.publication && item.end?.outcome === 'completed') ?? null;
  const last = own.at(-1)!;
  // Only a completed repair basis (or its publication activation) can close it; a question/failure/timeout/stop waits for its own flow.
  if (!implementation || (last.end?.outcome !== 'completed' && !last.request.publication)) return { kind: 'open' };
  if (!publication || publication.basisExecutionId !== implementation.executionId) return { kind: 'open' };
  if (publication.state === 'published')
    return { kind: 'close', outcome: 'published', head: publication.verified?.head ?? null, basisExecutionId: implementation.executionId };
  if (publication.state === 'not-publishable') return { kind: 'close', outcome: 'not-publishable', head: null, basisExecutionId: implementation.executionId };
  if (publication.state === 'blocked' || publication.state === 'diverged' || publication.state === 'base-changed') {
    return {
      kind: 'close',
      outcome: `publication-${publication.state}`,
      head: publication.verified?.head ?? null,
      basisExecutionId: implementation.executionId,
    };
  }
  return { kind: 'open' };
}

/** A charged correction that carries a developer's request. */
const humanCharged = (correction: WorkCorrection | null | undefined): correction is WorkCorrection =>
  Boolean(correction?.consumed && (correction.reasons ?? []).some(isHumanReason));
/**
 * Whether the verified basis of a charged correction that carries a developer's request still needs a publication activation of its
 * own. Such a request may produce no commit (Visual evidence, the description of the pull request) or a commit already on the own branch
 * (a planned boot swap preserved it): the own pull request then already sits at the verified head, and only a publication activation
 * publishes the evidence and updates the description (ADR 0021), without a push. Once, per correction and basis: an attempt of that basis
 * (a publication activation of it, or its in-boot publication) ends it. A correction of observed reasons only is linked as before.
 */
export function feedbackPublicationDue(input: {
  correction: WorkCorrection | null | undefined;
  publication: Pick<PublicationView, 'basisExecutionId' | 'verified' | 'attempts'> | null | undefined;
  executions: readonly {
    executionId: string;
    charge?: { correctionId: string | null } | null;
    request: { publication?: { basisExecutionId: string } | null };
  }[];
}): boolean {
  const { correction, publication } = input;
  if (!humanCharged(correction) || !publication?.verified) return false;
  const basis = input.executions.find(item => item.executionId === publication.basisExecutionId);
  if (basis?.charge?.correctionId !== correction.correctionId) return false;
  const ofBasis = new Set([
    basis.executionId,
    ...input.executions.filter(item => item.request.publication?.basisExecutionId === basis.executionId).map(item => item.executionId),
  ]);
  return !(publication.attempts ?? []).some(attempt => ofBasis.has(attempt.executionId));
}

/** Spec §4.3: repairs before normal Works, FIFO in each category (repair sequence / admission sequence), without preemption. */
export function queueOrder<T extends { queue: { category: 'normal' | 'repair'; sequence: number; repairSequence?: number } }>(items: readonly T[]): T[] {
  const repairs = items
    .filter(item => item.queue.category === 'repair')
    .sort((a, b) => (a.queue.repairSequence ?? 0) - (b.queue.repairSequence ?? 0) || a.queue.sequence - b.queue.sequence);
  return [...repairs, ...items.filter(item => item.queue.category !== 'repair').sort((a, b) => a.queue.sequence - b.queue.sequence)];
}

export const repairCodes = { repeated: 'REPAIR_EVENT_ALREADY_TREATED' } as const;
export function repeatedImpediment(reasons: readonly RepairReason[], correctionIds: readonly string[], since: string) {
  return impediment({
    code: repairCodes.repeated,
    scope: 'work' as const,
    since,
    nextStep:
      `The same effective impediment on the same head (${reasons
        .map(item => `${item.code}${item.subject ? `:${item.subject}` : ''}`)
        .join(', ')
        .slice(0, 300)}) was already treated by correction ${correctionIds.join(', ').slice(0, 120)}; the Factory does not spend another correction on it. ` +
      'Inspect the pull request and its evidence (`factory show`); a new head or a changed result is evaluated again. The Factory never bypasses, approves or merges.',
  });
}

/**
 * A correction closed `not-publishable` before the block existed still owes its Impediment: no correction is open, the last closed one
 * ended `not-publishable`, the publication stays `not-publishable` and the Work carries no such block. Null for any other Work.
 */
export function unpublishedRepairClosure(input: {
  correction?: WorkCorrection | null | undefined;
  corrections?: readonly ClosedCorrection[] | undefined;
  publication?: { state: string } | null | undefined;
  impediments: readonly { code: string }[];
}): ClosedCorrection | null {
  const last = input.corrections?.at(-1);
  if (input.correction || input.publication?.state !== 'not-publishable' || last?.outcome !== 'not-publishable') return null;
  return input.impediments.some(item => item.code === notPublishableImpediment) ? null : last;
}

/**
 * A correction closed `not-publishable`: nothing reopens it on its own (neither the same conflict on the same head nor a review that ended
 * incomplete), so the Work shows a block with the operator's next step instead of stopping silently, with or without a confirmed conflict.
 */
export function unpublishedRepairImpediment(input: {
  workId: string;
  correctionId: string;
  reasons: readonly string[];
  since: string;
  /** The pull request still had a confirmed merge conflict when the correction closed. */
  conflict?: boolean;
  /** The Work has its own pull request: the head it shows is content the Factory never verified. */
  ownPullRequest?: boolean;
  /** The incomplete reviewers' next step, when the publication was refused because the review ended REVIEW_INCOMPLETE. */
  reviewIncomplete?: string | null;
}) {
  const reasons = input.reasons.join(', ').slice(0, 200) || 'content not verified';
  const conflict = input.conflict ? ' and the pull request still has a confirmed merge conflict' : '';
  const unverified = input.ownPullRequest
    ? ' The head the pull request shows is content the Factory never verified: the work preserved on its branch was never published as verified.'
    : '';
  const retry = input.reviewIncomplete
    ? `${input.reviewIncomplete} Otherwise, ${retryOrCancelStep(input.workId)}.`
    : `To try again, request a repair with \`factory repair ${input.workId} --reason <text>\`; otherwise ${retryOrCancelStep(input.workId)}.`;
  return impediment({
    code: notPublishableImpediment,
    scope: 'work' as const,
    since: input.since,
    nextStep: `Correction ${input.correctionId} ended without anything publishable (${reasons})${conflict}.${unverified} ${retry}`,
  });
}

/** The reason that replays the Work's own commits onto the trunk after the delivery of its Base, when present. */
const mergedBase = (reasons: readonly RepairReason[]) => reasons.find(item => item.code === 'BASE_MERGED' && item.upstream);
/**
 * Whether the repair must update the branch (conflict, strict, or its Base's new head), onto which tip (null = unknown) and which branch:
 * the one a base update names (a Base's branch, maybe not the Execution's base), or null for the Execution's base. `baseTip`: the base tip
 * the Factory read when the repair started (`RepairRequest.baseTip`); a conflict or strict update goes onto it, so a base that only advanced
 * after the reasons were recorded is used as it is now. A Base update goes onto exactly the Base head found ready, never a newer one, and a
 * Repair onto the trunk onto exactly the Base's merge commit, whatever else it carries.
 * `ancestors`: every tip that must still be an ancestor of the fetched base (otherwise the base was rewritten).
 */
export function updateTarget(
  reasons: readonly RepairReason[],
  baseTip: string | null = null,
): { tip: string | null; branch: string | null; ancestors: string[] } | null {
  const pinned = pinnedReason(reasons);
  const targeted = pinned ? [pinned] : reasons.filter(item => onTheBase.includes(item.code));
  if (!targeted.length) return null;
  const tips = targeted.map(item => item.baseTip).filter((tip): tip is string => tip !== null);
  const tip = (pinned ? pinned.baseTip : baseTip) ?? tips[0] ?? null;
  return { tip, branch: pinned ? namedBranch(pinned) : null, ancestors: [...new Set(tip ? [...tips, tip] : tips)] };
}
/** The branch a pinned reason names as its own tip: a Base update names the Base's or the trunk's branch; the move onto the trunk none. */
const namedBranch = (pinned: RepairReason) => (pinned.code === 'BASE_UPDATE_REQUIRED' || pinned.code === 'STACK_TRUNK_UPDATE_REQUIRED' ? pinned.subject : null);
/** An Execution as far as the review base of the Work goes: the base it was prepared on, the repair and rounds it recorded and a restart. */
type ReviewBaseExecution = {
  request: { baseCommit?: string | null; repair?: { reasons: readonly RepairReason[]; baseTip: string | null } | null };
  bootNotice?: { origin?: 'rewritten' | 'restarted' | undefined } | undefined;
  review?: {
    rounds: readonly {
      handoff: { status: 'captured' | 'failure'; summary: { base: string } | null };
      versions: { base: string | null };
    }[];
  } | null;
};
/** The base of the last captured round of an Execution whose repair updated the base, or null. */
function lastUpdatedBase(executions: readonly ReviewBaseExecution[]): string | null {
  for (const execution of [...executions].reverse()) {
    const repair = execution.request.repair;
    if (!repair || !updateTarget(repair.reasons, repair.baseTip)) continue;
    const round = [...(execution.review?.rounds ?? [])].reverse().find(item => item.handoff.status === 'captured' && item.handoff.summary);
    if (round?.versions.base) return round.versions.base;
  }
  return null;
}
/** The Executions whose rounds can decide the review base: since the last restart, and since the merge commit on a move onto the trunk. */
function reviewBaseExecutions(input: { move?: { onto: string } | null; restarted?: boolean; executions: readonly ReviewBaseExecution[] }) {
  if (input.restarted) return [];
  const since = sinceRestart(input.executions);
  if (!input.move) return since;
  const moved = since.findIndex(item => item.request.baseCommit === input.move?.onto);
  return moved < 0 ? [] : since.slice(moved);
}
/**
 * The base a review capture of an Execution uses: the tip a repair updates the branch onto; else the base in which an update repair last
 * had the Work's content reviewed, since the last restart from the base and, on a move onto the trunk, since the Execution prepared on the
 * merge commit; else the merge commit of the move or the base the Execution was prepared on. A round captured on any other base never
 * decides it.
 */
export function reviewBase(input: {
  repair?: { reasons: readonly RepairReason[]; baseTip: string | null } | null;
  /** The merge commit of the move onto the trunk, when the Execution makes one. */
  move?: { onto: string } | null;
  /** The Execution restarted the Work from the base: no round of an earlier Execution counts. */
  restarted?: boolean;
  /** The base the Execution was prepared on. */
  prepared: string;
  /** The Work's earlier Executions, oldest first. */
  executions: readonly ReviewBaseExecution[];
}): string {
  const update = input.repair ? updateTarget(input.repair.reasons, input.repair.baseTip) : null;
  return update?.tip ?? lastUpdatedBase(reviewBaseExecutions(input)) ?? input.move?.onto ?? input.prepared;
}
/** The reason whose own tip the update goes onto: the Base or trunk update, else the Repair onto the trunk. */
const pinnedReason = (reasons: readonly RepairReason[]) =>
  reasons.find(item => item.code === 'BASE_UPDATE_REQUIRED' || item.code === 'STACK_TRUNK_UPDATE_REQUIRED') ?? mergedBase(reasons);
/** The latest commit someone else pushed to the Work branch, recorded with the repair request so it updates by merge and keeps it. */
export function repairHumanTip(publication: Parameters<typeof humanTips>[0]): Pick<RepairRequest, 'humanTip'> {
  const tip = humanTips(publication).at(-1);
  return tip ? { humanTip: tip } : {};
}
/** The reasons that update the branch onto the Execution's own base. */
const onTheBase: readonly RepairReason['code'][] = ['MERGE_CONFLICT', 'STRICT_UPDATE_REQUIRED', 'BASE_MERGED'];
/** The reasons that update the branch onto a base tip read when they were observed, not onto a tip of their own. */
const unpinnedOnTheBase: readonly RepairReason['code'][] = ['MERGE_CONFLICT', 'STRICT_UPDATE_REQUIRED'];
/** Whether a repair request updates onto a base tip read from the pull request (a conflict or a strict update), which a resumption reads again. */
export const readsBaseTip = (repair: { reasons: readonly RepairReason[] }) => repair.reasons.some(item => unpinnedOnTheBase.includes(item.code));
/**
 * The repair request a resumption after a Question carries: the base tip read again from the pull request replaces the one recorded, in the
 * request and in each conflict or strict reason together (its `base-tip:` evidence too), so the earlier tip is neither the target, a required
 * ancestor nor a fact shown to the Builder any more; reasons that become the same reason on the new tip are kept once. The reasons that pin
 * their own tip (a Base update, a move onto the trunk) are kept as they are.
 */
export function withBaseTip<T extends { reasons: readonly RepairReason[]; baseTip: string | null }>(repair: T, tip: string): T {
  const moved = repair.reasons.map(item =>
    unpinnedOnTheBase.includes(item.code)
      ? { ...item, baseTip: tip, evidence: item.evidence.map(fact => (fact.startsWith('base-tip:') ? `base-tip:${tip}` : fact)) }
      : item,
  );
  return { ...repair, baseTip: tip, reasons: moved.filter((item, index) => moved.findIndex(other => fingerprint(other) === fingerprint(item)) === index) };
}
/**
 * A charged correction's request with the reasons deferred since its charge. With the base tip read again on a resumption (`tip`), the
 * deferred conflict or strict reasons go onto it too: none brings back a tip read earlier.
 */
export function withPendingReasons<T extends { reasons: readonly RepairReason[]; baseTip: string | null }>(
  repair: T,
  pending: readonly RepairReason[],
  tip: string | null,
): T {
  const known = new Set(repair.reasons.map(fingerprint));
  const joined = { ...structuredClone(repair), reasons: [...repair.reasons, ...pending.filter(item => !known.has(fingerprint(item)))] };
  const moved = tip ? withBaseTip(joined, tip) : joined;
  return { ...moved, reasons: moved.reasons.slice(0, 16) };
}
/** The identity of a reason across a re-read of the base tip: a conflict or a strict update is the same reason on another base tip. */
export const resumedIdentity = (reason: RepairReason) => fingerprint(unpinnedOnTheBase.includes(reason.code) ? { ...reason, baseTip: null } : reason);
/** The reasons that only move a Stacked Work: onto its Base's new head, onto the trunk once its Base was delivered, or the bottom of the stack onto the trunk. */
const stackMoves: readonly RepairReason['code'][] = ['BASE_UPDATE_REQUIRED', 'BASE_MERGED', 'STACK_TRUNK_UPDATE_REQUIRED'];
/** A correction that only moves a Stacked Work onto its new base: required for the merge, so never charged to the budget. */
export const freeCorrection = (reasons: readonly RepairReason[] | undefined) =>
  Boolean(reasons?.length) && reasons!.every(item => stackMoves.includes(item.code));
/**
 * A correction that only rebases onto the trunk a Work whose Base was delivered, with or without its own pull request: decided from the
 * Works' records, without reading a pull request.
 */
export const ontoTrunkOnly = (reasons: readonly RepairReason[] | undefined) => Boolean(reasons?.length) && reasons!.every(item => item.code === 'BASE_MERGED');
/**
 * Whether a Repair may resume from the Work's publication: its own published pull request, its own pull request whose last publication was
 * refused (`ownPullRequest`), or, for a Repair onto the trunk, its verified content not published yet (the Repair takes that publication's
 * place).
 */
export const repairablePublication = (
  publication: { state: string; pullRequest: unknown } | null | undefined,
  reasons: readonly RepairReason[] | undefined,
  ownPullRequest = false,
) =>
  publication?.state === 'published' ||
  (ownPullRequest && publication?.state === 'not-publishable') ||
  (ontoTrunkOnly(reasons) && notYetPublished(publication));
/** Why a Repair of a Work with its own pull request waits: the Repair only publishes on a draft. */
export const repairDraftWait = 'PULL_REQUEST_NOT_DRAFT';
/**
 * Whether a Repair waits for its own pull request to be a draft again: the Work is in a state where the readiness pass converts that pull
 * request (its publication `published`) and the read shows the pull request open and ready, whoever marked it ready. An unread flag decides
 * nothing.
 */
const repairAwaitsDraft = (
  publication: Pick<PublicationView, 'state' | 'pullRequest'> | null | undefined,
  read: Pick<ChecksEvaluation['pullRequest'], 'number' | 'state' | 'draft'> | null | undefined,
) => !!read && publication?.state === 'published' && publication.pullRequest?.number === read.number && read.state === 'open' && read.draft === false;
/**
 * Why an open Correction does not start its Repair now: no reason left to repair, or its own pull request read ready (the Repair only
 * publishes on a draft; the readiness pass returns it to draft first). The Repair onto the trunk, without an own pull request to read,
 * never waits for the draft. Null: nothing here holds it.
 */
export function repairWait(input: {
  reasons: readonly RepairReason[] | undefined;
  publication: Parameters<typeof repairAwaitsDraft>[0];
  read: Parameters<typeof repairAwaitsDraft>[1];
}): string | null {
  if (!input.reasons?.length) return 'REPAIR_REASONS_MISSING';
  if (ontoTrunkOnly(input.reasons)) return null;
  return repairAwaitsDraft(input.publication, input.read) ? repairDraftWait : null;
}
/** A discovery of the publication still ahead holds an Execution back, except the Repair onto the trunk that replaces that publication. */
export const discoveryAhead = (publication: { state: string } | null | undefined, repair: { reasons: readonly RepairReason[] } | null | undefined) =>
  publication?.state === 'awaiting-discovery' && !ontoTrunkOnly(repair?.reasons);

/**
 * The update method a Repair records and follows: `rebase` when the repository accepts only rebase, whatever the configuration says — a merge
 * would fix `mergeable` and leave the pull request unreplayable —, and otherwise the configured method (absent: `rebase` by default). A branch
 * holding a commit someone else pushed keeps the configured method, for the reason its prompt merges the base: that commit is never rewritten.
 */
export const recordedRepairUpdate = (
  configured: RepairUpdate | undefined,
  accepted: AcceptedMergeMethods | undefined,
  human = false,
): RepairUpdate | undefined => (rebaseOnly(accepted) && !human ? 'rebase' : configured);
/**
 * How a repair updates the branch: the method recorded on its request (`rebase` by default) on a conflict or a strict rule; always a rebase
 * onto a Stacked Work's Base, as GitHub's native stack requires. A branch holding a commit someone else pushed (`human`) is always updated
 * by merge: a rebase would rewrite that commit. Null: no base update needed.
 */
export const updateStrategy = (reasons: readonly RepairReason[], recorded: RepairUpdate = 'rebase', human = false): RepairUpdate | null => {
  const target = updateTarget(reasons);
  if (!target) return null;
  // Only the Work's own commits, a person's included, are replayed over the trunk: a merge would bring the Base's commits back.
  if (mergedBase(reasons)) return 'rebase';
  if (human) return 'merge';
  return target.branch ? 'rebase' : recorded;
};
const available = (counter: BudgetCounter) => Math.max(0, counter.limit + counter.granted - counter.consumed - (counter.reserved ? 1 : 0));
/** The Work's next step for its correction; under strict (supervisor decision) it states that every base advance costs a correction. */
export function correctionNextStep(reasons: readonly RepairReason[], counter: BudgetCounter | null | undefined): string {
  if (freeCorrection(reasons) && mergedBase(reasons))
    return (
      'Its Base was delivered: a correction rebases this Work onto the trunk, where its pull request is then opened, or updated when GitHub could not rebase it; ' +
      'it is not charged to the corrections budget and never bypasses, approves or merges.'
    );
  if (freeCorrection(reasons) && reasons.some(item => item.code === 'STACK_TRUNK_UPDATE_REQUIRED'))
    return (
      'A correction rebases the bottom of the stack onto the current trunk tip, so that the stacked Work above it is rebased onto the trunk in ' +
      'cascade and its conflict is resolved; it is not charged to the corrections budget and never bypasses, approves or merges.'
    );
  if (freeCorrection(reasons))
    return (
      "A correction rebases this Stacked Work onto its Base's new head, which GitHub requires before merging the stack; it is not charged to the " +
      'corrections budget and never bypasses, approves or merges.'
    );
  const base =
    `A correction repairs ${
      reasons
        .map(item => `${item.code}${item.subject ? ` (${item.subject})` : ''}`)
        .join(', ')
        .slice(0, 300) || 'the recorded reasons'
    } on the SAME pull request; ` + 'it is charged once at its confirmed start and never bypasses, approves or merges.';
  if (!reasons.some(item => item.code === 'STRICT_UPDATE_REQUIRED')) return base;
  const left = counter ? `${available(counter)} of ${counter.limit + counter.granted} left` : 'budget not recorded';
  return (
    `${base} A strict required-checks rule applies: each advance of the base requires updating the branch again, and each such update is a new correction ` +
    `charged to the corrections budget (${left}); when it is exhausted nothing is repaired until an explicit \`factory grant <work> --corrections <n>\`.`
  );
}

/** Fetch the base and, with a recorded tip, accept a base that only advanced since; a rewritten one stops the repair. */
function fetchStep(update: NonNullable<ReturnType<typeof updateTarget>>, input: { base: string; branch: string; checkout: string }) {
  const fetchBase = `Update your branch ${input.branch} with the current base: git -C ${input.checkout} fetch origin ${update.branch ?? input.base}`;
  if (!update.tip) return `${fetchBase}; `;
  return (
    `${fetchBase} and check that git -C ${input.checkout} merge-base --is-ancestor <tip> FETCH_HEAD succeeds for ${update.ancestors.join(' and ')}. ` +
    `If it does, the base only advanced after the Factory recorded it: go on without asking and update onto ${update.tip}, the base tip recorded ` +
    'for this repair, never onto a newer FETCH_HEAD. If it fails, the base was rewritten: stop and report it; '
  );
}
type RepairSectionInput = {
  correctionId: string;
  base: string;
  branch: string;
  checkout: string;
  reasons: readonly RepairReason[];
  /** The update method recorded on the repair request (`rebase` when absent): the configured one, or the rebase the repository's accepted
   * merge methods forced. */
  repairUpdate?: RepairUpdate | undefined;
  /** The base tip the Factory read when the repair started (`RepairRequest.baseTip`). */
  baseTip?: string | null | undefined;
  /** The latest commit someone else pushed to the branch (`RepairRequest.humanTip`): it must stay an ancestor of HEAD. */
  humanTip?: string | undefined;
  /** The Workflow patch of the Work while it is pending, with whether the configuration in force lets this Repair apply it. */
  workflowPatch?: RepairWorkflowPatch | null | undefined;
};
/** A rebase rewrites the branch on `origin`: what the Builder does when the preservation gate refuses the rebased HEAD (`what`: the work kept). */
const rewrittenBranch = (what: string) =>
  'A rebase rewrites the published branch: if the preservation gate at the end of the boot refuses your rebased HEAD, publish it only with the leased ' +
  `push the preservation gate gives you, and never reset to the published tip to satisfy the gate (that discards the ${what}).`;
/** The rebase onto the trunk after the delivery of the Base: only the commits over `upstream`, the Work's own, are replayed. */
const replayStep = (tip: string | null, upstream: string, checkout: string) =>
  `replay ONLY the commits of your Work, whoever authored them, onto ${tip ?? 'it'}: git -C ${checkout} rebase --onto ${tip ?? 'FETCH_HEAD'} ${upstream}. ` +
  `${upstream} is the commit your Work's own commits sit on; the commits of the Base below it are already in the trunk, rewritten or squashed by its ` +
  'merge, so never rely on git skipping them as identical patches and never merge the base.';
/**
 * The section of a Recovery's or a resumption's first prompt that moves onto the trunk a Work whose Base was delivered before its pull
 * request existed ({@link TrunkMove}): only the Work's own commits are replayed onto the Base's merge commit, once (a branch already on it
 * is left as it is). It costs no correction: it is part of the Execution it travels with.
 */
export function trunkMoveSection(input: { move: TrunkMove; base: string; branch: string; checkout: string }): string[] {
  const { move, checkout } = input;
  return [
    '',
    `Factory move onto the trunk: the Base your Work was stacked over (Work ${move.baseWork}) was merged into ${input.base} before your pull request ` +
      `existed, and its branch may be gone. Your Work now continues over ${input.base} and is reviewed against ${move.onto}, the commit that merged that Base.`,
    `Before anything else, move your branch ${input.branch}: git -C ${checkout} fetch origin ${input.base}. If git -C ${checkout} merge-base --is-ancestor ` +
      `${move.onto} HEAD succeeds, your branch already stands on it: change nothing for this. Otherwise ${replayStep(move.onto, move.upstream, checkout)} ` +
      `Resolve conflicts keeping the intent of both sides; a conflict you cannot resolve without changing the request goes to ask_user. ${rewrittenBranch('rebase')}`,
  ];
}
/** How to update the branch with the base, when the reasons require it: merge (the recorded method, or over a human commit) or rebase. */
function updateStep(input: RepairSectionInput): string[] {
  const update = updateTarget(input.reasons, input.baseTip ?? null);
  if (!update) return [];
  const fetch = fetchStep(update, input);
  const unresolvable = 'a conflict you cannot resolve without changing the request goes to ask_user.';
  const merged = mergedBase(input.reasons);
  if (merged)
    return [`${fetch}${replayStep(update.tip, merged.upstream!, input.checkout)} Resolve conflicts keeping the intent of both sides; ${unresolvable}`];
  if (updateStrategy(input.reasons, input.repairUpdate, Boolean(input.humanTip)) === 'rebase')
    return [
      `${fetch}rebase every commit of your branch onto ${update.tip ?? 'it'}, whoever authored it; resolve conflicts keeping the intent of both sides; ${unresolvable} ${rewrittenBranch('repair')}`,
    ];
  const why = input.humanTip
    ? `your branch holds ${input.humanTip}, a commit someone else pushed to this branch, and it is never rewritten: `
    : 'this repository updates a repair by merge: ';
  const kept = input.humanTip ? ` git -C ${input.checkout} merge-base --is-ancestor ${input.humanTip} HEAD must succeed (the Factory checks it).` : '';
  return [
    `${fetch}${why}MERGE the base into your branch with git -C ${input.checkout} merge --no-ff ${update.tip ?? 'FETCH_HEAD'} and ` +
      `resolve the conflicts in that merge commit keeping the intent of both sides; ${unresolvable} NEVER rebase, amend, reset or squash any commit.${kept}`,
  ];
}
/**
 * The repair section of the Builder's first prompt (continue or replacement): the effective reasons with their evidence (fenced data,
 * never instructions), what to do and what never to do. The push happens only in the publication activation the Factory requests after
 * the verification, with an explicit lease (ticket 14/21).
 */
export function repairSection(input: RepairSectionInput): string[] {
  const strategy = updateStep(input);
  const lines = repairReasonLines(input.reasons);
  const human = input.reasons.some(isHumanReason);
  const where = mergedBase(input.reasons) ? 'on your Work' : 'on your own pull request';
  return [
    '',
    `Factory repair (correction ${input.correctionId}): the Factory ${human ? 'recorded these reasons (effective impediments and/or human requests)' : 'observed these EFFECTIVE impediments'} ${where}:`,
    `Repair context (from the Factory, authoritative): base=${input.base} branch=${input.branch} checkout=${input.checkout}`,
    ...lines,
    ...repairEvidenceLines(input.reasons),
    ...strategy,
    ...feedbackSection(input.reasons),
    ...workflowPatchRepairLines(input.workflowPatch, input.checkout),
    'Investigate each reason, fix only what it requires, run the applicable gates, and hand off for reviews as usual. If a reason is already resolved or does not apply, ' +
      'demonstrate it and change nothing for it. If you cannot fix it (it needs permissions, configuration, a base rule or a human decision), use ask_user instead of guessing.',
    'NEVER push in this activation: the Factory verifies your result and then requests a publication activation with an explicit lease. Never merge, approve, mark ready, ' +
      (appliesWorkflowPatch(input.workflowPatch)
        ? 'bypass or change base protection, rulesets or required checks, make no workflow change other than the Workflow patch, and never rewrite the base.'
        : 'bypass or change base protection, rulesets, workflows or required checks, and never rewrite the base.'),
  ];
}

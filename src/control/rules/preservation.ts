import type { CheckpointOutcome, PreservationObservation } from '../../contracts/index.js';
import type { OriginObservation, PreservationOccasion, PreservationView } from '../types.js';
import { isGitHubWait } from './github-wait.js';

// Pure rules of the preservation gate: what it accepts, why it refuses, the instruction that returns a refusal to
// the Builder and the loss after three refusals in a row. No I/O, clock or randomness: callers supply every fact.

/** V2-07: refusals in a row, in the same return of control, after which the boot is ended as a loss (Operator decision 7 of 2026-11-21). */
export const gateRefusalLimit = 3;
export const gateRefusedCode = 'PRESERVATION_GATE_REFUSED';
export type GateRefusalCode =
  | 'WORKSPACE_MODIFIED'
  | 'WORKSPACE_UNTRACKED'
  | 'STASH_PRESENT'
  | 'HEAD_NOT_PUBLISHED'
  | 'REMOTE_UNAVAILABLE'
  | 'REMOTE_UNCONFIRMED'
  | 'REMOTE_DIVERGED'
  | 'GATE_OBSERVATION_UNAVAILABLE';
export type GateRefusal = { code: GateRefusalCode; detail: string };
export type GateDecision = { outcome: 'accepted'; commit: string } | ({ outcome: 'refused' } & GateRefusal);

/**
 * V2-06: preservation is concluded only when the guest's workspace is clean (untracked files that are not ignored included), it holds no
 * stash, and its HEAD is the tip of the Work branch as `ls-remote` answered it in the guest AND as Control's own read of `origin` shows
 * it. Dirty workspace, stash, unpublished commit, unavailable remote and a tip Control cannot confirm each refuse under their own reason;
 * the local state comes first because it is what the Builder corrects first.
 */
export function gateDecision({ observation, origin }: { observation: PreservationObservation; origin: OriginObservation }): GateDecision {
  const refused = (code: GateRefusalCode, detail: string): GateDecision => ({ outcome: 'refused', code, detail: detail.slice(0, 400) });
  if (observation.status !== 'observed') return refused('GATE_OBSERVATION_UNAVAILABLE', `the guest workspace could not be observed (${observation.code})`);
  const { head, remote } = observation;
  if (observation.modified > 0) return refused('WORKSPACE_MODIFIED', `${observation.modified} tracked path(s) with uncommitted changes`);
  if (observation.untracked > 0) return refused('WORKSPACE_UNTRACKED', `${observation.untracked} untracked file(s) not ignored`);
  if (observation.stashes > 0) return refused('STASH_PRESENT', `${observation.stashes} stash entr(ies)`);
  if (remote.state === 'unavailable') return refused('REMOTE_UNAVAILABLE', 'origin did not answer ls-remote from the guest');
  if (remote.state === 'absent') return refused('HEAD_NOT_PUBLISHED', `HEAD ${head} is not published: the Work branch does not exist on origin`);
  if (remote.sha !== head) return refused('HEAD_NOT_PUBLISHED', `HEAD ${head} is not the tip of the Work branch on origin (${remote.sha})`);
  if (origin.state !== 'present' || origin.sha !== head) {
    return refused(
      'REMOTE_UNCONFIRMED',
      `the Factory's own read of origin does not confirm HEAD ${head} as the Work branch tip (${origin.state === 'present' ? origin.sha : origin.state === 'absent' ? 'branch absent' : origin.code})`,
    );
  }
  return { outcome: 'accepted', commit: head };
}

/** A refusal of an unpublished HEAD: the only one whose correction is leased on Control's read of origin. */
const unpublishedRefusal = (decision: GateDecision) => decision.outcome === 'refused' && decision.code === 'HEAD_NOT_PUBLISHED';
/**
 * `lease`: the origin tip Control read and recorded with an earlier refusal of the same return of control. An unpublished HEAD over an
 * origin that moved away from it is a divergence: no correction can publish over that tip, and the lease is never captured again.
 */
export function leaseDivergence(decision: GateDecision, origin: OriginObservation | null, lease: string | null): GateDecision {
  if (!lease || !unpublishedRefusal(decision) || origin?.state !== 'present' || origin.sha === lease) return decision;
  return {
    outcome: 'refused',
    code: 'REMOTE_DIVERGED',
    detail: `origin moved to ${origin.sha} after the Factory read ${lease}: the lease is never captured again`,
  };
}
/** The lease of a return of control: kept once taken; else the origin tip Control read for an unpublished HEAD. */
export const gateLease = (current: string | null, decision: GateDecision, origin: OriginObservation | null): string | null =>
  current ?? (unpublishedRefusal(decision) && origin?.state === 'present' ? origin.sha : null);
/** The wait of an origin read GitHub refused for a while when it gave no window. */
const defaultOriginWaitSeconds = 60;
/**
 * The seconds a refusal waits before the gate reads `origin` again, when it is only Control's own read of `origin` that GitHub refused for
 * a while (its rate limit, its transport): the window GitHub gave, a minute when it gave none. Nothing is wrong with the workspace, so the
 * Builder has nothing to correct and the refusal never counts toward the loss. Null for any other refusal.
 */
export function gateWaitSeconds(decision: GateDecision, origin: OriginObservation | null): number | null {
  if (decision.outcome !== 'refused' || decision.code !== 'REMOTE_UNCONFIRMED' || origin?.state !== 'unknown') return null;
  if (!isGitHubWait(origin.code.replace(/^ORIGIN_NOT_READ_/, ''))) return null;
  return origin.waitSeconds ?? defaultOriginWaitSeconds;
}
/**
 * After a refusal: wait for GitHub and read `origin` again (never counted), correct it, check again (nothing observed to correct), or end
 * the boot as a loss (the last refusal, or a divergence).
 */
export function gateNext(
  attempt: number,
  observation: PreservationObservation,
  decision: GateDecision,
  origin: OriginObservation | null = null,
): 'wait' | 'correct' | 'check-again' | 'end' {
  if (gateWaitSeconds(decision, origin) !== null) return 'wait';
  if (attempt >= gateRefusalLimit || (decision.outcome === 'refused' && decision.code === 'REMOTE_DIVERGED')) return 'end';
  return observation.status === 'observed' ? 'correct' : 'check-again';
}
/** The HEAD a refusal saw outside origin (local commits, or a branch not yet on origin), if any. */
export const unpublishedHeads = (observation: PreservationObservation): string[] =>
  observation.status === 'observed' && !(observation.remote.state === 'present' && observation.remote.sha === observation.head) ? [observation.head] : [];
/** The refusals of a workspace that holds work nobody committed or stashed: the ones the Factory's own checkpoint can save. */
const uncommittedRefusals: readonly GateRefusalCode[] = ['WORKSPACE_MODIFIED', 'WORKSPACE_UNTRACKED', 'STASH_PRESENT'];
/**
 * Whether the Factory itself should commit and publish the workspace: its work is uncommitted and no Builder session is left to be
 * asked (the callers are the ones that end a boot without a return of control). Every other refusal is no workspace to save.
 */
export const checkpointable = (decision: GateDecision): boolean => decision.outcome === 'refused' && uncommittedRefusals.includes(decision.code);
/**
 * The origin tip the checkpoint is published over, like the correction push: only a HEAD that origin does not have is leased, on the tip
 * Control read; a published HEAD, a branch that does not exist yet or a read that failed push without force.
 */
export const checkpointLease = (observation: PreservationObservation, origin: OriginObservation | null): string | null =>
  unpublishedHeads(observation).length > 0 && origin?.state === 'present' ? origin.sha : null;
/**
 * A commit known on origin, from which the checkpoint scans the commits of HEAD its push would publish: the tip Control read, else the tip
 * the guest saw there. Null when neither is known: the guest then scans what it knows on no remote.
 */
export const checkpointPublished = (observation: PreservationObservation, origin: OriginObservation | null): string | null =>
  origin?.state === 'present' ? origin.sha : observation.status === 'observed' && observation.remote.state === 'present' ? observation.remote.sha : null;
/** The refusal the loss records when the checkpoint did not save the work: the refusal of the gate, then why the Factory could not commit it. */
export function checkpointRefusal(refusal: GateRefusal, outcome: Exclude<CheckpointOutcome, { status: 'pushed' }>): GateRefusal {
  const cause = outcome.status === 'refused' ? `refused (${outcome.code}): ${outcome.detail}` : `not made (${outcome.code})`;
  return { code: refusal.code, detail: `${refusal.detail.slice(0, 120)}; the Factory's checkpoint of it was ${cause}`.slice(0, 400) };
}

/**
 * What a published checkpoint could not keep, as the refusal the loss records: the checkpoint is on the Work branch and the gate accepts it,
 * but the stash entries that did not apply on top of it are gone with the environment, and `unkept` (the guest's own account) says which.
 */
export const checkpointUnkept = (unkept: string): GateRefusal => ({ code: 'STASH_PRESENT', detail: unkept.slice(0, 400) });

/**
 * What the Factory's check of an environment whose tool channel was lost says of its workspace, for the loss of that channel: the commit
 * its checkpoint published, why it could save nothing, or both when the checkpoint could not keep all of it. Null when the workspace was
 * already on origin and there is nothing to say.
 */
export function channelWorkspaceNote({ saved, refusal }: { saved: string | null; refusal: GateRefusal | null }): string | null {
  const left = refusal ? `${refusal.code}: ${refusal.detail}` : null;
  if (saved) return `the Factory's checkpoint saved the workspace as ${saved}${left ? `, but not all of it (${left})` : ''}`;
  return left ? `the Factory could not save the workspace (${left})` : null;
}

/** One check as the Execution records it; a refusal names the lease its correction carries, an acceptance the refused HEADs it discarded. */
export function gateAttempt(at: string, decision: GateDecision, facts: { lease?: string | null; discarded?: string[] }) {
  if (decision.outcome === 'accepted')
    return { at, outcome: 'accepted' as const, code: null, commit: decision.commit, ...(facts.discarded?.length ? { discarded: facts.discarded } : {}) };
  const leased = unpublishedRefusal(decision) && facts.lease;
  return { at, outcome: 'refused' as const, code: decision.code, detail: decision.detail, ...(leased ? { lease: leased } : {}) };
}
/** The history detail of an acceptance that does not contain HEADs refused earlier: their commits are lost, never silently. */
export const discardDetail = (occasion: PreservationOccasion, commit: string, discarded: readonly string[]) =>
  `${occasion}: ${commit} does not contain the refused HEAD(s) ${discarded.join(', ')}: their commits are lost`.slice(0, 512);

/**
 * The ONE push of a correction activation: HEAD to the Work branch, with a lease on the origin tip Control read (`lease`), else without
 * force. The Builder Host allows exactly this text (`allowedWipPush`).
 */
export const gateCorrectionPush = (branch: string, remote: string, lease: string | null = null) =>
  lease
    ? `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${lease} ${remote} HEAD:refs/heads/${branch}`
    : `git -C /workspace/checkout push ${remote} HEAD:refs/heads/${branch}`;

const occasionText: Record<PreservationOccasion, string> = {
  question: 'your Question is recorded and the environment is about to be shut down while the answer is awaited',
  'ci-wait': 'your activation ended and the environment is about to be shut down while GitHub (CI, readiness) is awaited',
  'planned-swap': 'this environment is about to be replaced by a new one',
  'substitute-end': 'your activation ended and the environment is about to be shut down',
  'boot-end': 'the environment is about to be shut down',
};

/**
 * V2-07: the refusal returned to the Builder, in the same return of control, for correction. It names the reason, the ONE push the Builder
 * Host allows in this activation, and says that publishing work in progress needs no pull request and never authorizes versioning
 * secrets or improper data.
 */
export function gateCorrectionPrompt(input: {
  occasion: PreservationOccasion;
  refusal: GateRefusal;
  attempt: number;
  branch: string;
  push: string;
  /** The origin tip the push is leased on, when Control read one. */ lease?: string | null;
  pullRequest: boolean;
}): string {
  return [
    `Factory preservation gate: ${occasionText[input.occasion]}. This environment keeps NO disk: whatever is not on the Work branch ${input.branch} on origin is lost.`,
    `The gate refused (refusal ${input.attempt} of ${gateRefusalLimit}; after ${gateRefusalLimit} in a row this environment is ended and what is not on origin is LOST): ${input.refusal.code}: ${input.refusal.detail}`,
    'Correct exactly that, in /workspace/checkout, and end your turn; the Factory checks again by itself. The gate accepts only: no uncommitted change, no untracked ' +
      'file that is not ignored, no stash, and HEAD equal to the tip of the Work branch on origin.',
    '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
    `- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): ${input.push}`,
    input.lease
      ? `- The push replaces the Work branch only while origin is still at ${input.lease}, the tip the Factory read. If it is rejected, never fetch to retry with another lease: end your turn; the Factory decides.`
      : '- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.',
    input.pullRequest ? '- Do not open, close or edit pull requests here.' : '- No pull request is needed to publish work in progress; do not open one here.',
    'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: ' +
      'report the impediment instead of forcing the commit (say what blocks it as your final message) and end your turn.',
    'Do not continue the implementation, do not ask questions and do not hand off for review in this activation.',
  ].join('\n');
}

/**
 * V2-07 as amended by the Operator on 2026-11-21 (decision 7): refusals in a row no longer block the Work for the Operator. The loss path
 * applies: Control ends the boot at once and records a loss whose reason is this text, with the diagnostic of the last refusal; a
 * substitute session resumes from the last push through the queue, on one operational recovery.
 */
export function gateLossReason(input: { occasion: PreservationOccasion; refusal: GateRefusal; refusals: number }): string {
  return `Ended by the Factory: the preservation gate refused ${input.refusals} time(s) in a row before ${input.occasion} (last: ${input.refusal.code}: ${input.refusal.detail}).`.slice(
    0,
    512,
  );
}

/**
 * V2-17: the reason of a loss Control declares when it ends a boot itself, outside a return of control, and its single check (nobody is
 * left to correct a refusal) did not find the work on `origin`. `why` is the neutral reason of the stop.
 */
export function unpublishedLossReason(input: { why: string; refusal: GateRefusal }): string {
  return `Ended by the Factory (${input.why}) with work that was not on origin: ${input.refusal.code}: ${input.refusal.detail}`.slice(0, 512);
}

/** The commits the gate confirmed on `origin` for a Work: the Factory's own history on the Work branch (V2-08). */
export const preservedHeads = (work: { preservation?: PreservationView | undefined }): string[] => [...(work.preservation?.heads ?? [])];
/** The Work's record after one more acceptance: the latest confirmation, with every confirmed commit kept (bounded, oldest dropped). */
export function recordPreserved(previous: PreservationView | null | undefined, accepted: Omit<PreservationView, 'heads'>): PreservationView {
  return { ...accepted, heads: [...new Set([...(previous?.heads ?? []), accepted.commit])].slice(-32) };
}

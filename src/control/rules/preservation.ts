import { checkpointCommitSubject, pushCommand, workflowsDirectory, type CheckpointOutcome, type PushPolicy } from '../../contracts/index.js';
import type { PreservationOccasion, PreservationView } from '../types.js';

// The facts of the preservation gate its callers share with it (preservation-gate.ts runs the gate): its refusals, the Factory's
// checkpoint, the records of a check and the reasons of a loss. No I/O, clock or randomness: callers supply every fact.

/** V2-07: refusals in a row, in the same return of control, after which the boot is ended as a loss (Operator decision 7 of 2026-11-21). */
export const gateRefusalLimit = 3;
export const gateRefusedCode = 'PRESERVATION_GATE_REFUSED';
/** The refusal of a check whose guest workspace could not be observed: the cause of a loss names it with the observation code. */
export const gateObservationUnavailableCode = 'GATE_OBSERVATION_UNAVAILABLE';
/**
 * The refusal of a Work branch whose own range over its base holds a merge commit, in a repository that accepts only rebase: returned to the
 * Builder once per return of control, to redo the update by rebase, and never counted toward the loss.
 */
export const mergeCommitRefusalCode = 'MERGE_COMMIT_REBASE_ONLY';
/** Why a head is refused for its merge commits, as the gate and the review handoff both say it. */
export const mergeCommitDetail = (head: string, merges: readonly string[], base: string) =>
  `${head} holds the merge commit(s) ${merges.join(', ')} in the Work's own range over ${base}: the repository accepts only rebase, ` +
  'and a rebase-merge drops a merge commit';
/**
 * The refusal of a Work branch whose own range over its base holds an automatic checkpoint commit: returned to the Builder once per
 * return of control, to give it a message that says what it changes, and never counted toward the loss.
 */
export const checkpointCommitRefusalCode = 'CHECKPOINT_COMMIT_UNREWRITTEN';
/** Why a head is refused for its automatic checkpoint commits, as the gate says it. */
export const checkpointCommitDetail = (head: string, checkpoints: readonly string[], base: string) =>
  `${head} holds the automatic checkpoint commit(s) ${checkpoints.join(', ')} in the Work's own range over ${base}: ` +
  `the message does not say what changes, and a commit whose subject is "${checkpointCommitSubject}" must be rewritten`;
/**
 * The refusal of commits to send that change `.github/workflows/` in a repository that does not let the Factory change
 * workflows (`workflows: false`): GitHub would refuse their push. It counts toward the loss like the other refusals.
 */
export const workflowsRefusalCode = 'WORKFLOWS_CHANGE_NOT_PERMITTED';
/** Why the commits to send are refused for their workflow paths, as the gate records it. */
export const workflowsDetail = (changed: number, since: string, head: string) =>
  `${changed} path(s) under ${workflowsDirectory} changed in the commits the push would send (${since}..${head}): ` +
  'this repository does not let the Factory change workflows (workflows: false)';
export type GateRefusalCode =
  | 'WORKSPACE_MODIFIED'
  | 'WORKSPACE_UNTRACKED'
  | 'STASH_PRESENT'
  | 'BRANCH_MISMATCH'
  | 'HEAD_NOT_PUBLISHED'
  | 'REMOTE_UNAVAILABLE'
  | 'REMOTE_UNCONFIRMED'
  | 'REMOTE_DIVERGED'
  | 'HUMAN_TIP_REPLACED'
  | typeof gateObservationUnavailableCode
  | typeof workflowsRefusalCode
  | typeof mergeCommitRefusalCode
  | typeof checkpointCommitRefusalCode;
export type GateRefusal = {
  code: GateRefusalCode;
  detail: string;
  /** The observation code when the guest workspace could not be observed: the cause of a lost boot names it after the refusal code. */
  observation?: string;
};
export type GateDecision = { outcome: 'accepted'; commit: string } | ({ outcome: 'refused' } & GateRefusal);

/** A refusal of an unpublished HEAD: the only one whose correction is leased on Control's read of origin. */
export const unpublishedRefusal = (decision: GateDecision) => decision.outcome === 'refused' && decision.code === 'HEAD_NOT_PUBLISHED';
/**
 * The origin tip the corrections of a return of control are leased on. `human`: it is not the Factory's own (`humanTip`), so the
 * correction integrates it under the Builder's work and publishes over exactly it; the lease never authorizes replacing it.
 */
export type GateLease = { sha: string; human: boolean };
/**
 * The refusal the loss records when the checkpoint did not save the work: the refusal of the gate, then why the Factory could not publish it.
 * The part of the gate's own detail is wide enough for the commits it names whole; the whole reason stays within its bound.
 */
export function checkpointRefusal(refusal: GateRefusal, outcome: Exclude<CheckpointOutcome, { status: 'pushed' }>): GateRefusal {
  const cause = outcome.status === 'refused' ? `refused (${outcome.code}): ${outcome.detail}` : `not made (${outcome.code})`;
  return {
    code: refusal.code,
    detail: `${refusal.detail.slice(0, 200)}; the Factory's checkpoint of it was ${cause}`.slice(0, 400),
    ...(refusal.observation === undefined ? {} : { observation: refusal.observation }),
  };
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
export function gateAttempt(at: string, decision: GateDecision, facts: { lease?: GateLease | null; discarded?: string[] }) {
  if (decision.outcome === 'accepted')
    return { at, outcome: 'accepted' as const, code: null, commit: decision.commit, ...(facts.discarded?.length ? { discarded: facts.discarded } : {}) };
  const leased = unpublishedRefusal(decision) && facts.lease?.sha;
  return { at, outcome: 'refused' as const, code: decision.code, detail: decision.detail, ...(leased ? { lease: leased } : {}) };
}
/** The history detail of an acceptance that does not contain HEADs refused earlier: their commits are lost, never silently. */
export const discardDetail = (occasion: PreservationOccasion, commit: string, discarded: readonly string[]) =>
  `${occasion}: ${commit} does not contain the refused HEAD(s) ${discarded.join(', ')}: their commits are lost`.slice(0, 512);

/**
 * What the Builder Host allows in a correction activation (`pushPolicy`): HEAD to the Work branch, leased on the tip Control read; over a
 * human tip, also the ancestor the push checks first. `head` is the HEAD the refusal saw. In a Publication Execution the activation gets
 * the Publication push instead (`builder-activation.ts`), the one its instruction names.
 */
export const correctionPushPolicy = (input: { branch: string; head: string; remote: string; lease: GateLease | null }) => ({
  branch: input.branch,
  head: input.head,
  expected: input.lease?.sha ?? null,
  remote: input.remote,
  wip: true as const,
  ...(input.lease?.human ? { ancestor: input.lease.sha } : {}),
});
/**
 * The ONE push of a correction activation: HEAD to the Work branch, with a lease on the origin tip Control read (`lease`), else without
 * force. Over a human tip it first checks in the guest that the tip is an ancestor of HEAD, so a result that dropped it never leaves.
 * It is the text of the correction's own policy (`pushCommand`), which does not name a head: the Builder commits first.
 */
export const gateCorrectionPush = (branch: string, remote: string, lease: GateLease | null = null) =>
  pushCommand(correctionPushPolicy({ branch, head: 'HEAD', remote, lease }));

/**
 * What an activation that preserves the work of a Publication Execution is asked, under its Publication push (`push`, not work in
 * progress): nothing to commit, since the Execution only publishes the verified head, and that push, the only one its Builder Host allows.
 * Its lease is the Publication's, never one read again.
 */
export function publicationPreservationLines(push: PushPolicy): string[] {
  const leased = push.expected === null ? 'while the Work branch does not exist on origin' : `while origin is still at ${push.expected}`;
  return [
    `- This Execution only publishes the verified commit ${push.head}: do not commit, amend, rebase or reset anything, and keep HEAD at ${push.head}. ` +
      'Restore every modified file, remove every untracked file that is not ignored and drop every stash.',
    `- If the Work branch on origin is not at ${push.head} yet, publish it with exactly this command, ALONE as its own bash call (any other push is refused): ${pushCommand(push)}`,
    `- That push replaces the Work branch only ${leased}, the tip the Factory recorded for this publication. If it is rejected, never fetch to retry with another lease: end your turn; the Factory decides.`,
    '- Do not open, close or edit pull requests here.',
  ];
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

/** The Work's record after one more acceptance: the latest confirmation, with every confirmed commit kept (bounded, oldest dropped). */
export function recordPreserved(previous: PreservationView | null | undefined, accepted: Omit<PreservationView, 'heads'>): PreservationView {
  return { ...accepted, heads: [...new Set([...(previous?.heads ?? []), accepted.commit])].slice(-32) };
}

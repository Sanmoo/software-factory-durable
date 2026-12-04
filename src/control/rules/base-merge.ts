// Pure rules of #391: after the merge of its Base, GitHub retargets a Stacked Work's pull request to the trunk and force-pushes it rebased.
// The actor and committer of that push are whoever asked for the merge, like a developer's push (#375), so it is recognized by its signals
// only: the Base Delivered with its merge commit, `automatic_base_change_succeeded` before `head_ref_force_pushed`, the new head right on
// the merge commit and the same patch. Anything missing keeps today's rule (a person's base change or push). No I/O, clock or randomness.

/** The comparisons that settle the content: the Stacked Work's own commits before (over the Base's head) and after (over the merge commit). */
export type BaseMergeQuery = { number: number; before: { from: string; to: string }; after: { from: string; to: string } };
export type BaseMergeFacts =
  | {
      kind: 'observed';
      events: readonly string[];
      before: { state: 'complete'; mergeBase: string; behindBy: number; patch: string } | { state: 'unknown'; code: string };
      after: { state: 'complete'; mergeBase: string; behindBy: number; patch: string } | { state: 'unknown'; code: string };
    }
  | { kind: 'unavailable'; code: string };
/** What the adoption changes: the pull request's base and head, from the Base's branch and the Factory's head to the trunk and GitHub's. */
export type BaseMergeAdoption = {
  base: string;
  basePullRequest: number;
  mergeCommit: string;
  from: { base: string; head: string };
  to: { base: string; head: string };
};

type StackedWork = {
  result: string;
  repository: { base: string };
  stack?: { base: string; basePullRequest: number } | null;
  publication?: { base: string; pullRequest: { number: number; headSha: string } | null } | null;
};
type BaseWork = {
  work_id: string;
  result: string;
  publication?: { branch: string } | null;
  delivery?: { merge: { headSha: string; mergeCommitSha: string | null } | null } | null;
};
type ObservedPull = { state: 'open' | 'closed' | null; merged: boolean | null; baseRef: string | null; headSha: string | null };

/**
 * The adoption to verify, or null when this is not GitHub's rebase after the merge of the Work's Base: an open Stacked Work whose pull
 * request still targets its Base's branch in Control's record, its Base Delivered with a merge commit, and the pull request now open on the
 * trunk at another head.
 */
export function baseMergeCandidate(work: StackedWork, bases: readonly BaseWork[], pull: ObservedPull): BaseMergeAdoption | null {
  const own = work.publication?.pullRequest;
  const base = bases.find(item => item.work_id === work.stack?.base);
  const merge = base?.result === 'delivered' ? base.delivery?.merge : null;
  if (work.result !== 'open' || !own || !work.stack || !base?.publication || !merge?.mergeCommitSha) return null;
  if (work.publication!.base !== base.publication.branch || work.publication!.base === work.repository.base) return null;
  if (pull.state !== 'open' || pull.merged || pull.baseRef !== work.repository.base || !pull.headSha || pull.headSha === own.headSha) return null;
  return {
    base: base.work_id,
    basePullRequest: work.stack.basePullRequest,
    mergeCommit: merge.mergeCommitSha,
    from: { base: work.publication!.base, head: own.headSha },
    to: { base: work.repository.base, head: pull.headSha },
  };
}

/** The reads that verify a candidate: the own commits over the Base's merged head before, over the merge commit after. */
export function baseMergeQuery(adoption: BaseMergeAdoption, number: number, baseHead: string): BaseMergeQuery {
  return { number, before: { from: baseHead, to: adoption.from.head }, after: { from: adoption.mergeCommit, to: adoption.to.head } };
}

/** Every signal of GitHub's rebase, each missing one a reason: no reason at all adopts. */
export function baseMergeReasons(adoption: BaseMergeAdoption, facts: BaseMergeFacts): string[] {
  if (facts.kind === 'unavailable') return [`BASE_MERGE_NOT_READ:${facts.code}`];
  const reasons: string[] = [];
  const automatic = facts.events.lastIndexOf('automatic_base_change_succeeded');
  if (automatic < 0) reasons.push('AUTOMATIC_BASE_CHANGE_ABSENT');
  else {
    const after = facts.events.slice(automatic + 1);
    if (after.includes('base_ref_changed')) reasons.push('BASE_CHANGED_BY_PERSON');
    if (!after.includes('head_ref_force_pushed')) reasons.push('FORCE_PUSH_AFTER_BASE_CHANGE_ABSENT');
  }
  const { before, after } = facts;
  if (after.state === 'unknown') reasons.push(`NEW_HEAD_NOT_COMPARED:${after.code}`);
  else if (after.mergeBase !== adoption.mergeCommit || after.behindBy !== 0) reasons.push('NEW_HEAD_NOT_ON_BASE_MERGE');
  if (before.state === 'unknown') reasons.push(`PREVIOUS_HEAD_NOT_COMPARED:${before.code}`);
  else if (after.state === 'complete' && after.patch !== before.patch) reasons.push('PATCH_CHANGED');
  return reasons;
}

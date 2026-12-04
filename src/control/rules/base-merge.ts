// Pure rules of the adoption of GitHub's rebase after the merge of a Stacked Work's Base. GitHub retargets the stacked pull request to the
// trunk and force-pushes it rebased as whoever asked for the merge, like a developer's push, so the push is recognized by its signals only:
// the Base Delivered with its merge commit, `automatic_base_change_succeeded` before `head_ref_force_pushed`, the new head right on the
// merge commit and the same patch. Anything missing keeps the rule for a person's change. No I/O, clock or randomness.

/** One comparison of the own commits: where they sit and the identity of their patch (a structural subset of the CodeRepository read). */
export type PatchFacts = { state: 'complete'; mergeBase: string; behindBy: number; patch: string } | { state: 'unknown'; code: string };
export type BaseMergeFacts = { kind: 'observed'; events: readonly string[]; before: PatchFacts; after: PatchFacts } | { kind: 'unavailable'; code: string };
/** The own pull request's branch and head on one side of the adoption. */
export type PullRequestTarget = { branch: string; head: string };
/** What the adoption changes: from the Base's branch and the Factory's head to the trunk and GitHub's head. `baseHead`: the Base's merged head. */
export type BaseMergeAdoption = {
  baseWork: string;
  baseHead: string;
  mergeCommit: string;
  from: PullRequestTarget;
  to: PullRequestTarget;
};

type StackedWork = {
  result: string;
  repository: { base: string };
  stack?: { base: string } | null;
  publication?: { base: string; pullRequest: { headSha: string } | null } | null;
};
type BaseWork = {
  work_id: string;
  result: string;
  publication?: { branch: string } | null;
  delivery?: { merge: { headSha: string; mergeCommitSha: string | null } | null } | null;
};
type ObservedPull = { state: 'open' | 'closed' | null; merged: boolean | null; baseRef: string | null; headSha: string | null };

/** The merge of the Work's Base, when that Base is Delivered with a merge commit. */
function baseMergeOf(work: StackedWork, bases: readonly BaseWork[]) {
  const base = bases.find(item => item.work_id === work.stack?.base);
  const merge = base?.result === 'delivered' ? base.delivery?.merge : null;
  return base?.publication && merge?.mergeCommitSha
    ? { base: base.work_id, branch: base.publication.branch, head: merge.headSha, commit: merge.mergeCommitSha }
    : null;
}
/** The merged Base of an open Stacked Work whose own pull request still targets that Base's branch in Control's record. */
function mergedBase(work: StackedWork, bases: readonly BaseWork[]) {
  const merge = baseMergeOf(work, bases);
  const branch = work.publication?.base;
  return work.result === 'open' && merge && branch === merge.branch && branch !== work.repository.base ? merge : null;
}

/**
 * The adoption to verify, or null when this is not GitHub's rebase after the merge of the Work's Base: the Base Delivered with a merge
 * commit, and the own pull request now open on the trunk at another head.
 */
export function baseMergeCandidate(work: StackedWork, bases: readonly BaseWork[], pull: ObservedPull): BaseMergeAdoption | null {
  const found = mergedBase(work, bases);
  const own = work.publication?.pullRequest;
  if (!found || !own || pull.state !== 'open' || pull.merged || pull.baseRef !== work.repository.base || !pull.headSha || pull.headSha === own.headSha)
    return null;
  return {
    baseWork: found.base,
    baseHead: found.head,
    mergeCommit: found.commit,
    from: { branch: work.publication!.base, head: own.headSha },
    to: { branch: work.repository.base, head: pull.headSha },
  };
}

/** The reads that verify a candidate: the own commits over the Base's merged head before, over the merge commit after. */
export const baseMergeQuery = (adoption: BaseMergeAdoption, number: number) => ({
  number,
  before: { from: adoption.baseHead, to: adoption.from.head },
  after: { from: adoption.mergeCommit, to: adoption.to.head },
});

/** GitHub's own base change, then its force push, and no base change by a person after it. */
function eventReasons(events: readonly string[]): string[] {
  const automatic = events.lastIndexOf('automatic_base_change_succeeded');
  if (automatic < 0) return ['AUTOMATIC_BASE_CHANGE_ABSENT'];
  const after = events.slice(automatic + 1);
  return [
    ...(after.includes('base_ref_changed') ? ['BASE_CHANGED_BY_PERSON'] : []),
    ...(after.includes('head_ref_force_pushed') ? [] : ['FORCE_PUSH_AFTER_BASE_CHANGE_ABSENT']),
  ];
}

/** The new head right on the merge commit, with the patch the previous head had over the Base. */
function contentReasons(mergeCommit: string, before: PatchFacts, after: PatchFacts): string[] {
  const reasons: string[] = [];
  if (after.state === 'unknown') reasons.push(`NEW_HEAD_NOT_COMPARED:${after.code}`);
  else if (after.mergeBase !== mergeCommit || after.behindBy !== 0) reasons.push('NEW_HEAD_NOT_ON_BASE_MERGE');
  if (before.state === 'unknown') reasons.push(`PREVIOUS_HEAD_NOT_COMPARED:${before.code}`);
  else if (after.state === 'complete' && after.patch !== before.patch) reasons.push('PATCH_CHANGED');
  return reasons;
}

/** Every signal of GitHub's rebase, each missing one a reason: no reason at all adopts. */
export function baseMergeReasons(adoption: BaseMergeAdoption, facts: BaseMergeFacts): string[] {
  if (facts.kind === 'unavailable') return [`BASE_MERGE_NOT_READ:${facts.code}`];
  return [...eventReasons(facts.events), ...contentReasons(adoption.mergeCommit, facts.before, facts.after)];
}

import type { RepairReason } from '../types.js';
import { startedExecution } from './environment.js';
import type { BaseMergeRefs } from './publication.js';

// Pure rules of the adoption of GitHub's rebase after the merge of a Stacked Work's Base. GitHub retargets the stacked pull request to the
// trunk and force-pushes it rebased as whoever asked for the merge, like a developer's push, so the push is recognized by its signals only:
// the Base Delivered with its merge commit, `automatic_base_change_succeeded` before `head_ref_force_pushed`, the new head right on the
// merge commit and the same patch. Anything missing keeps the rule for a person's change. No I/O, clock or randomness.
// When a conflict with the trunk keeps GitHub from rebasing, it only retargets: the same head, no force push. That retarget is adopted on
// `automatic_base_change_succeeded` alone (no base change by a person after it), and a Repair onto the trunk replays the own commits.
// An Execution of the Stacked Work running during the Base's merge may push its own head over the Base's branch, before or after GitHub's
// retarget (#1124): that head, recognized as the Factory's own by the Discovery's rule, is adopted on `automatic_base_change_succeeded` and the
// Base's merged head contained in it, whatever the order of the push; the Repair onto the trunk replays the own commits as after a retarget.

/** One comparison of the own commits: where they sit and the identity of their patch (a structural subset of the CodeRepository read). */
export type PatchFacts = { state: 'complete'; mergeBase: string; behindBy: number; patch: string } | { state: 'unknown'; code: string };
export type BaseMergeFacts = { kind: 'observed'; events: readonly string[]; before: PatchFacts; after: PatchFacts } | { kind: 'unavailable'; code: string };
/** The own pull request's branch and head on one side of the adoption. */
export type PullRequestTarget = { branch: string; head: string };
/**
 * What the adoption changes: from the Base's branch and the Factory's head to the trunk and GitHub's head. `baseHead`: the Base's merged head.
 * `ownPush`: the new head is the Factory's own push over the Base's branch, not GitHub's rebase.
 */
export type BaseMergeAdoption = {
  baseWork: string;
  baseHead: string;
  mergeCommit: string;
  from: PullRequestTarget;
  to: PullRequestTarget;
  ownPush?: true;
};

type StackedWork = {
  result: string;
  repository: { base: string; repositoryId: number };
  stack?: { base: string } | null;
  publication?: {
    base: string;
    pullRequest: { headSha: string } | null;
    verified?: { head: string } | null;
    attempts?: readonly { head: string }[];
  } | null;
};
type BaseWork = {
  work_id: string;
  result: string;
  repository?: { repositoryId: number };
  publication?: { branch: string } | null;
  delivery?: { merge: { headSha: string; mergeCommitSha: string | null } | null } | null;
};
type ObservedPull = { state: 'open' | 'closed' | null; merged: boolean | null; baseRef: string | null; headSha: string | null };

/**
 * The Work's Base: the one its stack's record names, else (a stack never recorded, as for an own pull request whose link was never
 * recorded) the only Work Delivered in the same repository whose own branch the publication targets. None, or more than one: no Base.
 */
function baseOf(work: StackedWork, bases: readonly BaseWork[]) {
  const stack = work.stack;
  if (stack) return bases.find(item => item.work_id === stack.base);
  const owners = bases.filter(
    item =>
      item.result === 'delivered' && item.publication?.branch === work.publication?.base && item.repository?.repositoryId === work.repository.repositoryId,
  );
  return owners.length === 1 ? owners[0] : undefined;
}
/** The merge of the Work's Base, when that Base is Delivered with a merge commit. */
function baseMergeOf(work: StackedWork, bases: readonly BaseWork[]) {
  const base = baseOf(work, bases);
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
 * The adoption to verify, or null when this is not GitHub's retarget after the merge of the Work's Base: the Base Delivered with a merge
 * commit, and the own pull request now open on the trunk, at another head (rebased, or the Factory's own push when `ownHead`: the Discovery
 * recognized the new head as the Factory's) or at the same one (only retargeted).
 */
export function baseMergeCandidate(work: StackedWork, bases: readonly BaseWork[], pull: ObservedPull, ownHead = false): BaseMergeAdoption | null {
  const found = mergedBase(work, bases);
  const own = publishedHead(work.publication);
  if (!found || !own || pull.state !== 'open' || pull.merged || pull.baseRef !== work.repository.base || !pull.headSha) return null;
  return {
    baseWork: found.base,
    baseHead: found.head,
    mergeCommit: found.commit,
    from: { branch: work.publication!.base, head: own },
    to: { branch: work.repository.base, head: pull.headSha },
    ...(ownHead && pull.headSha !== own ? { ownPush: true as const } : {}),
  };
}

/**
 * The head the Factory published its own pull request at: the linked one, else (the read after the creation failed, so no link was
 * recorded) the verified head whose publication it attempted. Null when it published nothing.
 */
export function publishedHead(publication: StackedWork['publication']): string | null {
  if (publication?.pullRequest) return publication.pullRequest.headSha;
  const head = publication?.verified?.head;
  return head && (publication.attempts ?? []).some(item => item.head === head) ? head : null;
}

/**
 * The reads that verify a candidate: the own commits over the Base's merged head before, over the merge commit after. For the Factory's own
 * push, the first read is of the new head over the Base's merged head: whether it contains it.
 */
export const baseMergeQuery = (adoption: BaseMergeAdoption, number: number) => ({
  number,
  before: { from: adoption.baseHead, to: adoption.ownPush ? adoption.to.head : adoption.from.head },
  after: { from: adoption.mergeCommit, to: adoption.to.head },
});

/** Whether GitHub only retargeted the own pull request, without rebasing it: the head the Factory recorded is kept. */
export const retargetedOnly = (adoption: Pick<BaseMergeAdoption, 'from' | 'to'>) => adoption.to.head === adoption.from.head;

/** GitHub's own base change, then its force push when it rebased, and no base change by a person after it. */
function eventReasons(events: readonly string[], rebased: boolean): string[] {
  const automatic = events.lastIndexOf('automatic_base_change_succeeded');
  if (automatic < 0) return ['AUTOMATIC_BASE_CHANGE_ABSENT'];
  const after = events.slice(automatic + 1);
  return [
    ...(after.includes('base_ref_changed') ? ['BASE_CHANGED_BY_PERSON'] : []),
    ...(!rebased || after.includes('head_ref_force_pushed') ? [] : ['FORCE_PUSH_AFTER_BASE_CHANGE_ABSENT']),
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

/** The Base's merged head contained in the Factory's own new head: their merge base is that head. */
function containmentReasons(baseHead: string, compared: PatchFacts): string[] {
  if (compared.state === 'unknown') return [`NEW_HEAD_NOT_COMPARED:${compared.code}`];
  return compared.mergeBase === baseHead ? [] : ['NEW_HEAD_WITHOUT_BASE_HEAD'];
}

/** Every signal of GitHub's rebase (or of its retarget around the Factory's own push), each missing one a reason: no reason at all adopts. */
export function baseMergeReasons(adoption: BaseMergeAdoption, facts: BaseMergeFacts): string[] {
  if (facts.kind === 'unavailable') return [`BASE_MERGE_NOT_READ:${facts.code}`];
  // The Factory's own push: GitHub's retarget, in any order with the push, and the Base's merged head in the new head.
  if (adoption.ownPush) return [...eventReasons(facts.events, false), ...containmentReasons(adoption.baseHead, facts.before)];
  // Only retargeted, the head is the one the Factory recorded: its content is the Work's own, nothing to compare.
  if (retargetedOnly(adoption)) return eventReasons(facts.events, false);
  return [...eventReasons(facts.events, true), ...contentReasons(adoption.mergeCommit, facts.before, facts.after)];
}

// The delivery of the Base before the Stacked Work's own pull request exists. GitHub rebases nothing then: the Work leaves the stack and
// a Repair replays its own commits onto the trunk, over exactly the base they were reviewed on, so the Base's commits never come back,
// whatever the method of the Base's merge (a squash leaves no commit of the same patch for `git rebase` to skip).

/** The Delivered Base whose branch the Work is published over, with the commit that merged it into the trunk. */
export type DeliveredBase = { work_id: string; branch: string; mergeCommit: string };
/** A Delivered Base whose merge commit is not known, so its readers may still complete it: the Base and the branch it was merged from. */
export type DeliveredBaseUnread = { work_id: string; branch: string };
type DeliveredCandidate = BaseWork & { repository?: { repositoryId: number }; branch?: string | null };
/** An open Work of a pile, as the Bases it depends on are read: its own Base and the Base its publication targets. */
type OpenDependent = DeliveredCandidate & {
  work_id: string;
  result: string;
  repository: { base: string; repositoryId: number };
  publication?: { branch: string; state: string; base: string; pullRequest: unknown } | null;
  stack?: { base: string } | null;
};

/** The Work of `bases` whose own branch is `branch` in the repository `repositoryId`; null when none is. */
function branchOwnerOf(base: DeliveredCandidate, branch: string, repositoryId: number): DeliveredCandidate | null {
  const own = base.publication?.branch ?? base.branch;
  return own === branch && base.repository?.repositoryId === repositoryId ? base : null;
}
/** The recorded merge of a Delivered Work, without its commit: the merge stands, the commit may still be read. */
const mergeWithoutCommit = (base: DeliveredCandidate) => (base.result === 'delivered' ? (base.delivery?.merge ?? null) : null);
/** The merge commit of a Work Delivered in the repository `repositoryId` whose own branch is `branch`; null otherwise. */
function mergeCommitOf(base: DeliveredCandidate, branch: string, repositoryId: number): string | null {
  const owner = branchOwnerOf(base, branch, repositoryId);
  return owner ? (mergeWithoutCommit(owner)?.mergeCommitSha ?? null) : null;
}
/** The Work Delivered with a merge commit, in the same repository, whose own branch is `branch` (another than the trunk); null otherwise. */
export function deliveredBaseOf(
  branch: string,
  repository: { base: string; repositoryId: number },
  bases: readonly DeliveredCandidate[],
): DeliveredBase | null {
  if (branch === repository.base) return null;
  for (const base of bases) {
    const mergeCommit = mergeCommitOf(base, branch, repository.repositoryId);
    if (mergeCommit) return { work_id: base.work_id, branch, mergeCommit };
  }
  return null;
}

/**
 * The Base Delivered in the repository `repositoryId` whose own branch is `branch` (another than the trunk) and whose merge commit is not
 * known: a merge confirmed without the commit GitHub no longer sends on the pull request. Nothing is published nor activated against that
 * branch while it is null, and a read of the Base's own pull request may still complete the commit. Null otherwise.
 */
export function deliveredBaseUnreadOf(
  branch: string,
  repository: { base: string; repositoryId: number },
  bases: readonly DeliveredCandidate[],
): DeliveredBaseUnread | null {
  if (branch === repository.base) return null;
  for (const base of bases) {
    const owner = branchOwnerOf(base, branch, repository.repositoryId);
    const merge = owner ? mergeWithoutCommit(owner) : null;
    if (owner && merge && !merge.mergeCommitSha) return { work_id: owner.work_id, branch };
  }
  return null;
}

/**
 * The wait of an open Work whose publication targets the branch of a Delivered Base without a known merge commit ({@link
 * deliveredBaseUnreadOf}): nothing is requested nor activated there, no Question nor Notice is said, and the Work shows the code
 * `BASE_MERGE_COMMIT_UNREAD` in `status` until a read brings the commit. Null otherwise (its own pull request exists, the publication is
 * already made, or the Base's commit is known).
 */
export function baseMergeCommitUnread(work: PublicationOverBase, bases: readonly DeliveredCandidate[]): DeliveredBaseUnread | null {
  const publication = work.publication;
  if (work.result !== 'open' || !publication || !notYetPublished(publication)) return null;
  return deliveredBaseUnreadOf(publication.base, work.repository, bases);
}

/**
 * The next step `status` shows of a Work waiting for the merge commit of its Delivered Base: where the commit comes from and that the wait
 * ends by itself, so nobody has to act.
 */
export const baseMergeCommitUnreadStep = (base: string, branch: string) =>
  `The Base ${base} is Delivered and its merge commit was not read yet, so nothing is published nor activated against its branch \`${branch}\`. ` +
  'The Factory reads that merge again on each pass and goes on with the Repair onto the trunk as soon as the commit comes; no action is needed.';

/**
 * The Bases Delivered without a known merge commit that an open Stacked Work depends on — its `stack.base`, or the Base whose branch its
 * publication targets ({@link baseMergeCommitUnread}): the only deliveries a read completes, as the records themselves. One no open Stacked
 * Work depends on is never read again.
 */
export function unreadBaseMerges<T extends OpenDependent>(works: readonly T[]): T[] {
  const depended = new Set<string>();
  for (const work of works) {
    if (work.result !== 'open') continue;
    if (work.stack) depended.add(work.stack.base);
    const overBase = baseMergeCommitUnread(work, works);
    if (overBase) depended.add(overBase.work_id);
  }
  return works.filter(work => depended.has(work.work_id) && work.result === 'delivered' && work.delivery?.merge && !work.delivery.merge.mergeCommitSha);
}

/**
 * Whether the wait a pass observed ({@link baseMergeCommitUnread}) is the one the Work already records, next step included: nothing is written.
 * No wait on both sides is the same wait too.
 */
export function sameBaseMergeCommitUnread(observed: DeliveredBaseUnread | null, recorded: { base: string; branch: string; nextStep: string } | null): boolean {
  if (!observed) return !recorded;
  const step = baseMergeCommitUnreadStep(observed.work_id, observed.branch);
  return recorded?.base === observed.work_id && recorded.branch === observed.branch && recorded.nextStep === step;
}

/**
 * The ref changes the delivery of the Base whose branch is `branch` explains (the trunk moved to its merge commit, that branch deleted), or
 * null when no such Base is Delivered among `bases`.
 */
export function deliveredBaseRefs(
  branch: string,
  repository: { base: string; repositoryId: number },
  bases: readonly DeliveredCandidate[],
): BaseMergeRefs | null {
  const delivered = deliveredBaseOf(branch, repository, bases);
  return delivered ? { trunk: repository.base, mergeCommit: delivered.mergeCommit, baseBranch: branch } : null;
}

/** A Work that may be due the Repair onto the trunk: before its own pull request exists, or with it only retargeted there. */
type OntoTrunkCandidate = {
  result: string;
  repository: { base: string; repositoryId: number };
  publication?: {
    state: string;
    base: string;
    basisExecutionId: string;
    pullRequest: { headSha: string } | null;
    verified: { head: string } | null;
    attempts?: readonly { head: string }[];
    /** The attempted head the Base's delivery released: its attempt left no pull request, the Base's branch deleted. */
    baseDelivered?: { head: string } | null;
    /** GitHub's retarget of the own pull request after the Base's merge, adopted ({@link baseMergeCandidate}). */
    baseMerge?: { baseWork: string; mergeCommit: string; from: PullRequestTarget; to: PullRequestTarget; ownPush?: true } | null;
  } | null;
  /** The Work's Executions, oldest first. */
  executions: readonly {
    executionId: string;
    request: { baseCommit?: string | null };
    review?: { rounds: readonly { versions: { base: string | null } }[] } | null;
  }[];
};
/**
 * A publication of verified content of which nothing reached GitHub yet: no own pull request, its discovery or its activation still ahead.
 */
export const notYetPublished = (publication: { state: string; pullRequest: unknown } | null | undefined) =>
  !publication?.pullRequest && ['awaiting-discovery', 'requested'].includes(publication?.state ?? '');
/** An open Work as the base of its publication sees it before anything is published there. */
type PublicationOverBase = {
  result: string;
  repository: { base: string; repositoryId: number };
  publication?: { state: string; base: string; pullRequest: unknown } | null;
};
/**
 * The open Work's verified publication without its own pull request, never attempted or attempted only until the Base's delivery released
 * it; null otherwise.
 */
function unpublished(work: OntoTrunkCandidate) {
  const publication = work.publication;
  const head = publication?.verified?.head;
  if (work.result !== 'open' || !publication || !head || !notYetPublished(publication)) return null;
  return attemptedUnreleased(publication, head) ? null : { publication, head };
}
/** Whether a publication of `head` was attempted and the Base's delivery did not release that attempt. */
const attemptedUnreleased = (publication: NonNullable<OntoTrunkCandidate['publication']>, head: string) =>
  publication.baseDelivered?.head !== head && (publication.attempts ?? []).some(item => item.head === head);
/** The base the basis Execution's content was last reviewed on, else the one that Execution started on. */
function upstreamOf(work: OntoTrunkCandidate, basisExecutionId: string): string | null {
  const basis = work.executions.find(item => item.executionId === basisExecutionId);
  return basis?.review?.rounds.at(-1)?.versions.base ?? basis?.request.baseCommit ?? null;
}

/**
 * Where the Repair onto the trunk takes a Work once the Base its publication targets is Delivered, before its own pull request exists: its
 * verified head, the Delivered Base and `upstream`, the base its verified content was reviewed on (else the one its Execution started on).
 * Null with its own pull request (GitHub's rebase is adopted), without verified content, or once a publication of that content was attempted,
 * unless the Base's delivery released that attempt.
 */
export function baseMergedTarget(
  work: OntoTrunkCandidate,
  bases: readonly DeliveredCandidate[],
): { head: string; delivered: DeliveredBase; upstream: string } | null {
  const found = unpublished(work);
  const delivered = found ? deliveredBaseOf(found.publication.base, work.repository, bases) : null;
  const upstream = delivered ? upstreamOf(work, found!.publication.basisExecutionId) : null;
  return delivered && upstream ? { head: found!.head, delivered, upstream } : null;
}

/**
 * Where the Repair onto the trunk takes a Work whose own pull request GitHub only retargeted to the trunk after the Base's merge, or at the
 * Factory's own push over the Base's branch (adopted, still at that head): its head, the Delivered Base and `upstream`, the Base's head at
 * its merge. Null otherwise.
 */
export function retargetedTarget(
  work: OntoTrunkCandidate,
  bases: readonly DeliveredCandidate[],
): { head: string; delivered: DeliveredBase; upstream: string } | null {
  const merge = retargetStanding(work);
  const upstream = merge && bases.find(item => item.work_id === merge.baseWork)?.delivery?.merge?.headSha;
  return merge && upstream
    ? { head: merge.to.head, delivered: { work_id: merge.baseWork, branch: merge.from.branch, mergeCommit: merge.mergeCommit }, upstream }
    : null;
}
/** The open Work's adopted retarget (or own push) whose head its own pull request is still at; null otherwise. */
function retargetStanding(work: OntoTrunkCandidate) {
  const merge = work.result === 'open' ? work.publication?.baseMerge : null;
  return merge && (retargetedOnly(merge) || merge.ownPush) && work.publication?.pullRequest?.headSha === merge.to.head ? merge : null;
}

/**
 * The Repair reason, observed `at`, that rebases a Work onto the trunk ({@link baseMergedTarget}, {@link retargetedTarget}): onto the Base's
 * merge commit (`baseTip`), replaying only what lies over `upstream`. Null when no Repair onto the trunk is due.
 */
export function baseMergedReason(work: OntoTrunkCandidate, bases: readonly DeliveredCandidate[], at: string): RepairReason | null {
  const target = baseMergedTarget(work, bases) ?? retargetedTarget(work, bases);
  if (!target) return null;
  const { delivered, upstream } = target;
  return {
    code: 'BASE_MERGED',
    subject: work.repository.base,
    headSha: target.head,
    baseTip: delivered.mergeCommit,
    upstream,
    observedAt: at,
    evidence: [`base-work:${delivered.work_id}`, `merge-commit:${delivered.mergeCommit}`, `upstream:${upstream}`],
  };
}

/**
 * The branch of the Base a Work leaves for the trunk when an Execution starts over `base`: the base of its last earlier Execution, when that
 * was another branch than the trunk and `base` is the trunk (the Base below it was delivered); null otherwise.
 */
export function leftStack(executions: readonly { request: { base: string } }[], base: string, trunk: string): string | null {
  const before = executions.at(-1)?.request.base;
  return base === trunk && before !== undefined && before !== trunk ? before : null;
}

/**
 * The move onto the trunk of a Work whose commits stand only on its branch (no verified publication to repair) once the Base it started
 * over was delivered: its checkout continues that branch, so the Execution over the trunk is reviewed against the Base's merge commit
 * (`onto`), and its own commits, those over `upstream` (the commit the Work started on), are replayed there.
 */
export type TrunkMove = { baseWork: string; upstream: string; onto: string };
/**
 * Where an Execution starting over `base` moves the Work ({@link TrunkMove}): when `base` is the trunk, the checkout the Work started on
 * (`executions`, the earlier ones oldest first) was over the branch of a Base Delivered among `bases`, and the Execution continues the
 * Work's branch (`continued`: its checkout starts at that branch on `origin`). Null otherwise: a Work without commits starts on the trunk.
 */
export function trunkMove(input: {
  executions: readonly {
    executionId: string;
    request: { base: string; baseCommit: string | null };
    bootNotice?: { origin?: 'rewritten' | 'restarted' | undefined } | undefined;
  }[];
  base: string;
  repository: { base: string; repositoryId: number };
  bases: readonly DeliveredCandidate[];
  continued: boolean;
}): TrunkMove | null {
  const started = startedExecution(input.executions);
  const upstream = started?.request.baseCommit;
  if (!input.continued || !upstream || input.base !== input.repository.base) return null;
  const delivered = deliveredBaseOf(started.request.base, input.repository, input.bases);
  return delivered && delivered.mergeCommit !== upstream ? { baseWork: delivered.work_id, upstream, onto: delivered.mergeCommit } : null;
}

import type { RepairReason, StackAncestry, StackConflict } from '../types.js';

// Pure rules of the rebase of a Stacked Work when its Base changes: the Base ready for human review at a head that is not an ancestor of
// the Stacked Work's head. GitHub does not say it in the pull request nor in the stack, so the Factory compares the two heads itself. A
// Base that is not ready (a Repair still under way) triggers nothing. A pull request that conflicts while it contains its Base's head
// conflicts only with the trunk: inherited (`STACK_TRUNK_CONFLICT`) when the Base conflicts too, its own (`STACK_OWN_TRUNK_CONFLICT`) when
// the Base is clean, or unknown while the Base's fact at its current head is not known. No I/O, clock or randomness.

/** The Base's fact at the current head of its pull request: `none` or `conflict` from its latest checks evaluation at that head; `unknown` otherwise. */
export type BaseConflict = 'none' | 'conflict' | 'unknown';

/**
 * What the Factory knows of the Base: its work_id, whether its head is settled (nothing of its own under way) and also ready for human
 * review, its pull request's branch and head, and its conflict fact at that head.
 */
export type BaseHead = { work_id: string; settled: boolean; ready: boolean; branch: string; head: string; conflict: BaseConflict };
type StackedWork = {
  result: string;
  stack?: { base: string; stack?: number | null; ancestry?: StackAncestry | null } | null;
  publication?: { state: string; base: string; linkedHeads?: string[]; pullRequest: { headSha: string } | null } | null;
};

/**
 * The two heads to compare, or null when the Base is not this Work's, not ready, or the Work's head is not one the Factory linked. The top
 * of the stack a Work was retargeted to (not joined yet) needs only a settled head: the join does not wait for it to be ready.
 */
export function stackRebaseQuery(work: StackedWork, base: BaseHead | null): { baseHead: string; head: string } | null {
  const head = linkedHead(work);
  if (!base || !moves(work, base) || !onBase(work, base)) return null;
  return head && head !== base.head ? { baseHead: base.head, head } : null;
}
const moves = (work: StackedWork, base: BaseHead) => (work.stack?.stack === null ? base.settled : base.ready);
const onBase = (work: StackedWork, base: BaseRef) => work.result === 'open' && base.work_id === work.stack?.base && work.publication?.base === base.branch;
/**
 * The top a Work was retargeted to, as the Base it joins right above, once its pull request at `head` contains that top's current head
 * (the same head, or the recorded comparison of these two heads); null before.
 */
export function retargetedJoin(
  stack: { basePullRequest: number; ticket?: string; ancestry?: StackAncestry | null },
  top: BaseHead | null,
  head: string,
): { work_id: string; pullRequest: number; ticket: string } | null {
  const ancestry = stack.ancestry;
  const contains = top && (top.head === head || (ancestry?.contained === true && ancestryAnswers(ancestry, { baseHead: top.head, head })));
  return contains ? { work_id: top.work_id, pullRequest: stack.basePullRequest, ticket: stack.ticket ?? '' } : null;
}
/** The head of the Work's published pull request when the Factory linked it. */
function linkedHead(work: StackedWork): string | null {
  const publication = work.publication;
  const head = publication?.state === 'published' ? publication.pullRequest?.headSha : null;
  return head && publication!.linkedHeads?.includes(head) ? head : null;
}

/** The Base as the conflict rules read it: the head of its pull request and the branch it is published over. */
type BaseRef = Pick<BaseHead, 'work_id' | 'branch' | 'head'>;
type ConflictCheck = { latest: { conflict: string; pullRequest: { headSha: string | null } } } | null;
type ConflictingWork = StackedWork & { checks?: ConflictCheck };
/** The two heads of a Work whose pull request conflicts at a head the Factory linked, over its open Base; null otherwise. */
function conflictHeads(work: ConflictingWork, base: BaseRef | null): { baseHead: string; head: string } | null {
  const head = linkedHead(work);
  const latest = work.checks?.latest;
  if (!base || !head || !onBase(work, base) || latest?.conflict !== 'conflict' || latest.pullRequest.headSha !== head) return null;
  return { baseHead: base.head, head };
}

/**
 * The two heads to compare for a trunk conflict, whatever the Base's readiness (a Base under its own Repair still has the head the Work may
 * contain); null when the pull request does not conflict over its Base or the heads are the same.
 */
export function trunkConflictQuery(work: ConflictingWork, base: BaseRef | null): { baseHead: string; head: string } | null {
  const query = conflictHeads(work, base);
  return query && query.head !== query.baseHead ? query : null;
}

/** Whether a conflicting head already contains the Base's current head: the same head, or a recorded comparison of the two that shows it. */
export const containsBaseHead = (ancestry: StackAncestry | null | undefined, query: { baseHead: string; head: string }): boolean =>
  query.head === query.baseHead || Boolean(ancestry?.contained && ancestryAnswers(ancestry, query));

/**
 * The two heads of a conflict only with the trunk: the pull request conflicts at a linked head over its open Base, and that head already
 * contains the Base's current head (the same head, or the recorded contained comparison); null otherwise, including while the comparison is
 * not recorded (the conflict is then repaired as before).
 */
export function trunkOnlyConflict(work: ConflictingWork, base: BaseRef | null): { baseHead: string; head: string } | null {
  const query = conflictHeads(work, base);
  return query && containsBaseHead(work.stack?.ancestry, query) ? query : null;
}

/** How a conflict only with the trunk is classified by the Base's fact at its current head. */
export const trunkConflictClass = (conflict: BaseConflict): 'inherited' | 'own' | 'unknown' =>
  conflict === 'conflict' ? 'inherited' : conflict === 'none' ? 'own' : 'unknown';

/**
 * The state of a Stacked Work whose pull request conflicts only with the trunk, classified by the Base's fact at its current head:
 * `STACK_TRUNK_CONFLICT` when inherited from a Base that also conflicts (the Work waits for the Base's merge), `STACK_OWN_TRUNK_CONFLICT`
 * when the conflict is its own over a clean Base, or null when the Base's fact is unknown or the conflict is not only with the trunk.
 * `previous` keeps its `since` at the same two heads.
 */
export function stackTrunkConflict(work: ConflictingWork, base: BaseHead | null, now: string, previous?: StackConflict | null): StackConflict | null {
  const query = trunkOnlyConflict(work, base);
  if (!query || !base) return null;
  const kind = trunkConflictClass(base.conflict);
  if (kind === 'unknown') return null;
  const since = previous?.baseHead === query.baseHead && previous.head === query.head ? previous.since : now;
  if (kind === 'inherited')
    return {
      code: 'STACK_TRUNK_CONFLICT',
      ...query,
      since,
      nextStep:
        `The pull request conflicts only with the trunk: it already contains the head of its Base, and GitHub computes the conflict of a ` +
        `stacked pull request against the trunk. The Factory resolves it after the Base ${base.branch} is merged; nothing to do meanwhile.`,
    };
  return {
    code: 'STACK_OWN_TRUNK_CONFLICT',
    ...query,
    since,
    nextStep:
      `The pull request conflicts with the trunk on its own: it already contains the head of its Base, and the Base ${base.branch} does not ` +
      `conflict with the trunk. The Factory resolves it when the Base ${base.branch} is merged, through the BASE_MERGED Repair; nothing to do ` +
      `meanwhile.`,
  };
}

/** Whether the recorded comparison answers the query (same two heads). */
export const ancestryAnswers = (ancestry: StackAncestry | null | undefined, query: { baseHead: string; head: string }) =>
  ancestry?.baseHead === query.baseHead && ancestry.head === query.head;

/**
 * The Repair reason that rebases the Stacked Work onto its Base's head: `none` when nothing is to be done, `unknown` while the comparison
 * of the current heads is not recorded (decides nothing).
 */
export function stackRebaseReason(
  work: StackedWork,
  base: BaseHead | null,
): { kind: 'none' } | { kind: 'unknown' } | { kind: 'triggers'; reason: RepairReason } {
  const query = stackRebaseQuery(work, base);
  if (!query) return { kind: 'none' };
  // A query exists only for a Work stacked on that Base.
  const ancestry = work.stack!.ancestry;
  if (!ancestryAnswers(ancestry, query)) return { kind: 'unknown' };
  if (ancestry!.contained) return { kind: 'none' };
  return {
    kind: 'triggers',
    reason: {
      code: 'BASE_UPDATE_REQUIRED',
      subject: base!.branch,
      headSha: query.head,
      baseTip: query.baseHead,
      observedAt: ancestry!.at,
      evidence: [`base-work:${base!.work_id}`, `base-head:${query.baseHead}`, 'base-head-not-an-ancestor'],
    },
  };
}

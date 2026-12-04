import type { RepairReason, StackAncestry } from '../types.js';

// Pure rules of the rebase of a Stacked Work when its Base changes: the Base ready for human review at a head that is not an ancestor of
// the Stacked Work's head. GitHub does not say it in the pull request nor in the stack, so the Factory compares the two heads itself. A
// Base that is not ready (a Repair still under way) triggers nothing. No I/O, clock or randomness.

/** What the Factory knows of the Base: its work_id, whether it is ready for human review, its pull request's branch and head. */
export type BaseHead = { work_id: string; ready: boolean; branch: string; head: string };
type StackedWork = {
  result: string;
  stack?: { base: string; ancestry?: StackAncestry | null } | null;
  publication?: { state: string; base: string; linkedHeads?: string[]; pullRequest: { headSha: string } | null } | null;
};

/** The two heads to compare, or null when the Base is not this Work's, not ready, or the Work's head is not one the Factory linked. */
export function stackRebaseQuery(work: StackedWork, base: BaseHead | null): { baseHead: string; head: string } | null {
  const head = linkedHead(work);
  if (work.result !== 'open' || !base?.ready || base.work_id !== work.stack?.base || work.publication?.base !== base.branch) return null;
  return head && head !== base.head ? { baseHead: base.head, head } : null;
}
/** The head of the Work's published pull request when the Factory linked it. */
function linkedHead(work: StackedWork): string | null {
  const publication = work.publication;
  const head = publication?.state === 'published' ? publication.pullRequest?.headSha : null;
  return head && publication!.linkedHeads?.includes(head) ? head : null;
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
  const ancestry = work.stack?.ancestry;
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

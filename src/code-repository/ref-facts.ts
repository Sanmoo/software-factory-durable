import { z } from 'zod';
import { lostMarkerPattern, type GitHubScope } from '../contracts/index.js';

// The pure decisions over the own refs: whether a delivered branch may be deleted, and which refs are the loss markers of a Work. No request.

/**
 * Selection of ONE own remote branch, already decided by Control: the Work's branch, its base (always protected), the tip the merged own
 * pull request had (the only tip the Factory can prove is its own delivered content) and that pull request.
 */
export type BranchCleanupSelection = {
  repo: GitHubScope;
  repositoryId: number;
  branch: string;
  base: string;
  expectedTip: string;
  pullRequest: { number: number; pullRequestId: number };
};
export type LostMarker = { ref: string; boot: string; sha: string };

const branchName = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

/** What the cleanup has read so far, in its order; a fact not read yet is absent and not judged. `merged` null: GitHub contradicted itself. */
export type CleanupFacts = {
  defaultBranch?: string;
  pull?: { pullRequestId: number; merged: boolean | null; headRef: string; headSha: string; headRepositoryId: number | null };
  openHeads?: number;
  openStacked?: number;
  tip?: string | null;
};

/** The refusal decided before any read: an invalid selection, or the base. */
function selectionRefusal(selection: BranchCleanupSelection): string | undefined {
  if (!branchName.test(selection.branch) || !branchName.test(selection.base) || !/^[0-9a-f]{40}$/.test(selection.expectedTip))
    return 'CLEANUP_SELECTION_INVALID';
  return selection.branch === selection.base ? 'BASE_BRANCH_PROTECTED' : undefined;
}

/** A read own pull request that is not this one, merged from exactly the expected tip of this repository. */
const unconfirmedPull = (selection: BranchCleanupSelection, pull: NonNullable<CleanupFacts['pull']>) =>
  pull.pullRequestId !== selection.pullRequest.pullRequestId ||
  pull.merged !== true ||
  pull.headRef !== selection.branch ||
  pull.headSha !== selection.expectedTip ||
  pull.headRepositoryId !== selection.repositoryId;

/**
 * The first reason the selected own branch must be kept, or undefined: an invalid selection or the base (decided before any read); the
 * default branch; an own pull request not merged from exactly the expected tip of this repository; an open pull request using the branch
 * as head or as base; a tip that moved. An absent tip (null) is not a refusal.
 */
export function cleanupRefusal(selection: BranchCleanupSelection, facts: CleanupFacts): string | undefined {
  const selected = selectionRefusal(selection);
  if (selected) return selected;
  if (facts.defaultBranch === selection.branch) return 'DEFAULT_BRANCH_PROTECTED';
  if (facts.pull && unconfirmedPull(selection, facts.pull)) return 'OWN_PULL_REQUEST_NOT_CONFIRMED';
  if (facts.openHeads) return 'BRANCH_IN_USE_BY_OPEN_PULL_REQUEST';
  if (facts.openStacked) return 'BRANCH_BASE_OF_OPEN_PULL_REQUEST';
  if (facts.tip !== undefined && facts.tip !== null && facts.tip !== selection.expectedTip) return 'BRANCH_TIP_CHANGED';
  return undefined;
}

/** The loss markers of ONE Work in a matching-refs listing: exact marker refs of this Work pointing at a commit; anything else under the
 * prefix is not the Factory's shape and is left alone. A listing without GitHub's shape is null. */
export function workMarkers(listing: unknown, workId: string): LostMarker[] | null {
  const parsed = z.array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) })).safeParse(listing);
  if (!parsed.success) return null;
  return parsed.data.flatMap(item => {
    const match = lostMarkerPattern.exec(item.ref);
    return match && match[1] === workId && item.object.type === 'commit' ? [{ ref: item.ref, boot: match[2]!, sha: item.object.sha }] : [];
  });
}

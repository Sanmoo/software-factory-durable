import { z } from 'zod';
import { branchStateLabel, workflowPatchLimits, type ProposalHandoff } from '../contracts/index.js';

export const hex40 = /^[0-9a-f]{40}$/;

/**
 * The refusal of a handoff whose captured checkout is not on the Work branch, or null when it is. The refusal names the expected branch
 * and the state found, and states that no review round happened.
 */
export const handoffBranchRefusal = (expected: string, captured: Pick<ProposalHandoff, 'branch' | 'head'>, closing = false): string | null =>
  captured.branch === expected
    ? null
    : `HANDOFF_BRANCH_MISMATCH: no review round happened. Expected branch '${expected}'; found ${branchStateLabel(captured.branch, captured.head)}. ` +
      (closing
        ? `Return the checkout to '${expected}' and end your turn: the closing capture runs again.`
        : `Return the checkout to '${expected}' and call handoff again.`);

const guestPath = (prefix: string) =>
  z
    .string()
    .max(4096)
    .refine(path => path.startsWith(prefix) && !path.split('/').includes('..'));
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const count = z.number().int().nonnegative().max(1_000_000);
/** A patch is a file of the guest and only its size travels in the summary: no counter bound holds it, a safe integer does. */
const patchBytes = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const patch = z.strictObject({ path: guestPath('/artifacts/review/r'), bytes: patchBytes, sha256 });
const version = z.strictObject({ version: z.string().regex(/^v[1-9][0-9]{0,3}$/), sources: guestPath('/artifacts/'), sha256 }).nullable();
export const handoffSummarySchema = z.strictObject({
  version: z.literal(1),
  round: z.number().int().min(1).max(99),
  index: guestPath('/artifacts/review/r'),
  indexSha256: sha256,
  head: z.string().regex(hex40),
  branch: z.string().max(512).nullable(),
  base: z.string().regex(hex40),
  mergeBase: z.string().regex(hex40).nullable(),
  counts: z.strictObject({ entries: count, committed: count, staged: count, unstaged: count, untracked: count, removed: count }),
  patches: z.strictObject({ committed: patch, staged: patch, unstaged: patch, own: patch.optional() }),
  patchId: z.string().regex(hex40).nullable().optional(),
  spec: version,
  instructions: version,
  changed: z.array(guestPath('/workspace/checkout/')).max(20),
  changedTruncated: z.boolean(),
  commits: z
    .array(z.strictObject({ sha: z.string().regex(hex40), subject: z.string().max(200), author: z.string().max(200) }))
    .max(20)
    .optional(),
  commitsTruncated: z.boolean().optional(),
  commitCount: count.optional(),
  merges: z.array(z.string().regex(hex40)).max(20).optional(),
  ownChanged: z.array(guestPath('/workspace/checkout/')).max(20).optional(),
  ownChangedTruncated: z.boolean().optional(),
  content: z.strictObject({ sha256, clean: z.boolean(), headMatches: z.boolean() }).optional(),
  preserved: z.strictObject({ commit: z.string().regex(hex40), ancestor: z.boolean() }).optional(),
  workflowPatch: z.strictObject({ bytes: patchBytes, sha256, text: z.string().max(workflowPatchLimits.textJsonBytes).nullable() }).optional(),
  workflowsTree: z.string().regex(hex40).nullable().optional(),
});
const fieldSegment = (segment: PropertyKey) =>
  typeof segment === 'number' ? String(segment) : typeof segment === 'string' && /^[A-Za-z0-9_$-]{1,32}$/.test(segment) ? segment : '?';
/**
 * What a failed capture tells Control: the code and the stage of the program's own failure (`GIT_FAILED:git-head`), or the field path and
 * the problem code of a refused summary (`patches.committed.bytes:too_big`). Bounded, and never a value or text the guest chose.
 */
export const handoffFailureDetailSchema = z.string().regex(/^[A-Za-z0-9_$?.-]{1,200}:[a-z_-]{1,32}$/);

/** Why a summary was refused, in the form `handoffFailureDetailSchema` carries; undefined when the failure names no field. */
export function summaryRefusalDetail(error: unknown): string | undefined {
  if (!(error instanceof z.ZodError) || error.issues.length === 0) return undefined;
  const issue = error.issues[0]!;
  const field = issue.path.slice(0, 8).map(fieldSegment).join('.').slice(0, 100) || '$';
  return `${field}:${issue.code}`;
}

/** Strict parse of the program's stdout (already filtered by Records); anything else is a failed capture, never a guessed handoff. */
export function parseHandoffSummary(stdout: string, round: number, baseCommit: string, preserve?: string): ProposalHandoff {
  const parsed = handoffSummarySchema.parse(JSON.parse(stdout));
  if (parsed.round !== round || parsed.base !== baseCommit || parsed.index !== `/artifacts/review/r${round}/index.json`)
    throw new Error('HANDOFF_CAPTURE_INVALID');
  // Ticket 21: the ancestry answer must be about exactly the requested commit, and present only when requested.
  if ((parsed.preserved?.commit ?? null) !== (preserve ?? null)) throw new Error('HANDOFF_CAPTURE_INVALID');
  // q34-ghadv-v2/v3: an own patch/listing exists only together, and only when the authorized tip is an ancestor of HEAD.
  const own = parsed.patches.own !== undefined,
    listed = parsed.ownChanged !== undefined;
  if (own !== listed || listed !== (parsed.ownChangedTruncated !== undefined) || (own && parsed.preserved?.ancestor !== true))
    throw new Error('HANDOFF_CAPTURE_INVALID');
  if (own && parsed.patches.own!.path !== `/artifacts/review/r${round}/own.patch`) throw new Error('HANDOFF_CAPTURE_INVALID');
  return parsed as ProposalHandoff;
}

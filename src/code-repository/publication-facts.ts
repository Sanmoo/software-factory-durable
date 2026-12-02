import { z } from 'zod';

// The pure reading of a publication discovery's GitHub payloads into facts: which pull requests are associated with a Ticket or sit on a
// known own branch, whether the base requires pull requests without App bypass, and the comparison of two tips. No request, no decision.
// A payload without GitHub's shape is null: the caller's read fails, never a partial fact.

/** Ticket 21: GitHub's comparison of two commits of the own branch (bounded commit/file lists; `truncated` when GitHub has more). */
export type BranchComparison =
  | {
      state: 'complete';
      from: string;
      to: string;
      status: string;
      aheadBy: number;
      behindBy: number;
      commits: { sha: string; author: { login: string; id: number } | null; authorName: string | null; subject: string }[];
      files: string[];
      truncated: boolean;
    }
  | { state: 'unknown'; code: string };
/** `pull-request-required`: an active pull_request rule the App cannot bypass (ruleset `current_user_can_bypass: never`) or classic
 * required reviews without App bypass allowances. Never a certification of the team's barriers (spec §2.1/§8). */
export type BaseProtection =
  { state: 'pull-request-required'; sources: string[] } | { state: 'not-required'; reason: string } | { state: 'unknown'; code: string };
export type PullRequestCandidate = {
  pullRequestId: number;
  nodeId: string;
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  headRef: string;
  headRepositoryId: number | null;
  author: { id: number; login: string; type: string };
  association: ('closing-reference' | 'cross-reference' | 'development-link' | 'known-branch')[];
  /** Ticket 14: facts Control needs to recognize its OWN publication (head commit, base, draft flag, body with the correlation marker). */
  headSha: string;
  baseRef: string;
  draft: boolean;
  body: string | null;
};
/** Tip of a known own branch as read from the remote: a complete listing proves `absent`; a failed read is `unknown`, never absence. */
export type BranchRef = { state: 'present'; sha: string } | { state: 'absent' } | { state: 'unknown'; code: string; nextStep: string };
/** Per Ticket: complete association, or incomplete (never an empty list standing in for absence). */
export type IssuePublication =
  { completeness: 'complete'; candidates: PullRequestCandidate[] } | { completeness: 'incomplete'; code: string; waitSeconds?: number; nextStep: string };

export const pullSchema = z.object({
  id: z.number().int().positive().safe(),
  node_id: z.string().min(1).max(256),
  number: z.number().int().positive().safe(),
  html_url: z.string().url(),
  state: z.enum(['open', 'closed']),
  merged_at: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  draft: z.boolean(),
  head: z.object({
    ref: z.string().min(1).max(512),
    sha: z.string().regex(/^[0-9a-f]{40}$/),
    repo: z.object({ id: z.number().int().positive().safe() }).nullable(),
  }),
  base: z.object({ ref: z.string().min(1).max(512) }),
  user: z.object({ id: z.number().int().positive().safe(), login: z.string(), type: z.string() }),
});
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
export const timelineSchema = z.array(
  z.object({
    event: z.string(),
    source: z
      .object({
        issue: z
          .object({
            number: z.number().int().positive().safe(),
            html_url: z.string().url(),
            pull_request: z.unknown().optional(),
          })
          .optional(),
      })
      .optional(),
  }),
);
export type Pull = z.infer<typeof pullSchema>;
export const candidateOf = (pull: Pull, association: PullRequestCandidate['association']): PullRequestCandidate => ({
  pullRequestId: pull.id,
  nodeId: pull.node_id,
  number: pull.number,
  url: pull.html_url,
  state: pull.state,
  merged: Boolean(pull.merged_at),
  headRef: pull.head.ref,
  headRepositoryId: pull.head.repo?.id ?? null,
  author: { id: pull.user.id, login: pull.user.login, type: pull.user.type },
  association,
  headSha: pull.head.sha,
  baseRef: pull.base.ref,
  draft: pull.draft,
  // Bounded copy of the body: Control only looks for its correlation marker and checks the description's shape.
  body: typeof pull.body === 'string' ? pull.body.slice(0, 65536) : null,
});

/** The comparison of a well-formed `compareFrom` with the own branch's present tip, when they differ (nothing to compare otherwise). */
export function comparedTips(compareFrom: string | undefined, first: BranchRef | undefined): { from: string; to: string } | null {
  return compareFrom && /^[0-9a-f]{40}$/.test(compareFrom) && first?.state === 'present' && first.sha !== compareFrom
    ? { from: compareFrom, to: first.sha }
    : null;
}

/**
 * The pull requests associated with ONE issue of this repository: GitHub closing keywords in a pull request's title or body, the timeline's
 * cross-references and Development links (connected/disconnected), and the pull requests of a known own branch of this repository.
 */
export function associationOf(
  repository: string,
  issueNumber: number,
  timeline: z.infer<typeof timelineSchema>,
  pulls: Pull[],
  repositoryId: number,
  knownBranches: string[],
): IssuePublication {
  // GitHub closing keywords referring to THIS repository's issue (#N, owner/repo#N or its URL).
  const target = `(?:(?:${escape(repository)})?#${issueNumber}|https://github\\.com/${escape(repository)}/issues/${issueNumber})(?![0-9A-Za-z_/-])`;
  const closing = new RegExp(`(?:^|[^A-Za-z0-9_])(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\\s*:?\\s+${target}`, 'i');
  const linked = new Map<number, Set<PullRequestCandidate['association'][number]>>();
  const add = (number: number, kind: PullRequestCandidate['association'][number]) => linked.set(number, (linked.get(number) ?? new Set()).add(kind));
  const ownPull = new RegExp(`^https://github\\.com/${escape(repository)}/pull/(\\d+)$`, 'i');
  let unidentifiedLinks = 0;
  for (const event of timeline) {
    const source = event.source?.issue;
    const number = source && source.pull_request !== undefined ? Number(ownPull.exec(source.html_url)?.[1] ?? NaN) : NaN;
    if (event.event === 'cross-referenced' && Number.isSafeInteger(number)) add(number, 'cross-reference');
    else if (event.event === 'connected') {
      if (Number.isSafeInteger(number)) add(number, 'development-link');
      else unidentifiedLinks++;
    } else if (event.event === 'disconnected') {
      if (Number.isSafeInteger(number)) linked.get(number)?.delete('development-link');
      else unidentifiedLinks--;
    }
  }
  if (unidentifiedLinks > 0)
    return {
      completeness: 'incomplete',
      code: 'ASSOCIATION_UNIDENTIFIED',
      nextStep:
        'The issue timeline shows a Development link without an identifiable pull request; associated pull requests cannot be ruled out. Operator must inspect the issue on GitHub.',
    };
  for (const pull of pulls) {
    if (closing.test(pull.title ?? '') || closing.test(pull.body ?? '')) add(pull.number, 'closing-reference');
    if (knownBranches.includes(pull.head.ref) && pull.head.repo?.id === repositoryId) add(pull.number, 'known-branch');
  }
  const order: PullRequestCandidate['association'] = ['closing-reference', 'cross-reference', 'development-link', 'known-branch'];
  const candidates: PullRequestCandidate[] = [];
  for (const [number, kinds] of [...linked].sort(([a], [b]) => a - b)) {
    if (!kinds.size) continue;
    const pull = pulls.find(item => item.number === number);
    if (!pull)
      return {
        completeness: 'incomplete',
        code: 'ASSOCIATED_PULL_REQUEST_NOT_LISTED',
        nextStep: `Pull request #${number} is associated by the timeline but absent from the complete listing; association cannot be evaluated.`,
      };
    candidates.push(
      candidateOf(
        pull,
        order.filter(kind => kinds.has(kind)),
      ),
    );
  }
  return { completeness: 'complete', candidates };
}

/** Every pull request of each known branch whose head is in this repository, by number. */
export function branchCandidatesOf(knownBranches: string[], pulls: Pull[], repositoryId: number): Record<string, PullRequestCandidate[]> {
  return Object.fromEntries(
    [...new Set(knownBranches)].map(branch => [
      branch,
      pulls
        .filter(pull => pull.head.ref === branch && pull.head.repo?.id === repositoryId)
        .sort((a, b) => a.number - b.number)
        .map(pull => candidateOf(pull, ['known-branch'])),
    ]),
  );
}

/** A correlation names at least one issue or known branch, and only positive issue numbers. */
export const validCorrelation = (issueNumbers: number[], knownBranches: string[]) =>
  (issueNumbers.length > 0 || knownBranches.length > 0) && issueNumbers.every(n => Number.isSafeInteger(n) && n > 0);

/** The rulesets (at most 10) whose pull_request rule applies to the base, from GitHub's branch rules. */
export function pullRequestRulesets(rules: unknown): number[] | null {
  const parsed = z.array(z.object({ type: z.string(), ruleset_id: z.number().int().positive().optional() })).safeParse(rules);
  if (!parsed.success) return null;
  return [...new Set(parsed.data.filter(rule => rule.type === 'pull_request' && rule.ruleset_id).map(rule => rule.ruleset_id!))].slice(0, 10);
}

/** Whether the base requires a pull request with no bypass for the reading App: an active ruleset it can never bypass, or classic required
 * reviews without App bypass allowances (`classic` null: no classic protection). */
export function baseProtectionOf(rulesets: [id: number, ruleset: unknown][], classic: unknown): BaseProtection | null {
  const sources: string[] = [];
  for (const [id, raw] of rulesets) {
    const ruleset = z.object({ id: z.literal(id), enforcement: z.string(), current_user_can_bypass: z.string().optional() }).safeParse(raw);
    if (!ruleset.success) return null;
    if (ruleset.data.enforcement === 'active' && ruleset.data.current_user_can_bypass === 'never') sources.push(`ruleset:${id}`);
  }
  const parsed = z
    .object({ required_pull_request_reviews: z.object({ bypass_pull_request_allowances: z.object({ apps: z.array(z.unknown()) }).optional() }).optional() })
    .safeParse(classic ?? {});
  if (!parsed.success) return null;
  const reviews = parsed.data.required_pull_request_reviews;
  if (reviews && !reviews.bypass_pull_request_allowances?.apps.length) sources.push('classic');
  return sources.length ? { state: 'pull-request-required', sources } : { state: 'not-required', reason: 'NO_PULL_REQUEST_RULE_WITHOUT_APP_BYPASS' };
}

const comparedCommit = z.object({
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  author: z.object({ login: z.string().max(100), id: z.number().int().positive().safe() }).nullable(),
  commit: z.object({
    author: z
      .object({ name: z.string().max(512).nullable().optional() })
      .nullable()
      .optional(),
    message: z.string(),
  }),
});
/** GitHub's `from...to` comparison: commits oldest first, at most 50, with their subject line; files at most 100; `truncated` when GitHub
 * has more. */
export function comparisonOf(from: string, to: string, body: unknown): BranchComparison | null {
  const parsed = z
    .object({
      status: z.string().max(32),
      ahead_by: z.number().int().nonnegative().safe(),
      behind_by: z.number().int().nonnegative().safe(),
      total_commits: z.number().int().nonnegative().safe(),
      commits: z.array(comparedCommit),
      files: z.array(z.object({ filename: z.string().max(4096) })).optional(),
    })
    .safeParse(body);
  if (!parsed.success) return null;
  const value = parsed.data;
  return {
    state: 'complete',
    from,
    to,
    status: value.status,
    aheadBy: value.ahead_by,
    behindBy: value.behind_by,
    commits: value.commits.slice(0, 50).map(item => ({
      sha: item.sha,
      author: item.author ? { login: item.author.login, id: item.author.id } : null,
      authorName: item.commit.author?.name ?? null,
      subject: (item.commit.message.split('\n')[0] ?? '').slice(0, 200),
    })),
    files: (value.files ?? []).slice(0, 100).map(item => item.filename),
    truncated: value.total_commits > Math.min(50, value.commits.length) || (value.files?.length ?? 0) > 100,
  };
}

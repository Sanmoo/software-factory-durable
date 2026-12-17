import { z } from 'zod';
import type { GitHubScope } from '../contracts/index.js';
import { InvalidGitHubObservation, type GitHubAccess, type GitHubRead, type GitHubSession } from '../platform/github/index.js';
import {
  branchSchema,
  cappedCheckRuns,
  classicRequired,
  classicSettings,
  classicSettingsRead,
  classicSummary,
  id,
  repositoryMergeSettings,
  rule,
  run,
  sha,
  status,
  user,
  type BranchRule,
  type CheckRunFact,
  type ClassicChecks,
  type ClassicSettings,
  type Known,
  type RepositoryMergeSettings,
  type StatusFact,
} from './pull-request-facts.js';

export type {
  BranchRule,
  CheckRunFact,
  ClassicChecks,
  ClassicSettings,
  Known,
  RepositoryMergeSettings,
  RequiredCheck,
  RuleParameters,
  StatusFact,
} from './pull-request-facts.js';

// Q4B `readPullRequest(pr)` (ticket 15, spec §9.2): current facts of a KNOWN own pull request and the data its applicable checks need.
// Facts only, each with its own completeness: this module never decides which requirement applies, whether it is satisfied, or readiness.

export type PullRequestFacts = {
  pullRequestId: number;
  nodeId: string;
  number: number;
  url: string;
  state: 'open' | 'closed';
  merged: boolean;
  draft: boolean;
  headRef: string;
  headSha: string;
  headRepositoryId: number | null;
  baseRef: string;
  baseSha: string;
  mergeCommitSha: string | null;
  /** GitHub's tri-state: true, false, or null while it is still computing. */
  mergeable: boolean | null;
  mergeableState: string | null;
  /** Whether GitHub can replay the branch's commits onto the base: true, false, or null (still computing, or not reported). */
  rebaseable: boolean | null;
  author: { id: number; login: string; type: string };
  /** Names of the labels on the pull request, read with it (the declared-gate warning label). */
  labels: string[];
};
/** `unless`: a light read — when the open PR still has exactly this head and base (and, ticket 16, this draft flag when given), only the PR is
 * read and `unchanged` is returned. */
export type PullRequestQuery = {
  repo: GitHubScope;
  number: number;
  unless?: { headSha: string; baseRef: string; draft?: boolean };
  /** The branch whose rules apply (default: the pull request's base): the trunk's, also for a pull request on a native stack. The base tip is
   * always the pull request's own base branch's: a stacked pull request is updated onto, and compared with, its Base's branch. */
  requirementsBase?: string;
};
/** Base tip (of the pull request's base branch) and requirements (classic + rules of the rules branch, and the repository's own merge settings), read
 * at collection start and again at its end. */
export type Requirements = {
  baseTip: Known<string>;
  classic: Known<ClassicChecks>;
  rules: Known<BranchRule[]>;
  mergeSettings: Known<RepositoryMergeSettings>;
};
/** Separate GET reads under two reduced grants (`checks-read`, and `merge-settings-read` for the repository's own merge methods): NOT an
 * atomic snapshot; the PR and the requirements are re-read at the end. */
export type PullRequestObservation =
  | { kind: 'unavailable'; source: 'github-rest'; observedAt: string; repository: string; code: string; waitSeconds?: number; nextStep: string }
  | { kind: 'unchanged'; source: 'github-rest'; observedAt: string; repository: string; headSha: string; baseRef: string }
  | ({
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      completedAt: string;
      repository: string;
      repositoryId: number;
      pullRequest: PullRequestFacts;
      checkRuns: Known<CheckRunFact[]>;
      statuses: Known<StatusFact[]>;
      /** Base tip...head comparison (strict up-to-date facts); null when the base tip is unknown. */
      comparison: Known<{ status: string; aheadBy: number; behindBy: number }> | null;
      recheck: Known<{ headSha: string; baseRef: string; state: 'open' | 'closed'; merged: boolean }>;
      /** Requirements re-read after the results (spec §9.2 step 6); a difference from the start invalidates the evaluation. */
      final: Requirements;
      limitations: string[];
    } & Requirements);

const pullSchema = z.object({
  id,
  node_id: z.string().min(1).max(256),
  number: id,
  html_url: z.string().url(),
  state: z.enum(['open', 'closed']),
  draft: z.boolean(),
  merged: z.boolean(),
  mergeable: z.boolean().nullable(),
  mergeable_state: z.string().max(64).nullable().optional(),
  rebaseable: z.boolean().nullable().optional(),
  merge_commit_sha: sha.nullable().optional(),
  head: z.object({ ref: z.string().min(1).max(512), sha, repo: z.object({ id }).nullable() }),
  base: z.object({ ref: z.string().min(1).max(512), sha }),
  user,
  labels: z.array(z.object({ name: z.string().min(1).max(100) })).default([]),
});
const path = (ref: string) => ref.split('/').map(encodeURIComponent).join('/');
const known = <T>(read: GitHubRead<T>): Known<T> =>
  read.ok
    ? { state: 'complete', value: read.value }
    : { state: 'unknown', code: read.code, ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}), nextStep: read.nextStep };
const parse = <T>(schema: z.ZodType<T>, value: unknown): T => {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new InvalidGitHubObservation();
  return parsed.data;
};
const valid = <T>(value: T | null): T => {
  if (value === null) throw new InvalidGitHubObservation();
  return value;
};
const facts = (pull: z.infer<typeof pullSchema>): PullRequestFacts => ({
  pullRequestId: pull.id,
  nodeId: pull.node_id,
  number: pull.number,
  url: pull.html_url,
  state: pull.state,
  merged: pull.merged,
  draft: pull.draft,
  headRef: pull.head.ref,
  headSha: pull.head.sha,
  headRepositoryId: pull.head.repo?.id ?? null,
  baseRef: pull.base.ref,
  baseSha: pull.base.sha,
  mergeCommitSha: pull.merge_commit_sha ?? null,
  mergeable: pull.mergeable,
  mergeableState: pull.mergeable_state ?? null,
  rebaseable: pull.rebaseable ?? null,
  author: { id: pull.user.id, login: pull.user.login, type: pull.user.type },
  labels: [...new Set(pull.labels.map(label => label.name))].slice(0, 64),
});

/** The branch whose rules a read applies. */
const rulesBranch = (query: PullRequestQuery, pull: { baseRef: string }) => query.requirementsBase ?? pull.baseRef;
export function createPullRequestReader(options: { github: GitHubAccess }) {
  const read = <T>(repo: GitHubScope, inspect: (session: GitHubSession) => Promise<T>) => options.github.read(repo, 'checks-read', inspect);
  /** The repository's own merge methods. GitHub serves `allow_merge_commit`, `allow_squash_merge` and `allow_rebase_merge` only to a token
   * whose grant has Contents W (a Contents R read gets the repository without them), so this ONE GET runs under its own
   * `merge-settings-read` grant: the session sends GETs only, the token never leaves the Host, and the other reads keep their read-only
   * permissions. */
  const readMergeSettings = <T>(repo: GitHubScope, inspect: (session: GitHubSession) => Promise<T>) =>
    options.github.read(repo, 'merge-settings-read', inspect);
  const branchRead = (repo: GitHubScope, name: string) =>
    read(repo, async session => parse(branchSchema, await session.get(`/repos/${repo.repository}/branches/${path(name)}`)));
  const tipOf = (branch: Awaited<ReturnType<typeof branchRead>>): Known<string> =>
    branch.ok ? { state: 'complete', value: branch.value.commit.sha } : known(branch);
  /**
   * Rules branch `base`: the classic protection summary; strictness/integrations from the protection detail; then every active rule. The tip
   * is `tipBranch`'s (the pull request's base), read apart only when it is not the rules branch (a stacked pull request).
   */
  async function requirements(repo: GitHubScope, base: string, tipBranch: string): Promise<Requirements> {
    const branch = await branchRead(repo, base);
    const baseTip = tipOf(tipBranch === base ? branch : await branchRead(repo, tipBranch));
    // V-09.f: classic protection exists unless the branch read proves otherwise; then its merge-blocking settings are read in full.
    const settings = async (): Promise<Known<ClassicSettings | null>> => {
      if (!branch.ok || !classicSettingsRead(branch.value)) return { state: 'complete', value: null };
      return known(await read(repo, async session => valid(classicSettings(await session.get(`/repos/${repo.repository}/branches/${path(base)}/protection`)))));
    };
    const summary = branch.ok ? classicSummary(branch.value) : known<never>(branch);
    const checks =
      summary.state !== 'detail'
        ? summary
        : known(
            await read(repo, async session =>
              valid(
                classicRequired(await session.get(`/repos/${repo.repository}/branches/${path(base)}/protection/required_status_checks`), summary.enforcement),
              ),
            ),
          );
    const merge = checks.state === 'complete' ? await settings() : null;
    const classic: Known<ClassicChecks> =
      checks.state !== 'complete' ? checks : merge!.state !== 'complete' ? merge! : { state: 'complete', value: { ...checks.value, settings: merge!.value } };
    // Active rules of the base, including those inherited from organization/enterprise rulesets (GitHub lists only active rules).
    const rules = known(
      await read(repo, async session => (await session.list(`/repos/${repo.repository}/rules/branches/${path(base)}`, { maxPages: 10 })).map(rule)),
    );
    // The methods the repository's own settings allow: GitHub reports them only to a token with Contents W (its own grant), so an absent
    // field is unknown.
    const mergeSettings = known(await readMergeSettings(repo, async session => valid(repositoryMergeSettings(await session.get(`/repos/${repo.repository}`)))));
    return { baseTip, classic, rules, mergeSettings };
  }
  return async function readPullRequest(query: PullRequestQuery): Promise<PullRequestObservation> {
    const { repo, number } = query;
    if (!Number.isSafeInteger(number) || number <= 0) throw new Error('INVALID_PULL_REQUEST');
    const pullOf = async (session: GitHubSession) => {
      const pull = parse(pullSchema, await session.get(`/repos/${repo.repository}/pulls/${number}`));
      if (pull.number !== number || pull.html_url.toLowerCase() !== `https://github.com/${repo.repository}/pull/${number}`.toLowerCase())
        throw new InvalidGitHubObservation();
      return pull;
    };
    const first = await read(repo, pullOf);
    if (!first.ok)
      return {
        kind: 'unavailable',
        source: 'github-rest',
        observedAt: first.observedAt,
        repository: repo.repository,
        code: first.code,
        ...(first.waitSeconds !== undefined ? { waitSeconds: first.waitSeconds } : {}),
        nextStep: `The pull request could not be read; nothing about its checks is concluded. ${first.nextStep}`,
      };
    const pull = facts(first.value);
    if (
      query.unless &&
      pull.state === 'open' &&
      !pull.merged &&
      pull.headSha === query.unless.headSha &&
      pull.baseRef === query.unless.baseRef &&
      (query.unless.draft === undefined || pull.draft === query.unless.draft)
    ) {
      return {
        kind: 'unchanged',
        source: 'github-rest',
        observedAt: first.observedAt,
        repository: repo.repository,
        headSha: pull.headSha,
        baseRef: pull.baseRef,
      };
    }
    const base = rulesBranch(query, pull);
    if (![base, pull.baseRef].every(name => /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/.test(name)))
      return {
        kind: 'unavailable',
        source: 'github-rest',
        observedAt: first.observedAt,
        repository: repo.repository,
        code: 'INVALID_GITHUB_PAYLOAD',
        nextStep: 'The pull request base is not a supported branch name; nothing about its checks is concluded.',
      };
    const start = await requirements(repo, base, pull.baseRef);
    // Every attempt of every check run and every status of the CURRENT head (complete pagination; an item that fails its schema is unknown alone).
    const checkRuns = cappedCheckRuns(
      known(
        await read(repo, async session =>
          (await session.list(`/repos/${repo.repository}/commits/${pull.headSha}/check-runs?filter=all`, { maxPages: 10, items: 'check_runs' })).map(item =>
            run(item, pull.headSha),
          ),
        ),
      ),
    );
    const statuses = known(
      await read(repo, async session => (await session.list(`/repos/${repo.repository}/commits/${pull.headSha}/statuses`, { maxPages: 10 })).map(status)),
    );
    const tip = start.baseTip;
    const comparison =
      tip.state !== 'complete'
        ? null
        : known(
            await read(repo, async session => {
              const compared = parse(
                z.object({ status: z.string().max(32), ahead_by: z.number().int().nonnegative().safe(), behind_by: z.number().int().nonnegative().safe() }),
                await session.get(`/repos/${repo.repository}/compare/${tip.value}...${pull.headSha}`),
              );
              return { status: compared.status, aheadBy: compared.ahead_by, behindBy: compared.behind_by };
            }),
          );
    const final = await requirements(repo, base, pull.baseRef);
    const again = await read(repo, pullOf);
    return {
      kind: 'observed',
      source: 'github-rest',
      observedAt: first.observedAt,
      completedAt: again.observedAt,
      repository: repo.repository,
      repositoryId: first.repositoryId,
      pullRequest: pull,
      ...start,
      checkRuns,
      statuses,
      comparison,
      final,
      recheck: again.ok
        ? { state: 'complete', value: { headSha: again.value.head.sha, baseRef: again.value.base.ref, state: again.value.state, merged: again.value.merged } }
        : known(again),
      limitations: [
        'Separate GET reads between observedAt and completedAt: not an atomic snapshot of GitHub, its rules and CI; the pull request and the requirements are re-read at the end.',
        'Results are read for the current head commit only; results attached to the test merge commit are not read.',
        'Rules are the active rules GitHub reports for the base branch (repository and inherited rulesets); classic protection is read separately.',
      ],
    };
  };
}

import { z } from 'zod';
import {
  branchNamePattern,
  explainsRef,
  type AccessDiagnostic,
  type EnvironmentDeclarationRead,
  type ExplainedRef,
  type GitHubScope,
} from '../contracts/index.js';
import { environmentOperations } from './environment.js';
import {
  stackOperations,
  type BaseMergeObservation,
  type BaseMergeQuery,
  type PatchProofObservation,
  type PatchProofQuery,
  type PullBaseChange,
  type StackJoin,
  type StackMove,
  type StackMoveInput,
  type StackRead,
} from './stacks.js';
export type {
  BaseMergeObservation,
  BaseMergeQuery,
  PatchProofObservation,
  PatchProofQuery,
  PatchRead,
  PullBaseChange,
  StackJoin,
  StackMove,
  StackMoveInput,
  StackRead,
} from './stacks.js';
import { InvalidGitHubObservation, planUnavailable, type GitHubAccess, type GitHubSession } from '../platform/github/index.js';
import { createPullRequestReader, type PullRequestObservation, type PullRequestQuery } from './pull-request.js';
import type { BaseProtection, BranchComparison, BranchRef, IssuePublication, PullRequestCandidate } from './publication-facts.js';
export type { BaseProtection, BranchComparison, BranchRef, IssuePublication, PullRequestCandidate } from './publication-facts.js';
import {
  associationOf,
  baseProtectionOf,
  branchCandidatesOf,
  classicSources,
  comparedTips,
  protectionUnavailableOnPlan,
  comparisonOf,
  pullRequestRulesets,
  rulesetSources,
  pullSchema,
  timelineSchema,
  timelinePullNumbers,
  validCorrelation,
  type Pull,
} from './publication-facts.js';

export type {
  BranchRule,
  CheckRunFact,
  ClassicChecks,
  ClassicSettings,
  Known,
  PullRequestFacts,
  PullRequestObservation,
  PullRequestQuery,
  RequiredCheck,
  RuleParameters,
  StatusFact,
} from './pull-request.js';
import { feedbackOperations, type FeedbackObservation, type FeedbackQuery } from './feedback.js';
import { visualEvidenceOperations, type VisualEvidenceObservation, type VisualEvidenceSelection } from './visual-evidence.js';
import { lossMarkerOperations, type LostMarkerCleanupResult, type LostMarkerSelection, type LostMarkersObservation } from './loss-markers.js';
import {
  deliveryOperations,
  type BranchCleanupResult,
  type BranchCleanupSelection,
  type CleanupEffect,
  type OwnPullRequestObservation,
  type PullRequestRef,
} from './delivery.js';

/** Known repository/branch identities and the Ticket numbers they serve; the caller decides ownership, never this adapter.
 * Each Ticket reads only the pull requests its timeline links and those of the known branches: the cost never follows the repository's history. */
export type PublicationCorrelation = {
  repo: GitHubScope;
  /** Empty = branch-only correlation (Jira ticket 04: a Work whose Ticket has no GitHub issue number); then `knownBranches` must not be empty. */
  issueNumbers: number[];
  knownBranches: string[];
  /** Ticket 14: also report every branch/tag tip of the repository (complete listings) and whether `base` requires pull requests with no
   * bypass for the reading App (rulesets / classic protection). Refs and rules are facts; Control decides. */
  refs?: boolean;
  base?: string;
  /** Ticket 21: compare this commit (the Factory-known tip) with the current tip of the FIRST known branch when they differ. */
  compareFrom?: string;
  /** Review HIGH: also list the push activity of the FIRST known branch and compare each of these tips, and every tip that activity
   * reports, with its current tip (ancestry + files changed since). */
  preserve?: string[];
  /** Also list the push activity of the FIRST known branch, alone: none of the comparisons `preserve` makes. */
  activity?: boolean;
  /** With `refs`: also list the push activity of each ref whose tip differs from this snapshot, other than the known branches and the refs
   * Control explains (`refsExplained`), in name order and up to {@link refActivityBound} refs per pass; the refs beyond that limit are not
   * read, and `refActivityIncomplete` says how far the read went. Who moved a ref is a fact; Control decides. */
  refsSince?: Record<string, string>;
  /** Refs Control's own records already explain, with the tips that explain each one (`null`: the ref is gone): another Work's own branch at
   * a head recorded for its publication, the trunk at an adopted merge of the Base, the Base's branch that merge deleted. Their activity is
   * never read and never counted, so an explained ref uses up no reading of the pass. */
  refsExplained?: readonly ExplainedRef[];
  /** `false`: the known branches, comparison and activity only (the origin read of an Execution); no pull request read, no timeline,
   * so no issue association and no branch candidates. */
  association?: false;
};
/** Review HIGH: push activity of a branch as GitHub reports it (who moved it from which tip to which). */
export type BranchActivity =
  | {
      state: 'complete';
      entries: { before: string; after: string; type: string; actor: { login: string; id: number } | null; at: string }[];
      truncated: boolean;
    }
  | { state: 'unknown'; code: string };
/** Repository-wide branch/tag tips (`refs/heads/x`, `refs/tags/y`) from complete listings; a failed or capped read is unknown. */
export type RefsListing = { state: 'complete'; refs: Record<string, string> } | { state: 'unknown'; code: string };
/**
 * How many changed refs one pass reads the push activity of, in name order: a bound on the reads a busy repository costs, never a judgement
 * about the refs beyond it (the read that stops says so instead of naming an unread ref as a change nobody explains).
 */
export const refActivityBound = 32;
/** An unavailable query never proves the absence of an associated or own pull request. */
export type PublicationObservation =
  | {
      kind: 'observed';
      source: 'github-rest';
      observedAt: string;
      repository: string;
      repositoryId: number;
      issues: Record<string, IssuePublication>;
      limitations: string[];
      /** Only for a branch-only correlation (no issue number), every pull request of the `head=` read whose head is a
       * known branch of THIS repository (forks excluded), per branch. Ownership is still Control's decision (marker, App author, base). */
      branchCandidates?: Record<string, PullRequestCandidate[]>;
      /** One entry per known branch (empty when none was given, e.g. admission). */
      branches: Record<string, BranchRef>;
      refs?: RefsListing;
      baseProtection?: BaseProtection;
      comparison?: BranchComparison;
      activity?: BranchActivity;
      ancestry?: Record<string, BranchComparison>;
      refActivity?: Record<string, BranchActivity>;
      /** The refs changed since the snapshot that this pass read NO activity of, because it reached {@link refActivityBound}: how many it
       * read of how many it had to read. Absent when every changed ref was read. */
      refActivityIncomplete?: { read: number; total: number };
    }
  | {
      kind: 'unavailable';
      source: 'github-rest';
      observedAt: string;
      repository: string;
      completeness: 'incomplete';
      code: string;
      waitSeconds?: number;
      nextStep: string;
    };

/** Outcome of one draft/ready conversion. `applied`: GitHub's answer to the mutation (not yet the independent observation Control requires);
 * `known-failure`: certainly not applied; `unknown`: may have been applied — read the pull request before any repetition. */
/** `message`: GitHub's own text of the first GraphQL error of a refused conversion (bounded), absent when GitHub gave none. */
export type DraftConversion =
  | { kind: 'applied'; observedAt: string; draft: boolean; headSha: string; revocation: string }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; revocation: string; message?: string };

/** Ticket 25: outcome of ONE reopen of the Work's own pull request. `applied`: GitHub's answer (Control still observes the PR independently);
 * `known-failure`: certainly not reopened; `unknown`: may be open — read it before any repetition. */
export type PullRequestReopen =
  | { kind: 'applied'; observedAt: string; revocation: string }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; revocation: string };

/** Outcome of ONE write of the declared-gate warning label on the Work's own pull request. `applied`: GitHub's answer, or
 * the label was already absent on removal (both directions are idempotent); `known-failure`: certainly not applied; `unknown`: may have
 * been applied, retried on the next readiness evaluation because putting and taking a label are idempotent. */
export type GateLabelWrite =
  | { kind: 'applied'; observedAt: string; present: boolean; revocation: string }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; revocation: string };

/** Whether GitHub offers native stacked pull requests in the repository, or why that was not observed. */
export type StackSupportObservation =
  | { kind: 'supported'; observedAt: string }
  | { kind: 'unsupported'; observedAt: string }
  | { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };

export interface CodeRepository {
  checkAccess(repo: GitHubScope, base: string): Promise<AccessDiagnostic>;
  /** One GET of the stacks API under `repository-read`; its 404 (GitHub Enterprise Server, stacks not offered) is `unsupported`. */
  readStackSupport?(repo: GitHubScope): Promise<StackSupportObservation>;
  /**
   * A Stacked Work's `pullRequest` put on the native stack right above its Base's pull request; `baseOnStack`: the Base joined a stack itself,
   * so a Base on none is refused (`BASE_NOT_IN_STACK`) rather than put at the bottom of a new one.
   */
  joinStack?(repo: GitHubScope, input: { basePullRequest: number; pullRequest: number; baseOnStack?: boolean }): Promise<StackJoin>;
  /** The native stack a joined Stacked Work's pull request is on now (none: a person took it off). */
  readStack?(repo: GitHubScope, pullRequest: number): Promise<StackRead>;
  /** A Stacked Work's own `pullRequest` retargeted to `base`, the branch of the stack's top it joins next (refused: `BASE_NOT_STACK_TOP`). */
  changePullBase?(repo: GitHubScope, input: { pullRequest: number; base: string }): Promise<PullBaseChange>;
  /** A pile of the Factory's pull requests taken off its stack, its bottom one retargeted to the top of another stack it joins next. */
  moveStack?(repo: GitHubScope, input: StackMoveInput): Promise<StackMove>;
  /** What tells GitHub's rebase of a stacked pull request after its Base's merge from a person's push (timeline and two comparisons). */
  readBaseMerge?(repo: GitHubScope, query: BaseMergeQuery): Promise<BaseMergeObservation>;
  /** The two `from...to` comparisons of the merged-content proof (Contents read), without the pull request's timeline events. */
  readPatchProof?(repo: GitHubScope, query: PatchProofQuery): Promise<PatchProofObservation>;
  /** One `from...to` comparison (Contents read): `ahead` or `identical` means `from` is an ancestor of `to`. */
  compareCommits?(repo: GitHubScope, from: string, to: string): Promise<BranchComparison>;
  findPublication(correlation: PublicationCorrelation): Promise<PublicationObservation>;
  /** Q4B `readPullRequest` (ticket 15): current facts of a known own PR and the data its applicable checks need; never decides readiness. */
  readPullRequest(query: PullRequestQuery): Promise<PullRequestObservation>;
  /** Q4B `setDraft(pr, draft, effect)` (ticket 16): one draft/ready conversion of a known own PR, correlated by the effect identity. The
   * decision and its evidence belong to Control; a remote flag never stands in for internal readiness. Never review, approval or merge. */
  setDraft(pr: { repo: GitHubScope; number: number; nodeId: string }, draft: boolean, effect: { effectId: string }): Promise<DraftConversion>;
  /** Put or take the declared-gate warning label on a known own PR, under its own single-use grant. The decision
   * belongs to Control (the declared gates of the verified content); both writes are idempotent. */
  setGateLabel(pr: { repo: GitHubScope; number: number }, label: string, present: boolean): Promise<GateLabelWrite>;
  /** Narrow delivery read (GETs under `delivery-read`) of a KNOWN own pull request: merged_at/merge/closure/head/base facts, and the
   * merge commit with where it came from (a merged pull request no longer sends it, so its issue's last `merged` event does).
   * Distinct from `readPullRequest` (checks/readiness facts, no merged_at); not a delivery decision. */
  readOwnMerge?(pr: PullRequestRef): Promise<OwnPullRequestObservation>;
  /** Ticket 17 (Q4B): delete ONE selected own branch under its own cleanup grant, revalidating ownership/concurrency first. */
  cleanupBranch?(selection: BranchCleanupSelection, effect: CleanupEffect): Promise<BranchCleanupResult>;
  /** v2 ticket 12 (V2-17): the loss marker refs of one Work on `origin`, by a complete read; never a branch, never a decision. */
  readLostMarkers?(selection: LostMarkerSelection): Promise<LostMarkersObservation>;
  /** Visual evidence (ADR 0021): the hidden evidence ref of one Work at one head, by a read under `publication-read`; never a decision. */
  readVisualEvidence?(selection: VisualEvidenceSelection): Promise<VisualEvidenceObservation>;
  /** v2 ticket 12 (V2-02 Remover): delete the loss marker refs of one Work, atomically; never a branch nor a pull request. */
  cleanupLostMarkers?(selection: LostMarkerSelection, effect: CleanupEffect): Promise<LostMarkerCleanupResult>;
  /** Ticket 25 (`factory reopen`): reopen ONE known own pull request closed without merge, correlated by the effect identity. Never merge. */
  reopenPullRequest?(pr: { repo: GitHubScope; number: number; nodeId: string }, effect: { effectId: string }): Promise<PullRequestReopen>;
  /** Ticket 23: human feedback facts (reviews, inline review comments, PR conversation) of a KNOWN own pull request; GET only, never a decision. */
  readFeedback?(query: FeedbackQuery): Promise<FeedbackObservation>;
  /** The `.factory/` directory at the CURRENT tip of `base`, listed with its contents, GET only.
   * With `commit`, the same read at that commit instead of the tip of `base`.
   * Absent = no environment is ever pinned: the Works of a repository whose port cannot read it never start (no fallback to the generic guest). */
  readEnvironmentDeclaration?(input: { repo: GitHubScope; base: string; commit?: string }): Promise<EnvironmentDeclarationRead>;
}
export type { ConversationCommentFact, FeedbackAuthor, FeedbackObservation, FeedbackQuery, ReviewCommentFact, ReviewFact } from './feedback.js';
export type { VisualEvidenceObservation, VisualEvidenceSelection } from './visual-evidence.js';
export type { LostMarker, LostMarkerCleanupResult, LostMarkerSelection, LostMarkersObservation } from './loss-markers.js';
export type {
  PullRequestRef,
  MergeCommitOrigin,
  OwnPullRequestFacts,
  OwnPullRequestObservation,
  BranchCleanupSelection,
  CleanupEffect,
  BranchCleanupResult,
} from './delivery.js';

/** The tips to compare with the own branch's tip: the preserved ones and those of its complete push activity, other than that tip. */
function preservedTips(preserve: readonly string[], activity: BranchActivity, tip: string): string[] {
  return [...new Set([...preserve, ...(activity.state === 'complete' ? activity.entries.flatMap(item => [item.after, item.before]) : [])])].filter(
    item => /^[0-9a-f]{40}$/.test(item) && !/^0{40}$/.test(item) && item !== tip,
  );
}

export function createCodeRepository(options: { github: GitHubAccess }): CodeRepository {
  /** A pull request as read from this repository, with the number it was asked for (when any); a payload of another one is invalid. */
  function ownPull(repo: GitHubScope, raw: unknown, number?: number): Pull {
    const parsed = pullSchema.safeParse(raw);
    if (!parsed.success) throw new InvalidGitHubObservation();
    const pull = parsed.data;
    if (
      (number !== undefined && pull.number !== number) ||
      pull.html_url.toLowerCase() !== `https://github.com/${repo.repository}/pull/${pull.number}`.toLowerCase()
    )
      throw new InvalidGitHubObservation();
    return pull;
  }
  async function associate(
    repo: GitHubScope,
    issueNumber: number,
    branchPulls: Pull[],
    repositoryId: number,
    knownBranches: string[],
  ): Promise<IssuePublication> {
    const timeline = await options.github.read(repo, 'association-read', async session => {
      const parsed = timelineSchema.safeParse(await session.list(`/repos/${repo.repository}/issues/${issueNumber}/timeline`));
      if (!parsed.success) throw new InvalidGitHubObservation();
      return parsed.data;
    });
    if (!timeline.ok)
      return {
        completeness: 'incomplete',
        code: timeline.code,
        ...(timeline.waitSeconds !== undefined ? { waitSeconds: timeline.waitSeconds } : {}),
        nextStep: `Issue timeline unavailable; associated pull requests are unknown. ${timeline.nextStep}`,
      };
    const pulls = [...branchPulls];
    // Each pull request the timeline links, read by number (one of a known branch is already read): the closing keywords are tested on them.
    for (const number of timelinePullNumbers(repo.repository, timeline.value)) {
      if (pulls.some(pull => pull.number === number)) continue;
      const read = await options.github.read(repo, 'repository-read', async session =>
        ownPull(repo, await session.get(`/repos/${repo.repository}/pulls/${number}`), number),
      );
      if (!read.ok)
        return {
          completeness: 'incomplete',
          code: 'ASSOCIATED_PULL_REQUEST_NOT_READ',
          ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
          nextStep: `Pull request #${number} is associated by the timeline but its read failed (${read.code}); association cannot be evaluated. ${read.nextStep}`,
        };
      pulls.push(read.value);
    }
    return associationOf(repo.repository, issueNumber, timeline.value, pulls, repositoryId, knownBranches);
  }
  /** Every pull request of each distinct known branch (`head=owner:branch`, any state), never the repository's history. Without association,
   * `null`: no pull request read, the read only establishes the repository identity, under the grant the branch reads use. */
  function knownBranchPulls(repo: GitHubScope, knownBranches: string[], associating: boolean) {
    return options.github.read(repo, associating ? 'repository-read' : 'publication-read', async session => {
      if (!associating) return null;
      const owner = repo.repository.split('/')[0];
      const unique = new Map<number, Pull>();
      for (const branch of new Set(knownBranches)) {
        const listed = await session.list(`/repos/${repo.repository}/pulls?state=all&head=${encodeURIComponent(`${owner}:${branch}`)}`, { perPage: 30 });
        for (const raw of listed) {
          const pull = ownPull(repo, raw);
          unique.set(pull.number, pull);
        }
      }
      return [...unique.values()];
    });
  }
  /** The association of each issue and, for a branch-only correlation, the pull requests of each known branch; none without association. */
  async function associations(repo: GitHubScope, correlation: PublicationCorrelation, numbers: number[], pulls: Pull[] | null, repositoryId: number) {
    const issues: Record<string, IssuePublication> = {};
    if (!pulls) return { issues };
    for (const issueNumber of numbers) issues[String(issueNumber)] = await associate(repo, issueNumber, pulls, repositoryId, correlation.knownBranches);
    return { issues, ...(numbers.length ? {} : { branchCandidates: branchCandidatesOf(correlation.knownBranches, pulls, repositoryId) }) };
  }
  /** Every branch and tag tip (bounded: more than 10 pages per kind is unknown, never a truncated snapshot). */
  async function refsListing(repo: GitHubScope): Promise<RefsListing> {
    const item = z.object({ ref: z.string().regex(/^refs\/(heads|tags)\//), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }) });
    const read = await options.github.read(repo, 'publication-read', async session => {
      const refs: Record<string, string> = {};
      for (const kind of ['heads', 'tags']) {
        const parsed = z.array(item).safeParse(await session.list(`/repos/${repo.repository}/git/matching-refs/${kind}`, { maxPages: 10 }));
        if (!parsed.success) throw new InvalidGitHubObservation();
        for (const entry of parsed.data) refs[entry.ref] = entry.object.sha;
      }
      return refs;
    });
    return read.ok ? { state: 'complete', refs: read.value } : { state: 'unknown', code: read.code };
  }
  /** Whether `base` requires a pull request for every update with no bypass for THIS App (the reading installation token is the App). A
   * 403 of these reads that GitHub explains by the owner's plan is the protection being unavailable there, never a denied read. */
  async function protection(repo: GitHubScope, base: string): Promise<BaseProtection> {
    if (!/^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/.test(base)) return { state: 'unknown', code: 'INVALID_BRANCH' };
    const read = await options.github.read(repo, 'publication-read', async session => {
      try {
        return await protectionRules(repo, base, session);
      } catch (error) {
        if (planUnavailable(error)) return protectionUnavailableOnPlan;
        throw error;
      }
    });
    return read.ok ? read.value : { state: 'unknown', code: read.code };
  }
  /** The rulesets and classic protection of `base`, read in one session. */
  async function protectionRules(repo: GitHubScope, base: string, session: GitHubSession): Promise<BaseProtection> {
    const path = base.split('/').map(encodeURIComponent).join('/');
    const ids = pullRequestRulesets(await session.list(`/repos/${repo.repository}/rules/branches/${path}`));
    if (!ids) throw new InvalidGitHubObservation();
    const sources: string[] = [];
    for (const id of ids) {
      const ruleset = rulesetSources(id, await session.get(`/repos/${repo.repository}/rulesets/${id}`));
      if (!ruleset) throw new InvalidGitHubObservation();
      sources.push(...ruleset);
    }
    let classic: unknown = null;
    try {
      classic = await session.get(`/repos/${repo.repository}/branches/${path}/protection`);
    } catch (error) {
      if (!(error instanceof Error && error.message === 'GITHUB_NOT_FOUND_OR_HIDDEN')) throw error;
    }
    const classicSource = classicSources(classic);
    if (!classicSource) throw new InvalidGitHubObservation();
    return baseProtectionOf([...sources, ...classicSource]);
  }
  /** Ticket 21: `from...to` comparison (Contents read). Commits are reported oldest first, at most 50; files at most 100. */
  async function compare(repo: GitHubScope, from: string, to: string): Promise<BranchComparison> {
    const read = await options.github.read(repo, 'publication-read', async session => {
      const comparison = comparisonOf(from, to, await session.get(`/repos/${repo.repository}/compare/${from}...${to}`));
      if (!comparison) throw new InvalidGitHubObservation();
      return comparison;
    });
    return read.ok ? read.value : { state: 'unknown', code: read.code };
  }
  /**
   * The push activity of the FIRST known branch (`preserve` or `activity`) and, with `preserve`, the comparison of each preserved tip and
   * every tip that activity reports with the branch's present tip.
   */
  async function firstBranchActivity(
    repo: GitHubScope,
    correlation: PublicationCorrelation,
    first: BranchRef | undefined,
  ): Promise<{ activity?: BranchActivity; ancestry?: Record<string, BranchComparison> }> {
    const branch = correlation.knownBranches[0];
    if ((!correlation.preserve && !correlation.activity) || branch === undefined) return {};
    const activity = await activityOf(repo, `refs/heads/${branch}`);
    if (!correlation.preserve || first?.state !== 'present') return { activity };
    const ancestry: Record<string, BranchComparison> = {};
    // Bounded: at most 16 comparisons; a tip beyond the bound is absent (unknown to Control, never assumed preserved).
    for (const tip of preservedTips(correlation.preserve, activity, first.sha).slice(0, 16)) ancestry[tip] = await compare(repo, tip, first.sha);
    return { activity, ancestry };
  }
  /** The push activity of one ref (`refs/heads/x`): its newest page only, 100 entries; a full page = truncated (a busy trunk has more). */
  async function activityOf(repo: GitHubScope, ref: string): Promise<BranchActivity> {
    const entry = z.object({
      before: z.string().regex(/^[0-9a-f]{40}$/),
      after: z.string().regex(/^[0-9a-f]{40}$/),
      activity_type: z.string().max(64),
      timestamp: z.string().max(64),
      actor: z
        .object({ login: z.string().max(100), id: z.number().int().positive().safe() })
        .nullable()
        .optional(),
    });
    const read = await options.github.read(repo, 'publication-read', async session => {
      const parsed = z.array(entry).safeParse(await session.get(`/repos/${repo.repository}/activity?ref=${encodeURIComponent(ref)}&per_page=100&page=1`));
      if (!parsed.success) throw new InvalidGitHubObservation();
      return parsed.data;
    });
    if (!read.ok) return { state: 'unknown', code: read.code };
    return {
      state: 'complete',
      truncated: read.value.length >= 100,
      entries: read.value.slice(0, 100).map(item => ({
        before: item.before,
        after: item.after,
        type: item.activity_type,
        actor: item.actor ? { login: item.actor.login, id: item.actor.id } : null,
        at: item.timestamp,
      })),
    };
  }
  /**
   * The push activity of each ref changed since `correlation.refsSince`, other than the known branches and the refs Control explains, in name
   * order and up to {@link refActivityBound} refs; nothing without a snapshot or a complete listing. Past that limit the read stops and says
   * how far it went, so a ref it never reached is never read as a change nobody explains.
   */
  async function changedActivity(
    repo: GitHubScope,
    correlation: PublicationCorrelation,
    refs: RefsListing | undefined,
  ): Promise<{ refActivity?: Record<string, BranchActivity>; refActivityIncomplete?: { read: number; total: number } }> {
    const since = correlation.refsSince;
    if (refs?.state !== 'complete' || !since) return {};
    const now = refs.refs;
    const known = new Set(correlation.knownBranches.map(branch => `refs/heads/${branch}`));
    // A ref is explained at the tip this listing shows, as Control's records explain it (an adopted merge, another Work's publication).
    const explained: readonly ExplainedRef[] = correlation.refsExplained ?? [];
    const explainedAtTip = (ref: string) => explainsRef(explained, ref, now[ref] ?? null);
    const changed = [...new Set([...Object.keys(since), ...Object.keys(now)])]
      .filter(ref => since[ref] !== now[ref] && !known.has(ref) && !explainedAtTip(ref))
      .sort();
    const read = changed.slice(0, refActivityBound);
    const activity: Record<string, BranchActivity> = {};
    for (const ref of read) activity[ref] = await activityOf(repo, ref);
    return { refActivity: activity, ...(read.length < changed.length ? { refActivityIncomplete: { read: read.length, total: changed.length } } : {}) };
  }
  /** Remote tip of one own branch: a complete matching-refs listing filtered to the exact ref (absence only from a complete listing). */
  async function branchRef(repo: GitHubScope, branch: string, repositoryId: number): Promise<BranchRef> {
    if (!branchNamePattern.test(branch)) return { state: 'unknown', code: 'INVALID_BRANCH', nextStep: 'Branch name rejected locally; nothing was read.' };
    const read = await options.github.read(repo, 'publication-read', async session => {
      if (session.repositoryId !== repositoryId) throw new InvalidGitHubObservation();
      const parsed = z
        .array(z.object({ ref: z.string(), object: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/), type: z.string() }) }))
        .safeParse(await session.list(`/repos/${repo.repository}/git/matching-refs/heads/${branch.split('/').map(encodeURIComponent).join('/')}`));
      if (!parsed.success) throw new InvalidGitHubObservation();
      const exact = parsed.data.filter(item => item.ref === `refs/heads/${branch}`);
      if (exact.length > 1 || (exact[0] && exact[0].object.type !== 'commit')) throw new InvalidGitHubObservation();
      return exact[0]?.object.sha ?? null;
    });
    if (!read.ok) return { state: 'unknown', code: read.code, nextStep: `Remote branch unknown (absence not concluded). ${read.nextStep}` };
    return read.value === null ? { state: 'absent' } : { state: 'present', sha: read.value };
  }
  return {
    readPullRequest: createPullRequestReader(options),
    async setDraft(pr, draft, effect) {
      const written = await options.github.setDraft(pr.repo, { number: pr.number, nodeId: pr.nodeId }, draft, effect.effectId);
      if (written.ok) {
        const value = written.value as { draft: boolean; headSha: string };
        return { kind: 'applied', observedAt: written.observedAt, draft: value.draft, headSha: value.headSha, revocation: written.revocation };
      }
      return {
        kind: written.outcome,
        observedAt: written.observedAt,
        code: written.code,
        ...(written.waitSeconds !== undefined ? { waitSeconds: written.waitSeconds } : {}),
        nextStep: written.nextStep,
        revocation: written.revocation,
        ...(written.message !== undefined ? { message: written.message } : {}),
      };
    },
    async setGateLabel(pr, label, present) {
      const written = await options.github.setGateLabel(pr.repo, { number: pr.number }, label, present);
      if (written.ok) return { kind: 'applied', observedAt: written.observedAt, present, revocation: written.revocation };
      return {
        kind: written.outcome,
        observedAt: written.observedAt,
        code: written.code,
        ...(written.waitSeconds !== undefined ? { waitSeconds: written.waitSeconds } : {}),
        nextStep: written.nextStep,
        revocation: written.revocation,
      };
    },
    async reopenPullRequest(pr, effect) {
      const written = await options.github.reopen(pr.repo, { number: pr.number, nodeId: pr.nodeId }, effect.effectId);
      if (written.ok) return { kind: 'applied', observedAt: written.observedAt, revocation: written.revocation };
      return {
        kind: written.outcome,
        observedAt: written.observedAt,
        code: written.code,
        ...(written.waitSeconds !== undefined ? { waitSeconds: written.waitSeconds } : {}),
        nextStep: written.nextStep,
        revocation: written.revocation,
      };
    },
    ...deliveryOperations(options),
    ...lossMarkerOperations(options),
    ...visualEvidenceOperations(options),
    ...feedbackOperations(options),
    ...environmentOperations(options),
    ...stackOperations(options),
    compareCommits: compare,
    checkAccess(repo, base) {
      return options.github.diagnose(repo, 'repository', async session => {
        if (!base || /[\x00-\x20\x7f]/.test(base)) throw new InvalidGitHubObservation();
        const branch = await session.get(`/repos/${repo.repository}/branches/${encodeURIComponent(base)}`);
        if (!z.object({ name: z.literal(base), commit: z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) }) }).safeParse(branch).success)
          throw new InvalidGitHubObservation();
      });
    },
    async readStackSupport(repo) {
      const read = await options.github.read(repo, 'repository-read', async session => {
        try {
          if (!Array.isArray(await session.get(`/repos/${repo.repository}/stacks?per_page=1`))) throw new InvalidGitHubObservation();
          return 'supported' as const;
        } catch (error) {
          if (error instanceof Error && error.message === 'GITHUB_NOT_FOUND_OR_HIDDEN') return 'unsupported' as const;
          throw error;
        }
      });
      if (read.ok) return { kind: read.value, observedAt: read.observedAt };
      return {
        kind: 'unavailable',
        observedAt: read.observedAt,
        code: read.code,
        ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
        nextStep: read.nextStep,
      };
    },
    async findPublication(correlation) {
      const { repo } = correlation;
      const numbers = [...new Set(correlation.issueNumbers)];
      // A branch-only correlation (no issue number: a Jira Work's refs) reads the known branches' pull requests, never a timeline.
      if (!validCorrelation(numbers, correlation.knownBranches)) throw new Error('INVALID_PUBLICATION_CORRELATION');
      const pulls = await knownBranchPulls(repo, correlation.knownBranches, correlation.association !== false);
      if (!pulls.ok)
        return {
          kind: 'unavailable',
          source: 'github-rest',
          observedAt: pulls.observedAt,
          repository: repo.repository,
          completeness: 'incomplete',
          code: pulls.code,
          ...(pulls.waitSeconds !== undefined ? { waitSeconds: pulls.waitSeconds } : {}),
          nextStep: pulls.nextStep,
        };
      const associated = await associations(repo, correlation, numbers, pulls.value, pulls.repositoryId);
      const branches: Record<string, BranchRef> = {};
      for (const branch of [...new Set(correlation.knownBranches)]) branches[branch] = await branchRef(repo, branch, pulls.repositoryId);
      const refs = correlation.refs ? await refsListing(repo) : undefined;
      const first = correlation.knownBranches[0] !== undefined ? branches[correlation.knownBranches[0]] : undefined;
      const compared = comparedTips(correlation.compareFrom, first);
      const comparison = compared ? await compare(repo, compared.from, compared.to) : undefined;
      const { activity, ancestry } = await firstBranchActivity(repo, correlation, first);
      const baseProtection = correlation.base !== undefined ? await protection(repo, correlation.base) : undefined;
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: pulls.observedAt,
        repository: repo.repository,
        repositoryId: pulls.repositoryId,
        ...associated,
        branches,
        ...(refs ? { refs } : {}),
        ...(baseProtection ? { baseProtection } : {}),
        ...(comparison ? { comparison } : {}),
        ...(activity ? { activity } : {}),
        ...(ancestry ? { ancestry } : {}),
        ...(await changedActivity(repo, correlation, refs)),
        limitations: [
          ...(correlation.knownBranches.length
            ? ['Own branch tips are read from the remote refs (Contents read) separately from the pull request reads.']
            : []),
          'Association = native issue-timeline cross-references and Development links (connected/disconnected) for pull requests of this repository, known own branches, and GitHub closing keywords in the title/body of a pull request of this repository that the timeline links or that belongs to a known own branch.',
          'Pull requests in other repositories that reference the Ticket are not treated as associated (they cannot be own publications of this repository).',
          'A Development link whose pull request is not identified in the timeline makes the Ticket incomplete, never clear.',
          'Timeline, pull request and ref reads are separate reads, not an atomic remote snapshot.',
        ],
      };
    },
  };
}

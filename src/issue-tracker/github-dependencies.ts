import { z } from 'zod';
import type { DependencyProblem, DependencySummary } from './tracker-types.js';

// The pure reading of GitHub's native dependency payloads: blocked_by entries, the dependency summary, the identity of a read
// node and the preflight sample. No request: the adapter reads and passes the payloads.

export const edgeSchema = z.object({
  id: z.number().int().positive().safe(),
  node_id: z.string().min(1).max(256),
  number: z.number().int().positive().safe(),
  html_url: z.string().url(),
  repository_url: z.string().url(),
  state: z.enum(['open', 'closed']),
  state_reason: z.string().max(64).nullable().optional(),
  pull_request: z.unknown().optional(),
});
export type Edge = z.infer<typeof edgeSchema>;
const summarySchema = z.object({ blocked_by: z.number().int().nonnegative().safe(), total_blocked_by: z.number().int().nonnegative().safe() });
const repositoryName = /^https:\/\/api\.github\.com\/repos\/([a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+)$/;

/** Canonical repository of an issue payload; html_url must name the same repository and number (no pull request, no foreign URL). */
export function edgeRepository(edge: Edge): string | undefined {
  const repository = repositoryName.exec(edge.repository_url)?.[1];
  if (
    !repository ||
    repository.split('/').some(part => part === '.' || part === '..') ||
    edge.pull_request !== undefined ||
    edge.html_url.toLowerCase() !== `https://github.com/${repository}/issues/${edge.number}`.toLowerCase()
  )
    return undefined;
  return repository;
}

type IssueIdentity = { id: number; number: number };
export type BlockedBy = { edges: (Edge & { repository: string })[]; invalid: number; repeated: number; problems: DependencyProblem[] };

/** The edges of one complete blocked_by listing of `issue`; invalid and repeated entries are counted and reported, never edges. */
export function blockedByEdges(repository: string, issue: IssueIdentity, listing: readonly unknown[]): BlockedBy {
  const edges: BlockedBy['edges'] = [];
  const problems: DependencyProblem[] = [];
  let invalid = 0,
    repeated = 0;
  for (const entry of listing) {
    const parsed = edgeSchema.safeParse(entry);
    const canonical = parsed.success ? edgeRepository(parsed.data) : undefined;
    if (!parsed.success || !canonical || parsed.data.id === issue.id) {
      invalid++;
      continue;
    }
    if (edges.some(edge => edge.id === parsed.data.id)) {
      repeated++;
      continue;
    }
    edges.push({ ...parsed.data, repository: canonical });
  }
  if (invalid)
    problems.push({
      code: 'INVALID_DEPENDENCY_RELATION',
      issueId: issue.id,
      repository,
      nextStep: `${repository}#${issue.number} lists ${invalid} invalid native blocked_by entr${invalid === 1 ? 'y' : 'ies'} (pull request, self, foreign URL or unexpected payload); operator must inspect the relations.`,
    });
  if (repeated)
    problems.push({
      code: 'DEPENDENCY_LISTING_UNSTABLE',
      issueId: issue.id,
      repository,
      nextStep: `${repository}#${issue.number} returned the same blocker on several pages (concurrent change?); the listing may have skipped entries. Re-evaluated on the next poll.`,
    });
  return { edges, invalid, repeated, problems };
}

/** GitHub's own count (issue_dependencies_summary) against the `listed` blocked_by entries; any disagreement makes the graph incomplete. */
export function dependencyCountProblem(
  repository: string,
  issue: IssueIdentity,
  rawSummary: unknown,
  listed: number,
  read: Pick<BlockedBy, 'edges' | 'invalid' | 'repeated'>,
): DependencyProblem | undefined {
  const parsed = summarySchema.safeParse(rawSummary);
  // Without GitHub's own count, an edge hidden from this installation is indistinguishable from no edge: never complete.
  if (!parsed.success)
    return {
      code: 'DEPENDENCY_SUMMARY_UNAVAILABLE',
      issueId: issue.id,
      repository,
      nextStep:
        `${repository}#${issue.number}: issue_dependencies_summary is absent or unparseable, so blockers GitHub omits for this installation ` +
        'cannot be detected. Nothing is released; the operator must verify the relations on GitHub (or the REST version/compatibility).',
    };
  const summary = parsed.data;
  if (summary.total_blocked_by === listed && (read.invalid || read.repeated || summary.blocked_by === read.edges.filter(edge => edge.state === 'open').length))
    return undefined;
  return {
    code: 'DEPENDENCY_COUNT_MISMATCH',
    issueId: issue.id,
    repository,
    nextStep:
      `${repository}#${issue.number}: listed ${listed} native blocker(s) but GitHub reports ${summary.total_blocked_by} (open ${summary.blocked_by}); ` +
      'relations this installation cannot see, or a concurrent change, make the graph incomplete. Grant read access to the blocker repository or inspect it on GitHub.',
  };
}

/** What a listed issue's issue_dependencies_summary says of its blockers, for the Control to notice a change without reading them. */
export function listedDependencySummary(rawSummary: unknown): DependencySummary {
  if (rawSummary === undefined || rawSummary === null) return { kind: 'absent' };
  const parsed = summarySchema.safeParse(rawSummary);
  if (!parsed.success) return { kind: 'unreadable' };
  // shortcut: only the counts are compared, so one open Dependency swapped for another within a single polling interval goes unnoticed;
  // upgrade to the blockers' identities when the listing can carry them at no extra request.
  return { kind: 'read', value: `${parsed.data.blocked_by}/${parsed.data.total_blocked_by}` };
}

/**
 * A node read under another identity than the one that led to it: the root must still be the Ticket (repository and number), a
 * blocker the issue its relation named. Transfer or renumbering is reported, never followed.
 */
export function nodeIdentityProblem(
  item: { repository: string; number: number; issueId: number; nodeId: string; edge: unknown },
  issue: { id: number; node_id: string; number: number },
  repositoryId: number,
  ticket: { repositoryId: number; number: number },
): DependencyProblem | undefined {
  const rootMismatch = !item.edge && (repositoryId !== ticket.repositoryId || issue.number !== ticket.number);
  if (issue.id === item.issueId && issue.node_id === item.nodeId && !rootMismatch) return undefined;
  return {
    code: item.edge ? 'INVALID_DEPENDENCY_RELATION' : 'DEPENDENCY_ROOT_MISMATCH',
    issueId: item.issueId,
    repository: item.repository,
    nextStep: `${item.repository}#${item.number} no longer carries the related qualified identity (transfer/renumbering?); operator must inspect it on GitHub.`,
  };
}

const samplePage = z.array(
  z.object({ id: z.number().int().positive(), number: z.number().int().positive(), pull_request: z.unknown().optional() }).passthrough(),
);

/** The issue a dependency-only preflight probes: the first entry of one sample page that is not a pull request. */
export function dependencySample(
  repository: string,
  page: unknown,
): { number: number } | { invalid: true } | { code: 'DEPENDENCY_ACCESS_UNVERIFIED'; nextStep: string } {
  const issues = samplePage.safeParse(page);
  if (!issues.success) return { invalid: true };
  const sample = issues.data.find(item => item.pull_request === undefined);
  if (sample) return { number: sample.number };
  return {
    code: 'DEPENDENCY_ACCESS_UNVERIFIED',
    nextStep:
      `${repository}: the sample page has no issue (only pull requests or none), ` +
      'so native dependency reads were not verified; no issue or relation is created to test it. Blockers there are still read and checked in operation.',
  };
}

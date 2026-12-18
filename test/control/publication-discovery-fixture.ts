// The facts of one Work's publication discovery as the flow doubles present them, shared by the rule-level files that prove the same
// decideDiscovery ref-change behaviour: the expected Work and its own pull request, and the observation the discovery reads. Pure data.
import { publicationMarker, type CandidateFacts, type PushActivity } from '../../src/control/rules/publication.js';

export const app = { login: 'factory-app[bot]', id: 41898282 };
const protectedBase = { state: 'pull-request-required' as const, sources: ['ruleset:1'] };
export const main = { 'refs/heads/main': 'b'.repeat(40) };
/** One Work of a scenario: its id, Ticket, own branch, verified head and the number of its own pull request. */
export type Side = { workId: string; ticket: number; branch: string; head: string; pull: number };
export const expectOf = (side: Side) => ({
  workId: side.workId,
  ticketNumber: side.ticket,
  branch: side.branch,
  base: 'main',
  repositoryId: 3,
  head: side.head,
  app,
});
/** The Work's own pull request: the Factory App's, on its own branch, at its verified head, with a conformant body. */
export const own = (side: Side): CandidateFacts => ({
  pullRequestId: 9000 + side.pull,
  nodeId: `PR_${side.pull}`,
  number: side.pull,
  url: `https://github.com/acme/project/pull/${side.pull}`,
  state: 'open',
  merged: false,
  draft: true,
  headRef: side.branch,
  headSha: side.head,
  baseRef: 'main',
  headRepositoryId: 3,
  author: { id: app.id, login: app.login, type: 'Bot' },
  body: [publicationMarker(side.workId, side.head), '## Summary', `Closes #${side.ticket}`, '## Validation', 'Gate passed.', '## Risk', 'Low.'].join('\n'),
  association: ['closing-reference', 'known-branch'],
});
/** A complete observed read of that Work: its own PR, its own branch at the verified head, these refs and this base protection. */
export const observed = (
  side: Side,
  refs: Record<string, string>,
  refActivity?: Record<string, PushActivity>,
  refActivityIncomplete?: { read: number; total: number },
) => ({
  kind: 'observed' as const,
  repositoryId: 3,
  candidates: [own(side)],
  branch: { state: 'present' as const, sha: side.head },
  refs: { state: 'complete' as const, refs },
  baseProtection: protectedBase,
  ...(refActivity ? { refActivity } : {}),
  ...(refActivityIncomplete ? { refActivityIncomplete } : {}),
});

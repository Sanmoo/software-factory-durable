// Pure reading of GitHub's native dependency payloads: blocked_by entries, the dependency summary, a node's identity and the
// preflight sample (no request).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedByEdges, dependencyCountProblem, dependencySample, nodeIdentityProblem } from '../../src/issue-tracker/github-dependencies.js';

const self = { id: 7001, number: 1 };
const edge = (id: number, number: number, overrides: Record<string, unknown> = {}) => ({
  id,
  node_id: `I_${id}`,
  number,
  state: 'open',
  html_url: `https://github.com/acme/project/issues/${number}`,
  repository_url: 'https://api.github.com/repos/acme/project',
  ...overrides,
});
const codes = (problems: { code: string }[]) => problems.map(problem => problem.code);

test('valid blocked_by entries become edges with their canonical repository; another repository is a valid edge', () => {
  const read = blockedByEdges('acme/project', self, [
    edge(7002, 2),
    edge(8002, 2, { html_url: 'https://github.com/acme/deps/issues/2', repository_url: 'https://api.github.com/repos/acme/deps', state: 'closed' }),
  ]);
  assert.deepEqual(
    read.edges.map(item => [item.id, item.repository, item.state]),
    [
      [7002, 'acme/project', 'open'],
      [8002, 'acme/deps', 'closed'],
    ],
  );
  assert.deepEqual([read.invalid, read.repeated, read.problems], [0, 0, []]);
});

test('a pull request, a foreign URL, the issue itself and an unexpected payload are invalid relations, never edges', () => {
  const read = blockedByEdges('acme/project', self, [
    edge(7010, 10, { html_url: 'https://github.com/acme/project/pull/10', pull_request: {} }),
    edge(7011, 11, { html_url: 'https://github.com/acme/other/issues/11' }),
    edge(7001, 1),
    { unexpected: true },
    edge(7012, 12, { repository_url: 'https://api.github.com/repos/acme/..' }),
  ]);
  assert.deepEqual([read.edges, read.invalid], [[], 5]);
  assert.deepEqual(codes(read.problems), ['INVALID_DEPENDENCY_RELATION']);
  assert.equal(read.problems[0]!.issueId, 7001);
  assert.match(read.problems[0]!.nextStep, /acme\/project#1 lists 5 invalid native blocked_by entries/);
  assert.match(blockedByEdges('acme/project', self, [{}]).problems[0]!.nextStep, /lists 1 invalid native blocked_by entry \(/);
});

test('a blocker repeated across pages is listed once and reported as an unstable listing', () => {
  const read = blockedByEdges('acme/project', self, [edge(7002, 2), edge(7002, 2)]);
  assert.deepEqual([read.edges.map(item => item.id), read.repeated], [[7002], 1]);
  assert.deepEqual(codes(read.problems), ['DEPENDENCY_LISTING_UNSTABLE']);
  assert.match(read.problems[0]!.nextStep, /same blocker on several pages/);
});

test('the summary must account for every listed blocker: total and open counts', () => {
  const closed = blockedByEdges('acme/project', self, [edge(7002, 2, { state: 'closed', state_reason: 'completed' })]);
  // Real 2026-03-10 shape: blocked_by counts open blockers, total_blocked_by all of them, closed included.
  const realShape = { blocked_by: 0, blocking: 0, total_blocked_by: 1, total_blocking: 0 };
  assert.equal(dependencyCountProblem('acme/project', self, realShape, 1, closed), undefined);

  const hidden = dependencyCountProblem('acme/project', self, { blocked_by: 0, total_blocked_by: 2 }, 1, closed);
  assert.equal(hidden?.code, 'DEPENDENCY_COUNT_MISMATCH');
  assert.equal(hidden?.issueId, 7001);
  assert.match(hidden!.nextStep, /listed 1 native blocker\(s\) but GitHub reports 2 \(open 0\)/);

  // Observed eventual consistency: right after an edge is created the summary may still count 0, so the round fails closed.
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 0, total_blocked_by: 0 }, 1, closed)?.code, 'DEPENDENCY_COUNT_MISMATCH');

  const open = blockedByEdges('acme/project', self, [edge(7002, 2)]);
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 0, total_blocked_by: 1 }, 1, open)?.code, 'DEPENDENCY_COUNT_MISMATCH');
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 1, total_blocked_by: 1 }, 1, open), undefined);
});

test('the open count is not compared when the listing had invalid or repeated entries; the total still is', () => {
  const invalid = blockedByEdges('acme/project', self, [edge(7002, 2), {}]);
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 0, total_blocked_by: 2 }, 2, invalid), undefined);
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 1, total_blocked_by: 3 }, 2, invalid)?.code, 'DEPENDENCY_COUNT_MISMATCH');
  const repeated = blockedByEdges('acme/project', self, [edge(7002, 2), edge(7002, 2)]);
  assert.equal(dependencyCountProblem('acme/project', self, { blocked_by: 5, total_blocked_by: 2 }, 2, repeated), undefined);
});

test('a missing or unparseable summary makes omissions undetectable, so it is a problem of its own', () => {
  const read = blockedByEdges('acme/project', self, [edge(7002, 2)]);
  for (const summary of [undefined, null, { blocked_by: 'one', total_blocked_by: 1 }, { blocked_by: 1 }, { blocked_by: -1, total_blocked_by: 1 }]) {
    const problem = dependencyCountProblem('acme/project', self, summary, 1, read);
    assert.equal(problem?.code, 'DEPENDENCY_SUMMARY_UNAVAILABLE', JSON.stringify(summary));
    assert.match(problem!.nextStep, /cannot be detected.*operator/i);
  }
});

test('a node read under another identity is reported: drift of the root, an invalid relation for a blocker', () => {
  const root = { repository: 'acme/project', number: 1, issueId: 7001, nodeId: 'I_node1', edge: null };
  const ticket = { repositoryId: 3, number: 1 };
  const read = { id: 7001, node_id: 'I_node1', number: 1 };
  assert.equal(nodeIdentityProblem(root, read, 3, ticket), undefined);
  for (const [issue, repositoryId] of [
    [{ ...read, id: 7999 }, 3],
    [{ ...read, node_id: 'I_other' }, 3],
    [{ ...read, number: 2 }, 3],
    [read, 4],
  ] as const) {
    const problem = nodeIdentityProblem(root, issue, repositoryId, ticket);
    assert.deepEqual(
      [problem?.code, problem?.issueId, problem?.repository],
      ['DEPENDENCY_ROOT_MISMATCH', 7001, 'acme/project'],
      JSON.stringify([issue, repositoryId]),
    );
    assert.match(problem!.nextStep, /acme\/project#1 no longer carries the related qualified identity/);
  }
  const blocker = { repository: 'acme/deps', number: 2, issueId: 8002, nodeId: 'I_8002', edge: {} };
  assert.equal(nodeIdentityProblem(blocker, { id: 8002, node_id: 'I_8002', number: 9 }, 4, ticket), undefined, 'only the root is held to the Ticket');
  assert.equal(nodeIdentityProblem(blocker, { id: 8003, node_id: 'I_8002', number: 2 }, 4, ticket)?.code, 'INVALID_DEPENDENCY_RELATION');
});

test('the preflight samples the first issue of the page, skipping pull requests; no issue leaves access unverified', () => {
  assert.deepEqual(
    dependencySample('acme/deps', [
      { id: 8001, number: 1, pull_request: {} },
      { id: 8002, number: 2, title: 'kept' },
      { id: 8003, number: 3 },
    ]),
    { number: 2 },
  );
  for (const page of [[], [{ id: 8003, number: 3, pull_request: {} }]]) {
    const unverified = dependencySample('acme/deps', page);
    assert.ok('code' in unverified && unverified.code === 'DEPENDENCY_ACCESS_UNVERIFIED', JSON.stringify(page));
    assert.match(unverified.nextStep, /acme\/deps: .*no issue.*not verified; no issue or relation is created/i);
  }
  for (const page of [{}, [{ id: 0, number: 1 }], [{ id: 1 }], null])
    assert.deepEqual(dependencySample('acme/deps', page), { invalid: true }, JSON.stringify(page));
});

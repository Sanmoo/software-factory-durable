// Pure mapping of GitHub's reachable blocked_by graph to the neutral observation of a Ticket's direct Dependencies (no request).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { githubDependencyObservation } from '../../src/issue-tracker/github-dependency-observation.js';
import type { DependencyGraphObservation, DependencyNode, DependencyPrincipal, DependencyProblem } from '../../src/issue-tracker/tracker-types.js';

const node = (issueId: number, overrides: Partial<DependencyNode> = {}): DependencyNode => ({
  issueId,
  nodeId: `I_${issueId}`,
  repository: 'acme/project',
  repositoryId: 3,
  number: issueId - 7000,
  url: `https://github.com/acme/project/issues/${issueId - 7000}`,
  state: 'open',
  stateReason: null,
  access: 'read',
  repositoryRole: 'executable',
  blockedBy: [],
  ...overrides,
});
const closed = (issueId: number, stateReason: string | null = 'completed', overrides: Partial<DependencyNode> = {}) =>
  node(issueId, { state: 'closed', stateReason, ...overrides });
const graph = (nodes: DependencyNode[], problems: DependencyProblem[] = [], principals: DependencyPrincipal[] = []): DependencyGraphObservation => ({
  kind: 'observed',
  source: 'github-rest',
  observedAt: '2026-12-05T00:00:00.000Z',
  root: { tracker: 'github', repository: 'acme/project', repositoryId: 3, issueId: 7001, nodeId: 'I_7001', number: 1, url: 'u' },
  completeness: problems.length ? 'incomplete' : 'complete',
  principals,
  nodes,
  problems,
  limitations: ['synthetic'],
});
const observe = (nodes: DependencyNode[], problems: DependencyProblem[] = []) => githubDependencyObservation(graph(nodes, problems));
const codes = (observation: ReturnType<typeof observe>) => observation.problems.map(problem => [problem.code, problem.cause]);

test('only closed as completed is Done; open, reopened, not planned, duplicate and unknown reasons are not', () => {
  for (const [blocker, done] of [
    [closed(7002), true],
    [node(7002), false],
    [node(7002, { stateReason: 'reopened' }), false],
    [closed(7002, 'not_planned'), false],
    [closed(7002, 'duplicate'), false],
    [closed(7002, null), false],
    [closed(7002, 'something_new'), false],
  ] as const)
    assert.deepEqual(observe([node(7001, { blockedBy: [7002] }), blocker]).dependencies, [
      { ticket: 'github:repository:3:issue:7002', url: 'https://github.com/acme/project/issues/2', label: '#2', done },
    ]);
});

const read = { purpose: 'dependency-read', permissions: { metadata: 'read', issues: 'read' } } as const;
test('the observation carries only the direct Dependencies, keyed by the index key of their repository, with the read evidence', () => {
  const observation = githubDependencyObservation(
    graph(
      [
        node(7001, { blockedBy: [7002, 8005] }),
        closed(7002, 'completed', { blockedBy: [7003] }),
        node(7003),
        closed(8005, 'completed', {
          repository: 'acme/deps',
          repositoryId: 4,
          number: 5,
          url: 'https://github.com/acme/deps/issues/5',
          repositoryRole: 'dependency-only',
        }),
      ],
      [],
      [
        { installationId: 2, repository: 'acme/project', repositoryId: 3, role: 'executable', ...read },
        { installationId: 2, repository: 'acme/deps', repositoryId: null, role: 'dependency-only', ...read },
      ],
    ),
  );
  assert.deepEqual(observation, {
    source: 'github-rest',
    observedAt: '2026-12-05T00:00:00.000Z',
    completeness: 'complete',
    dependencies: [
      { ticket: 'github:repository:3:issue:7002', url: 'https://github.com/acme/project/issues/2', label: '#2', done: true },
      { ticket: 'github:repository:4:issue:8005', url: 'https://github.com/acme/deps/issues/5', label: '#5', done: true },
    ],
    problems: [],
    access: [
      {
        label: 'acme/project',
        description: 'GitHub App installation 2, executable repository (id 3); token-free dependency-read grant: metadata read, issues read.',
      },
      {
        label: 'acme/deps',
        description: 'GitHub App installation 2, dependency-only repository (id not read); token-free dependency-read grant: metadata read, issues read.',
      },
    ],
    limitations: ['synthetic'],
  });
});

test('every read problem of the graph is a read problem of the observation, which is then incomplete', () => {
  const hidden = observe(
    [
      node(7001, { blockedBy: [7002] }),
      closed(7002, 'completed', { blockedBy: [8001] }),
      closed(8001, 'completed', { repository: 'other/lib', repositoryId: null, access: 'edge-only', repositoryRole: 'not-configured', blockedBy: null }),
    ],
    [{ code: 'DEPENDENCY_REPOSITORY_NOT_CONFIGURED', issueId: 8001, repository: 'other/lib', nextStep: 'configure' }],
  );
  assert.deepEqual(
    [hidden.completeness, hidden.problems],
    ['incomplete', [{ code: 'DEPENDENCY_REPOSITORY_NOT_CONFIGURED', cause: 'read', nextStep: 'configure' }]],
  );
  const limited = observe(
    [node(7001, { blockedBy: [7002] }), closed(7002)],
    [{ code: 'DEPENDENCY_READ_UNAVAILABLE', observedCode: 'GITHUB_RATE_LIMITED', waitSeconds: 30, nextStep: 'wait' }],
  );
  assert.deepEqual(limited.problems, [
    { code: 'DEPENDENCY_READ_UNAVAILABLE', cause: 'read', observedCode: 'GITHUB_RATE_LIMITED', waitSeconds: 30, nextStep: 'wait' },
  ]);
  // A direct Dependency whose repository identity was not read has no index key: it is never a Factory Ticket.
  const unconfigured = observe(
    [node(7001, { blockedBy: [8001] }), node(8001, { repositoryId: null, access: 'edge-only', repositoryRole: 'not-configured', blockedBy: null })],
    [{ code: 'DEPENDENCY_REPOSITORY_NOT_CONFIGURED', nextStep: 'configure' }],
  );
  assert.equal(unconfigured.dependencies[0]!.ticket, null);
});

test('a Done Dependency whose repository identity was not read is of unknown status, never an external Done that releases', () => {
  // Without its index key it could be a Factory Ticket whose cycle is still open: nothing is concluded, even with no graph problem.
  const unidentified = closed(8001, 'completed', { repositoryId: null, access: 'edge-only', blockedBy: null });
  for (const problems of [[], [{ code: 'DEPENDENCY_READ_UNAVAILABLE', issueId: 8001, nextStep: 'retry' }]])
    assert.deepEqual(observe([node(7001, { blockedBy: [8001] }), unidentified], problems).dependencies, [
      { ticket: null, url: 'https://github.com/acme/project/issues/1001', label: '#1001', done: null },
    ]);
});

test('an unread root or an unread edge target is an incomplete read, never ignored', () => {
  const rootUnread = { code: 'DEPENDENCY_ROOT_UNREAD', cause: 'read', nextStep: 'The Ticket native blockers were not read; nothing is concluded.' };
  for (const root of [node(7001, { access: 'edge-only' }), node(7001, { blockedBy: null })]) {
    const observation = observe([root]);
    assert.deepEqual([observation.completeness, observation.problems, observation.dependencies], ['incomplete', [rootUnread], []]);
  }
  assert.deepEqual(observe([]).problems, [rootUnread]);
  const failed = { code: 'DEPENDENCY_READ_UNAVAILABLE', nextStep: 'x' };
  assert.deepEqual(observe([], [failed]).problems, [{ ...failed, cause: 'read' }], 'a reported problem already explains the unread root');
  const dangling = observe([node(7001, { blockedBy: [7009] })]);
  assert.deepEqual(
    [dangling.completeness, dangling.problems, dangling.dependencies],
    [
      'incomplete',
      [{ code: 'DEPENDENCY_TARGET_UNREAD', cause: 'read', nextStep: 'A native blocker edge points to an issue that was not read; the graph is incomplete.' }],
      [],
    ],
  );
  // Transitively, behind a Done Dependency.
  assert.deepEqual(codes(observe([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7009] })])), [
    ['DEPENDENCY_TARGET_UNREAD', 'read'],
  ]);
});

test('a cycle anywhere in the graph is the developer’s problem, closed nodes included; a shared node (diamond) is not', () => {
  const diamond = observe([
    node(7001, { blockedBy: [7002, 7003] }),
    closed(7002, 'completed', { blockedBy: [7004] }),
    closed(7003, 'completed', { blockedBy: [7004] }),
    closed(7004),
  ]);
  assert.deepEqual([diamond.completeness, diamond.problems], ['complete', []]);
  const loop = observe([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7003] }), closed(7003, 'completed', { blockedBy: [7002] })]);
  assert.deepEqual([loop.completeness, codes(loop)], ['complete', [['DEPENDENCY_CYCLE', 'dependency-cycle']]]);
  assert.deepEqual(codes(observe([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7001] })])), [
    ['DEPENDENCY_CYCLE', 'dependency-cycle'],
  ]);
  // The walk never enters an unread node, and a cycle path holds only the nodes still on the path.
  const unreadShared = observe([node(7001, { blockedBy: [7002, 7003] }), node(7002, { blockedBy: [9999] }), node(7003, { blockedBy: [9999] })]);
  assert.deepEqual(codes(unreadShared), [
    ['DEPENDENCY_TARGET_UNREAD', 'read'],
    ['DEPENDENCY_TARGET_UNREAD', 'read'],
  ]);
  const path = observe([
    node(7001, { blockedBy: [7002, 7003] }),
    node(7002),
    node(7003, { blockedBy: [7004, 7005] }),
    node(7004),
    node(7005, { blockedBy: [7003] }),
  ]);
  assert.deepEqual(path.problems, [
    {
      code: 'DEPENDENCY_CYCLE',
      cause: 'dependency-cycle',
      nextStep:
        'Native blocked_by relations form a cycle (https://github.com/acme/project/issues/3 -> https://github.com/acme/project/issues/5 -> ' +
        'https://github.com/acme/project/issues/3); remove one relation on GitHub.',
    },
  ]);
  assert.deepEqual(
    path.dependencies.map(item => [item.label, item.done]),
    [
      ['#2', false],
      ['#3', false],
    ],
  );
});

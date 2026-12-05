import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  analyseGraph,
  dependencyImpedimentCodes,
  dependencyImpediments,
  dispatchBlockers,
  notPublishableImpediment,
  evaluateDependencies,
  ownCycleFor,
  selectNext,
  stackBase,
  stackBaseLabel,
  startable,
  startBranch,
  type BaseFacts,
  type GraphFacts,
  type GraphNodeFacts,
  type OwnCycle,
  type OwnCycleFacts,
} from '../../src/control/rules/dependencies.js';
import { jiraStackDependencies } from '../../src/control/durable/jira-evaluation.js';
import type { JiraBlocker } from '../../src/issue-tracker/index.js';

// Rule level (Q11): deterministic functions over observed facts; proves no storage, process or GitHub boundary.
const node = (issueId: number, overrides: Partial<GraphNodeFacts> = {}): GraphNodeFacts => ({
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
const graph = (nodes: GraphNodeFacts[], problems: GraphFacts['problems'] = []): GraphFacts => ({ rootIssueId: nodes[0]!.issueId, nodes, problems });
const closed = (issueId: number, stateReason: string | null = 'completed', overrides: Partial<GraphNodeFacts> = {}) =>
  node(issueId, { state: 'closed', stateReason, ...overrides });
const evaluate = (facts: GraphFacts, own: Record<number, OwnCycleFacts> = {}) => evaluateDependencies({ graph: facts, own });
const codes = (result: ReturnType<typeof evaluate>) => result.reasons.map(reason => reason.code);

test('no native blocker: satisfied and complete', () => {
  const result = evaluate(graph([node(7001)]));
  assert.deepEqual([result.conclusion, result.completeness, result.reasons], ['satisfied', 'complete', []]);
  assert.deepEqual(dependencyImpediments(result, '2026-01-01T00:00:00.000Z'), []);
});

test('external blocker is satisfied only by closed + completed; open, reopened, not_planned, duplicate and unknown reasons are not', () => {
  assert.equal(evaluate(graph([node(7001, { blockedBy: [7002] }), closed(7002)])).conclusion, 'satisfied');
  for (const [blocker, code] of [
    [node(7002), 'EXTERNAL_BLOCKER_OPEN'],
    [node(7002, { stateReason: 'reopened' }), 'EXTERNAL_BLOCKER_OPEN'],
    [closed(7002, 'not_planned'), 'EXTERNAL_BLOCKER_NOT_COMPLETED'],
    [closed(7002, 'duplicate'), 'EXTERNAL_BLOCKER_NOT_COMPLETED'],
    [closed(7002, null), 'EXTERNAL_BLOCKER_NOT_COMPLETED'],
    [closed(7002, 'something_new'), 'EXTERNAL_BLOCKER_NOT_COMPLETED'],
  ] as const) {
    const result = evaluate(graph([node(7001, { blockedBy: [7002] }), blocker]));
    assert.equal(result.conclusion, 'pending', `${blocker.state}/${blocker.stateReason}`);
    assert.deepEqual(codes(result), [code]);
    assert.equal(result.blockers.find(item => item.issueId === 7002)!.satisfied, false);
  }
  const impediments = dependencyImpediments(evaluate(graph([node(7001, { blockedBy: [7002] }), closed(7002, 'duplicate')])), 'now');
  assert.deepEqual(
    impediments.map(item => [item.code, item.scope]),
    [['DEPENDENCY_PENDING', 'work']],
  );
  assert.match(impediments[0]!.nextStep, /issues\/2/);
});

test('own blocker is satisfied by Done unless its applicable cycle is still open; a merge without Done never satisfies', () => {
  const own = (
    applicable: Extract<OwnCycleFacts, { applicable: unknown }>['applicable'],
    source: 'work' | 'minimal-memory' = 'work',
    previous: Extract<OwnCycleFacts, { applicable: unknown }>['previousCycles'] = [],
  ): Record<number, OwnCycleFacts> => ({ 7002: { source, applicable, previousCycles: previous } });
  const done = graph([node(7001, { blockedBy: [7002] }), closed(7002)]);
  const cycle = (result: OwnCycle['result'], mergeConfirmed = false): OwnCycle => ({ work_id: 'w', cycle: 1, result, mergeConfirmed });
  for (const applicable of [cycle('cancelled'), cycle('closed-unmerged'), cycle('delivered'), cycle('delivered', true)])
    for (const source of ['work', 'minimal-memory'] as const) {
      const result = evaluate(done, own(applicable, source));
      assert.deepEqual([result.conclusion, codes(result)], ['satisfied', []], `Done with a ${applicable.result} cycle via ${source}`);
      assert.deepEqual(
        result.blockers.map(item => [item.classification, item.work_id, item.satisfied, item.reason]),
        [['own', 'w', true, null]],
      );
    }
  // Done while its cycle is still open, with or without a pull request: the dependent must not start without the Base's code.
  for (const applicable of [cycle('open'), cycle('open', true)]) {
    const result = evaluate(done, own(applicable));
    assert.deepEqual(result.reasons, [
      {
        code: 'OWN_CYCLE_OPEN',
        issueId: 7002,
        repository: 'acme/project',
        url: 'https://github.com/acme/project/issues/2',
        stateReason: 'completed',
        nextStep:
          'Own blocker Work w (cycle 1) is still open although its Ticket is Done; the Dependency is satisfied once that cycle ends ' +
          '(merged, closed or cancelled), and meanwhile its dependent may stack on its pull request once it is ready for human review.',
      },
    ]);
  }
  // A new cycle after a delivered one is the applicable one.
  const renewed = own({ work_id: 'w3', cycle: 3, result: 'open', mergeConfirmed: false }, 'minimal-memory', [cycle('delivered', true)]);
  assert.deepEqual(codes(evaluate(done, renewed)), ['OWN_CYCLE_OPEN']);
  // Not Done on the tracker: pending whatever the cycle, the confirmed merge included.
  for (const blocker of [node(7002), node(7002, { stateReason: 'reopened' }), closed(7002, 'not_planned'), closed(7002, 'duplicate'), closed(7002, null)])
    for (const applicable of [cycle('open'), cycle('cancelled'), cycle('closed-unmerged'), cycle('delivered'), cycle('delivered', true)]) {
      const result = evaluate(graph([node(7001, { blockedBy: [7002] }), blocker]), own(applicable));
      assert.deepEqual(
        [result.conclusion, codes(result)],
        ['pending', ['OWN_TICKET_NOT_DONE']],
        `${blocker.state}/${blocker.stateReason} ${applicable.result}`,
      );
    }
  const merged = evaluate(graph([node(7001, { blockedBy: [7002] }), node(7002)]), own(cycle('delivered', true)));
  assert.equal(
    merged.reasons[0]!.nextStep,
    'The pull request of own blocker Work w (cycle 1) is merged, but its Ticket https://github.com/acme/project/issues/2 is not Done: ' +
      'close it as completed on GitHub to release its dependents.',
  );
  const working = evaluate(graph([node(7001, { blockedBy: [7002] }), node(7002)]), own(cycle('open')));
  assert.equal(
    working.reasons[0]!.nextStep,
    'Own blocker Ticket https://github.com/acme/project/issues/2 (Work w, cycle 1) must be Done: closed as completed on GitHub. ' +
      'Open, reopened, not planned, duplicate or unknown close reasons do not prove completion.',
  );
  // Known own Ticket without its record: never reclassified as external, held even when Done.
  const missing = evaluate(done, { 7002: { source: 'missing', work_id: 'w9' } });
  assert.deepEqual([missing.conclusion, codes(missing)], ['pending', ['OWN_CYCLE_MEMORY_MISSING']]);
  assert.equal(missing.blockers[0]!.classification, 'own');
  assert.equal(
    missing.reasons[0]!.nextStep,
    'The blocker is a Factory Ticket but its cycle record/memory is unavailable; it is never reclassified as external. Operator must inspect the controller state.',
  );
});

test('traversal analysis distinguishes a shared node (diamond) from a cycle on the path, including closed nodes', () => {
  const diamond = graph([
    node(7001, { blockedBy: [7002, 7003] }),
    closed(7002, 'completed', { blockedBy: [7004] }),
    closed(7003, 'completed', { blockedBy: [7004] }),
    closed(7004),
  ]);
  assert.deepEqual(analyseGraph(diamond), { cycles: [], shared: [7004] });
  assert.equal(evaluate(diamond).conclusion, 'satisfied');
  const loop = graph([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7003] }), closed(7003, 'completed', { blockedBy: [7002] })]);
  assert.deepEqual(analyseGraph(loop).cycles, [[7002, 7003, 7002]]);
  const result = evaluate(loop);
  assert.deepEqual([result.conclusion, result.completeness, codes(result)], ['inconclusive', 'complete', ['DEPENDENCY_CYCLE']]);
  const rootLoop = evaluate(graph([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7001] })]));
  assert.deepEqual(codes(rootLoop), ['DEPENDENCY_CYCLE']);
  assert.deepEqual(
    dependencyImpediments(rootLoop, 'now').map(item => item.code),
    ['DEPENDENCY_EVALUATION_INCONCLUSIVE'],
  );
});

test('structural problems prevent release even when every direct blocker is satisfied; pending and inconclusive coexist', () => {
  // Transitive blocker unreadable behind a closed/completed intermediate.
  const hidden = graph(
    [
      node(7001, { blockedBy: [7002] }),
      closed(7002, 'completed', { blockedBy: [8001] }),
      closed(8001, 'completed', { repository: 'other/lib', repositoryId: null, access: 'edge-only', repositoryRole: 'not-configured', blockedBy: null }),
    ],
    [{ code: 'DEPENDENCY_REPOSITORY_NOT_CONFIGURED', issueId: 8001, repository: 'other/lib', nextStep: 'configure' }],
  );
  const result = evaluate(hidden);
  assert.deepEqual([result.conclusion, result.completeness, codes(result)], ['inconclusive', 'incomplete', ['DEPENDENCY_REPOSITORY_NOT_CONFIGURED']]);
  // A transitively unsatisfied node is reported but does not by itself hold a satisfied direct blocker.
  const transitive = evaluate(graph([node(7001, { blockedBy: [7002] }), closed(7002, 'completed', { blockedBy: [7003] }), node(7003)]));
  assert.equal(transitive.conclusion, 'satisfied');
  assert.deepEqual(
    transitive.blockers.map(item => [item.issueId, item.direct, item.satisfied]),
    [
      [7002, true, true],
      [7003, false, false],
    ],
  );
  const both = evaluate(
    graph(
      [node(7001, { blockedBy: [7002] }), node(7002)],
      [{ code: 'DEPENDENCY_READ_UNAVAILABLE', observedCode: 'GITHUB_RATE_LIMITED', waitSeconds: 30, nextStep: 'wait' }],
    ),
  );
  assert.equal(both.conclusion, 'inconclusive');
  assert.deepEqual(
    dependencyImpediments(both, 'now').map(item => item.code),
    ['DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE'],
  );
  // No GitHub count to cross-check: omissions are undetectable, so nothing is released and the operator gets the reason.
  const unsummarised = evaluate(
    graph([node(7001, { blockedBy: [7002] }), closed(7002)], [{ code: 'DEPENDENCY_SUMMARY_UNAVAILABLE', issueId: 7001, nextStep: 'operator must verify' }]),
  );
  assert.deepEqual([unsummarised.conclusion, unsummarised.completeness], ['inconclusive', 'incomplete']);
  assert.deepEqual(
    dependencyImpediments(unsummarised, 'now').map(item => item.code),
    ['DEPENDENCY_EVALUATION_INCONCLUSIVE'],
  );
  assert.match(dependencyImpediments(unsummarised, 'now')[0]!.nextStep, /DEPENDENCY_SUMMARY_UNAVAILABLE.*operator must verify/);
  // Root never read: nothing is known about its blockers.
  const unread = evaluate({ rootIssueId: 7001, nodes: [], problems: [{ code: 'DEPENDENCY_READ_UNAVAILABLE', nextStep: 'x' }] });
  assert.equal(unread.conclusion, 'inconclusive');
  // An unknown edge target (no node) is never silently ignored.
  const dangling = evaluate(graph([node(7001, { blockedBy: [7009] })]));
  assert.deepEqual([dangling.conclusion, codes(dangling)], ['inconclusive', ['DEPENDENCY_TARGET_UNREAD']]);
});

test('dispatch gate: only an evaluation from the current attempt can release; old observations and other impediments hold', () => {
  const satisfied = { attemptId: 'a2', conclusion: 'satisfied' as const };
  assert.deepEqual(dispatchBlockers({ impediments: [], evaluation: satisfied, currentAttempt: 'a2' }), []);
  // A refused publication only names the operator's next step: a re-queued Work is still admitted.
  assert.deepEqual(dispatchBlockers({ impediments: [{ code: notPublishableImpediment }], evaluation: satisfied, currentAttempt: 'a2' }), []);
  assert.deepEqual(dispatchBlockers({ impediments: [], evaluation: { ...satisfied, attemptId: 'a1' }, currentAttempt: 'a2' }), ['DEPENDENCIES_NOT_CURRENT']);
  assert.deepEqual(
    dispatchBlockers({ impediments: [], evaluation: satisfied, currentAttempt: null }),
    ['DEPENDENCIES_NOT_CURRENT'],
    'after restart nothing is current',
  );
  assert.deepEqual(dispatchBlockers({ impediments: [{ code: 'DEPENDENCIES_NOT_EVALUATED' }], evaluation: null, currentAttempt: 'a2' }), [
    'DEPENDENCIES_NOT_EVALUATED',
  ]);
  assert.deepEqual(
    dispatchBlockers({ impediments: [], evaluation: null, currentAttempt: 'a2' }),
    ['DEPENDENCIES_NOT_EVALUATED'],
    'no evaluation is never a release, even without the admission placeholder',
  );
  assert.deepEqual(
    dispatchBlockers({ impediments: [{ code: 'DEPENDENCY_PENDING' }], evaluation: { attemptId: 'a2', conclusion: 'pending' }, currentAttempt: 'a2' }),
    ['DEPENDENCY_PENDING'],
  );
});

test('selection: FIFO skips impeded Works without losing their order; independents are selected', () => {
  assert.deepEqual(
    selectNext([
      { work_id: 'a', blockers: ['DEPENDENCY_PENDING'] },
      { work_id: 'b', blockers: [] },
      { work_id: 'c', blockers: [] },
    ]),
    { next: 'b', skipped: [{ work_id: 'a', reasons: ['DEPENDENCY_PENDING'] }] },
  );
  assert.deepEqual(selectNext([{ work_id: 'a', blockers: ['DEPENDENCIES_NOT_CURRENT'] }]), {
    next: null,
    skipped: [{ work_id: 'a', reasons: ['DEPENDENCIES_NOT_CURRENT'] }],
  });
  assert.deepEqual(selectNext([]), { next: null, skipped: [] });
});

test('own classification: index, preserved minimal memory and records; a remembered own Ticket never becomes external', () => {
  const open1 = { work_id: 'w1', cycle: 1, result: 'open' as const, mergeConfirmed: false };
  const delivered1 = { ...open1, result: 'delivered' as const, mergeConfirmed: true };
  const open2 = { work_id: 'w2', cycle: 2, result: 'open' as const, mergeConfirmed: false };
  assert.equal(ownCycleFor({ records: {} }), undefined, 'never indexed nor remembered: external');
  assert.deepEqual(ownCycleFor({ indexed: { current: 'w1', previous: [] }, memory: [open1], records: { w1: open1 } }), {
    source: 'work',
    applicable: open1,
    previousCycles: [],
  });
  // Record gone (e.g. after history exclusion): the preserved minimal memory answers, with the same semantics.
  assert.deepEqual(ownCycleFor({ indexed: { current: 'w1', previous: [] }, memory: [delivered1], records: {} }), {
    source: 'minimal-memory',
    applicable: delivered1,
    previousCycles: [],
  });
  // Index entry removed but memory kept: still own; the last remembered cycle is the applicable one.
  assert.deepEqual(ownCycleFor({ memory: [delivered1, open2], records: {} }), { source: 'minimal-memory', applicable: open2, previousCycles: [delivered1] });
  // Indexed (or remembered) but neither record nor memory of the applicable cycle: own and unsatisfied, never external.
  const missing = ownCycleFor({ indexed: { current: 'w9', previous: [] }, records: {} });
  assert.deepEqual(missing, { source: 'missing', work_id: 'w9' });
  const result = evaluate(graph([node(7001, { blockedBy: [7002] }), closed(7002)]), { 7002: missing! });
  assert.deepEqual([result.conclusion, codes(result), result.blockers[0]!.classification], ['pending', ['OWN_CYCLE_MEMORY_MISSING'], 'own']);
  assert.deepEqual(ownCycleFor({ memory: [open1], records: {}, indexed: { current: 'w3', previous: ['w1'] } }), { source: 'missing', work_id: 'w3' });
});

test('the applicable remembered cycle is the last one, and previous cycles keep only those with a record or a memory', () => {
  const cycle = (n: number) => ({ work_id: `w${n}`, cycle: n, result: 'cancelled' as const, mergeConfirmed: false });
  assert.deepEqual(ownCycleFor({ memory: [cycle(1), cycle(2), cycle(3)], records: {} }), {
    source: 'minimal-memory',
    applicable: cycle(3),
    previousCycles: [cycle(1), cycle(2)],
  });
  assert.deepEqual(ownCycleFor({ indexed: { current: 'w3', previous: ['w0'] }, memory: [cycle(1), cycle(2), cycle(3)], records: {} }), {
    source: 'minimal-memory',
    applicable: cycle(3),
    previousCycles: [cycle(1), cycle(2)],
  });
});

test('the walk never enters an unread node, and a cycle path holds only the nodes still on the path', () => {
  const unreadShared = graph([node(7001, { blockedBy: [7002, 7003] }), node(7002, { blockedBy: [9999] }), node(7003, { blockedBy: [9999] })]);
  assert.deepEqual(analyseGraph(unreadShared), { cycles: [], shared: [] });
  const loop = graph([
    node(7001, { blockedBy: [7002, 7003] }),
    node(7002),
    node(7003, { blockedBy: [7004, 7005] }),
    node(7004),
    node(7005, { blockedBy: [7003] }),
  ]);
  assert.deepEqual(analyseGraph(loop), { cycles: [[7003, 7005, 7003]], shared: [] });
  const result = evaluate(loop);
  assert.deepEqual(result.reasons, [
    {
      code: 'DEPENDENCY_CYCLE',
      path: [3, 5, 3],
      nextStep:
        'Native blocked_by relations form a cycle (https://github.com/acme/project/issues/3 -> https://github.com/acme/project/issues/5 -> ' +
        'https://github.com/acme/project/issues/3); remove one relation on GitHub.',
    },
    {
      code: 'EXTERNAL_BLOCKER_OPEN',
      issueId: 7002,
      repository: 'acme/project',
      url: 'https://github.com/acme/project/issues/2',
      stateReason: null,
      nextStep:
        'Blocker https://github.com/acme/project/issues/2 must be closed as completed on GitHub; open, reopened, not planned, duplicate or unknown ' +
        'close reasons do not prove completion and duplicates are not followed.',
    },
    {
      code: 'EXTERNAL_BLOCKER_OPEN',
      issueId: 7003,
      repository: 'acme/project',
      url: 'https://github.com/acme/project/issues/3',
      stateReason: null,
      nextStep:
        'Blocker https://github.com/acme/project/issues/3 must be closed as completed on GitHub; open, reopened, not planned, duplicate or unknown ' +
        'close reasons do not prove completion and duplicates are not followed.',
    },
  ]);
});

test('an unread root or an unread edge target makes the evaluation inconclusive and incomplete, with its reason', () => {
  const rootUnread = { code: 'DEPENDENCY_ROOT_UNREAD', nextStep: 'The Ticket native blockers were not read; nothing is concluded.' };
  for (const root of [node(7001, { access: 'edge-only' }), node(7001, { blockedBy: null })]) {
    const result = evaluate(graph([root]));
    assert.deepEqual([result.conclusion, result.completeness, result.reasons], ['inconclusive', 'incomplete', [rootUnread]]);
  }
  const missing = evaluate({ rootIssueId: 7001, nodes: [], problems: [] });
  assert.deepEqual([missing.conclusion, missing.completeness, missing.reasons], ['inconclusive', 'incomplete', [rootUnread]]);
  const problem = { code: 'DEPENDENCY_READ_UNAVAILABLE', nextStep: 'x' };
  assert.deepEqual(evaluate({ rootIssueId: 7001, nodes: [], problems: [problem] }).reasons, [problem], 'a reported problem already explains the unread root');
  const dangling = evaluate(graph([node(7001, { blockedBy: [7009] })]));
  assert.deepEqual(
    [dangling.completeness, dangling.reasons],
    [
      'incomplete',
      [{ code: 'DEPENDENCY_TARGET_UNREAD', issueId: 7009, nextStep: 'A native blocker edge points to an issue that was not read; the graph is incomplete.' }],
    ],
  );
});

test('an open issue is never a satisfied external blocker', () => {
  const external = evaluate(graph([node(7001, { blockedBy: [7002] }), node(7002, { stateReason: 'completed' })]));
  assert.deepEqual(
    external.blockers.map(item => [item.classification, item.satisfied, item.reason]),
    [['external', false, 'EXTERNAL_BLOCKER_OPEN']],
  );
});

test('every unsatisfied blocker code is a pending dependency and anything else is inconclusive, each named in its impediment', () => {
  assert.deepEqual([...dependencyImpedimentCodes], ['DEPENDENCIES_NOT_EVALUATED', 'DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE']);
  const pendingCodes = [
    'EXTERNAL_BLOCKER_OPEN',
    'EXTERNAL_BLOCKER_NOT_COMPLETED',
    'OWN_TICKET_NOT_DONE',
    'OWN_CYCLE_OPEN',
    'OWN_CYCLE_MEMORY_MISSING',
    'JIRA_BLOCKER_NOT_DONE',
  ];
  const result = {
    conclusion: 'inconclusive' as const,
    completeness: 'incomplete' as const,
    blockers: [],
    cycles: [],
    shared: [],
    reasons: [
      ...pendingCodes.map(code => ({ code, url: `u/${code}`, nextStep: 'p' })),
      { code: 'JIRA_BLOCKER_NOT_DONE', nextStep: 'p' },
      { code: 'DEPENDENCY_CYCLE', nextStep: 'one.' },
      { code: 'DEPENDENCY_CYCLE', nextStep: 'two.' },
      { code: 'DEPENDENCY_TARGET_UNREAD', nextStep: 'three.' },
    ],
  };
  assert.deepEqual(dependencyImpediments(result, 'now'), [
    {
      code: 'DEPENDENCY_PENDING',
      scope: 'work',
      since: 'now',
      nextStep: `Waiting for native blockers: ${pendingCodes.map(code => `u/${code} (${code})`).join(', ')}, blocker (JIRA_BLOCKER_NOT_DONE). Polling re-evaluates; no second approval is needed.`,
    },
    {
      code: 'DEPENDENCY_EVALUATION_INCONCLUSIVE',
      scope: 'work',
      since: 'now',
      nextStep: 'Dependency evaluation inconclusive (DEPENDENCY_CYCLE, DEPENDENCY_TARGET_UNREAD); an earlier evaluation never releases. one. two. three.',
    },
  ]);
});

const own = (work_id: string): OwnCycleFacts => ({
  source: 'work',
  applicable: { work_id, cycle: 1, result: 'open', mergeConfirmed: false },
  previousCycles: [],
});
const ready: BaseFacts = { repositoryId: 3, open: true, pullRequest: { number: 310, branch: 'factory/299-base' }, ready: true, below: null };
const stacking = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) =>
  stackBase({
    result: evaluate(graph([node(7001, { blockedBy: [7299] }), node(7299)]), { 7299: own('w-299') }),
    repositoryId: 3,
    bases: { 'w-299': ready },
    started: false,
    ...overrides,
  });

test('a Work stacks on its pending direct Dependency when it is an own Work of the same repository with an open pull request ready for human review', () => {
  const base = stacking();
  assert.deepEqual(base, {
    work_id: 'w-299',
    issueId: 7299,
    number: 299,
    url: 'https://github.com/acme/project/issues/299',
    pullRequest: 310,
    branch: 'factory/299-base',
  });
  const result = { ...evaluate(graph([node(7001, { blockedBy: [7299] }), node(7299)]), { 7299: own('w-299') }), stackedOn: base! };
  assert.equal(result.conclusion, 'pending', 'stacking never satisfies the Dependency');
  assert.deepEqual(dependencyImpediments(result, 'now'), [], 'a stacked Work is not held by its pending Dependency');
  assert.equal(startable(result), true);
  assert.equal(startable({ conclusion: 'pending' }), false);
  assert.equal(startBranch({ repository: { base: 'main' }, dependencies: { latest: result } }), 'factory/299-base', 'it starts over its Base');
  assert.equal(startBranch({ repository: { base: 'main' }, dependencies: { latest: { stackedOn: undefined } } }), 'main');
  const retargeted = { repository: { base: 'main' }, dependencies: { latest: result }, stack: { base: 'w-300' }, publication: { base: 'factory/300-top' } };
  assert.equal(startBranch(retargeted), 'factory/300-top', 'on a stack, over the branch its pull request targets');
  assert.equal(startable({ conclusion: 'satisfied' }), true);
  assert.equal(startable({ conclusion: 'inconclusive', stackedOn: base! }), false);
});

test('a Work waits for the merge when its Dependencies do not allow stacking', () => {
  const two = evaluate(graph([node(7001, { blockedBy: [7299, 7298] }), node(7299), node(7298)]), { 7299: own('w-299'), 7298: own('w-298') });
  const external = evaluate(graph([node(7001, { blockedBy: [7299] }), node(7299)]));
  for (const [label, overrides] of [
    ['two pending Dependencies, each in its own pile', { result: two, bases: { 'w-299': ready, 'w-298': ready } }],
    ['two pending Dependencies, one of them out of the pile', { result: two, bases: { 'w-299': { ...ready, below: 'w-297' }, 'w-298': ready } }],
    ['an external Dependency (an issue whose pull request a person opened included)', { result: external }],
    ['an own Dependency of another repository', { bases: { 'w-299': { ...ready, repositoryId: 4 } } }],
    ['a Base without its own pull request', { bases: { 'w-299': { ...ready, pullRequest: null } } }],
    ['a Base not ready for human review', { bases: { 'w-299': { ...ready, ready: false } } }],
    ['a Base no longer open', { bases: { 'w-299': { ...ready, open: false } } }],
    ['a Base whose record is missing', { bases: {} }],
    ['a satisfied evaluation', { result: evaluate(graph([node(7001)])) }],
  ] as const)
    assert.equal(stacking(overrides), null, label);
});

test('once a Work started stacked, the Base back to draft or not ready keeps it stacked', () => {
  assert.equal(stacking({ bases: { 'w-299': { ...ready, ready: false } }, started: true })?.work_id, 'w-299');
});

test('with several pending Dependencies in the same pile, a Work stacks over the highest one, which must be ready', () => {
  const result = evaluate(graph([node(7001, { blockedBy: [7298, 7299] }), node(7298), node(7299)]), { 7298: own('w-298'), 7299: own('w-299') });
  const lower: BaseFacts = { ...ready, pullRequest: { number: 309, branch: 'factory/298-base' }, ready: false };
  const bases = { 'w-298': lower, 'w-299': { ...ready, below: 'w-298' } };
  assert.equal(stacking({ result, bases })?.pullRequest, 310, 'over the highest, though the lower one is not ready');
  assert.equal(stacking({ result, bases: { ...bases, 'w-299': { ...bases['w-299'], ready: false } } }), null, 'the highest not ready: it waits');
  const between = { ...bases, 'w-299': { ...ready, below: 'w-300' }, 'w-300': { ...ready, below: 'w-298' } };
  assert.equal(stacking({ result, bases: between })?.work_id, 'w-299', 'a sibling between them in the pile still makes one pile');
});

const blocker = (issueId: string, key: string, statusCategory: JiraBlocker['statusCategory']): JiraBlocker => ({ issueId, key, statusCategory });
const root = { tracker: 'jira' as const, siteId: 'site-A', issueId: '70001', key: 'PAG-1', url: 'https://equipe.atlassian.net/browse/PAG-1' };
// A Jira Card's visible blockers not in Done are Dependencies for the same stack rule, named by their index key; `own` stands for the index
// (by issue ID), which links each to its Card's current Work as for any Ticket.
const jiraStacking = (blockers: JiraBlocker[], own: Record<string, string>, bases: Record<string, BaseFacts>) =>
  stackBase({
    result: {
      conclusion: 'pending',
      blockers: jiraStackDependencies(root, blockers).blockers.map(item => {
        const work_id = own[String(item.issueId)];
        return work_id ? { ...item, work_id, classification: 'own' as const } : item;
      }),
    },
    repositoryId: 3,
    bases,
    started: false,
  });

test("a Card's blockers not in Done are named by their index key, external until the index links them to a Work", () => {
  const blockers: JiraBlocker[] = [blocker('70299', 'PAG-299', 'new'), blocker('70100', 'PAG-100', 'done')];
  const [only, ...rest] = jiraStackDependencies(root, blockers).blockers;
  assert.deepEqual(rest, [], 'a blocker in Done is no pending Dependency');
  assert.deepEqual(
    [only?.ticket, only?.work_id, only?.classification, only?.url],
    ['jira:site:site-A:issue:70299', null, 'external', 'https://equipe.atlassian.net/browse/PAG-299'],
  );
});

test('a Card stacks on its blocker Card when that Card is an own Work of the same repository, ready for human review', () => {
  const base = jiraStacking([blocker('70299', 'PAG-299', 'indeterminate')], { '70299': 'w-299' }, { 'w-299': ready });
  assert.deepEqual(base, {
    work_id: 'w-299',
    issueId: 70299,
    number: 70299,
    key: 'PAG-299',
    url: 'https://equipe.atlassian.net/browse/PAG-299',
    pullRequest: 310,
    branch: 'factory/299-base',
  });
  assert.equal(stackBaseLabel(base!), 'PAG-299', 'a Card is named by its key');
  assert.equal(stackBaseLabel({ number: 299 }), '#299');
  const done = blocker('70100', 'PAG-100', 'done');
  assert.equal(
    jiraStacking([done, blocker('70299', 'PAG-299', 'new')], { '70299': 'w-299' }, { 'w-299': ready })?.work_id,
    'w-299',
    'a blocker in Done is no pending Dependency',
  );
});

test('a Card waits when its blocker Cards do not allow stacking', () => {
  const pending = blocker('70299', 'PAG-299', 'new');
  const other = blocker('70298', 'PAG-298', 'new');
  for (const [label, blockers, own, bases] of [
    ['a blocker Card without a Work of the Factory', [pending], {}, {}],
    ['a blocker Card whose Work is of another repository', [pending], { '70299': 'w-299' }, { 'w-299': { ...ready, repositoryId: 4 } }],
    ['a blocker Card not ready for human review', [pending], { '70299': 'w-299' }, { 'w-299': { ...ready, ready: false } }],
    ['one own blocker Card and one without a Work', [pending, other], { '70299': 'w-299' }, { 'w-299': ready }],
    ['blocker Cards in different piles', [pending, other], { '70299': 'w-299', '70298': 'w-298' }, { 'w-299': ready, 'w-298': ready }],
  ] as const)
    assert.equal(jiraStacking([...blockers], own, bases), null, label);
});

test('a Card with several blocker Cards in the same pile stacks over the highest one', () => {
  const blockers = [blocker('70298', 'PAG-298', 'new'), blocker('70299', 'PAG-299', 'new')];
  const lower: BaseFacts = { ...ready, pullRequest: { number: 309, branch: 'factory/298-base' }, ready: false };
  const found = jiraStacking(blockers, { '70298': 'w-298', '70299': 'w-299' }, { 'w-298': lower, 'w-299': { ...ready, below: 'w-298' } });
  assert.deepEqual([found?.key, found?.pullRequest], ['PAG-299', 310]);
});

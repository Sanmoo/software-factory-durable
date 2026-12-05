import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dependencyImpedimentCodes,
  dependencyImpediments,
  dispatchBlockers,
  notPublishableImpediment,
  evaluateDependencies,
  inconclusiveOwner,
  ownCycleFor,
  selectNext,
  stackBase,
  stackBaseLabel,
  startable,
  startBranch,
  type BaseFacts,
  type OwnCycle,
  type OwnCycleFacts,
} from '../../src/control/rules/dependencies.js';
import { jiraStackDependencies } from '../../src/control/durable/jira-evaluation.js';
import type { DependencyObservation, DependencyObservationProblem, JiraBlocker, ObservedDependency } from '../../src/issue-tracker/index.js';

// Rule level (Q11): the single Dependency rule over the neutral observation of any tracker; no storage, process or tracker boundary.
const key = (n: number) => `github:repository:3:issue:${7000 + n}`;
const url = (n: number) => `https://github.com/acme/project/issues/${n}`;
const dependency = (n: number, done: boolean | null = false, overrides: Partial<ObservedDependency> = {}): ObservedDependency => ({
  ticket: key(n),
  url: url(n),
  label: `#${n}`,
  done,
  ...overrides,
});
const observe = (dependencies: ObservedDependency[], problems: DependencyObservationProblem[] = []): DependencyObservation => ({
  source: 'github-rest',
  observedAt: 'now',
  completeness: problems.some(problem => problem.cause === 'read') ? 'incomplete' : 'complete',
  dependencies,
  problems,
  principals: [],
  limitations: [],
});
const evaluate = (observation: DependencyObservation, own: Record<string, OwnCycleFacts> = {}) => evaluateDependencies({ observation, own });
const codes = (result: ReturnType<typeof evaluate>) => result.reasons.map(reason => reason.code);
const doneStep = 'Done on its tracker (on GitHub, closed as completed; on Jira, in the Done category)';
const problem = (cause: DependencyObservationProblem['cause'], code = `PROBLEM_${cause}`): DependencyObservationProblem => ({
  code,
  cause,
  nextStep: `${code}.`,
});

test('no Dependency: satisfied and complete', () => {
  const result = evaluate(observe([]));
  assert.deepEqual([result.conclusion, result.completeness, result.reasons, result.blockers], ['satisfied', 'complete', [], []]);
  assert.deepEqual(dependencyImpediments(result, '2026-01-01T00:00:00.000Z'), []);
});

test('an external Dependency is satisfied only when Done; not Done it is pending with one code, whatever the tracker', () => {
  const done = evaluate(observe([dependency(2, true)]));
  assert.deepEqual(
    [done.conclusion, done.blockers],
    ['satisfied', [{ ticket: key(2), url: url(2), label: '#2', done: true, classification: 'external', work_id: null, satisfied: true, reason: null }]],
  );
  const card: ObservedDependency = { ticket: 'jira:site:s:issue:70002', url: 'https://acme.atlassian.net/browse/PAG-2', label: 'PAG-2', done: false };
  for (const item of [dependency(2), card]) {
    const result = evaluate(observe([item]));
    assert.deepEqual([result.conclusion, result.completeness], ['pending', 'complete'], item.label);
    assert.deepEqual(result.reasons, [
      {
        code: 'EXTERNAL_BLOCKER_NOT_DONE',
        ticket: item.ticket,
        url: item.url,
        nextStep: `Blocker ${item.label} (${item.url}) must be ${doneStep}; nothing else proves completion.`,
      },
    ]);
    assert.deepEqual(
      result.blockers.map(blocker => [blocker.classification, blocker.satisfied, blocker.reason]),
      [['external', false, 'EXTERNAL_BLOCKER_NOT_DONE']],
    );
  }
  const impediments = dependencyImpediments(evaluate(observe([dependency(2)])), 'now');
  assert.deepEqual(
    impediments.map(item => [item.code, item.scope, item.owner]),
    [['DEPENDENCY_PENDING', 'work', 'none']],
  );
  assert.match(impediments[0]!.nextStep, /issues\/2 \(EXTERNAL_BLOCKER_NOT_DONE\)/);
  // A Dependency whose identity was not read is never a Factory Ticket.
  const unidentified = evaluate(observe([dependency(2, false, { ticket: null })]), { [key(2)]: { source: 'missing', work_id: 'w' } });
  assert.equal(unidentified.blockers[0]!.classification, 'external');
});

test('own blocker is satisfied by Done unless its applicable cycle is still open; a merge without Done never satisfies', () => {
  const own = (
    applicable: Extract<OwnCycleFacts, { applicable: unknown }>['applicable'],
    source: 'work' | 'minimal-memory' = 'work',
    previous: Extract<OwnCycleFacts, { applicable: unknown }>['previousCycles'] = [],
  ): Record<string, OwnCycleFacts> => ({ [key(2)]: { source, applicable, previousCycles: previous } });
  const done = observe([dependency(2, true)]);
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
        ticket: key(2),
        url: url(2),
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
  for (const applicable of [cycle('open'), cycle('cancelled'), cycle('closed-unmerged'), cycle('delivered'), cycle('delivered', true)]) {
    const result = evaluate(observe([dependency(2)]), own(applicable));
    assert.deepEqual([result.conclusion, codes(result)], ['pending', ['OWN_TICKET_NOT_DONE']], applicable.result);
  }
  const merged = evaluate(observe([dependency(2)]), own(cycle('delivered', true)));
  assert.equal(
    merged.reasons[0]!.nextStep,
    `The pull request of own blocker Work w (cycle 1) is merged, but its Ticket #2 (${url(2)}) is not Done: mark it ${doneStep} to release its dependents.`,
  );
  const working = evaluate(observe([dependency(2)]), own(cycle('open')));
  assert.equal(working.reasons[0]!.nextStep, `Own blocker Ticket #2 (${url(2)}, Work w, cycle 1) must be ${doneStep}.`);
  // Known own Ticket without its record: never reclassified as external, held even when Done or of unknown status.
  for (const status of [true, false, null]) {
    const missing = evaluate(observe([dependency(2, status)]), { [key(2)]: { source: 'missing', work_id: 'w9' } });
    assert.deepEqual([missing.conclusion, codes(missing)], ['pending', ['OWN_CYCLE_MEMORY_MISSING']], String(status));
    assert.equal(missing.blockers[0]!.classification, 'own');
    assert.equal(
      missing.reasons[0]!.nextStep,
      'The blocker is a Factory Ticket but its cycle record/memory is unavailable; it is never reclassified as external. Operator must inspect the controller state.',
    );
  }
});

test('a Dependency of unknown status is never satisfied: the evaluation is inconclusive, with no human owner', () => {
  const delivered: OwnCycleFacts = { source: 'work', applicable: { work_id: 'w', cycle: 1, result: 'delivered', mergeConfirmed: true }, previousCycles: [] };
  for (const own of [{}, { [key(2)]: delivered }]) {
    const result = evaluate(observe([dependency(2, null), dependency(3, true)]), own);
    assert.deepEqual([result.conclusion, result.completeness], ['inconclusive', 'complete']);
    assert.deepEqual(result.reasons, [
      {
        code: 'DEPENDENCY_STATUS_UNKNOWN',
        cause: 'read',
        ticket: key(2),
        url: url(2),
        nextStep: `The status of Dependency #2 (${url(2)}) could not be read; nothing is concluded.`,
      },
    ]);
    assert.deepEqual(
      result.blockers.map(item => [item.label, item.satisfied, item.reason]),
      [
        ['#2', false, null],
        ['#3', true, null],
      ],
    );
    assert.deepEqual(
      dependencyImpediments(result, 'now').map(item => [item.code, item.owner]),
      [['DEPENDENCY_EVALUATION_INCONCLUSIVE', 'none']],
    );
  }
});

test('any problem of the observation prevents release even when every Dependency is Done; pending and inconclusive coexist', () => {
  const read: DependencyObservationProblem = {
    code: 'DEPENDENCY_READ_UNAVAILABLE',
    cause: 'read',
    observedCode: 'GITHUB_RATE_LIMITED',
    waitSeconds: 30,
    nextStep: 'wait',
  };
  for (const cause of ['dependency-cycle', 'link-direction', 'link-type', 'read'] as const) {
    const result = evaluate(observe([dependency(2, true)], [problem(cause)]));
    assert.deepEqual([result.conclusion, codes(result)], ['inconclusive', [`PROBLEM_${cause}`]], cause);
  }
  const incomplete = evaluate(observe([dependency(2, true)], [read]));
  assert.deepEqual([incomplete.completeness, incomplete.reasons], ['incomplete', [read]], 'the observation says how complete it is');
  assert.equal(evaluate(observe([], [problem('dependency-cycle')])).completeness, 'complete', 'a cycle is a whole read');
  const both = evaluate(observe([dependency(2)], [read]));
  assert.equal(both.conclusion, 'inconclusive');
  assert.deepEqual(
    dependencyImpediments(both, 'now').map(item => item.code),
    ['DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE'],
  );
  const summary = evaluate(observe([dependency(2, true)], [{ code: 'DEPENDENCY_SUMMARY_UNAVAILABLE', cause: 'read', nextStep: 'operator must verify' }]));
  assert.match(dependencyImpediments(summary, 'now')[0]!.nextStep, /DEPENDENCY_SUMMARY_UNAVAILABLE.*operator must verify/);
});

test('the owner of an inconclusive evaluation follows its causes: in doubt between developer and operator, the operator', () => {
  for (const [causes, owner] of [
    [['dependency-cycle'], 'developer'],
    [['link-direction'], 'developer'],
    [['link-type'], 'operator'],
    [['read'], 'none'],
    [[undefined], 'none'],
    [['dependency-cycle', 'read'], 'developer'],
    [['link-direction', 'link-type'], 'operator'],
    [['dependency-cycle', 'link-type', 'read'], 'operator'],
  ] as const) {
    assert.equal(inconclusiveOwner(causes), owner, causes.join('+'));
    // A reason recorded before causes existed has none: it owns like a read.
    const reasons = causes.map(cause => (cause ? problem(cause) : { code: 'RECORDED_BEFORE_CAUSES', nextStep: 'x' }));
    assert.deepEqual(
      dependencyImpediments({ reasons }, 'now').map(item => [item.code, item.owner]),
      [['DEPENDENCY_EVALUATION_INCONCLUSIVE', owner]],
      causes.join('+'),
    );
  }
});

test('every unsatisfied blocker code is a pending dependency and anything else is inconclusive, each named in its impediment', () => {
  assert.deepEqual([...dependencyImpedimentCodes], ['DEPENDENCIES_NOT_EVALUATED', 'DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE']);
  const pendingCodes = ['EXTERNAL_BLOCKER_NOT_DONE', 'OWN_TICKET_NOT_DONE', 'OWN_CYCLE_OPEN', 'OWN_CYCLE_MEMORY_MISSING', 'JIRA_BLOCKER_NOT_DONE'];
  const result = {
    reasons: [
      ...pendingCodes.map(code => ({ code, url: `u/${code}`, nextStep: 'p' })),
      { code: 'JIRA_BLOCKER_NOT_DONE', nextStep: 'p' },
      { code: 'DEPENDENCY_CYCLE', cause: 'dependency-cycle' as const, nextStep: 'one.' },
      { code: 'DEPENDENCY_CYCLE', cause: 'dependency-cycle' as const, nextStep: 'two.' },
      { code: 'DEPENDENCY_TARGET_UNREAD', cause: 'read' as const, nextStep: 'three.' },
    ],
  };
  assert.deepEqual(dependencyImpediments(result, 'now'), [
    {
      code: 'DEPENDENCY_PENDING',
      scope: 'work',
      since: 'now',
      owner: 'none',
      nextStep: `Waiting for native blockers: ${pendingCodes.map(code => `u/${code} (${code})`).join(', ')}, blocker (JIRA_BLOCKER_NOT_DONE). Polling re-evaluates; no second approval is needed.`,
    },
    {
      code: 'DEPENDENCY_EVALUATION_INCONCLUSIVE',
      scope: 'work',
      since: 'now',
      owner: 'developer',
      nextStep: 'Dependency evaluation inconclusive (DEPENDENCY_CYCLE, DEPENDENCY_TARGET_UNREAD); an earlier evaluation never releases. one. two. three.',
    },
  ]);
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
  const result = evaluate(observe([dependency(2, true)]), { [key(2)]: missing! });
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

const own = (work_id: string): OwnCycleFacts => ({
  source: 'work',
  applicable: { work_id, cycle: 1, result: 'open', mergeConfirmed: false },
  previousCycles: [],
});
const ready: BaseFacts = { repositoryId: 3, open: true, pullRequest: { number: 310, branch: 'factory/299-base' }, ready: true, below: null };
const stacking = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) =>
  stackBase({
    result: evaluate(observe([dependency(299)]), { [key(299)]: own('w-299') }),
    repositoryId: 3,
    bases: { 'w-299': ready },
    started: false,
    ...overrides,
  });

test('a Work stacks on its pending direct Dependency when it is an own Work of the same repository with an open pull request ready for human review', () => {
  const base = stacking();
  assert.deepEqual(base, {
    work_id: 'w-299',
    label: '#299',
    url: 'https://github.com/acme/project/issues/299',
    pullRequest: 310,
    branch: 'factory/299-base',
  });
  const result = { ...evaluate(observe([dependency(299)]), { [key(299)]: own('w-299') }), stackedOn: base! };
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
  const two = evaluate(observe([dependency(299), dependency(298)]), { [key(299)]: own('w-299'), [key(298)]: own('w-298') });
  const external = evaluate(observe([dependency(299)]));
  for (const [label, overrides] of [
    ['two pending Dependencies, each in its own pile', { result: two, bases: { 'w-299': ready, 'w-298': ready } }],
    ['two pending Dependencies, one of them out of the pile', { result: two, bases: { 'w-299': { ...ready, below: 'w-297' }, 'w-298': ready } }],
    ['an external Dependency (an issue whose pull request a person opened included)', { result: external }],
    ['an own Dependency of another repository', { bases: { 'w-299': { ...ready, repositoryId: 4 } } }],
    ['a Base without its own pull request', { bases: { 'w-299': { ...ready, pullRequest: null } } }],
    ['a Base not ready for human review', { bases: { 'w-299': { ...ready, ready: false } } }],
    ['a Base no longer open', { bases: { 'w-299': { ...ready, open: false } } }],
    ['a Base whose record is missing', { bases: {} }],
    ['a satisfied evaluation', { result: evaluate(observe([])) }],
  ] as const)
    assert.equal(stacking(overrides), null, label);
});

test('once a Work started stacked, the Base back to draft or not ready keeps it stacked', () => {
  assert.equal(stacking({ bases: { 'w-299': { ...ready, ready: false } }, started: true })?.work_id, 'w-299');
});

test('with several pending Dependencies in the same pile, a Work stacks over the highest one, which must be ready', () => {
  const result = evaluate(observe([dependency(298), dependency(299)]), { [key(298)]: own('w-298'), [key(299)]: own('w-299') });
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
        const work_id = own[item.ticket!.split(':').at(-1)!];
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
    label: 'PAG-299',
    url: 'https://equipe.atlassian.net/browse/PAG-299',
    pullRequest: 310,
    branch: 'factory/299-base',
  });
  assert.equal(stackBaseLabel(base!), 'PAG-299', 'a Card is named by its key');
  assert.equal(stackBaseLabel({ number: 299 } as never), '#299', 'a Base recorded before its label, by its issue number');
  assert.equal(stackBaseLabel({ key: 'PAG-299', number: 70299 } as never), 'PAG-299', 'or by its Card key');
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
  assert.deepEqual([found?.label, found?.pullRequest], ['PAG-299', 310]);
});

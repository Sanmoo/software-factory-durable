import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  dependencyImpedimentCodes,
  dependencyImpediments,
  deliveriesOwed,
  dependenciesMayHaveChanged,
  dispatchBlockers,
  notPublishableImpediment,
  evaluateDependencies,
  inconclusiveOwner,
  ownCycleFor,
  baseOfOthers,
  pileMoveStop,
  selectNext,
  trunkPlace,
  stackBase,
  stackedBase,
  startable,
  startBranch,
  type BaseFacts,
  type OwnCycle,
  type OwnCycleFacts,
} from '../../src/control/rules/dependencies.js';
import type { DependencyObservation, DependencyObservationProblem, ObservedDependency } from '../../src/issue-tracker/index.js';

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
  access: [],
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
    ['satisfied', [{ ticket: key(2), url: url(2), label: '#2', done: true, classification: 'external', work_id: null, satisfied: true, code: null }]],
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
      result.blockers.map(blocker => [blocker.classification, blocker.satisfied, blocker.code]),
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
  // Not even facts filed under the text 'null' make a Dependency without a Ticket own.
  const unidentified = evaluate(observe([dependency(2, false, { ticket: null })]), {
    [key(2)]: { source: 'missing', work_id: 'w' },
    null: { source: 'missing', work_id: 'w' },
  });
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
        result.blockers.map(item => [item.classification, item.work_id, item.satisfied, item.code]),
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
    assert.deepEqual(
      result.blockers.map(item => [item.work_id, item.satisfied]),
      [['w', false]],
    );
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
  // Only a delivered cycle with its merge confirmed is a merged pull request; any other cycle just asks for Done.
  for (const applicable of [cycle('open'), cycle('open', true), cycle('delivered')]) {
    const working = evaluate(observe([dependency(2)]), own(applicable));
    assert.equal(working.reasons[0]!.nextStep, `Own blocker Ticket #2 (${url(2)}, Work w, cycle 1) must be ${doneStep}.`, applicable.result);
    assert.deepEqual(
      working.blockers.map(item => [item.work_id, item.satisfied]),
      [['w', false]],
    );
  }
  // Known own Ticket without its record: never reclassified as external, held even when Done or of unknown status.
  for (const status of [true, false, null]) {
    const missing = evaluate(observe([dependency(2, status)]), { [key(2)]: { source: 'missing', work_id: 'w9' } });
    assert.deepEqual([missing.conclusion, codes(missing)], ['pending', ['OWN_CYCLE_MEMORY_MISSING']], String(status));
    assert.deepEqual(
      missing.blockers.map(item => [item.classification, item.work_id, item.satisfied]),
      [['own', 'w9', false]],
    );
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
      result.blockers.map(item => [item.label, item.satisfied, item.code]),
      [
        ['#2', false, 'DEPENDENCY_STATUS_UNKNOWN'],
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

test('a pending Dependency waits for nobody, unless an own blocker has no cycle memory: then the operator inspects it, still held', () => {
  const owner = (...pending: string[]) =>
    dependencyImpediments({ reasons: pending.map(code => ({ code, url: `u/${code}`, nextStep: 'p' })) }, 'now').map(item => [item.code, item.owner]);
  for (const code of ['EXTERNAL_BLOCKER_NOT_DONE', 'OWN_TICKET_NOT_DONE', 'OWN_CYCLE_OPEN'])
    assert.deepEqual(owner(code), [['DEPENDENCY_PENDING', 'none']], code);
  assert.deepEqual(owner('OWN_CYCLE_MEMORY_MISSING'), [['DEPENDENCY_PENDING', 'operator']]);
  assert.deepEqual(owner('EXTERNAL_BLOCKER_NOT_DONE', 'OWN_CYCLE_MEMORY_MISSING'), [['DEPENDENCY_PENDING', 'operator']], 'any reason without memory');
  // From the evaluation: an own Done blocker whose cycle record and memory are gone.
  const missing = evaluate(observe([dependency(2, true), dependency(3)]), { [key(2)]: { source: 'missing', work_id: 'w9' } });
  assert.deepEqual(
    dependencyImpediments(missing, 'now').map(item => [item.code, item.owner]),
    [['DEPENDENCY_PENDING', 'operator']],
  );
  // A stacked Work is not held, so nobody is asked to inspect.
  assert.deepEqual(dependencyImpediments({ ...missing, stackedOn: { work_id: 'w9', label: '#2', url: url(2), pullRequest: 1, branch: 'b' } }, 'now'), []);
});

test('every unsatisfied blocker code is a pending dependency and anything else is inconclusive, each named in its impediment', () => {
  assert.deepEqual(
    [...dependencyImpedimentCodes],
    ['DEPENDENCIES_NOT_EVALUATED', 'DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE', 'STACK_BASE_MISSING_DEPENDENCY'],
  );
  const pendingCodes = ['EXTERNAL_BLOCKER_NOT_DONE', 'OWN_TICKET_NOT_DONE', 'OWN_CYCLE_OPEN', 'OWN_CYCLE_MEMORY_MISSING'];
  const result = {
    reasons: [
      ...pendingCodes.map(code => ({ code, url: `u/${code}`, nextStep: 'p' })),
      { code: 'EXTERNAL_BLOCKER_NOT_DONE', nextStep: 'p' },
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
      owner: 'operator',
      nextStep: `Waiting for native blockers: ${pendingCodes.map(code => `u/${code} (${code})`).join(', ')}, blocker (EXTERNAL_BLOCKER_NOT_DONE). Polling re-evaluates; no second approval is needed.`,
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
const ready: BaseFacts = {
  repositoryId: 3,
  open: true,
  delivered: false,
  branch: 'factory/299-base',
  pullRequest: { number: 310, branch: 'factory/299-base' },
  ready: true,
  below: null,
};
const placing = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) =>
  stackBase({
    result: evaluate(observe([dependency(299)]), { [key(299)]: own('w-299') }),
    repositoryId: 3,
    bases: { 'w-299': ready },
    started: false,
    startedOver: [],
    ...overrides,
  });
/** The Base the Work stacks over, if the rule stacks it. */
const stacking = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) => {
  const place = placing(overrides);
  return place && 'stackedOn' in place ? place.stackedOn : null;
};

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
  assert.equal(startable({ conclusion: 'pending', reasons: [] }), false);
  assert.equal(startBranch({ repository: { base: 'main' }, dependencies: { latest: result } }), 'factory/299-base', 'it starts over its Base');
  assert.equal(startBranch({ repository: { base: 'main' }, dependencies: { latest: { stackedOn: undefined } } }), 'main');
  const retargeted = { repository: { base: 'main' }, dependencies: { latest: result }, stack: { base: 'w-300' }, publication: { base: 'factory/300-top' } };
  assert.equal(startBranch(retargeted), 'factory/300-top', 'on a stack, over the branch its pull request targets');
  assert.equal(startable({ conclusion: 'satisfied', reasons: [] }), true);
  assert.equal(startable({ conclusion: 'inconclusive', stackedOn: base!, reasons: [] }), false);
});

/** Why the rule did not stack the Work, if it says so. */
const refusal = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) => {
  const place = placing(overrides);
  return place && 'notStacked' in place ? place.notStacked.code : null;
};

test('a Work waits for the merge when its Dependencies do not allow stacking, and the rule says why', () => {
  const two = evaluate(observe([dependency(299), dependency(298)]), { [key(299)]: own('w-299'), [key(298)]: own('w-298') });
  const external = evaluate(observe([dependency(299)]));
  for (const [label, overrides, code] of [
    ['two pending Dependencies, each in its own pile', { result: two, bases: { 'w-299': ready, 'w-298': ready } }, 'NOT_ONE_PILE'],
    [
      'two pending Dependencies, one of them out of the pile',
      { result: two, bases: { 'w-299': { ...ready, below: 'w-297' }, 'w-298': ready } },
      'NOT_ONE_PILE',
    ],
    ['an external Dependency (an issue whose pull request a person opened included)', { result: external }, 'DEPENDENCY_NOT_LINKED'],
    ['an own Dependency of another repository', { bases: { 'w-299': { ...ready, repositoryId: 4 } } }, 'BASE_OTHER_REPOSITORY'],
    ['a Base without its own pull request', { bases: { 'w-299': { ...ready, pullRequest: null } } }, 'BASE_NOT_PUBLISHED'],
    ['a Base not ready for human review', { bases: { 'w-299': { ...ready, ready: false } } }, 'BASE_NOT_READY'],
    ['a Base no longer open', { bases: { 'w-299': { ...ready, open: false } } }, 'BASE_NOT_OPEN'],
    ['a Base whose record is missing', { bases: {} }, 'BASE_NOT_OPEN'],
    ['a satisfied evaluation', { result: evaluate(observe([])) }, null],
    ['an inconclusive evaluation', { result: evaluate(observe([dependency(299)], [problem('read')]), { [key(299)]: own('w-299') }) }, null],
    [
      'an own Dependency over an external one of the same pile, even an external one that names a Work',
      {
        result: {
          conclusion: 'pending',
          blockers: [
            { ticket: key(299), url: url(299), label: '#299', classification: 'own', work_id: 'w-299', satisfied: false },
            { ticket: key(298), url: url(298), label: '#298', classification: 'external', work_id: 'w-298', satisfied: false },
          ],
        },
        bases: { 'w-299': { ...ready, below: 'w-298' }, 'w-298': ready },
      },
      'DEPENDENCY_NOT_LINKED',
    ],
  ] as const) {
    assert.equal(stacking(overrides), null, label);
    assert.equal(refusal(overrides), code, label);
  }
});

test('when several conditions fail, the reason is the first one in the order the rule decides', () => {
  const external = evaluate(observe([dependency(299), dependency(5)]), { [key(299)]: own('w-299') });
  for (const [label, overrides, code] of [
    ['an external Dependency beside a Base not open', { result: external, bases: { 'w-299': { ...ready, open: false } } }, 'DEPENDENCY_NOT_LINKED'],
    ['a Base not open, of another repository', { bases: { 'w-299': { ...ready, open: false, repositoryId: 4 } } }, 'BASE_NOT_OPEN'],
    ['a Base not published, of another repository', { bases: { 'w-299': { ...ready, pullRequest: null, repositoryId: 4 } } }, 'BASE_NOT_PUBLISHED'],
    ['a Base of another repository, not ready', { bases: { 'w-299': { ...ready, repositoryId: 4, ready: false } } }, 'BASE_OTHER_REPOSITORY'],
  ] as const)
    assert.equal(refusal(overrides), code, label);
});

test('a satisfied Dependency does not keep a Work from stacking on its pending one, whatever its tracker', () => {
  const result = evaluate(observe([dependency(5, true), dependency(299)]), { [key(299)]: own('w-299') });
  assert.equal(stacking({ result })?.work_id, 'w-299');
});

test('a pile whose records loop back is walked once: the Work still stacks over a Base of that pile', () => {
  const result = evaluate(observe([dependency(298), dependency(299)]), { [key(298)]: own('w-298'), [key(299)]: own('w-299') });
  const bases = { 'w-298': { ...ready, below: 'w-299' }, 'w-299': { ...ready, below: 'w-298' } };
  assert.equal(stacking({ result, bases })?.work_id, 'w-298');
});

test('the Work below in the pile is the recorded Base once on a stack, else the Base it started over, else none', () => {
  const latest = { stackedOn: { work_id: 'w-299', label: '#299', url: url(299), pullRequest: 310, branch: 'factory/299-base' } };
  assert.equal(stackedBase({ stack: { base: 'w-300' }, dependencies: { latest } }), 'w-300');
  assert.equal(stackedBase({ dependencies: { latest } }), 'w-299');
  for (const work of [{}, { stack: null, dependencies: null }, { dependencies: { latest: null } }, { dependencies: { latest: {} } }])
    assert.equal(stackedBase(work), null, JSON.stringify(work));
});

test('an Execution starts over the branch its pull request targets only once on a stack, else over its Base, else the trunk', () => {
  const repository = { base: 'main' };
  const latest = { stackedOn: { work_id: 'w-299', label: '#299', url: url(299), pullRequest: 310, branch: 'factory/299-base' } };
  assert.equal(startBranch({ repository, publication: { base: 'factory/300-top' }, dependencies: { latest } }), 'factory/299-base', 'not on a stack');
  assert.equal(startBranch({ repository, stack: { base: 'w-300' }, publication: null }), 'main', 'on a stack, before its pull request');
  for (const dependencies of [undefined, null, { latest: null }]) assert.equal(startBranch({ repository, dependencies }), 'main', String(dependencies));
});

test('once the delivery of its Base released it, an Execution of the Work starts over the trunk, never over the deleted branch of that Base', () => {
  const repository = { base: 'main' };
  const latest = { released: { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(299)] } };
  assert.equal(startBranch({ repository, publication: { base: 'factory/299-base' }, dependencies: { latest } }), 'main', 'without a pull request');
  assert.equal(
    startBranch({ repository, stack: { base: 'w-299' }, publication: { base: 'factory/299-base' }, dependencies: { latest } }),
    'main',
    'with its pull request still on the Base in the record',
  );
});

test('once a Work started stacked, the Base back to draft or not ready keeps it stacked', () => {
  assert.equal(stacking({ bases: { 'w-299': { ...ready, ready: false } }, started: true })?.work_id, 'w-299');
});

test('a Work published over the trunk stacks on its Dependency without waiting for the Base to be ready; every other condition holds as for a new one', () => {
  assert.equal(stacking({ bases: { 'w-299': { ...ready, ready: false } }, published: true })?.work_id, 'w-299', 'a Base not ready');
  const two = evaluate(observe([dependency(299), dependency(298)]), { [key(299)]: own('w-299'), [key(298)]: own('w-298') });
  const lower: BaseFacts = { ...ready, pullRequest: { number: 309, branch: 'factory/298-base' }, ready: false };
  assert.equal(stacking({ result: two, bases: { 'w-298': lower, 'w-299': { ...ready, below: 'w-298' } }, published: true })?.pullRequest, 310, 'the highest');
  for (const [label, overrides, code] of [
    ['two piles', { result: two, bases: { 'w-299': ready, 'w-298': ready } }, 'NOT_ONE_PILE'],
    ['an external Dependency', { result: evaluate(observe([dependency(299)])) }, 'DEPENDENCY_NOT_LINKED'],
    ['a Base of another repository', { bases: { 'w-299': { ...ready, repositoryId: 4 } } }, 'BASE_OTHER_REPOSITORY'],
    ['a Base without its own pull request', { bases: { 'w-299': { ...ready, pullRequest: null } } }, 'BASE_NOT_PUBLISHED'],
    ['a Base no longer open', { bases: { 'w-299': { ...ready, open: false } } }, 'BASE_NOT_OPEN'],
  ] as const)
    assert.equal(refusal({ ...overrides, published: true }), code, label);
});

test('a published Work whose own pile could not be moved onto its Dependency does not stack: it waits, held by that Dependency', () => {
  assert.equal(refusal({ published: true, pileNotMoved: true }), 'PILE_NOT_MOVED');
  assert.equal(stacking({ published: true, pileNotMoved: false })?.work_id, 'w-299', 'moved, or never refused');
  assert.equal(
    refusal({ published: true, pileNotMoved: true, bases: { 'w-299': { ...ready, pullRequest: null } } }),
    'BASE_NOT_PUBLISHED',
    'the first condition that fails',
  );
});

test('an Execution of a Work published over the trunk and not on a stack yet starts over the trunk, whatever Base it may stack on', () => {
  const repository = { base: 'main' };
  const latest = { stackedOn: { work_id: 'w-299', label: '#299', url: url(299), pullRequest: 310, branch: 'factory/299-base' } };
  assert.equal(startBranch({ repository, publication: { state: 'published', base: 'main' }, dependencies: { latest } }), 'main');
  assert.equal(startBranch({ repository, publication: { state: 'awaiting-discovery', base: 'main' }, dependencies: { latest } }), 'factory/299-base');
  assert.equal(
    startBranch({ repository, publication: { state: 'published', base: 'factory/299-base' }, dependencies: { latest } }),
    'factory/299-base',
    'over its Base',
  );
  const moved = { repository, stack: { base: 'w-299' }, publication: { state: 'published', base: 'factory/299-base' }, dependencies: { latest } };
  assert.equal(startBranch(moved), 'factory/299-base', 'once moved, over the branch its pull request targets');
});

test('with several pending Dependencies in the same pile, a Work stacks over the highest one, which must be ready', () => {
  const result = evaluate(observe([dependency(298), dependency(299)]), { [key(298)]: own('w-298'), [key(299)]: own('w-299') });
  const lower: BaseFacts = { ...ready, pullRequest: { number: 309, branch: 'factory/298-base' }, ready: false };
  const bases = { 'w-298': lower, 'w-299': { ...ready, below: 'w-298' } };
  assert.equal(stacking({ result, bases })?.pullRequest, 310, 'over the highest, though the lower one is not ready');
  assert.equal(stacking({ result, bases: { ...bases, 'w-299': { ...bases['w-299'], ready: false } } }), null, 'the highest not ready: it waits');
  assert.equal(refusal({ result, bases: { ...bases, 'w-299': { ...bases['w-299'], ready: false } } }), 'BASE_NOT_READY');
  const between = { ...bases, 'w-299': { ...ready, below: 'w-300' }, 'w-300': { ...ready, below: 'w-298' } };
  assert.equal(stacking({ result, bases: between })?.work_id, 'w-299', 'a sibling between them in the pile still makes one pile');
});

/** #298 Done and delivered on the trunk, #299 pending with its pull request ready: the pile of #299 may have left the trunk before #298 merged. */
const trunkDependency = evaluate(observe([dependency(298, true), dependency(299)]), {
  [key(298)]: { source: 'work', applicable: { work_id: 'w-298', cycle: 1, result: 'delivered', mergeConfirmed: true }, previousCycles: [] },
  [key(299)]: own('w-299'),
});
const lacking = { code: 'STACK_BASE_MISSING_DEPENDENCY', dependency: { label: '#298', url: url(298) } } as const;

test('a Work does not stack over a Base that lacks the delivery of a Dependency already satisfied on the trunk, and the rule names that Dependency', () => {
  assert.deepEqual(
    trunkDependency.blockers.map(item => [item.label, item.satisfied]),
    [
      ['#298', true],
      ['#299', false],
    ],
  );
  assert.deepEqual(placing({ result: trunkDependency, delivered: { 'w-298': 'missing' } }), { notStacked: lacking });
  assert.equal(stacking({ result: trunkDependency, delivered: { 'w-298': 'missing' } }), null);
  assert.deepEqual(
    placing({ result: trunkDependency, delivered: { 'w-298': 'contained' } }),
    placing({ result: trunkDependency }),
    'with the Base holding it: as today',
  );
  assert.equal(stacking({ result: trunkDependency, delivered: { 'w-298': 'contained' } })?.work_id, 'w-299');
  assert.equal(stacking({ result: trunkDependency })?.work_id, 'w-299', 'a delivery with no merge commit known has nothing to check');
});

test('a Base whose delivery could not be read does not let the Work start: the wait says the read was inconclusive, and a missing one prevails', () => {
  assert.deepEqual(placing({ result: trunkDependency, delivered: { 'w-298': 'unread' } }), { notStacked: { ...lacking, unread: true } });
  const two = evaluate(observe([dependency(297, true), dependency(298, true), dependency(299)]), {
    [key(297)]: { source: 'work', applicable: { work_id: 'w-297', cycle: 1, result: 'delivered', mergeConfirmed: true }, previousCycles: [] },
    [key(298)]: { source: 'work', applicable: { work_id: 'w-298', cycle: 1, result: 'delivered', mergeConfirmed: true }, previousCycles: [] },
    [key(299)]: own('w-299'),
  });
  assert.deepEqual(placing({ result: two, delivered: { 'w-297': 'unread', 'w-298': 'missing' } }), { notStacked: lacking });
  assert.deepEqual(placing({ result: two, delivered: { 'w-297': 'contained', 'w-298': 'contained' } }), placing({ result: two }));
});

test('the wait for the delivery shows as an Impediment that holds the dispatch, names the Dependency and the next step, and never starts the Work', () => {
  for (const [label, notStacked, said] of [
    ['missing', lacking, /does not contain the delivery of its Dependency #298 \(https:\/\/github.com\/acme\/project\/issues\/298\)/],
    ['unread', { ...lacking, unread: true }, /could not be read.*never starts/],
  ] as const) {
    const evaluation = { ...trunkDependency, notStacked };
    const impediments = dependencyImpediments(evaluation, 'now').filter(item => item.code === 'STACK_BASE_MISSING_DEPENDENCY');
    assert.equal(impediments.length, 1, label);
    assert.match(impediments[0]!.nextStep, said, label);
    assert.match(impediments[0]!.nextStep, /no Execution and no Question/, label);
    assert.equal(impediments[0]!.owner, 'none', label);
    assert.equal(startable(evaluation), false, label);
    assert.deepEqual(
      dispatchBlockers({ impediments, evaluation: { attemptId: 'a', conclusion: 'pending' }, currentAttempt: 'a' }),
      ['STACK_BASE_MISSING_DEPENDENCY'],
      label,
    );
  }
  assert.ok((dependencyImpedimentCodes as readonly string[]).includes('STACK_BASE_MISSING_DEPENDENCY'));
  assert.deepEqual(
    dependencyImpediments({ ...trunkDependency, notStacked: { code: 'BASE_NOT_READY' } }, 'now').map(item => item.code),
    ['DEPENDENCY_PENDING'],
    'any other reason not to stack stays a diagnostic',
  );
});

test('the delivery a Base must hold is owed by a Work that did not join a stack nor publish over the trunk, and by satisfied own Dependencies only', () => {
  assert.deepEqual(
    deliveriesOwed({ result: trunkDependency }).map(item => item.label),
    ['#298'],
  );
  assert.deepEqual(deliveriesOwed({ result: trunkDependency, joined: true }), [], 'on a stack, GitHub moves the pile');
  assert.deepEqual(deliveriesOwed({ result: trunkDependency, published: true }), [], 'published over the trunk, it holds it');
  assert.deepEqual(
    deliveriesOwed({ result: evaluate(observe([dependency(298, true), dependency(299)]), { [key(299)]: own('w-299') }) }),
    [],
    'an external one',
  );
  assert.equal(stacking({ result: trunkDependency, delivered: { 'w-298': 'missing' }, joined: true })?.work_id, 'w-299');
  assert.equal(stacking({ result: trunkDependency, delivered: { 'w-298': 'missing' }, published: true })?.work_id, 'w-299');
  assert.deepEqual(
    placing({ result: trunkDependency, delivered: { 'w-298': 'missing' }, bases: { 'w-299': { ...ready, ready: false } } }),
    { notStacked: { code: 'BASE_NOT_READY' } },
    'the first condition that failed in the order the rule decides',
  );
});

const delivered: BaseFacts = { ...ready, open: false, delivered: true };
/** #300 started stacked over #299, now Delivered with its Ticket not Done; #299 itself was stacked over #298. */
const releasing = (overrides: Partial<Parameters<typeof stackBase>[0]> = {}) =>
  placing({
    bases: { 'w-299': delivered },
    started: true,
    startedOver: ['factory/299-base'],
    ...overrides,
  });

test('the delivery of the Base releases the Work that started stacked over it, without satisfying the Dependency', () => {
  const place = releasing();
  assert.deepEqual(place, { released: { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(299)] } });
  const result = { ...evaluate(observe([dependency(299)]), { [key(299)]: own('w-299') }), ...place };
  assert.deepEqual([result.conclusion, codes(result)], ['pending', ['OWN_TICKET_NOT_DONE']], 'the Dependency stays pending, with its next step');
  assert.deepEqual(dependencyImpediments(result, 'now'), [], 'it holds the Work no longer');
  assert.equal(startable(result), true);
  assert.equal(startBranch({ repository: { base: 'main' }, dependencies: { latest: result } }), 'main', 'it starts over the trunk');
  assert.deepEqual(
    releasing({ startedOver: ['factory/1-other', 'factory/299-base'], started: false }),
    place,
    'an earlier Execution started over the Base: later ones over the trunk keep it released',
  );
});

test('the delivery of the Base releases the pending Dependencies of its whole pile, and only those', () => {
  const two = evaluate(observe([dependency(298), dependency(299)]), { [key(298)]: own('w-298'), [key(299)]: own('w-299') });
  const pile = { 'w-299': { ...delivered, below: 'w-298' }, 'w-298': { ...delivered, branch: 'factory/298-base' } };
  const place = releasing({ result: two, bases: pile });
  assert.deepEqual(place, { released: { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(298), key(299)] } }, 'the one below too');
  assert.deepEqual(dependencyImpediments({ ...two, ...place }, 'now'), []);
  // A Dependency linked after the start, out of the pile, still holds the Work: an own one and an external one.
  for (const [label, result, bases] of [
    ['own, out of the pile', two, { 'w-299': delivered, 'w-298': { ...delivered, branch: 'factory/298-base' } }],
    ['external', evaluate(observe([dependency(298), dependency(299)]), { [key(299)]: own('w-299') }), { 'w-299': delivered }],
  ] as const) {
    const outside = releasing({ result, bases });
    assert.deepEqual(outside, { released: { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(299)] } }, label);
    const evaluation = { ...result, ...outside };
    const impediments = dependencyImpediments(evaluation, 'now');
    assert.deepEqual(
      impediments.map(item => item.code),
      ['DEPENDENCY_PENDING'],
      label,
    );
    assert.match(impediments[0]!.nextStep, /issues\/298 /, label);
    assert.doesNotMatch(impediments[0]!.nextStep, /issues\/299 /, label);
    assert.equal(startable(evaluation), false, label);
  }
});

test('the delivery of the Base releases a Work moved onto its pile from the trunk once it joined the stack, though it never started over it', () => {
  const moved = { started: false, startedOver: [], published: false };
  assert.deepEqual(releasing({ ...moved, joined: true }), { released: { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(299)] } });
  assert.deepEqual(releasing({ ...moved, joined: false }), { notStacked: { code: 'BASE_NOT_OPEN' } }, 'only retargeted: it waits for the Done');
  assert.deepEqual(
    releasing({ ...moved, joined: true, bases: { 'w-299': { ...delivered, repositoryId: 4 } } }),
    { notStacked: { code: 'BASE_NOT_OPEN' } },
    'a Base of another repository',
  );
});

test('a Work that did not start stacked over the delivered Base waits for its Done', () => {
  for (const [label, overrides] of [
    ['never started', { started: false, startedOver: [] }],
    ['started over another branch', { startedOver: ['factory/1-other'] }],
    ['a Base closed without merge', { bases: { 'w-299': { ...delivered, delivered: false } } }],
    ['a Base without a branch', { bases: { 'w-299': { ...delivered, branch: null } } }],
    ['a Base of another repository', { bases: { 'w-299': { ...delivered, repositoryId: 4 } } }],
    ['a Base whose record is missing', { bases: {} }],
    ['an external Dependency', { result: evaluate(observe([dependency(299)])) }],
    [
      'an external Dependency that names a Work',
      {
        result: {
          conclusion: 'pending',
          blockers: [{ ticket: key(299), url: url(299), label: '#299', classification: 'external', work_id: 'w-299', satisfied: false }],
        },
      },
    ],
    [
      'a satisfied own Dependency, beside a pending one out of its pile',
      {
        result: {
          conclusion: 'pending',
          blockers: [
            { ticket: key(299), url: url(299), label: '#299', classification: 'own', work_id: 'w-299', satisfied: true },
            { ticket: key(298), url: url(298), label: '#298', classification: 'own', work_id: 'w-298', satisfied: false },
          ],
        },
        bases: { 'w-299': delivered, 'w-298': { ...ready, open: false } },
      },
    ],
    ['a satisfied evaluation', { result: evaluate(observe([])) }],
    ['an inconclusive evaluation', { result: evaluate(observe([dependency(299)], [problem('read')]), { [key(299)]: own('w-299') }) }],
  ] as const) {
    const place = releasing(overrides);
    assert.equal(place && 'released' in place ? place : null, null, label);
  }
  const waiting = evaluate(observe([dependency(299)]), { [key(299)]: own('w-299') });
  assert.deepEqual(
    dependencyImpediments(waiting, 'now').map(item => item.code),
    ['DEPENDENCY_PENDING'],
    'neither stacked nor released, it is held',
  );
  assert.equal(startable(waiting), false);
});

test('a release without a holding reason left lets the Work start; one with any, or another conclusion, does not', () => {
  const released = { work_id: 'w-299', label: '#299', url: url(299), tickets: [key(299)] };
  assert.equal(startable({ conclusion: 'pending', released, reasons: [] }), true);
  assert.equal(startable({ conclusion: 'pending', released, reasons: [{ code: 'OWN_TICKET_NOT_DONE', ticket: null }] }), false, 'a reason without a ticket');
  assert.equal(startable({ conclusion: 'pending', released, reasons: [{ code: 'OWN_TICKET_NOT_DONE', ticket: key(298) }] }), false);
  assert.equal(startable({ conclusion: 'pending', released, reasons: [{ code: 'OTHER', ticket: key(298) }] }), true, 'only satisfaction codes hold');
  assert.equal(startable({ conclusion: 'inconclusive', released, reasons: [] }), false);
  assert.equal(startable({ conclusion: 'pending', reasons: [] }), false, 'pending with no Base at all');
});

test('a published Work is read again only when the listing summary differs from the one its last evaluation saw, is unreadable or was never seen', () => {
  const read = (value: string) => ({ kind: 'read' as const, value });
  assert.equal(dependenciesMayHaveChanged(read('1/1'), read('1/1')), false, 'equal');
  assert.equal(dependenciesMayHaveChanged(read('1/2'), read('1/1')), true, 'different');
  assert.equal(dependenciesMayHaveChanged({ kind: 'absent' }, read('1/1')), true, 'absent from the listing');
  assert.equal(dependenciesMayHaveChanged({ kind: 'unreadable' }, read('1/1')), true, 'unreadable in the listing');
  assert.equal(dependenciesMayHaveChanged(read('1/1'), undefined), true, 'never seen');
  assert.equal(dependenciesMayHaveChanged(read('1/1'), { kind: 'absent' }), true, 'the last evaluation saw none');
  assert.equal(dependenciesMayHaveChanged({ kind: 'absent' }, { kind: 'absent' }), false, 'absent again: a Ticket that never had a Dependency');
  assert.equal(dependenciesMayHaveChanged({ kind: 'absent' }, undefined), true, 'absent, never seen');
  assert.equal(dependenciesMayHaveChanged({ kind: 'unreadable' }, { kind: 'unreadable' }), true, 'unreadable again');
  assert.equal(dependenciesMayHaveChanged({ kind: 'absent' }, { kind: 'unreadable' }), true, 'absent after unreadable');
});

test('a Work is the Base of others while an open Work stands on it, recorded on a stack or stacked over it', () => {
  const latest = { stackedOn: { work_id: 'w-299', label: '#299', url: url(299), pullRequest: 310, branch: 'factory/299-base' } };
  assert.equal(baseOfOthers('w-299', [{ result: 'open', dependencies: { latest } }]), true, 'stacked over it');
  assert.equal(baseOfOthers('w-299', [{ result: 'open', stack: { base: 'w-299' } }]), true, 'on a stack above it');
  assert.equal(baseOfOthers('w-299', [{ result: 'delivered', stack: { base: 'w-299' } }]), false, 'no longer open');
  assert.equal(baseOfOthers('w-299', [{ result: 'open', stack: { base: 'w-300' } }, { result: 'open' }]), false, 'over another Work');
  assert.equal(
    baseOfOthers('w-299', [
      { result: 'open', stack: { base: 'w-300' } },
      { result: 'open', stack: { base: 'w-299' } },
    ]),
    true,
    'one of them',
  );
});

test("a Work published over the trunk enters its Dependency's pile alone, moves its own pile there, or does not stack when a person's pull request is in it", () => {
  const own = (pullRequest: number) => pullRequest !== 99;
  assert.deepEqual(trunkPlace({ pullRequest: 11, pile: null, own }), { place: 'enter' }, 'no pile of its own');
  assert.deepEqual(trunkPlace({ pullRequest: 11, pile: [11, 12, 13], own }), { place: 'move', pile: [11, 12, 13] }, 'its own pile');
  for (const pile of [
    [11, 99],
    [99, 11, 12],
    [12, 11],
  ])
    assert.deepEqual(trunkPlace({ pullRequest: 11, pile, own }), { place: 'not-stacked', code: 'PILE_HAS_PERSON_PULL_REQUEST' }, `${pile}`);
});

test('a move of a pile refused before the unstack applied is tried again; a locked stack or a move stopped after it stops the Work', () => {
  const failure = (kind: 'known-failure' | 'unknown', code: string, step: 'unstack' | 'base', left?: number[]) => ({
    kind,
    code,
    step,
    ...(left ? { left } : {}),
  });
  assert.equal(pileMoveStop(failure('known-failure', 'GITHUB_RATE_LIMITED', 'unstack')), null, 'nothing changed');
  assert.deepEqual(pileMoveStop(failure('known-failure', 'STACK_LOCKED', 'unstack', [11])), { code: 'PILE_LOCKED', left: [11] });
  assert.deepEqual(pileMoveStop(failure('known-failure', 'STACK_LOCKED', 'unstack')), { code: 'PILE_LOCKED' });
  assert.deepEqual(pileMoveStop(failure('unknown', 'GITHUB_WRITE_FAILED', 'unstack')), { code: 'PILE_MOVE_FAILED', step: 'unstack' }, 'may have applied');
  for (const kind of ['known-failure', 'unknown'] as const)
    assert.deepEqual(pileMoveStop(failure(kind, 'GITHUB_QUERY_FAILED', 'base')), { code: 'PILE_MOVE_FAILED', step: 'base' }, `${kind} after the unstack`);
});

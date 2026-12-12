import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arrangedByPerson, pileStop, rightAbove, sameStop, stackStopImpediment, stackStopStep, type PileWork } from '../../src/control/rules/stack-stops.js';
import { impediment } from '../../src/control/rules/impediment-owner.js';
import { noticesDue, type NoticeFacts } from '../../src/control/rules/notices.js';
import type { StackStop } from '../../src/control/types.js';

// Rule level: a Stacked Work stops when a Work below it in its pile was closed without merge or cancelled, and the Notice of each stop.
const at = '2026-12-05T10:00:00.000Z';
/** Work `n` with pull request `#(n + 6)` on branch `factory/n`, over the trunk or stacked over `over`. */
const work = (n: number, change: Partial<PileWork> & { over?: number; joinedOver?: number } = {}): PileWork => {
  const { over, joinedOver, ...rest } = change;
  return {
    work_id: `w${n}`,
    result: 'open',
    ticket: { tracker: 'github', repositoryId: 3, issueId: 7000 + n, number: n },
    repository: { base: 'main' },
    branch: `factory/${n}`,
    publication: { pullRequest: { number: n + 6 } },
    execution: { request: { base: over ? `factory/${over}` : 'main' } },
    ...(joinedOver ? { stack: { base: `w${joinedOver}` } } : {}),
    ...rest,
  };
};
const pile = (...changes: Partial<Record<number, Partial<PileWork>>>[]) => {
  const merged = Object.assign({}, ...changes) as Record<number, Partial<PileWork>>;
  // [1, 2, 3, 4]: #2 joined over #1, #3 joined over #2, #4 started over #1 and joined over #3 (linearized).
  return [
    work(1, merged[1]),
    work(2, { over: 1, joinedOver: 1, ...merged[2] }),
    work(3, { over: 2, joinedOver: 2, ...merged[3] }),
    work(4, { over: 1, joinedOver: 3, ...merged[4] }),
  ];
};
const dependencyOf = (...numbers: number[]) => numbers.map(n => ({ ticket: `github:repository:3:issue:${7000 + n}` }));

test('an open pile stops nothing; a Work over the trunk is never stopped', () => {
  const records = pile();
  for (const each of records) assert.equal(pileStop(each, records, []), null, each.work_id);
});

test('the Work right above a pull request closed without merge stops, naming that pull request and that it is a Dependency', () => {
  const records = pile({ 2: { result: 'closed-unmerged', closure: { pullRequest: 8 } } });
  assert.deepEqual(pileStop(records[2]!, records, dependencyOf(2)), {
    cause: 'base-closed',
    stopped: { work_id: 'w2', ticket: '#2', pullRequest: 8 },
    dependency: true,
  });
});

test('a closed pull request stops every Work above it, also one that only sits above it by the linearization', () => {
  const records = pile({ 2: { result: 'closed-unmerged', closure: { pullRequest: 8 } } });
  assert.deepEqual(pileStop(records[3]!, records, dependencyOf(1)), {
    cause: 'base-closed',
    stopped: { work_id: 'w2', ticket: '#2', pullRequest: 8 },
    dependency: false,
  });
  assert.equal(pileStop(records[0]!, records, []), null, 'the Work below it does not stop');
});

test('a cancelled Work below stops the pile above it', () => {
  const records = pile({ 1: { result: 'cancelled' } });
  assert.deepEqual(pileStop(records[1]!, records, dependencyOf(1)), {
    cause: 'base-cancelled',
    stopped: { work_id: 'w1', ticket: '#1', pullRequest: 7 },
    dependency: true,
  });
});

test('a delivered Work below ends the pile: nothing below it stops the Work', () => {
  const records = pile({ 1: { result: 'cancelled' }, 2: { result: 'delivered' } });
  assert.equal(pileStop(records[2]!, records, []), null);
});

test('a Work not yet on a stack stops on the Base its last Execution started over, even when its evaluation lost that Base', () => {
  const records = [work(1, { result: 'closed-unmerged', closure: { pullRequest: 7 } }), work(2, { over: 1 })];
  assert.equal(pileStop(records[1]!, records, dependencyOf(1))?.stopped.work_id, 'w1');
  const next = work(1, { work_id: 'w1-next', branch: 'factory/1-next' });
  assert.equal(pileStop(records[1]!, [...records, next], dependencyOf(1))?.stopped.work_id, 'w1', 'a new cycle of the Base does not take its place');
});

test('a Jira Card below is a Dependency when the evaluation names its Card by index key', () => {
  const card = (n: number): Partial<PileWork> => ({ ticket: { tracker: 'jira', siteId: 'site-A', issueId: `${70000 + n}`, key: `PAG-${n}` } });
  const records = [work(1, { ...card(1), result: 'cancelled' }), work(2, { ...card(2), over: 1 })];
  const named = [{ ticket: 'jira:site:site-A:issue:70001' }];
  assert.deepEqual(pileStop(records[1]!, records, named), {
    cause: 'base-cancelled',
    stopped: { work_id: 'w1', ticket: 'PAG-1', pullRequest: 7 },
    dependency: true,
  });
  assert.equal(pileStop(records[1]!, records, [{ ticket: 'jira:site:site-A:issue:70010' }])?.dependency, false);
});

test('a pile that loops on itself ends without a stop', () => {
  const records = [work(1, { joinedOver: 2 }), work(2, { joinedOver: 1 })];
  assert.equal(pileStop(records[0]!, records, []), null);
});

test('the same stop keeps its identity; another cause or another Work below is another stop', () => {
  const closed: StackStop = { cause: 'base-closed', stopped: { work_id: 'w2', ticket: '#2', pullRequest: 8 }, dependency: true, since: at };
  assert.ok(sameStop(closed, { ...closed, since: 'later' }));
  assert.ok(!sameStop(closed, { ...closed, stopped: { ...closed.stopped, work_id: 'w1' } }));
  assert.ok(!sameStop(closed, { ...closed, cause: 'base-cancelled' }));
  assert.ok(!sameStop(closed, null));
});

test('a Work stops on the Base its Executions started over, whether the last one is current or past', () => {
  const below = work(1, { result: 'cancelled' });
  const past = work(2, { execution: null, previousExecutions: [{ request: { base: 'factory/1' } }] });
  assert.equal(pileStop(past, [below, past], [])?.stopped.work_id, 'w1');
  const current = work(2, { over: 1, previousExecutions: [{ request: { base: 'main' } }] });
  assert.equal(pileStop(current, [below, current], [])?.stopped.work_id, 'w1');
});

test('a Work that never started, or started over the trunk, has nothing below it', () => {
  const unstarted = work(9, { result: 'cancelled', branch: undefined, execution: null });
  const trunk = work(8, { result: 'cancelled', branch: 'main' });
  const never = work(2, { execution: null });
  assert.equal(pileStop(never, [unstarted, never], []), null);
  const overTrunk = work(2);
  assert.equal(pileStop(overTrunk, [trunk, overTrunk], []), null);
});

test('only the Work whose branch the Execution started over is below it, never another record nor the Work itself', () => {
  const other = work(5, { result: 'cancelled' });
  const records = [other, work(1), work(2, { over: 1 })];
  assert.equal(pileStop(records[2]!, records, []), null);
  const self = work(2, { branch: 'factory/1', over: 1 });
  const previous = work(2, { work_id: 'w2-previous', branch: 'factory/1', result: 'cancelled' });
  assert.equal(pileStop(self, [self, previous], [])?.stopped.work_id, 'w2-previous');
});

test('a Work stopped itself is never its own stop, and a loop below a Work ends without a stop', () => {
  const records = [work(1, { result: 'cancelled', joinedOver: 2 }), work(2, { joinedOver: 1 })];
  assert.equal(pileStop(records[0]!, records, []), null);
  const above = [...records.slice(1), work(1, { joinedOver: 2 }), work(3, { joinedOver: 1 })];
  assert.equal(pileStop(above[2]!, above, []), null);
});

test('the stopped Work names no pull request when it has none, and is a Dependency only when one names it', () => {
  for (const change of [{ publication: null }, { publication: { pullRequest: null } }] as Partial<PileWork>[]) {
    const records = [work(1, { result: 'cancelled', ...change }), work(2, { over: 1 })];
    assert.deepEqual(pileStop(records[1]!, records, []), {
      cause: 'base-cancelled',
      stopped: { work_id: 'w1', ticket: '#1', pullRequest: null },
      dependency: false,
    });
  }
  const records = [work(1, { result: 'cancelled' }), work(2, { over: 1 })];
  assert.equal(pileStop(records[1]!, records, [...dependencyOf(5), ...dependencyOf(1)])?.dependency, true);
  const jira: Partial<PileWork> = { ticket: { tracker: 'jira', siteId: 'site-A', issueId: '70001', key: 'PAG-1' }, result: 'cancelled' };
  const cards = [work(1, jira), work(2, { over: 1 })];
  assert.equal(pileStop(cards[1]!, cards, dependencyOf(5))?.dependency, false, 'a GitHub Dependency does not name the Card');
});

test('the stops of a stack taken apart or of a refused join are the same only with the same pull requests, code and top', () => {
  const unstacked: StackStop = { cause: 'unstacked', pullRequest: 9, basePullRequest: 18, since: at };
  const refused: StackStop = { cause: 'join-refused', code: 'BASE_NOT_STACK_TOP', pullRequest: 9, basePullRequest: 8, top: 12, since: at };
  assert.ok(sameStop(unstacked, { ...unstacked, since: 'later' }));
  assert.ok(sameStop(refused, { ...refused, since: 'later' }));
  assert.ok(!sameStop(unstacked, { ...unstacked, pullRequest: 91, basePullRequest: 8 }));
  assert.ok(!sameStop(unstacked, { ...unstacked, basePullRequest: 19 }));
  assert.ok(!sameStop(refused, { ...refused, code: 'BASE_NOT_IN_STACK' }));
  assert.ok(!sameStop(refused, { ...refused, top: 13 }));
  const closed: StackStop = { cause: 'base-closed', stopped: { work_id: 'w2', ticket: '#2', pullRequest: 8 }, dependency: true, since: at };
  assert.ok(!sameStop(closed, { ...closed, stopped: { work_id: 'w', ticket: '#2', pullRequest: 28 } }));
  assert.ok(!sameStop(null, null));
  assert.ok(!sameStop(undefined, undefined));
});

test('only the joins refused by a stack a person arranged are arranged by a person', () => {
  for (const code of ['BASE_NOT_STACK_TOP', 'BASE_NOT_IN_STACK', 'PULL_REQUEST_IN_ANOTHER_STACK']) assert.equal(arrangedByPerson(code), true, code);
  for (const code of ['', 'STACK_STOPPED', 'BASE_CLOSED']) assert.equal(arrangedByPerson(code), false, code);
  assert.equal(stackStopImpediment, 'STACK_STOPPED');
});

test('a pull request is right above another only when it comes immediately after it in the stack', () => {
  const order = [7, 8, 9];
  const cases: [number, number, boolean][] = [
    [8, 7, true],
    [9, 8, true],
    [9, 7, false],
    [8, 9, false],
    [7, 8, false],
    [10, 9, false],
    [7, 7, false],
  ];
  for (const [pullRequest, base, expected] of cases) assert.equal(rightAbove(order, pullRequest, base), expected, `#${pullRequest} over #${base}`);
  assert.equal(rightAbove([7, 7], 7, 7), false, 'the first occurrence has nothing below it');
});

test('the next step of each stop names the act on GitHub that resumes the Work and the removal of the label that cancels it', () => {
  const cancel = 'removing the admission label cancels it.';
  const stopped = { work_id: 'w2', ticket: '#2', pullRequest: 8 };
  const cases: [StackStop, string][] = [
    [
      { cause: 'base-closed', stopped, dependency: true, since: at },
      `Pull request #8 of #2, below it in its stack, was closed without merge: reopening it resumes this Work; ${cancel}`,
    ],
    [
      { cause: 'base-closed', stopped: { ...stopped, pullRequest: null }, dependency: true, since: at },
      `Pull request #? of #2, below it in its stack, was closed without merge: reopening it resumes this Work; ${cancel}`,
    ],
    [{ cause: 'base-cancelled', stopped, dependency: false, since: at }, `The Work of #2, below it in its stack, was cancelled: ${cancel}`],
    [
      { cause: 'unstacked', pullRequest: 9, basePullRequest: 8, since: at },
      `Pull request #9 was taken off its stack: stacking it right above #8 on GitHub resumes this Work; ${cancel}`,
    ],
    [
      { cause: 'join-refused', code: 'BASE_NOT_IN_STACK', pullRequest: 9, basePullRequest: 8, since: at },
      `Pull request #9 cannot join right above #8 (BASE_NOT_IN_STACK): arranging the stack on GitHub resumes this Work; ${cancel}`,
    ],
  ];
  for (const [stop, step] of cases) assert.equal(stackStopStep(stop), step, stop.cause);
});

const facts = (stackStop: StackStop): NoticeFacts => ({
  result: 'open',
  repository: { repository: 'acme/project', repositoryId: 1, base: 'main' },
  impediments: [impediment({ code: 'STACK_STOPPED', scope: 'work', since: at, nextStep: '' })],
  authorization: {
    source: 'github-rest',
    basis: { repositoryConfigured: true, issueState: 'open', label: { id: 5, name: 'ready-for-agent' } },
    publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
    state: 'authorized',
    observedAt: at,
    tracking: 'labels',
  },
  execution: null,
  told: [],
  stackStop,
});
const cancel = 'Or remove the label `ready-for-agent` from this issue to cancel this Work.';
const noticeOf = (stop: StackStop) => {
  const [notice, ...rest] = noticesDue(facts(stop));
  assert.deepEqual(rest, []);
  return notice!;
};

test('a closed pull request below is noticed to the developer: reopening it resumes, removing the label cancels', () => {
  const stop: StackStop = { cause: 'base-closed', stopped: { work_id: 'w2', ticket: '#2', pullRequest: 8 }, dependency: false, since: at };
  const notice = noticeOf(stop);
  assert.deepEqual([notice.key, notice.code, notice.owner], [`STACK_STOPPED:base-closed:${at}`, 'STACK_STOPPED', 'developer']);
  assert.equal(
    notice.body,
    [
      '**Software Factory notice**',
      '',
      'Pull request #8 of #2, below the pull request of this Work in its stack, was closed without being merged; this Work stopped: no new Execution starts.',
      '#2 is not a Dependency of this Work: it is below it only because the Software Factory lines up the Works over the same Dependency on one stack.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      `Reopen pull request #8 to continue. The Software Factory reads it again on each pass and resumes the Work. ${cancel}`,
    ].join('\n'),
  );
  assert.doesNotMatch(noticeOf({ ...stop, dependency: true }).body, /not a Dependency/);
});

test('a cancelled Work below is noticed: a new cycle of it does not resume this one, removing the label cancels', () => {
  const notice = noticeOf({ cause: 'base-cancelled', stopped: { work_id: 'w1', ticket: '#1', pullRequest: 7 }, dependency: true, since: at });
  assert.match(notice.body, /The Work of #1, with pull request #7 below the pull request of this Work in its stack, was cancelled; this Work stopped/);
  assert.match(notice.body, /A new cycle of #1 does not resume this Work\./);
  assert.ok(notice.body.endsWith('Remove the label `ready-for-agent` from this issue to cancel this Work.'), notice.body);
});

test('a stack undone by a person is noticed: stacking it again resumes; the Software Factory never stacks it again by itself', () => {
  const notice = noticeOf({ cause: 'unstacked', pullRequest: 9, basePullRequest: 8, since: at });
  assert.match(notice.body, /Pull request #9 of this Work was taken off its stack on GitHub, where it was right above pull request #8/);
  assert.match(notice.body, /the Software Factory does not put it back on a stack by itself/);
  assert.match(notice.body, /Put pull request #9 right above #8 on a stack on GitHub to continue\. The Software Factory reads it again on each pass/);
  assert.ok(notice.body.endsWith(cancel));
});

test('a join refused by what a person did on the stack is noticed with the act that arranges it', () => {
  const refused = (code: Extract<StackStop, { cause: 'join-refused' }>['code'], top?: number) =>
    noticeOf({ cause: 'join-refused', code, pullRequest: 9, basePullRequest: 8, ...(top ? { top } : {}), since: at });
  const topOfPerson = refused('BASE_NOT_STACK_TOP', 12);
  assert.equal(topOfPerson.key, `STACK_STOPPED:join-refused:${at}`);
  assert.match(
    topOfPerson.body,
    /its top is pull request #12, which is not a Work of the Software Factory; the Software Factory does not stack over a person's pull request/,
  );
  assert.match(topOfPerson.body, /Take pull request #12 off the top of that stack, or put #9 right above #8 yourself/);
  assert.match(refused('BASE_NOT_IN_STACK').body, /Pull request #8, right below which pull request #9 of this Work goes, is no longer on a stack on GitHub/);
  assert.match(refused('PULL_REQUEST_IN_ANOTHER_STACK').body, /Pull request #9 of this Work is on another stack on GitHub, not right above #8/);
  for (const code of ['BASE_NOT_STACK_TOP', 'BASE_NOT_IN_STACK', 'PULL_REQUEST_IN_ANOTHER_STACK'] as const) {
    assert.match(refused(code, 12).body, /does not rewrite a stack a person arranged|does not stack over a person's pull request/, code);
    assert.ok(refused(code, 12).body.endsWith(cancel), code);
  }
});

test('a stop without its facts, or already told, makes no Notice', () => {
  const stop: StackStop = { cause: 'unstacked', pullRequest: 9, basePullRequest: 8, since: at };
  assert.deepEqual(noticesDue({ ...facts(stop), stackStop: null }), []);
  assert.deepEqual(noticesDue({ ...facts(stop), told: [`STACK_STOPPED:unstacked:${at}`] }), []);
});

test('a stop below without a pull request, of a Dependency, on a Work whose label is not known, says so plainly', () => {
  const stop: StackStop = { cause: 'base-closed', stopped: { work_id: 'w2', ticket: '#2', pullRequest: null }, dependency: true, since: at };
  const [notice] = noticesDue({ ...facts(stop), authorization: { ...facts(stop).authorization, basis: { project: 'P' } } as never });
  assert.equal(
    notice!.body,
    [
      '**Software Factory notice**',
      '',
      'Pull request of #2, below the pull request of this Work in its stack, was closed without being merged; this Work stopped: no new Execution starts.',
      '',
      'Who resolves it: you, on GitHub.',
      '',
      'Reopen pull request to continue. The Software Factory reads it again on each pass and resumes the Work. Or remove the admission label from this issue to cancel this Work.',
    ].join('\n'),
  );
  const cancelled = noticeOf({ ...stop, cause: 'base-cancelled' });
  assert.equal(cancelled.key, `STACK_STOPPED:base-cancelled:${at}`);
  assert.match(cancelled.body, /^The Work of #2, with pull request below the pull request of this Work in its stack, was cancelled;/m);
});

test('each refused join asks for its own arrangement of the stack, and an unknown top is shown as a question mark', () => {
  const act = (code: Extract<StackStop, { cause: 'join-refused' }>['code']) =>
    noticeOf({ cause: 'join-refused', code, pullRequest: 9, basePullRequest: 8, since: at }).body.split('\n').at(-1);
  const resumes = `The Software Factory reads it again on each pass and resumes the Work. ${cancel}`;
  assert.equal(act('BASE_NOT_STACK_TOP'), `Take pull request #? off the top of that stack, or put #9 right above #8 yourself, on GitHub. ${resumes}`);
  assert.equal(act('BASE_NOT_IN_STACK'), `Put #8 back on its stack, or put #9 right above #8 yourself, on GitHub. ${resumes}`);
  assert.equal(act('PULL_REQUEST_IN_ANOTHER_STACK'), `Take #9 off that stack, or put it right above #8, on GitHub. ${resumes}`);
  assert.match(
    noticeOf({ cause: 'join-refused', code: 'BASE_NOT_STACK_TOP', pullRequest: 9, basePullRequest: 8, since: at }).body,
    /its top is pull request #\?, which is not a Work/,
  );
});

type PileNotMoved = Extract<StackStop, { cause: 'pile-not-moved' }>;
const pileNotMoved = (change: Partial<PileNotMoved> = {}): PileNotMoved => ({
  cause: 'pile-not-moved',
  code: 'PILE_MOVE_FAILED',
  pullRequest: 11,
  pile: [11, 12],
  top: 23,
  step: 'base',
  since: at,
  ...change,
});

test('the stops of a pile not moved are the same only with the same code, pull requests, top, step, pile and pull requests left', () => {
  const stop = pileNotMoved({ code: 'PILE_LOCKED', left: [11] });
  assert.ok(sameStop(stop, { ...stop, since: 'later' }));
  for (const change of [
    { code: 'PILE_MOVE_FAILED' },
    { pullRequest: 12 },
    { top: 24 },
    { step: 'unstack' },
    { pile: [11, 13] },
    { left: [11, 12] },
    { pullRequest: 1, top: 123 },
  ] satisfies Partial<PileNotMoved>[])
    assert.ok(!sameStop(stop, { ...stop, ...change }), JSON.stringify(change));
});

test('the next step of a pile not moved says what the move left on GitHub and that the Work waits for the Done of its Dependencies', () => {
  const step = (change: Partial<PileNotMoved>) =>
    stackStopStep(pileNotMoved(change)).replace(' The Work waits for the Done of its Dependencies; removing the admission label cancels it.', '');
  assert.equal(
    step({ code: 'PILE_HAS_PERSON_PULL_REQUEST' }),
    "The stack [#11, #12] of pull request #11 holds a person's pull request: the Software Factory does not rewrite a stack a person arranged, so it was not moved onto pull request #23.",
  );
  const locked = 'on the stack of pull request #11, as it keeps a pull request queued for merge: the stack [#11, #12] was not moved onto pull request #23.';
  assert.equal(step({ code: 'PILE_LOCKED', left: [12] }), `GitHub kept [#12] ${locked} The others are no longer on that stack.`);
  assert.equal(step({ code: 'PILE_LOCKED', left: [11, 12] }), `GitHub kept [#11, #12] ${locked}`, 'every pull request left');
  assert.equal(step({ code: 'PILE_LOCKED' }), `GitHub kept [#11, #12] ${locked}`, 'without the pull requests left');
  assert.equal(
    step({ step: 'base' }),
    'Moving the stack [#11, #12] onto pull request #23 stopped: [#11, #12] is no longer a stack and pull request #11 may still target the trunk; the Software Factory does not try it again.',
  );
  const unstack =
    'Moving the stack [#11, #12] onto pull request #23 stopped: the unstack of [#11, #12] did not conclude: it may still be a stack, with #11 over the trunk; the Software Factory does not try it again.';
  assert.equal(step({ step: 'unstack' }), unstack);
  const { step: _, ...stepless } = pileNotMoved();
  assert.equal(
    stackStopStep(stepless),
    `${unstack} The Work waits for the Done of its Dependencies; removing the admission label cancels it.`,
    'without the step',
  );
  assert.ok(stackStopStep(pileNotMoved()).endsWith(' The Work waits for the Done of its Dependencies; removing the admission label cancels it.'));
});

test('a pile not moved is noticed: the Work waits for the Done of its Dependencies, and removing the label cancels it', () => {
  const notice = noticeOf(pileNotMoved({ code: 'PILE_HAS_PERSON_PULL_REQUEST' }));
  assert.equal(notice.key, `STACK_STOPPED:pile-not-moved:${at}`);
  assert.equal(
    notice.body,
    [
      '**Software Factory notice**',
      '',
      "The stack [#11, #12] of pull request #11 holds a person's pull request: the Software Factory does not rewrite a stack a person arranged, so it was not moved onto pull request #23. This Work waits for the Done of its Dependencies: no new Execution starts.",
      '',
      'Who resolves it: you, on GitHub.',
      '',
      `Arrange the stack on GitHub as you see fit; once its Dependencies are Done, the Software Factory continues this Work. ${cancel}`,
    ].join('\n'),
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pileStop, sameStop, type PileWork } from '../../src/control/rules/stack-stops.js';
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
  assert.equal(pileStop(records[2]!, records, [{ issueId: 7002 }])?.dependency, true, 'an evaluation recorded before the index key names it by its issue');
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

test('a Jira Card below is a Dependency when a reason of the evaluation names its Card', () => {
  const card = (n: number): Partial<PileWork> => ({ ticket: { tracker: 'jira', siteId: 'site-A', issueId: `${70000 + n}`, key: `PAG-${n}` } });
  const records = [work(1, { ...card(1), result: 'cancelled' }), work(2, { ...card(2), over: 1 })];
  const named = [{ url: 'https://acme.atlassian.net/browse/PAG-1' }];
  assert.deepEqual(pileStop(records[1]!, records, named), {
    cause: 'base-cancelled',
    stopped: { work_id: 'w1', ticket: 'PAG-1', pullRequest: 7 },
    dependency: true,
  });
  assert.equal(pileStop(records[1]!, records, [{ url: 'https://acme.atlassian.net/browse/PAG-10' }])?.dependency, false);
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
  missingCapabilities: [],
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

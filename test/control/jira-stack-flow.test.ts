import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl, openStore } from './flow-storage.js';
import type { Control, AdapterExecutionPorts, ListView, WorkView } from '../../src/control/types.js';
import { head, observedPull, seedReady } from './readiness-seed.js';
import { executionDoubles, type Activation } from './publication-doubles.js';
import { githubDoubles, manualClock, scope, setPullState, unstack, type Remote } from './doubles.js';
import { blockedBy, card, jiraDoubles, jiraSource, relabel, type JiraRemote } from './jira-doubles.js';
import type { WorkRecord } from '../../src/control/durable/work-record.js';

// A Card blocked by another Card stacks under the same rules as a GitHub Ticket: its blocker Card linked to its Work of the Factory, in the
// same destination. Flow level: real Control + Pi Durable + temporary SQLite; GitHub, Jira, the clock and the execution are doubled.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  jira: JiraRemote,
  configured: typeof scope & { stackedPullRequests?: boolean },
  execution?: (remote: Remote) => AdapterExecutionPorts,
  remote: Remote = { issues: [], pulls: {}, pullRequests: { 7: observedPull() } },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-stack-'));
  const github = githubDoubles(remote);
  const doubles = jiraDoubles(jira);
  const storagePath = join(dir, 'control.sqlite');
  const ports = execution?.(remote);
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  /** `executing: false` holds every Execution, so a Work admitted meanwhile waits to be seeded. */
  async function start({ executing = true } = {}) {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      ...(ports && executing ? { execution: ports } : {}),
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [configured],
        sources: [jiraSource()],
        trackers: { jira: doubles.tracker },
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function stop() {
    current!.stop.abort();
    await current!.running;
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const byKey = async () =>
    Object.fromEntries(
      ((await current!.control.inspect({ kind: 'list' })) as ListView).works.map(work => [work.ticket.tracker === 'jira' ? work.ticket.key : '', work]),
    ) as Record<string, WorkView>;
  const cycle = async () => {
    current!.time.advance();
    await current!.time.sleeping();
  };
  const control = () => current!.control;
  return { github, doubles, start, stop, byKey, cycle, storagePath, control };
}

/** PAG-1 admitted and published with its own pull request #7, ready for human review; PAG-2 blocked by PAG-1 (not in Done). */
async function withReadyCard(
  t: { after(fn: () => Promise<void>): void },
  configured: typeof scope & { stackedPullRequests?: boolean },
  execution?: boolean | ((remote: Remote) => AdapterExecutionPorts),
  remote?: Remote,
) {
  const jira: JiraRemote = { cards: [card('70001', 'PAG-1'), card('70002', 'PAG-2', { links: [blockedBy('911', '70001', 'PAG-1')] })] };
  const h = await harness(t, jira, configured, execution === true ? remote => executionDoubles(remote, []).ports : execution || undefined, remote);
  await h.start();
  const first = await h.byKey();
  const waiting = first['PAG-2']!.dependencies.latest!;
  assert.deepEqual(
    [waiting.conclusion, waiting.reasons.map(reason => reason.code), waiting.stackedOn, waiting.notStacked],
    ['pending', ['OWN_TICKET_NOT_DONE'], undefined, configured.stackedPullRequests ? { code: 'BASE_NOT_PUBLISHED' } : undefined],
    'a Card blocked by a Card without a ready pull request is admitted and waits, and with stacking on it says why it did not stack',
  );
  const base = first['PAG-1']!.work_id;
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, base);
  await opened.close();
  await h.start();
  for (let round = 0; round < 5 && (await h.byKey())['PAG-1']!.readiness?.flag.observed !== 'ready'; round++) await h.cycle();
  assert.equal((await h.byKey())['PAG-1']!.readiness?.flag.observed, 'ready', 'the Base is ready for human review');
  await h.cycle();
  return { h, base };
}

test('with stackedPullRequests on, a Card blocked by a Card whose Work is ready for human review in the same repository stacks over its pull request', async t => {
  const { h, base } = await withReadyCard(t, { ...scope, stackedPullRequests: true });
  const work = (await h.byKey())['PAG-2']!;
  const latest = work.dependencies.latest!;
  assert.equal(latest.conclusion, 'pending', 'stacking never satisfies the Dependency');
  assert.deepEqual(latest.stackedOn, {
    work_id: base,
    label: 'PAG-1',
    url: 'https://equipe.atlassian.net/browse/PAG-1',
    pullRequest: 7,
    branch: 'factory/3-abcdef12',
  });
  assert.deepEqual([work.impediments, work.dispatch.reasons], [[], ['EXECUTION_NOT_ENABLED']]);
  const reads = h.github.calls.filter(call => call.method === 'readStackSupport').map(call => call.args);
  assert.ok(reads.length && reads.every(repository => repository === scope.repository), 'GitHub offers native stacks in the destination');
});

test("a stacked Card starts its Execution at the head of its Base's pull request, ahead of the trunk: the checkout, the clone and the pin", async t => {
  // The Base's pull request #7 is ready at `head`, which the trunk (`b`*40) does not contain.
  const remote: Remote = { issues: [], pulls: {}, pullRequests: { 7: observedPull() }, refs: { 'factory/3-abcdef12': head } };
  let execution: ReturnType<typeof executionDoubles> | undefined;
  const { h } = await withReadyCard(t, { ...scope, stackedPullRequests: true }, world => (execution = executionDoubles(world, [])).ports, remote);
  for (let round = 0; round < 5 && !execution!.calls.some(call => call.kind === 'activate'); round++) await h.cycle();
  const work = (await h.byKey())['PAG-2']!;
  assert.deepEqual([work.execution?.request.base, work.dependencies.latest?.stackedOn?.label], ['factory/3-abcdef12', 'PAG-1']);
  assert.equal(
    (execution!.calls.find(call => call.kind === 'activate')?.detail as Activation | undefined)?.factoryBase,
    'factory/3-abcdef12',
    'the base branch of the Stacked Work reaches its Builder activation',
  );
  // The boot of this Work's Execution, and the preparation of its guest right before it.
  const calls = execution!.calls;
  const started = calls.findIndex(call => call.kind === 'start' && (call.detail as { branch?: string } | null)?.branch === work.execution?.request.branch);
  const prepared = calls.slice(0, started).findLast(call => call.kind === 'prepare');
  assert.deepEqual(
    {
      baseCommit: work.execution?.request.baseCommit,
      pin: (prepared?.detail as { commit: string } | undefined)?.commit,
      clone: (calls[started]?.detail as { commit: string } | undefined)?.commit,
    },
    { baseCommit: head, pin: head, clone: head },
    "the checkout is built at the Base's head, and its declaration read there",
  );
});

test('with stackedPullRequests off, a Card blocked by a Card whose Work is ready waits for its blocker, never stacked', async t => {
  const { h } = await withReadyCard(t, scope);
  const latest = (await h.byKey())['PAG-2']!.dependencies.latest!;
  assert.deepEqual([latest.conclusion, latest.stackedOn], ['pending', undefined]);
});

/** An own pull request of a Card's Work, `number` from `headRef` into `baseRef`. */
function ownPull(number: number, headRef: string, baseRef: string) {
  const observed = observedPull();
  const recheck = observed.recheck.state === 'complete' ? { ...observed.recheck, value: { ...observed.recheck.value, baseRef } } : observed.recheck;
  return { ...observed, recheck, pullRequest: { ...observed.pullRequest, pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef, baseRef } };
}
const published = (number: number, branch: string, base: string) => (work: WorkRecord) => {
  Object.assign(work.publication!, { branch, base });
  Object.assign(work.publication!.pullRequest!, { pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef: branch, base });
  work.branch = branch;
  work.execution!.request.base = base;
};

/**
 * PAG-1, PAG-2 blocked by PAG-1 and PAG-3 blocked by PAG-2, each published as soon as admitted (#7, #8 over PAG-1's branch, #9 over PAG-2's),
 * cycled until #8 and #9 joined one native stack [7, 8, 9] (unless `nativeStacks` were arranged by a person beforehand). Each is seeded in turn.
 */
async function stackOfThreeCards(t: { after(fn: () => Promise<void>): void }, nativeStacks?: number[][]) {
  const jira: JiraRemote = {
    cards: [
      card('70001', 'PAG-1'),
      card('70002', 'PAG-2', { links: [blockedBy('911', '70001', 'PAG-1')] }),
      card('70003', 'PAG-3', { links: [blockedBy('912', '70002', 'PAG-2')] }),
    ],
  };
  const remote: Remote = {
    issues: [],
    pulls: {},
    ownMerges: { mergedAt: {} },
    ...(nativeStacks ? { nativeStacks } : {}),
    pullRequests: { 7: ownPull(7, 'factory/1-a', 'main'), 8: ownPull(8, 'factory/2-b', 'factory/1-a'), 9: ownPull(9, 'factory/3-c', 'factory/2-b') },
  };
  const h = await harness(t, jira, { ...scope, stackedPullRequests: true }, shared => executionDoubles(shared, []).ports, remote);
  const seeds: [string, (work: WorkRecord) => void][] = [
    ['PAG-1', published(7, 'factory/1-a', 'main')],
    ['PAG-2', published(8, 'factory/2-b', 'factory/1-a')],
    ['PAG-3', published(9, 'factory/3-c', 'factory/2-b')],
  ];
  await h.start({ executing: false });
  for (const [key, seed] of seeds) {
    await until(h, works => Boolean(works[key]), `${key} is admitted`);
    const work = (await h.byKey())[key]!;
    await h.stop();
    const opened = await openStore(h.storagePath);
    await seedReady(opened.session, work.work_id, seed);
    await opened.close();
    await h.start({ executing: false });
    await until(h, works => works[key]!.readiness?.flag.observed === 'ready', `${key} is ready for human review`);
  }
  await h.stop();
  await h.start();
  if (!nativeStacks) {
    await until(h, works => Boolean(works['PAG-2']!.stack?.stack && works['PAG-3']!.stack?.stack), 'PAG-2 and PAG-3 joined the stack');
    assert.deepEqual(remote.nativeStacks, [[7, 8, 9]]);
  }
  const notices = (key: string) => stopNotices(h, jira.cards.find(item => item.key === key)!.issueId);
  return { h, remote, jira, notices };
}
async function until(
  h: Awaited<ReturnType<typeof harness>>,
  predicate: (works: Record<string, WorkView>) => Promise<boolean> | boolean,
  label: string,
  rounds = 8,
) {
  for (let round = 0; round < rounds && !(await predicate(await h.byKey())); round++) await h.cycle();
  assert.ok(await predicate(await h.byKey()), label);
}
/** The Notices of a stop by the pile or the stack posted on a Card: the reserved header stands for the title. */
const stopNotices = (h: Awaited<ReturnType<typeof harness>>, issueId: string) =>
  (h.doubles.comments[issueId] ?? [])
    .map(item => item.text ?? '')
    .filter(text => text.startsWith('[Software Factory · Aviso ') && /no new Execution starts/.test(text));

test('a Base closed without merge stops the stacked Card with a Notice on the Card; reopening it resumes the Work', async t => {
  const { h, remote, notices } = await stackOfThreeCards(t);
  setPullState(remote, 8, 'closed');
  await until(h, works => works['PAG-3']!.stackStop?.cause === 'base-closed', 'PAG-3 stops once #8 is closed');
  const stopped = (await h.byKey())['PAG-3']!;
  assert.deepEqual(
    stopped.stackStop &&
      'stopped' in stopped.stackStop && [stopped.stackStop.stopped.ticket, stopped.stackStop.stopped.pullRequest, stopped.stackStop.dependency],
    ['PAG-2', 8, true],
  );
  assert.ok(stopped.dispatch.reasons.includes('STACK_STOPPED'), 'no new Execution starts');
  await until(h, () => notices('PAG-3').length === 1, 'one Notice on the Card PAG-3');
  const [notice] = notices('PAG-3');
  assert.match(notice!, /Pull request #8 of PAG-2, below the pull request of this Work in its stack, was closed without being merged/);
  assert.match(notice!, /Reopen pull request #8 to continue/);
  assert.match(notice!, /Or remove the label `factory-ready` from this Card to cancel this Work\./);
  assert.doesNotMatch(notice!, /not a Dependency|\bfactory (new|resume|cancel)\b/);
  assert.deepEqual(remote.comments ?? {}, {}, 'nothing is told on GitHub');
  setPullState(remote, 8, 'open');
  await until(h, works => works['PAG-2']!.result === 'open' && !works['PAG-3']!.stackStop, 'reopening #8 resumes PAG-3');
  assert.equal(notices('PAG-3').length, 1, 'nothing else is told');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]], 'nothing is taken off the stack');
});

test('a pull request closed without merge stops every Card above it, each with its own Notice on its Card', async t => {
  const { h, remote, notices } = await stackOfThreeCards(t);
  setPullState(remote, 7, 'closed');
  await until(h, works => ['PAG-2', 'PAG-3'].every(key => works[key]!.stackStop?.cause === 'base-closed'), 'both Cards above #7 stop');
  await until(h, () => ['PAG-2', 'PAG-3'].every(key => notices(key).length === 1), 'one Notice per Card');
  assert.doesNotMatch(notices('PAG-2')[0]!, /not a Dependency/);
  assert.match(notices('PAG-3')[0]!, /Pull request #7 of PAG-1.*\nPAG-1 is not a Dependency of this Work/);
  setPullState(remote, 7, 'open');
  await until(h, works => ['PAG-2', 'PAG-3'].every(key => !works[key]!.stackStop), 'reopening #7 resumes the whole pile');
});

test('a cancelled Base stops the stacked Card; removing the label from its Card cancels it', async t => {
  const { h, jira, notices } = await stackOfThreeCards(t);
  relabel(jira.cards[1]!, { remove: ['factory-ready'] });
  await until(
    h,
    works => works['PAG-2']!.result === 'cancelled' && works['PAG-3']!.stackStop?.cause === 'base-cancelled',
    'PAG-3 stops once PAG-2 is cancelled',
  );
  await until(h, () => notices('PAG-3').length === 1, 'a Notice on the Card PAG-3');
  assert.match(notices('PAG-3')[0]!, /The Work of PAG-2, with pull request #8 below the pull request of this Work in its stack, was cancelled/);
  assert.match(notices('PAG-3')[0]!, /Remove the label `factory-ready` from this Card to cancel this Work\./);
  relabel(jira.cards[2]!, { remove: ['factory-ready'] });
  await until(h, works => works['PAG-3']!.result === 'cancelled', 'removing the label cancels the stopped Work');
});

test('a stack undone by a person stops the stacked Cards with a Notice on each Card; stacking them again resumes them', async t => {
  const { h, remote, notices } = await stackOfThreeCards(t);
  const joins = () => h.github.calls.filter(call => call.method === 'joinStack').length;
  const before = joins();
  unstack(remote, 9);
  await until(h, works => ['PAG-2', 'PAG-3'].every(key => works[key]!.stackStop?.cause === 'unstacked'), 'both stop');
  await until(h, () => ['PAG-2', 'PAG-3'].every(key => notices(key).length === 1), 'a Notice on each Card');
  assert.match(notices('PAG-3')[0]!, /Pull request #9 of this Work was taken off its stack on GitHub, where it was right above pull request #8/);
  assert.equal(joins(), before, 'the Factory never stacks them again');
  remote.nativeStacks!.push([7, 8, 9]);
  await until(h, works => ['PAG-2', 'PAG-3'].every(key => !works[key]!.stackStop), 'stacking them again resumes them');
});

test("a join refused because a person's pull request is the top of the stack stops the stacked Card with a Notice on the Card", async t => {
  const { h, remote, notices } = await stackOfThreeCards(t, [[7, 99]]);
  await until(h, works => works['PAG-2']!.stackStop?.cause === 'join-refused', 'the join is refused');
  await until(h, () => notices('PAG-2').length === 1, 'a Notice on the Card PAG-2');
  assert.match(notices('PAG-2')[0]!, /its top is pull request #99, which is not a Work of the Software Factory/);
  assert.deepEqual(remote.nativeStacks, [[7, 99]], "nothing is stacked over a person's pull request");
  remote.nativeStacks![0]!.pop();
  await until(h, works => !works['PAG-2']!.stackStop && works['PAG-2']!.stack?.stack != null, 'arranging the stack resumes the Work, which joins it');
});

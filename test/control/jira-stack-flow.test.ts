import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, ExecutionPorts, ListView, WorkView } from '../../src/control/types.js';
import { openStore } from '../../src/control/durable/store.js';
import { observedPull, seedReady } from './readiness-seed.js';
import { executionDoubles } from './publication-doubles.js';
import { githubDoubles, manualClock, scope, type Remote } from './doubles.js';
import { blockedBy, card, jiraDoubles, jiraSource, type JiraRemote } from './jira-doubles.js';

// A Card blocked by another Card stacks under the same rules as a GitHub Ticket: its blocker Card linked to its Work of the Factory, in the
// same destination. Flow level: real Control + Pi Durable + temporary SQLite; GitHub, Jira, the clock and the execution are doubled.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  jira: JiraRemote,
  configured: typeof scope & { stackedPullRequests?: boolean },
  execution?: (remote: Remote) => ExecutionPorts,
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-stack-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const remote: Remote = { issues: [], pulls: {}, pullRequests: { 7: observedPull() } };
  const github = githubDoubles(remote);
  const doubles = jiraDoubles(jira);
  const storagePath = join(dir, 'control.sqlite');
  const ports = execution?.(remote);
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      ...(ports ? { execution: ports } : {}),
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
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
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
  return { github, start, stop, byKey, cycle, storagePath, control };
}

/** PAG-1 admitted and published with its own pull request #7, ready for human review; PAG-2 blocked by PAG-1 (not in Done). */
async function withReadyCard(t: { after(fn: () => Promise<void>): void }, configured: typeof scope & { stackedPullRequests?: boolean }, execution?: boolean) {
  const jira: JiraRemote = { cards: [card('70001', 'PAG-1'), card('70002', 'PAG-2', { links: [blockedBy('911', '70001', 'PAG-1')] })] };
  const h = await harness(t, jira, configured, execution ? remote => executionDoubles(remote, []).ports : undefined);
  await h.start();
  const first = await h.byKey();
  assert.deepEqual(Object.keys(first), ['PAG-1'], 'a Card blocked by a Card without a ready pull request is not admitted');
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
    issueId: 70001,
    number: 70001,
    key: 'PAG-1',
    url: 'https://equipe.atlassian.net/browse/PAG-1',
    pullRequest: 7,
    branch: 'factory/3-abcdef12',
  });
  assert.deepEqual([work.impediments, work.dispatch.reasons], [[], ['EXECUTION_NOT_ENABLED']]);
  const reads = h.github.calls.filter(call => call.method === 'readStackSupport').map(call => call.args);
  assert.ok(reads.length && reads.every(repository => repository === scope.repository), 'GitHub offers native stacks in the destination');
});

test('a stacked Card starts its Execution over the branch of its Base', async t => {
  const { h } = await withReadyCard(t, { ...scope, stackedPullRequests: true }, true);
  for (let round = 0; round < 3 && !(await h.byKey())['PAG-2']?.execution; round++) await h.cycle();
  const work = (await h.byKey())['PAG-2']!;
  assert.deepEqual([work.execution?.request.base, work.dependencies.latest?.stackedOn?.key], ['factory/3-abcdef12', 'PAG-1']);
});

test('with stackedPullRequests off, a Card blocked by a Card whose Work is ready waits for its blocker, not admitted', async t => {
  const { h } = await withReadyCard(t, scope);
  assert.deepEqual(Object.keys(await h.byKey()), ['PAG-1']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { ConfiguredRepository, Control, ExecutionView, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, publishOwn, type Activation, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level (S): real Control + Pi Durable + temporary SQLite, with ticket 13's REAL review rounds and end-of-Execution verification.
// Doubled: GitHub (IssueTracker/CodeRepository), clock, Sandbox lifecycle/identity, Workers (a scripted Builder emitting captures, scripted
// reviewers) and credentials. Not evidence of a real VM, worker, model, reviewer, gate or GitHub.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  scripts: Script[],
  options: { reviews?: boolean; repository?: ConfiguredRepository } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-'));
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  const execution = executionDoubles(remote, scripts, options);
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [options.repository ?? scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: time.watch(control.run(stop.signal)), time };
    await time.sleeping();
  }
  async function stop() {
    current!.stop.abort();
    assert.deepEqual(await current!.running, { kind: 'clean' });
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  /** Waits WITHOUT advancing the clock (no new cycle/tick happens meanwhile). */
  const until = async (predicate: () => Promise<boolean>, label: string) => {
    await untilHolds(label, predicate, 5);
  };
  /** Advances polling cycles (each followed by the dispatcher tick) until the predicate holds. */
  const settle = async (predicate: () => Promise<boolean>, label: string) => {
    await untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  };
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  /** Runs the implementation Execution (real ticket 13 rounds) to its confirmed end WITHOUT a further tick; optionally stops the owner. */
  async function implemented(options: { stop?: boolean } = {}) {
    await start();
    await until(async () => (await work())?.execution?.end?.cessation === 'confirmed' && (await work()).execution!.slot.held === false, 'implementation ended');
    const { work_id, branch } = await work();
    if (options.stop) await stop();
    return { work_id, branch: branch! };
  }
  return { github, execution, start, stop, work, settle, cycles, activations, implemented, control: () => current!.control };
}
const publicationOf = (work: WorkView) => work.publication!;
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];

test('AC1/AC2/AC4/AC5 + review HIGH 1: after a REAL verified review, absence requests ONE publish-only activation (no handoff/edit, new session, publish grant)', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  const { work_id: workId } = await h.implemented();
  assert.equal((await h.work()).execution!.review!.verification!.status, 'verified', 'ticket 13 verification produced by the real rounds');
  await h.settle(async () => publicationOf(await h.work())?.state === 'published', 'published');
  const work = await h.work();
  const publication = publicationOf(work);
  const [implementation, publish] = h.activations();
  assert.deepEqual(
    h.execution.calls.filter(call => call.kind === 'issue').map(call => call.detail),
    ['builder-start', 'builder-publish'],
  );
  assert.match(implementation!.token, /Start/);
  assert.ok(implementation!.handoff, 'the implementation hands off for reviews');
  assert.match(publish!.token, /Publish/);
  assert.equal(publish!.phaseId, 'builder-publication');
  // Review HIGH 1: publish-only — never the handoff (no review rounds), never the edit tool, never the implementation session.
  assert.deepEqual([publish!.handoff, publish!.editSourceMaxBytes, publish!.continuation], [null, undefined, null]);
  assert.match(publish!.prompt, /^Factory publication instruction \(publish-only session, reason: PUBLISH_ONLY_SESSION\)/);
  assert.equal(h.execution.calls.filter(call => call.kind.startsWith('activate-')).length, 2, 'reviewers ran only for the implementation');
  assert.ok(
    publish!.prompt.includes(`--force-with-lease=refs/heads/${work.branch}: https://github.com/acme/project.git ${'d'.repeat(40)}:refs/heads/${work.branch}`),
  );
  assert.deepEqual(
    [publication.branch, publication.base, publication.marker, publication.verified!.head],
    [work.branch, 'main', `<!-- software-factory:work:${workId} -->`, 'd'.repeat(40)],
  );
  assert.deepEqual(publication.expectedRemote, { state: 'absent' });
  assert.deepEqual(publication.refsBefore, { 'refs/heads/main': 'b'.repeat(40) }, 'the refs snapshot of the request is preserved');
  assert.deepEqual(executionsOf(work)[1]!.request.publication, {
    basisExecutionId: publication.basisExecutionId,
    head: 'd'.repeat(40),
    branch: work.branch,
    base: 'main',
    marker: publication.marker,
    expectedRemote: { state: 'absent' },
    pullRequest: null,
  });
  assert.equal(executionsOf(work)[1]!.request.policies.editSourceMaxBytes, undefined, 'the recorded publication policies are publish-only');
  assert.deepEqual(
    publication.attempts!.map(item => item.head),
    ['d'.repeat(40)],
  );
  assert.deepEqual(work.pullRequest, { number: 4, url: 'https://github.com/acme/project/pull/4' });
  assert.deepEqual(publication.description, { conformant: true, reasons: [] });
  assert.equal(work.result, 'open');
  assert.equal(h.github.calls.filter(call => call.method === 'postComment').length, 0);
  await h.cycles(3);
  assert.equal(h.activations().length, 2, 'no further activation after the link');
  const reads = h.github.calls
    .filter(call => call.method === 'findPublication')
    .map(call => call.args as { knownBranches: string[]; refs?: boolean; base?: string })
    .filter(read => read.knownBranches.length);
  assert.ok(reads.length >= 2 && reads.every(read => read.knownBranches[0] === work.branch && read.refs === true && read.base === 'main'));
});

test('AC6: after cessation with a LOST result (worker failure + owner restart) the own publication is discovered and linked, never repeated', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'failure' },
  ]);
  await h.implemented();
  await h.settle(
    async () => Boolean((await h.work()).execution?.request.publication) && (await h.work()).execution!.end?.cessation === 'confirmed',
    'publication ended',
  );
  assert.equal(publicationOf(await h.work()).state, 'awaiting-discovery');
  await h.stop();
  await h.start();
  await h.settle(async () => publicationOf(await h.work()).state === 'published', 'linked after restart');
  await h.cycles(2);
  assert.equal(h.activations().length, 2, 'the push/PR were never repeated');
});

test('ticket 27 AC2: a publication activation interrupted after its push/PR (operational recovery pending) is DISCOVERED and linked; no recovery Builder repeats it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'failure' },
  ]);
  let offset = 0;
  h.execution.ports.calendar = { now: () => Date.now() + offset };
  await h.implemented();
  await h.settle(async () => (await h.work())?.publication?.state === 'published', 'linked after the interrupted publication');
  offset = 3600000; // any persisted recovery wait has passed
  await h.cycles(4);
  const work = await h.work();
  assert.equal(h.activations().length, 2, 'the push/PR are discovered, never repeated by a recovery activation');
  assert.deepEqual([work.queue.pending, work.pendingRecovery], [false, null], 'the publication outcome settles the interrupted publication activation');
});

test('review HIGH 2: a lost start receipt is still an attempt (marked at the activation commit): never a second publication activation', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'receipt-lost' },
  ]);
  await h.implemented();
  await h.settle(async () => Boolean((await h.work()).execution?.request.publication) && (await h.work()).execution!.held !== null, 'publication held');
  await h.cycles(4);
  const work = await h.work();
  assert.equal(publicationOf(work).state, 'awaiting-discovery', 'never `requested` again');
  assert.deepEqual(publicationOf(work).attempts!.length, 1);
  assert.equal(h.activations().filter(item => item.phaseId === 'builder-publication').length, 1);
  assert.equal(work.execution!.start, null, 'no receipt was confirmed');
});

test('review MED 6: a later verified basis updates the SAME own PR once (lease on its linked head); the published head is never re-published', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
    { kind: 'implement', head: 'e'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  const { work_id } = await h.implemented();
  await h.settle(async () => publicationOf(await h.work())?.state === 'published', 'first publication');
  const scope = await h.control().accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id,
    reason: 'Also mention the rollback owner in the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((scope as { outcome?: string }).outcome, 'accepted');
  await h.settle(async () => publicationOf(await h.work()).verified?.head === 'e'.repeat(40) && publicationOf(await h.work()).state === 'published', 'updated');
  const update = h.activations().filter(item => item.phaseId === 'builder-publication')[1]!;
  assert.ok(
    update.prompt.includes(`--force-with-lease=refs/heads/${(await h.work()).branch}:${'d'.repeat(40)}`) &&
      update.prompt.includes('Do NOT create a pull request: #4'),
  );
  const publication = publicationOf(await h.work());
  assert.deepEqual(
    [publication.pullRequest!.number, publication.pullRequest!.headSha, publication.attempts!.map(item => item.head)],
    [4, 'e'.repeat(40), ['d'.repeat(40), 'e'.repeat(40)]],
  );
  assert.deepEqual(publication.linkedHeads, ['d'.repeat(40), 'e'.repeat(40)]);
  const work = await h.work();
  assert.equal(
    [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].filter(item => item.request.resume?.reason === 'SCOPE_UPDATED').length,
    1,
    'the scope update is dispatched exactly once',
  );
  await h.cycles(3);
  assert.equal(h.activations().length, 4, 'nothing repeated');
});

test('the active MCP Profiles of the repository reach the Builder that implements as a policy of its Execution, and neither the reviewers nor the publication activation', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const mcp = {
    requestTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    sources: [{ server: 'fonte', url: 'https://mcp.example.org/x', tokenFile: '/installation/credentials/fonte-token', tools: ['buscar_erros'] }],
  };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    { repository: { ...scope, mcp, mcpProfiles: ['erros', 'traces'] } },
  );
  const seen: { role: string; phaseId: string; mcp: unknown }[] = [];
  const activate = h.execution.ports.workers.activate.bind(h.execution.ports.workers);
  h.execution.ports.workers.activate = async (invocation, ...rest) => {
    seen.push({ role: invocation.context.role, phaseId: invocation.context.phaseId, mcp: invocation.mcp ?? null });
    const handle = await activate(invocation, ...rest);
    // The Builder's worker counts its calls per MCP server: names and counts only.
    return invocation.mcp ? { ...handle, completed: handle.completed.then(completed => ({ ...completed, mcpCalls: { fonte: 3 } })) } : handle;
  };
  await h.implemented();
  await h.settle(async () => publicationOf(await h.work())?.state === 'published', 'published');
  assert.deepEqual(
    executionsOf(await h.work()).map(execution => execution.request.policies.mcp ?? null),
    [mcp, null],
    'recorded with the implementation, not with the publication',
  );
  const builders = seen.filter(item => item.role === 'builder');
  assert.deepEqual(
    builders.map(item => [item.phaseId === 'builder-publication', item.mcp]),
    [
      [false, mcp],
      [true, null],
    ],
  );
  const reviewers = seen.filter(item => item.role !== 'builder');
  assert.ok(reviewers.length >= 2 && reviewers.every(item => item.mcp === null), 'the reviewers have no MCP tool');
  const shown = (await h.control().inspect({ kind: 'show', work_id: (await h.work()).work_id })) as Extract<ShowView, { kind: 'work' }>;
  assert.deepEqual(
    shown.chain.executions.map(execution => execution.mcp),
    [
      { active: ['erros', 'traces'], calls: { fonte: 3 } },
      { active: null, calls: {} },
    ],
    'per Execution: the active Profiles and the calls per server; the publication had no Profile',
  );
});

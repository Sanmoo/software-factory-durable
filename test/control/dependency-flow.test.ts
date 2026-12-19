import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl, openStore } from './flow-storage.js';
import type { AdapterExecutionPorts, AccessView, Control, ListView, RepairUpdate, ShowView, ControlStatus, WorkView } from '../../src/control/types.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { baseHeadOf } from '../../src/control/durable/repair.js';
import { repairSection, repeatedImpediment } from '../../src/control/rules/repair.js';
import { dependencyImpedimentCodes } from '../../src/control/rules/dependencies.js';
import type { BranchComparison, PullRequestObservation } from '../../src/code-repository/index.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { GitHubConsumption } from '../../src/contracts/index.js';
import { basisExecution, branch as readyBranch, head as readyHead, observedPull, readyPublication, seedReady } from './readiness-seed.js';
import { app, executionDoubles, facts, ownPull, pushAs, withMarker, type Activation, type Script } from './publication-doubles.js';
import {
  closeIssue,
  countedConsumption,
  githubDoubles,
  manualClock,
  mergePullRequest,
  remoteIssue,
  foreignPull,
  removeLabel,
  scope,
  setPullState,
  ticket,
  unstack,
  type Remote,
} from './doubles.js';

// Flow level (Q11): real Control + Pi Durable + temporary SQLite; only GitHub (tracker/code repository) and the clock are doubled.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  configured: typeof scope & { stackedPullRequests?: boolean; correctionLimit?: number; repairUpdate?: RepairUpdate } = scope,
  execution?: AdapterExecutionPorts,
  /** The Factory App's identity, which the publication's discovery recognizes as its own. */
  factoryApp?: typeof app,
  /** The controller's GitHub consumption over the calls of the doubles, which `status` shows. */
  consumption?: (calls: readonly unknown[]) => GitHubConsumption,
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-dependencies-'));
  const github = githubDoubles(remote);
  const counted = consumption?.(github.calls);
  const storagePath = join(dir, 'control.sqlite');
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      ...(execution ? { execution } : {}),
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [configured],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        ...(factoryApp ? { factoryApp: async () => factoryApp } : {}),
        ...(counted ? { github: counted } : {}),
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    return current;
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
  const list = async () => (await current!.control.inspect({ kind: 'list' })) as ListView;
  const byNumber = async () => Object.fromEntries((await list()).works.map(work => [work.ticket.number, work])) as Record<number, WorkView>;
  const cycle = async () => {
    current!.time.advance();
    await current!.time.sleeping();
  };
  return { github, start, stop, list, byNumber, cycle, storagePath, control: () => current!.control };
}
const reasons = (work: WorkView) => work.dependencies.latest?.reasons.map(reason => reason.code);

test('AC3/AC8: an impeded Work keeps its FIFO position without blocking independents; only closed + completed releases an external blocker', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [3] }), remoteIssue(2), remoteIssue(3, { labels: [] })] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  let works = await h.byNumber();
  let list = await h.list();
  assert.deepEqual(list.queues.normal, [works[1]!.work_id, works[2]!.work_id], 'admission order is kept');
  assert.deepEqual(
    works[1]!.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
  assert.deepEqual(reasons(works[1]!), ['EXTERNAL_BLOCKER_NOT_DONE']);
  assert.deepEqual(works[1]!.dispatch, { state: 'held', reasons: ['DEPENDENCY_PENDING', 'EXECUTION_NOT_ENABLED'] });
  assert.deepEqual(works[2]!.impediments, []);
  assert.deepEqual(works[2]!.dispatch, { state: 'held', reasons: ['EXECUTION_NOT_ENABLED'] });
  assert.deepEqual(
    list.selection,
    { next: works[2]!.work_id, skipped: [{ work_id: works[1]!.work_id, reasons: ['DEPENDENCY_PENDING'] }] },
    'the impeded head is skipped; the independent Work is selected (dispatch itself stays closed)',
  );
  for (const [state, stateReason] of [
    ['open', 'reopened'],
    ['closed', 'not_planned'],
    ['closed', 'duplicate'],
    ['closed', null],
  ] as const) {
    remote.issues[2] = remoteIssue(3, { labels: [], state, stateReason });
    await h.cycle();
    assert.deepEqual(reasons((await h.byNumber())[1]!), ['EXTERNAL_BLOCKER_NOT_DONE'], `${state}/${stateReason}`);
  }
  remote.issues[2] = remoteIssue(3, { labels: [], state: 'closed', stateReason: 'completed' });
  await h.cycle();
  works = await h.byNumber();
  list = await h.list();
  assert.deepEqual([works[1]!.impediments, works[1]!.dependencies.latest!.conclusion], [[], 'satisfied']);
  assert.deepEqual(works[1]!.dispatch.reasons, ['EXECUTION_NOT_ENABLED']);
  assert.equal(list.selection.next, works[1]!.work_id, 'released Work regains its original FIFO turn');
  assert.deepEqual(
    works[1]!.history.map(item => (item.event === 'dependencies-changed' ? [item.event, item.before, item.after] : [item.event])),
    [['admitted'], ['environment-evaluated'], ['dependencies-changed', null, 'pending'], ['dependencies-changed', 'pending', 'satisfied']],
    'transitions only, not every poll',
  );
  const status = (await h.control().inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual(status.dependencies, { satisfied: 2, pending: 0, inconclusive: 0, notEvaluated: 0 });
  assert.equal(status.selection.next, works[1]!.work_id);
});

test('AC4/AC8: an own blocker Done holds its dependent while its cycle is open and releases it once the cycle is cancelled', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [2] }), remoteIssue(2)] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  // The blocker Ticket is now a Factory Work. On GitHub it is closed/completed while its cycle is still open, with a pull request.
  remote.issues[1] = remoteIssue(2, { state: 'closed', stateReason: 'completed' });
  remote.pulls[2] = [foreignPull(42, { state: 'open' })];
  await h.cycle();
  let works = await h.byNumber();
  const latest = works[1]!.dependencies.latest!;
  assert.equal(latest.conclusion, 'pending');
  assert.deepEqual(
    latest.reasons.map(reason => [reason.code, reason.ticket]),
    [['OWN_CYCLE_OPEN', 'github:repository:3:issue:7002']],
  );
  assert.deepEqual(
    latest.blockers.map(item => [item.label, item.classification, item.work_id, item.done, item.satisfied]),
    [['#2', 'own', works[2]!.work_id, true, false]],
  );
  assert.match(works[1]!.impediments[0]!.nextStep, /OWN_CYCLE_OPEN/);
  // The own classification comes from the durable index: it survives a restart and never degrades to "external".
  await h.stop();
  await (await h.start()).time.sleeping();
  assert.equal((await h.byNumber())[1]!.dependencies.latest!.blockers[0]!.classification, 'own');
  // Removing the label cancels the blocker's Work: its Ticket being Done, the Dependency is satisfied.
  removeLabel(remote.issues[1]!, 'ready-for-agent');
  await h.cycle();
  works = await h.byNumber();
  assert.deepEqual([works[2]!.result, works[1]!.dependencies.latest!.conclusion, works[1]!.impediments], ['cancelled', 'satisfied', []]);
});

test('AC2/AC5: inconclusive evaluations (rate limit, cycle, adapter failure) hold dispatch; an earlier complete evaluation never releases', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [3] }), remoteIssue(3, { labels: [], state: 'closed', stateReason: 'completed' })] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const first = (await h.byNumber())[1]!;
  assert.deepEqual([first.dependencies.latest!.conclusion, first.dispatch.reasons], ['satisfied', ['EXECUTION_NOT_ENABLED']]);
  const firstEvaluation = first.dependencies.latest!.evaluationId;

  remote.dependencyProblems = {
    1: [{ code: 'DEPENDENCY_READ_UNAVAILABLE', observedCode: 'GITHUB_RATE_LIMITED', waitSeconds: 120, issueId: 7003, nextStep: 'wait' }],
  };
  time.advance();
  assert.equal(await time.sleeping(), 120000, 'service-indicated wait on a dependency read prevails');
  let work = (await h.byNumber())[1]!;
  assert.deepEqual([work.dependencies.latest!.conclusion, work.dependencies.latest!.completeness], ['inconclusive', 'incomplete']);
  assert.deepEqual(
    work.impediments.map(item => [item.code, item.owner]),
    [['DEPENDENCY_EVALUATION_INCONCLUSIVE', 'none']],
    'a failed read passes with another read',
  );
  assert.deepEqual(work.dispatch.reasons, ['DEPENDENCY_EVALUATION_INCONCLUSIVE', 'EXECUTION_NOT_ENABLED']);
  assert.deepEqual(
    [work.dependencies.lastComplete?.evaluationId, work.dependencies.lastComplete?.conclusion],
    [firstEvaluation, 'satisfied'],
    'the last complete evaluation stays visible but does not release',
  );
  assert.equal((await h.list()).selection.next, null);

  delete remote.dependencyProblems;
  remote.issues[1] = remoteIssue(3, { labels: [], state: 'closed', stateReason: 'completed', blockedBy: [1] });
  await h.cycle();
  work = (await h.byNumber())[1]!;
  assert.deepEqual([work.dependencies.latest!.conclusion, reasons(work)], ['inconclusive', ['DEPENDENCY_CYCLE']]);
  assert.deepEqual(
    work.impediments.map(item => [item.code, item.owner]),
    [['DEPENDENCY_EVALUATION_INCONCLUSIVE', 'developer']],
    'only the developer removes a relation of the cycle',
  );

  remote.issues[1] = remoteIssue(3, { labels: [], state: 'closed', stateReason: 'completed' });
  remote.graphThrows = true;
  time.advance();
  assert.equal(await time.sleeping(), 60000);
  time.advance();
  assert.equal(await time.sleeping(), 120000, 'unexpected dependency read failures feed the bounded backoff');
  work = (await h.byNumber())[1]!;
  assert.deepEqual([work.dependencies.latest!.conclusion, work.dependencies.latest!.reasons[0]!.observedCode], ['inconclusive', 'POLLING_QUERY_FAILED']);
  delete remote.graphThrows;
  await h.cycle();
  assert.equal((await h.byNumber())[1]!.dependencies.latest!.conclusion, 'satisfied');
});

test('each round re-reads the graph; the record carries source, access evidence without token, instant, completeness and reasons; a restart makes it not current', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [3] }), remoteIssue(3, { labels: [], state: 'closed', stateReason: 'completed' })] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const first = (await h.byNumber())[1]!.dependencies.latest!;
  assert.deepEqual(
    [first.source, first.completeness, first.conclusion, first.access],
    [
      'github-rest',
      'complete',
      'satisfied',
      [
        {
          label: 'acme/project',
          description: 'GitHub App installation 2, executable repository (id 3); token-free dependency-read grant: metadata read, issues read.',
        },
      ],
    ],
  );
  assert.match(first.observedAt, /^\d{4}-\d\d-\d\dT/);
  assert.match(first.evaluatedAt, /^\d{4}-\d\d-\d\dT/);
  assert.ok(first.limitations.length > 0);
  await h.cycle();
  const second = (await h.byNumber())[1]!.dependencies.latest!;
  assert.notEqual(second.evaluationId, first.evaluationId);
  assert.notEqual(second.attemptId, first.attemptId);
  assert.equal(h.github.calls.filter(call => call.method === 'readDependencyGraph').length, 2, 'one fresh graph read per pending Work per round');
  await h.stop();

  // New owner: the stored evaluation is evidence, not a current authorization, until this run re-evaluates it.
  let release!: () => void;
  remote.hang = new Promise<void>(resolve => {
    release = resolve;
  });
  const restarted = await h.start();
  try {
    const stale = (await h.byNumber())[1]!;
    assert.equal(stale.dependencies.latest!.evaluationId, second.evaluationId);
    assert.deepEqual(stale.dispatch.reasons, ['DEPENDENCIES_NOT_CURRENT', 'EXECUTION_NOT_ENABLED']);
    assert.equal((await h.list()).selection.next, null);
    const shown = (await h.control().inspect({ kind: 'show', work_id: stale.work_id })) as ShowView;
    assert.equal(shown.kind === 'work' && shown.work.dispatch.reasons.includes('DEPENDENCIES_NOT_CURRENT'), true);
  } finally {
    delete remote.hang;
    release();
  }
  await restarted.time.sleeping();
  const fresh = (await h.byNumber())[1]!;
  assert.deepEqual(fresh.dispatch.reasons, ['EXECUTION_NOT_ENABLED']);
  await h.stop();
  const database = await readFile(h.storagePath);
  assert.equal(database.includes(Buffer.from('dependency-read')), true, 'access evidence is durable');
  assert.equal(database.includes(Buffer.from('synthetic-installation-secret')), false);
});

test('AC6: access preflight covers dependency-only repositories separately from executable ones, without creating issues or relations', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-dependencies-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const github = githubDoubles({ issues: [], pulls: {} });
  const seen: object[] = [];
  const diagnostic = (purpose: 'tracker' | 'repository' | 'dependency', repository: string) => ({
    source: 'github-rest' as const,
    purpose,
    observedAt: 'now',
    repository,
    status: 'ok' as const,
    code: 'OPERATIONAL_ACCESS_VERIFIED',
    completeness: 'complete' as const,
    certifiesMergeSafety: false as const,
    nextStep: 'x',
  });
  const tracker = {
    ...github.tracker,
    checkAccess: async (scope: { repository: string }) => {
      seen.push(scope);
      return diagnostic('role' in scope ? 'dependency' : 'tracker', scope.repository);
    },
  };
  const repository = { ...github.repository, checkAccess: async (scope: { repository: string }) => diagnostic('repository', scope.repository) };
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    access: {
      tracker,
      repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      dependencyRepositories: [{ repository: 'other/lib', installationId: 6, workflows: false }],
    },
  });
  const view = (await control.inspect({ kind: 'access' })) as AccessView;
  assert.equal(view.kind, 'access');
  assert.deepEqual([view.results.length, view.dependencyResults.map(result => [result.repository, result.purpose])], [1, [['other/lib', 'dependency']]]);
  assert.deepEqual(seen[1], { repository: 'other/lib', installationId: 6, workflows: false, role: 'dependency-only' });
  const stop = new AbortController();
  stop.abort();
  await control.run(stop.signal);
});

test('with stackedPullRequests on, the access diagnosis warns where GitHub offers no native stacks; off or with the repository not read, it never reads the stacks API', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-stacks-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const other = { ...scope, repository: 'acme/stacked' };
  const github = githubDoubles({
    issues: [],
    pulls: {},
    stacks: { [scope.repository]: 'unsupported', 'acme/off': 'unsupported', 'acme/stacked': { code: 'GITHUB_RATE_LIMITED' }, 'acme/hidden': 'unsupported' },
  });
  const diagnostic = (purpose: 'tracker' | 'repository', repository: string) => ({
    source: 'github-rest' as const,
    purpose,
    observedAt: 'now',
    repository,
    status: 'ok' as const,
    code: 'OPERATIONAL_ACCESS_VERIFIED',
    completeness: 'complete' as const,
    certifiesMergeSafety: false as const,
    nextStep: 'x',
  });
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    access: {
      tracker: { ...github.tracker, checkAccess: async (repo: { repository: string }) => diagnostic('tracker', repo.repository) },
      repository: {
        ...github.repository,
        checkAccess: async (repo: { repository: string }) => ({
          ...diagnostic('repository', repo.repository),
          ...(repo.repository === 'acme/hidden' ? { status: 'blocked' as const } : {}),
        }),
      },
      repositories: [
        { ...scope, stackedPullRequests: true },
        { ...other, stackedPullRequests: true },
        { ...scope, repository: 'acme/off' },
        { ...scope, repository: 'acme/hidden', stackedPullRequests: true },
      ],
      sources: [],
    },
  });
  const view = (await control.inspect({ kind: 'access' })) as AccessView;
  assert.deepEqual(
    view.results.map(result => result.warnings),
    [
      [
        `stackedPullRequests is on for ${scope.repository}, but GitHub offers no native stacks there (the stacks API answered 404): nothing will stack, and its Works wait for the merge of their Dependencies as before.`,
      ],
      ['stackedPullRequests is on for acme/stacked, but whether GitHub offers native stacks there was not observed (GITHUB_RATE_LIMITED).'],
      undefined,
      undefined,
    ],
  );
  assert.deepEqual(
    github.calls.filter(call => call.method === 'readStackSupport').map(call => call.args),
    [scope.repository, other.repository],
  );
  const stop = new AbortController();
  stop.abort();
  await control.run(stop.signal);
});

/**
 * Admits #1 (blocked by #2) and #2, records #2's Work with its own published pull request #7, as its flows would, and lets the readiness
 * desk take it out of draft: #2 is then ready for human review.
 */
async function withReadyBase(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  configured: typeof scope & { stackedPullRequests?: boolean },
  execution?: AdapterExecutionPorts,
) {
  remote.pullRequests = { 7: observedPull() };
  const h = await harness(t, remote, configured, execution);
  await (await h.start()).time.sleeping();
  const base = (await h.byNumber())[2]!.work_id;
  const unpublished = (await h.byNumber())[1]!.dependencies.latest!.notStacked;
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, base);
  await opened.close();
  await (await h.start()).time.sleeping();
  const notReady = (await h.byNumber())[1]!.dependencies.latest!.notStacked;
  for (let round = 0; round < 5 && (await h.byNumber())[2]!.readiness?.flag.observed !== 'ready'; round++) await h.cycle();
  assert.equal((await h.byNumber())[2]!.readiness?.flag.observed, 'ready', 'the Base is ready for human review');
  await h.cycle();
  return { h, base, before: { unpublished, notReady } };
}

test('with stackedPullRequests on, a Work whose only pending Dependency is an own Work ready for human review stacks over its pull request', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [2] }), remoteIssue(2)] };
  const { h, base, before } = await withReadyBase(t, remote, { ...scope, stackedPullRequests: true });
  assert.deepEqual(
    before,
    { unpublished: { code: 'BASE_NOT_PUBLISHED' }, notReady: { code: 'BASE_NOT_READY' } },
    'before it stacks, each evaluation says why it did not',
  );
  const work = (await h.byNumber())[1]!;
  const latest = work.dependencies.latest!;
  assert.equal(latest.conclusion, 'pending', 'stacking never satisfies the Dependency');
  assert.equal(latest.notStacked, undefined, 'a stacked Work has nothing to explain');
  assert.deepEqual(latest.stackedOn, { work_id: base, label: '#2', url: remoteIssue(2).ref.url, pullRequest: 7, branch: 'factory/3-abcdef12' });
  assert.deepEqual([work.impediments, work.dispatch.reasons], [[], ['EXECUTION_NOT_ENABLED']]);
  assert.equal((await h.list()).selection.next, work.work_id);
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'readStackSupport').map(call => call.args),
    [scope.repository],
    'the stacks API is read only when a Base is found',
  );
});

test('without native stacks in the repository, or with stackedPullRequests off, the Work waits for the merge of its ready Base', async t => {
  for (const [label, remote, configured, notStacked] of [
    ['stacks API 404', { stacks: { [scope.repository]: 'unsupported' } }, { ...scope, stackedPullRequests: true }, { code: 'STACKS_UNSUPPORTED' }],
    // An own Base, published and ready, while the read of the stacks API is not observed.
    [
      'stacks API rate limited',
      { stacks: { [scope.repository]: { code: 'GITHUB_RATE_LIMITED' } } },
      { ...scope, stackedPullRequests: true },
      { code: 'STACKS_UNOBSERVED', readCode: 'GITHUB_RATE_LIMITED' },
    ],
    ['option off', {}, scope, undefined],
  ] as const) {
    const { h, before } = await withReadyBase(t, { pulls: {}, issues: [remoteIssue(1, { blockedBy: [2] }), remoteIssue(2)], ...remote }, configured);
    const work = (await h.byNumber())[1]!;
    assert.equal(work.dependencies.latest!.stackedOn, undefined, label);
    assert.deepEqual(work.dependencies.latest!.notStacked, notStacked, label);
    assert.deepEqual(
      work.impediments.map(item => item.code),
      ['DEPENDENCY_PENDING'],
      label,
    );
    if (!notStacked) assert.deepEqual(before, { unpublished: undefined, notReady: undefined }, 'with the option off, never a reason');
    await h.stop();
  }
});

/** Pull request `number` of an own Work as GitHub observes it, from `headRef` into `baseRef`. */
const pull = (number: number, headRef: string, baseRef: string, headSha?: string) => {
  const observed = observedPull(headSha ? { headSha } : {});
  const recheck = observed.recheck.state === 'complete' ? { ...observed.recheck, value: { ...observed.recheck.value, baseRef } } : observed.recheck;
  return {
    ...observed,
    recheck,
    pullRequest: { ...observed.pullRequest, pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef, baseRef },
  };
};

/**
 * #1 published with pull request #7 and #2 published with #8 over #1's branch (it started stacked), both taken out of draft by the
 * readiness desk; `top` adds #3 blocked by #2.
 */
async function publishedPair(
  t: { after(fn: () => Promise<void>): void },
  options: {
    top?: boolean | 'published';
    /** #3's only Dependency (default #2): #1 makes it a sibling of #2, published over #1's branch. */
    over?: 1 | 2;
    /** #4, another sibling over #1, published with #10 over #1's branch. */
    fourth?: boolean;
    /** #5, without Dependencies, published with #11 over the trunk. */
    trunk?: boolean;
    /** With `trunk`, #6 blocked by #5, published with #12 over #5's branch: the pile [#5, #6]. */
    overTrunk?: boolean;
    execution?: (remote: Remote) => AdapterExecutionPorts;
    /** The head of each Work's pull request by Ticket number (default: the fixtures' head for all). */
    heads?: Record<number, string>;
    configured?: { correctionLimit?: number; repairUpdate?: RepairUpdate };
    /** The Factory App's identity is known: the publication's discovery recognizes the Factory's own pull requests and pushes. */
    app?: boolean;
  } = {},
) {
  const over = options.over ?? 2;
  const below = over === 1 ? 'factory/1-a' : 'factory/2-b';
  const remote: Remote = {
    pulls: {},
    issues: [
      remoteIssue(1),
      remoteIssue(2, { blockedBy: [1] }),
      ...(options.top ? [remoteIssue(3, { blockedBy: [over] })] : []),
      ...(options.fourth ? [remoteIssue(4, { blockedBy: [1] })] : []),
      ...(options.trunk ? [remoteIssue(5)] : []),
      ...(options.overTrunk ? [remoteIssue(6, { blockedBy: [5] })] : []),
    ],
    pullRequests: {
      7: pull(7, 'factory/1-a', 'main', options.heads?.[1]),
      8: pull(8, 'factory/2-b', 'factory/1-a', options.heads?.[2]),
      ...(options.top === 'published' ? { 9: pull(9, 'factory/3-c', below, options.heads?.[3]) } : {}),
      ...(options.fourth ? { 10: pull(10, 'factory/4-d', 'factory/1-a', options.heads?.[4]) } : {}),
      ...(options.trunk ? { 11: pull(11, 'factory/5-e', 'main', options.heads?.[5]) } : {}),
      ...(options.overTrunk ? { 12: pull(12, 'factory/6-f', 'factory/5-e', options.heads?.[6]) } : {}),
    },
  };
  const h = await harness(
    t,
    remote,
    { ...scope, stackedPullRequests: true, ...options.configured },
    options.execution?.(remote),
    options.app ? app : undefined,
  );
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  const published = (number: number, branch: string, base: string) => (work: Parameters<NonNullable<Parameters<typeof seedReady>[2]>>[0]) => {
    const own = options.heads?.[number - 6];
    if (own) Object.assign(work, { publication: readyPublication(work.work_id, { headSha: own }), execution: basisExecution(undefined, own) });
    Object.assign(work.publication!, { branch, base });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef: branch, base });
    work.pullRequest = { number, url: `https://github.com/acme/project/pull/${number}` };
    work.branch = branch;
    work.execution!.request.base = base;
  };
  await seedReady(opened.session, ids[1]!, published(7, 'factory/1-a', 'main'));
  await seedReady(opened.session, ids[2]!, published(8, 'factory/2-b', 'factory/1-a'));
  if (options.top === 'published') await seedReady(opened.session, ids[3]!, published(9, 'factory/3-c', below));
  if (options.fourth) await seedReady(opened.session, ids[4]!, published(10, 'factory/4-d', 'factory/1-a'));
  if (options.trunk) await seedReady(opened.session, ids[5]!, published(11, 'factory/5-e', 'main'));
  if (options.overTrunk) await seedReady(opened.session, ids[6]!, published(12, 'factory/6-f', 'factory/5-e'));
  await opened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) {
    const works = await h.byNumber();
    if (
      [
        1,
        2,
        ...(options.top === 'published' ? [3] : []),
        ...(options.fourth ? [4] : []),
        ...(options.trunk ? [5] : []),
        ...(options.overTrunk ? [6] : []),
      ].every(number => works[number]!.readiness?.flag.observed === 'ready')
    )
      break;
    await h.cycle();
  }
  await h.cycle();
  return { h, ids };
}

test('a stack of three: #3 stacks over #2, itself stacked over #1, and both Dependencies stay pending until their merge', async t => {
  const { h } = await publishedPair(t, { top: true });
  const works = await h.byNumber();
  assert.deepEqual(
    [works[1]!.readiness?.flag.observed, works[2]!.readiness?.flag.observed],
    ['ready', 'ready'],
    'both lower Works are ready for human review: #2 while its Base is open',
  );
  assert.deepEqual(
    [works[2]!.dependencies.latest!.conclusion, works[2]!.dependencies.latest!.stackedOn?.label],
    ['pending', '#1'],
    '#2 started over #1 and stays stacked',
  );
  const top = works[3]!;
  assert.equal(top.dependencies.latest!.conclusion, 'pending');
  assert.deepEqual(
    [top.dependencies.latest!.stackedOn?.label, top.dependencies.latest!.stackedOn?.pullRequest, top.dependencies.latest!.stackedOn?.branch],
    ['#2', 8, 'factory/2-b'],
  );
  assert.deepEqual([top.impediments, top.dispatch.reasons], [[], ['EXECUTION_NOT_ENABLED']]);
});

test("a Stacked Work's published pull request joins its Base's in a native stack, once", async t => {
  const { h, ids } = await publishedPair(t, { execution: remote => executionDoubles(remote, []).ports });
  for (let round = 0; round < 3 && !(await h.byNumber())[2]!.stack; round++) await h.cycle();
  await h.cycle();
  const stacked = (await h.byNumber())[2]!;
  assert.deepEqual([stacked.stack?.base, stacked.stack?.basePullRequest, stacked.stack?.stack], [ids[1], 7, 1]);
  assert.ok(stacked.history.some(item => item.event === 'stack-joined'));
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'joinStack').map(call => call.args),
    [{ basePullRequest: 7, pullRequest: 8, baseOnStack: false }],
    'joined once, never again',
  );
  assert.equal((await h.byNumber())[1]!.stack, undefined, 'the Base of the stack stacks on nothing');
});

test('a failure of the supervision of a Stacked Work in the publication pass is on its history, once while it repeats', async t => {
  const { h } = await publishedPair(t, {
    execution: remote => {
      remote.stackJoinThrows = 'STACK_ADAPTER_BROKEN';
      return executionDoubles(remote, []).ports;
    },
  });
  for (let round = 0; round < 3; round++) await h.cycle();
  const stacked = (await h.byNumber())[2]!;
  assert.equal(stacked.stack, undefined, 'the join never happened');
  assert.deepEqual(
    stacked.history.flatMap(item => (item.event === 'publication-discovery-failed' ? [[item.origin, item.detail]] : [])),
    [['controller-publication', 'STACK_ADAPTER_BROKEN']],
    'recorded once, not on every pass that fails the same way',
  );
});

const mergeCommit = '4'.repeat(40);
/** The human merge of the Work's own pull request at `commit`, as the delivery desk records it: the Work Delivered. */
function deliver(work: WorkRecord, commit: string | null) {
  work.result = 'delivered';
  const own = work.publication!.pullRequest!;
  const merge = {
    mergedAt: new Date().toISOString(),
    mergeCommitSha: commit,
    headSha: own.headSha,
    pullRequestId: own.pullRequestId,
    number: own.number,
    url: own.url,
  };
  work.delivery = {
    state: 'delivered',
    pullRequest: {
      pullRequestId: own.pullRequestId,
      nodeId: own.nodeId,
      number: own.number,
      url: own.url,
      headRef: own.headRef,
      base: own.base,
      heads: [own.headSha],
    },
    observations: [],
    merge: { ...merge, confirmedAt: merge.mergedAt, observedAt: merge.mergedAt, duringActivity: null },
    nextStep: '',
  };
}
/** Pull request `number` merged in the world, its merge commit `commit` or — `null`: not readable yet — none. */
function worldMerge(remote: Remote, commit: string | null, number: number) {
  const pull = remote.pullRequests?.[number];
  if (pull?.kind === 'observed') pull.pullRequest = { ...pull.pullRequest, state: 'closed', merged: true, mergeCommitSha: commit };
  (remote.ownMerges ??= { mergedAt: {} }).mergedAt[number] = new Date().toISOString();
}
const rebasedHead = '5'.repeat(40);
const samePatch = (from: string, to: string, mergeBase: string) => ({ state: 'complete' as const, from, to, mergeBase, behindBy: 0, patch: 'p'.repeat(64) });
/**
 * #1 and #2 published as a stack (#8 over #7), both ready for human review; then the human merge of #1 (its Work Delivered with merge commit
 * `mergeCommit`) and GitHub's rebase of #8: retargeted to the trunk and force-pushed at `rebasedHead`, with what `readBaseMerge` shows.
 */
async function mergedBase(
  t: { after(fn: () => Promise<void>): void },
  facts: NonNullable<Remote['baseMerges']>[number],
  rebased: {
    mergeable?: boolean;
    baseDone?: boolean;
    /** What else changes on GitHub with the merge, before the controller sees it. */
    meanwhile?: (remote: Remote) => void;
    /** #8's head after the merge (default `rebasedHead`); its own head when GitHub could not rebase it. */
    head?: string;
    /** The head of each Work's pull request by Ticket number, and the commit graph, before the merge. */
    heads?: Record<number, string>;
    graph?: Remote['graph'];
    top?: 'published';
    configured?: { correctionLimit?: number; repairUpdate?: RepairUpdate };
    /** The merge commit GitHub reports for #1 (default `mergeCommit`); `null`: the delivery is recorded without it. */
    merged?: string | null;
    /** With `merged: null`, the commit the next read of #7 brings (default `mergeCommit`); `false`: a read that brings none. */
    bringCommit?: string | false;
    /** What #2's record holds when the merge happens. */
    stacked?: (work: WorkRecord) => void;
    /** The own pull requests are read for their delivery, as the controller reads them. */
    deliveryReads?: boolean;
    app?: boolean;
  } = {},
) {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    ...(rebased.app ? { app: true } : {}),
    ...(rebased.heads ? { heads: rebased.heads } : {}),
    ...(rebased.top ? { top: rebased.top } : {}),
    ...(rebased.configured ? { configured: rebased.configured } : {}),
    execution: remote => {
      shared = remote;
      if (rebased.graph) remote.graph = rebased.graph;
      // A merge whose commit GitHub gives only later: the delivery read is composed to bring it.
      if (rebased.merged === null || rebased.deliveryReads) remote.ownMerges = { mergedAt: {} };
      return executionDoubles(remote, []).ports;
    },
  });
  const remote = shared!;
  for (let round = 0; round < 3 && !(await h.byNumber())[2]!.stack; round++) await h.cycle();
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    deliver((await tx.doc(works, ids[1]!, null)).work!, rebased.merged === undefined ? mergeCommit : rebased.merged);
    rebased.stacked?.((await tx.doc(works, ids[2]!, null)).work!);
  }, BACKGROUND_CONTEXT);
  await opened.close();
  // The merge closes the Base's Ticket as completed (Done), as GitHub does for a pull request that closes it; on Jira it may stay not Done.
  if (rebased.baseDone !== false) Object.assign(remote.issues[0]!, { state: 'closed', stateReason: 'completed' });
  // A merge whose commit GitHub did not give on the read that confirmed it: completed later, by a read of #7.
  if (rebased.merged === null) worldMerge(remote, rebased.bringCommit === false ? null : (rebased.bringCommit ?? mergeCommit), 7);
  const observed = remote.pullRequests![8]! as Extract<PullRequestObservation, { kind: 'observed' }>;
  const head = rebased.head ?? rebasedHead;
  observed.pullRequest = {
    ...observed.pullRequest,
    baseRef: 'main',
    headSha: head,
    ...(rebased.mergeable === false ? { mergeable: false, rebaseable: false } : {}),
  };
  if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, baseRef: 'main', headSha: head };
  remote.baseMerges = { 8: facts };
  rebased.meanwhile?.(remote);
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) await h.cycle();
  return { h, ids, remote };
}
const githubRebase = {
  events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
  before: samePatch('d'.repeat(40), 'd'.repeat(40), 'd'.repeat(40)),
  after: samePatch(mergeCommit, rebasedHead, mergeCommit),
};

test("after its Base's merge, GitHub's retarget and rebase of the stacked pull request are adopted: no block, no new review round", async t => {
  const { h } = await mergedBase(t, githubRebase);
  const stacked = (await h.byNumber())[2]!;
  const show = (await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>;
  const publication = show.work.publication!;
  assert.deepEqual([publication.base, publication.pullRequest?.headSha, publication.verified?.head], ['main', rebasedHead, rebasedHead]);
  assert.equal(publication.verified?.basisHead, 'd'.repeat(40), 'the content the Reviewers verified, now at the rebased head');
  assert.ok(show.work.history.some(item => item.event === 'publication-base-merge-adopted'));
  assert.deepEqual(stacked.impediments, []);
  assert.deepEqual([stacked.readiness?.internal, stacked.readiness?.flag.observed], ['ready', 'ready'], 'still ready for human review');
  assert.equal(show.work.previousExecutions.length + (show.work.execution ? 1 : 0), 1, 'no new Execution: no new review round');
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'readBaseMerge').map(call => call.args),
    [{ number: 8, before: { from: 'd'.repeat(40), to: 'd'.repeat(40) }, after: { from: mergeCommit, to: rebasedHead } }],
    'read once: adopted, the pull request is on the trunk in the record',
  );
});

test("the Base's merge commit GitHub gives only later is completed on demand, and GitHub's rebase of the stacked pull request is then adopted as today", async t => {
  const { h, ids } = await mergedBase(t, githubRebase, { merged: null });
  const work = await showOf(h, ids[2]!);
  assert.deepEqual(
    [work.publication?.base, work.publication?.pullRequest?.headSha, work.publication?.verified?.head],
    ['main', rebasedHead, rebasedHead],
    'the pull request follows on the trunk, at the rebased head',
  );
  assert.ok(
    work.history.some(item => item.event === 'publication-base-merge-adopted'),
    'the rebase is adopted',
  );
  assert.equal(work.previousExecutions.length + (work.execution ? 1 : 0), 1, 'no new Execution: no new review round');
  const base = (await h.byNumber())[1]!;
  assert.equal(base.delivery?.merge?.mergeCommitSha, mergeCommit, 'the commit came from a later read of #7');
  assert.deepEqual(
    base.history.flatMap(item => (item.event === 'delivery-merge-completed' ? [item.detail] : [])),
    [`#7:${mergeCommit}:pull-request`],
    'the completion is in the Base history',
  );
});

test("the retarget of the stacked pull request is adopted after the Base's merge commit is completed on demand", async t => {
  const { h, ids } = await retargetedWithoutRebase(t, retargetOnly, { merged: null });
  const base = (await h.byNumber())[1]!;
  assert.equal(base.delivery?.merge?.mergeCommitSha, mergeCommit, 'the commit came from a later read of #7');
  const work = await showOf(h, ids[2]!);
  assert.deepEqual(
    work.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.upstream]),
    [['BASE_MERGED', 'main', divergedHead, mergeCommit, 'd'.repeat(40)]],
    'the Repair onto the trunk, as with the commit known at the merge',
  );
});

test('a missing signal (a base change by a person, a changed patch) is not adopted: the change stays a dispute of the own pull request', async t => {
  const cases: [string, typeof githubRebase][] = [
    ['a person changed the base', { ...githubRebase, events: ['base_ref_changed', 'head_ref_force_pushed'] }],
    ['the patch changed', { ...githubRebase, after: { ...githubRebase.after, patch: 'q'.repeat(64) } }],
  ];
  for (const [label, facts] of cases) {
    const { h } = await mergedBase(t, facts);
    const stacked = (await h.byNumber())[2]!;
    const show = (await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>;
    assert.deepEqual([show.work.publication?.base, show.work.publication?.pullRequest?.headSha], ['factory/1-a', 'd'.repeat(40)], label);
    assert.ok(!show.work.history.some(item => item.event === 'publication-base-merge-adopted'), label);
    assert.notEqual(stacked.readiness?.internal, 'ready', label);
    await h.stop();
  }
});

test("a conflict with the trunk after GitHub's rebase opens the conflict repair of today", async t => {
  const { h } = await mergedBase(t, githubRebase, { mergeable: false });
  const show = (await h.control().inspect({ kind: 'show', work_id: (await h.byNumber())[2]!.work_id })) as Extract<ShowView, { kind: 'work' }>;
  assert.equal(show.work.publication?.base, 'main');
  assert.deepEqual(
    show.work.correction?.reasons?.map(item => [item.code, item.subject, item.headSha]),
    [['MERGE_CONFLICT', 'main', rebasedHead]],
  );
});

/** A person merges #8, adopted onto the trunk, into the trunk itself: GitHub's rebase-merge with its own merge commit. */
function mergeOnTrunk(remote: Remote) {
  const observed = observedOf(remote, 8);
  observed.pullRequest = { ...observed.pullRequest, state: 'closed', merged: true, mergeCommitSha: '9'.repeat(40) };
  if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, state: 'closed' };
  remote.ownMerges!.mergedAt[8] = new Date().toISOString();
}

test("a Stacked Work adopted onto the trunk after its Base's merge is Delivered by its merge into the trunk, with no reach to prove", async t => {
  const { h, ids, remote } = await mergedBase(t, githubRebase, { deliveryReads: true });
  const adopted = await showOf(h, ids[2]!);
  assert.deepEqual([adopted.publication?.base, Boolean(adopted.stack)], ['main', true], 'adopted onto the trunk, still stacked');
  assert.deepEqual(
    [adopted.delivery?.pullRequest.base, adopted.delivery?.pullRequest.heads.includes(rebasedHead)],
    ['main', true],
    'the delivery watches the adopted pull request, not the copy of its creation',
  );
  // The reach of a merge commit to the trunk cannot be read either: a merge into the trunk itself needs none.
  remote.trunkReachUnread = true;
  mergeOnTrunk(remote);
  for (let round = 0; round < 3; round++) await h.cycle();
  const work = await showOf(h, ids[2]!);
  assert.equal(work.result, 'delivered');
  assert.deepEqual([work.delivery?.merge?.number, work.delivery?.merge?.mergeCommitSha, work.delivery?.merge?.headSha], [8, '9'.repeat(40), rebasedHead]);
  assert.ok(!work.history.some(item => item.event === 'delivery-observed' && item.detail.includes('MERGE_TRUNK_UNCONFIRMED')), 'never unconfirmed');
  assert.deepEqual(
    [work.delivery?.pullRequest.base, work.delivery?.pullRequest.heads.includes(rebasedHead)],
    ['main', true],
    'the delivery shows the adopted base and head, not those of its creation',
  );
});

test('a Stacked Work adopted onto the trunk and left merge-unconfirmed by its merge into the trunk is Delivered on the next read', async t => {
  const { h, ids, remote } = await mergedBase(t, githubRebase, { deliveryReads: true });
  mergeOnTrunk(remote);
  // What the Factory recorded before this fix: the merge into the trunk read as a merge on the Base's branch, waiting for a reach never read.
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const work = (await tx.doc(works, ids[2]!, null)).work!;
    const own = work.publication!.pullRequest!;
    const at = new Date().toISOString();
    work.delivery = {
      state: 'watching',
      pullRequest: {
        pullRequestId: own.pullRequestId,
        nodeId: own.nodeId,
        number: own.number,
        url: own.url,
        headRef: own.headRef,
        base: 'factory/1-a',
        heads: ['d'.repeat(40)],
      },
      observations: [{ at, observedAt: at, outcome: 'merge-unconfirmed', reasons: ['MERGE_TRUNK_UNCONFIRMED'] }],
      merge: null,
      lastReadAt: at,
      nextStep: '',
    };
  }, BACKGROUND_CONTEXT);
  await opened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 3; round++) await h.cycle();
  const work = await showOf(h, ids[2]!);
  assert.equal(work.result, 'delivered', 'no manual edit and no cancellation');
  assert.equal(work.delivery?.merge?.mergeCommitSha, '9'.repeat(40));
  assert.deepEqual([work.delivery?.pullRequest.base, work.delivery?.pullRequest.heads.includes(rebasedHead)], ['main', true]);
});

test("the Base's delivery releases the Stacked Work without satisfying the Dependency: its Repair runs while the Base's Ticket is not Done", async t => {
  const { h } = await mergedBase(t, githubRebase, { mergeable: false, baseDone: false });
  const stacked = (await h.byNumber())[2]!;
  const show = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.deepEqual(
    show.correction?.reasons?.map(item => item.code),
    ['MERGE_CONFLICT'],
  );
  // The seeded Work has no session to resume: that is what stops the dispatched Repair, never its Dependency.
  assert.ok(!stacked.impediments.some(item => item.code === 'DEPENDENCY_PENDING'), 'not held by its Dependency');
  const executions = [...show.previousExecutions, ...(show.execution ? [show.execution] : [])];
  assert.equal(executions.at(-1)?.charge?.correctionId, show.correction?.correctionId, 'the Repair is dispatched');
  const latest = stacked.dependencies.latest!;
  assert.deepEqual([latest.conclusion, reasons(stacked)], ['pending', ['OWN_TICKET_NOT_DONE']], 'the Dependency stays pending');
  const status = (await h.control().inspect({ kind: 'status' })) as ControlStatus;
  assert.equal(status.dependencies.pending, 1, 'and visible in status');
});

test('a Work that has not started waits for the Done of its delivered Dependency, which never stacks nor releases it', async t => {
  const { h } = await mergedBase(t, githubRebase, { baseDone: false, meanwhile: remote => remote.issues.push(remoteIssue(3, { blockedBy: [1] })) });
  const waiting = (await h.byNumber())[3]!;
  assert.deepEqual(
    [waiting.dependencies.latest?.conclusion, reasons(waiting), waiting.dependencies.latest?.stackedOn],
    ['pending', ['OWN_TICKET_NOT_DONE'], undefined],
  );
  assert.deepEqual(
    waiting.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
  assert.equal(waiting.execution, null, 'never dispatched');
});

test('a Stacked Work with a pending Dependency out of its pile stays held by it, though its Base was delivered', async t => {
  const { h } = await mergedBase(t, githubRebase, {
    mergeable: false,
    baseDone: false,
    // A blocker linked after the start, out of the pile.
    meanwhile: remote => {
      remote.issues.push(remoteIssue(5, { labels: [] }));
      remote.issues[1]!.blockedBy = [1, 5];
    },
  });
  const stacked = (await h.byNumber())[2]!;
  const pending = stacked.impediments.filter(item => item.code === 'DEPENDENCY_PENDING');
  assert.equal(pending.length, 1);
  assert.match(pending[0]!.nextStep, /issues\/5 \(EXTERNAL_BLOCKER_NOT_DONE\)/);
  assert.doesNotMatch(pending[0]!.nextStep, /issues\/1 /, 'the Dependency of its pile holds it no longer');
  const show = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.equal(show.correction?.reasons?.[0]?.code, 'MERGE_CONFLICT');
  assert.equal(show.previousExecutions.length + (show.execution ? 1 : 0), 1, 'its Repair is not dispatched');
});

const ownHead = 'd'.repeat(40);
/** The base #2's verified content was reviewed on: the commit of #1's branch its Execution started from. */
const reviewedOn = 'a'.repeat(40);
/**
 * #1 published with pull request #7 on the trunk; #2 started stacked over #1's branch and either verified its content without any pull
 * request yet (`commits`: its publication awaiting discovery, or already requested), or failed with no verified publication, its Recovery
 * pending: with nothing of its own, or with its work preserved on its branch (`preserved`: its WIP at `ownHead` on `origin`). Then the
 * human merge of #1 at `merged` (#1 Delivered), before the controller sees it. With `unread`, GitHub gives no merge commit in that read
 * (the delivery is recorded without it) and `bringCommit` makes a later read of #7 bring it. The corrections budget is zero.
 */
async function deliveredBeforePublication(
  t: { after(fn: () => Promise<void>): void },
  options: { commits: boolean; merged?: string; baseDone?: boolean; requested?: boolean; preserved?: boolean; unread?: boolean },
) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2, { blockedBy: [1] })],
    pullRequests: { 7: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, headRef: 'factory/1-a' } } },
    // With `unread` the delivery read is composed: it does not conclude at first, and a later one brings the merge commit.
    ...(options.unread ? { ownMerges: { mergedAt: {} } } : {}),
  };
  const doubles = executionDoubles(remote, []);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true, correctionLimit: 0 }, doubles.ports);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { headRef: 'factory/1-a' });
    work.branch = 'factory/1-a';
    deliver(work, options.unread ? null : (options.merged ?? mergeCommit));
  });
  await seedReady(opened.session, ids[2]!, work => {
    const execution = basisExecution('over-the-base');
    // Its own branch, where its work in progress stands on `origin` when preserved.
    const branch = options.preserved ? `factory/2-${work.work_id.slice(0, 8)}` : 'factory/2-b';
    if (options.preserved) remote.refs = { [branch]: ownHead };
    Object.assign(execution.request, { base: 'factory/1-a', branch, baseCommit: reviewedOn });
    Object.assign(work, { branch, pullRequest: null, execution });
    if (!options.commits) {
      execution.end = { ...execution.end!, outcome: 'failure', code: 'WORKER_FAILED' };
      const past = new Date(0).toISOString();
      Object.assign(work, { publication: null, pendingRecovery: { reason: 'OPERATIONAL_RECOVERY', requestedAt: past, notBefore: past } });
      work.queue = { ...work.queue, pending: true };
      return;
    }
    const seeded = readyPublication(work.work_id);
    work.publication = {
      ...seeded,
      state: options.requested ? 'requested' : 'awaiting-discovery',
      basisExecutionId: 'over-the-base',
      branch: 'factory/2-b',
      base: 'factory/1-a',
      verified: { ...seeded.verified!, executionId: 'over-the-base' },
      pullRequest: null,
      linkedHeads: [],
      description: null,
      ...(options.requested ? { expectedRemote: { state: 'absent' as const }, requestedAt: new Date().toISOString(), refsBefore: {} } : {}),
    };
    work.queue = { ...work.queue, pending: Boolean(options.requested) };
  });
  await opened.close();
  if (options.baseDone) Object.assign(remote.issues[0]!, { state: 'closed', stateReason: 'completed' });
  // The merge of #7 stands and its commit is not read yet: the first reads of the delivery do not conclude.
  if (options.unread) {
    worldMerge(remote, null, 7);
    remote.ownMerges!.unavailable = [7];
  }
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) await h.cycle();
  const current = async () => {
    const works = await h.byNumber();
    const stacked = works[2]!;
    const show = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
    return { works, stacked, show, executions: [...show.previousExecutions, ...(show.execution ? [show.execution] : [])] };
  };
  const first = await current();
  /** A later read of #7 brings the merge commit (default the one the Base was merged at): cycles until the controller sees it. */
  const bringCommit = async (commit = options.merged ?? mergeCommit) => {
    const pull = remote.pullRequests?.[7];
    if (pull?.kind === 'observed') pull.pullRequest = { ...pull.pullRequest, mergeCommitSha: commit };
    if (remote.ownMerges) delete remote.ownMerges.unavailable;
    for (let round = 0; round < 4; round++) await h.cycle();
    return current();
  };
  return { h, remote, ...first, current, bringCommit, calls: doubles.calls };
}

test('a Stacked Work whose Base is merged before its pull request exists is rebased onto the trunk by a free Repair, with no Question nor block', async t => {
  for (const [label, merged, baseDone] of [
    ["the Base's rebase-merge, its Ticket not Done yet", mergeCommit, false],
    ["the Base's squash-merge, its Ticket Done", '6'.repeat(40), true],
    ["the Base's merge commit", '7'.repeat(40), false],
  ] as const) {
    const { h, remote, stacked, show, executions } = await deliveredBeforePublication(t, { commits: true, merged, baseDone });
    assert.deepEqual(
      show.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.upstream]),
      [['BASE_MERGED', 'main', ownHead, merged, reviewedOn]],
      `${label}: only the Work's own commits, over the base they were reviewed on, onto the merge commit`,
    );
    assert.match(show.correction?.nextStep ?? '', /onto the trunk.*not charged to the corrections budget/, label);
    // With the corrections budget at zero the Repair is still admitted (the seeded Work has no session to resume: that is what stops it).
    const repair = executions.at(-1)!;
    assert.deepEqual(
      [repair.request.base, repair.request.repair?.reasons.map(item => item.code), repair.request.repair?.baseTip, repair.charge?.counter],
      ['main', ['BASE_MERGED'], null, null],
      `${label}: dispatched over the trunk, free`,
    );
    assert.equal(repair.charge?.correctionId, show.correction?.correctionId, label);
    assert.equal(show.budget?.corrections.consumed, 0, label);
    assert.ok(!show.history.some(item => item.event === 'publication-requested'), `${label}: nothing requested against the Base's branch`);
    assert.deepEqual(
      show.history.flatMap(item => (item.event === 'stack-left' ? [item.detail] : [])),
      ['factory/1-a->main'],
      `${label}: the switch is in the history`,
    );
    const codes = stacked.impediments.map(item => item.code);
    for (const code of ['PUBLICATION_BLOCKED', 'DEPENDENCY_PENDING', 'CORRECTION_LIMIT_REACHED', 'STACK_STOPPED'])
      assert.ok(!codes.includes(code), `${label}: ${code}`);
    // Only the Repair, which cannot resume the seeded session, may say something on the Ticket: nothing before its admission.
    // The seeded basis has no session for the Repair to resume: the only thing said on the Ticket is that Question, after the switch.
    assert.ok(
      (remote.comments?.[2] ?? []).every(comment => /Stopped by RECOVERY_CONTEXT_INSUFFICIENT/.test(comment.body)),
      `${label}: nothing said on the Ticket about the switch`,
    );
    assert.deepEqual([stacked.stack ?? null, stacked.dependencies.latest?.stackedOn], [null, undefined], `${label}: off the stack, never over its Base again`);
    await h.stop();
  }
});

test("a publication requested before the Base's delivery is never activated against the Base's branch: the Repair onto the trunk takes its place", async t => {
  const { show, executions } = await deliveredBeforePublication(t, { commits: true, requested: true });
  assert.ok(!executions.some(item => item.request.publication), 'no publication activation');
  assert.deepEqual([executions.at(-1)?.request.base, executions.at(-1)?.request.repair?.reasons.map(item => item.code)], ['main', ['BASE_MERGED']]);
  assert.equal(show.correction?.reasons?.[0]?.code, 'BASE_MERGED');
});

test('a Base Delivered without its merge commit, before the stacked pull request exists, waits for it and then gets the Repair onto the trunk, with nothing said', async t => {
  for (const requested of [false, true]) {
    const label = requested ? 'requested' : 'awaiting discovery';
    const { h, show, executions, remote, bringCommit } = await deliveredBeforePublication(t, { commits: true, requested, unread: true });
    assert.ok(!show.history.some(item => item.event === 'publication-requested'), `${label}: nothing requested against the Base's branch`);
    assert.deepEqual(
      executions.flatMap(item => (item.request.publication ? [item.request.publication] : [])),
      [],
      `${label}: no publication activation`,
    );
    assert.equal(show.correction ?? null, null, `${label}: no Repair before the commit`);
    // `status` shows the wait and its next step; no Impediment, no Question, no Aviso on the Ticket.
    const phase = (await h.list()).works.find(work => work.ticket.number === 2)!.phase;
    assert.deepEqual([phase.code, phase.waitingFor], ['BASE_MERGE_COMMIT_UNREAD', `base-merge-commit:${(await h.byNumber())[1]!.work_id}`], label);
    assert.match(phase.nextStep ?? '', /merge commit.*Repair onto the trunk/s, label);
    assert.deepEqual((await h.byNumber())[2]!.impediments, [], label);
    assert.deepEqual(remote.comments?.[2] ?? [], [], `${label}: nothing said on the Ticket`);
    // The wait ends on the read that brings the commit: the Base's delivery is completed, with the event in its history, and the Repair follows.
    const after = await bringCommit();
    const base = after.works[1]!;
    assert.equal(base.delivery?.merge?.mergeCommitSha, mergeCommit, label);
    assert.deepEqual(
      base.history.flatMap(item => (item.event === 'delivery-merge-completed' ? [item.detail] : [])),
      [`#7:${mergeCommit}:pull-request`],
      `${label}: the completion is in the Base's history`,
    );
    assert.deepEqual(
      after.show.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.upstream]),
      [['BASE_MERGED', 'main', ownHead, mergeCommit, reviewedOn]],
      `${label}: the Repair onto the trunk follows`,
    );
    assert.notEqual((await h.list()).works.find(work => work.ticket.number === 2)!.phase.code, 'BASE_MERGE_COMMIT_UNREAD', label);
    await h.stop();
  }
});

test('a delivery recorded without its merge commit that no open Stacked Work depends on is never read again', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    execution: remote => {
      shared = remote;
      // The delivery read is composed: only a dependent of the Base's delivery would make the controller use it.
      remote.ownMerges = { mergedAt: {} };
      return executionDoubles(remote, []).ports;
    },
  });
  const remote = shared!;
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    deliver((await tx.doc(works, ids[1]!, null)).work!, null);
    deliver((await tx.doc(works, ids[2]!, null)).work!, null);
  }, BACKGROUND_CONTEXT);
  await opened.close();
  // Both merges stand in the world, their commits not given for now: only a dependent of the Base would read #7 or #8 again.
  worldMerge(remote, null, 7);
  worldMerge(remote, null, 8);
  // The reads of the open Works that preceded the seeding say nothing about these deliveries: only a new one would.
  const reads = h.github.calls.filter(call => call.method === 'readOwnMerge').length;
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 4; round++) await h.cycle();
  assert.equal(h.github.calls.filter(call => call.method === 'readOwnMerge').length, reads, 'no delivery is read');
  for (const number of [1, 2]) {
    const work = (await h.byNumber())[number]!;
    assert.ok(!work.history.some(item => item.event === 'delivery-merge-completed'), `#${number} is not completed`);
    assert.equal(work.delivery?.merge?.mergeCommitSha ?? null, null, `#${number} stays without its commit`);
  }
});

test('a Stacked Work without any commit of its own when its Base is delivered gets no Repair: its Recovery starts over the trunk', async t => {
  const { show, executions } = await deliveredBeforePublication(t, { commits: false });
  const recovery = executions.at(-1)!;
  assert.deepEqual([recovery.request.base, recovery.request.repair ?? null], ['main', null]);
  assert.ok(
    show.history.some(item => item.event === 'budget-reserved' && item.detail === 'recoveries'),
    'its Recovery, charged to the recoveries',
  );
  assert.equal(show.correction ?? null, null, 'no Repair');
  assert.deepEqual(
    show.history.flatMap(item => (item.event === 'stack-left' ? [item.detail] : [])),
    ['factory/1-a->main'],
  );
});

test("a Stacked Work whose work stands only on its branch when its Base is delivered is moved onto the trunk by its Recovery, at no correction's cost", async t => {
  for (const [label, merged] of [
    ["the Base's rebase-merge", mergeCommit],
    ["the Base's squash-merge", '6'.repeat(40)],
    ["the Base's merge commit", '7'.repeat(40)],
  ] as const) {
    const { h, remote, show, executions, calls } = await deliveredBeforePublication(t, { commits: false, preserved: true, merged });
    const recovery = executions.at(-1)!;
    assert.deepEqual(
      [recovery.request.base, recovery.request.repair ?? null, recovery.request.baseCommit, recovery.origin?.startCommit],
      ['main', null, merged, ownHead],
      `${label}: over the trunk, continuing its branch, reviewed against the merge commit`,
    );
    const prompts = calls.flatMap(call => (call.kind === 'activate' ? [(call.detail as { prompt: string }).prompt] : []));
    assert.equal(prompts.length, 1, label);
    const activation = calls.find(call => call.kind === 'activate')!.detail as Activation;
    assert.equal((activation.handoff as { baseCommit?: string } | undefined)?.baseCommit, merged, `${label}: reviewed against the merge commit`);
    assert.ok(prompts[0]!.includes(`git -C /workspace/checkout rebase --onto ${merged} ${reviewedOn}`), `${label}: only its own commits are replayed`);
    assert.ok(prompts[0]!.includes(`merge-base --is-ancestor ${merged} HEAD`), `${label}: a branch already moved is left as it is`);
    assert.deepEqual(
      show.history.flatMap(item => (item.event === 'trunk-move' ? [item.detail] : [])),
      [`${(await h.byNumber())[1]!.work_id}:${reviewedOn}->${merged}`],
      `${label}: the move is in the history`,
    );
    assert.ok(
      show.history.some(item => item.event === 'budget-reserved' && item.detail === 'recoveries'),
      `${label}: charged as the Recovery it is`,
    );
    assert.deepEqual([show.correction ?? null, show.budget?.corrections.consumed ?? 0], [null, 0], `${label}: no correction`);
    assert.deepEqual(remote.comments?.[2] ?? [], [], `${label}: nothing said on the Ticket`);
    await h.stop();
  }
});

test("the merge of the stack's top pull request by merge-async (the synchronous merge answers 403) delivers the Base and the Stacked Work in one cycle", async t => {
  let shared: Remote | undefined;
  const { h } = await publishedPair(t, {
    execution: remote => ((shared = remote), (remote.ownMerges = { mergedAt: {} }), executionDoubles(remote, []).ports),
  });
  const remote = shared!;
  for (let round = 0; round < 3 && !(await h.byNumber())[2]!.stack; round++) await h.cycle();
  assert.deepEqual(remote.nativeStacks, [[7, 8]]);
  assert.deepEqual(mergePullRequest(remote, 8, 'merge'), { status: 403, message: 'Merging stacked PRs via this endpoint is not supported' });
  const merged = (number: number) => (remote.pullRequests![number] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.merged;
  assert.deepEqual([merged(7), merged(8)], [false, false], 'the refused merge merged nothing');
  assert.deepEqual(mergePullRequest(remote, 8, 'merge-async'), { status: 200 });
  await h.cycle();
  const works = await h.byNumber();
  assert.deepEqual([works[1]!.result, works[2]!.result], ['delivered', 'delivered']);
});

const divergedHead = 'e'.repeat(40);
const topHead = 'f'.repeat(40);
/** The Repair of a Work's pull request, as `show` presents its open correction. */
const correctionOf = async (h: Awaited<ReturnType<typeof publishedPair>>['h'], work_id: string) =>
  ((await h.control().inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>).work.correction;
/** Cycles until every Work of the published stack joined it (the comparison with the Base is read on its stack). */
async function joined(h: Awaited<ReturnType<typeof publishedPair>>['h'], numbers: number[]) {
  for (let round = 0; round < 6; round++) {
    const works = await h.byNumber();
    if (numbers.every(number => works[number]!.stack)) break;
    await h.cycle();
  }
  for (let round = 0; round < 3; round++) await h.cycle();
}

test('a ready Base whose head is not an ancestor of the Stacked Work opens the base update Repair onto its head, without spending the budget', async t => {
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    configured: { correctionLimit: 0 },
    execution: remote => executionDoubles(remote, []).ports,
  });
  await joined(h, [2]);
  const stacked = (await h.byNumber())[2]!;
  const correction = await correctionOf(h, stacked.work_id);
  assert.deepEqual(
    correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/1-a', divergedHead, 'd'.repeat(40)]],
  );
  assert.match(correction?.nextStep ?? '', /not charged to the corrections budget/);
  // With the corrections budget at zero the Repair is still admitted (the seeded Work has no session to resume: that is what stops it).
  assert.ok(!stacked.impediments.some(item => item.code === 'CORRECTION_LIMIT_REACHED'), 'no exhaustion block');
  const show = (await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>;
  const charges = [...show.work.previousExecutions, ...(show.work.execution ? [show.work.execution] : [])].map(item => item.charge);
  assert.deepEqual(charges.at(-1) && [charges.at(-1)!.kind, charges.at(-1)!.counter, charges.at(-1)!.correctionId], [
    'correction',
    null,
    correction?.correctionId,
  ]);
  assert.equal(show.work.budget?.corrections.consumed, 0);
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'compareCommits').map(call => call.args),
    [{ from: 'd'.repeat(40), to: divergedHead }],
    'compared once for the two heads',
  );
  assert.equal(await correctionOf(h, ids[1]!), null, 'the Base is not repaired');
});

test('a Stacked Work that already contains its Base head is not repaired', async t => {
  const { h } = await publishedPair(t, {
    heads: { 2: divergedHead },
    execution: remote => ((remote.graph = { [divergedHead]: ['d'.repeat(40)] }), executionDoubles(remote, []).ports),
  });
  await joined(h, [2]);
  assert.equal(await correctionOf(h, (await h.byNumber())[2]!.work_id), null);
});

/** The observed pull request `number` of the doubled GitHub. */
const observedOf = (remote: Remote, number: number) => remote.pullRequests![number] as Extract<PullRequestObservation, { kind: 'observed' }>;
const conflicting = (remote: Remote, number: number, mergeable = false) => {
  const pull = observedOf(remote, number);
  // A pull request that conflicts with the base is not replayable either: GitHub reports both facts together.
  pull.pullRequest = { ...pull.pullRequest, mergeable, rebaseable: mergeable };
};
/** The required check `ci` of pull request `number` failed at its head. */
const failing = (remote: Remote, number: number) => {
  const pull = observedOf(remote, number);
  const classic = {
    state: 'complete' as const,
    value: { kind: 'required' as const, strict: false, enforcement: 'everyone', checks: [{ context: 'ci', integrationId: null }], settings: null },
  };
  pull.classic = classic;
  pull.final = { ...pull.final, classic };
  pull.checkRuns = {
    state: 'complete',
    value: [
      {
        ...{ id: 31, name: 'ci', headSha: pull.pullRequest.headSha, status: 'completed', conclusion: 'failure', appId: 15368, appSlug: 'github-actions' },
        ...{ checkSuiteId: 701, startedAt: '2026-11-15T10:00:00Z', completedAt: null, url: 'https://github.com/acme/project/runs/31' },
      },
    ],
  };
};
/** The pull request's mergeability at its head is unknown: its checks evaluation does not say clean nor conflict. */
const mergeableUnknown = (remote: Remote, number: number) => {
  const pull = observedOf(remote, number);
  pull.pullRequest = { ...pull.pullRequest, mergeable: null, rebaseable: null };
};
/** #2 stacked over #1, its pull request #8 containing #1's head (`contains`) and conflicting on GitHub with the trunk; the Base's fact at its current head is `conflict` (default), `none` or `unknown`. */
async function trunkConflictPair(
  t: { after(fn: () => Promise<void>): void },
  options: {
    merges?: boolean;
    postOutcomes?: Remote['postOutcomes'];
    calendar?: { now(): number };
    configured?: { correctionLimit?: number };
    base?: 'conflict' | 'clean' | 'unknown';
  } = {},
) {
  let shared: Remote | undefined;
  const base = options.base ?? 'conflict';
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    ...(options.configured ? { configured: options.configured } : {}),
    execution: remote => {
      shared = remote;
      if (options.merges) remote.ownMerges = { mergedAt: {} };
      if (options.postOutcomes) remote.postOutcomes = options.postOutcomes;
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      if (base === 'conflict') conflicting(remote, 7);
      if (base === 'unknown') mergeableUnknown(remote, 7);
      conflicting(remote, 8);
      const { ports } = executionDoubles(remote, []);
      return options.calendar ? { ...ports, calendar: options.calendar } : ports;
    },
  });
  await joined(h, [2]);
  return { h, ids, remote: shared! };
}

test('a Stacked Work whose pull request conflicts only with the trunk (it contains its Base head) gets no Repair and shows STACK_TRUNK_CONFLICT', async t => {
  const { h, ids } = await trunkConflictPair(t, { configured: { correctionLimit: 1 } });
  const work = await showOf(h, ids[2]!);
  assert.equal(work.correction, null, 'no Repair against the Base');
  assert.equal(work.budget?.corrections.consumed ?? 0, 0, 'no correction spent');
  assert.deepEqual(work.impediments, [], 'not an Impediment');
  assert.equal(work.stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
  assert.match(work.stack?.trunkConflict?.nextStep ?? '', /after the Base .* is merged/);
  assert.deepEqual([work.stack?.trunkConflict?.baseHead, work.stack?.trunkConflict?.head], ['d'.repeat(40), divergedHead]);
});

test('a Stacked Work in STACK_TRUNK_CONFLICT is ready for human review: GitHub keeps its merge behind the conflict', async t => {
  const { h, ids } = await trunkConflictPair(t);
  const work = await showOf(h, ids[2]!);
  assert.deepEqual([work.readiness?.internal, work.readiness?.flag.observed], ['ready', 'ready']);
  assert.ok(!work.readiness?.latest.reasons.some(item => item.area === 'conflict'), 'the conflict only with the trunk does not count');
});

test('a Work above one in STACK_TRUNK_CONFLICT stacks over it', async t => {
  const { h } = await publishedPair(t, {
    top: true,
    heads: { 2: divergedHead },
    execution: remote => {
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      conflicting(remote, 7);
      conflicting(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  const works = await h.byNumber();
  assert.equal(works[2]!.stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
  assert.deepEqual([works[3]!.dependencies.latest!.conclusion, works[3]!.dependencies.latest!.stackedOn?.label], ['pending', '#2']);
});

test('a Work in STACK_TRUNK_CONFLICT, ready at a head the Work above does not contain, moves it by the base update Repair', async t => {
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    heads: { 2: divergedHead, 3: topHead },
    execution: remote => {
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      conflicting(remote, 7);
      conflicting(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  const below = await showOf(h, ids[2]!);
  assert.deepEqual([below.stack?.trunkConflict?.code, below.readiness?.internal, below.correction], ['STACK_TRUNK_CONFLICT', 'ready', null]);
  assert.deepEqual(
    (await correctionOf(h, ids[3]!))?.reasons?.map(item => [item.code, item.subject, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/2-b', divergedHead]],
  );
});

const trunkConflictNotices = (remote: Remote, number: number) =>
  (remote.comments?.[number] ?? []).filter(item => item.body.includes('Software Factory notice') && item.body.includes('only with the trunk'));

test('a Stacked Work in STACK_TRUNK_CONFLICT gets one Notice on its pull request, none on its Ticket, explaining the conflict', async t => {
  const { h, ids, remote } = await trunkConflictPair(t);
  await until(h, () => trunkConflictNotices(remote, 8).length > 0, 'a Notice on the pull request');
  const [notice] = trunkConflictNotices(remote, 8);
  assert.match(notice!.body, /resolves it after pull request #7 is merged/);
  assert.equal(trunkConflictNotices(remote, 2).length, 0, 'nothing on the Ticket');
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.equal(trunkConflictNotices(remote, 8).length, 1, 'told once');
  assert.deepEqual(
    (await showOf(h, ids[2]!)).notices?.map(item => [item.code, item.publication.state]),
    [['STACK_TRUNK_CONFLICT', 'published']],
  );
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
});

test('a STACK_TRUNK_CONFLICT Notice not yet sent when the state ends is withdrawn and never sent', async t => {
  // GitHub's rate limit holds the first attempt for its window; meanwhile the Base gets a head the Work does not contain, and the state ends.
  let offset = 0;
  const calendar = { now: () => Date.now() + offset };
  const { h, ids, remote } = await trunkConflictPair(t, { postOutcomes: ['rate-limited'], calendar });
  const notice = async () => (await showOf(h, ids[2]!)).notices?.find(item => item.code === 'STACK_TRUNK_CONFLICT');
  assert.equal((await notice())?.publication.state, 'failed', 'recorded, not sent');
  await rebasedTo(h, remote, ids[1]!, 7, '6'.repeat(40));
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends');
  offset = 120_000;
  await h.cycle();
  assert.equal((await notice())?.publication.state, 'withdrawn');
  assert.equal(trunkConflictNotices(remote, 8).length, 0, 'never sent');
});

test('a stacked pull request conflicting whose ancestry with the Base could not be read gets the conflict Repair of today', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    execution: remote => {
      shared = remote;
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      remote.comparisons = { [`${'d'.repeat(40)}...${divergedHead}`]: 'unknown' };
      conflicting(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  assert.ok(shared);
  const work = await showOf(h, ids[2]!);
  assert.deepEqual(
    work.correction?.reasons?.map(item => [item.code, item.subject]),
    [['MERGE_CONFLICT', 'factory/1-a']],
  );
  assert.equal(work.stack?.trunkConflict ?? null, null);
  assert.ok(
    work.readiness?.latest.reasons.some(item => item.code === 'MERGE_CONFLICT'),
    'any other conflict still keeps it from being ready',
  );
});

test('a Stacked Work in STACK_TRUNK_CONFLICT still gets the Repair of a failed required check, without the conflict', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    execution: remote => {
      shared = remote;
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      conflicting(remote, 7);
      conflicting(remote, 8);
      failing(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  assert.ok(shared);
  const work = await showOf(h, ids[2]!);
  assert.deepEqual(
    work.correction?.reasons?.map(item => item.code),
    ['REQUIRED_CHECK_FAILED'],
  );
  assert.equal(work.stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
});

test('a Stacked Work in STACK_OWN_TRUNK_CONFLICT still gets the Repair of a failed required check, without the conflict', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    execution: remote => {
      shared = remote;
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      conflicting(remote, 8);
      failing(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  assert.ok(shared);
  const work = await showOf(h, ids[2]!);
  assert.deepEqual(
    work.correction?.reasons?.map(item => item.code),
    ['REQUIRED_CHECK_FAILED'],
  );
  assert.equal(work.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
});

test('STACK_TRUNK_CONFLICT ends when the pull request stops conflicting', async t => {
  const { h, ids, remote } = await trunkConflictPair(t);
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
  conflicting(remote, 8, true);
  // An unchanged stable head is fully re-read only every tenth cycle.
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends', 12);
  assert.equal((await showOf(h, ids[2]!)).correction, null);
});

test("STACK_TRUNK_CONFLICT ends when the Base's head changes to one the Work does not contain: the conflict is repaired as before", async t => {
  const { h, ids, remote } = await trunkConflictPair(t);
  await rebasedTo(h, remote, ids[1]!, 7, '6'.repeat(40));
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends');
  assert.deepEqual(
    (await correctionOf(h, ids[2]!))?.reasons?.map(item => [item.code, item.subject]),
    [['MERGE_CONFLICT', 'factory/1-a']],
  );
});

test('STACK_TRUNK_CONFLICT ends when the Base is Delivered', async t => {
  // The Base's own conflict opens its conflict Repair; no corrections budget keeps it from running over the Base's branch.
  const { h, ids, remote } = await trunkConflictPair(t, { merges: true, configured: { correctionLimit: 0 } });
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_TRUNK_CONFLICT');
  assert.deepEqual(mergePullRequest(remote, 7, 'merge-async'), { status: 200 });
  await until(h, works => works[1]!.result === 'delivered', 'the Base is Delivered');
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends');
  assert.equal((await h.byNumber())[2]!.result, 'open');
});

test('a Stacked Work whose pull request conflicts only with the trunk over a clean Base shows STACK_OWN_TRUNK_CONFLICT, is not ready and gets no Repair against the Base', async t => {
  const { h, ids } = await trunkConflictPair(t, { base: 'clean', configured: { correctionLimit: 1 } });
  const work = await showOf(h, ids[2]!);
  assert.equal(work.correction, null, 'no Repair against the Base');
  assert.equal(work.budget?.corrections.consumed ?? 0, 0, 'no correction spent');
  assert.deepEqual(work.impediments, [], 'not an Impediment');
  assert.equal(work.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.deepEqual([work.stack?.trunkConflict?.baseHead, work.stack?.trunkConflict?.head], ['d'.repeat(40), divergedHead]);
  assert.match(work.stack?.trunkConflict?.nextStep ?? '', /on its own.*BASE_MERGED Repair/s);
  assert.deepEqual(
    work.readiness?.latest.reasons.filter(item => item.area === 'conflict').map(item => [item.certainty, item.code]),
    [['confirmed', 'MERGE_CONFLICT']],
  );
  assert.deepEqual([work.readiness?.internal, work.readiness?.flag.observed], ['not-ready', 'draft'], 'not Ready: the pull request is a draft');
});

test('a conflict only with the trunk over a Base whose mergeability at its current head is unknown leaves readiness unknown and opens no Repair', async t => {
  const { h, ids } = await trunkConflictPair(t, { base: 'unknown', configured: { correctionLimit: 1 } });
  await until(h, works => works[2]!.readiness?.latest.reasons.some(item => item.code === 'MERGEABILITY_UNKNOWN') ?? false, 'readiness unknown');
  const work = await showOf(h, ids[2]!);
  assert.equal(work.correction, null, 'no Repair against the Base');
  assert.equal(work.budget?.corrections.consumed ?? 0, 0, 'no correction spent');
  assert.equal(work.stack?.trunkConflict ?? null, null, 'no state while the Base fact is unknown');
  assert.deepEqual(
    work.readiness?.latest.reasons.filter(item => item.area === 'conflict').map(item => [item.certainty, item.code]),
    [['uncertain', 'MERGEABILITY_UNKNOWN']],
  );
  assert.equal(work.readiness?.internal, 'unknown');
  assert.equal(work.readiness?.flag.observed, 'draft');
});

test('a Stacked Work in STACK_OWN_TRUNK_CONFLICT over a clean Base gets STACK_TRUNK_UPDATE_REQUIRED at the bottom, free, naming the bottom branch', async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean', configured: { correctionLimit: 0 } });
  for (let round = 0; round < 6 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  const bottom = await showOf(h, ids[1]!);
  const top = await showOf(h, ids[2]!);
  assert.deepEqual(
    bottom.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.evidence]),
    [['STACK_TRUNK_UPDATE_REQUIRED', 'main', 'd'.repeat(40), 'b'.repeat(40), [`stack-top-work:${ids[2]}`, `stack-top-head:${divergedHead}`]]],
    'the bottom is updated onto the trunk tip read in its checks, naming the Work above',
  );
  assert.match(bottom.correction?.nextStep ?? '', /bottom of the stack onto the current trunk tip.*not charged to the corrections budget/);
  assert.equal(bottom.budget?.corrections.consumed ?? 0, 0, 'no correction spent');
  assert.equal(bottom.queue.pending, true, 'the free correction waits for its Execution');
  assert.ok(!bottom.impediments.some(item => item.code === 'CORRECTION_LIMIT_REACHED'), 'no exhaustion block');
  assert.deepEqual(bottom.trunkAncestry, { baseHead: 'b'.repeat(40), head: 'd'.repeat(40), contained: false, at: bottom.trunkAncestry?.at });
  assert.equal(top.correction, null, 'no Repair at the Work above');
  assert.equal(top.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && top.stack.trunkConflict.bottomBranch, 'factory/1-a');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && top.stack.trunkConflict.bottomUpdatedTo, 'b'.repeat(40));
  assert.match(top.stack?.trunkConflict?.nextStep ?? '', /updates the bottom factory\/1-a of the stack with the trunk and repairs in cascade/);
  const [notice] = ownTrunkConflictNotices(remote, 8);
  assert.match(notice?.body ?? '', /updates the bottom `factory\/1-a` of the stack with the trunk and repairs in cascade/);
});

test('the trunk update Repair at the bottom moves the stack in cascade until the pull request above has no conflict', async t => {
  const newBottomHead = '7'.repeat(40);
  const topRepairedHead = '8'.repeat(40);
  const trunkTip = 'b'.repeat(40);
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean', configured: { correctionLimit: 0 } });
  for (let round = 0; round < 6 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[1]!))?.reasons?.map(item => [item.code, item.subject, item.baseTip]),
    [['STACK_TRUNK_UPDATE_REQUIRED', 'main', trunkTip]],
    'the bottom Repair opens without spending a correction',
  );
  assert.equal((await showOf(h, ids[1]!)).budget?.corrections.consumed ?? 0, 0);
  // The bottom Repair publishes its rebased head, which contains the trunk tip; the Base above is ready at that new head.
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    const repaired = readyPublication(work.work_id, { headSha: newBottomHead });
    Object.assign(work, {
      previousExecutions: [...work.previousExecutions, work.execution],
      execution: basisExecution('bottom-repaired', newBottomHead),
      publication: { ...repaired, basisExecutionId: 'bottom-repaired', verified: { ...repaired.verified!, executionId: 'bottom-repaired' } },
      correction: null,
      questions: [],
    });
    Object.assign(work.publication!, { branch: 'factory/1-a', base: 'main' });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9007, nodeId: 'PR_node7', number: 7, headRef: 'factory/1-a', base: 'main' });
    work.branch = 'factory/1-a';
    work.execution!.request.base = 'main';
  });
  await opened.close();
  remote.graph = { ...remote.graph, [newBottomHead]: [trunkTip], [topRepairedHead]: [newBottomHead] };
  const bottomPull = observedOf(remote, 7);
  bottomPull.pullRequest = { ...bottomPull.pullRequest, headSha: newBottomHead };
  if (bottomPull.recheck.state === 'complete') bottomPull.recheck = { ...bottomPull.recheck, value: { ...bottomPull.recheck.value, headSha: newBottomHead } };
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 12 && !(await correctionOf(h, ids[2]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[2]!))?.reasons
      ?.filter(item => item.code === 'BASE_UPDATE_REQUIRED')
      .map(item => [item.code, item.subject, item.headSha, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/1-a', divergedHead, newBottomHead]],
    'the existing BASE_UPDATE_REQUIRED cascade brings the trunk to the pull request above',
  );
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict ?? null, null, 'the own conflict state ends when the Base moves');
  // The Work above is rebased onto the Base new head: its pull request stops conflicting and is ready for human review.
  await h.stop();
  const second = await openStore(h.storagePath);
  await seedReady(second.session, ids[2]!, work => {
    const repaired = readyPublication(work.work_id, { headSha: topRepairedHead });
    Object.assign(work, {
      previousExecutions: [...work.previousExecutions, work.execution],
      execution: basisExecution('top-repaired', topRepairedHead),
      publication: { ...repaired, basisExecutionId: 'top-repaired', verified: { ...repaired.verified!, executionId: 'top-repaired' } },
      correction: null,
      questions: [],
    });
    Object.assign(work.publication!, { branch: 'factory/2-b', base: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9008, nodeId: 'PR_node8', number: 8, headRef: 'factory/2-b', base: 'factory/1-a' });
    work.branch = 'factory/2-b';
    work.execution!.request.base = 'factory/1-a';
  });
  await second.close();
  const topPull = observedOf(remote, 8);
  topPull.pullRequest = { ...topPull.pullRequest, headSha: topRepairedHead, mergeable: true, rebaseable: true };
  topPull.baseTip = { state: 'complete', value: newBottomHead };
  topPull.final = { ...topPull.final, baseTip: topPull.baseTip };
  if (topPull.recheck.state === 'complete') topPull.recheck = { ...topPull.recheck, value: { ...topPull.recheck.value, headSha: topRepairedHead } };
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 12 && (await showOf(h, ids[2]!)).readiness?.internal !== 'ready'; round++) await h.cycle();
  const top = await showOf(h, ids[2]!);
  assert.equal(observedOf(remote, 8).pullRequest.mergeable, true, 'the pull request above no longer conflicts');
  assert.deepEqual([top.stack?.trunkConflict ?? null, top.correction ?? null], [null, null]);
  assert.equal(top.readiness?.internal, 'ready', 'the Work above is ready for human review again');
});

test('in a stack of three with the middle clean, the trunk update Repair goes to the bottom, not the middle', async t => {
  const midHead = 'c'.repeat(40);
  const topOwnHead = 'e'.repeat(40);
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    heads: { 2: midHead, 3: topOwnHead },
    configured: { correctionLimit: 0 },
    execution: remote => {
      remote.graph = { [topOwnHead]: [midHead], [midHead]: ['d'.repeat(40)] };
      conflicting(remote, 9);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  for (let round = 0; round < 6 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  const bottom = await showOf(h, ids[1]!);
  const middle = await showOf(h, ids[2]!);
  const top = await showOf(h, ids[3]!);
  assert.deepEqual(
    bottom.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.evidence]),
    [['STACK_TRUNK_UPDATE_REQUIRED', 'main', 'd'.repeat(40), 'b'.repeat(40), [`stack-top-work:${ids[3]}`, `stack-top-head:${topOwnHead}`]]],
    'the Repair goes to the bottom, naming the Work above',
  );
  assert.equal(middle.correction, null, 'the middle Work is not the target');
  assert.equal(top.correction, null, 'the Work above gets no Repair against the Base');
  assert.equal(top.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && top.stack.trunkConflict.bottomBranch, 'factory/1-a');
  assert.match(top.stack?.trunkConflict?.nextStep ?? '', /updates the bottom factory\/1-a of the stack with the trunk and repairs in cascade/);
  assert.doesNotMatch(top.stack?.trunkConflict?.nextStep ?? '', /updates the bottom factory\/2-b/);
});

test('a Work below the own conflict not ready holds the trunk update Repair of the bottom until it is ready', async t => {
  const midHead = 'c'.repeat(40);
  const topOwnHead = 'e'.repeat(40);
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    heads: { 2: midHead, 3: topOwnHead },
    configured: { correctionLimit: 0 },
    execution: remote => {
      shared = remote;
      remote.graph = { [topOwnHead]: [midHead], [midHead]: ['d'.repeat(40)] };
      conflicting(remote, 9);
      failing(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  for (let round = 0; round < 4; round++) await h.cycle();
  assert.equal(await correctionOf(h, ids[1]!), null, 'no trunk update while the middle Work is not ready');
  assert.deepEqual(
    (await correctionOf(h, ids[2]!))?.reasons?.map(item => item.code),
    ['REQUIRED_CHECK_FAILED'],
    'the middle Work holds its own failure',
  );
  const mid = observedOf(shared!, 8);
  if (mid.checkRuns.state === 'complete') for (const run of mid.checkRuns.value) Object.assign(run, { status: 'completed', conclusion: 'success' });
  for (let round = 0; round < 16 && (await correctionOf(h, ids[1]!))?.reasons?.[0]?.code !== 'STACK_TRUNK_UPDATE_REQUIRED'; round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[1]!))?.reasons?.map(item => [item.code, item.subject, item.baseTip]),
    [['STACK_TRUNK_UPDATE_REQUIRED', 'main', 'b'.repeat(40)]],
    'once the middle Work is ready, the trunk update follows',
  );
});

test('a Work below the own conflict not settled holds the trunk update Repair of the bottom until it settles', async t => {
  const midHead = 'c'.repeat(40);
  const topOwnHead = 'e'.repeat(40);
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    heads: { 2: midHead, 3: topOwnHead },
    configured: { correctionLimit: 0 },
    execution: remote => {
      shared = remote;
      remote.graph = { [topOwnHead]: [midHead], [midHead]: ['d'.repeat(40)] };
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const middle = (await tx.doc(works, ids[2]!, null)).work!;
    middle.queue = { ...middle.queue, pending: true };
  }, BACKGROUND_CONTEXT);
  await opened.close();
  conflicting(shared!, 9);
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 5; round++) await h.cycle();
  assert.equal((await showOf(h, ids[3]!)).stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(await correctionOf(h, ids[1]!), null, 'no trunk update while the middle Work is not settled');
  await h.stop();
  const reopened = await openStore(h.storagePath);
  await reopened.session.commit(async tx => {
    const middle = (await tx.doc(works, ids[2]!, null)).work!;
    middle.queue = { ...middle.queue, pending: false };
  }, BACKGROUND_CONTEXT);
  await reopened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 8 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[1]!))?.reasons?.map(item => [item.code, item.subject]),
    [['STACK_TRUNK_UPDATE_REQUIRED', 'main']],
    'once the middle Work is settled, the trunk update follows',
  );
});

test('a bottom that already contains the trunk tip gets no trunk update Repair', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    configured: { correctionLimit: 0 },
    execution: remote => {
      shared = remote;
      remote.graph = { [divergedHead]: ['d'.repeat(40)], ['d'.repeat(40)]: ['b'.repeat(40)] };
      conflicting(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  for (let round = 0; round < 6; round++) await h.cycle();
  assert.equal(await correctionOf(h, ids[1]!), null, 'nothing to update onto the trunk');
  const bottom = await showOf(h, ids[1]!);
  assert.deepEqual(bottom.trunkAncestry, { baseHead: 'b'.repeat(40), head: 'd'.repeat(40), contained: true, at: bottom.trunkAncestry?.at });
  const top = await showOf(h, ids[2]!);
  assert.equal(top.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && (top.stack.trunkConflict.bottomUpdatedTo ?? null), null);
  assert.ok(shared);
});

test('the same head of the Work above does not trigger a second trunk update of the bottom', async t => {
  const { h, ids } = await trunkConflictPair(t, { base: 'clean', configured: { correctionLimit: 0 } });
  for (let round = 0; round < 6 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  const before = await showOf(h, ids[2]!);
  assert.equal(before.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && before.stack.trunkConflict.bottomUpdatedTo, 'b'.repeat(40));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    work.correction = null;
    work.questions = [];
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9007, nodeId: 'PR_node7', number: 7, headRef: 'factory/1-a', base: 'main' });
    work.branch = 'factory/1-a';
  });
  await opened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) await h.cycle();
  assert.equal(await correctionOf(h, ids[1]!), null, 'the head above already triggered its one update');
  const top = await showOf(h, ids[2]!);
  assert.equal(top.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && top.stack.trunkConflict.bottomUpdatedTo, 'b'.repeat(40));
});

test('a trunk update withdrawn before it ran gives the head of the Work above its update back', async t => {
  const { h, ids } = await trunkConflictPair(t, { base: 'clean', configured: { correctionLimit: 0 } });
  for (let round = 0; round < 6 && !(await correctionOf(h, ids[1]!)); round++) await h.cycle();
  const before = await showOf(h, ids[2]!);
  assert.equal(before.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && before.stack.trunkConflict.bottomUpdatedTo, 'b'.repeat(40));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9007, nodeId: 'PR_node7', number: 7, headRef: 'factory/1-a', base: 'main' });
    work.branch = 'factory/1-a';
    work.trunkAncestry = { baseHead: 'b'.repeat(40), head: 'd'.repeat(40), contained: true, at: new Date().toISOString() };
  });
  await opened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6 && (await correctionOf(h, ids[1]!)); round++) await h.cycle();
  assert.equal(await correctionOf(h, ids[1]!), null, 'the update no longer owed is withdrawn without charge');
  const top = await showOf(h, ids[2]!);
  assert.equal(top.stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.equal(top.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' && (top.stack.trunkConflict.bottomUpdatedTo ?? null), null);
});

test('STACK_OWN_TRUNK_CONFLICT ends when the pull request stops conflicting', async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean' });
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  conflicting(remote, 8, true);
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends', 12);
  await until(h, works => works[2]!.readiness?.flag.observed === 'ready', 'the pull request is ready again');
  const work = await showOf(h, ids[2]!);
  assert.equal(work.correction, null);
  assert.equal(work.readiness?.internal, 'ready');
});

test("STACK_OWN_TRUNK_CONFLICT ends when the Base's head changes to one the Work does not contain: the conflict is repaired as before", async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean' });
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  await rebasedTo(h, remote, ids[1]!, 7, '6'.repeat(40));
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends');
  assert.deepEqual(
    (await correctionOf(h, ids[2]!))?.reasons?.map(item => [item.code, item.subject]),
    [['MERGE_CONFLICT', 'factory/1-a']],
  );
});

test('STACK_OWN_TRUNK_CONFLICT ends when the Base is Delivered', async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean', merges: true });
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
  assert.deepEqual(mergePullRequest(remote, 7, 'merge-async'), { status: 200 });
  await until(h, works => works[1]!.result === 'delivered', 'the Base is Delivered');
  await until(h, works => !works[2]!.stack?.trunkConflict, 'the state ends');
  assert.equal((await h.byNumber())[2]!.result, 'open');
});

const ownTrunkConflictNotices = (remote: Remote, number: number) =>
  (remote.comments?.[number] ?? []).filter(item => item.body.includes('Software Factory notice') && item.body.includes('the conflict is its own'));

test('a Stacked Work in STACK_OWN_TRUNK_CONFLICT gets one Notice on its pull request, once per head, explaining the conflict is its own', async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean' });
  await until(h, () => ownTrunkConflictNotices(remote, 8).length > 0, 'a Notice on the pull request');
  const [notice] = ownTrunkConflictNotices(remote, 8);
  assert.match(notice!.body, /conflict is its own/);
  assert.match(notice!.body, /pull request #7 \(#1\)/);
  assert.match(notice!.body, /updates the bottom `factory\/1-a` of the stack with the trunk and repairs in cascade/);
  assert.equal(ownTrunkConflictNotices(remote, 2).length, 0, 'nothing on the Ticket');
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.equal(ownTrunkConflictNotices(remote, 8).length, 1, 'told once per head');
  assert.deepEqual(
    (await showOf(h, ids[2]!)).notices?.map(item => [item.code, item.publication.state]),
    [['STACK_OWN_TRUNK_CONFLICT', 'published']],
  );
  assert.equal((await showOf(h, ids[2]!)).stack?.trunkConflict?.code, 'STACK_OWN_TRUNK_CONFLICT');
});

test('a Stacked Work ready in STACK_TRUNK_CONFLICT over a clean Base is reclassified to STACK_OWN_TRUNK_CONFLICT on the next evaluation, with no migration', async t => {
  const { h, ids, remote } = await trunkConflictPair(t, { base: 'clean' });
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const work = (await tx.doc(works, ids[2]!, null)).work!;
    const at = work.checks!.latest.at;
    work.stack!.trunkConflict = {
      code: 'STACK_TRUNK_CONFLICT',
      baseHead: 'd'.repeat(40),
      head: divergedHead,
      since: at,
      nextStep: 'The pull request conflicts only with the trunk: the Factory resolves it after the Base factory/1-a is merged; nothing to do meanwhile.',
    };
    work.readiness = { ...work.readiness!, internal: 'ready', flag: { ...work.readiness!.flag, factory: 'ready', observed: 'ready' } };
  }, BACKGROUND_CONTEXT);
  await opened.close();
  const pull = observedOf(remote, 8);
  pull.pullRequest = { ...pull.pullRequest, draft: false };
  await (await h.start()).time.sleeping();
  await until(h, works => works[2]!.stack?.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT', 'reclassified');
  await until(h, works => works[2]!.readiness?.flag.observed === 'draft', 'back to draft');
  const work = await showOf(h, ids[2]!);
  assert.equal(work.readiness?.internal, 'not-ready');
  assert.ok(work.readiness?.latest.reasons.some(item => item.code === 'MERGE_CONFLICT'));
  assert.equal(work.correction, null);
});

test('in a stack of three, a middle Work in STACK_TRUNK_CONFLICT keeps the ADR 0021 behavior for the Work above', async t => {
  const { h } = await publishedPair(t, {
    top: 'published',
    heads: { 2: divergedHead, 3: topHead },
    execution: remote => {
      remote.graph = { [divergedHead]: ['d'.repeat(40)], [topHead]: [divergedHead] };
      conflicting(remote, 7);
      conflicting(remote, 8);
      conflicting(remote, 9);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  const works = await h.byNumber();
  assert.deepEqual(
    [works[1]!.correction?.reasons?.[0]?.code, works[2]!.stack?.trunkConflict?.code, works[3]!.stack?.trunkConflict?.code],
    ['MERGE_CONFLICT', 'STACK_TRUNK_CONFLICT', 'STACK_TRUNK_CONFLICT'],
  );
  assert.deepEqual([works[2]!.readiness?.internal, works[3]!.readiness?.internal, works[3]!.correction], ['ready', 'ready', null]);
});

test('a Stacked Work already stopped in REPAIR_EVENT_ALREADY_TREATED by a conflict only with the trunk is reclassified, with no migration', async t => {
  const { h, ids } = await trunkConflictPair(t);
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const work = (await tx.doc(works, ids[2]!, null)).work!;
    const reason = {
      ...{ code: 'MERGE_CONFLICT' as const, subject: 'factory/1-a', headSha: divergedHead, baseTip: work.checks!.latest.pullRequest.baseTip },
      ...{ observedAt: work.checks!.latest.at, evidence: ['mergeable:false'] },
    };
    const at = work.checks!.latest.at;
    work.corrections = [
      {
        correctionId: 'c-old',
        sequence: 1,
        openedAt: at,
        closedAt: at,
        charged: true,
        outcome: 'published',
        reasons: [reason],
        head: divergedHead,
        basisExecutionId: null,
      },
    ];
    work.impediments = [repeatedImpediment([reason], ['c-old'], at)];
    if (work.stack) work.stack.trunkConflict = null;
  }, BACKGROUND_CONTEXT);
  await opened.close();
  await (await h.start()).time.sleeping();
  await until(h, works => works[2]!.stack?.trunkConflict?.code === 'STACK_TRUNK_CONFLICT', 'reclassified');
  const work = await showOf(h, ids[2]!);
  assert.deepEqual([work.impediments, work.correction], [[], null]);
});

test('a Base that itself conflicts with the trunk gets its own conflict Repair; the Work above, containing it, waits in STACK_TRUNK_CONFLICT', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    heads: { 2: divergedHead },
    execution: remote => {
      shared = remote;
      remote.graph = { [divergedHead]: ['d'.repeat(40)] };
      conflicting(remote, 7);
      conflicting(remote, 8);
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2]);
  assert.ok(shared);
  assert.deepEqual(
    (await correctionOf(h, ids[1]!))?.reasons?.map(item => [item.code, item.subject]),
    [['MERGE_CONFLICT', 'main']],
  );
  const above = await showOf(h, ids[2]!);
  assert.deepEqual([above.correction, above.stack?.trunkConflict?.code], [null, 'STACK_TRUNK_CONFLICT']);
});

test('in a stack of three, only the Work right above the changed Base is rebased: the one above it waits for it to be ready again', async t => {
  const { h } = await publishedPair(t, {
    top: 'published',
    heads: { 2: divergedHead, 3: topHead },
    execution: remote => executionDoubles(remote, []).ports,
  });
  await joined(h, [2, 3]);
  const works = await h.byNumber();
  assert.equal((await correctionOf(h, works[2]!.work_id))?.reasons?.[0]?.code, 'BASE_UPDATE_REQUIRED');
  assert.equal(await correctionOf(h, works[3]!.work_id), null, '#2 has its own Repair under way: #3 is not rebased onto a head about to change');
});

/** #2's own head, over #1's head ('d'): the stacked pull request already contains its Base. */
const stackedGraph = { [divergedHead]: ['d'.repeat(40)] };
/**
 * GitHub's retarget of #8 to the trunk after #1's merge, without its rebase (a conflict with the trunk): no force push, the head kept.
 */
const retargetOnly = {
  events: ['automatic_base_change_succeeded'],
  before: samePatch('d'.repeat(40), divergedHead, 'd'.repeat(40)),
  after: { ...samePatch(mergeCommit, divergedHead, 'd'.repeat(40)), behindBy: 1 },
};
/** #1 merged at `mergeCommit` and #8 retargeted to the trunk by GitHub without a rebase, still at #2's head and conflicting there. */
const retargetedWithoutRebase = (
  t: { after(fn: () => Promise<void>): void },
  facts: Parameters<typeof mergedBase>[1] = retargetOnly,
  options: Parameters<typeof mergedBase>[2] = {},
) =>
  mergedBase(t, facts, {
    mergeable: false,
    head: divergedHead,
    heads: { 2: divergedHead },
    graph: stackedGraph,
    configured: { correctionLimit: 0 },
    ...options,
  });

test("after its Base's merge without GitHub's rebase, the Stacked Work leaves the stack and a free Repair rebases its own commits onto the merge commit", async t => {
  const { h } = await retargetedWithoutRebase(t);
  const stacked = (await h.byNumber())[2]!;
  const work = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.deepEqual([work.publication?.base, work.publication?.pullRequest?.headSha], ['main', divergedHead], 'the pull request follows on the trunk');
  assert.deepEqual(
    work.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.upstream]),
    [['BASE_MERGED', 'main', divergedHead, mergeCommit, 'd'.repeat(40)]],
    "only the Work's own commits, over the Base's merged head, onto the merge commit",
  );
  const repair = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].at(-1)!;
  assert.deepEqual(
    [repair.request.base, repair.request.repair?.reasons.map(item => item.code), repair.charge?.counter, repair.charge?.correctionId],
    ['main', ['BASE_MERGED'], null, work.correction?.correctionId],
    'dispatched over the trunk, free',
  );
  assert.equal(work.budget?.corrections.consumed, 0);
  assert.deepEqual(
    work.history.flatMap(item => (item.event === 'stack-left' ? [item.detail] : [])),
    ['factory/1-a->main'],
  );
  const codes = stacked.impediments.map(item => item.code);
  for (const code of ['REPAIR_EVENT_ALREADY_TREATED', 'CORRECTION_LIMIT_REACHED', 'BASE_TARGET_CHANGED']) assert.ok(!codes.includes(code), code);
  assert.ok(!(work.checks?.latest.reasons ?? []).some(item => item.code === 'BASE_NOT_WORK_BASE'), 'its pull request is on its base');
});

test("a repository that updates repairs by merge still rebases the Work's own commits onto the merge commit after its Base's merge", async t => {
  // The move alone is revalidated from the Works' records, with no update method; with another reason, the configured merge is recorded.
  const cases: [string, Parameters<typeof mergedBase>[2], string[], string | undefined][] = [
    ['the move alone', {}, ['BASE_MERGED'], undefined],
    ['with a failed required check', { meanwhile: remote => failing(remote, 8) }, ['BASE_MERGED', 'REQUIRED_CHECK_FAILED'], 'merge'],
  ];
  for (const [label, options, codes, update] of cases) {
    const { h, ids } = await retargetedWithoutRebase(t, retargetOnly, { configured: { correctionLimit: 1, repairUpdate: 'merge' }, ...options });
    const work = await showOf(h, ids[2]!);
    const repair = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].at(-1)!;
    const request = repair.request.repair!;
    assert.deepEqual([request.reasons.map(item => item.code).sort(), request.update], [codes, update], label);
    // The Builder's prompt as the dispatch builds it from the recorded request.
    const section = repairSection({ ...request, base: repair.request.base, branch: repair.request.branch, checkout: '/w', repairUpdate: request.update }).join(
      '\n',
    );
    assert.ok(section.includes(`rebase --onto ${mergeCommit} ${'d'.repeat(40)}`), `${label}: only its own commits are replayed`);
    assert.doesNotMatch(section, /MERGE the base/, `${label}: never merged`);
    await h.stop();
  }
});

test('a Stacked Work held by an earlier conflict Repair against its Base is released by the Repair onto the trunk, whose target changed', async t => {
  const at = new Date().toISOString();
  const conflict = { code: 'MERGE_CONFLICT' as const, subject: 'factory/1-a', headSha: divergedHead, baseTip: 'd'.repeat(40), observedAt: at, evidence: [] };
  const { h } = await retargetedWithoutRebase(t, retargetOnly, {
    stacked: work => {
      const closed = { correctionId: 'c-old', sequence: 1, openedAt: at, closedAt: at, charged: true, outcome: 'published' as const, head: divergedHead };
      work.corrections = [{ ...closed, reasons: [conflict], basisExecutionId: work.publication!.basisExecutionId }];
      work.impediments = [repeatedImpediment([conflict], ['c-old'], at)];
    },
  });
  const stacked = (await h.byNumber())[2]!;
  const work = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.deepEqual(
    work.correction?.reasons?.map(item => item.code),
    ['BASE_MERGED'],
  );
  assert.ok(!stacked.impediments.some(item => item.code === 'REPAIR_EVENT_ALREADY_TREATED'), 'the old conflict against the Base holds it no longer');
});

test('in a stack of three, the Work above waits for the Repair onto the trunk below it, then follows by the base update Repair onto its new head', async t => {
  const { h, ids, remote } = await retargetedWithoutRebase(t, retargetOnly, {
    top: 'published',
    heads: { 2: divergedHead, 3: topHead },
    graph: { ...stackedGraph, [topHead]: [divergedHead] },
  });
  assert.equal((await correctionOf(h, ids[2]!))?.reasons?.[0]?.code, 'BASE_MERGED');
  assert.equal(await correctionOf(h, ids[3]!), null, '#2 has its Repair under way: #3 is not rebased onto a head about to change');
  // #2's Repair publishes its rebased head on the trunk, and #2 is ready for human review again there.
  const repairedHead = '9'.repeat(40);
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[2]!, work => {
    const repaired = readyPublication(work.work_id, { headSha: repairedHead });
    Object.assign(work, {
      previousExecutions: [...work.previousExecutions, work.execution],
      execution: basisExecution('repaired', repairedHead),
      publication: { ...repaired, basisExecutionId: 'repaired', verified: { ...repaired.verified!, executionId: 'repaired' } },
    });
    Object.assign(work.publication!, { branch: 'factory/2-b', base: 'main' });
    Object.assign(work.publication!.pullRequest!, { pullRequestId: 9008, nodeId: 'PR_node8', number: 8, headRef: 'factory/2-b', base: 'main' });
    Object.assign(work, { branch: 'factory/2-b', correction: null, questions: [] });
    work.execution!.request.base = 'main';
  });
  await opened.close();
  const observed = remote.pullRequests![8]! as Extract<PullRequestObservation, { kind: 'observed' }>;
  observed.pullRequest = { ...observed.pullRequest, headSha: repairedHead, mergeable: true, rebaseable: true };
  if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, headSha: repairedHead };
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 8 && !(await correctionOf(h, ids[3]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[3]!))?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/2-b', topHead, repairedHead]],
    '#3 follows by the existing cascade',
  );
});

/** The `factory repair` an operator asked for #2 before its Base's merge was recognized, still waiting for a correction. */
function explicitRepairPending(work: WorkRecord) {
  const at = new Date().toISOString();
  const feedback = {
    ...{ feedbackId: 'repair-r1', origin: 'local-cli' as const, author: null, url: null, version: divergedHead, submittedAt: at },
    ...{ sha256: 'a'.repeat(64), content: 'Rebase onto main and resolve the conflict.', comments: [] },
  };
  work.feedback = {
    ...{ pullRequestCursor: null, observedAt: null, ignored: [] },
    requests: [
      {
        ...{ feedbackId: 'repair-r1', code: 'EXPLICIT_REPAIR' as const, feedback, recordedAt: at, recordedHead: divergedHead, state: 'pending' as const },
        ...{ correctionId: null, closedAt: null, outcome: null },
      },
    ],
  };
}
/** An operator's CHANGES_REQUESTED review of #8 at #2's head, submitted after the Works were admitted. */
const changesRequested = (remote: Remote) => {
  const review = {
    ...{ reviewId: 801, author: { id: 7, login: 'operator-one', type: 'User' }, state: 'CHANGES_REQUESTED', commitId: divergedHead },
    ...{
      submittedAt: new Date(Date.now() + 1000).toISOString(),
      body: 'Rename the flag.',
      url: 'https://github.com/acme/project/pull/8#pullrequestreview-801',
    },
  };
  (remote.feedback ??= {})[8] = { reviews: [review] } as NonNullable<Remote['feedback']>[number];
};

test("after its Base's merge without GitHub's rebase, every Repair asked for the Work goes with BASE_MERGED onto the trunk and is charged once", async t => {
  const cases: [string, Parameters<typeof mergedBase>[2], string][] = [
    ['factory repair', { stacked: explicitRepairPending }, 'EXPLICIT_REPAIR'],
    ['a failed required check', { meanwhile: remote => failing(remote, 8) }, 'REQUIRED_CHECK_FAILED'],
    ['a human review', { meanwhile: changesRequested }, 'HUMAN_CHANGES_REQUESTED'],
  ];
  for (const [label, options, code] of cases) {
    const { h, ids } = await retargetedWithoutRebase(t, retargetOnly, { configured: { correctionLimit: 1 }, ...options });
    const work = await showOf(h, ids[2]!);
    const repair = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].at(-1)!;
    assert.deepEqual(
      [repair.request.base, repair.request.repair?.reasons.map(item => item.code).sort()],
      ['main', ['BASE_MERGED', code].sort()],
      `${label}: one Execution over the trunk, with both reasons`,
    );
    const merged = repair.request.repair?.reasons.find(item => item.code === 'BASE_MERGED');
    assert.deepEqual([merged?.baseTip, merged?.upstream], [mergeCommit, 'd'.repeat(40)], `${label}: onto the merge commit`);
    assert.equal(repair.charge?.counter, 'corrections', `${label}: a reason besides BASE_MERGED is charged`);
    assert.ok(!work.history.some(item => item.event === 'execution-released' && item.detail === 'ORIGIN_BASE_ABSENT'), `${label}: never the deleted Base`);
    await h.stop();
  }
});

test("a person's base change after GitHub's retarget is not adopted: nothing is repaired", async t => {
  const { h } = await retargetedWithoutRebase(t, { ...retargetOnly, events: ['automatic_base_change_succeeded', 'base_ref_changed'] }, { merged: mergeCommit });
  const stacked = (await h.byNumber())[2]!;
  const work = ((await h.control().inspect({ kind: 'show', work_id: stacked.work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.deepEqual([work.publication?.base, work.publication?.pullRequest?.headSha], ['factory/1-a', divergedHead], 'the change stays a person');
  assert.ok(!work.history.some(item => item.event === 'publication-base-merge-adopted'));
  assert.ok(!(work.correction?.reasons ?? []).some(item => item.code === 'BASE_MERGED'), 'no Repair onto the trunk');
  assert.notEqual(stacked.readiness?.internal, 'ready');
});

test('siblings over the same ready Dependency both start stacked over it, in parallel', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [2] }), remoteIssue(2), remoteIssue(3, { blockedBy: [2] })] };
  const { h, base } = await withReadyBase(t, remote, { ...scope, stackedPullRequests: true });
  const works = await h.byNumber();
  for (const number of [1, 3]) {
    assert.equal(works[number]!.dependencies.latest!.stackedOn?.work_id, base, `#${number}`);
    assert.deepEqual([works[number]!.impediments, works[number]!.dispatch.reasons], [[], ['EXECUTION_NOT_ENABLED']], `#${number}`);
  }
});

/** #2 and #3 (and #4 with `fourth`) published as siblings over #1's branch, cycled until each of them is retargeted or on the stack. */
async function siblings(
  t: { after(fn: () => Promise<void>): void },
  options: {
    heads?: Record<number, string>;
    fourth?: boolean;
    merges?: boolean;
    configured?: { correctionLimit?: number };
    graph?: Remote['graph'];
    trunk?: boolean;
  } = {},
) {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    over: 1,
    ...options,
    execution: remote => {
      shared = remote;
      if (options.merges) remote.ownMerges = { mergedAt: {} };
      if (options.graph) remote.graph = options.graph;
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, options.fourth ? [2, 3, 4] : [2, 3]);
  return { h, ids, remote: shared! };
}
const showOf = async (h: Awaited<ReturnType<typeof publishedPair>>['h'], work_id: string) =>
  ((await h.control().inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>).work;

test('the second sibling to publish is retargeted to the first on top of the stack and joins above it: [Dependency, first, second]', async t => {
  const { h, ids, remote } = await siblings(t);
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]]);
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'changePullBase').map(call => call.args),
    [{ pullRequest: 9, base: 'factory/2-b' }],
  );
  const second = (await h.byNumber())[3]!;
  assert.deepEqual(
    [second.stack?.base, second.stack?.ticket, second.stack?.basePullRequest, second.stack?.stack],
    [ids[2], '#2', 8, 1],
    'its Base is the Work right below it, not its Dependency',
  );
  const work = await showOf(h, second.work_id);
  assert.equal(work.publication?.base, 'factory/2-b');
  assert.ok(work.history.some(item => item.event === 'stack-retargeted'));
  assert.equal(work.correction, null, 'it already contained the top head: nothing to rebase');
});

test("a sibling that does not contain the top's head is rebased onto the top's branch by a free Repair before it joins", async t => {
  const { h, ids, remote } = await siblings(t, { heads: { 3: divergedHead }, configured: { correctionLimit: 0 } });
  const correction = await correctionOf(h, ids[3]!);
  assert.deepEqual(
    correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/2-b', divergedHead, 'd'.repeat(40)]],
  );
  assert.match(correction?.nextStep ?? '', /not charged to the corrections budget/);
  assert.equal((await showOf(h, ids[3]!)).budget?.corrections.consumed, 0);
  assert.deepEqual(remote.nativeStacks, [[7, 8]], 'it joins only once it contains the top');
});

test('a sibling whose pull request conflicts with the top it was retargeted to gets the conflict Repair of today', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    over: 1,
    heads: { 3: divergedHead },
    execution: remote => ((shared = remote), executionDoubles(remote, []).ports),
  });
  const pull = shared!.pullRequests![9] as Extract<PullRequestObservation, { kind: 'observed' }>;
  pull.pullRequest = { ...pull.pullRequest, mergeable: false, rebaseable: false };
  await joined(h, [2, 3]);
  const reasons = (await correctionOf(h, ids[3]!))?.reasons?.map(item => [item.code, item.subject]);
  assert.ok(
    reasons?.some(([code, subject]) => code === 'MERGE_CONFLICT' && subject === 'factory/2-b'),
    JSON.stringify(reasons),
  );
});

/** The Repair of a Work ended with its pull request at `head`: published, linked, and nothing left under way. */
async function rebasedTo(h: Awaited<ReturnType<typeof publishedPair>>['h'], remote: Remote, work_id: string, number: number, head: string) {
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.correction = null;
    work.queue = { ...work.queue, pending: false };
    work.impediments = [];
    work.publication!.pullRequest = { ...work.publication!.pullRequest!, headSha: head };
    work.publication!.linkedHeads = [...(work.publication!.linkedHeads ?? []), head];
  }, BACKGROUND_CONTEXT);
  await opened.close();
  const pull = remote.pullRequests![number] as Extract<PullRequestObservation, { kind: 'observed' }>;
  pull.pullRequest = { ...pull.pullRequest, headSha: head };
  if (pull.recheck.state === 'complete') pull.recheck.value = { ...pull.recheck.value, headSha: head };
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) await h.cycle();
}

test('when another sibling took the top during the Repair, the Work is retargeted and rebased onto the new top, and ends on the stack', async t => {
  const rebased = '6'.repeat(40);
  const again = '7'.repeat(40);
  const graph = { [topHead]: ['d'.repeat(40)], [rebased]: ['d'.repeat(40)], [again]: [topHead] };
  const { h, ids, remote } = await siblings(t, { heads: { 3: divergedHead, 4: topHead }, fourth: true, graph });
  assert.deepEqual(remote.nativeStacks, [[7, 8, 10]], '#4 contained the top and joined while #3 was being rebased');
  await rebasedTo(h, remote, ids[3]!, 9, rebased);
  const correction = await correctionOf(h, ids[3]!);
  assert.deepEqual(
    correction?.reasons?.map(item => [item.code, item.subject, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/4-d', topHead]],
    'refused on #2, retargeted to #4, rebased again',
  );
  assert.equal((await h.byNumber())[3]!.stack?.base, ids[4]);
  await rebasedTo(h, remote, ids[3]!, 9, again);
  assert.deepEqual(remote.nativeStacks, [[7, 8, 10, 9]]);
  assert.deepEqual([(await h.byNumber())[3]!.stack?.base, (await h.byNumber())[3]!.stack?.stack], [ids[4], 1]);
});

test("the merge of the linearized stack's top by merge-async delivers every Work of the stack", async t => {
  const { h, remote } = await siblings(t, { merges: true });
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]]);
  assert.deepEqual(mergePullRequest(remote, 9, 'merge-async'), { status: 200 });
  await h.cycle();
  const works = await h.byNumber();
  assert.deepEqual([works[1]!.result, works[2]!.result, works[3]!.result], ['delivered', 'delivered', 'delivered']);
});

test("GitHub's merge of a stacked pull request fails while it does not descend linearly from its Base, and succeeds after its rebase", () => {
  const pull = (number: number, headSha: string) => {
    const observed = observedPull({ headSha });
    return { ...observed, pullRequest: { ...observed.pullRequest, number } };
  };
  const remote: Remote = { pulls: {}, issues: [], nativeStacks: [[7, 8]], pullRequests: { 7: pull(7, 'd'.repeat(40)), 8: pull(8, divergedHead) } };
  assert.deepEqual(mergePullRequest(remote, 8, 'merge-async'), { status: 405, message: 'Stack needs to be rebased' });
  remote.graph = { [topHead]: ['d'.repeat(40)] };
  remote.pullRequests![8] = pull(8, topHead);
  assert.deepEqual(mergePullRequest(remote, 8, 'merge-async'), { status: 200 });
});

test('a Base counts as ready only at its pull request current head, with no correction or activity of its own', () => {
  const publication = readyPublication('w-base', { headSha: divergedHead });
  const at = (headSha: string, change: Partial<WorkRecord> = {}) =>
    baseHeadOf({
      work_id: 'w-base',
      result: 'open',
      publication,
      correction: null,
      queue: { pending: false },
      execution: null,
      readiness: { internal: 'ready', flag: { observed: 'ready' }, latest: { basis: { headSha } } },
      ...change,
    } as unknown as WorkRecord)?.ready;
  assert.equal(at(divergedHead), true);
  assert.equal(at('d'.repeat(40)), false, 'ready at an older head: its own Repair is not re-evaluated yet');
  assert.equal(at(divergedHead, { queue: { pending: true } } as Partial<WorkRecord>), false, 'a Repair of its own is queued');
});

/** Cycles until `predicate` holds over the Works by Ticket number (at most `rounds` polling cycles). */
async function until(h: Awaited<ReturnType<typeof publishedPair>>['h'], predicate: (works: Record<number, WorkView>) => boolean, label: string, rounds = 8) {
  for (let round = 0; round < rounds && !predicate(await h.byNumber()); round++) await h.cycle();
  assert.ok(predicate(await h.byNumber()), label);
}
const stopOf = (work: WorkView) => [work.impediments.filter(item => item.code === 'STACK_STOPPED').length, work.stackStop?.cause ?? null];
const stoppedNotices = (remote: Remote, number: number) =>
  (remote.comments?.[number] ?? []).filter(item => item.body.includes('Software Factory notice') && item.body.includes('in its stack'));

/** [#1, #2, #3] on one native stack [7, 8, 9], each over the Work below it, with the merges of the own pull requests read. */
async function stackOfThree(t: { after(fn: () => Promise<void>): void }) {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    execution: remote => {
      shared = remote;
      remote.ownMerges = { mergedAt: {} };
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 3]);
  assert.deepEqual(shared!.nativeStacks, [[7, 8, 9]]);
  return { h, ids, remote: shared! };
}

test('a Base closed without merge stops the Stacked Work with a Notice; reopening it resumes the Work with no act of the operator', async t => {
  const { h, remote } = await stackOfThree(t);
  setPullState(remote, 8, 'closed');
  await until(h, works => works[2]!.result === 'closed-unmerged' && works[3]!.stackStop != null, '#3 stops once #2 is closed');
  const stopped = (await h.byNumber())[3]!;
  assert.deepEqual(stopped.stackStop && 'stopped' in stopped.stackStop && [stopped.stackStop.stopped.ticket, stopped.stackStop.stopped.pullRequest], ['#2', 8]);
  assert.deepEqual([stopOf(stopped), stopped.dispatch.reasons.includes('STACK_STOPPED')], [[1, 'base-closed'], true], 'no new Execution starts');
  await until(h, () => stoppedNotices(remote, 3).length === 1, 'one Notice on #3');
  assert.match(stoppedNotices(remote, 3)[0]!.body, /Reopen pull request #8 to continue/);
  assert.doesNotMatch(stoppedNotices(remote, 3)[0]!.body, /not a Dependency/, '#2 is the Dependency of #3');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]], 'nothing is taken off the stack');
  setPullState(remote, 8, 'open');
  await until(h, works => works[2]!.result === 'open' && !works[3]!.stackStop, 'reopening #8 resumes #3');
  assert.deepEqual(stopOf((await h.byNumber())[3]!), [0, null]);
  assert.equal(stoppedNotices(remote, 3).length, 1, 'nothing else is told');
});

test('a pull request closed without merge stops every Work above it in the stack, each with its own Notice; reopening it resumes them all', async t => {
  const { h, remote } = await siblings(t, { fourth: true, merges: true });
  const order = remote.nativeStacks![0]!;
  assert.equal(order.length, 4);
  const [, middle, ...above] = order;
  const numberOf = (pull: number) => pull - 6;
  setPullState(remote, middle!, 'closed');
  await until(h, works => above.every(pull => works[numberOf(pull)]!.stackStop != null), 'every Work above the closed pull request stops');
  const works = await h.byNumber();
  for (const pull of above) {
    const stop = works[numberOf(pull)]!.stackStop;
    assert.deepEqual(
      stop && 'stopped' in stop && [stop.cause, stop.stopped.pullRequest, stop.dependency],
      ['base-closed', middle, false],
      `#${numberOf(pull)}`,
    );
  }
  assert.deepEqual([works[1]!.stackStop ?? null, works[1]!.result], [null, 'open'], 'the Work below is not stopped');
  await until(h, () => above.every(pull => stoppedNotices(remote, numberOf(pull)).length === 1), 'one Notice per Ticket');
  for (const pull of above)
    assert.match(
      stoppedNotices(remote, numberOf(pull))[0]!.body,
      new RegExp(`Pull request #${middle} of #${numberOf(middle!)}.*\\n#${numberOf(middle!)} is not a Dependency of this Work`),
    );
  setPullState(remote, middle!, 'open');
  await until(h, works => above.every(pull => !works[numberOf(pull)]!.stackStop), 'reopening it resumes the whole pile');
});

test('a cancelled Base stops the Stacked Work; removing the label of the stopped Work cancels it', async t => {
  const { h, remote } = await stackOfThree(t);
  removeLabel(remote.issues[1]!, 'ready-for-agent');
  await until(h, works => works[2]!.result === 'cancelled' && works[3]!.stackStop?.cause === 'base-cancelled', '#3 stops once #2 is cancelled');
  assert.equal(stopOf((await h.byNumber())[3]!)[0], 1);
  removeLabel(remote.issues[2]!, 'ready-for-agent');
  await until(h, works => works[3]!.result === 'cancelled', 'removing the label cancels the stopped Work');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]], 'nothing is taken off the stack');
});

test('a stack undone by a person stops its Works with a Notice; the Factory never stacks them again; stacking them again resumes them', async t => {
  const { h, remote } = await stackOfThree(t);
  const joins = () => h.github.calls.filter(call => call.method === 'joinStack').length;
  const before = joins();
  unstack(remote, 9);
  await until(h, works => works[2]!.stackStop?.cause === 'unstacked' && works[3]!.stackStop?.cause === 'unstacked', 'both stop');
  await until(h, () => stoppedNotices(remote, 3).length === 1 || (remote.comments?.[3] ?? []).some(item => /taken off its stack/.test(item.body)), 'a Notice');
  assert.ok((remote.comments?.[3] ?? []).some(item => /Pull request #9 of this Work was taken off its stack on GitHub/.test(item.body)));
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.deepEqual([joins(), remote.nativeStacks], [before, [[]]], 'the Factory does not stack them again');
  remote.nativeStacks!.push([7, 8, 9]);
  await until(h, works => !works[2]!.stackStop && !works[3]!.stackStop, 'the stack done again resumes both');
  removeLabel(remote.issues[2]!, 'ready-for-agent');
  unstack(remote, 9);
  await until(h, works => works[3]!.result === 'cancelled', 'removing the label cancels a Work stopped by an undone stack');
});

test("a join refused because a person's pull request is the top of the stack stops the Work; arranging the stack resumes it", async t => {
  let shared: Remote | undefined;
  const { h } = await publishedPair(t, {
    execution: remote => {
      shared = remote;
      remote.nativeStacks = [[7, 99]];
      return executionDoubles(remote, []).ports;
    },
  });
  await until(h, works => works[2]!.stackStop?.cause === 'join-refused', 'the join is refused');
  const stop = (await h.byNumber())[2]!.stackStop;
  assert.deepEqual(stop?.cause === 'join-refused' && [stop.code, stop.top], ['BASE_NOT_STACK_TOP', 99]);
  assert.deepEqual(shared!.nativeStacks, [[7, 99]], "nothing is stacked over a person's pull request");
  assert.equal(h.github.calls.filter(call => call.method === 'changePullBase').length, 0, 'the pull request is not retargeted');
  shared!.nativeStacks![0]!.pop();
  await until(h, works => !works[2]!.stackStop && works[2]!.stack?.stack != null, 'arranging the stack resumes the Work, which joins it');
  assert.deepEqual(shared!.nativeStacks, [[7, 8]]);
});

test('a join refused because the pull request is already on another stack stops the Work; arranging the stack resumes it', async t => {
  let shared: Remote | undefined;
  const { h } = await publishedPair(t, {
    execution: remote => {
      shared = remote;
      remote.nativeStacks = [[50, 8]];
      return executionDoubles(remote, []).ports;
    },
  });
  await until(h, works => works[2]!.stackStop?.cause === 'join-refused', 'the join is refused');
  const refused = (await h.byNumber())[2]!.stackStop;
  assert.equal(refused?.cause === 'join-refused' && refused.code, 'PULL_REQUEST_IN_ANOTHER_STACK');
  shared!.nativeStacks = [[7, 8]];
  await until(h, works => !works[2]!.stackStop && works[2]!.stack?.stack != null, 'arranged: it resumes');
});

test('a Work whose Base was taken off the stack it joined is refused rather than put with it at the bottom of a new stack', async t => {
  const { h, ids, remote } = await stackOfThree(t);
  await h.stop();
  unstack(remote, 9);
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    // #3 had not joined yet when a person took #2 off the stack.
    (await tx.doc(works, ids[3]!, null)).work!.stack = null;
  }, BACKGROUND_CONTEXT);
  await opened.close();
  await (await h.start()).time.sleeping();
  await until(h, works => works[3]!.stackStop?.cause === 'join-refused', '#3 is refused');
  const refused = (await h.byNumber())[3]!.stackStop;
  assert.equal(refused?.cause === 'join-refused' && refused.code, 'BASE_NOT_IN_STACK');
  assert.deepEqual([(await h.byNumber())[2]!.stackStop?.cause, remote.nativeStacks], ['unstacked', [[]]], 'no new stack');
  remote.nativeStacks!.push([7, 8]);
  await until(h, works => !works[2]!.stackStop && !works[3]!.stackStop, '#2 back on its stack: both resume');
  assert.deepEqual(remote.nativeStacks, [[], [7, 8, 9]]);
});

const reviewedPatch = 'f'.repeat(40);
const trunkHead = 'e'.repeat(40);
/**
 * #1 published with pull request #7 on the trunk and ready for human review; #2, blocked by #1, stacks over it and its first Execution, over
 * #1's branch at `reviewedOn`, implements `ownHead` with `reviewedPatch` as its patch identity and pushes it. While that Builder works, the
 * developer merges #7 at `mergeCommitSha` (how, as GitHub reports it) and the Factory sees #1 Delivered; then the Builder hands off.
 * `scripts`: what the Builder does afterwards. Cycles until #2 is published.
 */
async function mergedDuringExecution(
  t: { after(fn: () => Promise<void>): void },
  mergeCommitSha: string,
  scripts: Script[],
  options: { unread?: boolean } = {},
) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2, { blockedBy: [1] })],
    pullRequests: { 7: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, headRef: 'factory/1-a' } } },
    refs: { 'factory/1-a': reviewedOn },
    ownMerges: { mergedAt: {} },
  };
  let release!: () => void;
  const hold = new Promise<void>(resolve => (release = resolve));
  const queue: Script[] = [];
  const doubles = executionDoubles(remote, queue);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true, correctionLimit: 0 }, doubles.ports, app);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { headRef: 'factory/1-a' });
    work.branch = 'factory/1-a';
  });
  await opened.close();
  queue.push({ kind: 'implement', head: ownHead, patchId: reviewedPatch, hold, pushes: true }, ...scripts);
  await (await h.start()).time.sleeping();
  const activated = () => doubles.calls.some(call => call.kind === 'activate' && (call.detail as Activation).prompt.includes(ids[2]!));
  for (let round = 0; round < 10 && !activated(); round++) await h.cycle();
  assert.ok(activated(), "#2's Execution started over #1's branch");
  mergePullRequest(remote, 7, 'merge');
  const merged = remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>;
  // With `unread`, GitHub confirms the merge without giving its commit: the delivery is recorded without it.
  merged.pullRequest = { ...merged.pullRequest, mergeCommitSha: options.unread ? null : mergeCommitSha };
  Object.assign(remote.issues[0]!, { state: 'closed', stateReason: 'completed' });
  for (let round = 0; round < 10 && (await h.byNumber())[1]!.result !== 'delivered'; round++) await h.cycle();
  assert.equal((await h.byNumber())[1]!.result, 'delivered', '#1 Delivered while #2 runs');
  release();
  const show = async () => ((await h.control().inspect({ kind: 'show', work_id: ids[2]! })) as Extract<ShowView, { kind: 'work' }>).work;
  for (let round = 0; round < 20 && (await show()).publication?.state !== 'published'; round++) await h.cycle();
  const work = await show();
  const executions = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
  const own = new Set(executions.map(item => item.executionId));
  const activations = doubles.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  return {
    h,
    remote,
    work,
    executions,
    activations: activations.filter(item => own.has(item.executionId)),
    reviewers: doubles.calls.filter(call => call.kind === 'activate-spec').length,
  };
}
/** The Builder's publication as GitHub sees it: its own branch at the verified commit and one draft pull request against the `--base` it was told. */
const publishOver = (remote: Remote, activation: Activation) => {
  const { workId, branch, head } = facts(activation.prompt);
  const base = /--base (\S+)/.exec(activation.prompt)![1]!;
  (remote.refs ??= {})[branch] = head;
  const own = ownPull(workId, branch, head, { baseRef: base, number: 11, pullRequestId: 9011, url: 'https://github.com/acme/project/pull/11' });
  remote.pulls[2] = [...(remote.pulls[2] ?? []), { ...own, body: own.body!.replace('Closes #3', 'Closes #2') }];
};
/** Its pull request opened once, against the trunk, at the rebased head; nothing charged, asked or said on the Ticket. */
function assertPublishedOnTrunk(flow: Awaited<ReturnType<typeof mergedDuringExecution>>, label: string) {
  const { work, remote } = flow;
  assert.deepEqual(
    remote.pulls[2]!.map(item => [item.baseRef, item.headSha]),
    [['main', trunkHead]],
    `${label}: one pull request, against the trunk, at the rebased head`,
  );
  assert.deepEqual([work.publication?.state, work.publication?.base, work.pullRequest?.number], ['published', 'main', 11], label);
  assert.equal(work.budget?.corrections.consumed, 0, `${label}: nothing charged`);
  assert.deepEqual([work.questions, work.impediments], [[], []], `${label}: no Question, no block`);
  assert.deepEqual(remote.comments?.[2] ?? [], [], `${label}: nothing said on the Ticket`);
  assert.ok(
    work.history.some(item => item.event === 'stack-left' && item.detail === 'factory/1-a->main'),
    `${label}: the switch is in the history`,
  );
}

test('a Stacked Work whose Base is merged during its Execution finishes it, then is rebased onto the trunk and opens its pull request there, with no new review round', async t => {
  for (const [label, mergeCommitSha] of [
    ["the Base's rebase-merge", '6'.repeat(40)],
    ["the Base's squash-merge", '7'.repeat(40)],
    ["the Base's merge commit", '8'.repeat(40)],
  ] as const) {
    const flow = await mergedDuringExecution(t, mergeCommitSha, [
      { kind: 'implement', head: trunkHead, patchId: reviewedPatch },
      { kind: 'publish', publish: publishOver, end: 'success' },
    ]);
    const [first, repair] = flow.executions;
    assert.equal(flow.executions.length, 2, `${label}: the Execution, then its Repair`);
    assert.deepEqual(
      [first!.request.base, first!.end?.outcome],
      ['factory/1-a', 'completed'],
      `${label}: the Execution over the Base's branch ends uninterrupted`,
    );
    assert.deepEqual(
      [repair!.request.base, repair!.request.repair?.reasons.map(item => [item.code, item.baseTip, item.upstream]), repair!.charge?.counter],
      ['main', [['BASE_MERGED', mergeCommitSha, 'a'.repeat(40)]], null],
      `${label}: the Repair onto the trunk after it, free`,
    );
    const builder = flow.activations.find(item => item.executionId === repair!.executionId && item.phaseId === 'builder-continuation')!;
    assert.ok(builder.prompt.includes(`rebase --onto ${mergeCommitSha} ${'a'.repeat(40)}`), `${label}: only the Work's own commits are replayed`);
    assert.equal(flow.reviewers, 1, `${label}: one review round, before the merge; none for the same patch rebased onto the trunk`);
    assert.deepEqual(
      repair!.review?.rounds.map(item => item.exemption?.kind),
      ['rebased', 'rebased'],
      label,
    );
    assertPublishedOnTrunk(flow, label);
    await flow.h.stop();
  }
});

test('a Repair onto the trunk whose rebase met a conflict, resolved by the Builder, gets a normal review round before its pull request opens on the trunk', async t => {
  const flow = await mergedDuringExecution(t, '6'.repeat(40), [
    { kind: 'implement', head: trunkHead, patchId: '0'.repeat(40) },
    { kind: 'publish', publish: publishOver, end: 'success' },
  ]);
  const repair = flow.executions.at(-1)!;
  assert.deepEqual(
    repair.request.repair?.reasons.map(item => item.code),
    ['BASE_MERGED'],
  );
  const builder = flow.activations.find(item => item.executionId === repair.executionId && item.phaseId === 'builder-continuation')!;
  assert.match(builder.prompt, /Resolve conflicts keeping the intent of both sides/);
  assert.equal(flow.reviewers, 2, 'the changed patch is reviewed again');
  assert.deepEqual(
    repair.review?.rounds.map(item => [item.kind ?? 'review', item.conclusion]),
    [
      ['review', 'clean'],
      ['exemption', 'clean'],
    ],
  );
  assertPublishedOnTrunk(flow, 'conflict');
});

/**
 * #1 published with pull request #7 on the trunk; #2 stacks over it, implements `ownHead` over #1's branch and pushes it, and Control
 * requests its publication against #1's branch. During that publication activation the developer merges #7 by rebase-merge: GitHub moves
 * the trunk to the merge commit and deletes #1's branch, so the Builder creates no pull request (`during`: what else happens meanwhile), and
 * its activation fails. #1's Ticket stays open. Cycles until #2 is published or blocked.
 */
async function mergedDuringPublication(t: { after(fn: () => Promise<void>): void }, during: (remote: Remote) => void = () => {}) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2, { blockedBy: [1] })],
    pullRequests: { 7: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, headRef: 'factory/1-a' } } },
    refs: { 'factory/1-a': reviewedOn },
    ownMerges: { mergedAt: {} },
  };
  const queue: Script[] = [];
  const doubles = executionDoubles(remote, queue);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true, correctionLimit: 0 }, doubles.ports, app);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { headRef: 'factory/1-a' });
    work.branch = 'factory/1-a';
  });
  await opened.close();
  const raced = (target: Remote, activation: Activation) => {
    assert.match(activation.prompt, /--base factory\/1-a/, "the activation was requested against #1's branch");
    mergePullRequest(target, 7, 'merge');
    target.main = (target.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.mergeCommitSha!;
    delete target.refs!['factory/1-a'];
    during(target);
  };
  queue.push(
    { kind: 'implement', head: ownHead, patchId: reviewedPatch, pushes: true },
    { kind: 'publish', publish: raced, end: 'failure' },
    { kind: 'implement', head: trunkHead, patchId: reviewedPatch },
    { kind: 'publish', publish: publishOver, end: 'success' },
  );
  await (await h.start()).time.sleeping();
  const show = async () => ((await h.control().inspect({ kind: 'show', work_id: ids[2]! })) as Extract<ShowView, { kind: 'work' }>).work;
  const settled = (work: WorkView | Awaited<ReturnType<typeof show>>) => ['published', 'blocked'].includes(work.publication?.state ?? '');
  for (let round = 0; round < 30 && !settled(await show()); round++) await h.cycle();
  const work = await show();
  return { h, remote, work, executions: [...work.previousExecutions, ...(work.execution ? [work.execution] : [])] };
}

test("the real sequence of a published stacked pull request against the Base's deleted branch ends in the Repair onto the trunk, waiting for the merge commit instead of blocking", async t => {
  // GitHub confirmed the merge but gave no commit in the read that recorded it: the delivery stands without it, as in the real sequence.
  const hidden = (remote: Remote) => {
    const pull = remote.pullRequests?.[7];
    if (pull?.kind === 'observed') pull.pullRequest = { ...pull.pullRequest, mergeCommitSha: null };
  };
  const { h, remote, work } = await mergedDuringPublication(t, hidden);
  assert.deepEqual(work.impediments, [], 'no Impediment: it waits');
  assert.ok(!work.history.some(item => item.event === 'publication-blocked'), 'never blocked');
  assert.deepEqual(remote.comments?.[2] ?? [], [], 'nothing said on the Ticket');
  const phase = (await h.list()).works.find(item => item.ticket.number === 2)!.phase;
  assert.equal(phase.code, 'BASE_MERGE_COMMIT_UNREAD', 'status shows the wait');
  // Nothing more is asked against the deleted branch: not even the pull request-only continuation the failure used to queue.
  assert.equal(work.history.filter(item => item.event === 'publication-requested').length, 1, 'the request that was already made, and no other');
  // The read that brings the commit completes the Base's delivery: the failed attempt is released and the Repair onto the trunk follows.
  const pull = remote.pullRequests?.[7];
  if (pull?.kind === 'observed') pull.pullRequest = { ...pull.pullRequest, mergeCommitSha: '6'.repeat(40) };
  for (let round = 0; round < 30 && !['published', 'blocked'].includes((await showOf(h, work.work_id)).publication?.state ?? ''); round++) await h.cycle();
  const after = await showOf(h, work.work_id);
  assert.equal((await h.byNumber())[1]!.delivery?.merge?.mergeCommitSha, '6'.repeat(40));
  assert.ok(
    after.history.some(item => item.event === 'publication-base-delivered'),
    'the failed attempt is released',
  );
  assert.deepEqual([after.publication?.state, after.publication?.base], ['published', 'main']);
  assert.deepEqual(
    remote.pulls[2]!.map(item => [item.baseRef, item.headSha]),
    [['main', trunkHead]],
    'one pull request, against the trunk, at the rebased head',
  );
  assert.deepEqual([after.questions, after.impediments], [[], []], 'no Question, no block');
  assert.deepEqual(
    after.history.flatMap(item => (item.event === 'stack-left' ? [item.detail] : [])),
    ['factory/1-a->main'],
    'the Work left the stack onto the trunk',
  );
});

test("a Base merged during the Work's own boot, Delivered without its merge commit, is never published against its branch: the Work waits and the Repair onto the trunk follows the commit", async t => {
  // The boot verifies the content and pushes its branch; the Base is merged meanwhile and GitHub gives no commit. Nothing is published
  // over the Base's branch in that boot: the next steps of the script belong to the Repair onto the trunk after the commit arrives.
  const flow = await mergedDuringExecution(
    t,
    '6'.repeat(40),
    [
      { kind: 'implement', head: trunkHead, patchId: reviewedPatch },
      { kind: 'publish', publish: publishOver, end: 'success' },
    ],
    { unread: true },
  );
  const { h, remote } = flow;
  const show = () => showOf(h, flow.work.work_id);
  assert.deepEqual(
    flow.activations.filter(item => /--base factory\/1-a/.test(item.prompt)),
    [],
    'no publication nor activation against the branch of the delivered Base',
  );
  assert.deepEqual(remote.pulls[2] ?? [], [], 'no pull request was created against it');
  const waiting = await show();
  assert.deepEqual([waiting.questions, waiting.impediments], [[], []], 'no Question, no block');
  const phase = (await h.list()).works.find(item => item.ticket.number === 2)!.phase;
  assert.equal(phase.code, 'BASE_MERGE_COMMIT_UNREAD', 'status shows the wait');
  // The read that brings the merge commit completes the Base's delivery; the Repair onto the trunk publishes the Work there.
  const pull = remote.pullRequests![7]!;
  if (pull.kind === 'observed') pull.pullRequest = { ...pull.pullRequest, mergeCommitSha: '6'.repeat(40) };
  for (let round = 0; round < 30 && (await show()).publication?.state !== 'published'; round++) await h.cycle();
  const work = await show();
  assert.deepEqual([work.publication?.state, work.publication?.base], ['published', 'main'], 'published over the trunk');
  assert.deepEqual(
    remote.pulls[2]!.map(item => [item.baseRef, item.headSha]),
    [['main', trunkHead]],
    'one pull request, against the trunk, at the rebased head',
  );
  assert.equal((await h.byNumber())[1]!.delivery?.merge?.mergeCommitSha, '6'.repeat(40), "the Base's delivery was completed");
  assert.deepEqual([work.questions, work.impediments], [[], []], 'no Question, no block');
  assert.deepEqual(remote.comments?.[2] ?? [], [], 'nothing said on the Ticket');
  assert.equal(work.budget?.corrections.consumed, 0, 'nothing charged');
});

test("a publication activation that fails because the Base's merge deleted its branch meanwhile is not blocked: the Repair onto the trunk publishes there", async t => {
  const { remote, work, executions } = await mergedDuringPublication(t);
  const [first, repair] = executions;
  assert.deepEqual([executions.length, first!.request.base, first!.request.publication ? 'publication' : null], [2, 'factory/1-a', null]);
  assert.deepEqual(
    [repair!.request.base, repair!.request.repair?.reasons.map(item => [item.code, item.baseTip, item.upstream]), repair!.charge?.counter],
    ['main', [['BASE_MERGED', '6'.repeat(40), reviewedOn]], null],
    'the Repair onto the trunk after the failed attempt, free',
  );
  assert.deepEqual(
    remote.pulls[2]!.map(item => [item.baseRef, item.headSha]),
    [['main', trunkHead]],
    'one pull request, against the trunk, at the rebased head',
  );
  assert.deepEqual([work.publication?.state, work.publication?.base], ['published', 'main']);
  assert.ok(!work.history.some(item => item.event === 'publication-blocked'), 'never blocked');
  assert.deepEqual([work.questions, work.impediments], [[], []], 'no Question, no block');
  assert.equal(work.budget?.corrections.consumed, 0, 'nothing charged');
  assert.ok(
    work.history.some(item => item.event === 'publication-started'),
    'the attempt stays in the history',
  );
  assert.deepEqual(
    work.history.flatMap(item => (item.event === 'publication-base-delivered' ? [item.detail] : [])),
    ['BASE_DELIVERED:factory/1-a,REMOTE_BRANCH_AT_VERIFIED_HEAD'],
    'the release is in the history',
  );
});

// The own branch at a head the Factory does not know is held by the guest's preservation gate before any discovery: the decision of
// publication proves it stays blocked at the unit level.
test('the same failed activation with another ref changed meanwhile stays blocked as today: no Repair onto the trunk', async t => {
  const { work, executions } = await mergedDuringPublication(t, remote => (remote.tags = { v9: ownHead }));
  assert.deepEqual(
    [work.publication?.state, work.publication?.reasons],
    ['blocked', ['UNEXPECTED_REF_CHANGE:refs/heads/factory/1-a,refs/heads/main,refs/tags/v9']],
  );
  assert.ok(work.impediments.some(item => item.code === 'PUBLICATION_BLOCKED'));
  assert.equal(executions.length, 1, 'no Repair');
  assert.ok(!work.history.some(item => item.event === 'publication-base-delivered'));
});

/** #2's own pull request #11 as the checks read observes it: on `base`, at `head`. */
function observeOwn(remote: Remote, branch: string, base: string, head: string, mergeable: boolean | null = true) {
  const observed = observedPull({ headSha: head, recheckHead: head, mergeable });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9011,
    nodeId: 'PR_node4',
    number: 11,
    url: 'https://github.com/acme/project/pull/11',
    headRef: branch,
    baseRef: base,
  };
  if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, baseRef: base };
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules, mergeSettings: observed.mergeSettings };
  (remote.pullRequests ??= {})[11] = observed;
}
/**
 * #1 published with pull request #7 on the trunk; #2 stacks over it, implements `ownHead` with `reviewedPatch` and opens #11 over #1's
 * branch. Then the developer merges #7 and GitHub retargets #11 to the trunk without rebasing it (a conflict with the trunk): the same head,
 * `automatic_base_change_succeeded` only. The Repair's Builder rebases onto the trunk with `patchId` and its publication updates #11 there,
 * now without conflict. Cycles until that Repair's correction is closed.
 */
async function retargetedThenRepaired(t: { after(fn: () => Promise<void>): void }, patchId: string) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2, { blockedBy: [1] })],
    pullRequests: { 7: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, headRef: 'factory/1-a' } } },
    refs: { 'factory/1-a': reviewedOn },
    ownMerges: { mergedAt: {} },
  };
  const opened = (target: Remote, activation: Activation) => {
    publishOver(target, activation);
    const { branch } = facts(activation.prompt);
    observeOwn(target, branch, 'factory/1-a', ownHead);
  };
  const updated = (target: Remote, activation: Activation) => {
    const { branch, head, marker } = facts(activation.prompt);
    target.refs![branch] = head;
    Object.assign(target.pulls[2]![0]!, { headSha: head, body: withMarker(target.pulls[2]![0]!.body, marker) });
    observeOwn(target, branch, 'main', head);
  };
  const doubles = executionDoubles(remote, [
    { kind: 'implement', head: ownHead, patchId: reviewedPatch, pushes: true },
    { kind: 'publish', publish: opened, end: 'success' },
    { kind: 'implement', head: trunkHead, patchId },
    { kind: 'publish', publish: updated, end: 'success' },
  ]);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true, correctionLimit: 0 }, doubles.ports, app);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const store = await openStore(h.storagePath);
  await seedReady(store.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { headRef: 'factory/1-a' });
    work.branch = 'factory/1-a';
  });
  await store.close();
  await (await h.start()).time.sleeping();
  const show = async () => ((await h.control().inspect({ kind: 'show', work_id: ids[2]! })) as Extract<ShowView, { kind: 'work' }>).work;
  for (let round = 0; round < 20 && (await show()).publication?.state !== 'published'; round++) await h.cycle();
  assert.deepEqual([(await show()).publication?.state, (await show()).publication?.base], ['published', 'factory/1-a'], "#11 opened over #1's branch");
  assert.deepEqual(mergePullRequest(remote, 7, 'merge-async'), { status: 200 });
  remote.main = mergeCommit;
  delete remote.refs!['factory/1-a'];
  Object.assign(remote.issues[0]!, { state: 'closed', stateReason: 'completed' });
  remote.pulls[2]![0]!.baseRef = 'main';
  observeOwn(remote, remote.pulls[2]![0]!.headRef, 'main', ownHead, false);
  remote.baseMerges = { 11: retargetOnly };
  for (let round = 0; round < 30 && !((await show()).corrections ?? []).length; round++) await h.cycle();
  const work = await show();
  return {
    h,
    remote,
    work,
    executions: [...work.previousExecutions, ...(work.execution ? [work.execution] : [])],
    reviewers: doubles.calls.filter(call => call.kind === 'activate-spec').length,
  };
}

test("after its Base's merge without GitHub's rebase, the free Repair onto the trunk ends in its pull request without conflict, reviewed again only for a changed patch", async t => {
  for (const [label, patchId, reviewers] of [
    ['the same patch', reviewedPatch, 1],
    ['a patch changed by the conflict', '0'.repeat(40), 2],
  ] as const) {
    const { h, remote, work, executions, reviewers: rounds } = await retargetedThenRepaired(t, patchId);
    const repair = executions.at(-1)!;
    assert.deepEqual(
      [repair.request.base, repair.request.repair?.reasons.map(item => [item.code, item.baseTip, item.upstream]), repair.charge?.counter],
      ['main', [['BASE_MERGED', '6'.repeat(40), 'd'.repeat(40)]], null],
      `${label}: the Repair onto the merge commit, free`,
    );
    assert.deepEqual([work.corrections?.map(item => item.outcome), work.budget?.corrections.consumed], [['published'], 0], label);
    assert.equal(rounds, reviewers, label);
    assert.deepEqual(
      remote.pulls[2]!.map(item => [item.number, item.headSha]),
      [[11, trunkHead]],
      `${label}: the same pull request, at the rebased head`,
    );
    assert.deepEqual([work.publication?.base, work.publication?.pullRequest?.headSha, work.questions, work.impediments], ['main', trunkHead, [], []], label);
    assert.equal(work.checks?.latest.conflict, 'none', `${label}: no conflict left`);
    await h.stop();
  }
});

const baseBranch = 'factory/3-abcdef12';
/**
 * #1 stacked over #2's open pull request #7, ready for human review, whose branch `baseBranch` is not on `origin` (no ref in the double):
 * every dispatch of #1 reads the Base's branch absent. `meanwhile` changes GitHub before #1 is first dispatched.
 */
async function overAbsentBase(t: { after(fn: () => Promise<void>): void }, meanwhile: (remote: Remote) => void = () => {}) {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(1, { blockedBy: [2] }), remoteIssue(2)], ownMerges: { mergedAt: {} } };
  const doubles = executionDoubles(remote, []);
  const configured = { ...scope, stackedPullRequests: true };
  remote.refs = { [baseBranch]: 'c'.repeat(40) };
  // The Base's branch is there while #1 stacks; nothing dispatches #1 before the readiness desk took #2 out of draft.
  const { h, base } = await withReadyBase(t, remote, configured, doubles.ports);
  await h.stop();
  // Control's record of the Base's own branch, which its pull request's head must match for its merge to deliver it.
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => void ((await tx.doc(works, base, null)).work!.branch = baseBranch), BACKGROUND_CONTEXT);
  await opened.close();
  delete remote.refs[baseBranch];
  meanwhile(remote);
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 4; round++) await h.cycle();
  const id = (await h.byNumber())[1]!.work_id;
  const show = async () => ((await h.control().inspect({ kind: 'show', work_id: id })) as Extract<ShowView, { kind: 'work' }>).work;
  return { h, remote, show, calls: doubles.calls };
}
const prepared = (work: WorkView) => work.history.filter(item => item.event === 'execution-prepared').length;
const reservations = (work: WorkView) => work.history.filter(item => item.event === 'execution-reserved').length;
const startsOver = (work: WorkView) => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].map(item => item.request.base);

const noticesOn = (remote: Remote) => (remote.comments?.[1] ?? []).filter(item => item.body.includes('Software Factory notice')).map(item => item.body);
const settled = (work: WorkView) => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].map(item => item.charge?.state ?? 'none');

test("a Stacked Work whose Base's branch is gone without the Base's merge is blocked for the developer, told once, and never reserved meanwhile", async t => {
  const { h, remote, show } = await overAbsentBase(t);
  const work = await show();
  assert.deepEqual(
    work.impediments.map(item => [item.code, item.owner]),
    [['ORIGIN_BASE_ABSENT', 'developer']],
  );
  assert.match(work.impediments[0]!.nextStep, new RegExp(baseBranch));
  const reserved = reservations(work);
  for (let round = 0; round < 3; round++) await h.cycle();
  const later = await show();
  assert.equal(reservations(later), reserved, 'not reserved again while the block lasts');
  assert.ok(!settled(later).includes('consumed'), 'no budget reservation is consumed');
  const notices = noticesOn(remote);
  assert.equal(notices.length, 1, 'one Notice on the Ticket');
  for (const text of [baseBranch, '#2', 'Dependency', 'as completed', 'ready-for-agent', 'push'])
    assert.ok(notices[0]!.includes(text), `the Notice names ${text}`);
});

test("the block of a deleted Base's branch lifts by itself once the branch is back, and the Work keeps starting over it", async t => {
  const { h, remote, show } = await overAbsentBase(t);
  const blocked = await show();
  assert.deepEqual(
    blocked.impediments.map(item => item.code),
    ['ORIGIN_BASE_ABSENT'],
  );
  remote.refs![baseBranch] = 'c'.repeat(40);
  for (let round = 0; round < 3; round++) await h.cycle();
  const work = await show();
  assert.ok(!work.impediments.some(item => item.code === 'ORIGIN_BASE_ABSENT'));
  assert.equal(work.baseAbsent, null);
  assert.equal(startsOver(work).at(-1), baseBranch);
  assert.ok(prepared(work) > prepared(blocked), 'an Execution starts again');
});

test('removing the Dependency on the Base whose branch is gone lifts the block: the Work starts over the trunk', async t => {
  const { h, remote, show } = await overAbsentBase(t);
  const blocked = await show();
  assert.deepEqual(
    blocked.impediments.map(item => item.code),
    ['ORIGIN_BASE_ABSENT'],
  );
  remote.issues[0]!.blockedBy = [];
  for (let round = 0; round < 4; round++) await h.cycle();
  const work = await show();
  assert.ok(!work.impediments.some(item => item.code === 'ORIGIN_BASE_ABSENT'));
  assert.equal(startsOver(work).at(-1), 'main');
  assert.ok(prepared(work) > prepared(blocked), 'an Execution starts over the trunk');
});

test('a Base merged on GitHub (whatever its method) and its branch deleted: the Stacked Work starts over the trunk, without block nor Notice', async t => {
  const { h, remote, show } = await overAbsentBase(t, remote => {
    const observed = remote.pullRequests![7]! as Extract<PullRequestObservation, { kind: 'observed' }>;
    observed.pullRequest = { ...observed.pullRequest, state: 'closed', merged: true, mergeCommitSha: mergeCommit };
    if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, state: 'closed', merged: true };
    remote.ownMerges!.mergedAt[7] = new Date().toISOString();
  });
  for (let round = 0; round < 4 && startsOver(await show()).at(-1) !== 'main'; round++) await h.cycle();
  const work = await show();
  assert.ok(!work.impediments.some(item => item.code === 'ORIGIN_BASE_ABSENT'));
  assert.equal(startsOver(work).at(-1), 'main');
  assert.deepEqual(noticesOn(remote), []);
});

test("a read of origin or of the Base's pull request that does not conclude releases the Execution before its start, without a block", async t => {
  for (const [label, meanwhile] of [
    ['ORIGIN_BASE_NOT_READ', (remote: Remote) => void (remote.refs![baseBranch] = 'unknown')],
    ["the Base's pull request unread", (remote: Remote) => (remote.ownMerges!.unavailable = [7])],
  ] as const) {
    const { h, show } = await overAbsentBase(t, meanwhile);
    const work = await show();
    assert.deepEqual(work.impediments, [], label);
    assert.ok(work.history.filter(item => item.event === 'execution-released').length > 1, `${label}: tried again on each pass`);
    await h.stop();
  }
});

/**
 * #1 and #2 admitted without Dependencies, each published with its own pull request against the trunk (#7, #8) and taken out of draft by
 * the readiness desk: both are ready for human review.
 */
async function publishedOnTrunk(
  t: { after(fn: () => Promise<void>): void },
  options: {
    consumption?: (calls: readonly unknown[]) => GitHubConsumption;
    /** The repository with `stackedPullRequests` on, and the Builder's Executions doubled. */
    stacked?: { correctionLimit?: number };
    /** The head of each Work's pull request by Ticket number (default: the fixtures' head for both). */
    heads?: Record<number, string>;
    /** #3, published over the trunk as well, with pull request #9. */
    third?: boolean;
    /** A required check of #1's pull request failed from the start: it is never ready for human review. */
    failingBase?: boolean;
  } = {},
) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2), ...(options.third ? [remoteIssue(3)] : [])],
    pullRequests: {
      7: pull(7, 'factory/1-a', 'main', options.heads?.[1]),
      8: pull(8, 'factory/2-b', 'main', options.heads?.[2]),
      ...(options.third ? { 9: pull(9, 'factory/3-c', 'main', options.heads?.[3]) } : {}),
    },
  };
  if (options.failingBase) failing(remote, 7);
  const configured = options.stacked ? { ...scope, stackedPullRequests: true, ...options.stacked } : scope;
  const execution = options.stacked ? executionDoubles(remote, []).ports : undefined;
  const h = await harness(t, remote, configured, execution, undefined, options.consumption);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  const published: [number, string][] = [[1, 'factory/1-a'], [2, 'factory/2-b'], ...(options.third ? [[3, 'factory/3-c'] as [number, string]] : [])];
  for (const [number, branch] of published)
    await seedReady(opened.session, ids[number]!, work => {
      const pullRequest = 6 + number;
      const own = options.heads?.[number];
      if (own) Object.assign(work, { publication: readyPublication(work.work_id, { headSha: own }), execution: basisExecution(undefined, own) });
      Object.assign(work.publication!, { branch, base: 'main' });
      Object.assign(work.publication!.pullRequest!, {
        pullRequestId: 9000 + pullRequest,
        nodeId: `PR_node${pullRequest}`,
        number: pullRequest,
        headRef: branch,
      });
      work.pullRequest = { number: pullRequest, url: `https://github.com/acme/project/pull/${pullRequest}` };
      work.branch = branch;
    });
  await opened.close();
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) {
    const works = await h.byNumber();
    if (published.every(([number]) => (number === 1 && options.failingBase) || works[number]!.readiness?.flag.observed === 'ready')) break;
    await h.cycle();
  }
  await h.cycle();
  const graphReads = (number: number) =>
    h.github.calls.filter(call => call.method === 'readDependencyGraph' && (call.args as TicketRefArg).number === number).length;
  return { h, remote, graphReads };
}
type TicketRefArg = { number: number };

test('a Dependency linked to a published Work ready for human review holds it with DEPENDENCY_PENDING and in draft from the next cycle', async t => {
  const { h, remote } = await publishedOnTrunk(t);
  assert.deepEqual(
    Object.values(await h.byNumber()).map(work => [work.readiness?.flag.observed, work.impediments]),
    [
      ['ready', []],
      ['ready', []],
    ],
  );
  remote.issues[1]!.blockedBy = [1];
  await h.cycle();
  const work = (await h.byNumber())[2]!;
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
  assert.deepEqual(reasons(work), ['OWN_TICKET_NOT_DONE']);
  assert.equal(work.readiness?.flag.observed, 'draft');
  assert.equal((remote.pullRequests![8] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.draft, true, 'the pull request is in draft');
});

test('with a stable summary in the listing, no cycle reads the Dependencies of a published Work again', async t => {
  const { h, remote, graphReads } = await publishedOnTrunk(t);
  const before = [graphReads(1), graphReads(2)];
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.deepEqual([graphReads(1), graphReads(2)], before, 'nothing changed');
  remote.issues[1]!.blockedBy = [1];
  await h.cycle();
  assert.deepEqual([graphReads(1), graphReads(2) > before[1]!], [before[0], true], 'only the Work whose summary changed is read again');
  for (let round = 0; round < 2; round++) await h.cycle();
  const settled = [graphReads(1), graphReads(2)];
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.deepEqual([graphReads(1), graphReads(2)], settled, 'held, with the new summary stable');
  assert.deepEqual(
    (await h.byNumber())[2]!.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
});

test('an unreadable summary has the Dependencies read again on every cycle, an absent one only when it appears or goes, and neither releases on its own', async t => {
  const { h, remote, graphReads } = await publishedOnTrunk(t);
  remote.issues[1]!.blockedBy = [1];
  for (let round = 0; round < 3; round++) await h.cycle();
  // The graph read itself does not conclude: the Work stays held, never released by the summary.
  remote.dependencyProblems = { 2: [{ code: 'GITHUB_RATE_LIMITED', nextStep: 'synthetic' }] };
  const held = async (label: string) => {
    const work = (await h.byNumber())[2]!;
    assert.equal(work.dependencies.latest!.conclusion, 'inconclusive', label);
    assert.ok(work.impediments.length > 0, `${label}: still held`);
    assert.equal(work.readiness?.flag.observed, 'draft', label);
  };
  remote.issues[1]!.dependencySummary = { kind: 'unreadable' };
  let before = graphReads(2);
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.ok(graphReads(2) >= before + 3, 'unreadable: read on each cycle');
  await held('unreadable');
  remote.issues[1]!.dependencySummary = { kind: 'absent' };
  before = graphReads(2);
  await h.cycle();
  assert.equal(graphReads(2), before + 1, 'absent after unreadable: read once');
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.equal(graphReads(2), before + 1, 'absent again: equal, not read');
  await held('absent');
  delete remote.issues[1]!.dependencySummary;
  await h.cycle();
  assert.equal(graphReads(2), before + 2, 'present after absent: read again');
  await held('present');
});

test("the reads a changed summary asks for are shown in status, under GitHub's consumption", async t => {
  const { h, remote } = await publishedOnTrunk(t, { consumption: countedConsumption });
  const rereads = async () => ((await h.control().inspect({ kind: 'status' })) as ControlStatus).github?.byOrigin['dependency-rereads']?.requests;
  const before = await rereads();
  await h.cycle();
  assert.equal(await rereads(), before, 'nothing changed, nothing read');
  remote.issues[1]!.blockedBy = [1];
  await h.cycle();
  assert.equal(await rereads(), before! + 1, "the read of #2's Dependencies");
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.equal(await rereads(), before! + 1, "the readiness desk's own read before the draft keeps the summary the listing gave");
});

/** The pull request `number` of the doubled GitHub targets `base`. */
const targets = (remote: Remote, number: number) => observedOf(remote, number).pullRequest.baseRef;
/** Every comment on the doubled GitHub's Tickets and pull requests. */
const allComments = (remote: Remote) => Object.values(remote.comments ?? {}).flat().length;

test('a Dependency linked to a published Work stacks it over the Dependency: retargeted, on a native stack above it, held by nothing and with no comment', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  const comments = allComments(remote);
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'the two pull requests form a native stack');
  for (let round = 0; round < 2; round++) await h.cycle();
  assert.equal(targets(remote, 8), 'factory/1-a', "B's pull request targets the branch of A's");
  assert.deepEqual(remote.nativeStacks, [[7, 8]], 'A at the bottom');
  const works = await h.byNumber();
  const work = works[2]!;
  assert.deepEqual([work.stack?.ticket, work.dependencies.latest?.stackedOn?.label], ['#1', '#1'], 'shown stacked over A');
  assert.deepEqual([work.impediments, work.readiness?.flag.observed], [[], 'ready'], 'not held: it stays ready for human review');
  assert.equal((await showOf(h, work.work_id)).correction, null, 'it already contained the head of A: nothing to rebase');
  assert.equal(allComments(remote), comments, 'no comment on the pull request nor on the Ticket');
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'changePullBase').map(call => call.args),
    [{ pullRequest: 8, base: 'factory/1-a' }],
  );
});

test('a published Work that joined the stack of its Dependency does not read the support of native stacks again', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  remote.issues[1]!.blockedBy = [1];
  await until(h, works => works[2]!.stack?.stack != null, 'joined');
  remote.issues[1]!.dependencySummary = { kind: 'unreadable' };
  const from = h.github.calls.length;
  for (let round = 0; round < 4; round++) await h.cycle();
  assert.ok(
    h.github.calls.slice(from).some(call => call.method === 'readDependencyGraph'),
    'its Dependencies were evaluated meanwhile',
  );
  assert.deepEqual(
    h.github.calls.slice(from).filter(call => call.method === 'readStackSupport'),
    [],
  );
});

test('a refused join from the trunk is lifted only once the pull request was retargeted to the top, not by a retarget GitHub refused', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  remote.nativeStacks = [[7, 99]];
  remote.issues[1]!.blockedBy = [1];
  await until(h, works => works[2]!.stackStop?.cause === 'join-refused', "stopped by a person's pull request on top");
  // A person arranges A's stack, but B's own pull request is on a stack of theirs: GitHub refuses its retarget.
  remote.nativeStacks = [[7], [8, 98]];
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.ok(
    h.github.calls.some(call => call.method === 'changePullBase'),
    'the retarget was tried',
  );
  assert.equal((await h.byNumber())[2]!.stackStop?.cause, 'join-refused', 'still stopped');
  remote.nativeStacks = [[7], []];
  await until(h, works => !works[2]!.stackStop, 'lifted once retargeted');
  assert.equal(targets(remote, 8), 'factory/1-a');
});

test('a published Work stacks over a Dependency not ready for human review', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {}, failingBase: true });
  assert.notEqual((await h.byNumber())[1]!.readiness?.internal, 'ready', 'A is not ready');
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'stacked over A');
  assert.deepEqual([targets(remote, 8), remote.nativeStacks], ['factory/1-a', [[7, 8]]]);
  assert.notEqual((await h.byNumber())[1]!.readiness?.internal, 'ready', 'A still not ready');
});

test('a published Work that does not contain the head of the Dependency is rebased onto it by a free Repair before it joins', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: { correctionLimit: 0 }, heads: { 2: divergedHead } });
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => targets(remote, 8) === 'factory/1-a', 'retargeted');
  const work_id = (await h.byNumber())[2]!.work_id;
  for (let round = 0; round < 4 && !(await correctionOf(h, work_id)); round++) await h.cycle();
  const correction = await correctionOf(h, work_id);
  assert.deepEqual(
    correction?.reasons?.map(item => [item.code, item.subject, item.headSha]),
    [['BASE_UPDATE_REQUIRED', 'factory/1-a', divergedHead]],
  );
  assert.match(correction?.nextStep ?? '', /not charged to the corrections budget/);
  assert.equal((await showOf(h, work_id)).budget?.corrections.consumed, 0);
  assert.equal(remote.nativeStacks, undefined, 'it joins only once it contains the head of A');
});

test('a published Work whose pull request conflicts with the Dependency it was retargeted to gets the conflict Repair of today', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {}, heads: { 2: divergedHead } });
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => targets(remote, 8) === 'factory/1-a', 'retargeted');
  conflicting(remote, 8);
  const work_id = (await h.byNumber())[2]!.work_id;
  for (let round = 0; round < 4 && !(await correctionOf(h, work_id))?.reasons?.some(item => item.code === 'MERGE_CONFLICT'); round++) await h.cycle();
  const reasons = (await correctionOf(h, work_id))?.reasons?.map(item => [item.code, item.subject]);
  assert.ok(
    reasons?.some(([code, subject]) => code === 'MERGE_CONFLICT' && subject === 'factory/1-a'),
    JSON.stringify(reasons),
  );
});

test('with siblings already over the Dependency, the published Work goes onto the top of the pile, whose Work becomes its Base', async t => {
  for (const blockedBy of [[1], [1, 2]]) {
    const { h, ids, remote } = await siblings(t, { trunk: true });
    assert.deepEqual(remote.nativeStacks, [[7, 8, 9]]);
    remote.issues.find(issue => issue.ref.number === 5)!.blockedBy = blockedBy;
    await until(h, () => remote.nativeStacks![0]!.length === 4, `${blockedBy}: on top of the stack`);
    assert.deepEqual(remote.nativeStacks, [[7, 8, 9, 11]], `${blockedBy}`);
    assert.equal(targets(remote, 11), 'factory/3-c', `${blockedBy}`);
    const work = (await h.byNumber())[5]!;
    assert.deepEqual([work.stack?.base, work.stack?.ticket], [ids[3], '#3'], `${blockedBy}: its Base is the top, not its Dependency`);
    await h.stop();
  }
});

test('a published Work whose Dependencies are in different piles, or which stacks are off for, waits with DEPENDENCY_PENDING and is not moved', async t => {
  for (const [label, options, blockedBy, notStacked] of [
    ['two piles', { stacked: {}, third: true }, [1, 2], { code: 'NOT_ONE_PILE' }],
    ['stacks off', {}, [1], undefined],
  ] as const) {
    const { h, remote } = await publishedOnTrunk(t, options);
    const last = remote.issues.at(-1)!;
    last.blockedBy = [...blockedBy];
    for (let round = 0; round < 4; round++) await h.cycle();
    const work = Object.values(await h.byNumber()).at(-1)!;
    assert.deepEqual(work.dependencies.latest?.notStacked, notStacked, label);
    assert.deepEqual(
      work.impediments.map(item => item.code),
      ['DEPENDENCY_PENDING'],
      label,
    );
    assert.equal(work.readiness?.flag.observed, 'draft', label);
    assert.equal(targets(remote, 6 + work.ticket.number!), 'main', `${label}: still over the trunk`);
    assert.equal(remote.nativeStacks, undefined, label);
    await h.stop();
  }
});

test("a published Work whose Dependency is another repository's issue waits for its Done over the trunk, and is not rebased onto it after", async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  const other = ticket(9, { repository: 'acme/other', repositoryId: 4, url: 'https://github.com/acme/other/issues/9' });
  const external = remoteIssue(9, { ref: other, labels: [] });
  remote.issues.push(external);
  remote.issues[1]!.blockedBy = [9];
  for (let round = 0; round < 4; round++) await h.cycle();
  const waiting = (await h.byNumber())[2]!;
  assert.deepEqual(
    [waiting.dependencies.latest?.conclusion, waiting.impediments.map(item => item.code), waiting.readiness?.flag.observed],
    ['pending', ['DEPENDENCY_PENDING'], 'draft'],
  );
  assert.equal(waiting.dependencies.latest?.stackedOn, undefined, 'never stacked');
  closeIssue(external);
  await until(h, works => works[2]!.dependencies.latest?.conclusion === 'satisfied', 'the Done releases it');
  for (let round = 0; round < 3; round++) await h.cycle();
  const released = (await h.byNumber())[2]!;
  assert.deepEqual([released.impediments, released.readiness?.flag.observed], [[], 'ready']);
  assert.equal(await correctionOf(h, released.work_id), null, 'no Repair onto the trunk');
  assert.deepEqual(
    [targets(remote, 8), remote.nativeStacks, h.github.calls.filter(call => ['changePullBase', 'moveStack', 'joinStack'].includes(call.method))],
    ['main', undefined, []],
    'its pull request stays over the trunk, untouched',
  );
});

test('a published Work with its own work under way is moved only once that work is over', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  const work_id = (await h.byNumber())[2]!.work_id;
  // Paused, the Factory starts no Execution: the pending queue entry stays under way until the test ends it.
  await h.control().accept({ request_id: 'pause-1', operation: 'pause', origin: 'local-cli' });
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.queue = { ...work.queue, pending: true };
  }, BACKGROUND_CONTEXT);
  await opened.close();
  await (await h.start()).time.sleeping();
  remote.issues[1]!.blockedBy = [1];
  for (let round = 0; round < 4; round++) await h.cycle();
  assert.equal((await h.byNumber())[2]!.dependencies.latest?.stackedOn?.label, '#1', 'it may stack');
  assert.equal(targets(remote, 8), 'main', 'not moved while its own work is under way');
  await h.stop();
  const reopened = await openStore(h.storagePath);
  await reopened.session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    work.queue = { ...work.queue, pending: false };
  }, BACKGROUND_CONTEXT);
  await reopened.close();
  await (await h.start()).time.sleeping();
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'moved after it');
  assert.equal(targets(remote, 8), 'factory/1-a');
});

test('a Dependency removed after the published Work stacked leaves it on the stack', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'stacked');
  remote.issues[1]!.blockedBy = [];
  for (let round = 0; round < 4; round++) await h.cycle();
  const work = (await h.byNumber())[2]!;
  assert.equal(work.dependencies.latest?.conclusion, 'satisfied');
  assert.deepEqual([work.stack?.ticket, targets(remote, 8), remote.nativeStacks], ['#1', 'factory/1-a', [[7, 8]]]);
});

test("the Dependency's merge treats the Work moved onto its pile as any Stacked Work: GitHub's rebase adopted, released while A is not Done", async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  remote.issues[1]!.blockedBy = [1];
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'stacked');
  for (let round = 0; round < 2; round++) await h.cycle();
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => deliver((await tx.doc(works, ids[1]!, null)).work!, mergeCommit), BACKGROUND_CONTEXT);
  await opened.close();
  const observed = observedOf(remote, 8);
  observed.pullRequest = { ...observed.pullRequest, baseRef: 'main', headSha: rebasedHead, mergeable: false, rebaseable: false };
  if (observed.recheck.state === 'complete') observed.recheck.value = { ...observed.recheck.value, baseRef: 'main', headSha: rebasedHead };
  remote.baseMerges = { 8: githubRebase };
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 6; round++) await h.cycle();
  const stacked = (await h.byNumber())[2]!;
  const work = await showOf(h, stacked.work_id);
  assert.equal(work.publication?.base, 'main');
  assert.ok(work.history.some(item => item.event === 'publication-base-merge-adopted'));
  assert.deepEqual(
    work.correction?.reasons?.map(item => item.code),
    ['MERGE_CONFLICT'],
  );
  assert.ok(!stacked.impediments.some(item => item.code === 'DEPENDENCY_PENDING'), 'not held by A, whose Ticket is not Done');
  assert.deepEqual([stacked.dependencies.latest?.conclusion, stacked.dependencies.latest?.released?.label], ['pending', '#1']);
});

/** Rewrites one Work in the store while the controller is stopped, then starts it again. */
async function rewrite(h: Awaited<ReturnType<typeof publishedOnTrunk>>['h'], work_id: string, change: (work: WorkRecord) => void) {
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => change((await tx.doc(works, work_id, null)).work!), BACKGROUND_CONTEXT);
  await opened.close();
  await (await h.start()).time.sleeping();
}

test('a published Work waiting for its Dependency to publish stacks over it once it does, with no request for its Dependencies', async t => {
  const { h, remote } = await publishedOnTrunk(t, { stacked: {} });
  const dependency = (await h.byNumber())[1]!.work_id;
  let publication: WorkRecord['publication'];
  await rewrite(h, dependency, work => {
    publication = JSON.parse(JSON.stringify(work.publication)) as WorkRecord['publication'];
    delete work.publication;
  });
  remote.issues[1]!.blockedBy = [1];
  for (let round = 0; round < 4; round++) await h.cycle();
  const waiting = (await h.byNumber())[2]!;
  assert.deepEqual(waiting.dependencies.latest?.notStacked, { code: 'BASE_NOT_PUBLISHED' });
  assert.deepEqual(
    waiting.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
  assert.equal(waiting.readiness?.flag.observed, 'draft');
  assert.equal(targets(remote, 8), 'main');
  const from = h.github.calls.length;
  await rewrite(h, dependency, work => {
    work.publication = publication!;
  });
  await until(h, () => (remote.nativeStacks ?? []).length > 0, 'stacked over A once it published', 2);
  assert.deepEqual([targets(remote, 8), remote.nativeStacks], ['factory/1-a', [[7, 8]]]);
  assert.equal((await h.byNumber())[2]!.dependencies.latest?.stackedOn?.label, '#1');
  const calls = h.github.calls.slice(from);
  const moved = calls.findIndex(call => call.method === 'changePullBase');
  // After the move, the readiness desk reads them once before it takes the pull request out of draft, as for any recheck.
  assert.deepEqual(
    calls.slice(0, moved).filter(call => call.method === 'readDependencyGraph'),
    [],
    "B's place was judged again with no read of its Dependencies",
  );
});

/**
 * [A, C] = #1 and #2 on the native stack [7, 8], and [B, D] = #5 and #6 on [11, 12], both over the trunk; `link` makes A a Dependency of B.
 */
async function twoPiles(t: { after(fn: () => Promise<void>): void }, options: { heads?: Record<number, string>; graph?: Remote['graph'] } = {}) {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    trunk: true,
    overTrunk: true,
    ...(options.heads ? { heads: options.heads } : {}),
    execution: remote => {
      shared = remote;
      if (options.graph) remote.graph = options.graph;
      return executionDoubles(remote, []).ports;
    },
  });
  await joined(h, [2, 6]);
  assert.deepEqual(shared!.nativeStacks, [
    [7, 8],
    [11, 12],
  ]);
  const link = () => {
    shared!.issues.find(issue => issue.ref.number === 5)!.blockedBy = [1];
  };
  return { h, ids, remote: shared!, link };
}
const moves = (h: Awaited<ReturnType<typeof twoPiles>>['h']) => h.github.calls.filter(call => call.method === 'moveStack').map(call => call.args);
const pileStop = (work: WorkView) => (work.stackStop?.cause === 'pile-not-moved' ? work.stackStop : null);

test("a published Work that is the Base of another moves its whole pile onto the top of its Dependency's: [A, C] and [B, D] become [A, C, B, D]", async t => {
  const { h, ids, remote, link } = await twoPiles(t);
  const comments = allComments(remote);
  link();
  await until(h, () => remote.nativeStacks![0]!.length === 4, 'the pile moved');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 11, 12], []]);
  assert.deepEqual(moves(h), [{ stack: 2, pullRequests: [11, 12], base: 'factory/2-b' }], 'unstack and PATCH, once');
  assert.deepEqual(
    h.github.calls
      .filter(call => call.method === 'joinStack')
      .slice(-2)
      .map(call => call.args),
    [
      { basePullRequest: 8, pullRequest: 11, baseOnStack: true },
      { basePullRequest: 11, pullRequest: 12, baseOnStack: true },
    ],
    'B joins on C, then D on B',
  );
  assert.deepEqual([targets(remote, 11), targets(remote, 12)], ['factory/2-b', 'factory/5-e'], "B's Base is C; D's is still B");
  for (let round = 0; round < 2; round++) await h.cycle();
  const works = await h.byNumber();
  assert.deepEqual([works[5]!.stack?.base, works[5]!.stack?.ticket, works[6]!.stack?.base], [ids[2], '#2', ids[5]]);
  assert.deepEqual([works[5]!.impediments, works[6]!.impediments], [[], []], 'nothing holds them');
  assert.equal(allComments(remote), comments, 'no comment');
});

test('after the pile left its stack, B joins C only once rebased onto it by a free Repair, and D follows B by the cascade', async t => {
  const [rebased, above, again] = ['6'.repeat(40), '7'.repeat(40), '8'.repeat(40)];
  const { h, ids, remote, link } = await twoPiles(t, {
    heads: { 5: divergedHead, 6: above },
    graph: { [above]: [divergedHead], [rebased]: ['d'.repeat(40)], [again]: [rebased] },
  });
  link();
  await until(h, () => targets(remote, 11) === 'factory/2-b', 'B retargeted to C');
  assert.deepEqual(remote.nativeStacks, [[7, 8], []], 'the pile left its stack; nothing joins C before B contains its head');
  for (let round = 0; round < 4 && !(await correctionOf(h, ids[5]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[5]!))?.reasons?.map(item => [item.code, item.subject]),
    [['BASE_UPDATE_REQUIRED', 'factory/2-b']],
  );
  assert.equal(await correctionOf(h, ids[6]!), null, 'D waits for B');
  assert.deepEqual(remote.nativeStacks, [[7, 8], []]);
  await rebasedTo(h, remote, ids[5]!, 11, rebased);
  await until(h, works => works[5]!.stack?.stack === 1, 'B, containing C, joins its stack');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 11], []]);
  for (let round = 0; round < 8 && !(await correctionOf(h, ids[6]!)); round++) await h.cycle();
  assert.deepEqual(
    (await correctionOf(h, ids[6]!))?.reasons?.map(item => [item.code, item.subject, item.baseTip]),
    [['BASE_UPDATE_REQUIRED', 'factory/5-e', rebased]],
  );
  await rebasedTo(h, remote, ids[6]!, 12, again);
  await until(h, works => works[6]!.stack?.stack === 1, 'D, containing B, joins above it');
  assert.deepEqual(remote.nativeStacks, [[7, 8, 11, 12], []]);
  assert.deepEqual((await h.byNumber())[6]!.stackStop ?? null, null, 'D was never stopped');
});

test("a pile holding a person's pull request is not moved: B waits with DEPENDENCY_PENDING and a stop for the developer; removing the Dependency resumes it", async t => {
  const { h, remote, link } = await twoPiles(t);
  remote.nativeStacks![1]!.push(99);
  link();
  await until(h, works => pileStop(works[5]!) !== null, 'stopped');
  await until(h, works => works[5]!.dependencies.latest?.notStacked?.code === 'PILE_NOT_MOVED', 'waits for the Done');
  const work = (await h.byNumber())[5]!;
  assert.deepEqual([pileStop(work)?.code, pileStop(work)?.pile], ['PILE_HAS_PERSON_PULL_REQUEST', [11, 12, 99]]);
  assert.deepEqual(work.impediments.map(item => item.code).sort(), ['DEPENDENCY_PENDING', 'STACK_STOPPED']);
  assert.match(work.impediments.find(item => item.code === 'STACK_STOPPED')!.nextStep, /holds a person's pull request.*waits for the Done/);
  assert.deepEqual(
    [moves(h), remote.nativeStacks, targets(remote, 11)],
    [
      [],
      [
        [7, 8],
        [11, 12, 99],
      ],
      'main',
    ],
    'nothing written',
  );
  remote.issues.find(issue => issue.ref.number === 5)!.blockedBy = [];
  await until(h, works => !works[5]!.stackStop && !works[5]!.impediments.length, 'resumed');
  assert.deepEqual(remote.nativeStacks, [
    [7, 8],
    [11, 12, 99],
  ]);
});

test('a pile with a pull request queued for merge is not moved: GitHub keeps the stack, and B waits with a stop for the developer', async t => {
  const { h, remote, link } = await twoPiles(t);
  remote.mergeQueue = [11, 12];
  link();
  await until(h, works => pileStop(works[5]!) !== null, 'stopped');
  for (let round = 0; round < 3; round++) await h.cycle();
  const work = (await h.byNumber())[5]!;
  assert.equal(pileStop(work)?.code, 'PILE_LOCKED');
  assert.deepEqual(work.impediments.map(item => item.code).sort(), ['DEPENDENCY_PENDING', 'STACK_STOPPED']);
  assert.deepEqual(
    [moves(h).length, remote.nativeStacks, targets(remote, 11)],
    [
      1,
      [
        [7, 8],
        [11, 12],
      ],
      'main',
    ],
    'nothing undone',
  );
});

test('a pile partly queued for merge stops B naming what GitHub kept on the stack, and that the others left it', async t => {
  const { h, remote, link } = await twoPiles(t);
  remote.mergeQueue = [11];
  link();
  await until(h, works => pileStop(works[5]!) !== null, 'stopped');
  for (let round = 0; round < 3; round++) await h.cycle();
  const works = await h.byNumber();
  const work = works[5]!;
  assert.deepEqual([pileStop(work)?.code, pileStop(work)?.left], ['PILE_LOCKED', [11]]);
  assert.deepEqual(works[6]!.stackStop ?? null, null, 'D, off the stack, is not told a person took it off');
  assert.match(work.impediments.find(item => item.code === 'STACK_STOPPED')!.nextStep, /GitHub kept \[#11\] .* The others are no longer on that stack\./);
  assert.deepEqual(remote.nativeStacks, [[7, 8], [11]]);
});

test('an inconclusive evaluation between pending ones keeps the stop of a pile that could not move: the move is not tried again', async t => {
  const { h, remote, link } = await twoPiles(t);
  remote.mergeQueue = [11, 12];
  link();
  await until(h, works => pileStop(works[5]!) !== null, 'stopped');
  remote.issues.find(issue => issue.ref.number === 5)!.dependencySummary = { kind: 'unreadable' };
  for (const inconclusive of [true, false, true, false]) {
    remote.graphThrows = inconclusive;
    await h.cycle();
    assert.equal((await h.byNumber())[5]!.dependencies.latest?.conclusion, inconclusive ? 'inconclusive' : 'pending');
  }
  const work = (await h.byNumber())[5]!;
  assert.equal(pileStop(work)?.code, 'PILE_LOCKED');
  assert.equal(moves(h).length, 1, 'not tried again');
});

test('a move that stops midway stops B with the state the stack was left in, and is never tried again; D is not stopped', async t => {
  const { h, remote, link } = await twoPiles(t);
  remote.stackMoveFault = 'base';
  link();
  await until(h, works => pileStop(works[5]!) !== null, 'stopped');
  for (let round = 0; round < 4; round++) await h.cycle();
  const works = await h.byNumber();
  const work = works[5]!;
  assert.deepEqual([pileStop(work)?.code, pileStop(work)?.step], ['PILE_MOVE_FAILED', 'base']);
  assert.match(work.impediments.find(item => item.code === 'STACK_STOPPED')!.nextStep, /no longer a stack and pull request #11 may still target the trunk/);
  assert.ok(work.impediments.some(item => item.code === 'DEPENDENCY_PENDING'));
  assert.deepEqual([moves(h).length, remote.nativeStacks, targets(remote, 11)], [1, [[7, 8], []], 'main'], 'not tried again');
  assert.deepEqual(works[6]!.stackStop ?? null, null, "D, taken off the stack by B's move, is not told a person did it");
});

test('a whole stack merged at once delivers every Work of it, whatever order their pull requests are read in', async t => {
  let shared: Remote | undefined;
  const { h, ids } = await publishedPair(t, {
    top: 'published',
    execution: remote => ((shared = remote), (remote.ownMerges = { mergedAt: {} }), executionDoubles(remote, []).ports),
  });
  const remote = shared!;
  await joined(h, [2, 3]);
  assert.deepEqual(remote.nativeStacks, [[7, 8, 9]], 'the three pull requests are one stack, bottom to top');
  // The delivery desk reads the least recently read Work first: the top is decided before its Base ever is.
  const lastRead = { 3: '2026-01-01T00:00:00.000Z', 2: '2026-02-01T00:00:00.000Z', 1: '2026-03-01T00:00:00.000Z' };
  await h.stop();
  const opened = await openStore(h.storagePath);
  await opened.session.commit(async tx => {
    for (const [number, at] of Object.entries(lastRead)) {
      const work = (await tx.doc(works, ids[Number(number)]!, null)).work!;
      const pull = work.publication!.pullRequest!;
      work.delivery = {
        state: 'watching',
        pullRequest: {
          pullRequestId: pull.pullRequestId,
          nodeId: pull.nodeId,
          number: pull.number,
          url: pull.url,
          headRef: pull.headRef,
          base: pull.base,
          heads: [pull.headSha],
        },
        observations: [],
        merge: null,
        lastReadAt: at,
        nextStep: '',
      };
    }
  }, BACKGROUND_CONTEXT);
  await opened.close();
  const before = h.github.calls.length;
  assert.deepEqual(mergePullRequest(remote, 9, 'merge-async'), { status: 200 });
  await (await h.start()).time.sleeping();
  assert.deepEqual(
    h.github.calls
      .slice(before)
      .filter(call => call.method === 'readOwnMerge')
      .map(call => (call.args as { number: number }).number),
    [9, 8, 7],
    'the top of the stack is decided first, on its own pull request alone',
  );
  const delivered = await h.byNumber();
  assert.deepEqual(
    [delivered[3]!.result, delivered[2]!.result, delivered[1]!.result],
    ['delivered', 'delivered', 'delivered'],
    'every Work of the stack is Delivered, the top included, whatever order the reads reached them',
  );
  assert.deepEqual(
    [1, 2, 3].map(number => delivered[number]!.delivery!.merge!.mergeCommitSha),
    ['6'.repeat(40), '7'.repeat(40), '8'.repeat(40)],
    'each Work records the merge commit of its own pull request',
  );
  // GitHub closes the Tickets the pull requests close, and a Work above the stack then depends on a Delivered one.
  for (const issue of remote.issues) closeIssue(issue);
  remote.issues.push(remoteIssue(4, { blockedBy: [3] }));
  await until(h, works => works[4]?.dependencies.latest !== undefined, 'the dependent Work is evaluated');
  for (let round = 0; round < 3; round++) await h.cycle();
  const after = await h.byNumber();
  assert.deepEqual(
    [after[1]!.result, after[2]!.result, after[3]!.result],
    ['delivered', 'delivered', 'delivered'],
    'a closed Ticket never cancels a Work whose own pull request is merged',
  );
  assert.deepEqual(
    [after[4]!.dependencies.latest?.conclusion, reasons(after[4]!)],
    ['satisfied', []],
    'the Dependency on the top of the delivered stack is satisfied',
  );
  // #4 then runs and may be held by its own publication (this engineering harness pins no Factory App); only a Dependency hold matters here.
  assert.deepEqual(
    after[4]!.impediments.map(item => item.code).filter(code => (dependencyImpedimentCodes as readonly string[]).includes(code)),
    [],
    'no Dependency holds the Work above the delivered stack',
  );
});

test('a merge of the whole stack whose reach to the trunk cannot be read neither delivers nor cancels, and the Ticket closed holds nothing', async t => {
  let shared: Remote | undefined;
  const { h } = await publishedPair(t, {
    top: 'published',
    execution: remote => ((shared = remote), (remote.ownMerges = { mergedAt: {} }), executionDoubles(remote, []).ports),
  });
  const remote = shared!;
  await joined(h, [2, 3]);
  remote.trunkReachUnread = true;
  assert.deepEqual(mergePullRequest(remote, 9, 'merge-async'), { status: 200 });
  for (const issue of remote.issues) closeIssue(issue);
  for (let round = 0; round < 3; round++) await h.cycle();
  const works = await h.byNumber();
  assert.deepEqual(
    [works[1]!.result, works[2]!.result, works[3]!.result],
    ['delivered', 'open', 'open'],
    'the bottom merge needs no reach; the others conclude nothing',
  );
  for (const number of [2, 3]) {
    assert.equal(works[number]!.delivery!.observations.at(-1)!.outcome, 'merge-unconfirmed', `#${number} waits for its read`);
    assert.deepEqual(works[number]!.delivery!.observations.at(-1)!.reasons, ['MERGE_TRUNK_UNCONFIRMED:TRUNK_COMPARE_READ_FAILED']);
  }
  assert.deepEqual(
    works[2]!.impediments.map(item => item.code),
    [],
    'no cancellation and no impediment: the decision is still open',
  );
  const show = (await h.control().inspect({ kind: 'show', work_id: works[3]!.work_id })) as Extract<ShowView, { kind: 'work' }>;
  assert.doesNotMatch(show.chain.phase.code, /awaiting-human/, 'a merged pull request is no human review');
  assert.equal(show.chain.phase.waitingFor, 'delivery');
});

const stackHead = '3'.repeat(40);
const stackRepaired = '4'.repeat(40);
/** The tip of #1's branch, the Base's, as the reader of #2's stacked pull request reports it; the trunk stands elsewhere. */
const baseBranchTip = reviewedOn;
/** #2's pull request #11 (as its publication linked it) over #1's branch, at `sha`, as GitHub reports it: its base tip is the Base branch's. */
const stackedPull = (remote: Remote, sha: string, mergeable: boolean | null, baseTip = baseBranchTip) => {
  const own = (remote.pulls[2] ?? []).find(item => item.number === 11)!;
  const observed = pull(11, own.headRef, 'factory/1-a', sha);
  observed.pullRequest = {
    ...observed.pullRequest,
    mergeable,
    rebaseable: mergeable,
    url: own.url,
    pullRequestId: own.pullRequestId,
    nodeId: own.nodeId,
    author: { ...observed.pullRequest.author, ...own.author },
  };
  observed.baseTip = { state: 'complete', value: baseTip };
  if (observed.recheck.state === 'complete') observed.recheck = { ...observed.recheck, value: { ...observed.recheck.value, headSha: sha } };
  observed.final = { ...observed.final, baseTip: observed.baseTip };
  remote.pullRequests![11] = observed;
};
/** The Repair's publication of #2: the leased push of its new head to its branch, which its pull request follows (GitHub still computes it). */
const publishStackedRepair = (remote: Remote, activation: Activation) => {
  const { branch, head, marker } = facts(activation.prompt);
  (remote.refs ??= {})[branch] = head;
  for (const item of remote.pulls[2] ?? []) if (item.headRef === branch) Object.assign(item, { headSha: head, body: withMarker(item.body, marker) });
  stackedPull(remote, head, null);
};
/**
 * #1 published with pull request #7 and ready; #2 stacks over it, implements `stackHead` and opens #11 against #1's branch. Then #11
 * conflicts with #1's branch (its ancestry with #1's head unread, so not only with the trunk), with the trunk at another tip: the conflict
 * Repair starts, and the Builder does what `scripts` say.
 */
async function stackedConflict(t: { after(fn: () => Promise<void>): void }, scripts: Script[]) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1), remoteIssue(2, { blockedBy: [1] })],
    pullRequests: { 7: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, headRef: 'factory/1-a' } } },
    refs: { 'factory/1-a': reviewedOn },
    main: trunkHead,
  };
  const queue: Script[] = [];
  const doubles = executionDoubles(remote, queue);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true, correctionLimit: 1 }, doubles.ports, app);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[1]!, work => {
    Object.assign(work.publication!, { branch: 'factory/1-a' });
    Object.assign(work.publication!.pullRequest!, { headRef: 'factory/1-a' });
    work.branch = 'factory/1-a';
  });
  await opened.close();
  queue.push({ kind: 'implement', head: stackHead, pushes: true }, { kind: 'publish', publish: publishOver, end: 'success' }, ...scripts);
  await (await h.start()).time.sleeping();
  const show = async () => ((await h.control().inspect({ kind: 'show', work_id: ids[2]! })) as Extract<ShowView, { kind: 'work' }>).work;
  for (let round = 0; round < 20 && (await show()).publication?.state !== 'published'; round++) await h.cycle();
  assert.deepEqual([(await show()).publication?.state, (await show()).publication?.base], ['published', 'factory/1-a'], '#2 published over #1');
  remote.comparisons = { [`${'d'.repeat(40)}...${stackHead}`]: 'unknown' };
  stackedPull(remote, stackHead, false);
  const activations = () => doubles.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  return { h, remote, ids, show, activations };
}

test("a stacked pull request's conflict Repair is dispatched onto its Base branch's tip and reviewed against it, never the trunk's", async t => {
  const { h, show, activations } = await stackedConflict(t, [
    { kind: 'implement', head: stackRepaired },
    { kind: 'publish', publish: publishStackedRepair, end: 'success' },
  ]);
  for (let round = 0; round < 30 && ((await show()).corrections ?? []).length === 0; round++) await h.cycle();
  const work = await show();
  const repair = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].find(item => item.request.repair)!;
  assert.deepEqual(
    [repair.request.repair?.baseTip, repair.request.repair?.reasons.map(item => [item.code, item.subject, item.baseTip])],
    [baseBranchTip, [['MERGE_CONFLICT', 'factory/1-a', baseBranchTip]]],
    "the dispatched tip is the Base branch's, coherent with the reason's subject",
  );
  const builder = activations().find(item => item.executionId === repair.executionId && item.phaseId === 'builder-continuation')!;
  assert.ok(builder.prompt.includes(`fetch origin factory/1-a and check that`), "fetches the Base's branch");
  assert.ok(builder.prompt.includes(`FETCH_HEAD succeeds for ${baseBranchTip}.`) && !builder.prompt.includes(trunkHead), 'the trunk tip is no target');
  assert.ok(builder.prompt.includes(`rebase every commit of your branch onto ${baseBranchTip}`));
  assert.equal((builder.handoff as { baseCommit: string }).baseCommit, baseBranchTip, "reviewed against the Base branch's tip");
  await h.stop();
});

test('a conflict Repair resumed after a Question goes onto the base tip read again, which alone must be an ancestor', async t => {
  const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000001118';
  const rewritten = '5'.repeat(40);
  const { h, remote, show, activations } = await stackedConflict(t, [
    { kind: 'ask', head: stackHead, question: 'The recorded base tip is not on the Base branch: which one?', questionId },
    { kind: 'implement', head: stackRepaired },
    { kind: 'publish', publish: publishStackedRepair, end: 'success' },
  ]);
  for (let round = 0; round < 30 && (await show()).execution?.end?.outcome !== 'question'; round++) await h.cycle();
  const asked = (await show()).execution!;
  assert.equal(asked.request.repair?.baseTip, baseBranchTip, 'the tip read when the Repair started');
  // The Base's branch is rewritten while the Question waits: the recorded tip is no longer on it.
  stackedPull(remote, stackHead, false, rewritten);
  const answered = (await h.control().accept({ request_id: 'a1118', operation: 'answer', question_id: questionId, text: 'continue', origin: 'local-cli' })) as {
    outcome?: string;
  };
  assert.equal(answered.outcome, 'accepted');
  for (let round = 0; round < 30 && ((await show()).corrections ?? []).length === 0; round++) await h.cycle();
  const work = await show();
  const resumed = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].find(item => item.request.resume?.reason === 'QUESTION_ANSWERED')!;
  assert.deepEqual(
    [resumed.request.repair?.correctionId, resumed.request.repair?.baseTip, resumed.request.repair?.reasons.map(item => [item.code, item.baseTip])],
    [asked.request.repair?.correctionId, rewritten, [['MERGE_CONFLICT', rewritten]]],
    'the same correction, its request and reason on the tip read again',
  );
  const builder = activations().find(item => item.executionId === resumed.executionId && item.phaseId === 'builder-continuation')!;
  assert.ok(
    builder.prompt.includes(`FETCH_HEAD succeeds for ${rewritten}.`) && !builder.prompt.includes(`for ${baseBranchTip}`),
    'the earlier tip is no ancestor to check',
  );
  assert.ok(builder.prompt.includes(`rebase every commit of your branch onto ${rewritten}`));
  assert.equal((builder.handoff as { baseCommit: string }).baseCommit, rewritten, 'reviewed against the tip read again');
  assert.deepEqual(work.impediments, [], 'no block');
  await h.stop();
});

test('conflicts deferred on earlier tips while a Repair waits for its answer go onto the tip read again: no earlier tip is checked nor shown', async t => {
  const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000011180';
  const [older, old, current] = ['6'.repeat(40), '7'.repeat(40), '8'.repeat(40)];
  const { h, remote, show, activations } = await stackedConflict(t, [
    { kind: 'ask', head: stackHead, question: 'The recorded base tip is not on the Base branch: which one?', questionId },
    { kind: 'implement', head: stackRepaired },
    { kind: 'publish', publish: publishStackedRepair, end: 'success' },
  ]);
  for (let round = 0; round < 30 && (await show()).execution?.end?.outcome !== 'question'; round++) await h.cycle();
  // While the Question waits, the same conflict is observed on two other tips, none on the branch read at the answer: both are deferred.
  for (const tip of [older, old]) {
    stackedPull(remote, stackHead, false, tip);
    for (let round = 0; round < 10 && !(await show()).correction?.pendingReasons?.some(item => item.baseTip === tip); round++) await h.cycle();
  }
  assert.deepEqual(
    (await show()).correction?.pendingReasons?.map(item => [item.code, item.baseTip, item.evidence.at(-1)]),
    [
      ['MERGE_CONFLICT', older, `base-tip:${older}`],
      ['MERGE_CONFLICT', old, `base-tip:${old}`],
    ],
    'deferred on their own tips',
  );
  stackedPull(remote, stackHead, false, current);
  const answered = (await h
    .control()
    .accept({ request_id: 'a11180', operation: 'answer', question_id: questionId, text: 'continue', origin: 'local-cli' })) as {
    outcome?: string;
  };
  assert.equal(answered.outcome, 'accepted');
  for (let round = 0; round < 30 && ((await show()).corrections ?? []).length === 0; round++) await h.cycle();
  const work = await show();
  const resumed = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].find(item => item.request.resume?.reason === 'QUESTION_ANSWERED')!;
  assert.deepEqual(
    [resumed.request.repair?.baseTip, resumed.request.repair?.reasons.map(item => [item.code, item.baseTip, item.evidence])],
    [current, [['MERGE_CONFLICT', current, ['mergeable:false', `base-tip:${current}`]]]],
    'one conflict, on the tip read again, with its evidence',
  );
  const builder = activations().find(item => item.executionId === resumed.executionId && item.phaseId === 'builder-continuation')!;
  assert.ok(builder.prompt.includes(`FETCH_HEAD succeeds for ${current}.`), 'only the tip read again is an ancestor to check');
  for (const tip of [baseBranchTip, older, old]) assert.ok(!builder.prompt.includes(tip), `${tip.slice(0, 1)}: no earlier tip in the Repair`);
  assert.deepEqual(work.impediments, [], 'no block');
  await h.stop();
});

// An Execution of #2 running while a person merges #1 ends and pushes its own head to #8 over #1's old branch, while GitHub only
// retargets #8 to the trunk. The push is the Factory's own: adopted, and the Repair onto the trunk moves the Work's commits.
const pushedHead = '3'.repeat(40);
/**
 * What the Execution `pushed` of #2 leaves: its verified head `head`, pushed to its branch and to #8 as the Factory App, its publication
 * awaiting discovery; #8 still linked at #2's earlier head, over #1's branch, in Control's record.
 */
function pushedByExecution(work: WorkRecord, head = pushedHead) {
  const execution = basisExecution('pushed', head);
  execution.request.base = 'factory/1-a';
  work.previousExecutions = [...work.previousExecutions, work.execution!];
  work.execution = execution;
  Object.assign(work.publication!, {
    state: 'awaiting-discovery',
    basisExecutionId: 'pushed',
    verified: { ...work.publication!.verified!, executionId: 'pushed', head },
  });
}
/** #8 as GitHub serves it after the merge of #1: retargeted to the trunk, at the head the Execution pushed as the Factory App (or `author`). */
const pushedPull = (remote: Remote, workId: string, head = pushedHead, author: { id: number; login: string; type: string } = { ...app, type: 'Bot' }) => {
  pushAs(remote, 'factory/2-b', head, author);
  const own = ownPull(workId, 'factory/2-b', head, { number: 8, pullRequestId: 9008, nodeId: 'PR_node8', url: 'https://github.com/acme/project/pull/8' });
  remote.pulls[2] = [{ ...own, body: own.body!.replace('Closes #3', 'Closes #2') }];
};
/** GitHub's retarget of #8 around the Execution's push, as the timeline and the comparison of #1's merged head with the pushed head show. */
const retargetAroundPush = {
  events: ['head_ref_force_pushed', 'automatic_base_change_succeeded'],
  before: samePatch('d'.repeat(40), pushedHead, 'd'.repeat(40)),
  after: { ...samePatch(mergeCommit, pushedHead, 'd'.repeat(40)), behindBy: 1 },
};
/** #1 merged while #2's Execution ran; that Execution pushed `head` to #8 (by `author`), which GitHub retargeted to the trunk. */
async function pushedDuringMerge(
  t: { after(fn: () => Promise<void>): void },
  facts: Parameters<typeof mergedBase>[1] = retargetAroundPush,
  options: { author?: { id: number; login: string; type: string }; stacked?: (work: WorkRecord) => void } = {},
) {
  let workId = '';
  const flow = await mergedBase(t, facts, {
    app: true,
    head: pushedHead,
    configured: { correctionLimit: 0 },
    stacked: work => {
      workId = work.work_id;
      pushedByExecution(work);
      options.stacked?.(work);
    },
    meanwhile: remote => pushedPull(remote, workId, pushedHead, options.author),
  });
  return { ...flow, work: await showOf(flow.h, flow.ids[2]!) };
}
const refusals = (work: Awaited<ReturnType<typeof showOf>>) =>
  work.history.flatMap(item => (item.event === 'publication-base-merge-refused' ? [item.detail] : []));

test("the stacked Work's own push during its Base's merge is adopted on the trunk and its commits move onto the merge commit by a free Repair", async t => {
  const { h, work } = await pushedDuringMerge(t);
  assert.deepEqual([work.publication?.base, work.publication?.pullRequest?.number, work.publication?.pullRequest?.headSha], ['main', 8, pushedHead]);
  assert.deepEqual(work.publication?.baseMerge && [work.publication.baseMerge.from.head, work.publication.baseMerge.to.head], ['d'.repeat(40), pushedHead]);
  assert.ok(!work.impediments.some(item => item.code === 'BASE_TARGET_CHANGED'), 'no BASE_TARGET_CHANGED');
  assert.ok(!work.history.some(item => item.event === 'publication-base-changed'), 'never recorded as a change by a person');
  assert.deepEqual(
    work.correction?.reasons?.map(item => [item.code, item.subject, item.headSha, item.baseTip, item.upstream]),
    [['BASE_MERGED', 'main', pushedHead, mergeCommit, 'd'.repeat(40)]],
    "the Work's own commits, over the Base's merged head, onto the merge commit",
  );
  const repair = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].at(-1)!;
  assert.deepEqual([repair.request.base, repair.charge?.counter, repair.charge?.correctionId], ['main', null, work.correction?.correctionId], 'free');
  assert.equal(work.budget?.corrections.consumed ?? 0, 0);
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'readBaseMerge').map(call => call.args),
    [{ number: 8, before: { from: 'd'.repeat(40), to: pushedHead }, after: { from: mergeCommit, to: pushedHead } }],
    "the Base's merged head compared with the pushed head, once",
  );
});

test("the Execution's push is adopted whether it came before or after GitHub's retarget", async t => {
  for (const events of [['automatic_base_change_succeeded'], ['automatic_base_change_succeeded', 'head_ref_force_pushed']]) {
    const { h, work } = await pushedDuringMerge(t, { ...retargetAroundPush, events });
    assert.deepEqual([work.publication?.base, work.correction?.reasons?.map(item => item.code)], ['main', ['BASE_MERGED']], events.join(','));
    await h.stop();
  }
});

test("the own push is not adopted when a person changed the base after the retarget, the head is not the Factory's, or it lacks the Base's merged head", async t => {
  const cases: [string, Parameters<typeof pushedDuringMerge>[1], Parameters<typeof pushedDuringMerge>[2], string[]][] = [
    ['a person changed the base', { ...retargetAroundPush, events: ['automatic_base_change_succeeded', 'base_ref_changed'] }, {}, ['BASE_CHANGED_BY_PERSON']],
    // A person's push: neither the verified head nor a push of the Factory App.
    [
      'a head not of the Factory',
      retargetAroundPush,
      { author: { id: 5, login: 'operator-one', type: 'User' }, stacked: work => void (work.publication!.verified!.head = '2'.repeat(40)) },
      ['FORCE_PUSH_AFTER_BASE_CHANGE_ABSENT', 'NEW_HEAD_NOT_ON_BASE_MERGE'],
    ],
    // The Base was rebased during the Execution: the pushed head stands on an older head of it.
    [
      "the Base's merged head not in it",
      { ...retargetAroundPush, before: samePatch('d'.repeat(40), pushedHead, 'a'.repeat(40)) },
      {},
      ['NEW_HEAD_WITHOUT_BASE_HEAD'],
    ],
  ];
  for (const [label, facts, options, reasons] of cases) {
    const { h, work } = await pushedDuringMerge(t, facts, options);
    assert.ok(
      work.impediments.some(item => item.code === 'BASE_TARGET_CHANGED'),
      `${label}: BASE_TARGET_CHANGED`,
    );
    assert.deepEqual([work.publication?.base, work.publication?.state], ['factory/1-a', 'base-changed'], label);
    assert.ok(!work.history.some(item => item.event === 'publication-base-merge-adopted'), label);
    assert.ok(!(work.correction?.reasons ?? []).some(item => item.code === 'BASE_MERGED'), `${label}: no Repair onto the trunk`);
    assert.deepEqual(refusals(work), [reasons.join(',')], `${label}: the reasons in the history, once over the cycles`);
    await h.stop();
  }
});

test('a refusal is in the history once while it repeats, and again when its reasons change', async t => {
  const { h, remote, ids, work } = await pushedDuringMerge(t, { ...retargetAroundPush, before: samePatch('d'.repeat(40), pushedHead, 'a'.repeat(40)) });
  assert.deepEqual(refusals(work), ['NEW_HEAD_WITHOUT_BASE_HEAD']);
  remote.baseMerges = { 8: { ...retargetAroundPush, events: ['automatic_base_change_succeeded', 'base_ref_changed'] } };
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.deepEqual(refusals(await showOf(h, ids[2]!)), ['NEW_HEAD_WITHOUT_BASE_HEAD', 'BASE_CHANGED_BY_PERSON']);
});

test('a Work already stopped in BASE_TARGET_CHANGED by its own push over the delivered Base is released on the next cycle, with no migration', async t => {
  const at = new Date().toISOString();
  const update = {
    code: 'BASE_UPDATE_REQUIRED' as const,
    subject: 'factory/1-a',
    headSha: 'd'.repeat(40),
    baseTip: 'd'.repeat(40),
    observedAt: at,
    evidence: [],
  };
  // As the Factory left such a Work before this adoption existed: the publication in `base-changed`, the Repair closed by it.
  const { h, ids, work } = await pushedDuringMerge(t, retargetAroundPush, {
    stacked: blocked => {
      const publication = blocked.publication!;
      publication.state = 'base-changed';
      publication.baseChange = { from: 'factory/1-a', to: 'main', observedAt: at, pullRequest: 8, fromAbsent: true };
      blocked.corrections = [
        {
          ...{ correctionId: 'c-old', sequence: 1, openedAt: at, closedAt: at, charged: false, outcome: 'publication-base-changed' as const },
          ...{ reasons: [update], head: 'd'.repeat(40), basisExecutionId: 'pushed' },
        },
      ];
      blocked.impediments = [{ code: 'BASE_TARGET_CHANGED', scope: 'work', owner: 'developer', since: at, nextStep: 'Restore the base of #8.' }];
    },
  });
  assert.ok(!work.impediments.some(item => item.code === 'BASE_TARGET_CHANGED'), 'released');
  assert.equal(work.publication?.base, 'main');
  assert.deepEqual(
    work.correction?.reasons?.map(item => item.code),
    ['BASE_MERGED'],
    'a new Correction',
  );
  assert.notEqual(work.correction?.correctionId, 'c-old');
  const closed = (await showOf(h, ids[2]!)).corrections?.find(item => item.correctionId === 'c-old');
  assert.equal(closed?.outcome, 'publication-base-changed', 'the closed Correction stays as it is');
});

/** The merge commit on the trunk of #2, which the pile of #3 did not leave the trunk with. */
const trunkMerge = '9'.repeat(40);
const comparison = (to: string, status: 'ahead' | 'diverged'): BranchComparison => ({
  state: 'complete',
  from: trunkMerge,
  to,
  status,
  aheadBy: status === 'ahead' ? 1 : 0,
  behindBy: status === 'diverged' ? 1 : 0,
  commits: [],
  files: [],
  truncated: false,
});
/** What GitHub says of the Base of #3 (its branch and the head its pull request was last seen at) against the merge commit of #2. */
const baseHolds = (remote: Remote, holds: 'ahead' | 'diverged' | 'unknown') => {
  remote.comparisons = Object.fromEntries(
    [readyBranch, readyHead].map(ref => [`${trunkMerge}...${ref}`, holds === 'unknown' ? ('unknown' as const) : comparison(ref, holds)]),
  );
};
/**
 * #1 depends on #2, Done and delivered on the trunk (merge commit `trunkMerge`), and on #3, pending with its pull request ready for human
 * review on a pile that left the trunk before that merge. The repository stacks, and the Executions are doubled so that nothing could start
 * unseen.
 */
async function overOlderPile(t: { after(fn: () => Promise<void>): void }) {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(1, { blockedBy: [2, 3] }), remoteIssue(2), remoteIssue(3)],
    pullRequests: { 7: observedPull() },
  };
  baseHolds(remote, 'diverged');
  const doubles = executionDoubles(remote, []);
  const h = await harness(t, remote, { ...scope, stackedPullRequests: true }, doubles.ports);
  await (await h.start()).time.sleeping();
  const ids = Object.fromEntries(Object.entries(await h.byNumber()).map(([number, work]) => [number, work.work_id]));
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, ids[3]!);
  await seedReady(opened.session, ids[2]!, work => deliver(work, trunkMerge));
  await opened.close();
  Object.assign(remote.issues[1]!, { state: 'closed', stateReason: 'completed' });
  await (await h.start()).time.sleeping();
  for (let round = 0; round < 5 && (await h.byNumber())[3]!.readiness?.flag.observed !== 'ready'; round++) await h.cycle();
  await h.cycle();
  return { h, remote, doubles, ids };
}
const waiting = async (h: Awaited<ReturnType<typeof overOlderPile>>['h']) => {
  const work = (await h.byNumber())[1]!;
  const show = await showOf(h, work.work_id);
  return { work, show };
};

test('a Work whose Base lacks the delivery of a Dependency already satisfied on the trunk waits with its own code, with no Execution, no Slot and no Question, and starts by itself once the Base holds it', async t => {
  const { h, remote, doubles, ids } = await overOlderPile(t);
  const dependency = (await h.byNumber())[2]!.dependencies;
  assert.equal(dependency.latest?.conclusion, 'satisfied', '#2 is Done on the trunk');
  let { work, show } = await waiting(h);
  assert.deepEqual(
    work.dependencies.latest!.blockers.map(item => [item.label, item.satisfied]),
    [
      ['#2', true],
      ['#3', false],
    ],
  );
  assert.equal(work.dependencies.latest!.stackedOn, undefined, 'never stacked over the older pile');
  assert.deepEqual(work.dependencies.latest!.notStacked, { code: 'STACK_BASE_MISSING_DEPENDENCY', dependency: { label: '#2', url: remoteIssue(2).ref.url } });
  const wait = work.impediments.find(item => item.code === 'STACK_BASE_MISSING_DEPENDENCY');
  assert.match(wait?.nextStep ?? '', /does not contain the delivery of its Dependency #2 \(.*issues\/2\).*no Execution and no Question/);
  assert.ok(work.dispatch.reasons.includes('STACK_BASE_MISSING_DEPENDENCY'), 'it holds the dispatch');
  assert.deepEqual([show.execution, show.previousExecutions, work.queue.pending], [null, [], true], 'queued, and never started');
  assert.deepEqual(show.questions, [], 'no Question');
  assert.deepEqual(doubles.calls, [], 'no Builder, Sandbox or Reviewer was called');
  assert.deepEqual(
    h.github.calls.filter(call => call.method === 'compareCommits').map(call => call.args),
    [{ from: trunkMerge, to: readyBranch }],
    'the Base is compared once, and a Base that lacks the delivery needs no second read',
  );
  for (let round = 0; round < 3; round++) await h.cycle();
  ({ work, show } = await waiting(h));
  assert.deepEqual([show.execution, show.previousExecutions, show.questions, doubles.calls], [null, [], [], []], 'still waiting a few cycles later');

  baseHolds(remote, 'ahead');
  await h.cycle();
  ({ work } = await waiting(h));
  assert.deepEqual(work.dependencies.latest!.stackedOn?.work_id, ids[3], 'the Base holds the delivery: it stacks as before');
  assert.equal(work.dependencies.latest!.notStacked, undefined);
  assert.ok(!work.impediments.some(item => item.code === 'STACK_BASE_MISSING_DEPENDENCY'), 'the wait ended without a human act');
  assert.ok(!work.dispatch.reasons.includes('STACK_BASE_MISSING_DEPENDENCY'));
});

test('a comparison of the Base that cannot be read never lets the Work start: the wait says it was inconclusive, and ends once it is read', async t => {
  const { h, remote, doubles } = await overOlderPile(t);
  baseHolds(remote, 'unknown');
  await h.cycle();
  const { work, show } = await waiting(h);
  assert.deepEqual(work.dependencies.latest!.notStacked, {
    code: 'STACK_BASE_MISSING_DEPENDENCY',
    dependency: { label: '#2', url: remoteIssue(2).ref.url },
    unread: true,
  });
  const wait = work.impediments.find(item => item.code === 'STACK_BASE_MISSING_DEPENDENCY');
  assert.match(wait?.nextStep ?? '', /could not be read.*never starts over an unread Base/);
  assert.deepEqual([show.execution, show.questions, doubles.calls], [null, [], []]);
  baseHolds(remote, 'ahead');
  await h.cycle();
  assert.ok(!(await waiting(h)).work.impediments.some(item => item.code === 'STACK_BASE_MISSING_DEPENDENCY'));
});

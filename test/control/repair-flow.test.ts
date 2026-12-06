import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, ExecutionView, ListView, RepairUpdate, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, humanPush, leasedPublish, type Activation, type Script } from './publication-doubles.js';
import { comment } from './doubles.js';
import { observedPull } from './readiness-seed.js';
import { untilHolds } from '../runner/budget.js';

// Flow level (S) of ticket 22: real Control + Pi Durable + temporary SQLite with the REAL ticket 13 review rounds/verification, ticket 14
// publication/discovery (lease semantics on the own branch), ticket 15 checks explanation, ticket 16 readiness and the repair desk. Doubled:
// GitHub (CodeRepository/IssueTracker contracts), clock, Sandbox, Workers (scripted Builder/reviewers), credentials. Not evidence of real
// Git, GitHub, CI, VM, model or reviewers.
const first = 'd'.repeat(40);
const repaired = 'e'.repeat(40);
const advanced = '9'.repeat(40);

async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  scripts: Script[],
  limits: { correctionLimit?: number; repairUpdate?: RepairUpdate } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-repair-'));
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  // Calendar of the persisted recovery wait (ticket 26), shifted explicitly instead of sleeping.
  let shifted = 0;
  execution.ports.calendar = { now: () => Date.now() + shifted };
  const time = manualClock();
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [{ ...scope, ...limits }],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  await time.sleeping();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => (await control.inspect({ kind: 'list' })) as ListView;
  const work = async () => (await list()).works[0] as WorkView;
  // Ticket 40: bounded by the runner budget, never an iteration count.
  const settle = async (predicate: (work: WorkView) => boolean, label: string) => {
    let last: WorkView | undefined;
    await untilHolds(
      () => `${label}: ${JSON.stringify(last?.history.slice(-6) ?? null)}`,
      async () => {
        last = await work();
        if (predicate(last)) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  };
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      time.advance();
      await time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const pause = (operation: 'pause' | 'unpause', n: number) => control.accept({ request_id: `${operation}-${n}`, operation, origin: 'local-cli' });
  const shift = (ms: number) => {
    shifted += ms;
  };
  return { github, execution, list, work, settle, cycles, activations, pause, control, shift };
}
/** The ticket 15 observation of the own PR #4 at `sha` (mergeability, base tip, rules and results as GitHub would report them). */
function observe(
  remote: Remote,
  sha: string,
  extra: Parameters<typeof observedPull>[0] = {},
  change: (observed: ReturnType<typeof observedPull>) => void = () => {},
) {
  const branch = Object.keys(remote.refs ?? {}).find(name => name.startsWith('factory/'))!;
  const observed = observedPull({ headSha: sha, recheckHead: sha, ...extra });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9004,
    nodeId: 'PR_node4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    headRef: branch,
  };
  change(observed);
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules };
  (remote.pullRequests ??= {})[4] = observed;
}
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
const events = (work: WorkView, name: string) => work.history.filter(item => item.event === name).length;
const complete = <T>(value: T) => ({ state: 'complete' as const, value });
const failingCi = (observed: ReturnType<typeof observedPull>, sha: string, conclusion: string | null = 'failure', status = 'completed') => {
  observed.classic = complete({
    kind: 'required' as const,
    strict: false,
    enforcement: 'everyone',
    checks: [{ context: 'ci', integrationId: null }],
    settings: null,
  });
  observed.checkRuns = complete(
    [
      {
        id: 31,
        name: 'ci',
        headSha: sha,
        status: 'completed',
        conclusion: 'failure',
        appId: 15368,
        appSlug: 'github-actions',
        checkSuiteId: 701,
        startedAt: '2026-11-15T10:00:00Z',
        completedAt: null,
        url: 'https://github.com/acme/project/runs/31',
      },
    ].map(item => ({ ...item, conclusion, status })),
  );
};

test('AC1/AC2/AC3/AC5/AC6/AC7: a confirmed conflict opens ONE correction charged once; the Builder continues its session with the reasons, the same PR is updated with a lease; a new failure of the NEW head respects the budget', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  // The repair's publication lands the new head; GitHub then still computes mergeability (unknown): never a trigger by itself.
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: null, baseTip: advanced });
  };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: repaired },
      { kind: 'publish', publish: publishRepair, end: 'success' },
    ],
    { correctionLimit: 1 },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  const branch = (await h.work()).branch!;
  assert.equal(h.activations().length, 2);
  // The base advanced with a conflicting change: GitHub confirms the conflict on the Factory's own head.
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction !== null || work.execution?.request.repair != null, 'correction opened');
  const opened = await h.work();
  const correction = opened.correction ?? null;
  if (correction) {
    assert.equal(correction.trigger, 'effective-impediment');
    assert.deepEqual(
      correction.reasons!.map(item => [item.code, item.subject, item.headSha, item.baseTip]),
      [['MERGE_CONFLICT', 'main', first, advanced]],
    );
  }
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const closed = work.corrections![0]!;
  assert.deepEqual([closed.outcome, closed.charged, closed.head, closed.sequence], ['published', true, repaired, 1]);
  // One charge for the correction (not per event, push, review or publication); the publication activation preserved it.
  assert.deepEqual([work.budget!.corrections.consumed, work.budget!.corrections.reserved], [1, null]);
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.deepEqual([repair.charge!.kind, repair.charge!.state, repair.charge!.correctionId], ['correction', 'consumed', closed.correctionId]);
  assert.deepEqual(
    repair.request.repair!.reasons.map(item => item.code),
    ['MERGE_CONFLICT'],
  );
  assert.equal(repair.request.resume!.previousExecutionId, executionsOf(work)[0]!.executionId, 'resumes the session of the published verified basis');
  const publication = executionsOf(work).at(-1)!;
  assert.deepEqual(
    [publication.request.publication?.head, publication.charge!.state, publication.charge!.correctionId],
    [repaired, 'preserved', closed.correctionId],
  );
  const [, , builder, publish] = h.activations();
  assert.equal(builder!.phaseId, 'builder-continuation', 'continue of the compatible session');
  assert.ok(
    builder!.prompt.startsWith('continue') &&
      builder!.prompt.includes(`Factory repair (correction ${closed.correctionId})`) &&
      builder!.prompt.includes('MERGE_CONFLICT (main)'),
  );
  assert.ok(builder!.prompt.includes(`FETCH_HEAD succeeds for ${advanced}.`) && builder!.prompt.includes('NEVER push in this activation'));
  assert.ok(builder!.prompt.includes(`rebase every commit of your branch onto ${advanced}`) && !builder!.prompt.includes('merge --no-ff'), 'rebase by default');
  assert.equal((builder!.handoff as { preserve?: string }).preserve, undefined);
  assert.equal((builder!.handoff as { baseCommit: string }).baseCommit, advanced, 'reviewed against the current base tip it is updated onto');
  assert.match(builder!.token, /Start/, 'the repair never holds a write grant');
  assert.equal(builder!.pushPolicy, null, 'ticket 21 push policy: no push at all in the repair activation');
  assert.equal(
    (publish!.pushPolicy as { expected?: string } | null)?.expected,
    first,
    'the only allowed push: the publication with the lease on the published head',
  );
  assert.equal(publish!.phaseId, 'builder-publication');
  assert.ok(
    publish!.prompt.includes(`--force-with-lease=refs/heads/${branch}:${first} https://github.com/acme/project.git ${repaired}:refs/heads/${branch}`),
    'lease on the published head',
  );
  assert.ok(publish!.prompt.includes('Do NOT create a pull request: #4'), 'the SAME pull request');
  assert.deepEqual([remote.refs![branch], remote.pulls[3]!.length, work.pullRequest?.number], [repaired, 1, 4]);
  assert.deepEqual([events(work, 'correction-opened'), events(work, 'repair-revalidated'), events(work, 'correction-closed')], [1, 1, 1]);
  // Unknown mergeability on the new head (and repeated polling of it) never triggers.
  await h.cycles(4);
  assert.equal(h.activations().length, 4);
  assert.equal((await h.work()).correction, null);
  // A pertinent NEW failure of the NEW head may open another correction; the budget (limit 1) is exhausted: blocked, nothing launched.
  observe(remote, repaired, { baseTip: advanced }, observed => failingCi(observed, repaired));
  await h.settle(work => work.impediments.some(item => item.code === 'CORRECTION_LIMIT_REACHED'), 'second correction blocked by the budget');
  await h.cycles(3);
  const blocked = await h.work();
  assert.equal(h.activations().length, 4, 'no implicit retry beyond the budget');
  assert.deepEqual(
    [blocked.correction!.reasons!.map(item => `${item.code}:${item.subject}@${item.headSha}`), blocked.correction!.sequence, blocked.queue.category],
    [[`REQUIRED_CHECK_FAILED:ci@${repaired}`], 2, 'repair'],
  );
  assert.deepEqual((await h.list()).queues.repair, [blocked.work_id]);
  assert.equal(blocked.budget!.corrections.consumed, 1);
});

test('a conflict repair whose base only advanced after the conflict was recorded updates onto the newer tip without asking, and publishes over it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const newest = '8'.repeat(40);
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: true, baseTip: newest });
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired },
    { kind: 'publish', publish: publishRepair, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  // The conflict is recorded at one tip while nothing starts; the base then advances before the repair gets its start.
  await h.pause('pause', 1);
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction?.reasons?.[0]?.baseTip === advanced, 'conflict recorded at the first tip');
  remote.main = newest;
  observe(remote, first, { mergeable: false, baseTip: newest });
  await h.pause('unpause', 2);
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  assert.deepEqual([work.corrections![0]!.outcome, work.questions.length], ['published', 0], 'published, never asking a person');
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.equal(repair.request.repair!.baseTip, newest, 'the tip the repair used is recorded with it');
  const builder = h.activations().find(item => item.executionId === repair.executionId)!;
  assert.ok(builder.prompt.includes(`merge-base --is-ancestor <tip> FETCH_HEAD succeeds for ${newest}.`) && builder.prompt.includes(`update onto ${newest}`));
  assert.ok(builder.prompt.includes('If it fails, the base was rewritten: stop and report it'));
  assert.equal((builder.handoff as { baseCommit: string }).baseCommit, newest, 'reviewed against the tip it was updated onto');
  assert.equal(remote.refs![work.branch!], repaired);
});

test('AC4: reasons that disappear before the start withdraw the correction without charge, by the fresh read right before admission', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  // Paused: no new trigger is dispatched, but tracking (checks, readiness, repair) continues.
  await h.pause('pause', 1);
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction !== null, 'correction opened while paused');
  assert.equal((await h.work()).queue.category, 'repair');
  const before = h.github.calls.filter(call => call.method === 'readPullRequest').length;
  observe(remote, first, { mergeable: true, baseTip: advanced });
  await h.pause('unpause', 2);
  await h.settle(work => work.correction === null, 'withdrawn before admission');
  const work = await h.work();
  assert.deepEqual(
    work.corrections!.map(item => [item.outcome, item.charged]),
    [['withdrawn', false]],
  );
  assert.deepEqual([work.queue.category, work.queue.pending, work.budget!.corrections.reserved], ['normal', false, null]);
  assert.ok(
    h.github.calls
      .filter(call => call.method === 'readPullRequest')
      .slice(before)
      .some(call => !(call.args as { unless?: unknown }).unless),
    'a FRESH complete read immediately before admission (the tracking pass only made light reads of the unchanged head)',
  );
  await h.cycles(3);
  assert.equal(h.activations().length, 2, 'nothing launched');
  assert.deepEqual([work.budget!.corrections.consumed, events(work, 'repair-revalidated')], [0, 0]);
});

const human = '1'.repeat(40);
const updated = '2'.repeat(40),
  reconciled = '3'.repeat(40),
  merged = '4'.repeat(40);
/** Ticket 21 path: published H1 → a human commit on the branch + scope update → divergence → `incorporate` → reconciliation → published. */
async function withHumanCommit(t: { after(fn: () => Promise<void>): void }, repairScript: Script, repository: { repairUpdate?: RepairUpdate } = {}) {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, merged, { mergeable: null, baseTip: advanced });
  };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: updated },
      { kind: 'implement', head: reconciled },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      repairScript,
      { kind: 'publish', publish: publishRepair, end: 'success' },
    ],
    repository,
  );
  // Ancestry as GitHub would compare it for the Control-side check: the reconciliation rebased onto the human commit, a merging repair keeps the human commit; a rebasing one does not.
  remote.graph = { [reconciled]: [human], ...(repairScript.kind === 'implement' && repairScript.preserves !== false ? { [merged]: [reconciled, human] } : {}) };
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  const { work_id, branch } = await h.work();
  humanPush(remote, branch!, human);
  await h.control.accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id,
    reason: 'Also mention the rollback owner in the smoke page (only that).',
    origin: 'local-cli',
  });
  await h.settle(work => work.publication?.state === 'diverged', 'diverged');
  const questionId = (await h.work()).publication!.divergences!.at(-1)!.questionId;
  const published = async () =>
    ((await h.control.inspect({ kind: 'question', question_id: questionId })) as unknown as { question: { publication: { state: string } } }).question
      .publication.state === 'published';
  await untilHolds('divergence Question published', async () => (await published()) || (await h.cycles(1), false));
  await h.cycles(1);
  (remote.comments ??= {})[3] = [
    ...(remote.comments?.[3] ?? []),
    comment(`/factory answer ${questionId} incorporate`, { id: 5, login: 'operator-one', type: 'User' }),
  ];
  await h.settle(work => work.publication?.state === 'published' && work.publication.verified?.head === reconciled, 'reconciled and published');
  remote.main = advanced;
  observe(remote, reconciled, { mergeable: false, baseTip: advanced });
  return { h, remote, branch: branch! };
}

test('a conflict repair over a human commit rebases by default, without asking, and is published by the leased push although the human SHA is gone', async t => {
  const { h, remote, branch } = await withHumanCommit(t, { kind: 'implement', head: merged, preserves: false });
  await h.settle(work => (work.corrections ?? []).length === 1, 'repair closed');
  const work = await h.work();
  assert.deepEqual([work.corrections![0]!.outcome, work.corrections![0]!.head], ['published', merged]);
  const repairActivation = h.activations().find(item => item.prompt.includes('Factory repair (correction'))!;
  assert.ok(repairActivation.prompt.includes(`rebase every commit of your branch onto ${advanced}, whoever authored it`));
  assert.ok(!repairActivation.prompt.includes('merge --no-ff') && !repairActivation.prompt.includes('AGENTS.md'));
  assert.equal((repairActivation.handoff as { preserve?: string }).preserve, undefined, 'no capture must prove the human tip an ancestor');
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.ok(!('humanTips' in repair.request.repair!));
  assert.equal(remote.refs![branch], merged);
  assert.ok(
    h
      .activations()
      .at(-1)!
      .prompt.includes(`--force-with-lease=refs/heads/${branch}:${reconciled} https://github.com/acme/project.git ${merged}:refs/heads/${branch}`),
  );
});

test('a repository configured to update repairs by merge gets the merge instruction for the same conflict', async t => {
  const { h } = await withHumanCommit(t, { kind: 'implement', head: merged, preserves: true }, { repairUpdate: 'merge' });
  await h.settle(work => (work.corrections ?? []).length === 1, 'repair closed');
  const work = await h.work();
  assert.deepEqual(work.corrections![0]!.outcome, 'published');
  assert.equal(executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!.request.repair!.update, 'merge');
  const repairActivation = h.activations().find(item => item.prompt.includes('Factory repair (correction'))!;
  assert.ok(repairActivation.prompt.includes('git -C') && repairActivation.prompt.includes(`merge --no-ff ${advanced}`));
  assert.ok(repairActivation.prompt.includes('NEVER rebase') && !repairActivation.prompt.includes('rebase every commit'));
});

test('review HIGH/MED: an unreadable PR keeps the uncharged correction and its position, and an impeded repair never stalls the dispatch of the next Work', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3), remoteIssue(5, { blockedBy: [6] }), remoteIssue(6, { labels: [] })] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication of #3');
  await h.pause('pause', 1);
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction !== null, 'correction opened');
  const opened = (await h.work()).correction!;
  // The own PR becomes unreadable (any failed/partial read is uncertain) and #5's blocker closes: #5 becomes eligible behind the repair.
  delete remote.pullRequests![4];
  remote.issues[2] = remoteIssue(6, { labels: [], state: 'closed', stateReason: 'completed' });
  await h.cycles(12);
  assert.equal((await h.work()).correction?.correctionId, opened.correctionId, 'an uncertain read never withdraws');
  await h.pause('unpause', 2);
  await h.settle(() => h.activations().some(item => item.prompt.includes('/issues/5')), 'the next Work is dispatched');
  const work = await h.work();
  assert.deepEqual(
    [work.correction?.correctionId, work.queue.category, work.queue.pending, work.budget!.corrections.consumed],
    [opened.correctionId, 'repair', true, 0],
    'the impeded repair keeps its position, uncharged',
  );
  assert.ok(!h.activations().some(item => item.prompt.includes('Factory repair')), 'no repair admitted on an unconfirmed read');
});

test('review MED: an interrupted charged repair recovers WITH its repair request and delivers the reasons deferred since the charge', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: null, baseTip: advanced });
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired, failure: 'WORKER_INTERRUPTED' },
    { kind: 'implement', head: repaired },
    { kind: 'publish', publish: publishRepair, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.pendingRecovery !== null && work.correction?.consumed === true, 'repair interrupted, recovery pending');
  // A new reason after the charge: deferred, not treated.
  observe(remote, first, { mergeable: false, baseTip: advanced }, observed => failingCi(observed, first));
  await h.settle(work => (work.correction?.pendingReasons ?? []).length === 1, 'deferred reason');
  assert.deepEqual(
    (await h.work()).correction!.reasons!.map(item => item.code),
    ['MERGE_CONFLICT'],
    'the charged reasons are only what the Builder got',
  );
  h.shift(60000);
  await h.settle(work => (work.corrections ?? []).length === 1, 'recovered and closed');
  const work = await h.work();
  const recovery = executionsOf(work).find(item => item.interruption?.reason === 'OPERATIONAL_RECOVERY')!;
  assert.deepEqual(
    recovery.request.repair!.reasons.map(item => item.code),
    ['MERGE_CONFLICT', 'REQUIRED_CHECK_FAILED'],
  );
  const activation = h.activations().find(item => item.executionId === recovery.executionId)!;
  assert.equal(activation.phaseId, 'builder-recovery');
  assert.ok(
    activation.prompt.includes('Factory repair (correction') &&
      activation.prompt.includes('REQUIRED_CHECK_FAILED (ci)') &&
      activation.prompt.includes(`update onto ${advanced}`),
  );
  assert.equal((activation.handoff as { baseCommit: string }).baseCommit, advanced, 'the recovery is still reviewed against the base tip');
  assert.deepEqual(
    [work.corrections![0]!.outcome, work.corrections![0]!.reasons.length, work.budget!.corrections.consumed, work.budget!.recoveries.consumed],
    ['published', 2, 1, 1],
  );
});

test('a conflict repair that ends without anything publishable while GitHub still confirms the conflict leaves the Work blocked with its next step', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired, gate: 'not-run' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const [closed] = work.corrections!;
  assert.equal(closed!.outcome, 'not-publishable');
  const block = work.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(block, JSON.stringify(work.impediments));
  assert.match(block.nextStep, new RegExp(`Correction ${closed!.correctionId} ended without anything publishable`));
  assert.match(block.nextStep, new RegExp(`factory repair ${work.work_id} --reason <text>`));
});

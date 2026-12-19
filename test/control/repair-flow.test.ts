import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl, openStore } from './flow-storage.js';
import type { Control, ExecutionView, ListView, RepairUpdate, WorkView } from '../../src/control/types.js';
import { works } from '../../src/control/durable/work-record.js';
import { githubDoubles, manualClock, reachable, remoteIssue, scope, type AssociationOptional, type Remote } from './doubles.js';
import type { PullRequestObservation, ReviewFact } from '../../src/code-repository/index.js';
import { app, executionDoubles, humanPush, leasedPublish, pushAs, type Activation, type Script } from './publication-doubles.js';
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
  /** The options of the execution doubles: a preparation the Sandbox refuses, and what its reviewers end with. */
  portOptions: Parameters<typeof executionDoubles>[2] = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-repair-'));
  const storagePath = join(dir, 'control.sqlite');
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts, portOptions);
  // Calendar of the persisted recovery wait (ticket 26), shifted explicitly instead of sleeping.
  let shifted = 0;
  execution.ports.calendar = { now: () => Date.now() + shifted };
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control: Control = await openControl({
      storagePath,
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
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
    return current;
  }
  async function stop() {
    if (!current || current.stop.signal.aborted) return;
    current.stop.abort();
    assert.deepEqual(await current.running, { kind: 'clean' });
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  await start();
  const list = async () => (await current!.control.inspect({ kind: 'list' })) as ListView;
  const work = async () => (await list()).works[0] as WorkView;
  // Ticket 40: bounded by the runner budget, never an iteration count.
  const settle = async (predicate: (work: WorkView) => boolean, label: string) => {
    let last: WorkView | undefined;
    await untilHolds(
      () => `${label}: ${JSON.stringify(last?.history.slice(-6) ?? null)}`,
      async () => {
        last = await work();
        if (predicate(last)) return true;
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
  const pause = (operation: 'pause' | 'unpause', n: number) => current!.control.accept({ request_id: `${operation}-${n}`, operation, origin: 'local-cli' });
  const shift = (ms: number) => {
    shifted += ms;
  };
  return {
    github,
    execution,
    list,
    work,
    settle,
    cycles,
    activations,
    pause,
    shift,
    start,
    stop,
    storagePath,
    get control() {
      return current!.control;
    },
  };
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
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules, mergeSettings: observed.mergeSettings };
  (remote.pullRequests ??= {})[4] = observed;
}
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
/** The state a release before the block left behind: the same Work without the Impediment, opened by a new controller over the same storage. */
async function restartWithoutNotPublishableBlock(h: Awaited<ReturnType<typeof harness>>, work_id: string) {
  await h.stop();
  const store = await openStore(h.storagePath);
  await store.session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const work = document.work!;
    work.impediments = work.impediments.filter(item => item.code !== 'PUBLICATION_NOT_PUBLISHABLE');
  }, BACKGROUND_CONTEXT);
  await store.close();
  await h.start();
}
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
  // One charge for the correction (not per event, push, review or publication).
  assert.deepEqual([work.budget!.corrections.consumed, work.budget!.corrections.reserved], [1, null]);
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.deepEqual([repair.charge!.kind, repair.charge!.state, repair.charge!.correctionId], ['correction', 'consumed', closed.correctionId]);
  assert.deepEqual(
    repair.request.repair!.reasons.map(item => item.code),
    ['MERGE_CONFLICT'],
  );
  assert.equal(repair.request.resume!.previousExecutionId, executionsOf(work)[0]!.executionId, 'resumes the session of the published verified basis');
  assert.equal(executionsOf(work).at(-1)!.executionId, repair.executionId, 'the repair publishes in its own boot');
  const [, , builder, publish] = h.activations();
  assert.equal(builder!.phaseId, 'builder-continuation', 'continue of the compatible session');
  assert.ok(
    /^continue\n/m.test(builder!.prompt) &&
      builder!.prompt.includes(`Factory repair (correction ${closed.correctionId})`) &&
      builder!.prompt.includes('MERGE_CONFLICT (main)'),
  );
  assert.ok(builder!.prompt.includes(`FETCH_HEAD succeeds for ${advanced}.`) && builder!.prompt.includes('NEVER push in this activation'));
  assert.ok(builder!.prompt.includes(`rebase every commit of your branch onto ${advanced}`) && !builder!.prompt.includes('merge --no-ff'), 'rebase by default');
  assert.equal((builder!.handoff as { preserve?: string }).preserve, undefined);
  assert.equal((builder!.handoff as { baseCommit: string }).baseCommit, advanced, 'reviewed against the current base tip it is updated onto');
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

test('a continuation with a big answer, big scope changes and the repair together still continues the session', async t => {
  const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000091';
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'ask', head: first, question: 'Which file name?', questionId },
      { kind: 'implement', head: repaired },
    ],
    { correctionLimit: 1 },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.execution?.end?.outcome === 'question' && !work.execution.slot.held, 'the repair asked a question');
  const asked = await h.work();
  const correction = asked.correction!;
  for (let n = 0; n < 4; n++) {
    const receipt = (await h.control.accept({
      request_id: `big-${n}`,
      operation: 'update-scope',
      work_id: asked.work_id,
      reason: `Concrete change number ${n}: ${'€'.repeat(1900)}`,
      origin: 'local-cli',
    })) as { outcome?: string };
    assert.equal(receipt.outcome, 'accepted');
  }
  const answered = (await h.control.accept({
    request_id: 'a91',
    operation: 'answer',
    question_id: questionId,
    text: `Use docs/factory-question.md ${'ø'.repeat(1900)}`,
    origin: 'local-cli',
  })) as { outcome?: string };
  assert.equal(answered.outcome, 'accepted');
  await h.settle(() => h.activations().filter(item => item.phaseId === 'builder-continuation').length === 2, 'continuation');
  await h.settle(work => work.execution?.request.resume?.reason === 'QUESTION_ANSWERED', 'the continuation recorded');
  const continued = await h.work();
  const activation = h.activations().filter(item => item.phaseId === 'builder-continuation')[1]!;
  assert.equal(activation.phaseId, 'builder-continuation', 'the SAME session continues');
  assert.match(activation.prompt, /^continue\n/m);
  assert.equal(continued.execution!.request.session!.mode, 'continue');
  assert.equal(continued.execution!.request.session!.reason, 'SESSION_COMPATIBLE');
  assert.ok(new TextEncoder().encode(activation.prompt).length > 15000, 'the prompt is over the removed budget');
  assert.ok(activation.prompt.includes('ø'.repeat(1900)), 'the whole answer is there');
  for (let n = 0; n < 4; n++) assert.ok(activation.prompt.includes(`Concrete change number ${n}: ${'€'.repeat(1900)}`), `scope change ${n}`);
  assert.ok(activation.prompt.includes(`Factory repair (correction ${correction.correctionId})`) && activation.prompt.includes('MERGE_CONFLICT (main)'));
  assert.deepEqual(
    continued.impediments.map(item => item.code),
    [],
    'no impediment',
  );
});

const rebaseOnly = { mergeCommit: false, squash: false, rebase: true };

test('a repository that accepts only rebase repairs an unreplayable pull request by rebase, whatever the configured update method', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: null, baseTip: advanced, mergeSettings: rebaseOnly });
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
    { correctionLimit: 1, repairUpdate: 'merge' },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  const branch = (await h.work()).branch!;
  // Still mergeable, but GitHub cannot replay the branch onto the base, and rebase is the only method the repository accepts.
  remote.main = advanced;
  observe(remote, first, { mergeable: true, rebaseable: false, baseTip: advanced, mergeSettings: rebaseOnly });
  await h.settle(work => work.correction !== null || work.execution?.request.repair != null, 'correction opened');
  const opened = await h.work();
  assert.notEqual(opened.readiness?.internal, 'ready', 'Ready for human review is never confirmed for a pull request no accepted method integrates');
  assert.equal(opened.checks?.latest.conflict, 'conflict');
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.deepEqual(
    repair.request.repair!.reasons.map(item => [item.code, item.subject, item.evidence[0]]),
    [['MERGE_CONFLICT', 'main', 'rebaseable:false']],
    'the evidence names the fact that decided the conflict',
  );
  assert.equal(repair.request.repair!.update, 'rebase', 'the strategy recorded in the repair request is rebase, whatever repairUpdate says');
  const builder = h.activations().find(item => item.executionId === repair.executionId && item.prompt.includes('Factory repair'))!;
  assert.ok(builder.prompt.includes(`rebase every commit of your branch onto ${advanced}`), builder.prompt);
  assert.ok(builder.prompt.includes('rebaseable:false'));
  assert.doesNotMatch(builder.prompt, /merge --no-ff/);
  assert.deepEqual(
    [work.corrections![0]!.outcome, work.corrections![0]!.charged, work.budget!.corrections.consumed, remote.refs![branch]],
    ['published', true, 1, repaired],
  );
});

/**
 * A repair in a repository that accepts only rebase, whose Builder hands off `handoffs` (the first capture holds `merge` in its own range):
 * the Work after its correction closed, the repair Execution, the branch and what its Builder was delivered.
 */
async function mergeCommitRepair(t: { after(fn: () => Promise<void>): void }, handoffs: { head: string; merges?: string[] }[], merge: string) {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: null, baseTip: advanced, mergeSettings: rebaseOnly });
  };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: first, handoffs },
      { kind: 'publish', publish: publishRepair, end: 'success' },
    ],
    { correctionLimit: 1 },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  const branch = (await h.work()).branch!;
  // What the gate that ends the Execution would read of the published head: the merge commit still in its own range over the base.
  remote.comparisons = {
    [`${advanced}...${repaired}`]: {
      state: 'complete',
      from: advanced,
      to: repaired,
      status: 'ahead',
      aheadBy: 2,
      behindBy: 0,
      files: ['docs/a.md'],
      truncated: false,
      commits: [
        { sha: merge, author: app, authorName: 'Software Factory Builder', subject: 'Merge main', merge: true },
        { sha: repaired, author: app, authorName: 'Software Factory Builder', subject: 'Fix' },
      ],
    },
  };
  remote.main = advanced;
  observe(remote, first, { mergeable: true, rebaseable: false, baseTip: advanced, mergeSettings: rebaseOnly });
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  const delivered = h.execution.calls.filter(call => call.kind === 'deliver-review-results').map(call => (call.detail as { prompt: string }).prompt);
  return { h, remote, work, repair, branch, delivered };
}
const indexOf = (work: WorkView, event: string, text: string) => work.history.findIndex(item => item.event === event && JSON.stringify(item).includes(text));

test('a repair that updated its branch by merge in a repository that accepts only rebase is turned back at its handoff, before any reviewer and its publication', async t => {
  const merge = '7'.repeat(40);
  const merged = '6'.repeat(40);
  const { work, repair, branch, delivered, remote } = await mergeCommitRepair(t, [{ head: merged, merges: [merge] }, { head: repaired }], merge);
  assert.equal(repair.request.publishInBoot, true, 'the repair publishes in its own boot');
  assert.deepEqual(
    repair.review!.rounds.map(round => [round.kind, round.refusal?.code ?? null, round.versions.head]),
    [
      ['refusal', 'MERGE_COMMIT_REBASE_ONLY', merged],
      ['review', null, repaired],
      ['exemption', null, repaired],
    ],
    'the capture with the merge commit goes back to the Builder; the rebased one is reviewed',
  );
  assert.deepEqual(repair.review!.rounds[0]!.reviewers.standards.state, 'not-required', 'no reviewer ran on the refused capture');
  const refusal = delivered.find(prompt => prompt.includes('MERGE_COMMIT_REBASE_ONLY'))!;
  assert.match(refusal, new RegExp(`${merged} holds the merge commit\\(s\\) ${merge}`));
  assert.match(refusal, /Redo the update of the Work branch over its base by rebase/);
  const refused = indexOf(work, 'review-refused', merged);
  const published = indexOf(work, 'publication-started', repaired);
  assert.ok(refused >= 0 && published > refused, 'the refusal comes before the publication');
  assert.equal(indexOf(work, 'publication-started', merged), -1, 'the head with the merge commit is never published');
  assert.deepEqual([remote.refs![branch], work.publication?.pullRequest?.headSha], [repaired, repaired], 'the published head is the rebased one');
});

test('a merge commit the Builder kept after its one refusal is reviewed and published, and the gate that ends the Execution never refuses that head', async t => {
  const merge = '7'.repeat(40);
  const kept = { head: repaired, merges: [merge] };
  const { h, work, repair, branch, remote } = await mergeCommitRepair(t, [kept, kept], merge);
  assert.deepEqual(
    repair.review!.rounds.map(round => round.kind),
    ['refusal', 'review', 'exemption'],
    'the refusal goes back once: the next capture is reviewed with the merge commit still there',
  );
  const published = indexOf(work, 'publication-started', repaired);
  const gated = indexOf(work, 'preservation-accepted', repaired);
  assert.ok(published >= 0 && gated > published, 'the publication comes before the gate');
  assert.deepEqual(
    repair.preservationGate?.attempts.map(item => [item.outcome, item.code ?? null, item.commit ?? null]),
    [['accepted', null, repaired]],
    'the published head is accepted at once, never returned to the Builder for a rebase',
  );
  assert.equal(h.activations().filter(item => item.executionId === repair.executionId).length, 2, 'no correction activation over the published head');
  assert.deepEqual([remote.refs![branch], work.publication?.pullRequest?.headSha], [repaired, repaired]);
});

test('a mergeability fact still being computed opens no repair', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
    ],
    { correctionLimit: 1, repairUpdate: 'merge' },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  // GitHub reports the pull request as mergeable but does not say yet whether it can replay the branch onto the base.
  observe(remote, first, { mergeable: true, rebaseable: null, baseTip: advanced, mergeSettings: rebaseOnly });
  await h.settle(work => work.checks?.latest.conflict === 'unknown', 'mergeability still computing');
  await h.cycles(4);
  const work = await h.work();
  assert.deepEqual([work.correction, work.corrections ?? [], work.budget!.corrections.consumed], [null, [], 0], 'nothing repaired, nothing charged');
  assert.equal(h.activations().length, 2, 'nothing launched');
  assert.notEqual(work.readiness?.internal, 'ready');
});

/**
 * A Work whose branch holds a commit someone else pushed (incorporated and published by the Factory), then a base advance GitHub cannot
 * replay the branch onto, in a repository that accepts only rebase: the conflict is left to the developer.
 */
async function conflictLeftToDeveloper(t: { after(fn: () => Promise<void>): void }, remote: Remote, after: Script[] = []) {
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: updated },
      wipCorrection(updated),
      { kind: 'implement', head: reconciled },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      ...after,
    ],
    { repairUpdate: 'merge' },
  );
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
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
  await h.settle(work => work.publication?.state === 'published' && work.publication.verified?.head === reconciled, 'incorporated and published');
  const before = await h.work();
  remote.main = advanced;
  observe(remote, reconciled, { mergeable: true, rebaseable: false, baseTip: advanced, mergeSettings: rebaseOnly });
  return { h, branch: branch!, charged: before.budget!.corrections.consumed, closedBefore: before.corrections ?? [] };
}
/** The developer rebases the Work branch onto the advanced base and force-pushes it: the old human commit leaves the branch. */
const rebased = '5'.repeat(40),
  incorporated = '6'.repeat(40);
function developerRebase(remote: Remote, branch: string) {
  (remote.graph ??= {})[rebased] = [advanced];
  remote.graph[incorporated] = [rebased];
  pushAs(remote, branch, rebased, { login: 'operator-one', id: 5 });
  for (const pull of remote.pulls[3] ?? []) if (pull.headRef === branch) pull.headSha = rebased;
  observe(remote, rebased, { mergeable: true, rebaseable: true, baseTip: advanced, mergeSettings: rebaseOnly });
}
const noticeMarker = /^<!-- software-factory:notice:[0-9a-f-]{36} -->\n/;
const noticesOnPull = (remote: Remote) => (remote.comments?.[4] ?? []).filter(item => noticeMarker.test(item.body));

test('a conflict only a rebase could fix waits for the person who pushed to the branch, in a repository that accepts only rebase, with a Notice on the pull request; their rebase is incorporated', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const incorporation = { strategy: 'rebase' as const, conflictsResolved: [], humanFilesChanged: [] };
  const publishIncorporated = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, incorporated, { mergeable: true, rebaseable: true, baseTip: advanced, mergeSettings: rebaseOnly });
  };
  const { h, branch, charged, closedBefore } = await conflictLeftToDeveloper(t, remote, [
    { kind: 'implement', head: incorporated, incorporation },
    { kind: 'publish', publish: publishIncorporated, end: 'success' },
  ]);
  await h.settle(work => work.checks?.latest.conflict === 'conflict' && noticesOnPull(remote).length === 1, 'conflict read and told');
  await h.cycles(5);
  const waiting = await h.work();
  assert.deepEqual(
    [waiting.correction, waiting.corrections ?? [], waiting.budget!.corrections.consumed],
    [null, closedBefore, charged],
    'no repair, no budget spent',
  );
  assert.equal(h.activations().length, 6, 'nothing launched');
  assert.notEqual(waiting.readiness?.internal, 'ready', 'the Work waits for a person');
  const [notice, ...more] = noticesOnPull(remote);
  assert.deepEqual(more, [], 'told once, however many passes read the same conflict');
  for (const text of ['conflicts with its base `main`', human, 'accepts only rebase merges', `Rebase the branch \`${branch}\` onto \`main\` and force-push it`])
    assert.ok(notice!.body.includes(text), text);
  assert.equal((remote.comments?.[3] ?? []).filter(item => noticeMarker.test(item.body)).length, 0, 'nothing on the Ticket');

  developerRebase(remote, branch);
  await h.settle(work => work.publication?.state === 'published' && work.publication.verified?.head === incorporated, 'rebase incorporated and published');
  await h.cycles(3);
  const work = await h.work();
  const reconciliation = executionsOf(work)
    .filter(item => item.request.resume?.reason === 'HUMAN_CHANGE_INCORPORATION')
    .at(-1)!;
  assert.equal(reconciliation.request.reconciliation!.authorizedRemote, rebased, 'the rebased tip is incorporated as a human change');
  const report = remote.feedback?.[4];
  const reports = report && report !== 'unavailable' ? (report.comments ?? []).filter(item => item.body.includes('**Incorporation report**')) : [];
  assert.ok(reports.at(-1)!.body.includes(rebased) && reports.at(-1)!.body.includes(`Published tip: \`${incorporated}\``), 'with its Incorporation report');
  assert.deepEqual([work.questions, work.impediments], [[], []], 'no Question and no block: the old human commit left the branch by the rebase');
  assert.ok(!(work.publication!.divergences ?? []).some(item => item.kind === 'lost'), 'never a lost commit');
  assert.equal(remote.refs![branch], incorporated);
  assert.equal(noticesOnPull(remote).length, 1, 'the Notice is not told again once the conflict ended');
});

test('a Notice asking the developer to rebase that could not be sent before the rebase is withdrawn and never sent', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const { h, branch } = await conflictLeftToDeveloper(t, remote);
  // GitHub's rate limit refuses the first POST: the Notice waits its window.
  remote.postOutcomes = ['rate-limited'];
  await h.settle(work => work.notices?.[0]?.publication.state === 'failed', 'the first POST refused');
  developerRebase(remote, branch);
  await h.settle(work => work.checks?.latest.pullRequest.headSha === rebased, 'the rebased head read');
  // The rate limit window passes: the next send finds the conflict gone.
  h.shift(60 * 60_000);
  await h.settle(work => work.notices?.[0]?.publication.state === 'withdrawn', 'withdrawn');
  await h.cycles(3);
  assert.deepEqual(noticesOnPull(remote), [], 'never sent');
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

test('a Repair waits while its own pull request is ready, with PULL_REQUEST_NOT_DRAFT, and starts as before once the pull request is a draft again', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { baseTip: advanced });
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired },
    { kind: 'publish', publish: publishRepair, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'publication');
  observe(remote, first);
  await h.settle(work => work.readiness?.flag.factory === 'ready', 'the Factory marks the pull request ready');
  // The base then conflicts, and GitHub answers the conversion back to draft as applied while every read still shows the pull request ready.
  const setDraft = h.github.repository.setDraft;
  let lagging = true;
  h.github.repository.setDraft = async (pr, draft, effect) =>
    lagging && draft ? { kind: 'applied', observedAt: new Date().toISOString(), draft, headSha: first, revocation: 'revoked' } : setDraft(pr, draft, effect);
  observe(remote, first, { mergeable: false, baseTip: advanced, draft: false });
  await h.settle(work => work.correction !== null, 'correction opened');
  await h.settle(work => work.dispatch.reasons.includes('PULL_REQUEST_NOT_DRAFT'), 'the Repair waits for the draft');
  await h.cycles(6);
  const waiting = await h.work();
  assert.equal(h.activations().length, 2, 'no Repair starts while the pull request is ready');
  assert.deepEqual(
    [waiting.dispatch.state, waiting.dispatch.reasons.includes('PULL_REQUEST_NOT_DRAFT'), waiting.budget!.corrections.consumed],
    ['held', true, 0],
  );
  assert.equal(events(waiting, 'repair-revalidated'), 0);
  assert.ok(!waiting.history.some(item => item.event === 'question-recorded'), 'nothing else holds the Repair');
  // The pull request is a draft again: the Repair starts and publishes on the same pull request, as before.
  lagging = false;
  (remote.pullRequests![4] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.draft = true;
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  assert.deepEqual(
    work.corrections!.map(item => [item.outcome, item.charged, item.head]),
    [['published', true, repaired]],
  );
  assert.ok(!work.dispatch.reasons.includes('PULL_REQUEST_NOT_DRAFT'));
});

const human = '1'.repeat(40);
const updated = '2'.repeat(40),
  reconciled = '3'.repeat(40),
  merged = '4'.repeat(40);
/**
 * The Builder's answer to the preservation gate's refusal: under the one push its correction allows (a lease on exactly the tip Control
 * read), it publishes `head` as the Factory App, and GitHub moves the own pull request with the branch.
 */
const wipCorrection = (head: string): Script => ({
  kind: 'publish',
  publish: (remote, activation) => {
    const policy = activation.pushPolicy as { branch: string; expected: string };
    if (remote.refs?.[policy.branch] !== policy.expected) return;
    pushAs(remote, policy.branch, head, app);
    for (const pull of remote.pulls[3] ?? []) if (pull.headRef === policy.branch) pull.headSha = head;
  },
  end: 'success',
});
/**
 * Published, then someone else pushes a commit to the Work branch; the Factory incorporates it (reconciliation published on top of it),
 * and the base then advances with a conflicting change. The repair merges the base: every commit, the human one included, stays.
 */
async function overHumanCommit(t: { after(fn: () => Promise<void>): void }, repository: { repairUpdate?: RepairUpdate } = {}) {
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
      wipCorrection(updated),
      { kind: 'implement', head: reconciled },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: merged },
      { kind: 'publish', publish: publishRepair, end: 'success' },
    ],
    repository,
  );
  // Ancestry as GitHub compares it: the update and the reconciliation sit on the human commit; the repair merges the base into it.
  remote.graph = { [updated]: [human], [reconciled]: [updated], [merged]: [reconciled, advanced] };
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
  await h.settle(work => work.publication?.state === 'published' && work.publication.verified?.head === reconciled, 'incorporated and published');
  remote.main = advanced;
  observe(remote, reconciled, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'repair closed');
  return { h, remote, branch: branch! };
}
/** What both update methods prove over a human commit: merged, captured with the human tip as an ancestor, published with the lease, gated. */
async function assertHumanCommitKept(h: Awaited<ReturnType<typeof harness>>, remote: Remote, branch: string) {
  const work = await h.work();
  assert.deepEqual([work.corrections![0]!.outcome, work.corrections![0]!.head, work.questions.length], ['published', merged, 0]);
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.equal(repair.request.repair!.humanTip, human, 'the repair records the commit someone else pushed');
  const builder = h.activations().find(item => item.executionId === repair.executionId && item.prompt.includes('Factory repair (correction'))!;
  assert.ok(builder.prompt.includes(`git -C /workspace/checkout merge --no-ff ${advanced}`), builder.prompt);
  assert.ok(
    builder.prompt.includes(`${human}, a commit someone else pushed to this branch`) && builder.prompt.includes('NEVER rebase, amend, reset or squash'),
  );
  assert.doesNotMatch(builder.prompt, /rebase every commit/);
  assert.equal((builder.handoff as { preserve?: string }).preserve, human, 'every capture checks the human tip as an ancestor');
  assert.equal((builder.handoff as { baseCommit: string }).baseCommit, advanced);
  const publish = h
    .activations()
    .filter(item => item.executionId === repair.executionId && item.phaseId === 'builder-publication')
    .at(-1)!;
  assert.deepEqual(
    publish.pushPolicy,
    { branch, head: merged, expected: reconciled, remote: 'https://github.com/acme/project.git', visualEvidenceWork: (await h.work()).work_id },
    'published in its own boot, leased',
  );
  assert.ok(
    publish.prompt.includes(`--force-with-lease=refs/heads/${branch}:${reconciled} https://github.com/acme/project.git ${merged}:refs/heads/${branch}`),
  );
  const gate = executionsOf(work).find(item => item.executionId === repair.executionId)!.preservationGate!;
  assert.deepEqual([gate.attempts.at(-1)!.outcome, gate.attempts.at(-1)!.commit], ['accepted', merged], 'the gate confirms the published head');
  assert.equal(remote.refs![branch], merged);
  assert.ok(reachable(remote, human, remote.refs![branch]!), 'the human commit is an ancestor of the published tip');
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
}

test('a conflict repair over a human commit, by default, merges the base instead of rebasing: the human commit stays an ancestor of the head published with the lease', async t => {
  const { h, remote, branch } = await overHumanCommit(t);
  await assertHumanCommitKept(h, remote, branch);
  const repair = executionsOf(await h.work()).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.equal(repair.request.repair!.update, undefined, 'nothing configured: rebase by default, except over a human commit');
});

test('a repository configured to update repairs by merge merges the base over a human commit too, and publishes it with the lease', async t => {
  const { h, remote, branch } = await overHumanCommit(t, { repairUpdate: 'merge' });
  await assertHumanCommitKept(h, remote, branch);
  const repair = executionsOf(await h.work()).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  assert.equal(repair.request.repair!.update, 'merge');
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
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: { [repaired]: [first] } };
  // The Builder's captures declare the work uncommitted: the review of the repair is complete, and the content is what makes it unpublishable.
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired, committed: false, pushes: true },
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

test('a correction of a Work with its own PR that ends without anything publishable, its review incomplete and no confirmed conflict, leaves the Work blocked with the new review round as its next step', async t => {
  // Each new head of the Work sits on top of the one before it, so the Factory's checkpoint publishes it on the Work branch (ADR 0011).
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: { [repaired]: [first], [advanced]: [repaired] } };
  // The first Execution is reviewed cleanly; every reviewer of the repair (from the third reviewer activation on) ends WITHOUT a complete
  // opinion, declaring a limitation the Factory never retries by itself.
  let reviewers = 0;
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: repaired, pushes: true },
      { kind: 'implement', head: advanced, pushes: true },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
    ],
    {},
    { reviewerIncomplete: () => ++reviewers > 2 },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  // The developer asks for a change on the current head: the Factory opens ONE correction and the Builder runs it. The pull request is
  // mergeable, so no conflict is confirmed when the correction closes.
  observe(remote, first, { baseTip: advanced });
  const review = 501;
  const reviewsOf = () => ((remote.feedback ??= {})[4] ??= {}) as { reviews?: AssociationOptional<ReviewFact>[] };
  reviewsOf().reviews = [
    {
      reviewId: review,
      author: { login: 'operator-one', id: 7, type: 'User' },
      state: 'CHANGES_REQUESTED',
      commitId: first,
      submittedAt: new Date(Date.now() + review).toISOString(),
      body: 'Rename the `--dry` flag to `--dry-run` in docs/a.md.',
      url: `https://github.com/acme/project/pull/4#pullrequestreview-${review}`,
    },
  ];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const closed = work.corrections![0]!;
  assert.deepEqual([closed.outcome, work.checks?.latest.conflict], ['not-publishable', 'none'], 'nothing publishable, no confirmed conflict');
  const block = work.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(block, JSON.stringify(work.impediments));
  assert.match(block.nextStep, new RegExp(`Correction ${closed.correctionId} ended without anything publishable \\(.*REVIEW_INCOMPLETE`));
  for (const expected of [
    'The head the pull request shows is content the Factory never verified',
    'The review ended incomplete (REVIEW_INCOMPLETE):',
    'standards reviewer: REVIEWER_DECLARED_LIMITATION',
    'spec reviewer: REVIEWER_DECLARED_LIMITATION',
    `factory resume ${work.work_id} --new-review-round --request-id <id>`,
    `factory update-scope ${work.work_id}`,
  ])
    assert.ok(block.nextStep.includes(expected), `${expected} in: ${block.nextStep}`);
  assert.ok(!block.nextStep.includes('confirmed merge conflict'), block.nextStep);
  // The status shows the block and its next step, never the readiness reason of the evaluation made during the Execution.
  const listed = (await h.list()).works[0]!;
  assert.deepEqual([listed.phase.code, listed.phase.nextStep], ['blocked', block.nextStep]);
  // The Impediment is the signal of a Work with its own pull request: the Factory asks no Question about it, and later cycles keep the block.
  await h.cycles(3);
  const later = (await h.list()).works[0]!;
  assert.deepEqual([later.phase.code, later.phase.nextStep], ['blocked', block.nextStep]);
  const shown = await h.control.inspect({ kind: 'show', work_id: work.work_id });
  assert.equal('work' in shown ? shown.questions.length : -1, 0, 'no Question about a refused publication of a Work with its own pull request');
  // The operator's command answers it: ONE operational recovery reviews again, and the block goes at its admission.
  const receipt = await h.control.accept({
    request_id: 'incomplete-repair-round',
    operation: 'resume',
    work_id: work.work_id,
    new_review_round: true,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  const decided = await h.work();
  assert.equal(decided.execution!.reviewRetryLimit!.decision, 'new-review-round');
  assert.ok(decided.pendingRecovery, 'one operational recovery is requested');
  assert.ok(
    decided.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'),
    'the block stays until that recovery is admitted',
  );
  h.shift(60000);
  await h.settle(work => work.execution?.executionId !== decided.execution!.executionId, 'recovery admitted');
  const recovered = await h.work();
  assert.equal(recovered.execution!.interruption!.code, 'REVIEW_INCOMPLETE');
  assert.ok(!recovered.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'), JSON.stringify(recovered.impediments));
});

test('a repair whose start fell into a start-remedy begins charged as a recovery, still closes its Correction not-publishable and leaves the Work blocked with its next step', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  // The host leaves the base preparation of the repair Execution incomplete ONCE: the Factory retries that start through ONE operational
  // recovery (`start-remedy`), and the retry is the Execution that runs the repair.
  let refusal: { status: 'failure'; code: string; detail: string } | undefined;
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: repaired, closingFailure: 'HANDOFF_CAPTURE_FAILED' },
    ],
    {},
    {
      prepareRefusal: () => {
        const next = refusal;
        refusal = undefined;
        return next;
      },
    },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  await h.pause('pause', 1);
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction !== null, 'correction opened');
  refusal = { status: 'failure', code: 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE', detail: 'the base preparation was left incomplete' };
  await h.pause('unpause', 2);
  await h.settle(work => work.pendingRecovery !== null, 'the start-remedy recovery is requested');
  const refused = await h.work();
  assert.deepEqual(
    [refused.correction!.consumed, refused.queue.category, refused.queue.pending, refused.budget!.corrections.consumed],
    [false, 'repair', true, 0],
    'the refused attempt started nothing: the Correction waits, its reservation released',
  );
  assert.deepEqual(
    [refused.pendingRecovery!.kind, refused.pendingRecovery!.waitSeconds, refused.budget!.recoveries.consumed],
    [undefined, 5, 0],
    'the retry is an ordinary operational recovery behind its wait (the budget bounds it once it starts)',
  );
  // The retry (charged as an operational recovery, never as a second correction) runs the repair and ends without anything publishable.
  h.shift(120000);
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed');
  const work = await h.work();
  const closed = work.corrections![0]!;
  const repair = executionsOf(work).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED' && item.charge?.kind === 'recovery')!;
  assert.deepEqual(
    [repair.charge!.state, repair.charge!.counter, repair.charge!.correctionId],
    ['consumed', 'recoveries', closed.correctionId],
    'the repair began charged as a recovery',
  );
  assert.deepEqual(
    [closed.outcome, closed.charged, work.budget!.corrections.consumed, work.budget!.recoveries.consumed],
    ['not-publishable', true, 0, 1],
    'the Correction that started closes not-publishable, with no second charge of corrections',
  );
  const block = work.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(block, JSON.stringify(work.impediments));
  assert.match(block.nextStep, new RegExp(`Correction ${closed.correctionId} ended without anything publishable`));
  assert.deepEqual([work.queue.category, work.queue.pending, (await h.list()).queues.repair], ['normal', false, []], 'out of the repair queue');
});

test('a Work whose correction closed not publishable before the block existed receives the same block and the new review round on a repair pass, once, and the new review round is accepted', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  let reviewers = 0;
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: first },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      { kind: 'implement', head: repaired, pushes: true },
    ],
    {},
    { reviewerIncomplete: () => ++reviewers > 2 },
  );
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  observe(remote, first, { baseTip: advanced });
  // The developer asks for a change on the current head: the correction's review ends incomplete, so nothing is published.
  const review = 501;
  const reviewsOf = () => ((remote.feedback ??= {})[4] ??= {}) as { reviews?: AssociationOptional<ReviewFact>[] };
  reviewsOf().reviews = [
    {
      reviewId: review,
      author: { login: 'operator-one', id: 7, type: 'User' },
      state: 'CHANGES_REQUESTED',
      commitId: first,
      submittedAt: new Date(Date.now() + review).toISOString(),
      body: 'Rename the `--dry` flag to `--dry-run` in docs/a.md.',
      url: `https://github.com/acme/project/pull/4#pullrequestreview-${review}`,
    },
  ];
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed not publishable');
  const closed = await h.work();
  const block = closed.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(block, JSON.stringify(closed.impediments));
  assert.deepEqual([closed.publication?.state, closed.publication?.pullRequest?.number], ['not-publishable', 4]);
  assert.ok(block.nextStep.includes(`factory resume ${closed.work_id} --new-review-round`), block.nextStep);
  await restartWithoutNotPublishableBlock(h, closed.work_id);
  await h.settle(work => work.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'), 'block recovered on a repair pass');
  const recovered = await h.work();
  const same = recovered.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')!;
  assert.equal(same.nextStep, block.nextStep, 'the same next step as the closure');
  assert.deepEqual({ ...same, since: block.since }, block, 'the same Impediment as the closure');
  assert.equal(events(recovered, 'repair-block-recovered'), 1);
  await h.cycles(3);
  const later = await h.work();
  assert.equal(events(later, 'repair-block-recovered'), 1, 'the recovery is idempotent');
  assert.equal(later.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')!.nextStep, block.nextStep);
  const receipt = await h.control.accept({
    request_id: 'inherited-review-round',
    operation: 'resume',
    work_id: closed.work_id,
    new_review_round: true,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  const decided = await h.work();
  assert.equal(decided.execution!.reviewRetryLimit!.decision, 'new-review-round');
  assert.ok(decided.pendingRecovery, 'one operational recovery is requested');
});

test('a Work whose own pull request publication was refused before the block existed receives it on a repair pass, and an explicit repair is accepted, charged and published on the same pull request', async t => {
  const resolved = 'c'.repeat(40);
  let release!: () => void;
  const hold = new Promise<void>(resolve => {
    release = resolve;
  });
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, resolved, { baseTip: advanced });
  };
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: { [repaired]: [first] } };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired, committed: false, pushes: true },
    { kind: 'implement', head: resolved, hold },
    { kind: 'publish', publish: publishRepair, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => (work.corrections ?? []).length === 1, 'correction closed not publishable');
  const closed = await h.work();
  const block = closed.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE');
  assert.ok(block, JSON.stringify(closed.impediments));
  assert.ok(block.nextStep.includes(`factory repair ${closed.work_id} --reason <text>`), block.nextStep);
  assert.deepEqual([closed.publication?.state, closed.publication?.pullRequest?.number, closed.budget!.corrections.consumed], ['not-publishable', 4, 1]);
  await restartWithoutNotPublishableBlock(h, closed.work_id);
  await h.settle(work => work.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'), 'block recovered on a repair pass');
  const recovered = await h.work();
  assert.equal(recovered.impediments.find(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')!.nextStep, block.nextStep);
  const receipt = await h.control.accept({
    request_id: 'repair-refused-publication',
    operation: 'repair',
    work_id: closed.work_id,
    reason: 'Resolve the conflict with main and push the fixed head.',
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  await h.settle(
    work => work.execution?.request.resume?.reason === 'REPAIR_REQUESTED' && work.execution.state === 'started' && work.correction?.consumed === true,
    'repair running',
  );
  const running = await h.work();
  assert.ok(
    !running.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE'),
    `admission lifts the block: ${JSON.stringify(running.impediments)}`,
  );
  assert.deepEqual(
    [running.correction!.trigger, running.correction!.consumed, running.budget!.corrections.consumed],
    ['human-feedback', true, 2],
    'the new correction is charged to the corrections budget',
  );
  const feedbackId = running.correction!.reasons![0]!.subject!;
  assert.ok(feedbackId.startsWith('repair-'), feedbackId);
  assert.deepEqual(
    running.execution!.request.repair!.reasons.map(item => [item.code, item.subject]),
    [['EXPLICIT_REPAIR', feedbackId]],
  );
  assert.equal(running.execution!.request.resume!.previousExecutionId, closed.corrections![0]!.basisExecutionId);
  const builder = h.activations().find(item => item.executionId === running.execution!.executionId && item.prompt.includes('Factory repair'))!;
  assert.ok(builder.prompt.includes('Resolve the conflict with main and push the fixed head.'), builder.prompt);
  assert.ok(builder.prompt.includes(feedbackId), builder.prompt);
  release();
  await h.settle(work => work.publication?.state === 'published' && work.correction === null && (work.corrections ?? []).length === 2, 'repair published');
  const published = await h.work();
  assert.deepEqual(
    published.corrections!.map(item => [item.outcome, item.charged]),
    [
      ['not-publishable', true],
      ['published', true],
    ],
  );
  assert.deepEqual([published.budget!.corrections.consumed, published.impediments.some(item => item.code === 'PUBLICATION_NOT_PUBLISHABLE')], [2, false]);
  assert.deepEqual([remote.pulls[3]!.length, remote.pulls[3]![0]!.headSha, remote.refs![published.branch!]], [1, resolved, resolved]);
  assert.equal(published.publication!.pullRequest!.number, 4, 'the same own pull request');
});

test('a repair with no base update after one that took the branch onto a newer base is reviewed against the base the Work was last reviewed on, and so is its recovery', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const second = 'f'.repeat(40);
  const recovered = 'c'.repeat(40);
  const publishRepair = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, repaired, { mergeable: true, baseTip: advanced });
  };
  const publishRecovery = (target: Remote, activation: Activation) => {
    leasedPublish(target, activation);
    observe(target, recovered, { baseTip: advanced });
  };
  const h = await harness(t, remote, [
    { kind: 'implement', head: first },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: repaired },
    { kind: 'publish', publish: publishRepair, end: 'success' },
    { kind: 'implement', head: second, failure: 'WORKER_INTERRUPTED' },
    { kind: 'implement', head: recovered },
    { kind: 'publish', publish: publishRecovery, end: 'success' },
  ]);
  await h.settle(work => work.publication?.state === 'published', 'first publication');
  remote.main = advanced;
  observe(remote, first, { mergeable: false, baseTip: advanced });
  await h.settle(work => work.correction === null && (work.corrections ?? []).length === 1, 'the conflict repair closed');
  const conflict = await h.work();
  const repair1 = executionsOf(conflict).find(item => item.request.resume?.reason === 'REPAIR_REQUESTED')!;
  const build1 = h.activations().find(item => item.executionId === repair1.executionId && item.prompt.includes('Factory repair'))!;
  assert.equal((build1.handoff as { baseCommit: string }).baseCommit, advanced, 'the update repair goes onto the base tip it takes the branch');
  assert.equal(repair1.review!.rounds[0]!.versions.base, advanced, 'the round records the base it was captured against');
  // The developer asks for a change: a second Repair, with no base update, whose Builder is interrupted and whose Recovery continues it.
  observe(remote, repaired, { mergeable: true, baseTip: advanced });
  const review = 501;
  const reviewsOf = () => ((remote.feedback ??= {})[4] ??= {}) as { reviews?: AssociationOptional<ReviewFact>[] };
  reviewsOf().reviews = [
    {
      reviewId: review,
      author: { login: 'operator-one', id: 7, type: 'User' },
      state: 'CHANGES_REQUESTED',
      commitId: repaired,
      submittedAt: new Date(Date.now() + review).toISOString(),
      body: 'Rename the `--dry` flag to `--dry-run` in docs/a.md.',
      url: `https://github.com/acme/project/pull/4#pullrequestreview-${review}`,
    },
  ];
  await h.settle(work => work.pendingRecovery !== null && work.correction?.consumed === true, 'the human repair interrupted, recovery pending');
  const interrupted = await h.work();
  assert.deepEqual(
    interrupted.execution!.request.repair!.reasons.map(item => item.code),
    ['HUMAN_CHANGES_REQUESTED'],
  );
  const build2 = h.activations().find(item => item.executionId === interrupted.execution!.executionId && item.prompt.includes('Factory repair'))!;
  assert.equal(
    (build2.handoff as { baseCommit: string }).baseCommit,
    advanced,
    'the Repair with no base update is reviewed against the base the Work was last reviewed on, never the prepared one',
  );
  h.shift(60000);
  await h.settle(work => (work.corrections ?? []).length === 2, 'the human repair published by its recovery');
  const work = await h.work();
  const recovery = executionsOf(work).find(item => item.interruption?.reason === 'OPERATIONAL_RECOVERY')!;
  const build3 = h.activations().find(item => item.executionId === recovery.executionId && item.prompt.includes('Factory repair'))!;
  assert.equal((build3.handoff as { baseCommit: string }).baseCommit, advanced, 'the Recovery continuing it captures against the same base');
  assert.equal(recovery.review!.rounds[0]!.versions.base, advanced, 'the round of the recovery records the advanced base');
  assert.deepEqual(
    work.corrections!.map(item => item.outcome),
    ['published', 'published'],
  );
});

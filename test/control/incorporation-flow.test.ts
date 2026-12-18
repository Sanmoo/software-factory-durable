import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { Control, ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, reachable, remoteIssue, scope, type Remote } from './doubles.js';
import { untilHolds } from '../runner/budget.js';
import { card, jiraDoubles, jiraSource } from './jira-doubles.js';
import {
  app,
  executionDoubles,
  facts,
  humanPush,
  leasedPublish,
  ownPull,
  pushAs,
  updateScope,
  wipCorrection,
  instructedMarker,
  withMarker,
  type Activation,
  type Script,
} from './publication-doubles.js';

// Flow level: real Control + Pi Durable + temporary SQLite with the real review rounds, verification, publication and discovery. Doubled:
// GitHub (with Git lease semantics on the own branch), clock, the Lambda Sandbox, Workers (scripted Builder whose Host capture reports the
// ancestry check), credentials. A change someone else pushes to the Work branch is incorporated by the Factory, without a Question.
const factory = 'd'.repeat(40);
const updated = 'e'.repeat(40);
const reconciled = 'f'.repeat(40);
const human = '1'.repeat(40);
const skew = { ms: 0 };

async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  scripts: Script[],
  repository: typeof scope & { correctionLimit?: number } = scope,
  tracker: 'github' | 'jira' = 'github',
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-incorporation-'));
  const github = githubDoubles(remote);
  const jira = jiraDoubles({ cards: [card('81017', 'PAG-42')] });
  const execution = executionDoubles(remote, scripts);
  // Calendar of the persisted recovery waits: advanced by the test, never slept.
  execution.ports.calendar = { now: () => Date.now() + skew.ms };
  const time = manualClock();
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [repository],
      sources: [tracker === 'github' ? { tracker: 'github', repository: scope.repository, discover: true } : jiraSource()],
      ...(tracker === 'jira' ? { trackers: { jira: jira.tracker } } : {}),
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } = {
    control,
    stop,
    running: control.run(stop.signal),
    time,
  };
  await time.sleeping();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!current!.stop.signal.aborted) {
      current!.stop.abort();
      await current!.running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  // Bounded by the runner budget, never an iteration count.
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
  /** First publication, then a scope update produces a NEW verified basis whose publication is an UPDATE of the own branch. */
  async function publishedThenUpdated(beforeUpdate: (branch: string) => void) {
    await settle(async () => (await work())?.publication?.state === 'published', 'first publication');
    const { work_id, branch } = await work();
    beforeUpdate(branch!);
    await updateScope(current!.control, work_id);
    return { work_id, branch: branch! };
  }
  return { github, jira, execution, work, settle, cycles, activations, publishedThenUpdated, control: () => current!.control };
}
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
const lastDivergence = (work: WorkView) => work.publication!.divergences!.at(-1)!;
const ofPhase = (activations: Activation[], phaseId: string) => activations.filter(item => item.phaseId === phaseId);

test('a human push before the update is incorporated without a Question: the gate publishes over exactly the human tip, the reconciliation keeps it as an ancestor and nothing is superseded', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    // The update's boot clones the human tip; its gate correction publishes the update on top of it, as the Factory App.
    { kind: 'implement', head: updated },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ]);
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  const { branch } = await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(
    async () => (await h.work()).publication?.state === 'published' && (await h.work()).publication!.verified!.head === reconciled,
    'incorporated and published',
  );
  const work = await h.work();
  const divergence = lastDivergence(work);
  assert.deepEqual(
    [divergence.trigger, divergence.current, divergence.expected, divergence.local, divergence.questionId, divergence.state],
    ['update', human, { state: 'present', sha: factory }, updated, null, 'resolved'],
  );
  assert.ok(divergence.comparison.state === 'complete' && divergence.comparison.commits[0]!.author?.login === 'operator-one', 'authorship as GitHub links it');
  assert.deepEqual(work.questions ?? [], [], 'no Question');
  assert.equal((remote.comments?.[3] ?? []).length, 0, 'nothing written on the Ticket');
  const events = work.history.map(item => item.event);
  assert.ok(events.includes('publication-diverged') && events.includes('reconciliation-queued'), events.join(','));
  assert.ok(!events.includes('reconciliation-superseded') && !events.includes('question-recorded'), events.join(','));
  assert.equal(work.publication!.divergences!.length, 1, "the Factory's own pushes are never another change");
  // The update's gate correction publishes over exactly the human tip, which its result must contain.
  const [correction] = ofPhase(h.activations(), 'builder-preservation');
  assert.deepEqual(correction!.pushPolicy, {
    branch,
    head: updated,
    expected: human,
    remote: 'https://github.com/acme/project.git',
    wip: true,
    ancestor: human,
  });
  const reconciliation = executionsOf(work).find(item => item.request.resume?.reason === 'HUMAN_CHANGE_INCORPORATION')!;
  assert.deepEqual(reconciliation.request.reconciliation, {
    divergenceId: divergence.divergenceId,
    expected: { state: 'present', sha: factory },
    authorizedRemote: human,
    localHead: updated,
    strategy: 'rebase-unless-agents-documents-another',
  });
  assert.deepEqual(reconciliation.request.scopeUpdateIds, [], 'the reconciliation is not a scope update');
  const [reconcile] = ofPhase(h.activations(), 'builder-reconciliation');
  assert.deepEqual(
    reconcile!.handoff,
    { baseCommit: 'b'.repeat(40), branch, rounds: { first: 5, max: 4 }, preserve: human },
    'every capture checks the human tip as an ancestor',
  );
  assert.match(reconcile!.prompt, /Never push, force-push, open or edit a pull request/, 'publication is a separate activation');
  assert.ok(reconcile!.prompt.includes('\nFactory reconciliation instruction (new session, reason: HUMAN_CHANGE_INCORPORATION)'));
  assert.ok(reconcile!.prompt.includes(`rev-parse FETCH_HEAD prints exactly ${updated}`), 'origin holds the Factory work in progress on top of the human tip');
  assert.ok(reconcile!.prompt.includes(`git merge-base --is-ancestor ${human} HEAD`));
  assert.ok(!/Question|answer|authoriz/i.test(reconcile!.prompt), 'no Question, answer or authorization');
  const publish = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  assert.deepEqual(publish.pushPolicy, {
    branch,
    head: reconciled,
    expected: updated,
    remote: 'https://github.com/acme/project.git',
    visualEvidenceWork: (await h.work()).work_id,
  });
  assert.equal(remote.refs![branch], reconciled);
  assert.ok(reachable(remote, human, remote.refs![branch]!), 'the published tip has the human commit as an ancestor');
  assert.equal(work.publication!.reconciliation!.state, 'consumed');
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
  const before = h.activations().length;
  await h.cycles(3);
  assert.equal(h.activations().length, before, 'nothing repeated');
});

test('a reconciliation with a long list of human commits reaches the Builder whole, over 15.000 bytes, with no Question and no impediment', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ]);
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  // The human change carries a long series of commits: the instruction lists every one of them, none is dropped for its size.
  const long = Array.from({ length: 120 }, (_value, index) => ({
    sha: index.toString(16).padStart(40, '0'),
    author: { login: 'operator-one', id: 5 },
    authorName: 'Operator One',
    subject: `Human commit ${index}: ${'a long human subject '.repeat(5)}`,
  }));
  remote.comparisons = {
    [`${factory}...${human}`]: {
      state: 'complete',
      from: factory,
      to: human,
      status: 'ahead',
      aheadBy: 120,
      behindBy: 0,
      commits: long,
      files: [],
      truncated: false,
    },
  };
  await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(
    async () => (await h.work()).publication?.state === 'published' && (await h.work()).publication!.verified!.head === reconciled,
    'incorporated',
  );
  const [reconcile] = ofPhase(h.activations(), 'builder-reconciliation');
  assert.ok(new TextEncoder().encode(reconcile!.prompt).length > 15000, 'the instruction is over the removed budget');
  for (const index of [0, 60, 119]) assert.ok(reconcile!.prompt.includes(`Human commit ${index}: `), `commit ${index} is listed`);
  const work = await h.work();
  assert.deepEqual(
    work.impediments.map(item => item.code),
    [],
    'no impediment',
  );
  assert.deepEqual(work.questions ?? [], [], 'no Question');
});

test('the reconciliation takes precedence over a scope update accepted after the human change, which stays pending (never delivered to it)', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled },
  ]);
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  const { work_id } = await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(async () => (await h.work()).publication?.state === 'reconciling', 'reconciliation queued');
  const accepted = await h.control().accept({
    request_id: 'scope-2',
    operation: 'update-scope',
    work_id,
    reason: 'Also add a one-line changelog note for the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((accepted as { outcome?: string }).outcome, 'accepted');
  await h.settle(async () => h.activations().some(item => item.phaseId === 'builder-reconciliation'), 'reconciliation first');
  const work = await h.work();
  const reconciliation = executionsOf(work).find(item => item.request.resume?.reason === 'HUMAN_CHANGE_INCORPORATION')!;
  assert.deepEqual([reconciliation.request.scopeUpdateIds, reconciliation.request.resume!.scopeUpdateIds], [[], []]);
  assert.equal(work.scopeUpdates!.find(item => item.reason.startsWith('Also add a one-line'))!.state, 'pending');
});

const second = '2'.repeat(40);
const again = 'a'.repeat(40);
/**
 * A human push before the update, then a second one while the first reconciliation runs: its boot's gate correction publishes the first
 * reconciliation on top of the second human tip, and the second reconciliation publishes over the Factory work on top of it.
 */
function twoPushes(remote: Remote, branch: { name: string }): Script[] {
  remote.graph = { [updated]: [human], [reconciled]: [second], [again]: [reconciled] };
  return [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled, during: remote => humanPush(remote, branch.name, second) },
    wipCorrection(reconciled),
    { kind: 'implement', head: again },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ];
}
const publishedAt = (h: Awaited<ReturnType<typeof harness>>, head: string) => async () =>
  (await h.work()).publication?.state === 'published' && (await h.work()).publication!.verified!.head === head;

test('two human pushes in series: the second supersedes the first reconciliation without a block, each reconciliation is charged once and both human commits are ancestors of the published tip', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const branchName = { name: '' };
  const h = await harness(t, remote, twoPushes(remote, branchName));
  const { branch } = await h.publishedThenUpdated(branch => {
    branchName.name = branch;
    humanPush(remote, branch, human);
  });
  await h.settle(publishedAt(h, again), 'both incorporated and published');
  const work = await h.work();
  assert.deepEqual(
    work.publication!.divergences!.map(item => [item.current, item.state, item.questionId]),
    [
      [human, 'superseded', null],
      [second, 'resolved', null],
    ],
  );
  const [first, latest] = work.publication!.divergences!;
  const events = work.history.map(item => [item.event, 'detail' in item ? item.detail : null] as const);
  assert.deepEqual(
    events.filter(([event]) => event.startsWith('reconciliation-')),
    [
      ['reconciliation-queued', `${first!.divergenceId}:${human}`],
      ['reconciliation-superseded', `${human}->${second}`],
      ['reconciliation-queued', `${latest!.divergenceId}:${second}`],
    ],
    'the history shows each reconciliation and the substitution',
  );
  assert.ok(!events.some(([event]) => event === 'question-recorded'));
  assert.deepEqual(work.questions ?? [], []);
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
  const reconciliations = executionsOf(work).filter(item => item.request.resume?.reason === 'HUMAN_CHANGE_INCORPORATION');
  assert.deepEqual(
    reconciliations.map(item => [
      item.request.reconciliation!.divergenceId,
      item.request.reconciliation!.authorizedRemote,
      item.charge?.counter,
      item.charge?.state,
    ]),
    [
      [first!.divergenceId, human, 'corrections', 'consumed'],
      [latest!.divergenceId, second, 'corrections', 'consumed'],
    ],
    'each reconciliation spends the normal budget of the Work',
  );
  assert.deepEqual(work.budget!.corrections, { limit: 3, granted: 0, consumed: 2, reserved: null });
  const [, gate] = ofPhase(h.activations(), 'builder-preservation');
  assert.deepEqual(
    [(gate!.pushPolicy as { expected: string }).expected, (gate!.pushPolicy as { ancestor: string }).ancestor],
    [second, second],
    'the first reconciliation is published only on top of the second human tip',
  );
  const publish = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  assert.deepEqual(publish.pushPolicy, {
    branch,
    head: again,
    expected: reconciled,
    remote: 'https://github.com/acme/project.git',
    visualEvidenceWork: (await h.work()).work_id,
  });
  assert.equal(remote.refs![branch], again);
  for (const commit of [human, second]) assert.ok(reachable(remote, commit, again), `${commit} is an ancestor of the published tip`);
  assert.equal(work.publication!.reconciliation!.state, 'consumed');
});

test('reconciliations exhaust the correction budget: the Work stops on the existing budget block, and continue lets the pending reconciliation publish', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const branchName = { name: '' };
  const h = await harness(t, remote, twoPushes(remote, branchName), { ...scope, correctionLimit: 1 });
  await h.publishedThenUpdated(branch => {
    branchName.name = branch;
    humanPush(remote, branch, human);
  });
  await h.settle(async () => (await h.work()).impediments.some(item => item.code === 'QUESTION_PENDING'), 'budget question');
  let work = await h.work();
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['CORRECTION_LIMIT_REACHED', 'QUESTION_PENDING'],
  );
  assert.deepEqual(work.budget!.corrections, { limit: 1, granted: 0, consumed: 1, reserved: null });
  assert.equal(work.publication!.state, 'reconciling');
  assert.deepEqual([work.publication!.reconciliation!.authorizedRemote, work.publication!.reconciliation!.state], [second, 'queued']);
  assert.equal(ofPhase(h.activations(), 'builder-reconciliation').length, 1, 'the second reconciliation waits for the decision');
  const asked = (await h.control().inspect({ kind: 'question', question_id: work.impediments[1]!.questionId! })) as unknown as {
    question: { budget?: { counter: string } };
  };
  assert.deepEqual(asked.question.budget, { counter: 'corrections', decision: null });
  await h
    .control()
    .accept({ request_id: 'answer-continue', operation: 'answer', question_id: work.impediments[1]!.questionId!, text: 'continue', origin: 'local-cli' });
  await h.settle(publishedAt(h, again), 'published after continue');
  work = await h.work();
  assert.deepEqual(work.budget!.corrections, { limit: 1, granted: 1, consumed: 2, reserved: null });
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
  for (const commit of [human, second]) assert.ok(reachable(remote, commit, remote.refs![branchName.name]!));
});

test('a reconciliation interrupted by a provider failure has its commits published by the checkpoint and is recovered as the same reconciliation, publishing with a lease on that saved tip, which holds the human commit', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled, failure: 'WORKER_INTERRUPTED' },
    { kind: 'implement', head: reconciled },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
  ]);
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  const { branch } = await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(async () => Boolean((await h.work()).pendingRecovery), 'interrupted reconciliation awaits its operational recovery');
  let work = await h.work();
  assert.deepEqual(
    [work.publication!.state, work.publication!.reconciliation!.state, lastDivergence(work).state],
    ['reconciling', 'executing', 'incorporating'],
  );
  skew.ms = 60 * 60 * 1000; // past the persisted wait
  t.after(() => {
    skew.ms = 0;
  });
  await h.settle(publishedAt(h, reconciled), 'recovered and published');
  work = await h.work();
  const runs = ofPhase(h.activations(), 'builder-reconciliation');
  assert.equal(runs.length, 2, 'the interrupted reconciliation and its recovery');
  assert.deepEqual(
    runs.map(item => (item.handoff as { preserve?: string }).preserve),
    [human, human],
    'the recovery keeps the preservation check',
  );
  assert.ok(runs[1]!.prompt.startsWith('Factory reconciliation continues'), runs[1]!.prompt.slice(0, 200));
  assert.ok(runs[1]!.prompt.includes(`rev-parse FETCH_HEAD must print exactly ${reconciled}`) && runs[1]!.prompt.includes(`${human} must remain an ancestor`));
  const [interrupted, recovery] = executionsOf(work).filter(item => item.request.reconciliation);
  assert.deepEqual(recovery!.request.reconciliation, interrupted!.request.reconciliation, 'the same reconciliation');
  assert.deepEqual(
    [recovery!.interruption?.previousExecutionId, recovery!.request.resume, recovery!.request.scopeUpdateIds, recovery!.charge?.counter],
    [interrupted!.executionId, null, [], 'recoveries'],
  );
  const publish = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  // The interrupted reconciliation's commits were on the branch already (the checkpoint published them): the publication leases that tip, and
  // it holds the human commit.
  assert.deepEqual(
    publish.pushPolicy,
    { branch, head: reconciled, expected: reconciled, remote: 'https://github.com/acme/project.git', visualEvidenceWork: (await h.work()).work_id },
    'lease on exactly the tip holding the human commit',
  );
  assert.ok(reachable(remote, human, reconciled));
  assert.equal(remote.refs![branch], reconciled);
  assert.ok(reachable(remote, human, reconciled));
  assert.deepEqual([work.publication!.reconciliation!.state, lastDivergence(work).state, work.publication!.divergences!.length], ['consumed', 'resolved', 1]);
  assert.ok(!work.history.some(item => item.event === 'reconciliation-superseded'));
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
});

// A human commit the Factory's own head lost (NOT_AN_ANCESTOR) is fetched by its SHA and incorporated again, without a Question; one that
// cannot be fetched blocks the Work with a Notice on the pull request until the developer pushes it again.
/**
 * The update's publication loses a human commit: someone pushes `human` on top of the Factory's head while the publication runs, and the
 * Factory App's push replaces it with `updated`, which does not contain it.
 */
const losingPublish: Script = {
  kind: 'publish',
  publish: (remote, activation) => {
    const branch = (activation.pushPolicy as { branch: string }).branch;
    humanPush(remote, branch, human);
    pushAs(remote, branch, updated, app);
    const marker = instructedMarker(activation.prompt);
    for (const pull of remote.pulls[3] ?? []) if (pull.headRef === branch) Object.assign(pull, { headSha: updated, body: withMarker(pull.body, marker) });
  },
  end: 'success',
};
const eventsOf = (work: WorkView) => work.history.map(item => item.event);
const details = (work: WorkView, event: string) => work.history.filter(item => item.event === event).map(item => (item as { detail?: string }).detail);
/** The Builder's activations up to the reconciliation of the lost commit, one list per harness (each harness consumes its own). */
const losingScripts = (reconciliation: Script = { kind: 'implement', head: reconciled }): Script[] => [
  { kind: 'implement', head: factory },
  { kind: 'publish', publish: leasedPublish, end: 'success' },
  { kind: 'implement', head: updated },
  losingPublish,
  reconciliation,
  { kind: 'publish', publish: leasedPublish, end: 'success' },
];
const lostGraph = () => ({ [updated]: [factory], [reconciled]: [human, updated] });

test('a human commit the Factory lost is fetched by its SHA and incorporated again, without a Question, and is an ancestor of the published head', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: lostGraph() };
  const h = await harness(t, remote, losingScripts());
  const { branch } = await h.publishedThenUpdated(() => {});
  await h.settle(
    async () => (await h.work()).publication?.verified?.head === reconciled && (await h.work()).publication?.state === 'published',
    'incorporated again',
  );
  const work = await h.work();
  const divergence = lastDivergence(work);
  assert.deepEqual(
    [divergence.kind, divergence.current, divergence.local, divergence.questionId, divergence.state],
    ['lost', human, updated, null, 'resolved'],
  );
  assert.deepEqual(work.questions ?? [], [], 'no Question');
  const reconciliation = executionsOf(work).find(item => item.request.resume?.reason === 'HUMAN_CHANGE_INCORPORATION')!;
  assert.equal(reconciliation.request.reconciliation!.authorizedRemote, human, 'the lost commit is the one kept as an ancestor');
  const [reconcile] = ofPhase(h.activations(), 'builder-reconciliation');
  assert.equal((reconcile!.handoff as { preserve: string }).preserve, human, 'every capture checks the lost commit as an ancestor');
  assert.ok(reconcile!.prompt.includes(`rev-parse FETCH_HEAD prints exactly ${updated}`), "origin holds the Factory's own head");
  assert.ok(reconcile!.prompt.includes(`fetch origin ${human}`) && reconcile!.prompt.includes(`cat-file -e ${human}^{commit}`), 'fetched by its SHA');
  assert.ok(reconcile!.prompt.includes(`rebase ${human}`) && reconcile!.prompt.includes(`git merge-base --is-ancestor ${human} HEAD`));
  // Published over the Factory's own head that lost the commit, with the commit back as an ancestor.
  const publish = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  assert.deepEqual(publish.pushPolicy, {
    branch,
    head: reconciled,
    expected: updated,
    remote: 'https://github.com/acme/project.git',
    visualEvidenceWork: (await h.work()).work_id,
  });
  assert.equal(remote.refs![branch], reconciled);
  assert.ok(reachable(remote, human, remote.refs![branch]!), 'the published head has the lost commit as an ancestor');
  assert.ok(eventsOf(work).includes('reconciliation-queued'), eventsOf(work).join(','));
  assert.ok(!eventsOf(work).includes('question-recorded') && !eventsOf(work).includes('human-commit-unfetchable'), eventsOf(work).join(','));
  assert.deepEqual(details(work, 'human-commit-reincorporated'), [`${human}->${reconciled}`]);
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
  const before = h.activations().length;
  await h.cycles(3);
  assert.equal(h.activations().length, before, 'nothing repeated');
});

/** The Block of a lost commit: its reason, a developer Impediment naming the SHA, one Notice on the pull request and none on the Ticket. */
async function assertLostCommitBlock(h: Awaited<ReturnType<typeof harness>>, remote: Remote) {
  await h.settle(async () => (await h.work()).publication?.state === 'blocked', 'blocked');
  await h.settle(async () => (remote.comments?.[4] ?? []).length > 0, 'Notice on the pull request');
  const work = await h.work();
  assert.deepEqual(work.publication!.reasons, [`HUMAN_COMMIT_UNFETCHABLE:${human}`]);
  assert.deepEqual(
    work.impediments.map(item => [item.code, item.owner]),
    [['PUBLICATION_BLOCKED', 'developer']],
  );
  assert.ok(work.impediments[0]!.nextStep.includes(`lost the human commit ${human}`), work.impediments[0]!.nextStep);
  const [notice] = remote.comments![4]!;
  assert.match(notice!.body, /software-factory:notice:/);
  assert.ok(notice!.body.includes(`lost the commit \`${human}\``) && notice!.body.includes(`Push the commit \`${human}\``), notice!.body);
  assert.equal((remote.comments?.[3] ?? []).length, 0, 'nothing on the Ticket');
  assert.deepEqual(work.questions ?? [], [], 'no Question');
  assert.deepEqual(details(work, 'human-commit-unfetchable'), [human]);
  // Read again on each pass, the same block is told once and nothing is activated again.
  const before = h.activations().length;
  await h.cycles(3);
  assert.equal(remote.comments![4]!.length, 1);
  assert.equal((await h.work()).publication!.state, 'blocked');
  assert.equal(h.activations().length, before, 'nothing repeated');
  return work;
}

test('a lost human commit GitHub does not serve blocks the Work with a Notice on the pull request naming it; pushing it again unblocks by the ordinary incorporation', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: lostGraph(), unserved: [human] };
  const h = await harness(t, remote, losingScripts());
  const { branch } = await h.publishedThenUpdated(() => {});
  const blocked = await assertLostCommitBlock(h, remote);
  assert.ok(!executionsOf(blocked).some(item => item.request.reconciliation), 'nothing can incorporate it: no reconciliation');

  // The developer pushes the same commit again: an ordinary human change, incorporated by the Factory.
  remote.unserved = [];
  pushAs(remote, branch, human, { login: 'operator-one', id: 5 });
  for (const pull of remote.pulls[3] ?? []) if (pull.headRef === branch) pull.headSha = human;
  await h.settle(
    async () => (await h.work()).publication?.verified?.head === reconciled && (await h.work()).publication?.state === 'published',
    'incorporated',
  );
  const work = await h.work();
  const divergence = lastDivergence(work);
  assert.deepEqual([divergence.kind, divergence.current, divergence.state], ['change', human, 'resolved']);
  const publish = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  assert.deepEqual(publish.pushPolicy, {
    branch,
    head: reconciled,
    expected: human,
    remote: 'https://github.com/acme/project.git',
    visualEvidenceWork: (await h.work()).work_id,
  });
  assert.ok(reachable(remote, human, remote.refs![branch]!), 'the published head has the commit as an ancestor');
  assert.ok(!work.impediments.length, JSON.stringify(work.impediments));
  assert.equal(remote.comments![4]!.length, 1, 'the Notice is told once');
});

test('a lost human commit the Builder cannot bring back (its reconciliation fails) blocks the Work with the Notice on the pull request instead of reconciling again', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], graph: lostGraph() };
  const h = await harness(t, remote, losingScripts({ kind: 'implement', head: updated, preserves: false }));
  // The Builder could not fetch the commit: its head stays the Factory's own, which does not contain it.
  await h.publishedThenUpdated(() => {});
  const work = await assertLostCommitBlock(h, remote);
  assert.equal(executionsOf(work).filter(item => item.request.reconciliation).length, 1, 'one reconciliation, never repeated');
  assert.equal(work.publication!.reconciliation!.state, 'failed');
  assert.ok(eventsOf(work).includes('reconciliation-failed'), eventsOf(work).join(','));
});

/** The first publication of a Jira Work: its own branch and draft pull request, with the Card reference and found by branch only. */
const publishJira: Script = {
  kind: 'publish',
  publish: (remote, activation) => {
    const { workId, branch, head, marker } = facts(activation.prompt);
    const body = [marker, '## Summary', 'Adds the note.', 'Jira Card PAG-42: https://equipe.atlassian.net/browse/PAG-42'];
    (remote.refs ??= {})[branch] = head;
    remote.pulls[3] = [
      ...(remote.pulls[3] ?? []),
      ownPull(workId, branch, head, { association: ['known-branch'], body: [...body, '## Validation', 'Gate t1 passed.', '## Risk', 'Low.'].join('\n') }),
    ];
  },
  end: 'success',
};

test('the Notice of a Jira Work told on its own pull request goes through the GitHub adapter, never to the Card', async t => {
  const remote: Remote = { pulls: {}, issues: [], graph: lostGraph(), unserved: [human] };
  const [implement, , ...rest] = losingScripts();
  const h = await harness(t, remote, [implement!, publishJira, ...rest], scope, 'jira');
  await h.publishedThenUpdated(() => {});
  await h.settle(async () => (await h.work()).notices?.[0]?.publication.state === 'published', 'the Notice on the pull request is published');
  const work = await h.work();
  assert.equal(work.ticket.tracker, 'jira');
  const [notice] = work.notices!;
  assert.equal(notice!.onPullRequest, true);
  const [comment, ...more] = remote.comments?.[4] ?? [];
  assert.ok(comment && !more.length, 'one comment on the pull request');
  assert.equal(comment.body, `<!-- software-factory:notice:${notice!.noticeId} -->\n${notice!.body}`);
  assert.equal(notice!.publication.comment?.url, comment.url);
  assert.ok(!JSON.stringify(h.jira.comments['81017'] ?? []).includes(notice!.noticeId), 'nothing on the Card');
});

// The Workflow patch: with `workflows: false` the Builder never commits the workflow change; its capture reads the patch from the artifact
// area, the Factory publishes it in the pull request, keeps it a draft with the Block and tells the Notice there, and the developer's push of
// the patch, incorporated like any human change, ends the Block.
const workflowPatch = {
  bytes: 64,
  sha256: '9'.repeat(64),
  text: 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n+  merge_group:\n',
};
/** The Builder's publication with the lease, whose body copies every section the publication request gives, the Workflow patch's included. */
const publishWithPatchSection = (remote: Remote, activation: Activation) => {
  leasedPublish(remote, activation);
  const lines = activation.prompt.split('\n');
  const start = lines.findIndex(line => line.startsWith('Workflow patch ('));
  const { branch } = facts(activation.prompt);
  const pull = (remote.pulls[3] ?? []).find(item => item.headRef === branch)!;
  if (start < 0) return;
  const fence = lines[start + 1]!;
  const end = lines.findIndex((line, at) => at > start + 1 && line === fence);
  pull.body = `${pull.body}\n${lines.slice(start + 2, end).join('\n')}`;
};

test("a Workflow patch reaches the pull request in its own section, the Block and the Notice keep it a draft, and the developer's push of the patch ends the Block", async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const tree = 'a'.repeat(40);
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory, capture: { workflowPatch, workflowsTree: null } },
    { kind: 'publish', publish: publishWithPatchSection, end: 'success' },
    // The update's boot clones the developer's push, so the workflow directory exists at its head; the patch file is still in the artifact area.
    { kind: 'implement', head: updated, capture: { workflowPatch, workflowsTree: tree } },
    wipCorrection(updated),
    { kind: 'implement', head: reconciled, capture: { workflowPatch, workflowsTree: tree } },
    { kind: 'publish', publish: publishWithPatchSection, end: 'success' },
  ]);
  await h.settle(async () => (await h.work()).publication?.state === 'published', 'first publication');
  await h.settle(async () => (await h.work()).notices?.[0]?.publication.state === 'published', 'the Notice on the pull request');
  const blocked = await h.work();
  assert.deepEqual(
    blocked.impediments.map(item => [item.code, item.owner]),
    [['WORKFLOWS_PATCH_NOT_APPLIED', 'developer']],
  );
  assert.deepEqual([blocked.publication!.workflowPatch!.sha256, blocked.publication!.workflowPatch!.applied], [workflowPatch.sha256, null]);
  const pull = remote.pulls[3]!.find(item => item.headRef === blocked.publication!.branch)!;
  assert.ok(pull.draft, 'the pull request stays a draft');
  assert.ok(pull.body!.includes(`## Patch de workflow\n`) && pull.body!.includes(workflowPatch.text), pull.body!);
  assert.equal(blocked.publication!.description?.conformant, true);
  const [notice] = remote.comments![4]!;
  assert.match(notice!.body, /Workflow patch in the section "Patch de workflow"/);
  assert.match(notice!.body, /`workflows: write`/);
  assert.deepEqual(blocked.questions ?? [], [], 'a Notice, never a Question');

  // The developer applies the patch with a push of theirs to the Work branch, and the Factory incorporates it.
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  const { branch } = await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(
    async () => (await h.work()).publication?.state === 'published' && (await h.work()).publication!.verified!.head === reconciled,
    'incorporated and published',
  );
  const done = await h.work();
  assert.ok(!done.impediments.length, JSON.stringify(done.impediments));
  assert.ok(done.publication!.workflowPatch!.applied, 'the branch received a workflow change after the patch');
  assert.ok(reachable(remote, human, remote.refs![branch]!), "the published head keeps the developer's commit");
  const publication = ofPhase(h.activations(), 'builder-publication').at(-1)!;
  assert.ok(!publication.prompt.includes('Workflow patch ('), 'an applied patch is no longer asked for in the description');
  await h.cycles(2);
  assert.equal(remote.comments![4]!.length, 1, 'the Notice is told once');
});

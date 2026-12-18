import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { AdapterExecutionPorts, ExecutionView, ListView, UsageView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import {
  sessionRef,
  app,
  executionDoubles,
  humanPush,
  leasedPublish,
  publishOwn,
  pushWip,
  type Activation,
  type GuestWorkspace,
  type Script,
  usageDouble,
} from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// v2 ticket 07 (V2-05..V2-09), flow level: real Control + Pi Durable + temporary SQLite. Doubled: GitHub, clock, the Sandbox (no disk
// survives the boot) with the guest workspace the preservation program would report, Workers and credentials. The scenarios
// end at "gate accepted, boot stopped with confirmed cessation, Slot released, confirmed commit recorded": resuming in a new boot is ticket 08.
const main = 'b'.repeat(40),
  head = 'd'.repeat(40),
  wip = 'e'.repeat(40);
async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  scripts: (guest: GuestWorkspace) => Script[],
  options: { clock?: AdapterExecutionPorts['clock'] } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-preservation-gate-'));
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const execution = executionDoubles(remote, queue, options);
  queue.push(...scripts(execution.guest));
  const time = manualClock();
  let calendar = 0;
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...execution.ports, calendar: { now: () => Date.now() + calendar } },
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) =>
    untilHolds(
      label,
      async () => {
        if (predicate(await work())) return true;
        // The persisted recovery wait runs on the calendar: jumped, never slept.
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
        return false;
      },
      5,
    );
  const kinds = () => execution.calls.map(call => call.kind).filter(kind => ['prepare', 'start', 'activate', 'gate', 'stop', 'issue'].includes(kind));
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  return { execution, control, work, settle, kinds, activations, guest: execution.guest };
}
const ask = (questionId = '11111111-2222-4333-8444-000000000001'): Script => ({
  kind: 'ask',
  head: main,
  question: 'Which storage should the note use?',
  questionId,
});
/** The substitute's own push: its activation is the first one of its Execution, which names the branch in its package. */
const pushWipTo = (guest: GuestWorkspace, remote: Remote, activation: Activation, sha: string) => {
  const branch = /branch=(\S+)/.exec(activation.prompt)![1]!;
  Object.assign(guest, { head: sha, modified: 0, untracked: 0 });
  (remote.refs ??= {})[branch] = sha;
};
const released = (value: WorkView | undefined) => value?.execution?.end?.cessation === 'confirmed' && !value.execution.slot.held;

test('a Question on a sandbox without a persistent disk: the dirty workspace is refused, the refusal returns to the Builder, it publishes WIP without a PR, and only then the boot is stopped and the Slot released', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const h = await harness(t, remote, guest => [ask(), { kind: 'publish', publish: pushWip(guest, wip), end: 'success' }]);
  h.guest.untracked = 1;
  await h.settle('question ended', released);
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual([execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['question', 'confirmed', false]);
  // Refused, returned to the Builder in the same boot, checked again, and only after the acceptance the boot stops.
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'issue', 'activate', 'gate', 'activate', 'gate', 'stop']);
  // A Builder session is left to be asked: the Factory commits nothing of its own.
  assert.equal(
    h.execution.calls.some(call => call.kind === 'checkpoint'),
    false,
  );
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? null, item.correction?.status ?? null]),
    [
      ['refused', 'WORKSPACE_UNTRACKED', null, 'completed'],
      ['accepted', null, wip, null],
    ],
  );
  assert.equal(execution.preservationGate?.occasion, 'question');
  const [, correction] = h.activations() as [Activation, Activation];
  assert.deepEqual(
    [correction.phaseId, correction.executionId, correction.handoff, correction.editSourceMaxBytes],
    ['builder-preservation', execution.executionId, null, 8192],
  );
  assert.deepEqual(correction.pushPolicy, { branch: work.branch, head: main, expected: null, remote: 'https://github.com/acme/project.git', wip: true });
  assert.match(correction.prompt, /WORKSPACE_UNTRACKED: 1 untracked file\(s\) not ignored/);
  assert.ok(correction.prompt.includes(`git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/${work.branch}`));
  assert.match(correction.prompt, /No pull request is needed/);
  assert.match(correction.prompt, /does not authorize committing secrets/);
  assert.ok(correction.token, 'the correction runs with the grant of the Execution');
  // Final review, should-fix 6 (V2-07 "a recusa volta ao Builder"): the refusal goes to the SAME session that returned control, and the
  // session recorded with the end is that session as the correction left it.
  assert.deepEqual(correction.continuation, { session: sessionRef(1) });
  assert.deepEqual(execution.end?.session, sessionRef(2));
  // The confirmed commit is on the Work, for the resume in a new boot; no PR exists.
  assert.deepEqual(
    [work.preservation?.commit, work.preservation?.branch, work.preservation?.occasion, work.preservation?.executionId, work.preservation?.heads],
    [wip, work.branch, 'question', execution.executionId, [wip]],
  );
  assert.equal(remote.refs![work.branch!], wip);
  assert.deepEqual(remote.pulls, {});
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['QUESTION_PENDING'],
  );
  assert.deepEqual(
    work.history.filter(item => item.event.startsWith('preservation-')).map(item => item.event),
    ['preservation-refused', 'preservation-accepted'],
  );
});

test('with the continuation refused by the Host, the fresh session that answers a refusal of the preservation gate is a `preservationCorrection` activity in the usage and the cost of the Work', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  // Activations: 1 asks, 2 continues its session (refused by the Host), 3 publishes WIP in a fresh session.
  const h = await harness(t, remote, guest => [
    ask(),
    { kind: 'publish', publish: () => {}, end: 'success', refusesContinuation: true },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
  ]);
  h.execution.ports.workers.observeUsage = usageDouble({
    [sessionRef(1).ref]: { sessionId: sessionRef(1).sessionId, costs: { e1: 0.4 } },
    [sessionRef(3).ref]: { sessionId: sessionRef(3).sessionId, costs: { e1: 0.06 } },
  });
  h.guest.untracked = 1;
  await h.settle('question ended', released);
  const [, refused, fresh] = h.activations() as [Activation, Activation, Activation];
  assert.deepEqual([refused.continuation, fresh.continuation], [{ session: sessionRef(1) }, null]);
  const execution = (await h.work())!.execution!;
  const [refusal] = execution.preservationGate!.attempts;
  assert.deepEqual([refusal!.correction?.status, refusal!.correction?.fresh?.session?.ref], ['completed', sessionRef(3).ref]);
  // The end still records the session that returned control; the fresh session is an activity of its own.
  assert.equal(execution.end?.session?.ref, sessionRef(1).ref);
  const usage = ((await h.control.inspect({ kind: 'usage', work_id: (await h.work())!.work_id })) as UsageView).works[0]!;
  assert.deepEqual(
    usage.activities.map(item => [item.role, item.activation, item.invocationId, item.cost?.total]),
    [
      ['builder', 'working', execution.invocationId, 0.4],
      ['builder', 'preservationCorrection', refusal!.correction!.invocationId, 0.06],
    ],
  );
  assert.deepEqual([usage.total.cost?.total, usage.budget.cost?.measurement], [0.46, 'complete']);
});

test('a checkout off the Work branch is refused with the expected branch and the state found, returned to the Builder, and accepted once it is back', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const h = await harness(t, remote, guest => [
    ask(),
    {
      kind: 'publish',
      publish: (world, activation) => {
        delete guest.branch;
        pushWip(guest, wip)(world, activation);
      },
      end: 'success',
    },
  ]);
  h.guest.branch = 'factory/3-other';
  await h.settle('question ended', released);
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? null, item.correction?.status ?? null]),
    [
      ['refused', 'BRANCH_MISMATCH', null, 'completed'],
      ['accepted', null, wip, null],
    ],
  );
  const [, correction] = h.activations() as [Activation, Activation];
  assert.match(correction.prompt, new RegExp(`BRANCH_MISMATCH: the checkout is not on the Work branch '${work.branch}': found branch 'factory/3-other'`));
  assert.ok(correction.prompt.includes(`git -C /workspace/checkout checkout ${work.branch}`));
  assert.deepEqual(correction.pushPolicy, {
    branch: work.branch,
    head: main,
    expected: null,
    remote: 'https://github.com/acme/project.git',
    wip: true,
  });
  assert.equal(remote.refs![work.branch!], wip);
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['QUESTION_PENDING'],
  );
});

test('after the Execution completed (CI and readiness waits follow) the gate also precedes the stop: leftovers are refused until the Builder removes them', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const h = await harness(t, remote, guest => [
    { kind: 'implement', head },
    {
      kind: 'publish',
      publish: (world, activation) => {
        publishOwn()(world, activation);
        guest.modified = 1;
      },
      end: 'success',
    },
    {
      kind: 'publish',
      publish: () => {
        guest.modified = 0;
      },
      end: 'success',
    },
  ]);
  await h.settle('published', value => value?.publication?.state === 'published');
  const work = (await h.work())!;
  const [execution] = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])] as [ExecutionView];
  assert.deepEqual([execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['completed', 'confirmed', false]);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'issue', 'activate', 'activate', 'gate', 'activate', 'gate', 'stop']);
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'WORKSPACE_MODIFIED'],
      ['accepted', null],
    ],
  );
  assert.equal(execution.preservationGate?.occasion, 'ci-wait');
  assert.deepEqual([work.preservation?.commit, work.preservation?.occasion], [head, 'ci-wait']);
  assert.match(h.activations()[2]!.prompt, /Do not open, close or edit pull requests here/);
  assert.deepEqual(work.impediments, []);
});

test('three refusals in a row in the same return of control end the boot at once as a LOSS with the diagnostic of the last one; a substitute resumes through the queue on one operational recovery (Operator decision 7 of 2026-11-21)', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const noop: Script = { kind: 'publish', publish: () => {}, end: 'success' };
  const h = await harness(t, remote, guest => [
    ask(),
    {
      kind: 'publish',
      publish: () => {
        guest.untracked = 0;
        guest.stashes = 2;
      },
      end: 'success',
    },
    noop,
    // The substitute, after the answer: it publishes what it concludes.
    {
      kind: 'publish',
      publish: (world, activation) => {
        guest.stashes = 0;
        pushWipTo(guest, world, activation, wip);
      },
      end: 'success',
    },
  ]);
  h.guest.untracked = 1;
  await h.settle('loss recorded', value => value?.losses?.length === 1 && !value.execution?.slot.held);
  const lost = (await h.work())!;
  const execution = lost.execution!;
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'WORKSPACE_UNTRACKED'],
      ['refused', 'STASH_PRESENT'],
      ['refused', 'STASH_PRESENT'],
    ],
  );
  // Two corrections were requested; the third refusal ends the boot instead of asking again or waiting for the Operator.
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'issue', 'activate', 'gate', 'activate', 'gate', 'activate', 'gate', 'stop']);
  // The Builder was asked each time and its session never ended: the loss is recorded without a checkpoint of the Factory.
  assert.equal(
    h.execution.calls.some(call => call.kind === 'checkpoint'),
    false,
  );
  assert.deepEqual(
    [execution.end?.outcome, execution.end?.code, execution.held, execution.slot.held, execution.credentialLifecycle?.state],
    ['failure', 'PRESERVATION_GATE_REFUSED', null, false, 'withdrawn'],
  );
  const [loss] = lost.losses!;
  assert.deepEqual(
    [loss!.cause, loss!.executionId, loss!.boot, loss!.reason],
    [
      'preservation-gate-refused',
      execution.executionId,
      execution.dispatch.boot,
      'Ended by the Factory: the preservation gate refused 3 time(s) in a row before question (last: STASH_PRESENT: 2 stash entr(ies)).',
    ],
  );
  // The stop was asked as a loss. Nothing waits for the Operator about the gate: the only impediment is the Builder's own Question.
  assert.deepEqual(
    h.execution.calls.filter(call => call.kind === 'stop').map(call => call.detail),
    ['loss'],
  );
  assert.deepEqual(
    lost.impediments.map(item => item.code),
    ['QUESTION_PENDING'],
  );
  assert.equal(lost.preservation, undefined, 'the gate confirmed nothing');
  assert.equal(lost.pendingRecovery?.reason, 'interrupted:PRESERVATION_GATE_REFUSED');
  const receipt = await h.control.accept({
    request_id: 'answer-7',
    operation: 'answer',
    question_id: '11111111-2222-4333-8444-000000000001',
    text: 'Use docs/note.md',
    origin: 'local-cli',
  });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  await h.settle(
    'substitute ended',
    value => value?.execution?.executionId !== execution.executionId && value?.execution?.end?.outcome === 'completed' && !value.execution.slot.held,
  );
  const work = (await h.work())!;
  const substitute = work.execution!;
  assert.deepEqual(
    [substitute.interruption?.reason, substitute.interruption?.code, substitute.charge?.kind, substitute.charge?.state],
    ['OPERATIONAL_RECOVERY', 'PRESERVATION_GATE_REFUSED', 'recovery', 'consumed'],
  );
  const package_ = h.activations().find(item => item.executionId === substitute.executionId)!;
  assert.equal(package_.continuation, null);
  assert.ok(
    package_.prompt.includes(
      'was ended by the Factory because its work was not published (Ended by the Factory: the preservation gate refused 3 time(s) in a row before question',
    ),
    package_.prompt,
  );
  // The answer already given travels with the package: it is never asked again.
  assert.ok(package_.prompt.includes('Use docs/note.md'));
  assert.deepEqual(
    [substitute.preservationGate?.occasion, substitute.preservationGate?.attempts.map(item => item.outcome), work.preservation?.commit],
    ['substitute-end', ['accepted'], wip],
  );
});

test('an unreachable remote is refused under its own reason, returned to the Builder like any refusal, and after three in a row the boot ends as a loss while the Question stays pending', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const h = await harness(t, remote, () => [ask()]);
  h.guest.remoteDown = true;
  await h.settle('loss recorded', value => value?.losses?.length === 1 && !value.execution?.slot.held);
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => item.code),
    ['REMOTE_UNAVAILABLE', 'REMOTE_UNAVAILABLE', 'REMOTE_UNAVAILABLE'],
  );
  assert.equal(h.kinds().filter(kind => kind === 'activate').length, 3, 'the Builder is asked to retry the publication: a remote that answers again passes');
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.credentialLifecycle?.state], ['failure', 'PRESERVATION_GATE_REFUSED', 'withdrawn']);
  // The Question is recorded and still the only thing the Work waits for; the substitute starts after its answer.
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['QUESTION_PENDING'],
  );
  assert.equal(work.pendingRecovery?.reason, 'interrupted:PRESERVATION_GATE_REFUSED');
  assert.equal(h.kinds().filter(kind => kind === 'start').length, 1);
});

test('with workflows false, commits to send that change .github/workflows/ are refused as WORKFLOWS_CHANGE_NOT_PERMITTED, and three in a row are a loss with that cause', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const noop: Script = { kind: 'publish', publish: () => {}, end: 'success' };
  const h = await harness(t, remote, () => [ask(), noop, noop]);
  h.guest.workflowsChanged = 1;
  await h.settle('loss recorded', value => value?.losses?.length === 1 && !value.execution?.slot.held);
  const lost = (await h.work())!;
  const execution = lost.execution!;
  assert.deepEqual(
    execution.preservationGate?.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'WORKFLOWS_CHANGE_NOT_PERMITTED'],
      ['refused', 'WORKFLOWS_CHANGE_NOT_PERMITTED'],
      ['refused', 'WORKFLOWS_CHANGE_NOT_PERMITTED'],
    ],
  );
  // The repository of the scope does not let the Factory change workflows: every observation is asked with the Execution's base commit.
  const gates = h.execution.calls.filter(call => call.kind === 'gate').map(call => (call.detail as { workflowsBase?: string }).workflowsBase);
  assert.deepEqual(gates, [execution.request.baseCommit, execution.request.baseCommit, execution.request.baseCommit]);
  assert.match(correctionsOf(h)[0]!.prompt, /Never remove or rewrite a commit that is not yours/);
  assert.deepEqual([execution.end?.outcome, execution.end?.code], ['failure', 'PRESERVATION_GATE_REFUSED']);
  const [loss] = lost.losses!;
  assert.equal(loss!.cause, 'preservation-gate-refused');
  assert.match(loss!.reason!, /refused 3 time\(s\) in a row before question \(last: WORKFLOWS_CHANGE_NOT_PERMITTED: 1 path\(s\) under \.github\/workflows\//);
});

const correctionsOf = (h: { activations(): Activation[] }) => h.activations().filter(item => item.phaseId === 'builder-preservation');

const human = '1'.repeat(40),
  integrated = '2'.repeat(40),
  updated = '3'.repeat(40);
/**
 * A first publication of `head`, then a scope update whose Execution sees a human push to the Work branch while it runs (Control's
 * discovery detects it as a divergence before the boot ends) and leaves `updated` checked out; `correction` is the Builder's answer to the
 * gate's refusal.
 */
async function humanPushDuringUpdate(t: { after(fn: () => Promise<void>): void }, correction: (guest: GuestWorkspace) => Script) {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const work = { branch: '' };
  const h = await harness(t, remote, guest => [
    { kind: 'implement', head },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated, during: world => humanPush(world, work.branch, human) },
    correction(guest),
  ]);
  await h.settle('published', value => value?.publication?.state === 'published' && !value.execution?.slot.held);
  const { work_id, branch } = (await h.work())!;
  work.branch = branch!;
  const accepted = await h.control.accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id,
    reason: 'Also mention the rollback owner in the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((accepted as { outcome?: string }).outcome, 'accepted');
  return { ...h, remote };
}
const executionsOf = (work: WorkView) => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
const updateOf = (work: WorkView) => executionsOf(work).at(-1)!;
/** The Builder's correction under the remote's lease semantics: origin moves only while it is still at the expected tip. */
const leasedCorrection = (guest: GuestWorkspace, result: string, parents: string[]): Script => ({
  kind: 'publish',
  publish: (world, activation) => {
    const policy = activation.pushPolicy as { branch: string; expected: string };
    Object.assign(guest, { head: result });
    (world.graph ??= {})[result] = parents;
    if (world.refs![policy.branch] === policy.expected) world.refs![policy.branch] = result;
  },
  end: 'success',
});

test('a human push during the Execution is integrated by the gate correction, published over exactly the human tip, and stays an ancestor of the origin tip', async t => {
  const h = await humanPushDuringUpdate(t, guest => leasedCorrection(guest, integrated, [human]));
  await h.settle(
    'update ended',
    value =>
      executionsOf(value!).length > 1 && updateOf(value!).preservationGate?.attempts.some(item => item.outcome === 'accepted') && !value!.execution?.slot.held,
  );
  const work = (await h.work())!;
  assert.ok(
    work.publication?.divergences?.some(item => item.current === human),
    'the human push was detected as a divergence',
  );
  assert.deepEqual(
    updateOf(work).preservationGate?.attempts.map(item => [item.outcome, item.code, item.lease ?? null, item.commit ?? null]),
    [
      ['refused', 'HEAD_NOT_PUBLISHED', human, null],
      ['accepted', null, null, integrated],
    ],
  );
  const [correction] = correctionsOf(h);
  const remote = 'https://github.com/acme/project.git';
  assert.deepEqual(correction!.pushPolicy, { branch: work.branch, head: updated, expected: human, remote, wip: true, ancestor: human });
  assert.ok(
    correction!.prompt.includes(
      `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD && git -C /workspace/checkout push --force-with-lease=refs/heads/${work.branch}:${human} ${remote} HEAD:refs/heads/${work.branch}`,
    ),
  );
  assert.ok(correction!.prompt.includes(`git -C /workspace/checkout fetch ${remote} refs/heads/${work.branch}`));
  assert.match(correction!.prompt, new RegExp(`rebase your own commits onto ${human}`));
  // The human commit is still on the Work branch: the origin tip descends from it.
  assert.equal(h.remote.refs![work.branch!], integrated);
  assert.deepEqual(h.remote.graph![integrated], [human]);
  assert.equal(work.preservation?.commit, integrated);
});

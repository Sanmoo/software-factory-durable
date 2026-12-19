import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { CleanupPorts, ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import type { ChannelReport, CheckpointOutcome, LostSessionRead, LostSessionRequest } from '../../src/contracts/index.js';
import { executionClock } from './budget-doubles.js';
import { app, checkpointCommit, executionDoubles, humanPush, pushAs, type Activation, type GuestWorkspace, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';
import { unconfirmedBoot } from '../../src/control/durable/recovery.js';

// Final review of the v2 Lambda work, must-fix 1 (V2-10, V2-14, V2-17), flow level: real Control + Pi Durable + temporary SQLite.
// Doubled: GitHub, both clocks, a Sandbox that declares NO persistent disk, Workers and credentials. Every way CONTROL itself ends a boot
// (plain failure, budget end, Execution timeout, controller stop, reconciliation at controller start) is preceded by ONE non-correcting
// preservation check, or recorded as a loss; a loss feeds the ledger of boots and the next session gets the substitute package.
const main = 'b'.repeat(40),
  unpublished = 'c'.repeat(40),
  human = '1'.repeat(40);
/** The Work branch did not take the checkpoint (someone else moved it): what the Factory cannot save is what it loses. */
const refusedPush = { status: 'refused' as const, code: 'PUSH_REJECTED' as const, detail: 'the Work branch did not take the checkpoint' };
const packageHeader = 'Factory substitute-session package (recovery after a LOSS)';

/** Cleanup ports whose only use here is the details port's read of a lost Builder session: nothing of this Work is ever cleaned. */
const lostSessionCleanup = (read: (request: LostSessionRequest) => Promise<LostSessionRead>): CleanupPorts => ({
  remove: async () => ({ status: 'failure', code: 'NOT_IN_THIS_TEST', resources: [] }),
  preserve: async () => ({ status: 'absent' }),
  details: {
    list: async () => ({ completeness: 'incomplete', observedAt: 't', items: [], evidence: 0, unknown: [] }),
    reviewerSessionName: ({ executionId }) => executionId,
    builderSessionName: ({ executionId }) => executionId,
    preserveSession: async () => ({ status: 'failed', code: 'NOT_IN_THIS_TEST' }),
    remove: async () => ({ outcome: 'refused', code: 'NOT_IN_THIS_TEST' }),
    lostSessionContent: read,
  },
});

/** `markerAfterLossStop`: the commit a boot's terminate hook pushes to its marker ref once the sandbox stopped it as a loss (none before). */
async function harness(
  t: { after(fn: () => Promise<void>): void },
  options: {
    timeoutSeconds?: number;
    markerAfterLossStop?: string;
    /** The sandbox answers this report for a boot. */ channel?: (boot: string) => ChannelReport;
    /** The guest's checkpoint program refuses or cannot run, instead of publishing the workspace (the loss is what it cannot save). */
    checkpoint?: Exclude<CheckpointOutcome, { status: 'pushed' }>;
    /** The trusted details port reads the Builder session an Execution left on the host (none: no details port is composed). */
    lostSession?: (request: LostSessionRequest) => Promise<LostSessionRead>;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-boot-end-loss-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const mono = executionClock();
  const execution = executionDoubles(remote, queue, { clock: mono.clock });
  if (options.checkpoint) execution.guest.checkpointAnswer = options.checkpoint;
  /** What the sandbox answers to the next stops (default: cessation confirmed). */
  const stops: 'unconfirmed'[] = [];
  const lostBoots: string[] = [];
  const sandbox: typeof execution.sandbox = {
    ...execution.sandbox,
    ...(options.channel
      ? {
          channelReport: async (input: { boot: string }) => options.channel!(input.boot),
        }
      : {}),
    async stop(input) {
      const confirmed = await execution.sandbox.stop(input);
      if (input.reason === 'loss') lostBoots.push(input.boot);
      return stops.shift() === 'unconfirmed' ? { status: 'indeterminate', cessationConfirmed: false, code: 'CESSATION_NOT_CONFIRMED' } : confirmed;
    },
  };
  // The persisted recovery wait runs on the calendar: jumped, never slept.
  let calendar = 0;
  let current:
    { stop: AbortController; running: Promise<unknown>; control: Awaited<ReturnType<typeof openControl>>; time: ReturnType<typeof manualClock> } | undefined;
  const open = async () => {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: {
        ...execution.ports,
        sandboxes: [{ ...execution.ports.sandboxes[0]!, sandbox: sandbox }],
        calendar: { now: () => Date.now() + calendar },
        ...(options.lostSession ? { cleanup: lostSessionCleanup(options.lostSession) } : {}),
      },
      access: {
        tracker: github.tracker,
        repository: {
          ...github.repository,
          readLostMarkers: async selection => ({
            state: 'complete' as const,
            observedAt: '2026-11-21T10:00:01.000Z',
            markers: options.markerAfterLossStop
              ? lostBoots.map(boot => ({ ref: `refs/factory/lost/${selection.workId}/${boot}`, boot, sha: options.markerAfterLossStop! }))
              : [],
          }),
        },
        repositories: [{ ...scope, ...(options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {}) }],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { stop, running: control.run(stop.signal), control, time };
  };
  const halt = async () => {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      await current.running;
    }
  };
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    await halt();
    await rm(dir, { recursive: true, force: true });
  });
  await open();
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) =>
    untilHolds(
      label,
      async () => {
        if (predicate(await work())) return true;
        if (current!.time.isSleeping()) {
          calendar += 60000;
          current!.time.advance();
        }
        return false;
      },
      5,
    );
  const executions = (value: WorkView | undefined) => [...(value?.previousExecutions ?? []), ...(value?.execution ? [value.execution] : [])] as ExecutionView[];
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const stopReasons = () => execution.calls.filter(call => call.kind === 'stop').map(call => call.detail as string);
  const gates = () => execution.calls.filter(call => call.kind === 'gate').length;
  const checkpoints = () =>
    execution.calls.filter(call => call.kind === 'checkpoint').map(call => call.detail as Parameters<typeof execution.sandbox.checkpoint>[0]);
  return { remote, queue, mono, stops, open, halt, work, settle, executions, activations, stopReasons, gates, checkpoints, guest: execution.guest };
}
type Harness = Awaited<ReturnType<typeof harness>>;
/** The first Execution of the Work ended and its Slot was released. */
const firstEnded = (h: Harness) =>
  h.settle('first Execution settled', value => h.executions(value)[0]?.slot.held === false && Boolean(h.executions(value)[0]?.end));
const branchOf = (activation: Activation) => /branch=(\S+)/.exec(activation.prompt)![1]!;

test('a Builder failure that leaves a commit nobody published is a LOSS when the Work branch no longer takes it: a human tip the HEAD does not contain is never replaced, so one check, the boot ended as a loss, the ledger fed, and the substitute package', async t => {
  const h = await harness(t, { markerAfterLossStop: unpublished });
  // Someone else moved the Work branch while the Builder worked: the checkpoint has no lease on that tip and the branch refuses the push.
  h.queue.push(
    {
      kind: 'implement',
      head: unpublished,
      failure: 'WORKER_INTERRUPTED',
      during: (remote, activation) => humanPush(remote, branchOf(activation), human),
    },
    { kind: 'hang', head: unpublished },
  );
  await firstEnded(h);
  let work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([failed!.end?.outcome, failed!.end?.code], ['failure', 'WORKER_INTERRUPTED']);
  // ONE check, nobody is asked to correct anything (the Builder is what failed).
  assert.equal(h.gates(), 1);
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.correction ?? null]),
    [['refused', 'HEAD_NOT_PUBLISHED', null]],
  );
  assert.equal(failed!.preservationGate?.occasion, 'boot-end');
  const [loss] = work.losses!;
  // What origin holds is the human tip: the Factory published nothing over it, and the marker ref counts for nothing.
  assert.deepEqual(
    [loss!.executionId, loss!.boot, loss!.cause, loss!.confirmed.commit, loss!.marker.state, h.remote.refs![branchOf(h.activations()[0]!)]],
    [failed!.executionId, failed!.dispatch.boot, 'ended-unpublished', human, 'present', human],
  );
  assert.match(loss!.reason!, /the Factory's checkpoint of it was refused \(PUSH_REJECTED\): the Work branch did not take the checkpoint$/);
  // Control reads the marker refs on origin only after the stop as a loss, when the boot's terminate hook has pushed its HEAD there.
  assert.deepEqual(
    [loss!.marker.ref, loss!.marker.state === 'present' && loss!.marker.commit],
    [`refs/factory/lost/${work.work_id}/${failed!.dispatch.boot}`, unpublished],
  );
  assert.match(
    loss!.reason!,
    /^Ended by the Factory \(the Builder activation failed: WORKER_INTERRUPTED\) with work that was not on origin: HEAD_NOT_PUBLISHED: /,
  );
  // The sandbox is told why the boot ends, so its own record of the boot agrees with Control's.
  assert.deepEqual(h.stopReasons(), ['loss']);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end]),
    [[failed!.dispatch.boot, 'loss']],
  );
  // The loss consumes one operational recovery and the session that follows is the SUBSTITUTE (V2-18, V2-19), not the MVP recovery.
  await h.settle('substitute started', value => value?.execution?.executionId !== failed!.executionId && value?.execution?.state === 'started');
  work = (await h.work())!;
  assert.equal(work.budget!.recoveries.consumed, 1);
  const substitute = h.activations().at(-1)!;
  assert.ok(substitute.prompt.includes(packageHeader));
  assert.ok(substitute.prompt.includes('was ended by the Factory because its work was not published'));
  assert.ok(substitute.prompt.includes(`Loss marker ref: refs/factory/lost/${work.work_id}/${failed!.dispatch.boot} at ${unpublished}`));
  assert.ok(substitute.prompt.includes('Conduct of this session (fixed by the Factory):'));
});

test('V2-17: a Builder failure with a clean workspace whose HEAD is the Work branch tip on origin is NOT a loss: the commit is confirmed and the ordinary recovery follows', async t => {
  const h = await harness(t);
  h.queue.push(
    {
      kind: 'implement',
      head: unpublished,
      failure: 'WORKER_INTERRUPTED',
      during: (remote, activation) => pushAs(remote, branchOf(activation), unpublished, app),
    },
    { kind: 'hang', head: unpublished },
  );
  await firstEnded(h);
  let work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([failed!.end?.code, work.losses ?? []], ['WORKER_INTERRUPTED', []]);
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [item.outcome, item.commit]),
    [['accepted', unpublished]],
  );
  assert.deepEqual([work.preservation?.commit, work.preservation?.occasion], [unpublished, 'boot-end']);
  assert.deepEqual(h.stopReasons(), ['builder execution ended']);
  assert.deepEqual(
    work.bootLedger?.map(item => item.end),
    ['end'],
  );
  await h.settle('recovery started', value => value?.execution?.executionId !== failed!.executionId && value?.execution?.state === 'started');
  work = (await h.work())!;
  assert.equal(h.activations().at(-1)!.prompt.includes(packageHeader), false);
});

test("a Builder failure that leaves its commits unpublished has them published by the Factory's checkpoint: no loss, the boot ends as it should, and the recovery is told which commit no review round approved", async t => {
  const h = await harness(t);
  // The Builder commits its work and its worker is interrupted before it publishes anything.
  h.queue.push({ kind: 'implement', head: unpublished, failure: 'WORKER_INTERRUPTED' }, { kind: 'hang', head: unpublished });
  await firstEnded(h);
  let work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([failed!.end?.code, work.losses ?? []], ['WORKER_INTERRUPTED', []]);
  // The refusal of the gate stays recorded, the checkpoint is the act that resolves it, and the check after it accepts what it published.
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [
      item.outcome,
      item.code,
      item.checkpoint?.status ?? null,
      item.checkpoint?.automatic ?? null,
      item.checkpoint?.commits ?? null,
      item.commit ?? null,
    ]),
    [
      ['refused', 'HEAD_NOT_PUBLISHED', 'pushed', null, [unpublished], null],
      ['accepted', null, null, null, null, unpublished],
    ],
  );
  // Published with the grant of the Builder, without force because the Work branch does not exist yet, and with no commit of the Factory.
  const [call, ...others] = h.checkpoints();
  assert.deepEqual([others.length, call!.lease, call!.published, call!.credential.token === h.activations()[0]!.token], [0, null, null, true]);
  assert.deepEqual(
    [work.preservation?.commit, work.preservation?.checkpoint ?? null, work.preservation?.unreviewed, h.remote.refs![branchOf(h.activations()[0]!)]],
    [unpublished, null, [unpublished], unpublished],
  );
  // Nothing waits for the Operator and the boot ends as it should: no loss, and the ledger records an ordinary end.
  assert.deepEqual([h.stopReasons(), work.bootLedger?.map(item => item.end)], [['builder execution ended'], ['end']]);
  assert.deepEqual(work.impediments, []);
  // The recovery starts from the saved commit and is told which commit no review round approved.
  await recoveryStarted(h, failed!);
  work = (await h.work())!;
  const prompt = h.activations().at(-1)!.prompt;
  assert.match(prompt, /CHECKPOINT: the Factory published 1 commit of the Builder that NO review round approved/);
  assert.ok(prompt.includes(unpublished), prompt);
  assert.equal(prompt.includes(checkpointMarker), false, 'the Factory committed nothing of its own: this is no automatic checkpoint');
  assert.equal(prompt.includes(packageHeader), false);
  assert.equal(work.budget!.recoveries.consumed, 1);
});

test('a Builder budget end that leaves unpublished work is a loss too when the checkpoint cannot publish it, and the substitute returns on one operational recovery', async t => {
  const h = await harness(t, { checkpoint: refusedPush });
  h.queue.push({ kind: 'implement', head: unpublished, failure: 'WORKER_BUDGET_EXHAUSTED' }, { kind: 'hang', head: unpublished });
  await firstEnded(h);
  const work = (await h.work())!;
  const [ended] = h.executions(work);
  assert.deepEqual(
    [ended!.end?.code, work.losses?.map(item => item.cause), h.stopReasons(), work.bootLedger?.map(item => item.end)],
    ['WORKER_BUDGET_EXHAUSTED', ['ended-unpublished'], ['loss'], ['loss']],
  );
  await h.settle('substitute started', value => value?.execution?.executionId !== ended!.executionId && value?.execution?.state === 'started');
  assert.ok(h.activations().at(-1)!.prompt.includes(packageHeader));
});

test('V2-17: an Execution timeout on a boot with unpublished work records the loss before the boot is ended; the timeout still blocks as in the MVP', async t => {
  const h = await harness(t, { timeoutSeconds: 120, checkpoint: refusedPush });
  h.queue.push({ kind: 'hang', head: unpublished });
  await h.settle('started', value => value?.execution?.state === 'started' && h.mono.sleepers() > 0);
  h.mono.advance(120_000);
  await h.settle('timed out', value => value?.execution?.end?.outcome === 'timeout' && value.execution.slot.held === false);
  const work = (await h.work())!;
  assert.deepEqual(
    [h.gates(), work.losses?.map(item => [item.cause, item.boot]), h.stopReasons(), work.bootLedger?.map(item => item.end)],
    [1, [['ended-unpublished', work.execution!.dispatch.boot]], ['loss'], ['loss']],
  );
  assert.match(work.losses![0]!.reason!, /^Ended by the Factory \(the Execution reached its timeout\) /);
  assert.ok(work.impediments.some(item => item.code === 'EXECUTION_TIMEOUT'));
});

test('a graceful stop of the controller checks each running boot first: unpublished work it cannot publish is a recorded loss, and the session after the restart is the substitute', async t => {
  const h = await harness(t, { checkpoint: refusedPush });
  h.queue.push({ kind: 'hang', head: unpublished }, { kind: 'hang', head: unpublished });
  await h.settle('started', value => value?.execution?.state === 'started');
  const stopped = (await h.work())!.execution!;
  await h.halt();
  assert.deepEqual([h.gates(), h.stopReasons()], [1, ['loss']]);
  await h.open();
  let work = (await h.work())!;
  const before = h.executions(work).find(item => item.executionId === stopped.executionId)!;
  assert.deepEqual([before.end?.outcome, before.end?.code], ['stopped', 'ADMINISTRATIVE_STOP']);
  assert.deepEqual(
    work.losses?.map(item => [item.executionId, item.boot, item.cause]),
    [[stopped.executionId, stopped.dispatch.boot, 'ended-unpublished']],
  );
  assert.match(work.losses![0]!.reason!, /^Ended by the Factory \(the controller was stopped\) /);
  assert.deepEqual(
    work.bootLedger?.map(item => item.end),
    ['loss'],
  );
  await h.settle('substitute started', value => value?.execution?.executionId !== stopped.executionId && value?.execution?.state === 'started');
  work = (await h.work())!;
  assert.ok(h.activations().at(-1)!.prompt.includes(packageHeader));
  // The clean stop of the controller is the Operator's act: no operational recovery is charged for it (MVP §11.4).
  assert.equal(work.budget?.recoveries.consumed ?? 0, 0);
});

test("V2-17: an Execution whose stop could not be settled is reconciled at the next controller start: the loss its live check found is recorded then, from Control's own reads, without inspecting the guest again", async t => {
  const h = await harness(t, { checkpoint: refusedPush });
  h.queue.push({ kind: 'hang', head: unpublished }, { kind: 'hang', head: unpublished });
  await h.settle('started', value => value?.execution?.state === 'started');
  const left = (await h.work())!.execution!;
  // The stop of the first controller does not confirm the cessation: the Execution stays held for the next controller start.
  h.stops.push('unconfirmed');
  await h.halt();
  const gatesBefore = h.gates();
  await h.open();
  await h.settle('reconciled', value => h.executions(value).find(item => item.executionId === left.executionId)?.slot.held === false);
  let work = (await h.work())!;
  assert.equal(h.gates(), gatesBefore, 'the reconciliation inspects nothing in the guest');
  assert.deepEqual(
    work.losses?.map(item => [item.executionId, item.boot, item.cause, item.confirmed.commit, item.marker.state]),
    [[left.executionId, left.dispatch.boot, 'ended-unpublished', null, 'absent']],
  );
  assert.deepEqual(h.stopReasons().at(-1), 'loss');
  // The cause is the refusal of the check before the stop that settled live (HEAD_NOT_PUBLISHED), not the Execution's end code.
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[left.dispatch.boot, 'loss', 'HEAD_NOT_PUBLISHED']],
  );
  await h.settle('substitute started', value => value?.execution?.executionId !== left.executionId && value?.execution?.state === 'started');
  work = (await h.work())!;
  assert.ok(h.activations().at(-1)!.prompt.includes(packageHeader));
  assert.ok(
    h.activations().at(-1)!.prompt.includes('was ended by the Factory because its work was not published (Ended by the Factory (the controller was stopped)'),
  );
});

test('a loss whose live end was recorded before its stop did not confirm cessation enters the boot ledger with the check refusal when the next controller start reconciles it', async t => {
  const h = await harness(t, { checkpoint: refusedPush });
  // The boot's stop does not confirm cessation: the end is recorded, so the live path records the loss but skips the ledger.
  h.stops.push('unconfirmed');
  h.queue.push({ kind: 'implement', head: unpublished, failure: 'WORKER_INTERRUPTED' }, { kind: 'hang', head: unpublished });
  await h.settle(
    'failed boot with unconfirmed cessation',
    value => value?.execution?.end?.code === 'WORKER_INTERRUPTED' && value.execution.end.cessation === 'unconfirmed',
  );
  let work = (await h.work())!;
  const failed = work.execution!;
  assert.deepEqual(
    work.losses?.map(item => [item.executionId, item.boot, item.cause]),
    [[failed.executionId, failed.dispatch.boot, 'ended-unpublished']],
  );
  assert.deepEqual(work.bootLedger ?? [], []);
  await h.halt();
  await h.open();
  await h.settle('reconciled and released', value => h.executions(value).find(item => item.executionId === failed.executionId)?.slot.held === false);
  work = (await h.work())!;
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed.dispatch.boot, 'loss', 'HEAD_NOT_PUBLISHED']],
  );
  assert.ok(
    work.history.some(item => item.event === 'boot-ended' && item.detail?.includes('HEAD_NOT_PUBLISHED')),
    JSON.stringify(work.history.filter(item => item.event === 'boot-ended')),
  );
  assert.equal(work.losses?.length, 1, 'the loss the live path recorded is kept, never duplicated');
});

test('a boot whose channel could not be recovered and whose stop did not confirm cessation enters the ledger with SANDBOX_CHANNEL_UNRECOVERABLE when reconciled', async t => {
  const h = await harness(t, { channel: channelLostOnTheFirstBoot() });
  h.stops.push('unconfirmed');
  h.queue.push(
    { kind: 'implement', head: main, failure: 'WORKER_CHANNEL_CLOSED', during: () => void Object.assign(h.guest, { head: null }) },
    { kind: 'hang', head: main },
  );
  await h.settle(
    'failed boot with unconfirmed cessation',
    value => value?.execution?.end?.code === 'SANDBOX_CHANNEL_UNRECOVERABLE' && value.execution.end.cessation === 'unconfirmed',
  );
  let work = (await h.work())!;
  const failed = work.execution!;
  // The live path recorded the channel loss with the check refusal in its reason, but the incomplete stop kept the boot out of the ledger.
  assert.deepEqual(work.bootLedger ?? [], []);
  const liveReason = work.losses?.[0]?.reason ?? '';
  assert.ok(liveReason.includes('GATE_OBSERVATION_UNAVAILABLE') && liveReason.includes('PRESERVATION_OBSERVATION_FAILED'), liveReason);
  await h.halt();
  await h.open();
  await h.settle('reconciled and released', value => h.executions(value).find(item => item.executionId === failed.executionId)?.slot.held === false);
  work = (await h.work())!;
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed.dispatch.boot, 'loss', 'SANDBOX_CHANNEL_UNRECOVERABLE']],
  );
  assert.equal(work.losses?.length, 1, 'the channel loss recorded live is kept, never duplicated');
});

test('the reconciliation owes a ledger entry only to a boot the ledger lacks, never rewriting one already recorded', () => {
  const execution = {
    executionId: 'e1',
    dispatch: { phase: 'started', boot: 'boot-1', environment: 'env-1' },
    start: { receiptId: 'r' },
    preservationGate: { occasion: 'boot-end', attempts: [{ at: 't', outcome: 'refused', code: 'GATE_OBSERVATION_UNAVAILABLE' }] },
    bootEndCheck: {
      at: 't',
      boot: 'boot-1',
      outcome: 'unpublished',
      reason: 'the live check refused',
      cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
    },
  } as unknown as ExecutionView;
  const work = (losses: unknown[], bootLedger?: unknown[]) =>
    ({ preservation: null, losses, ...(bootLedger ? { bootLedger } : {}) }) as unknown as Parameters<typeof unconfirmedBoot>[1];
  const loss = { executionId: 'e1', boot: 'boot-1' };
  const entry = { boot: 'boot-1', executionId: 'e1', begin: 'start', end: 'loss', startTip: { state: 'absent' }, endTip: { state: 'absent' }, at: 't' };
  // A gate-loss boot already recorded with its ledger entry: the reconciliation leaves its refusal cause alone.
  assert.equal(unconfirmedBoot(true, work([loss], [entry]), execution), null);
  // The live path recorded the loss but its stop did not confirm the cessation: only the ledger entry is missing.
  assert.deepEqual(unconfirmedBoot(true, work([loss]), execution), {
    boot: 'boot-1',
    environment: 'env-1',
    checked: 'the live check refused',
    cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
    lossRecorded: true,
  });
  // No loss and an unavailable check: the reconciliation records both the loss and its ledger entry.
  assert.deepEqual(unconfirmedBoot(true, work([]), execution), {
    boot: 'boot-1',
    environment: 'env-1',
    checked: 'the live check refused',
    cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)',
    lossRecorded: false,
  });
  // No loss and a published check: nothing the reconciliation owes.
  assert.equal(
    unconfirmedBoot(true, work([]), { ...execution, bootEndCheck: { at: 't', boot: 'boot-1', outcome: 'published', reason: null } } as ExecutionView),
    null,
  );
});

/** The Builder fails at once with `code`, leaving what the guest of the test holds as the workspace and nothing committed on top of the base. */
const failsLeaving = (h: Harness, workspace: Partial<GuestWorkspace>, code = 'WORKER_INTERRUPTED'): Script => ({
  kind: 'implement',
  head: main,
  failure: code,
  during: () => void Object.assign(h.guest, workspace),
});
const recoveryStarted = (h: Harness, previous: ExecutionView) =>
  h.settle('recovery started', value => value?.execution?.executionId !== previous.executionId && value?.execution?.state === 'started');
const checkpointMarker = 'CHECKPOINT: the starting commit is an AUTOMATIC checkpoint';

test('a Builder interrupted with its environment alive and files left uncommitted has them saved by a checkpoint of the Factory on the Work branch, with no loss, and the recovery starts from it', async t => {
  const h = await harness(t);
  h.queue.push(failsLeaving(h, { modified: 6, untracked: 2, stashes: 1 }), { kind: 'hang', head: checkpointCommit });
  await firstEnded(h);
  let work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([failed!.end?.code, work.losses ?? []], ['WORKER_INTERRUPTED', []]);
  // The gate refused the dirty workspace once; the Factory published it; the next check accepted exactly that commit.
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.checkpoint?.status ?? null, item.commit ?? null]),
    [
      ['refused', 'WORKSPACE_MODIFIED', 'pushed', null],
      ['accepted', null, null, checkpointCommit],
    ],
  );
  assert.deepEqual([work.preservation?.commit, work.preservation?.checkpoint, work.preservation?.occasion], [checkpointCommit, true, 'boot-end']);
  assert.equal(h.remote.refs![branchOf(h.activations()[0]!)], checkpointCommit);
  // One checkpoint, published with the grant the Builder held, without force: the commit the guest started from is the one origin has.
  const [call, ...others] = h.checkpoints();
  assert.deepEqual([others.length, call!.lease, call!.credential.token === h.activations()[0]!.token, call!.repository], [0, null, true, 'acme/project']);
  assert.equal(call!.published, null, 'the Work branch is not on origin yet: the guest scans what it knows on no remote');
  assert.deepEqual([h.stopReasons(), work.bootLedger?.map(item => item.end)], [['builder execution ended'], ['end']]);
  assert.ok(work.history.some(item => item.event === 'preservation-checkpoint'));
  // The recovery is an ordinary one, not a substitute session, and it is told what its starting commit is.
  await recoveryStarted(h, failed!);
  work = (await h.work())!;
  const prompt = h.activations().at(-1)!.prompt;
  assert.ok(prompt.includes(checkpointMarker) && prompt.includes('possibly incomplete'));
  assert.equal(prompt.includes(packageHeader), false);
  assert.equal(work.budget!.recoveries.consumed, 1);
});

test('a tool channel that closed under the Builder, with its environment still reachable, is saved by a checkpoint like an interrupted worker', async t => {
  const h = await harness(t);
  h.queue.push(failsLeaving(h, { modified: 2 }, 'WORKER_CHANNEL_CLOSED'), { kind: 'hang', head: checkpointCommit });
  await firstEnded(h);
  const work = (await h.work())!;
  assert.deepEqual(
    [h.executions(work)[0]!.end?.code, work.losses ?? [], work.preservation?.commit, work.preservation?.checkpoint, h.checkpoints().length],
    ['WORKER_CHANNEL_CLOSED', [], checkpointCommit, true, 1],
  );
});

test('a refusal of the checkpoint ends the boot as a loss that records why, and nothing reaches the Work branch', async t => {
  for (const answer of [
    { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: config.txt' },
    { status: 'refused', code: 'STASH_CONFLICT', detail: 'stash entry 0 does not apply on top of the checkpoint' },
    { status: 'refused', code: 'PUSH_REJECTED', detail: 'the Work branch did not take the checkpoint' },
    { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_FAILED' },
  ] as const) {
    const h = await harness(t, { markerAfterLossStop: unpublished });
    h.guest.checkpointAnswer = answer;
    h.queue.push(failsLeaving(h, { modified: 6 }), { kind: 'hang', head: main });
    await firstEnded(h);
    const work = (await h.work())!;
    const [failed] = h.executions(work);
    assert.deepEqual(
      failed!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.checkpoint?.status]),
      [['refused', 'WORKSPACE_MODIFIED', answer.status]],
    );
    const cause = answer.status === 'refused' ? `refused \\(${answer.code}\\): ${answer.detail.replace(/[()]/g, '\\$&')}` : `not made \\(${answer.code}\\)`;
    assert.match(
      work.losses![0]!.reason!,
      new RegExp(
        `^Ended by the Factory \\(the Builder activation failed: WORKER_INTERRUPTED\\) with work that was not on origin: WORKSPACE_MODIFIED: .*; the Factory's checkpoint of it was ${cause}$`,
      ),
    );
    assert.deepEqual([h.stopReasons(), work.preservation ?? null, h.remote.refs![branchOf(h.activations()[0]!)] ?? null], [['loss'], null, null]);
    assert.ok(!JSON.stringify(work).includes(h.activations()[0]!.token), 'the grant is never recorded');
  }
});

test('a checkpoint that had to leave a stash entry out stays published and accepted, and what it left out is a loss that the next session is told of', async t => {
  const h = await harness(t);
  const left = 'stash entry 0 does not apply on top of the checkpoint and was left out of it';
  h.guest.checkpointUnkept = left;
  h.queue.push(failsLeaving(h, { modified: 4, stashes: 1 }), { kind: 'hang', head: checkpointCommit });
  await firstEnded(h);
  const work = (await h.work())!;
  const [failed] = h.executions(work);
  // The files are the checkpoint on the Work branch, and the gate accepted exactly that commit.
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [
      item.outcome,
      item.code,
      item.checkpoint?.status ?? null,
      item.checkpoint?.detail ?? null,
      item.commit ?? null,
    ]),
    [
      ['refused', 'WORKSPACE_MODIFIED', 'pushed', left, null],
      ['accepted', null, null, null, checkpointCommit],
    ],
  );
  assert.deepEqual(
    [work.preservation?.commit, work.preservation?.checkpoint, h.remote.refs![branchOf(h.activations()[0]!)]],
    [checkpointCommit, true, checkpointCommit],
  );
  // What it left out is lost, with why: one loss, on top of the checkpoint.
  const [loss] = work.losses!;
  assert.deepEqual([work.losses!.length, loss!.cause, loss!.confirmed.commit, h.stopReasons()], [1, 'ended-unpublished', checkpointCommit, ['loss']]);
  assert.equal(
    loss!.reason,
    `Ended by the Factory (the Builder activation failed: WORKER_INTERRUPTED) with work that was not on origin: STASH_PRESENT: ${left}`,
  );
  // The next session is the substitute of that loss, and it starts from the checkpoint it is told is automatic.
  await recoveryStarted(h, failed!);
  const prompt = h.activations().at(-1)!.prompt;
  assert.ok(prompt.includes(packageHeader) && prompt.includes(left) && prompt.includes(checkpointMarker), prompt);
});

/** The first boot loses its tool channel for good with a command in flight; the boots that follow report nothing. */
const channelLostOnTheFirstBoot = () => {
  const boots: string[] = [];
  return (boot: string): ChannelReport => {
    if (!boots.includes(boot)) boots.push(boot);
    return boot === boots[0]
      ? {
          indeterminateEffects: [
            {
              at: '2026-11-21T10:00:00.000Z',
              executionId: 'reported-by-the-sandbox',
              invocationId: 'invocation-1',
              role: 'builder',
              tool: 'bash',
              callId: 'call-9',
              description: 'mvn deploy',
              outcome: 'channel-unrecoverable',
            },
          ],
          unrecoverable: { at: '2026-11-21T10:01:00.000Z', attempts: 5 },
        }
      : { indeterminateEffects: [], unrecoverable: null };
  };
};
const channelLossBase =
  'SANDBOX_CHANNEL_UNRECOVERABLE: the tool channel could not be re-established in 5 attempts with the environment alive; Control ended the boot';

test('a tool channel that could not be re-established, with the environment still within reach of the Factory, has the workspace saved by a checkpoint, and the one loss of that channel says so', async t => {
  const h = await harness(t, { channel: channelLostOnTheFirstBoot() });
  h.queue.push(failsLeaving(h, { modified: 2, untracked: 1 }, 'WORKER_CHANNEL_CLOSED'), { kind: 'hang', head: checkpointCommit });
  await firstEnded(h);
  const work = (await h.work())!;
  const [failed] = h.executions(work);
  const [loss] = work.losses!;
  assert.deepEqual([failed!.end?.code, work.losses!.length, h.checkpoints().length, h.stopReasons()], ['SANDBOX_CHANNEL_UNRECOVERABLE', 1, 1, ['loss']]);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed!.dispatch.boot, 'loss', 'SANDBOX_CHANNEL_UNRECOVERABLE']],
  );
  // The workspace is the checkpoint on the Work branch and the gate accepted exactly that commit.
  assert.deepEqual(
    failed!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.checkpoint?.status ?? null, item.commit ?? null]),
    [
      ['refused', 'WORKSPACE_MODIFIED', 'pushed', null],
      ['accepted', null, null, checkpointCommit],
    ],
  );
  assert.deepEqual(
    [work.preservation?.commit, work.preservation?.checkpoint, h.remote.refs![branchOf(h.activations()[0]!)]],
    [checkpointCommit, true, checkpointCommit],
  );
  // What is left of the loss is what the Factory cannot know: its reason says what it saved, and the checkpoint is the last confirmed commit.
  assert.deepEqual(
    [loss!.reason, loss!.confirmed.commit],
    [`${channelLossBase}; the Factory's checkpoint saved the workspace as ${checkpointCommit}`, checkpointCommit],
  );
  // The substitute session starts from the checkpoint, told of the call whose result is uncertain.
  await recoveryStarted(h, failed!);
  const prompt = h.activations().at(-1)!.prompt;
  assert.ok(prompt.includes(packageHeader) && prompt.includes('mvn deploy') && prompt.includes(checkpointMarker), prompt);
});

test('a tool channel that could not be re-established, with the environment out of reach of the Factory too, is the loss it always was, and says the workspace could not be observed', async t => {
  const h = await harness(t, { channel: channelLostOnTheFirstBoot() });
  h.queue.push(
    { kind: 'implement', head: main, failure: 'WORKER_CHANNEL_CLOSED', during: () => void Object.assign(h.guest, { head: null }) },
    { kind: 'hang', head: main },
  );
  await firstEnded(h);
  const work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([work.losses!.length, h.checkpoints().length, work.preservation ?? null], [1, 0, null]);
  assert.equal(
    work.losses![0]!.reason,
    `${channelLossBase}; the Factory could not save the workspace (GATE_OBSERVATION_UNAVAILABLE: the guest workspace could not be observed (PRESERVATION_OBSERVATION_FAILED))`,
  );
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed!.dispatch.boot, 'loss', 'SANDBOX_CHANNEL_UNRECOVERABLE']],
  );
});

test('the incident path: a failed activation, the check before the stop with the workspace unavailable and the stop record the refusal and its observation in the boot ledger', async t => {
  const h = await harness(t);
  h.queue.push(
    { kind: 'implement', head: main, failure: 'WORKER_INTERRUPTED', during: () => void Object.assign(h.guest, { head: null }) },
    { kind: 'hang', head: main },
  );
  await firstEnded(h);
  const work = (await h.work())!;
  const [failed] = h.executions(work);
  assert.deepEqual([failed!.end?.outcome, failed!.end?.code], ['failure', 'WORKER_INTERRUPTED']);
  assert.equal(work.losses!.length, 1);
  // The cause is the gate refusal with the observation code, never the default of a boot that ended without a code.
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed!.dispatch.boot, 'loss', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)']],
  );
  // The history shows the cause of the ended boot.
  assert.equal(work.history.filter(item => item.event === 'boot-ended').length, 1);
  assert.ok(work.history.some(item => item.event === 'boot-ended' && item.detail?.includes('GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)')));
  assert.equal(
    work.history.some(item => item.event === 'boot-ended' && item.detail?.includes('SANDBOX_ENVIRONMENT_ENDED')),
    false,
  );
});

test('a tool channel that could not be re-established, with the workspace already on origin, is the loss it always was, with the reason it always had', async t => {
  const h = await harness(t, { channel: channelLostOnTheFirstBoot() });
  h.queue.push(
    {
      kind: 'implement',
      head: main,
      failure: 'WORKER_CHANNEL_CLOSED',
      during: (remote, activation) => void pushAs(remote, branchOf(activation), main, app),
    },
    { kind: 'hang', head: main },
  );
  await firstEnded(h);
  const work = (await h.work())!;
  assert.deepEqual([work.losses!.length, work.losses![0]!.reason, h.checkpoints().length, work.preservation?.commit], [1, channelLossBase, 0, main]);
});

test('a tool channel that could not be re-established leaves one loss that says why the workspace was not saved, when the checkpoint is refused', async t => {
  const h = await harness(t, { channel: channelLostOnTheFirstBoot() });
  h.guest.checkpointAnswer = { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: config.txt' };
  h.queue.push(failsLeaving(h, { modified: 2 }, 'WORKER_CHANNEL_CLOSED'), { kind: 'hang', head: main });
  await firstEnded(h);
  const work = (await h.work())!;
  assert.deepEqual(
    [work.losses!.length, work.preservation ?? null, h.remote.refs![branchOf(h.activations()[0]!)] ?? null, h.stopReasons()],
    [1, null, null, ['loss']],
  );
  assert.equal(
    work.losses![0]!.reason,
    `${channelLossBase}; the Factory could not save the workspace (WORKSPACE_MODIFIED: 2 tracked path(s) with uncommitted changes; the Factory's checkpoint of it was refused (SECRET_FOUND): 1 file(s) with a possible secret: config.txt)`,
  );
});

test('a graceful stop of the controller saves the uncommitted work of a running Builder by a checkpoint before it ends the boot', async t => {
  const h = await harness(t);
  h.queue.push({ kind: 'hang', head: main }, { kind: 'hang', head: checkpointCommit });
  await h.settle('started', value => value?.execution?.state === 'started');
  const stopped = (await h.work())!.execution!;
  Object.assign(h.guest, { modified: 3 });
  await h.halt();
  assert.deepEqual([h.checkpoints().length, h.stopReasons()], [1, ['administrative stop']]);
  await h.open();
  await recoveryStarted(h, stopped);
  const work = (await h.work())!;
  assert.deepEqual([work.losses ?? [], work.preservation?.commit, work.budget?.recoveries.consumed ?? 0], [[], checkpointCommit, 0]);
  assert.ok(h.activations().at(-1)!.prompt.includes(checkpointMarker));
});

/** A Pi session whose bash calls are `calls`, each with its result: what the lost Builder left in its boot. */
const piSession = (...calls: { command: string; output: string }[]) =>
  [
    JSON.stringify({ type: 'session', version: 3, id: 'lost-session', timestamp: 't', cwd: '/workspace' }),
    ...calls.flatMap((call, index) => [
      JSON.stringify({
        type: 'message',
        id: `a${index}`,
        parentId: null,
        timestamp: 't',
        message: { role: 'assistant', content: [{ type: 'toolCall', id: `c${index}`, name: 'bash', arguments: { command: call.command } }] },
      }),
      JSON.stringify({
        type: 'message',
        id: `r${index}`,
        parentId: `a${index}`,
        timestamp: 't',
        message: { role: 'toolResult', toolCallId: `c${index}`, toolName: 'bash', content: [{ type: 'text', text: call.output }], isError: false },
      }),
    ]),
  ].join('\n');

/** The Builder fails with a commit nobody published and the Work branch refuses the checkpoint: the boot ends as a loss. */
async function lostWithUnpublishedCommit(h: Harness) {
  h.queue.push(
    { kind: 'implement', head: unpublished, failure: 'WORKER_INTERRUPTED', during: (remote, activation) => humanPush(remote, branchOf(activation), human) },
    { kind: 'hang', head: unpublished },
  );
  await firstEnded(h);
  const [failed] = h.executions((await h.work())!);
  await h.settle('substitute started', value => value?.execution?.executionId !== failed!.executionId && value?.execution?.state === 'started');
  return { failed: failed!, substitute: h.activations().at(-1)! };
}

test('the substitute after a loss at the end of the boot lists the commits the lost session made after its last successful push, read from that session on the host', async t => {
  const requests: LostSessionRequest[] = [];
  const h = await harness(t, {
    lostSession: async request => {
      requests.push(request);
      const pushCall = `git -C /workspace/checkout push origin HEAD:refs/heads/x`;
      return {
        state: 'read',
        format: 'pi-session-jsonl-v3',
        data: piSession(
          { command: 'git commit -m one', output: '[x aaaaaaa] feat: published one' },
          { command: pushCall, output: 'To origin' },
          { command: 'npm run skill-pack:version && git commit -am v33', output: '[x 1234abc] a mudança da skill pr vira factory-skills-v33' },
        ),
      };
    },
  });
  const { failed, substitute } = await lostWithUnpublishedCommit(h);
  // The session the lost Execution left in its boot, found by its invocation; nothing else of the window.
  assert.deepEqual(requests, [
    {
      workId: (await h.work())!.work_id,
      executionId: failed.executionId,
      invocationId: failed.invocationId,
      boot: failed.dispatch.boot,
      recorded: null,
      copy: null,
    },
  ]);
  assert.ok(substitute.prompt.includes(packageHeader));
  assert.ok(substitute.prompt.includes('\n- 1234abc a mudança da skill pr vira factory-skills-v33\n'));
  assert.equal(substitute.prompt.includes('aaaaaaa'), false);
  assert.match(
    substitute.prompt,
    /5\. Redo the work of each lost commit listed above .* or record in a Builder note \(the ticket_note tool\) why you do not redo it\./,
  );
});

test('the substitute after a loss at the end of the boot is told, with the code, that the lost session could not be read, and never that no commit was lost', async t => {
  const h = await harness(t, { lostSession: async () => ({ state: 'unread', code: 'SESSION_ALTERED' }) });
  const { failed, substitute } = await lostWithUnpublishedCommit(h);
  assert.ok(
    substitute.prompt.includes(`Lost commits: UNKNOWN. The Factory could NOT read the lost session of Execution ${failed.executionId} (SESSION_ALTERED)`),
  );
  assert.match(substitute.prompt, /Compare what the Ticket asks with what \S+ holds on origin/);
  assert.equal(substitute.prompt.includes('Lost commits: none'), false);
  // The Operator sees it on the Work's history, once.
  const unreadOf = async (harnessed: Harness) =>
    (await harnessed.work())!.history.flatMap(item => (item.event === 'lost-session-unread' ? [[item.executionId, item.detail]] : []));
  assert.deepEqual(await unreadOf(h), [[failed.executionId, 'SESSION_ALTERED']]);
  // A reader that fails is a code too.
  const broken = await harness(t, {
    lostSession: async () => {
      throw new Error('EIO');
    },
  });
  const after = await lostWithUnpublishedCommit(broken);
  assert.ok(after.substitute.prompt.includes(`(LOST_SESSION_READ_FAILED)`));
  assert.deepEqual(await unreadOf(broken), [[after.failed.executionId, 'LOST_SESSION_READ_FAILED: Error: EIO']]);
});

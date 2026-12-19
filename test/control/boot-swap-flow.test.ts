import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { executionClock } from './budget-doubles.js';
import {
  app,
  checkpointCommit,
  executionDoubles,
  publishOwn,
  pushWip,
  sessionRef,
  type Activation,
  type GuestWorkspace,
  type Script,
} from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// v2 ticket 09 (V2-10, V2-12, V2-13, V2-14), flow level: real Control + Pi Durable + temporary SQLite. Doubled: GitHub, the polling clock,
// the MONOTONIC clock of the Execution (the boot clock and the timeout run on it: no real hour passes), a Sandbox that declares NO
// persistent disk and a boot of 3600 s with a 600 s margin, Workers and credentials. Not evidence of a real swap under a real margin,
// of a real interrupted call or of a boot longer than an hour (acceptance, ticket 16).
const main = 'b'.repeat(40),
  head = 'd'.repeat(40),
  wip = 'e'.repeat(40);
const margin = 3000_000,
  half = 300_000,
  rest = 300_000;

async function harness(
  t: { after(fn: () => Promise<void>): void },
  scripts: (guest: GuestWorkspace) => Script[],
  options: {
    timeoutSeconds?: number;
    /** How many starts of a swap's new boot the service refuses for quota first. */ swapQuotaRefusals?: number;
    reviewerHold?: Promise<void>;
    /** How many stops of a swapped boot end without its cessation confirmed first. */ unconfirmedSwapStops?: number;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-boot-swap-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const mono = executionClock();
  const execution = executionDoubles(remote, queue, { clock: mono.clock, ...(options.reviewerHold ? { reviewerHold: options.reviewerHold } : {}) });
  queue.push(...scripts(execution.guest));
  // The service's own report of the end of the environment of the latest boot.
  const ends: ((reason: string) => void)[] = [];
  execution.sandbox.awaitEnvironmentEnd = ({ signal }) =>
    new Promise(resolve => {
      ends.push(reason => resolve({ reason, terminatedAt: null }));
      signal.addEventListener('abort', () => resolve(null), { once: true });
    });
  let quotaRefusals = options.swapQuotaRefusals ?? 0;
  const start = execution.sandbox.start;
  execution.sandbox.start = async input => {
    if (input.reason === 'planned-swap' && quotaRefusals > 0) {
      quotaRefusals -= 1;
      execution.calls.push({ kind: 'start-refused' });
      return { status: 'failure', code: 'SERVICE_CAPACITY_REFUSED', detail: 'capacity: ServiceQuotaExceededException: allocated memory quota exceeded' };
    }
    return start(input);
  };
  let unconfirmedStops = options.unconfirmedSwapStops ?? 0;
  const stopBoot = execution.sandbox.stop;
  execution.sandbox.stop = async input => {
    if (input.reason !== 'planned-swap' || unconfirmedStops <= 0) return stopBoot(input);
    unconfirmedStops -= 1;
    execution.calls.push({ kind: 'stop', detail: input.reason });
    return { status: 'indeterminate', code: 'CESSATION_NOT_CONFIRMED', cessationConfirmed: false };
  };
  const time = manualClock();
  // The persisted recovery wait runs on the calendar: jumped, never slept.
  let calendar = 0;
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...execution.ports, calendar: { now: () => Date.now() + calendar } },
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [{ ...scope, ...(options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {}) }],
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
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
        return false;
      },
      5,
    );
  const of = (kind: string) => execution.calls.filter(call => call.kind === kind).map(call => call.detail);
  const activations = () => of('activate') as Activation[];
  const kinds = () =>
    execution.calls
      .map(call => call.kind)
      .filter(kind => ['prepare', 'start', 'activate', 'gate', 'stop', 'deliver-boot-swap', 'interrupt-calls'].includes(kind));
  const recoveries = async () => {
    const shown = await control.inspect({ kind: 'show', work_id: (await work())!.work_id });
    return 'work' in shown ? shown.work.budget?.recoveries.consumed : undefined;
  };
  /** The Builder of the current boot is working and the boot clock is armed. */
  const working = (n: number) =>
    settle(
      `Builder working in boot ${n}`,
      value =>
        value?.execution?.state === 'started' &&
        activations().length >= n &&
        (value.execution.swaps ?? []).filter(item => item.outcome).length === Math.max(0, of('start').length - 1) &&
        mono.sleepers() > 0,
    );
  const calls = () => execution.calls.map(call => call.kind);
  const endEnvironment = (reason: string) => ends.at(-1)!(reason);
  return { remote, mono, work, settle, of, activations, kinds, calls, recoveries, working, endEnvironment, guest: execution.guest, control };
}

test('V2-10/V2-13: crossing the margin swaps the boot inside the SAME Execution: notice to the working session, WIP published, gate accepted, cessation confirmed, only then the new boot, and the same session continues with the fixed notice', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 2, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.working(1);
  const before = (await h.work())!.execution!;
  // Inside the margin nothing is asked of the Builder.
  h.mono.advance(margin - 1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.of('deliver-boot-swap'), []);
  h.mono.advance(1000);
  await h.settle('published in the second boot', value => value?.publication?.state === 'published' && value.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  const execution = work.execution as ExecutionView;
  // The imposed order. Never two boots at once: the stop of the first boot precedes the start of the second.
  assert.deepEqual(h.kinds(), [
    'prepare',
    'start',
    'activate',
    'deliver-boot-swap',
    'activate',
    'gate',
    'stop',
    'start',
    'activate',
    'activate',
    'gate',
    'stop',
  ]);
  assert.deepEqual(h.of('stop'), ['planned-swap', 'builder execution ended']);
  assert.deepEqual(h.of('start-reason'), ['start', 'planned-swap']);
  const branch = work.branch!;
  assert.deepEqual(h.of('start'), [
    { repository: 'acme/project', installationId: scope.installationId, commit: main, branch },
    { repository: 'acme/project', installationId: scope.installationId, commit: wip, branch },
  ]);
  // Identity: the same Work, Execution and Slot; only the boot reference (and the Builder activation that continues the session) changed.
  assert.equal(work.previousExecutions.length, 0);
  assert.equal(execution.executionId, before.executionId);
  assert.notEqual(execution.dispatch.boot, before.dispatch.boot);
  assert.equal(execution.slot.reservedAt, before.slot.reservedAt);
  assert.equal(await h.recoveries(), 0, 'a planned swap consumes no operational recovery');
  assert.equal(execution.interruption ?? null, null);
  const [swap] = execution.swaps!;
  assert.deepEqual(
    [
      execution.swaps!.length,
      swap!.fromBoot,
      swap!.interrupted,
      swap!.yieldedInvocationId,
      swap!.notice?.status,
      swap!.outcome?.status,
      swap!.outcome?.commit,
      swap!.outcome?.toBoot,
    ],
    [1, before.dispatch.boot, false, before.invocationId, 'completed', 'swapped', wip, execution.dispatch.boot],
  );
  assert.equal(execution.invocationId, swap!.continuation!.invocationId);
  // The swap notice is its own activation of the working session, in the OLD boot, with the one WIP push.
  const [, notice, continued, publication] = h.activations() as [Activation, Activation, Activation, Activation];
  assert.deepEqual([notice.phaseId, (notice.continuation as { session: unknown }).session, notice.handoff], ['builder-swap-notice', sessionRef(1), null]);
  assert.match(notice.prompt, /^Factory notice \(planned boot swap\)/);
  assert.ok(notice.prompt.includes('about 600 seconds'), notice.prompt);
  assert.deepEqual(notice.pushPolicy, { branch, head: main, expected: null, remote: 'https://github.com/acme/project.git', wip: true });
  // The SAME session continues in the new boot, after the fixed new-boot notice.
  assert.deepEqual(
    [continued.phaseId, (continued.continuation as { session: unknown }).session, Boolean(continued.handoff)],
    ['builder-continuation', sessionRef(2), true],
  );
  assert.ok(continued.prompt.startsWith('Factory notice (new boot): this environment was RECREATED'), continued.prompt.slice(0, 120));
  assert.ok(continued.prompt.includes(`Starting commit: ${wip} (the tip of ${branch} on origin`));
  assert.match(continued.prompt, /\ncontinue\nFactory continuation of the SAME session after a planned boot swap/);
  assert.equal(publication.executionId, execution.executionId);
  assert.deepEqual(
    [execution.sessionBoot, execution.bootNotice?.previousBoot, execution.bootNotice?.startCommit, execution.bootNotice?.confirmed],
    [execution.dispatch.boot, before.dispatch.boot, wip, wip],
  );
  // Each boot is on the Work's record with its reasons.
  assert.deepEqual(
    work.bootLedger!.map(item => [item.boot, item.begin, item.end]),
    [
      [before.dispatch.boot, 'start', 'planned-swap'],
      [execution.dispatch.boot, 'planned-swap', 'end'],
    ],
  );
  assert.equal(execution.end?.outcome, 'completed');
});

test('V2-13: a call that has not returned with half the margin left is interrupted by the sandbox, and the work in progress is asked for with the time that is left', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 1, yields: 'interrupt' },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'work', head: wip, yields: 'never' },
  ]);
  await h.working(1);
  const first = (await h.work())!.execution!;
  h.mono.advance(margin);
  await h.settle('swap asked of the Builder', () => h.of('deliver-boot-swap').length === 1 && h.mono.sleepers() > 0);
  // The call in flight is NOT interrupted when the margin is crossed.
  assert.deepEqual(h.of('interrupt-calls'), []);
  assert.equal(((await h.work())!.execution!.swaps ?? []).length, 0);
  h.mono.advance(half);
  await h.settle('swapped', value => value?.execution?.swaps?.[0]?.outcome?.status === 'swapped');
  assert.deepEqual(h.of('interrupt-calls'), [{ environment: first.dispatch.environment, boot: first.dispatch.boot, invocationId: first.invocationId }]);
  const execution = (await h.work())!.execution!;
  assert.equal(execution.swaps![0]!.interrupted, true);
  const notice = h.activations()[1]!;
  assert.match(notice.prompt, /The call that was running was interrupted/);
  assert.ok(notice.prompt.includes('about 300 seconds'), notice.prompt);
  await h.settle('continued', () => h.activations().length === 3);
  assert.match(h.activations()[2]!.prompt, /A call was interrupted before the swap/);
});

test('a swap request that did not reach the Builder is repeated with half the margin left', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 1, yields: 'directive', undelivered: 1 },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'work', head: wip, yields: 'never' },
  ]);
  await h.working(1);
  h.mono.advance(margin);
  await h.settle('first request made', () => h.of('deliver-boot-swap').length === 1 && h.mono.sleepers() > 0);
  assert.equal(((await h.work())!.execution!.swaps ?? []).length, 0);
  h.mono.advance(half);
  await h.settle('swapped', value => value?.execution?.swaps?.[0]?.outcome?.status === 'swapped');
  assert.equal(h.of('deliver-boot-swap').length, 2);
  // The Builder yielded at the repeated request: there was no call left to interrupt.
  assert.equal((await h.work())!.execution!.swaps![0]!.interrupted, false);
});

test('when the gate has not accepted by the end of the boot (the notice did not finish in time) the loss path applies, after the checkpoint of the Factory saved the work', async t => {
  const h = await harness(t, () => [
    { kind: 'work', head: main, dirty: 1, yields: 'directive' },
    { kind: 'work', head: main, dirty: 1, yields: 'never' },
  ]);
  await h.working(1);
  const first = (await h.work())!.execution!;
  h.mono.advance(margin);
  // The swap notice is running and publishes nothing.
  await h.settle('notice running', value => Boolean(value?.execution?.swaps?.[0]?.notice) && h.activations().length === 2 && h.mono.sleepers() > 0);
  h.mono.advance(half);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(h.of('interrupt-calls'), [], 'the swap notice itself is never interrupted');
  h.mono.advance(rest);
  await h.settle('lost', value => value?.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.slot.held], ['failure', 'SANDBOX_ENVIRONMENT_ENDED', false]);
  assert.deepEqual([execution.environmentEnd?.boot, execution.environmentEnd?.reason], [first.dispatch.boot, 'BOOT_DURATION_REACHED']);
  assert.deepEqual([execution.swaps![0]!.outcome?.status, execution.swaps![0]!.outcome?.code], ['lost', 'SANDBOX_ENVIRONMENT_ENDED']);
  // The uncommitted work the notice did not publish is saved by the Factory's checkpoint before the loss, not lost.
  assert.equal(h.remote.refs![work.branch!], checkpointCommit);
  assert.deepEqual(
    work.bootLedger!.map(item => [item.boot, item.end, item.endTip.state === 'present' ? item.endTip.sha : item.endTip.state]),
    [[first.dispatch.boot, 'loss', checkpointCommit]],
  );
  assert.deepEqual(
    work.losses?.map(item => item.confirmed.commit),
    [checkpointCommit],
  );
  // No second boot was started for this Execution; the loss comes back through the queue as an operational recovery (V2-10).
  assert.equal(h.of('start').length, 1);
  assert.ok(work.pendingRecovery, 'the loss opened an operational recovery');
});

test('a boot that reaches its maximum duration with work nobody published and its environment alive is checked by the Factory with the grant in force; its checkpoint publishes the work and the loss says so', async t => {
  const h = await harness(t, () => [{ kind: 'work', head: main, dirty: 1, yields: 'never' }]);
  await h.working(1);
  const first = (await h.work())!.execution!;
  h.mono.advance(margin);
  await h.settle('swap asked', () => h.of('deliver-boot-swap').length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(half);
  await h.settle('call interrupted', () => h.of('interrupt-calls').length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(rest);
  await h.settle('lost', value => value?.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual([execution.end?.code, execution.environmentEnd?.reason, execution.swaps ?? []], ['SANDBOX_ENVIRONMENT_ENDED', 'BOOT_DURATION_REACHED', []]);
  // The check and its checkpoint come before the withdrawal of the credentials and the stop.
  const calls = h.calls();
  assert.ok(calls.indexOf('checkpoint') > 0 && calls.indexOf('checkpoint') < calls.indexOf('revoke'), calls.join(','));
  assert.ok(calls.indexOf('revoke') < calls.indexOf('stop'), calls.join(','));
  assert.equal(h.remote.refs![work.branch!], checkpointCommit);
  const [loss] = work.losses!;
  assert.deepEqual([loss!.boot, loss!.confirmed.commit], [first.dispatch.boot, checkpointCommit]);
  assert.equal(loss!.reason, `BOOT_DURATION_REACHED: the Factory's checkpoint saved the workspace as ${checkpointCommit}`);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[first.dispatch.boot, 'loss', 'SANDBOX_ENVIRONMENT_ENDED']],
  );
  assert.ok(work.pendingRecovery, 'still a loss: a substitute comes back through the queue');
});

test('a boot that reaches its maximum duration without a workspace the check can observe records the refusal with its observation as the cause of the loss', async t => {
  const h = await harness(t, () => [{ kind: 'work', head: main, dirty: 1, yields: 'never' }]);
  await h.working(1);
  const first = (await h.work())!.execution!;
  // The guest cannot observe its workspace anymore when the check before the stop runs.
  h.guest.head = null;
  h.mono.advance(margin);
  await h.settle('swap asked', () => h.of('deliver-boot-swap').length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(half);
  await h.settle('call interrupted', () => h.of('interrupt-calls').length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(rest);
  await h.settle('lost', value => value?.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  assert.deepEqual([work.execution!.end?.code, work.execution!.environmentEnd?.reason], ['SANDBOX_ENVIRONMENT_ENDED', 'BOOT_DURATION_REACHED']);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[first.dispatch.boot, 'loss', 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)']],
  );
  assert.ok(work.pendingRecovery);
});

test('an end of the environment the service observed goes straight to the loss, with no check of the workspace', async t => {
  const h = await harness(t, () => [{ kind: 'work', head: main, dirty: 1, yields: 'never' }]);
  await h.working(1);
  h.endEnvironment('MicroVM exceeded maximum lifetime.');
  await h.settle('lost', value => value?.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  assert.deepEqual([work.execution!.end?.code, h.of('gate'), h.of('checkpoint')], ['SANDBOX_ENVIRONMENT_ENDED', [], []]);
  assert.deepEqual(
    work.losses?.map(item => [item.reason, item.confirmed.commit]),
    [['MicroVM exceeded maximum lifetime.', null]],
  );
});

test('a handoff that arrives once the Builder was asked to yield opens no review round: the Builder yields, the swap happens and the round opens in the new boot with the same number', async t => {
  let handOff!: () => void;
  const hold = new Promise<void>(resolve => (handOff = resolve));
  const h = await harness(t, guest => [
    { kind: 'implement', head: main, hold, swaps: true },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.working(1);
  h.mono.advance(margin);
  await h.settle('swap asked', () => h.of('deliver-boot-swap').length === 1);
  handOff();
  await h.settle('published in the second boot', value => value?.publication?.state === 'published' && value.execution?.end?.cessation === 'confirmed');
  const calls = h.calls();
  const swapped = calls.indexOf('stop');
  // In the old boot only the answer that opened no round reached the Builder; no reviewer ran there.
  assert.deepEqual(
    calls.slice(0, swapped).filter(kind => kind.startsWith('activate-') || kind === 'deliver-review-results'),
    ['deliver-review-results'],
  );
  const execution = (await h.work())!.execution!;
  assert.deepEqual([execution.swaps![0]!.outcome?.status, execution.end?.outcome], ['swapped', 'completed']);
  const continued = h.activations()[2]!;
  assert.equal(continued.phaseId, 'builder-continuation');
  assert.equal((continued.handoff as { rounds: { first: number } }).rounds.first, 1);
  assert.deepEqual(
    execution.review!.rounds.map(round => round.round),
    [1, 2],
  );
});

test('a review round opened before the margin ends normally; the request to yield is served after it', async t => {
  let release!: () => void;
  const reviewerHold = new Promise<void>(resolve => (release = resolve));
  const h = await harness(
    t,
    guest => [
      { kind: 'implement', head: main, swaps: true },
      { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
      { kind: 'implement', head },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    { reviewerHold },
  );
  await h.settle('reviewing round 1', () => h.of('activate-standards').length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(margin);
  await h.settle('swap asked', () => h.of('deliver-boot-swap').length === 1);
  release();
  await h.settle('published in the second boot', value => value?.publication?.state === 'published' && value.execution?.end?.cessation === 'confirmed');
  const calls = h.calls();
  // The round's results reached the Builder in the old boot, after the request; then it yielded.
  assert.ok(calls.indexOf('deliver-boot-swap') < calls.indexOf('deliver-review-results'), calls.join(','));
  assert.ok(calls.indexOf('deliver-review-results') < calls.indexOf('stop'), calls.join(','));
  const execution = (await h.work())!.execution!;
  assert.deepEqual([execution.swaps![0]!.outcome?.status, execution.end?.outcome], ['swapped', 'completed']);
  assert.equal((h.activations()[2]!.handoff as { rounds: { first: number } }).rounds.first, 2);
  assert.deepEqual(
    execution.review!.rounds.map(round => round.round),
    [1, 2, 3],
  );
});

test('V2-13 with Operator decision 7: a gate that refuses three times during the swap ends the boot as a loss at once; no new boot of this Execution starts', async t => {
  const nothing = { kind: 'publish' as const, publish: () => {}, end: 'success' as const };
  const h = await harness(t, () => [{ kind: 'work', head: main, dirty: 1, yields: 'directive' }, nothing, nothing, nothing]);
  await h.working(1);
  const first = (await h.work())!.execution!;
  h.mono.advance(margin);
  await h.settle('lost', value => value?.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.slot.held], ['failure', 'PRESERVATION_GATE_REFUSED', false]);
  assert.deepEqual(
    [execution.swaps![0]!.notice?.status, execution.swaps![0]!.outcome?.status, execution.swaps![0]!.outcome?.code],
    ['completed', 'lost', 'PRESERVATION_GATE_REFUSED'],
  );
  // The notice went to the working session; the two corrections of the gate went to the preservation session (ticket 07).
  assert.deepEqual(
    h.activations().map(item => item.phaseId),
    ['builder-initial', 'builder-swap-notice', 'builder-preservation', 'builder-preservation'],
  );
  assert.deepEqual([h.of('start').length, h.of('stop')], [1, ['loss']]);
  // The loss is on the Work's record (ticket 12) and in the ledger of boots (V2-14); a substitute comes back through the queue.
  assert.deepEqual(
    work.losses?.map(item => [item.boot, item.executionId]),
    [[first.dispatch.boot, first.executionId]],
  );
  assert.deepEqual(
    work.bootLedger!.map(item => [item.boot, item.end]),
    [[first.dispatch.boot, 'loss']],
  );
  assert.ok(work.pendingRecovery);
});

test('#789: after a refusal of the preservation gate, the correction goes to the working session and that SAME session continues in the new boot, with no operational recovery', async t => {
  const nothing = { kind: 'publish' as const, publish: () => {}, end: 'success' as const };
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 1, yields: 'directive' },
    nothing,
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'implement', head },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.working(1);
  const before = (await h.work())!.execution!;
  h.mono.advance(margin);
  await h.settle('published in the second boot', value => value?.publication?.state === 'published' && value.execution?.end?.cessation === 'confirmed');
  const work = (await h.work())!;
  const execution = work.execution as ExecutionView;
  const [, notice, correction, continued] = h.activations() as [Activation, Activation, Activation, Activation];
  const session = (activation: Activation) => (activation.continuation as { session: unknown } | null)?.session ?? null;
  // The notice and the one correction of the gate continue the working session (never a fresh preservation session), and the new boot
  // continues it as the correction left it.
  assert.deepEqual(
    [notice.phaseId, session(notice), correction.phaseId, session(correction), continued.phaseId, session(continued)],
    ['builder-swap-notice', sessionRef(1), 'builder-preservation', sessionRef(2), 'builder-continuation', sessionRef(3)],
  );
  assert.deepEqual([execution.executionId, work.previousExecutions.length, await h.recoveries()], [before.executionId, 0, 0]);
  assert.deepEqual([execution.swaps![0]!.outcome?.status, execution.end?.outcome], ['swapped', 'completed']);
});

test('V2-14: two boots in a row that publish no new commit block the Work with "sem progresso entre boots" instead of a third boot without progress', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 1, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    { kind: 'work', head: wip, yields: 'directive' },
    { kind: 'publish', publish: () => {}, end: 'success' },
    { kind: 'work', head: wip, yields: 'directive' },
    { kind: 'publish', publish: () => {}, end: 'success' },
    { kind: 'hang', head: wip },
  ]);
  // Boot 1 publishes a commit; boots 2 and 3 publish nothing.
  for (const n of [1, 2]) {
    await h.working(2 * n - 1);
    h.mono.advance(margin);
    await h.settle(`swap ${n}`, value => value?.execution?.swaps?.[n - 1]?.outcome?.status === 'swapped');
  }
  await h.working(5);
  h.mono.advance(margin);
  await h.settle('blocked', value => value?.impediments.some(item => item.code === 'NO_PROGRESS_BETWEEN_BOOTS'));
  await h.settle('slot released', value => value?.execution?.slot.held === false);
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.equal(h.of('start').length, 3, 'no fourth boot');
  assert.equal(h.of('stop').at(-1), 'planned-swap');
  assert.deepEqual(
    work.bootLedger!.map(item => [
      item.begin,
      item.end,
      item.startTip.state === 'present' ? item.startTip.sha : item.startTip.state,
      item.endTip.state === 'present' ? item.endTip.sha : item.endTip.state,
    ]),
    [
      ['start', 'planned-swap', 'absent', wip],
      ['planned-swap', 'planned-swap', wip, wip],
      ['planned-swap', 'planned-swap', wip, wip],
    ],
  );
  const impediment = work.impediments.find(item => item.code === 'NO_PROGRESS_BETWEEN_BOOTS')!;
  assert.ok(
    work.history.some(item => item.event === 'boot-loop-blocked' && item.detail === `${work.bootLedger![1]!.boot},${work.bootLedger![2]!.boot}:${wip}`),
    JSON.stringify(work.history.filter(item => item.event === 'boot-loop-blocked')),
  );
  assert.match(impediment.nextStep, /sem progresso entre boots/);
  assert.ok(impediment.nextStep.includes(wip));
  assert.deepEqual(
    [execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.swaps!.map(item => item.outcome?.status)],
    ['failure', 'NO_PROGRESS_BETWEEN_BOOTS', 'confirmed', ['swapped', 'swapped', 'blocked']],
  );
  assert.equal(work.previousExecutions.length, 0);
  assert.equal(await h.recoveries(), 0);
  assert.equal(work.pendingRecovery ?? null, null, 'a block is not retried');
  // Final review, should-fix 10: the block names its exit, the generic `factory resume <work>`; nothing else has to be cancelled or recreated.
  assert.ok(impediment.nextStep.includes(`factory resume ${work.work_id} --request-id <id>`));
  const receipt = await h.control.accept({ request_id: 'resume-no-progress', operation: 'resume', work_id: work.work_id, origin: 'local-cli' });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  const resumed = (await h.work())!;
  assert.deepEqual(
    [resumed.impediments.map(item => item.code), resumed.bootLedger, resumed.pendingRecovery?.reason, resumed.queue.pending],
    [[], [], 'operator-resume:NO_PROGRESS_BETWEEN_BOOTS', true],
  );
  assert.ok(resumed.history.some(item => item.event === 'resume-accepted' && item.detail?.includes('NO_PROGRESS_BETWEEN_BOOTS')));
  // It then returns by itself, as one operational recovery, on a new boot.
  await h.settle('returned', value => value?.execution?.executionId !== execution.executionId && value?.execution?.state === 'started');
  assert.equal(await h.recoveries(), 1);
});

test('V2-10/V2-12: the Execution timeout clock keeps running across the swap; the boot clock is another limit and starts again with each boot', async t => {
  const h = await harness(
    t,
    guest => [
      { kind: 'work', head: main, dirty: 1, yields: 'directive' },
      { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
      { kind: 'work', head: wip, yields: 'never' },
    ],
    { timeoutSeconds: 4000 },
  );
  await h.working(1);
  h.mono.advance(margin);
  await h.settle('swapped', value => value?.execution?.swaps?.[0]?.outcome?.status === 'swapped');
  await h.working(3);
  // 3000 s of the Execution are gone; the new boot is seconds old. 1000 s later the Execution reaches ITS limit, far inside the boot's.
  h.mono.advance(999_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal((await h.work())!.execution!.end ?? null, null);
  assert.deepEqual(h.of('deliver-boot-swap').length, 1, 'the new boot is nowhere near its margin');
  h.mono.advance(1000);
  await h.settle('timeout', value => value?.execution?.end?.outcome === 'timeout');
  const execution = (await h.work())!.execution!;
  assert.equal(execution.timing?.duration?.kind === 'measured' && execution.timing.duration.elapsedMs >= 4000_000, true, JSON.stringify(execution.timing));
  assert.deepEqual(h.of('stop'), ['planned-swap', 'execution timeout']);
});

test("final review, should-fix 5 (decision 5): the service refusing the swap's new boot for quota waits and retries inside the SAME Execution: no operational recovery, the cause on the record, the same session continues", async t => {
  const h = await harness(
    t,
    guest => [
      { kind: 'work', head: main, dirty: 1, yields: 'directive' },
      { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
      { kind: 'hang', head: wip },
    ],
    { swapQuotaRefusals: 2 },
  );
  await h.working(1);
  const before = (await h.work())!.execution!;
  h.mono.advance(margin);
  await h.settle('first refusal waits', value => value?.execution?.swaps?.[0]?.startWait?.attempt === 0 && h.mono.sleepers() > 0);
  let work = (await h.work())!;
  assert.deepEqual(
    [work.execution!.executionId, work.execution!.state, work.execution!.swaps![0]!.startWait, work.impediments, work.pendingRecovery ?? null],
    [
      before.executionId,
      'started',
      {
        code: 'START_SERVICE_CAPACITY_REFUSED',
        detail: 'capacity: ServiceQuotaExceededException: allocated memory quota exceeded',
        attempt: 0,
        waitSeconds: 15,
        at: work.execution!.swaps![0]!.startWait!.at,
      },
      [],
      null,
    ],
  );
  assert.ok(work.history.some(item => item.event === 'boot-deferred' && item.detail?.includes('ServiceQuotaExceededException')));
  // Not a hot loop: the next attempt comes only after the wait, and a repeated refusal waits longer (15 s, then 60 s).
  h.mono.advance(14_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.of('start-refused').length, 1);
  h.mono.advance(1_000);
  await h.settle('second refusal waits', value => value?.execution?.swaps?.[0]?.startWait?.attempt === 1 && h.mono.sleepers() > 0);
  assert.equal((await h.work())!.execution!.swaps![0]!.startWait!.waitSeconds, 60);
  h.mono.advance(60_000);
  await h.settle('swapped', value => value?.execution?.swaps?.[0]?.outcome?.status === 'swapped' && h.activations().length === 3);
  work = (await h.work())!;
  assert.deepEqual([work.execution!.executionId, work.previousExecutions.length, await h.recoveries(), h.of('start').length], [before.executionId, 0, 0, 2]);
  assert.deepEqual(h.activations()[2]!.continuation, { session: sessionRef(2) }, 'the session that received the swap notice continues in the new boot');
});

/** The Work as `list` shows it. */
const listed = async (h: Awaited<ReturnType<typeof harness>>) => ((await h.control.inspect({ kind: 'list' })) as ListView).works[0]!;
/** The swap of the first boot held for its unconfirmed cessation, with the boot clock of the Execution waiting for the next recheck. */
async function heldSwap(h: Awaited<ReturnType<typeof harness>>) {
  await h.working(1);
  h.mono.advance(margin);
  await h.settle('swap held', value => value?.execution?.state === 'held' && h.of('stop').length === 1 && h.mono.sleepers() > 0);
  const work = (await h.work())!;
  const execution = work.execution!;
  assert.deepEqual([execution.held?.code, execution.slot.held, work.impediments, h.of('start').length], ['BOOT_SWAP_CESSATION_UNCONFIRMED', true, [], 1]);
  const { phase } = await listed(h);
  assert.deepEqual(phase, { code: 'held', waitingFor: 'held:BOOT_SWAP_CESSATION_UNCONFIRMED', nextStep: execution.held!.nextStep });
  assert.doesNotMatch(phase.nextStep!, /ticket/);
  // The end of the swap keeps what the stop answered.
  assert.ok(
    work.history.some(
      item => item.event === 'boot-swap-ended' && item.detail === `${execution.dispatch.boot}:held:BOOT_SWAP_CESSATION_UNCONFIRMED:CESSATION_NOT_CONFIRMED`,
    ),
  );
  return execution;
}

test('a cessation of the swapped boot confirmed only by a later check settles the hold: the Slot returns, no Impediment, and a substitute resumes from origin through the queue', async t => {
  const h = await harness(
    t,
    guest => [
      { kind: 'work', head: main, dirty: 1, yields: 'directive' },
      { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
      { kind: 'hang', head: wip },
    ],
    { unconfirmedSwapStops: 2 },
  );
  const held = await heldSwap(h);
  // The first recheck, 15 s later, still does not confirm it: nothing starts.
  h.mono.advance(15_000);
  await h.settle('first recheck', value => h.of('stop').length === 2 && value?.execution?.state === 'held' && h.mono.sleepers() > 0);
  assert.equal(h.of('start').length, 1);
  // The second one, 30 s after it, confirms it.
  h.mono.advance(30_000);
  await h.settle('substitute started', value => value?.execution?.executionId !== held.executionId && value?.execution?.state === 'started');
  const work = (await h.work())!;
  const ended = work.previousExecutions.find(item => item.executionId === held.executionId)!;
  assert.deepEqual(
    [ended.end?.outcome, ended.end?.code, ended.end?.cessation, ended.slot.held],
    ['failure', 'BOOT_SWAP_CESSATION_UNCONFIRMED', 'confirmed', false],
  );
  assert.deepEqual(
    ended.recovery?.map(item => [item.trigger, item.cessation.basis, item.decision]),
    [['planned-swap', 'planned-swap-ceased-late', 'operational-recovery']],
  );
  assert.ok(work.history.some(item => item.event === 'slot-released' && 'executionId' in item && item.executionId === held.executionId));
  assert.deepEqual([work.impediments, await h.recoveries()], [[], 1]);
  // Never two boots of the Work at once: the substitute's boot starts only after the stop that confirmed the cessation.
  assert.deepEqual(h.kinds().slice(-6), ['stop', 'stop', 'stop', 'prepare', 'start', 'activate']);
  assert.deepEqual(h.of('start')[1], { repository: 'acme/project', installationId: scope.installationId, commit: wip, branch: work.branch! });
});

test('a cessation of the swapped boot never confirmed is checked until the service deadline of the boot; the hold and its Slot stay, shown as held', async t => {
  const h = await harness(
    t,
    guest => [
      { kind: 'work', head: main, dirty: 1, yields: 'directive' },
      { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
    ],
    { unconfirmedSwapStops: Number.POSITIVE_INFINITY },
  );
  const held = await heldSwap(h);
  // The swap came at 3000 s of a 3600 s boot; the service deletes it at 3900 s: rechecks at 3015, 3045, 3105, 3225, 3525, 3825 and 3900 s.
  for (let n = 2; n <= 8; n += 1) {
    h.mono.advance(h.mono.nextDue() - h.mono.now());
    await h.settle(`recheck ${n}`, () => h.of('stop').length === n && (n === 8 || h.mono.sleepers() > 0));
  }
  assert.equal(h.mono.now(), 3900_000);
  h.mono.advance(3600_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(h.of('stop').length, 8, 'nothing is checked past the deadline');
  const work = (await h.work())!;
  assert.deepEqual(
    [work.execution?.executionId, work.execution?.state, work.execution?.slot.held, work.impediments, h.of('start').length],
    [held.executionId, 'held', true, [], 1],
  );
  const { phase } = await listed(h);
  assert.deepEqual(phase, { code: 'held', waitingFor: 'held:BOOT_SWAP_CESSATION_UNCONFIRMED', nextStep: held.held!.nextStep });
  const shown = await h.control.inspect({ kind: 'show', work_id: work.work_id });
  assert.deepEqual('chain' in shown && shown.chain.phase, phase);
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openControl } from './flow-storage.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, type RecoveryScript, workerWritesSettled } from './recovery-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level, issue 1288: real Control + Pi Durable/SQLite + Records; doubled Sandbox host, Builder, credentials and GitHub. A start the
// Sandbox refuses with a code the Factory retries by itself (the environment base is prepared again) spends ONE recovery unit per attempt and
// waits, whatever the charge of the Execution that was refused: the budget, never the operator, bounds the automatic retries.

const session = {
  ref: 'r/boot-1/w-1/profile/sessions/s.jsonl',
  sessionId: 's-1',
  sha256: 'a'.repeat(64),
  bytes: 10,
  format: 'pi-session-jsonl-v3' as const,
  profile: { sdkProfile: 'p', providerId: 'prov', modelId: 'm', skillPack: null, tools: ['bash'] },
};
const budgetEnd: RecoveryScript = { kind: 'fail', code: 'WORKER_BUDGET_EXHAUSTED', session };
const refusal = { status: 'failure' as const, code: 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE', detail: 'the base preparation was left incomplete' };

/** `refuseFrom`: the 1-based preparation from which the host refuses, `refusals` of them in a row. */
async function harness(t: { after(fn: () => Promise<void>): void }, options: { progress: boolean; refuseFrom: number; refusals: number }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-refused-start-charge-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(world);
  let version = 0;
  let prepared = 0;
  const scripts: RecoveryScript[] = [];
  const doubles = recoveryDoubles(dir, [], {
    world,
    onActivate: invocation => {
      const branch = /branch=(\S+)/.exec(invocation.prompt)?.[1];
      if (options.progress && branch) (world.refs ??= {})[branch] = String(++version).padStart(40, '0');
    },
    script: () => scripts.shift() ?? { kind: 'complete' },
    prepareRefusal: () => {
      prepared += 1;
      return prepared >= options.refuseFrom && prepared < options.refuseFrom + options.refusals ? refusal : undefined;
    },
  });
  const time = manualClock();
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: doubles.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  t.after(async () => {
    stop.abort();
    await running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3) as WorkView;
  const until = (predicate: () => Promise<boolean> | boolean, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  await time.sleeping();
  /** Lets the controller work `count` polling cycles. */
  const cycles = async (count: number) => {
    for (let i = 0; i < count; i++) {
      time.advance();
      await time.sleeping();
    }
  };
  return { control, doubles, scripts, work, until, cycles, prepared: () => prepared };
}

const counters = (work: WorkView) => [work.budget!.corrections.consumed, work.budget!.recoveries.consumed, work.budget!.continuations!.consumed];

test('a continuation whose start is refused by an automatic remedy is retried as an operational recovery behind a wait, the continuation unspent', async t => {
  const h = await harness(t, { progress: true, refuseFrom: 2, refusals: 1 });
  h.scripts.push(budgetEnd, { kind: 'complete' });
  await h.until(async () => (await h.work())?.pendingRecovery?.reason.startsWith('start-remedy:') ?? false, 'the refused continuation is requested again');
  const refused = await h.work();
  const pending = refused.pendingRecovery!;
  assert.equal(pending.kind, undefined, 'no continuation left pending: the next attempt is an operational recovery');
  assert.deepEqual([pending.waitSeconds, pending.attempt, Date.parse(pending.notBefore!) > Date.parse(pending.requestedAt)], [5, 0, true]);
  assert.deepEqual(counters(refused), [0, 0, 0], 'a refused continuation spends nothing');
  assert.equal(h.doubles.calls('activate').length, 1, 'the wait still runs: nothing started yet');

  h.doubles.jumpCalendar(60_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'the recovery ran');
  const after = await h.work();
  assert.deepEqual([after.execution!.charge!.kind, after.execution!.charge!.counter, after.execution!.charge!.state], ['recovery', 'recoveries', 'consumed']);
  assert.deepEqual(counters(after), [0, 1, 0], 'one recovery unit paid the retry; the continuation was never consumed');
  assert.equal(after.pendingRecovery, null);
});

test('automatic refusals in a row from a continuation spend one recovery per refused attempt and end in the exhausted recoveries, with no attempt until a grant', async t => {
  const h = await harness(t, { progress: true, refuseFrom: 2, refusals: 10 });
  h.scripts.push(budgetEnd);
  const exhausted = (work: WorkView) => work.impediments.some(item => item.code === 'RECOVERY_LIMIT_REACHED');
  await h.until(async () => {
    const work = await h.work();
    if (work?.pendingRecovery && !exhausted(work)) h.doubles.jumpCalendar(60_000);
    return work ? exhausted(work) : false;
  }, 'the recoveries are exhausted');
  const work = await h.work();
  assert.deepEqual(counters(work), [0, 3, 0], 'one recovery per refused attempt, the continuation unspent');
  assert.equal(h.prepared(), 1 + 4, 'the first start, the refused continuation and three refused recoveries');
  const before = h.prepared();
  h.doubles.jumpCalendar(3_600_000);
  await h.cycles(5);
  assert.equal(h.prepared(), before, 'no new attempt without a grant');

  const grant = await h.control.accept({
    request_id: 'grant-1',
    operation: 'grant',
    work_id: work.work_id,
    counter: 'recoveries',
    amount: 1,
    origin: 'local-cli',
  });
  assert.equal((grant as { outcome?: string }).outcome, 'accepted');
  await h.until(() => h.prepared() === before + 1, 'the granted recovery is attempted');
  assert.deepEqual(counters(await h.work()), [0, 4, 0], 'the granted unit paid the next refused attempt');
});

test('a refused start of an Execution charged as a recovery still spends its unit and waits', async t => {
  const h = await harness(t, { progress: false, refuseFrom: 2, refusals: 1 });
  h.scripts.push({ kind: 'fail', code: 'WORKER_INTERRUPTED' }, { kind: 'complete' });
  await h.until(async () => ((await h.work())?.budget?.recoveries.consumed ?? 0) === 1, 'the refused recovery spent its unit');
  const refused = await h.work();
  assert.deepEqual(counters(refused), [0, 1, 0]);
  assert.deepEqual([refused.pendingRecovery!.kind, refused.pendingRecovery!.waitSeconds, refused.pendingRecovery!.attempt], [undefined, 15, 1]);
  h.doubles.jumpCalendar(60_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'the second recovery ran');
  assert.deepEqual(counters(await h.work()), [0, 2, 0]);
});

test('a refused start of the first Execution (no charge) is retried as an operational recovery behind a wait', async t => {
  const h = await harness(t, { progress: false, refuseFrom: 1, refusals: 1 });
  await h.until(async () => (await h.work())?.pendingRecovery?.reason.startsWith('start-remedy:') ?? false, 'the refused start is requested again');
  const refused = await h.work();
  assert.deepEqual([refused.pendingRecovery!.waitSeconds, refused.pendingRecovery!.attempt], [5, 0]);
  assert.deepEqual(counters(refused), [0, 0, 0]);
  h.doubles.jumpCalendar(60_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'the recovery ran');
  const after = await h.work();
  assert.deepEqual([after.execution!.charge!.kind, ...counters(after)], ['recovery', 0, 1, 0]);
});

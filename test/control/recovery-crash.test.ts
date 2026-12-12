import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { openStore } from '../../src/control/durable/store.js';
import { recordPhaseEvent } from '../../src/control/durable/execution-phases.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { readHost, recoveryDoubles, type RecoveryScript, workerWritesSettled } from './recovery-doubles.js';
import { untilHolds } from '../runner/budget.js';

// The one real crash of the recovery mechanism: a REAL controller child process (Control + Pi Durable/SQLite + Records) is SIGKILLed with a
// tool call in flight and its doubled boot left active; a NEW Control boots on the same storage/Records and reconciles. The other cut points
// (reservation, spawn, receipt, local uncertainty, Question, preparation in flight, review round) are decisions over durable facts, proven
// as pure rules in recovery-rules and partial-review-recovery-rules. Doubled: Sandbox host (file-backed), Builder, credentials, GitHub. Not evidence
// of a VM/systemd/worker/model/GitHub.

async function crash(dir: string, mode: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./recovery-crash-child.js', import.meta.url)), dir, mode], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let output = '';
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on('data', (chunk: Buffer) => {
      output += chunk;
      if (output.includes('CUT')) child.kill('SIGKILL');
    });
    child.on('exit', (_code, signal) => (signal === 'SIGKILL' ? resolve() : reject(new Error(`child exited without crash: ${output}`))));
  });
}

async function reopen(t: { after(fn: () => Promise<void>): void }, dir: string, scripts: RecoveryScript[]) {
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const doubles = recoveryDoubles(dir, scripts, { world, capacity: 1 });
  const github = githubDoubles(world);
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
  const before = (await control.inspect({ kind: 'status' })) as ControlStatus;
  const stop = new AbortController();
  const running = control.run(stop.signal);
  let halted = false;
  const halt = async () => {
    if (!halted) {
      halted = true;
      stop.abort();
      return running;
    }
    return { kind: 'clean' };
  };
  t.after(async () => {
    await halt();
  });
  await time.sleeping();
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works;
  const work = async (number = 3) => (await works()).find(item => item.ticket.number === number) as WorkView;
  const until = async (predicate: () => Promise<boolean> | boolean, label: string) => {
    await untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  };
  return { control, doubles, before, works, work, until, halt, time };
}
const scratch = async (t: { after(fn: () => Promise<void>): void }) => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-recovery-crash-'));
  t.after(async () => {
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
};

test('a crash with a tool call in flight: the barrier is closed at boot; the survivor boot is stopped by the host BEFORE anything new; the Work comes back as ONE recovery after its wait, on the preserved checkout, with an explicit instruction', async t => {
  const dir = await scratch(t);
  await crash(dir, 'tool');
  const crashed = readHost(dir);
  const survivor = Object.entries(crashed.boots).find(([, state]) => state === 'active')![0];
  const logLength = crashed.log.length;
  const h = await reopen(t, dir, [{ kind: 'complete' }]);
  assert.deepEqual([h.before.dispatch, h.before.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED'], 'Pi Durable opens with the barrier closed');
  const after = readHost(dir).log.slice(logLength);
  assert.deepEqual(
    after.slice(0, 1).map(item => [item.kind, (item.detail as { boot: string }).boot]),
    [['stop', survivor]],
    'the first effect of the new owner stops the survivor',
  );
  assert.equal(readHost(dir).boots[survivor], 'stopped');
  let work = await h.work();
  const crashedExecution = work.execution!;
  assert.deepEqual(
    [crashedExecution.state, crashedExecution.end!.outcome, crashedExecution.end!.code, crashedExecution.end!.cessation, crashedExecution.slot.held],
    ['ended', 'failure', 'CONTROLLER_CRASH', 'confirmed', false],
  );
  const record = crashedExecution.recovery![0]!;
  assert.deepEqual(
    [record.trigger, record.found.state, record.cessation.result, record.cessation.basis, record.start.kind, record.decision],
    ['boot', 'started', 'confirmed', 'sandbox-stop', 'confirmed', 'operational-recovery'],
  );
  assert.notEqual(record.controllerRunId, crashedExecution.timing!.origin, 'the old run measured it; THIS run incorporated the evidence explicitly');
  assert.equal(crashedExecution.timing!.duration!.kind, 'lower-bound', 'the lost duration is never zero');
  assert.deepEqual([work.pendingRecovery!.waitSeconds, work.pendingRecovery!.attempt], [5, 0]);
  const status = (await h.control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.dispatch, status.recovery!.reconciled, status.recovery!.ceased, status.recovery!.unconfirmed], ['open', 1, 1, 0]);
  // The persisted wait holds: polling rounds and restarts do not anticipate it.
  for (let round = 0; round < 3; round++) {
    h.time.advance();
    await h.time.sleeping();
  }
  work = await h.work();
  assert.ok(work.dispatch.reasons.includes('RECOVERY_BACKOFF'));
  assert.equal(h.doubles.calls('activate').length, 1, 'only the crashed activation so far');
  h.doubles.jumpCalendar(60000);
  await h.until(
    async () => (await h.work()).execution?.slot.held === false && (await h.work()).execution?.executionId !== crashedExecution.executionId,
    'recovery Execution ended',
  );
  work = await h.work();
  const recovery = work.execution!;
  assert.deepEqual(
    [recovery.interruption, recovery.charge!.kind, recovery.charge!.state, work.budget!.recoveries.consumed],
    [{ previousExecutionId: crashedExecution.executionId, reason: 'OPERATIONAL_RECOVERY', code: 'CONTROLLER_CRASH' }, 'recovery', 'consumed', 1],
  );
  const activations = h.doubles.calls('activate');
  assert.equal(activations.length, 2);
  assert.equal((activations[1]!.detail as { bootActive: boolean }).bootActive, true);
  assert.notEqual((activations[1]!.detail as { boot: string }).boot, survivor, 'a NEW boot, never the survivor (not adopted)');
  assert.equal(readHost(dir).boots[survivor], 'stopped', 'the survivor ceased before the substitute started');
  const prompt = h.doubles.prompts.at(-1)!;
  assert.equal(prompt.phaseId, 'builder-recovery');
  // The boot ended uninspected: a loss, recovered by a substitute session (ADR 0011).
  assert.match(prompt.prompt, /NEVER repeat an effect of uncertain result/);
  assert.match(prompt.prompt, new RegExp(`lost-execution=${crashedExecution.executionId}`));
  assert.ok(
    h.doubles.calls('prepare').at(-1)!.detail && (h.doubles.calls('prepare').at(-1)!.detail as { reused: boolean }).reused,
    'the preserved environment/checkout is reused',
  );
  assert.deepEqual(
    [recovery.request.branch, recovery.request.baseCommit],
    [crashedExecution.request.branch, crashedExecution.request.baseCommit],
    'context preserved',
  );
  // A late start message of the OLD Execution (old opening) never changes the current reservation or charge.
  const consumed = work.budget!.recoveries.consumed;
  assert.deepEqual(await h.halt(), { kind: 'clean' });
  const store = await openStore(join(dir, 'control.sqlite'));
  try {
    assert.deepEqual(
      await recordPhaseEvent(store.session, work.work_id, crashedExecution.executionId, {
        phase: 'activate',
        event: { kind: 'activated' },
        start: {
          receipt: {
            workId: work.work_id,
            id: crashedExecution.start!.receiptId,
            executionId: crashedExecution.executionId,
            invocationId: crashedExecution.invocationId,
          },
          origin: null,
        },
      }),
      { kind: 'stale' },
    );
  } finally {
    await store.close();
  }
  const again = await reopen(t, dir, []);
  assert.equal((await again.work()).budget!.recoveries.consumed, consumed, 'restart/replay never re-charges');
  assert.equal(again.doubles.calls('activate').length, 2, 'a restart after the settled recovery launches nothing');
});

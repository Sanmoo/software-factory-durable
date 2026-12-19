import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { WorkView } from '../../src/control/types.js';
import { readHost, updateHost, type RecoveryScript } from './recovery-doubles.js';
import { removeLabel } from './doubles.js';
import { harness, idle } from './recovery-flow-harness.js';
import type { WorkerSessionRef } from '../../src/workers/index.js';

// Flow level: the Builder's provider failures (quota, credits, rate, recognized unavailability) wait for their recorded deadline and charge
// neither a Recovery nor a Reviewer attempt, before the first answer and after partial work; what the Operator must act on never repeats.
// Real Control + Pi Durable/SQLite + Records; doubled: the Sandbox host, the Builder, credentials and GitHub.

const quotaCode = 'WORKER_HARNESS_QUOTA_LIMIT';
const creditsCode = 'WORKER_HARNESS_CREDITS_EXHAUSTED';
const rateCode = 'WORKER_HARNESS_RATE_LIMIT';
const hour = 3600_000;
type Harness = Awaited<ReturnType<typeof harness>>;
const activations = (h: Harness) => h.current().doubles.calls('activate').length;
const waitsOf = (work: WorkView, event: string) => work.history.flatMap(item => (item.event === event && 'detail' in item ? [item.detail ?? ''] : []));
/** Moves the calendar of Control to `ms` away from the instant (the recorded deadlines come from the clock of the failure, which has no offset). */
const jumpTo = (h: Harness, instant: string, offsetMs: number) =>
  h.current().doubles.jumpCalendar(Date.parse(instant) + offsetMs - (Date.now() + readHost(h.dir).calendarOffsetMs));
const partial: WorkerSessionRef = {
  ref: 'r/boot-1/w-1/profile/sessions/s.jsonl',
  sessionId: 's-1',
  sha256: 'a'.repeat(64),
  bytes: 10,
  format: 'pi-session-jsonl-v3',
  profile: { sdkProfile: 'p', providerId: 'prov', modelId: 'm', skillPack: null, tools: ['bash'] },
};

test('a provider failure before the first answer and one after partial work wait for their deadline with no recovery unit at all', async t => {
  const h = await harness(t, { recoveryLimit: 0 });
  const resetsAt = new Date(Date.now() + 2 * hour).toISOString();
  await h.start([
    { kind: 'fail', code: rateCode, sessionAbsent: true, sdkError: 'overloaded' },
    { kind: 'fail', code: quotaCode, session: partial, quotaResetsAt: resetsAt },
    { kind: 'fail', code: creditsCode, session: partial },
    { kind: 'complete' },
  ]);
  const returns: [string, number][] = [
    [rateCode, 61_000],
    [quotaCode, 2 * hour + 1000],
    [creditsCode, hour + 1000],
  ];
  for (const [n, [code, jump]] of returns.entries()) {
    await idle(h, n + 1);
    const work = await h.work();
    assert.deepEqual(
      [work.execution!.end!.code, work.pendingRecovery, work.impediments, work.budget!.recoveries.consumed, work.queue.pending],
      [code, null, [], 0, true],
      `${code}: no recovery, no block`,
    );
    h.current().doubles.jumpCalendar(jump);
    await h.rounds(2);
  }
  await idle(h, 4);
  const work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.outcome, work.execution!.mode, work.budget!.recoveries.limit, work.budget!.recoveries.consumed, work.impediments],
    ['completed', 'recovery', 0, 0, []],
  );
  assert.equal(waitsOf(work, 'harness-rate-wait').length + waitsOf(work, 'harness-quota-wait').length, 3, 'each failure left one wait in the history');
});

test('provider waits go on past the normal number of attempts, never repeat at once and never reach the recovery limit', async t => {
  const h = await harness(t, { recoveryLimit: 1 });
  const fail = { kind: 'fail' as const, code: rateCode, sdkError: 'overloaded' as const };
  const scripts: RecoveryScript[] = [fail, fail, fail, fail, fail, fail, fail, fail, { kind: 'complete' }];
  await h.start(scripts);
  const expected = [60, 120, 240, 480, 960, 3600, 3600, 3600];
  for (const [n, seconds] of expected.entries()) {
    await idle(h, n + 1);
    const work = await h.work();
    const waits = waitsOf(work, 'harness-rate-wait');
    assert.match(waits.at(-1)!, new RegExp(`\\(${seconds} s, rate limit ${n + 1} in a row|source fixed-interval`), `wait ${n + 1}`);
    const deadline = work.bootDeferral!;
    assert.equal(deadline.waitSeconds, seconds, `the ${n + 1}th wait is ${seconds} s`);
    // Right before the deadline nothing starts; right after it the next one does.
    jumpTo(h, deadline.notBefore, -5000);
    await h.rounds(2);
    assert.equal(activations(h), n + 1, 'no repetition before the deadline');
    jumpTo(h, deadline.notBefore, 1000);
  }
  await idle(h, 9);
  const work = await h.work();
  assert.deepEqual([work.execution!.end!.outcome, work.budget!.recoveries.consumed, work.impediments], ['completed', 0, []]);
});

test('a wait whose boot cessation is not confirmed keeps the Slot and never starts a second Builder; the restart does not charge nor resume twice', async t => {
  const h = await harness(t, { issues: [3, 4] });
  const resetsAt = new Date(Date.now() + hour).toISOString();
  await h.start([{ kind: 'fail', code: quotaCode, session: partial, quotaResetsAt: resetsAt }, { kind: 'complete' }, { kind: 'complete' }], 'empty', {
    stuckBoots: [1],
  });
  await h.until(async () => (await h.work(3)).execution?.end?.code === quotaCode, 'the failure ended the Execution');
  h.current().doubles.jumpCalendar(2 * hour);
  await h.rounds(4);
  let work = await h.work(3);
  assert.deepEqual(
    [work.execution!.end!.cessation, work.execution!.slot.held, activations(h), work.budget!.recoveries.consumed],
    ['unconfirmed', true, 1, 0],
    'the protection of the Slot stays, and nothing starts in parallel (the capacity is one, the other Work waits too)',
  );
  assert.equal((await h.work(4)).execution, null, 'the other Work never started');
  // The restart reconciles it: the cessation is confirmed once the unit stops, the wait registers once and one resumption follows.
  await h.halt();
  updateHost(h.dir, state => {
    state.stuck = [];
  });
  await h.start([{ kind: 'complete' }, { kind: 'complete' }]);
  await h.until(
    async () => (await h.work(3)).execution?.end?.outcome === 'completed' && (await h.work(4)).execution?.end?.outcome === 'completed',
    'both done',
  );
  work = await h.work(3);
  assert.deepEqual([work.budget!.recoveries.consumed, work.execution!.interruption?.code], [0, quotaCode]);
  assert.equal(work.previousExecutions.filter(item => item.end?.code === quotaCode).length, 1, 'one failed Execution, one resumption');
  assert.equal(waitsOf(work, 'harness-quota-wait').length, 1, 'the wait is in the history once');
  const state = readHost(h.dir);
  assert.ok(Object.values(state.boots).every(boot => boot === 'stopped'));
});

test('the end of the authorization and the cancellation prevail over a provider wait: the Work never comes back at the deadline', async t => {
  const h = await harness(t, { issues: [3, 4] });
  const resetsAt = new Date(Date.now() + hour).toISOString();
  await h.start([{ kind: 'fail', code: quotaCode, quotaResetsAt: resetsAt }, { kind: 'complete' }, { kind: 'complete' }]);
  await idle(h, 1);
  const waiting = await h.work(3);
  assert.equal(waiting.queue.pending, true);
  // The authorization of ticket 3 ends (its label leaves) and ticket 4 is cancelled while the credential waits.
  removeLabel(h.remote.issues[0]!, 'ready-for-agent');
  const cancelled = await h.current().control.accept({ request_id: 'cancel-4', operation: 'cancel', work_id: (await h.work(4)).work_id, origin: 'local-cli' });
  assert.equal('outcome' in cancelled && cancelled.outcome, 'accepted');
  await h.until(async () => (await h.work(4)).result === 'cancelled', 'ticket 4 cancelled');
  h.current().doubles.jumpCalendar(2 * hour);
  await h.rounds(4);
  assert.equal(activations(h), 1, 'neither Work started at the deadline');
  const first = await h.work(3);
  assert.deepEqual([first.queue.pending, first.budget!.recoveries.consumed], [false, 0]);
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from './flow-storage.js';
import type { AdapterExecutionPorts, Control, ControlInput, ControlStatus, HistoryView, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Ticket 50 flow level (S): real Control + Pi Durable/SQLite + Records with the file-backed Sandbox host double of ticket 26. The Sandbox
// REFUSES a boot or a preparation (the codes of pilot 35: memory at boot, preserved disk check, seed conflict) exactly once. Doubled: Sandbox
// host, Builder, credentials, GitHub. Not evidence of a VM, of host memory, of a disk or of a model.
type Refusal = { status: 'failure' | 'indeterminate'; code: string; detail?: string };

async function harness(
  t: { after(fn: () => Promise<void>): void },
  refusals: {
    prepare?: Refusal[];
    start?: Refusal[];
    /** The Sandbox reconciliation port, for the periodic probe of an Unconfirmed start. */
    reconcile?: AdapterExecutionPorts['reconcile'];
    /** The host runtime inventory the owner is opened with (`empty` by default). */
    inventory?: 'empty' | 'unknown';
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-retry50-flow-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(world);
  const prepare = [...(refusals.prepare ?? [])],
    start = [...(refusals.start ?? [])];
  const doubles = recoveryDoubles(dir, [], {
    world,
    prepareRefusal: () => prepare.shift(),
    startRefusal: () => start.shift(),
    ...(refusals.reconcile ? { reconcile: refusals.reconcile } : {}),
  });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open(inventory: 'empty' | 'unknown' = refusals.inventory ?? 'empty') {
    const time = manualClock();
    const control: Control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: inventory,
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
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function halt() {
    current.stop.abort();
    await current.running;
  }
  /** Stops the owner (as a controller restart of the pilot) and opens a new one on the same storage: boot reconciliation runs. */
  async function restart(inventory?: 'empty' | 'unknown') {
    await halt();
    await open(inventory);
  }
  await open();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const control = {
    inspect: (query: Parameters<Control['inspect']>[0]) => current.control.inspect(query),
    accept: (input: ControlInput) => current.control.accept(input),
  };
  const time = {
    isSleeping: () => current.time.isSleeping(),
    advance: () => current.time.advance(),
    sleeping: () => current.time.sleeping(),
    monotonic: () => current.time.clock.monotonic(),
  };
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3) as WorkView;
  const show = async (work_id: string) => (await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const status = async () => (await control.inspect({ kind: 'status' })) as ControlStatus;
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
  const accept = (input: ControlInput) => control.accept(input);
  const retry = (work_id: string, code: string, request_id: string, remedy?: 'recreate-artifact-seed') =>
    accept({ request_id, operation: 'resume', work_id, retry_blocked_start: code, ...(remedy ? { remedy } : {}), origin: 'local-cli' });
  const blocked = async () => {
    await until(async () => (await work())?.impediments.some(item => item.code === 'RECOVERY_BLOCKED') ?? false, 'blocked');
    return work();
  };
  return { control, doubles, work, show, status, until, accept, retry, blocked, halt, restart, time };
}
/** Advances the manual poller clock by one 60 s cycle, waiting until the controller sleeps again (the cycle's passes finished). */
async function advanceCycle(h: Awaited<ReturnType<typeof harness>>) {
  await h.time.sleeping();
  h.time.advance();
  await h.time.sleeping();
}

/** Advances cycles until the poller clock reaches `targetMs`, so a probe due on it has run. */
async function advanceUntil(h: Awaited<ReturnType<typeof harness>>, targetMs: number) {
  while (h.time.monotonic() < targetMs) await advanceCycle(h);
}
const outcome = (receipt: unknown) => {
  const value = receipt as { outcome?: string; reason?: string | null };
  return [value.outcome, value.reason];
};

test('AC1: lack of memory at boot returns the Work to its queue behind a capacity wait, Slot freed, nothing charged, then it starts', async t => {
  const h = await harness(t, { start: [{ status: 'failure', code: 'INSUFFICIENT_MEMORY_FOR_BOOT' }] });
  await h.until(async () => Boolean((await h.work())?.bootDeferral), 'capacity wait');
  let work = await h.work();
  const refused = work.execution!;
  assert.deepEqual(
    [refused.state, refused.start, refused.slot.held, refused.held!.code, refused.charge?.state === 'consumed'],
    ['released', null, false, 'START_INSUFFICIENT_MEMORY_FOR_BOOT', false],
    'proven non-start: Slot freed, nothing consumed',
  );
  assert.deepEqual(
    [work.bootDeferral!.code, work.bootDeferral!.waitSeconds, work.bootDeferral!.attempt, work.queue.pending],
    ['START_INSUFFICIENT_MEMORY_FOR_BOOT', 15, 0, true],
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
    'never blocked',
  );
  assert.deepEqual([work.pendingRecovery, work.budget!.recoveries.consumed], [null, 0], 'no recovery is requested or charged when nothing started');
  assert.ok(work.dispatch.reasons.includes('BOOT_CAPACITY_WAIT'), 'the wait is visible');
  assert.deepEqual(
    refused.recovery!.map(item => [item.trigger, item.decision, item.cessation.result]),
    [['start-refused', 'requeued', 'confirmed']],
  );
  assert.ok(work.history.some(item => item.event === 'boot-deferred'));
  assert.equal(h.doubles.calls('start-refused').length, 1);
  h.doubles.jumpCalendar(20_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'started after the wait');
  work = await h.work();
  assert.deepEqual(
    [h.doubles.calls('activate').length, work.bootDeferral, work.budget!.recoveries.consumed, work.execution!.charge?.kind ?? 'none'],
    [1, null, 0, 'none'],
    'one activation; the wait ended with the operational boot; no recovery unit',
  );
});

test('AC2: another boot refusal blocks at once (Slot freed); only the exact code is retried, audited and deduplicated, through ONE operational recovery', async t => {
  const code = 'START_CHECKOUT_INVALID';
  const h = await harness(t, { start: [{ status: 'failure', code: 'CHECKOUT_INVALID' }] });
  const work = await h.blocked();
  const execution = work.execution!;
  assert.deepEqual(
    [execution.state, execution.slot.held, execution.blockedStart!.code, execution.blockedStart!.cessation, execution.blockedStart!.retry],
    ['released', false, code, 'confirmed', null],
    'cessation confirmed by the returned refusal; no controller restart needed',
  );
  const action = (await h.show(work.work_id)).work.limits.actions.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(action.nextStep.includes(`factory resume ${work.work_id} --retry-blocked-start ${code} --request-id <id>`), action.nextStep);

  assert.deepEqual(outcome(await h.accept({ request_id: 'r50-plain', operation: 'resume', work_id: work.work_id, origin: 'local-cli' })), [
    'not-applied',
    'NOTHING_TO_RESUME',
  ]);
  assert.deepEqual(outcome(await h.retry(work.work_id, 'START_PRESERVED_DISK_CHECK_REQUIRED', 'r50-wrong')), ['not-applied', 'BLOCKED_CODE_MISMATCH']);
  assert.deepEqual(outcome(await h.retry(work.work_id, code, 'r50-remedy', 'recreate-artifact-seed')), ['not-applied', 'REMEDY_NOT_APPLICABLE']);
  assert.deepEqual(outcome(await h.retry('11111111-2222-4333-8444-555555555555', code, 'r50-unknown')), ['not-applied', 'WORK_NOT_FOUND']);
  assert.equal((await h.work()).pendingRecovery, null, 'refusals change nothing');

  const receipt = await h.retry(work.work_id, code, 'r50-accept');
  assert.deepEqual(receipt, {
    kind: 'durable',
    request_id: 'r50-accept',
    operation: 'resume',
    work_id: work.work_id,
    outcome: 'accepted',
    reason: null,
    created: null,
  });
  assert.deepEqual(await h.retry(work.work_id, code, 'r50-accept'), receipt, 'replay returns the recorded receipt');
  assert.deepEqual(await h.retry(work.work_id, 'START_PRESERVED_DISK_CHECK_REQUIRED', 'r50-accept'), { kind: 'refused', code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(outcome(await h.retry(work.work_id, code, 'r50-again')), ['already-satisfied', 'BLOCKED_START_ALREADY_RETRIED']);

  let after = await h.work();
  const decision = after.execution!.blockedStart!.retry!;
  assert.deepEqual(
    [decision.request_id, decision.operator, decision.code, decision.remedy, decision.recoveryRequest],
    ['r50-accept', { kind: 'local-administrator' }, code, null, 'requested'],
  );
  assert.equal(
    after.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
  );
  assert.deepEqual([after.pendingRecovery!.waitSeconds, after.pendingRecovery!.reason, after.queue.pending], [5, `operator-retry:${code}`, true]);
  assert.deepEqual(
    after.history.filter(item => item.event === 'blocked-start-retried').map(item => ('detail' in item ? item.detail : null)),
    [`r50-accept:${code}`],
  );
  assert.equal(h.doubles.calls('activate').length, 0, 'accepting launches nothing; the persisted wait still runs');

  h.doubles.jumpCalendar(60_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'recovery ran');
  after = await h.work();
  assert.deepEqual(
    [h.doubles.calls('start').length, after.execution!.charge!.kind, after.budget!.recoveries.consumed, after.pendingRecovery],
    [1, 'recovery', 1, null],
    'the Work came back through the ordinary operational recovery (one unit)',
  );

  // Ticket 29 inspection: the chain and the Execution's correlated history show the refusal and the decision.
  const chained = (await h.show(work.work_id)).chain.executions.find(item => item.executionId === execution.executionId)!;
  assert.deepEqual([chained.blockedStart!.state, chained.blockedStart!.retry!.request_id], ['retried', 'r50-accept']);
  const history = (await h.control.inspect({ kind: 'history', work_id: work.work_id, execution: execution.executionId, limit: 200 })) as HistoryView;
  assert.equal(history.entries.filter(item => item.entry.event === 'blocked-start-retried').length, 1);
});

test('AC5: a seed conflict shows the divergent file; the operator decision recreates that seed in the next preparation only', async t => {
  const detail = 'factory/skill-pack/factory-skills-v4/skills/tdd/SKILL.md';
  const code = 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT';
  const h = await harness(t, { prepare: [{ status: 'failure', code: 'ARTIFACT_SEED_VERSION_CONFLICT', detail }] });
  const work = await h.blocked();
  assert.deepEqual([work.execution!.held!.detail, work.execution!.blockedStart!.detail, work.execution!.slot.held], [detail, detail, false]);
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(detail) && impediment.nextStep.includes('--remedy recreate-artifact-seed'), impediment.nextStep);

  assert.deepEqual(outcome(await h.retry(work.work_id, code, 'r50-seed', 'recreate-artifact-seed')), ['accepted', null]);
  let after = await h.work();
  assert.deepEqual(after.startRemedy && [after.startRemedy.remedy, after.startRemedy.seeds, after.startRemedy.request_id], [
    'recreate-artifact-seed',
    ['factory/skill-pack/factory-skills-v4'],
    'r50-seed',
  ]);
  h.doubles.jumpCalendar(60_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'recovery ran');
  after = await h.work();
  const prepares = h.doubles.calls('prepare').map(item => (item.detail as { recreateSeeds: string[] | null }).recreateSeeds);
  assert.deepEqual(prepares, [null, ['factory/skill-pack/factory-skills-v4']], 'only the preparation after the decision recreates the seed');
  assert.equal(after.startRemedy, null, 'the remedy is consumed by that preparation');
  const applied = after.history.filter(item => item.event === 'start-remedy-applied').map(item => ('detail' in item ? item.detail : null));
  assert.deepEqual(applied, [
    'r50-seed:recreate-artifact-seed:factory/skill-pack/factory-skills-v4->factory/skill-pack/factory-skills-v4.divergent-20261119t100000z',
  ]);
});

test('a MicroVM start the service refused blocks at once with the Slot freed, and show names the line of the error', async t => {
  const detail = 'usage: Unknown options: --tags, {"a":"b"}';
  const h = await harness(t, { start: [{ status: 'failure', code: 'MICROVM_START_REFUSED', detail }] });
  const work = await h.blocked();
  assert.deepEqual(
    [work.execution!.slot.held, work.execution!.blockedStart!.code, work.execution!.blockedStart!.detail],
    [false, 'START_MICROVM_START_REFUSED', detail],
  );
  const impediment = (await h.show(work.work_id)).work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(detail) && impediment.nextStep.includes('--retry-blocked-start'), impediment.nextStep);
});

test('a start refused for its checkout credential shows the cause in the blocked start, the block and status, and its retry still matches the code', async t => {
  const code = 'START_CHECKOUT_CREDENTIAL_UNAVAILABLE';
  const detail = 'GITHUB_RATE_LIMITED HTTP 429: API rate limit exceeded';
  const h = await harness(t, { start: [{ status: 'failure', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail }] });
  const work = await h.blocked();
  assert.deepEqual([work.execution!.blockedStart!.code, work.execution!.blockedStart!.detail], [code, detail]);
  const impediment = (await h.show(work.work_id)).work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`${code} (${detail})`) && impediment.nextStep.includes(`--retry-blocked-start ${code}`), impediment.nextStep);
  assert.deepEqual(outcome(await h.retry(work.work_id, code, 'r50-credential')), ['accepted', null]);
});

test('AC2: an indeterminate refusal is never settled live (host evidence first): the hold keeps its Slot and no retry is accepted', async t => {
  const h = await harness(t, { prepare: [{ status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_INCOMPLETE' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held');
  const work = await h.work();
  assert.deepEqual([work.execution!.slot.held, work.execution!.blockedStart ?? null], [true, null]);
  assert.deepEqual(outcome(await h.retry(work.work_id, 'PREPARE_ENVIRONMENT_PREPARATION_INCOMPLETE', 'r50-held')), ['not-applied', 'RECOVERY_NOT_BLOCKED']);
});

test('an unconfirmed start keeps the Hold and its Slot; the phase held shows the probe step that proves the Sandbox did not start, the restart only as the resource', async t => {
  const h = await harness(t, { start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED', detail: 'the service gave no readable answer' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  const work = await h.work();
  const execution = work.execution!;
  assert.deepEqual(
    [execution.state, execution.slot.held, execution.held!.code, execution.held!.phase],
    ['held', true, 'START_SANDBOX_START_UNCONFIRMED', 'prepared'],
    'the answer the adapter never gave leaves the start unconfirmed, under a Hold that still occupies the Slot',
  );
  const listed = ((await h.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3)!;
  assert.deepEqual(
    listed.phase,
    { code: 'held', waitingFor: 'held:START_SANDBOX_START_UNCONFIRMED', nextStep: execution.held!.nextStep },
    'the phase held shows the Hold the refusal recorded, not awaiting-readiness',
  );
  assert.match(listed.phase.nextStep!, /the Slot stays occupied until the adapter answers again and its inventory proves that the Sandbox did not start/);
  assert.match(listed.phase.nextStep!, /probes this every 5 minutes and, once proven, releases the Slot by itself/);
  assert.match(listed.phase.nextStep!, /Only if the Hold persists .*restart the controller \(`factory run`, or its service\)/);
  assert.deepEqual((await h.show(work.work_id)).chain.phase, listed.phase, 'list and show give the same held phase');
  assert.deepEqual([h.doubles.calls('activate').length, work.budget!.recoveries.consumed, work.pendingRecovery], [0, 0, null]);
});

test('AC1/AC2 after a restart (pilot 35 state): held refusals of an earlier controller are settled by the boot reconciliation the same way', async t => {
  // `indeterminate` keeps the live hold with its Slot, exactly like every START_/PREPARE_ refusal before this ticket (#124, #126).
  const h = await harness(t, { start: [{ status: 'indeterminate', code: 'INSUFFICIENT_MEMORY_FOR_BOOT' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  assert.equal((await h.work()).execution!.slot.held, true);
  await h.restart();
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.state, work.execution!.slot.held, work.bootDeferral?.waitSeconds, work.impediments.some(item => item.code === 'RECOVERY_BLOCKED')],
    ['released', false, 15, false],
    'capacity: back to the queue behind its wait, never blocked',
  );
  assert.deepEqual(
    work.execution!.recovery!.map(item => [item.trigger, item.decision]),
    [['boot', 'requeued']],
  );

  const assets = await harness(t, { start: [{ status: 'indeterminate', code: 'CHECKOUT_INVALID' }] });
  await assets.until(async () => (await assets.work())?.execution?.state === 'held', 'held');
  await assets.restart();
  work = await assets.work();
  assert.deepEqual([work.execution!.blockedStart!.code, work.execution!.blockedStart!.cessation], ['START_CHECKOUT_INVALID', 'confirmed']);
  assert.deepEqual(outcome(await assets.retry(work.work_id, 'START_CHECKOUT_INVALID', 'r50-restart')), ['accepted', null]);
});

test('a restart that proves an unconfirmed start absent returns the Work to the queue behind the capacity wait, nothing charged, and the boot retries by itself', async t => {
  const code = 'START_SANDBOX_START_UNCONFIRMED';
  const h = await harness(t, { start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  let work = await h.work();
  assert.deepEqual([work.execution!.held?.code, work.execution!.slot.held, work.bootDeferral ?? null], [code, true, null]);
  await h.restart();
  work = await h.work();
  const released = work.execution!;
  assert.deepEqual([released.state, released.slot.held, released.held?.code], ['released', false, code], 'the Slot is freed with the Hold code kept');
  assert.deepEqual(
    [work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.attempt, work.bootDeferral?.unconfirmedStarts, work.queue.pending],
    [code, 15, 0, 1, true],
    'the capacity wait carries the Hold code and the Work keeps its place in the queue',
  );
  assert.deepEqual(
    [work.pendingRecovery, work.budget!.recoveries.consumed, work.budget!.corrections.consumed, work.budget!.continuations?.consumed],
    [null, 0, 0, 0],
    'nothing charged and the budget intact',
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
    'never blocked',
  );
  assert.ok(work.dispatch.reasons.includes('BOOT_CAPACITY_WAIT'), 'the wait is visible in dispatch');
  assert.deepEqual(
    released.recovery!.map(item => [item.trigger, item.decision, item.cessation.result, item.code]),
    [['boot', 'requeued', 'confirmed', code]],
  );
  const deferred = work.history.find(item => item.event === 'boot-deferred');
  assert.ok(
    deferred && 'detail' in deferred && deferred.detail.includes(code) && deferred.detail.includes('nothing charged'),
    'the history says nothing charged',
  );
  h.doubles.jumpCalendar(20_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'booted again after the wait');
  work = await h.work();
  assert.deepEqual([h.doubles.calls('activate').length, work.bootDeferral, work.budget!.recoveries.consumed], [1, null, 0], 'the boot was retried by itself');
});

test('the same restart settlement holds for a MicroVM start left unconfirmed', async t => {
  const code = 'START_MICROVM_START_UNCONFIRMED';
  const h = await harness(t, { start: [{ status: 'indeterminate', code: 'MICROVM_START_UNCONFIRMED' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  assert.equal((await h.work()).execution!.held?.code, code);
  await h.restart();
  const work = await h.work();
  assert.deepEqual([work.execution!.state, work.execution!.slot.held, work.execution!.held?.code], ['released', false, code]);
  assert.deepEqual([work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.unconfirmedStarts], [code, 15, 1]);
  assert.deepEqual([work.pendingRecovery, work.budget!.recoveries.consumed, work.impediments.some(item => item.code === 'RECOVERY_BLOCKED')], [null, 0, false]);
  assert.ok(work.history.some(item => item.event === 'boot-deferred' && item.detail.includes('nothing charged')));
});

test('the third unconfirmed start in a row blocks with the refused-start path, and a capacity wait starts the count over', async t => {
  const unconfirmed = 'START_SANDBOX_START_UNCONFIRMED';
  const capacity = 'START_INSUFFICIENT_MEMORY_FOR_BOOT';
  const refusal = { status: 'indeterminate' as const, code: 'SANDBOX_START_UNCONFIRMED' };

  const h = await harness(t, { start: [refusal, refusal, refusal] });
  const waitAfterRestart = async (waits: number, waitSeconds: number) => {
    await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
    await h.restart();
    const work = await h.work();
    assert.deepEqual([work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.unconfirmedStarts], [unconfirmed, waitSeconds, waits]);
    assert.equal(
      work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
      false,
    );
    h.doubles.jumpCalendar((waitSeconds + 5) * 1000);
  };
  await waitAfterRestart(1, 15);
  await waitAfterRestart(2, 60);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'the third Hold');
  await h.restart();
  const blocked = await h.work();
  assert.deepEqual([blocked.execution!.state, blocked.execution!.slot.held, blocked.execution!.held?.code], ['released', false, unconfirmed]);
  assert.deepEqual(
    [blocked.execution!.blockedStart?.code, blocked.execution!.blockedStart?.cessation, blocked.execution!.blockedStart?.retry],
    [unconfirmed, 'confirmed', null],
  );
  const impediment = blocked.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`factory resume ${blocked.work_id} --retry-blocked-start ${unconfirmed} --request-id <id>`), impediment.nextStep);
  assert.deepEqual([blocked.pendingRecovery, blocked.budget!.recoveries.consumed, h.doubles.calls('activate').length], [null, 0, 0]);

  const reset = await harness(t, {
    start: [refusal, { status: 'failure', code: 'INSUFFICIENT_MEMORY_FOR_BOOT' }, refusal],
  });
  await reset.until(async () => (await reset.work())?.execution?.state === 'held', 'held');
  await reset.restart();
  let work = await reset.work();
  assert.deepEqual([work.bootDeferral?.code, work.bootDeferral?.unconfirmedStarts], [unconfirmed, 1]);
  reset.doubles.jumpCalendar(20_000);
  await reset.until(async () => (await reset.work())?.bootDeferral?.code === capacity, 'capacity wait');
  work = await reset.work();
  assert.deepEqual([work.bootDeferral?.attempt, work.bootDeferral?.unconfirmedStarts ?? null], [1, null], 'another code leaves no unconfirmed count');
  reset.doubles.jumpCalendar(70_000);
  await reset.until(async () => (await reset.work())?.execution?.state === 'held', 'held again');
  await reset.restart();
  work = await reset.work();
  assert.deepEqual(
    [work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.attempt, work.bootDeferral?.unconfirmedStarts],
    [unconfirmed, 15, 0, 1],
    'the wait with another code zeroed the count and the wait run',
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
  );
  assert.equal(work.execution?.blockedStart ?? null, null);
  reset.doubles.jumpCalendar(20_000);
  await reset.until(async () => (await reset.work()).execution?.end?.outcome === 'completed', 'booted again');
});

test('a start the restart cannot close keeps the Hold and the Slot', async t => {
  const code = 'START_SANDBOX_START_UNCONFIRMED';
  const h = await harness(t, { start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }] });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  // The adapter inventory neither proved the Sandbox absent nor closed the start: the observation stays indeterminate.
  h.doubles.sandbox.observe = async () => ({ condition: 'indeterminate', cessationConfirmed: false });
  await h.restart();
  const work = await h.work();
  assert.deepEqual([work.execution!.state, work.execution!.slot.held, work.execution!.held?.code], ['held', true, code]);
  assert.equal(work.bootDeferral ?? null, null, 'no capacity wait without the proof');
  assert.equal(work.execution!.blockedStart ?? null, null, 'no refused-start block without the proof');
  assert.ok(work.impediments.some(item => item.code === 'RECOVERY_CESSATION_UNCONFIRMED'));
  assert.deepEqual([work.pendingRecovery, work.budget!.recoveries.consumed], [null, 0]);
});

/** A Reconciliation port answer closing the unanswered start of every requested Work, as the adapter's probe does when nothing runs. */
const closures = (input: { workIds: readonly string[] }) => ({
  status: 'probed' as const,
  at: new Date().toISOString(),
  proven: true,
  closed: input.workIds.map(workId => ({ environment: 'env-1', boot: 'boot-1', workId })),
});
/** `closed`: whether the adapter's probe proved the absence (the sandbox observe confirms the stopped record only after it). */
const observeAfterProbe = (h: Awaited<ReturnType<typeof harness>>, closed: () => boolean) => {
  h.doubles.sandbox.observe = async () =>
    closed() ? { condition: 'stopped', cessationConfirmed: true } : { condition: 'indeterminate', cessationConfirmed: false };
};

test('the periodic probe frees the Slot of an Unconfirmed start proven absent, without restart or resume, behind the capacity wait', async t => {
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  let closed = false;
  const h = await harness(t, {
    start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }],
    reconcile: async input => {
      calls.push(input);
      closed = true;
      return closures(input);
    },
  });
  observeAfterProbe(h, () => closed);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  let work = await h.work();
  const heldExecutionId = work.execution!.executionId;
  assert.deepEqual([work.execution!.held?.code, work.execution!.slot.held, work.bootDeferral ?? null], ['START_SANDBOX_START_UNCONFIRMED', true, null]);
  await advanceUntil(h, 240_000);
  assert.equal(calls.length, 0, 'no inventory call before the 5 min probe');
  assert.equal((await h.work()).execution!.state, 'held', 'the Hold stays until the probe');
  await advanceUntil(h, 300_000);
  assert.equal(calls.length, 1, 'the probe ran at 5 min');
  assert.deepEqual(calls[0], { adapter: 'sandbox', workIds: [work.work_id] });
  work = await h.work();
  const released = work.execution!;
  assert.equal(released.executionId, heldExecutionId, 'the same held Execution settled, without a controller restart');
  assert.deepEqual([released.state, released.slot.held, released.held?.code], ['released', false, 'START_SANDBOX_START_UNCONFIRMED']);
  assert.deepEqual(
    [work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.attempt, work.bootDeferral?.unconfirmedStarts, work.queue.pending],
    ['START_SANDBOX_START_UNCONFIRMED', 15, 0, 1, true],
    'back to the queue behind the capacity wait, nothing charged and no recovery requested',
  );
  assert.deepEqual(
    [work.pendingRecovery, work.budget!.recoveries.consumed, work.budget!.corrections.consumed, h.doubles.calls('activate').length],
    [null, 0, 0, 0],
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
  );
  assert.equal(released.blockedStart ?? null, null);
  assert.deepEqual(
    released.recovery!.map(item => [item.trigger, item.decision, item.cessation.result, item.code]),
    [['probe', 'requeued', 'confirmed', 'START_SANDBOX_START_UNCONFIRMED']],
  );
  const probed = work.history.filter(item => item.event === 'unconfirmed-start-probed');
  assert.equal(probed.length, 1, 'the history records the probe that proved the absence');
  assert.ok(probed[0]!.detail.includes('START_SANDBOX_START_UNCONFIRMED') && probed[0]!.detail.includes('nothing charged'), probed[0]!.detail);
  assert.ok(work.history.some(item => item.event === 'execution-reconciled' && item.executionId === heldExecutionId));
  assert.equal((await h.status()).slots.held, 0, 'the Slot is free');
  assert.equal(h.doubles.calls('stop').length, 0, 'the probe stopped nothing: it proved the absence and only observed');
  h.doubles.jumpCalendar(20_000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'the boot retried after the capacity wait');
  work = await h.work();
  assert.deepEqual([h.doubles.calls('activate').length, work.bootDeferral, work.budget!.recoveries.consumed], [1, null, 0], 'one boot, nothing charged');
  assert.equal(calls.length, 1, 'no inventory call again without an Unconfirmed start Hold');
});

test('a probe whose adapter did not close the start of the Work leaves its Hold unproven and probes it again, recording no proof', async t => {
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  let closed = false;
  const answers = ['not-closed', 'closed'];
  const h = await harness(t, {
    start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }],
    reconcile: async input => {
      calls.push(input);
      if (answers.shift() === 'closed') {
        closed = true;
        return closures(input);
      }
      // The inventory proved the absence, but the boot record of this Work could not be closed: only another Work's start was.
      return { ...closures(input), closed: [{ environment: 'env-2', boot: 'boot-2', workId: 'another-work' }] };
    },
  });
  observeAfterProbe(h, () => closed);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  const heldExecutionId = (await h.work()).execution!.executionId;
  await advanceUntil(h, 300_000);
  assert.equal(calls.length, 1, 'the first probe ran');
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.state, work.execution!.slot.held, work.execution!.held?.code, work.bootDeferral ?? null, work.execution!.recovery ?? []],
    ['held', true, 'START_SANDBOX_START_UNCONFIRMED', null, []],
    'the Work whose start was not closed is not settled: the Hold stays an Unconfirmed start',
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_CESSATION_UNCONFIRMED'),
    false,
    'no cessation impediment turns the Hold into one that is no longer probed',
  );
  assert.equal(
    work.history.some(item => item.event === 'unconfirmed-start-probed'),
    false,
    'no proof is recorded without a settlement it led to',
  );
  await advanceUntil(h, 600_000);
  assert.equal(calls.length, 2, 'the Hold is probed again on the next probe');
  work = await h.work();
  assert.deepEqual([work.execution!.executionId, work.execution!.state, work.execution!.slot.held], [heldExecutionId, 'released', false]);
  assert.equal(work.history.filter(item => item.event === 'unconfirmed-start-probed').length, 1, 'the proof is recorded once, with the settlement');
});

test('a probe whose adapter does not answer leaves the Hold intact and tries again on the next probe', async t => {
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  let closed = false;
  const answers: ('throw' | 'unavailable' | 'probed')[] = ['throw', 'unavailable', 'probed'];
  const h = await harness(t, {
    start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }],
    reconcile: async input => {
      calls.push(input);
      const answer = answers.shift();
      if (answer === 'throw') throw new Error('SANDBOX_INVENTORY_UNAVAILABLE');
      if (answer === 'unavailable') return { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'unreachable' };
      closed = true;
      return closures(input);
    },
  });
  observeAfterProbe(h, () => closed);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  const heldExecutionId = (await h.work()).execution!.executionId;
  await advanceUntil(h, 300_000);
  assert.equal(calls.length, 1);
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.state, work.execution!.slot.held, work.bootDeferral ?? null],
    ['held', true, null],
    'the adapter threw: the Hold is intact',
  );
  assert.equal(
    work.history.some(item => item.event === 'unconfirmed-start-probed'),
    false,
  );
  await advanceUntil(h, 600_000);
  assert.equal(calls.length, 2);
  work = await h.work();
  assert.deepEqual([work.execution!.state, work.execution!.slot.held], ['held', true], 'the adapter unavailable: the Hold is intact');
  await advanceUntil(h, 900_000);
  assert.equal(calls.length, 3);
  work = await h.work();
  assert.equal(work.execution!.executionId, heldExecutionId, 'still the same held Execution');
  assert.deepEqual([work.execution!.state, work.execution!.slot.held, work.bootDeferral?.unconfirmedStarts], ['released', false, 1]);
  assert.deepEqual(
    work.execution!.recovery!.map(item => [item.trigger, item.decision]),
    [['probe', 'requeued']],
  );
});

test('without an Unconfirmed start Hold no inventory call is ever made', async t => {
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  const h = await harness(t, {
    // An indeterminate refusal that is NOT an Unconfirmed start (its code does not end in START_UNCONFIRMED): its Hold waits for a restart.
    start: [{ status: 'indeterminate', code: 'BOOT_OPERATIONAL_STATE_UNCONFIRMED' }],
    reconcile: async input => {
      calls.push(input);
      return closures(input);
    },
  });
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'a Hold of another code');
  const held = (await h.work()).execution!;
  assert.equal(held.held?.code, 'START_BOOT_OPERATIONAL_STATE_UNCONFIRMED');
  await advanceUntil(h, 900_000);
  assert.equal(calls.length, 0, 'no probe inventory without an Unconfirmed start Hold');
  assert.deepEqual([(await h.work()).execution!.state, held.slot.held], ['held', true]);
});

test('a probe that proves the absence does not open a closed dispatch barrier, and frees the Slot and puts the Work on the capacity wait', async t => {
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  let closed = false;
  const h = await harness(t, {
    start: [{ status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' }],
    reconcile: async input => {
      calls.push(input);
      closed = true;
      return closures(input);
    },
  });
  observeAfterProbe(h, () => closed);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'held with its Slot');
  await h.halt();
  // A new owner on the same storage whose host inventory is UNKNOWN: the boot reconciliation does not run and dispatch stays closed.
  await h.restart('unknown');
  const before = await h.status();
  assert.deepEqual([before.dispatch, before.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED']);
  await advanceUntil(h, 300_000);
  assert.equal(calls.length, 1, 'the probe runs with the controller up whatever the dispatch barrier');
  const work = await h.work();
  assert.deepEqual([work.execution!.state, work.execution!.slot.held, work.bootDeferral?.unconfirmedStarts], ['released', false, 1]);
  const after = await h.status();
  assert.deepEqual([after.dispatch, after.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED'], 'the probe never opens the dispatch barrier');
  assert.equal(after.slots.held, 0);
});

test('the third Unconfirmed start proved absent by the probe blocks with RECOVERY_BLOCKED and the explicit retry, as the restart does', async t => {
  const refusal: Refusal = { status: 'indeterminate', code: 'SANDBOX_START_UNCONFIRMED' };
  const calls: { adapter: string; workIds: readonly string[] }[] = [];
  let closed = false;
  const h = await harness(t, {
    start: [refusal, refusal, refusal],
    reconcile: async input => {
      calls.push(input);
      closed = true;
      return closures(input);
    },
  });
  observeAfterProbe(h, () => closed);
  const settle = async (n: number, waitSeconds: number) => {
    await h.until(async () => (await h.work())?.execution?.state === 'held', `Hold ${n}`);
    await advanceUntil(h, 300_000 * n);
    assert.equal(calls.length, n);
    const work = await h.work();
    assert.deepEqual(
      [work.bootDeferral?.code, work.bootDeferral?.waitSeconds, work.bootDeferral?.unconfirmedStarts],
      ['START_SANDBOX_START_UNCONFIRMED', waitSeconds, n],
    );
    assert.equal(
      work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
      false,
    );
    h.doubles.jumpCalendar((waitSeconds + 5) * 1000);
  };
  await settle(1, 15);
  await settle(2, 60);
  await h.until(async () => (await h.work())?.execution?.state === 'held', 'Hold 3');
  await advanceUntil(h, 900_000);
  assert.equal(calls.length, 3);
  const blocked = await h.work();
  assert.deepEqual(
    [blocked.execution!.state, blocked.execution!.slot.held, blocked.execution!.held?.code],
    ['released', false, 'START_SANDBOX_START_UNCONFIRMED'],
  );
  assert.deepEqual(
    [blocked.execution!.blockedStart?.code, blocked.execution!.blockedStart?.cessation, blocked.execution!.blockedStart?.retry],
    ['START_SANDBOX_START_UNCONFIRMED', 'confirmed', null],
  );
  const impediment = blocked.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`factory resume ${blocked.work_id} --retry-blocked-start START_SANDBOX_START_UNCONFIRMED`), impediment.nextStep);
  assert.deepEqual([blocked.pendingRecovery, blocked.budget!.recoveries.consumed, h.doubles.calls('activate').length], [null, 0, 0]);
  assert.equal(blocked.history.filter(item => item.event === 'unconfirmed-start-probed').length, 3);
});

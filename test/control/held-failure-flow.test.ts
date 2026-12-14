import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, ShowView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, updateHost, workerWritesSettled } from './recovery-doubles.js';

// An unexpected failure after the boot and before the Builder activation: the dispatch revalidation throws (its own read of the Ticket) and
// the Sandbox host double says whether stopping the boot confirms its cessation. Real Control + Pi Durable/SQLite + Records; doubled:
// Sandbox host, Builder, credentials, GitHub and the failure itself. Not evidence of a VM, a model or GitHub.
async function harness(t: { after(fn: () => Promise<void>): void }, input: { message: string; cessation: 'confirmed' | 'unconfirmed' }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-held-failure-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(world);
  let unreadTicket: Error | null = null;
  const tracker = {
    ...github.tracker,
    // The unexpected failure of the Ticket read the dispatch revalidation makes; a read outside it never throws.
    readTicket: (ref: Parameters<typeof github.tracker.readTicket>[0]) => {
      if (unreadTicket && /revalidateAuthorization/.test(new Error().stack ?? '')) {
        const error = unreadTicket;
        unreadTicket = null;
        throw error;
      }
      return github.tracker.readTicket(ref);
    },
  };
  const doubles = recoveryDoubles(dir, [], { world });
  const start = doubles.sandbox.start;
  // The Sandbox host double: after the boot it arms the revalidation failure, and keeps the boot stuck when the cessation stays unconfirmed.
  doubles.sandbox.start = async request => {
    const started = await start(request);
    if (started.status === 'success') {
      if (input.cessation === 'unconfirmed') updateHost(dir, state => state.stuck.push(started.boot));
      unreadTicket = new Error(input.message);
    }
    return started;
  };
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control: Control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker,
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
  async function restart() {
    current.stop.abort();
    await current.running;
    await open();
  }
  await open();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const inspect = (query: Parameters<Control['inspect']>[0]) => current.control.inspect(query);
  const time = { isSleeping: () => current.time.isSleeping(), advance: () => current.time.advance() };
  const work = async () => ((await inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3)!;
  const show = async (work_id: string) => (await inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const status = async () => (await inspect({ kind: 'status' })) as ControlStatus;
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
  const unstick = () =>
    updateHost(dir, state => {
      state.stuck = [];
    });
  return { doubles, work, show, status, until, restart, unstick };
}

test('an unexpected failure in the revalidation stops the boot at once, frees the Slot and blocks the Work with the hold code and the masked message', async t => {
  const token = 'ghp_' + 'a'.repeat(36);
  const message = `the revalidation exploded with ${token}`;
  const h = await harness(t, { message, cessation: 'confirmed' });
  await h.until(async () => (await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'blocked after the confirmed cessation');
  const work = await h.work();
  const execution = work.execution!;
  assert.equal(h.doubles.calls('stop').length, 1, 'the boot was stopped right after the failure');
  assert.deepEqual([execution.state, execution.slot.held, execution.held?.code], ['released', false, 'REVALIDATE_UNEXPECTED_FAILURE']);
  assert.ok(
    work.history.some(item => item.event === 'slot-released' && 'executionId' in item && item.executionId === execution.executionId),
    'the Slot returned',
  );
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes('REVALIDATE_UNEXPECTED_FAILURE'), impediment.nextStep);
  const held = work.history.find(item => item.event === 'execution-held' && 'executionId' in item && item.executionId === execution.executionId) as
    { detail?: string } | undefined;
  assert.equal(held?.detail, 'REVALIDATE_UNEXPECTED_FAILURE: the revalidation exploded with ***');
  assert.deepEqual(
    execution.recovery?.map(item => [item.trigger, item.decision, item.cessation.result, item.code]),
    [['unexpected-failure', 'blocked', 'confirmed', 'REVALIDATE_UNEXPECTED_FAILURE']],
  );
  const shown = await h.show(work.work_id);
  assert.deepEqual([shown.chain.phase.code, shown.chain.phase.waitingFor], ['blocked', 'impediment:RECOVERY_BLOCKED']);
  assert.equal(JSON.stringify(shown).includes(token), false, 'the credential never reaches the Work record or its views');
  assert.deepEqual([h.doubles.calls('activate').length, work.pendingRecovery, work.budget?.recoveries.consumed], [0, null, 0], 'nothing is retried or charged');
});

test('an unconfirmed cessation keeps the hold and its Slot; list, show and status show the held phase and the controller restart step', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'unconfirmed' });
  await h.until(async () => (await h.work()).execution?.state === 'held', 'held with its Slot');
  const work = await h.work();
  const execution = work.execution!;
  assert.deepEqual([execution.slot.held, execution.held?.code, work.impediments], [true, 'REVALIDATE_UNEXPECTED_FAILURE', []]);
  assert.equal(h.doubles.calls('stop').length, 1, 'the Factory tried to stop the boot');
  assert.deepEqual(work.phase, { code: 'held', waitingFor: 'held:REVALIDATE_UNEXPECTED_FAILURE', nextStep: execution.held!.nextStep });
  assert.match(work.phase.nextStep!, /controller restart/);
  assert.deepEqual(work.heldExecution, {
    work_id: work.work_id,
    executionId: execution.executionId,
    code: 'REVALIDATE_UNEXPECTED_FAILURE',
    since: execution.held!.at,
    nextStep: execution.held!.nextStep,
  });
  const shown = await h.show(work.work_id);
  assert.deepEqual(shown.chain.phase, work.phase);
  const status = await h.status();
  assert.equal(status.slots.held, 1, 'the Slot stays occupied');
  assert.deepEqual(status.heldExecutions, [work.heldExecution]);
  assert.equal(h.doubles.calls('activate').length, 0, 'no Builder was activated');
  // A hold of an earlier controller is resolved by the boot reconciliation once the cessation is confirmed.
  h.unstick();
  await h.restart();
  await h.until(async () => (await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'reconciled by the restart');
  const after = await h.work();
  assert.deepEqual([after.execution!.state, after.execution!.slot.held], ['released', false]);
  assert.ok(after.impediments[0]!.nextStep.includes('REVALIDATE_UNEXPECTED_FAILURE'), after.impediments[0]!.nextStep);
});

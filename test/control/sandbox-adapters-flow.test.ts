import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { readHost, recoveryDoubles, updateHost, type RecoveryScript } from './recovery-doubles.js';

// Spec #456, ticket #457 flow level: real Control + Pi Durable/SQLite + Records; doubled: GitHub and the file-backed sandbox of the
// recovery doubles, handed to Control as an ordered list of Sandbox adapters with one element.
test('a list of one Sandbox adapter admits, holds a Slot of its capacity, starts with its configuration and ends the Execution', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-adapter-list-flow-'));
  const github = githubDoubles({ pulls: {}, issues: [remoteIssue(3)] } satisfies Remote);
  const doubles = recoveryDoubles(dir, []);
  const { sandbox, configuration: _configuration, capacity: _capacity, ...common } = doubles.ports;
  const configuration = { schemaVersion: 1, adapter: 'only' };
  const received: { call: string; configuration: unknown }[] = [];
  const time = manualClock();
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: {
      ...common,
      sandboxes: [
        {
          adapter: 'test-adapter',
          capacity: 2,
          configuration,
          sandbox: {
            ...sandbox,
            prepare: input => (received.push({ call: 'prepare', configuration: input.configuration }), sandbox.prepare(input)),
            start: input => (received.push({ call: 'start', configuration: input.configuration }), sandbox.start(input)),
          },
        },
      ],
    },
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
    await rm(dir, { recursive: true, force: true });
  });
  await time.sleeping();
  const list = async () => (await control.inspect({ kind: 'list' })) as ListView;
  const work = async () => ((await list()).works as WorkView[]).find(item => item.ticket.number === 3);
  await untilHolds(
    'the Execution ended',
    async () => {
      if ((await work())?.execution?.end?.outcome === 'completed') return true;
      if (time.isSleeping()) time.advance();
      return false;
    },
    5,
  );

  const execution = (await work())!.execution!;
  assert.deepEqual([execution.slot.capacity, execution.slot.held], [2, false], 'admitted on a Slot of the adapter capacity, released at the end');
  assert.deepEqual((await list()).slots, { capacity: 2, held: 0 });
  assert.deepEqual(received, [
    { call: 'prepare', configuration },
    { call: 'start', configuration },
  ]);
});

/**
 * Ticket #459: two file-backed sandbox doubles, each in its own directory (its own host log), handed to Control as an ordered list. The
 * Builder, credentials and Workers are the first double's. `order` is the list order of THIS owner run.
 */
async function twoAdapters(t: { after(fn: () => Promise<void>): void }, issues: number[]) {
  const root = await mkdtemp(join(tmpdir(), 'factory-two-adapters-flow-'));
  const dirs = { first: join(root, 'first'), second: join(root, 'second') };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { mode: 0o700 })));
  const github = githubDoubles({ pulls: {}, issues: issues.map(number => remoteIssue(number)) } satisfies Remote);
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  let builder: ReturnType<typeof recoveryDoubles> | undefined;
  async function start(scripts: RecoveryScript[], order: ('first' | 'second')[]) {
    builder = recoveryDoubles(dirs.first, scripts);
    const { sandbox: _sandbox, configuration: _configuration, capacity: _capacity, ...common } = builder.ports;
    const sandboxOf = { first: builder.ports.sandbox, second: recoveryDoubles(dirs.second, []).ports.sandbox };
    const time = manualClock();
    const control = await openControl({
      storagePath: join(root, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: { ...common, sandboxes: order.map(adapter => ({ adapter, capacity: 1, configuration: { adapter }, sandbox: sandboxOf[adapter] })) },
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
    if (!current || current.stop.signal.aborted) return null;
    current.stop.abort();
    return current.running;
  }
  t.after(async () => {
    await halt();
    await rm(root, { recursive: true, force: true });
  });
  const list = async () => (await current!.control.inspect({ kind: 'list' })) as ListView;
  const work = async (number: number) => (await list()).works.find(item => item.ticket.number === number) as WorkView;
  const until = (label: string, predicate: () => Promise<boolean>) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  /** The sandbox calls each adapter's double received, by kind. */
  const calls = (adapter: 'first' | 'second', kind: string) => readHost(dirs[adapter]).log.filter(item => item.kind === kind);
  /** `n` more polling rounds, each one through its dispatch pass. */
  const rounds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
    }
  };
  return { dirs, start, halt, list, work, until, rounds, calls, jumpCalendar: (ms: number) => builder!.jumpCalendar(ms) };
}

test('#459: the Execution records the adapter it runs on, each adapter counts its own Slots and the sandbox operations reach only that adapter', async t => {
  const h = await twoAdapters(t, [3, 4]);
  await h.start([{ kind: 'hang' }, { kind: 'hang' }], ['first', 'second']);
  await h.until('the first Work is running', async () => (await h.work(3))?.execution?.state === 'started');

  const running = (await h.work(3)).execution!;
  assert.equal(running.adapter, 'first', 'recorded at admission, with the reserved Slot');
  // Admission still takes the first adapter of the list: its only Slot is held, and the free Slot of the second adapter is not the first's.
  await h.rounds(3);
  assert.deepEqual([(await h.work(4)).dispatch.state, (await h.work(4)).execution], ['eligible', null], 'the second Work waits for a Slot');
  assert.deepEqual((await h.list()).slots, { capacity: 2, held: 1 });
  assert.deepEqual(
    [h.calls('first', 'prepare').length, h.calls('first', 'start').length, readHost(h.dirs.second).log],
    [1, 1, []],
    'the second adapter is never asked anything',
  );
});

test('#459: the Recovery of an Execution goes to the port of its registered adapter, even when another adapter is first in the list', async t => {
  const h = await twoAdapters(t, [3]);
  await h.start([{ kind: 'hang' }], ['first', 'second']);
  await h.until('started', async () => (await h.work(3))?.execution?.state === 'started');
  const interrupted = (await h.work(3)).execution!;
  // The boot of the first adapter does not confirm its stop: the Execution stays unsettled, holding its Slot, across the restart.
  updateHost(h.dirs.first, state => {
    state.stuck.push(interrupted.dispatch.boot!);
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });
  updateHost(h.dirs.first, state => {
    state.stuck = [];
  });

  await h.start([], ['second', 'first']);
  const settled = async () => {
    const value = await h.work(3);
    return [value.execution!, ...value.previousExecutions].find(item => item.executionId === interrupted.executionId)!;
  };
  await h.until('the interrupted Execution is reconciled', async () => (await settled()).slot.held === false);
  assert.ok(
    h.calls('first', 'stop').some(item => (item.detail as { boot: string }).boot === interrupted.dispatch.boot),
    'its boot is stopped through the first adapter',
  );
  assert.deepEqual([h.calls('second', 'stop'), h.calls('second', 'observe')], [[], []], 'the second adapter never sees the boot of the first');

  // The substitute is admitted on the first adapter of THIS run's list, and its own operations go to that adapter. (It finds no reused
  // environment there and is refused before any Builder: starting from the branch on another adapter is the Migration of later tickets.)
  h.jumpCalendar(60000);
  await h.until('the substitute released its Slot', async () => {
    const execution = (await h.work(3)).execution;
    return Boolean(execution && execution.executionId !== interrupted.executionId && !execution.slot.held);
  });
  const substitute = (await h.work(3)).execution!;
  assert.equal(substitute.adapter, 'second');
  assert.deepEqual(
    [h.calls('second', 'prepare').length, h.calls('second', 'start').length, h.calls('first', 'prepare').length, h.calls('first', 'start').length],
    [1, 1, 1, 1],
  );
  assert.ok(h.calls('second', 'stop').some(item => (item.detail as { boot: string }).boot === substitute.dispatch.boot));
});

import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import type { SandboxCapabilities } from '../../src/contracts/index.js';
import { declaredEnvironmentSha256, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { publishedGate, readHost, recoveryDoubles, updateHost, type RecoveryScript } from './recovery-doubles.js';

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

type AdapterName = 'first' | 'second';
/** #462: what a test adapter declares in a run: its Slots (default 1) and its capabilities (default none, the MVP workspace). */
type AdapterOptions = Partial<Record<AdapterName, { capacity?: number; capabilities?: SandboxCapabilities }>>;
const declares = (docker: boolean): SandboxCapabilities => ({
  docker,
  persistentDisk: true,
  bootDuration: null,
  egress: { mediation: 'http', publicTcp: false, udp: false, ipv6: false, privateNetwork: false },
});
const withImages = {
  kind: 'declared' as const,
  commit: 'a'.repeat(40),
  sha256: declaredEnvironmentSha256,
  declaration: { schemaVersion: 1 as const, apk: [], images: [{ reference: `docker.io/testcontainers/ryuk@sha256:${'a'.repeat(64)}` }] },
};

/**
 * Ticket #459: two file-backed sandbox doubles, each in its own directory (its own host log), handed to Control as an ordered list. The
 * Builder, credentials and Workers are the first double's. `order` is the list order of THIS owner run. `world` is the doubled GitHub,
 * mutable while the run goes (e.g. a Ticket that appears later).
 */
async function twoAdapters(t: { after(fn: () => Promise<void>): void }, issues: number[], environment?: Remote['environment']) {
  const root = await mkdtemp(join(tmpdir(), 'factory-two-adapters-flow-'));
  const dirs = { first: join(root, 'first'), second: join(root, 'second') };
  await Promise.all(Object.values(dirs).map(dir => mkdir(dir, { mode: 0o700 })));
  const world: Remote = {
    pulls: {},
    issues: issues.map(number => remoteIssue(number)),
    refs: { main: 'b'.repeat(40) },
    ...(environment ? { environment } : {}),
  };
  const github = githubDoubles(world);
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  let builder: ReturnType<typeof recoveryDoubles> | undefined;
  async function start(scripts: RecoveryScript[], order: AdapterName[], options: AdapterOptions = {}) {
    builder = recoveryDoubles(dirs.first, scripts);
    const { sandbox: _sandbox, configuration: _configuration, capacity: _capacity, ...common } = builder.ports;
    const sandboxOf = { first: builder.ports.sandbox, second: recoveryDoubles(dirs.second, []).ports.sandbox };
    const port = (adapter: AdapterName) => {
      const capabilities = options[adapter]?.capabilities;
      return capabilities ? { ...sandboxOf[adapter], capabilities, preservationGate: publishedGate(world) } : sandboxOf[adapter];
    };
    const time = manualClock();
    const control = await openControl({
      storagePath: join(root, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: {
        ...common,
        sandboxes: order.map(adapter => ({ adapter, capacity: options[adapter]?.capacity ?? 1, configuration: { adapter }, sandbox: port(adapter) })),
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
  const answer = (question_id: string) =>
    current!.control.accept({ request_id: `answer-${question_id}`, operation: 'answer', question_id, text: 'Yes.', origin: 'local-cli' });
  return { dirs, world, start, halt, list, work, until, rounds, calls, answer, jumpCalendar: (ms: number) => builder!.jumpCalendar(ms) };
}

test('#459/#462: a new Work starts on the first adapter of the list with a free Slot, each adapter counts its own Slots, and without a free Slot the Work waits', async t => {
  const h = await twoAdapters(t, [3, 4, 5]);
  // The first adapter does not declare Docker: a Work that does not require it still starts there (capabilities never reorder the list).
  await h.start([{ kind: 'hang' }, { kind: 'hang' }, { kind: 'hang' }], ['first', 'second'], {
    first: { capabilities: declares(false) },
    second: { capabilities: declares(true) },
  });
  await h.until('two Works are running', async () => (await h.work(3))?.execution?.state === 'started' && (await h.work(4))?.execution?.state === 'started');

  assert.deepEqual(
    [(await h.work(3)).execution!.adapter, (await h.work(4)).execution!.adapter],
    ['first', 'second'],
    'recorded at admission, with the reserved Slot',
  );
  await h.rounds(3);
  assert.deepEqual([(await h.work(5)).dispatch.state, (await h.work(5)).execution], ['eligible', null], 'the third Work waits for a Slot');
  assert.deepEqual((await h.list()).slots, { capacity: 2, held: 2 });
  assert.deepEqual([h.calls('first', 'start').length, h.calls('second', 'start').length], [1, 1], 'each adapter boots only the Execution admitted on it');
});

test('#462: a Work that requires Docker starts on the first adapter that declares it, skipping a free adapter that does not', async t => {
  const h = await twoAdapters(t, [3], withImages);
  await h.start([{ kind: 'hang' }], ['first', 'second'], { first: { capabilities: declares(false) }, second: { capabilities: declares(true) } });
  await h.until('running', async () => (await h.work(3))?.execution?.state === 'started');

  const work = await h.work(3);
  assert.equal(work.execution!.adapter, 'second');
  assert.equal(
    work.impediments.some(item => item.code === 'SANDBOX_CAPABILITY_MISSING'),
    false,
    JSON.stringify(work.impediments),
  );
  assert.deepEqual([h.calls('first', 'prepare'), h.calls('first', 'start')], [[], []], 'the adapter without Docker never prepares or boots it');
});

test('#462: a Work whose required capability no adapter of the list declares shows the capability impediment and starts nowhere', async t => {
  const h = await twoAdapters(t, [3], withImages);
  await h.start([{ kind: 'hang' }], ['first', 'second'], { first: { capabilities: declares(false) }, second: { capabilities: declares(false) } });
  await h.until('declaration pinned', async () => (await h.work(3))?.environment?.state === 'pinned');
  await h.rounds(3);

  const work = await h.work(3);
  assert.ok(
    work.impediments.some(item => item.code === 'SANDBOX_CAPABILITY_MISSING'),
    JSON.stringify(work.impediments),
  );
  assert.deepEqual([work.dispatch.state, work.execution], ['held', null]);
  assert.deepEqual([readHost(h.dirs.first).log, readHost(h.dirs.second).log], [[], []]);
});

test('#462: a resumption after a Question returns to the adapter of the previous Execution, even when another adapter is first in the list', async t => {
  const h = await twoAdapters(t, [3]);
  const both = { first: { capabilities: declares(true) }, second: { capabilities: declares(true) } };
  await h.start([{ kind: 'ask', questionId: 'q-return', question: 'May I?' }], ['first', 'second'], both);
  await h.until('the Question is asked', async () => (await h.work(3))?.execution?.slot.held === false);
  assert.equal((await h.work(3)).execution!.adapter, 'first');
  await h.halt();

  await h.start([{ kind: 'hang' }], ['second', 'first'], both);
  await h.answer('q-return');
  await h.until('resumed', async () => (await h.work(3)).execution?.state === 'started');
  assert.equal((await h.work(3)).execution!.adapter, 'first');
  assert.deepEqual(readHost(h.dirs.second).log, []);
});

test('#462: a resumption after a Question migrates to another adapter with a free Slot when the previous adapter has none', async t => {
  const h = await twoAdapters(t, [3]);
  await h.start([{ kind: 'ask', questionId: 'q-migrate', question: 'May I?' }, { kind: 'hang' }, { kind: 'hang' }], ['first', 'second'], {
    first: { capabilities: declares(true) },
    second: { capabilities: declares(true) },
  });
  await h.until('the Question is asked', async () => (await h.work(3))?.execution?.slot.held === false);
  assert.equal((await h.work(3)).execution!.adapter, 'first');
  // Another Work takes the only Slot of the first adapter while the Question waits.
  h.world.issues.push(remoteIssue(4));
  await h.until('the other Work runs on the first adapter', async () => (await h.work(4))?.execution?.state === 'started');
  assert.equal((await h.work(4)).execution!.adapter, 'first');

  await h.answer('q-migrate');
  await h.until('resumed', async () => (await h.work(3)).execution?.state === 'started');
  assert.equal((await h.work(3)).execution!.adapter, 'second', 'a Migration instead of a wait');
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

  // #462: the substitute returns to the adapter of the interrupted Execution, which has a free Slot again, though it is second in THIS run's
  // list; its own operations go to that adapter.
  h.jumpCalendar(60000);
  await h.until('the substitute released its Slot', async () => {
    const execution = (await h.work(3)).execution;
    return Boolean(execution && execution.executionId !== interrupted.executionId && !execution.slot.held);
  });
  const substitute = (await h.work(3)).execution!;
  assert.equal(substitute.adapter, 'first');
  assert.deepEqual([h.calls('first', 'start').length, readHost(h.dirs.second).log], [2, []]);
  assert.ok(h.calls('first', 'stop').some(item => (item.detail as { boot: string }).boot === substitute.dispatch.boot));
});

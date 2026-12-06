import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, ShowView, UsageView, RuntimeInventory, WorkView } from '../../src/control/types.js';
import type { BootUsage, BootUsageReport, EnvironmentBuildReport, SandboxCapabilities } from '../../src/contracts/index.js';
import { declaredEnvironmentSha256, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { publishedGate, readHost, recoveryDoubles, updateHost, type RecoveryScript } from './recovery-doubles.js';
import { app, executionDoubles, leasedPublish, type Script } from './publication-doubles.js';
import { observedPull } from './readiness-seed.js';

// Flow level: real Control + Pi Durable/SQLite + Records; doubled: GitHub and the file-backed sandbox of the
// recovery doubles, handed to Control as an ordered list of Sandbox adapters with one element.
test('a list of one Sandbox adapter admits, holds a Slot of its capacity, starts with its configuration and ends the Execution', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-adapter-list-flow-'));
  const github = githubDoubles({ pulls: {}, issues: [remoteIssue(3)] } satisfies Remote);
  const doubles = recoveryDoubles(dir, []);
  const { sandboxes: _sandboxes, ...common } = doubles.ports;
  const sandbox = doubles.sandbox;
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
  assert.deepEqual((await list()).slots, { capacity: 2, held: 0, adapters: [{ adapter: 'test-adapter', capacity: 2, held: 0 }] });
  assert.deepEqual(received, [
    { call: 'prepare', configuration },
    { call: 'start', configuration },
  ]);
});

type AdapterName = 'first' | 'second';
/**
 * What a test adapter declares in a run: its Slots (default 1) and its capabilities (default none, the MVP workspace). What it
 * reports of the boots of an environment and of its environment builds (default: it reports neither).
 */
type AdapterOptions = Partial<
  Record<
    AdapterName,
    { capacity?: number; capabilities?: SandboxCapabilities; usage?: (environment: string) => BootUsageReport; builds?: () => EnvironmentBuildReport }
  >
>;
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
 * Two file-backed sandbox doubles, each in its own directory (its own host log), handed to Control as an ordered list. The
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
  async function start(scripts: RecoveryScript[], order: AdapterName[], options: AdapterOptions = {}, runtimeInventory: RuntimeInventory | 'empty' = 'empty') {
    builder = recoveryDoubles(dirs.first, scripts);
    const { sandboxes: _sandboxes, ...common } = builder.ports;
    const sandboxOf = { first: builder.sandbox, second: recoveryDoubles(dirs.second, []).sandbox };
    const port = (adapter: AdapterName) => {
      const { capabilities, usage, builds } = options[adapter] ?? {};
      return {
        ...sandboxOf[adapter],
        ...(capabilities ? { capabilities, preservationGate: publishedGate(world) } : {}),
        ...(usage ? { usage: async (input: { environment: string }) => usage(input.environment) } : {}),
        ...(builds ? { environmentBuilds: async () => builds() } : {}),
      };
    };
    const time = manualClock();
    const control = await openControl({
      storagePath: join(root, 'control.sqlite'),
      runtimeInventory,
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
  const inspect = (query: Parameters<Control['inspect']>[0]) => current!.control.inspect(query);
  const status = async () => (await current!.control.inspect({ kind: 'status' })) as ControlStatus;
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
  return { dirs, world, start, halt, list, inspect, status, work, until, rounds, calls, answer, jumpCalendar: (ms: number) => builder!.jumpCalendar(ms) };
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
  const slots = {
    capacity: 2,
    held: 2,
    adapters: [
      { adapter: 'first', capacity: 1, held: 1 },
      { adapter: 'second', capacity: 1, held: 1 },
    ],
  };
  assert.deepEqual((await h.list()).slots, slots, '#465: the Slots of each adapter, in list order, and their sum');
  assert.deepEqual((await h.status()).slots, slots);
  assert.deepEqual(((await h.inspect({ kind: 'usage' })) as UsageView).slots, slots);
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
  // The resumption waits out the first recovery backoff on the calendar: jump past it instead of waiting 5 s.
  h.jumpCalendar(60000);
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
  // The resumption waits out the first recovery backoff on the calendar: jump past it instead of waiting 5 s.
  h.jumpCalendar(60000);
  await h.until('resumed', async () => (await h.work(3)).execution?.state === 'started');
  assert.equal((await h.work(3)).execution!.adapter, 'second', 'a Migration instead of a wait');
});

const measuredBoot = (boot: string, seconds: number): BootUsage => ({
  boot,
  begin: 'start',
  end: 'end',
  size: 'small',
  startedAt: '2026-11-21T10:00:00.000Z',
  endedAt: '2026-11-21T10:10:00.000Z',
  seconds,
  state: 'measured',
});

test('#465: the inspection views show the adapter of each Execution, and the consumption and builds of every adapter that reports them, per adapter', async t => {
  const h = await twoAdapters(t, [3]);
  const asked: Record<AdapterName, string[]> = { first: [], second: [] };
  const keys = [
    {
      key: 'a'.repeat(64),
      name: 'factory-acme-aaaa',
      builds: 2,
      works: 1,
      last: { requestedAt: '2026-11-21T09:00:00.000Z', settledAt: '2026-11-21T09:02:10.000Z', outcome: 'created' as const },
    },
  ];
  // The first adapter reports boots in its own unit and no builds; the second reports both, in another unit.
  await h.start([{ kind: 'ask', questionId: 'q-usage', question: 'May I?' }, { kind: 'hang' }, { kind: 'hang' }], ['first', 'second'], {
    first: {
      capabilities: declares(true),
      usage: environment => (
        asked.first.push(environment),
        { status: 'reported', name: 'Disk sandbox', unit: 'disk-seconds', boots: [measuredBoot('d1', 60)] }
      ),
    },
    second: {
      capabilities: declares(true),
      usage: environment => (
        asked.second.push(environment),
        { status: 'reported', name: 'MicroVMs', unit: 'microvm-seconds', boots: [measuredBoot('m1', 30)] }
      ),
      builds: () => ({ status: 'reported', keys }),
    },
  });
  await h.until('the Question is asked', async () => (await h.work(3))?.execution?.slot.held === false);
  h.world.issues.push(remoteIssue(4));
  await h.until('the other Work runs on the first adapter', async () => (await h.work(4))?.execution?.state === 'started');
  await h.answer('q-usage');
  // The resumption waits out the first recovery backoff on the calendar: jump past it instead of waiting 5 s.
  h.jumpCalendar(60000);
  await h.until('migrated', async () => (await h.work(3)).execution?.state === 'started');
  const work = await h.work(3);
  const migrated = work.execution!;
  const [asking] = work.previousExecutions;
  assert.deepEqual([asking!.adapter, migrated.adapter], ['first', 'second']);

  const show = (await h.inspect({ kind: 'show', work_id: work.work_id })) as Extract<ShowView, { kind: 'work' }>;
  assert.deepEqual(
    Object.fromEntries(show.chain.executions.map(item => [item.executionId, item.adapter])),
    { [asking!.executionId]: 'first', [migrated.executionId]: 'second' },
    'the chain names the adapter each Execution ran on: the Migration shows',
  );

  const usage = ((await h.inspect({ kind: 'usage', work_id: work.work_id })) as UsageView).works[0]!;
  assert.deepEqual(
    usage.boots?.map(item => [item.adapter, item.sandboxes, item.unit, item.seconds, item.items.map(boot => boot.boot)]),
    [
      ['first', ['Disk sandbox'], 'disk-seconds', 60, ['d1']],
      ['second', ['MicroVMs'], 'microvm-seconds', 30, ['m1']],
    ],
    'one consumption per adapter, never summed across units',
  );
  assert.deepEqual([asked.first.length > 0, asked.second.length > 0], [true, true]);
  const installation = (await h.inspect({ kind: 'usage' })) as UsageView;
  assert.deepEqual(
    installation.environmentBuilds,
    [{ adapter: 'second', status: 'reported', builds: 2, omitted: 0, keys }],
    'the builds of the second adapter',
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

  // The substitute returns to the adapter of the interrupted Execution, which has a free Slot again, though it is second in THIS run's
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

for (const previous of ['full', 'unavailable'] as const)
  test(`the Recovery of an Execution migrates to another adapter with a free Slot when its previous adapter is ${previous}`, async t => {
    const h = await twoAdapters(t, [3]);
    await h.start([{ kind: 'hang' }], ['first', 'second']);
    await h.until('started', async () => (await h.work(3))?.execution?.state === 'started');
    const interrupted = (await h.work(3)).execution!;
    assert.equal(interrupted.adapter, 'first');
    // The boot does not confirm its stop: the Execution stays unsettled across the restart, and is reconciled by the next run.
    updateHost(h.dirs.first, state => {
      state.stuck.push(interrupted.dispatch.boot!);
    });
    assert.deepEqual(await h.halt(), { kind: 'uncertain' });
    updateHost(h.dirs.first, state => {
      state.stuck = [];
    });

    const inventory: RuntimeInventory = {
      kind: 'listed',
      observedAt: new Date().toISOString(),
      environments: [],
      cache: [],
      unknown: [],
      unavailable: ['first'],
    };
    await h.start([{ kind: 'hang' }, { kind: 'hang' }], ['first', 'second'], {}, previous === 'unavailable' ? inventory : 'empty');
    await h.until('the interrupted Execution is reconciled', async () => {
      const work = await h.work(3);
      return [work.execution!, ...work.previousExecutions].find(item => item.executionId === interrupted.executionId)!.slot.held === false;
    });
    if (previous === 'full') {
      // Another Work takes the only Slot of the first adapter while the substitute waits for its recovery backoff.
      h.world.issues.push(remoteIssue(4));
      await h.until('the other Work runs on the first adapter', async () => (await h.work(4))?.execution?.state === 'started');
      assert.equal((await h.work(4)).execution!.adapter, 'first');
    }

    h.jumpCalendar(60000);
    await h.until('the substitute released its Slot', async () => {
      const execution = (await h.work(3)).execution;
      return Boolean(execution && execution.executionId !== interrupted.executionId && !execution.slot.held);
    });
    const substitute = (await h.work(3)).execution!;
    assert.equal(substitute.adapter, 'second', 'a Migration instead of a wait');
    assert.deepEqual(
      h.calls('second', 'start').map(item => (item.detail as { boot: string }).boot),
      [substitute.dispatch.boot],
      'the substitute boots on the second adapter',
    );
  });

test('#464: an adapter whose inventory is unknown admits nothing this run; the other adapter admits, and a Work that preferred it migrates', async t => {
  const h = await twoAdapters(t, [3]);
  const both = { first: { capabilities: declares(true) }, second: { capabilities: declares(true) } };
  await h.start([{ kind: 'ask', questionId: 'q-unavailable', question: 'May I?' }], ['first', 'second'], both);
  await h.until('the Question is asked', async () => (await h.work(3))?.execution?.slot.held === false);
  assert.equal((await h.work(3)).execution!.adapter, 'first');
  await h.halt();

  // The first adapter's account could not be listed this time: its inventory is unknown, the second's is listed.
  const inventory: RuntimeInventory = {
    kind: 'listed',
    observedAt: new Date().toISOString(),
    environments: [],
    cache: [],
    unknown: [],
    unavailable: ['first'],
  };
  await h.start([{ kind: 'hang' }], ['first', 'second'], both, inventory);
  assert.equal((await h.list()).dispatch, 'open', 'one unknown adapter never closes the whole installation');
  await h.answer('q-unavailable');
  // The resumption waits out the first recovery backoff on the calendar: jump past it instead of waiting 5 s.
  h.jumpCalendar(60000);
  await h.until('resumed', async () => (await h.work(3)).execution?.state === 'started');
  assert.equal((await h.work(3)).execution!.adapter, 'second', 'a Migration instead of waiting for the unavailable adapter');
  assert.equal(h.calls('first', 'start').length, 1, 'the unavailable adapter boots nothing in this run');
});

test('an unavailable adapter, the only one that declares what a Work requires, closes its Slots: the Work waits, with no capability impediment', async t => {
  const h = await twoAdapters(t, [3], withImages);
  const inventory: RuntimeInventory = {
    kind: 'listed',
    observedAt: new Date().toISOString(),
    environments: [],
    cache: [],
    unknown: [],
    unavailable: ['first'],
  };
  await h.start([{ kind: 'hang' }], ['first', 'second'], { first: { capabilities: declares(true) }, second: { capabilities: declares(false) } }, inventory);
  await h.until('declaration pinned', async () => (await h.work(3))?.environment?.state === 'pinned');
  await h.rounds(3);

  const work = await h.work(3);
  assert.equal(
    work.impediments.some(item => item.code === 'SANDBOX_CAPABILITY_MISSING'),
    false,
    JSON.stringify(work.impediments),
  );
  assert.equal(work.execution, null);
  assert.deepEqual([readHost(h.dirs.first).log, readHost(h.dirs.second).log], [[], []]);
  await h.halt();

  // Once the adapter is available again, the Work that waited for its Slots starts there.
  await h.start([{ kind: 'hang' }], ['first', 'second'], { first: { capabilities: declares(true) }, second: { capabilities: declares(false) } });
  await h.until('running', async () => (await h.work(3))?.execution?.state === 'started');
  assert.equal((await h.work(3)).execution!.adapter, 'first');
});

test('#464: an adapter retired from the list while an Execution registered on it is still in progress refuses the start, naming both', async t => {
  const h = await twoAdapters(t, [3]);
  await h.start([{ kind: 'hang' }], ['first', 'second']);
  await h.until('started', async () => (await h.work(3))?.execution?.state === 'started');
  const interrupted = (await h.work(3)).execution!;
  assert.equal(interrupted.adapter, 'first');
  // Its boot does not confirm the stop: the Execution stays in progress across the restart.
  updateHost(h.dirs.first, state => {
    state.stuck.push(interrupted.dispatch.boot!);
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });

  await assert.rejects(h.start([], ['second']), (error: Error & { detail?: string }) => {
    assert.equal(error.message, 'SANDBOX_ADAPTER_RETIRED_IN_USE');
    assert.match(error.detail ?? '', new RegExp(`first.*${interrupted.executionId}`));
    return true;
  });
  assert.deepEqual(h.calls('second', 'observe'), [], 'nothing of the retired adapter is reconciled through another one');
});

test('#464: a survivor the inventory lists in an adapter is stopped through that adapter, whatever the order of the list', async t => {
  const h = await twoAdapters(t, [3]);
  await h.start([{ kind: 'complete' }], ['second', 'first']);
  await h.until('the Execution ended', async () => (await h.work(3))?.execution?.end?.outcome === 'completed');
  const { work_id, execution } = await h.work(3);
  const ended = execution!;
  assert.equal(ended.adapter, 'second');
  await h.halt();
  // The boot of the ended Execution is found still running in the second adapter: a survivor without an Execution.
  updateHost(h.dirs.second, state => {
    state.boots[ended.dispatch.boot!] = 'active';
  });

  const inventory: RuntimeInventory = {
    kind: 'listed',
    observedAt: new Date().toISOString(),
    environments: [{ environment: ended.dispatch.environment!, workId: work_id, adapter: 'second' }],
    cache: [],
    unknown: [],
  };
  await h.start([], ['first', 'second'], {}, inventory);
  await h.until('dispatch opens', async () => (await h.list()).dispatch === 'open');
  assert.ok(h.calls('second', 'stop').some(item => (item.detail as { boot: string }).boot === ended.dispatch.boot));
  assert.deepEqual([h.calls('first', 'observe'), h.calls('first', 'stop')], [[], []], 'the first adapter never sees the survivor of the second');
});

const published = 'd'.repeat(40);
const repaired = 'e'.repeat(40);
const advanced = '9'.repeat(40);
/** GitHub's observation of the own PR #4 at `sha`, as the checks and readiness reads see it. */
function observePull(remote: Remote, sha: string, extra: Parameters<typeof observedPull>[0]) {
  const branch = Object.keys(remote.refs ?? {}).find(name => name.startsWith('factory/'))!;
  const observed = observedPull({ headSha: sha, recheckHead: sha, ...extra });
  observed.pullRequest = {
    ...observed.pullRequest,
    pullRequestId: 9004,
    nodeId: 'PR_node4',
    number: 4,
    url: 'https://github.com/acme/project/pull/4',
    headRef: branch,
  };
  observed.final = { baseTip: observed.baseTip, classic: observed.classic, rules: observed.rules };
  (remote.pullRequests ??= {})[4] = observed;
}

/**
 * A Work with a published PR, in the publication doubles' world, whose sandbox is handed to Control as two adapters of one Slot each;
 * `starts` records the adapter of every boot. Each run gets its own scripted Builder over the same GitHub world and storage.
 */
async function publishedOnTwoAdapters(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-two-adapters-repair-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(remote);
  const starts: AdapterName[] = [];
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  async function start(scripts: Script[], order: readonly AdapterName[], runtimeInventory: RuntimeInventory | 'empty' = 'empty') {
    const execution = executionDoubles(remote, scripts);
    const { sandbox } = execution.ports.sandboxes[0]!;
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory,
      execution: {
        ...execution.ports,
        sandboxes: order.map(adapter => ({
          adapter,
          capacity: 1,
          configuration: { adapter },
          sandbox: { ...sandbox, start: input => (starts.push(adapter), sandbox.start(input)) },
        })),
      },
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
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function halt() {
    if (!current || current.stop.signal.aborted) return;
    current.stop.abort();
    await current.running;
  }
  t.after(async () => {
    await halt();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async (number: number) =>
    ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === number) as WorkView;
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
  return { remote, starts, start, halt, work, until };
}

const unavailableFirst = (): RuntimeInventory => ({
  kind: 'listed',
  observedAt: new Date().toISOString(),
  environments: [],
  cache: [],
  unknown: [],
  unavailable: ['first'],
});
for (const { label, previous, order, expected } of [
  {
    label: 'returns to the adapter of the previous Execution, even when another adapter is first in the list',
    previous: 'free',
    order: ['second', 'first'],
    expected: 'first',
  },
  {
    label: 'migrates to another adapter with a free Slot when the previous adapter has none',
    previous: 'full',
    order: ['first', 'second'],
    expected: 'second',
  },
  {
    label: 'migrates to an available adapter when the previous adapter is unavailable',
    previous: 'unavailable',
    order: ['first', 'second'],
    expected: 'second',
  },
] as const)
  test(`a Repair ${label}`, async t => {
    const h = await publishedOnTwoAdapters(t);
    await h.start(
      [
        { kind: 'implement', head: published },
        { kind: 'publish', publish: leasedPublish, end: 'success' },
      ],
      ['first', 'second'],
    );
    await h.until('published', async () => (await h.work(3))?.publication?.state === 'published');
    assert.deepEqual([(await h.work(3)).execution!.adapter, h.starts], ['first', ['first', 'first']]);
    await h.halt();

    const full = previous === 'full';
    const repair: Script[] = [
      { kind: 'implement', head: repaired },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
    ];
    await h.start(full ? [{ kind: 'hang', head: 'f'.repeat(40) }, ...repair] : repair, order, previous === 'unavailable' ? unavailableFirst() : 'empty');
    if (full) {
      // Another Work takes the only Slot of the first adapter before the Repair is requested.
      h.remote.issues.push(remoteIssue(4));
      await h.until('the other Work runs on the first adapter', async () => (await h.work(4))?.execution?.state === 'started');
      assert.equal((await h.work(4)).execution!.adapter, 'first');
    }
    // The base advances with a conflicting change: GitHub confirms the conflict on the Factory's own head.
    h.remote.main = advanced;
    observePull(h.remote, published, { mergeable: false, baseTip: advanced });
    const repairOf = (work: WorkView) =>
      [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].find(item => item.request.resume?.reason === 'REPAIR_REQUESTED');
    await h.until('the Repair is admitted', async () => repairOf(await h.work(3))?.dispatch.boot != null);

    assert.equal(repairOf(await h.work(3))!.adapter, expected);
    assert.equal(h.starts[full ? 3 : 2], expected, 'the Repair boots on the adapter it was admitted on');
  });

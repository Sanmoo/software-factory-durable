import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles } from './recovery-doubles.js';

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

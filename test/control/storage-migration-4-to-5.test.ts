import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectStorage, migrateStorage, openControl, type StorageInspection } from '../../src/control/index.js';
import type { ControlReceipt, ListView, UsageView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, scope } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';
import { questionId, storageWithPendingQuestion, storedDocuments, writeFormatFour } from './upgrade-fixture.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 4 (one installation-wide Slots
// record, no Execution naming its adapter) through the public Pi Durable API; the explicit factory-storage-4-to-5 migration runs on it, then
// the current Control runs on the result with two sandbox doubles in its ordered list. NOT evidence of a real VM, worker, model or GitHub.
const directory = () => mkdtemp(join(tmpdir(), 'factory-format5-'));
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};

test('factory-storage-4-to-5 is refused while a Slot is held, with its diagnostic, and the storage stays exactly as it was', async t => {
  const dir = await directory();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'),
    path = join(dir, 'control.sqlite');
  // The boot of the asking Execution never confirmed its stop: its Slot stays held.
  await storageWithPendingQuestion(source, { cessation: false });
  await writeFormatFour(source, path);
  const before = storage(await inspectStorage(path));
  assert.deepEqual([before.format, before.operational, before.activity.heldSlots], [4, 'migration-required', 1]);

  const refused = await migrateStorage(path, { upgradeId: 'up-5', release: 'adapters-1', previousRelease: 'triage-1' });
  assert.deepEqual([refused.kind, refused.kind === 'refused' && refused.code], ['refused', 'MIGRATION_SLOTS_HELD']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.stateDigest], [4, before.stateDigest], 'nothing was written');
});

test('without a held Slot factory-storage-4-to-5 retires the single Slots record, infers no adapter, and a Work waiting on a Question resumes on the first adapter; what its old Execution consumed is unavailable', async t => {
  const dir = await directory(),
    root = await directory(),
    second = await directory();
  const stop = new AbortController();
  let running: Promise<unknown> = Promise.resolve();
  // `after` hooks run in the order they were added: the directories go only once the Control and the worker doubles writing in them stopped.
  t.after(async () => {
    stop.abort();
    await running;
    for (const each of [root, second]) await workerWritesSettled(each);
    for (const each of [dir, root, second]) await rm(each, { recursive: true, force: true });
  });
  const source = join(dir, 'source.sqlite'),
    path = join(dir, 'control.sqlite');
  const { waiting, remote } = await storageWithPendingQuestion(source);
  await writeFormatFour(source, path);
  const before = storage(await inspectStorage(path));
  assert.deepEqual([before.format, before.activity.heldSlots, before.documents['factory.slots']], [4, 0, { count: 1, versions: { 1: 1 } }]);

  const migrated = await migrateStorage(path, {
    upgradeId: 'up-5',
    release: 'adapters-1',
    previousRelease: 'triage-1',
    expectedDigest: before.preserved!.digest,
  });
  assert.deepEqual(
    [migrated.kind, migrated.kind === 'migrated' && migrated.migration],
    ['migrated', 'factory-storage-4-to-5,factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10'],
  );
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.operational, after.documents['factory.slots']], [10, 'ready', undefined]);
  assert.deepEqual(after.preserved, before.preserved, 'Works, Questions, receipts and sessions are kept');
  const asked = (await storedDocuments(path)).find(item => item.kind === 'factory.work' && (item.value.work as WorkView).work_id === waiting.work_id)!;
  assert.equal((asked.value.work as WorkView).execution!.adapter, undefined, 'no adapter is inferred for the Execution of format 4');

  // The current Control with two adapters: the answer resumes the Work, admitted on the first adapter of the list.
  const builder = recoveryDoubles(root, [{ kind: 'complete' }], { world: remote });
  const { sandboxes: _sandboxes, ...common } = builder.ports;
  const sandbox = builder.sandbox;
  const github = githubDoubles(remote);
  const time = manualClock();
  const control = await openControl({
    storagePath: path,
    runtimeInventory: 'empty',
    execution: {
      ...common,
      sandboxes: [
        {
          adapter: 'first',
          capacity: 1,
          configuration: {},
          sandbox: { ...sandbox, usage: async () => ({ status: 'reported' as const, name: 'Disk sandbox', unit: 'disk-seconds', boots: [] }) },
        },
        { adapter: 'second', capacity: 1, configuration: {}, sandbox: recoveryDoubles(second, [], { world: remote }).sandbox },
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
  running = control.run(stop.signal);
  await time.sleeping();
  const answered = (await control.accept({
    request_id: 'answer-after-upgrade',
    operation: 'answer',
    question_id: questionId,
    text: 'Use docs/factory.md',
    origin: 'local-cli',
  })) as ControlReceipt;
  assert.equal(answered.kind, 'durable');
  await control.accept({ request_id: 'unpause-after-upgrade', operation: 'unpause', origin: 'local-cli' });
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works.find(item => item.work_id === waiting.work_id)!;
  await untilHolds(
    'the Work resumes',
    async () => {
      if ((await work()).execution?.request.resume?.reason === 'QUESTION_ANSWERED') return true;
      if (time.isSleeping()) time.advance();
      return false;
    },
    5,
  );
  const resumed = await work();
  assert.equal(resumed.execution!.adapter, 'first');
  assert.equal(resumed.previousExecutions.at(-1)!.adapter, undefined);
  const usage = ((await control.inspect({ kind: 'usage', work_id: waiting.work_id })) as UsageView).works[0]!;
  assert.deepEqual(
    usage.boots?.map(item => [item.adapter, item.seconds, item.code]),
    [
      ['first', 0, null],
      [null, null, 'SANDBOX_ADAPTER_NOT_RECORDED'],
    ],
    "the boots of the Execution that names no adapter are never counted as the first adapter's",
  );
});

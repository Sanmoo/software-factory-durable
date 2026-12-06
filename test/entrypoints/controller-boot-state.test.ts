import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openControl, type Control } from '../../src/control/index.js';
import { composeRuntimeInventory } from '../../src/entrypoints/controller/composition.js';
import { prepareController } from './controller-configuration.js';

// What a controller boot sees over the storage and the runtime directories of a prepared installation: the Control opened by import
// with the owner's own runtime inventory, against real SQLite and files. The owner as a process (flock, signals, exit codes, resource
// limits): controller-ownership.test.ts.
type Status = Record<string, unknown>;
const sandboxes = [{ adapter: 'gondolin', concurrency: 1, configuration: { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' } }];

async function boot(t: { after(fn: () => Promise<void>): void }, root: string) {
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective: { sandboxes } });
  const control = await openControl({ storagePath: join(root, 'data/control.sqlite'), runtimeInventory });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  const close = async () => {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  };
  t.after(async () => {
    if (!stop.signal.aborted) await close();
  });
  const status = async () => (await control.inspect({ kind: 'status' })) as Status;
  return { control, status, close };
}
const accept = async (control: Control, request_id: string, operation: 'pause' | 'unpause') =>
  (await control.accept({ request_id, operation, origin: 'local-cli' })) as unknown as Status;

test('the storage runs WAL with FULL synchronous commits on the pinned SQLite', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-boot-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const { status } = await boot(t, root);
  assert.deepEqual((await status()).persistence, {
    sqliteVersion: '3.53.4',
    sqliteSourceId: '2026-07-24 19:02:57 bf7c7f30031888f4e796e429ab3978879485813aaca6f641c7b33e4e09459bcc',
    journalMode: 'wal',
    synchronous: 'FULL',
  });
});

test('an acknowledged pause survives a restart: the same request returns its receipt, is found by its id, and unpause opens no dispatch', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-boot-pause-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const first = await boot(t, root);
  const accepted = await accept(first.control, 'before-restart', 'pause');
  assert.deepEqual([accepted.kind, accepted.paused], ['durable', true]);
  await first.close();

  const { control, status } = await boot(t, root);
  const recovered = await status();
  assert.deepEqual([recovered.paused, recovered.dispatch, recovered.historyLength], [true, 'closed', 1]);
  assert.deepEqual(await accept(control, 'before-restart', 'pause'), accepted, 'a repeated request is not reapplied after the restart');
  assert.deepEqual(await control.inspect({ kind: 'request', request_id: 'before-restart' }), { kind: 'request', receipt: accepted });
  assert.equal((await status()).historyLength, 1);
  assert.equal((await accept(control, 'after-restart', 'unpause')).paused, false);
  assert.equal((await status()).dispatch, 'closed', 'unpause is not reconciliation or dispatch authority');
});

for (const directory of ['environments', 'run'])
  test(`unpause cannot release dispatch with unknown ${directory} resources, which stay preserved`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'factory-boot-unknown-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    await prepareController(root);
    await writeFile(join(root, directory, 'unknown-resource'), 'preserve me');
    const { control, status } = await boot(t, root);
    assert.equal((await status()).dispatchReason, 'RECONCILIATION_REQUIRED');
    assert.equal((await accept(control, 'unpause', 'unpause')).kind, 'durable');
    const current = await status();
    assert.deepEqual([current.dispatch, current.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED']);
    assert.equal(await readFile(join(root, directory, 'unknown-resource'), 'utf8'), 'preserve me');
  });

test('a restarted controller ends the Claude Code binary an earlier worker left alive before it admits any Execution', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-boot-claude-code-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  // The survivor: a process in the Claude Code working directory of a worker of an earlier boot, where only the binary runs.
  const work = join(root, 'r', 'boot', 'w-aaaaaa', 'profile', 'claude-code-work');
  await mkdir(work, { recursive: true, mode: 0o700 });
  const survivor = spawn('sleep', ['600'], { cwd: work, stdio: 'ignore' });
  t.after(() => survivor.kill('SIGKILL'));
  const ended = once(survivor, 'exit');
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective: { sandboxes } });
  assert.deepEqual(await ended, [null, 'SIGKILL']);
  assert.ok(runtimeInventory !== 'unknown');
  assert.deepEqual(runtimeInventory.unknown, [], 'nothing is left to keep dispatch closed');
});

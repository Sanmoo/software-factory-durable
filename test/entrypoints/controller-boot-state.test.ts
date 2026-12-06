import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openControl, type Control } from '../../src/control/index.js';
import { composeRuntimeInventory } from '../../src/entrypoints/controller/composition.js';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import { prepareController } from './controller-configuration.js';
import { runMain } from './cli-main.fixture.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';

// What a controller boot sees over the storage and the runtime directories of a prepared installation: the Control opened by import
// with the owner's own runtime inventory, against real SQLite and files, and the CLI's `main` over the owner's own socket. The owner as
// a process (flock, signals, exit codes): controller-ownership.test.ts. The Lambda account is the in-memory fake.
type Status = Record<string, unknown>;
const sandboxes = [
  {
    adapter: 'lambda',
    concurrency: 1,
    configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' },
  },
];

type Stops = Array<() => Promise<void>>;
// `after` hooks run in the order they were added: the root's own hook first stops every Control opened over it, then removes it.
async function temporaryRoot(t: { after(fn: () => Promise<void>): void }, prefix: string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const stops: Stops = [];
  t.after(async () => {
    for (const stop of stops) await stop();
    await rm(root, { recursive: true, force: true });
  });
  return { root, stops };
}

async function boot(stops: Stops, root: string) {
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective: { sandboxes }, lambda: { service: lambdaAccountFake().service } });
  const control = await openControl({ storagePath: join(root, 'data/control.sqlite'), runtimeInventory });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  const close = async () => {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  };
  stops.push(async () => {
    if (!stop.signal.aborted) await close();
  });
  const status = async () => (await control.inspect({ kind: 'status' })) as Status;
  return { control, status, close };
}
const accept = async (control: Control, request_id: string, operation: 'pause' | 'unpause') =>
  (await control.accept({ request_id, operation, origin: 'local-cli' })) as unknown as Status;

test('the storage runs WAL with FULL synchronous commits on the pinned SQLite', async t => {
  const { root, stops } = await temporaryRoot(t, 'factory-boot-storage-');
  await prepareController(root);
  const { status } = await boot(stops, root);
  assert.deepEqual((await status()).persistence, {
    sqliteVersion: '3.53.4',
    sqliteSourceId: '2026-07-24 19:02:57 bf7c7f30031888f4e796e429ab3978879485813aaca6f641c7b33e4e09459bcc',
    journalMode: 'wal',
    synchronous: 'FULL',
  });
});

test('an acknowledged pause survives a restart: the same request returns its receipt, is found by its id, and unpause opens no dispatch', async t => {
  const { root, stops } = await temporaryRoot(t, 'factory-boot-pause-');
  await prepareController(root);
  const first = await boot(stops, root);
  const accepted = await accept(first.control, 'before-restart', 'pause');
  assert.deepEqual([accepted.kind, accepted.paused], ['durable', true]);
  await first.close();

  const { control, status } = await boot(stops, root);
  const recovered = await status();
  assert.deepEqual([recovered.paused, recovered.dispatch, recovered.historyLength], [true, 'closed', 1]);
  assert.deepEqual(await accept(control, 'before-restart', 'pause'), accepted, 'a repeated request is not reapplied after the restart');
  assert.deepEqual(await control.inspect({ kind: 'request', request_id: 'before-restart' }), { kind: 'request', receipt: accepted });
  assert.equal((await status()).historyLength, 1);
  assert.equal((await accept(control, 'after-restart', 'unpause')).paused, false);
  assert.equal((await status()).dispatch, 'closed', 'unpause is not reconciliation or dispatch authority');
});

test('a control commit that fails on a real file-size limit produces no durable ACK nor a half transition, and ends the run uncleanly', async t => {
  const { root, stops } = await temporaryRoot(t, 'factory-boot-commit-failure-');
  await prepareController(root);
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective: { sandboxes }, lambda: { service: lambdaAccountFake().service } });
  const storagePath = join(root, 'data/control.sqlite');
  const control = await openControl({ storagePath, runtimeInventory });
  const status = (await control.inspect({ kind: 'status' })) as Status;
  const stop = new AbortController();
  const running = control.run(stop.signal);
  // The owner's own wiring: the operator socket, whose failed commit stops the run.
  const server = await serveControl(join(root, 'run/control.sock'), control, status.controller_run_id as string, () => stop.abort());
  stops.push(async () => {
    stop.abort();
    await server.close();
    await running;
  });
  // RLIMIT_FSIZE on this very process (soft only, so it can be raised back): every growth of the storage files fails with EFBIG.
  const limit = (value: string) => assert.equal(spawnSync('prlimit', ['--pid', String(process.pid), `--fsize=${value}:`]).status, 0);
  // Handled by this test alone, SIGXFSZ does not kill this process (a loaded library's exit hook would re-raise it): the write fails.
  const hooks = process.listeners('SIGXFSZ');
  const survive = () => {};
  process.removeAllListeners('SIGXFSZ').on('SIGXFSZ', survive);
  limit('0');
  let failed;
  try {
    failed = await runMain(['pause', '--request-id', 'failed-commit', '--root', root, '--json']);
  } finally {
    limit('unlimited');
    process.off('SIGXFSZ', survive);
    for (const hook of hooks) process.on('SIGXFSZ', hook);
  }
  assert.equal(failed.code, 4, failed.stdout + failed.stderr);
  assert.doesNotMatch(failed.stdout, /"kind":"durable"/);
  assert.notEqual((await running).kind, 'clean', 'storage failure is not clean administrative stop');

  const restarted = await boot(stops, root);
  const recovered = await restarted.status();
  assert.deepEqual([recovered.paused, recovered.historyLength], [false, 0]);
  assert.deepEqual(await restarted.control.inspect({ kind: 'request', request_id: 'failed-commit' }), { kind: 'request', receipt: null });
});

test('an offline query is an explicit error, never an empty answer', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-boot-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const offline = await runMain(['status', '--root', root, '--json']);
  assert.equal(offline.code, 3);
  assert.match(offline.stderr, /CONTROLLER_UNAVAILABLE/);
  assert.equal(offline.stdout, '');
});

for (const directory of ['environments', 'run'])
  test(`unpause cannot release dispatch with unknown ${directory} resources, which stay preserved`, async t => {
    const { root, stops } = await temporaryRoot(t, 'factory-boot-unknown-');
    await prepareController(root);
    await writeFile(join(root, directory, 'unknown-resource'), 'preserve me');
    const { control, status } = await boot(stops, root);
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
  const { runtimeInventory } = await composeRuntimeInventory({ root, effective: { sandboxes }, lambda: { service: lambdaAccountFake().service } });
  assert.deepEqual(await ended, [null, 'SIGKILL']);
  assert.ok(runtimeInventory !== 'unknown');
  assert.deepEqual(runtimeInventory.unknown, [], 'nothing is left to keep dispatch closed');
});

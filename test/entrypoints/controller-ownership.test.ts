import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, readFile, symlink, link, unlink, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { prepareController } from './controller-configuration.js';
import { setup } from '../../src/entrypoints/setup.js';
import { ended, remainingMs, until, untilHolds } from '../runner/budget.js';

// Composition: the controller owner as a process under flock: exit codes, stderr, lock inheritance, signals and resource limits.
// What a boot sees over the storage and the runtime directories (storage settings, durable pause, unknown resources): controller-boot-state.test.ts.

const cli = resolve('dist/src/entrypoints/cli.js');
// No fixed per-test or per-call timeout: each controller CLI runs detached in its own group and its end is awaited by
// event, bounded only by the runner budget, which kills the whole tree (launcher, flock, owner) and names the stage reached.
// `orphanable` leaves the group alive at the CLI's exit, so a launcher killed under the owner does not take the owner with it: the end is
// then the closing of the output the owner inherited, which only the owner's own exit brings, awaited within the same budget.
function launch(root: string, orphanable = false) {
  const child = spawn(process.execPath, [cli, 'run', '--root', root], { stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let stderr = '';
  child.stderr.on('data', bytes => {
    stderr += String(bytes);
  });
  child.stdout.resume();
  const exit = orphanable
    ? orphanableEnd(child, () => `controller run --root ${root} (orphanable); stderr: ${stderr.slice(-300)}`)
    : ended(child, () => `controller run --root ${root}; stderr: ${stderr.slice(-300)}`).then(result => result.code);
  exit.catch(() => {}); // Rejection is observed where the test awaits it.
  return { child, ended: exit, stderr: () => stderr };
}
async function orphanableEnd(child: ChildProcess, stage: () => string): Promise<number | null> {
  let code: number | null | undefined;
  child.once('close', exit => (code = exit));
  return await until(stage, async () => code);
}
function previousRunEnd(status: Record<string, unknown>): string {
  return (status.storage as { previousRun: { end: string } }).previousRun.end;
}
/** Whether the owner accepts on its control socket: an in-process probe, so the wait for a boot spawns no CLI per poll. */
function listening(root: string): Promise<boolean> {
  return new Promise(done => {
    const socket = connect(join(root, 'run/control.sock'));
    socket.once('connect', () => (socket.destroy(), done(true))).once('error', () => done(false));
  });
}
async function status(root: string, owner: ChildProcess) {
  await untilHolds('controller listening', async () => {
    assert.equal(owner.exitCode, null);
    return await listening(root);
  });
  return await until(
    'controller status available',
    async () => {
      assert.equal(owner.exitCode, null);
      const result = spawnSync(process.execPath, [cli, 'status', '--root', root, '--json'], { encoding: 'utf8', timeout: remainingMs() });
      return result.status === 0 ? (JSON.parse(result.stdout) as Record<string, unknown>) : undefined;
    },
    10,
  );
}
async function launcherPid(cliPid: number): Promise<number> {
  return Number((await readFile(`/proc/${cliPid}/task/${cliPid}/children`, 'utf8')).trim());
}
async function ownerPid(cliPid: number): Promise<number> {
  const launcher = await launcherPid(cliPid);
  const owner = Number((await readFile(`/proc/${launcher}/task/${launcher}/children`, 'utf8')).trim());
  assert.ok(Number.isSafeInteger(owner) && owner > 0, 'real no-fork flock owner PID');
  return owner;
}
/** A process that left nothing but its zombie (or not even that) has exited and released its descriptors. */
async function gone(pid: number): Promise<boolean> {
  try {
    return / Z /.test(await readFile(`/proc/${pid}/stat`, 'utf8'));
  } catch {
    return true;
  }
}

test('run refuses the incomplete setup configuration before creating operational storage', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-incomplete-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await setup(root);
  const owner = launch(root);
  t.after(async () => {
    owner.child.kill('SIGTERM');
    await owner.ended;
  });
  assert.equal(await owner.ended, 2);
  assert.match(owner.stderr(), /CONFIGURATION_INVALID/);
  await assert.rejects(lstat(join(root, 'data/control.sqlite')), { code: 'ENOENT' });
});

test('canonical-root aliases share a stable exclusive lock, and internal owner refuses to bypass flock', { timeout: remainingMs() }, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'factory-owner-'));
  const root = join(parent, 'installation');
  await prepareController(root);
  const first = launch(root);
  t.after(async () => {
    first.child.kill('SIGTERM');
    await first.ended;
    await rm(parent, { recursive: true, force: true });
  });
  await status(root, first.child);
  const lockBefore = await lstat(join(root, 'data/control.lock'));
  await symlink(root, join(parent, 'alias'));
  for (const path of [root, join(parent, 'alias'), join(root, '..', 'installation')]) {
    const other = launch(path);
    assert.equal(await other.ended, 73);
    assert.match(other.stderr(), /CONTROLLER_ALREADY_RUNNING/);
  }
  const alternate = join(parent, 'alternate');
  await prepareController(alternate);
  for (const alias of [symlink, link]) {
    const aliasPath = join(alternate, 'data/control.sqlite');
    await alias(join(root, 'data/control.sqlite'), aliasPath);
    const other = launch(alternate);
    assert.equal(await other.ended, 3, 'a symlink/hardlink alias cannot create a second owner');
    await unlink(aliasPath);
  }
  const bypass = spawnSync(process.execPath, [resolve('dist/src/entrypoints/controller/owner.js'), root], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(bypass.status, 3);
  assert.match(bypass.stderr, /CONTROLLER_START_FAILED/);
  assert.equal((await lstat(join(root, 'data/control.lock'))).ino, lockBefore.ino);
  await status(root, first.child);
});

test('internal owner refuses shared or unrelated inherited flock descriptions', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-lock-kind-'));
  await prepareController(root);
  t.after(() => rm(root, { recursive: true, force: true }));
  const unrelated = join(root, 'data/unrelated.lock');
  await writeFile(unrelated, '', { flag: 'wx', mode: 0o600 });
  await writeFile(join(root, 'data/control.lock'), '', { flag: 'wx', mode: 0o600 });
  for (const [kind, lockPath] of [
    ['--shared', join(root, 'data/control.lock')],
    ['--exclusive', unrelated],
  ]) {
    const child = spawnSync(
      'flock',
      [kind!, '--nonblock', '--no-fork', lockPath!, process.execPath, resolve('dist/src/entrypoints/controller/owner.js'), root],
      { encoding: 'utf8', timeout: remainingMs() },
    );
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 3, 'a current-PID lock on an unrelated file or a shared lock is not authority');
    assert.match(child.stderr, /CONTROLLER_START_FAILED/);
    await assert.rejects(lstat(join(root, 'data/control.sqlite')), { code: 'ENOENT' });
  }
});

test(
  'SIGKILL on either launcher process stops the owner cleanly; SIGKILL on the owner releases the lock; restarts keep the pause',
  { timeout: remainingMs() },
  async t => {
    const root = await mkdtemp(join(tmpdir(), 'factory-crash-'));
    await prepareController(root);
    let owner = launch(root, true);
    t.after(async () => {
      owner.child.kill('SIGTERM');
      await owner.ended;
      await rm(root, { recursive: true, force: true });
    });
    await status(root, owner.child);
    const pause = spawnSync(process.execPath, [cli, 'pause', '--request-id', 'before-crash', '--root', root, '--json'], {
      encoding: 'utf8',
      timeout: remainingMs(),
    });
    assert.equal(pause.status, 0, pause.stderr);
    const accepted = JSON.parse(pause.stdout) as Record<string, unknown>;
    assert.deepEqual([accepted.kind, accepted.paused], ['durable', true]);
    // `factory run` itself dies: the owner stops on its own.
    let pid = await ownerPid(owner.child.pid!);
    owner.child.kill('SIGKILL');
    assert.equal(await owner.ended, null);
    await untilHolds('the owner exited', () => gone(pid)); // its descriptors close just before it becomes a zombie
    owner = launch(root, true);
    let restarted = await status(root, owner.child);
    assert.equal(restarted.paused, true);
    assert.equal(previousRunEnd(restarted), 'clean');
    // The intermediate launcher process dies: the owner says why and stops on its own.
    pid = await ownerPid(owner.child.pid!);
    process.kill(await launcherPid(owner.child.pid!), 'SIGKILL');
    assert.equal(await owner.ended, 1);
    await untilHolds('the owner exited', () => gone(pid)); // its descriptors close just before it becomes a zombie
    assert.match(owner.stderr(), /CONTROLLER_PARENT_LOST/);
    owner = launch(root);
    restarted = await status(root, owner.child);
    assert.equal(restarted.paused, true);
    assert.equal(previousRunEnd(restarted), 'clean');
    // The owner itself dies: durable recovery.
    process.kill(await ownerPid(owner.child.pid!), 'SIGKILL');
    assert.equal(await owner.ended, 1);
    owner = launch(root);
    const recovered = await status(root, owner.child);
    assert.equal(recovered.paused, true);
    assert.equal(recovered.dispatch, 'closed');
    assert.equal(recovered.historyLength, 1);
  },
);

test('real file-size limit prevents a control commit from producing durable ACK or a half transition', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-commit-failure-'));
  await prepareController(root);
  let owner = launch(root);
  t.after(async () => {
    owner.child.kill('SIGTERM');
    await owner.ended;
    await rm(root, { recursive: true, force: true });
  });
  await status(root, owner.child);
  const pid = await ownerPid(owner.child.pid!);
  const limit = spawnSync('prlimit', ['--pid', String(pid), '--fsize=0:0'], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(limit.status, 0, limit.stderr);
  const failed = spawnSync(process.execPath, [cli, 'pause', '--request-id', 'failed-commit', '--root', root, '--json'], {
    encoding: 'utf8',
    timeout: remainingMs(),
  });
  assert.equal(failed.status, 4, failed.stdout + failed.stderr);
  assert.doesNotMatch(failed.stdout, /"kind":"durable"/);
  assert.notEqual(await owner.ended, 0, 'storage failure is not clean administrative stop');
  owner = launch(root);
  const recovered = await status(root, owner.child);
  assert.equal(recovered.paused, false);
  assert.equal(recovered.historyLength, 0);
  const lookup = spawnSync(process.execPath, [cli, 'request', 'failed-commit', '--root', root, '--json'], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(lookup.status, 0, lookup.stderr);
  assert.deepEqual(JSON.parse(lookup.stdout), { kind: 'request', receipt: null });
});

test('an offline query is an explicit error, never an empty answer', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-offline-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const offline = spawnSync(process.execPath, [cli, 'status', '--root', root, '--json'], { encoding: 'utf8', timeout: remainingMs() });
  assert.equal(offline.status, 3);
  assert.match(offline.stderr, /CONTROLLER_UNAVAILABLE/);
  assert.equal(offline.stdout, '');
});

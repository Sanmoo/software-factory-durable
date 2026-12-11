import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { mkdir, mkdtemp, rm, readFile, readdir, symlink, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { openControl } from '../../src/control/index.js';
import { newFactoryDefinitionExitCode } from '../../src/platform/host/index.js';
import { controllerConfiguration, prepareController } from './controller-configuration.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';
import { runMain } from './cli-main.fixture.js';
import { setup } from '../../src/entrypoints/setup.js';
import { ended, remainingMs, until, untilHolds } from '../runner/budget.js';

// Composition: the controller owner as a process under flock: exit codes, stderr, lock inheritance and signals. Each case launches as few
// owners as its boundary needs; the CLI that queries them runs its `main` in this process, over the owner's real socket.
// What a boot sees over the storage (durable pause across restarts, a failed commit, offline queries): controller-boot-state.test.ts.
// How every alias of the installation resolves to one lock and one storage: test/platform/host/controller-paths.test.ts.

const cli = resolve('dist/src/entrypoints/cli.js');
const internalOwner = resolve('dist/src/entrypoints/controller/owner.js');
// No fixed per-test or per-call timeout: each controller CLI runs detached in its own group and its end is awaited by
// event, bounded only by the runner budget, which kills the whole tree (launcher, flock, owner) and names the stage reached.
// `orphanable` leaves the group alive at the CLI's exit, so a launcher killed under the owner does not take the owner with it: the end is
// then the closing of the output the owner inherited, which only the owner's own exit brings, awaited within the same budget.
function launch(root: string, orphanable = false, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(process.execPath, [cli, 'run', '--root', root], { stdio: ['ignore', 'pipe', 'pipe'], detached: true, env });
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
/** Whether the owner accepts on its control socket: an in-process probe, so the wait for a boot runs no CLI per poll. */
function listening(root: string): Promise<boolean> {
  return new Promise(done => {
    const socket = connect(join(root, 'run/control.sock'));
    socket.once('connect', () => (socket.destroy(), done(true))).once('error', () => done(false));
  });
}
/** The owner's status through the CLI's `main` in this process, over its real socket. */
async function status(root: string, launcher: ChildProcess) {
  await untilHolds('controller listening', async () => {
    assert.equal(launcher.exitCode, null);
    return await listening(root);
  });
  return await until(
    'controller status available',
    async () => {
      assert.equal(launcher.exitCode, null);
      const result = await runMain(['status', '--root', root, '--json']);
      return result.code === 0 ? (JSON.parse(result.stdout) as Record<string, unknown>) : undefined;
    },
    10,
  );
}
/** The only child of `pid`, from each process's PPID: `/proc/<pid>/task/<pid>/children` needs CONFIG_PROC_CHILDREN, which some kernels lack. */
async function childPid(pid: number): Promise<number> {
  const children: string[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(() => '');
    // The fields after the command name, which may hold spaces and parentheses: state, then PPID.
    if (stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1] === String(pid)) children.push(entry);
  }
  return Number(children.join(' '));
}
async function ownerPid(cliPid: number): Promise<number> {
  const launcher = await childPid(cliPid);
  const owner = await childPid(launcher);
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

/**
 * A `flock` ahead of the real one on the launcher's PATH, so the first owner is a stand-in no production path yet provides: it takes the
 * real lock and runs `first` in place of the owner; every later call is the real `flock` running the real owner. Each call is counted.
 */
async function flockStandIn(parent: string, first: string) {
  const real = spawnSync('sh', ['-c', 'command -v flock'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(real, 'flock on PATH');
  const bin = join(parent, 'bin');
  const calls = join(parent, 'flock-calls');
  await mkdir(bin);
  // The launcher calls `flock --exclusive --nonblock --no-fork --conflict-exit-code 73 <lock> <node> <owner> <root>`: $6 is the lock.
  await writeFile(
    join(bin, 'flock'),
    `#!/bin/sh
echo call >> '${calls}'
[ "$(wc -l < '${calls}')" -eq 1 ] && exec '${real}' "$1" "$2" "$3" "$4" "$5" "$6" sh -c '${first}'
exec '${real}' "$@"
`,
    { mode: 0o700 },
  );
  return { env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, calls: async () => (await readFile(calls, 'utf8')).split('\n').length - 1 };
}

/** A `systemd-notify` ahead of the real one on the launcher's PATH: it records each call and exits with `code`. */
async function systemdNotifyStandIn(parent: string, code: number) {
  const bin = join(parent, 'systemd-notify-bin');
  const calls = join(parent, 'systemd-notify-calls');
  await mkdir(bin);
  await writeFile(join(bin, 'systemd-notify'), `#!/bin/sh\necho "$*" >> '${calls}'\nexit ${code}\n`, { mode: 0o700 });
  return { bin, signals: async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}
/** `prepareController` with a polling interval of 1 s, so a cycle (and its signal) comes within a test's patience. */
async function pollingInstallation(parent: string, name: string): Promise<string> {
  const root = join(parent, name);
  await prepareController(root);
  await writeFile(join(root, 'config.yaml'), `${await readFile(join(root, 'config.yaml'), 'utf8')}pollingSeconds: 1\n`, { mode: 0o600 });
  return root;
}

test(
  'under NOTIFY_SOCKET the controller reports the end of its start once and every completed cycle, and a failing systemd-notify never stops it',
  { timeout: remainingMs() },
  async t => {
    const parent = await mkdtemp(join(tmpdir(), 'factory-heartbeat-'));
    const root = await pollingInstallation(parent, 'installation');
    const notify = await systemdNotifyStandIn(parent, 1);
    const controller = launch(root, false, { ...process.env, PATH: `${notify.bin}:${process.env.PATH}`, NOTIFY_SOCKET: join(parent, 'notify.sock') });
    t.after(async () => {
      controller.child.kill('SIGTERM');
      await controller.ended;
      await rm(parent, { recursive: true, force: true });
    });
    await status(root, controller.child);
    await untilHolds(`three signals: ${controller.stderr()}`, async () => (await notify.signals()).length >= 3);
    const signals = await notify.signals();
    assert.deepEqual(signals.slice(0, 2), ['READY=1', 'WATCHDOG=1'], 'the start ends before the first cycle signal');
    assert.equal(signals.filter(signal => signal === 'READY=1').length, 1, 'one READY=1 per start');
    // The stand-in fails on every call: the controller keeps completing cycles.
    await untilHolds(`a later cycle: ${controller.stderr()}`, async () => (await notify.signals()).length >= 4);
    assert.equal((await notify.signals()).filter(signal => signal === 'READY=1').length, 1, 'still one READY=1');
    const alive = await runMain(['status', '--root', root, '--json']);
    assert.equal(alive.code, 0, alive.stderr);
    assert.equal(controller.child.exitCode, null, 'the failing systemd-notify never stopped the controller');
  },
);

test('without NOTIFY_SOCKET the controller calls no systemd-notify, whatever the PATH holds', { timeout: remainingMs() }, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'factory-heartbeat-off-'));
  const root = await pollingInstallation(parent, 'installation');
  const notify = await systemdNotifyStandIn(parent, 0);
  const controller = launch(root, false, { ...process.env, PATH: `${notify.bin}:${process.env.PATH}` });
  t.after(async () => {
    controller.child.kill('SIGTERM');
    await controller.ended;
    await rm(parent, { recursive: true, force: true });
  });
  await status(root, controller.child);
  // Three polling intervals of a controller that answers and completes cycles: outside systemd no signal is due.
  await setTimeout(3000);
  assert.equal(controller.child.exitCode, null, 'the controller is still running');
  assert.deepEqual(await notify.signals(), [], 'no NOTIFY_SOCKET, no systemd-notify call');
});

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

test('ADR 0017: run refuses a sandbox entry naming the Gondolin adapter before creating operational storage', { timeout: remainingMs() }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-gondolin-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await prepareController(root);
  const lambda = '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}';
  assert.ok(controllerConfiguration.includes(lambda));
  await writeMigratedConfiguration(
    root,
    controllerConfiguration.replace(lambda, '{adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}'),
  );
  const owner = launch(root);
  t.after(async () => {
    owner.child.kill('SIGTERM');
    await owner.ended;
  });
  assert.equal(await owner.ended, 2);
  const refusal = JSON.parse(owner.stderr().trim().split('\n').at(-1)!) as { code: string; errors: unknown };
  assert.deepEqual([refusal.code, refusal.errors], ['CONFIGURATION_INVALID', [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }]]);
  await assert.rejects(lstat(join(root, 'data/control.sqlite')), { code: 'ENOENT' });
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
    const child = spawnSync('flock', [kind!, '--nonblock', '--no-fork', lockPath!, process.execPath, internalOwner, root], {
      encoding: 'utf8',
      timeout: remainingMs(),
    });
    assert.equal(child.error, undefined, child.error?.message);
    assert.equal(child.status, 3, 'a current-PID lock on an unrelated file or a shared lock is not authority');
    assert.match(child.stderr, /CONTROLLER_START_FAILED/);
    await assert.rejects(lstat(join(root, 'data/control.sqlite')), { code: 'ENOENT' });
  }
});

test(
  "an alias of the canonical root meets the running owner's exclusive lock and the internal owner refuses to bypass flock; SIGKILL on " +
    'either launcher process stops the owner cleanly; SIGKILL on the owner releases the lock; restarts keep the pause',
  { timeout: remainingMs() },
  async t => {
    const parent = await mkdtemp(join(tmpdir(), 'factory-owner-'));
    const root = join(parent, 'installation');
    await prepareController(root);
    let owner = launch(root, true);
    t.after(async () => {
      owner.child.kill('SIGTERM');
      await owner.ended;
      await rm(parent, { recursive: true, force: true });
    });
    await status(root, owner.child);
    const pause = await runMain(['pause', '--request-id', 'before-crash', '--root', root, '--json']);
    assert.equal(pause.code, 0, pause.stderr);
    const accepted = JSON.parse(pause.stdout) as Record<string, unknown>;
    assert.deepEqual([accepted.kind, accepted.paused], ['durable', true]);
    // A second start through an alias of the root, or the internal owner without flock, cannot take the running owner's lock.
    const lockBefore = await lstat(join(root, 'data/control.lock'));
    await symlink(root, join(parent, 'alias'));
    const other = launch(join(parent, 'alias'));
    assert.equal(await other.ended, 73);
    assert.match(other.stderr(), /CONTROLLER_ALREADY_RUNNING/);
    const bypass = spawnSync(process.execPath, [internalOwner, root], { encoding: 'utf8', timeout: remainingMs() });
    assert.equal(bypass.status, 3);
    assert.match(bypass.stderr, /CONTROLLER_START_FAILED/);
    assert.equal((await lstat(join(root, 'data/control.lock'))).ino, lockBefore.ino);
    await status(root, owner.child);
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
    process.kill(await childPid(owner.child.pid!), 'SIGKILL');
    assert.equal(await owner.ended, 1);
    await untilHolds('the owner exited', () => gone(pid)); // its descriptors close just before it becomes a zombie
    assert.match(owner.stderr(), /CONTROLLER_PARENT_LOST/);
    owner = launch(root);
    restarted = await status(root, owner.child);
    assert.equal(restarted.paused, true);
    assert.equal(previousRunEnd(restarted), 'clean');
    // The owner itself dies: the kernel releases its lock, and the storage recovers durably (read by import, with no further owner).
    process.kill(await ownerPid(owner.child.pid!), 'SIGKILL');
    assert.equal(await owner.ended, 1);
    const free = spawnSync('flock', ['--exclusive', '--nonblock', join(root, 'data/control.lock'), 'true'], { timeout: remainingMs() });
    assert.equal(free.status, 0, 'the dead owner holds no lock');
    const control = await openControl({ storagePath: join(root, 'data/control.sqlite'), runtimeInventory: 'empty' });
    const stop = new AbortController();
    const running = control.run(stop.signal);
    const recovered = (await control.inspect({ kind: 'status' })) as unknown as Record<string, unknown>;
    stop.abort();
    await running;
    assert.deepEqual([recovered.paused, recovered.dispatch, recovered.historyLength], [true, 'closed', 1]);
  },
);

test('an owner that exits with the new Factory definition code is recreated under the same storage lock', { timeout: remainingMs() }, async t => {
  const parent = await mkdtemp(join(tmpdir(), 'factory-respawn-'));
  const root = join(parent, 'installation');
  await prepareController(root);
  const lockPath = join(root, 'data/control.lock');
  const firstLock = join(parent, 'first-lock');
  const flock = await flockStandIn(parent, `stat -c %i ${lockPath} > ${firstLock}; exit ${newFactoryDefinitionExitCode}`);
  const owner = launch(root, false, flock.env);
  t.after(async () => {
    owner.child.kill('SIGTERM');
    await owner.ended;
    await rm(parent, { recursive: true, force: true });
  });
  // The real owner the launcher recreated answers, under the same lock file.
  const recreated = await status(root, owner.child);
  assert.equal(recreated.paused, false);
  assert.equal(await flock.calls(), 2);
  assert.equal(String((await lstat(lockPath)).ino), (await readFile(firstLock, 'utf8')).trim());
  owner.child.kill('SIGTERM');
  assert.equal(await owner.ended, 0);
  assert.equal(await flock.calls(), 2);
});

test(
  'any other owner exit code, the running controller one included, ends the launcher with that code without recreating',
  { timeout: remainingMs() },
  async t => {
    const parent = await mkdtemp(join(tmpdir(), 'factory-no-respawn-'));
    const root = join(parent, 'installation');
    await prepareController(root);
    t.after(() => rm(parent, { recursive: true, force: true }));
    for (const code of [0, 1, 2, 3, 73]) {
      await rm(join(parent, 'bin'), { recursive: true, force: true });
      await rm(join(parent, 'flock-calls'), { force: true });
      const flock = await flockStandIn(parent, `exit ${code}`);
      const owner = launch(root, false, flock.env);
      assert.equal(await owner.ended, code);
      assert.equal(await flock.calls(), 1, `exit ${code} is not recreated`);
    }
  },
);

test(
  'SIGINT and SIGTERM to the launcher end the owner without recreating it, even when it exits with the new Factory definition code',
  { timeout: remainingMs() },
  async t => {
    const parent = await mkdtemp(join(tmpdir(), 'factory-signal-'));
    const root = join(parent, 'installation');
    await prepareController(root);
    t.after(() => rm(parent, { recursive: true, force: true }));
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      await rm(join(parent, 'bin'), { recursive: true, force: true });
      await rm(join(parent, 'flock-calls'), { force: true });
      const started = join(parent, 'started');
      await rm(started, { force: true });
      // The stand-in owner answers the signal with the new Factory definition code: the stop still wins.
      const flock = await flockStandIn(parent, `trap "exit ${newFactoryDefinitionExitCode}" INT TERM; touch ${started}; while :; do sleep 0.05; done`);
      const owner = launch(root, false, flock.env);
      await until('stand-in owner started', async () => (await lstat(started).catch(() => undefined)) && true);
      owner.child.kill(signal);
      assert.equal(await owner.ended, newFactoryDefinitionExitCode);
      assert.equal(await flock.calls(), 1, `${signal} is not followed by a recreation`);
    }
  },
);

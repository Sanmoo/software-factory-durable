import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ended, remainingMs, untilHolds } from '../runner/budget.js';

// The real `factory web` process: configuration refusals, the started line, the release guard and SIGTERM. What it serves, with and
// without auth, against no controller, a raw socket and the real Control: test/entrypoints/dashboard-server.test.ts, by import.
const password = 'correct-horse-battery-staple';

function web(root: string, args: string[] = [], options: { refreshClock?: boolean } = {}) {
  const clock = options.refreshClock ? { NODE_OPTIONS: `--import=${resolve('dist/test/entrypoints/dashboard-refresh-clock.js')}` } : {};
  const child = spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'web', '--root', root, ...args], {
    env: { PATH: `${root}:${process.env.PATH ?? ''}`, HOME: '/forbidden-personal-profile', ...clock },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let stderr = '';
  child.stderr.on('data', data => {
    stderr += String(data);
  });
  child.stdout.resume();
  const lines = () =>
    stderr
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line) as Record<string, unknown>);
  const exit = ended(child, () => stderr);
  const address = async () => {
    await untilHolds('factory web started', () => lines().some(line => line.event === 'started') || child.exitCode !== null);
    const started = lines().find(line => line.event === 'started');
    assert.ok(started, stderr);
    return `http://${started.address as string}`;
  };
  return { child, exit, lines, stderr: () => stderr, address };
}

async function installation(t: { after(fn: () => Promise<void>): void }, dashboard: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-web-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await mkdir(join(root, 'run'), { mode: 0o700 });
  await writeFile(join(root, 'config.yaml'), `schemaVersion: 1\n${dashboard}`, { mode: 0o600 });
  return root;
}

async function refused(root: string, code: string) {
  const run = web(root);
  const result = await run.exit;
  assert.equal(result.code, 2, run.stderr());
  assert.equal(run.lines().at(-1)?.code, code, run.stderr());
  return run.stderr();
}

test('factory web refuses to start with a stable code for its own errors only', { timeout: remainingMs() }, async t => {
  await refused(await installation(t, 'dashboard: {listen: {host: localhost}}\n'), 'CONFIGURATION_INVALID');
  await refused(await installation(t, 'dashboard: {listen: {host: 0.0.0.0, port: 0}}\n'), 'DASHBOARD_EXPOSED_WITHOUT_AUTH');
  const shortPassword = await installation(t, 'dashboard: {listen: {port: 0}, auth: {username: operador, passwordFile: credentials/dashboard-password}}\n');
  await writeFile(join(shortPassword, 'credentials/dashboard-password'), 'short\n', { mode: 0o600 });
  assert.ok(!(await refused(shortPassword, 'DASHBOARD_PASSWORD_INVALID')).includes('short\\n'));
  const busy = await new Promise<Server>(done => {
    const server = createServer().listen(0, '127.0.0.1', () => done(server));
  });
  t.after(() => new Promise<void>(done => busy.close(() => done())));
  const port = (busy.address() as { port: number }).port;
  await refused(await installation(t, `dashboard: {listen: {port: ${port}}}\n`), 'DASHBOARD_PORT_IN_USE');
});

test('factory web exits with a stable code when a page load finds the installation launcher replaced', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
  const launcher = join(root, 'factory');
  await writeFile(launcher, '#!/bin/sh\n# current release\n', { mode: 0o755 });
  const run = web(root);
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  const base = await run.address();
  assert.deepEqual(
    run.lines().find(line => line.event === 'started'),
    { ...run.lines().find(line => line.event === 'started'), release: 'development', auth: false },
  );
  assert.equal((await fetch(`${base}/`)).status, 200);
  await writeFile(launcher, '#!/bin/sh\n# next release\n');
  await fetch(`${base}/`).catch(() => undefined);
  assert.equal((await run.exit).code, 75, run.stderr());
  assert.deepEqual(run.lines().at(-1), { code: 'RELEASE_REPLACED', message: 'release trocada; inicie de novo' });
});

test('factory web exits on a removed launcher with no page open, within one refresh period', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
  const launcher = join(root, 'factory');
  await writeFile(launcher, '#!/bin/sh\n# current release\n', { mode: 0o755 });
  const run = web(root, [], { refreshClock: true });
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  await run.address();
  await rm(launcher);
  // One refresh period passes on the Painel's clock (dashboard-refresh-clock), with no page load.
  process.kill(-run.child.pid!, 'SIGUSR2');
  assert.equal((await run.exit).code, 75, run.stderr());
  assert.deepEqual(run.lines().at(-1), { code: 'RELEASE_REPLACED', message: 'release trocada; inicie de novo' });
});

test('on SIGTERM factory web stops accepting, finishes the answer in flight and exits 0', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}, auth: {username: operador, passwordFile: credentials/dashboard-password}}\n');
  await writeFile(join(root, 'credentials/dashboard-password'), `${password}\n`, { mode: 0o600 });
  // A raw socket in the controller's place that holds every query until the test lets it go.
  const held: Socket[] = [];
  const endpoint = join(root, 'run', 'control.sock');
  const socket = await new Promise<Server>(done => {
    const server = createServer(connection => held.push(connection)).listen(endpoint, () => done(server));
  });
  t.after(() => new Promise<void>(done => socket.close(() => done())));
  await chmod(endpoint, 0o600);
  const run = web(root);
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  const base = new URL(await run.address());
  assert.equal(run.lines().find(line => line.event === 'started')?.auth, true);
  const inFlight = fetch(base, { headers: { authorization: `Basic ${Buffer.from(`operador:${password}`).toString('base64')}` } });
  await untilHolds('query held by the controller socket', () => held.length === 1);
  run.child.kill('SIGTERM');
  await untilHolds(
    'factory web stopped accepting',
    () =>
      new Promise<boolean>(done => {
        const probe = connect(Number(base.port), base.hostname);
        probe.once('connect', () => {
          probe.destroy();
          done(false);
        });
        probe.once('error', () => done(true));
      }),
  );
  for (const connection of held) connection.destroy();
  assert.equal((await inFlight).status, 200);
  assert.equal((await run.exit).code, 0, run.stderr());
  assert.ok(!run.stderr().includes(password), run.stderr());
});

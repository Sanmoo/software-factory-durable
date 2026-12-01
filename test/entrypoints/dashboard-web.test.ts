import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { access, appendFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ended, remainingMs, untilHolds } from '../runner/budget.js';
import { prepareController } from './controller-configuration.js';
import { githubWorld } from './github-world-fixture.js';

// The real `factory web` on port 0, against no controller, the real controller and a raw socket that only counts connections.
const policy = "default-src 'none'; style-src 'self'";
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

test('without a controller factory web serves GET and HEAD with a CSP on every answer, and nothing else', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
  const run = web(root);
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  const base = await run.address();
  const home = await fetch(`${base}/`);
  const text = await home.text();
  assert.equal(home.status, 200);
  assert.ok(text.includes('Controlador indisponível') && text.includes('Sem observação'), text);
  assert.ok(text.includes('<meta http-equiv="refresh" content="10" />'));
  assert.ok(!/<script/i.test(text));
  const style = await fetch(`${base}/style.css`);
  assert.deepEqual([style.status, style.headers.get('content-type')], [200, 'text/css; charset=utf-8']);
  assert.ok((await style.text()).includes('.strip'));
  const head = await fetch(`${base}/`, { method: 'HEAD' });
  assert.equal(head.status, 200);
  const posted = await fetch(`${base}/`, { method: 'POST', body: 'x' });
  assert.deepEqual([posted.status, posted.headers.get('allow')], [405, 'GET, HEAD']);
  const missing = await fetch(`${base}/works`);
  assert.equal(missing.status, 404);
  for (const response of [home, style, head, posted, missing]) assert.equal(response.headers.get('content-security-policy'), policy);
  // One stderr line per request, without the query string; it is written once the answer is sent.
  await fetch(`${base}/works/x/nowhere?secret=x`);
  await untilHolds('request logged', () => run.lines().some(line => line.event === 'request' && line.status === 404 && line.path === '/works/x/nowhere'));
  assert.ok(!run.stderr().includes('secret=x'));
  run.child.kill('SIGTERM');
  assert.equal((await run.exit).code, 0, run.stderr());
  assert.deepEqual(
    run.lines().find(line => line.event === 'started'),
    { ...run.lines().find(line => line.event === 'started'), release: 'development', auth: false },
  );
});

test('with auth every route answers 401 before any connection to the controller, and the password never shows', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}, auth: {username: operador, passwordFile: credentials/dashboard-password}}\n');
  await writeFile(join(root, 'credentials/dashboard-password'), `${password}\n`, { mode: 0o600 });
  let connections = 0;
  // A raw socket in the controller's place: it only counts who connects and hangs up, so the page sees no controller.
  const endpoint = join(root, 'run', 'control.sock');
  const socket = await new Promise<Server>(done => {
    const server = createServer(connection => {
      connections++;
      connection.destroy();
    }).listen(endpoint, () => done(server));
  });
  t.after(() => new Promise<void>(done => socket.close(() => done())));
  await chmod(endpoint, 0o600);
  const run = web(root);
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  const base = await run.address();
  const credential = (user: string, secret: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` });
  for (const [path, headers] of [
    ['/', {}],
    ['/style.css', {}],
    ['/', credential('operador', 'wrong-password-of-length')],
    ['/', credential('intruso', password)],
    ['/', { authorization: 'Bearer token' }],
  ] as const) {
    const response = await fetch(`${base}${path}`, { headers });
    assert.equal(response.status, 401, path);
    assert.equal(response.headers.get('www-authenticate'), 'Basic realm="Factory", charset="UTF-8"');
    assert.equal(response.headers.get('content-security-policy'), policy);
    assert.equal(await response.text(), '');
  }
  assert.equal(connections, 0, 'no unauthenticated request reaches the controller socket');
  const failure = run.lines().find(line => line.event === 'authentication-failed');
  assert.ok(failure && typeof failure.at === 'string' && typeof failure.peer === 'string', run.stderr());
  const allowed = await fetch(`${base}/`, { headers: credential('operador', password) });
  const text = await allowed.text();
  assert.equal(allowed.status, 200);
  assert.equal(connections, 1);
  assert.ok(text.includes('Controlador incompatível'), 'a channel closed without an answer is not an unavailable controller');
  assert.ok(!text.includes(password));
  run.child.kill('SIGTERM');
  assert.equal((await run.exit).code, 0);
  assert.equal(run.lines().find(line => line.event === 'started')?.auth, true);
  assert.ok(!run.stderr().includes(password) && !run.stderr().includes('intruso'), run.stderr());
});

test(
  'the real controller observed available, then unavailable with its last status, then restarted, one stderr line each',
  { timeout: remainingMs() },
  async t => {
    const world = await githubWorld(t, { issues: [], pulls: [] });
    const root = world.root;
    await prepareController(root);
    await appendFile(join(root, 'config.yaml'), 'dashboard: {listen: {port: 0}}\n');
    const controller = () => {
      const owner = spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'run', '--root', root], {
        env: { PATH: `${root}:${process.env.PATH ?? ''}`, HOME: '/forbidden-personal-profile' },
        stdio: 'ignore',
        detached: true,
      });
      const exit = ended(owner, () => 'controller');
      t.after(async () => {
        owner.kill('SIGTERM');
        await exit;
      });
      return { owner, exit };
    };
    const first = controller();
    // The Painel starts once the controller listens, so its first observation is the available one.
    await untilHolds('controller listening', () =>
      access(join(root, 'run', 'control.sock')).then(
        () => true,
        () => false,
      ),
    );
    const run = web(root);
    t.after(async () => {
      run.child.kill('SIGTERM');
      await run.exit;
    });
    const base = await run.address();
    const observed = async (shown: string) => {
      let text = '';
      await untilHolds(shown, async () => {
        text = await (await fetch(`${base}/`)).text();
        return text.includes(shown);
      });
      return text;
    };
    let text = await observed('Observado às');
    for (const shown of [
      'despacho',
      'Slots <b>0/',
      '<b>0</b> normal',
      '<b>0</b> reparo',
      'Bloqueios <b>0</b>',
      'Perguntas abertas <b>0</b>',
      'Cleanup pendente <b>0</b>',
    ])
      assert.ok(text.includes(shown), `${shown}\n${text}`);
    const paused = await (await fetch(`${base}/?refresh=off`)).text();
    assert.ok(!paused.includes('http-equiv="refresh"') && paused.includes('atualizar agora'));
    const history = await (await fetch(`${base}/works/00000000-0000-4000-8000-000000000000/history`)).text();
    assert.ok(history.includes('Trabalho não encontrado') && !history.includes('http-equiv="refresh"'), history);
    const turnedOn = await (await fetch(`${base}/works/00000000-0000-4000-8000-000000000000/logs?refresh=on`)).text();
    assert.ok(turnedOn.includes('http-equiv="refresh"'), 'a screen that starts paused can be turned on');
    first.owner.kill('SIGTERM');
    await first.exit;
    text = await observed('Controlador indisponível');
    assert.ok(text.includes('mostrando a última observação') && text.includes('<body class="stale">') && text.includes('Slots <b>0/'), text);
    await fetch(`${base}/`);
    controller();
    text = await observed('controlador reiniciado às');
    assert.ok(!text.includes('stale'), text);
    assert.deepEqual(
      run
        .lines()
        .filter(line => line.event === 'controller')
        .map(line => line.state),
      ['available', 'unavailable', 'restarted'],
      run.stderr(),
    );
  },
);

test('factory web exits with a stable code when the installation launcher is replaced or removed', { timeout: remainingMs() }, async t => {
  for (const swap of [(launcher: string) => writeFile(launcher, '#!/bin/sh\n# next release\n'), (launcher: string) => rm(launcher)]) {
    const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
    const launcher = join(root, 'factory');
    await writeFile(launcher, '#!/bin/sh\n# current release\n', { mode: 0o755 });
    const run = web(root);
    t.after(async () => {
      run.child.kill('SIGTERM');
      await run.exit;
    });
    const base = await run.address();
    assert.equal((await fetch(`${base}/`)).status, 200);
    await swap(launcher);
    await fetch(`${base}/`).catch(() => undefined);
    assert.equal((await run.exit).code, 75, run.stderr());
    assert.deepEqual(run.lines().at(-1), { code: 'RELEASE_REPLACED', message: 'release trocada; inicie de novo' });
  }
});

test('factory web exits on a replaced launcher with no page open, within one refresh period', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
  const launcher = join(root, 'factory');
  await writeFile(launcher, '#!/bin/sh\n# current release\n', { mode: 0o755 });
  const run = web(root, [], { refreshClock: true });
  t.after(async () => {
    run.child.kill('SIGTERM');
    await run.exit;
  });
  await run.address();
  await writeFile(launcher, '#!/bin/sh\n# next release\n');
  // One refresh period passes on the Painel's clock (dashboard-refresh-clock), with no page load.
  process.kill(-run.child.pid!, 'SIGUSR2');
  assert.equal((await run.exit).code, 75, run.stderr());
  assert.deepEqual(run.lines().at(-1), { code: 'RELEASE_REPLACED', message: 'release trocada; inicie de novo' });
});

test('on SIGTERM factory web stops accepting, finishes the answer in flight and exits 0', { timeout: remainingMs() }, async t => {
  const root = await installation(t, 'dashboard: {listen: {port: 0}}\n');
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
  const inFlight = fetch(base);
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
});

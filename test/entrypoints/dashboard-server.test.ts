import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { chmod, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveDashboard, type DashboardOptions } from '../../src/dashboard/index.js';
import { migrateStorage, openControl } from '../../src/control/index.js';
import { serveControl } from '../../src/entrypoints/controller/serve.js';
import { githubDoubles, manualClock } from '../control/doubles.js';
import { storageWithPendingQuestion } from '../control/upgrade-fixture.js';
import { divergenceQuestion, human, writeDivergenceFormatSeven, type Case } from '../control/divergence-upgrade-fixture.js';
import { untilHolds } from '../runner/budget.js';

// The Painel's HTTP server by import, on real HTTP at port 0, against no controller, a raw socket that only counts connections, and the
// real Control served on its protocol socket by the owner's own handler (on a fresh storage, and on one an older format left). The process (`factory web`: configuration, refusals, signals,
// release guard, the started line) is dashboard-web.test.ts.
const policy = "default-src 'none'; style-src 'self'";
const password = 'correct-horse-battery-staple';

async function painel(t: TestContext, options: Partial<DashboardOptions> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'painel-server-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'run'), { mode: 0o700 });
  const endpoint = join(root, 'run', 'control.sock');
  const lines: Record<string, unknown>[] = [];
  const server = serveDashboard({ endpoint, log: entry => void lines.push(entry), beforeCycle: async () => {}, ...options });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => new Promise<void>(done => server.close(() => done())));
  return { root, endpoint, lines, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** A raw socket in the controller's place: it only counts who connects and hangs up. */
async function countingSocket(t: TestContext, endpoint: string) {
  const counted = { connections: 0 };
  const socket = await new Promise<Server>(done => {
    const server = createServer(connection => {
      counted.connections++;
      connection.destroy();
    }).listen(endpoint, () => done(server));
  });
  t.after(() => new Promise<void>(done => socket.close(() => done())));
  await chmod(endpoint, 0o600);
  return counted;
}

test('without a controller the Painel serves GET and HEAD with a CSP on every answer, and nothing else', async t => {
  const { base, lines } = await painel(t);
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
  // One log line per request, without the query string; it is written once the answer is sent.
  await fetch(`${base}/works/x/nowhere?secret=x`);
  await untilHolds('request logged', () => lines.some(line => line.event === 'request' && line.status === 404 && line.path === '/works/x/nowhere'));
  assert.ok(!JSON.stringify(lines).includes('secret=x'));
});

test('with auth every route answers 401 before any connection to the controller, and the password never shows', async t => {
  const { base, lines, endpoint } = await painel(t, { auth: { username: 'operador', password } });
  const counted = await countingSocket(t, endpoint);
  const credential = (user: string, secret: string) => ({ authorization: `Basic ${Buffer.from(`${user}:${secret}`).toString('base64')}` });
  for (const [path, headers] of [
    ['/', {}],
    ['/style.css', {}],
    ['/retros', {}],
    ['/retros/00000000-0000-4000-8000-000000000001', {}],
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
  assert.equal(counted.connections, 0, 'no unauthenticated request reaches the controller socket');
  const failure = lines.find(line => line.event === 'authentication-failed');
  assert.ok(failure && typeof failure.at === 'string' && typeof failure.peer === 'string', JSON.stringify(lines));
  const allowed = await fetch(`${base}/`, { headers: credential('operador', password) });
  const text = await allowed.text();
  assert.equal(allowed.status, 200);
  assert.equal(counted.connections, 1);
  assert.ok(text.includes('Controlador incompatível'), 'a channel closed without an answer is not an unavailable controller');
  assert.ok(!text.includes(password));
  assert.ok(!JSON.stringify(lines).includes(password) && !JSON.stringify(lines).includes('intruso'), JSON.stringify(lines));
});

test('the real controller observed available, then unavailable with its last status, then restarted, one log line each', async t => {
  const { base, lines, endpoint, root } = await painel(t);
  const storagePath = join(root, 'control.sqlite');
  /** A Control on the same storage served on the socket by the owner's handler, with no repository to poll. */
  async function controller() {
    const github = githubDoubles({ issues: [], pulls: {} });
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      access: { tracker: github.tracker, repository: github.repository, repositories: [], sources: [] },
      polling: { intervalSeconds: 60, clock: manualClock().clock },
    });
    const status = await control.inspect({ kind: 'status' });
    assert.ok('controller_run_id' in status);
    const stop = new AbortController();
    const running = control.run(stop.signal);
    const server = await serveControl(endpoint, control, status.controller_run_id, () => stop.abort());
    let stopped = false;
    const end = async () => {
      if (stopped) return;
      stopped = true;
      await server.close();
      stop.abort();
      await running;
    };
    t.after(end);
    return end;
  }
  const observed = async (shown: string) => {
    let text = '';
    await untilHolds(shown, async () => {
      text = await (await fetch(`${base}/`)).text();
      return text.includes(shown);
    });
    return text;
  };
  const stopFirst = await controller();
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
  const retros = await (await fetch(`${base}/retros`)).text();
  assert.ok(retros.includes('href="/retros"') && retros.includes('No Retro was registered yet'), retros);
  const retro = await (await fetch(`${base}/retros/00000000-0000-4000-8000-000000000000`)).text();
  assert.ok(retro.includes('não encontrada') && !retro.includes('http-equiv="refresh"'), retro);
  await stopFirst();
  text = await observed('Controlador indisponível');
  assert.ok(text.includes('mostrando a última observação') && text.includes('<body class="stale">') && text.includes('Slots <b>0/'), text);
  const stopSecond = await controller();
  text = await observed('controlador reiniciado às');
  assert.ok(!text.includes('stale'), text);
  assert.deepEqual(
    lines.filter(line => line.event === 'controller').map(line => line.state),
    ['available', 'unavailable', 'restarted'],
    JSON.stringify(lines),
  );
  // The directory hook of `painel` runs first: the controller writing in it stops here, before the test ends.
  await stopSecond();
});

test('after factory-storage-7-to-8 the Painel shows the divergence records of the older format: the Work, its Questions and its history', async t => {
  const { base, endpoint, root } = await painel(t);
  const source = join(root, 'source.sqlite'),
    storagePath = join(root, 'control.sqlite');
  const { waiting } = await storageWithPendingQuestion(source);
  const pages: Record<Case, { detail: string; history: string }> = {} as never;
  for (const kind of ['change', 'lost', 'discard'] as const) {
    await rm(storagePath, { force: true });
    await writeDivergenceFormatSeven(kind, source, storagePath, waiting);
    assert.equal((await migrateStorage(storagePath, { upgradeId: `up-${kind}`, release: 'r-8', previousRelease: 'r-7' })).kind, 'migrated');
    const control = await openControl({ storagePath, runtimeInventory: 'unknown' });
    const status = await control.inspect({ kind: 'status' });
    assert.ok('controller_run_id' in status);
    const stop = new AbortController();
    const running = control.run(stop.signal);
    const server = await serveControl(endpoint, control, status.controller_run_id, () => stop.abort());
    try {
      const page = async (path: string) => {
        let text = '';
        await untilHolds(`${kind}: ${path}`, async () => {
          text = await (await fetch(`${base}${path}?refresh=off`)).text();
          return text.includes(waiting.work_id);
        });
        return text;
      };
      pages[kind] = { detail: await page(`/works/${waiting.work_id}`), history: await page(`/works/${waiting.work_id}/history`) };
    } finally {
      await server.close();
      stop.abort();
      await running;
    }
  }
  for (const [kind, { detail, history }] of Object.entries(pages)) {
    for (const text of [detail, history]) assert.doesNotMatch(text, /Controlador indisponível|Trabalho não encontrado|DIAGNOSTIC_UNAVAILABLE/, kind);
    assert.ok(detail.includes(divergenceQuestion) && detail.includes(human), `${kind}: the divergence and its Question are shown`);
  }
  assert.match(pages.change.detail, new RegExp(`${divergenceQuestion}</b> withdrawn`));
  assert.match(pages.discard.detail, new RegExp(`${divergenceQuestion}</b> answered`));
  assert.ok(pages.lost.detail.includes('HUMAN_CHANGE_RECONCILIATION'), 'the lost commit blocks the Work');
  for (const kind of ['change', 'lost'] as const) assert.ok(pages[kind].history.includes('storage-migration'), `${kind}: the withdrawal is in the history`);
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { configurationDocument, parseInstallationConfiguration } from '../../src/entrypoints/configuration-schema.js';
import { productionProfile, releaseManifestName } from '../../src/entrypoints/release.js';
import { ended } from '../runner/budget.js';
import { runMain } from './cli-main.fixture.js';

// `factory alert <unit>`, the command the alert unit `setup --service` writes runs when the controller's unit enters `failed`: it reads
// the webhook the installation declares and the last JSON line of that unit's journal, and posts them. These cases call the CLI's
// `main` in this process against a local HTTP server and a `journalctl` first on the PATH; only the release's entry gate, which is not
// part of `main`, runs the command as a process.
const unit = 'software-factory-0123456789ab.service';
/** The part of the webhook URL that must never leave the installation: the whole URL is the secret the credential file holds. */
const canary = 'CANARY-webhook-7f3a91';

/** A request the webhook received: its method, its content type and its body. */
type Received = { method: string; contentType: string; body: string };

/** A webhook at a local HTTP server: it records every request and answers with `status`, or never answers at all. */
async function webhook(t: TestContext, status: number | 'never' = 200) {
  const requests: Received[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ method: request.method ?? '', contentType: request.headers['content-type'] ?? '', body: Buffer.concat(chunks).toString('utf8') });
      if (status === 'never') return;
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/services/${canary}`, requests };
}

/** An installation root: its config.yaml, and the webhook credential file `webhook` when one is given. */
async function installation(t: TestContext, { config, webhook: file }: { config: string; webhook?: string | undefined }) {
  const root = await mkdtemp(join(tmpdir(), 'factory-alert-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'config.yaml'), config, { mode: 0o600 });
  if (file !== undefined) await writeFile(join(root, 'credentials', 'webhook'), file, { mode: 0o600 });
  return root;
}

/** A `journalctl` ahead of the real one on a PATH: it records its arguments and prints the journal lines a test gives. */
async function journal(t: TestContext, lines: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-alert-journal-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const journalFile = join(directory, 'journal.lines'),
    argumentsFile = join(directory, 'journal.arguments');
  await writeFile(journalFile, lines.map(line => `${line}\n`).join(''));
  await writeFile(join(directory, 'journalctl'), `#!/bin/sh\nprintf '%s\\n' "$*" > '${argumentsFile}'\ncat '${journalFile}'\n`);
  await chmod(join(directory, 'journalctl'), 0o700);
  return { path: `${directory}:${process.env.PATH ?? ''}`, arguments: () => readFile(argumentsFile, 'utf8') };
}

/**
 * The command as the alert unit runs it: `<root>/factory alert <unit>` with the installation as the working directory. `named` adds the
 * `--root` an operator types by hand; without it the working directory is the installation, as in the unit's own ExecStart. It is the
 * CLI's `main` in this process, which for the call takes the PATH and the working directory the unit's process would have.
 */
async function alertCommand(root: string, { path = process.env.PATH ?? '', named = false } = {}) {
  const inherited = { path: process.env.PATH, directory: process.cwd() };
  process.env.PATH = path;
  process.chdir(root);
  try {
    return await runMain(['alert', unit, ...(named ? ['--root', root] : [])]);
  } finally {
    process.chdir(inherited.directory);
    if (inherited.path === undefined) delete process.env.PATH;
    else process.env.PATH = inherited.path;
  }
}

/** The one JSON line a failed alert writes, parsed, and nothing but it. */
function reason(stderr: string) {
  assert.equal(stderr.trimEnd().split('\n').length, 1, stderr);
  return JSON.parse(stderr) as { code: string; unit: string; message: string };
}

const complete = (alerts?: string) => 'schemaVersion: 5\ngithubApp: {appId: 123, privateKeyFile: credentials/github-app.pem}\nsandboxes: []\n' + (alerts ?? '');

test('the alert posts the failed unit and the last journal line that names a code, and prints nothing', async t => {
  const server = await webhook(t);
  const root = await installation(t, { config: complete('alerts: {webhookFile: credentials/webhook}\n'), webhook: `${server.url}\n` });
  const lines = await journal(t, [
    '# the unit ended; the refusal follows',
    '{"code":"RUNTIME_INVENTORY_UNKNOWN","message":"An adapter could not be listed."}',
    'a line of the Node runtime, not JSON',
    '{"code":"CONFIGURATION_INVALID","errors":[{"code":"CONFIGURATION_INVALID","path":"pollingSeconds"}],"message":"Complete the explicit configuration."}',
  ]);

  const run = await alertCommand(root, { path: lines.path });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, '', 'the command writes nothing on stdout');
  assert.equal(run.stderr, '', 'a delivered alert says nothing');
  assert.deepEqual(
    server.requests.map(request => [request.method, request.contentType, JSON.parse(request.body)]),
    [
      [
        'POST',
        'application/json',
        {
          text: `${unit} failed: CONFIGURATION_INVALID: Complete the explicit configuration.`,
          unit,
          code: 'CONFIGURATION_INVALID',
          message: 'Complete the explicit configuration.',
        },
      ],
    ],
  );
  // The last line with a code, not the first: the earlier warning of the same journal is not the reason of the failure.
  assert.doesNotMatch(server.requests[0]!.body, /RUNTIME_INVENTORY_UNKNOWN/);
  assert.match(await lines.arguments(), new RegExp(`^--user -u ${unit} `), 'it reads the user journal of that unit');
  assert.doesNotMatch(run.stdout + run.stderr, new RegExp(canary), 'the webhook URL is a secret: it is never printed');
});

test('a config.yaml the installation refuses still alerts when its alerts.webhookFile is readable', async t => {
  const server = await webhook(t);
  const config = complete('alerts: {webhookFile: credentials/webhook}\npollingSeconds: 0\n');
  const refused = parseInstallationConfiguration(configurationDocument(config));
  assert.equal(refused.valid, false, "this document is the installation's own reason to refuse the controller's start");
  const root = await installation(t, { config, webhook: server.url });
  const lines = await journal(t, ['{"code":"CONFIGURATION_INVALID","message":"Complete the explicit configuration."}']);

  const run = await alertCommand(root, { path: lines.path, named: true });
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.deepEqual(
    server.requests.map(request => JSON.parse(request.body)),
    [
      {
        text: `${unit} failed: CONFIGURATION_INVALID: Complete the explicit configuration.`,
        unit,
        code: 'CONFIGURATION_INVALID',
        message: 'Complete the explicit configuration.',
      },
    ],
  );
  assert.doesNotMatch(run.stdout + run.stderr, new RegExp(canary));
});

test('a journal with no JSON line that names a code still alerts, saying so', async t => {
  const server = await webhook(t);
  const root = await installation(t, { config: complete('alerts: {webhookFile: credentials/webhook}\n'), webhook: server.url });
  const lines = await journal(t, ['{"event":"started","at":"2026-12-11T00:00:00.000Z"}', 'a line of the Node runtime, not JSON']);

  const run = await alertCommand(root, { path: lines.path });
  assert.equal(run.code, 0, run.stderr);
  assert.deepEqual(
    server.requests.map(request => JSON.parse(request.body)),
    [{ text: `${unit} failed, and its journal ends without a JSON line that names a code.`, unit, code: null, message: null }],
  );
});

test('without a declared webhook the alert writes the reason on stderr and exits 0', async t => {
  const server = await webhook(t);
  const root = await installation(t, { config: complete() });

  const run = await alertCommand(root);
  assert.equal(run.code, 0, run.stderr);
  assert.equal(run.stdout, '');
  assert.deepEqual(reason(run.stderr), {
    code: 'ALERT_WEBHOOK_MISSING',
    unit,
    message: 'config.yaml declares no alerts.webhookFile under credentials/, so the alert has nowhere to go.',
  });
  assert.deepEqual(server.requests, [], 'nothing is posted without a webhook');
});

test('a webhook file that is missing, unreadable or holds no URL is a reason on stderr, and the command still exits 0', async t => {
  const server = await webhook(t);
  const declared = 'alerts: {webhookFile: credentials/webhook}\n';
  const expected = {
    code: 'ALERT_WEBHOOK_UNREADABLE',
    unit,
    message: 'The alerts webhook file under credentials/ is unreadable or holds no http(s) URL, so nothing was sent.',
  };
  const missing = await alertCommand(await installation(t, { config: complete(declared) }));
  assert.equal(missing.code, 0, missing.stderr);
  assert.deepEqual(reason(missing.stderr), expected);
  const notAUrl = await alertCommand(await installation(t, { config: complete(declared), webhook: 'not a webhook\n' }));
  assert.equal(notAUrl.code, 0, notAUrl.stderr);
  assert.deepEqual(reason(notAUrl.stderr), expected);
  assert.deepEqual(server.requests, [], 'nothing is posted without a readable webhook');
});

test('a POST that fails, that is refused or that the webhook never answers is a reason on stderr, never the URL', async t => {
  const config = complete('alerts: {webhookFile: credentials/webhook}\n');
  const expected = {
    code: 'ALERT_POST_FAILED',
    unit,
    message: 'The POST to the webhook failed or passed its timeout, so the alert was not delivered.',
  };
  const failing = await webhook(t, 500);
  const refusedStatus = await alertCommand(await installation(t, { config, webhook: failing.url }));
  assert.equal(refusedStatus.code, 0, refusedStatus.stderr);
  assert.deepEqual(reason(refusedStatus.stderr), expected);
  const silent = await webhook(t, 'never');
  const timeout = await alertCommand(await installation(t, { config, webhook: silent.url }));
  assert.equal(timeout.code, 0, timeout.stderr);
  assert.deepEqual(reason(timeout.stderr), expected);
  for (const run of [refusedStatus, timeout]) {
    assert.equal(run.stdout, '');
    assert.doesNotMatch(run.stdout + run.stderr, new RegExp(canary), 'the webhook URL never reaches stdout, stderr or the journal');
  }
});

/**
 * An installation whose release declares a Node range the running Node is outside of: the release tree is the compiled CLI under
 * `releases/<id>/dist/src`, with a manifest, and the module of modules is the checkout's own at the installation root. The command runs
 * as the release launcher runs it, so the release's entry gate is the one that decides.
 */
async function refusedNode(t: TestContext, { config, webhook: file }: { config: string; webhook?: string | undefined }) {
  const root = await installation(t, { config, webhook: file });
  const release = join(root, 'releases', 'r-alert');
  await cp(resolve('dist', 'src'), join(release, 'dist', 'src'), { recursive: true });
  await writeFile(join(release, 'package.json'), JSON.stringify({ type: 'module' }) + '\n');
  const manifest = releaseManifestName;
  await writeFile(
    join(release, manifest),
    JSON.stringify({
      schemaVersion: 1,
      kind: 'software-factory-release',
      release: 'r-alert',
      builtAt: '2026-12-11T00:00:00.000Z',
      node: { version: '99.0.0', major: 99, minimum: '99.0.0' },
      launcher: { path: 'factory', sha256: '0'.repeat(64) },
      production: { id: productionProfile.id },
      qualification: { status: 'unqualified', statement: 'Synthetic release, never qualified.' },
      metadata: {},
    }),
  );
  await symlink(resolve('node_modules'), join(root, 'node_modules'));
  return { root, release: join(release, 'dist', 'src', 'entrypoints', 'cli.js') };
}

test('the alert runs and posts even when the release declares a Node the running one is outside of, where no other command runs', async t => {
  const server = await webhook(t);
  const refused = await refusedNode(t, { config: complete('alerts: {webhookFile: credentials/webhook}\n'), webhook: server.url });
  const lines = await journal(t, ['{"code":"RELEASE_NODE_UNSUPPORTED","message":"Node 24.21.0 is running; the release requires another one."}']);

  const child = spawn(process.execPath, [refused.release, 'alert', unit], {
    cwd: refused.root,
    env: { ...process.env, PATH: lines.path },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const stdout: string[] = [],
    stderr: string[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
  const exit = await ended(child, () => 'the alert command of a refused Node');
  assert.equal(exit.code, 0, stderr.join(''));
  assert.doesNotMatch(stderr.join(''), /RELEASE_NODE_UNSUPPORTED[^"]*"code"|"code":"RELEASE_NODE_UNSUPPORTED"/, 'the entry gate did not refuse it');
  assert.doesNotMatch(stdout.join('') + stderr.join(''), new RegExp(canary), 'the webhook URL never reaches the stdout or the stderr of the process');
  assert.deepEqual(
    server.requests.map(request => JSON.parse(request.body)),
    [
      {
        text: `${unit} failed: RELEASE_NODE_UNSUPPORTED: Node 24.21.0 is running; the release requires another one.`,
        unit,
        code: 'RELEASE_NODE_UNSUPPORTED',
        message: 'Node 24.21.0 is running; the release requires another one.',
      },
    ],
  );
});

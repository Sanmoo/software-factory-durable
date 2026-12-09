import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { readDashboardPassword } from '../../src/entrypoints/dashboard-configuration.js';
import { doctor } from '../../src/entrypoints/doctor.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// The optional `dashboard` block of config.yaml: where the Painel listens and whether it asks for a password.
const current = (rest = '') => `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}
ticketSources:
  - {tracker: github, repository: equipe/checkout-web, discover: true}
${rest}`;

async function installation(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-dashboard-'));
  await chmod(root, 0o700);
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
  return root;
}
async function read(yaml: string) {
  const root = await installation(yaml);
  try {
    return (await readConfiguration(root)).configuration;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function dashboardOf(yaml: string) {
  const configuration = await read(yaml);
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) throw new Error('unreachable');
  return configuration.effective.dashboard;
}
const refused = async (yaml: string) => {
  const configuration = await read(yaml);
  return configuration.valid ? [] : configuration.errors.map(error => `${error.code}:${error.path}`);
};

test('without a dashboard block the Painel listens on 127.0.0.1:8420 with authentication off', async () => {
  assert.deepEqual(await dashboardOf(current()), { listen: { host: '127.0.0.1', port: 8420 } });
});

test('the dashboard block is accepted under the current schema version, with IPv4 or IPv6 hosts and an auth user', async () => {
  assert.deepEqual(
    await dashboardOf(current(`dashboard:\n  listen: {host: '::1', port: 9000}\n  auth: {username: operador, passwordFile: credentials/dashboard-password}\n`)),
    { listen: { host: '::1', port: 9000 }, auth: { username: 'operador', passwordFile: 'credentials/dashboard-password' } },
  );
  assert.deepEqual(await dashboardOf(current('dashboard:\n  listen: {host: 10.0.0.5}\n')), { listen: { host: '10.0.0.5', port: 8420 } });
});

test('the dashboard block refuses a host name, a username with a colon and a password file outside credentials/', async () => {
  assert.deepEqual(await refused(current('dashboard:\n  listen: {host: localhost}\n')), ['CONFIGURATION_INVALID:dashboard.listen.host']);
  assert.deepEqual(await refused(current('dashboard:\n  auth: {username: "op:erador", passwordFile: credentials/p}\n')), [
    'CONFIGURATION_INVALID:dashboard.auth.username',
  ]);
  assert.deepEqual(await refused(current('dashboard:\n  auth: {username: operador, passwordFile: data/p}\n')), [
    'CONFIGURATION_INVALID:dashboard.auth.passwordFile',
  ]);
  assert.deepEqual(await refused(current('dashboard:\n  listen: {port: 70000}\n')), ['CONFIGURATION_INVALID:dashboard.listen.port']);
  assert.deepEqual(await refused(current('dashboard:\n  public: true\n')), ['CONFIGURATION_INVALID:dashboard']);
});

async function dashboardChecks(yaml: string, password?: { content: string; mode: number }) {
  const root = await installation(yaml);
  try {
    if (password) await writeFile(join(root, 'credentials', 'dashboard-password'), password.content, { mode: password.mode });
    return (await doctor(root, { triageHost: async () => [] })).checks
      .filter(check => check.id.startsWith('dashboard:'))
      .map(check => `${check.id}:${check.status}`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const auth = '  auth: {username: operador, passwordFile: credentials/dashboard-password}\n';

test('doctor reports a listen address outside loopback without auth as an error, and accepts loopback without auth', async () => {
  assert.deepEqual(await dashboardChecks(current()), ['dashboard:listen:ok']);
  assert.deepEqual(await dashboardChecks(current('dashboard:\n  listen: {host: 127.8.0.1}\n')), ['dashboard:listen:ok']);
  assert.deepEqual(await dashboardChecks(current("dashboard:\n  listen: {host: '::1'}\n")), ['dashboard:listen:ok']);
  assert.deepEqual(await dashboardChecks(current('dashboard:\n  listen: {host: 0.0.0.0}\n')), ['dashboard:listen:blocked']);
  assert.deepEqual(await dashboardChecks(current("dashboard:\n  listen: {host: '::'}\n")), ['dashboard:listen:blocked']);
  assert.deepEqual(await dashboardChecks(current(`dashboard:\n  listen: {host: 0.0.0.0}\n${auth}`), { content: 'a'.repeat(16), mode: 0o600 }), [
    'dashboard:listen:ok',
    'dashboard:password-file:ok',
  ]);
});

test('doctor refuses a password file that is missing, not mode 0600 or shorter than 16 characters without its final line break', async () => {
  const withAuth = current(`dashboard:\n${auth}`);
  const password = async (file?: { content: string; mode: number }) => (await dashboardChecks(withAuth, file))[1];
  assert.equal(await password(), 'dashboard:password-file:blocked');
  assert.equal(await password({ content: 'a'.repeat(16), mode: 0o640 }), 'dashboard:password-file:blocked');
  assert.equal(await password({ content: 'a'.repeat(16), mode: 0o400 }), 'dashboard:password-file:blocked');
  assert.equal(await password({ content: `${'a'.repeat(15)}\n`, mode: 0o600 }), 'dashboard:password-file:blocked');
  assert.equal(await password({ content: `${'a'.repeat(16)}\n`, mode: 0o600 }), 'dashboard:password-file:ok');
});

test('the Painel password is read without its final line break and never reaches the doctor report', async () => {
  const root = await installation(current());
  try {
    await writeFile(join(root, 'credentials', 'dashboard-password'), 'synthetic-dashboard-secret\n', { mode: 0o600 });
    assert.deepEqual(await readDashboardPassword(root, 'credentials/dashboard-password'), { status: 'ok', password: 'synthetic-dashboard-secret' });
    await writeMigratedConfiguration(root, current(`dashboard:\n${auth}`), { mode: 0o600 });
    assert.doesNotMatch(JSON.stringify(await doctor(root, { triageHost: async () => [] })), /synthetic-dashboard-secret/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../../src/entrypoints/doctor.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// v2 ticket 02: `factory doctor` of a Lambda installation, composed in-process over the in-memory account (the CLI itself would run `aws`).
const lambda = (concurrency = 1) => `{adapter: lambda, concurrency: ${concurrency}, schemaVersion: 1, awsProfile: factory, installation: acme}`;
const configuration = (...sandboxes: string[]) => `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
${sandboxes.map(entry => `  - ${entry}\n`).join('')}repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
`;
async function diagnose(t: { after(fn: () => unknown): void }, yaml: string, fake = lambdaAccountFake(), hostTools: readonly string[] = ['ssh', 'websocat']) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lambda-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
  const report = await doctor(root, { lambdaService: fake.service, hostTool: async executable => hostTools.includes(executable) });
  assert.deepEqual(await readdir(root), ['config.yaml', 'factory.yaml'], 'doctor writes nothing: no AWS credential or cache enters the installation');
  return { report, fake, check: (id: string) => report.checks.find(item => item.id === id) };
}

test("doctor accepts a Lambda installation, shows its effective profile and diagnoses the account instead of this host's virtualization", async t => {
  const { report, check, fake } = await diagnose(t, configuration(lambda(2)));
  assert.equal(report.configuration.valid, true);
  if (!report.configuration.valid) return;
  assert.deepEqual(
    report.configuration.effective.sandboxes.map(item => [item.adapter, item.concurrency]),
    [['lambda', 2]],
  );
  assert.deepEqual(report.configuration.effective.sandboxes[0]?.configuration, {
    adapter: 'lambda',
    schemaVersion: 1,
    awsProfile: 'factory',
    installation: 'acme',
    region: 'us-east-1',
    architecture: 'arm64',
    baselineMemoryMiB: 1024,
    additionalOsCapabilities: ['ALL'],
    maxBootSeconds: 28200,
    rotationMarginSeconds: 1800,
    observationIntervalSeconds: 30,
  });
  for (const id of [
    'host-ssh',
    'host-websocat',
    'lambda-identity',
    'lambda-region',
    'lambda-permissions',
    'lambda-build-role',
    'lambda-artifact-bucket',
    'lambda-quota',
  ])
    assert.equal(check(id)?.status, 'ok', id);
  for (const id of ['kvm-access', 'qemu-system-x86_64', 'capacity', 'environment-identity']) assert.equal(check(id), undefined, id);
  assert.deepEqual(fake.mutations, []);
});

test('doctor diagnoses the configured Builder concurrency against the account quota, a missing permission and a missing resource', async t => {
  const fake = lambdaAccountFake();
  fake.account.denied = ['lambda:CreateMicrovmAuthToken'];
  fake.account.buckets = {};
  const { report, check } = await diagnose(t, configuration(lambda(3)), fake);
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('lambda-quota')?.status, 'blocked');
  assert.equal(check('lambda-permission:lambda:CreateMicrovmAuthToken')?.status, 'blocked');
  assert.equal(check('lambda-artifact-bucket')?.status, 'blocked');
  assert.equal(report.configuration.valid && report.configuration.effective.sandboxes[0]?.concurrency, 3, 'concurrency is never adjusted');
});

test('doctor blocks a Lambda installation whose host lacks a tool of the channel, before any boot is tried', async t => {
  const { report, check, fake } = await diagnose(t, configuration(lambda()), lambdaAccountFake(), ['ssh']);
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('host-ssh')?.status, 'ok');
  assert.equal(check('host-websocat')?.status, 'blocked');
  assert.deepEqual(fake.mutations, []);
});

test('ADR 0017: doctor refuses an entry naming the Gondolin adapter at its adapter and runs no host check of it', async t => {
  const gondolin = '{adapter: gondolin, concurrency: 2, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}';
  for (const sandboxes of [[gondolin], [lambda(2), gondolin]]) {
    const { report, check, fake } = await diagnose(t, configuration(...sandboxes));
    const at = `sandboxes.${sandboxes.length - 1}.adapter`;
    assert.deepEqual(report.configuration, { valid: false, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: at }] }, at);
    for (const id of ['kvm-access', 'qemu-system-x86_64', 'sandbox-release', 'capacity', 'environment-identity', 'release:assets-required'])
      assert.equal(check(id), undefined, id);
    assert.deepEqual(fake.mutations, []);
  }
});

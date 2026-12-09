import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../../src/entrypoints/doctor.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// `factory doctor` of an installation with a Daytona entry, composed in-process over the in-memory Daytona organization and AWS account.
const lambda = '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory, installation: acme}';
const daytona = '{adapter: daytona, concurrency: 2, schemaVersion: 1, installation: acme, apiKeyFile: credentials/daytona-api-key}';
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
async function diagnose(t: { after(fn: () => unknown): void }, yaml: string, { key = true, hostTools = ['ssh', 'websocat'] } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-daytona-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  if (key) await writeFile(join(root, 'credentials', 'daytona-api-key'), 'dtn_' + 'test-key', { mode: 0o600 });
  const fake = daytonaAccountFake();
  const report = await doctor(root, {
    lambdaService: lambdaAccountFake().service,
    hostTool: async executable => hostTools.includes(executable),
    daytonaService: fake.service,
  });
  return { report, fake, check: (id: string) => report.checks.find(item => item.id === id) };
}

test('doctor accepts Lambda and Daytona together, each with its own Slots and its own diagnosis', async t => {
  const { report, check } = await diagnose(t, configuration(lambda, daytona));
  assert.equal(report.configuration.valid, true);
  if (!report.configuration.valid) return;
  assert.deepEqual(
    report.configuration.effective.sandboxes.map(item => [item.adapter, item.concurrency]),
    [
      ['lambda', 1],
      ['daytona', 2],
    ],
  );
  for (const id of ['lambda-identity', 'daytona-api-key-file', 'daytona-api', 'daytona-region']) assert.equal(check(id)?.status, 'ok', id);
  // Both adapters reach their guests over the same SSH channel: its host tools are checked once.
  assert.deepEqual(
    report.checks.filter(item => item.id.startsWith('host-')).map(item => [item.id, item.status]),
    [
      ['host-ssh', 'ok'],
      ['host-websocat', 'ok'],
    ],
  );
});

test('doctor of a Daytona-only installation checks the host tools of the SSH channel', async t => {
  const { report, check } = await diagnose(t, configuration(daytona), { hostTools: ['ssh'] });
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('host-ssh')?.status, 'ok');
  assert.equal(check('host-websocat')?.status, 'blocked');
  assert.match(check('host-websocat')?.message ?? '', /`websocat`/);
});

test('doctor blocks a Daytona entry without its key file and says where to write the key', async t => {
  const { report, check, fake } = await diagnose(t, configuration(daytona), { key: false });
  assert.equal(report.configuration.valid, true);
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('daytona-api-key-file')?.status, 'blocked');
  assert.match(check('daytona-api-key-file')?.nextStep ?? '', /credentials\/daytona-api-key/);
  assert.deepEqual(fake.calls, []);
  // Only the adapters the configuration names are diagnosed.
  assert.equal(
    report.checks.some(item => item.id.startsWith('lambda-')),
    false,
  );
});

test('doctor refuses an inline Daytona key at its field, with the next step and without repeating it', async t => {
  const key = ['dtn', 'f'.repeat(40)].join('_');
  const { report } = await diagnose(t, configuration(daytona.replace('}', `, apiKey: ${key}}`)));
  assert.equal(report.code, 'INVALID_CONFIGURATION');
  assert.equal(report.configuration.valid, false);
  if (report.configuration.valid) return;
  assert.deepEqual(
    report.configuration.errors.map(error => error.path),
    ['sandboxes.0.apiKey'],
  );
  assert.match(JSON.stringify(report.configuration.errors), /apiKeyFile/);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(key));
});

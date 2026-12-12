import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { doctor } from '../../src/entrypoints/doctor.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { lizardAccountFake } from '../sandbox/lizard-service-fake.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// `factory doctor` of an installation with a Lizard entry, composed in-process over the in-memory Lizard account.
const lambda = '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory, installation: acme}';
const lizard = '{adapter: lizard, concurrency: 2, schemaVersion: 1, installation: acme, apiKeyFile: credentials/lizard-api-key, projectId: proj_acme}';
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
async function diagnose(
  t: { after(fn: () => unknown): void },
  yaml: string,
  {
    key = true,
    hostTools = ['ssh', 'websocat'],
    account,
  }: { key?: boolean; hostTools?: string[]; account?: (fake: ReturnType<typeof lizardAccountFake>) => void } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  if (key) await writeFile(join(root, 'credentials', 'lizard-api-key'), ['liz', 'test-key'].join('_'), { mode: 0o600 });
  const fake = lizardAccountFake();
  account?.(fake);
  const report = await doctor(root, {
    lambdaService: lambdaAccountFake().service,
    hostTool: async executable => hostTools.includes(executable),
    lizardService: fake.service,
  });
  return { report, fake, check: (id: string) => report.checks.find(item => item.id === id) };
}

test('doctor accepts Lambda and Lizard together, each with its own Slots and its own diagnosis', async t => {
  const { report, check, fake } = await diagnose(t, configuration(lambda, lizard));
  assert.equal(report.configuration.valid, true);
  if (!report.configuration.valid) return;
  assert.deepEqual(
    report.configuration.effective.sandboxes.map(item => [item.adapter, item.concurrency]),
    [
      ['lambda', 1],
      ['lizard', 2],
    ],
  );
  for (const id of ['lambda-identity', 'lizard-api-key-file', 'lizard-api', 'lizard-project', 'lizard-region']) assert.equal(check(id)?.status, 'ok', id);
  // Every adapter reaches its guest over the same SSH channel: its host tools are checked once.
  assert.deepEqual(
    report.checks.filter(item => item.id.startsWith('host-')).map(item => [item.id, item.status]),
    [
      ['host-ssh', 'ok'],
      ['host-websocat', 'ok'],
    ],
  );
  // Read-only: the diagnosis listed the projects and the regions of the account and created nothing.
  assert.deepEqual(
    fake.calls.map(call => call.operation),
    ['projects', 'regions'],
  );
});

test('doctor of a Lizard-only installation checks the host tools of the SSH channel', async t => {
  const { report, check } = await diagnose(t, configuration(lizard), { hostTools: ['ssh'] });
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('host-ssh')?.status, 'ok');
  assert.equal(check('host-websocat')?.status, 'blocked');
  assert.match(check('host-websocat')?.message ?? '', /`websocat`/);
});

test('doctor blocks a Lizard entry without its key file and says where to write the key', async t => {
  const { report, check, fake } = await diagnose(t, configuration(lizard), { key: false });
  assert.equal(report.configuration.valid, true);
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  assert.equal(check('lizard-api-key-file')?.status, 'blocked');
  assert.match(check('lizard-api-key-file')?.nextStep ?? '', /credentials\/lizard-api-key/);
  assert.deepEqual(fake.calls, []);
  // Only the adapters the configuration names are diagnosed.
  assert.equal(
    report.checks.some(item => item.id.startsWith('lambda-')),
    false,
  );
});

test('doctor blocks a Lizard entry whose account refuses the key, lacks the project or does not offer the region', async t => {
  const refused = await diagnose(t, configuration(lizard), { account: fake => void (fake.account.keys = {}) });
  const api = refused.check('lizard-api');
  assert.equal(api?.status, 'blocked');
  assert.match(api?.message ?? '', /refuses the key/);
  assert.match(api?.nextStep ?? '', /credentials\/lizard-api-key/);
  const scoped = await diagnose(t, configuration(lizard), {
    account: fake => void (fake.account.keys = { [['liz', 'test-key'].join('_')]: { name: 'factory', projects: ['proj_other'] } }),
  });
  assert.equal(scoped.check('lizard-api')?.status, 'ok');
  assert.equal(scoped.check('lizard-project')?.status, 'blocked');
  assert.match(scoped.check('lizard-project')?.nextStep ?? '', /`projectId`/);
  const unoffered = await diagnose(t, configuration(lizard.replace('proj_acme', 'proj_acme, region: br-south-1')));
  assert.equal(unoffered.check('lizard-region')?.status, 'blocked');
  assert.match(unoffered.check('lizard-region')?.message ?? '', /br-south-1/);
  assert.match(unoffered.check('lizard-region')?.nextStep ?? '', /us-east-1/);
});

test('doctor refuses an inline Lizard key at its field, with the next step and without repeating it', async t => {
  const key = ['liz', 'f'.repeat(40)].join('_');
  const { report } = await diagnose(t, configuration(lizard.replace('}', `, apiKey: ${key}}`)));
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

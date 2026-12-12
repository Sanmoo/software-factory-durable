import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox } from '../../src/sandbox/index.js';
import { lizardAccountFake } from './lizard-service-fake.js';

// `validate` of a Lizard entry against the in-memory Lizard account: the key file, the API with that key, the project it reaches and the
// region the API offers, plus the boot duration every adapter reports. Read-only: nothing is created or started.
const key = ['liz', 'test-key'].join('_');
const profile = { adapter: 'lizard', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/lizard-api-key', projectId: 'proj_acme' };

async function installation(t: TestContext, content: string | null = key) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-validate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  if (content !== null) await writeFile(join(root, profile.apiKeyFile), `${content}\n`, { mode: 0o600 });
  return root;
}
async function validate(root: string, fake: ReturnType<typeof lizardAccountFake>, configuration: object = profile) {
  const report = await createSandbox({ root, adapter: 'lizard', lizardService: fake.service, hostTool: async () => true }).validate(configuration);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(key), 'the key never appears in a diagnostic');
  return Object.fromEntries(report.checks.map(check => [check.id, check]));
}

test('a reachable account with the project and the region of the profile passes, with the long boot default reported as not proven', async t => {
  const fake = lizardAccountFake();
  const checks = await validate(await installation(t), fake);
  assert.deepEqual(
    Object.entries(checks).map(([id, check]) => [id, check.status]),
    [
      ['host-ssh', 'ok'],
      ['host-websocat', 'ok'],
      ['lizard-api-key-file', 'ok'],
      ['lizard-api', 'ok'],
      ['lizard-project', 'ok'],
      ['lizard-region', 'ok'],
      ['lizard-boot-duration', 'unverified'],
    ],
  );
  assert.match(checks['lizard-project']!.message, /proj_acme/);
  assert.match(checks['lizard-region']!.message, /us-east-1/);
  assert.deepEqual(
    fake.calls.map(call => [call.operation, call.apiKey]),
    [
      ['projects', key],
      ['regions', key],
    ],
  );
  const short = await validate(await installation(t), fake, { ...profile, maxBootSeconds: 3600, rotationMarginSeconds: 600 });
  assert.equal(short['lizard-boot-duration']!.status, 'ok');
});

test('without a private key file nothing is contacted, and the next step names the file', async t => {
  for (const prepare of [
    async () => installation(t, null),
    async () => installation(t, ''),
    async () => {
      const root = await installation(t);
      await chmod(join(root, profile.apiKeyFile), 0o644);
      return root;
    },
  ]) {
    const fake = lizardAccountFake();
    const checks = await validate(await prepare(), fake);
    assert.equal(checks['lizard-api-key-file']!.status, 'blocked');
    assert.match(checks['lizard-api-key-file']!.nextStep, /credentials\/lizard-api-key/);
    assert.equal(checks['lizard-api']!.status, 'unverified');
    assert.deepEqual(fake.calls, []);
  }
});

test('a refused key, an API that does not answer and a project out of the key reach each block with their own cause', async t => {
  const refused = await validate(await installation(t), lizardAccountFake({ keys: {} }));
  assert.equal(refused['lizard-api']!.status, 'blocked');
  assert.match(refused['lizard-api']!.message, /refuses the key/);
  assert.match(refused['lizard-api']!.nextStep, /Lizard API key/);
  const down = await validate(await installation(t), lizardAccountFake({ reachable: false }));
  assert.equal(down['lizard-api']!.status, 'blocked');
  assert.match(down['lizard-api']!.message, /did not answer/);
  assert.equal(down['lizard-project'], undefined);
  // The key is valid but scoped to another project: the API answers, the project is not among the ones it reaches.
  const scope = lizardAccountFake({ keys: { [key]: { name: 'factory', projects: ['proj_other'] } } });
  const narrow = await validate(await installation(t), scope);
  assert.equal(narrow['lizard-api']!.status, 'ok');
  assert.equal(narrow['lizard-project']!.status, 'blocked');
  assert.match(narrow['lizard-project']!.message, /proj_acme/);
  assert.match(narrow['lizard-project']!.nextStep, /`projectId`/);
  assert.equal(narrow['lizard-region']!.status, 'ok');
});

test('a region the API does not offer, or one that accepts no workload, blocks with the regions it does offer', async t => {
  const unoffered = await validate(await installation(t), lizardAccountFake(), { ...profile, region: 'br-south-1' });
  assert.equal(unoffered['lizard-region']!.status, 'blocked');
  assert.match(unoffered['lizard-region']!.message, /br-south-1/);
  assert.match(unoffered['lizard-region']!.message, /us-east-1/);
  assert.match(unoffered['lizard-region']!.nextStep, /us-east-1/);
  const closed = await validate(await installation(t), lizardAccountFake(), { ...profile, region: 'sa-east-1' });
  assert.equal(closed['lizard-region']!.status, 'blocked');
  assert.match(closed['lizard-region']!.message, /accepts no new workload/);
});

test('an invalid Lizard profile is refused without reading the key or contacting the account', async t => {
  const fake = lizardAccountFake();
  const report = await createSandbox({ root: await installation(t), adapter: 'lizard', lizardService: fake.service, hostTool: async () => true }).validate({
    ...profile,
    size: 'huge',
  });
  assert.equal(report.configuration.valid, false);
  assert.deepEqual(report.checks, []);
  assert.deepEqual(fake.calls, []);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox } from '../../src/sandbox/index.js';
import { daytonaAccountFake } from './daytona-service-fake.js';

// `validate` of a Daytona entry against the in-memory Daytona organization: the key file, the API with the key, an amd64 region of the
// CPU catalog and the boot duration. Read-only: it creates nothing in the organization.
const key = 'dtn_' + 'test-key';
const profile = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };

async function installation(t: TestContext, content: string | null = key) {
  const root = await mkdtemp(join(tmpdir(), 'factory-daytona-validate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  if (content !== null) await writeFile(join(root, profile.apiKeyFile), `${content}\n`, { mode: 0o600 });
  return root;
}
async function validate(root: string, fake: ReturnType<typeof daytonaAccountFake>, configuration: object = profile) {
  const report = await createSandbox({ root, adapter: 'daytona', daytonaService: fake.service, hostTool: async () => true }).validate(configuration);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(key), 'the key never appears in a diagnostic');
  return Object.fromEntries(report.checks.map(check => [check.id, check]));
}
const reads = ['apiKey', 'cpuCatalog'];

test('a reachable organization with an amd64 region passes, with the long boot default reported as not proven', async t => {
  const fake = daytonaAccountFake();
  const checks = await validate(await installation(t), fake);
  assert.deepEqual(
    Object.entries(checks).map(([id, check]) => [id, check.status]),
    [
      ['host-ssh', 'ok'],
      ['host-websocat', 'ok'],
      ['daytona-api-key-file', 'ok'],
      ['daytona-api', 'ok'],
      ['daytona-region', 'ok'],
      ['daytona-boot-duration', 'unverified'],
    ],
  );
  assert.match(checks['daytona-region']!.message, /region us-1/);
  assert.deepEqual(
    fake.calls.map(call => [call.operation, call.apiKey]),
    reads.map(operation => [operation, key]),
  );
  const short = await validate(await installation(t), fake, { ...profile, maxBootSeconds: 3600, rotationMarginSeconds: 600 });
  assert.equal(short['daytona-boot-duration']!.status, 'ok');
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
    const fake = daytonaAccountFake();
    const checks = await validate(await prepare(), fake);
    assert.equal(checks['daytona-api-key-file']!.status, 'blocked');
    assert.match(checks['daytona-api-key-file']!.nextStep, /credentials\/daytona-api-key/);
    assert.equal(checks['daytona-api']!.status, 'unverified');
    assert.equal(checks['daytona-boot-duration']!.status, 'unverified');
    assert.deepEqual(fake.calls, []);
  }
});

test('a refused key, an API that does not answer and a catalog without amd64 each block with their own cause', async t => {
  const refused = daytonaAccountFake({ keys: {} });
  const refusedChecks = await validate(await installation(t), refused);
  assert.equal(refusedChecks['daytona-api']!.status, 'blocked');
  assert.match(refusedChecks['daytona-api']!.message, /refuses the key/);
  assert.match(refusedChecks['daytona-api']!.nextStep, /API key/);

  const down = await validate(await installation(t), daytonaAccountFake({ reachable: false }));
  assert.equal(down['daytona-api']!.status, 'blocked');
  assert.match(down['daytona-api']!.message, /did not answer/);
  assert.equal(down['daytona-region'], undefined);

  const arm = daytonaAccountFake();
  arm.account.catalog = { regions: [{ id: 'eu-1', defaultArch: 'arm64' }], arches: [{ id: 'arm64', regionIds: ['eu-1'] }] };
  const armChecks = await validate(await installation(t), arm);
  assert.equal(armChecks['daytona-region']!.status, 'blocked');
  assert.match(armChecks['daytona-region']!.nextStep, /amd64/);
});

test('an invalid Daytona profile is refused without reading the key or contacting the organization', async t => {
  const fake = daytonaAccountFake();
  const root = await installation(t);
  const report = await createSandbox({ root, adapter: 'daytona', daytonaService: fake.service, hostTool: async () => true }).validate({ ...profile, cpu: 0 });
  assert.equal(report.configuration.valid, false);
  assert.deepEqual(report.checks, []);
  assert.deepEqual(fake.calls, []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, selectSandboxAdapter } from '../../src/sandbox/index.js';

// v2 ticket 01 (V2-01, V2-03): the installation configuration selects ONE sandbox adapter with its own profile.
// ADR 0017: `lambda` is the only adapter. Pure selection and the public `validate`; no VM, no AWS, no manager.
const gondolin = { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' };
const adapterInvalid = { status: 'refused', adapter: null, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandbox.adapter' }] };

test('a profile naming the Gondolin adapter, or naming no adapter, is refused at its adapter', () => {
  assert.deepEqual(selectSandboxAdapter({ adapter: 'gondolin', ...gondolin }), adapterInvalid);
  assert.deepEqual(selectSandboxAdapter(gondolin), adapterInvalid, 'no adapter key no longer selects Gondolin');
  assert.deepEqual(selectSandboxAdapter(undefined), adapterInvalid);
});

test('an unknown adapter or a list of adapters is invalid; the Lambda adapter refuses a profile that is not its own', () => {
  // v2 ticket 02: the Lambda adapter has its own profile (test/sandbox/lambda-profile.test.ts); a bare selection lacks its required names.
  assert.deepEqual(selectSandboxAdapter({ adapter: 'lambda', schemaVersion: 1 }), {
    status: 'refused',
    adapter: 'lambda',
    errors: [
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandbox.awsProfile' },
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandbox.installation' },
    ],
  });
  for (const adapter of ['firecracker', '', 7, null, ['gondolin', 'lambda'], { default: 'lambda' }])
    assert.deepEqual(selectSandboxAdapter({ ...gondolin, adapter }), adapterInvalid, JSON.stringify(adapter));
});

test("a Lambda selection is diagnosed, prepared and started only by the Lambda adapter's own lifecycle", async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-adapter-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = createSandbox({ adapter: 'lambda', root });
  // An invalid Lambda profile names no account: validate contacts nothing and reports the configuration errors (v2 ticket 06: the adapter is
  // composed into the controller, so there is no "not available in this release" check any more).
  const report = await sandbox.validate({ adapter: 'lambda', schemaVersion: 1 });
  assert.equal(report.configuration.valid, false);
  assert.deepEqual(report.checks, []);
  // A VALID Lambda selection is never prepared or started under another adapter: Prepare is the Lambda adapter's own (v2 ticket 03; a Work
  // without a pinned declaration is refused before the account is contacted) and so is Start (v2 ticket 04: no MicroVM without a prepared image).
  const lambda = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
  const prepared = await sandbox.prepare({ workId: 'work-1', configuration: lambda });
  assert.deepEqual([prepared.status, 'code' in prepared && prepared.code], ['failure', 'ENVIRONMENT_NOT_PINNED']);
  assert.deepEqual(await sandbox.start({ environment: `env-${'0'.repeat(64)}` as never, configuration: lambda }), {
    status: 'failure',
    code: 'ENVIRONMENT_NOT_PREPARED',
  });
  assert.deepEqual(await sandbox.prepare({ workId: 'work-1', configuration: { adapter: 'lambda', schemaVersion: 1 } }), {
    status: 'failure',
    code: 'SANDBOX_CONFIGURATION_INVALID',
  });
});

test('a Daytona selection is prepared and started by the Daytona adapter: no Sandbox without a prepared image', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-adapter-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = createSandbox({ root, adapter: 'daytona' });
  const daytona = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };
  // Prepare is the Daytona adapter's own: a Work without a pinned declaration is refused before the organization is contacted.
  const prepared = await sandbox.prepare({ workId: 'work-1', configuration: daytona });
  assert.deepEqual([prepared.status, 'code' in prepared && prepared.code], ['failure', 'ENVIRONMENT_NOT_PINNED']);
  assert.deepEqual(await sandbox.start({ environment: `env-${'0'.repeat(64)}` as never, configuration: daytona }), {
    status: 'failure',
    code: 'ENVIRONMENT_NOT_PREPARED',
  });
  // A Lambda profile is never started by the Daytona adapter.
  const lambda = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
  assert.deepEqual(await sandbox.start({ environment: `env-${'0'.repeat(64)}` as never, configuration: lambda }), {
    status: 'failure',
    code: 'SANDBOX_CONFIGURATION_INVALID',
  });
});

test('a Lizard selection is prepared and started by the Lizard adapter: no Sandbox without a prepared snapshot', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-adapter-selection-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sandbox = createSandbox({ root, adapter: 'lizard' });
  const lizard = { adapter: 'lizard', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/lizard-api-key', projectId: 'proj_acme' };
  // Prepare is the Lizard adapter's own: a Work without a pinned declaration is refused before the account is contacted.
  const prepared = await sandbox.prepare({ workId: 'work-1', configuration: lizard });
  assert.deepEqual([prepared.status, 'code' in prepared && prepared.code], ['failure', 'ENVIRONMENT_NOT_PINNED']);
  // And so is Start: a Work without a snapshot recorded boots nothing, and the account is not contacted.
  assert.deepEqual(await sandbox.start({ environment: `env-${'0'.repeat(64)}` as never, configuration: lizard }), {
    status: 'failure',
    code: 'ENVIRONMENT_NOT_PREPARED',
  });
  // A profile of another adapter is never prepared or started by the Lizard adapter.
  const lambda = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
  assert.deepEqual(await sandbox.prepare({ workId: 'work-1', configuration: lambda }), {
    status: 'failure',
    code: 'SANDBOX_CONFIGURATION_INVALID',
  });
  assert.deepEqual(await sandbox.start({ environment: `env-${'0'.repeat(64)}` as never, configuration: lambda }), {
    status: 'failure',
    code: 'SANDBOX_CONFIGURATION_INVALID',
  });
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { setup } from '../../src/entrypoints/setup.js';
import { configuration, lambdaEntry } from './configuration.fixture.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';

const lambdaOffline = { lambdaService: lambdaAccountFake().service, lambdaHostTool: async () => true };

// The schema variations are unit tests (configuration-schema.test.ts); here the file is read and the Sandbox block composed; the exit code
// the doctor sets is in configuration-doctor.test.ts.

async function readWritten(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await writeFile(join(root, 'config.yaml'), yaml);
    return await readConfiguration(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('the schema errors and the Sandbox errors are reported together, with no effective settings', async () => {
  const both = await readWritten(configuration.replace(lambdaEntry, lambdaEntry.replace('}', ', region: nowhere}')) + 'pollingSeconds: "2"\n');
  assert.deepEqual(both.configuration, {
    valid: false,
    errors: [
      { code: 'CONFIGURATION_INVALID', path: 'pollingSeconds' },
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.region' },
    ],
  });
  // The Lambda adapter has its own profile; without the AWS profile name and the installation name no account is contacted.
  const lambda = await readWritten(configuration.replace(lambdaEntry, '{adapter: lambda, concurrency: 1, schemaVersion: 1}'));
  assert.deepEqual(lambda.configuration, {
    valid: false,
    errors: [
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.awsProfile' },
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.installation' },
    ],
  });
  assert.equal(
    lambda.checks.some(item => item.id === 'sandbox-adapter'),
    false,
    'the adapter is composed; an invalid profile is a configuration error only',
  );
});

test('ADR 0017: an entry naming the Gondolin adapter is refused at its adapter, with no check of any adapter', async () => {
  const gondolin = await readWritten(
    configuration.replace(lambdaEntry, '{adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}'),
  );
  assert.deepEqual(gondolin.configuration, { valid: false, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }] });
  assert.deepEqual(gondolin.checks, []);
});

test('the former `sandbox` block and top-level `concurrency` are refused, naming the `sandboxes` list', async () => {
  const old = await readWritten(
    configuration.replace(`sandboxes:\n  - ${lambdaEntry}`, `sandbox: ${lambdaEntry.replace('concurrency: 1, ', '')}\nconcurrency: 2`),
  );
  assert.equal(old.configuration.valid, false);
  if (old.configuration.valid) return;
  assert.deepEqual(
    old.configuration.errors.map(error => [error.code, error.path]),
    [
      ['SANDBOX_CONFIGURATION_FORM_REPLACED', 'sandbox'],
      ['SANDBOX_CONFIGURATION_FORM_REPLACED', 'concurrency'],
    ],
  );
  for (const error of old.configuration.errors) assert.match('message' in error ? String(error.message) : '', /`sandboxes`/);
});

test('the config.yaml written by `factory setup` is a valid schema 4 once its blanks are filled, with no Ticket source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-setup-'));
  try {
    await setup(root);
    const template = await readFile(join(root, 'config.yaml'), 'utf8');
    await writeFile(
      join(root, 'config.yaml'),
      template
        .replaceAll('{ provider: null, model: null }', '{ provider: example, model: some-model }')
        .replace('appId: null', 'appId: 123')
        .replace('awsProfile: null', 'awsProfile: factory')
        .replace('installation: null', 'installation: acme'),
    );
    const { configuration } = await readConfiguration(root, undefined, lambdaOffline);
    assert.equal(configuration.valid, true, JSON.stringify(configuration));
    if (!configuration.valid) return;
    assert.equal(configuration.effective.schemaVersion, 4);
    assert.deepEqual(
      configuration.effective.sandboxes.map(item => [item.adapter, item.concurrency]),
      [['lambda', 1]],
      'ADR 0017: the only adapter',
    );
    assert.deepEqual(configuration.effective.ticketSources, []);
    assert.equal(configuration.effective.models.triager.model, 'some-model');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

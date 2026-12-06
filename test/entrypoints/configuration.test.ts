import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { setup } from '../../src/entrypoints/setup.js';

// The schema variations are unit tests (configuration-schema.test.ts); here the file is read, the Sandbox block composed and the exit code set.
const configuration = `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;

async function diagnose(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await writeFile(join(root, 'config.yaml'), yaml);
    const result = spawnSync(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'doctor', '--root', root, '--json'], { encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    return { ...result, report: JSON.parse(result.stdout) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function readWritten(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await writeFile(join(root, 'config.yaml'), yaml);
    return await readConfiguration(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('doctor reads config.yaml: the effective settings with the Sandbox profile, or exit 2 for an unreadable file without echoing it', async () => {
  const referenced = configuration
    .replace('provider: example, model: builder-model', 'provider: example, model: builder-model, credentialFile: credentials/model.json')
    .replace('profile: gondolin-qemu-alpine-dev-v1}', 'profile: gondolin-qemu-alpine-dev-v1, memoryMiB: 4096, vcpus: 4}');
  const { report } = await diagnose(referenced);
  assert.equal(report.configuration.valid, true);
  const effective = report.configuration.effective;
  assert.deepEqual(effective.recoveryBackoffSeconds, [5, 15, 45]);
  assert.deepEqual(effective.models.triager, { provider: 'example', model: 'triager-model', thinkingLevel: 'max' });
  assert.deepEqual(effective.sandboxes, [
    {
      adapter: 'gondolin',
      concurrency: 1,
      configuration: {
        schemaVersion: 1,
        profile: 'gondolin-qemu-alpine-dev-v1',
        memoryMiB: 4096,
        vcpus: 4,
        diskGiB: 40,
        shutdownGraceSeconds: 30,
        minFreeSpaceGiB: 4,
      },
    },
  ]);
  assert.equal(report.checks.find((check: { id: string }) => check.id === 'credential-file:models.builder').status, 'blocked');

  const unreadable = await diagnose(configuration + 'bad: [ghp_SYNTHETIC_SECRET\n');
  assert.equal(unreadable.status, 2);
  assert.deepEqual(unreadable.report.configuration, { valid: false, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] });
  assert.doesNotMatch(unreadable.stdout + unreadable.stderr, /ghp_SYNTHETIC_SECRET/);
});

test('the schema errors and the Sandbox errors are reported together, with no effective settings', async () => {
  const both = await readWritten(
    configuration.replace('profile: gondolin-qemu-alpine-dev-v1}', 'profile: gondolin-qemu-alpine-dev-v1, memoryMiB: 0}') + 'pollingSeconds: "2"\n',
  );
  assert.deepEqual(both.configuration, {
    valid: false,
    errors: [
      { code: 'CONFIGURATION_INVALID', path: 'pollingSeconds' },
      { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.memoryMiB' },
    ],
  });
  // The Lambda adapter has its own profile; without the AWS profile name and the installation name no account is contacted.
  const lambda = await readWritten(
    configuration.replace(
      '{adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}',
      '{adapter: lambda, concurrency: 1, schemaVersion: 1}',
    ),
  );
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
  assert.equal(
    lambda.checks.some(item => item.id === 'sandbox-release'),
    false,
    'a refused list is never diagnosed by the host checks of an adapter it does not list',
  );
});

test('the former `sandbox` block and top-level `concurrency` are refused, naming the `sandboxes` list', async () => {
  const old = await readWritten(
    configuration.replace(
      'sandboxes:\n  - {adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}',
      'sandbox: {schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}\nconcurrency: 2',
    ),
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
      template.replaceAll('{ provider: null, model: null }', '{ provider: example, model: some-model }').replace('appId: null', 'appId: 123'),
    );
    const { configuration } = await readConfiguration(root);
    assert.equal(configuration.valid, true, JSON.stringify(configuration));
    if (!configuration.valid) return;
    assert.equal(configuration.effective.schemaVersion, 4);
    assert.deepEqual(configuration.effective.ticketSources, []);
    assert.equal(configuration.effective.models.triager.model, 'some-model');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, symlink, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { setup } from '../../src/entrypoints/setup.js';
import { configuration, lambdaEntry, writeMigratedConfiguration } from './configuration.fixture.js';
import { lambdaAccountFake } from '../sandbox/lambda-service-fake.js';

const lambdaOffline = { lambdaService: lambdaAccountFake().service, hostTool: async () => true };

// The schema variations are unit tests (configuration-schema.test.ts); here the file is read and the Sandbox block composed; the exit code
// the doctor sets is in configuration-doctor.test.ts.

async function readWritten(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await writeMigratedConfiguration(root, yaml);
    return await readConfiguration(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** Reads an installation holding exactly `files` (a null content is a missing file; a `{ link }` is a symbolic link to that target). */
async function readFiles(files: Record<string, string | null | { link: string }>) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await mkdir(join(root, 'credentials'));
    for (const [name, content] of Object.entries(files)) {
      if (content === null) continue;
      if (typeof content === 'string') await writeFile(join(root, name), content);
      else await symlink(content.link, join(root, name));
    }
    return await readConfiguration(root, lambdaOffline);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const installation = `schemaVersion: 5
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - ${lambdaEntry}
`;
const definition = `schemaVersion: 2
modelProfiles:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
models:
  builder: builder
  standards: standards
  spec: spec
  triager: triager
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;
const invalidOf = async (files: Record<string, string | null | { link: string }>) => {
  const { configuration } = await readFiles(files);
  assert.equal(configuration.valid, false, JSON.stringify(configuration));
  return configuration.valid ? [] : configuration.errors;
};

test('config.yaml schema 5 with factory.yaml gives the effective configuration a schema 4 document with the same blocks gave', async () => {
  const { configuration } = await readFiles({ 'config.yaml': installation, 'factory.yaml': definition });
  assert.deepEqual(configuration, {
    valid: true,
    effective: {
      schemaVersion: 5,
      githubApp: { appId: 123, privateKeyFile: 'credentials/app.pem' },
      pollingSeconds: 60,
      retentionDays: 30,
      dashboard: { listen: { host: '127.0.0.1', port: 8420 } },
      modelProfiles: {
        builder: { provider: 'example', model: 'builder-model' },
        standards: { provider: 'example', model: 'standards-model' },
        spec: { provider: 'example', model: 'spec-model' },
        triager: { provider: 'example', model: 'triager-model' },
      },
      models: {
        builder: { provider: 'example', model: 'builder-model', modelProfile: 'builder' },
        standards: { provider: 'example', model: 'standards-model', modelProfile: 'standards' },
        spec: { provider: 'example', model: 'spec-model', modelProfile: 'spec' },
        triager: { provider: 'example', model: 'triager-model', thinkingLevel: 'max', modelProfile: 'triager' },
      },
      repositories: [
        {
          repository: 'owner/project',
          base: 'main',
          installationId: 456,
          workflows: false,
          label: 'ready-for-agent',
          correctionLimit: 3,
          recoveryLimit: 3,
          costLimitUsd: 10,
          timeoutSeconds: 14400,
          mcpProfiles: [],
          stackedPullRequests: false,
          repairUpdate: 'rebase',
          requireBaseProtection: true,
          visualEvidence: true,
        },
      ],
      dependencyRepositories: [],
      ticketSources: [{ tracker: 'github', repository: 'owner/project', discover: true }],
      mcpServers: [],
      mcpProfiles: [],
      triager: { capacity: 1, investigationMinutes: 15, attempts: 2, environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 }, mcpProfiles: [] },
      sandboxes: [
        {
          adapter: 'lambda',
          concurrency: 1,
          configuration: {
            adapter: 'lambda',
            schemaVersion: 1,
            awsProfile: 'factory-test-no-such-profile',
            installation: 'acme',
            region: 'us-east-1',
            architecture: 'arm64',
            baselineMemoryMiB: 1024,
            additionalOsCapabilities: ['ALL'],
            maxBootSeconds: 28200,
            rotationMarginSeconds: 1800,
            observationIntervalSeconds: 30,
          },
        },
      ],
      recoveryBackoffSeconds: [5, 15, 45],
      triage: { status: 'off' },
      retroHost: { status: 'off' },
    },
  });
});

test('a config.yaml of schema 4 is refused with the blocks that move to factory.yaml, in place of its other issues', async () => {
  assert.deepEqual(await invalidOf({ 'config.yaml': configuration + 'pollingSeconds: 0\n', 'factory.yaml': definition }), [
    {
      code: 'CONFIGURATION_SCHEMA_VERSION_NOT_5',
      path: 'schemaVersion',
      message:
        "Move models, repositories, dependencyRepositories, ticketSources, mcpServers, mcpProfiles, triager and retro to factory.yaml, with schemaVersion: 2, declare each role's model as a Profile of modelProfiles that models names (see the installation guide), and declare schemaVersion: 5 in config.yaml.",
    },
  ]);
});

test('a block in the wrong file is refused at its key, naming the file it belongs in', async () => {
  assert.deepEqual(
    await invalidOf({
      'config.yaml': installation + 'triager: {capacity: 2}\n',
      'factory.yaml': definition + 'pollingSeconds: 30\ngithubApp: {appId: 1, privateKeyFile: credentials/app.pem}\n',
    }),
    [
      { code: 'CONFIGURATION_BLOCK_MISPLACED', path: 'triager', message: 'triager belongs in factory.yaml.' },
      { file: 'factory.yaml', code: 'CONFIGURATION_BLOCK_MISPLACED', path: 'githubApp', message: 'githubApp belongs in config.yaml.' },
      { file: 'factory.yaml', code: 'CONFIGURATION_BLOCK_MISPLACED', path: 'pollingSeconds', message: 'pollingSeconds belongs in config.yaml.' },
    ],
  );
});

test('a missing, unreadable or invalid factory.yaml leaves the configuration invalid, by path and code, without echoing a value', async () => {
  const unreadable = [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: 'factory.yaml' }];
  assert.deepEqual(await invalidOf({ 'config.yaml': installation, 'factory.yaml': null }), unreadable);
  assert.deepEqual(await invalidOf({ 'config.yaml': installation, 'factory.yaml': { link: 'elsewhere.yaml' }, 'elsewhere.yaml': definition }), unreadable);
  assert.deepEqual(await invalidOf({ 'config.yaml': installation, 'factory.yaml': definition + 'bad: [ghp_SYNTHETIC_SECRET\n' }), unreadable);
  const invalid = await invalidOf({
    'config.yaml': installation,
    'factory.yaml': definition.replace('provider: example, model: spec-model', 'provider: ghp_SYNTHETIC_SECRET, model: spec-model'),
  });
  assert.deepEqual(invalid, [{ file: 'factory.yaml', code: 'CONFIGURATION_INVALID', path: 'modelProfiles.spec.provider' }]);
  assert.deepEqual(await invalidOf({ 'config.yaml': installation, 'factory.yaml': definition.replace('schemaVersion: 2', 'schemaVersion: 3') }), [
    { file: 'factory.yaml', code: 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2', path: 'schemaVersion' },
  ]);
});

test('secret values are refused in config.yaml and in factory.yaml', async () => {
  const secret = 'ghp_SYNTHETIC_SECRET';
  const errors = await invalidOf({
    'config.yaml': installation.replace('credentials/app.pem', secret),
    'factory.yaml': definition.replace('model: builder-model', `model: ${secret}`),
  });
  assert.deepEqual(
    [...new Set(errors.map(error => `${'file' in error ? error.file : 'config.yaml'} ${error.code} ${error.path}`))],
    ['config.yaml CONFIGURATION_INVALID githubApp.privateKeyFile', 'factory.yaml CONFIGURATION_INVALID modelProfiles.builder.model'],
  );
  assert.doesNotMatch(JSON.stringify(errors), /ghp_SYNTHETIC_SECRET/);
});

test('a credential file the Factory definition cites must exist in the installation, or the definition is invalid', async () => {
  const cited =
    definition.replace('model: builder-model}', 'model: builder-model, credentialFile: credentials/model.json}') +
    'mcpServers:\n  - {id: docs, url: https://mcp.example.test/, tokenFile: credentials/mcp-token}\n';
  assert.deepEqual(await invalidOf({ 'config.yaml': installation, 'factory.yaml': cited }), [
    { file: 'factory.yaml', code: 'CREDENTIAL_FILE_MISSING', path: 'modelProfiles.builder.credentialFile' },
    { file: 'factory.yaml', code: 'CREDENTIAL_FILE_MISSING', path: 'mcpServers.0.tokenFile' },
  ]);
  const present = await readFiles({ 'config.yaml': installation, 'factory.yaml': cited, 'credentials/model.json': '{}', 'credentials/mcp-token': 'x' });
  assert.equal(present.configuration.valid, true, JSON.stringify(present.configuration));
});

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

test('the config.yaml and factory.yaml written by `factory setup` are valid once their blanks are filled, with no Ticket source', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-setup-'));
  try {
    await setup(root);
    const fill = async (name: string, filled: (template: string) => string) => writeFile(join(root, name), filled(await readFile(join(root, name), 'utf8')));
    await fill('config.yaml', template =>
      template.replace('appId: null', 'appId: 123').replace('awsProfile: null', 'awsProfile: factory').replace('installation: null', 'installation: acme'),
    );
    await fill('factory.yaml', template => template.replaceAll('{ provider: null, model: null }', '{ provider: example, model: some-model }'));
    const { configuration } = await readConfiguration(root, lambdaOffline);
    assert.equal(configuration.valid, true, JSON.stringify(configuration));
    if (!configuration.valid) return;
    assert.equal(configuration.effective.schemaVersion, 5);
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

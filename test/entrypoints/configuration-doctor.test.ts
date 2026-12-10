import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { configuration, lambdaEntry, writeMigratedConfiguration } from './configuration.fixture.js';

// The doctor's process boundary over config.yaml: its report and exit code. The read itself is proved in process in configuration.test.ts.
async function diagnose(yaml: string, prepare: (root: string) => Promise<void> = async () => {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-'));
  try {
    await writeMigratedConfiguration(root, yaml);
    await prepare(root);
    const result = spawnSync(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'doctor', '--root', root, '--json'], { encoding: 'utf8' });
    assert.ok(result.stdout, result.stderr);
    return { ...result, report: JSON.parse(result.stdout) };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('doctor reads config.yaml: the effective settings with the Sandbox profile, or exit 2 for an unreadable file without echoing it', async () => {
  const referenced = configuration
    .replace('provider: example, model: builder-model', 'provider: example, model: builder-model, credentialFile: credentials/model.json')
    .replace(lambdaEntry, lambdaEntry.replace('}', ', region: eu-west-1, maxBootSeconds: 3600}'));
  // The cited file exists, so the definition is valid, but others can read it.
  const { report } = await diagnose(referenced, async root => {
    await mkdir(join(root, 'credentials'));
    await writeFile(join(root, 'credentials', 'model.json'), '{}', { mode: 0o644 });
  });
  assert.equal(report.configuration.valid, true);
  const effective = report.configuration.effective;
  assert.deepEqual(effective.recoveryBackoffSeconds, [5, 15, 45]);
  assert.deepEqual(effective.models.triager, { provider: 'example', model: 'triager-model', thinkingLevel: 'max' });
  assert.deepEqual(effective.sandboxes, [
    {
      adapter: 'lambda',
      concurrency: 1,
      configuration: {
        adapter: 'lambda',
        schemaVersion: 1,
        awsProfile: 'factory-test-no-such-profile',
        installation: 'acme',
        region: 'eu-west-1',
        architecture: 'arm64',
        baselineMemoryMiB: 1024,
        additionalOsCapabilities: ['ALL'],
        maxBootSeconds: 3600,
        rotationMarginSeconds: 1800,
        observationIntervalSeconds: 30,
      },
    },
  ]);
  assert.equal(report.checks.find((check: { id: string }) => check.id === 'credential-file:models.builder').status, 'blocked');

  const unreadable = await diagnose(configuration, root => writeFile(join(root, 'config.yaml'), 'schemaVersion: 5\nbad: [ghp_SYNTHETIC_SECRET\n'));
  assert.equal(unreadable.status, 2);
  assert.deepEqual(unreadable.report.configuration, { valid: false, errors: [{ code: 'CONFIGURATION_UNREADABLE', path: 'config.yaml' }] });
  assert.doesNotMatch(unreadable.stdout + unreadable.stderr, /ghp_SYNTHETIC_SECRET/);

  const withoutDefinition = await diagnose(configuration, root => rm(join(root, 'factory.yaml')));
  assert.equal(withoutDefinition.status, 2);
  assert.deepEqual(withoutDefinition.report.configuration, { valid: false, errors: [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: 'factory.yaml' }] });
});

test('ADR 0017: doctor refuses a configuration naming the Gondolin adapter with the generic Sandbox configuration error, exit 2', async () => {
  const gondolin = await diagnose(
    configuration.replace(lambdaEntry, '{adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}'),
  );
  assert.equal(gondolin.status, 2);
  assert.deepEqual(gondolin.report.configuration, { valid: false, errors: [{ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }] });
});

test('doctor warns, without changing its exit code, for each repository whose base branch publication does not verify', async () => {
  const required = await diagnose(configuration);
  const optedOut = await diagnose(
    configuration.replace('workflows: false', 'workflows: false\n    requireBaseProtection: false') +
      '  - {repository: owner/other, base: trunk, installationId: 456, workflows: false, requireBaseProtection: true}\n',
  );
  assert.equal(optedOut.report.configuration.valid, true);
  assert.deepEqual([optedOut.status, optedOut.report.code], [required.status, required.report.code]);
  const warnings = (report: { checks: { id: string }[] }) => report.checks.filter(check => check.id.startsWith('base-protection:'));
  assert.deepEqual(warnings(required.report), []);
  assert.deepEqual(warnings(optedOut.report), [
    {
      id: 'base-protection:owner/project',
      status: 'unverified',
      message:
        "The base branch `main` of owner/project is not verified: the Operator set requireBaseProtection: false and accepted the risk. The Factory App's publication token and the Builder, in any Sandbox adapter, can push or merge directly to it.",
      nextStep:
        'None required. To require again that the base branch requires a pull request by a rule the Factory App cannot bypass, remove requireBaseProtection (or set it to true) and restart the controller.',
    },
  ]);
});

test('doctor checks that the opencode-go credential file exists and is private, without reading or showing it', async () => {
  const entry = 'provider: opencode-go, model: deepseek-v4.1-flash, harness: pi, credentialFile: credentials/opencode-go.json, thinkingLevel: high';
  const onGo = configuration.replace('provider: example, model: builder-model', entry).replace('provider: example, model: spec-model', entry);
  const key = 'oc_' + 'sk_' + 'SYNTHETIC-doctor-key';
  const withFile = (mode: number) => async (root: string) => {
    await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, 'credentials', 'opencode-go.json'), JSON.stringify({ type: 'api-key', value: key, createdAt: new Date().toISOString() }), {
      mode,
    });
  };
  const status = (report: { checks: { id: string; status: string }[] }) =>
    report.checks.filter(check => /^credential-file:models\./.test(check.id)).map(check => [check.id, check.status]);
  const private_ = await diagnose(onGo, withFile(0o600));
  assert.equal(private_.report.configuration.valid, true, JSON.stringify(private_.report.configuration));
  assert.deepEqual(status(private_.report), [
    ['credential-file:models.builder', 'ok'],
    ['credential-file:models.spec', 'ok'],
  ]);
  assert.doesNotMatch(private_.stdout + private_.stderr, /SYNTHETIC-doctor-key/);
  const open = await diagnose(onGo, withFile(0o644));
  assert.deepEqual(status(open.report), [
    ['credential-file:models.builder', 'blocked'],
    ['credential-file:models.spec', 'blocked'],
  ]);
  assert.doesNotMatch(open.stdout + open.stderr, /SYNTHETIC-doctor-key/);
});

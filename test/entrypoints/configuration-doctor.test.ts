import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { configuration } from './configuration.fixture.js';

// The doctor's process boundary over config.yaml: its report and exit code. The read itself is proved in process in configuration.test.ts.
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

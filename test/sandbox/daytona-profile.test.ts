import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSandboxAdapter, selectSandboxAdapters } from '../../src/sandbox/index.js';

// The Daytona adapter's own profile, selected by `adapter: daytona`. Pure; no Daytona API.
const minimal = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };

test('the Daytona adapter is selected with the default size and the boot defaults shared with Lambda', () => {
  const selection = selectSandboxAdapter(minimal);
  assert.equal(selection.status, 'selected');
  if (selection.status !== 'selected') return;
  assert.equal(selection.adapter, 'daytona');
  assert.deepEqual(selection.configuration, {
    ...minimal,
    cpu: 2,
    memoryGiB: 4,
    diskGiB: 10,
    maxBootSeconds: 28200,
    rotationMarginSeconds: 1800,
    observationIntervalSeconds: 30,
  });
  assert.deepEqual(selection.bootDuration, { maxSeconds: 28200, rotationMarginSeconds: 1800 });
  // The effective profile is itself a valid selection input (the controller composes with it).
  assert.deepEqual(selectSandboxAdapter(selection.configuration), selection);
});

test('each refused field of a Daytona profile is named with the next step', () => {
  const refusal = (extra: Record<string, unknown>) => {
    const selection = selectSandboxAdapter({ ...minimal, ...extra });
    assert.equal(selection.status, 'refused', JSON.stringify(extra));
    return selection.status === 'refused' ? selection.errors : [];
  };
  for (const [extra, path] of [
    [{ schemaVersion: 2 }, 'sandbox.schemaVersion'],
    [{ installation: 'Not Valid' }, 'sandbox.installation'],
    [{ apiKeyFile: '/etc/daytona' }, 'sandbox.apiKeyFile'],
    [{ cpu: 0 }, 'sandbox.cpu'],
    [{ memoryGiB: 1.5 }, 'sandbox.memoryGiB'],
    [{ diskGiB: -10 }, 'sandbox.diskGiB'],
    [{ maxBootSeconds: 28801 }, 'sandbox.maxBootSeconds'],
    [{ maxBootSeconds: 0 }, 'sandbox.maxBootSeconds'],
    [{ rotationMarginSeconds: 28200 }, 'sandbox.rotationMarginSeconds'],
    [{ observationIntervalSeconds: 3601 }, 'sandbox.observationIntervalSeconds'],
    // Only amd64, with the region the CPU catalog gives: the Lambda fields are not part of this profile.
    [{ region: 'us' }, 'sandbox.region'],
    [{ architecture: 'arm64' }, 'sandbox.architecture'],
  ] as const) {
    const errors = refusal(extra);
    assert.deepEqual(
      errors.map(error => [error.code, error.path]),
      [['SANDBOX_CONFIGURATION_INVALID', path]],
      JSON.stringify(extra),
    );
    assert.match(errors[0]?.message ?? '', /\S/, `${path} says the next step`);
  }
  const missing = selectSandboxAdapter({ adapter: 'daytona', schemaVersion: 1 });
  assert.deepEqual(missing.status === 'refused' ? missing.errors.map(error => error.path) : [], ['sandbox.installation', 'sandbox.apiKeyFile']);
});

test('the API key is never accepted in the configuration, and a refusal never repeats it', () => {
  const key = ['dtn', 'f'.repeat(48)].join('_');
  for (const extra of [{ apiKey: key }, { apiKeyFile: key }, { token: key }]) {
    const selection = selectSandboxAdapter({ ...minimal, ...extra });
    assert.equal(selection.status, 'refused', Object.keys(extra)[0]);
    if (selection.status !== 'refused') continue;
    assert.deepEqual(
      selection.errors.map(error => error.path),
      [`sandbox.${Object.keys(extra)[0]}`],
    );
    assert.match(selection.errors[0]?.message ?? '', /apiKeyFile/);
    assert.doesNotMatch(JSON.stringify(selection), new RegExp(key));
  }
});

test('an installation lists Daytona beside Lambda, each with its own Slots', () => {
  const selection = selectSandboxAdapters({
    sandboxes: [
      { adapter: 'lambda', concurrency: 1, schemaVersion: 1, awsProfile: 'factory', installation: 'acme' },
      { ...minimal, concurrency: 2 },
    ],
  });
  assert.equal(selection.status, 'selected');
  if (selection.status !== 'selected') return;
  assert.deepEqual(
    selection.adapters.map(item => [item.adapter, item.concurrency]),
    [
      ['lambda', 1],
      ['daytona', 2],
    ],
  );
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [{ ...minimal, concurrency: 1, apiKey: 'x' }] }), {
    status: 'refused',
    errors: [
      {
        code: 'SANDBOX_CONFIGURATION_INVALID',
        path: 'sandboxes.0.apiKey',
        message:
          'Remove `apiKey`: the Daytona API key is never written in the configuration. Write it to a private file under `credentials/` and name that file in `apiKeyFile`.',
      },
    ],
  });
});

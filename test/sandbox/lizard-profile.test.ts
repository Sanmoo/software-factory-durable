import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSandboxAdapter, selectSandboxAdapters } from '../../src/sandbox/index.js';

// The Lizard adapter's own profile, selected by `adapter: lizard`. Pure; no Lizard API.
const minimal = { adapter: 'lizard', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/lizard-api-key', projectId: 'proj_acme' };

test('the Lizard adapter is selected with the default region, the default size and the boot defaults shared with the other adapters', () => {
  const selection = selectSandboxAdapter(minimal);
  assert.equal(selection.status, 'selected');
  if (selection.status !== 'selected') return;
  assert.equal(selection.adapter, 'lizard');
  assert.deepEqual(selection.configuration, {
    ...minimal,
    region: 'us-east-1',
    size: 'small',
    maxBootSeconds: 28200,
    rotationMarginSeconds: 1800,
    observationIntervalSeconds: 30,
  });
  assert.deepEqual(selection.bootDuration, { maxSeconds: 28200, rotationMarginSeconds: 1800 });
  // The effective profile is itself a valid selection input (the controller composes with it).
  assert.deepEqual(selectSandboxAdapter(selection.configuration), selection);
  // Every size of the Lizard catalog is accepted, and the region is whatever the API offers.
  for (const size of ['nano', 'mini', 'small', 'medium', 'large', 'big'])
    assert.deepEqual(selectSandboxAdapter({ ...minimal, size, region: 'eu-west-lim-a' }).status, 'selected', size);
});

test('each refused field of a Lizard profile is named with the next step', () => {
  const refusal = (extra: Record<string, unknown>) => {
    const selection = selectSandboxAdapter({ ...minimal, ...extra });
    assert.equal(selection.status, 'refused', JSON.stringify(extra));
    return selection.status === 'refused' ? selection.errors : [];
  };
  for (const [extra, path] of [
    [{ schemaVersion: 2 }, 'sandbox.schemaVersion'],
    [{ installation: 'Not Valid' }, 'sandbox.installation'],
    [{ apiKeyFile: '/etc/lizard' }, 'sandbox.apiKeyFile'],
    [{ projectId: '' }, 'sandbox.projectId'],
    [{ projectId: 'proj acme' }, 'sandbox.projectId'],
    [{ region: 'us' }, 'sandbox.region'],
    [{ region: 'US-East-1' }, 'sandbox.region'],
    [{ size: 'huge' }, 'sandbox.size'],
    [{ maxBootSeconds: 28801 }, 'sandbox.maxBootSeconds'],
    [{ maxBootSeconds: 0 }, 'sandbox.maxBootSeconds'],
    [{ rotationMarginSeconds: 28200 }, 'sandbox.rotationMarginSeconds'],
    [{ observationIntervalSeconds: 3601 }, 'sandbox.observationIntervalSeconds'],
    // The Lambda and Daytona fields are not part of this profile.
    [{ awsProfile: 'factory' }, 'sandbox.awsProfile'],
    [{ cpu: 2 }, 'sandbox.cpu'],
  ] as const) {
    const errors = refusal(extra);
    assert.deepEqual(
      errors.map(error => [error.code, error.path]),
      [['SANDBOX_CONFIGURATION_INVALID', path]],
      JSON.stringify(extra),
    );
    assert.match(errors[0]?.message ?? '', /\S/, `${path} says the next step`);
  }
  const missing = selectSandboxAdapter({ adapter: 'lizard', schemaVersion: 1 });
  assert.deepEqual(missing.status === 'refused' ? missing.errors.map(error => error.path) : [], [
    'sandbox.installation',
    'sandbox.apiKeyFile',
    'sandbox.projectId',
  ]);
});

test('the API key is never accepted in the configuration, and a refusal never repeats it', () => {
  const key = ['liz', 'f'.repeat(48)].join('_');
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
  // A value shaped like a Lizard key is refused as a project id too, and the refusal never repeats it.
  const shape = selectSandboxAdapter({ ...minimal, projectId: key });
  assert.equal(shape.status, 'refused');
  assert.deepEqual(shape.status === 'refused' ? shape.errors.map(error => error.path) : [], ['sandbox.projectId']);
  assert.doesNotMatch(JSON.stringify(shape), new RegExp(key));
});

test('an installation lists Lizard beside the other adapters, each with its own Slots', () => {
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
      ['lizard', 2],
    ],
  );
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [{ ...minimal, concurrency: 1, apiKey: 'x' }] }), {
    status: 'refused',
    errors: [
      {
        code: 'SANDBOX_CONFIGURATION_INVALID',
        path: 'sandboxes.0.apiKey',
        message:
          'Remove `apiKey`: the Lizard API key is never written in the configuration. Write it to a private file under `credentials/` and name that file in `apiKeyFile`.',
      },
    ],
  });
});

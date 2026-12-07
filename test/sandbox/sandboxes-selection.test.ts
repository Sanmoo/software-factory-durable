import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSandboxAdapters } from '../../src/sandbox/index.js';

// ADR 0011: the installation lists its Sandbox adapters in `sandboxes`, in order of preference, each with its own Slots
// (`concurrency`) and its profile. Pure selection; no VM, no AWS.
const lambda = { adapter: 'lambda', concurrency: 3, schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const gondolin = { adapter: 'gondolin', concurrency: 2, schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' };
const refused = (...errors: { code: string; path: string }[]) => ({ status: 'refused', errors });

test('the list selects its Lambda adapter with its Slots, boot duration and effective profile', () => {
  const selection = selectSandboxAdapters({ sandboxes: [lambda] });
  assert.equal(selection.status, 'selected');
  if (selection.status !== 'selected') return;
  assert.deepEqual(
    selection.adapters.map(item => [item.adapter, item.concurrency]),
    [['lambda', 3]],
  );
  const [first] = selection.adapters;
  assert.deepEqual(first?.bootDuration, { maxSeconds: 28200, rotationMarginSeconds: 1800 });
  // `concurrency` never enters a profile; the Lambda profile keeps its own `adapter`, as with the single form.
  assert.equal(first?.adapter === 'lambda' && first.configuration.region, 'us-east-1');
  assert.equal(first && 'concurrency' in first.configuration, false);
});

test('ADR 0017: an entry naming the Gondolin adapter is refused at its adapter, beside a valid Lambda entry too', () => {
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [gondolin] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }));
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [lambda, gondolin] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.1.adapter' }));
});

test('the former single form is refused, naming the list that replaces it', () => {
  const old = { sandbox: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' }, concurrency: 2 };
  const selection = selectSandboxAdapters(old);
  assert.equal(selection.status, 'refused');
  if (selection.status !== 'refused') return;
  assert.deepEqual(
    selection.errors.map(error => [error.code, error.path]),
    [
      ['SANDBOX_CONFIGURATION_FORM_REPLACED', 'sandbox'],
      ['SANDBOX_CONFIGURATION_FORM_REPLACED', 'concurrency'],
    ],
  );
  for (const error of selection.errors) assert.match(error.message ?? '', /sandboxes/, error.path);
  // Beside a list, either key of the former form is still refused.
  const beside = selectSandboxAdapters({ sandboxes: [lambda], concurrency: 2 });
  assert.deepEqual(beside.status === 'refused' && beside.errors.map(error => error.path), ['concurrency']);
});

test('an empty list, a repeated adapter and a missing or invalid concurrency are refused with their paths', () => {
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [] }), refused({ code: 'SANDBOXES_EMPTY', path: 'sandboxes' }));
  assert.deepEqual(selectSandboxAdapters({}), refused({ code: 'SANDBOXES_EMPTY', path: 'sandboxes' }));
  assert.deepEqual(selectSandboxAdapters({ sandboxes: lambda }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes' }));
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [lambda, { ...lambda, concurrency: 1 }] }),
    refused({ code: 'SANDBOX_ADAPTER_REPEATED', path: 'sandboxes.1.adapter' }),
  );
  const { concurrency: _absent, ...withoutConcurrency } = lambda;
  for (const entry of [withoutConcurrency, { ...lambda, concurrency: 0 }, { ...lambda, concurrency: 1.5 }, { ...lambda, concurrency: '2' }])
    assert.deepEqual(
      selectSandboxAdapters({ sandboxes: [entry] }),
      refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.concurrency' }),
      JSON.stringify(entry),
    );
});

test('an entry without a known adapter or with an invalid profile is refused at its own path', () => {
  const { adapter: _absent, ...unnamed } = lambda;
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [lambda, unnamed] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.1.adapter' }));
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [{ ...lambda, adapter: 'firecracker' }] }),
    refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }),
  );
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [{ ...lambda, awsProfile: undefined, region: 'nowhere' }] }),
    refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.awsProfile' }, { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.region' }),
  );
  assert.deepEqual(selectSandboxAdapters({ sandboxes: ['lambda'] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0' }));
});

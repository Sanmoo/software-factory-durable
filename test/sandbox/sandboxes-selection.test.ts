import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectSandboxAdapter, selectSandboxAdapters } from '../../src/sandbox/index.js';

// ADR 0011 (#463): the installation lists its Sandbox adapters in `sandboxes`, in order of preference, each with its own Slots
// (`concurrency`) and its profile. Pure selection; no VM, no AWS.
const gondolin = { adapter: 'gondolin', concurrency: 2, schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' };
const lambda = { adapter: 'lambda', concurrency: 3, schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const refused = (...errors: { code: string; path: string }[]) => ({ status: 'refused', errors });

test('the list selects every adapter in its order, each with its Slots, declared capabilities and effective profile', () => {
  const selection = selectSandboxAdapters({ sandboxes: [lambda, gondolin] });
  assert.equal(selection.status, 'selected');
  if (selection.status !== 'selected') return;
  assert.deepEqual(
    selection.adapters.map(item => [item.adapter, item.concurrency]),
    [
      ['lambda', 3],
      ['gondolin', 2],
    ],
  );
  const [first, second] = selection.adapters;
  assert.equal(first?.capabilities.persistentDisk, false);
  assert.equal(second?.capabilities.persistentDisk, true);
  // `concurrency` never enters a profile; the Lambda profile keeps its own `adapter`, as with the single form.
  assert.equal(first?.adapter === 'lambda' && first.configuration.region, 'us-east-1');
  assert.equal(first && 'concurrency' in first.configuration, false);
});

test('moving the Gondolin profile into the list keeps the identity of the environments it already prepared', () => {
  const selection = selectSandboxAdapters({ sandboxes: [{ ...gondolin, diskGiB: 60 }] });
  const before = selectSandboxAdapter({ schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1', diskGiB: 60 });
  assert.equal(selection.status === 'selected' && before.status === 'selected', true);
  if (selection.status !== 'selected' || before.status !== 'selected') return;
  const [entry] = selection.adapters;
  assert.equal(entry?.adapter, 'gondolin');
  if (entry?.adapter !== 'gondolin' || before.adapter !== 'gondolin') return;
  // The profile and disk size are the identity of a prepared environment (`environmentIdentityChanges`): the same effective profile keeps it.
  assert.deepEqual(entry.configuration, before.configuration, 'neither `adapter` nor `concurrency` is part of the Gondolin profile');
});

test('the former single form is refused, naming the list that replaces it', () => {
  const old = { sandbox: { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' }, concurrency: 2 };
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
  const beside = selectSandboxAdapters({ sandboxes: [gondolin], concurrency: 2 });
  assert.deepEqual(beside.status === 'refused' && beside.errors.map(error => error.path), ['concurrency']);
});

test('an empty list, a repeated adapter and a missing or invalid concurrency are refused with their paths', () => {
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [] }), refused({ code: 'SANDBOXES_EMPTY', path: 'sandboxes' }));
  assert.deepEqual(selectSandboxAdapters({}), refused({ code: 'SANDBOXES_EMPTY', path: 'sandboxes' }));
  assert.deepEqual(selectSandboxAdapters({ sandboxes: gondolin }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes' }));
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [gondolin, { ...gondolin, concurrency: 1 }] }),
    refused({ code: 'SANDBOX_ADAPTER_REPEATED', path: 'sandboxes.1.adapter' }),
  );
  const { concurrency: _absent, ...withoutConcurrency } = gondolin;
  for (const entry of [withoutConcurrency, { ...gondolin, concurrency: 0 }, { ...gondolin, concurrency: 1.5 }, { ...gondolin, concurrency: '2' }])
    assert.deepEqual(
      selectSandboxAdapters({ sandboxes: [entry] }),
      refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.concurrency' }),
      JSON.stringify(entry),
    );
});

test('an entry without a known adapter or with an invalid profile is refused at its own path', () => {
  const { adapter: _absent, ...unnamed } = gondolin;
  assert.deepEqual(selectSandboxAdapters({ sandboxes: [lambda, unnamed] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.1.adapter' }));
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [{ ...gondolin, adapter: 'firecracker' }] }),
    refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.adapter' }),
  );
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [gondolin, { ...lambda, awsProfile: undefined, region: 'nowhere' }] }),
    refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.1.awsProfile' }, { code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.1.region' }),
  );
  assert.deepEqual(
    selectSandboxAdapters({ sandboxes: [{ ...gondolin, memoryMiB: 0 }] }),
    refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0.memoryMiB' }),
  );
  assert.deepEqual(selectSandboxAdapters({ sandboxes: ['gondolin'] }), refused({ code: 'SANDBOX_CONFIGURATION_INVALID', path: 'sandboxes.0' }));
});

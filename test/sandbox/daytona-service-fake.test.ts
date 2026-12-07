import { test } from 'node:test';
import assert from 'node:assert/strict';
import { daytonaAccountFake } from './daytona-service-fake.js';

// The double of the Daytona organization models what the adapter must survive: a search that lags behind the account, while a
// direct read sees each Sandbox as it is.
test('the search of the Daytona double lags behind its direct reads, as Daytona search does', async () => {
  const fake = daytonaAccountFake({ searchLagSeconds: 5 });
  const daytona = fake.service({ apiKey: 'dtn_' + 'test-key' });
  const image = await daytona.buildImage({ name: 'acme-image', region: 'us-1', dockerfile: 'FROM scratch', context: new Uint8Array() });
  assert.ok(image.ok);
  fake.advance(fake.account.buildSeconds);
  const labels = { 'factory-installation': 'acme' };
  const created = await daytona.createSandbox({
    image: image.value.id,
    region: 'us-1',
    cpu: 2,
    memoryGiB: 4,
    diskGiB: 10,
    labels,
    env: {},
    deleteAfterSeconds: 600,
  });
  assert.ok(created.ok);
  const search = async () => {
    const found = await daytona.searchSandboxes(labels);
    return found.ok ? found.value.map(sandbox => sandbox.state) : null;
  };
  const read = async () => {
    const found = await daytona.sandbox(created.value.id);
    return found.ok ? found.value.state : found.failure.kind;
  };
  assert.deepEqual([await search(), await read()], [[], 'creating']);
  // Started after 3 s: the search still says what it knew 5 s ago.
  fake.advance(5);
  assert.deepEqual([await search(), await read()], [['creating'], 'started']);
  fake.advance(3);
  assert.deepEqual([await search(), await read()], [['started'], 'started']);
  fake.deleteFromOutside(created.value.id);
  assert.deepEqual([await search(), await read()], [['started'], 'not-found']);
  fake.advance(5);
  assert.deepEqual([await search(), await read()], [[], 'not-found']);
  // Past its limit Daytona deletes the Sandbox itself.
  const other = await daytona.createSandbox({
    image: image.value.id,
    region: 'us-1',
    cpu: 2,
    memoryGiB: 4,
    diskGiB: 10,
    labels,
    env: {},
    deleteAfterSeconds: 60,
  });
  assert.ok(other.ok);
  fake.advance(61);
  assert.equal((await daytona.sandbox(other.value.id)).ok, false);
});

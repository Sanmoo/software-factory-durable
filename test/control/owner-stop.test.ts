import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createOwnerStop } from '../../src/control/durable/owner-stop.js';

// The owner stop of the controller through its interface: one AbortController, no I/O.
const stopped = { message: 'OWNER_STOPPING' };

test('before the stop, check passes; after it, check throws OWNER_STOPPING and the signal is aborted', () => {
  const owner = createOwnerStop();
  owner.check();
  assert.equal(owner.signal.aborted, false);
  owner.stop();
  assert.equal(owner.signal.aborted, true);
  assert.throws(() => owner.check(), stopped);
});

test('until settles as the promise does while the owner runs', async () => {
  const owner = createOwnerStop();
  assert.equal(await owner.until(Promise.resolve(7)), 7);
  await assert.rejects(owner.until(Promise.reject(new Error('BOOM'))), { message: 'BOOM' });
});

test('until rejects with OWNER_STOPPING when the stop comes before the promise settles', async () => {
  const owner = createOwnerStop();
  const pending = owner.until(new Promise<never>(() => {}));
  owner.stop();
  await assert.rejects(pending, stopped);
});

test('until after the stop rejects at once, even with a settled promise', async () => {
  const owner = createOwnerStop();
  owner.stop();
  await assert.rejects(owner.until(Promise.resolve(7)), stopped);
});

test('until after the stop leaves no unhandled rejection of the promise it no longer waits for', async () => {
  const owner = createOwnerStop();
  owner.stop();
  const unhandled: unknown[] = [];
  const record = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', record);
  try {
    await assert.rejects(owner.until(Promise.reject(new Error('ABANDONED'))), stopped);
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', record);
  }
  assert.deepEqual(unhandled, []);
});

test('stop returns how many administrative stops could not confirm cessation, counted up to then', () => {
  const owner = createOwnerStop();
  assert.deepEqual(owner.stop(), { uncertain: 0 });
  owner.countUncertain();
  owner.countUncertain();
  assert.deepEqual(owner.stop(), { uncertain: 2 });
});

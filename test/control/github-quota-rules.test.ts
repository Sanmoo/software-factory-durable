import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleCycles, pollingReserve } from '../../src/control/rules/github-quota.js';

test('a Work whose reads keep ending the same is read again after a growing number of polling cycles, never more than 16 apart', () => {
  // The first read, and the first that repeats, follow at once; then 1, 3, 7 and 15 cycles are skipped.
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map(idleCycles), [0, 0, 1, 3, 7, 15, 15, 15]);
});

test('with the remaining below a fifth of the limit, the polling of a repository without an open Work waits for the window to end', () => {
  const quota = { limit: 5000, remaining: 999, resetInSeconds: 420 };
  assert.deepEqual(pollingReserve({ quota, openWorks: false }), { waitSeconds: 420, remaining: 999, limit: 5000 });
  // A repository with an open Work is still polled: its Works are tracked there.
  assert.equal(pollingReserve({ quota, openWorks: true }), null);
  assert.equal(pollingReserve({ quota: { ...quota, remaining: 1000 }, openWorks: false }), null, 'a fifth exactly is not below it');
  assert.equal(pollingReserve({ quota: undefined, openWorks: false }), null, 'an unknown or ended window holds nothing back');
});

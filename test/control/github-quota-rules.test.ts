import assert from 'node:assert/strict';
import { test } from 'node:test';
import { idleCycles, pollingReserve, readSpacing } from '../../src/control/rules/github-quota.js';
import { isGitHubWait } from '../../src/control/rules/github-wait.js';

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

test('a read that keeps seeing the same is due after the skipped cycles; something else seen, a forced read or a forgotten key read at once', () => {
  const spacing = readSpacing();
  const pattern = (key: string, seen: () => string, cycles: number) =>
    Array.from({ length: cycles }, () => {
      if (!spacing.due(key)) return '-';
      spacing.read(key, seen());
      return 'read';
    });
  assert.deepEqual(
    pattern('a', () => 'same', 9),
    ['read', 'read', 'read', '-', 'read', '-', '-', '-', 'read'],
  );
  assert.equal(spacing.due('a', true), true, 'a forced read is never held back');
  assert.equal(spacing.due('a'), false, 'and it does not use up a skipped cycle');
  spacing.read('a', 'other');
  assert.equal(spacing.due('a'), true, 'something else seen reads at once');
  spacing.read('b', 'same');
  spacing.read('b', 'same');
  spacing.read('b', 'same');
  spacing.forget('b');
  assert.equal(spacing.due('b'), true, 'a forgotten key reads at once');
  for (const key of ['b', 'c', 'b', 'c', 'b', 'c']) spacing.read(key, 'same');
  spacing.keepOnly(new Set(['c']));
  assert.deepEqual([spacing.due('b'), spacing.due('c')], [true, false], 'only the kept keys keep their spacing');
});

test('an answer above the gh limit is not a GitHub wait: the same read gives the same answer', () => {
  assert.deepEqual(['GITHUB_RATE_LIMITED', 'GITHUB_TRANSPORT_UNAVAILABLE', 'GITHUB_RESPONSE_TOO_LARGE'].map(isGitHubWait), [true, true, false]);
});

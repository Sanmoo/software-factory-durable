import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retryAfterSeconds } from '../../src/contracts/index.js';

test('a Retry-After value of delta-seconds or an HTTP-date gives the seconds to wait from now', () => {
  const now = Date.parse('2026-12-14T18:00:00.000Z');
  const later = 'Mon, 14 Dec 2026 18:10:00 GMT';
  assert.equal(retryAfterSeconds(undefined, now), undefined);
  assert.equal(retryAfterSeconds('120', now), 120);
  assert.equal(retryAfterSeconds(' 45 ', now), 45, 'surrounding space is ignored');
  assert.equal(retryAfterSeconds('0', now), 0);
  assert.equal(retryAfterSeconds('99999999999', now), 99999999999, 'delta-seconds are not cut by the parser');
  assert.equal(retryAfterSeconds(later, now), 600, 'an HTTP-date is the seconds to it, rounded up');
  assert.equal(retryAfterSeconds(later, now + 400), 600, 'a fraction of a second rounds up');
  assert.equal(retryAfterSeconds('Mon, 14 Dec 2026 18:09:59 GMT', now), 599);
  assert.ok(retryAfterSeconds('Mon, 14 Dec 2026 17:00:00 GMT', now)! <= 0, 'a past date asks for no wait');
  for (const bad of ['', 'soon', '-30', 'not a date', 'Mon, 32 Dec 2026 18:00:00 GMT'])
    assert.equal(retryAfterSeconds(bad, now), undefined, JSON.stringify(bad));
});

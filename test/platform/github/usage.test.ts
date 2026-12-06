// The ledger of the controller's GitHub consumption: requests by origin and the rate limit GitHub reports (pure; the clock is a parameter).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { httpResponse } from '../../../src/platform/github/responses.js';
import { createUsageLedger } from '../../../src/platform/github/usage.js';

const start = Date.parse('2026-12-06T22:00:00Z');
const reset = start / 1000 + 3000;
const answer = (status: number, quota: { remaining: number; used: number; reset?: number; resource?: string } | null) =>
  httpResponse(
    `HTTP/2.0 ${status} Test\r\n${
      quota
        ? `x-ratelimit-limit: 5000\r\nx-ratelimit-remaining: ${quota.remaining}\r\nx-ratelimit-used: ${quota.used}\r\n` +
          `x-ratelimit-reset: ${quota.reset ?? reset}\r\nx-ratelimit-resource: ${quota.resource ?? 'core'}\r\n`
        : ''
    }\r\n${status === 304 ? '' : '{}'}`,
  );

test('the usage counts the requests by origin and keeps the last rate limit GitHub reported per installation and resource', () => {
  let now = start;
  const ledger = createUsageLedger(() => now);
  ledger.record(2, 'polling', answer(200, { remaining: 4000, used: 1000 }));
  now += 1000;
  ledger.record(2, 'polling', answer(304, { remaining: 4000, used: 1000 }));
  ledger.record(2, 'publication', answer(200, { remaining: 3999, used: 1001 }));
  ledger.record(2, 'readiness', answer(200, { remaining: 990, used: 10, resource: 'graphql' }));
  // A request without an answer that reports a rate limit (a transport failure) is counted since the start, never in a window.
  ledger.record(2, 'questions', undefined);
  // A request of an unknown installation (a self-revocation) is counted since the start, never in a window.
  ledger.record(undefined, 'agents', answer(200, { remaining: 1, used: 4999 }));
  assert.deepEqual(ledger.usage(), {
    since: '2026-12-06T22:00:00.000Z',
    byOrigin: {
      polling: { requests: 2, notModified: 1 },
      publication: { requests: 1, notModified: 0 },
      readiness: { requests: 1, notModified: 0 },
      questions: { requests: 1, notModified: 0 },
      agents: { requests: 1, notModified: 0 },
    },
    quotas: [
      {
        installationId: 2,
        resource: 'core',
        limit: 5000,
        remaining: 3999,
        used: 1001,
        resetAt: new Date(reset * 1000).toISOString(),
        observedAt: '2026-12-06T22:00:01.000Z',
        byOrigin: { polling: { requests: 2, notModified: 1 }, publication: { requests: 1, notModified: 0 } },
        // 1001 used, 2 of them by the controller (the 304 did not count): the rest came from elsewhere on the installation.
        unattributed: 999,
      },
      {
        installationId: 2,
        resource: 'graphql',
        limit: 5000,
        remaining: 990,
        used: 10,
        resetAt: new Date(reset * 1000).toISOString(),
        observedAt: '2026-12-06T22:00:01.000Z',
        byOrigin: { readiness: { requests: 1, notModified: 0 } },
        unattributed: 9,
      },
    ],
  });
});

test('a new window starts the counts of the window again, and an answer that arrives late does not take back the remaining', () => {
  let now = start;
  const ledger = createUsageLedger(() => now);
  ledger.record(7, 'polling', answer(200, { remaining: 10, used: 4990 }));
  ledger.record(7, 'polling', answer(200, { remaining: 12, used: 4988 }));
  assert.deepEqual(
    ledger.usage().quotas.map(quota => [quota.remaining, quota.used, quota.byOrigin]),
    [[10, 4990, { polling: { requests: 2, notModified: 0 } }]],
  );
  now += 3600_000;
  ledger.record(7, 'feedback', answer(200, { remaining: 4999, used: 1, reset: reset + 3600 }));
  const [quota] = ledger.usage().quotas;
  assert.deepEqual([quota!.remaining, quota!.byOrigin, quota!.unattributed], [4999, { feedback: { requests: 1, notModified: 0 } }, 0]);
  assert.deepEqual(ledger.usage().byOrigin, { polling: { requests: 2, notModified: 0 }, feedback: { requests: 1, notModified: 0 } });
});

test('the core quota of an installation is known only while its window is open', () => {
  let now = start;
  const ledger = createUsageLedger(() => now);
  assert.equal(ledger.quota(2), undefined);
  ledger.record(2, 'polling', answer(200, { remaining: 300, used: 4700 }));
  ledger.record(2, 'readiness', answer(200, { remaining: 1, used: 4999, resource: 'graphql' }));
  assert.deepEqual(ledger.quota(2), { limit: 5000, remaining: 300, resetInSeconds: 3000 });
  assert.equal(ledger.quota(3), undefined);
  now = reset * 1000;
  assert.equal(ledger.quota(2), undefined, 'once the window ended, the reported remaining no longer holds');
});

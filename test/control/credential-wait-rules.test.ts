import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  credentialHold,
  credentialNextAction,
  credentialStatus,
  credentialStatuses,
  credentialStreak,
  legacyCredentialWaits,
  mergeCredentialWaits,
  observeCredentialWait,
  recordCredentialSuccess,
  waitReasonOf,
  type CredentialWaitObservation,
  type CredentialWaits,
} from '../../src/control/rules/credential-waits.js';
import { harnessWaitOf } from '../../src/control/rules/recovery.js';

// The day of the examples: A runs out at 12h, and the instants of the spec's table are hours of it.
const at = (hour: number, minute = 0) => `2026-12-04T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`;
const hourMs = (hour: number, minute = 0) => Date.parse(at(hour, minute));
const A = 'credentials/a.json';
const B = 'credentials/b.json';
const observation = (
  reason: CredentialWaitObservation['reason'],
  until: string,
  extra: Partial<CredentialWaitObservation> = {},
): CredentialWaitObservation => ({
  credential: A,
  reason,
  at: at(12),
  notBefore: until,
  waitSeconds: (Date.parse(until) - hourMs(12)) / 1000,
  source: 'usage-reset',
  executionId: null,
  streak: 0,
  ...extra,
});
const observed = (...list: CredentialWaitObservation[]) =>
  list.reduce<CredentialWaits | undefined>((waits, item) => observeCredentialWait(waits, item), undefined);

test("the deadline of each signal follows the spec's table: a reset ahead, the fixed hour without one or with a past one, the steps of pace", () => {
  const now = hourMs(12);
  const wait = (code: string, quota: Parameters<typeof harnessWaitOf>[1], sdkError?: 'overloaded') => {
    const { notBeforeMs, waitSeconds, source } = harnessWaitOf(code, quota, now, quota?.resetsAt ? Date.parse(quota.resetsAt) : Number.NaN);
    return { reason: waitReasonOf(code, sdkError), until: new Date(notBeforeMs).toISOString(), waitSeconds, source };
  };
  const quota = 'WORKER_HARNESS_QUOTA_LIMIT';
  assert.deepEqual(
    wait(quota, { resetsAt: at(14), credential: A }),
    { reason: 'quota', until: at(14), waitSeconds: 7200, source: 'usage-reset' },
    'a future reset',
  );
  assert.deepEqual(wait(quota, { resetsAt: null, credential: A }), { reason: 'quota', until: at(13), waitSeconds: 3600, source: 'fixed-interval' }, 'no reset');
  assert.deepEqual(
    wait(quota, { resetsAt: at(11), credential: A }),
    { reason: 'quota', until: at(13), waitSeconds: 3600, source: 'fixed-interval' },
    'a past reset',
  );
  assert.deepEqual(wait(quota, { resetsAt: at(12), credential: A }).until, at(13), 'a reset right now is not ahead');
  assert.deepEqual(wait('WORKER_HARNESS_CREDITS_EXHAUSTED', { resetsAt: null, credential: A }), {
    reason: 'credits',
    until: at(13),
    waitSeconds: 3600,
    source: 'fixed-interval',
  });
  const steps = [0, 1, 2, 3, 4, 5, 9].map(streak => wait('WORKER_HARNESS_RATE_LIMIT', { resetsAt: null, credential: A, streak }).waitSeconds);
  assert.deepEqual(steps, [60, 120, 240, 480, 960, 3600, 3600], '1, 2, 4, 8 and 16 minutes, then an hour every time');
  // The unavailability of the provider is paced by the same steps as a rate limit.
  assert.deepEqual(wait('WORKER_HARNESS_RATE_LIMIT', { resetsAt: null, credential: A, streak: 2, sdkError: 'overloaded' }, 'overloaded'), {
    reason: 'unavailable',
    until: new Date(now + 240_000).toISOString(),
    waitSeconds: 240,
    source: 'rate-backoff',
  });
});

test('a credential keeps one deadline per reason, in any order they arrive: quota until 14h and unavailability until 15h, and the inverse', () => {
  const quota = observation('quota', at(14));
  const unavailable = observation('unavailable', at(15), { source: 'rate-backoff' });
  for (const waits of [observed(quota, unavailable), observed(unavailable, quota)]) {
    assert.deepEqual(
      Object.fromEntries(Object.entries(waits![A]!.waits).map(([reason, wait]) => [reason, wait!.notBefore])),
      { quota: at(14), unavailable: at(15) },
      'both observations are registered',
    );
    const early = credentialStatus(waits, A, at(13));
    assert.deepEqual(
      [early?.state, early?.until, early?.exhaustedUntil, early?.waits.map(wait => wait.reason)],
      ['exhausted', at(15), at(14), ['quota', 'unavailable']],
    );
    // Between 14h and 15h A is only waiting for its provider: it is held, and a switch is not authorized.
    const late = credentialStatus(waits, A, at(14, 30));
    assert.deepEqual([late?.state, late?.until, late?.exhaustedUntil, late?.waits.map(wait => wait.reason)], ['pace', at(15), null, ['unavailable']]);
    assert.equal(credentialStatus(waits, A, at(15)), null, 'free at 15h');
    assert.deepEqual([credentialHold(waits, [A], at(14, 30))?.exhausted, credentialHold(waits, [A], at(13))?.exhausted], [false, true]);
    assert.equal(credentialHold(waits, [A], at(14, 30))?.reason, 'unavailable');
  }
  // The inverse overlap: unavailability until 14h, quota until 15h. A stays without quota to the end.
  for (const waits of [
    observed(observation('unavailable', at(14)), observation('quota', at(15))),
    observed(observation('quota', at(15)), observation('unavailable', at(14))),
  ]) {
    const middle = credentialStatus(waits, A, at(14, 30));
    assert.deepEqual([middle?.state, middle?.until, middle?.exhaustedUntil], ['exhausted', at(15), at(15)]);
    assert.deepEqual(
      credentialStatus(waits, A, at(13))?.waits.map(wait => wait.reason),
      ['unavailable', 'quota'],
    );
    assert.equal(credentialStatus(waits, A, at(15)), null);
  }
});

test('a report never shortens a wait: the later deadline of the reason stays, and the other reasons stay untouched', () => {
  const waits = observed(observation('quota', at(15)), observation('quota', at(14), { executionId: 'other' }), observation('credits', at(13)));
  assert.equal(waits![A]!.waits.quota!.notBefore, at(15));
  assert.equal(waits![A]!.waits.credits!.notBefore, at(13));
  const longer = observeCredentialWait(waits, observation('quota', at(16), { executionId: 'third' }));
  assert.equal(longer[A]!.waits.quota!.notBefore, at(16));
  // The input is never changed.
  assert.equal(waits![A]!.waits.quota!.notBefore, at(15));
});

test('two reports of one failure at once, or the same failure told twice, advance the sequence once and keep the longer deadline', () => {
  const first = observation('rate', at(12, 1), { executionId: 'e1', streak: 0, source: 'rate-backoff' });
  const second = observation('rate', at(12, 3), { executionId: 'e1', streak: 0, source: 'retry-after' });
  const waits = observed(first, second);
  assert.equal(credentialStreak(waits, A), 1, 'one event');
  assert.equal(waits![A]!.waits.rate!.notBefore, at(12, 3), 'the longer of the two');
  assert.equal(credentialStreak(observed(second, first), A), 1);
  // Another Execution's failure of the credential is a new one.
  assert.equal(credentialStreak(observeCredentialWait(waits, observation('rate', at(12, 5), { executionId: 'e2', streak: 1 })), A), 2);
});

test('reading a wait advances nothing, and a success starts the sequence over without anticipating a wait that still runs', () => {
  let waits = observed(
    observation('rate', at(12, 1), { executionId: 'e1', streak: 0 }),
    observation('rate', at(12, 3), { executionId: 'e2', streak: 1 }),
    observation('quota', at(14), { executionId: 'e3' }),
  );
  assert.equal(credentialStreak(waits, A), 2);
  const before = JSON.stringify(waits);
  for (let n = 0; n < 5; n++) {
    credentialHold(waits, [A, B], at(12, 2));
    credentialStatuses(waits, at(12, 2));
    credentialNextAction(credentialStatus(waits, A, at(12, 2))!);
  }
  assert.equal(JSON.stringify(waits), before, 'the consultations of a wait changed nothing');
  assert.equal(credentialStreak(waits, A), 2);
  waits = recordCredentialSuccess(waits, A, at(12, 10))!;
  assert.deepEqual([credentialStreak(waits, A), waits[A]!.successAt], [0, at(12, 10)]);
  assert.equal(waits[A]!.waits.quota!.notBefore, at(14), 'the quota wait another session met is still running');
  assert.equal(credentialStatus(waits, A, at(12, 30))?.until, at(14));
  // The next rate limit after the success starts at the first step again.
  assert.equal(credentialStreak(observeCredentialWait(waits, observation('rate', at(12, 20), { executionId: 'e4', streak: 0 })), A), 1);
  assert.equal(recordCredentialSuccess(undefined, A, at(12)), undefined, 'a credential never seen stays unseen');
});

test('the credentials wait independently: B keeps its own deadline, a free credential stays available and each status names its own', () => {
  const waits = observed(observation('quota', at(14)), observation('quota', at(15), { credential: B }));
  assert.deepEqual(
    credentialStatuses(waits, at(13)).map(status => [status.credential, status.until]),
    [
      [A, at(14)],
      [B, at(15)],
    ],
  );
  assert.deepEqual(
    credentialStatuses(waits, at(14)).map(status => status.credential),
    [B],
    'at 14h only A returns',
  );
  assert.equal(credentialHold(waits, ['credentials/free.json'], at(13)), null, 'a credential that never waited is free');
  assert.equal(credentialHold(waits, ['credentials/free.json', B], at(13))?.credential, B, 'one wait among the credentials of a role holds it');
  assert.equal(credentialHold(waits, [A, B], at(13))?.notBefore, at(15), 'the Builder and both Reviewers: the latest end holds them');
  assert.equal(credentialHold(waits, [A, B], at(15)), null);
});

test('the waits the Works recorded before the registry are read as their credential waits, the later deadline wins and the unnamed one is the login', () => {
  const work = (credential: string | null, code: string, notBefore: string) => ({
    bootDeferral: { code, executionId: 'e', requestedAt: at(12), notBefore, waitSeconds: 60, attempt: 0, credential },
  });
  const legacy = legacyCredentialWaits([
    work(A, 'WORKER_HARNESS_QUOTA_LIMIT', at(13)),
    work(A, 'WORKER_HARNESS_QUOTA_LIMIT', at(14)),
    work(null, 'WORKER_HARNESS_RATE_LIMIT', at(13)),
    work(B, 'SANDBOX_CAPACITY', at(20)),
    { bootDeferral: null },
  ]);
  assert.deepEqual(Object.keys(legacy).sort(), ['(unnamed)', A]);
  assert.equal(legacy[A]!.waits.quota!.notBefore, at(14));
  assert.equal(legacy[A]!.waits.quota!.source, 'legacy');
  const merged = mergeCredentialWaits(observed(observation('quota', at(15))), legacy);
  assert.equal(merged[A]!.waits.quota!.notBefore, at(15), 'the registry is later');
  assert.equal(mergeCredentialWaits(observed(observation('quota', at(13))), legacy)[A]!.waits.quota!.notBefore, at(14), 'the legacy wait is later');
  assert.equal(credentialHold(merged, ['login:openai'], at(12, 30))?.reason, 'rate', 'a wait recorded with no credential holds a role on the OAuth login');
  assert.equal(credentialHold(merged, [null], at(12, 30))?.credential, null);
  assert.equal(credentialHold(merged, ['credentials/other.json'], at(12, 30)), null);
});

test('what the Operator does about a waiting credential names its identity and its deadline, and never a value of the credential', () => {
  const waits = observed(observation('quota', at(14)), observation('credits', at(15)));
  const status = credentialStatus(waits, A, at(13))!;
  assert.equal(status.state, 'exhausted');
  assert.match(
    credentialNextAction(status),
    /^Restore the credit balance of credentials\/a\.json with its provider; the Factory tries it again after 2026-12-04T15:00:00\.000Z, with no test call\.$/,
  );
  const pace = credentialStatus(observed(observation('rate', at(13))), A, at(12, 30))!;
  assert.match(credentialNextAction(pace), /^Nothing to do: the wait of credentials\/a\.json \(rate\) ends by itself at 2026-12-04T13:00:00\.000Z/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  attemptDiagnosis,
  chargeOfEnd,
  exemptsAttempt,
  interruptedEndCode,
  investigationBalance,
  investigationView,
  limitsInForce,
  type InvestigationAttemptFacts,
  type InvestigationBudget,
} from '../../src/control/rules/investigation.js';
import { afterAttemptWithoutVerdict } from '../../src/control/rules/triage.js';
import { afterRetroAttempt } from '../../src/control/rules/retro.js';

// The account of an investigation (rules level, no storage or clock): the attempts it made are one count and the ones that spent its limit
// another; the time of every attempt is spent, and a wait of the provider spends neither.
const minute = 60_000;
const budget: InvestigationBudget = { attempts: 2, investigationMs: 15 * minute };
const confirmed = { cessationConfirmed: true };
const ended = (minutes: number, code: string, charge?: 'charged' | 'exempt'): InvestigationAttemptFacts => ({
  end: { at: '2026-03-01T10:00:00.000Z', code, spentMs: minutes * minute, cessation: confirmed, ...(charge ? { charge } : {}) },
});
const quota = 'WORKER_HARNESS_QUOTA_LIMIT';

test('ten minutes of activity and an hour of external wait leave two attempts and five minutes; a normal attempt without result leaves one', () => {
  const waited = [ended(10, quota, 'exempt')];
  const account = investigationBalance(budget, waited);
  assert.deepEqual(
    [account.attemptsMade, account.attemptsCharged, account.attemptsLeft, account.spentMs, account.remainingMs],
    [1, 0, 2, 10 * minute, 5 * minute],
    'the wait is no time of the investigation, so the hour is not charged',
  );
  const normal = investigationBalance(budget, [...waited, ended(2, 'TRIAGER_ENDED_WITHOUT_VERDICT')]);
  assert.deepEqual([normal.attemptsMade, normal.attemptsCharged, normal.attemptsLeft, normal.remainingMs], [2, 1, 1, 3 * minute]);
});

test('a record that never said how its attempt was charged keeps the charge it always had, whatever its code', () => {
  assert.equal(investigationBalance(budget, [ended(1, quota)]).attemptsLeft, 1, 'a quota code without evidence is a charged attempt');
  assert.equal(investigationBalance(budget, [ended(1, quota, 'charged')]).attemptsLeft, 1);
  assert.equal(investigationBalance(budget, [{ end: null }], 3 * minute).attemptsLeft, 1, 'an attempt still open is charged until it ends');
});

test('only the provider failures that ask for a wait exempt an attempt, and only with their own diagnosis', () => {
  for (const code of ['WORKER_HARNESS_QUOTA_LIMIT', 'WORKER_HARNESS_CREDITS_EXHAUSTED', 'WORKER_HARNESS_RATE_LIMIT'])
    assert.equal(exemptsAttempt(code), true, code);
  for (const code of [
    'WORKER_CREDENTIAL_REFUSED',
    'WORKER_MODEL_NOT_FOUND',
    'WORKER_PROVIDER_REFUSED',
    'TRIAGER_PROVIDER_UNAVAILABLE',
    'TRIAGER_ENDED_WITHOUT_VERDICT',
    'TRIAGER_MODEL_BUDGET_EXHAUSTED',
    'TRIAGE_INVESTIGATION_TIME_EXHAUSTED',
    'INVESTIGATION_INTERRUPTED',
  ])
    assert.equal(exemptsAttempt(code), false, code);
  assert.equal(attemptDiagnosis('TRIAGER_ENDED_WITHOUT_VERDICT', 'at', 'c'), null);
  const diagnosis = attemptDiagnosis(quota, '2026-03-01T10:00:00.000Z', 'credentials/claude-code.json')!;
  assert.deepEqual(diagnosis, { code: quota, at: '2026-03-01T10:00:00.000Z', credential: 'credentials/claude-code.json' });
  assert.equal(chargeOfEnd(quota, diagnosis), 'exempt');
  assert.equal(chargeOfEnd(quota, undefined), 'charged', 'no diagnosis, no evidence');
  assert.equal(chargeOfEnd('TRIAGE_INVESTIGATION_TIME_EXHAUSTED', diagnosis), 'charged', 'another end than the diagnosed one');
});

test('an attempt another process left open ends with its diagnosis when it has one, and is interrupted otherwise', () => {
  const diagnosis = attemptDiagnosis('WORKER_HARNESS_RATE_LIMIT', 'at', null)!;
  assert.equal(interruptedEndCode({ diagnosis }, 'INVESTIGATION_INTERRUPTED'), 'WORKER_HARNESS_RATE_LIMIT');
  assert.equal(interruptedEndCode({}, 'INVESTIGATION_INTERRUPTED'), 'INVESTIGATION_INTERRUPTED');
  assert.equal(chargeOfEnd(interruptedEndCode({ diagnosis }, 'x'), diagnosis), 'exempt');
});

test('the limits of an investigation are the ones it recorded, else the ones in force at the first reading', () => {
  const recorded: InvestigationBudget = { attempts: 4, investigationMs: 30 * minute };
  assert.deepEqual(limitsInForce(recorded, budget), recorded, 'raised after it began: it keeps its own');
  assert.deepEqual(limitsInForce({ attempts: 1, investigationMs: 5 * minute }, budget), { attempts: 1, investigationMs: 5 * minute }, 'and lowered');
  assert.deepEqual(limitsInForce(undefined, budget), budget);
});

test('after an attempt exempted by a wait the request goes back to the queue while time is left, and fails by time only', () => {
  const waited = ended(3, quota, 'exempt');
  assert.deepEqual(afterAttemptWithoutVerdict(budget, [waited]), { to: 'queued' });
  assert.deepEqual(afterAttemptWithoutVerdict(budget, [waited, waited]), { to: 'queued' }, 'the waits never exhaust the attempts');
  assert.deepEqual(afterAttemptWithoutVerdict(budget, [ended(10, quota, 'exempt'), ended(5, quota, 'exempt')]), {
    to: 'failed',
    code: 'TRIAGE_INVESTIGATION_TIME_EXHAUSTED',
  });
  assert.deepEqual(afterRetroAttempt(budget, [waited]), { retry: true });
  assert.deepEqual(afterRetroAttempt(budget, [waited, ended(1, 'RETRO_SESSION_FAILED'), ended(1, 'RETRO_SESSION_FAILED')]), {
    retry: false,
    code: 'RETRO_ATTEMPTS_EXHAUSTED',
  });
});

test('the investigation as the Operator reads it: made and charged, the time, the wait and what happens next', () => {
  const hold = { credential: 'credentials/claude-code.json', code: quota, reason: 'quota' as const, notBefore: '2026-03-01T11:00:00.000Z', exhausted: true };
  const view = investigationView({ limits: budget, attempts: [ended(10, quota, 'exempt')], phase: 'waiting', hold });
  assert.deepEqual(
    [view.limits, view.attempts, view.time],
    [
      { attempts: 2, investigationMinutes: 15 },
      { made: 1, charged: 0, left: 2 },
      { spentMs: 10 * minute, remainingMs: 5 * minute },
    ],
  );
  assert.deepEqual(view.waiting, { credential: hold.credential, reason: 'quota', code: quota, until: hold.notBefore, exhausted: true });
  assert.match(view.nextAction, /starts after 2026-03-01T11:00:00.000Z.*no attempt and no investigation time.*keeps its place/);
  const credits = investigationView({
    limits: budget,
    attempts: [],
    phase: 'waiting',
    hold: { ...hold, code: 'WORKER_HARNESS_CREDITS_EXHAUSTED', reason: 'credits' },
  });
  assert.match(credits.nextAction, /Restore the credit balance of credentials\/claude-code.json/);
  assert.match(investigationView({ limits: budget, attempts: [], phase: 'queued', hold: null }).nextAction, /as soon as the investigation capacity is free/);
  assert.match(investigationView({ limits: budget, attempts: [ended(15, 'X')], phase: 'queued', hold: null }).nextAction, /No investigation time is left/);
  assert.match(investigationView({ limits: budget, attempts: [ended(1, 'X'), ended(1, 'X')], phase: 'queued', hold: null }).nextAction, /No attempt is left/);
  assert.equal(investigationView({ limits: budget, attempts: [], phase: 'over', hold }).waiting, null, 'an ended investigation waits for nothing');
});

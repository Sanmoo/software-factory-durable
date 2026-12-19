import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  afterRetroAttempt,
  difficultWorkSignals,
  difficultWorks,
  difficultWorksCeiling,
  holdsRetroCapacity,
  retroAttemptsExhausted,
  retroBalance,
  retroCancelledByOperator,
  retroEligible,
  retroEnabled,
  retroOutputs,
  retroSettlement,
  retroSignals,
  retroTimeExhausted,
  retroWorkPasses,
  type RetroWorkFacts,
} from '../../src/control/rules/retro.js';

// Rules level (Q11): the Retro decides on the facts of each Work alone, with no storage, clock or agent.
const work = (patch: Partial<RetroWorkFacts> = {}): RetroWorkFacts => ({
  work_id: 'w-1',
  ticket: 'acme/project#1',
  result: 'delivered',
  details: true,
  passed: false,
  corrections: 0,
  losses: 0,
  recoveries: 0,
  questions: 0,
  budgetExhausted: false,
  preservationGateRefusals: 0,
  descriptionGateRefusals: 0,
  humanCommits: 0,
  costUsd: 0,
  ...patch,
});

test('an eligible Work ended Delivered or Cancelled; open, cleaned details and an already passed Work are not eligible', () => {
  assert.equal(retroEligible(work({ result: 'delivered' })), true);
  assert.equal(retroEligible(work({ result: 'cancelled' })), true);
  assert.equal(retroEligible(work({ result: 'open' })), false, 'a Work in progress is never eligible');
  assert.equal(retroEligible(work({ result: 'closed-unmerged' })), false);
  assert.equal(retroEligible(work({ details: false })), false, 'the details of a cleaned Work are gone');
  assert.equal(retroEligible(work({ passed: true })), false, 'a Work a completed Retro already passed never comes back');
});

test('each fact of the Work is one signal, and a Work without any of them is not difficult', () => {
  assert.deepEqual(difficultWorkSignals(work()), []);
  assert.deepEqual(
    retroSignals.map(signal => [signal, difficultWorkSignals(factOf(signal))]),
    retroSignals.map(signal => [signal, [signal]]),
  );
  assert.deepEqual(difficultWorkSignals(work({ corrections: 2, questions: 1, costUsd: 5 })), ['correction', 'question']);
  assert.deepEqual(difficultWorkSignals(work({ result: 'cancelled', losses: 1 })), ['loss', 'cancelled']);
});

/** One Work holding exactly one signal. */
function factOf(signal: (typeof retroSignals)[number]): RetroWorkFacts {
  const facts: Record<(typeof retroSignals)[number], Partial<RetroWorkFacts>> = {
    correction: { corrections: 1 },
    loss: { losses: 1 },
    recovery: { recoveries: 1 },
    question: { questions: 1 },
    'budget-exhausted': { budgetExhausted: true },
    'preservation-gate-refused': { preservationGateRefusals: 1 },
    'description-gate-refused': { descriptionGateRefusals: 1 },
    'human-commit': { humanCommits: 1 },
    cancelled: { result: 'cancelled' },
  };
  return work(facts[signal]);
}

test('the outputs default both on, and both off leaves no repository with a Retro', () => {
  assert.deepEqual(retroOutputs(undefined), { repository: true, factory: true });
  assert.deepEqual(retroOutputs({}), { repository: true, factory: true });
  assert.deepEqual(retroOutputs({ repository: false, factory: false }), { repository: false, factory: false });
  assert.equal(retroEnabled({ repository: true, factory: true }), true);
  assert.equal(retroEnabled({ repository: true, factory: false }), true);
  assert.equal(retroEnabled({ repository: false, factory: true }), true);
  assert.equal(retroEnabled({ repository: false, factory: false }), false);
});

test('the difficult Works are ordered by number of signals and, on a tie, by cost, and keep their identity', () => {
  const chosen = difficultWorks([
    work({ work_id: 'cheap', ticket: 'acme/project#1', questions: 1, costUsd: 1 }),
    work({ work_id: 'expensive', ticket: 'acme/project#2', questions: 1, costUsd: 9 }),
    work({ work_id: 'many', ticket: 'acme/project#3', losses: 1, questions: 1, costUsd: 0 }),
    work({ work_id: 'passing', ticket: 'acme/project#4' }),
  ]);
  assert.deepEqual(
    chosen.map(item => [item.work_id, difficultWorkSignals(item).length]),
    [
      ['many', 2],
      ['expensive', 1],
      ['cheap', 1],
    ],
    'more signals first, then the costlier of the tie; a Work without a signal is not a difficult one',
  );
});

test('at most 20 difficult Works are chosen; the ones beyond the ceiling stay eligible, never passed', () => {
  const many = Array.from({ length: 23 }, (_, index) => work({ work_id: `w-${index}`, ticket: `acme/project#${index}`, questions: 1, costUsd: index }));
  assert.equal(difficultWorksCeiling, 20);
  const chosen = difficultWorks(many);
  assert.equal(chosen.length, 20);
  assert.deepEqual(
    chosen.slice(0, 3).map(item => item.work_id),
    ['w-22', 'w-21', 'w-20'],
    'the costlier of the tie comes first',
  );
  assert.deepEqual(retroSettlement(many).passing, [], 'a Retro with difficult Works passes nothing, the ones beyond the ceiling included');
});

test('without a difficult Work the Retro completes without investigation and passes the eligible Works; with one it investigates', () => {
  const completed = retroSettlement([
    work({ work_id: 'a' }),
    work({ work_id: 'b' }),
    work({ work_id: 'c', result: 'open' }),
    work({ work_id: 'd', passed: true }),
  ]);
  assert.deepEqual(completed, { state: 'completed', chosen: [], passing: ['a', 'b'] });
  // The Retrospector exists: a difficult Work is handed to it, and nothing passes before its result is recorded.
  const investigating = retroSettlement([work({ work_id: 'a' }), work({ work_id: 'b', questions: 1 })]);
  assert.deepEqual(investigating, { state: 'investigating', chosen: [work({ work_id: 'b', questions: 1 })], passing: [] });
  assert.deepEqual(retroSettlement([]), { state: 'completed', chosen: [], passing: [] }, 'an empty repository completes without investigation');
});

test('an investigated or addressed Work passes; a not-reached Work stays eligible for the next Retro', () => {
  assert.equal(retroWorkPasses('investigated'), true);
  assert.equal(retroWorkPasses('addressed'), true);
  assert.equal(retroWorkPasses('not-reached'), false);
});

// ---- The limits of one Retro: attempts and investigation time ----
const minute = 60_000;
const budget = { investigationMs: 10 * minute, attempts: 2 };
const ended = (spentMs: number, code = 'RETRO_RESULT_NOT_RECORDED') => ({
  end: { at: '2026-01-01T00:00:00.000Z', code, spentMs, cessation: { cessationConfirmed: true } },
});

test('the Retro charges only the time of its attempts: the attempts left and the time left come from the durable records', () => {
  const left = (balance: ReturnType<typeof retroBalance>) => ({ attemptsLeft: balance.attemptsLeft, remainingMs: balance.remainingMs });
  assert.deepEqual(left(retroBalance(budget, [])), { attemptsLeft: 2, remainingMs: 10 * minute });
  assert.deepEqual(left(retroBalance(budget, [ended(4 * minute)])), { attemptsLeft: 1, remainingMs: 6 * minute });
  assert.deepEqual(left(retroBalance(budget, [ended(4 * minute), ended(6 * minute)])), { attemptsLeft: 0, remainingMs: 0 });
  assert.deepEqual(left(retroBalance(budget, [ended(12 * minute)])), { attemptsLeft: 1, remainingMs: 0 }, 'the time never goes below zero');
});

test('a transient failure gives way to another attempt while attempts and time are left; the axes that run out fail with their code', () => {
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute)]), { retry: true });
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, 'RETRO_SESSION_FAILED')]), { retry: true }, 'a session failure is transient');
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, 'RETRO_ATTEMPT_INTERRUPTED')]), { retry: true }, 'an interrupted attempt is transient');
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute), ended(minute)]), { retry: false, code: retroAttemptsExhausted });
  assert.deepEqual(afterRetroAttempt({ ...budget, attempts: 1 }, [ended(minute)]), { retry: false, code: retroAttemptsExhausted });
  assert.deepEqual(
    afterRetroAttempt(budget, [ended(10 * minute)]),
    { retry: false, code: retroTimeExhausted },
    'no time left fails by the clock even with an attempt left',
  );
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, retroTimeExhausted)]), { retry: false, code: retroTimeExhausted });
});

test('a result refused by the validation and a profile the release refuses are not transient: the Retro fails with their code', () => {
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, 'RETRO_RESULT_WORK_MISSING')]), { retry: false, code: 'RETRO_RESULT_WORK_MISSING' });
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, 'RETRO_RESULT_REFERENCE_UNEXPECTED')]), {
    retry: false,
    code: 'RETRO_RESULT_REFERENCE_UNEXPECTED',
  });
  assert.deepEqual(afterRetroAttempt(budget, [ended(minute, 'WORKER_MODEL_MISMATCH')]), { retry: false, code: 'WORKER_MODEL_MISMATCH' });
});

test('an attempt holds the Retro capacity until its stop is confirmed; a confirmed stop or an attestation releases it', () => {
  assert.equal(holdsRetroCapacity({ end: null }), true, 'an open attempt holds it');
  assert.equal(holdsRetroCapacity({ end: { cessation: { cessationConfirmed: false } } }), true, 'an ended attempt whose stop is not confirmed keeps it');
  assert.equal(holdsRetroCapacity({ end: { cessation: { cessationConfirmed: true } } }), false);
  assert.equal(
    holdsRetroCapacity({ end: { cessation: { cessationConfirmed: false }, attestation: { by: 'operator' } } }),
    false,
    'an attestation releases it without a confirmed stop',
  );
});

test('the operator cancellation code names the cancellation of the Retro', () => {
  assert.equal(retroCancelledByOperator, 'CANCELLED_BY_OPERATOR');
});

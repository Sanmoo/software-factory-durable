import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  difficultWorkSignals,
  difficultWorks,
  difficultWorksCeiling,
  retroEligible,
  retroEnabled,
  retroOutputs,
  retroSettlement,
  retroSignals,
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

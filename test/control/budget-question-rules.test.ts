import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  budgetAnswer,
  budgetAnswerKeywords,
  budgetQuestion,
  continueAmount,
  continueCostAmount,
  costQuestion,
} from '../../src/control/rules/budget-question.js';
import { validateQuestionRequest } from '../../src/control/rules/questions.js';

const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const counter = (limit: number, granted = 0, consumed = limit + granted) => ({ limit, granted, consumed, reserved: null });

test('continue grants the initial limit of the exhausted counter again, and at least one unit when that limit is zero', () => {
  assert.equal(continueAmount(counter(3)), 3);
  assert.equal(continueAmount(counter(2, 5)), 2, 'earlier grants never grow what one answer grants');
  assert.equal(continueAmount(counter(0)), 1);
});

test('only the exact words continue and end decide; any other reply decides nothing', () => {
  assert.deepEqual(budgetAnswerKeywords, { continue: 'continue', end: 'end' });
  assert.ok(Object.isFrozen(budgetAnswerKeywords));
  assert.equal(budgetAnswer('continue'), 'continue');
  assert.equal(budgetAnswer('  end\n'), 'end');
  for (const text of ['Continue', 'continue please', 'restart', 'incorporate', 'yes', '']) assert.equal(budgetAnswer(text), 'none', text);
});

test('the Question says what stopped and why and carries the exact comment to copy for each answer, without a CLI command', () => {
  assert.deepEqual(budgetQuestion({ questionId, workId: 'w1', counter: 'corrections', budget: counter(2, 1) }), {
    question:
      'Work w1 stopped: its correction budget is exhausted (3 of 3 used). Each correction the review or the required checks ask for, and each incorporation of a human change on the branch, ' +
      'uses one, and another one is pending. Nothing runs until you decide.\n' +
      `Reply with a new comment, exactly one of:\n/factory answer ${questionId} continue\n` +
      '  grants 2 more corrections and the Work continues.\n' +
      `/factory answer ${questionId} end\n` +
      '  ends the Work (it is cancelled; nothing on GitHub is undone).\n' +
      'Any other reply decides nothing, and this question is asked again.',
    context: 'Correction budget of this Work: initial limit 2, granted 1, used 3.',
  });
  const recoveries = budgetQuestion({ questionId, workId: 'w1', counter: 'recoveries', budget: counter(0) });
  assert.match(recoveries.question, /^Work w1 stopped: its operational recovery budget is exhausted \(0 of 0 used\)\. Each recovery after a failure/);
  assert.match(recoveries.question, /grants 1 more operational recovery and/);
  const continuations = budgetQuestion({ questionId, workId: 'w1', counter: 'continuations', budget: counter(5) });
  assert.match(
    continuations.question,
    /its continuation budget is exhausted \(5 of 5 used\)\. The Builder reached its per-Execution budget again after progress/,
  );
  assert.match(continuations.question, /grants 5 more continuations and/);
  for (const text of [recoveries, continuations]) {
    assert.doesNotMatch(text.question, /factory (grant|cancel|show)/);
    assert.ok(validateQuestionRequest({ questionId, ...text }).valid);
  }
});

test('the Question names one unit in the singular and several in the plural, for every counter', () => {
  const grants = (name: 'corrections' | 'recoveries' | 'continuations', limit: number) =>
    budgetQuestion({ questionId, workId: 'w1', counter: name, budget: counter(limit) }).question.split('\n')[3];
  assert.deepEqual(
    [
      grants('corrections', 1),
      grants('corrections', 3),
      grants('recoveries', 1),
      grants('recoveries', 3),
      grants('continuations', 1),
      grants('continuations', 3),
    ],
    [
      '  grants 1 more correction and the Work continues.',
      '  grants 3 more corrections and the Work continues.',
      '  grants 1 more operational recovery and the Work continues.',
      '  grants 3 more operational recoveries and the Work continues.',
      '  grants 1 more continuation and the Work continues.',
      '  grants 3 more continuations and the Work continues.',
    ],
  );
});

test('AC4/AC5: continue at the cost ceiling grants another whole ceiling, the one fixed at admission', () => {
  assert.equal(continueCostAmount({ limitUsd: 10 }), 10);
  assert.equal(continueCostAmount({ limitUsd: 1 }), 1);
  assert.equal(continueCostAmount({ limitUsd: 0 }), 1, 'a ceiling of zero is still one whole ceiling per answer');
});

test('AC4: the cost Question says the spend and the ceiling and carries the exact comment for each answer', () => {
  const cost = costQuestion({ questionId, workId: 'w1', spent: { usd: 12.345, unmeasured: 0 }, cost: { limitUsd: 10, grantedUsd: 0 } });
  assert.equal(
    cost.question,
    "Work w1 stopped: its cost budget is exhausted (US$ 12.35 of US$ 10.00 spent). Every Execution of the Work is summed from the SDK's estimated cost of the " +
      'activities it observed. Nothing runs until you decide.\n' +
      'Reply with a new comment, exactly one of:\n' +
      `/factory answer ${questionId} continue\n` +
      '  grants US$ 10.00 more, one whole ceiling, and the Work continues.\n' +
      `/factory answer ${questionId} end\n` +
      '  ends the Work (it is cancelled; nothing on GitHub is undone).\n' +
      'Any other reply decides nothing, and this question is asked again.',
  );
  assert.equal(cost.context, 'Cost budget of this Work: ceiling US$ 10.00 fixed at admission, granted US$ 0.00, spent US$ 12.35 of US$ 10.00.');
  assert.ok(validateQuestionRequest({ questionId, ...cost }).valid);
  const raised = costQuestion({ questionId, workId: 'w1', spent: { usd: 20, unmeasured: 2 }, cost: { limitUsd: 10, grantedUsd: 10 } });
  assert.match(raised.question, /\(US\$ 20\.00 of US\$ 20\.00 spent, a lower bound: 2 activities have no cost measurement\)/);
  assert.match(raised.question, /grants US\$ 10\.00 more, one whole ceiling/, 'an earlier grant never grows what one answer grants');
  assert.equal(raised.context, 'Cost budget of this Work: ceiling US$ 10.00 fixed at admission, granted US$ 10.00, spent US$ 20.00 of US$ 20.00.');
  for (const text of [cost, raised]) assert.doesNotMatch(text.question, /factory (grant|cancel)/);
});

import type { BudgetCounter } from '../types.js';
import type { BudgetCounterName } from './budget.js';

// The Question the Factory asks on the Ticket when a budget counter of a Work is exhausted: `continue` grants the counter's initial
// limit again, `end` cancels the Work, anything else decides nothing. No I/O, clock or randomness.

export const budgetAnswerKeywords = Object.freeze({ continue: 'continue', end: 'end' });
export type BudgetAnswer = 'continue' | 'end' | 'none';

/** Exact answers only. */
export function budgetAnswer(text: string): BudgetAnswer {
  const answer = text.trim();
  return answer === budgetAnswerKeywords.continue ? 'continue' : answer === budgetAnswerKeywords.end ? 'end' : 'none';
}

/** What one `continue` grants: the counter's initial limit, and one unit when that limit is zero (each answer then approves exactly one). */
export const continueAmount = (counter: Pick<BudgetCounter, 'limit'>) => Math.max(counter.limit, 1);

const words: Record<BudgetCounterName, { budget: string; one: string; many: string; why: string }> = {
  corrections: {
    budget: 'correction',
    one: 'correction',
    many: 'corrections',
    why: 'Each correction the review or the required checks ask for, and each incorporation of a human change on the branch, uses one, and another one is pending.',
  },
  recoveries: {
    budget: 'operational recovery',
    one: 'operational recovery',
    many: 'operational recoveries',
    why: 'Each recovery after a failure uses one, and another one is needed.',
  },
  continuations: {
    budget: 'continuation',
    one: 'continuation',
    many: 'continuations',
    why: 'The Builder reached its per-Execution budget again after progress, and continuing uses one.',
  },
};

export function budgetQuestion(input: { questionId: string; workId: string; counter: BudgetCounterName; budget: BudgetCounter }): {
  question: string;
  context: string;
} {
  const text = words[input.counter];
  const { limit, granted, consumed } = input.budget;
  const amount = continueAmount(input.budget);
  const command = (word: string) => `/factory answer ${input.questionId} ${word}`;
  const question = [
    `Work ${input.workId} stopped: its ${text.budget} budget is exhausted (${consumed} of ${limit + granted} used). ${text.why} Nothing runs until you decide.`,
    'Reply with a new comment, exactly one of:',
    command(budgetAnswerKeywords.continue),
    `  grants ${amount} more ${amount === 1 ? text.one : text.many} and the Work continues.`,
    command(budgetAnswerKeywords.end),
    '  ends the Work (it is cancelled; nothing on GitHub is undone).',
    'Any other reply decides nothing, and this question is asked again.',
  ].join('\n');
  const label = text.budget[0]!.toUpperCase() + text.budget.slice(1);
  return { question, context: `${label} budget of this Work: initial limit ${limit}, granted ${granted}, used ${consumed}.` };
}

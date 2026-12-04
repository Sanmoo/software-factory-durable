import type { BudgetCounter } from '../types.js';
import { availableOf } from './budget.js';
import { budgetAnswerKeywords, continueAmount } from './budget-question.js';
import { catalogedFailure, failurePhases } from './impediment-owner.js';

// The Question the Factory asks on the Ticket when a Work stopped where trying again by itself is not safe: `continue` tries again in a
// substitute Execution, as one operational recovery; `end` cancels the Work; anything else decides nothing. No I/O, clock or randomness.

export const stopCodes = ['RECOVERY_BLOCKED', 'NO_PROGRESS_BETWEEN_BOOTS', 'EXECUTION_TIMEOUT', 'PROMPT_TOO_LARGE', 'RECOVERY_CONTEXT_INSUFFICIENT'] as const;
export type StopCode = (typeof stopCodes)[number];

const contextCodes: readonly string[] = ['PROMPT_TOO_LARGE', 'RECOVERY_CONTEXT_INSUFFICIENT'];
const bare = (code: string) => {
  const prefix = failurePhases.find(item => code.startsWith(item));
  return prefix ? code.slice(prefix.length) : code;
};

/**
 * The stops of a Work this Question answers. A blocked recovery is one only when the Execution returned a failure that repeating may fix
 * (the same one twice, or one in a publication activation) or one of a context that does not fit the prompt, and no override was given: a
 * lost Builder request, a refused start, a reviewer retry limit and a failure the catalog gives to the installation or to the repository's
 * declaration have other exits.
 */
export function stopsOf(input: {
  impediments: readonly { code: string }[];
  blockedRequest: { code: string; cause?: 'returned-failure' | undefined; override: unknown } | null | undefined;
}): StopCode[] {
  const request = input.blockedRequest;
  const askable = (code: StopCode) =>
    code !== 'RECOVERY_BLOCKED' ||
    Boolean(
      request && request.cause === 'returned-failure' && !request.override && (!catalogedFailure(request.code) || contextCodes.includes(bare(request.code))),
    );
  return stopCodes.filter(code => input.impediments.some(item => item.code === code) && askable(code));
}

/** What one `continue` does: lifts the stop and asks for one recovery, granting the initial recovery limit again when no unit is left. */
export const continueStop = (code: StopCode, recoveries: BudgetCounter) => ({
  lift: code,
  bootsFromZero: code === 'NO_PROGRESS_BETWEEN_BOOTS',
  grantRecoveries: availableOf(recoveries) === 0 ? continueAmount(recoveries) : 0,
});

const why: Record<StopCode, (failure: string, publication: boolean) => string> = {
  RECOVERY_BLOCKED: (failure, publication) =>
    publication
      ? `its publication activation ended with ${failure}, and a publication is never repeated by itself.`
      : `its Execution ended with ${failure}, the same failure as the Execution before it, so the Factory does not try again by itself.`,
  NO_PROGRESS_BETWEEN_BOOTS: () =>
    'its last two boots each ended without a new commit on the Work branch. The cause is usually a single step longer than one boot ' +
    '(a long build or test run); trying again starts counting boots from zero.',
  EXECUTION_TIMEOUT: () => 'its Execution reached its time limit and was interrupted. Trying again starts a new Execution with a new clock.',
  PROMPT_TOO_LARGE: () =>
    'what the Builder must read (the Ticket, its comments and the context of the work so far) does not fit its prompt. Shorten the Ticket, then try again.',
  RECOVERY_CONTEXT_INSUFFICIENT: () =>
    'the context the Builder needs to resume the work could not be assembled. Shorten the Ticket or make it state what is still to do, then try again.',
};

export function stopQuestion(input: { questionId: string; workId: string; code: StopCode; failure: string | null; publication: boolean }): {
  question: string;
  context: string;
} {
  const command = (word: string) => `/factory answer ${input.questionId} ${word}`;
  const question = [
    `Work ${input.workId} stopped: ${why[input.code](input.failure ?? 'a failure', input.publication)} Nothing runs until you decide.`,
    'Reply with a new comment, exactly one of:',
    command(budgetAnswerKeywords.continue),
    '  tries again in a new Execution (one operational recovery).',
    command(budgetAnswerKeywords.end),
    '  ends the Work (it is cancelled; nothing on GitHub is undone).',
    'Any other reply decides nothing, and this question is asked again.',
  ].join('\n');
  return { question, context: `Stopped by ${input.code}${input.failure ? ` (${input.failure})` : ''}.` };
}

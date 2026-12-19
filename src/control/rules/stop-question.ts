import type { BlockedRequestView, BudgetCounter } from '../types.js';
import { availableOf } from './budget.js';
import { bootEndText, contactLoss, type BootEnding } from './boot-rotation.js';
import { budgetAnswerKeywords, continueAmount } from './budget-question.js';
import { catalogedFailure, failurePhases } from './impediment-owner.js';
import { markerCorrection, protectionUnavailableOnPlanReason } from './publication.js';

// The Question the Factory asks on the Ticket when a Work stopped where trying again by itself is not safe: `continue` tries again in a
// substitute Execution, as one operational recovery, or, on a publication stop, has the Factory read the remote again or repeat the
// conversion once; `end` cancels the Work; anything else decides nothing. No I/O, clock or randomness.

export const stopCodes = [
  'RECOVERY_BLOCKED',
  'NO_PROGRESS_BETWEEN_BOOTS',
  'SANDBOX_CONTACT_LOST',
  'EXECUTION_TIMEOUT',
  'RECOVERY_CONTEXT_INSUFFICIENT',
  'PUBLICATION_NOT_PUBLISHABLE',
  'GUEST_EFFECT_OUT_OF_SCOPE',
  'PUBLICATION_BLOCKED',
  /** Not an Impediment: the conversion of the own pull request to ready or to draft was not applied, and is not repeated by itself any more
   * (a transient failure already had its repetitions). */
  'CONVERSION_NOT_APPLIED',
] as const;
export type StopCode = (typeof stopCodes)[number];

const contextCodes: readonly string[] = ['RECOVERY_CONTEXT_INSUFFICIENT'];
const bare = (code: string) => {
  const prefix = failurePhases.find(item => code.startsWith(item));
  return prefix ? code.slice(prefix.length) : code;
};

type BlockedRequest = NonNullable<Parameters<typeof stopsOf>[0]['blockedRequest']>;
/**
 * A blocked recovery the Question answers: a failure the Execution returned that repeating may fix, or one of a context that cannot be
 * assembled; or an unexpected failure that stopped it before any worker started (recorded only when the developer decides it).
 */
const askableBlock = (request: BlockedRequest) =>
  request.cause === 'unexpected-failure' ||
  (request.cause === 'returned-failure' && (!catalogedFailure(request.code) || contextCodes.includes(bare(request.code))));

/**
 * The stops of a Work this Question answers. A blocked recovery is one only when the Execution returned a failure that repeating may fix
 * (the same one twice, or one in a publication activation), one of a context that cannot be assembled, or an unexpected failure before any
 * worker started, and no override was given: a lost Builder request, a refused start, a reviewer retry limit and a failure the catalog
 * gives to the installation or to the repository's declaration have other exits.
 */
export function stopsOf(input: {
  impediments: readonly { code: string }[];
  blockedRequest: { code: string; cause?: BlockedRequestView['cause']; override: unknown } | null | undefined;
  /**
   * The blocked publication behind a publication Impediment: `reevaluable` when only an unexpected branch or pull request blocks it (the
   * developer corrects that on GitHub; there is nothing to answer), `rereading` while the Factory already reads the remote again for it.
   */
  publication?: { reevaluable: boolean; rereading: boolean } | null;
  /** The Work already comes back by itself (a scope update or a new review round is queued). */
  returning?: boolean;
  /**
   * The Work has its own pull request: a refused publication then leaves an Impediment naming the operator's own commands
   * (`--new-review-round`, `repair`, `update-scope`, `cancel`), which is the signal the state shows, so no Question is asked about it.
   */
  ownPullRequest?: boolean;
  /** A not-applied conversion waits for a decision. */
  conversionNotApplied?: boolean;
}): StopCode[] {
  const request = input.blockedRequest;
  const has = (code: string) => input.impediments.some(item => item.code === code);
  // A block only by an unexpected branch or pull request is corrected on GitHub, even when the publication session made it: nothing to answer.
  const blocked = input.publication && !input.publication.rereading && !input.publication.reevaluable ? input.publication : null;
  const askable: Record<StopCode, () => boolean> = {
    RECOVERY_BLOCKED: () => Boolean(request && !request.override && askableBlock(request)),
    NO_PROGRESS_BETWEEN_BOOTS: () => true,
    SANDBOX_CONTACT_LOST: () => true,
    EXECUTION_TIMEOUT: () => true,
    RECOVERY_CONTEXT_INSUFFICIENT: () => true,
    PUBLICATION_NOT_PUBLISHABLE: () => !input.returning && !input.ownPullRequest,
    GUEST_EFFECT_OUT_OF_SCOPE: () => Boolean(blocked),
    // One Question per block: the one about what the publication session did, when it did something out of its scope.
    PUBLICATION_BLOCKED: () => Boolean(blocked && !has('GUEST_EFFECT_OUT_OF_SCOPE')),
    CONVERSION_NOT_APPLIED: () => true,
  };
  const present = (code: StopCode) => (code === 'CONVERSION_NOT_APPLIED' ? Boolean(input.conversionNotApplied) : has(code));
  return stopCodes.filter(code => present(code) && askable[code]());
}

/** After a `continue`: a recovery, a full read of the remote, that read and a recovery if it decides nothing, or the conversion once more. */
export type ContinueThen = 'recover' | 'reevaluate' | 'reevaluate-or-recover' | 'repeat-conversion';
const thenOf: Partial<Record<StopCode, ContinueThen>> = {
  GUEST_EFFECT_OUT_OF_SCOPE: 'reevaluate',
  PUBLICATION_BLOCKED: 'reevaluate-or-recover',
  CONVERSION_NOT_APPLIED: 'repeat-conversion',
};

/**
 * What one `continue` does. A recovery lifts the stop at once; a read of the remote leaves the block to what the read decides. Whenever a
 * recovery may follow and no unit is left, the same answer grants the initial recovery limit again.
 */
export function continueStop(code: StopCode, recoveries: BudgetCounter) {
  const then = thenOf[code] ?? 'recover';
  const recovers = then === 'recover' || then === 'reevaluate-or-recover';
  return {
    lift: then === 'recover' ? code : null,
    bootsFromZero: code === 'NO_PROGRESS_BETWEEN_BOOTS' || code === 'SANDBOX_CONTACT_LOST',
    grantRecoveries: recovers && availableOf(recoveries) === 0 ? continueAmount(recoveries) : 0,
    then,
  };
}

/** A publication GitHub's plan blocks: only the Operator's act on the repository's configuration lets a new read decide it. */
const protectionUnavailableOnPlanWhy = (detail: string, repository: string) =>
  `GitHub does not offer, on the plan of ${repository}, the protection of the branch \`base\` that the publication requires (${detail}), so ` +
  `nothing was published. The Operator sets \`requireBaseProtection: false\` in the \`repositories[]\` entry of ${repository} and restarts ` +
  'the controller, accepting that the branch `base` is not verified there; then you reply continue.';

type Why = (detail: string, publication: boolean, unexpected: boolean, boots?: readonly BootEnding[]) => string;
/** The reason of the no-progress block: what each of the two boots recorded, and the usual long step only when neither lost contact. */
const noProgressWhy = (boots?: readonly BootEnding[]) => {
  const listed = boots?.length ? ` (${boots.map(bootEndText).join('; ')})` : '';
  const usual =
    boots?.some(contactLoss) === true
      ? 'Trying again starts counting boots from zero.'
      : 'The cause is usually a single step longer than one boot (a long build or test run); trying again starts counting boots from zero.';
  return `its last two boots each ended without a new commit on the Work branch${listed}. ${usual}`;
};
const why: Record<StopCode, Why> = {
  RECOVERY_BLOCKED: (failure, publication, unexpected) =>
    unexpected
      ? `its Execution stopped before any worker started, with an unexpected failure of the Factory (${failure}), and the Factory does not try again by itself.`
      : publication
        ? `its publication activation ended with ${failure}, and a publication is never repeated by itself.`
        : `its Execution ended with ${failure}, the same failure as the Execution before it, so the Factory does not try again by itself.`,
  NO_PROGRESS_BETWEEN_BOOTS: (_detail, _publication, _unexpected, boots) => noProgressWhy(boots),
  SANDBOX_CONTACT_LOST: (_detail, _publication, _unexpected, boots) => {
    const listed = boots?.length ? ` (${boots.map(bootEndText).join('; ')})` : '';
    return (
      `its last four boots lost contact with the Sandbox (an unstable provider or a guest that fell by itself)${listed}. ` +
      'Check the provider of the adapter and the logs; trying again starts counting boots from zero.'
    );
  },
  EXECUTION_TIMEOUT: () => 'its Execution reached its time limit and was interrupted. Trying again starts a new Execution with a new clock.',
  RECOVERY_CONTEXT_INSUFFICIENT: () =>
    'the context the Builder needs to resume the work could not be assembled. Shorten the Ticket or make it state what is still to do, then try again.',
  PUBLICATION_NOT_PUBLISHABLE: detail => `nothing was published: the result of its Execution is not verified (${detail}).`,
  GUEST_EFFECT_OUT_OF_SCOPE: detail =>
    `its publication session did more than publish: ${detail}. Inspect the branches and pull requests on GitHub before you decide.`,
  PUBLICATION_BLOCKED: detail =>
    `its publication could not be decided (${detail}), and a publication is never repeated by itself. Inspect the branch and pull requests on GitHub before you decide.`,
  CONVERSION_NOT_APPLIED: detail => `converting its pull request ${detail} was not applied, and it is not repeated by itself any more.`,
};

const continues: Record<ContinueThen, (code: StopCode) => string> = {
  recover: code =>
    code === 'PUBLICATION_NOT_PUBLISHABLE'
      ? 'reviews the work again in a new review round (one operational recovery).'
      : 'tries again in a new Execution (one operational recovery).',
  reevaluate: () => 'the Factory reads the repository again in full and decides the publication from that read; nothing is published again by this answer.',
  'reevaluate-or-recover': () =>
    'the Factory reads the repository again in full and decides the publication from that read; if that read does not decide either, the Work comes back in a new Execution (one operational recovery).',
  'repeat-conversion': () => 'tries the conversion once more.',
};

type StopQuestionInput = {
  questionId: string;
  workId: string;
  code: StopCode;
  detail: string | null;
  publication: boolean;
  /** The blocked recovery is an unexpected failure of the Factory before any worker started. */
  unexpected?: boolean;
  /** The reasons the Work's publication holds: a block GitHub's plan causes is told by them, never by the wording of `detail`. */
  reasons: readonly string[];
  /** The Work's repository, named where the answer needs an act on its configuration. */
  repository: string;
  /** The code of the failure before any reviewer launched, when the not-verified result comes from a review that did not start (never its cause: the Question goes to the Ticket). */
  reviewNotStarted?: string | null;
  /** The marker the body of the own pull request must start with, shown where the description describes another head. */
  marker?: string | null;
  /** The last two boots of the Work, how each ended and its recorded cause: the diagnostic of `NO_PROGRESS_BETWEEN_BOOTS`. */
  boots?: readonly BootEnding[] | undefined;
};

/** Why the Work stopped: a publication GitHub's plan blocks names the Operator's act first, every other stop its own reason. */
function reasonOf(input: StopQuestionInput) {
  if (input.code === 'PUBLICATION_BLOCKED' && input.reasons.includes(protectionUnavailableOnPlanReason))
    return protectionUnavailableOnPlanWhy(input.detail ?? protectionUnavailableOnPlanReason, input.repository);
  if (input.code === 'PUBLICATION_NOT_PUBLISHABLE' && input.reviewNotStarted)
    return `nothing was published: the review did not start (\`${input.reviewNotStarted}\`), so the result of its Execution is not verified (${input.detail ?? 'a failure'}).`;
  const stopped = why[input.code](input.detail ?? 'a failure', input.publication, Boolean(input.unexpected), input.boots);
  return input.code === 'PUBLICATION_BLOCKED' && input.marker ? `${stopped}${markerCorrection(input.reasons, input.marker)}` : stopped;
}

/** `detail`: the failure of a blocked recovery, the reasons of a publication stop, or where the conversion went (`to ready for review`). */
export function stopQuestion(input: StopQuestionInput): {
  question: string;
  context: string;
} {
  const command = (word: string) => `/factory answer ${input.questionId} ${word}`;
  const question = [
    `Work ${input.workId} stopped: ${reasonOf(input)} Nothing runs until you decide.`,
    'Reply with a new comment, exactly one of:',
    command(budgetAnswerKeywords.continue),
    `  ${continues[thenOf[input.code] ?? 'recover'](input.code)}`,
    command(budgetAnswerKeywords.end),
    '  ends the Work (it is cancelled; nothing on GitHub is undone).',
    'Any other reply decides nothing, and this question is asked again.',
  ].join('\n');
  return { question, context: `Stopped by ${input.code}${input.detail ? ` (${input.detail})` : ''}.` };
}

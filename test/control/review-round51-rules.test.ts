import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyInterruption,
  blocksReturnedFailure,
  newReviewRoundDecision,
  reviewerCredentialImpediment,
  reviewerModelImpediment,
  reviewerProviderRefusedImpediment,
  reviewerRetryLimitImpediment,
  reviewIncompleteStepOf,
  reviewIncompleteRefused,
  reviewIncompleteStep,
  type NewReviewRoundFacts,
} from '../../src/control/rules/recovery.js';
import { interruptedEnd } from '../../src/control/rules/questions.js';
import type { ReviewOpinion } from '../../src/contracts/index.js';
import { retryDecision, roundStopOf } from '../../src/control/rules/review-recovery.js';
import type { ReviewRoundView } from '../../src/control/types.js';
import type { PublicationView } from '../../src/control/types.js';

// Rules level, ticket 51: the operator's explicit decision on an Execution stopped by REVIEWER_RETRY_LIMIT (ticket 28's cap of 2 retries per
// role per round). Two decisions only: a new review round, or cancel. Accepting an unverified round is not an option. Facts are supplied.
const facts = (change: Partial<NewReviewRoundFacts> = {}, execution: Partial<NonNullable<NewReviewRoundFacts['execution']>> = {}): NewReviewRoundFacts => ({
  work: { result: 'open', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] },
  execution: {
    state: 'ended',
    slotHeld: false,
    held: { code: 'REVIEWER_RETRY_LIMIT' },
    end: { outcome: 'failure', code: 'REVIEWER_RETRY_LIMIT', cessation: 'confirmed' },
    reviewRetryLimit: null,
    ...execution,
  },
  running: false,
  cancelling: false,
  pendingRecovery: false,
  reviewIncomplete: false,
  ...change,
});
const decided = (value: NewReviewRoundFacts) => {
  const decision = newReviewRoundDecision(value);
  return decision.kind === 'accept' ? 'accept' : `${decision.kind}:${decision.code}`;
};

test('ticket 51: REVIEWER_RETRY_LIMIT is never retried automatically; once ceased it ends as a failure that blocks for the operator', () => {
  assert.deepEqual(classifyInterruption('REVIEWER_RETRY_LIMIT'), { kind: 'blocking', code: 'REVIEWER_RETRY_LIMIT' });
  assert.deepEqual(interruptedEnd({ questionId: null, recovered: false, trigger: 'review-retry-limit', blocked: null, heldCode: 'REVIEWER_RETRY_LIMIT' }), {
    outcome: 'failure',
    code: 'REVIEWER_RETRY_LIMIT',
    questionId: null,
  });
});

test('ticket 51: the impediment names exactly the two decisions (new review round, cancel) and no way to accept the unverified round', () => {
  const impediment = reviewerRetryLimitImpediment('w-1', '2026-11-19T10:00:00.000Z');
  assert.equal(impediment.code, 'RECOVERY_BLOCKED');
  assert.ok(impediment.nextStep.includes('factory resume w-1 --new-review-round --request-id <id>'), impediment.nextStep);
  assert.ok(impediment.nextStep.includes('factory cancel w-1'), impediment.nextStep);
  assert.match(impediment.nextStep, /never accepted as verified/);
});

test('ticket 51: a new review round is accepted only for a current open Work blocked by REVIEWER_RETRY_LIMIT, ceased, without activity or Slot', () => {
  assert.equal(decided(facts()), 'accept');
  assert.equal(decided(facts({ work: null })), 'refuse:WORK_NOT_FOUND');
  assert.equal(decided(facts({ work: { result: 'open', current: false, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'refuse:WORK_NOT_CURRENT');
  assert.equal(decided(facts({ work: { result: 'cancelled', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'refuse:WORK_CANCELLED');
  assert.equal(decided(facts({ work: { result: 'delivered', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'refuse:WORK_DELIVERED');
  assert.equal(decided(facts({ cancelling: true })), 'refuse:WORK_CANCELLING');
  assert.equal(decided(facts({ execution: null })), 'refuse:REVIEWER_RETRY_LIMIT_NOT_PENDING');
  assert.equal(
    decided(
      facts(
        {},
        {
          held: { code: 'START_PRESERVED_DISK_CHECK_REQUIRED' },
          end: { outcome: 'failure', code: 'START_PRESERVED_DISK_CHECK_REQUIRED', cessation: 'confirmed' },
        },
      ),
    ),
    'refuse:REVIEWER_RETRY_LIMIT_NOT_PENDING',
    'another block is not a review decision',
  );
  // Still held (its own boot not yet stopped): the controller stops it; the decision waits for the confirmed cessation.
  assert.equal(decided(facts({}, { state: 'held', end: null })), 'refuse:CESSATION_NOT_CONFIRMED');
  assert.equal(decided(facts({}, { end: { outcome: 'failure', code: 'REVIEWER_RETRY_LIMIT', cessation: 'unconfirmed' } })), 'refuse:CESSATION_NOT_CONFIRMED');
  assert.equal(decided(facts({ running: true })), 'refuse:EXECUTION_ACTIVE');
  assert.equal(decided(facts({}, { slotHeld: true })), 'refuse:SLOT_HELD');
  assert.equal(decided(facts({ work: { result: 'open', current: true, impediments: [] } })), 'refuse:RECOVERY_NOT_BLOCKED');
  assert.equal(decided(facts({ pendingRecovery: true })), 'refuse:RECOVERY_ALREADY_PENDING');
});

test('ticket 51: a decision already taken is reported, never applied twice', () => {
  const after = { decision: 'new-review-round' as const, request_id: 'r-1' };
  assert.equal(
    decided(facts({ work: { result: 'open', current: true, impediments: [] }, pendingRecovery: true }, { reviewRetryLimit: after })),
    'already:NEW_REVIEW_ROUND_ALREADY_DECIDED',
  );
  assert.equal(
    decided(
      facts(
        { work: { result: 'cancelled', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } },
        { reviewRetryLimit: { decision: 'cancel', request_id: 'r-2' } },
      ),
    ),
    'refuse:WORK_CANCELLED',
    'a cancel decision is final',
  );
});

test('a completed Execution whose review ended incomplete, with nothing published, also accepts a new review round', () => {
  const incomplete = (change: Partial<NewReviewRoundFacts> = {}, execution: Partial<NonNullable<NewReviewRoundFacts['execution']>> = {}) =>
    facts(
      { work: { result: 'open', current: true, impediments: [{ code: 'PUBLICATION_NOT_PUBLISHABLE' }] }, reviewIncomplete: true, ...change },
      { held: null, end: { outcome: 'completed', code: null, cessation: 'confirmed' }, ...execution },
    );
  assert.equal(decided(incomplete()), 'accept');
  assert.equal(decided(incomplete({ reviewIncomplete: false })), 'refuse:REVIEWER_RETRY_LIMIT_NOT_PENDING', 'not-publishable for another reason');
  assert.equal(decided(incomplete({}, { end: { outcome: 'failure', code: 'X', cessation: 'confirmed' } })), 'refuse:REVIEWER_RETRY_LIMIT_NOT_PENDING');
  assert.equal(decided(incomplete({ work: { result: 'open', current: true, impediments: [] } })), 'refuse:RECOVERY_NOT_BLOCKED');
  assert.equal(
    decided(incomplete({ work: { result: 'open', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })),
    'refuse:RECOVERY_NOT_BLOCKED',
    'only the not-publishable block is answered for an incomplete review',
  );
  assert.equal(decided(incomplete({}, { state: 'started', end: null })), 'refuse:REVIEWER_RETRY_LIMIT_NOT_PENDING', 'an Execution neither ended nor held');
  assert.equal(decided(incomplete({ pendingRecovery: true })), 'refuse:RECOVERY_ALREADY_PENDING');
  assert.equal(decided(incomplete({}, { reviewRetryLimit: { decision: 'new-review-round', request_id: 'r-1' } })), 'already:NEW_REVIEW_ROUND_ALREADY_DECIDED');
});

test('the block of an incomplete review names each incomplete reviewer, its reason and the unread files, then the new review round', () => {
  const opinion = (
    conclusion: ReviewOpinion['conclusion'],
    checks: { requiredNotFullyRead: string[]; downgraded: string[] },
    limitations: ReviewOpinion['limitations'] = [],
  ) => ({ opinion: { conclusion, hostChecks: { reads: 1, failedReads: [], ...checks }, limitations } });
  const step = reviewIncompleteStep('w-1', {
    standards: opinion('clean', { requiredNotFullyRead: [], downgraded: [] }),
    spec: opinion('incomplete', {
      requiredNotFullyRead: ['/artifacts/review/r2/a.patch', '/workspace/checkout/b.ts'],
      downgraded: ['REQUIRED_INPUT_NOT_FULLY_READ'],
    }),
  });
  assert.equal(
    step,
    'The review ended incomplete (REVIEW_INCOMPLETE): spec reviewer: REQUIRED_INPUT_NOT_FULLY_READ (/artifacts/review/r2/a.patch, /workspace/checkout/b.ts). ' +
      'To review it again on the preserved work, `factory resume w-1 --new-review-round --request-id <id>` (one operational recovery unit).',
  );
  const declared = reviewIncompleteStep('w-1', {
    standards: opinion('incomplete', { requiredNotFullyRead: [], downgraded: [] }, [{ code: 'CONTEXT_INSUFFICIENT', detail: 'd' }]),
    spec: { opinion: null },
  });
  assert.match(declared, /standards reviewer: CONTEXT_INSUFFICIENT; spec reviewer: no opinion\./);
});

test('nothing published from that Execution only because the review ended incomplete, with or without an own pull request', () => {
  const publication = (change: Partial<PublicationView> = {}) =>
    ({ state: 'not-publishable', pullRequest: null, basisExecutionId: 'e-1', reasons: ['VERIFICATION:REVIEW_INCOMPLETE'], ...change }) as PublicationView;
  assert.equal(reviewIncompleteRefused(publication(), 'e-1'), true);
  assert.equal(reviewIncompleteRefused(publication({ reasons: ['VERIFICATION:GATE_FAILED', 'VERIFICATION:REVIEW_INCOMPLETE'] }), 'e-1'), true);
  assert.equal(reviewIncompleteRefused(publication({ state: 'published' }), 'e-1'), false);
  assert.equal(
    reviewIncompleteRefused(publication({ pullRequest: { number: 7 } as PublicationView['pullRequest'] }), 'e-1'),
    true,
    'a Work with its own PR published nothing from this Execution either',
  );
  assert.equal(reviewIncompleteRefused(publication(), 'e-2'), false, 'refused for another Execution');
  assert.equal(reviewIncompleteRefused(publication({ reasons: ['VERIFICATION:GATE_FAILED'] }), 'e-1'), false, 'refused for another reason');
  assert.equal(reviewIncompleteRefused(publication({ reasons: [] }), 'e-1'), false);
  assert.equal(reviewIncompleteRefused(null, 'e-1'), false);
  assert.equal(reviewIncompleteRefused(undefined, undefined), false);
});

test('the incomplete reviewers of the Work come from the reviewed round of the refused basis Execution, once, for any Work', () => {
  const opinion = (conclusion: ReviewOpinion['conclusion'], downgraded: string[]) => ({
    opinion: { conclusion, hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded }, limitations: [] },
  });
  const publication = (change: Partial<PublicationView> = {}) =>
    ({ state: 'not-publishable', pullRequest: null, basisExecutionId: 'e-1', reasons: ['VERIFICATION:REVIEW_INCOMPLETE'], ...change }) as PublicationView;
  const execution = (id: string, reviewedRound: number | null, reviewers: Record<'standards' | 'spec', { opinion: unknown }>) =>
    ({
      executionId: id,
      review: {
        rounds: [{ round: 1, reviewers }],
        verification: { reviewedRound },
      },
    }) as never;
  const work = (change: { publication?: PublicationView; execution?: unknown } = {}) => ({
    work_id: 'w-1',
    publication: change.publication ?? publication({ pullRequest: { number: 7 } as PublicationView['pullRequest'] }),
    previousExecutions: [],
    execution: (change.execution ??
      execution('e-1', 1, {
        standards: opinion('incomplete', ['REVIEWER_DECLARED_LIMITATION']),
        spec: opinion('clean', []),
      })) as never,
  });
  assert.equal(
    reviewIncompleteStepOf(work()),
    'The review ended incomplete (REVIEW_INCOMPLETE): standards reviewer: REVIEWER_DECLARED_LIMITATION. ' +
      'To review it again on the preserved work, `factory resume w-1 --new-review-round --request-id <id>` (one operational recovery unit).',
  );
  assert.equal(reviewIncompleteStepOf(work({ publication: publication({ reasons: ['REVIEW_NOT_VERIFIED'] }) })), null, 'refused for another reason');
  assert.equal(reviewIncompleteStepOf(work({ publication: publication({ basisExecutionId: 'e-2' }) })), null, 'another Execution');
  assert.equal(
    reviewIncompleteStepOf(work({ execution: execution('e-1', null, { standards: opinion('clean', []), spec: opinion('clean', []) }) })),
    null,
    'a basis without a reviewed round names no incomplete reviewer',
  );
});

test('the block of an incomplete review skips reviewers with findings, joins several reasons, names its conclusion when none and lists eight unread files at most', () => {
  const unread = Array.from({ length: 9 }, (_, index) => `/workspace/checkout/f${index + 1}.ts`);
  const outcome = (conclusion: ReviewOpinion['conclusion'], downgraded: string[], requiredNotFullyRead: string[] = []) => ({
    opinion: { conclusion, hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead, downgraded }, limitations: [] },
  });
  assert.equal(
    reviewIncompleteStep('w-1', {
      standards: outcome('findings', []),
      spec: outcome('incomplete', ['REQUIRED_INPUT_NOT_FULLY_READ', 'CONTEXT_INSUFFICIENT'], unread),
    }),
    'The review ended incomplete (REVIEW_INCOMPLETE): spec reviewer: REQUIRED_INPUT_NOT_FULLY_READ, CONTEXT_INSUFFICIENT ' +
      '(/workspace/checkout/f1.ts, /workspace/checkout/f2.ts, /workspace/checkout/f3.ts, /workspace/checkout/f4.ts, ' +
      '/workspace/checkout/f5.ts, /workspace/checkout/f6.ts, /workspace/checkout/f7.ts, /workspace/checkout/f8.ts). ' +
      'To review it again on the preserved work, `factory resume w-1 --new-review-round --request-id <id>` (one operational recovery unit).',
  );
  assert.match(
    reviewIncompleteStep('w-1', { standards: outcome('incomplete', []), spec: outcome('clean', []) }),
    /\(REVIEW_INCOMPLETE\): standards reviewer: INCOMPLETE\. /,
  );
});

test('a new review round is refused for a Work closed otherwise, and until the Execution ended with an end', () => {
  assert.equal(decided(facts({ work: { result: 'superseded', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'refuse:WORK_NOT_OPEN');
  assert.equal(decided(facts({}, { state: 'held' })), 'refuse:CESSATION_NOT_CONFIRMED');
  assert.equal(decided(facts({}, { end: null })), 'refuse:CESSATION_NOT_CONFIRMED');
});

test('a credential the Harness refused to a reviewer is never retried; it blocks for the operator, names its login and is answered by a new review round', () => {
  const identity = { status: 'observed', consistent: true, sha256: 'a', indexSha256: 'b' } as never;
  const reviewer = {
    state: 'ended',
    opinion: { conclusion: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' },
    cessation: 'completion-observed',
    attempt: 1,
  } as never;
  assert.deepEqual(retryDecision({ reviewer, before: identity, now: identity }), { kind: 'not-retried', code: 'REVIEWER_FAILURE_NOT_TRANSIENT' });
  assert.deepEqual(classifyInterruption('REVIEWER_CREDENTIAL_REFUSED'), { kind: 'blocking', code: 'REVIEWER_CREDENTIAL_REFUSED' });
  // The settlement names its own Impediment: the generic returned-failure block does not apply.
  const end = { outcome: 'failure', code: 'REVIEWER_CREDENTIAL_REFUSED' };
  assert.equal(blocksReturnedFailure({ result: 'open', cancelling: false, pendingRecovery: false, impediments: [], end, decided: false }), null);
  const { code, nextStep } = reviewerCredentialImpediment('w-1', ['standards', 'spec'], '2026-12-04T10:00:00.000Z');
  assert.equal(code, 'RECOVERY_BLOCKED');
  assert.match(
    nextStep,
    /credential of the standards reviewer \(the `credentialFile` of `models\.standards`\) and of the spec reviewer \(the `credentialFile` of `models\.spec`\)/,
  );
  assert.match(nextStep, /`factory login --harness claude-code` \(a role on Claude Code\) or `factory login --provider opencode-go --root <root>`/);
  assert.ok(nextStep.includes('factory resume w-1 --new-review-round --request-id <id>') && nextStep.includes('factory cancel w-1'), nextStep);
  const refused = { held: { code: 'REVIEWER_CREDENTIAL_REFUSED' }, end: { outcome: 'failure', code: 'REVIEWER_CREDENTIAL_REFUSED', cessation: 'confirmed' } };
  assert.equal(decided(facts({}, refused)), 'accept');
});

/** The last round of a review whose spec reviewer failed with `code`, with what the provider answered. */
const refusedRound = (code: string, providerRefusal?: { status: number; message: string }) =>
  [
    {
      round: 1,
      reviewers: {
        standards: { state: 'ended', opinion: { conclusion: 'clean', code: null } },
        spec: { state: 'ended', opinion: { conclusion: 'failure', code, ...(providerRefusal ? { providerRefusal } : {}) } },
      },
    },
  ] as unknown as ReviewRoundView[];

test("a reviewer whose provider refused its key or its request for good stops the round with the API's answer, never retried", () => {
  const credential = roundStopOf(refusedRound('WORKER_CREDENTIAL_REFUSED', { status: 403, message: 'OpenCode Go subscription required.' }), false, () => null);
  assert.equal(credential?.[0], 'REVIEWER_CREDENTIAL_REFUSED');
  assert.match(credential?.[1] ?? '', /The API answered 403: "OpenCode Go subscription required\."/);
  assert.match(credential?.[1] ?? '', /`factory login --provider opencode-go --root <root>`/);
  const refused = roundStopOf(refusedRound('WORKER_PROVIDER_REFUSED', { status: 400, message: 'Model blocked' }), false, () => null);
  assert.deepEqual(refused, [
    'REVIEWER_PROVIDER_REFUSED',
    "The model's provider refused the request of a reviewer for good; nothing is retried. The own boot is stopped now. The API answered 400: " +
      '"Model blocked". Check the model of the role and the privacy settings of the OpenCode workspace (DeepSeek requires the region Global in ' +
      'Settings › Privacy); then decide: `factory resume <work> --new-review-round --request-id <id>` or `factory cancel <work>`.',
  ]);
  assert.deepEqual(classifyInterruption('REVIEWER_PROVIDER_REFUSED'), { kind: 'blocking', code: 'REVIEWER_PROVIDER_REFUSED' });
  const end = { outcome: 'failure', code: 'REVIEWER_PROVIDER_REFUSED' };
  assert.equal(blocksReturnedFailure({ result: 'open', cancelling: false, pendingRecovery: false, impediments: [], end, decided: false }), null);
  const refusedImpediment = (refusals: { role: 'standards' | 'spec'; status: number; message: string }[]) =>
    reviewerProviderRefusedImpediment('w-1', refusals, '2026-12-10T10:00:00.000Z');
  const { code, nextStep, scope } = refusedImpediment([{ role: 'spec', status: 400, message: 'Model blocked' }]);
  assert.equal(code, 'RECOVERY_BLOCKED');
  assert.equal(scope, 'work');
  assert.match(nextStep, /refused the request of the spec reviewer for good \(REVIEWER_PROVIDER_REFUSED\).*The API answered 400: "Model blocked"/);
  const both = refusedImpediment([
    { role: 'standards', status: 400, message: 'Model blocked' },
    { role: 'spec', status: 403, message: 'Region not allowed' },
  ]).nextStep;
  assert.match(both, /refused the request of the standards reviewer and the spec reviewer for good \(REVIEWER_PROVIDER_REFUSED\)/);
  assert.match(both, /The API answered 400: "Model blocked"\. The API answered 403: "Region not allowed"\. Check the model of the role/);
  assert.match(
    refusedImpediment([]).nextStep,
    /The model's provider refused the request of a reviewer for good \(REVIEWER_PROVIDER_REFUSED\); its own boot was stopped and nothing is retried automatically\. Check the model of the role/,
    'without a recorded refusal the reviewer is unnamed and nothing of the provider is quoted',
  );
  assert.ok(nextStep.includes('factory resume w-1 --new-review-round --request-id <id>') && nextStep.includes('factory cancel w-1'), nextStep);
  const stopped = { held: { code: 'REVIEWER_PROVIDER_REFUSED' }, end: { outcome: 'failure', code: 'REVIEWER_PROVIDER_REFUSED', cessation: 'confirmed' } };
  assert.equal(decided(facts({}, stopped)), 'accept');
  assert.equal(
    roundStopOf(refusedRound('WORKER_PROVIDER_UNAVAILABLE'), false, () => null),
    null,
    'a transient failure keeps its retries',
  );
});

test('a reviewer whose model the Harness does not know stops the round for the Operator: not retried, not waited for, no other model', () => {
  const stop = roundStopOf(refusedRound('WORKER_MODEL_NOT_FOUND'), false, () => null);
  assert.deepEqual(stop, [
    'REVIEWER_MODEL_NOT_FOUND',
    'The Harness does not know the model of a reviewer; nothing is retried. The own boot is stopped now. Fix the `modelId` of its entry in `models` in the ' +
      'configuration and restart the Factory; then decide: `factory resume <work> --new-review-round --request-id <id>` or `factory cancel <work>`.',
  ]);
  assert.deepEqual(classifyInterruption('REVIEWER_MODEL_NOT_FOUND'), { kind: 'blocking', code: 'REVIEWER_MODEL_NOT_FOUND' });
  const end = { outcome: 'failure', code: 'REVIEWER_MODEL_NOT_FOUND' };
  assert.equal(
    blocksReturnedFailure({ result: 'open', cancelling: false, pendingRecovery: false, impediments: [], end, decided: false }),
    null,
    'its own block, not a recovery',
  );
  const { code, nextStep } = reviewerModelImpediment('w-1', ['spec'], '2026-12-10T10:00:00.000Z');
  assert.equal(code, 'RECOVERY_BLOCKED');
  assert.match(
    nextStep,
    /does not know the model of the spec reviewer \(`models\.spec`\) \(REVIEWER_MODEL_NOT_FOUND\); its own boot was stopped, nothing is retried and no other model is tried/,
  );
  assert.match(
    reviewerModelImpediment('w-1', ['standards', 'spec'], '2026-12-10T10:00:00.000Z').nextStep,
    /of the standards reviewer \(`models\.standards`\) and of the spec reviewer/,
  );
  assert.match(reviewerModelImpediment('w-1', [], '2026-12-10T10:00:00.000Z').nextStep, /does not know the model of a reviewer \(REVIEWER_MODEL_NOT_FOUND\)/);
  assert.ok(nextStep.includes('factory resume w-1 --new-review-round --request-id <id>') && nextStep.includes('factory cancel w-1'), nextStep);
  const stopped = { held: { code: 'REVIEWER_MODEL_NOT_FOUND' }, end: { outcome: 'failure', code: 'REVIEWER_MODEL_NOT_FOUND', cessation: 'confirmed' } };
  assert.equal(decided(facts({}, stopped)), 'accept');
});

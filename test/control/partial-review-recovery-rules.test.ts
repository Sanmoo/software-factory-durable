import assert from 'node:assert/strict';
import { test } from 'node:test';
import { opinionCorrelated, verifyExecution } from '../../src/control/rules/review.js';
import {
  carryBasis,
  carryOrigin,
  carryPlan,
  carrySource,
  countedRetries,
  failureLabel,
  identityChange,
  incorporable,
  launchRefusal,
  notRetriedReasons,
  packIdentity,
  preservedReviewContext,
  retryCause,
  retryDecision,
  reviewerFailure,
  reviewerRetryWait,
  maxReviewerRetries,
  refusedFailure,
  reviewProfile,
  sameReviewProfile,
  settleInterruptedReviews,
  undiscovered,
} from '../../src/control/rules/review-recovery.js';
import { reviewerRetriesPerRound, type ProposalHandoff, type ProposalIdentity, type ReviewOpinion } from '../../src/contracts/index.js';
import type { ExecutionView, ReviewerAttemptView, ReviewerView, ReviewRoundView } from '../../src/control/types.js';

// Rules level (R): pure ticket 28 partial review recovery rules over canonical types. Not evidence of any real reviewer, Records or crash.
const summary = (round: number, content = '7', extra: Partial<ProposalHandoff> = {}): ProposalHandoff => ({
  version: 1,
  round,
  index: `/artifacts/review/r${round}/index.json`,
  indexSha256: String(round).repeat(64),
  head: 'b'.repeat(40),
  branch: 'factory/3-x',
  base: 'a'.repeat(40),
  mergeBase: 'a'.repeat(40),
  counts: { entries: 1, committed: 0, staged: 0, unstaged: 1, untracked: 0, removed: 0 },
  patches: {
    committed: { path: 'c', bytes: 0, sha256: 'c'.repeat(64) },
    staged: { path: 's', bytes: 0, sha256: 'c'.repeat(64) },
    unstaged: { path: 'u', bytes: 3, sha256: 'c'.repeat(64) },
  },
  spec: { version: 'v1', sources: '/artifacts/spec/v1/sources.json', sha256: '1'.repeat(64) },
  instructions: { version: 'v1', sources: '/artifacts/instructions/v1/sources.json', sha256: '2'.repeat(64) },
  changed: ['/workspace/checkout/docs/a.md'],
  changedTruncated: false,
  content: { sha256: content.repeat(64), clean: false, headMatches: false },
  ...extra,
});
const observed = (sha = 'i', index = 'x', consistent = true): ProposalIdentity => ({
  status: 'observed',
  sha256: sha.repeat(64),
  indexSha256: index,
  entries: 1,
  consistent,
  observedAt: 'now',
});
const opinion = (role: 'standards' | 'spec', round: number, extra: Partial<ReviewOpinion> = {}): ReviewOpinion => ({
  version: 1,
  role,
  round,
  attempt: 1,
  invocationId: `${role}-e1-r${round}a1`,
  reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
  session: { file: null },
  model: { providerId: 'openai', modelId: 'gpt-6-luna' },
  profile: { id: 'p', modelBudget: 'reviewer-v1' },
  input: { handoffIndexSha256: String(round).repeat(64), required: [], missing: [] },
  conclusion: 'clean',
  code: null,
  coverage: { scope: 'broad', justification: 'j', examined: [] },
  findings: [],
  limitations: [],
  hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
  finalMessageSha256: null,
  recordedAt: 'now',
  ...extra,
});
const view = (role: 'standards' | 'spec', round: number, extra: Partial<ReviewerView> = {}): ReviewerView => ({
  invocationId: `${role}-e1-r${round}a1`,
  phaseId: `review-r${round}`,
  promptSha256: 'p',
  state: 'ended',
  requestedAt: 'now',
  receiptId: 'r',
  endedAt: 'now',
  opinion: opinion(role, round),
  failure: null,
  cessation: 'completion-observed',
  input: { required: [], missing: [] },
  ...extra,
});
const profile: ReviewRoundView['versions']['profile'] = {
  skillPack: { name: 'factory/skill-pack/v5', manifestSha256: 'f'.repeat(64) },
  builder: {},
  reviewer: { modelBudget: 'reviewer-v1' },
};
function round(number: number, reviewers: Partial<Record<'standards' | 'spec', Partial<ReviewerView>>> = {}, content = '7'): ReviewRoundView {
  const s = summary(number, content);
  return {
    round: number,
    attempt: 1,
    state: 'reviewing',
    kind: 'review',
    closing: false,
    exemption: null,
    declarations: null,
    handoff: { at: 'now', invocationId: 'b', status: 'captured', code: null, detail: null, summary: s },
    versions: { spec: s.spec, instructions: s.instructions, base: s.base, head: s.head, profile },
    identity: { before: observed(), after: null },
    reviewers: { standards: view('standards', number, reviewers.standards), spec: view('spec', number, reviewers.spec) },
    applicability: null,
    conclusion: null,
    reasons: [],
    concludedAt: null,
    delivery: null,
  };
}
const failed = (code: string, cessation: ReviewerView['cessation'] = 'completion-observed'): Partial<ReviewerView> => ({
  state: 'failed',
  opinion: null,
  failure: { code },
  cessation,
});

test('AC2/AC3: only a failure with known cessation, transient cause, unchanged proposal and a retry left in the round is re-obtained', () => {
  const failure = { ...view('spec', 1), ...failed('WORKER_INTERRUPTED') };
  assert.deepEqual(retryDecision({ reviewer: failure, before: observed(), now: observed() }), { kind: 'retry', attempt: 2, waitSeconds: 5 });
  assert.deepEqual(retryDecision({ reviewer: view('spec', 1), before: observed(), now: observed() }), { kind: 'none' }, 'a valid opinion is never re-obtained');
  assert.deepEqual(
    retryDecision({ reviewer: view('spec', 1, { opinion: opinion('spec', 1, { conclusion: 'incomplete' }) }), before: observed(), now: observed() }),
    { kind: 'none' },
    'an incomplete opinion is a real reviewer result, not a failure',
  );
  const code = (reviewer: ReviewerView, extra: { before?: ProposalIdentity | null; now?: ProposalIdentity | null } = {}) =>
    retryDecision({ reviewer, before: extra.before === undefined ? observed() : extra.before, now: extra.now === undefined ? observed() : extra.now });
  const notRetried = (decision: ReturnType<typeof code>) => (decision.kind === 'not-retried' ? decision.code : decision.kind);
  assert.equal(notRetried(code({ ...view('spec', 1), ...failed('REVIEWER_OUTCOME_UNCERTAIN', 'unconfirmed') })), 'REVIEWER_CESSATION_UNCONFIRMED');
  assert.equal(notRetried(code({ ...view('spec', 1), ...failed('REVIEWER_UNAVAILABLE', 'never-started') })), 'REVIEWER_FAILURE_NOT_TRANSIENT');
  assert.equal(notRetried(code({ ...view('spec', 1), ...failed('OPINION_NOT_CORRELATED') })), 'REVIEWER_FAILURE_NOT_TRANSIENT');
  // A Pi model the profile cannot use is configuration; repeating it in the round would fail the same way.
  for (const model of ['WORKER_MODEL_NOT_FOUND', 'WORKER_MODEL_OAUTH_UNSUPPORTED'])
    assert.equal(notRetried(code({ ...view('spec', 1), ...failed(model) })), 'REVIEWER_FAILURE_NOT_TRANSIENT', model);
  assert.equal(notRetried(code(failure, { now: observed('j') })), 'PROPOSAL_CHANGED', 'changed content: never on the old input');
  assert.equal(notRetried(code(failure, { now: observed('i', 'y') })), 'PROPOSAL_CHANGED', 'changed index');
  assert.equal(notRetried(code(failure, { now: { status: 'unavailable', code: 'X' } })), 'PROPOSAL_IDENTITY_UNKNOWN');
  assert.equal(notRetried(code(failure, { now: observed('i', 'x', false) })), 'PROPOSAL_IDENTITY_UNKNOWN');
  // Operator decision 2026-11-15: at most 2 retries per role per round (attempt 3 is the last). Ticket 57: that is the reviewers' own limit.
  assert.deepEqual(code({ ...failure, attempt: 2 }), { kind: 'retry', attempt: 3, waitSeconds: 15 }, 'the second retry waits 15 s');
  assert.deepEqual([maxReviewerRetries, reviewerRetriesPerRound], [2, 2], 'the release value (contracts) is the one Control enforces');
  assert.equal(notRetried(code({ ...failure, attempt: 3 })), 'REVIEWER_RETRY_LIMIT');
  // A recorded failure opinion (invalid verdict, cancellation) is a failure, never zero findings.
  assert.deepEqual(reviewerFailure(view('spec', 1, { opinion: opinion('spec', 1, { conclusion: 'cancelled', code: 'REVIEWER_INTERRUPTED' }) })), {
    code: 'REVIEWER_INTERRUPTED',
  });
  assert.equal(code(view('spec', 1, { opinion: opinion('spec', 1, { conclusion: 'failure', code: 'REVIEW_VERDICT_INVALID' }) })).kind, 'retry');
  assert.deepEqual([2, 3].map(reviewerRetryWait), [5, 15], 'the persisted 5/15 s waits of spec §4.4, by the retries of this role in this round');
});

test('ticket 57: a reviewer retry is bounded by the round, never by the Work recoveries; budget and provider closures are retried explicitly', () => {
  const failure = (code: string, attempt = 1, conclusion: ReviewOpinion['conclusion'] = 'cancelled') =>
    view('spec', 1, { attempt, opinion: opinion('spec', 1, { attempt, conclusion, code }) });
  const decide = (reviewer: ReviewerView) => retryDecision({ reviewer, before: observed(), now: observed() });
  // Pilot 2 (#126): the Spec reviewer closed by its own 48-request budget. Retried within the round, whatever the Work's recoveries.
  assert.deepEqual(decide(failure('REVIEWER_BUDGET_EXHAUSTED')), { kind: 'retry', attempt: 2, waitSeconds: 5 });
  assert.deepEqual(decide(failure('REVIEWER_BUDGET_EXHAUSTED', 2)), { kind: 'retry', attempt: 3, waitSeconds: 15 });
  assert.deepEqual(decide(failure('REVIEWER_BUDGET_EXHAUSTED', 3)), { kind: 'not-retried', code: 'REVIEWER_RETRY_LIMIT' });
  // A model request that failed without a Host abort: transient, the same bounded retry, never an implicit unbounded one.
  assert.deepEqual(decide(failure('WORKER_PROVIDER_UNAVAILABLE', 1, 'failure')), { kind: 'retry', attempt: 2, waitSeconds: 5 });
  assert.deepEqual(decide(failure('WORKER_PROVIDER_UNAVAILABLE', 3, 'failure')), { kind: 'not-retried', code: 'REVIEWER_RETRY_LIMIT' });
  assert.equal(retryDecision.length, 1, 'one input object, with no recoveries counter in it');
  // Ticket 59: an owner secret-sync ACK not delivered is retried like a lost channel; a refused sync (limit, replay...) is not.
  assert.deepEqual(decide(failure('WORKER_SECRET_SYNC_TIMEOUT', 1, 'failure')), { kind: 'retry', attempt: 2, waitSeconds: 5 });
  assert.deepEqual(decide(failure('WORKER_SECRET_SYNC_LIMIT', 1, 'failure')), { kind: 'not-retried', code: 'REVIEWER_FAILURE_NOT_TRANSIENT' });
});

test('a launch GitHub refused for a while (rate limit, transport) waits its window and retries outside the round limit; other launch refusals stay failures', () => {
  const unavailable = (launch: { code: string; waitSeconds?: number }, attempt = 1, attempts: ReviewerAttemptView[] = []): ReviewerView => ({
    ...view('spec', 1),
    ...failed('REVIEWER_UNAVAILABLE', 'never-started'),
    failure: { code: 'REVIEWER_UNAVAILABLE', launch },
    attempt,
    attempts,
  });
  const decide = (reviewer: ReviewerView) => retryDecision({ reviewer, before: observed(), now: observed() });
  assert.deepEqual(
    decide(unavailable({ code: 'GITHUB_RATE_LIMITED', waitSeconds: 420 })),
    { kind: 'retry', attempt: 2, waitSeconds: 420 },
    'the window GitHub gave',
  );
  assert.deepEqual(decide(unavailable({ code: 'GITHUB_TRANSPORT_UNAVAILABLE' })), { kind: 'retry', attempt: 2, waitSeconds: 5 }, 'no window: the retry wait');
  assert.deepEqual(
    decide(unavailable({ code: 'GITHUB_RATE_LIMITED', waitSeconds: 60 }, 3)),
    { kind: 'retry', attempt: 4, waitSeconds: 60 },
    'never the retry limit',
  );
  assert.deepEqual(reviewerFailure(unavailable({ code: 'GITHUB_RATE_LIMITED', waitSeconds: 60 })), {
    code: 'REVIEWER_UNAVAILABLE',
    launch: { code: 'GITHUB_RATE_LIMITED', waitSeconds: 60 },
  });
  // Earlier waits of the role do not count: after two rate-limited launches, a model failure still has its two retries (5 then 15 s).
  const waited = (attempt: number): ReviewerAttemptView => ({
    attempt,
    invocationId: `spec-a${attempt}`,
    promptSha256: 'p',
    state: 'failed',
    receiptId: null,
    requestedAt: 'now',
    endedAt: 'now',
    failure: { code: 'REVIEWER_UNAVAILABLE', launch: { code: 'GITHUB_RATE_LIMITED', waitSeconds: 60 } },
    cessation: 'never-started',
    opinion: null,
    charge: null,
  });
  const interrupted = (attempt: number, attempts: ReviewerAttemptView[]): ReviewerView => ({
    ...view('spec', 1),
    ...failed('WORKER_INTERRUPTED'),
    attempt,
    attempts,
  });
  assert.deepEqual(decide(interrupted(3, [waited(1), waited(2)])), { kind: 'retry', attempt: 4, waitSeconds: 5 });
  const model = { ...waited(3), failure: { code: 'WORKER_INTERRUPTED' }, cessation: 'completion-observed' as const };
  assert.deepEqual(decide(interrupted(4, [waited(1), waited(2), model])), { kind: 'retry', attempt: 5, waitSeconds: 15 });
  assert.deepEqual(decide(interrupted(5, [waited(1), waited(2), model, { ...model, attempt: 4 }])), { kind: 'not-retried', code: 'REVIEWER_RETRY_LIMIT' });
  // Any other launch refusal is configuration, not a wait.
  assert.equal(decide(unavailable({ code: 'WORKER_PROFILE_NOT_CONFIGURED' })).kind, 'not-retried');
});

test('a refused launch proves the reviewer never ran only for a worker refusal before any launch or a GitHub wait; the concrete error is kept', () => {
  for (const code of ['WORKER_LAUNCH_INVALID', 'STALE_TOOL_CONTEXT', 'WORKER_EXECUTION_NOT_ENABLED', 'WORKER_PROFILE_NOT_CONFIGURED'])
    assert.deepEqual(launchRefusal(code), { failure: 'REVIEWER_UNAVAILABLE', cessation: 'never-started', launch: { code } }, code);
  assert.deepEqual(launchRefusal('GITHUB_RATE_LIMITED', 420), {
    failure: 'REVIEWER_UNAVAILABLE',
    cessation: 'never-started',
    launch: { code: 'GITHUB_RATE_LIMITED', waitSeconds: 420 },
  });
  assert.deepEqual(launchRefusal('GITHUB_RATE_LIMITED'), {
    failure: 'REVIEWER_UNAVAILABLE',
    cessation: 'never-started',
    launch: { code: 'GITHUB_RATE_LIMITED' },
  });
  assert.deepEqual(
    launchRefusal('GITHUB_TRANSPORT_UNAVAILABLE', 30),
    { failure: 'REVIEWER_UNAVAILABLE', cessation: 'never-started', launch: { code: 'GITHUB_TRANSPORT_UNAVAILABLE' } },
    'only the rate limit carries a window',
  );
  assert.deepEqual(launchRefusal('SPAWN_FAILED'), { failure: 'REVIEWER_LAUNCH_UNCERTAIN', cessation: 'unconfirmed', launch: { code: 'SPAWN_FAILED' } });
  assert.deepEqual(launchRefusal(null), { failure: 'REVIEWER_LAUNCH_UNCERTAIN', cessation: 'unconfirmed' }, 'no named error: no launch');
});

test('a failure reads with its launch error; a launch GitHub refused waits without counting, also after a counted retry', () => {
  assert.equal(failureLabel({ code: 'WORKER_INTERRUPTED' }), 'WORKER_INTERRUPTED');
  assert.equal(failureLabel({ code: 'REVIEWER_UNAVAILABLE', launch: { code: 'GITHUB_RATE_LIMITED' } }), 'REVIEWER_UNAVAILABLE:GITHUB_RATE_LIMITED');
  assert.equal(countedRetries(view('spec', 1)), 1, 'a concluded attempt has no failure to discount');
  const model: ReviewerAttemptView = {
    attempt: 1,
    invocationId: 'spec-a1',
    promptSha256: 'p',
    state: 'failed',
    receiptId: null,
    requestedAt: 'now',
    endedAt: 'now',
    failure: { code: 'WORKER_INTERRUPTED' },
    cessation: 'completion-observed',
    opinion: null,
    charge: null,
  };
  const refused: ReviewerView = {
    ...view('spec', 1),
    ...failed('REVIEWER_UNAVAILABLE', 'never-started'),
    failure: { code: 'REVIEWER_UNAVAILABLE', launch: { code: 'GITHUB_TRANSPORT_UNAVAILABLE' } },
    attempt: 2,
    attempts: [model],
  };
  assert.equal(countedRetries(refused), 1);
  assert.deepEqual(retryDecision({ reviewer: refused, before: observed(), now: observed() }), { kind: 'retry', attempt: 3, waitSeconds: 15 });
});

test('AC1/AC2: a discovered record is incorporated only as the complete opinion of exactly that request', () => {
  const expected = { role: 'spec' as const, round: 1, attempt: 1, invocationId: 'spec-e1-r1a1', handoffIndexSha256: '1'.repeat(64) };
  assert.equal(incorporable(opinion('spec', 1), expected), true);
  assert.equal(incorporable(opinion('spec', 1, { attempt: 2 }), expected), false, 'another attempt');
  assert.equal(incorporable(opinion('standards', 1), { ...expected, invocationId: 'standards-e1-r1a1' }), false, 'another role');
  assert.equal(
    incorporable(opinion('spec', 1, { input: { handoffIndexSha256: '9'.repeat(64), required: [], missing: [] } }), expected),
    false,
    'another input',
  );
  assert.equal(incorporable(opinion('spec', 1, { invocationId: 'spec-e2-r1a1' }), expected), false, 'another Execution');
});

test('AC3/AC4: a recovery Execution carries ONLY valid opinions of the interrupted round on the SAME proposal and context; discovered ones too', () => {
  const previous = (rounds: ReviewRoundView[], cessation: 'confirmed' | 'unconfirmed' = 'confirmed') => ({
    executionId: 'e1',
    review: { rounds },
    end: { at: 'now', outcome: 'failure' as const, code: 'CONTROLLER_CRASH', cessation },
    request: {} as ExecutionView['request'],
  });
  // Interrupted: Standards ended with a valid opinion; Spec's outcome was never recorded (its notification was lost with the controller).
  const interrupted = round(4, { spec: { state: 'started', opinion: null, cessation: null, endedAt: null } });
  assert.equal(carrySource(previous([interrupted], 'unconfirmed')), null, 'never before the cessation of the interrupted Execution is confirmed');
  const source = carrySource(previous([round(3), interrupted]))!;
  assert.equal(source.round.round, 4, 'the last review round');
  assert.deepEqual(undiscovered(source.round), ['spec']);
  const same = { source, summary: summary(5), identity: observed(), profile };
  const plan = carryPlan({ ...same, discovered: { spec: opinion('spec', 4) } });
  assert.deepEqual(Object.keys(plan).sort(), ['spec', 'standards']);
  assert.deepEqual(plan.standards!.from, {
    executionId: 'e1',
    round: 4,
    attempt: 1,
    invocationId: 'standards-e1-r4a1',
    indexSha256: '4'.repeat(64),
    contentSha256: '7'.repeat(64),
    discovered: false,
  });
  assert.equal(plan.spec!.from.discovered, true);
  assert.deepEqual(Object.keys(carryPlan(same)), ['standards'], 'nothing discovered: Spec is reviewed again, Standards kept');
  assert.deepEqual(
    Object.keys(carryPlan({ ...same, discovered: { spec: opinion('spec', 4, { conclusion: 'failure', code: 'REVIEW_VERDICT_INVALID' }) } })),
    ['standards'],
    'a discovered failure is not carried as a result',
  );
  assert.deepEqual(
    Object.keys(carryPlan({ ...same, discovered: { spec: opinion('spec', 4, { attempt: 2 }) } })),
    ['standards'],
    'never an uncorrelated record',
  );
  // Relevant change: no equivalence is computed, BOTH reviewers give new opinions.
  assert.deepEqual(carryPlan({ ...same, summary: summary(5, '8') }), {}, 'content changed');
  assert.deepEqual(
    carryPlan({ ...same, summary: summary(5, '7', { spec: { version: 'v2', sources: 's', sha256: '3'.repeat(64) } }) }),
    {},
    'request version changed',
  );
  assert.deepEqual(carryPlan({ ...same, summary: summary(5, '7', { base: 'e'.repeat(40) }) }), {}, 'context (base) changed');
  assert.deepEqual(carryPlan({ ...same, identity: observed('i', 'x', false) }), {}, 'inconsistent host identity');
  assert.deepEqual(
    carryPlan({ ...same, profile: { ...profile, reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 1024 } } }),
    {},
    'reviewer profile changed',
  );
  assert.deepEqual(carryPlan({ ...same, source: null }), {});
  const failedSource = carrySource(previous([round(4, { spec: failed('WORKER_INTERRUPTED') })]))!;
  assert.deepEqual(Object.keys(carryPlan({ ...same, source: failedSource })), ['standards'], 'only the failed one is re-obtained');
});

test('AC3/AC6: a carried opinion correlates through its provenance; verification accepts it only over the very content it reviewed', () => {
  const carried = (content = '7') => {
    const value = round(5, {}, content);
    value.reviewers.spec = {
      ...view('spec', 4),
      invocationId: 'spec-e1-r4a1',
      source: 'carried',
      cessation: 'never-started',
      carried: {
        executionId: 'e1',
        round: 4,
        attempt: 1,
        invocationId: 'spec-e1-r4a1',
        indexSha256: '4'.repeat(64),
        contentSha256: '7'.repeat(64),
        discovered: true,
      },
    };
    return {
      ...value,
      state: 'delivered' as const,
      closing: true,
      conclusion: 'clean' as const,
      applicability: 'current' as const,
      declarations: {
        treatments: [],
        gates: [
          {
            id: 'g',
            source: 's',
            command: 'c',
            cwd: '/w',
            requiredCheck: null,
            declared: 'run' as const,
            outcome: 'passed' as const,
            code: null,
            exitCode: 0,
            output: null,
            sequence: 1,
            current: true,
            reason: null,
            authorization: null,
          },
        ],
      },
    };
  };
  assert.equal(opinionCorrelated(carried(), 'spec'), true);
  assert.equal(opinionCorrelated(carried('8'), 'spec'), false, 'carried onto other content');
  const forged = carried();
  forged.reviewers.spec = { ...forged.reviewers.spec, source: 'notification' };
  assert.equal(opinionCorrelated(forged, 'spec'), false, 'without provenance an old-round opinion never correlates');
  const verify = (value: ReviewRoundView) => verifyExecution({ at: 'now', workId: 'w', rounds: [value], question: () => null, source: () => false });
  assert.deepEqual(verify(carried()).reasons, []);
  assert.ok(verify(carried('8')).reasons.includes('SPEC_OPINION_NOT_CORRELATED'));
  assert.deepEqual(notRetriedReasons(round(1, { spec: { notRetried: { code: 'PROPOSAL_CHANGED', at: 'now' } } })), ['SPEC_NOT_RETRIED:PROPOSAL_CHANGED']);
});

test('AC6: the substitute session gets the preserved review state as context only (delivery is not consumption), bounded', () => {
  const delivered = {
    ...round(4, {
      spec: failed('WORKER_INTERRUPTED'),
      standards: {
        opinion: opinion('standards', 4, {
          conclusion: 'findings',
          findings: [{ id: 'H1', basis: 'heuristic', reference: 'r', location: { path: '/workspace/checkout/a.md' }, summary: 'x'.repeat(2000) }],
        }),
      },
    }),
    state: 'delivered' as const,
    conclusion: 'incomplete' as const,
    delivery: { requestedAt: 'now', outcome: 'delivered' as const, code: null, promptSha256: 'p' },
  };
  const text = preservedReviewContext([delivered])!;
  assert.match(text, /round 4 \(delivered; conclusion incomplete; delivery to the previous Builder session: delivered, not proof that it was consumed\)/);
  assert.match(text, /"role":"standards","conclusion":"findings"/);
  assert.match(text, /"role":"spec","conclusion":"failure","code":"WORKER_INTERRUPTED"/);
  assert.match(text, /treat the findings of the results it then delivers to you \(their round\), never these/);
  const unknown = preservedReviewContext([round(4, { spec: { state: 'started', opinion: null, cessation: null } })])!;
  assert.match(unknown, /"role":"spec","conclusion":"unknown","code":"OUTCOME_NOT_RECORDED"/, 'an unrecorded outcome is unknown, never clean');
  assert.ok(Buffer.byteLength(preservedReviewContext([delivered], 900)!) <= 900 + 64);
  assert.equal(preservedReviewContext([]), null);
});

test('an opinion recorded when the changed files were required inputs is carried with the list it was recorded with', () => {
  const former = ['/artifacts/review/r4/index.json', '/artifacts/review/r4/committed.patch', '/workspace/checkout/a.ts'];
  const recorded = opinion('standards', 4, { input: { handoffIndexSha256: '4'.repeat(64), required: former, missing: [] } });
  const source = carrySource({
    executionId: 'e1',
    review: { rounds: [round(4, { standards: { opinion: recorded, input: { required: former, missing: [] } } })] },
    end: { at: 'now', outcome: 'failure', code: 'CONTROLLER_CRASH', cessation: 'confirmed' },
    request: {} as ExecutionView['request'],
  });
  const plan = carryPlan({ source, summary: summary(5), identity: observed(), profile });
  assert.deepEqual(plan.standards?.opinion.input.required, former);
});

test('review LOW: an INCOMPLETE opinion is never carried as valid; the role is reviewed again', () => {
  const source = carrySource({
    executionId: 'e1',
    review: { rounds: [round(4, { standards: { opinion: opinion('standards', 4, { conclusion: 'incomplete' }) } })] },
    end: { at: 'now', outcome: 'failure', code: 'CONTROLLER_CRASH', cessation: 'confirmed' },
    request: {} as ExecutionView['request'],
  });
  assert.deepEqual(Object.keys(carryPlan({ source, summary: summary(5), identity: observed(), profile })), ['spec']);
  assert.deepEqual(Object.keys(carryPlan({ source, summary: summary(5), identity: observed(), profile, discovered: {} })), ['spec']);
});

test('review HIGH 2: the carry compares a normalized pack identity, with the PRODUCTION shapes (seed object from prepare, key order, prefix)', () => {
  // Production: request.skillPack is the prepared seed {name: 'factory/skill-pack/<id>', manifestSha256}; the policy carries the bare id string.
  const request = {
    skillPack: { manifestSha256: 'f'.repeat(64), name: 'factory/skill-pack/factory-skills-v5' },
    policies: { skillPack: 'factory-skills-v5' as const },
  };
  const recorded = reviewProfile(request as ExecutionView['request'], { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5242880 });
  const reparsed = JSON.parse(
    JSON.stringify({
      reviewer: { imageSourceMaxBytes: 5242880, modelBudget: 'reviewer-v1' },
      builder: {},
      skillPack: { manifestSha256: 'f'.repeat(64), name: 'factory/skill-pack/factory-skills-v5' },
    }),
  );
  assert.equal(sameReviewProfile(recorded, reparsed), true, 'key order never matters');
  assert.equal(
    sameReviewProfile(recorded, reviewProfile(request as ExecutionView['request'], { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 5242880 })),
    true,
  );
  assert.deepEqual(packIdentity('factory-skills-v5'), { name: 'factory-skills-v5', manifestSha256: null });
  assert.deepEqual(packIdentity(request.skillPack), { name: 'factory-skills-v5', manifestSha256: 'f'.repeat(64) });
  assert.equal(sameReviewProfile(recorded, { ...recorded, skillPack: 'factory-skills-v5' }), false, 'a bare id cannot demonstrate the same manifest');
  assert.equal(
    sameReviewProfile(recorded, { ...recorded, skillPack: { name: 'factory/skill-pack/factory-skills-v5', manifestSha256: 'e'.repeat(64) } }),
    false,
  );
  assert.equal(sameReviewProfile(recorded, { ...recorded, reviewer: { modelBudget: 'reviewer-v1' } }), false);
  // End to end through carryPlan with the recorded production profile.
  const interrupted = { ...round(4), versions: { ...round(4).versions, profile: recorded } };
  const source = carrySource({
    executionId: 'e1',
    review: { rounds: [interrupted] },
    end: { at: 'now', outcome: 'failure', code: 'CONTROLLER_CRASH', cessation: 'confirmed' },
    request: {} as ExecutionView['request'],
  });
  assert.deepEqual(Object.keys(carryPlan({ source, summary: summary(5), identity: observed(), profile: reparsed })).sort(), ['spec', 'standards']);
  assert.deepEqual(
    [identityChange(observed(), observed()), identityChange(observed(), observed('j')), identityChange(null, observed())],
    [null, 'PROPOSAL_CHANGED', 'PROPOSAL_IDENTITY_UNKNOWN'],
  );
});

test('ticket 26 composition: a reviewer recorded interrupted with the boot (failed/boot-ceased, no opinion) is an unrecorded outcome — looked up in Records, carried if found', () => {
  const settled = round(4, { standards: { state: 'failed', opinion: null, failure: { code: 'EXECUTION_INTERRUPTED' }, cessation: 'boot-ceased' } });
  assert.deepEqual(undiscovered(settled), ['standards']);
  const source = carrySource({
    executionId: 'e1',
    review: { rounds: [settled] },
    end: { at: 'now', outcome: 'failure', code: 'CONTROLLER_CRASH', cessation: 'confirmed' },
    request: {} as ExecutionView['request'],
  });
  const plan = carryPlan({ source, summary: summary(5), identity: observed(), profile, discovered: { standards: opinion('standards', 4) } });
  assert.deepEqual([Object.keys(plan).sort(), plan.standards?.from.discovered], [['spec', 'standards'], true]);
  assert.deepEqual(
    undiscovered(round(4, { spec: { state: 'failed', opinion: null, failure: { code: 'WORKER_INTERRUPTED' }, cessation: 'completion-observed' } })),
    [],
    'a recorded failure is an outcome, not a lost notification',
  );
});

test('operator decision 2026-11-15: opinions are carried ONLY after an operational recovery; after an administrative stop both review again', () => {
  assert.equal(carryBasis({ previousExecutionId: 'e1', reason: 'OPERATIONAL_RECOVERY', code: 'CONTROLLER_CRASH' }), 'e1');
  assert.equal(carryBasis({ previousExecutionId: 'e1', reason: 'ADMINISTRATIVE_STOP', code: 'ADMINISTRATIVE_STOP' }), null);
  assert.equal(carryBasis(null), null);
  assert.equal(carryBasis(undefined), null);
});

test('opinions are carried across the Executions that only waited for the provider, and from no further: any other end stops the walk', () => {
  type Walk = Parameters<typeof carryOrigin>[0][number];
  const ran = [round(1)] as ReviewRoundView[];
  const ended = (id: string, from: string | null, end: Partial<NonNullable<ExecutionView['end']>>, rounds: ReviewRoundView[] = []) =>
    ({
      executionId: id,
      end: { outcome: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT', cessation: 'confirmed', ...end },
      review: { rounds },
      interruption: from ? { previousExecutionId: from, reason: 'OPERATIONAL_RECOVERY', code: 'WORKER_HARNESS_RATE_LIMIT' } : null,
    }) as unknown as Walk;
  const reviewed = ended('e1', null, { code: 'WORKER_HARNESS_QUOTA_LIMIT' }, ran);
  const waited = ended('e2', 'e1', {});
  const waitedAgain = ended('e3', 'e2', { code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' });
  const id = (execution: { executionId: string } | null) => execution?.executionId ?? null;
  assert.equal(id(carryOrigin([reviewed, waited, waitedAgain], 'e1')), 'e1', 'the Execution it recovers, when it reviewed');
  assert.equal(id(carryOrigin([reviewed, waited, waitedAgain], 'e2')), 'e1', 'through one wait of the provider');
  assert.equal(id(carryOrigin([reviewed, waited, waitedAgain], 'e3')), 'e1', 'through waits of the provider in a row');
  assert.equal(
    id(carryOrigin([reviewed, ended('e2', 'e1', { code: 'WORKER_EXECUTION_UNCERTAIN' })], 'e2')),
    'e2',
    'a failure of any other kind ends the walk where it is',
  );
  assert.equal(
    id(carryOrigin([reviewed, ended('e2', 'e1', { cessation: 'unconfirmed' })], 'e2')),
    'e2',
    'a wait whose cessation was never confirmed ends the walk (carrySource then refuses it)',
  );
  assert.equal(
    id(carryOrigin([reviewed, { ...waited, interruption: { previousExecutionId: 'e1', reason: 'ADMINISTRATIVE_STOP', code: 'ADMINISTRATIVE_STOP' } }], 'e2')),
    null,
    'never through an administrative stop',
  );
  assert.equal(id(carryOrigin([waited], 'e2')), null, 'the Execution it was a recovery of is not there');
  assert.equal(id(carryOrigin([reviewed], null)), null);
  const loop = [ended('e1', 'e2', {}), ended('e2', 'e1', {})];
  assert.equal(id(carryOrigin(loop, 'e1')), null, 'a record that loops ends the walk');
});

test('the preserved review state reads the last review round, fences its body beyond any backtick run and degrades to the bound', () => {
  const finding = (id: string, summary: string) => ({
    id,
    basis: 'heuristic' as const,
    reference: 'r',
    location: { path: '/workspace/checkout/a.md' },
    summary,
  });
  const reviewed = round(4, {
    standards: { opinion: opinion('standards', 4, { conclusion: 'findings', findings: [finding('H1', `\`\`\`\`${'x'.repeat(400)}`)] }) },
  });
  const exemption = { ...round(5), kind: 'exemption' as const };
  const full = preservedReviewContext([round(3), reviewed, exemption])!;
  assert.match(
    full,
    /^PRESERVED REVIEW STATE of the previous Execution — round 4 \(reviewing; conclusion not concluded; delivery to the previous Builder session: not-requested\)\. /,
  );
  assert.match(full, new RegExp(`Content ${'7'.repeat(64)} at HEAD ${'b'.repeat(40)}\\.`));
  assert.match(full, /keeps the valid opinions if the proposal is unchanged/);
  assert.match(
    full,
    /\n`{5}\n\[\{"role":"standards","conclusion":"findings","findings":\[\{"id":"H1","basis":"heuristic","location":\{"path":"\/workspace\/checkout\/a.md"\},"summary":"`{4}x{296}"\}\]\},\{"role":"spec","conclusion":"clean","findings":\[\]\}\]\n`{5}$/,
  );
  assert.match(preservedReviewContext([reviewed], 12000, { carry: false })!, /the Factory obtains new opinions of both reviewers; treat the findings/);
  const head = full.slice(0, full.indexOf('\n') + 1);
  const ids = preservedReviewContext([reviewed], Buffer.byteLength(head) + 200)!;
  assert.ok(ids.endsWith('```\n[{"role":"standards","conclusion":"findings","findings":["H1"]},{"role":"spec","conclusion":"clean","findings":[]}]\n```'));
  const bare = preservedReviewContext([reviewed], Buffer.byteLength(head) + 100)!;
  assert.ok(bare.endsWith('```\n[{"role":"standards","conclusion":"findings"},{"role":"spec","conclusion":"clean"}]\n```'));
  assert.equal(preservedReviewContext([exemption]), null, 'an exemption is never a review round to preserve');
});

test('two review profiles match only when both have no pack, or the same pack name and manifest, and the same reviewer policy', () => {
  const none = { skillPack: null, reviewer: {} };
  assert.equal(sameReviewProfile(none, { skillPack: undefined, reviewer: { modelBudget: undefined } }), true);
  assert.equal(sameReviewProfile(none, profile), false);
  assert.equal(sameReviewProfile(profile, none), false);
  assert.equal(sameReviewProfile(profile, { ...profile, skillPack: { name: 'factory/skill-pack/v6', manifestSha256: 'f'.repeat(64) } }), false);
  assert.equal(sameReviewProfile(profile, { ...profile, reviewer: { modelBudget: 'reviewer-v1', imageSourceMaxBytes: 1 } }), false);
  assert.equal(sameReviewProfile(profile, { ...profile, reviewer: { modelBudget: 'reviewer-v2' } }), false);
  assert.equal(
    sameReviewProfile({ skillPack: 'v5', reviewer: {} }, { skillPack: 'v5', reviewer: {} }),
    false,
    'no manifest on either side is never shown equal',
  );
});

test('a review round interrupted with its boot: every reviewer still running is recorded failed/boot-ceased, never concluded; a complete opinion stays; a concluded round is untouched', () => {
  const interrupted = round(1, {
    standards: { state: 'started', opinion: null, endedAt: null, cessation: null },
    spec: { state: 'requested', opinion: null, receiptId: null, endedAt: null, cessation: null },
  });
  const unconfirmed = round(2, { standards: { cessation: 'unconfirmed' }, spec: {} });
  unconfirmed.reasons = ['EXECUTION_INTERRUPTED'];
  const concludedRound = { ...round(3, { spec: { state: 'started', opinion: null, cessation: null } }), state: 'concluded' as const };
  settleInterruptedReviews([interrupted, unconfirmed, concludedRound], 'then');
  for (const reviewer of [interrupted.reviewers.standards, interrupted.reviewers.spec])
    assert.deepEqual(
      [reviewer.state, reviewer.endedAt, reviewer.failure, reviewer.cessation, reviewer.opinion],
      ['failed', 'then', { code: 'EXECUTION_INTERRUPTED' }, 'boot-ceased', null],
    );
  assert.deepEqual([interrupted.reasons, interrupted.conclusion], [['EXECUTION_INTERRUPTED'], null]);
  assert.deepEqual(
    [
      unconfirmed.reviewers.standards.state,
      unconfirmed.reviewers.standards.endedAt,
      unconfirmed.reviewers.standards.failure,
      unconfirmed.reviewers.standards.cessation,
    ],
    ['ended', 'now', { code: 'EXECUTION_INTERRUPTED' }, 'boot-ceased'],
    'an ended reviewer whose cessation was unconfirmed keeps its end and opinion, and is also marked interrupted; the shared boot ceased',
  );
  assert.equal(unconfirmed.reviewers.standards.opinion?.conclusion, 'clean');
  assert.equal(unconfirmed.reviewers.spec.cessation, 'completion-observed', 'a complete opinion already recorded is kept as is');
  assert.deepEqual(unconfirmed.reasons, ['EXECUTION_INTERRUPTED'], 'the reason is recorded once');
  assert.deepEqual([concludedRound.reviewers.spec.state, concludedRound.reasons], ['started', []]);
});

test('an opinion downgraded only because a required input was not read to the end gets ONE retry in a new session; any other incomplete gets none', () => {
  const unread = (extra: Partial<ReviewerView> = {}, downgraded = ['REQUIRED_INPUT_NOT_FULLY_READ']) =>
    view('spec', 2, {
      opinion: opinion('spec', 2, {
        conclusion: 'incomplete',
        hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: ['/artifacts/review/r2/committed.patch'], downgraded },
      }),
      ...extra,
    });
  const decide = (reviewer: ReviewerView, now = observed()) => retryDecision({ reviewer, before: observed(), now });
  assert.deepEqual(decide(unread()), { kind: 'retry', attempt: 2, waitSeconds: 5, fresh: true });
  assert.deepEqual(retryCause(unread()), { code: 'REQUIRED_INPUT_NOT_FULLY_READ' });
  // Only once per round: an earlier attempt that already ended incomplete means the new session did not overcome it either.
  const earlier = { attempt: 1, opinion: { reference: { workId: 'w', id: 'i' }, conclusion: 'incomplete' as const, code: null } } as ReviewerAttemptView;
  assert.deepEqual(decide(unread({ attempt: 2, attempts: [earlier] })), { kind: 'none' });
  assert.equal(retryCause(unread({ attempt: 2, attempts: [earlier] })), null);
  // A transient failure before it does not use up the one retry; the round's own limit still bounds it.
  const transient = { ...earlier, opinion: null, failure: { code: 'WORKER_INTERRUPTED' } };
  assert.deepEqual(decide(unread({ attempt: 2, attempts: [transient] })), { kind: 'retry', attempt: 3, waitSeconds: 15, fresh: true });
  assert.deepEqual(decide(unread({ attempt: 3 })), { kind: 'none' }, 'past the round limit it stays incomplete, never REVIEWER_RETRY_LIMIT');
  assert.deepEqual(decide(unread(), observed('j')), { kind: 'none' }, 'a changed proposal is never retried on the old input');
  assert.deepEqual(decide(unread({ cessation: 'unconfirmed' })), { kind: 'none' });
  // Another reason, alone or together with the unread input, is not a counting problem: no automatic retry.
  assert.deepEqual(decide(unread({}, ['REVIEWER_DECLARED_LIMITATION', 'REQUIRED_INPUT_NOT_FULLY_READ'])), { kind: 'none' });
  assert.deepEqual(decide(unread({}, ['CONTEXT_INSUFFICIENT'])), { kind: 'none' });
  assert.deepEqual(decide(unread({}, [])), { kind: 'none' }, 'an incomplete the reviewer concluded itself');
  assert.deepEqual(decide(unread({}, ['REQUIRED_INPUT_NOT_FULLY_READ', 'CONTEXT_INSUFFICIENT'])), { kind: 'none' });
  assert.equal(retryCause(unread({ state: 'started' })), null, 'an attempt still running is not obtained again');
  assert.equal(retryCause(view('spec', 2, { state: 'started', opinion: null })), null);
  const clean = opinion('spec', 2, { hostChecks: { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: ['REQUIRED_INPUT_NOT_FULLY_READ'] } });
  assert.equal(retryCause(view('spec', 2, { opinion: clean })), null, 'only an incomplete opinion is read again');
  assert.deepEqual(retryCause({ ...view('spec', 1), ...failed('WORKER_INTERRUPTED') }), { code: 'WORKER_INTERRUPTED' });
});

test('a failure without a recorded code is OPINION_MISSING, and a failed attempt is a failure even with a concluded opinion', () => {
  assert.deepEqual(reviewerFailure({ state: 'ended', opinion: null, failure: null }), { code: 'OPINION_MISSING' });
  assert.deepEqual(reviewerFailure({ state: 'failed', opinion: opinion('spec', 1), failure: { code: 'WORKER_INTERRUPTED' } }), { code: 'WORKER_INTERRUPTED' });
});

test('a refused attempt carries the verdict fields it had over their limit, and only those, to the next attempt', () => {
  const overLimit = [{ path: 'findings[0].evidence', limit: 600, size: 900, unit: 'characters' as const }];
  const invalid = (extra: Partial<ReviewOpinion>) => opinion('spec', 1, { conclusion: 'failure', code: 'REVIEW_VERDICT_INVALID', ...extra });
  assert.deepEqual(refusedFailure({ state: 'ended', opinion: invalid({ overLimit }), failure: null }), { code: 'REVIEW_VERDICT_INVALID', overLimit });
  assert.deepEqual(refusedFailure({ state: 'ended', opinion: invalid({}), failure: null }), { code: 'REVIEW_VERDICT_INVALID' });
  assert.deepEqual(refusedFailure({ state: 'ended', opinion: null, failure: null }), { code: 'OPINION_MISSING' });
  assert.equal(refusedFailure({ state: 'started', opinion: invalid({ overLimit }), failure: null }), null, 'a running attempt has not failed');
});

test('every transient failure of a reviewer is retried once more in the round', () => {
  for (const code of [
    'WORKER_PROVIDER_UNAVAILABLE',
    'WORKER_INTERRUPTED',
    'WORKER_CHANNEL_CLOSED',
    'WORKER_EXECUTION_UNCERTAIN',
    'WORKER_START_UNCERTAIN',
    'TOOL_CHANNEL_CLOSED',
    'REVIEWER_INTERRUPTED',
    'OPINION_MISSING',
    'REVIEW_VERDICT_INVALID',
    'REVIEW_VERDICT_ROLE_MISMATCH',
    'REVIEW_VERDICT_BASIS_INVALID',
    'REVIEW_VERDICT_TOO_LARGE',
    'REVIEWER_BUDGET_EXHAUSTED',
    'WORKER_SECRET_SYNC_TIMEOUT',
    'WORKER_SECRET_SYNC_SEND',
  ])
    assert.deepEqual(
      retryDecision({ reviewer: { ...view('spec', 1), ...failed(code) }, before: observed(), now: observed() }),
      { kind: 'retry', attempt: 2, waitSeconds: 5 },
      code,
    );
});

test('a proposal identity that was not re-observed is unknown', () => {
  assert.equal(identityChange(observed(), null), 'PROPOSAL_IDENTITY_UNKNOWN');
});

test('a discovered record of another round is not incorporated', () => {
  const expected = { role: 'spec' as const, round: 1, attempt: 1, invocationId: 'spec-e1-r1a1', handoffIndexSha256: '1'.repeat(64) };
  assert.equal(
    incorporable(opinion('spec', 2, { invocationId: 'spec-e1-r1a1', input: { handoffIndexSha256: '1'.repeat(64), required: [], missing: [] } }), expected),
    false,
  );
});

test('the carry source is the last review round of a confirmed end, captured with its summary; anything else carries nothing', () => {
  const previous = (rounds: ReviewRoundView[] | null, end: 'confirmed' | null = 'confirmed') =>
    ({
      executionId: 'e1',
      ...(rounds ? { review: { rounds } } : {}),
      end: end ? { at: 'now', outcome: 'failure' as const, code: 'CONTROLLER_CRASH', cessation: end } : null,
      request: {} as ExecutionView['request'],
    }) as Parameters<typeof carrySource>[0];
  assert.equal(carrySource(previous([round(4)], null)), null);
  assert.equal(carrySource(previous(null)), null);
  assert.equal(carrySource(previous([])), null);
  assert.equal(carrySource(previous([round(3), { ...round(4), kind: 'exemption' }]))!.round.round, 3);
  const { kind: _kind, ...untyped } = round(4);
  assert.equal(carrySource(previous([untyped as ReviewRoundView]))!.round.round, 4, 'a round recorded before kinds existed is a review round');
  const handoff = (status: 'captured' | 'failure', withSummary: boolean): ReviewRoundView => {
    const value = round(4);
    return { ...value, handoff: { ...value.handoff, status, summary: withSummary ? value.handoff.summary : null } };
  };
  assert.equal(carrySource(previous([handoff('failure', true)])), null);
  assert.equal(carrySource(previous([handoff('captured', false)])), null);
});

test('a pack name loses only a leading factory/skill-pack/ prefix', () => {
  assert.deepEqual(packIdentity('mirror/factory/skill-pack/v5'), { name: 'mirror/factory/skill-pack/v5', manifestSha256: null });
});

test('a profile with a pack never matches one without, whatever the reviewer policy', () => {
  const bare = { skillPack: null, reviewer: { modelBudget: 'reviewer-v1' } };
  assert.equal(sameReviewProfile(profile, bare), false);
  assert.equal(sameReviewProfile(bare, profile), false);
});

test('only an ended reviewer with a complete opinion is carried as recorded; a findings opinion is complete; a recorded outcome is never replaced by a discovered one', () => {
  const source = (reviewers: Parameters<typeof round>[1]) => ({ executionId: 'e1', round: round(4, reviewers) });
  const plan = (reviewers: Parameters<typeof round>[1], discovered?: Parameters<typeof carryPlan>[0]['discovered']) =>
    Object.keys(carryPlan({ source: source(reviewers), summary: summary(5), identity: observed(), profile, ...(discovered ? { discovered } : {}) })).sort();
  assert.deepEqual(plan({ standards: { opinion: opinion('standards', 4, { conclusion: 'findings' }) } }), ['spec', 'standards']);
  assert.deepEqual(plan({ standards: { state: 'failed' } }), ['spec']);
  assert.deepEqual(plan({ spec: failed('WORKER_INTERRUPTED') }, { spec: opinion('spec', 4) }), ['standards']);
  const withoutSummary = round(4);
  withoutSummary.handoff = { ...withoutSummary.handoff, summary: null };
  assert.deepEqual(carryPlan({ source: { executionId: 'e1', round: withoutSummary }, summary: summary(5), identity: observed(), profile }), {});
});

test('an outcome is unrecorded only while requested or started, with its cessation unconfirmed, or when it was interrupted with its boot', () => {
  const lost = (reviewer: Partial<ReviewerView>) => undiscovered(round(4, { spec: { opinion: null, ...reviewer } }));
  assert.deepEqual(undiscovered(null), []);
  assert.deepEqual(lost({ state: 'requested', cessation: null }), ['spec']);
  assert.deepEqual(lost({ state: 'ended', cessation: 'unconfirmed' }), ['spec']);
  assert.deepEqual(lost({ state: 'failed', cessation: 'boot-ceased', failure: { code: 'EXECUTION_INTERRUPTED' } }), ['spec']);
  assert.deepEqual(lost({ state: 'ended', cessation: 'boot-ceased', failure: { code: 'EXECUTION_INTERRUPTED' } }), []);
  assert.deepEqual(lost({ state: 'failed', cessation: 'completion-observed', failure: { code: 'EXECUTION_INTERRUPTED' } }), []);
  assert.deepEqual(lost({ state: 'failed', cessation: 'boot-ceased', failure: null }), []);
  assert.deepEqual(lost({ state: 'failed', cessation: 'boot-ceased', failure: { code: 'WORKER_INTERRUPTED' } }), []);
  // A failure opinion is a recorded outcome, whatever the cessation says.
  assert.deepEqual(
    lost({ state: 'ended', cessation: 'unconfirmed', opinion: opinion('spec', 4, { conclusion: 'failure', code: 'REVIEW_VERDICT_INVALID' }) }),
    [],
  );
});

test('the preserved review state is exactly this text, with an unknown content when the round has no summary', () => {
  const { kind: _kind, ...untyped } = round(4, { spec: failed('WORKER_INTERRUPTED') });
  const text = preservedReviewContext([untyped as ReviewRoundView])!;
  assert.equal(
    text,
    'PRESERVED REVIEW STATE of the previous Execution — round 4 (reviewing; conclusion not concluded; delivery to the previous Builder session: not-requested). Content ' +
      `${'7'.repeat(64)} at HEAD ${'b'.repeat(40)}. This is context only: inspect the current state; when you hand off, the Factory re-obtains only what is missing and keeps ` +
      'the valid opinions if the proposal is unchanged; treat the findings of the results it then delivers to you (their round), never these.\n' +
      '```\n[{"role":"standards","conclusion":"clean","findings":[]},{"role":"spec","conclusion":"failure","code":"WORKER_INTERRUPTED","findings":[]}]\n```',
  );
  const bare = round(4);
  bare.handoff = { ...bare.handoff, summary: null };
  assert.match(preservedReviewContext([bare])!, /\. Content unknown at HEAD unknown\. /);
  const noContent = round(4);
  noContent.handoff = { ...noContent.handoff, summary: { ...noContent.handoff.summary!, content: undefined } as never };
  assert.match(preservedReviewContext([noContent])!, new RegExp(`\\. Content unknown at HEAD ${'b'.repeat(40)}\\. `));
});

test('a preserved review state that fits the bound exactly keeps its form', () => {
  const reviewed = round(4, {
    standards: {
      opinion: opinion('standards', 4, {
        conclusion: 'findings',
        findings: [{ id: 'H1', basis: 'heuristic', reference: 'r', location: { path: 'a' }, summary: 's' }],
      }),
    },
  });
  const size = (text: string) => {
    const [head, , body] = text.split('\n');
    return Buffer.byteLength(`${head}\n${body}`);
  };
  const full = preservedReviewContext([reviewed])!;
  assert.equal(preservedReviewContext([reviewed], size(full)), full);
  const ids = preservedReviewContext([reviewed], size(full) - 1)!;
  assert.ok(ids.includes('"findings":["H1"]'));
  assert.equal(preservedReviewContext([reviewed], size(ids)), ids);
});

test('a reviewer policy recorded with the former bash flag is the same profile as the current one', () => {
  const profile = (reviewer: { modelBudget?: string }) => ({ skillPack: null, reviewer });
  assert.equal(sameReviewProfile(profile({ modelBudget: 'reviewer-v1' }), profile({ modelBudget: 'reviewer-v1', reviewerBash: true } as never)), true);
});

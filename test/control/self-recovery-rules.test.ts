import assert from 'node:assert/strict';
import { test } from 'node:test';
import { internalLossCodes, selfRecovery, type SelfRecoveryFacts } from '../../src/control/rules/self-recovery.js';

// The stops that are internal losses of the Factory recover by themselves, once nothing of the previous Execution can still act. Facts are
// supplied; each case changes one of them from a Work whose lost Builder request blocked its recovery.
type ExecutionFacts = NonNullable<SelfRecoveryFacts['execution']>;
const lostRequest = { code: 'QUESTION_CONTENT_LOST', override: null };
const facts = (change: Partial<SelfRecoveryFacts> = {}, execution: Partial<ExecutionFacts> = {}): SelfRecoveryFacts => ({
  result: 'open',
  current: true,
  cancelling: false,
  running: false,
  impediments: [{ code: 'RECOVERY_BLOCKED' }],
  pendingRecovery: false,
  resolved: false,
  execution: {
    state: 'ended',
    slotHeld: false,
    end: { outcome: 'failure', code: 'QUESTION_CONTENT_LOST', cessation: 'confirmed' },
    reservedRecovery: false,
    blockedRequest: lostRequest,
    reviewRetryLimit: null,
    ...execution,
  },
  ...change,
});
const impediments = (...codes: string[]) => codes.map(code => ({ code }));

test('a lost Builder request lifts its block and the Work continues without it in one recovery', () => {
  assert.deepEqual(selfRecovery(facts()), { losses: [{ loss: 'lost-request', impediment: 'RECOVERY_BLOCKED' }], resume: 'QUESTION_CONTENT_LOST' });
});

test('a lost request already overridden, resolved by a later read of Records, or from a failure the Execution returned is no internal loss', () => {
  assert.equal(selfRecovery(facts({}, { blockedRequest: { ...lostRequest, override: { reference: 'r' } } })), null);
  assert.equal(selfRecovery(facts({ resolved: true })), null);
  assert.equal(selfRecovery(facts({}, { blockedRequest: { ...lostRequest, cause: 'returned-failure' } })), null);
  assert.equal(selfRecovery(facts({}, { end: { outcome: 'failure', code: 'QUESTION_ID_CONFLICT', cessation: 'confirmed' } })), null);
  assert.equal(selfRecovery(facts({}, { end: { outcome: 'question', code: 'QUESTION_CONTENT_LOST', cessation: 'confirmed' } })), null);
  assert.equal(selfRecovery(facts({}, { blockedRequest: null })), null);
  assert.equal(selfRecovery(facts({ impediments: [] })), null);
});

test('a reviewer that failed past its retries opens a new review round in one recovery, unless that round or a cancel was decided', () => {
  const stopped = { blockedRequest: null, end: { outcome: 'failure', code: 'REVIEWER_RETRY_LIMIT', cessation: 'confirmed' } } as const;
  assert.deepEqual(selfRecovery(facts({}, stopped)), {
    losses: [{ loss: 'reviewer-retry-limit', impediment: 'RECOVERY_BLOCKED' }],
    resume: 'REVIEWER_RETRY_LIMIT',
  });
  assert.equal(selfRecovery(facts({}, { ...stopped, reviewRetryLimit: { decision: 'new-review-round' } })), null);
  // A refused reviewer credential is the operator's: the installation fixes it.
  assert.equal(selfRecovery(facts({}, { ...stopped, end: { outcome: 'failure', code: 'REVIEWER_CREDENTIAL_REFUSED', cessation: 'confirmed' } })), null);
});

test('an end lost in a restart lifts its block; the Work resumes through the recovery its end already asked for', () => {
  const lost = facts({ impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED'), pendingRecovery: true }, { blockedRequest: null });
  assert.deepEqual(selfRecovery(lost), { losses: [{ loss: 'overrun-not-excluded', impediment: 'TIMEOUT_OVERRUN_NOT_EXCLUDED' }], resume: null });
  // An end that asked for no recovery resumes in one.
  assert.deepEqual(selfRecovery({ ...lost, pendingRecovery: false })?.resume, 'QUESTION_CONTENT_LOST');
  // A Question the Execution recorded is waited for: nothing to resume.
  const asked = facts(
    { impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED') },
    { blockedRequest: null, end: { outcome: 'question', code: null, cessation: 'confirmed' } },
  );
  assert.equal(selfRecovery(asked)?.resume, null);
});

test('an uncertain start lifts its block and resumes, even when the uncertain Execution itself held the pending recovery', () => {
  const uncertain = { blockedRequest: null, end: { outcome: 'failure', code: 'START_OBSERVATION_FAILED', cessation: 'confirmed' } } as const;
  const expected = { losses: [{ loss: 'start-uncertain', impediment: 'RECOVERY_START_UNCERTAIN' }], resume: 'START_OBSERVATION_FAILED' };
  assert.deepEqual(selfRecovery(facts({ impediments: impediments('RECOVERY_START_UNCERTAIN') }, uncertain)), expected);
  assert.deepEqual(
    selfRecovery(facts({ impediments: impediments('RECOVERY_START_UNCERTAIN'), pendingRecovery: true }, { ...uncertain, reservedRecovery: true })),
    expected,
  );
  // A recovery pending for something else is kept: nothing more is asked.
  assert.equal(selfRecovery(facts({ impediments: impediments('RECOVERY_START_UNCERTAIN'), pendingRecovery: true }, uncertain))?.resume, null);
  // A reviewer retry whose start is uncertain on an Execution released before its own start: lifted, nothing to resume.
  assert.deepEqual(selfRecovery(facts({ impediments: impediments('RECOVERY_START_UNCERTAIN') }, { blockedRequest: null, state: 'released', end: null })), {
    losses: [{ loss: 'start-uncertain', impediment: 'RECOVERY_START_UNCERTAIN' }],
    resume: null,
  });
});

test("a Builder's Question lost or not recorded sends the Work back to the Builder, which asks again", () => {
  for (const code of ['QUESTION_CONTENT_LOST', 'QUESTION_NOT_RECORDED', 'QUESTION_ID_CONFLICT'])
    assert.deepEqual(
      selfRecovery(facts({ impediments: impediments(code) }, { blockedRequest: null, end: { outcome: 'question', code, cessation: 'confirmed' } })),
      { losses: [{ loss: 'question-lost', impediment: code }], resume: code },
    );
  // An end bound to the Question its Execution recorded (a conflicting repetition of it) waits for that Question's answer.
  const bound = { blockedRequest: null, end: { outcome: 'question', code: 'QUESTION_ID_CONFLICT', cessation: 'confirmed', questionId: 'q-1' } } as const;
  assert.deepEqual(selfRecovery(facts({ impediments: impediments('QUESTION_ID_CONFLICT') }, bound)), {
    losses: [{ loss: 'question-lost', impediment: 'QUESTION_ID_CONFLICT' }],
    resume: null,
  });
  // A recorded Question whose activation then failed: the failure's recovery, if any, brings the Builder back.
  const failed = { blockedRequest: null, end: { outcome: 'failure', code: 'WORKER_EXITED', cessation: 'confirmed' } } as const;
  const recorded = facts({ impediments: impediments('QUESTION_RECORDED_EXECUTION_UNCERTAIN') }, failed);
  assert.deepEqual(selfRecovery(recorded), {
    losses: [{ loss: 'question-lost', impediment: 'QUESTION_RECORDED_EXECUTION_UNCERTAIN' }],
    resume: 'WORKER_EXITED',
  });
  assert.equal(selfRecovery({ ...recorded, pendingRecovery: true })?.resume, null);
});

test('every internal loss of a Work is lifted together, in one recovery', () => {
  const both = facts({ impediments: impediments('RECOVERY_BLOCKED', 'TIMEOUT_OVERRUN_NOT_EXCLUDED', 'DEPENDENCY_PENDING') });
  assert.deepEqual(selfRecovery(both), {
    losses: [
      { loss: 'lost-request', impediment: 'RECOVERY_BLOCKED' },
      { loss: 'overrun-not-excluded', impediment: 'TIMEOUT_OVERRUN_NOT_EXCLUDED' },
    ],
    resume: 'QUESTION_CONTENT_LOST',
  });
});

test('nothing resumes past another recovery block, nor over the wait for the Harness quota', () => {
  const overrun = { impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED', 'RECOVERY_BLOCKED') };
  // The block of a failure the catalog gives to the installation stays, and so does the Work.
  assert.equal(
    selfRecovery(facts(overrun, { blockedRequest: null, end: { outcome: 'failure', code: 'WORKER_CREDENTIAL_REFUSED', cessation: 'confirmed' } }))?.resume,
    null,
  );
  const quota = { blockedRequest: null, end: { outcome: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT', cessation: 'confirmed' } } as const;
  assert.equal(selfRecovery(facts({ impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED') }, quota))?.resume, null);
  // An end without a code was a crash.
  const crash = { blockedRequest: null, end: { outcome: 'failure', code: null, cessation: 'confirmed' } } as const;
  assert.equal(selfRecovery(facts({ impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED') }, crash))?.resume, 'CONTROLLER_CRASH');
  // A completed or stopped end resumes on its own way.
  for (const outcome of ['completed', 'stopped', 'timeout'])
    assert.equal(
      selfRecovery(
        facts({ impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED') }, { blockedRequest: null, end: { outcome, code: 'X', cessation: 'confirmed' } }),
      )?.resume,
      null,
    );
});

test('no automatic recovery starts while the previous Execution may still be active, nor for a Work that is not open and current', () => {
  const refused: [string, SelfRecoveryFacts][] = [
    ['running', facts({ running: true })],
    ['slot held', facts({}, { slotHeld: true })],
    ['cessation not confirmed', facts({}, { end: { outcome: 'failure', code: 'QUESTION_CONTENT_LOST', cessation: 'unconfirmed' } })],
    ['cessation unconfirmed block', facts({ impediments: impediments('RECOVERY_BLOCKED', 'RECOVERY_CESSATION_UNCONFIRMED') })],
    ['still running state', facts({}, { state: 'started' })],
    ['held', facts({}, { state: 'held' })],
    ['no end', facts({}, { end: null })],
    ['no execution', facts({ execution: null })],
    ['cancelling', facts({ cancelling: true })],
    ['not current', facts({ current: false })],
    ['cancelled', facts({ result: 'cancelled' })],
  ];
  for (const [label, value] of refused) assert.equal(selfRecovery(value), null, label);
});

test('every Impediment an internal loss lifts is one of the internal loss codes', () => {
  const failed = { blockedRequest: null, end: { outcome: 'failure', code: 'WORKER_EXITED', cessation: 'confirmed' } } as const;
  const cases = [
    facts(),
    facts({ impediments: impediments('TIMEOUT_OVERRUN_NOT_EXCLUDED') }, failed),
    facts({ impediments: impediments('RECOVERY_START_UNCERTAIN') }, failed),
    facts({ impediments: impediments('QUESTION_RECORDED_EXECUTION_UNCERTAIN') }, failed),
  ];
  const lifted = cases.flatMap(value => selfRecovery(value)?.losses.map(item => item.impediment) ?? []);
  assert.deepEqual(lifted, ['RECOVERY_BLOCKED', 'TIMEOUT_OVERRUN_NOT_EXCLUDED', 'RECOVERY_START_UNCERTAIN', 'QUESTION_RECORDED_EXECUTION_UNCERTAIN']);
  for (const code of lifted) assert.ok(internalLossCodes.includes(code), code);
});

test('a recovery block on an Execution released before any end is no internal loss', () => {
  assert.equal(selfRecovery(facts({}, { state: 'released', end: null })), null);
});

test('the reservation of the Execution counts as spent only when its start is among the losses lifted', () => {
  const failed = { blockedRequest: null, end: { outcome: 'failure', code: 'WORKER_EXITED', cessation: 'confirmed' }, reservedRecovery: true } as const;
  const pending = (...codes: string[]) => facts({ impediments: impediments(...codes), pendingRecovery: true }, failed);
  assert.equal(selfRecovery(pending('TIMEOUT_OVERRUN_NOT_EXCLUDED'))?.resume, null);
  assert.equal(selfRecovery(pending('TIMEOUT_OVERRUN_NOT_EXCLUDED', 'RECOVERY_START_UNCERTAIN'))?.resume, 'WORKER_EXITED');
});

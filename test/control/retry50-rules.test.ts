import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockedStartCodePattern } from '../../src/contracts/index.js';
import {
  automaticStartRemedy,
  blockedStartImpediment,
  blockingStartRefusal,
  bootCapacityWait,
  classifyInterruption,
  interruptionSettlement,
  isBootCapacityRefusal,
  isUnconfirmedStart,
  refusedWithoutActivity,
  remediesFor,
  retryBlockedStartDecision,
  unconfirmedStartSettlement,
  type StartRetryFacts,
} from '../../src/control/rules/recovery.js';

// Rules level, ticket 50: capacity refusals are transient; other boot/preparation refusals block with an explicit, generic operator retry
// (ticket 47 reuses it for START_PRESERVED_DISK_CHECK_REQUIRED). Every fact is supplied by the test.
const code = 'PREPARE_ARTIFACT_SEED_VERSION_CONFLICT';
const facts = (change: Partial<StartRetryFacts> = {}, execution: Partial<NonNullable<StartRetryFacts['execution']>> = {}): StartRetryFacts => ({
  work: { result: 'open', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] },
  execution: { state: 'released', started: false, slotHeld: false, blockedStart: { code, cessation: 'confirmed', retry: null }, ...execution },
  code,
  remedy: null,
  running: false,
  cancelling: false,
  ...change,
});
const outcome = (value: StartRetryFacts) => {
  const decided = retryBlockedStartDecision(value);
  return decided.kind === 'refuse' ? decided.code : decided.kind;
};

test('AC1: lack of memory/disk at boot or preparation is transient (no block), with a growing persisted capacity wait', () => {
  // v2 (Operator decision 5): the sandbox service's quota/capacity refusal waits the same way.
  for (const item of [
    'START_INSUFFICIENT_MEMORY_FOR_BOOT',
    'START_INSUFFICIENT_STORAGE_FOR_BOOT',
    'PREPARE_INSUFFICIENT_STORAGE_FOR_PREPARATION',
    'START_SERVICE_CAPACITY_REFUSED',
  ]) {
    assert.ok(isBootCapacityRefusal(item), item);
    assert.deepEqual(classifyInterruption(item), { kind: 'recoverable' }, item);
    assert.equal(blockingStartRefusal(item), false, `${item} never needs an operator retry`);
  }
  assert.deepEqual([0, 1, 2, 3, 9].map(bootCapacityWait), [15, 60, 300, 300, 300]);
  for (const item of ['START_PRESERVED_DISK_CHECK_REQUIRED', 'PREPARE_ENVIRONMENT_CONFIGURATION_MISMATCH', code]) {
    assert.deepEqual(classifyInterruption(item), { kind: 'blocking', code: item }, item);
    assert.ok(blockingStartRefusal(item) && blockedStartCodePattern.test(item), item);
  }
  assert.equal(blockingStartRefusal('WORKER_INTERRUPTED'), false);
});

test('AC2: only a returned definitive refusal proves no activity (start failure, known preparation refusals); indeterminate never', () => {
  assert.equal(refusedWithoutActivity({ phase: 'start', status: 'failure', code: 'PRESERVED_DISK_CHECK_REQUIRED' }), true);
  assert.equal(refusedWithoutActivity({ phase: 'start', status: 'indeterminate', code: 'BOOT_OPERATIONAL_STATE_UNCONFIRMED' }), false);
  assert.equal(refusedWithoutActivity({ phase: 'prepare', status: 'failure', code: 'ARTIFACT_SEED_VERSION_CONFLICT' }), true);
  assert.equal(refusedWithoutActivity({ phase: 'prepare', status: 'failure', code: 'ENVIRONMENT_CONFIGURATION_MISMATCH' }), true);
  assert.equal(
    refusedWithoutActivity({ phase: 'prepare', status: 'failure', code: 'SYNTHETIC_PREPARE_FAILED' }),
    false,
    'unknown preparation failure: host evidence first',
  );
  assert.equal(refusedWithoutActivity({ phase: 'prepare', status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_INCOMPLETE' }), false);
});

test('AC2: the impediment names the refusal, its detail and the exact retry command (remedy where it applies)', () => {
  const seed = blockedStartImpediment('w-1', code, 'factory/skill-pack/v8/skills/tdd/SKILL.md', '2026-11-19T10:00:00.000Z');
  assert.equal(seed.code, 'RECOVERY_BLOCKED');
  assert.ok(seed.nextStep.includes('factory/skill-pack/v8/skills/tdd/SKILL.md'), 'the divergent file is shown');
  assert.ok(seed.nextStep.includes(`factory resume w-1 --retry-blocked-start ${code} --request-id <id>`), seed.nextStep);
  assert.ok(seed.nextStep.includes('--remedy recreate-artifact-seed'), 'recreating the seed is offered');
  const mismatch = blockedStartImpediment(
    'w-1',
    'PREPARE_ENVIRONMENT_CONFIGURATION_MISMATCH',
    'the image record does not belong to this Work',
    '2026-11-19T10:00:00.000Z',
  );
  assert.match(mismatch.nextStep, /does not belong to this Work.*NEW environment/);
  assert.deepEqual([remediesFor(code), remediesFor('START_PRESERVED_DISK_CHECK_REQUIRED')], [['recreate-artifact-seed'], []]);
  assert.equal(blockedStartImpediment('w-1', 'START_CHECKOUT_INVALID', null, '2026-11-19T10:00:00.000Z').nextStep.includes('--remedy'), false);
});

test('AC2: accepted only for exactly the blocking refusal of a current open Work, ceased, released, without Slot; remedy only where it applies', () => {
  assert.deepEqual(retryBlockedStartDecision(facts()), { kind: 'accept', code });
  assert.equal(outcome(facts({ remedy: 'recreate-artifact-seed' })), 'accept');
  assert.equal(outcome(facts({ work: null })), 'WORK_NOT_FOUND');
  assert.equal(outcome(facts({ work: { result: 'open', current: false, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'WORK_NOT_CURRENT');
  assert.equal(outcome(facts({ work: { result: 'cancelled', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'WORK_CANCELLED');
  assert.equal(outcome(facts({ work: { result: 'delivered', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'WORK_DELIVERED');
  assert.equal(outcome(facts({ cancelling: true })), 'WORK_CANCELLING');
  assert.equal(outcome(facts({ work: { result: 'open', current: true, impediments: [] } })), 'RECOVERY_NOT_BLOCKED');
  assert.equal(
    outcome(facts({}, { blockedStart: undefined })),
    'BLOCK_NOT_A_START_REFUSAL',
    'a lost request (ticket 41) or a worker failure is not a start refusal',
  );
  assert.equal(outcome(facts({ execution: null })), 'BLOCK_NOT_A_START_REFUSAL');
  assert.equal(outcome(facts({ code: 'START_PRESERVED_DISK_CHECK_REQUIRED' })), 'BLOCKED_CODE_MISMATCH');
  assert.equal(outcome(facts({ running: true })), 'EXECUTION_ACTIVE');
  assert.equal(outcome(facts({}, { state: 'held' })), 'EXECUTION_ACTIVE');
  assert.equal(outcome(facts({}, { started: true })), 'BLOCK_NOT_A_START_REFUSAL');
  assert.equal(outcome(facts({}, { blockedStart: { code, cessation: 'unconfirmed', retry: null } })), 'CESSATION_NOT_CONFIRMED');
  assert.equal(outcome(facts({}, { slotHeld: true })), 'SLOT_HELD');
  assert.equal(
    outcome(
      facts(
        { code: 'START_PRESERVED_DISK_CHECK_REQUIRED', remedy: 'recreate-artifact-seed' },
        { blockedStart: { code: 'START_PRESERVED_DISK_CHECK_REQUIRED', cessation: 'confirmed', retry: null } },
      ),
    ),
    'REMEDY_NOT_APPLICABLE',
  );
});

test('AC2: a retried block is already satisfied for the same code; another code is refused', () => {
  const retried = facts({ work: { result: 'open', current: true, impediments: [] } }, { blockedStart: { code, cessation: 'confirmed', retry: { code } } });
  assert.deepEqual(retryBlockedStartDecision(retried), { kind: 'already', code: 'BLOCKED_START_ALREADY_RETRIED' });
  assert.equal(outcome({ ...retried, code: 'START_PRESERVED_DISK_CHECK_REQUIRED' }), 'RECOVERY_NOT_BLOCKED');
});

test('a Work closed otherwise is not open, another impediment is no block, and an unknown remedy never applies', () => {
  assert.equal(outcome(facts({ work: { result: 'superseded', current: true, impediments: [{ code: 'RECOVERY_BLOCKED' }] } })), 'WORK_NOT_OPEN');
  assert.equal(outcome(facts({ work: { result: 'open', current: true, impediments: [{ code: 'QUESTION_PENDING' }] } })), 'RECOVERY_NOT_BLOCKED');
  assert.equal(outcome(facts({ work: { result: 'open', current: true, impediments: [] }, execution: null })), 'RECOVERY_NOT_BLOCKED');
  assert.equal(outcome(facts({ remedy: 'rebuild-everything' as never })), 'REMEDY_NOT_APPLICABLE');
});

test('the Factory retries a refused start by itself only by preparing the environment base again', () => {
  assert.deepEqual(automaticStartRemedy('PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED'), { kind: 'retry' });
  assert.deepEqual(automaticStartRemedy('PREPARE_ENVIRONMENT_BASE_PREPARATION_INCOMPLETE'), { kind: 'retry' });
  for (const other of [
    'START_PRESERVED_DISK_CHECK_REQUIRED',
    'START_ENVIRONMENT_CONFIGURATION_MISMATCH',
    'PREPARE_ENVIRONMENT_CONFIGURATION_MISMATCH',
    'START_CHECKOUT_INVALID',
  ])
    assert.equal(automaticStartRemedy(other), null, `${other} stays an operator block`);
});

test('an unconfirmed start proved absent returns to the capacity wait until the third in a row', () => {
  for (const code of ['START_SANDBOX_START_UNCONFIRMED', 'START_MICROVM_START_UNCONFIRMED', 'START_ANYTHING_START_UNCONFIRMED']) {
    assert.ok(isUnconfirmedStart(code), code);
    assert.deepEqual(unconfirmedStartSettlement({ code, previous: null }), { kind: 'wait', unconfirmedStarts: 1 });
    assert.deepEqual(unconfirmedStartSettlement({ code, previous: { code, unconfirmedStarts: 1 } }), { kind: 'wait', unconfirmedStarts: 2 });
    assert.deepEqual(unconfirmedStartSettlement({ code, previous: { code, unconfirmedStarts: 2 } }), { kind: 'block' });
  }
  for (const other of [
    'START_SANDBOX_START_REFUSED',
    'START_SANDBOX_NOT_STARTED',
    'START_INSUFFICIENT_MEMORY_FOR_BOOT',
    'WORKER_START_UNCERTAIN',
    'START_SANDBOX_START_UNCONFIRMED_SUFFIX',
    null,
  ])
    assert.equal(isUnconfirmedStart(other), false, String(other));
  assert.equal(unconfirmedStartSettlement({ code: 'START_CHECKOUT_INVALID', previous: null }), null);
  // Another code's wait (a capacity refusal or a Harness limit), or no wait at all, starts the count over.
  for (const previous of [{ code: 'START_INSUFFICIENT_MEMORY_FOR_BOOT' }, { code: 'WORKER_HARNESS_QUOTA_LIMIT' }, { code: 'WORKER_HARNESS_RATE_LIMIT' }, null])
    assert.deepEqual(
      unconfirmedStartSettlement({ code: 'START_SANDBOX_START_UNCONFIRMED', previous }),
      { kind: 'wait', unconfirmedStarts: 1 },
      JSON.stringify(previous),
    );
});

test('the settlement of an unconfirmed start proved absent requeues it behind the wait, and blocks on the third in a row', () => {
  const notStarted = { kind: 'not-started', basis: 'no-activation-request' } as const;
  const base = { cessation: 'confirmed' as const, preActivation: true, start: notStarted };
  for (const code of ['START_SANDBOX_START_UNCONFIRMED', 'START_MICROVM_START_UNCONFIRMED'])
    assert.deepEqual(
      interruptionSettlement({ ...base, heldCode: code }),
      { decision: 'requeued', code, start: { kind: 'not-started', detail: 'no-activation-request' } },
      code,
    );
  assert.deepEqual(
    interruptionSettlement({
      ...base,
      heldCode: 'START_SANDBOX_START_UNCONFIRMED',
      previousWait: { code: 'START_SANDBOX_START_UNCONFIRMED', unconfirmedStarts: 1 },
    }),
    { decision: 'requeued', code: 'START_SANDBOX_START_UNCONFIRMED', start: { kind: 'not-started', detail: 'no-activation-request' } },
  );
  assert.deepEqual(
    interruptionSettlement({
      ...base,
      heldCode: 'START_SANDBOX_START_UNCONFIRMED',
      previousWait: { code: 'START_SANDBOX_START_UNCONFIRMED', unconfirmedStarts: 2 },
    }),
    { decision: 'blocked', code: 'START_SANDBOX_START_UNCONFIRMED', start: { kind: 'not-started', detail: 'no-activation-request' } },
  );
  assert.deepEqual(
    interruptionSettlement({ ...base, heldCode: 'START_CHECKOUT_INVALID' }),
    { decision: 'blocked', code: 'START_CHECKOUT_INVALID', start: { kind: 'not-started', detail: 'no-activation-request' } },
    'holds of other codes keep their settlement',
  );
});

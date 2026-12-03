import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exhaustionCodes } from '../../src/control/rules/budget.js';
import { noProgressCode } from '../../src/control/rules/boot-rotation.js';
import { capabilityImpediment, sandboxCapabilityImpediment } from '../../src/control/rules/capabilities.js';
import { cycleImpediments } from '../../src/control/rules/cycles.js';
import { dependencyImpedimentCodes, notPublishableImpediment } from '../../src/control/rules/dependencies.js';
import { environmentImpedimentCodes } from '../../src/control/rules/environment.js';
import {
  blockedRecoveryOwner,
  catalogedFailure,
  failuresRepeatingCannotFix,
  impedimentOwner,
  impedimentOwners,
  ownedImpediment,
} from '../../src/control/rules/impediment-owner.js';
import { blockedFailureImpediment, blockedStartImpediment, recoveryImpediment } from '../../src/control/rules/recovery.js';
import { repairCodes } from '../../src/control/rules/repair.js';

const owners = ['developer', 'operator', 'none'];

test('every Impediment code the Control creates has an owner', () => {
  const produced = [
    ...Object.values(exhaustionCodes),
    ...Object.values(cycleImpediments),
    ...dependencyImpedimentCodes,
    ...environmentImpedimentCodes,
    ...Object.values(repairCodes),
    noProgressCode,
    sandboxCapabilityImpediment,
    notPublishableImpediment,
  ];
  for (const code of [...produced, ...Object.keys(impedimentOwners)]) {
    assert.ok(Object.hasOwn(impedimentOwners, code), `${code} has no owner`);
    assert.ok(owners.includes(impedimentOwner(code)), code);
  }
});

test('the owner follows the exit: the developer decides about the Work, the operator fixes the installation, a wait has no owner', () => {
  assert.equal(impedimentOwner('QUESTION_PENDING'), 'developer');
  assert.equal(impedimentOwner('PULL_REQUEST_CLOSED_UNMERGED'), 'developer');
  assert.equal(impedimentOwner('ENVIRONMENT_DECLARATION_INVALID'), 'developer');
  assert.equal(impedimentOwner('CORRECTION_LIMIT_REACHED'), 'developer');
  assert.equal(impedimentOwner('SANDBOX_CAPABILITY_MISSING'), 'operator');
  assert.equal(impedimentOwner('GLOBAL_PAUSE'), 'operator');
  assert.equal(impedimentOwner('DEPENDENCY_PENDING'), 'none');
  assert.equal(impedimentOwner('ENVIRONMENT_NOT_EVALUATED'), 'none');
  assert.equal(impedimentOwner('AUTHORIZATION_RESUME_PENDING'), 'none');
});

test('an unknown code, and a blocked recovery read without its cause, belong to the operator', () => {
  assert.equal(impedimentOwner('SOMETHING_NEW'), 'operator');
  assert.equal(impedimentOwner('RECOVERY_BLOCKED'), 'operator');
});

test('the catalog of failures that repeating cannot fix declares the owner of each entry', () => {
  for (const entry of failuresRepeatingCannotFix) assert.ok(['developer', 'operator'].includes(entry.owner), String(entry.pattern));
  const operator = [
    'INSTALLATION_ROOT_INVALID',
    'RELEASE_MANIFEST_INVALID',
    'WORKER_PROFILE_MISSING',
    'SANDBOX_ADAPTER_UNAVAILABLE',
    'GUEST_ASSET_PIN_DRIFT',
    'MODEL_CONFIGURATION_INVALID',
    'GITHUB_CREDENTIALS_MISSING',
    'START_GUEST_ASSET_PIN_MISMATCH',
    'ENVIRONMENT_NOT_PINNED',
  ];
  for (const code of operator) assert.equal(catalogedFailure(code), 'operator', code);
  for (const code of ['ENVIRONMENT_DECLARATION_INVALID', 'ENVIRONMENT_NOT_DECLARED', 'ACTIVATE_ENVIRONMENT_DECLARATION_INVALID'])
    assert.equal(catalogedFailure(code), 'developer', code);
  assert.equal(catalogedFailure('WORKER_EXECUTION_UNCERTAIN'), null);
});

test('a blocked recovery belongs to whoever its cause names', () => {
  assert.equal(blockedRecoveryOwner({ kind: 'retry' }), 'none');
  assert.equal(blockedRecoveryOwner({ kind: 'failure', code: 'GITHUB_CREDENTIALS_MISSING', deterministic: true }), 'operator');
  assert.equal(blockedRecoveryOwner({ kind: 'failure', code: 'ENVIRONMENT_DECLARATION_INVALID', deterministic: true }), 'developer');
  assert.equal(blockedRecoveryOwner({ kind: 'failure', code: 'START_UNLISTED_REFUSAL', deterministic: true }), 'operator');
  assert.equal(blockedRecoveryOwner({ kind: 'failure', code: 'WORKER_EXECUTION_UNCERTAIN', deterministic: true }), 'operator');
  assert.equal(blockedRecoveryOwner({ kind: 'failure', code: 'GITHUB_CREDENTIALS_MISSING', deterministic: false }), 'developer');
});

test('an Impediment recorded before owners existed gets the owner of its code, and a recorded owner is kept', () => {
  const old = { code: 'DEPENDENCY_PENDING', scope: 'work' as const, since: '2026-11-01T00:00:00.000Z', nextStep: 'wait' };
  assert.deepEqual(ownedImpediment(old), { ...old, owner: 'none' });
  assert.equal(ownedImpediment({ code: 'RECOVERY_BLOCKED', scope: 'work', nextStep: 'x', owner: 'developer' }).owner, 'developer');
});

test("an operator's Impediment names what to fix and the command that lifts it, never an open decision", () => {
  const since = '2026-11-14T10:00:00.000Z';
  const operators = [
    recoveryImpediment('RECOVERY_CESSATION_UNCONFIRMED', 'observe-failed', since),
    blockedFailureImpediment('w-1', 'request:b-1:CODE', 'GITHUB_CREDENTIALS_MISSING', since, 'deterministic'),
    blockedStartImpediment('w-1', 'START_GUEST_ASSETS_INVALID', null, since),
    blockedStartImpediment('w-1', 'START_ENVIRONMENT_CONFIGURATION_MISMATCH', null, since),
    capabilityImpediment(['docker'], { repository: 'acme/project' }),
  ];
  for (const item of operators) {
    assert.equal(item.owner, 'operator', item.nextStep);
    assert.match(item.nextStep, /`factory [a-z-]+/, item.nextStep);
    assert.doesNotMatch(item.nextStep, /decide explicitly/, item.nextStep);
  }
});

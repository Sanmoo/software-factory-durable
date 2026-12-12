import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exhaustionCodes } from '../../src/control/rules/budget.js';
import { noProgressCode } from '../../src/control/rules/boot-rotation.js';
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
import { repairCodes } from '../../src/control/rules/repair.js';
import { workerRefusalCodes } from '../../src/contracts/index.js';

test('every worker refusal is a failure repeating cannot fix, for the operator', () => {
  for (const code of workerRefusalCodes) assert.equal(catalogedFailure(code), 'operator', code);
});

const owners = ['developer', 'operator', 'none'];

test('every Impediment code the Control creates has an owner', () => {
  const produced = [
    ...Object.values(exhaustionCodes),
    ...Object.values(cycleImpediments),
    ...dependencyImpedimentCodes,
    ...environmentImpedimentCodes,
    ...Object.values(repairCodes),
    noProgressCode,
    notPublishableImpediment,
  ];
  for (const code of produced) assert.ok(Object.hasOwn(impedimentOwners, code), `${code} has no owner`);
  for (const owner of Object.values(impedimentOwners)) assert.ok(owners.includes(owner), owner);
});

test("the owner follows the exit: a decision about the Work is the developer's, a fix in the installation the operator's, a wait nobody's", () => {
  assert.equal(impedimentOwner('QUESTION_PENDING'), 'developer');
  assert.equal(impedimentOwner('PULL_REQUEST_CLOSED_UNMERGED'), 'developer');
  assert.equal(impedimentOwner('ENVIRONMENT_DECLARATION_INVALID'), 'developer');
  assert.equal(impedimentOwner('ORIGIN_BASE_ABSENT'), 'developer');
  assert.equal(impedimentOwner('CORRECTION_LIMIT_REACHED'), 'developer');
  assert.equal(impedimentOwner('GLOBAL_PAUSE'), 'operator');
  assert.equal(impedimentOwner('DEPENDENCY_PENDING'), 'none');
  assert.equal(impedimentOwner('ENVIRONMENT_NOT_EVALUATED'), 'none');
  assert.equal(impedimentOwner('AUTHORIZATION_RESUME_PENDING'), 'none');
  assert.equal(impedimentOwner('QUESTION_CONTENT_LOST'), 'none');
});

test('a prompt-size code is neither an owner nor a cataloged failure: the Factory no longer produces one', () => {
  assert.equal(Object.hasOwn(impedimentOwners, 'PROMPT_TOO_LARGE'), false);
  assert.equal(catalogedFailure('PROMPT_TOO_LARGE'), null);
  assert.equal(catalogedFailure('COMPLETED_PROMPT_TOO_LARGE'), null);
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
    'MODEL_CONFIGURATION_INVALID',
    'GITHUB_CREDENTIALS_MISSING',
    'ENVIRONMENT_NOT_PINNED',
  ];
  for (const code of operator) assert.equal(catalogedFailure(code), 'operator', code);
  for (const code of ['ENVIRONMENT_DECLARATION_INVALID', 'ENVIRONMENT_NOT_DECLARED', 'ACTIVATE_ENVIRONMENT_DECLARATION_INVALID'])
    assert.equal(catalogedFailure(code), 'developer', code);
  assert.equal(catalogedFailure('WORKER_EXECUTION_UNCERTAIN'), null);
});

test('an environment code is cataloged only as a whole code, after its dispatch phase at most', () => {
  for (const code of ['WORKER_ENVIRONMENT_DECLARATION_INVALID', 'ENVIRONMENT_NOT_DECLARED_YET', 'WORKER_ENVIRONMENT_NOT_PINNED'])
    assert.equal(catalogedFailure(code), null, code);
});

test('a blocked recovery belongs to whoever the catalog names for its failure, else to the developer', () => {
  assert.equal(blockedRecoveryOwner('GITHUB_CREDENTIALS_MISSING'), 'operator');
  assert.equal(blockedRecoveryOwner('START_UNLISTED_REFUSAL'), 'operator');
  assert.equal(blockedRecoveryOwner('ENVIRONMENT_DECLARATION_INVALID'), 'developer');
  assert.equal(blockedRecoveryOwner('WORKER_EXECUTION_UNCERTAIN'), 'developer');
  assert.equal(blockedRecoveryOwner(null), 'developer');
});

test('an Impediment recorded before owners existed gets the owner of its code, and a recorded owner is kept', () => {
  const old = { code: 'DEPENDENCY_PENDING', scope: 'work' as const, since: '2026-11-01T00:00:00.000Z', nextStep: 'wait' };
  assert.deepEqual(ownedImpediment(old), { ...old, owner: 'none' });
  assert.equal(ownedImpediment({ code: 'RECOVERY_BLOCKED', scope: 'work', nextStep: 'x', owner: 'developer' }).owner, 'developer');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { impedimentOwner, noticeBody, noticesDue } from '../../src/control/rules/notices.js';
import { blockedFailureImpediment, blockedStartImpediment, recoveryImpediment, reviewerRetryLimitImpediment } from '../../src/control/rules/recovery.js';
import type { Impediment, ImpedimentCode } from '../../src/control/types.js';

const impediment = (code: ImpedimentCode, extra: Partial<Impediment> = {}): Impediment => ({
  code,
  scope: 'work',
  since: '2026-12-03T10:00:00.000Z',
  nextStep: `next step of ${code}`,
  ...extra,
});

test('the installation resolves what would stop any Work; the factory resolves its own waits; the developer resolves the rest', () => {
  for (const code of ['RECOVERY_CESSATION_UNCONFIRMED', 'SANDBOX_CAPABILITY_MISSING', 'GLOBAL_PAUSE'] as const)
    assert.equal(impedimentOwner(impediment(code)), 'operator', code);
  for (const code of [
    'DEPENDENCIES_NOT_EVALUATED',
    'DEPENDENCY_PENDING',
    'DEPENDENCY_EVALUATION_INCONCLUSIVE',
    'ENVIRONMENT_NOT_EVALUATED',
    'AUTHORIZATION_NOT_CONFIRMED',
    'AUTHORIZATION_RESUME_PENDING',
    'WORK_CANCELLED',
  ] as const)
    assert.equal(impedimentOwner(impediment(code)), 'none', code);
  for (const code of [
    'AUTHORIZATION_WITHDRAWN',
    'PULL_REQUEST_CLOSED_UNMERGED',
    'RECOVERY_LIMIT_REACHED',
    'EXECUTION_TIMEOUT',
    'PUBLICATION_BLOCKED',
    'ENVIRONMENT_NOT_DECLARED',
    'NO_PROGRESS_BETWEEN_BOOTS',
    'QUESTION_PENDING',
  ] as const)
    assert.equal(impedimentOwner(impediment(code)), 'developer', code);
});

test('a blocked recovery belongs to the operator when its cause is a refused boot or preparation, or the installation', () => {
  const at = '2026-12-03T10:00:00.000Z';
  assert.equal(impedimentOwner(blockedStartImpediment('w', 'START_GUEST_BOOT_FAILED', null, at)), 'operator');
  assert.equal(impedimentOwner(blockedStartImpediment('w', 'PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED', 'detail', at)), 'operator');
  assert.equal(impedimentOwner(blockedFailureImpediment('w', 'ref', 'ACTIVATE_CREDENTIAL_UNAVAILABLE', at, 'deterministic')), 'operator');
  assert.equal(impedimentOwner(blockedFailureImpediment('w', 'ref', 'WORKER_PROFILE_INVALID', at, 'deterministic')), 'operator');
  assert.equal(impedimentOwner(reviewerRetryLimitImpediment('w', at)), 'developer');
  assert.equal(impedimentOwner(blockedFailureImpediment('w', 'ref', 'BUILDER_FAILED', at, 'repeated')), 'developer');
  assert.equal(impedimentOwner(recoveryImpediment('RECOVERY_BLOCKED', 'BUILDER_FAILED', at)), 'developer');
  // A record from before the cause was kept: in doubt, the developer is asked.
  assert.equal(impedimentOwner(impediment('RECOVERY_BLOCKED')), 'developer');
});

test('a code no longer produced, read from an older record, is the developer’s', () => {
  assert.equal(impedimentOwner(impediment('RETIRED_CODE' as ImpedimentCode)), 'developer');
});

test('an open Work is noticed once per Impediment occurrence, never for its own waits nor for a Question', () => {
  const withdrawn = impediment('AUTHORIZATION_WITHDRAWN');
  const timeout = impediment('EXECUTION_TIMEOUT', { since: '2026-12-03T11:00:00.000Z' });
  const work = {
    result: 'open' as const,
    impediments: [
      withdrawn,
      timeout,
      impediment('DEPENDENCY_PENDING'),
      impediment('QUESTION_PENDING', { questionId: 'q' }),
      impediment('HUMAN_CHANGE_RECONCILIATION', { questionId: 'q' }),
    ],
    notices: [],
  };
  assert.deepEqual(noticesDue(work), [withdrawn, timeout]);
  assert.deepEqual(noticesDue({ ...work, notices: [{ code: 'AUTHORIZATION_WITHDRAWN', since: withdrawn.since! }] }), [timeout]);
  // The same code again, as a new occurrence, is a new Impediment.
  assert.deepEqual(noticesDue({ ...work, notices: [{ code: 'EXECUTION_TIMEOUT', since: '2026-12-01T00:00:00.000Z' }] }), [withdrawn, timeout]);
  assert.deepEqual(noticesDue({ ...work, result: 'cancelled' }), []);
});

test('the developer’s notice says what happened, what the Work did so far and the next step', () => {
  const body = noticeBody({
    workId: 'w-1',
    impediment: impediment('EXECUTION_TIMEOUT', { nextStep: 'Run `factory resume w-1`.' }),
    owner: 'developer',
    executions: 2,
    pullRequest: { number: 7, url: 'https://github.com/o/r/pull/7' },
  });
  assert.match(body, /`EXECUTION_TIMEOUT`/);
  assert.match(body, /2 Executions/);
  assert.match(body, /https:\/\/github\.com\/o\/r\/pull\/7/);
  assert.match(body, /```\nRun `factory resume w-1`\.\n```/);
});

test('the operator’s notice says the Work waits for the installation and offers the developer no command', () => {
  const body = noticeBody({
    workId: 'w-1',
    impediment: impediment('RECOVERY_CESSATION_UNCONFIRMED', { nextStep: 'Inspect with `factory show`.' }),
    owner: 'operator',
    executions: 1,
    pullRequest: null,
  });
  assert.match(body, /`RECOVERY_CESSATION_UNCONFIRMED`/);
  assert.match(body, /waiting for the installation/);
  assert.match(body, /1 Execution\b/);
  assert.match(body, /no pull request yet/);
  assert.doesNotMatch(body, /factory (show|resume)|\/factory/);
});

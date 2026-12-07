import assert from 'node:assert/strict';
import { test } from 'node:test';
import { environmentCommit, environmentNotEvaluated, environmentOutcome } from '../../src/control/rules/environment.js';
import { automaticStartRemedy, blockedStartImpediment, refusedWithoutActivity, retriesEnvironmentBase } from '../../src/control/rules/recovery.js';

test('a declared directory pins the declaration by commit and hash; missing/invalid/unread keep the Work from starting with the impediment that says why', () => {
  const at = '2026-11-19T10:00:00.000Z';
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
  const initial = environmentNotEvaluated(at);
  assert.equal(initial.impediment.code, 'ENVIRONMENT_NOT_EVALUATED');
  const declaration = { files: [{ path: 'Dockerfile', sha256: 'd'.repeat(64), content: Buffer.from('FROM eclipse-temurin:25-jdk\n').toString('base64') }] };
  const pinned = environmentOutcome(
    initial.environment,
    { kind: 'declared', observedAt: at, commit: 'a'.repeat(40), sha256: 'e'.repeat(64), declaration },
    context,
  )!;
  assert.deepEqual([pinned.environment.state, pinned.impediment, pinned.event], ['pinned', null, `environment-pinned:${'a'.repeat(40)}:${'e'.repeat(64)}`]);
  assert.equal(
    environmentOutcome(undefined, { kind: 'missing', observedAt: at, commit: 'b'.repeat(40) }, context),
    null,
    'a Work before ticket 44 is never gated',
  );
  const missing = environmentOutcome(initial.environment, { kind: 'missing', observedAt: at, commit: 'b'.repeat(40) }, context)!;
  assert.equal(missing.impediment?.code, 'ENVIRONMENT_NOT_DECLARED');
  assert.match(missing.impediment!.nextStep, /acme\/project \(main at bbbbbbbbbbbb\) has no \.factory\/Dockerfile/);
  assert.equal(
    environmentOutcome(missing.environment, { kind: 'missing', observedAt: at, commit: 'b'.repeat(40) }, context)!.event,
    null,
    'history only on a change',
  );
  const invalid = environmentOutcome(
    initial.environment,
    { kind: 'invalid', observedAt: at, commit: 'b'.repeat(40), sha256: '1'.repeat(64), errors: [{ path: '.factory/Dockerfile', message: 'required' }] },
    context,
  )!;
  assert.equal(invalid.impediment?.code, 'ENVIRONMENT_DECLARATION_INVALID');
  assert.match(invalid.impediment!.nextStep, /\.factory\/Dockerfile: required/);
  const unread = environmentOutcome(initial.environment, { kind: 'unavailable', observedAt: at, code: 'GITHUB_RATE_LIMITED', nextStep: 'wait' }, context)!;
  assert.deepEqual([unread.environment.state, unread.impediment?.code], ['not-evaluated', 'ENVIRONMENT_NOT_EVALUATED']);
});

test('a pinned declaration read again: a change re-pins it and the history names both, a missing or invalid one blocks without going back to the old one, an unread one keeps it', () => {
  const at = '2026-12-05T13:44:00.000Z';
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
  const old = { files: [{ path: 'Dockerfile', sha256: '3'.repeat(64), content: Buffer.from('FROM debian:trixie-slim\n').toString('base64') }] };
  const fresh = { files: [...old.files, { path: 'setup.sh', sha256: '4'.repeat(64), content: Buffer.from('apt-get install -y flock\n').toString('base64') }] };
  const pinned = environmentOutcome(
    environmentNotEvaluated(at).environment,
    { kind: 'declared', observedAt: at, commit: 'a'.repeat(40), sha256: '1'.repeat(64), declaration: old },
    context,
  )!.environment;
  assert.equal(
    environmentOutcome(pinned, { kind: 'declared', observedAt: at, commit: 'a'.repeat(40), sha256: '1'.repeat(64), declaration: old }, context),
    null,
    'the same declaration at the same commit changes nothing',
  );
  const moved = environmentOutcome(pinned, { kind: 'declared', observedAt: at, commit: 'b'.repeat(40), sha256: '1'.repeat(64), declaration: old }, context)!;
  assert.deepEqual(
    [moved.environment.state === 'pinned' && moved.environment.pin.commit, moved.event, moved.impediment],
    ['b'.repeat(40), null, null],
    'a base that moved without changing the declaration is followed, without a history entry',
  );
  const later = { ...context, at: '2026-12-05T15:00:00.000Z' };
  const changed = environmentOutcome(
    pinned,
    { kind: 'declared', observedAt: later.at, commit: 'c'.repeat(40), sha256: '2'.repeat(64), declaration: fresh },
    later,
  )!;
  assert.equal(changed.impediment, null);
  assert.equal(changed.event, `environment-changed:${'a'.repeat(40)}:${'1'.repeat(64)}->${'c'.repeat(40)}:${'2'.repeat(64)}`);
  assert.deepEqual(
    changed.environment.state === 'pinned' && [changed.environment.pin.commit, changed.environment.pin.declaration, changed.environment.pinnedAt],
    ['c'.repeat(40), fresh, later.at],
  );
  const invalid = environmentOutcome(
    pinned,
    { kind: 'invalid', observedAt: at, commit: 'c'.repeat(40), sha256: '3'.repeat(64), errors: [{ path: '.factory/Dockerfile', message: 'required' }] },
    context,
  )!;
  assert.deepEqual([invalid.environment.state, invalid.impediment?.code], ['invalid', 'ENVIRONMENT_DECLARATION_INVALID']);
  assert.equal(invalid.event, `environment-invalid:${'c'.repeat(40)}:${'3'.repeat(64)}`);
  const missing = environmentOutcome(pinned, { kind: 'missing', observedAt: at, commit: 'c'.repeat(40) }, context)!;
  assert.deepEqual([missing.environment.state, missing.impediment?.code], ['not-declared', 'ENVIRONMENT_NOT_DECLARED']);
  assert.equal(
    environmentOutcome(pinned, { kind: 'unavailable', observedAt: at, code: 'GITHUB_RATE_LIMITED', nextStep: 'wait' }, context),
    null,
    'an unread declaration concludes nothing about the pinned one',
  );
});

type Executions = Parameters<typeof environmentCommit>[0];
const execution = (executionId: string, baseCommit: string | null, restarted = false) =>
  ({ executionId, request: { baseCommit }, ...(restarted ? { bootNotice: { origin: 'restarted' as const } } : {}) }) as NonNullable<Executions['execution']>;
/** The Work branch found absent during Execution e2, with the question it asked in `state`. */
const divergence = (state: 'awaiting-answer' | 'restart-authorized' | 'end-authorized') => ({
  kind: 'branch-absent' as const,
  at: '2026-12-05T13:44:00.000Z',
  branch: 'factory/3-w',
  confirmed: 'c'.repeat(40),
  questionId: 'q',
  executionId: 'e2',
  state,
  resolvedAt: null,
});

test('a pinned declaration keeps the time it was pinned while the base moves under it, and a new hash at the same commit is a change', () => {
  const declaration = { files: [{ path: 'Dockerfile', sha256: '5'.repeat(64), content: Buffer.from('FROM fedora:43\n').toString('base64') }] };
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at: '2026-12-06T10:00:00.000Z' };
  const pinned = {
    state: 'pinned' as const,
    pinnedAt: '2026-12-05T13:44:00.000Z',
    observedAt: '2026-12-05T13:44:00.000Z',
    pin: { path: '.factory', commit: 'a'.repeat(40), sha256: '1'.repeat(64), declaration },
  };
  const read = (commit: string, sha256: string) =>
    environmentOutcome(pinned, { kind: 'declared', observedAt: context.at, commit, sha256, declaration }, context)!;
  const moved = read('b'.repeat(40), '1'.repeat(64)).environment;
  assert.equal(moved.state === 'pinned' && moved.pinnedAt, pinned.pinnedAt);
  assert.equal(read('a'.repeat(40), '2'.repeat(64)).event, `environment-changed:${'a'.repeat(40)}:${'1'.repeat(64)}->${'a'.repeat(40)}:${'2'.repeat(64)}`);
});

test('the declaration of the next Execution is the one of the base its checkout is built on: the tip until a checkout started, then the base the Work started from', () => {
  assert.equal(environmentCommit({ previousExecutions: [], execution: null }), null, 'a first Execution starts from the tip of the base');
  assert.equal(
    environmentCommit({ previousExecutions: [], execution: execution('e1', null) }),
    null,
    'an Execution released before its start built no checkout',
  );
  assert.equal(
    environmentCommit({ previousExecutions: [execution('e1', null), execution('e2', 'a'.repeat(40))], execution: execution('e3', 'b'.repeat(40)) }),
    'a'.repeat(40),
    'a Recovery continues the base the Work started from',
  );
  const asked = { previousExecutions: [execution('e1', 'a'.repeat(40))], execution: execution('e2', null) };
  assert.equal(environmentCommit({ ...asked, originDivergence: divergence('awaiting-answer') }), null, 'a restart from the base waits on the tip');
  assert.equal(environmentCommit({ ...asked, originDivergence: divergence('restart-authorized') }), null);
  assert.equal(environmentCommit({ ...asked, originDivergence: divergence('end-authorized') }), 'a'.repeat(40));
  assert.equal(
    environmentCommit({
      previousExecutions: [...asked.previousExecutions, asked.execution!, execution('e3', 'd'.repeat(40), true)],
      execution: execution('e4', 'e'.repeat(40)),
      originDivergence: divergence('restart-authorized'),
    }),
    'd'.repeat(40),
    'after the restart, the base it restarted from',
  );
});

test('the Execution under way counts as started even without earlier Executions', () => {
  assert.equal(environmentCommit({ execution: execution('e1', 'a'.repeat(40)) }), 'a'.repeat(40));
});

test('a restart from the base is pending only for the absence asked in its Execution: a restart before that one does not answer it', () => {
  assert.equal(
    environmentCommit({
      previousExecutions: [execution('e0', 'a'.repeat(40)), execution('e1', 'b'.repeat(40), true)],
      execution: execution('e2', 'b'.repeat(40)),
      originDivergence: divergence('restart-authorized'),
    }),
    null,
  );
});

test('an Execution after the asked one that did not restart from the base leaves the restart pending', () => {
  assert.equal(
    environmentCommit({
      previousExecutions: [execution('e1', 'a'.repeat(40)), execution('e2', null)],
      execution: execution('e3', 'a'.repeat(40)),
      originDivergence: divergence('restart-authorized'),
    }),
    null,
  );
});

test('environment base refusals settle at once and only their operator retry retries the base, with the cause shown', () => {
  for (const code of [
    'ENVIRONMENT_BASE_PREPARATION_FAILED',
    'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE',
    'ENVIRONMENT_PREPARATION_VM_NOT_COMPOSED',
    'ENVIRONMENT_NOT_PINNED',
  ]) {
    assert.equal(refusedWithoutActivity({ phase: 'prepare', status: 'failure', code }), true, code);
  }
  assert.equal(
    refusedWithoutActivity({ phase: 'prepare', status: 'indeterminate', code: 'ENVIRONMENT_PREPARATION_VM_UNCONFIRMED' }),
    false,
    'an unconfirmed VM keeps the hold',
  );
  assert.equal(retriesEnvironmentBase('PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED'), true);
  assert.equal(retriesEnvironmentBase('PREPARE_ARTIFACT_SEED_VERSION_CONFLICT'), false);
  const impediment = blockedStartImpediment(
    'w',
    'PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED',
    'the MicroVM image this Work started with no longer exists',
    '2026-11-19T10:00:00.000Z',
  );
  assert.match(impediment.nextStep, /the MicroVM image this Work started with no longer exists/);
  assert.match(impediment.nextStep, /no other image/);
  assert.match(impediment.nextStep, /factory resume w --retry-blocked-start PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED --request-id <id>/);
});

test('a refused build or an unmet Environment contract settles at once, is never retried by the Factory, and only the operator retry builds again', () => {
  for (const code of ['ENVIRONMENT_BUILD_FAILED', 'ENVIRONMENT_CONTRACT_UNMET']) {
    assert.equal(refusedWithoutActivity({ phase: 'prepare', status: 'failure', code }), true, code);
    assert.equal(automaticStartRemedy(`PREPARE_${code}`), null, code);
    assert.equal(retriesEnvironmentBase(`PREPARE_${code}`), true, code);
  }
  const impediment = blockedStartImpediment('w', 'PREPARE_ENVIRONMENT_CONTRACT_UNMET', 'missing: git, sshd', '2026-11-19T10:00:00.000Z');
  assert.match(impediment.nextStep, /missing: git, sshd/);
  assert.match(impediment.nextStep, /\.factory\/Dockerfile/);
  assert.match(impediment.nextStep, /factory resume w --retry-blocked-start PREPARE_ENVIRONMENT_CONTRACT_UNMET --request-id <id>/);
});

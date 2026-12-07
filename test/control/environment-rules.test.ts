import assert from 'node:assert/strict';
import { test } from 'node:test';
import { imageReferenceParts, validateEnvironmentDeclaration } from '../../src/contracts/index.js';
import { environmentCommit, environmentNotEvaluated, environmentOutcome } from '../../src/control/rules/environment.js';
import { automaticStartRemedy, blockedStartImpediment, refusedWithoutActivity, retriesEnvironmentBase } from '../../src/control/rules/recovery.js';

const digest = `sha256:${'a'.repeat(64)}`;

test('ticket 44: the declaration schema is closed: exact apk versions, images by digest with an explicit registry, nothing else', () => {
  assert.deepEqual(
    validateEnvironmentDeclaration({
      schemaVersion: 1,
      apk: [{ name: 'openjdk25-jdk', version: '25.0.5.1_p2-r0' }],
      images: [{ reference: `docker.io/testcontainers/ryuk@${digest}` }],
    }),
    {
      valid: true,
      declaration: {
        schemaVersion: 1,
        apk: [{ name: 'openjdk25-jdk', version: '25.0.5.1_p2-r0' }],
        images: [{ reference: `docker.io/testcontainers/ryuk@${digest}` }],
      },
    },
  );
  assert.deepEqual(validateEnvironmentDeclaration({ schemaVersion: 1, apk: [] }), { valid: true, declaration: { schemaVersion: 1, apk: [], images: [] } });
  const paths = (value: unknown) => {
    const result = validateEnvironmentDeclaration(value);
    return result.valid ? [] : result.errors.map(error => error.path);
  };
  assert.deepEqual(paths(null), ['$']);
  assert.deepEqual(paths({ schemaVersion: 2, apk: [] }), ['schemaVersion']);
  assert.deepEqual(paths({ schemaVersion: 1 }), ['apk'], 'apk is required (every repository declares, even an empty list)');
  assert.deepEqual(paths({ schemaVersion: 1, apk: [], scripts: ['./setup.sh'], run: 'x' }), ['scripts', 'run'], 'no scripts or free commands');
  for (const version of ['25', '25.0.5', '~25.0', '>=25.0.5-r0', '25.0.5.1_p2', 'latest', '25.0.5.1_p2-r0 ; rm -rf /']) {
    assert.deepEqual(paths({ schemaVersion: 1, apk: [{ name: 'openjdk25-jdk', version }] }), ['apk[0].version'], `inexact version ${version}`);
  }
  assert.deepEqual(
    paths({
      schemaVersion: 1,
      apk: [
        { name: 'OpenJDK', version: '1-r0' },
        { name: 'a', version: '1-r0', post: 'x' },
      ],
    }),
    ['apk[0].name', 'apk[1].post'],
  );
  assert.deepEqual(
    paths({
      schemaVersion: 1,
      apk: [
        { name: 'a', version: '1-r0' },
        { name: 'a', version: '2-r0' },
      ],
    }),
    ['apk[1].name'],
    'duplicate package',
  );
  for (const reference of [
    'eclipse-temurin:25-jdk',
    `eclipse-temurin@${digest}`,
    'docker.io/library/eclipse-temurin:25-jdk',
    `docker.io/library/eclipse-temurin:25@${digest}`,
    `docker.io/library/x@sha256:${'a'.repeat(63)}`,
  ]) {
    assert.deepEqual(
      paths({ schemaVersion: 1, apk: [], images: [{ reference }] }),
      ['images[0].reference'],
      `not pinned by digest with a registry: ${reference}`,
    );
  }
  assert.deepEqual(paths({ schemaVersion: 1, apk: Array.from({ length: 65 }, (_, i) => ({ name: `p${i}`, version: '1-r0' })) }), ['apk']);
  assert.deepEqual(imageReferenceParts(`ghcr.io:443/acme/tool@${digest}`), { registry: 'ghcr.io:443', path: 'acme/tool', digest });
});

test('a declared file pins the declaration by commit and hash; missing/invalid/unread keep the Work from starting with the impediment that says why', () => {
  const at = '2026-11-19T10:00:00.000Z';
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
  const initial = environmentNotEvaluated(at);
  assert.equal(initial.impediment.code, 'ENVIRONMENT_NOT_EVALUATED');
  const declaration = { schemaVersion: 1 as const, apk: [{ name: 'openjdk25-jdk', version: '25.0.5.1_p2-r0' }], images: [] };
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
  assert.match(missing.impediment!.nextStep, /acme\/project \(main at bbbbbbbbbbbb\) has no \.factory\/environment\.yaml/);
  assert.equal(
    environmentOutcome(missing.environment, { kind: 'missing', observedAt: at, commit: 'b'.repeat(40) }, context)!.event,
    null,
    'history only on a change',
  );
  const invalid = environmentOutcome(
    initial.environment,
    { kind: 'invalid', observedAt: at, commit: 'b'.repeat(40), sha256: '1'.repeat(64), errors: [{ path: 'apk[0].version', message: 'inexact' }] },
    context,
  )!;
  assert.equal(invalid.impediment?.code, 'ENVIRONMENT_DECLARATION_INVALID');
  assert.match(invalid.impediment!.nextStep, /apk\[0\]\.version: inexact/);
  const unread = environmentOutcome(initial.environment, { kind: 'unavailable', observedAt: at, code: 'GITHUB_RATE_LIMITED', nextStep: 'wait' }, context)!;
  assert.deepEqual([unread.environment.state, unread.impediment?.code], ['not-evaluated', 'ENVIRONMENT_NOT_EVALUATED']);
});

test('a pinned declaration read again: a change re-pins it and the history names both, a missing or invalid one blocks without going back to the old one, an unread one keeps it', () => {
  const at = '2026-12-05T13:44:00.000Z';
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
  const old = { schemaVersion: 1 as const, apk: [{ name: 'libstdc++', version: '15.2.0-r2' }], images: [] };
  const fresh = { schemaVersion: 1 as const, apk: [...old.apk, { name: 'flock', version: '2.41.6-r1' }], images: [] };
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
    { kind: 'invalid', observedAt: at, commit: 'c'.repeat(40), sha256: '3'.repeat(64), errors: [{ path: 'apk[0].version', message: 'inexact' }] },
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
  const declaration = { schemaVersion: 1 as const, apk: [{ name: 'flock', version: '2.41.6-r1' }], images: [] };
  const context = { workId: 'w', repository: 'acme/project', base: 'main', at: '2026-12-06T10:00:00.000Z' };
  const pinned = {
    state: 'pinned' as const,
    pinnedAt: '2026-12-05T13:44:00.000Z',
    observedAt: '2026-12-05T13:44:00.000Z',
    pin: { path: '.factory/environment.yaml', commit: 'a'.repeat(40), sha256: '1'.repeat(64), declaration },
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

test('ticket 44: environment base refusals settle at once and only their operator retry retries the base, with the cause shown', () => {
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
  const impediment = blockedStartImpediment('w', 'PREPARE_ENVIRONMENT_BASE_PREPARATION_FAILED', 'apk: unable to select packages', '2026-11-19T10:00:00.000Z');
  assert.match(impediment.nextStep, /apk: unable to select packages/);
  assert.match(impediment.nextStep, /no other version or image/);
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

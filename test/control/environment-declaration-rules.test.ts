import assert from 'node:assert/strict';
import { test } from 'node:test';
import { environmentExample, environmentImpedimentCodes, environmentNotEvaluated, environmentOutcome } from '../../src/control/rules/environment.js';
import type { WorkEnvironment } from '../../src/control/types.js';

const at = '2026-11-19T10:00:00.000Z';
const observedAt = '2026-11-19T09:59:00.000Z';
const context = { workId: 'w', repository: 'acme/project', base: 'main', at };
const commit = 'b'.repeat(40);
const example =
  'schemaVersion: 1 / apk: [{ name: <alpine package>, version: <exact version with -rN> }] / ' +
  'images (optional): [{ reference: <registry>/<path>@sha256:<digest> }]';
const notEvaluated: WorkEnvironment = { state: 'not-evaluated', since: '2026-11-18T00:00:00.000Z', code: null };

test('the environment impediments and the example shown in them', () => {
  assert.deepEqual(environmentImpedimentCodes, ['ENVIRONMENT_NOT_EVALUATED', 'ENVIRONMENT_NOT_DECLARED', 'ENVIRONMENT_DECLARATION_INVALID']);
  assert.equal(environmentExample, example);
});

test('a new Work starts not evaluated, with the impediment that says the declaration is read before any start', () => {
  assert.deepEqual(environmentNotEvaluated(at), {
    environment: { state: 'not-evaluated', since: at, code: null },
    impediment: {
      code: 'ENVIRONMENT_NOT_EVALUATED',
      scope: 'work',
      owner: 'none',
      since: at,
      nextStep: 'The environment declaration (.factory/environment.yaml at the base commit) has not been read yet; polling reads it before any start.',
    },
  });
});

test('a Work without an environment or already pinned is never changed by a read', () => {
  const missing = { kind: 'missing' as const, observedAt, commit };
  assert.equal(environmentOutcome(undefined, missing, context), null);
  const pin = {
    path: '.factory/environment.yaml',
    commit: 'a'.repeat(40),
    sha256: 'e'.repeat(64),
    declaration: { schemaVersion: 1 as const, apk: [], images: [] },
  };
  assert.equal(environmentOutcome({ state: 'pinned', pin, pinnedAt: at, observedAt }, missing, context), null);
});

test('a declared file pins the environment by commit and hash and lifts the impediment', () => {
  const declaration = { schemaVersion: 1 as const, apk: [{ name: 'openjdk25-jdk', version: '25.0.5.1_p2-r0' }], images: [] };
  assert.deepEqual(environmentOutcome(notEvaluated, { kind: 'declared', observedAt, commit, sha256: 'e'.repeat(64), declaration }, context), {
    environment: {
      state: 'pinned',
      pinnedAt: at,
      observedAt,
      pin: { path: '.factory/environment.yaml', commit, sha256: 'e'.repeat(64), declaration },
    },
    impediment: null,
    event: `environment-pinned:${commit}:${'e'.repeat(64)}`,
  });
});

test('a missing file keeps the Work from starting and records the event only on a change', () => {
  const expected = {
    environment: { state: 'not-declared', commit, observedAt },
    event: `environment-not-declared:${commit}`,
    impediment: {
      code: 'ENVIRONMENT_NOT_DECLARED',
      scope: 'work',
      owner: 'developer',
      since: at,
      nextStep:
        'acme/project (main at bbbbbbbbbbbb) has no .factory/environment.yaml; every repository declares the environment its Work runs in. ' +
        `Merge that file into main (${example}); polling re-reads it and this Work starts with the declared environment. ` +
        'There is no fallback to the generic guest.',
    },
  };
  assert.deepEqual(environmentOutcome(notEvaluated, { kind: 'missing', observedAt, commit }, context), expected);
  assert.deepEqual(environmentOutcome({ state: 'not-declared', commit: 'f'.repeat(40), observedAt }, { kind: 'missing', observedAt, commit }, context), {
    ...expected,
    event: null,
  });
});

test('an invalid file keeps the Work from starting, shows at most 8 errors and keeps at most 32', () => {
  const errors = Array.from({ length: 40 }, (_, index) => ({ path: `apk[${index}].version`, message: 'inexact' }));
  const outcome = environmentOutcome(notEvaluated, { kind: 'invalid', observedAt, commit, sha256: '1'.repeat(64), errors }, context);
  const shown = errors
    .slice(0, 8)
    .map(error => `${error.path}: inexact`)
    .join('; ');
  assert.deepEqual(outcome, {
    environment: { state: 'invalid', commit, sha256: '1'.repeat(64), errors: errors.slice(0, 32), observedAt },
    event: `environment-invalid:${commit}:${'1'.repeat(64)}`,
    impediment: {
      code: 'ENVIRONMENT_DECLARATION_INVALID',
      scope: 'work',
      owner: 'developer',
      since: at,
      nextStep:
        `.factory/environment.yaml of acme/project (main at bbbbbbbbbbbb) is invalid: ${shown}; …. ` +
        `Fix it on main (${example}); polling re-reads it. There is no fallback to the generic guest.`,
    },
  });
  assert.match(outcome!.impediment!.nextStep, /apk\[7\]\.version: inexact; …\. Fix/);
});

test('an invalid file with up to 8 errors lists them all, and the event repeats only for another hash', () => {
  const errors = Array.from({ length: 8 }, (_, index) => ({ path: `p${index}`, message: 'm' }));
  const invalid = (sha256: string | null) => ({ kind: 'invalid' as const, observedAt, commit, sha256, errors });
  const first = environmentOutcome(notEvaluated, invalid(null), context)!;
  assert.equal(first.event, `environment-invalid:${commit}:none`);
  assert.match(first.impediment!.nextStep, /is invalid: p0: m; p1: m; p2: m; p3: m; p4: m; p5: m; p6: m; p7: m\. Fix it on main/);
  const current: WorkEnvironment = { state: 'invalid', commit, sha256: '1'.repeat(64), errors, observedAt };
  assert.equal(environmentOutcome(current, invalid('1'.repeat(64)), context)!.event, null);
  assert.equal(environmentOutcome(current, invalid('2'.repeat(64)), context)!.event, `environment-invalid:${commit}:${'2'.repeat(64)}`);
  assert.equal(
    environmentOutcome({ state: 'not-declared', commit, observedAt }, invalid('1'.repeat(64)), context)!.event,
    `environment-invalid:${commit}:${'1'.repeat(64)}`,
  );
});

test('an unread declaration keeps the Work not evaluated, since its first unread instant, without an event', () => {
  const unavailable = { kind: 'unavailable' as const, observedAt, code: 'GITHUB_RATE_LIMITED', nextStep: 'Wait for the limit to reset.' };
  const expected = {
    environment: { state: 'not-evaluated', since: notEvaluated.since, code: 'GITHUB_RATE_LIMITED' },
    event: null,
    impediment: {
      code: 'ENVIRONMENT_NOT_EVALUATED',
      scope: 'work',
      owner: 'none',
      since: at,
      nextStep:
        'The environment declaration of acme/project (main) could not be read (GITHUB_RATE_LIMITED); nothing is concluded and the Work does not ' +
        'start until it is read. Wait for the limit to reset.',
    },
  };
  assert.deepEqual(environmentOutcome(notEvaluated, unavailable, context), expected);
  const fromDeclared = environmentOutcome({ state: 'not-declared', commit, observedAt }, unavailable, context)!;
  assert.deepEqual(fromDeclared.environment, { state: 'not-evaluated', since: at, code: 'GITHUB_RATE_LIMITED' });
  const long = environmentOutcome(notEvaluated, { ...unavailable, nextStep: 'x'.repeat(2000) }, context)!;
  assert.equal(long.impediment!.nextStep.length, 1024);
  assert.ok(long.impediment!.nextStep.startsWith('The environment declaration of acme/project (main) could not be read'));
});

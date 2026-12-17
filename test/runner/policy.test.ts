import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync } from 'node:fs';
import { parseManifest } from '../../scripts/test-runner/lib.ts';
import { parseFileCostTolerance } from '../../scripts/test-runner/cost-sentinel.ts';
import { matchesAny, parsePolicy, planValidation } from '../../scripts/test-runner/selection.ts';

const text = readFileSync('scripts/test-runner/policy.json', 'utf8');
const policy = parsePolicy(JSON.parse(text), text);
const gateFloor = [
  'Format',
  'Lint',
  'Types',
  'Unit tests',
  'Integration tests',
  'E2E tests',
  'Mutation',
  'Context boundaries',
  'Dependency rule',
  'Static metrics',
  'Dependency vulnerabilities',
  'Secrets',
  'Avoided terms',
  'Guide pointers',
  'Validation cost',
  'Commit messages',
];

test('the versioned policy is valid and every finding is attributed to a quality gate of the Gate Floor (the periodic passes over both levels: the regression suite)', () => {
  for (const check of policy.checks) {
    for (const gate of [check.gate, ...Object.values(check.gateByRule ?? {})])
      assert.ok(gateFloor.includes(gate) || (gate === 'Regression suite' && check.cadence === 'periodic' && check.level === undefined), `${check.id}: ${gate}`);
  }
  const levels = policy.checks.filter(check => check.scope === 'affected-tests').map(check => [check.id, check.gate, check.level, check.tier]);
  assert.deepEqual(levels, [
    ['unit-tests', 'Unit tests', 'unit', 'fast'],
    ['integration-tests', 'Integration tests', 'integration', 'full'],
  ]);
  assert.deepEqual(policy.core, ['src/control/**', 'src/workers/**'], 'the core contexts approved in the adoption interview');
});

test('commit-messages runs in validation by change and in integral validation over the whole branch, whatever files the change touches, and never in the fast Entry Point', () => {
  const check = policy.checks.find(item => item.id === 'commit-messages');
  assert.equal(check?.gate, 'Commit messages');
  assert.equal(check.tier, 'full', 'the pre-commit hook runs the fast Entry Point before the message exists');
  const tests = ['test/runner/runner.test.ts'];
  const graph = { edges: new Map([['src/control/a.ts', []]]), unresolved: [] };
  for (const files of [
    [],
    ['docs/guides/coding-standards.md'],
    ['scripts/test-runner/runner.ts'],
    ['assets/skill-pack-versions.json'],
    ['src/control/a.ts'],
    ['package-lock.json'],
  ]) {
    const plan = planValidation('change', policy, { files, deleted: [] }, graph, tests, undefined);
    const entry = plan.entries.find(item => item.check.id === 'commit-messages');
    assert.deepEqual(entry?.decision === 'run' ? [entry.scope, entry.files] : entry?.decision, ['whole', []], files.join(' ') || 'no changed file');
  }
  const integral = planValidation('integral', policy, { files: [], deleted: [] }, undefined, tests, undefined);
  assert.equal(integral.entries.find(item => item.check.id === 'commit-messages')?.decision, 'run');
});

/** `OnCalendar=*-*-* HH:MM:SS` as the cron `M H * * *` it fires on. */
function timerCron(unit: string): string {
  const match = /^OnCalendar=\*-\*-\* (\d{2}):(\d{2}):00$/m.exec(unit);
  assert.ok(match, 'the timer fires daily at a fixed minute');
  return `${Number(match[2])} ${Number(match[1])} * * *`;
}

test("every periodic check's recorded cadence is the schedule the versioned timer actually runs", () => {
  const schedule = timerCron(readFileSync('scripts/test-runner/systemd/software-factory-nightly-tests.timer', 'utf8'));
  const periodic = policy.checks.filter(check => check.cadence === 'periodic');
  assert.ok(periodic.length > 0);
  for (const check of periodic) assert.equal(check.cron, schedule, check.id);
  const unit = readFileSync('scripts/test-runner/systemd/software-factory-nightly-tests.service', 'utf8');
  assert.match(unit, /^Environment=SF_NIGHTLY_BRANCH=main$/m, 'integral validation covers the integrated line (origin/main)');
  const pinnedGo = /^go\s*=\s*"([^"]+)"/m.exec(readFileSync('mise.toml', 'utf8'))?.[1];
  assert.ok(pinnedGo, 'mise.toml pins the go the release build compiles agent/ with');
  assert.ok(unit.includes(`installs/go/${pinnedGo}/bin`), 'the unit puts the pinned go on PATH, which the release build and the @release scenarios need');
  assert.match(unit, /^Type=oneshot$/m);
  assert.match(unit, /^TimeoutStartSec=\d+h$/m, 'the ceiling of a oneshot unit is TimeoutStartSec=');
  assert.doesNotMatch(unit, /^RuntimeMaxSec=/m, 'systemd ignores RuntimeMaxSec= with Type=oneshot');
  assert.match(readFileSync('scripts/test-runner/nightly', 'utf8'), /^scripts\/test-runner\/run full /m, 'the timer calls integral validation');
});

test('a GLOSSARY.md-only change runs Avoided terms over the whole tree and no test or other code check', () => {
  const plan = planValidation('change', policy, { files: ['GLOSSARY.md'], deleted: [] }, undefined, ['test/runner/runner.test.ts'], undefined);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(
    plan.entries.filter(entry => entry.decision === 'run').map(entry => entry.check.id),
    ['guide-pointers', 'secrets', 'avoided-terms', 'commit-messages'],
  );
});

test('any file under docs/, whatever its extension, is documentation and never widens the validation', () => {
  const files = ['docs/proof/dockerfiles/debian/Dockerfile', 'docs/proof/run.sh', 'docs/sdk/provenance.data'];
  const plan = planValidation('change', policy, { files, deleted: [] }, undefined, ['test/runner/runner.test.ts'], undefined);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(
    plan.entries.filter(entry => entry.decision === 'run').map(entry => entry.check.id),
    ['guide-pointers', 'secrets', 'commit-messages'],
  );
});

test('a change to the runner runs the static checks and the runner tests; one to the lint configuration, only the lint; the lockfile still widens', () => {
  const tests = ['test/runner/runner.test.ts', 'test/control/x.test.ts'];
  const run = (file: string) => {
    const plan = planValidation('change', policy, { files: [file], deleted: [] }, { edges: new Map(), unresolved: [] }, tests, undefined);
    return {
      widened: plan.widened,
      run: plan.entries.flatMap(entry => (entry.decision === 'run' ? [`${entry.check.id} ${entry.files.join(' ')}`.trim()] : [])),
    };
  };
  assert.deepEqual(run('scripts/test-runner/runner.ts'), {
    widened: undefined,
    run: [
      'types',
      'lint',
      'boundaries',
      'guide-pointers',
      'format',
      'secrets',
      'static-metrics',
      'avoided-terms',
      'commit-messages',
      'integration-tests test/runner/runner.test.ts',
    ],
  });
  assert.deepEqual(run('eslint.config.mjs'), { widened: undefined, run: ['lint', 'commit-messages'] });
  for (const file of ['package-lock.json', 'tsconfig.json', '.node-version', 'scripts/test-runner/policy.json'])
    assert.match(run(file).widened ?? '', /shared configuration changed/, file);
});

test('a change that only publishes a new version of the skill pack does not widen: its scope runs the versions test, Format and Secrets', () => {
  const versions = ['test/workers/skill-pack-versions.test.ts'];
  const tests = [...versions, 'test/workers/skill-pack.test.ts', 'test/workers/skill-pack-source.test.ts', 'test/control/x.test.ts'];
  for (const file of ['assets/skill-pack-versions.json', 'assets/skill-pack-source/manifest.json', 'assets/skill-pack-source/skills/implement/SKILL.md']) {
    const plan = planValidation('change', policy, { files: [file], deleted: [] }, { edges: new Map(), unresolved: [] }, tests, undefined);
    assert.equal(plan.widened, undefined, file);
    assert.deepEqual(plan.configuration, [{ name: 'skill pack', files: [file] }], file);
    assert.deepEqual(
      plan.entries.flatMap(entry => (entry.decision === 'run' ? [[entry.check.id, entry.scope, entry.files]] : [])),
      [
        ['format', 'whole', []],
        ['secrets', 'whole', []],
        ['commit-messages', 'whole', []],
        ['integration-tests', 'affected', versions],
      ],
      file,
    );
  }
});

test('a change that appends an id to the version list does not widen and selects no test that reaches the registry through the imports', () => {
  // The version list is no longer selected through the import graph: the registry, the Workers barrel and Control all reach it, so
  // appending data would select almost every test file. Its scope runs the versions test, which compares the list with the published
  // trees and the source, plus Format and Secrets; the registry and the text rules of the source stay with integral validation.
  const edges = new Map([
    ['src/contracts/skill-pack.ts', []],
    ['src/workers/skill-pack.ts', ['src/contracts/skill-pack.ts']],
    ['src/workers/index.ts', ['src/workers/skill-pack.ts']],
    ['src/control/types.ts', ['src/workers/index.ts']],
    ['test/workers/skill-pack.test.ts', ['src/workers/skill-pack.ts']],
    ['test/workers/skill-pack-versions.test.ts', ['src/workers/skill-pack.ts']],
    ['test/control/x.test.ts', ['src/control/types.ts']],
    ['test/entrypoints/y.test.ts', ['src/contracts/index.ts']],
  ]);
  const reachesTheRegistry = ['test/control/x.test.ts', 'test/workers/skill-pack.test.ts'];
  const tests = ['test/workers/skill-pack-versions.test.ts', 'test/workers/skill-pack-source.test.ts', ...reachesTheRegistry, 'test/entrypoints/y.test.ts'];
  for (const files of [
    ['src/contracts/skill-pack.ts'],
    ['src/contracts/skill-pack.ts', 'assets/skill-pack-versions.json', 'assets/skill-pack-source/manifest.json'],
  ]) {
    const plan = planValidation('change', policy, { files, deleted: [] }, { edges, unresolved: [] }, tests, undefined);
    const changed = files.join(' ');
    assert.equal(plan.widened, undefined, changed);
    assert.deepEqual(plan.configuration, [{ name: 'skill pack', files: [...files].sort() }], changed);
    assert.deepEqual(plan.affected, [], 'no test is selected through the import graph');
    assert.deepEqual(
      plan.entries.flatMap(entry => (entry.decision === 'run' ? [[entry.check.id, entry.scope, entry.files]] : [])),
      [
        ['format', 'whole', []],
        ['secrets', 'whole', []],
        ['commit-messages', 'whole', []],
        ['integration-tests', 'affected', ['test/workers/skill-pack-versions.test.ts']],
      ],
      changed,
    );
  }
});

test('a change to the version list and a Workers file still selects what that file reaches', () => {
  const edges = new Map([
    ['src/contracts/skill-pack.ts', []],
    ['src/workers/gates.ts', ['src/contracts/skill-pack.ts']],
    ['src/workers/skill-pack.ts', ['src/contracts/skill-pack.ts']],
    ['test/workers/gates.test.ts', ['src/workers/gates.ts']],
    ['test/workers/skill-pack.test.ts', ['src/workers/skill-pack.ts']],
  ]);
  const tests = ['test/workers/gates.test.ts', 'test/workers/skill-pack.test.ts', 'test/workers/skill-pack-versions.test.ts'];
  const plan = planValidation(
    'change',
    policy,
    { files: ['src/contracts/skill-pack.ts', 'src/workers/gates.ts'], deleted: [] },
    { edges, unresolved: [] },
    tests,
    undefined,
  );
  assert.equal(plan.widened, undefined);
  assert.deepEqual(plan.configuration, [{ name: 'skill pack', files: ['src/contracts/skill-pack.ts'] }]);
  assert.deepEqual(plan.affected, ['src/workers/gates.ts', 'test/workers/gates.test.ts']);
  const integration = plan.entries.find(entry => entry.check.id === 'integration-tests');
  assert.deepEqual(integration?.decision === 'run' ? integration.files : integration?.decision, [
    'test/workers/gates.test.ts',
    'test/workers/skill-pack-versions.test.ts',
  ]);
});

test('a declared family names, by list, test files and roots that exist: renaming one fails here, not silently', () => {
  const families = policy.checks.filter(check => check.familyRoots);
  assert.deepEqual(
    families.map(check => check.id),
    ['e2e-release', 'release-family'],
  );
  for (const check of families)
    for (const file of [...check.appliesTo, ...check.familyRoots!]) assert.ok(!file.includes('*') && existsSync(file), `${check.id}: ${file}`);
  // A family test in the full tier would never run in validation by change, whatever the change touches.
  const manifest = parseManifest(JSON.parse(readFileSync('test/tiers.json', 'utf8')), existsSync);
  for (const check of families) for (const file of check.appliesTo) assert.ok(!manifest.get(file)?.full, `${check.id}: ${file} is full in test/tiers.json`);
});

test('the canonical change sentinel judges the three code changes against 180 s and only reports the two documentation ones', () => {
  const sentinel = policy.checks.find(check => check.canonicalChanges);
  assert.equal(sentinel?.id, 'canonical-change-cost');
  assert.equal(sentinel.gate, 'Validation cost');
  assert.deepEqual(
    sentinel.canonicalChanges!.map(change => [change.files[0], change.limitSeconds, change.judged]),
    [
      ['src/control/rules/admission.ts', 180, true],
      ['src/workers/declarations.ts', 180, true],
      ['src/entrypoints/cli.ts', 180, true],
      ['docs/guides/testing-strategy.md', 180, false],
      ['GLOSSARY.md', 180, false],
    ],
  );
  for (const change of sentinel.canonicalChanges!) for (const file of change.files) assert.ok(existsSync(file), `${change.name}: ${file}`);
});

test('the per-file limit is 30 s under Validation cost, and every tolerated file exists and is one validation by change can select', () => {
  const ceiling = policy.checks.find(check => check.fileLimitSeconds);
  assert.equal(ceiling?.id, 'test-file-cost');
  assert.equal(ceiling.gate, 'Validation cost');
  assert.equal(ceiling.fileLimitSeconds, 30);
  const manifest = parseManifest(JSON.parse(readFileSync('test/tiers.json', 'utf8')), existsSync);
  const families = policy.checks.filter(check => check.familyRoots);
  for (const { file } of parseFileCostTolerance(JSON.parse(readFileSync('scripts/test-runner/test-file-cost-tolerated.json', 'utf8')))) {
    assert.ok(existsSync(file), file);
    assert.ok(!manifest.get(file)?.full && !families.some(family => matchesAny(file, family.appliesTo)), `${file} is never judged`);
  }
});

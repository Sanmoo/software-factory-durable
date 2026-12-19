import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  casesWithoutRoot,
  classifyComposition,
  comparedLists,
  dependents,
  matchesAny,
  parsePolicy,
  planValidation,
  sourceReads,
  type Change,
  type Graph,
  type IntegralRecord,
  type Policy,
} from '../../scripts/test-runner/selection.ts';
import { estimatedSeconds } from '../../scripts/test-runner/cost-sentinel.ts';

const policy: Policy = parsePolicy(
  {
    version: 1,
    budgetSeconds: 100,
    base: 'main',
    core: ['src/control'],
    sharedConfiguration: ['package.json', 'tsconfig.json', 'scripts/test-runner/**'],
    documentation: ['**/*.md'],
    checks: [
      { id: 'types', gate: 'Types', tier: 'fast', appliesTo: ['**/*.ts'], scope: 'whole', cadence: 'change', costSeconds: 10 },
      { id: 'pointers', gate: 'Guide pointers', tier: 'fast', appliesTo: ['**'], scope: 'whole', cadence: 'change', costSeconds: 1 },
      { id: 'tests', gate: 'Tests', tier: 'full', appliesTo: ['src/**', 'test/**'], scope: 'affected-tests', cadence: 'change', costSeconds: 60 },
      {
        id: 'random-order',
        gate: 'Tests',
        tier: 'full',
        appliesTo: ['src/**', 'test/**'],
        scope: 'whole',
        cadence: 'periodic',
        cron: '30 3 * * *',
        protectionBetweenRuns: 'p',
        residualRisk: 'r',
        costSeconds: 200,
      },
    ],
  },
  'policy text',
);

const graph = (edges: Record<string, string[]>): Graph => ({ edges: new Map(Object.entries(edges)), unresolved: [] });
const g = graph({
  'src/control/rules/a.ts': [],
  'src/control/b.ts': ['src/control/rules/a.ts'],
  'test/control/b.test.ts': ['src/control/b.ts'],
  'test/other.test.ts': [],
  'test/entrypoints/cli.test.ts': [],
});
const change = (files: string[], deleted: string[] = []): Change => ({ files, deleted });
const tests = ['test/control/b.test.ts', 'test/other.test.ts', 'test/entrypoints/cli.test.ts'];

test('globs: ** spans directories, * stays within one', () => {
  assert.ok(matchesAny('src/control/rules/a.ts', ['src/**']));
  assert.ok(matchesAny('README.md', ['**/*.md']));
  assert.ok(!matchesAny('src/control/a.ts', ['src/*.ts']));
});

test('globs: {a,b} matches either alternative', () => {
  assert.ok(matchesAny('test/x.test.ts', ['{src,test}/**/*.{ts,mjs}']));
  assert.ok(matchesAny('src/a.mjs', ['{src,test}/**/*.{ts,mjs}']));
  assert.ok(!matchesAny('src/a.json', ['{src,test}/**/*.{ts,mjs}']));
  assert.ok(!matchesAny('scripts/a.ts', ['{src,test}/**/*.{ts,mjs}']));
});

const withFormat = parsePolicy(
  {
    version: 1,
    budgetSeconds: 100,
    base: 'main',
    core: [],
    sharedConfiguration: ['package.json'],
    documentation: ['**/*.md'],
    checks: [
      { id: 'types', gate: 'Types', tier: 'fast', appliesTo: ['{src,test}/**'], scope: 'whole', cadence: 'change', costSeconds: 10 },
      { id: 'format', gate: 'Format', tier: 'fast', appliesTo: ['{src,test}/**/*.ts'], scope: 'changed', cadence: 'change', costSeconds: 10 },
    ],
  },
  'policy text',
);
const formatOf = (plan: ReturnType<typeof planValidation>) => plan.entries.find(entry => entry.check.id === 'format');

test('a changed-scope check analyzes, by change, only the changed files that still exist and that it applies to', () => {
  const edges = graph({ 'src/a.ts': [], 'src/b.ts': [], 'src/data.json': [], 'test/a.test.ts': ['src/a.ts'] });
  const plan = planValidation('change', withFormat, change(['src/a.ts', 'src/data.json', 'src/b.ts'], ['src/b.ts']), edges, [], undefined);
  assert.deepEqual(formatOf(plan), { check: formatOf(plan)!.check, decision: 'run', scope: 'changed', files: ['src/a.ts'] });
  const types = plan.entries.find(entry => entry.check.id === 'types');
  assert.equal(types?.decision === 'run' && types.scope, 'whole');
});

test('a changed-scope check with no changed file it applies to does not run, and the plan says why', () => {
  const plan = planValidation('change', withFormat, change(['src/data.json']), graph({ 'src/data.json': [] }), [], undefined);
  assert.deepEqual(formatOf(plan), { check: formatOf(plan)!.check, decision: 'not-applicable', reason: 'no changed file it applies to' });
});

test('a change that widens to everything, and integral validation, run a changed-scope check over the whole tree', () => {
  for (const plan of [
    planValidation('change', withFormat, change(['package.json', 'src/a.ts']), graph({}), [], undefined),
    planValidation('integral', withFormat, change([]), undefined, [], undefined),
  ])
    assert.deepEqual(formatOf(plan), { check: formatOf(plan)!.check, decision: 'run', scope: 'whole', files: [] });
});

test('dependents are transitive over the reverse graph', () => {
  assert.deepEqual(dependents(['src/control/rules/a.ts'], g.edges), ['src/control/b.ts', 'test/control/b.test.ts']);
});

test('a change selects its dependents without widening, and nothing else, whatever the folder', () => {
  const plan = planValidation('change', policy, change(['src/control/rules/a.ts']), g, tests, undefined);
  assert.equal(plan.widened, undefined);
  const run = plan.entries.find(entry => entry.check.id === 'tests');
  assert.deepEqual(run?.decision === 'run' && run.files, ['test/control/b.test.ts']);
});

test('a documentation-only change makes code checks not applicable but keeps Guide pointers', () => {
  const plan = planValidation('change', policy, change(['docs/guide.md']), g, tests, undefined);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(
    plan.entries.map(entry => [entry.check.id, entry.decision]),
    [
      ['types', 'not-applicable'],
      ['pointers', 'run'],
      ['tests', 'not-applicable'],
      ['random-order', 'periodic'],
    ],
  );
});

test('a .md under shared configuration is documentation; any other file there still widens every check', () => {
  const plan = planValidation('change', policy, change(['scripts/test-runner/README.md']), g, tests, undefined);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(
    plan.entries.filter(entry => entry.decision === 'run').map(entry => entry.check.id),
    ['pointers'],
  );
  assert.match(planValidation('change', policy, change(['scripts/test-runner/run.ts']), g, tests, undefined).widened ?? '', /shared configuration changed/);
});

test('a documentation file is input only to a check that applies to every file or names it, whatever its folder', () => {
  const named = parsePolicy(
    {
      ...(policy.raw as object),
      checks: [{ id: 'terms', gate: 'Avoided terms', tier: 'fast', appliesTo: ['src/**', 'GLOSSARY.md'], scope: 'whole', cadence: 'change', costSeconds: 1 }],
    },
    't',
  );
  assert.equal(planValidation('change', named, change(['GLOSSARY.md']), g, tests, undefined).entries[0]?.decision, 'run');
  assert.equal(planValidation('change', named, change(['src/control/README.md']), g, tests, undefined).entries[0]?.decision, 'not-applicable');
});

test('shared configuration widens every check to its whole input, but a periodic check stays periodic', () => {
  const plan = planValidation('change', policy, change(['tsconfig.json']), g, tests, undefined);
  assert.match(plan.widened ?? '', /shared configuration changed: tsconfig.json/);
  const run = plan.entries.find(entry => entry.check.id === 'tests');
  assert.deepEqual(run?.decision === 'run' && run.files, [...tests].sort());
  assert.equal(plan.entries.find(entry => entry.check.id === 'random-order')?.decision, 'periodic');
});

// Scoped configuration: a shared file whose reach the policy declares selects that reach instead of widening every check.
const scopedPolicy = parsePolicy(
  {
    ...(policy.raw as Record<string, unknown>),
    sharedConfiguration: ['package.json', 'tsconfig.json', '.node-version', 'eslint.config.mjs', 'scripts/**'],
    scopedConfiguration: [
      { name: 'test runner', files: ['scripts/test-runner/*.ts'], checks: ['types', 'lint'], tests: ['test/runner/**/*.test.ts'] },
      { name: 'lint configuration', files: ['eslint.config.mjs'], checks: ['lint'], tests: [] },
    ],
    checks: [
      ...(policy.raw as { checks: unknown[] }).checks,
      { id: 'lint', gate: 'Lint', tier: 'fast', appliesTo: ['{src,test,scripts}/**/*.ts', '*.mjs'], scope: 'changed', cadence: 'change', costSeconds: 5 },
      { id: 'format', gate: 'Format', tier: 'fast', appliesTo: ['{src,test,scripts}/**/*.ts', '*.mjs'], scope: 'changed', cadence: 'change', costSeconds: 5 },
    ],
  },
  'scoped policy text',
);
const scopedGraph = graph({
  ...Object.fromEntries(g.edges),
  'scripts/test-runner/runner.ts': [],
  'scripts/test-runner/lib.ts': [],
  'scripts/tools/tool.ts': [],
  'test/runner/runner.test.ts': ['scripts/test-runner/runner.ts'],
  'test/runner/lib.test.ts': ['scripts/test-runner/lib.ts'],
});
const scopedTests = [...tests, 'test/runner/runner.test.ts', 'test/runner/lib.test.ts'];
const scopedPlan = (files: string[]) => planValidation('change', scopedPolicy, change(files), scopedGraph, scopedTests, undefined);
const decisions = (plan: ReturnType<typeof planValidation>) =>
  plan.entries.map(entry => [entry.check.id, entry.decision === 'run' ? `${entry.scope} ${entry.files.join(' ')}`.trim() : entry.decision]);

test('a change only to the test runner selects the runner tests and its declared checks over their whole input, without widening', () => {
  const plan = scopedPlan(['scripts/test-runner/runner.ts']);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(plan.configuration, [{ name: 'test runner', files: ['scripts/test-runner/runner.ts'] }]);
  assert.deepEqual(decisions(plan), [
    ['types', 'whole'],
    ['pointers', 'not-applicable'],
    ['tests', 'affected test/runner/lib.test.ts test/runner/runner.test.ts'],
    ['random-order', 'periodic'],
    ['lint', 'whole'],
    ['format', 'not-applicable'],
  ]);
});

test('a change only to the lint configuration selects the lint over the whole tree and nothing else', () => {
  const plan = scopedPlan(['eslint.config.mjs']);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(plan.configuration, [{ name: 'lint configuration', files: ['eslint.config.mjs'] }]);
  assert.deepEqual(
    plan.entries.filter(entry => entry.decision === 'run').map(entry => [entry.check.id, entry.decision === 'run' && entry.scope]),
    [['lint', 'whole']],
  );
});

test('a scoped configuration change adds its reach to the selection of the other changed files', () => {
  const plan = scopedPlan(['eslint.config.mjs', 'src/control/rules/a.ts']);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(decisions(plan), [
    ['types', 'whole'],
    ['pointers', 'whole'],
    ['tests', 'affected test/control/b.test.ts'],
    ['random-order', 'periodic'],
    ['lint', 'whole'],
    ['format', 'changed src/control/rules/a.ts'],
  ]);
});

test('the lockfile, the compiler configuration, the Node version and shared configuration without a declared scope still widen', () => {
  for (const file of ['package.json', 'tsconfig.json', '.node-version', 'scripts/tools/tool.ts']) {
    const plan = scopedPlan([file, 'scripts/test-runner/runner.ts']);
    assert.equal(plan.widened, `shared configuration changed: ${file}`, file);
    assert.equal(plan.configuration, undefined, file);
    assert.deepEqual(decisions(plan)[2], ['tests', `whole ${[...scopedTests].sort().join(' ')}`], file);
  }
});

test('a failed periodic check whose input is a configuration scope file blocks only a widened change, never one that edits that file', () => {
  const raw = JSON.parse(JSON.stringify(scopedPolicy.raw));
  raw.scopedConfiguration[0].files.push('scripts/test-runner/*-tolerated.json');
  raw.checks.push({ ...raw.checks[3], id: 'file-cost', appliesTo: ['scripts/test-runner/file-cost-tolerated.json'] });
  const withList = parsePolicy(raw, 'x');
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'file-cost': 'failed' } };
  const blocking = (files: string[]) => {
    const entry = planValidation('change', withList, change(files), scopedGraph, scopedTests, integral).entries.find(item => item.check.id === 'file-cost');
    return entry?.decision === 'periodic' && entry.blocking;
  };
  assert.equal(blocking(['scripts/test-runner/file-cost-tolerated.json']), false);
  assert.equal(blocking(['package.json']), true);
});

test('the policy refuses a configuration scope that names an unknown check', () => {
  const raw = JSON.parse(JSON.stringify(scopedPolicy.raw));
  raw.scopedConfiguration[1].checks = ['eslint'];
  assert.throws(() => parsePolicy(raw, 'x'), /scopedConfiguration lint configuration: unknown check "eslint"/);
});

test('the policy refuses a configuration scope that names a periodic or affected-tests check, which it could never run', () => {
  for (const id of ['random-order', 'tests']) {
    const raw = JSON.parse(JSON.stringify(scopedPolicy.raw));
    raw.scopedConfiguration[1].checks = [id];
    assert.throws(() => parsePolicy(raw, 'x'), new RegExp(`scopedConfiguration lint configuration: check "${id}" is periodic or affected-tests`), id);
  }
});

// The test lists (test/tiers.json, test/levels.json): a change selects the tests whose entries differ from the base's.
const [types, pointers, , randomOrder] = (policy.raw as { checks: Record<string, unknown>[] }).checks;
const listPolicy = parsePolicy(
  {
    ...(policy.raw as Record<string, unknown>),
    sharedConfiguration: ['package.json', 'test/tiers.json', 'test/levels.json'],
    scopedConfiguration: [
      { name: 'test tiers', files: ['test/tiers.json'], checks: ['secrets'], tests: 'changed-entries' },
      { name: 'test levels', files: ['test/levels.json'], checks: ['boundaries', 'secrets'], tests: 'changed-entries' },
    ],
    checks: [
      types,
      pointers,
      randomOrder,
      {
        id: 'unit',
        gate: 'Unit tests',
        tier: 'fast',
        level: 'unit',
        appliesTo: ['src/**', 'test/**'],
        scope: 'affected-tests',
        cadence: 'change',
        costSeconds: 5,
      },
      {
        id: 'integration',
        gate: 'Integration tests',
        tier: 'full',
        level: 'integration',
        appliesTo: ['src/**', 'test/**'],
        scope: 'affected-tests',
        cadence: 'change',
        costSeconds: 60,
      },
      { id: 'boundaries', gate: 'Context boundaries', tier: 'fast', appliesTo: ['src/**', 'test/**'], scope: 'whole', cadence: 'change', costSeconds: 5 },
      { id: 'secrets', gate: 'Secrets', tier: 'fast', appliesTo: ['**'], scope: 'whole', cadence: 'change', costSeconds: 5 },
    ],
  },
  'list policy text',
);
const tiers = (files: Record<string, Record<string, unknown>>) => JSON.stringify({ schemaVersion: 1, files });
const levels = (unit: string[]) => JSON.stringify({ schemaVersion: 1, unit });
const baseTiers = tiers({ 'test/other.test.ts': { slow: true, reason: 'r' }, 'test/gone.test.ts': { slow: true, reason: 'r' } });
const baseLevels = levels(['test/other.test.ts']);
const listPlan = (
  files: string[],
  lists: Change['lists'],
  levelOf = (file: string) => (file === 'test/other.test.ts' ? ('unit' as const) : ('integration' as const)),
) => planValidation('change', listPolicy, { files, deleted: [], ...(lists ? { lists } : {}) }, g, tests, undefined, levelOf);

test('a change only to test/tiers.json does not widen and selects exactly the tests whose entries changed, plus Secrets', () => {
  const work = tiers({
    'test/other.test.ts': { slow: true, reason: 'r' },
    'test/gone.test.ts': { slow: true, reason: 'r' },
    'test/entrypoints/cli.test.ts': { slow: true, reason: 'r' },
  });
  const plan = listPlan(['test/tiers.json'], { 'test/tiers.json': { base: baseTiers, work } });
  assert.equal(plan.widened, undefined);
  assert.deepEqual(plan.configuration, [{ name: 'test tiers', files: ['test/tiers.json'] }]);
  assert.deepEqual(decisions(plan), [
    ['types', 'not-applicable'],
    ['pointers', 'not-applicable'],
    ['random-order', 'periodic'],
    ['unit', 'not-applicable'],
    ['integration', 'affected test/entrypoints/cli.test.ts'],
    ['boundaries', 'not-applicable'],
    ['secrets', 'whole'],
  ]);
});

test('any added, removed or different key of an entry selects its test, reason and serial included; full and quarantine stay with the lanes', () => {
  const selected = (entry: Record<string, unknown>) =>
    decisions(
      listPlan(['test/tiers.json'], {
        'test/tiers.json': { base: baseTiers, work: tiers({ 'test/other.test.ts': entry, 'test/gone.test.ts': { slow: true, reason: 'r' } }) },
      }),
    )[3];
  for (const entry of [
    { slow: true, reason: 'another' },
    { slow: true, serial: true, reason: 'r' },
    { slow: true, full: true, reason: 'r' },
    { slow: true, quarantine: '#1', reason: 'r' },
    { slow: true, requires: ['systemd-user'], reason: 'r' },
  ])
    assert.deepEqual(selected(entry), ['unit', 'affected test/other.test.ts'], JSON.stringify(entry));
  for (const left of [{ quarantine: '#1' }, { full: true }]) {
    const freed = listPlan(['test/tiers.json'], { 'test/tiers.json': { base: tiers({ 'test/other.test.ts': { ...left, reason: 'r' } }), work: tiers({}) } });
    assert.deepEqual(decisions(freed)[3], ['unit', 'affected test/other.test.ts'], `${Object.keys(left)[0]} removed`);
  }
});

test('removing the entry of a deleted test selects nothing but the list checks and the rest of the change', () => {
  const work = tiers({ 'test/other.test.ts': { slow: true, reason: 'r' } });
  const alone = listPlan(['test/tiers.json'], { 'test/tiers.json': { base: baseTiers, work } });
  assert.deepEqual(
    alone.entries.filter(entry => entry.decision === 'run').map(entry => entry.check.id),
    ['secrets'],
  );
  const withSource = listPlan(['test/tiers.json', 'src/control/rules/a.ts'], { 'test/tiers.json': { base: baseTiers, work } });
  assert.equal(withSource.widened, undefined);
  assert.deepEqual(decisions(withSource)[4], ['integration', 'affected test/control/b.test.ts']);
});

test('a test list and another file in one change add their selections', () => {
  const work = tiers({
    'test/other.test.ts': { slow: true, reason: 'r' },
    'test/gone.test.ts': { slow: true, reason: 'r' },
    'test/entrypoints/cli.test.ts': { slow: true, reason: 'r' },
  });
  const plan = listPlan(['test/tiers.json', 'src/control/rules/a.ts'], { 'test/tiers.json': { base: baseTiers, work } });
  assert.deepEqual(decisions(plan)[4], ['integration', 'affected test/control/b.test.ts test/entrypoints/cli.test.ts']);
  assert.deepEqual(decisions(plan)[0], ['types', 'whole']);
});

test('a change to test/levels.json runs each moved test at its new level, with Context boundaries and Secrets', () => {
  const plan = listPlan(['test/levels.json'], { 'test/levels.json': { base: baseLevels, work: levels(['test/control/b.test.ts']) } }, file =>
    file === 'test/control/b.test.ts' ? 'unit' : 'integration',
  );
  assert.equal(plan.widened, undefined);
  assert.deepEqual(decisions(plan), [
    ['types', 'not-applicable'],
    ['pointers', 'not-applicable'],
    ['random-order', 'periodic'],
    ['unit', 'affected test/control/b.test.ts'],
    ['integration', 'affected test/other.test.ts'],
    ['boundaries', 'whole'],
    ['secrets', 'whole'],
  ]);
});

test('a test list whose base is missing or not valid JSON widens, naming the list', () => {
  for (const lists of [undefined, { 'test/tiers.json': { base: '{', work: baseTiers } }, { 'test/tiers.json': { base: '[]', work: baseTiers } }]) {
    const plan = listPlan(['test/tiers.json'], lists);
    assert.equal(plan.widened, 'impact unknown: test/tiers.json cannot be compared with the base', JSON.stringify(lists));
    assert.deepEqual(decisions(plan)[4], ['integration', 'whole test/control/b.test.ts test/entrypoints/cli.test.ts'], JSON.stringify(lists));
  }
});

test('the policy accepts changed-entries only in a scope of exactly one test list', () => {
  const raw = JSON.parse(JSON.stringify(listPolicy.raw));
  raw.scopedConfiguration.push({ name: 'runner', files: ['scripts/**'], checks: ['secrets'], tests: 'changed-entries' });
  raw.scopedConfiguration.push({ name: 'both', files: ['test/tiers.json', 'test/levels.json'], checks: [], tests: 'changed-entries' });
  raw.scopedConfiguration.push({ name: 'other mode', files: ['test/tiers.json'], checks: [], tests: 'everything' });
  assert.throws(
    () => parsePolicy(raw, 'x'),
    error =>
      /scopedConfiguration runner: changed-entries needs exactly one test list in files/.test(String(error)) &&
      /scopedConfiguration both: changed-entries needs exactly one test list in files/.test(String(error)) &&
      /every configuration scope needs a name/.test(String(error)),
  );
});

test('the test lists of the policy are the files of its changed-entries scopes', () => {
  assert.deepEqual(comparedLists(listPolicy), ['test/tiers.json', 'test/levels.json']);
  assert.deepEqual(comparedLists(scopedPolicy), []);
});

test('missing impact information widens: unplaced file, unresolved import, deleted module, unknown base', () => {
  assert.match(planValidation('change', policy, change(['src/sandbox/guest.sh']), g, tests, undefined).widened ?? '', /cannot place src\/sandbox\/guest.sh/);
  assert.match(
    planValidation('change', policy, change(['src/control/b.ts']), { ...g, unresolved: ['src/control/b.ts'] }, tests, undefined).widened ?? '',
    /cannot place an import/,
  );
  assert.match(planValidation('change', policy, change(['src/control/gone.ts'], ['src/control/gone.ts']), g, tests, undefined).widened ?? '', /deleted/);
  assert.match(planValidation('change', policy, { widened: 'base main does not resolve' }, g, tests, undefined).widened ?? '', /base main does not resolve/);
  assert.match(planValidation('change', policy, change(['src/control/b.ts']), undefined, tests, undefined).widened ?? '', /graph could not be built/);
});

test('a deleted file is never handed to a check, while its dependents still run', () => {
  const plan = planValidation(
    'change',
    policy,
    change(['test/other.test.ts'], ['test/other.test.ts']),
    g,
    tests.filter(t => t !== 'test/other.test.ts'),
    undefined,
  );
  const run = plan.entries.find(entry => entry.check.id === 'tests');
  assert.ok(run?.decision === 'not-applicable' || (run?.decision === 'run' && !run.files.includes('test/other.test.ts')));
});

test('a deleted test file affects only itself: the change does not widen and no other test is selected', () => {
  const remaining = tests.filter(t => t !== 'test/other.test.ts');
  const plan = planValidation('change', policy, change(['test/other.test.ts'], ['test/other.test.ts']), g, remaining, undefined);
  assert.equal(plan.widened, undefined);
  assert.deepEqual(plan.affected, ['test/other.test.ts']);
  assert.equal(plan.entries.find(entry => entry.check.id === 'tests')?.decision, 'not-applicable');
  const withSource = planValidation(
    'change',
    policy,
    change(['test/other.test.ts', 'src/control/rules/a.ts'], ['test/other.test.ts']),
    g,
    remaining,
    undefined,
  );
  assert.equal(withSource.widened, undefined);
  const run = withSource.entries.find(entry => entry.check.id === 'tests');
  assert.deepEqual(run?.decision === 'run' && run.files, ['test/control/b.test.ts']);
});

test('a deleted module that is not a test file still widens, also beside a deleted test file', () => {
  for (const gone of ['src/control/gone.ts', 'test/control/helper.ts', 'scripts/gone.ts']) {
    const plan = planValidation('change', policy, change(['test/other.test.ts', gone], ['test/other.test.ts', gone]), g, tests, undefined);
    assert.equal(plan.widened, `impact unknown: deleted modules have no place in the graph: ${gone}`, gone);
  }
});

test('integral validation runs every check, periodic ones included, over the whole input', () => {
  const plan = planValidation('integral', policy, change([]), g, tests, undefined);
  assert.ok(plan.entries.every(entry => entry.decision === 'run'));
  const run = plan.entries.find(entry => entry.check.id === 'tests');
  assert.deepEqual(run?.decision === 'run' && run.files, [...tests].sort());
});

test('a failed periodic check blocks a change that verifies files in its scope, and reports its last result', () => {
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'random-order': 'failed' } };
  const blocked = planValidation('change', policy, change(['src/control/rules/a.ts']), g, tests, integral);
  const entry = blocked.entries.find(item => item.check.id === 'random-order');
  assert.ok(entry?.decision === 'periodic' && entry.blocking && entry.last.outcome === 'failed');
  const independent = planValidation('change', policy, change(['docs/guide.md']), g, tests, integral);
  const other = independent.entries.find(item => item.check.id === 'random-order');
  assert.ok(other?.decision === 'periodic' && !other.blocking && other.last.outcome === 'failed');
});

// The estimate as the canonical change sentinel computes it: the static stage that already ran, then the selected tests over the lanes.
const lanes = (timings: Record<string, number>, cpus = 1) => ({ manifest: new Map(), sources: new Map(), cpus, timings, staticMs: 11_000, features: [] });

test('estimated cost: the static stage plus the selected tests spread over the lanes by their last times, not their serial sum', () => {
  const wide = planValidation('change', policy, change(['package.json']), g, tests, undefined);
  const timings = { 'test/control/b.test.ts': 30_000, 'test/other.test.ts': 20_000, 'test/entrypoints/cli.test.ts': 10_000 };
  assert.equal(estimatedSeconds(wide, tests, lanes(timings)), 11 + 30, 'one CPU, two lanes: the 30 s file on one lane, 20 s and 10 s on the other');
  const even = { 'test/control/b.test.ts': 20_000, 'test/other.test.ts': 20_000, 'test/entrypoints/cli.test.ts': 20_000 };
  assert.equal(estimatedSeconds(wide, tests, lanes(even, 2)), 11 + 20, 'two CPUs, three lanes: one file each');
  assert.equal(estimatedSeconds(wide, tests, lanes(even)), 11 + 40);
});

test('estimated cost: a test without a measured time costs its share of the declared cost of its check', () => {
  const plan = planValidation('change', policy, change(['src/control/rules/a.ts']), g, tests, undefined);
  assert.equal(estimatedSeconds(plan, tests, lanes({})), 11 + 60 / 3);
  const wide = planValidation('change', policy, change(['package.json']), g, tests, undefined);
  assert.equal(estimatedSeconds(wide, tests, lanes({ 'test/other.test.ts': 5_000 })), 11 + 20 + 5, 'two 20 s files on two lanes, 5 s after one');
});

test('estimated cost: the unit files run as batches, one per lane, each one unit of the lanes costing the sum of its files', () => {
  const units = ['test/u1.test.ts', 'test/u2.test.ts', 'test/u3.test.ts', 'test/u4.test.ts'];
  const all = ['test/control/b.test.ts', ...units];
  const wide = planValidation('change', policy, change(['package.json']), graph(Object.fromEntries(all.map(file => [file, []]))), all, undefined);
  const timings = Object.fromEntries([['test/control/b.test.ts', 6_000], ...units.map(file => [file, 3_000])]);
  const levelOf = (file: string) => (units.includes(file) ? ('unit' as const) : ('integration' as const));
  assert.equal(estimatedSeconds(wide, all, lanes(timings)), 11 + 9, 'one CPU, two lanes, a file each: 6 s + 3 s and 3 s + 3 s + 3 s');
  assert.equal(estimatedSeconds(wide, all, { ...lanes(timings), levelOf }), 11 + 12, 'two batches of 6 s beside the 6 s file: 6 s + 6 s on one lane');
  const overhead = { ...timings, 'batch overhead: unit': 2_000 };
  assert.equal(estimatedSeconds(wide, all, { ...lanes(overhead), levelOf }), 11 + 14, "each batch costs its group's last overhead: 8 s + 6 s");
});

test('estimated cost: the files of test/control run as batches too, and one that swaps a module costs its own unit of the lanes', () => {
  const control = ['test/control/c1.test.ts', 'test/control/c2.test.ts', 'test/control/c3.test.ts', 'test/control/c4.test.ts'];
  const all = ['test/x.test.ts', ...control];
  const wide = planValidation('change', policy, change(['package.json']), graph(Object.fromEntries(all.map(file => [file, []]))), all, undefined);
  const timings = Object.fromEntries([['test/x.test.ts', 6_000], ...control.map(file => [file, 3_000])]);
  assert.equal(estimatedSeconds(wide, all, lanes(timings)), 11 + 12, 'one CPU, two lanes: two batches of 6 s beside the 6 s file');
  // Written apart, so that the runner does not find a module swap in this file and keep it alone.
  const sources = new Map([['test/control/c1.test.ts', 'mock.' + "module('../../src/x.js', { namedExports: {} });"]]);
  assert.equal(estimatedSeconds(wide, all, { ...lanes(timings), sources }), 11 + 9, 'c1 and c3 alone, 3 s each, beside the 6 s batch and the 6 s file');
});

test('estimated cost: each scenario feature is one more unit of the lanes, and Dependency vulnerabilities runs alone before them', () => {
  const raw = JSON.parse(JSON.stringify(policy.raw));
  raw.checks.push(
    { id: 'e2e-tests', gate: 'E2E tests', tier: 'full', appliesTo: ['src/**'], scope: 'whole', cadence: 'change', costSeconds: 30 },
    {
      id: 'vulnerabilities',
      gate: 'Dependency vulnerabilities',
      tier: 'full',
      appliesTo: ['package.json'],
      scope: 'whole',
      cadence: 'change',
      costSeconds: 100,
    },
  );
  const withScenarios = parsePolicy(raw, 'x');
  const features = ['features/a.feature', 'features/b.feature'];
  const plan = planValidation('change', withScenarios, change(['src/control/rules/a.ts']), g, tests, undefined);
  const measured = { 'test/control/b.test.ts': 30_000, 'features/a.feature': 40_000, 'features/b.feature': 5_000 };
  assert.equal(estimatedSeconds(plan, tests, { ...lanes(measured), features }), 11 + 40, 'the 40 s feature alone, 30 s and 5 s on the other lane');
  assert.equal(
    estimatedSeconds(plan, tests, { ...lanes({ 'test/control/b.test.ts': 10_000 }), features }),
    11 + 15 + 10,
    'without a time, each feature its share of the declared 30 s',
  );
  const wide = planValidation('change', withScenarios, change(['package.json']), g, tests, undefined);
  const ones = { 'test/control/b.test.ts': 1_000, 'test/other.test.ts': 1_000, 'test/entrypoints/cli.test.ts': 1_000, 'features/a.feature': 1_000 };
  assert.equal(estimatedSeconds(wide, tests, { ...lanes(ones), features: ['features/a.feature'] }), 11 + 100 + 2);
});

test('estimated cost: the scenario features run in batches, one per lane, each one unit of the lanes costing the sum of its features', () => {
  const raw = JSON.parse(JSON.stringify(policy.raw));
  raw.checks.push({ id: 'e2e-tests', gate: 'E2E tests', tier: 'full', appliesTo: ['src/**'], scope: 'whole', cadence: 'change', costSeconds: 30 });
  const plan = planValidation('change', parsePolicy(raw, 'x'), change(['src/control/rules/a.ts']), g, tests, undefined);
  const features = ['features/a.feature', 'features/b.feature', 'features/c.feature', 'features/d.feature'];
  const measured = { 'test/control/b.test.ts': 10_000, ...Object.fromEntries(features.map(feature => [feature, 4_000])) };
  assert.equal(estimatedSeconds(plan, tests, { ...lanes(measured), features }), 11 + 16, 'one CPU, two lanes: the 10 s file, then two batches of 8 s');
  const overhead = { ...measured, 'batch overhead: features': 3_000 };
  assert.equal(estimatedSeconds(plan, tests, { ...lanes(overhead), features }), 11 + 21, 'each Cucumber run costs the last overhead of a run: 11 s + 10 s');
});

test('estimated cost: the Go tests run alone after the lanes, at their declared cost', () => {
  const raw = JSON.parse(JSON.stringify(policy.raw));
  raw.checks.push({ id: 'go-tests', gate: 'Integration tests', tier: 'full', appliesTo: ['agent/**'], scope: 'whole', cadence: 'change', costSeconds: 15 });
  raw.scopedConfiguration = [{ name: 'factory agent', files: ['agent/**'], checks: ['go-tests'], tests: [] }];
  const withGo = parsePolicy(raw, 'x');
  const plan = planValidation('change', withGo, change(['agent/doctor/doctor.go']), g, tests, undefined);
  assert.equal(estimatedSeconds(plan, tests, lanes({})), 11 + 15);
});
test('equivalent changes under the same policy give the same plan; the plan records the policy version', () => {
  const a = planValidation('change', policy, change(['src/control/rules/a.ts', 'docs/x.md']), g, tests, undefined);
  const b = planValidation('change', policy, change(['docs/x.md', 'src/control/rules/a.ts']), g, tests, undefined);
  assert.deepEqual(JSON.stringify(a), JSON.stringify(b));
  assert.match(a.policyVersion, /^1\+sha256:[0-9a-f]{12}$/);
});

test('the policy is validated: unknown keys, a periodic check without cron or risk, or a missing gate fail', () => {
  assert.throws(() => parsePolicy({ ...JSON.parse(JSON.stringify(policy.raw)), extra: 1 }, 'x'), /unknown top-level key "extra"/);
  const periodic = JSON.parse(JSON.stringify(policy.raw));
  delete periodic.checks[3].cron;
  assert.throws(() => parsePolicy(periodic, 'x'), /random-order: a periodic check needs cron, protectionBetweenRuns and residualRisk/);
  const gateless = JSON.parse(JSON.stringify(policy.raw));
  delete gateless.checks[0].gate;
  assert.throws(() => parsePolicy(gateless, 'x'), /types: needs gate/);
});

const leveled = (() => {
  const raw = JSON.parse(JSON.stringify(policy.raw));
  raw.checks.splice(
    2,
    1,
    {
      id: 'unit-tests',
      gate: 'Unit tests',
      tier: 'fast',
      level: 'unit',
      appliesTo: ['src/**', 'test/**'],
      scope: 'affected-tests',
      cadence: 'change',
      costSeconds: 6,
    },
    {
      id: 'integration-tests',
      gate: 'Integration tests',
      tier: 'full',
      level: 'integration',
      appliesTo: ['src/**', 'test/**'],
      scope: 'affected-tests',
      cadence: 'change',
      costSeconds: 60,
    },
  );
  return parsePolicy(raw, 'x');
})();
const levelOf = (file: string) => (file === 'test/control/b.test.ts' || file === 'test/other.test.ts' ? ('unit' as const) : ('integration' as const));
const filesOf = (plan: ReturnType<typeof planValidation>, id: string) => {
  const entry = plan.entries.find(item => item.check.id === id);
  return entry?.decision === 'run' ? entry.files : entry?.decision;
};

test('a level is unit or integration; a level-bound tests check selects only the affected tests of its level', () => {
  assert.equal(leveled.checks[2]!.level, 'unit');
  const raw = JSON.parse(JSON.stringify(leveled.raw));
  assert.throws(() => parsePolicy({ ...raw, checks: [{ ...raw.checks[2], level: 'e2e' }] }, 'x'), /unit-tests: level must be unit or integration/);
  const plan = planValidation('change', leveled, change(['src/control/rules/a.ts']), g, tests, undefined, levelOf);
  assert.deepEqual(filesOf(plan, 'unit-tests'), ['test/control/b.test.ts']);
  assert.equal(filesOf(plan, 'integration-tests'), 'not-applicable');
  const widened = planValidation('change', leveled, change(['package.json']), g, tests, undefined, levelOf);
  assert.deepEqual(filesOf(widened, 'unit-tests'), ['test/control/b.test.ts', 'test/other.test.ts']);
  assert.deepEqual(filesOf(widened, 'integration-tests'), ['test/entrypoints/cli.test.ts']);
  const integral = planValidation('integral', leveled, change([]), g, tests, undefined, levelOf);
  assert.deepEqual(filesOf(integral, 'unit-tests'), ['test/control/b.test.ts', 'test/other.test.ts']);
});

test("estimated cost: a test without a measured time costs its share of its own level's check", () => {
  const plan = planValidation('change', leveled, change(['package.json']), g, tests, undefined, levelOf);
  assert.equal(estimatedSeconds(plan, tests, { ...lanes({}), levelOf }), 11 + 60, 'the integration file 60 / 1 alone');
  assert.equal(
    estimatedSeconds(plan, tests, { ...lanes({ 'test/entrypoints/cli.test.ts': 1_000 }), levelOf }),
    11 + 3 + 1,
    'each unit file 6 / 2, one per lane, the measured 1 s after one',
  );
});

// Composition tests: a test that runs a composition root (src/entrypoints/*) as a process is selected by a change under src/entrypoints/
// in that root's import closure; the rest of the closure is left to integral validation.
const roots = graph({
  'src/entrypoints/cli.ts': ['src/control/b.ts'],
  'src/entrypoints/worker.ts': ['src/workers/w.ts', 'src/entrypoints/wiring.ts'],
  'src/entrypoints/wiring.ts': [],
  'src/control/b.ts': ['src/control/rules/a.ts'],
  'src/control/rules/a.ts': [],
  'src/workers/w.ts': [],
  'src/other.ts': [],
  'test/workers/cli.test.ts': [],
  'test/workers/via-fixture.test.ts': ['test/workers/cli-fixture.ts'],
  'test/workers/cli-fixture.ts': ['src/other.ts'],
  'test/workers/dynamic.test.ts': [],
  'test/workers/both.test.ts': [],
  'test/workers/reads.test.ts': [],
  'test/entrypoints/imports.test.ts': ['src/entrypoints/cli.ts'],
  'test/control/crash.test.ts': [],
  'test/control/crash-child.ts': ['src/other.ts'],
});
const sources = new Map(
  Object.entries({
    'test/workers/cli.test.ts': "spawn(process.execPath, [resolve('dist/src/entrypoints/cli.js'), 'run']);",
    'test/workers/via-fixture.test.ts': "import { runCli } from './cli-fixture.js';",
    'test/workers/cli-fixture.ts': "export const runCli = () => fork(new URL('../../src/entrypoints/cli.js', import.meta.url));",
    'test/workers/dynamic.test.ts': 'fork(`dist/src/entrypoints/${name}.js`);',
    'test/workers/both.test.ts': "fork('dist/src/entrypoints/cli.js'); fork('dist/src/entrypoints/worker.js');",
    'test/workers/reads.test.ts': "readFileSync('src/entrypoints/worker.ts', 'utf8');",
    'test/entrypoints/imports.test.ts': "import { run } from '../../src/entrypoints/cli.js';\nconst { x } = await import('../../src/entrypoints/cli.js');",
    'test/control/crash.test.ts': "spawn(process.execPath, [fileURLToPath(new URL('./crash-child.js', import.meta.url))]);",
    'test/control/crash-child.ts': "import { other } from '../../src/other.js';",
  }),
);
const rootTests = [...sources.keys()].filter(file => file.endsWith('.test.ts'));
const selected = (files: string[]) =>
  filesOf(planValidation('change', policy, change(files), roots, rootTests, undefined, undefined, sources), 'tests') as string[];

test('a test that runs an entrypoint, itself or through an imported fixture, is a composition test of that entrypoint', () => {
  assert.deepEqual(classifyComposition('test/workers/cli.test.ts', sources, roots.edges), {
    entrypoints: ['src/entrypoints/cli.ts'],
    unresolved: false,
    reads: [],
  });
  assert.deepEqual(classifyComposition('test/workers/via-fixture.test.ts', sources, roots.edges), {
    entrypoints: ['src/entrypoints/cli.ts'],
    unresolved: false,
    reads: [],
  });
  assert.deepEqual(classifyComposition('test/workers/both.test.ts', sources, roots.edges).entrypoints, ['src/entrypoints/cli.ts', 'src/entrypoints/worker.ts']);
});

test('an entrypoint path built at run time cannot be resolved: the test is a composition test of every source', () => {
  assert.deepEqual(classifyComposition('test/workers/dynamic.test.ts', sources, roots.edges), { entrypoints: [], unresolved: true, reads: [] });
});

test('importing an entrypoint, statically or dynamically, is not running it; naming its source reads it as data', () => {
  assert.deepEqual(classifyComposition('test/entrypoints/imports.test.ts', sources, roots.edges), { entrypoints: [], unresolved: false, reads: [] });
  assert.deepEqual(classifyComposition('test/workers/reads.test.ts', sources, roots.edges), {
    entrypoints: [],
    unresolved: false,
    reads: ['src/entrypoints/worker.ts'],
  });
});

test('a composition test is selected by a change under src/entrypoints/ in the closure of a root it runs; the union for several', () => {
  assert.deepEqual(selected(['src/entrypoints/wiring.ts']), ['test/workers/both.test.ts', 'test/workers/dynamic.test.ts']);
  assert.deepEqual(selected(['src/entrypoints/cli.ts']), [
    'test/entrypoints/imports.test.ts',
    'test/workers/both.test.ts',
    'test/workers/cli.test.ts',
    'test/workers/dynamic.test.ts',
    'test/workers/via-fixture.test.ts',
  ]);
});

test('a change in the closure of a root, outside src/entrypoints/, leaves its composition tests to integral validation', () => {
  assert.deepEqual(selected(['src/workers/w.ts']), ['test/workers/dynamic.test.ts']);
  assert.deepEqual(selected(['src/control/rules/a.ts']), ['test/entrypoints/imports.test.ts', 'test/workers/dynamic.test.ts']);
});

test('a test that cannot resolve the entrypoint it runs is selected by any change under src/', () => {
  for (const file of ['src/other.ts', 'src/workers/w.ts', 'src/entrypoints/wiring.ts'])
    assert.ok(selected([file]).includes('test/workers/dynamic.test.ts'), file);
});

test('a test that only reads an entrypoint as data is selected when that file changes, never by its closure', () => {
  assert.deepEqual(selected(['src/entrypoints/worker.ts']), ['test/workers/both.test.ts', 'test/workers/dynamic.test.ts', 'test/workers/reads.test.ts']);
  assert.ok(!selected(['src/workers/w.ts']).includes('test/workers/reads.test.ts'));
});

test('a test that runs no entrypoint, even under test/entrypoints/, is selected only by the import graph', () => {
  assert.equal(selected(['src/other.ts']).toString(), ['test/control/crash.test.ts', 'test/workers/dynamic.test.ts'].toString());
  assert.equal(selected(['src/workers/w.ts']).includes('test/entrypoints/imports.test.ts'), false);
});

test('a composition test is not selected by its own imports: what it reaches only through them is left to integral validation', () => {
  assert.ok(!selected(['src/other.ts']).includes('test/workers/via-fixture.test.ts'), 'reached only through its fixture');
  const plan = planValidation('change', policy, change(['src/other.ts']), roots, rootTests, undefined, undefined, sources);
  assert.deepEqual(
    plan.composition?.find(item => item.test === 'test/workers/via-fixture.test.ts'),
    { test: 'test/workers/via-fixture.test.ts', entrypoints: ['src/entrypoints/cli.ts'], deferred: { reason: 'imports', file: 'src/other.ts' } },
  );
});

test('a change to a composition test or to a test module it imports or runs selects it', () => {
  assert.ok(selected(['test/workers/cli-fixture.ts']).includes('test/workers/via-fixture.test.ts'));
  assert.ok(selected(['test/workers/cli.test.ts']).includes('test/workers/cli.test.ts'));
  const plan = planValidation('change', policy, change(['test/workers/cli-fixture.ts']), roots, rootTests, undefined, undefined, sources);
  assert.deepEqual(plan.composition?.find(item => item.test === 'test/workers/via-fixture.test.ts')?.trigger, {
    reason: 'own-test',
    file: 'test/workers/cli-fixture.ts',
  });
});

// A case of a composition test that runs no root proves something by import, which no change selects it for: the scan points it out.
const caseSources = new Map(
  Object.entries({
    'test/workers/cases.test.ts': [
      "import { runCli } from './cli-fixture.js';",
      "import { parse } from '../../src/other.js';",
      '',
      "const cli = resolve('dist/src/entrypoints/cli.js');",
      'async function started(',
      '  options = {},',
      '): Promise<number> {',
      "  return spawn(process.execPath, ['--import', hooks, cli, 'run']);",
      '}',
      "test('the root answers', async () => {",
      '  assert.equal(await started(), 0);',
      '});',
      'const listed = async (file: string) =>',
      '  (await read(file))',
      "    .split('\\n');",
      "test('the listing alone', async () => {",
      "  await listed('x');",
      '});',
      "test('the fixture runs it', () => runCli());",
      '',
      "suite('by import', () => {",
      '  test(',
      "    'the parser alone',",
      '    () => {',
      "      assert.equal(parse('x'), 'x');",
      '    },',
      '  );',
      "  it('the cli path itself', () => {",
      "    fork('dist/src/entrypoints/cli.js');",
      '  });',
      '});',
    ].join('\n'),
    'test/workers/cli-fixture.ts': "export const runCli = () => fork(new URL('../../src/entrypoints/cli.js', import.meta.url));",
    'test/workers/hooked.test.ts': ["before(() => fork('dist/src/entrypoints/cli.js'));", "test('reads the state the root left', () => {});"].join('\n'),
  }),
);
const caseEdges = new Map([
  ['test/workers/cases.test.ts', ['test/workers/cli-fixture.ts', 'src/other.ts']],
  ['test/workers/cli-fixture.ts', []],
  ['test/workers/hooked.test.ts', []],
]);

const caseGraph: Graph = { edges: new Map([...roots.edges, ...caseEdges]), unresolved: [] };

test('the scan names each case of a composition test that runs no root, itself or through a helper or fixture', () => {
  assert.deepEqual(casesWithoutRoot('test/workers/cases.test.ts', caseSources, caseEdges), ['the listing alone', 'the parser alone']);
  assert.deepEqual(casesWithoutRoot('test/workers/hooked.test.ts', caseSources, caseEdges), [], 'a hook that runs a root runs it for every case');
});

test('a change to a composition test points out its cases that run no root, without failing', () => {
  const plan = planValidation(
    'change',
    policy,
    change(['test/workers/cases.test.ts']),
    caseGraph,
    ['test/workers/cases.test.ts'],
    undefined,
    undefined,
    caseSources,
  );
  assert.deepEqual(plan.composition?.[0]?.casesWithoutRoot, ['the listing alone', 'the parser alone']);
  const untouched = planValidation(
    'change',
    policy,
    change(['src/entrypoints/cli.ts']),
    caseGraph,
    ['test/workers/cases.test.ts'],
    undefined,
    undefined,
    caseSources,
  );
  assert.equal(untouched.composition?.[0]?.casesWithoutRoot, undefined, 'only a change to its own test code points them out');
});

test('a failed night blocks a change that reaches a composition test only through its imports', () => {
  const nightly = parsePolicy(
    {
      ...(policy.raw as Record<string, unknown>),
      checks: [
        ...(policy.raw as { checks: Record<string, unknown>[] }).checks.filter(check => check.id !== 'random-order'),
        {
          ...(policy.raw as { checks: Record<string, unknown>[] }).checks.find(check => check.id === 'random-order'),
          appliesTo: ['test/workers/via-fixture.test.ts'],
        },
      ],
    },
    'composition night text',
  );
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'random-order': 'failed' } };
  const blocking = (files: string[]) => {
    const entry = planValidation('change', nightly, change(files), roots, rootTests, integral, undefined, sources).entries.find(
      item => item.check.id === 'random-order',
    );
    return entry?.decision === 'periodic' && entry.blocking;
  };
  assert.equal(blocking(['src/other.ts']), true);
  assert.equal(blocking(['src/workers/w.ts']), false);
});

test('the plan says, per composition test, which change under src/entrypoints/ selected it, or which change it was left to integral validation for', () => {
  const plan = planValidation('change', policy, change(['src/control/b.ts', 'src/entrypoints/wiring.ts']), roots, rootTests, undefined, undefined, sources);
  assert.deepEqual(plan.composition, [
    {
      test: 'test/workers/both.test.ts',
      entrypoints: ['src/entrypoints/cli.ts', 'src/entrypoints/worker.ts'],
      trigger: { reason: 'root', entrypoint: 'src/entrypoints/worker.ts', file: 'src/entrypoints/wiring.ts' },
    },
    {
      test: 'test/workers/cli.test.ts',
      entrypoints: ['src/entrypoints/cli.ts'],
      deferred: { reason: 'root-closure', entrypoint: 'src/entrypoints/cli.ts', file: 'src/control/b.ts' },
    },
    { test: 'test/workers/dynamic.test.ts', entrypoints: 'unresolved', trigger: { reason: 'unresolved', file: 'src/control/b.ts' } },
    {
      test: 'test/workers/via-fixture.test.ts',
      entrypoints: ['src/entrypoints/cli.ts'],
      deferred: { reason: 'root-closure', entrypoint: 'src/entrypoints/cli.ts', file: 'src/control/b.ts' },
    },
  ]);
  const untouched = planValidation('change', policy, change(['src/other.ts']), roots, rootTests, undefined, undefined, sources);
  assert.deepEqual(
    untouched.composition?.find(item => item.test === 'test/workers/cli.test.ts'),
    { test: 'test/workers/cli.test.ts', entrypoints: ['src/entrypoints/cli.ts'] },
  );
});

test('a test module a test runs as a process counts as imported by it: the test depends on what that module imports', () => {
  assert.ok(selected(['src/other.ts']).includes('test/control/crash.test.ts'));
  assert.ok(!selected(['src/workers/w.ts']).includes('test/control/crash.test.ts'));
  assert.deepEqual(classifyComposition('test/control/crash.test.ts', sources, roots.edges), { entrypoints: [], unresolved: false, reads: [] });
});

// A family of test files declared by the policy (familyRoots): only integral validation runs it; validation by change reports its last
// integral outcome, and the closure of its roots decides only whether a failed night blocks the change.
const familyPolicy = parsePolicy(
  {
    ...(policy.raw as Record<string, unknown>),
    checks: [
      ...(policy.raw as { checks: unknown[] }).checks,
      {
        id: 'release-family',
        gate: 'Tests',
        tier: 'full',
        appliesTo: ['test/entrypoints/release-artifact.test.ts'],
        familyRoots: ['src/entrypoints/release-build.ts', 'src/entrypoints/release.ts'],
        scope: 'whole',
        cadence: 'periodic',
        cron: '30 3 * * *',
        protectionBetweenRuns: 'p',
        residualRisk: 'r',
        costSeconds: 50,
      },
    ],
  },
  'family policy text',
);
const packaging = graph({
  'src/entrypoints/cli.ts': ['src/control/b.ts'],
  'src/entrypoints/release-build.ts': ['src/packaging/p.ts'],
  'src/entrypoints/release.ts': [],
  'src/packaging/p.ts': [],
  'src/control/b.ts': [],
  'test/entrypoints/release-artifact.test.ts': ['src/entrypoints/release-build.ts', 'test/entrypoints/release-fixture.ts'],
  'test/entrypoints/release-fixture.ts': [],
  'test/control/b.test.ts': ['src/control/b.ts'],
  'test/other.test.ts': [],
});
const packagingSources = new Map([
  ['test/entrypoints/release-artifact.test.ts', "spawnSync(join(root, 'releases', id, 'dist/src/entrypoints/cli.js'));"],
  ['test/entrypoints/release-fixture.ts', ''],
  ['test/control/b.test.ts', ''],
  ['test/other.test.ts', ''],
]);
const packagingTests = ['test/entrypoints/release-artifact.test.ts', 'test/control/b.test.ts', 'test/other.test.ts'];
const familyPlan = (files: string[], integral?: IntegralRecord) =>
  planValidation('change', familyPolicy, change(files), packaging, packagingTests, integral, undefined, packagingSources);

test('validation by change never runs a declared family: not by its roots, its own test modules, nor widening', () => {
  assert.deepEqual(filesOf(familyPlan(['src/control/b.ts']), 'tests'), ['test/control/b.test.ts'], 'a composition test of cli.ts');
  assert.equal(filesOf(familyPlan(['src/packaging/p.ts']), 'tests'), 'not-applicable');
  assert.equal(filesOf(familyPlan(['src/entrypoints/release.ts']), 'tests'), 'not-applicable');
  assert.equal(filesOf(familyPlan(['test/entrypoints/release-fixture.ts']), 'tests'), 'not-applicable');
  assert.equal(filesOf(familyPlan(['test/entrypoints/release-artifact.test.ts']), 'tests'), 'not-applicable');
  for (const shared of ['package.json', 'scripts/test-runner/runner.ts'])
    assert.deepEqual(filesOf(familyPlan([shared]), 'tests'), ['test/control/b.test.ts', 'test/other.test.ts'], shared);
  for (const files of [['src/packaging/p.ts'], ['package.json']]) assert.equal(filesOf(familyPlan(files), 'release-family'), 'periodic', files[0]);
});

test('a failed family check blocks a change that affects the family, even when it leaves the family to the night, and no other', () => {
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'release-family': 'failed' } };
  const blocking = (files: string[]) => {
    const entry = familyPlan(files, integral).entries.find(item => item.check.id === 'release-family');
    return entry?.decision === 'periodic' && entry.blocking;
  };
  assert.equal(blocking(['src/control/b.ts']), true, 'a composition test of the family reached outside src/entrypoints/');
  assert.equal(blocking(['src/packaging/p.ts']), true);
  assert.equal(blocking(['src/entrypoints/release.ts']), true, 'the change touches the closure of its roots');
  assert.equal(blocking(['package.json']), true, 'a widened change reaches every family');
  assert.equal(blocking(['test/other.test.ts']), false);
});

// A family of scenarios (a feature and the step module that runs it) has no test file: its own check runs it when the change reaches it.
const scenarioPolicy = parsePolicy(
  {
    ...(familyPolicy.raw as Record<string, unknown>),
    scenarios: ['features/**/*.feature'],
    checks: [
      ...(familyPolicy.raw as { checks: Record<string, unknown>[] }).checks,
      {
        ...(familyPolicy.raw as { checks: Record<string, unknown>[] }).checks.find(check => check.id === 'release-family'),
        id: 'e2e-release',
        appliesTo: ['features/release.feature', 'test/e2e/release-steps.ts'],
      },
    ],
  },
  'scenario family policy text',
);
const scenarioGraph = graph({
  ...Object.fromEntries(packaging.edges),
  'test/e2e/release-steps.ts': ['test/entrypoints/release-fixture.ts'],
});
const scenarioEntry = (files: string[], integral?: IntegralRecord) =>
  planValidation('change', scenarioPolicy, change(files), scenarioGraph, packagingTests, integral, undefined, packagingSources).entries.find(
    entry => entry.check.id === 'e2e-release',
  );

test('validation by change never runs a family of scenarios; a failed night blocks a change that reaches its roots, feature or steps', () => {
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'e2e-release': 'failed' } };
  for (const files of [
    ['src/packaging/p.ts'],
    ['features/release.feature'],
    ['test/e2e/release-steps.ts'],
    ['test/entrypoints/release-fixture.ts'],
    ['package.json'],
  ]) {
    const entry = scenarioEntry(files, integral);
    assert.equal(entry?.decision === 'periodic' && entry.blocking, true, files[0]);
  }
  const free = scenarioEntry(['test/other.test.ts'], integral);
  assert.equal(free?.decision === 'periodic' && free.blocking, false);
});

test('a change that reaches no member of a family of scenarios reports its last integral outcome and builds nothing', () => {
  const integral: IntegralRecord = { policyVersion: 'v', commit: 'c', finishedAt: 't', checks: { 'e2e-release': 'passed' } };
  const entry = scenarioEntry(['src/control/b.ts'], integral);
  assert.equal(entry?.decision, 'periodic');
  assert.equal(entry?.decision === 'periodic' && entry.last.outcome, 'passed');
});

test('integral validation runs the family check; the policy refuses family roots on a check that is not periodic', () => {
  const plan = planValidation('integral', familyPolicy, change([]), packaging, packagingTests, undefined);
  assert.equal(plan.entries.find(entry => entry.check.id === 'release-family')?.decision, 'run');
  const raw = JSON.parse(JSON.stringify(familyPolicy.raw));
  raw.checks.find((check: { id: string }) => check.id === 'tests').familyRoots = ['src/entrypoints/release.ts'];
  assert.throws(() => parsePolicy(raw, 'x'), /tests: familyRoots belong to a periodic check/);
});

test('the plan names the test files the change edits itself, and none when the change widens', () => {
  const edited = (files: string[], deleted: string[] = []) => planValidation('change', policy, change(files, deleted), g, tests, undefined).editedTests;
  assert.deepEqual(edited(['test/other.test.ts', 'src/control/b.ts']), ['test/other.test.ts'], 'a changed source file is not a test file the change edits');
  assert.deepEqual(
    edited(['test/control/b.test.ts', 'test/other.test.ts'], ['test/other.test.ts']),
    ['test/control/b.test.ts'],
    'a deleted test file is not one the change edits',
  );
  assert.deepEqual(edited(['test/other.test.ts', 'test/control/b.test.ts']), ['test/control/b.test.ts', 'test/other.test.ts'], 'named by path');
  assert.deepEqual(edited(['package.json', 'test/other.test.ts']), [], 'a widened selection runs no full file, so it names none');
  assert.equal(planValidation('integral', policy, change([]), g, tests, undefined).editedTests, undefined, 'integral validation runs every file anyway');
});

// Source read as data: a test (or a local test module it imports or runs) that names a src/**/*.ts path outside an import specifier
// depends on that file; one whose local closure walks the src directory depends on every src/**/*.ts. Any test folder, not only
// test/architecture/.
const readers = graph({
  'src/platform/github/index.ts': ['src/contracts/index.ts'],
  'src/contracts/index.ts': [],
  'src/workers/w.ts': [],
  'src/other.ts': [],
  'test/architecture/publication-boundary.test.ts': ['test/architecture/source-text.ts'],
  'test/architecture/source-text.ts': [],
  'test/workers/source-shape.test.ts': ['test/workers/source-fixture.ts'],
  'test/workers/source-fixture.ts': [],
  'test/runner/fixture-tree.test.ts': [],
  'test/workers/unrelated.test.ts': ['src/other.ts'],
});
const readerSources = new Map(
  Object.entries({
    'test/architecture/publication-boundary.test.ts': [
      "import { sourceShape } from './source-text.js';",
      "async function sources(directory = 'src') {",
      '  for (const entry of await readdir(directory, { withFileTypes: true })) result.push(entry);',
      '}',
    ].join('\n'),
    'test/architecture/source-text.ts': 'export const sourceShape = (text: string) => text;',
    'test/workers/source-shape.test.ts': "import { workerSource } from './source-fixture.js';",
    'test/workers/source-fixture.ts': "export const workerSource = () => readFile('src/workers/w.ts', 'utf8');",
    'test/runner/fixture-tree.test.ts': "await mkdir(join(fixture.root, 'src')); await readdir(join(fixture.root, 'src'));",
    'test/workers/unrelated.test.ts': "import { other } from '../../src/other.ts';",
  }),
);
const readerTests = [...readerSources.keys()].filter(file => file.endsWith('.test.ts'));
const readersSelected = (files: string[]) =>
  filesOf(planValidation('change', policy, change(files), readers, readerTests, undefined, undefined, readerSources), 'tests') as string[];

test('a change to the GitHub client selects the architecture test that walks src as text, which imports none of it', () => {
  assert.ok(readersSelected(['src/platform/github/index.ts']).includes('test/architecture/publication-boundary.test.ts'));
});

test('a test that walks the src directory is selected by a change to any src/**/*.ts', () => {
  for (const file of ['src/contracts/index.ts', 'src/workers/w.ts', 'src/other.ts'])
    assert.ok(readersSelected([file]).includes('test/architecture/publication-boundary.test.ts'), file);
  assert.ok(!readersSelected(['test/workers/unrelated.test.ts']).includes('test/architecture/publication-boundary.test.ts'));
});

test('a src/**/*.ts path a test module names as data selects the test that imports it when that file changes, and only then', () => {
  assert.deepEqual(readersSelected(['src/workers/w.ts']), ['test/architecture/publication-boundary.test.ts', 'test/workers/source-shape.test.ts']);
  assert.ok(!readersSelected(['src/other.ts']).includes('test/workers/source-shape.test.ts'));
});

test('a src directory under another root is not the source tree, and an import specifier is no read', () => {
  assert.deepEqual(sourceReads('test/runner/fixture-tree.test.ts', readerSources, readers.edges), { files: [], tree: false });
  assert.deepEqual(sourceReads('test/workers/unrelated.test.ts', readerSources, readers.edges), { files: [], tree: false });
  assert.deepEqual(sourceReads('test/workers/source-shape.test.ts', readerSources, readers.edges), { files: ['src/workers/w.ts'], tree: false });
  assert.deepEqual(readersSelected(['src/contracts/index.ts']), ['test/architecture/publication-boundary.test.ts']);
});

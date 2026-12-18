import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cruiseUnreadable, impureUnits, readCruise } from '../../scripts/test-runner/architecture.ts';
import { dependents, gateOf, parsePolicy } from '../../scripts/test-runner/selection.ts';

const dep = (resolved: string, extra: Record<string, boolean> = {}) => ({ resolved, couldNotResolve: false, coreModule: false, followable: true, ...extra });

test('the graph keeps project modules and their project imports; unresolvable imports are recorded, not dropped', () => {
  const { graph, violations } = readCruise(
    JSON.stringify({
      modules: [
        { source: 'src/a.ts', dependencies: [dep('src/b.ts'), dep('node:fs', { coreModule: true }), dep('node_modules/yaml/dist/index.js')] },
        { source: 'src/b.ts', dependencies: [dep('#factory-pi', { couldNotResolve: true })] },
        { source: 'node_modules/yaml/dist/index.js', dependencies: [] },
      ],
      summary: { violations: [{ rule: { name: 'zone:records' }, from: 'src/records/x.ts', to: 'src/control/y.ts' }], error: 1 },
    }),
  );
  assert.deepEqual(
    [...graph.edges],
    [
      ['src/a.ts', ['src/b.ts']],
      ['src/b.ts', []],
    ],
  );
  assert.deepEqual(graph.unresolved, ['src/b.ts']);
  assert.deepEqual(violations, [{ rule: 'zone:records', from: 'src/records/x.ts', to: 'src/control/y.ts' }]);
});

test('a change selects through value imports only: a test reached only by type imports is not selected, a mixed import still is', () => {
  // dependency-cruiser 18 marks an `import type` local, type-only and import; `import type { T }` beside `import { v }` of the same
  // module are two dependencies, and only the first is type-only.
  const local = (resolved: string, dependencyTypes: string[]) => ({ ...dep(resolved), module: resolved, dependencyTypes });
  const { graph } = readCruise(
    JSON.stringify({
      modules: [
        { source: 'test/types.test.ts', dependencies: [local('src/types-only.ts', ['local', 'type-only', 'import'])] },
        { source: 'test/value.test.ts', dependencies: [local('src/value.ts', ['local', 'import'])] },
        {
          source: 'test/mixed.test.ts',
          dependencies: [local('src/mixed.ts', ['local', 'type-only', 'import']), local('src/mixed.ts', ['local', 'import'])],
        },
        { source: 'src/types-only.ts', dependencies: [] },
        { source: 'src/value.ts', dependencies: [] },
        { source: 'src/mixed.ts', dependencies: [] },
      ],
      summary: { violations: [], error: 0 },
    }),
  );
  assert.deepEqual(dependents(['src/types-only.ts'], graph.edges), []);
  assert.deepEqual(dependents(['src/value.ts'], graph.edges), ['test/value.test.ts']);
  assert.deepEqual(dependents(['src/mixed.ts'], graph.edges), ['test/mixed.test.ts']);
});

test('a non-cruise document is refused rather than read as an empty graph', () => {
  assert.throws(() => readCruise('{"modules": "x"}'), /not a dependency-cruiser JSON result/);
});

const refusal = (output: string) => {
  try {
    readCruise(output);
  } catch (error) {
    return error;
  }
  return assert.fail('the cruise was read');
};

test('a cruise that is not valid JSON is reported with the parse error, the exit and the error dependency-cruiser printed', () => {
  const stderr =
    '\n<--- Last few GCs --->\n[1:0x2] 2636 ms: Mark-Compact\nFATAL ERROR: Reached heap limit\n----- Native stack trace -----\n 1: 0x931db0 [node]\n';
  const finding = cruiseUnreadable(refusal('{"modules": [{"source": "src/a.ts"'), 134, stderr);
  assert.equal(finding.rule, 'cruise-unreadable');
  assert.match(finding.location, /JSON.*; dependency-cruiser exit 134: FATAL ERROR: Reached heap limit$/);
  assert.doesNotMatch(finding.location, /\.dependency-cruiser\.cjs/);
});

test('an unreadable cruise names the configuration only when dependency-cruiser blames it; a killed one that printed nothing says so', () => {
  const blamed = cruiseUnreadable(refusal(''), 1, "\n  ERROR: Can't open config file '.dependency-cruiser.cjs' for reading. Does it exist?\n         - hint\n");
  assert.match(blamed.location, /exit 1: ERROR: Can't open config file '\.dependency-cruiser\.cjs' for reading\. Does it exist\?$/);
  assert.match(cruiseUnreadable(refusal(''), null, '').location, /dependency-cruiser killed: nothing on stderr$/);
});

test('findings are attributed to their quality gate by rule prefix, longest prefix first', () => {
  const policy = parsePolicy(
    {
      version: 1,
      budgetSeconds: 1,
      base: 'main',
      core: [],
      sharedConfiguration: [],
      documentation: [],
      checks: [
        {
          id: 'boundaries',
          gate: 'Context boundaries',
          tier: 'fast',
          appliesTo: ['**'],
          scope: 'whole',
          cadence: 'change',
          costSeconds: 1,
          gateByRule: { 'pure-rules': 'Dependency rule', 'no-cycles': 'Static metrics' },
        },
      ],
    },
    '',
  );
  const check = policy.checks[0]!;
  assert.equal(gateOf(check, 'pure-rules-imports'), 'Dependency rule');
  assert.equal(gateOf(check, 'no-cycles'), 'Static metrics');
  assert.equal(gateOf(check, 'zone:control'), 'Context boundaries');
});

test('a declared unit test may reach no runtime I/O: direct or transitive, type-only imports excepted, unresolvable counted', () => {
  const io = (module: string) => ({ module, resolved: module, couldNotResolve: false, coreModule: true, followable: false, dependencyTypes: ['core'] });
  const local = (resolved: string, types = ['local', 'import']) => ({ ...dep(resolved), module: resolved, dependencyTypes: types });
  const output = JSON.stringify({
    modules: [
      { source: 'test/pure.test.ts', dependencies: [local('src/rules.ts'), local('src/store.ts', ['local', 'type-only']), io('node:assert/strict')] },
      { source: 'test/leaky.test.ts', dependencies: [local('src/rules.ts'), local('src/index.ts')] },
      { source: 'test/direct.test.ts', dependencies: [io('node:child_process')] },
      { source: 'test/package.test.ts', dependencies: [{ ...dep('node_modules/@earendil-works/chord/dist/index.js'), module: '@earendil-works/chord' }] },
      { source: 'test/unknown.test.ts', dependencies: [{ ...dep('#factory-pi', { couldNotResolve: true }), module: '#factory-pi' }] },
      { source: 'src/rules.ts', dependencies: [io('node:crypto')] },
      { source: 'src/index.ts', dependencies: [local('src/store.ts')] },
      { source: 'src/store.ts', dependencies: [io('node:fs')] },
    ],
    summary: { violations: [], error: 0 },
  });
  const units = ['test/pure.test.ts', 'test/leaky.test.ts', 'test/direct.test.ts', 'test/package.test.ts', 'test/unknown.test.ts', 'test/missing.test.ts'];
  assert.deepEqual(impureUnits(output, units), [
    { rule: 'unit-performs-io', location: 'test/leaky.test.ts → src/index.ts → src/store.ts imports node:fs' },
    { rule: 'unit-performs-io', location: 'test/direct.test.ts imports node:child_process' },
    { rule: 'unit-performs-io', location: 'test/package.test.ts imports @earendil-works/chord' },
    { rule: 'unit-performs-io', location: 'test/unknown.test.ts imports the unresolvable #factory-pi' },
    { rule: 'unit-not-found', location: 'test/missing.test.ts' },
  ]);
});

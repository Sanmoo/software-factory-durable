import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeCanonicalChanges } from '../../scripts/test-runner/cost-sentinel.ts';
import { fixturePolicy } from './policy-fixture.ts';

const sentinel = {
  id: 'canonical-change-cost',
  gate: 'Validation cost',
  tier: 'full',
  appliesTo: ['src/**', 'test/**'],
  scope: 'whole',
  cadence: 'periodic',
  cron: '30 3 * * *',
  protectionBetweenRuns: 'p',
  residualRisk: 'r',
  costSeconds: 1,
  limitSeconds: 180,
  canonicalChanges: [
    { name: 'control rule', files: ['src/rule.ts'] },
    { name: 'guide', files: ['docs/guide.md'] },
  ],
};
const policy = fixturePolicy({ checks: [...fixturePolicy().checks, sentinel] });
const graph = {
  edges: new Map(
    Object.entries({
      'src/rule.ts': [],
      'test/a.test.ts': ['src/rule.ts'],
      'test/b.test.ts': ['src/rule.ts'],
      'test/c.test.ts': ['src/rule.ts'],
      'test/other.test.ts': [],
    }),
  ),
  unresolved: [],
};
const night = (staticMs: number, cpus = 2) =>
  judgeCanonicalChanges({
    policy,
    graph,
    tests: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/other.test.ts'],
    sources: new Map(),
    manifest: new Map(),
    cpus,
    measured: { 'test/a.test.ts': 100_000, 'test/b.test.ts': 60_000, 'test/c.test.ts': 40_000, 'test/other.test.ts': 500_000 },
    staticSteps: [
      { name: 'tsc', ms: staticMs, ok: true, check: 'types' },
      { name: 'guide-pointers', ms: 300, ok: true, check: 'guide-pointers' },
    ],
    staticMs,
  });

test('a canonical change estimated exactly at the limit passes; over it, it fails naming the change, the cost and the limit', () => {
  // The selected tests (a 100 s, b 60 s, c 40 s) over 2 lanes end at 100 s; with 80 s of static stage, 180 s.
  const at = night(80_000);
  assert.deepEqual(at.findings, []);
  assert.deepEqual(at.section, [
    'validation cost: canonical changes, estimated validation by change against the 180 s limit (nightly times, 2 lanes)',
    '  ok control rule: 180.0 s (static 80.0 s, tests 100.0 s over 3 files)',
    '    100.0 s test/a.test.ts (import graph)',
    '    60.0 s test/b.test.ts (import graph)',
    '    40.0 s test/c.test.ts (import graph)',
    '  ok guide: 0.3 s (static 0.3 s, tests 0.0 s over 0 files)',
  ]);
  const over = night(81_000);
  assert.deepEqual(over.findings, [{ rule: 'canonical-cost:over-limit', location: 'control rule: estimated 181.0 s, over the 180 s limit' }]);
  assert.equal(over.section[1], '  over control rule: 181.0 s (static 81.0 s, tests 100.0 s over 3 files)');
});

test('the estimate spreads the selected tests over the lanes the machine has', () => {
  assert.equal(night(10_000, 1).section[1], '  over control rule: 210.0 s (static 10.0 s, tests 200.0 s over 3 files)');
});

test('a canonical change the planner cannot place widens to every test, and the report says why', () => {
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({ checks: [...fixturePolicy().checks, { ...sentinel, canonicalChanges: [{ name: 'moved rule', files: ['src/gone.ts'] }] }] }),
    graph,
    tests: ['test/a.test.ts', 'test/other.test.ts'],
    sources: new Map(),
    manifest: new Map(),
    cpus: 2,
    measured: { 'test/a.test.ts': 1_000, 'test/other.test.ts': 2_000 },
    staticSteps: [],
    staticMs: 0,
  });
  assert.deepEqual(result.section.slice(1), [
    '  ok moved rule: 2.0 s (static 0.0 s, tests 2.0 s over 2 files; widened: impact unknown: the graph cannot place src/gone.ts)',
    '    2.0 s test/other.test.ts (widened)',
    '    1.0 s test/a.test.ts (widened)',
  ]);
});

test('the policy declares the canonical changes on a periodic check, each named with the files it changes, with a positive limit', () => {
  const invalid = (overrides: Record<string, unknown>) => () => fixturePolicy({ checks: [...fixturePolicy().checks, { ...sentinel, ...overrides }] });
  assert.throws(invalid({ limitSeconds: 0 }), /canonical-change-cost: canonicalChanges need a positive limitSeconds/);
  assert.throws(
    invalid({ canonicalChanges: [{ name: 'x', files: [] }] }),
    /canonical-change-cost: every canonical change needs a name and the files it changes/,
  );
  assert.throws(invalid({ cadence: 'change' }), /canonicalChanges belong to a periodic check/);
});

test('each canonical change lists its five costliest selected test files, with the nightly time and why each was selected', () => {
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({ checks: [...fixturePolicy().checks, { ...sentinel, canonicalChanges: [{ name: 'control rule', files: ['src/rule.ts'] }] }] }),
    graph: {
      edges: new Map([
        ...graph.edges,
        ['src/entrypoints/cli.ts', ['src/rule.ts']],
        ['test/cli.test.ts', []],
        ['test/d.test.ts', ['src/rule.ts']],
        ['test/e.test.ts', ['src/rule.ts']],
      ]),
      unresolved: [],
    },
    tests: ['test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts', 'test/cli.test.ts', 'test/d.test.ts', 'test/e.test.ts', 'test/other.test.ts'],
    sources: new Map([['test/cli.test.ts', "spawn('node', ['dist/src/entrypoints/cli.js'])"]]),
    manifest: new Map(),
    cpus: 2,
    measured: {
      'test/a.test.ts': 100_000,
      'test/b.test.ts': 60_000,
      'test/c.test.ts': 40_000,
      'test/cli.test.ts': 70_000,
      'test/d.test.ts': 10_000,
      'test/e.test.ts': 5_000,
      'test/other.test.ts': 500_000,
    },
    staticSteps: [],
    staticMs: 0,
  });
  assert.deepEqual(result.section.slice(2), [
    '    100.0 s test/a.test.ts (import graph)',
    '    70.0 s test/cli.test.ts (composition root src/entrypoints/cli.ts)',
    '    60.0 s test/b.test.ts (import graph)',
    '    40.0 s test/c.test.ts (import graph)',
    '    10.0 s test/d.test.ts (import graph)',
  ]);
});

test('a test file the change selects as part of a declared family is listed under its family check, not the import graph', () => {
  const { canonicalChanges: _changes, limitSeconds: _limit, ...periodic } = sentinel;
  const family = { ...periodic, id: 'release-family', appliesTo: ['test/release.test.ts'], familyRoots: ['src/entrypoints/release.ts'] };
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({
      checks: [...fixturePolicy().checks, family, { ...sentinel, canonicalChanges: [{ name: 'control rule', files: ['src/rule.ts'] }] }],
    }),
    graph: { edges: new Map([...graph.edges, ['src/entrypoints/release.ts', ['src/rule.ts']], ['test/release.test.ts', []]]), unresolved: [] },
    tests: ['test/a.test.ts', 'test/release.test.ts'],
    sources: new Map(),
    manifest: new Map(),
    cpus: 2,
    measured: { 'test/a.test.ts': 1_000, 'test/release.test.ts': 9_000 },
    staticSteps: [],
    staticMs: 0,
  });
  assert.deepEqual(result.section.slice(2), ['    9.0 s test/release.test.ts (family check release-family)', '    1.0 s test/a.test.ts (import graph)']);
});

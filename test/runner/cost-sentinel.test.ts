import assert from 'node:assert/strict';
import { test } from 'node:test';
import { judgeCanonicalChanges, judgeTestFileCost, parseFileCostTolerance, type SentinelInput } from '../../scripts/test-runner/cost-sentinel.ts';
import { parseManifest } from '../../scripts/test-runner/lib.ts';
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
  canonicalChanges: [
    { name: 'control rule', files: ['src/rule.ts'], limitSeconds: 180, judged: true },
    { name: 'guide', files: ['docs/guide.md'], limitSeconds: 180, judged: false },
  ],
};
const scenarios = { id: 'e2e-tests', gate: 'E2E tests', tier: 'full', appliesTo: ['src/**'], scope: 'whole', cadence: 'change', costSeconds: 15 };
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
const nightInput = (staticMs: number, cpus = 1, withPolicy = policy, scenariosMs: readonly number[] = []) =>
  ({
    policy: withPolicy,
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
    scenariosMs,
    batchOverheadMs: {},
  }) satisfies SentinelInput;
const night = (...input: Parameters<typeof nightInput>) => judgeCanonicalChanges(nightInput(...input));

test('a canonical change estimated exactly at the limit passes; over it, it fails naming the change, the cost and the limit', () => {
  // The selected tests (a 100 s, b 60 s, c 40 s) over 2 lanes end at 100 s; with 80 s of static stage, 180 s.
  const at = night(80_000);
  assert.deepEqual(at.findings, []);
  assert.deepEqual(at.section, [
    'validation cost: canonical changes, estimated validation by change against the limit of each (nightly times, 2 lanes)',
    '  ok control rule: 180.0 s of 180 s (static 80.0 s, tests 100.0 s over 3 files)',
    '    100.0 s test/a.test.ts (import graph)',
    '    60.0 s test/b.test.ts (import graph)',
    '    40.0 s test/c.test.ts (import graph)',
    '  ok guide: 0.3 s of 180 s, report only (static 0.3 s, tests 0.0 s over 0 files)',
  ]);
  const over = night(81_000);
  assert.deepEqual(over.findings, [{ rule: 'canonical-cost:over-limit', location: 'control rule: estimated 181.0 s, over the 180 s limit' }]);
  assert.equal(over.section[1], '  over control rule: 181.0 s of 180 s (static 81.0 s, tests 100.0 s over 3 files)');
});

test('a batch of test files costs its files plus what a batch of its group took tonight beyond them', () => {
  const unit = { ...nightInput(80_000), levelOf: (file: string) => (file === 'test/other.test.ts' ? ('integration' as const) : ('unit' as const)) };
  // b and c (60 s and 40 s) share a batch beside a (100 s); with 80 s of static stage, 180 s, and 210 s with the batch's 30 s overhead.
  assert.match(judgeCanonicalChanges(unit).section[1]!, /control rule: 180\.0 s of 180 s/);
  assert.match(judgeCanonicalChanges({ ...unit, batchOverheadMs: { unit: 30_000 } }).section[1]!, /control rule: 210\.0 s of 180 s/);
});

test('a batch of the files of test/workers costs its files plus what a batch of the workers group took tonight beyond them', () => {
  const rename = (file: string) => file.replace(/^test\/([abc])\./, 'test/workers/$1.');
  const base = nightInput(80_000);
  const workers = {
    ...base,
    graph: { edges: new Map([...graph.edges].map(([file, imports]) => [rename(file), imports])), unresolved: [] },
    tests: base.tests.map(rename),
    measured: Object.fromEntries(Object.entries(base.measured).map(([file, ms]) => [rename(file), ms])),
  };
  // b and c (60 s and 40 s) share a workers batch beside a (100 s); with 80 s of static stage, 180 s, and 210 s with the batch's 30 s overhead.
  assert.match(judgeCanonicalChanges(workers).section[1]!, /control rule: 180\.0 s of 180 s/);
  assert.match(judgeCanonicalChanges({ ...workers, batchOverheadMs: { workers: 30_000 } }).section[1]!, /control rule: 210\.0 s of 180 s/);
});

test('a batch of the entrypoints group costs its files plus what a batch of that group took tonight beyond them', () => {
  const moved = (file: string) => file.replace(/^test\//, 'test/entrypoints/');
  const base = nightInput(80_000);
  const input = {
    ...base,
    graph: { ...graph, edges: new Map([...graph.edges].map(([from, to]) => [moved(from), to])) },
    tests: base.tests.map(moved),
    measured: Object.fromEntries(Object.entries(base.measured).map(([file, ms]) => [moved(file), ms])),
  };
  // Integration files of test/entrypoints: b and c (60 s and 40 s) share a batch beside a (100 s), and the batch adds the group's 30 s.
  assert.match(judgeCanonicalChanges(input).section[1]!, /control rule: 180\.0 s of 180 s/);
  assert.match(judgeCanonicalChanges({ ...input, batchOverheadMs: { entrypoints: 30_000 } }).section[1]!, /control rule: 210\.0 s of 180 s/);
  assert.match(judgeCanonicalChanges({ ...input, batchOverheadMs: { control: 30_000 } }).section[1]!, /control rule: 180\.0 s of 180 s/);
});

test('a canonical change the policy does not judge is reported over its limit but never fails', () => {
  const guideOnly = fixturePolicy({
    checks: [...fixturePolicy().checks, { ...sentinel, canonicalChanges: [{ name: 'guide', files: ['docs/guide.md'], limitSeconds: 0.2, judged: false }] }],
  });
  const result = night(80_000, 1, guideOnly);
  assert.deepEqual(result.findings, []);
  assert.equal(result.section[1], '  over guide: 0.3 s of 0.2 s, report only (static 0.3 s, tests 0.0 s over 0 files)');
});

test('when the plan selects the in-process scenarios, the nightly time of each feature is one more unit of the lanes', () => {
  // Units 100 s (a), 60 s (b), 50 s (one feature), 40 s (c) and 40 s (another feature), the longest first to the least loaded of 2 lanes:
  // 100 + 40 and 60 + 50 + 40, so the tests end at 150 s.
  const withScenarios = fixturePolicy({ checks: [...fixturePolicy().checks, scenarios, sentinel] });
  const result = night(30_000, 1, withScenarios, [50_000, 40_000]);
  assert.deepEqual(result.findings, []);
  assert.equal(result.section[1], '  ok control rule: 180.0 s of 180 s (static 30.0 s, tests 150.0 s over 3 files and 2 scenario runs)');
  assert.deepEqual(night(31_000, 1, withScenarios, [50_000, 40_000]).findings, [
    { rule: 'canonical-cost:over-limit', location: 'control rule: estimated 181.0 s, over the 180 s limit' },
  ]);
  // The guide does not select the scenarios, so their time stays out of its estimate.
  assert.equal(result.section.at(-1), '  ok guide: 0.3 s of 180 s, report only (static 0.3 s, tests 0.0 s over 0 files)');
});

test('the estimate spreads the selected tests over the lanes the machine has, one more than its CPUs', () => {
  // One CPU, two lanes: 100 s (a) alone, 60 s (b) and 40 s (c) on the other.
  assert.equal(night(10_000, 1).section[1], '  ok control rule: 110.0 s of 180 s (static 10.0 s, tests 100.0 s over 3 files)');
  // Two CPUs, three lanes: with two scenario runs of 50 s and 40 s, 100 s (a), 60 s (b) + 40 s and 50 s + 40 s.
  const withScenarios = fixturePolicy({ checks: [...fixturePolicy().checks, scenarios, sentinel] });
  assert.equal(
    night(30_000, 2, withScenarios, [50_000, 40_000]).section[1],
    '  ok control rule: 130.0 s of 180 s (static 30.0 s, tests 100.0 s over 3 files and 2 scenario runs)',
  );
});

test('a canonical change the planner cannot place widens to every test, and the report says why', () => {
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({
      checks: [...fixturePolicy().checks, { ...sentinel, canonicalChanges: [{ name: 'moved rule', files: ['src/gone.ts'], limitSeconds: 180, judged: true }] }],
    }),
    graph,
    tests: ['test/a.test.ts', 'test/other.test.ts'],
    sources: new Map(),
    manifest: new Map(),
    cpus: 2,
    measured: { 'test/a.test.ts': 1_000, 'test/other.test.ts': 2_000 },
    staticSteps: [],
    staticMs: 0,
    scenariosMs: [],
    batchOverheadMs: {},
  });
  assert.deepEqual(result.section.slice(1), [
    '  ok moved rule: 2.0 s of 180 s (static 0.0 s, tests 2.0 s over 2 files; widened: impact unknown: the graph cannot place src/gone.ts)',
    '    2.0 s test/other.test.ts (widened)',
    '    1.0 s test/a.test.ts (widened)',
  ]);
});

test('the policy declares the canonical changes on a periodic check, each with its name, files, positive limit and whether it is judged', () => {
  const invalid = (overrides: Record<string, unknown>) => () => fixturePolicy({ checks: [...fixturePolicy().checks, { ...sentinel, ...overrides }] });
  const problem = /canonical-change-cost: every canonical change needs a name, the files it changes, a positive limitSeconds and whether it is judged/;
  assert.throws(invalid({ canonicalChanges: [{ name: 'x', files: [], limitSeconds: 180, judged: true }] }), problem);
  assert.throws(invalid({ canonicalChanges: [{ name: 'x', files: ['src/rule.ts'], limitSeconds: 0, judged: true }] }), problem);
  assert.throws(invalid({ canonicalChanges: [{ name: 'x', files: ['src/rule.ts'], limitSeconds: 180 }] }), problem);
  assert.throws(invalid({ cadence: 'change' }), /canonicalChanges belong to a periodic check/);
});

test('each canonical change lists its five costliest selected test files, with the nightly time and why each was selected', () => {
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({
      checks: [
        ...fixturePolicy().checks,
        { ...sentinel, canonicalChanges: [{ name: 'cli and rule', files: ['src/rule.ts', 'src/entrypoints/cli.ts'], limitSeconds: 180, judged: true }] },
      ],
    }),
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
    scenariosMs: [],
    batchOverheadMs: {},
  });
  assert.deepEqual(result.section.slice(2), [
    '    100.0 s test/a.test.ts (import graph)',
    '    70.0 s test/cli.test.ts (composition root src/entrypoints/cli.ts)',
    '    60.0 s test/b.test.ts (import graph)',
    '    40.0 s test/c.test.ts (import graph)',
    '    10.0 s test/d.test.ts (import graph)',
  ]);
});

test('a canonical change that reaches a declared family leaves its files out of the estimate: only integral validation runs them', () => {
  const { canonicalChanges: _changes, ...periodic } = sentinel;
  const family = { ...periodic, id: 'release-family', appliesTo: ['test/release.test.ts'], familyRoots: ['src/entrypoints/release.ts'] };
  const result = judgeCanonicalChanges({
    policy: fixturePolicy({
      checks: [
        ...fixturePolicy().checks,
        family,
        { ...sentinel, canonicalChanges: [{ name: 'control rule', files: ['src/rule.ts'], limitSeconds: 180, judged: true }] },
      ],
    }),
    graph: { edges: new Map([...graph.edges, ['src/entrypoints/release.ts', ['src/rule.ts']], ['test/release.test.ts', []]]), unresolved: [] },
    tests: ['test/a.test.ts', 'test/release.test.ts'],
    sources: new Map(),
    manifest: new Map(),
    cpus: 2,
    measured: { 'test/a.test.ts': 1_000, 'test/release.test.ts': 9_000 },
    staticSteps: [],
    staticMs: 0,
    scenariosMs: [],
    batchOverheadMs: {},
  });
  assert.deepEqual(result.section.slice(2), ['    1.0 s test/a.test.ts (import graph)']);
});

const { canonicalChanges: _changes, ...periodicCheck } = sentinel;
const ceiling = { ...periodicCheck, id: 'test-file-cost', fileLimitSeconds: 30 };
const releaseFamily = { ...periodicCheck, id: 'release-family', appliesTo: ['test/release.test.ts'], familyRoots: ['src/entrypoints/release.ts'] };
const ceilingPolicy = fixturePolicy({ checks: [...fixturePolicy().checks, releaseFamily, ceiling] });
const tiers = parseManifest({ schemaVersion: 1, files: { 'test/full.test.ts': { full: true, reason: 'r' } } }, () => true);
const fileCost = (measured: Record<string, number>, tolerated: { file: string; ticket: string }[] = []) =>
  judgeTestFileCost({ policy: ceilingPolicy, manifest: tiers, measured, tolerated });

test('a test file validation by change can select fails over the per-file limit, naming the file, its nightly time and the limit', () => {
  const result = fileCost({ 'test/at.test.ts': 30_000, 'test/over.test.ts': 30_100 });
  assert.deepEqual(result.findings, [{ rule: 'file-cost:over-limit', location: 'test/over.test.ts: 30.1 s tonight, over the 30 s limit' }]);
  assert.deepEqual(result.section, [
    'validation cost: test files validation by change can select, against the 30 s limit per file (nightly times)',
    '  over 30.1 s test/over.test.ts',
  ]);
});

test('the per-file limit leaves out the full tier and the files of a periodic family', () => {
  assert.deepEqual(fileCost({ 'test/full.test.ts': 90_000, 'test/release.test.ts': 180_000 }).findings, []);
});

test('a tolerated file over the limit passes under its ticket; once it fits again, or is no longer judged, its entry must go', () => {
  const result = fileCost({ 'test/slow.test.ts': 45_000, 'test/fixed.test.ts': 12_000 }, [
    { file: 'test/slow.test.ts', ticket: '#500' },
    { file: 'test/fixed.test.ts', ticket: '#501' },
    { file: 'test/gone.test.ts', ticket: '#502' },
  ]);
  assert.deepEqual(result.findings, [
    { rule: 'file-cost:stale-entry', location: 'test/fixed.test.ts (#501): 12.0 s tonight, within the 30 s limit; remove its entry' },
    { rule: 'file-cost:stale-entry', location: 'test/gone.test.ts (#502): not judged tonight (not measured, full tier or a family); remove its entry' },
  ]);
  assert.deepEqual(result.section.slice(1), ['  tolerated 45.0 s test/slow.test.ts (#500)']);
});

test('the policy declares a positive per-file limit, and its tolerance lists each file once with the ticket that will reduce it', () => {
  const entry = { file: 'test/slow.test.ts', ticket: '#500', reason: 'r' };
  assert.deepEqual(parseFileCostTolerance({ schemaVersion: 1, files: [entry] }), [entry]);
  assert.throws(() => parseFileCostTolerance({ schemaVersion: 1, files: [{ file: 'test/slow.test.ts', reason: 'r' }] }), /FILE_COST_POLICY_INVALID/);
  assert.throws(
    () => fixturePolicy({ checks: [...fixturePolicy().checks, { ...ceiling, fileLimitSeconds: 0 }] }),
    /fileLimitSeconds belongs to a periodic check and is positive/,
  );
  assert.throws(() => parseFileCostTolerance({ schemaVersion: 1, files: [entry, entry] }), /duplicate entry for test\/slow.test.ts/);
});

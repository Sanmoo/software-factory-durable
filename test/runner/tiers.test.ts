import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  batchGroupOf,
  budgetExceeded,
  budgetsMs,
  concurrencyFor,
  fileDeadlineMs,
  formatReport,
  parseManifest,
  planBatches,
  planLanes,
  shuffle,
  type RunSummary,
} from '../../scripts/test-runner/lib.ts';

const present =
  (...files: string[]) =>
  (file: string) =>
    files.includes(file);

test('manifest lists only exceptions: slow and/or serial with a justification, quarantine with a ticket', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/a/slow.test.ts': { slow: true, reason: 'builds a release' },
        'test/a/both.test.ts': { slow: true, serial: true, reason: 'mutates shared staging' },
        'test/a/flaky.test.ts': { quarantine: 'ticket 99', reason: 'races on load' },
      },
    },
    present('test/a/slow.test.ts', 'test/a/both.test.ts', 'test/a/flaky.test.ts'),
  );
  assert.deepEqual(manifest.get('test/a/slow.test.ts'), { slow: true, serial: false, full: false, reason: 'builds a release' });
  assert.deepEqual(manifest.get('test/a/both.test.ts'), { slow: true, serial: true, full: false, reason: 'mutates shared staging' });
  assert.deepEqual(manifest.get('test/a/flaky.test.ts'), { slow: false, serial: false, full: false, quarantine: 'ticket 99', reason: 'races on load' });
  assert.equal(manifest.get('test/a/unlisted.test.ts'), undefined);
});

test('manifest: a file declared isolated, with its reason, keeps its own process', () => {
  const manifest = parseManifest(
    { schemaVersion: 1, files: { 'test/a/alone.test.ts': { isolated: true, reason: 'replaces a global the other files read' } } },
    present('test/a/alone.test.ts'),
  );
  assert.deepEqual(manifest.get('test/a/alone.test.ts'), {
    slow: false,
    serial: false,
    full: false,
    isolated: true,
    reason: 'replaces a global the other files read',
  });
  const refused = (raw: unknown, problem: RegExp) =>
    assert.throws(() => parseManifest({ schemaVersion: 1, files: { 'test/a/alone.test.ts': raw } }, present('test/a/alone.test.ts')), problem);
  refused({ isolated: true }, /test\/a\/alone\.test\.ts: needs a non-empty reason/);
  refused({ isolated: true, reason: ' ' }, /needs a non-empty reason/);
  refused({ isolated: false, reason: 'x' }, /isolated must be true when present/);
});

test('manifest refuses a missing file, an entry without a flag or reason, unknown keys and non-test paths', () => {
  const problems = (value: unknown, exists = present('test/ok.test.ts')) => {
    try {
      parseManifest(value, exists);
    } catch (error) {
      return (error as Error).message;
    }
    return 'accepted';
  };
  assert.match(
    problems({ schemaVersion: 1, files: { 'test/gone.test.ts': { slow: true, reason: 'x' } } }),
    /TIERS_MANIFEST_INVALID[\s\S]*test\/gone\.test\.ts: listed file does not exist/,
  );
  assert.match(problems({ schemaVersion: 1, files: { 'test/ok.test.ts': { reason: 'x' } } }), /needs slow, serial, full, quarantine, requires or isolated/);
  assert.match(problems({ schemaVersion: 1, files: { 'test/ok.test.ts': { slow: true } } }), /needs a non-empty reason/);
  assert.match(problems({ schemaVersion: 1, files: { 'test/ok.test.ts': { slow: true, reason: 'x', fast: true } } }), /unknown key "fast"/);
  assert.match(problems({ schemaVersion: 1, files: { 'test/ok.test.ts': { slow: false, reason: 'x' } } }), /slow must be true when present/);
  assert.match(problems({ schemaVersion: 1, files: { 'src/x.ts': { slow: true, reason: 'x' } } }), /not a test\/\*\*\/\*\.test\.ts path/);
  assert.match(problems({ schemaVersion: 1, files: { 'test/ok.test.ts': { full: false, reason: 'x' } } }), /full must be true when present/);
  assert.match(problems({ schemaVersion: 2, files: {} }), /schemaVersion must be 1/);
  assert.match(problems([]), /must be an object/);
});

test('lanes: fast excludes slow, ci includes everything, serial runs after, quarantine never runs', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/slow.test.ts': { slow: true, reason: 'r' },
        'test/serial.test.ts': { serial: true, reason: 'r' },
        'test/slow-serial.test.ts': { slow: true, serial: true, reason: 'r' },
        'test/flaky.test.ts': { quarantine: 'ticket 1', reason: 'r' },
      },
    },
    () => true,
  );
  const files = ['test/b.test.ts', 'test/a.test.ts', 'test/slow.test.ts', 'test/serial.test.ts', 'test/slow-serial.test.ts', 'test/flaky.test.ts'];
  const fast = planLanes('fast', files, manifest, 8, {});
  assert.deepEqual(fast.parallel, ['test/a.test.ts', 'test/b.test.ts']);
  assert.deepEqual(fast.serial, ['test/serial.test.ts']);
  assert.equal(fast.concurrency, 4);
  assert.deepEqual(fast.skippedSlow, ['test/slow-serial.test.ts', 'test/slow.test.ts']);
  assert.deepEqual(fast.quarantined, ['test/flaky.test.ts']);
  const ci = planLanes('ci', files, manifest, 8, {});
  assert.deepEqual(ci.parallel, ['test/slow.test.ts', 'test/a.test.ts', 'test/b.test.ts'], 'slow first when no timing is known');
  assert.deepEqual(ci.serial, ['test/serial.test.ts', 'test/slow-serial.test.ts']);
  assert.equal(ci.concurrency, 9);
  assert.deepEqual(ci.skippedSlow, []);
  assert.deepEqual(planLanes('full', files, manifest, 8, {}).parallel, ci.parallel);
  assert.deepEqual(
    planLanes('ci', files, manifest, 8, { 'test/b.test.ts': 30, 'test/a.test.ts': 2, 'test/slow.test.ts': 9 }).parallel,
    ['test/b.test.ts', 'test/slow.test.ts', 'test/a.test.ts'],
    'longest known first',
  );
});

// The files of each batch, as the runner runs them.
const batchFiles = (...input: Parameters<typeof planBatches>) => {
  const plan = planBatches(...input);
  return { batches: plan.batches.map(batch => batch.files), alone: plan.alone };
};

const unitGroup = (file: string) => (file.startsWith('test/unit/') ? 'unit' : undefined);

test('batches: the files of a group split into as many batches as lanes, costliest first into the least loaded; the rest run alone', () => {
  const parallel = ['test/unit/a.test.ts', 'test/unit/b.test.ts', 'test/unit/c.test.ts', 'test/unit/d.test.ts', 'test/unit/e.test.ts', 'test/x.test.ts'];
  const timings = {
    'test/unit/a.test.ts': 1_000,
    'test/unit/b.test.ts': 5_000,
    'test/unit/c.test.ts': 4_000,
    'test/unit/d.test.ts': 2_000,
    'test/unit/e.test.ts': 3_000,
    'test/x.test.ts': 9_000,
  };
  // 5 s and 4 s apart, 3 s on the 4 s batch, 2 s on the 5 s one, then 1 s on the first of the two 7 s batches: 8 s and 7 s.
  assert.deepEqual(batchFiles(parallel, unitGroup, 2, timings), {
    batches: [
      ['test/unit/b.test.ts', 'test/unit/d.test.ts', 'test/unit/a.test.ts'],
      ['test/unit/c.test.ts', 'test/unit/e.test.ts'],
    ],
    alone: ['test/x.test.ts'],
  });
  assert.deepEqual(
    batchFiles(parallel, unitGroup, 3, timings),
    {
      batches: [
        ['test/unit/c.test.ts', 'test/unit/a.test.ts'],
        ['test/unit/e.test.ts', 'test/unit/d.test.ts'],
      ],
      alone: ['test/unit/b.test.ts', 'test/x.test.ts'],
    },
    'three lanes: the 5 s file stays alone in its batch, so it runs alone',
  );
});

test('batches: a file without a known time weighs the mean known time of its group; with none known, the files spread by count in lane order', () => {
  const parallel = ['test/unit/a.test.ts', 'test/unit/b.test.ts', 'test/unit/c.test.ts', 'test/unit/d.test.ts', 'test/unit/e.test.ts'];
  assert.deepEqual(batchFiles(parallel, unitGroup, 2, {}).batches, [
    ['test/unit/a.test.ts', 'test/unit/c.test.ts', 'test/unit/e.test.ts'],
    ['test/unit/b.test.ts', 'test/unit/d.test.ts'],
  ]);
  assert.deepEqual(batchFiles(parallel, unitGroup, 2, { 'test/unit/e.test.ts': 1_000 }).batches, [
    ['test/unit/e.test.ts', 'test/unit/b.test.ts', 'test/unit/d.test.ts'],
    ['test/unit/a.test.ts', 'test/unit/c.test.ts'],
  ]);
  assert.deepEqual(
    planBatches(parallel, unitGroup, 2, { 'test/unit/e.test.ts': 1_000 }).batches.map(batch => [batch.group, batch.ms]),
    [
      ['unit', 3_000],
      ['unit', 2_000],
    ],
    'each batch costs the weights of its files',
  );
});

test('batches: a group of one file, or a batch that would hold one file, runs alone as before', () => {
  assert.deepEqual(batchFiles(['test/unit/a.test.ts', 'test/x.test.ts'], unitGroup, 3, {}), { batches: [], alone: ['test/unit/a.test.ts', 'test/x.test.ts'] });
  assert.deepEqual(batchFiles(['test/unit/a.test.ts', 'test/unit/b.test.ts', 'test/unit/c.test.ts'], unitGroup, 2, {}), {
    batches: [['test/unit/a.test.ts', 'test/unit/c.test.ts']],
    alone: ['test/unit/b.test.ts'],
  });
});

test('batches: only the files of the parallel lane are batched, so the marks of test/tiers.json keep their meaning per file', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/unit/serial.test.ts': { serial: true, reason: 'r' },
        'test/unit/full.test.ts': { full: true, reason: 'r' },
        'test/unit/flaky.test.ts': { quarantine: 'ticket 1', reason: 'r' },
        'test/unit/slow.test.ts': { slow: true, reason: 'r' },
      },
    },
    () => true,
  );
  const files = ['serial', 'full', 'flaky', 'slow', 'a', 'b'].map(name => `test/unit/${name}.test.ts`);
  const fast = planLanes('fast', files, manifest, 2, {});
  assert.deepEqual(batchFiles(fast.parallel, unitGroup, fast.concurrency, {}).batches, [['test/unit/a.test.ts', 'test/unit/b.test.ts']]);
  assert.deepEqual(fast.serial, ['test/unit/serial.test.ts'], 'a serial file stays alone in the serial lane');
  const ci = planLanes('ci', files, manifest, 1, {});
  assert.deepEqual(batchFiles(ci.parallel, unitGroup, ci.concurrency, {}), {
    batches: [['test/unit/slow.test.ts', 'test/unit/b.test.ts']],
    alone: ['test/unit/a.test.ts'],
  });
});

test('batch groups: the unit files and the files of test/control share processes, never together; a module mock, also in an imported module, or an isolated mark runs alone', () => {
  const levelOf = (file: string) => (file.endsWith('-rules.test.ts') ? 'unit' : 'integration');
  const manifest = parseManifest(
    { schemaVersion: 1, files: { 'test/control/global-flow.test.ts': { isolated: true, reason: 'replaces a global the other files read' } } },
    () => true,
  );
  const sources = new Map([
    [
      'test/control/swap-flow.test.ts',
      // Written apart, so that the runner does not find a module swap in this file and keep it alone.
      "import { mock, test } from 'node:test';\nmock." + "module('../../src/control/durable/execution.js', { namedExports: {} });\n",
    ],
    ['test/control/plain-flow.test.ts', "import { test } from 'node:test';\nimport { world } from './plain-fixture.js';\n"],
    ['test/control/plain-fixture.ts', 'export const world = 1;\n'],
    // A module swap two imports away, in a fixture of another folder: the importing file runs alone too.
    ['test/control/fixture-flow.test.ts', "import { test } from 'node:test';\nimport { session } from '../workers/session.fixture.js';\n"],
    ['test/workers/session.fixture.ts', "export { session } from './harness.fixture.ts';\n"],
    ['test/workers/harness.fixture.ts', "import { mock } from 'node:test';\nmock." + "module('@anthropic-ai/claude-agent-sdk', { exports: {} });\n"],
  ]);
  const groupOf = batchGroupOf(levelOf, manifest, sources);
  assert.deepEqual(
    [
      'test/control/admission-rules.test.ts',
      'test/workers/budget-rules.test.ts',
      'test/control/plain-flow.test.ts',
      'test/control/swap-flow.test.ts',
      'test/control/global-flow.test.ts',
      'test/e2e/session.test.ts',
      'test/control/fixture-flow.test.ts',
    ].map(groupOf),
    ['unit', 'unit', 'control', undefined, undefined, undefined, undefined],
  );
  const parallel = ['test/control/a-flow.test.ts', 'test/control/b-flow.test.ts', 'test/control/c-rules.test.ts', 'test/control/d-rules.test.ts'];
  assert.deepEqual(batchFiles(parallel, groupOf, 1, {}).batches, [
    ['test/control/a-flow.test.ts', 'test/control/b-flow.test.ts'],
    ['test/control/c-rules.test.ts', 'test/control/d-rules.test.ts'],
  ]);
});

test('batch groups: the integration files of test/workers form their own group, never with another; a module mock or an isolated mark runs alone', () => {
  const levelOf = (file: string) => (file.endsWith('-rules.test.ts') ? 'unit' : 'integration');
  const manifest = parseManifest(
    { schemaVersion: 1, files: { 'test/workers/global-session.test.ts': { isolated: true, reason: 'replaces a global the other files read' } } },
    () => true,
  );
  const sources = new Map([
    // Written apart, so that the runner does not find a module swap in this file and keep it alone.
    ['test/workers/swap-session.test.ts', "import { mock, test } from 'node:test';\nmock." + "module('@anthropic-ai/claude-agent-sdk', { exports: {} });\n"],
    ['test/workers/fixture-session.test.ts', "import { test } from 'node:test';\nimport { harness } from './harness.fixture.js';\n"],
    ['test/workers/harness.fixture.ts', "import { mock } from 'node:test';\nmock." + "module('@anthropic-ai/claude-agent-sdk', { exports: {} });\n"],
  ]);
  const groupOf = batchGroupOf(levelOf, manifest, sources);
  assert.deepEqual(
    [
      'test/workers/plain-session.test.ts',
      'test/workers/budget-rules.test.ts',
      'test/workers/swap-session.test.ts',
      'test/workers/fixture-session.test.ts',
      'test/workers/global-session.test.ts',
      'test/control/plain-flow.test.ts',
      'test/runner/plain.test.ts',
    ].map(groupOf),
    ['workers', 'unit', undefined, undefined, undefined, 'control', undefined],
  );
  const parallel = ['test/workers/a.test.ts', 'test/workers/b.test.ts', 'test/control/c-flow.test.ts', 'test/control/d-flow.test.ts'];
  assert.deepEqual(batchFiles(parallel, groupOf, 1, {}).batches, [
    ['test/workers/a.test.ts', 'test/workers/b.test.ts'],
    ['test/control/c-flow.test.ts', 'test/control/d-flow.test.ts'],
  ]);
});

test('batch groups: the integration files of test/entrypoints share processes in their own group; a module mock or an isolated mark runs alone, and a unit file of the folder stays unit', () => {
  const levelOf = (file: string) => (file.endsWith('-arguments.test.ts') ? 'unit' : 'integration');
  const manifest = parseManifest(
    { schemaVersion: 1, files: { 'test/entrypoints/global-cli.test.ts': { isolated: true, reason: 'replaces a global the other files read' } } },
    () => true,
  );
  const sources = new Map([
    // Written apart, so that the runner does not find a module swap in this file and keep it alone.
    ['test/entrypoints/swap-cli.test.ts', "import { mock, test } from 'node:test';\nmock." + "module('../../src/entrypoints/cli.js', { namedExports: {} });\n"],
    ['test/entrypoints/fixture-cli.test.ts', "import { test } from 'node:test';\nimport { world } from './swap.fixture.js';\n"],
    ['test/entrypoints/swap.fixture.ts', "import { mock } from 'node:test';\nmock." + "module('node:child_process', { namedExports: {} });\n"],
  ]);
  const groupOf = batchGroupOf(levelOf, manifest, sources);
  assert.deepEqual(
    [
      'test/entrypoints/plain-cli.test.ts',
      'test/entrypoints/cli-arguments.test.ts',
      'test/entrypoints/swap-cli.test.ts',
      'test/entrypoints/fixture-cli.test.ts',
      'test/entrypoints/global-cli.test.ts',
      'test/sandbox/plain.test.ts',
    ].map(groupOf),
    ['entrypoints', 'unit', undefined, undefined, undefined, undefined],
  );
  const parallel = [
    'test/entrypoints/a-cli.test.ts',
    'test/control/b-flow.test.ts',
    'test/entrypoints/c-cli.test.ts',
    'test/control/d-flow.test.ts',
    'test/entrypoints/e-arguments.test.ts',
    'test/control/f-arguments.test.ts',
  ];
  assert.deepEqual(batchFiles(parallel, groupOf, 1, {}).batches, [
    ['test/entrypoints/a-cli.test.ts', 'test/entrypoints/c-cli.test.ts'],
    ['test/control/b-flow.test.ts', 'test/control/d-flow.test.ts'],
    ['test/entrypoints/e-arguments.test.ts', 'test/control/f-arguments.test.ts'],
  ]);
});

test('lanes: a full-only file runs only in full (both passes), never in fast or ci, and the report names it', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/nightly.test.ts': { full: true, reason: 'r' },
        'test/nightly-serial.test.ts': { full: true, serial: true, reason: 'r' },
      },
    },
    () => true,
  );
  const files = ['test/a.test.ts', 'test/nightly.test.ts', 'test/nightly-serial.test.ts'];
  for (const tier of ['fast', 'ci'] as const) {
    const plan = planLanes(tier, files, manifest, 8, {});
    assert.deepEqual([plan.parallel, plan.serial], [['test/a.test.ts'], []], tier);
    assert.deepEqual(plan.skippedFull, ['test/nightly-serial.test.ts', 'test/nightly.test.ts'], tier);
  }
  const full = planLanes('full', files, manifest, 8, {});
  assert.deepEqual([full.parallel.sort(), full.serial, full.skippedFull], [['test/a.test.ts', 'test/nightly.test.ts'], ['test/nightly-serial.test.ts'], []]);
  const report = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 1,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [],
    quarantined: [],
    skippedSlow: [],
    skippedFull: ['test/nightly.test.ts'],
    filtered: false,
    failures: [],
  });
  assert.match(report, /full only, left to the nightly: test\/nightly\.test\.ts/);
});

test('lanes: a full file the change edits itself runs in ci in its own lane, and the report names it with its time', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/nightly.test.ts': { full: true, reason: 'r' },
        'test/nightly-serial.test.ts': { full: true, serial: true, reason: 'r' },
        'test/untouched.test.ts': { full: true, reason: 'r' },
      },
    },
    () => true,
  );
  const files = ['test/a.test.ts', 'test/nightly.test.ts', 'test/nightly-serial.test.ts', 'test/untouched.test.ts'];
  const edited = new Set(['test/nightly-serial.test.ts', 'test/nightly.test.ts']);
  const ci = planLanes('ci', files, manifest, 8, {}, new Set(), edited);
  assert.deepEqual(ci.parallel, ['test/a.test.ts', 'test/nightly.test.ts'], 'an edited full file runs like any other');
  assert.deepEqual(ci.serial, ['test/nightly-serial.test.ts'], 'an edited full file declared serial runs after the parallel lane');
  assert.deepEqual(ci.fullEdited, ['test/nightly-serial.test.ts', 'test/nightly.test.ts']);
  assert.deepEqual(ci.skippedFull, ['test/untouched.test.ts'], 'a full file the change does not edit stays in the nightly');
  const fast = planLanes('fast', files, manifest, 8, {}, new Set(), edited);
  assert.deepEqual([fast.parallel, fast.serial, fast.fullEdited], [['test/a.test.ts'], [], []], 'fast is unchanged');
  assert.deepEqual(fast.skippedFull, ['test/nightly-serial.test.ts', 'test/nightly.test.ts', 'test/untouched.test.ts']);
  const untouched = planLanes('ci', files, manifest, 8, {});
  assert.deepEqual([untouched.parallel, untouched.fullEdited], [['test/a.test.ts'], []], 'a full file selected by the closure alone stays out');
  assert.deepEqual(untouched.skippedFull, ['test/nightly-serial.test.ts', 'test/nightly.test.ts', 'test/untouched.test.ts']);
  const integral = planLanes('full', files, manifest, 8, {}, new Set(), edited);
  assert.deepEqual(integral.fullEdited, [], 'integral validation runs every full file anyway');
  const report = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 200_000,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [
      {
        name: 'parallel',
        concurrency: 9,
        ms: 45_000,
        files: [
          { file: 'test/a.test.ts', ms: 10, ok: true, counts: { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } },
          { file: 'test/nightly.test.ts', ms: 45_000, ok: true, counts: { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } },
        ],
      },
      {
        name: 'serial',
        concurrency: 1,
        ms: 41_200,
        files: [{ file: 'test/nightly-serial.test.ts', ms: 41_200, ok: true, counts: { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 } }],
      },
    ],
    quarantined: [],
    skippedSlow: [],
    skippedFull: ci.skippedFull,
    fullEdited: ci.fullEdited,
    filtered: false,
    failures: [],
  });
  assert.match(report, /full, run because the change edits it: test\/nightly\.test\.ts \(45\.0 s\)/);
  assert.match(report, /full, run because the change edits it: test\/nightly-serial\.test\.ts \(41\.2 s\)/);
  assert.equal(
    report.split('\n').find(line => line.startsWith('full only, left to the nightly:')),
    'full only, left to the nightly: test/untouched.test.ts',
  );
});

test('lanes: a full file the change edits that cannot run here is reported as not coverage citing the edit, never as full only', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/flaky.test.ts': { full: true, quarantine: 'ticket 7', reason: 'r' },
        'test/unit.test.ts': { full: true, requires: ['systemd-user'], reason: 'r' },
      },
    },
    () => true,
  );
  const files = ['test/a.test.ts', 'test/flaky.test.ts', 'test/unit.test.ts'];
  const edited = new Set(['test/flaky.test.ts', 'test/unit.test.ts']);
  const ci = planLanes('ci', files, manifest, 8, {}, new Set(['systemd-user']), edited);
  assert.deepEqual(ci.parallel, ['test/a.test.ts'], 'quarantine and a missing capability still decide, before the edit does');
  assert.deepEqual(ci.fullEdited, []);
  assert.deepEqual(ci.fullEditedLeftOut, [
    { file: 'test/flaky.test.ts', quarantine: 'ticket 7' },
    { file: 'test/unit.test.ts', lacking: ['systemd-user'] },
  ]);
  const report = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 1,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [],
    quarantined: [],
    skippedSlow: [],
    skippedFull: ci.skippedFull,
    unsupported: ci.unsupported,
    fullEdited: ci.fullEdited,
    fullEditedLeftOut: ci.fullEditedLeftOut,
    filtered: false,
    failures: [],
  });
  assert.match(report, /not coverage, a full file the change edits cannot run here \(quarantined, ticket 7\): test\/flaky\.test\.ts/);
  assert.match(report, /not coverage, a full file the change edits cannot run here \(this host lacks systemd-user\): test\/unit\.test\.ts/);
  assert.doesNotMatch(report, /full only/);
});

test('a file that requires a capability the host lacks runs in no tier, and the report names it with the missing capability', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/unit.test.ts': { requires: ['systemd-user'], reason: 'starts a transient unit' },
        'test/unit-serial.test.ts': { requires: ['systemd-user'], serial: true, reason: 'starts a transient unit' },
      },
    },
    () => true,
  );
  assert.deepEqual(manifest.get('test/unit.test.ts'), {
    slow: false,
    serial: false,
    full: false,
    requires: ['systemd-user'],
    reason: 'starts a transient unit',
  });
  const files = ['test/a.test.ts', 'test/unit.test.ts', 'test/unit-serial.test.ts'];
  const capable = planLanes('ci', files, manifest, 8, {});
  assert.deepEqual([capable.parallel, capable.serial, capable.unsupported], [['test/a.test.ts', 'test/unit.test.ts'], ['test/unit-serial.test.ts'], []]);
  for (const tier of ['fast', 'ci', 'full'] as const) {
    const plan = planLanes(tier, files, manifest, 8, {}, new Set(['systemd-user']));
    assert.deepEqual([plan.parallel, plan.serial], [['test/a.test.ts'], []], tier);
    assert.deepEqual(
      plan.unsupported,
      [
        { file: 'test/unit-serial.test.ts', lacking: ['systemd-user'] },
        { file: 'test/unit.test.ts', lacking: ['systemd-user'] },
      ],
      tier,
    );
  }
  const report = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 1,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [],
    quarantined: [],
    skippedSlow: [],
    unsupported: planLanes('ci', files, manifest, 8, {}, new Set(['systemd-user'])).unsupported,
    filtered: false,
    failures: [],
  });
  assert.match(report, /excluded, this host lacks systemd-user \(not coverage\): test\/unit-serial\.test\.ts, test\/unit\.test\.ts/);
});

test('manifest refuses an unknown, empty or repeated capability requirement', () => {
  const refused = (requires: unknown) =>
    assert.throws(() => parseManifest({ schemaVersion: 1, files: { 'test/ok.test.ts': { requires, reason: 'x' } } }, () => true), /requires must list/);
  refused([]);
  refused(['kvm']);
  refused('systemd-user');
  refused(['systemd-user', 'systemd-user']);
  refused(['unprivileged-namespaces', 'unprivileged-namespaces']);
});

test('a file that requires unprivileged user namespaces runs in no tier on a host without them, and the report names the capability', () => {
  const manifest = parseManifest(
    {
      schemaVersion: 1,
      files: {
        'test/confined.test.ts': { requires: ['unprivileged-namespaces'], reason: 'runs bubblewrap' },
        'test/both.test.ts': { requires: ['systemd-user', 'unprivileged-namespaces'], reason: 'runs a transient unit with bubblewrap' },
      },
    },
    () => true,
  );
  assert.deepEqual(manifest.get('test/confined.test.ts')?.requires, ['unprivileged-namespaces']);
  assert.deepEqual(manifest.get('test/both.test.ts')?.requires, ['systemd-user', 'unprivileged-namespaces']);
  const files = ['test/a.test.ts', 'test/confined.test.ts', 'test/both.test.ts'];
  const capable = planLanes('ci', files, manifest, 8, {});
  assert.deepEqual(capable.parallel, ['test/a.test.ts', 'test/both.test.ts', 'test/confined.test.ts']);
  assert.deepEqual(capable.unsupported, []);
  for (const tier of ['fast', 'ci', 'full'] as const) {
    const plan = planLanes(tier, files, manifest, 8, {}, new Set(['unprivileged-namespaces']));
    assert.deepEqual([plan.parallel, plan.serial], [['test/a.test.ts'], []], tier);
    assert.deepEqual(
      plan.unsupported,
      [
        { file: 'test/both.test.ts', lacking: ['unprivileged-namespaces'] },
        { file: 'test/confined.test.ts', lacking: ['unprivileged-namespaces'] },
      ],
      tier,
    );
  }
  const report = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 1,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [],
    quarantined: [],
    skippedSlow: [],
    unsupported: planLanes('ci', files, manifest, 8, {}, new Set(['unprivileged-namespaces'])).unsupported,
    filtered: false,
    failures: [],
  });
  assert.match(report, /excluded, this host lacks unprivileged-namespaces \(not coverage\): test\/both\.test\.ts, test\/confined\.test\.ts/);
  const both = planLanes('ci', files, manifest, 8, {}, new Set(['systemd-user', 'unprivileged-namespaces']));
  assert.deepEqual(both.unsupported, [
    { file: 'test/both.test.ts', lacking: ['systemd-user', 'unprivileged-namespaces'] },
    { file: 'test/confined.test.ts', lacking: ['unprivileged-namespaces'] },
  ]);
  const bothReport = formatReport({
    tier: 'ci',
    lockWaitMs: 0,
    totalMs: 1,
    budgetMs: 600_000,
    load: { start: [0], end: [0] },
    static: [],
    lanes: [],
    quarantined: [],
    skippedSlow: [],
    unsupported: both.unsupported,
    filtered: false,
    failures: [],
  });
  assert.match(bothReport, /excluded, this host lacks systemd-user \(not coverage\): test\/both\.test\.ts/);
  assert.match(bothReport, /excluded, this host lacks unprivileged-namespaces \(not coverage\): test\/both\.test\.ts, test\/confined\.test\.ts/);
});

test('concurrency: fast uses at most half the cores, never zero; ci/full one lane more than the cores', () => {
  assert.equal(concurrencyFor('fast', 8), 4);
  assert.equal(concurrencyFor('fast', 1), 1);
  assert.equal(concurrencyFor('fast', 3), 1);
  assert.equal(concurrencyFor('ci', 8), 9);
  assert.equal(concurrencyFor('full', 8), 9);
  assert.equal(concurrencyFor('ci', 2), 3);
});

test('budgets are fixed per tier and the overrun message is explicit; full has no ceiling', () => {
  assert.equal(budgetsMs.fast, 180_000);
  assert.equal(budgetsMs.ci, undefined, 'validation by change takes the approved budget from scripts/test-runner/policy.json');
  assert.equal(budgetsMs.full, undefined);
  assert.equal(budgetExceeded('ci', 599_999, 600_000), undefined);
  assert.match(budgetExceeded('ci', 600_001, 600_000) ?? '', /^BUDGET_EXCEEDED: tier ci took 600\.0 s, over its 600 s ceiling .*test\/tiers\.json/);
  assert.equal(budgetExceeded('full', 10 ** 9, undefined), undefined);
});

test("a file's limit is its recorded time with a margin, a fixed reserve without one, and never past the tier budget's end", () => {
  assert.equal(fileDeadlineMs(200_000, undefined), 660_000, 'three times the recorded time plus a minute');
  assert.equal(fileDeadlineMs(10, undefined), 60_030);
  assert.equal(fileDeadlineMs(undefined, undefined), 900_000, 'no recorded time: 15 minutes');
  assert.equal(fileDeadlineMs(200_000, 300_000), 300_000, 'the tier budget ends first');
  assert.equal(fileDeadlineMs(undefined, 120_000), 120_000);
  assert.equal(fileDeadlineMs(10, 300_000), 60_030, 'the own limit ends first');
});

test('shuffle is a seeded permutation, reproducible from the reported seed', () => {
  const files = Array.from({ length: 20 }, (_, i) => `test/f${i}.test.ts`);
  const once = shuffle(files, 42);
  assert.deepEqual(shuffle(files, 42), once);
  assert.notDeepEqual(once, files);
  assert.deepEqual([...once].sort(), [...files].sort());
  assert.notDeepEqual(shuffle(files, 43), once);
});

test('report carries static, per-lane, lock-wait timings and the 10 slowest files', () => {
  const files = Array.from({ length: 12 }, (_, i) => ({
    file: `test/f${i}.test.ts`,
    ms: (i + 1) * 1000,
    ok: i !== 3,
    counts: { tests: 2, pass: i === 3 ? 1 : 2, fail: i === 3 ? 1 : 0, cancelled: 0, skipped: 0, todo: 0 },
  }));
  const summary: RunSummary = {
    tier: 'ci',
    lockWaitMs: 12_300,
    totalMs: 200_000,
    budgetMs: 600_000,
    load: { start: [1, 2, 3], end: [4, 5, 6] },
    static: [
      { name: 'tsc', ms: 9000, ok: true },
      { name: 'eslint', ms: 4500, ok: true },
    ],
    lanes: [
      { name: 'parallel', concurrency: 8, ms: 150_000, files: files.slice(0, 11) },
      { name: 'serial', concurrency: 1, ms: 12_000, files: files.slice(11) },
    ],
    quarantined: ['test/q.test.ts'],
    skippedSlow: [],
    filtered: false,
    failures: ['test/f3.test.ts failed'],
  };
  const report = formatReport(summary);
  assert.match(report, /lock wait: 12\.3 s \(not counted in the budget\)/);
  assert.match(report, /static: tsc 9\.0 s, eslint 4\.5 s/);
  assert.match(report, /lane parallel: 11 files, N=8, 150\.0 s/);
  assert.match(report, /lane serial: 1 files, N=1, 12\.0 s/);
  assert.match(report, /tests: 24 \(pass 23, fail 1, cancelled 0, skipped 0, todo 0\)/);
  assert.match(report, /total: 200\.0 s of 600 s budget/);
  assert.match(report, /load average: start 1\.00 2\.00 3\.00, end 4\.00 5\.00 6\.00/);
  assert.match(report, /quarantined \(not coverage\): test\/q\.test\.ts/);
  const slowest = report.split('\n').filter(line => /^\s+\d+\. /.test(line));
  assert.equal(slowest.length, 10);
  assert.match(slowest[0]!, /1\. 12\.0 s test\/f11\.test\.ts/);
  assert.match(report, /RESULT: FAIL/);
  assert.match(formatReport({ ...summary, failures: [] }), /RESULT: PASS/);
  assert.match(formatReport({ ...summary, failures: [], filtered: true }), /RESULT: PASS \(filtered run: convenience only, never a gate\)/);
});

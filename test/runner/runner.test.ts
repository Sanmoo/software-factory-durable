import assert from 'node:assert/strict';
import { test, mock } from 'node:test';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseManifest, parseTapCounts, type FileResult } from '../../scripts/test-runner/lib.ts';
import { runTier, type BatchRun, type FileRun, type Steps } from '../../scripts/test-runner/runner.ts';
import {
  asAccount,
  childEnvironment,
  composeStatic,
  eslintFindings,
  execute,
  fileEnvironment,
  goTestFindings,
  hostLacks,
  runGoTests,
  pointerFindings,
  tscFindings,
} from '../../scripts/test-runner/steps.ts';
import { parsePolicy, type Change, type IntegralRecord } from '../../scripts/test-runner/selection.ts';
import { fixturePolicy } from './policy-fixture.ts';

const counts = { tests: 1, pass: 1, fail: 0, cancelled: 0, skipped: 0, todo: 0 };

function fakeSteps(overrides: Partial<Steps> = {}) {
  const events: string[] = [];
  const runs: FileRun[] = [];
  const integrals: IntegralRecord[] = [];
  let clock = 0;
  const steps: Steps = {
    cpus: 8,
    now: () => clock,
    log: () => {},
    loadAverage: () => [1, 1, 1],
    checkDependencies: async () => {
      events.push('deps');
      return [];
    },
    loadManifest: async () => {
      events.push('manifest');
      return parseManifest(
        {
          schemaVersion: 1,
          files: {
            'test/slow.test.ts': { slow: true, reason: 'r' },
            'test/serial.test.ts': { serial: true, reason: 'r' },
          },
        },
        () => true,
      );
    },
    loadPolicy: async () => fixturePolicy(),
    changedSet: async base => ({ widened: 'fake: no repository', base }),
    loadIntegral: async () => undefined,
    saveIntegral: async record => {
      integrals.push(record);
    },
    headCommit: async () => 'abc',
    acquireLock: async tier => {
      events.push(`lock ${tier}`);
      return { waitedMs: 5000, release: () => events.push('release') };
    },
    staticAnalysis: async tier => {
      events.push(`static ${tier}`);
      clock += 1000;
      return [{ name: 'tsc', ms: 1000, ok: true }];
    },
    loadLevels: async () => () => 'integration',
    audit: async () => {
      events.push('audit');
      return { name: 'npm audit', ms: 1, ok: true, check: 'vulnerabilities', findings: [] };
    },
    mutation: async () => {
      events.push('mutation');
      return { name: 'stryker', ms: 1, ok: true, check: 'mutation', findings: [] };
    },
    goTests: async () => {
      events.push('go-tests');
      return { name: 'go test', ms: 1, ok: true, check: 'go-tests', findings: [] };
    },
    commitMessages: async base => {
      events.push(`commit-messages ${base}`);
      return { name: 'commit-messages', ms: 1, ok: true, check: 'commit-messages', findings: [] };
    },
    e2e: async () => {
      events.push('e2e');
      return { name: 'cucumber', ms: 1, ok: true, check: 'e2e-tests', findings: [] };
    },
    listFeatures: async () => ['features/entrega.feature'],
    listTests: async () => ['test/a.test.ts', 'test/slow.test.ts', 'test/serial.test.ts'],
    readTestSources: async () => new Map(),
    loadTimings: async () => ({}),
    loadFileCostTolerance: async () => [],
    saveTimings: async () => {
      events.push('timings');
    },
    runDirectory: async () => {
      events.push('shared');
      return {
        path: '/private/run',
        cleanup: async () => {
          events.push('shared cleanup');
        },
      };
    },
    runFile: async (file, run): Promise<FileResult> => {
      runs.push({ ...run });
      events.push(`run ${file}${run.randomSeed === undefined ? '' : ` seed=${run.randomSeed}`}`);
      clock += 10;
      return { file, ms: 10, ok: true, counts };
    },
    runBatch: async (files, run): Promise<BatchRun> => {
      runs.push({ ...run });
      events.push(`batch ${files.join(' ')}${run.randomSeed === undefined ? '' : ` seed=${run.randomSeed}`}`);
      clock += 10 * files.length;
      return { results: files.map(file => ({ file, ms: 10, ok: true, counts })), completed: true, ok: true, output: '' };
    },
    ...overrides,
  };
  return {
    steps,
    events,
    runs,
    integrals,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const allUnit = { loadLevels: async () => () => 'unit' as const };

test('fast: no lock, slow excluded, parallel lane then serial lane', async () => {
  const { steps, events } = fakeSteps(allUnit);
  const outcome = await runTier({ tier: 'fast', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(events, ['deps', 'manifest', 'static fast', 'shared', 'run test/a.test.ts', 'run test/serial.test.ts', 'timings', 'shared cleanup']);
  assert.match(outcome.report, /lock wait: 0\.0 s/);
  assert.match(outcome.report, /slow, left to ci: 1 files/);
});

test('ci: preconditions first, then the machine lock before any work, everything included, lock released', async () => {
  const { steps, events } = fakeSteps();
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(events, [
    'deps',
    'manifest',
    'lock ci',
    'static ci',
    'shared',
    'run test/slow.test.ts',
    'run test/a.test.ts',
    'run test/serial.test.ts',
    'timings',
    'shared cleanup',
    'release',
  ]);
  assert.match(outcome.report, /lock wait: 5\.0 s \(not counted in the budget\)/);
  assert.match(outcome.report, /total: 1\.0 s of 600 s budget/, 'lock wait is not part of the measured time');
});

test('full: a second pass in seeded random order', async () => {
  const { steps, events } = fakeSteps();
  const outcome = await runTier({ tier: 'full', filters: [], seed: 7 }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  const runs = events.filter(event => event.startsWith('run '));
  assert.equal(runs.length, 6);
  assert.equal(runs.filter(event => event.endsWith('seed=7')).length, 3);
  assert.deepEqual(events.slice(0, 5), ['deps', 'manifest', 'lock full', 'static full', 'shared']);
  assert.deepEqual(events.slice(-2), ['shared cleanup', 'release']);
  assert.match(outcome.report, /random-order seed: 7/);
  assert.match(outcome.report, /\(no ceiling\)/);
});

test("every file gets the tier deadline (budget end, lock wait excluded) and the run's shared directory; full has no deadline", async () => {
  const ci = fakeSteps();
  ci.advance(42_000); // the budget clock starts after the lock
  assert.equal((await runTier({ tier: 'ci', filters: [] }, ci.steps)).exitCode, 0);
  assert.deepEqual(new Set(ci.runs.map(run => JSON.stringify(run))), new Set([JSON.stringify({ shared: '/private/run', deadline: 42_000 + 600_000 })]));
  const full = fakeSteps();
  await runTier({ tier: 'full', filters: [], seed: 1 }, full.steps);
  assert.ok(full.runs.every(run => run.deadline === undefined && run.shared === '/private/run'));
  // With a run directory the file keeps V8's compile cache inside it; without one the cache stays disabled, as for every other child.
  const child = { PATH: '/bin', NODE_DISABLE_COMPILE_CACHE: '1' };
  assert.deepEqual(fileEnvironment(child, { deadline: 123, shared: '/private/run' }), {
    PATH: '/bin',
    FACTORY_TEST_DEADLINE: '123',
    FACTORY_TEST_RUN_DIRECTORY: '/private/run',
    NODE_COMPILE_CACHE: '/private/run/compile-cache',
  });
  assert.deepEqual(fileEnvironment(child, {}), child);
});

test('mismatched node_modules or a manifest citing a missing file fails early, before lock or compile', async () => {
  const deps = fakeSteps({ checkDependencies: async () => ['node_modules/@earendil-works/gondolin: missing (lockfile 0.14.0)'] });
  const outcome = await runTier({ tier: 'ci', filters: [] }, deps.steps);
  assert.equal(outcome.exitCode, 2);
  assert.match(outcome.report, /^DEPENDENCIES_MISMATCH: .*npm ci.*\n {2}node_modules\/@earendil-works\/gondolin: missing/);
  assert.deepEqual(deps.events, []);
  const manifest = fakeSteps({
    loadManifest: async () => parseManifest({ schemaVersion: 1, files: { 'test/gone.test.ts': { slow: true, reason: 'r' } } }, () => false),
  });
  const refused = await runTier({ tier: 'ci', filters: [] }, manifest.steps);
  assert.equal(refused.exitCode, 2);
  assert.match(refused.report, /TIERS_MANIFEST_INVALID[\s\S]*test\/gone\.test\.ts: listed file does not exist/);
  assert.deepEqual(manifest.events, ['deps']);
});

test('static failure stops before tests and fails the gate', async () => {
  const { steps, events } = fakeSteps({ staticAnalysis: async () => [{ name: 'eslint', ms: 1, ok: false, output: 'x' }] });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.ok(!events.some(event => event.startsWith('run ')));
  assert.match(outcome.report, /FAILURE: static eslint failed/);
});

test('a failing file fails the gate without retry', async () => {
  const { steps, events } = fakeSteps({ ...allUnit, runFile: async file => ({ file, ms: 1, ok: file !== 'test/a.test.ts', counts }) });
  const runs: string[] = [];
  const outcome = await runTier(
    { tier: 'fast', filters: [] },
    {
      ...steps,
      runFile: async (file, run, signal) => {
        runs.push(file);
        return steps.runFile(file, run, signal);
      },
    },
  );
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(runs, ['test/a.test.ts', 'test/serial.test.ts'], 'each file exactly once');
  assert.match(outcome.report, /FAILURE: quality gate Unit tests \(unit-tests\): test\/a\.test\.ts failed/);
  assert.ok(events.includes('timings'));
});

test('budget overrun during the run aborts the running files and exits non-zero with an explicit message', async t => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let started!: () => void;
  const running = new Promise<void>(resolve => {
    started = resolve;
  });
  const fake = fakeSteps(allUnit);
  const aborted: string[] = [];
  const outcome = runTier(
    { tier: 'fast', filters: [] },
    {
      ...fake.steps,
      runFile: (file, _run, signal) =>
        new Promise(resolve => {
          started();
          signal.addEventListener('abort', () => {
            aborted.push(file);
            fake.advance(180_001);
            resolve({ file, ms: 180_000, ok: false, counts });
          });
        }),
    },
  );
  await running;
  mock.timers.tick(180_000);
  const result = await outcome;
  assert.equal(result.exitCode, 1);
  assert.deepEqual(aborted, ['test/a.test.ts']);
  assert.match(result.report, /FAILURE: BUDGET_EXCEEDED: tier fast took 181\.0 s, over its 180 s ceiling \(lock wait excluded\)/);
  assert.ok(!fake.events.includes('timings'), 'an aborted run does not overwrite the timing history');
});

test('an interruption (the nightly unit ceiling SIGTERM) stops the run and still reports it as failed, naming the step and files in progress', async () => {
  const fake = fakeSteps();
  const interrupt = new AbortController();
  let started = 0;
  const outcome = runTier(
    { tier: 'full', filters: [], interrupt: interrupt.signal },
    {
      ...fake.steps,
      runFile: (file, _run, signal) =>
        new Promise(resolve => {
          signal.addEventListener('abort', () => resolve({ file, ms: 1, ok: false, counts }));
          if (++started === 2) interrupt.abort('SIGTERM');
        }),
    },
  );
  const result = await outcome;
  assert.equal(result.exitCode, 1);
  assert.match(
    result.report,
    /FAILURE: INTERRUPTED: tier full stopped by SIGTERM after \d+\.\d s, during lane parallel \(in progress: test\/a\.test\.ts, test\/slow\.test\.ts\)/,
  );
  assert.match(result.report, /RESULT: FAIL/);
  assert.equal(started, 2, 'no file starts after the interruption');
  assert.deepEqual(fake.events.slice(-2), ['shared cleanup', 'release']);
  assert.ok(!fake.events.includes('timings'), 'an interrupted run does not overwrite the timing history');
});

test('a file that stops progressing is killed at its per-file deadline and reported naming it; the lane goes on and the lock is released', async t => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let hung!: () => void;
  const hanging = new Promise<void>(resolve => {
    hung = resolve;
  });
  const fake = fakeSteps();
  const saved: Record<string, number>[] = [];
  const ran: string[] = [];
  const outcome = runTier(
    { tier: 'full', filters: [] },
    {
      ...fake.steps,
      // a.test.ts last took 10 ms: its limit is 60.03 s; slow.test.ts has no recorded time.
      loadTimings: async () => ({ 'test/a.test.ts': 10 }),
      saveTimings: async timings => {
        saved.push({ ...timings });
      },
      runFile: (file, run, signal) => {
        ran.push(file);
        if (file !== 'test/a.test.ts' || ran.filter(item => item === file).length > 1) return fake.steps.runFile(file, run, signal);
        hung();
        return new Promise(resolve => signal.addEventListener('abort', () => resolve({ file, ms: 60_030, ok: false, counts })));
      },
    },
  );
  await hanging;
  mock.timers.tick(60_029);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(ran.filter(item => item === 'test/a.test.ts').length, 1, 'not stopped before its limit');
  mock.timers.tick(1);
  const result = await outcome;
  assert.equal(result.exitCode, 1);
  assert.match(result.report, /FAILURE: quality gate .*: test\/a\.test\.ts: stopped after 60\.0 s, over its per-file deadline of 60\.0 s/);
  assert.doesNotMatch(result.report, /INTERRUPTED|BUDGET_EXCEEDED/);
  for (const file of ['test/slow.test.ts', 'test/serial.test.ts']) assert.equal(ran.filter(item => item === file).length, 2, `${file}: both passes`);
  assert.equal(fake.events.at(-1), 'release', 'the run ends and releases the machine lock');
  assert.equal(saved[0]?.['test/a.test.ts'], 10, 'a time cut by the limit is not a measurement: the recorded one stays');
});

test('validation by change takes its 720 s budget from the policy and aborts a hung run there with BUDGET_EXCEEDED', async t => {
  const text = readFileSync('scripts/test-runner/policy.json', 'utf8');
  const policy = parsePolicy(JSON.parse(text), text);
  assert.equal(policy.budgetSeconds, 720);
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let started!: () => void;
  const running = new Promise<void>(resolve => {
    started = resolve;
  });
  let aborted = false;
  const fake = fakeSteps({ ...allUnit, loadPolicy: async () => fixturePolicy({ budgetSeconds: policy.budgetSeconds }) });
  const outcome = runTier(
    { tier: 'ci', filters: [] },
    {
      ...fake.steps,
      runFile: (file, _run, signal) =>
        new Promise(resolve => {
          started();
          signal.addEventListener('abort', () => {
            if (!aborted) fake.advance(719_001);
            aborted = true;
            resolve({ file, ms: 719_000, ok: false, counts });
          });
        }),
    },
  );
  await running;
  mock.timers.tick(719_999);
  assert.equal(aborted, false, 'still running just before the budget');
  mock.timers.tick(1);
  const result = await outcome;
  assert.equal(result.exitCode, 1);
  assert.match(result.report, /FAILURE: BUDGET_EXCEEDED: tier ci took 720\.0 s, over its 720 s ceiling \(lock wait excluded\)/);
});

test('budget overrun detected at the end (no abort) still fails the gate', async () => {
  const fake = fakeSteps();
  const outcome = await runTier(
    { tier: 'ci', filters: [] },
    {
      ...fake.steps,
      staticAnalysis: async () => {
        fake.advance(600_500);
        return [{ name: 'tsc', ms: 600_500, ok: true }];
      },
    },
  );
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.report, /BUDGET_EXCEEDED: tier ci took 600\.5 s/);
});

test('a filtered run is reported as convenience only and keeps the timing history', async () => {
  const { steps, events } = fakeSteps();
  const outcome = await runTier({ tier: 'fast', filters: ['a.test'] }, steps);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(
    events.filter(event => event.startsWith('run ')),
    ['run test/a.test.ts'],
  );
  assert.ok(!events.includes('timings'));
  assert.match(outcome.report, /never a gate/);
});

test('TAP trailer counts and the child Node environment', () => {
  assert.deepEqual(parseTapCounts('ok 1 - x\n# tests 3\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 1\n# todo 0\n'), {
    tests: 3,
    pass: 2,
    fail: 0,
    cancelled: 0,
    skipped: 1,
    todo: 0,
  });
  assert.deepEqual(
    childEnvironment({
      PATH: '/bin',
      NODE_OPTIONS: '--x',
      NODE_COMPILE_CACHE: '/c',
      FACTORY_TEST_ROOT: '/r',
      FACTORY_TEST_DEADLINE: '1',
      FACTORY_TEST_RUN_DIRECTORY: '/enclosing',
    }),
    { PATH: '/bin', NODE_DISABLE_COMPILE_CACHE: '1' },
  );
});

test('a finished test process leaves nothing behind: leaked processes in its group are killed so its pipes close', async () => {
  const leak = `const c = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log('leaked ' + c.pid); c.unref(); process.exit(3);`;
  const exit = await execute(process.execPath, ['-e', leak], process.cwd(), process.env, new AbortController().signal);
  assert.equal(exit.code, 3);
  const pid = Number(/leaked (\d+)/.exec(exit.output)?.[1]);
  assert.ok(pid > 0, exit.output);
  // Its death is what closed the pipes. The kernel closes a dying process's files before it becomes a zombie, so right after the close it
  // may still be scheduled (state R/D) on its exit path; that path is marked by PF_EXITING (0x4) in the stat flags, set before the files
  // close. So: gone, a zombie, or exiting; never a live process that merely closed its pipes.
  let observed = 'gone';
  try {
    const fields = readFileSync(`/proc/${pid}/stat`, 'utf8')
      .replace(/^.*\) /s, '')
      .split(' ');
    observed = ['Z', 'X'].includes(fields[0]!) || Number(fields[6]) & 0x4 ? 'dead' : `alive (state ${fields[0]}, flags ${fields[6]})`;
  } catch {
    /* gone */
  }
  assert.ok(observed === 'gone' || observed === 'dead', `the leaked grandchild was killed with its group: ${observed}`);
});

test('static stage: depcruise waits for compile (staged SDK, build output), the other checks run alongside it', async () => {
  const events: string[] = [];
  let finishCompile = () => {};
  const compiled = new Promise<void>(resolve => {
    finishCompile = resolve;
  });
  const result = composeStatic({
    compile: async () => {
      events.push('compile start');
      await compiled;
      events.push('compile end');
      return [{ name: 'tsc', ms: 1, ok: true }];
    },
    lint: async () => {
      events.push('lint');
      return { name: 'eslint', ms: 1, ok: true };
    },
    depcruise: async () => {
      events.push('depcruise');
      return [{ name: 'depcruise', ms: 1, ok: true }];
    },
    pointers: async () => {
      events.push('pointers');
      return { name: 'guide-pointers', ms: 1, ok: true };
    },
    avoided: async () => {
      events.push('avoided');
      return { name: 'avoided-terms', ms: 1, ok: true };
    },
    suppressions: async () => {
      events.push('suppressions');
      return { name: 'lint-suppressions', ms: 1, ok: true };
    },
    naming: async () => {
      events.push('naming');
      return { name: 'test-naming', ms: 1, ok: true };
    },
    format: async () => {
      events.push('format');
      return { name: 'prettier', ms: 1, ok: true };
    },
    secrets: async () => {
      events.push('secrets');
      return { name: 'gitleaks', ms: 1, ok: true };
    },
    metrics: async () => {
      events.push('metrics');
      return { name: 'static-metrics', ms: 1, ok: true };
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(!events.includes('depcruise') && events.includes('lint') && events.includes('pointers'));
  finishCompile();
  assert.deepEqual(
    (await result).map(step => step.name),
    ['tsc', 'eslint', 'depcruise', 'guide-pointers', 'avoided-terms', 'lint-suppressions', 'test-naming', 'prettier', 'gitleaks', 'static-metrics'],
  );
  assert.ok(events.indexOf('depcruise') > events.indexOf('compile end'));
});

const graphOf = (edges: Record<string, string[]>) => ({ edges: new Map(Object.entries(edges)), unresolved: [] });
const changed = (files: string[]): Change & { base: string } => ({ files, deleted: [], base: 'main' });

test('validation by change runs the affected tests only and says the result covers that scope, not the application', async () => {
  const { steps, events } = fakeSteps({
    changedSet: async () => changed(['test/a.test.ts']),
    staticAnalysis: async () => [
      { name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'test/a.test.ts': [], 'test/slow.test.ts': [], 'test/serial.test.ts': [] }) },
    ],
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(
    events.filter(event => event.startsWith('run ')),
    ['run test/a.test.ts'],
  );
  assert.match(outcome.report, /mode: validation by change, policy 1\+sha256:[0-9a-f]{12}, base main/);
  assert.match(outcome.report, /ran integration-tests \[Integration tests\]: passed \(affected, 1 files\)/);
  assert.match(outcome.report, /not applicable unit-tests \[Unit tests\]/);
  assert.match(
    outcome.report,
    /periodic integral-pass \[Regression suite\]: left to integral validation \(30 3 \* \* \*\); last integral result: not recorded/,
  );
  assert.match(outcome.report, /RESULT: PASS \(validation by change: the 1 affected files only, not the whole application\)/);
});

test('the report names the comparison base the change set used', async () => {
  const { steps } = fakeSteps({
    changedSet: async () => ({ files: ['docs/x.md'], deleted: [], base: 'origin/factory/3-abcdef12', compared: 'a'.repeat(40) }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.match(outcome.report, /mode: validation by change, policy 1\+sha256:[0-9a-f]{12}, base origin\/factory\/3-abcdef12 \(compared aaaaaaaaaaaa\)/);
});

test('the report says which configuration scope a change selected, and why a change to shared configuration widened', async () => {
  const policy = fixturePolicy({
    sharedConfiguration: ['package.json', 'scripts/**'],
    scopedConfiguration: [{ name: 'test runner', files: ['scripts/test-runner/*.ts'], checks: ['types'], tests: ['test/a.test.ts'] }],
  });
  const report = async (files: string[]) => {
    const { steps } = fakeSteps({
      loadPolicy: async () => policy,
      changedSet: async () => changed(files),
      staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'test/a.test.ts': [] }) }],
    });
    return (await runTier({ tier: 'ci', filters: [] }, steps)).report;
  };
  assert.match(await report(['scripts/test-runner/runner.ts']), /configuration scope test runner selected: scripts\/test-runner\/runner.ts/);
  assert.match(await report(['scripts/tools/x.ts']), /selection widened: shared configuration changed: scripts\/tools\/x.ts/);
});

test('a change to test/tiers.json passes its lists to the change set; a test it puts in full or quarantine is selected, not run, and reported as not coverage', async () => {
  const policy = fixturePolicy({
    sharedConfiguration: ['package.json', 'test/tiers.json'],
    scopedConfiguration: [{ name: 'test tiers', files: ['test/tiers.json'], checks: ['guide-pointers'], tests: 'changed-entries' }],
  });
  const tiers = (files: Record<string, unknown>) => JSON.stringify({ schemaVersion: 1, files });
  for (const [entry, reported] of [
    [{ quarantine: '#1', reason: 'r' }, /quarantined \(not coverage\): test\/a.test.ts/],
    [{ full: true, reason: 'r' }, /full only, left to the nightly: test\/a.test.ts/],
  ] as const) {
    let compared: readonly string[] = [];
    const { steps, events } = fakeSteps({
      loadPolicy: async () => policy,
      loadManifest: async () => parseManifest({ schemaVersion: 1, files: { 'test/a.test.ts': entry } }, () => true),
      changedSet: async (base, lists) => {
        compared = lists;
        return { files: ['test/tiers.json'], deleted: [], base, lists: { 'test/tiers.json': { base: tiers({}), work: tiers({ 'test/a.test.ts': entry }) } } };
      },
      staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'test/a.test.ts': [] }) }],
    });
    const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
    assert.deepEqual(compared, ['test/tiers.json']);
    assert.match(outcome.report, /configuration scope test tiers selected: test\/tiers.json/);
    assert.match(outcome.report, reported);
    assert.deepEqual(
      events.filter(event => event.startsWith('run ')),
      [],
    );
  }
});

test('validation by change runs a full-tier file the change edits itself and names it apart from the files left to the nightly', async () => {
  const tests = ['test/a.test.ts', 'test/slow.test.ts', 'test/serial.test.ts', 'test/nightly.test.ts'];
  const manifest = parseManifest({ schemaVersion: 1, files: { 'test/nightly.test.ts': { full: true, reason: 'r' } } }, () => true);
  const harness = (files: string[], edges: Record<string, string[]> = Object.fromEntries(tests.map(file => [file, []]))) => {
    const ran: string[] = [];
    const fake = fakeSteps({
      loadManifest: async () => manifest,
      listTests: async () => tests,
      changedSet: async () => changed(files),
      staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf(edges) }],
      runFile: async file => {
        ran.push(file);
        return { file, ms: file === 'test/nightly.test.ts' ? 41_200 : 10, ok: true, counts };
      },
    });
    return { fake, ran };
  };
  const edited = harness(['test/nightly.test.ts']);
  const outcome = await runTier({ tier: 'ci', filters: [] }, edited.fake.steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(edited.ran, ['test/nightly.test.ts'], 'the full file the change edits is the affected test');
  assert.match(outcome.report, /full, run because the change edits it: test\/nightly\.test\.ts \(41\.2 s\)/);
  assert.doesNotMatch(outcome.report, /full only/);
  const widenedRun = harness(['package.json', 'test/nightly.test.ts']);
  const widened = await runTier({ tier: 'ci', filters: [] }, widenedRun.fake.steps);
  assert.ok(!widenedRun.ran.includes('test/nightly.test.ts'), 'a widened selection still leaves every full file to the nightly');
  assert.match(widened.report, /full only, left to the nightly: test\/nightly\.test\.ts/);
  assert.doesNotMatch(widened.report, /full, run because the change edits it/);
  const reached = harness(['test/fixture.ts'], {
    ...Object.fromEntries(tests.map(file => [file, []])),
    'test/fixture.ts': [],
    'test/nightly.test.ts': ['test/fixture.ts'],
  });
  const deferred = await runTier({ tier: 'ci', filters: [] }, reached.fake.steps);
  assert.ok(!reached.ran.includes('test/nightly.test.ts'), 'a full file the change reaches only through its imports stays in the nightly');
  assert.match(deferred.report, /full only, left to the nightly: test\/nightly\.test\.ts/);
});

test('the report of validation by change says why each composition test was selected or not', async () => {
  const { steps, events } = fakeSteps({
    changedSet: async () => changed(['src/entrypoints/wiring.ts', 'src/control/b.ts', 'test/own.test.ts']),
    listTests: async () => ['test/a.test.ts', 'test/slow.test.ts', 'test/serial.test.ts', 'test/imports.test.ts', 'test/own.test.ts'],
    staticAnalysis: async () => [
      {
        name: 'depcruise',
        ms: 1,
        ok: true,
        check: 'boundaries',
        graph: graphOf({
          'src/entrypoints/cli.ts': ['src/control/b.ts'],
          'src/entrypoints/worker.ts': ['src/workers/w.ts', 'src/entrypoints/wiring.ts'],
          'src/entrypoints/wiring.ts': [],
          'src/entrypoints/other.ts': [],
          'src/control/b.ts': [],
          'src/workers/w.ts': [],
          'test/a.test.ts': [],
          'test/slow.test.ts': [],
          'test/serial.test.ts': [],
          'test/imports.test.ts': ['src/control/b.ts'],
          'test/own.test.ts': [],
        }),
      },
    ],
    readTestSources: async () =>
      new Map([
        ['test/a.test.ts', "fork('dist/src/entrypoints/worker.js');"],
        ['test/slow.test.ts', "spawn(process.execPath, ['dist/src/entrypoints/cli.js']);"],
        ['test/serial.test.ts', ''],
        ['test/imports.test.ts', "fork('dist/src/entrypoints/other.js');"],
        ['test/own.test.ts', "test('runs', () => fork('dist/src/entrypoints/other.js'));\ntest('by import', () => {});"],
      ]),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(events.filter(event => event.startsWith('run ')).sort(), ['run test/a.test.ts', 'run test/own.test.ts']);
  assert.match(
    outcome.report,
    /composition test test\/imports\.test\.ts not selected: runs src\/entrypoints\/other\.ts; src\/control\/b\.ts changed in its own import closure, left to integral validation/,
  );
  assert.match(
    outcome.report,
    /composition test test\/own\.test\.ts selected: runs src\/entrypoints\/other\.ts; test\/own\.test\.ts, its own test code, changed/,
  );
  assert.match(
    outcome.report,
    /warning: composition test test\/own\.test\.ts has cases that run no root \(by import, selected by no change to what they import\): by import/,
  );
  assert.match(
    outcome.report,
    /composition test test\/a\.test\.ts selected: runs src\/entrypoints\/worker\.ts; src\/entrypoints\/wiring\.ts changed under src\/entrypoints\/ in the closure of src\/entrypoints\/worker\.ts/,
  );
  assert.match(
    outcome.report,
    /composition test test\/slow\.test\.ts not selected: runs src\/entrypoints\/cli\.ts; src\/control\/b\.ts changed in its closure outside src\/entrypoints\/, left to integral validation/,
  );
  assert.doesNotMatch(outcome.report, /composition test test\/serial/);
});

test('a documentation-only change runs only the checks that read documentation, Secrets among them, and reports the rest as not applicable', async () => {
  const parts: unknown[] = [];
  const secrets = { id: 'secrets', gate: 'Secrets', tier: 'fast', appliesTo: ['**'], scope: 'whole', cadence: 'change', costSeconds: 1 };
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...(fixturePolicy().raw as { checks: unknown[] }).checks, secrets] }),
    changedSet: async () => changed(['docs/x.md']),
    staticAnalysis: async (_tier, _signal, part) => {
      parts.push(part ?? 'all');
      return [
        { name: 'guide-pointers', ms: 1, ok: true, check: 'guide-pointers' },
        { name: 'gitleaks', ms: 1, ok: true, check: 'secrets' },
      ];
    },
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(parts, [['guide-pointers', 'secrets']]);
  assert.ok(!events.some(event => event.startsWith('run ')));
  assert.match(outcome.report, /not applicable types \[Types\]: no affected input/);
  assert.match(outcome.report, /ran guide-pointers \[Guide pointers\]: passed/);
  assert.match(outcome.report, /ran secrets \[Secrets\]: passed/);
});

test('validation by change hands a changed-scope check only the changed files it applies to; integral validation, the whole tree', async () => {
  const policy = fixturePolicy();
  policy.checks = policy.checks.map(check => (check.id === 'lint' ? { ...check, scope: 'changed', appliesTo: ['src/**/*.ts'] } : check));
  const handed: (Readonly<Record<string, readonly string[]>> | undefined)[] = [];
  const run = async (tier: 'ci' | 'full', change: Change & { base: string }) => {
    const { steps } = fakeSteps({
      loadPolicy: async () => policy,
      changedSet: async () => change,
      staticAnalysis: async (_tier, _signal, _part, changed) => {
        handed.push(changed);
        return [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/a.ts': [], 'src/b.ts': [], 'test/a.test.ts': [] }) }];
      },
    });
    return runTier({ tier, filters: [], seed: 1 }, steps);
  };
  await run('ci', { files: ['src/a.ts', 'src/b.ts', 'test/a.test.ts'], deleted: ['src/b.ts'], base: 'main' });
  const none = await run('ci', { files: ['test/a.test.ts'], deleted: [], base: 'main' });
  await run('ci', { files: ['package.json', 'src/a.ts'], deleted: [], base: 'main' });
  await run('full', changed([]));
  assert.deepEqual(handed, [{ lint: ['src/a.ts'] }, { lint: [] }, {}, undefined]);
  assert.match(none.report, /not applicable lint \[Lint\]: no changed file it applies to/);
});

test('an estimate over the approved budget warns with the estimate and the budget and starts the tests anyway', async () => {
  const vulnerabilities = {
    id: 'vulnerabilities',
    gate: 'Dependency vulnerabilities',
    tier: 'full',
    appliesTo: ['package.json'],
    scope: 'whole',
    cadence: 'change',
    costSeconds: 1,
  };
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ budgetSeconds: 10, checks: [...fixturePolicy().checks, vulnerabilities] }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.match(outcome.report, /WARNING: required validation is estimated at \d+ s, over the 10 s budget/);
  assert.doesNotMatch(outcome.report, /INCONCLUSIVE|Decision needed/);
  assert.match(outcome.report, /RESULT: PASS/);
  assert.ok(events.includes('audit'), 'the audit runs before the tests, as when the estimate fits');
  assert.ok(events.indexOf('audit') < events.indexOf('run test/a.test.ts'), 'the audit comes before the tests');
  assert.ok(events.includes('run test/a.test.ts'), 'the affected tests started');
  assert.ok(events.includes('timings'), 'a finished run records its times, so the estimate corrects itself');
});

test('an estimate over the approved budget leaves the result to the tests: a failing test fails the run', async () => {
  const { steps } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ budgetSeconds: 10 }),
    runFile: async (file): Promise<FileResult> => ({ file, ms: 10, ok: file !== 'test/a.test.ts', counts }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.report, /WARNING: required validation is estimated at \d+ s, over the 10 s budget/);
  assert.match(outcome.report, /FAILURE: quality gate Integration tests \(integration-tests\): test\/a\.test\.ts failed/);
  assert.match(outcome.report, /RESULT: FAIL/);
});

test('the budget pre-check estimates the tests over the lanes with their last times: a validation that fits in parallel runs', async () => {
  // Serially: 4 static checks of 1 s and 30 s of integration tests, 34 s; over the 8 lanes: 1 s of static stage, 10 s, then 1 s serial.
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ budgetSeconds: 25 }),
    loadTimings: async () => ({ 'test/a.test.ts': 10_000, 'test/slow.test.ts': 10_000, 'test/serial.test.ts': 1_000 }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.match(outcome.report, /estimated cost: 12 s/);
  assert.ok(events.includes('run test/a.test.ts'));
});

test('a periodic check that failed in the last integral run blocks a change in its scope', async () => {
  const { steps } = fakeSteps({
    loadIntegral: async () => ({ policyVersion: 'v', commit: 'deadbeefcafe0', finishedAt: '2026-11-21T03:30:00Z', checks: { 'random-order': 'failed' } }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.match(
    outcome.report,
    /FAILURE: periodic check random-order \(quality gate Regression suite\) failed in the last integral validation at deadbeefcafe0/,
  );
  assert.match(outcome.report, /last integral result: failed at deadbeefcafe on 2026-11-21T03:30:00Z — BLOCKS this change/);
});

test('a static finding is reported under its quality gate with its location', async () => {
  const { steps } = fakeSteps({
    staticAnalysis: async () => [
      { name: 'depcruise', ms: 1, ok: false, check: 'boundaries', findings: [{ rule: 'pure-rules-imports', location: 'src/control/rules/x.ts → node:fs' }] },
    ],
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.report, /FAILURE: quality gate Dependency rule \(boundaries\): pure-rules-imports at src\/control\/rules\/x\.ts → node:fs/);
});

test('integral validation runs every check even after one fails, and records each outcome for validation by change', async () => {
  const { steps, events, integrals } = fakeSteps({
    staticAnalysis: async () => [
      { name: 'tsc', ms: 1, ok: false, check: 'types', findings: [{ rule: 'TS2345', location: 'src/a.ts:1' }] },
      { name: 'eslint', ms: 1, ok: true, check: 'lint' },
    ],
  });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.equal(events.filter(event => event.startsWith('run ')).length, 6, 'the tests and the random-order pass still ran');
  assert.deepEqual(
    integrals.map(record => [record.commit, record.checks]),
    [['abc', { types: 'failed', lint: 'passed', 'integral-pass': 'passed', 'random-order': 'passed', boundaries: 'not run', 'guide-pointers': 'not run' }]],
  );
  assert.match(outcome.report, /covered unit-tests \[Unit tests\]: by integral-pass/);
  assert.match(outcome.report, /covered integration-tests \[Integration tests\]: by integral-pass/);
  assert.match(outcome.report, /FAILURE: quality gate Types \(types\): TS2345 at src\/a\.ts:1/);
});

const mutationCheck = {
  id: 'mutation',
  gate: 'Mutation',
  tier: 'full',
  appliesTo: ['src/control/rules/**', 'test/**'],
  scope: 'whole',
  cadence: 'periodic',
  cron: '30 3 * * *',
  protectionBetweenRuns: 'p',
  residualRisk: 'r',
  costSeconds: 10,
};

test('integral validation runs Mutation after the tests and records it; a survivor fails under the Mutation quality gate', async () => {
  const survivor = { rule: 'mutation:survived', location: 'src/control/rules/budget.ts timeoutReached: EqualityOperator `a >= b` → `a > b`' };
  const { steps, events, integrals } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, mutationCheck] }),
    mutation: async () => {
      events.push('mutation');
      return { name: 'stryker', ms: 1, ok: false, check: 'mutation', findings: [survivor] };
    },
  });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.ok(events.indexOf('mutation') > events.findLastIndex(event => event.startsWith('run ')), 'after both test passes');
  assert.equal(integrals[0]!.checks.mutation, 'failed');
  assert.match(outcome.report, /FAILURE: quality gate Mutation \(mutation\): mutation:survived at src\/control\/rules\/budget\.ts timeoutReached/);
});

test('validation by change never runs Mutation: it reports the last integral result, which blocks a change to the rules', async () => {
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, mutationCheck] }),
    changedSet: async base => ({ files: ['src/control/rules/budget.ts'], deleted: [], base }),
    loadIntegral: async () => ({ policyVersion: 'v', commit: 'deadbeefcafe0', finishedAt: '2026-11-21T03:30:00Z', checks: { mutation: 'failed' } }),
    staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/control/rules/budget.ts': [] }) }],
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.ok(!events.includes('mutation'));
  assert.match(outcome.report, /FAILURE: periodic check mutation \(quality gate Mutation\) failed in the last integral validation/);
});

const e2eCheck = {
  id: 'e2e-tests',
  gate: 'E2E tests',
  tier: 'full',
  appliesTo: ['src/**', 'features/**', 'test/e2e/**'],
  scope: 'whole',
  cadence: 'change',
  costSeconds: 15,
};

test('validation by change runs each feature as a unit of the lanes, beside the test files and each other; a failing step is reported under E2E tests at its line', async () => {
  const runs: FileRun[] = [];
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, e2eCheck] }),
    changedSet: async base => ({ files: ['features/entrega.feature', 'src/b.ts'], deleted: [], base }),
    staticAnalysis: async () => [
      { name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/b.ts': [], 'test/a.test.ts': ['src/b.ts'] }) },
    ],
    listFeatures: async () => ['features/entrega.feature', 'features/painel.feature'],
    e2e: async (_check, run, _signal, [feature] = []) => {
      runs.push(run);
      events.push(`e2e ${feature}`);
      await new Promise(resolve => setImmediate(resolve));
      events.push(`e2e done ${feature}`);
      return feature === 'features/entrega.feature'
        ? {
            name: 'cucumber (1 scenarios)',
            ms: 1,
            ok: false,
            check: 'e2e-tests',
            findings: [{ rule: 'e2e:failed', location: 'features/entrega.feature:29 a CLI mostra o Trabalho como Entregue' }],
            section: [
              'e2e: 1 scenarios; suite setup and loading 2.00 s',
              '  scenario 0.50 s features/entrega.feature:26 O merge do desenvolvedor entrega o Trabalho',
            ],
          }
        : { name: 'cucumber (2 scenarios)', ms: 1, ok: true, check: 'e2e-tests', findings: [], section: ['e2e: 2 scenarios; suite setup and loading 1.50 s'] };
    },
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  const delivered = events.indexOf('e2e features/entrega.feature'),
    painel = events.indexOf('e2e features/painel.feature');
  assert.ok(
    delivered < events.indexOf('run test/a.test.ts') && painel < events.indexOf('run test/a.test.ts'),
    'without history, first, as the costliest files',
  );
  assert.ok(painel < events.indexOf('e2e done features/entrega.feature'), 'in parallel with each other');
  assert.ok(events.indexOf('run test/a.test.ts') < events.indexOf('e2e done features/painel.feature'), 'in parallel with the test files');
  assert.equal(runs.length, 2);
  assert.ok(
    runs.every(run => run.deadline !== undefined),
    "bounded by the run's deadline",
  );
  assert.match(outcome.report, /FAILURE: quality gate E2E tests \(e2e-tests\): e2e:failed at features\/entrega\.feature:29/);
  assert.match(outcome.report, /\ne2e: 1 scenarios; suite setup and loading 2\.00 s\n {2}scenario 0\.50 s features\/entrega\.feature:26/);
  assert.match(outcome.report, /\ne2e: 2 scenarios; suite setup and loading 1\.50 s/, "each unit's repeated setup is reported");
  assert.match(outcome.report, /ran e2e-tests \[E2E tests\]: failed/, 'a passing feature after a failing one does not clear the outcome');
});

test('each feature unit takes its place among the test files by its last measured time, and its time is saved with theirs', async () => {
  let saved: Record<string, number> = {};
  const { steps, events } = fakeSteps({
    cpus: 1,
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, e2eCheck] }),
    changedSet: async base => ({ files: ['src/b.ts'], deleted: [], base }),
    staticAnalysis: async () => [
      {
        name: 'depcruise',
        ms: 1,
        ok: true,
        check: 'boundaries',
        graph: graphOf({ 'src/b.ts': [], 'test/a.test.ts': ['src/b.ts'], 'test/slow.test.ts': ['src/b.ts'] }),
      },
    ],
    listFeatures: async () => ['features/entrega.feature', 'features/painel.feature'],
    loadTimings: async () => ({ 'test/a.test.ts': 30_000, 'features/entrega.feature': 10_000, 'test/slow.test.ts': 5_000, 'features/painel.feature': 1_000 }),
    saveTimings: async timings => {
      saved = timings;
    },
    e2e: async (_check, _run, _signal, [feature] = []) => {
      events.push(`e2e ${feature}`);
      const ms = feature === 'features/entrega.feature' ? 12_000 : 2_000;
      return { name: 'cucumber', ms, ok: true, check: 'e2e-tests', findings: [], features: { [feature!]: ms } };
    },
  });
  assert.equal((await runTier({ tier: 'ci', filters: [] }, steps)).exitCode, 0);
  assert.deepEqual(
    events.filter(event => event.startsWith('e2e') || event.startsWith('run ')),
    ['run test/a.test.ts', 'e2e features/entrega.feature', 'run test/slow.test.ts', 'e2e features/painel.feature'],
  );
  assert.equal(saved['features/entrega.feature'], 12_000);
  assert.equal(saved['features/painel.feature'], 2_000);
});

test('the features run in as many Cucumber executions as the lanes, grouped by their last times, and each keeps its own time', async () => {
  let saved: Record<string, number> = {};
  const { steps, events } = fakeSteps({
    cpus: 1,
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, e2eCheck] }),
    changedSet: async base => ({ files: ['src/b.ts'], deleted: [], base }),
    staticAnalysis: async () => [
      { name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/b.ts': [], 'test/a.test.ts': ['src/b.ts'] }) },
    ],
    listFeatures: async () => ['features/a.feature', 'features/b.feature', 'features/c.feature', 'features/d.feature'],
    loadTimings: async () => ({ 'features/a.feature': 8_000, 'features/b.feature': 5_000, 'features/c.feature': 4_000, 'features/d.feature': 2_000 }),
    saveTimings: async timings => {
      saved = timings;
    },
    e2e: async (_check, _run, _signal, features) => {
      events.push(`e2e ${features!.join(' ')}`);
      const times = Object.fromEntries(features!.map((feature, index) => [feature, 1_000 * (index + 1)]));
      return { name: 'cucumber', ms: 9_000, ok: true, check: 'e2e-tests', findings: [], features: times };
    },
  });
  assert.equal((await runTier({ tier: 'ci', filters: [] }, steps)).exitCode, 0);
  assert.deepEqual(
    events.filter(event => event.startsWith('e2e')),
    ['e2e features/a.feature features/d.feature', 'e2e features/b.feature features/c.feature'],
    'two lanes, two executions, each the costliest first',
  );
  assert.deepEqual(
    [saved['features/a.feature'], saved['features/d.feature'], saved['features/b.feature'], saved['features/c.feature']],
    [1_000, 2_000, 1_000, 2_000],
  );
  assert.equal(saved['batch overhead: features'], 6_000, 'each 9 s run beyond its features (3 s): its setup and loading');
});

test('validation by change of a feature alone runs the E2E scenarios and no test file: a scenario file does not widen the validation', async () => {
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ scenarios: ['features/**/*.feature'], checks: [...fixturePolicy().checks, e2eCheck] }),
    changedSet: async base => ({ files: ['features/entrega.feature'], deleted: [], base }),
    staticAnalysis: async () => [
      { name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/b.ts': [], 'test/a.test.ts': ['src/b.ts'] }) },
    ],
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(
    events.filter(event => event === 'e2e' || event.startsWith('run ')),
    ['e2e'],
    'one unit per feature: here, the only one',
  );
  assert.doesNotMatch(outcome.report, /widened/);
});

test('validation by change that touches neither src/, the features nor the steps does not run the E2E scenarios', async () => {
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, e2eCheck] }),
    changedSet: async base => ({ files: ['test/a.test.ts'], deleted: [], base }),
    staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'test/a.test.ts': [] }) }],
  });
  assert.equal((await runTier({ tier: 'ci', filters: [] }, steps)).exitCode, 0);
  assert.ok(!events.includes('e2e'));
});

const sentinelCheck = {
  ...mutationCheck,
  id: 'canonical-change-cost',
  gate: 'Validation cost',
  appliesTo: ['src/**', 'test/**'],
  costSeconds: 1,
  canonicalChanges: [{ name: 'one line in b', files: ['src/b.ts'], limitSeconds: 20, judged: true }],
};
const sentinelNight = (canonicalChanges: unknown[]) => {
  const fake = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, e2eCheck, { ...sentinelCheck, canonicalChanges }] }),
    staticAnalysis: async () => {
      fake.advance(4_000);
      return [
        {
          name: 'depcruise',
          ms: 4_000,
          ok: true,
          check: 'boundaries',
          graph: graphOf({ 'src/b.ts': [], 'test/a.test.ts': ['src/b.ts'], 'test/slow.test.ts': ['src/b.ts'], 'test/serial.test.ts': [] }),
        },
      ];
    },
    runFile: async file => {
      fake.events.push(`run ${file}`);
      return { file, ms: 7_000, ok: true, counts };
    },
    listFeatures: async () => ['features/entrega.feature', 'features/painel.feature'],
    e2e: async (_check, _run, _signal, [feature] = []) => {
      fake.events.push(`e2e ${feature}`);
      return { name: 'cucumber', ms: feature === 'features/entrega.feature' ? 9_000 : 3_000, ok: true, check: 'e2e-tests', findings: [] };
    },
  });
  return fake;
};

test("integral validation reports each canonical change estimated with the ci planner and the night's times, running no test again", async () => {
  const { steps, events, integrals } = sentinelNight(sentinelCheck.canonicalChanges);
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, steps);
  assert.equal(outcome.exitCode, 0);
  assert.equal(events.filter(event => event.startsWith('run ')).length, 6, 'the sentinel runs no test');
  assert.equal(events.filter(event => event.startsWith('e2e ')).length, 2, 'the sentinel runs no scenario');
  assert.ok(events.indexOf('e2e features/painel.feature') < events.indexOf('run test/serial.test.ts'), "tonight's features run in the parallel lane");
  assert.equal(integrals[0]!.checks['canonical-change-cost'], 'passed');
  // a and slow (7 s each) and tonight's features (9 s and 3 s) over the 8 lanes, after the 4 s static stage.
  assert.match(outcome.report, /\n {2}ok one line in b: 13\.0 s of 20 s \(static 4\.0 s, tests 9\.0 s over 2 files and 2 scenario runs\)\n/);
  assert.doesNotMatch(outcome.report, /FAILURE/);
});

test('integral validation fails the per-file limit under Validation cost with the tolerance it loads, from the first pass times', async () => {
  const ceilingCheck = { ...mutationCheck, id: 'test-file-cost', gate: 'Validation cost', costSeconds: 1, fileLimitSeconds: 5 };
  const fake = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, ceilingCheck] }),
    loadFileCostTolerance: async () => [{ file: 'test/slow.test.ts', ticket: '#500' }],
    runFile: async file => ({ file, ms: file === 'test/serial.test.ts' ? 1_000 : 7_000, ok: true, counts }),
  });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, fake.steps);
  assert.equal(outcome.exitCode, 1);
  assert.match(
    outcome.report,
    /FAILURE: quality gate Validation cost \(test-file-cost\): file-cost:over-limit at test\/a\.test\.ts: 7\.0 s tonight, over the 5 s limit/,
  );
  assert.match(outcome.report, /\n {2}tolerated 7\.0 s test\/slow\.test\.ts \(#500\)\n/);
  assert.equal(fake.integrals[0]!.checks['test-file-cost'], 'failed');
});

test('a judged canonical change over its limit fails integral validation under Validation cost; one only reported does not', async () => {
  const judged = sentinelNight([{ name: 'one line in b', files: ['src/b.ts'], limitSeconds: 12, judged: true }]);
  const failed = await runTier({ tier: 'full', filters: [], seed: 3 }, judged.steps);
  assert.equal(failed.exitCode, 1);
  assert.equal(judged.integrals[0]!.checks['canonical-change-cost'], 'failed');
  assert.match(
    failed.report,
    /quality gate Validation cost \(canonical-change-cost\): canonical-cost:over-limit at one line in b: estimated 13\.0 s, over the 12 s limit/,
  );
  const reported = sentinelNight([{ name: 'one line in b', files: ['src/b.ts'], limitSeconds: 12, judged: false }]);
  const passed = await runTier({ tier: 'full', filters: [], seed: 3 }, reported.steps);
  assert.equal(passed.exitCode, 0);
  assert.match(passed.report, /\n {2}over one line in b: 13\.0 s of 12 s, report only /);
});

test('validation by change never judges its own clock against the canonical limit', async () => {
  const { steps } = sentinelNight([{ name: 'one line in b', files: ['src/b.ts'], limitSeconds: 1, judged: true }]);
  steps.changedSet = async base => ({ files: ['src/b.ts'], deleted: [], base });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0);
  assert.doesNotMatch(outcome.report, /canonical-cost/);
});

test('finding parsers: tsc lines, ESLint JSON with the pure-rules marker, the documentary checker JSON', () => {
  assert.deepEqual(tscFindings('src/a.ts(3,7): error TS2345: Argument of type'), [{ rule: 'TS2345', location: 'src/a.ts:3' }]);
  assert.deepEqual(
    eslintFindings(
      JSON.stringify([
        {
          filePath: '/r/src/control/rules/x.ts',
          messages: [
            { ruleId: 'no-restricted-syntax', message: 'Pure Control rules use injected data/time, not ambient clocks or I/O.', line: 4 },
            { ruleId: 'no-unused-vars', message: 'x', line: 5 },
          ],
        },
      ]),
      '/r',
    ),
    [
      { rule: 'no-restricted-syntax:pure-rules', location: 'src/control/rules/x.ts:4' },
      { rule: 'no-unused-vars', location: 'src/control/rules/x.ts:5' },
    ],
  );
  assert.equal(eslintFindings('not json', '/r'), undefined);
  assert.deepEqual(pointerFindings('{"ok": false, "findings": [{"code": "BROKEN_LINK", "path": "AGENTS.md", "target": "docs/x.md"}]}'), [
    { rule: 'BROKEN_LINK', location: 'AGENTS.md → docs/x.md' },
  ]);
});

const aUnit = { loadLevels: async () => (file: string) => (file === 'test/a.test.ts' ? ('unit' as const) : ('integration' as const)) };

test('fast runs the unit-level tests only; a filter (never a gate) may still reach any level', async () => {
  const unit = fakeSteps(aUnit);
  assert.equal((await runTier({ tier: 'fast', filters: [] }, unit.steps)).exitCode, 0);
  assert.deepEqual(
    unit.events.filter(event => event.startsWith('run ')),
    ['run test/a.test.ts'],
  );
  const filtered = fakeSteps(aUnit);
  await runTier({ tier: 'fast', filters: ['serial'] }, filtered.steps);
  assert.deepEqual(
    filtered.events.filter(event => event.startsWith('run ')),
    ['run test/serial.test.ts'],
  );
});

test("a failing test file is reported under the quality gate of its level; ci records each level's outcome", async () => {
  const { steps } = fakeSteps({ ...aUnit, runFile: async file => ({ file, ms: 1, ok: false, counts }) });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.report, /FAILURE: quality gate Unit tests \(unit-tests\): test\/a\.test\.ts failed/);
  assert.match(outcome.report, /FAILURE: quality gate Integration tests \(integration-tests\): test\/serial\.test\.ts failed/);
  assert.match(outcome.report, /ran unit-tests \[Unit tests\]: failed/);
  const integrationGreen = fakeSteps({ ...aUnit, runFile: async file => ({ file, ms: 1, ok: file !== 'test/a.test.ts', counts }) });
  const report = (await runTier({ tier: 'ci', filters: [] }, integrationGreen.steps)).report;
  assert.match(report, /ran unit-tests \[Unit tests\]: failed/);
  assert.match(report, /ran integration-tests \[Integration tests\]: passed/);
  assert.doesNotMatch(report, /quality gate Integration tests/);
});

// Five unit files and an integration one, on one CPU (two lanes): u1 4 s, u2 3 s, u3 2 s, u4 1 s and u5 0.5 s split into u1 + u4 + u5
// (5.5 s) and u2 + u3 (5 s).
const unitFiles = ['test/u1.test.ts', 'test/u2.test.ts', 'test/u3.test.ts', 'test/u4.test.ts', 'test/u5.test.ts'];
const unitTimings = { 'test/u1.test.ts': 4_000, 'test/u2.test.ts': 3_000, 'test/u3.test.ts': 2_000, 'test/u4.test.ts': 1_000, 'test/u5.test.ts': 500 };
const unitRun = (overrides: Partial<Steps> = {}) =>
  fakeSteps({
    cpus: 1,
    listTests: async () => [...unitFiles, 'test/i.test.ts'],
    loadLevels: async () => (file: string) => (file.startsWith('test/u') ? ('unit' as const) : ('integration' as const)),
    loadTimings: async () => ({ ...unitTimings }),
    ...overrides,
  });
const reported = (file: string, ms: number, ok = true) => ({ file, ms, ok, counts: { ...counts, tests: 2, pass: ok ? 2 : 1, fail: ok ? 0 : 1 } });

test('the unit files run in at most one process per lane, and each file keeps its own time, count and line in the report', async () => {
  let saved: Record<string, number> = {};
  const { steps, events } = unitRun({
    saveTimings: async timings => {
      saved = timings;
    },
    runBatch: async files => {
      events.push(`batch ${files.join(' ')}`);
      return { results: files.map(file => reported(file, unitTimings[file as keyof typeof unitTimings] / 2)), completed: true, ok: true, output: '' };
    },
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.deepEqual(
    events.filter(event => event.startsWith('batch') || event.startsWith('run ')),
    ['batch test/u1.test.ts test/u4.test.ts test/u5.test.ts', 'batch test/u2.test.ts test/u3.test.ts', 'run test/i.test.ts'],
  );
  assert.deepEqual(saved, {
    'test/u1.test.ts': 2_000,
    'test/u2.test.ts': 1_500,
    'test/u3.test.ts': 1_000,
    'test/u4.test.ts': 500,
    'test/u5.test.ts': 250,
    'test/i.test.ts': 10,
    'batch overhead: unit': 0,
  });
  assert.match(outcome.report, /lane parallel: 6 files, N=2/);
  assert.match(outcome.report, /tests: 11 \(pass 11, fail 0/);
  assert.match(outcome.report, /slowest files:\n {2}1\. 2\.0 s test\/u1\.test\.ts\n {2}2\. 1\.5 s test\/u2\.test\.ts/);
});

test("what a batch takes beyond its files' own times (the process start, the loading of its modules) is saved for its group", async () => {
  let saved: Record<string, number> = {};
  const fake = unitRun({
    saveTimings: async timings => {
      saved = timings;
    },
    runBatch: async files => {
      fake.advance(5_000);
      return { results: files.map(file => reported(file, 400)), completed: true, ok: true, output: '' };
    },
  });
  // fast on one CPU: one lane, so the five unit files share one batch, 5 s by its clock and 2 s by its files.
  const outcome = await runTier({ tier: 'fast', filters: [] }, { ...fake.steps, cpus: 1 });
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.equal(saved['batch overhead: unit'], 3_000);
});

test('a batch takes its place in the lane weighing a file without a time as its batches were planned: the mean of its group', async () => {
  const { steps, events } = unitRun({
    listTests: async () => ['test/u1.test.ts', 'test/u2.test.ts', 'test/u3.test.ts', 'test/u4.test.ts', 'test/i.test.ts'],
    // u3 and u4 weigh 3 s each: two batches of 6 s, before the 5 s file.
    loadTimings: async () => ({ 'test/u1.test.ts': 3_000, 'test/u2.test.ts': 3_000, 'test/i.test.ts': 5_000 }),
  });
  assert.equal((await runTier({ tier: 'ci', filters: [] }, steps)).exitCode, 0);
  assert.deepEqual(
    events.filter(event => event.startsWith('batch') || event.startsWith('run ')),
    ['batch test/u1.test.ts test/u3.test.ts', 'batch test/u2.test.ts test/u4.test.ts', 'run test/i.test.ts'],
  );
});

test('a failing case in a batch is reported under its own file and fails the run; the files beside it pass', async () => {
  const { steps } = unitRun({
    runBatch: async files => ({
      results: files.map(file => reported(file, 100, file !== 'test/u3.test.ts')),
      completed: true,
      ok: !files.includes('test/u3.test.ts'),
      output: '',
    }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(
    outcome.report.split('\n').filter(line => line.startsWith('FAILURE')),
    ['FAILURE: quality gate Unit tests (unit-tests): test/u3.test.ts failed'],
  );
  assert.match(outcome.report, /ran unit-tests \[Unit tests\]: failed/);
});

test('a batch whose process dies fails, and the report lists the files without a result; their recorded times stay', async () => {
  let saved: Record<string, number> = {};
  const { steps } = unitRun({
    saveTimings: async timings => {
      saved = timings;
    },
    runBatch: async files => ({
      results: files.slice(0, 1).map(file => reported(file, 100)),
      completed: false,
      ok: false,
      output: 'Killed',
    }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.deepEqual(
    outcome.report.split('\n').filter(line => line.startsWith('FAILURE')),
    ['test/u4.test.ts', 'test/u5.test.ts', 'test/u3.test.ts'].map(
      file => `FAILURE: quality gate Unit tests (unit-tests): ${file}: no result, the process of its batch ended before reporting it`,
    ),
  );
  assert.equal(saved['test/u1.test.ts'], 100);
  assert.equal(saved['test/u4.test.ts'], 1_000, 'a file without a result has no measurement');
});

test('a file without a result is not measured tonight: the per-file limit does not judge it at 0 s', async () => {
  const ceilingCheck = { ...mutationCheck, id: 'test-file-cost', gate: 'Validation cost', costSeconds: 1, fileLimitSeconds: 5 };
  const { steps } = unitRun({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, ceilingCheck] }),
    loadFileCostTolerance: async () => [{ file: 'test/u4.test.ts', ticket: '#500' }],
    runBatch: async files => ({ results: files.slice(0, 1).map(file => reported(file, 100)), completed: false, ok: false, output: 'Killed' }),
  });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, steps);
  assert.match(outcome.report, /file-cost:stale-entry at test\/u4\.test\.ts \(#500\): not judged tonight \(not measured/);
});

test('a batch that reaches its end passes a file that ran no case, and fails every file when its process fails with no failing case', async () => {
  const empty = unitRun({ runBatch: async files => ({ results: files.slice(1).map(file => reported(file, 100)), completed: true, ok: true, output: '' }) });
  const passed = await runTier({ tier: 'ci', filters: [] }, empty.steps);
  assert.equal(passed.exitCode, 0, passed.report);
  const late = unitRun({
    runBatch: async files => ({
      results: files.map(file => reported(file, 100)),
      completed: true,
      ok: !files.includes('test/u2.test.ts'),
      output: 'Error: Test "x" generated asynchronous activity after the test ended',
    }),
  });
  const failed = await runTier({ tier: 'ci', filters: [] }, late.steps);
  assert.equal(failed.exitCode, 1);
  assert.deepEqual(
    failed.report.split('\n').filter(line => line.startsWith('FAILURE')),
    ['test/u2.test.ts', 'test/u3.test.ts'].map(
      file => `FAILURE: quality gate Unit tests (unit-tests): ${file}: the process of its batch failed with no failing case (see its output)`,
    ),
  );
});

test('a failing case that node:test reports under a module of no file of the batch (a shared helper that declares it) fails the batch', async () => {
  const logs: string[] = [];
  const { steps } = unitRun({
    log: line => logs.push(line),
    runBatch: async files => ({
      results: [...files.map(file => reported(file, 100)), { ...reported('test/helper.ts', 100, false), output: 'not ok 1 - shared case' }],
      completed: true,
      ok: false,
      output: '',
    }),
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1, outcome.report);
  assert.ok(logs.includes('not ok 1 - shared case'), 'the failing case is in the log');
});

test("a batch's deadline is the sum of its files' deadlines: a hung batch stops there, and the report names the files without a result", async t => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let hung!: () => void;
  const hanging = new Promise<void>(resolve => {
    hung = resolve;
  });
  let stopped = false;
  const fake = unitRun();
  const outcome = runTier(
    { tier: 'ci', filters: [] },
    {
      ...fake.steps,
      runBatch: (files, run, signal) => {
        if (!files.includes('test/u1.test.ts')) return fake.steps.runBatch(files, run, signal);
        hung();
        return new Promise(resolve =>
          signal.addEventListener('abort', () => {
            stopped = true;
            resolve({ results: [reported('test/u1.test.ts', 4_000)], completed: false, ok: false, output: '' });
          }),
        );
      },
    },
  );
  await hanging;
  // The other batch ends first, before its own deadline.
  await new Promise(resolve => setImmediate(resolve));
  // u1, u4 and u5: (3 × 4 s + 60 s) + (3 × 1 s + 60 s) + (3 × 0.5 s + 60 s) = 196.5 s.
  mock.timers.tick(196_499);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, 'not stopped before the sum');
  mock.timers.tick(1);
  const result = await outcome;
  assert.equal(result.exitCode, 1);
  assert.deepEqual(
    result.report.split('\n').filter(line => line.startsWith('FAILURE')),
    ['test/u4.test.ts', 'test/u5.test.ts'].map(
      file =>
        `FAILURE: quality gate Unit tests (unit-tests): ${file}: no result, its batch stopped at its deadline of 196.5 s (the sum of its files' deadlines)`,
    ),
  );
});

test('a batch that reported every file but is held past its deadline (a handle left open) fails every file, naming the deadline', async t => {
  mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => mock.timers.reset());
  let hung!: () => void;
  const hanging = new Promise<void>(resolve => {
    hung = resolve;
  });
  const fake = unitRun();
  const outcome = runTier(
    { tier: 'ci', filters: [] },
    {
      ...fake.steps,
      runBatch: (files, run, signal) => {
        if (!files.includes('test/u1.test.ts')) return fake.steps.runBatch(files, run, signal);
        hung();
        // node:test reports each file as it ends, but its run does not end while a handle holds the process.
        return new Promise(resolve =>
          signal.addEventListener('abort', () => resolve({ results: files.map(file => reported(file, 100)), completed: false, ok: false, output: '' })),
        );
      },
    },
  );
  await hanging;
  // The other batch ends first, before its own deadline.
  await new Promise(resolve => setImmediate(resolve));
  mock.timers.tick(196_500);
  const result = await outcome;
  assert.equal(result.exitCode, 1, result.report);
  assert.deepEqual(
    result.report.split('\n').filter(line => line.startsWith('FAILURE')),
    ['test/u1.test.ts', 'test/u4.test.ts', 'test/u5.test.ts'].map(
      file => `FAILURE: quality gate Unit tests (unit-tests): ${file}: its batch stopped at its deadline of 196.5 s (the sum of its files' deadlines)`,
    ),
  );
});

test('the random-order pass of integral validation runs the same batches, with the seed of the pass', async () => {
  const { steps, events } = unitRun();
  assert.equal((await runTier({ tier: 'full', filters: [], seed: 7 }, steps)).exitCode, 0);
  const batches = events.filter(event => event.startsWith('batch'));
  assert.deepEqual(batches.slice(0, 2), ['batch test/u1.test.ts test/u4.test.ts test/u5.test.ts', 'batch test/u2.test.ts test/u3.test.ts']);
  assert.deepEqual(new Set(batches.slice(2)), new Set(batches.slice(0, 2).map(batch => `${batch} seed=7`)));
});

test('the files of test/control run in batches of their own, apart from the unit ones; one that swaps a module or is declared isolated runs alone', async () => {
  const control = ['test/control/a-flow.test.ts', 'test/control/b-flow.test.ts', 'test/control/c-flow.test.ts', 'test/control/d-flow.test.ts'];
  const { steps, events } = unitRun({
    listTests: async () => [...unitFiles, ...control, 'test/control/mock-flow.test.ts', 'test/control/alone-flow.test.ts'],
    loadManifest: async () => parseManifest({ schemaVersion: 1, files: { 'test/control/alone-flow.test.ts': { isolated: true, reason: 'r' } } }, () => true),
    readTestSources: async () =>
      // Written apart, so that the runner does not find a module swap in this file and keep it alone.
      new Map([['test/control/mock-flow.test.ts', "import { mock } from 'node:test';\nmock." + "module('../../src/x.js', { namedExports: {} });\n"]]),
    loadTimings: async () => ({ ...unitTimings, ...Object.fromEntries(control.map((file, at) => [file, 4_000 - at * 1_000])) }),
  });
  assert.equal((await runTier({ tier: 'ci', filters: [] }, steps)).exitCode, 0);
  assert.deepEqual(
    new Set(events.filter(event => event.startsWith('batch') || event.startsWith('run '))),
    new Set([
      'batch test/u1.test.ts test/u4.test.ts test/u5.test.ts',
      'batch test/u2.test.ts test/u3.test.ts',
      'batch test/control/a-flow.test.ts test/control/d-flow.test.ts',
      'batch test/control/b-flow.test.ts test/control/c-flow.test.ts',
      'run test/control/mock-flow.test.ts',
      'run test/control/alone-flow.test.ts',
    ]),
  );
});

test('an unreadable test/levels.json is a precondition failure, before lock or compile', async () => {
  const { steps, events } = fakeSteps({
    loadLevels: async () => {
      throw new Error('LEVELS_INVALID: test/levels.json needs schemaVersion 1');
    },
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 2);
  assert.match(outcome.report, /LEVELS_INVALID/);
  assert.deepEqual(events, ['deps', 'manifest']);
});

const familyCheck = {
  id: 'release-family',
  gate: 'Integration tests',
  tier: 'full',
  appliesTo: ['test/serial.test.ts'],
  familyRoots: ['src/entrypoints/release.ts'],
  scope: 'whole',
  cadence: 'periodic',
  cron: '30 3 * * *',
  protectionBetweenRuns: 'p',
  residualRisk: 'r',
  costSeconds: 10,
};
const withFamily = { loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, familyCheck] }) };

test("integral validation records a declared family's outcome from its files in the integral pass", async () => {
  const green = fakeSteps(withFamily);
  await runTier({ tier: 'full', filters: [], seed: 3 }, green.steps);
  assert.equal(green.integrals[0]!.checks['release-family'], 'passed');
  const red = fakeSteps({ ...withFamily, runFile: async file => ({ file, ms: 1, ok: file !== 'test/serial.test.ts', counts }) });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, red.steps);
  assert.equal(red.integrals[0]!.checks['release-family'], 'failed');
  assert.match(outcome.report, /ran release-family \[Integration tests\]: failed \(whole input\)/);
});

const releaseScenariosCheck = { ...familyCheck, id: 'e2e-release', gate: 'E2E tests', appliesTo: ['features/release.feature', 'test/e2e/release-steps.ts'] };

test('integral validation runs the @release scenarios after the tests and records their outcome under their own check', async () => {
  const ran: string[] = [];
  const { steps, events, integrals } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, releaseScenariosCheck] }),
    e2e: async check => {
      ran.push(check);
      events.push('e2e');
      return {
        name: 'cucumber (1 scenarios)',
        ms: 1,
        ok: false,
        check,
        findings: [{ rule: 'e2e:failed', location: 'features/release.feature:8 uma release extraída — Error: shared release build failed' }],
      };
    },
  });
  const outcome = await runTier({ tier: 'full', filters: [], seed: 3 }, steps);
  assert.deepEqual(ran, ['e2e-release']);
  assert.ok(events.indexOf('e2e') > events.indexOf('run test/serial.test.ts'), 'after the tests, whose release build it reuses');
  assert.equal(integrals[0]!.checks['e2e-release'], 'failed');
  assert.match(outcome.report, /FAILURE: quality gate E2E tests \(e2e-release\): e2e:failed at features\/release\.feature:8/);
  assert.equal(outcome.exitCode, 1);
});

test('a family that failed at night blocks a change in its scope, which leaves the family to the night, and no other change', async () => {
  const changeOf = (files: string[]) =>
    fakeSteps({
      ...withFamily,
      changedSet: async () => changed(files),
      loadIntegral: async () => ({ policyVersion: 'v', commit: 'deadbeefcafe0', finishedAt: '2026-11-21T03:30:00Z', checks: { 'release-family': 'failed' } }),
      staticAnalysis: async () => [
        {
          name: 'depcruise',
          ms: 1,
          ok: true,
          check: 'boundaries',
          graph: graphOf({
            'src/entrypoints/release.ts': [],
            'src/b.ts': [],
            'test/a.test.ts': [],
            'test/slow.test.ts': [],
            'test/serial.test.ts': ['src/b.ts'],
          }),
        },
      ],
    });
  const inScope = changeOf(['src/b.ts']);
  const blocked = await runTier({ tier: 'ci', filters: [] }, inScope.steps);
  assert.equal(blocked.exitCode, 1);
  assert.match(blocked.report, /FAILURE: periodic check release-family \(quality gate Integration tests\) failed in the last integral validation/);
  const outOfScope = changeOf(['test/a.test.ts']);
  const free = await runTier({ tier: 'ci', filters: [] }, outOfScope.steps);
  assert.equal(free.exitCode, 0, free.report);
  assert.deepEqual(
    outOfScope.events.filter(event => event.startsWith('run ')),
    ['run test/a.test.ts'],
  );
});

test('a test file run by root runs without the capabilities that bypass file permissions; another account runs it as is', async () => {
  assert.deepEqual(asAccount('node', ['--test', 'a.js'], 1000), ['node', ['--test', 'a.js']]);
  assert.deepEqual(asAccount('node', ['--test', 'a.js'], 0), [
    'setpriv',
    ['--bounding-set=-dac_override,-dac_read_search', '--inh-caps=-dac_override,-dac_read_search', '--', 'node', '--test', 'a.js'],
  ]);
  if (process.getuid?.() !== 0) return;
  // Under root, the command really runs without the bypass: a directory of mode 000 refuses it.
  const dir = await mkdtemp(join(tmpdir(), 'as-account-'));
  try {
    await mkdir(join(dir, 'closed'), { mode: 0 });
    const [command, args] = asAccount(process.execPath, ['-e', `require('node:fs').readdirSync(${JSON.stringify(join(dir, 'closed'))})`], 0);
    assert.match(spawnSync(command, args, { encoding: 'utf8' }).stderr, /EACCES/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('the host lacks each capability whose probe fails, and the probes are systemctl --user and unshare -Ur true, never bubblewrap', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'host-lacks-'));
  try {
    const bin = join(directory, 'bin');
    await mkdir(bin, { recursive: true });
    const calls = join(directory, 'calls');
    const standIn = (name: string, code: number) => writeFile(join(bin, name), `#!/bin/sh\necho "${name} $*" >> '${calls}'\nexit ${code}\n`, { mode: 0o755 });
    // Only the doubles are on the PATH: a probe that ran anything else, like bubblewrap, would fail to find it.
    const env = { PATH: bin };
    await standIn('systemctl', 0);
    await standIn('unshare', 0);
    assert.deepEqual([...hostLacks(env)].sort(), []);
    await standIn('systemctl', 1);
    assert.deepEqual([...hostLacks(env)].sort(), ['systemd-user']);
    await standIn('systemctl', 0);
    await standIn('unshare', 1);
    assert.deepEqual([...hostLacks(env)].sort(), ['unprivileged-namespaces']);
    await standIn('systemctl', 1);
    assert.deepEqual([...hostLacks(env)].sort(), ['systemd-user', 'unprivileged-namespaces']);
    const lines = (await readFile(calls, 'utf8')).trim().split('\n');
    assert.equal(lines.length, 8);
    assert.deepEqual([...lines.slice(-2)].sort(), ['systemctl --user show-environment', 'unshare -Ur true']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const goCheck = {
  id: 'go-tests',
  gate: 'Integration tests',
  tier: 'full',
  appliesTo: ['agent/**'],
  scope: 'whole',
  cadence: 'change',
  costSeconds: 10,
};
const agentScope = [{ name: 'factory agent', files: ['agent/**'], checks: ['go-tests'], tests: [] }];

test('validation by change runs only the Go tests when a change reaches agent/, and their failure fails under the Integration tests quality gate', async () => {
  const failing = { rule: 'go-test:failed', location: 'softwarefactory/agent TestAToolBelowItsMinimumIsOutdated' };
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, goCheck], scopedConfiguration: agentScope }),
    changedSet: async base => ({ files: ['agent/doctor/doctor.go'], deleted: [], base }),
    staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({}) }],
    goTests: async () => {
      events.push('go-tests');
      return { name: 'go test', ms: 1, ok: false, check: 'go-tests', findings: [failing] };
    },
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 1);
  assert.ok(events.includes('go-tests'));
  assert.ok(!events.some(event => event.startsWith('run ')), 'no TypeScript test file');
  assert.match(
    outcome.report,
    /FAILURE: quality gate Integration tests \(go-tests\): go-test:failed at softwarefactory\/agent TestAToolBelowItsMinimumIsOutdated/,
  );
});

test('validation by change leaves the Go tests out when no change reaches agent/', async () => {
  const { steps, events } = fakeSteps({
    loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, goCheck] }),
    changedSet: async base => ({ files: ['src/a.ts'], deleted: [], base }),
    staticAnalysis: async () => [{ name: 'depcruise', ms: 1, ok: true, check: 'boundaries', graph: graphOf({ 'src/a.ts': [] }) }],
  });
  const outcome = await runTier({ tier: 'ci', filters: [] }, steps);
  assert.equal(outcome.exitCode, 0, outcome.report);
  assert.ok(!events.includes('go-tests'));
});

test('the Go tests report each failed test, and a package that failed without a failed test (a build error) as the package', () => {
  const events = [
    { Action: 'run', Package: 'softwarefactory/agent', Test: 'TestA' },
    { Action: 'fail', Package: 'softwarefactory/agent', Test: 'TestA' },
    { Action: 'fail', Package: 'softwarefactory/agent' },
    { Action: 'pass', Package: 'softwarefactory/agent/contract' },
    { Action: 'fail', Package: 'softwarefactory/agent/doctor' },
  ];
  const output = ['# softwarefactory/agent/doctor', ...events.map(event => JSON.stringify(event))].join('\n');
  assert.deepEqual(goTestFindings(output), [
    { rule: 'go-test:failed', location: 'softwarefactory/agent TestA' },
    { rule: 'go-test:failed', location: 'softwarefactory/agent/doctor' },
  ]);
});

const commitCheck = {
  id: 'commit-messages',
  gate: 'Commit messages',
  tier: 'full',
  appliesTo: ['**'],
  scope: 'branch',
  cadence: 'change',
  costSeconds: 1,
};

test('commit-messages runs in ci, even on a documentation-only change, and in full, never in fast; its finding fails under its quality gate', async () => {
  const finding = { rule: 'commit-message:prefix', location: 'abc1234 "atualiza o guia": the subject starts with type(optional scope): ...' };
  const run = async (tier: 'fast' | 'ci' | 'full') => {
    const { steps, events } = fakeSteps({
      loadPolicy: async () => fixturePolicy({ checks: [...fixturePolicy().checks, commitCheck] }),
      changedSet: async base => ({ files: ['docs/guide.md'], deleted: [], base }),
      commitMessages: async base => {
        events.push(`commit-messages ${base}`);
        return { name: 'commit-messages', ms: 1, ok: false, check: 'commit-messages', findings: [finding] };
      },
    });
    return { outcome: await runTier({ tier, filters: [] }, steps), events };
  };
  const ci = await run('ci');
  assert.equal(ci.outcome.exitCode, 1);
  assert.ok(ci.events.includes('commit-messages main'), 'over the policy base');
  assert.match(ci.outcome.report, /FAILURE: quality gate Commit messages \(commit-messages\): commit-message:prefix at abc1234 "atualiza o guia"/);
  const full = await run('full');
  assert.ok(full.events.includes('commit-messages main'));
  assert.equal(full.outcome.exitCode, 1);
  const fast = await run('fast');
  assert.ok(!fast.events.some(event => event.startsWith('commit-messages')));
});

/**
 * A stand-in go in a root that pins it: `version` reports the pin; `test` records the capabilities the runner said the host lacks and
 * answers as the agent's tests do. TestRootfs skips itself, as the requires helper of agent/ does, only when told the host lacks
 * unprivileged-namespaces, and otherwise fails as the doctor's chroot fails there; TestOther always passes; TestPlain skips for another reason.
 */
async function goStandIn(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'go-tests-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'agent'));
  await writeFile(join(root, 'mise.toml'), 'go = "1.27.4"\n');
  const told = join(root, 'told');
  const event = (fields: Record<string, string>) => `printf '%s\\n' '${JSON.stringify({ Package: 'softwarefactory/agent', ...fields })}'`;
  const go = join(root, 'go');
  const script = [
    '#!/bin/sh',
    'if [ "$1" = version ]; then echo "go version go1.27.4 linux/amd64"; exit 0; fi',
    `printf '%s' "$FACTORY_TEST_HOST_LACKS" > '${told}'`,
    event({ Action: 'pass', Test: 'TestOther' }),
    event({ Action: 'output', Test: 'TestPlain', Output: '    a_test.go:9: no network here\n' }),
    event({ Action: 'skip', Test: 'TestPlain' }),
    'case ",$FACTORY_TEST_HOST_LACKS," in',
    '*,unprivileged-namespaces,*)',
    event({
      Action: 'output',
      Test: 'TestRootfs',
      Output: '    doctor_test.go:5: this host lacks unprivileged-namespaces (not coverage): runs tools in a chroot\n',
    }),
    event({ Action: 'skip', Test: 'TestRootfs' }),
    event({ Action: 'pass' }),
    'exit 0;;',
    '*)',
    event({ Action: 'output', Test: 'TestRootfs', Output: '    doctor_test.go:9: fork/exec /usr/bin/git: operation not permitted\n' }),
    event({ Action: 'fail', Test: 'TestRootfs' }),
    event({ Action: 'fail' }),
    'exit 1;;',
    'esac',
  ];
  await writeFile(go, script.join('\n') + '\n', { mode: 0o755 });
  const env = { PATH: process.env.PATH, FACTORY_GO: go };
  return { root, env, told: () => readFile(told, 'utf8') };
}

test('on a host lacking unprivileged-namespaces the Go tests that require it are left out and reported as not coverage, and the others still run', async t => {
  const { root, env, told } = await goStandIn(t);
  const step = await runGoTests(root, env, new AbortController().signal, new Set(['unprivileged-namespaces']));
  assert.equal(step.ok, true, step.output);
  assert.equal(await told(), 'unprivileged-namespaces');
  assert.deepEqual(step.section, ['excluded, this host lacks unprivileged-namespaces (not coverage): softwarefactory/agent TestRootfs']);
});

test('on a host with unprivileged-namespaces the Go tests that require it run, and their failure fails the step, whatever the inherited environment says', async t => {
  const { root, env, told } = await goStandIn(t);
  const step = await runGoTests(root, { ...env, FACTORY_TEST_HOST_LACKS: 'unprivileged-namespaces' }, new AbortController().signal, new Set());
  assert.equal(step.ok, false);
  assert.equal(await told(), '');
  assert.deepEqual(step.findings, [{ rule: 'go-test:failed', location: 'softwarefactory/agent TestRootfs' }]);
  assert.deepEqual(step.section ?? [], []);
});

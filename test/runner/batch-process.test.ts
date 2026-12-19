import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { childEnvironment, runTestBatch } from '../../scripts/test-runner/steps.ts';

// A batch runs several test files in one process, as the runner runs the unit files: each case writes its own fixture test files and
// runs them through the batch's process and reporter, which give each file its own time, case count and failures.
// Each case starts a process. The one whose process dies proves a death; the others have no existing point of support in process: their
// subject is what node:test reports of several files in one process (the loading of all of them, a file that does not load, the cases of
// the files interleaved under a seed), and node:test's own run() in process runs once per process (a second run() never ends).

async function batch(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>, randomSeed?: number) {
  const directory = await mkdtemp(join(tmpdir(), 'sf-batch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entries = await Promise.all(
    Object.entries(files).map(async ([name, source]) => {
      const path = join(directory, `${name}.test.mjs`);
      await writeFile(path, `import { test } from 'node:test';\n${source}`);
      return { file: `test/${name}.test.ts`, path };
    }),
  );
  const outcome = await runTestBatch(process.cwd(), childEnvironment(process.env), new AbortController().signal, entries, randomSeed);
  return { ...outcome, of: (name: string) => outcome.results.find(result => result.file === `test/${name}.test.ts`) };
}

const sleep = (ms: number) => `await new Promise(resolve => setTimeout(resolve, ${ms}))`;

test('a batch gives each file its own time, case count and failing cases, and fails when a case fails', async t => {
  const run = await batch(t, {
    slow: `test('waits', async () => { ${sleep(300)}; });\ntest('passes', () => {});`,
    failing: `test('passes', () => {});\ntest('fails', () => { throw new Error('the expected boom'); });`,
    quick: `test('passes', () => {});`,
  });
  assert.deepEqual([run.completed, run.ok], [true, false]);
  assert.deepEqual(run.results.map(result => result.file).sort(), ['test/failing.test.ts', 'test/quick.test.ts', 'test/slow.test.ts']);
  const slow = run.of('slow')!;
  assert.deepEqual([slow.ok, slow.counts], [true, { tests: 2, pass: 2, fail: 0, cancelled: 0, skipped: 0, todo: 0 }]);
  assert.ok(slow.ms >= 300 && slow.ms < 3_000, `${slow.ms} ms: the time of its own cases`);
  assert.ok(run.of('quick')!.ms < 300, 'a file is not charged with the time of the file before it');
  const failing = run.of('failing')!;
  assert.deepEqual([failing.ok, failing.counts.fail, failing.counts.pass], [false, 1, 1]);
  assert.match(failing.output!, /not ok \d+ - fails[\s\S]*the expected boom/);
});

test('a file that fails to load fails alone, with its error', async t => {
  const run = await batch(t, { broken: `throw new Error('cannot load');`, fine: `test('passes', () => {});` });
  assert.deepEqual([run.completed, run.ok, run.of('fine')!.ok, run.of('broken')!.ok], [true, false, true, false]);
  assert.match(run.of('broken')!.output!, /cannot load/);
});

test('a process that dies in the middle, even while writing a result, leaves the file it was running and those after it without one', async t => {
  // node:test runs the files of a batch in the order of their paths. The cut line is what a death in the middle of a write leaves.
  const cut = `(await import('node:fs')).appendFileSync(process.env.FACTORY_TEST_BATCH_RESULTS, '{"file":"cut');`;
  const run = await batch(t, {
    'a-passes': `test('passes', () => {});`,
    'b-dies': `test('exits', async () => { ${sleep(200)}; ${cut} process.exit(7); });`,
    'c-after': `test('passes', () => {});`,
  });
  assert.deepEqual([run.completed, run.ok], [false, false]);
  assert.deepEqual(
    run.results.map(result => [result.file, result.ok]),
    [['test/a-passes.test.ts', true]],
  );
});

test('with the seed of the random-order pass, where the cases of the files interleave, each file still gets its own count', async t => {
  const cases = (name: string) => Array.from({ length: 5 }, (_, index) => `test('${name} ${index}', () => {});`).join('\n');
  const run = await batch(t, { one: cases('one'), two: cases('two'), three: cases('three') }, 7);
  assert.deepEqual([run.completed, run.ok], [true, true]);
  assert.deepEqual(run.results.map(result => [result.file, result.counts.tests]).sort(), [
    ['test/one.test.ts', 5],
    ['test/three.test.ts', 5],
    ['test/two.test.ts', 5],
  ]);
});

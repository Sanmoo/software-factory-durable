import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { measureComplexity } from '../../scripts/test-runner/static-metrics.ts';
import { eslintArguments, prettierArguments } from '../../scripts/test-runner/steps.ts';

/** A tree with one formatted, lint-clean file and the repository's tools; `run` calls one tool as the runner's static stage does. */
async function tree() {
  const root = await mkdtemp(join(tmpdir(), 'sf-lint-cache-'));
  await symlink(resolve('node_modules'), join(root, 'node_modules'));
  await writeFile(join(root, 'eslint.config.mjs'), 'export default [{ rules: { "no-var": "error" } }];\n');
  await writeFile(join(root, 'a.js'), 'export const a = 1;\n');
  const run = (args: string[]) => {
    const exit = spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
    return { ok: exit.status === 0, output: exit.stdout + exit.stderr };
  };
  return { root, run, [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }) };
}

test('validation by change reuses the Format and Lint results of unchanged files and still reports a file the change breaks', async () => {
  await using fixture = await tree();
  assert.equal(fixture.run(prettierArguments('ci', 'all')).ok, true);
  assert.equal(fixture.run(eslintArguments('ci', 'all')).ok, true);
  assert.equal(existsSync(join(fixture.root, 'dist/.prettier-cache')), true);
  assert.equal(existsSync(join(fixture.root, 'dist/.eslint-cache')), true);

  await writeFile(join(fixture.root, 'a.js'), 'export  var a = 1\n');
  const format = fixture.run(prettierArguments('ci', 'all'));
  assert.equal(format.ok, false);
  assert.match(format.output, /a\.js/);
  const lint = fixture.run(eslintArguments('ci', 'all'));
  assert.equal(lint.ok, false);
  assert.match(lint.output, /no-var/);
});

test('the cached complexity measure still finds a function the change made too complex', async () => {
  await using fixture = await tree();
  await mkdir(join(fixture.root, 'src'));
  await writeFile(join(fixture.root, 'src/a.ts'), 'export const f = (n: number) => n;\n');
  assert.deepEqual(await measureComplexity(fixture.root, true), []);
  assert.equal(existsSync(join(fixture.root, 'dist/.complexity-cache')), true);

  const branches = Array.from({ length: 11 }, (_, i) => `  if (n === ${i}) return ${i};`).join('\n');
  await writeFile(join(fixture.root, 'src/a.ts'), `export function f(n: number) {\n${branches}\n  return -1;\n}\n`);
  assert.equal((await measureComplexity(fixture.root, true)).length, 1);
});

test('integral validation runs Format and Lint from scratch, keeping no cache', async () => {
  await using fixture = await tree();
  assert.equal(fixture.run(prettierArguments('full', 'all')).ok, true);
  assert.equal(fixture.run(eslintArguments('full', 'all')).ok, true);
  assert.equal(existsSync(join(fixture.root, 'dist')), false);
});

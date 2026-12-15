import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { removeOrphanOutput, tscArguments, tscFindings } from '../../scripts/test-runner/steps.ts';

/**
 * A two-file tree laid out like the repository (tsconfig.json with its own compiler options, outDir dist), where b.ts depends on a type of
 * a.ts. `skipLibCheck` is the repository's setting: without it every compile also checks the standard library declarations, which tripled
 * the cost of each one and made this file the most expensive of the validation by change without adding a case.
 */
async function tree(): Promise<{ root: string; tsc: (tier: 'ci' | 'full') => { ok: boolean; output: string }; [Symbol.asyncDispose]: () => Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), 'sf-tsc-'));
  await symlink(resolve('node_modules'), join(root, 'node_modules'));
  await writeFile(
    join(root, 'tsconfig.json'),
    JSON.stringify({ compilerOptions: { strict: true, module: 'NodeNext', skipLibCheck: true, rootDir: '.', outDir: 'dist', types: [] }, include: ['*.ts'] }),
  );
  await writeFile(join(root, 'a.ts'), 'export type Price = { cents: number };\n');
  await writeFile(join(root, 'b.ts'), "import type { Price } from './a.js';\nexport const total = (p: Price): number => p.cents;\n");
  return {
    root,
    tsc: tier => {
      const exit = spawnSync(process.execPath, tscArguments(tier), { cwd: root, encoding: 'utf8' });
      return { ok: exit.status === 0, output: exit.stdout + exit.stderr };
    },
    [Symbol.asyncDispose]: () => rm(root, { recursive: true, force: true }),
  };
}

const buildInfos = async (root: string) =>
  (await readdir(root, { recursive: true })).filter(file => file.endsWith('.tsbuildinfo') && !file.startsWith('node_modules'));

test('validation by change type-checks incrementally and fails with the same diagnostic as a compile from scratch when a type change breaks another file', async () => {
  await using fixture = await tree();
  assert.equal(fixture.tsc('ci').ok, true);
  assert.deepEqual(await buildInfos(fixture.root), [join('dist', 'tsconfig.tsbuildinfo')]);

  await writeFile(join(fixture.root, 'a.ts'), 'export type Price = { amount: number };\n');
  const broken = fixture.tsc('ci');
  assert.equal(broken.ok, false);
  assert.match(broken.output, /b\.ts\(2,\d+\): error TS2339/);
  const scratch = fixture.tsc('full');
  assert.equal(scratch.ok, false);
  assert.deepEqual(tscFindings(broken.output), tscFindings(scratch.output));
});

test('the compiler starts as many checkers as half the CPUs, one at least and four at most', () => {
  const checkers = (cpus: number) => tscArguments('ci', cpus).slice(3, 5).join(' ');
  assert.deepEqual([1, 2, 4, 8, 64].map(checkers), ['--checkers 1', '--checkers 1', '--checkers 2', '--checkers 4', '--checkers 4']);
});

test('validation by change keeps no compiled file whose source was deleted', async () => {
  await using fixture = await tree();
  await writeFile(join(fixture.root, 'c.ts'), 'export const gone = 1;\n');
  assert.equal(fixture.tsc('ci').ok, true);
  assert.equal(existsSync(join(fixture.root, 'dist/c.js')), true);

  await unlink(join(fixture.root, 'c.ts'));
  assert.equal(fixture.tsc('ci').ok, true);
  await removeOrphanOutput(fixture.root);
  assert.equal(existsSync(join(fixture.root, 'dist/c.js')), false);
  assert.equal(existsSync(join(fixture.root, 'dist/b.js')), true);
  assert.deepEqual(await buildInfos(fixture.root), [join('dist', 'tsconfig.tsbuildinfo')]);
});

test('integral validation type-checks the whole tree from scratch, keeping no incremental state', async () => {
  await using fixture = await tree();
  assert.equal(fixture.tsc('full').ok, true);
  assert.equal(existsSync(join(fixture.root, 'dist/b.js')), true);
  assert.deepEqual(await buildInfos(fixture.root), []);
});

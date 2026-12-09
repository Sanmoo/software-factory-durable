import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { visualEvidenceCommand, visualEvidenceRef } from '../../src/contracts/index.js';
import { remainingMs } from '../runner/budget.js';

// The Visual evidence program, with the LOCAL python3 and git: a temporary clone stands for the guest's checkout, a bare repository for the
// product repository, a temporary directory for `/artifacts/evidence`. The exact command Control derives runs as a local bash command.
const environment = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'b',
  GIT_AUTHOR_EMAIL: 'b@example.invalid',
  GIT_COMMITTER_NAME: 'b',
  GIT_COMMITTER_EMAIL: 'b@example.invalid',
  PATH: process.env.PATH ?? '',
};
const workId = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

async function guest(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-visual-evidence-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'),
    checkout = join(root, 'checkout'),
    directory = join(root, 'evidence');
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: environment, timeout: remainingMs() });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, checkout);
  await writeFile(join(checkout, 'app.txt'), 'app\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'work');
  const head = git(checkout, 'rev-parse', 'HEAD');
  const ref = visualEvidenceRef(workId, head)!;
  const run = () => {
    const command = visualEvidenceCommand({ checkout, remote: origin, ref, directory, python: 'python3' });
    const result = spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8', env: environment, timeout: remainingMs() });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as { commit: string | null; ref: string; accepted: { file: string }[]; refused: unknown[] };
  };
  return { origin, checkout, directory, head, ref, git, run };
}

test('the evidence program commits exactly the files of the directory as an orphan commit, pushes it to the hidden ref and reports the SHA', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'screen.png'), png);
  await writeFile(join(world.directory, 'after.png'), png);
  const report = world.run();
  assert.match(report.commit ?? '', /^[0-9a-f]{40}$/);
  assert.equal(report.ref, `refs/factory/evidence/${workId}/${world.head}`);
  assert.deepEqual(report.accepted, [{ file: 'after.png' }, { file: 'screen.png' }]);
  assert.deepEqual(report.refused, []);
  assert.equal(world.git(world.origin, 'rev-parse', world.ref), report.commit, 'the hidden ref points to the reported commit');
  assert.equal(world.git(world.origin, 'rev-list', '--count', report.commit!), '1', 'orphan: no parent, no history of the product');
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['after.png', 'screen.png']);
  assert.equal(world.git(world.origin, 'cat-file', '-s', `${report.commit}:screen.png`), String(png.length));
  assert.equal(world.git(world.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads'), '', 'no branch was created');
  assert.equal(world.git(world.checkout, 'rev-parse', 'HEAD'), world.head, 'the checkout is untouched');
});

test('without files in the evidence directory (or without the directory) the program pushes nothing and reports no commit', async t => {
  const world = await guest(t);
  assert.deepEqual(world.run(), { commit: null, ref: world.ref, accepted: [], refused: [] });
  await mkdir(world.directory);
  assert.deepEqual(world.run(), { commit: null, ref: world.ref, accepted: [], refused: [] });
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', world.ref], { cwd: world.origin, env: environment }).status, 1);
});

test('a name the raw link cannot carry or an entry that is not a regular file is refused with its reason, and the others are published', async t => {
  const world = await guest(t);
  await mkdir(join(world.directory, 'nested'), { recursive: true });
  await writeFile(join(world.directory, 'my screen.png'), png);
  await writeFile(join(world.directory, 'screen.png'), png);
  const report = world.run();
  assert.deepEqual(report.accepted, [{ file: 'screen.png' }]);
  assert.deepEqual(report.refused, [
    { file: 'my screen.png', reason: 'NAME_NOT_ALLOWED' },
    { file: 'nested', reason: 'NOT_A_FILE' },
  ]);
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['screen.png']);
});

test('the evidence ref is named only for a Work id and a commit the Factory issues', () => {
  assert.equal(visualEvidenceRef(workId, 'a'.repeat(40)), `refs/factory/evidence/${workId}/${'a'.repeat(40)}`);
  assert.equal(visualEvidenceRef('x', 'a'.repeat(40)), null);
  assert.equal(visualEvidenceRef(workId, 'HEAD'), null);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { factoryCommitIdentity, visualEvidenceCommand, visualEvidenceRef } from '../../src/contracts/index.js';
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
  const run = (env: NodeJS.ProcessEnv = environment) => {
    const command = visualEvidenceCommand({ checkout, remote: origin, ref, directory, python: 'python3' });
    const result = spawnSync('/bin/bash', ['-c', command], { encoding: 'utf8', env, timeout: remainingMs() });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as { commit: string | null; ref: string; accepted: { file: string; kind: string }[]; refused: unknown[] };
  };
  return { root, origin, checkout, directory, head, ref, git, run };
}

test('the evidence program commits exactly the files of the directory as an orphan commit, pushes it to the hidden ref and reports the SHA', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'screen.png'), png);
  await writeFile(join(world.directory, 'after.png'), png);
  const report = world.run();
  assert.match(report.commit ?? '', /^[0-9a-f]{40}$/);
  assert.equal(report.ref, `refs/factory/evidence/${workId}/${world.head}`);
  assert.deepEqual(report.accepted, [
    { file: 'after.png', kind: 'image' },
    { file: 'screen.png', kind: 'image' },
  ]);
  assert.deepEqual(report.refused, []);
  assert.equal(world.git(world.origin, 'rev-parse', world.ref), report.commit, 'the hidden ref points to the reported commit');
  assert.equal(world.git(world.origin, 'rev-list', '--count', report.commit!), '1', 'orphan: no parent, no history of the product');
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['after.png', 'screen.png']);
  assert.equal(world.git(world.origin, 'cat-file', '-s', `${report.commit}:screen.png`), String(png.length));
  assert.equal(world.git(world.origin, 'for-each-ref', '--format=%(refname)', 'refs/heads'), '', 'no branch was created');
  assert.equal(world.git(world.checkout, 'rev-parse', 'HEAD'), world.head, 'the checkout is untouched');
});

test('the evidence commit carries the fixed Factory identity, with no Git identity configured in the guest', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'screen.png'), png);
  const home = join(world.root, 'home');
  await mkdir(home);
  const report = world.run({ HOME: home, GIT_CONFIG_NOSYSTEM: '1', PATH: process.env.PATH ?? '' });
  const identity = `${factoryCommitIdentity.name} <${factoryCommitIdentity.email}>`;
  assert.equal(world.git(world.origin, 'log', '-1', '--format=%an <%ae>|%cn <%ce>', report.commit!), `${identity}|${identity}`);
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
  assert.deepEqual(report.accepted, [{ file: 'screen.png', kind: 'image' }]);
  assert.deepEqual(report.refused, [
    { file: 'my screen.png', reason: 'NAME_NOT_ALLOWED' },
    { file: 'nested', reason: 'NOT_A_FILE' },
  ]);
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['screen.png']);
});

// The first bytes of each type the program recognises (a file is its signature followed by filler).
const signature = {
  png,
  jpg: Buffer.from('ffd8ffe000104a464946', 'hex'),
  gif: Buffer.from('GIF89a', 'latin1'),
  webp: Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4), Buffer.from('WEBPVP8 ', 'latin1')]),
  mp4: Buffer.concat([Buffer.from('00000020', 'hex'), Buffer.from('ftypisom', 'latin1')]),
  webm: Buffer.from('1a45dfa39f4286810142f7810142f281', 'hex'),
};
const MB = 1024 * 1024;
const sized = (head: Buffer, bytes: number) => Buffer.concat([head, Buffer.alloc(bytes - head.length)]);

test('the program accepts png, jpg, gif and webp as images and mp4 and webm as links, each by its first bytes', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'a.png'), signature.png);
  await writeFile(join(world.directory, 'b.jpg'), signature.jpg);
  await writeFile(join(world.directory, 'c.jpeg'), signature.jpg);
  await writeFile(join(world.directory, 'd.gif'), signature.gif);
  await writeFile(join(world.directory, 'e.webp'), signature.webp);
  await writeFile(join(world.directory, 'f.mp4'), signature.mp4);
  await writeFile(join(world.directory, 'g.webm'), signature.webm);
  const report = world.run();
  assert.deepEqual(report.accepted, [
    { file: 'a.png', kind: 'image' },
    { file: 'b.jpg', kind: 'image' },
    { file: 'c.jpeg', kind: 'image' },
    { file: 'd.gif', kind: 'image' },
    { file: 'e.webp', kind: 'image' },
    { file: 'f.mp4', kind: 'link' },
    { file: 'g.webm', kind: 'link' },
  ]);
  assert.deepEqual(report.refused, []);
});

test('a file whose content is not the type its extension names, or of a type not allowed, is refused with its reason and the others are published', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'fake.png'), Buffer.from('#!/bin/sh\necho hi\n'));
  await writeFile(join(world.directory, 'jpeg.png'), signature.jpg);
  await writeFile(join(world.directory, 'notes.txt'), 'text');
  await writeFile(join(world.directory, 'screen.png'), png);
  const report = world.run();
  assert.deepEqual(report.accepted, [{ file: 'screen.png', kind: 'image' }]);
  assert.deepEqual(report.refused, [
    { file: 'fake.png', reason: 'CONTENT_NOT_OF_TYPE' },
    { file: 'jpeg.png', reason: 'CONTENT_NOT_OF_TYPE' },
    { file: 'notes.txt', reason: 'TYPE_NOT_ALLOWED' },
  ]);
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['screen.png']);
});

test('beyond 10 files only the excess files are refused, in name order, and the commit carries the first 10', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  const names = Array.from({ length: 12 }, (_, index) => `s${String(index).padStart(2, '0')}.png`);
  for (const name of names) await writeFile(join(world.directory, name), png);
  const report = world.run();
  assert.deepEqual(
    report.accepted.map(item => item.file),
    names.slice(0, 10),
  );
  assert.deepEqual(report.refused, [
    { file: 's10.png', reason: 'TOO_MANY_FILES' },
    { file: 's11.png', reason: 'TOO_MANY_FILES' },
  ]);
  assert.equal(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n').length, 10);
});

test('a file over 10 MB is refused alone, and the files that would take the round over 25 MB are refused, the others published', async t => {
  const world = await guest(t);
  await mkdir(world.directory);
  await writeFile(join(world.directory, 'a.png'), sized(png, 10 * MB + 1));
  await writeFile(join(world.directory, 'b.png'), sized(png, 10 * MB));
  await writeFile(join(world.directory, 'c.mp4'), sized(signature.mp4, 10 * MB));
  await writeFile(join(world.directory, 'd.png'), sized(png, 6 * MB));
  await writeFile(join(world.directory, 'e.png'), sized(png, 5 * MB));
  const report = world.run();
  assert.deepEqual(report.accepted, [
    { file: 'b.png', kind: 'image' },
    { file: 'c.mp4', kind: 'link' },
    { file: 'e.png', kind: 'image' },
  ]);
  assert.deepEqual(report.refused, [
    { file: 'a.png', reason: 'FILE_TOO_LARGE' },
    { file: 'd.png', reason: 'ROUND_TOO_LARGE' },
  ]);
  assert.deepEqual(world.git(world.origin, 'ls-tree', '--name-only', report.commit!).split('\n'), ['b.png', 'c.mp4', 'e.png']);
});

test('the evidence ref is named only for a Work id and a commit the Factory issues', () => {
  assert.equal(visualEvidenceRef(workId, 'a'.repeat(40)), `refs/factory/evidence/${workId}/${'a'.repeat(40)}`);
  assert.equal(visualEvidenceRef('x', 'a'.repeat(40)), null);
  assert.equal(visualEvidenceRef(workId, 'HEAD'), null);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointCommitSubject, factoryCommitIdentity } from '../../src/contracts/index.js';
import { checkpointProgram, runLambdaCheckpoint } from '../../src/sandbox/lambda/checkpoint.js';
import type { LambdaChannel } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';

// The fixed checkpoint program, run with the LOCAL bash and git against a temporary clone standing for the guest's checkout and a bare
// repository standing for `origin`. No guest, no channel, no network: the transport is a local process.
const branch = 'factory/3-0123abcd';
const environment = { GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', PATH: process.env.PATH ?? '' };
const localChannel = (): LambdaChannel => ({
  async exec(request) {
    const run = spawnSync('/bin/bash', ['-c', request.script], { encoding: 'utf8', timeout: remainingMs(), env: { ...environment, ...request.environment } });
    return { status: 'exited', exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  },
  close() {},
});
/** A token of the GitHub format, written in parts so that no scanner reads it as a secret of this repository. */
const tokenLike = ['gh' + 'p', 'A'.repeat(36)].join('_');

async function guest(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lambda-checkpoint-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git'),
    checkout = join(root, 'checkout');
  const git = (cwd: string, ...args: string[]) => {
    const identity = { GIT_AUTHOR_NAME: 'b', GIT_AUTHOR_EMAIL: 'b@example.invalid', GIT_COMMITTER_NAME: 'b', GIT_COMMITTER_EMAIL: 'b@example.invalid' };
    const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...environment, ...identity }, timeout: remainingMs() });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, checkout);
  git(checkout, 'checkout', '--quiet', '-b', branch);
  await writeFile(join(checkout, '.gitignore'), 'ignored/\n*.log\n');
  await writeFile(join(checkout, 'a.txt'), 'one\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'WIP 1');
  git(checkout, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  const checkpoint = (options: { lease?: string | null; published?: string | null; token?: string } = {}) =>
    runLambdaCheckpoint(localChannel(), {
      remote: origin,
      branch,
      lease: options.lease ?? null,
      published: options.published === undefined ? git(origin, 'rev-parse', `refs/heads/${branch}`) : options.published,
      token: options.token ?? 'unused-locally',
      directory: checkout,
    });
  const tip = () => git(origin, 'rev-parse', `refs/heads/${branch}`);
  const status = () => git(checkout, 'status', '--porcelain=v1', '--untracked-files=all');
  const files = (revision: string) => git(checkout, 'show', '--name-only', '--format=', revision).split('\n').sort();
  return { root, origin, checkout, git, checkpoint, tip, status, files, head: () => git(checkout, 'rev-parse', 'HEAD') };
}

test('a workspace with changed, new and ignored files is committed as the Factory and pushed to the Work branch, without the ignored ones', async t => {
  const g = await guest(t);
  const published = g.tip();
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  await writeFile(join(g.checkout, 'new file.txt'), 'x\n');
  await mkdir(join(g.checkout, 'ignored'));
  await writeFile(join(g.checkout, 'ignored', 'cache.bin'), 'rebuildable\n');
  await writeFile(join(g.checkout, 'build.log'), 'noise\n');
  // The answer says the commit is the Factory's own: the workspace held work nobody had committed.
  assert.deepEqual(await g.checkpoint(), { status: 'pushed', commit: g.head(), automatic: true });
  assert.deepEqual([g.tip(), g.git(g.checkout, 'rev-parse', 'HEAD~1'), g.status()], [g.head(), published, '']);
  assert.deepEqual(g.files('HEAD'), ['a.txt', 'new file.txt']);
  const factory = `${factoryCommitIdentity.name} <${factoryCommitIdentity.email}>`;
  assert.equal(g.git(g.checkout, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s'), `${factory}|${factory}|${checkpointCommitSubject}`);
});

test('stash entries are applied to the same commit, oldest first, and dropped', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'older.txt'), 'older\n');
  g.git(g.checkout, 'stash', '--quiet', '--include-untracked');
  await writeFile(join(g.checkout, 'a.txt'), 'newer\n');
  g.git(g.checkout, 'stash', '--quiet');
  await writeFile(join(g.checkout, 'loose.txt'), 'loose\n');
  assert.equal((await g.checkpoint()).status, 'pushed');
  assert.deepEqual(g.files('HEAD'), ['a.txt', 'loose.txt', 'older.txt']);
  assert.deepEqual([g.git(g.checkout, 'stash', 'list'), g.status(), g.tip()], ['', '', g.head()]);
});

test('a stash entry that does not apply on top of the checkpoint is left out of it: the rest is published, the answer says what was left out and no conflict marker is versioned', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'a.txt'), 'from the stash\n');
  g.git(g.checkout, 'stash', '--quiet');
  await writeFile(join(g.checkout, 'a.txt'), 'from the workspace\n');
  assert.deepEqual(await g.checkpoint(), {
    status: 'pushed',
    commit: g.head(),
    automatic: true,
    unkept: 'stash entry 0 does not apply on top of the checkpoint and was left out of it',
  });
  assert.deepEqual(
    [g.tip(), g.git(g.checkout, 'show', 'HEAD:a.txt'), g.status(), g.git(g.checkout, 'stash', 'list')],
    [g.head(), 'from the workspace', '', ''],
  );
});

test('of several stash entries only those that do not apply are left out: the others are folded into the same commit and no entry stays in the stash', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'older.txt'), 'older\n');
  g.git(g.checkout, 'stash', '--quiet', '--include-untracked');
  await writeFile(join(g.checkout, 'a.txt'), 'from the stash\n');
  g.git(g.checkout, 'stash', '--quiet');
  await writeFile(join(g.checkout, 'newer.txt'), 'newer\n');
  g.git(g.checkout, 'stash', '--quiet', '--include-untracked');
  await writeFile(join(g.checkout, 'a.txt'), 'from the workspace\n');
  assert.deepEqual(await g.checkpoint(), {
    status: 'pushed',
    commit: g.head(),
    automatic: true,
    unkept: 'stash entry 1 does not apply on top of the checkpoint and was left out of it',
  });
  assert.deepEqual(g.files('HEAD'), ['a.txt', 'newer.txt', 'older.txt']);
  assert.deepEqual(
    [g.tip(), g.git(g.checkout, 'show', 'HEAD:a.txt'), g.status(), g.git(g.checkout, 'stash', 'list')],
    [g.head(), 'from the workspace', '', ''],
  );
});

test('several entries that do not apply are named together, in the order the program met them', async t => {
  const g = await guest(t);
  for (const text of ['first', 'second']) {
    await writeFile(join(g.checkout, 'a.txt'), `${text} stash\n`);
    g.git(g.checkout, 'stash', '--quiet');
  }
  await writeFile(join(g.checkout, 'a.txt'), 'from the workspace\n');
  assert.deepEqual(await g.checkpoint(), {
    status: 'pushed',
    commit: g.head(),
    automatic: true,
    unkept: 'stash entries 1, 0 do not apply on top of the checkpoint and were left out of it',
  });
  assert.equal(g.git(g.checkout, 'stash', 'list'), '');
});

test('with nothing of the workspace committed there is no checkpoint to publish: a stash entry that does not apply refuses it, and nothing is pushed', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'a.txt'), 'from the stash\n');
  g.git(g.checkout, 'stash', '--quiet');
  await writeFile(join(g.checkout, 'a.txt'), 'from a later commit\n');
  g.git(g.checkout, 'commit', '--quiet', '-am', 'WIP 2');
  const published = g.tip();
  assert.deepEqual(await g.checkpoint(), { status: 'refused', code: 'STASH_CONFLICT', detail: 'stash entry 0 does not apply on top of the checkpoint' });
  assert.deepEqual([g.tip(), g.status(), g.git(g.checkout, 'stash', 'list').split('\n').length], [published, '', 1]);
});

test('a secret in what the checkpoint would add refuses it, names the file and never the secret, and commits and pushes nothing', async t => {
  const g = await guest(t);
  const [published, before] = [g.tip(), g.head()];
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  const outcome = await g.checkpoint();
  assert.deepEqual(outcome, { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: config.txt' });
  assert.ok(!JSON.stringify(outcome).includes(tokenLike));
  assert.deepEqual([g.tip(), g.head()], [published, before]);
  assert.deepEqual(
    g
      .status()
      .split('\n')
      .map(line => line.trim())
      .sort(),
    ['?? config.txt', 'M a.txt'],
  );
});

test('secrets in many files with long paths are still refused as secrets, with the names cut to the bound of the detail', async t => {
  const g = await guest(t);
  const published = g.tip();
  const directory = join('src', 'configuration', 'environments', 'deployment-targets');
  await mkdir(join(g.checkout, directory), { recursive: true });
  const names = ['development-local', 'integration-sandbox', 'production-eu-west-1', 'production-us-east-1', 'staging-eu-west-1', 'staging-us-east-1'];
  for (const name of names) await writeFile(join(g.checkout, directory, `${name}.env`), `TOKEN=${tokenLike}\n`);
  const outcome = await g.checkpoint();
  assert.ok(outcome.status === 'refused' && outcome.code === 'SECRET_FOUND', `answered: ${JSON.stringify(outcome)}`);
  assert.ok(outcome.detail.startsWith(`6 file(s) with a possible secret: ${directory}/development-local.env`), outcome.detail);
  assert.equal(outcome.detail.length, 300, 'the names are cut where the bound of the detail is');
  assert.ok(!JSON.stringify(outcome).includes(tokenLike));
  assert.equal(g.tip(), published);
});

test('the push credential itself and a private key block are never versioned either', async t => {
  const g = await guest(t);
  const published = g.tip();
  await writeFile(join(g.checkout, 'notes.txt'), 'the credential is hunter2-not-a-token\n');
  const expected = { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: notes.txt' };
  assert.deepEqual(await g.checkpoint({ token: 'hunter2-not-a-token' }), expected);
  await rm(join(g.checkout, 'notes.txt'));
  await writeFile(join(g.checkout, 'key.pem'), ['-----BEGIN', 'RSA PRIVATE KEY-----\n'].join(' '));
  assert.deepEqual(await g.checkpoint(), { ...expected, detail: '1 file(s) with a possible secret: key.pem' });
  assert.equal(g.tip(), published);
});

test('a long hyphenated word that merely contains `sk-` is no secret, while a key of that format after any other character still is', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'notes.md'), 'see docs/task-force-for-the-improvement-of-continuous-integration-pipelines.md\n');
  assert.equal((await g.checkpoint()).status, 'pushed');
  const published = g.tip();
  const key = ['sk', 'A'.repeat(48)].join('-');
  for (const [file, line] of [
    ['quoted.txt', `key="${key}"`],
    ['assigned.txt', `OPENAI_API_KEY=${key}`],
    ['bearer.txt', `Authorization: Bearer ${key}`],
    ['first.txt', key],
  ] as const) {
    await writeFile(join(g.checkout, file), `${line}\n`);
    assert.deepEqual(await g.checkpoint(), { status: 'refused', code: 'SECRET_FOUND', detail: `1 file(s) with a possible secret: ${file}` });
    await rm(join(g.checkout, file));
  }
  assert.equal(g.tip(), published);
});

test('a secret on a line that begins with plus signs, as the nested commands of a shell trace do, is refused like any other', async t => {
  const g = await guest(t);
  const published = g.tip();
  for (const signs of ['+', '++', '+++', '++++']) {
    await writeFile(join(g.checkout, 'trace.txt'), `${signs} curl -H 'Authorization: token ${tokenLike}' https://example.invalid\n`);
    assert.deepEqual(await g.checkpoint(), { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: trace.txt' }, signs);
  }
  assert.equal(g.tip(), published);
});

test('a secret in a stash entry refuses the checkpoint as well', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  g.git(g.checkout, 'stash', '--quiet', '--include-untracked');
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  const published = g.tip();
  const outcome = await g.checkpoint();
  assert.deepEqual(outcome, { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret in stash entry 0: config.txt' });
  assert.equal(g.tip(), published);
});

test('a secret in a commit of the Builder that origin does not have refuses the checkpoint before anything is committed, and nothing reaches origin', async t => {
  const g = await guest(t);
  const published = g.tip();
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  g.git(g.checkout, 'add', 'config.txt');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'local only');
  await writeFile(join(g.checkout, 'config.txt'), 'token=removed\n');
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  const before = g.head();
  const outcome = await g.checkpoint({ lease: published, published });
  assert.deepEqual(outcome, { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret in commits not on origin: config.txt' });
  assert.ok(!JSON.stringify(outcome).includes(tokenLike));
  assert.deepEqual([g.tip(), g.head()], [published, before]);
  assert.deepEqual(
    g
      .status()
      .split('\n')
      .map(line => line.trim())
      .sort(),
    ['M a.txt', 'M config.txt'],
  );
});

test('without an origin tip the Factory could read, the commits the guest does not know on any remote are the ones scanned', async t => {
  const g = await guest(t);
  const published = g.tip();
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  g.git(g.checkout, 'add', 'config.txt');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'local only');
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  const outcome = await g.checkpoint({ published: null });
  assert.equal(outcome.status === 'refused' && outcome.code, 'SECRET_FOUND');
  assert.equal(g.tip(), published);
});

test('an origin tip the guest does not have (origin moved and nothing was fetched) is no bound: the commits the guest knows on no remote are the ones scanned', async t => {
  const g = await guest(t);
  const published = g.tip();
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  g.git(g.checkout, 'add', 'config.txt');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'local only');
  const outcome = await g.checkpoint({ published: '9'.repeat(40) });
  assert.deepEqual(outcome, { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret in commits not on origin: config.txt' });
  assert.equal(g.tip(), published);
});

test('what origin already has is not scanned again: a published commit never refuses a checkpoint, and the local commit is published with it, named as one no review round approved', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'config.txt'), `token=${tokenLike}\n`);
  g.git(g.checkout, 'add', 'config.txt');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'already on origin');
  g.git(g.checkout, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  const published = g.tip();
  await writeFile(join(g.checkout, 'b.txt'), 'local\n');
  g.git(g.checkout, 'add', 'b.txt');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'local only');
  const local = g.head();
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  assert.deepEqual(await g.checkpoint({ lease: published, published }), { status: 'pushed', commit: g.head(), automatic: true, commits: [local] });
  assert.equal(g.tip(), g.head());
});

test('a workspace with nothing left uncommitted is published as it is, with no commit of the Factory, and the answer names the commits of the Builder it publishes, oldest first', async t => {
  const g = await guest(t);
  const published = g.tip();
  for (const name of ['b.txt', 'c.txt']) {
    await writeFile(join(g.checkout, name), `${name}\n`);
    g.git(g.checkout, 'add', '.');
    g.git(g.checkout, 'commit', '--quiet', '-m', `the Builder work ${name}`);
  }
  const commits = [g.git(g.checkout, 'rev-parse', 'HEAD~1'), g.head()];
  const head = g.head();
  assert.deepEqual(await g.checkpoint({ lease: published }), { status: 'pushed', commit: head, commits });
  // HEAD is what the Builder left, it is the Work branch tip now, and the workspace stays clean: nothing was committed here.
  assert.deepEqual([g.head(), g.tip(), g.status()], [head, head, '']);
  assert.equal(g.git(g.checkout, 'rev-list', '--count', `${published}..HEAD`), '2');
  assert.equal(
    g
      .git(g.checkout, 'log', '-2', '--format=%an')
      .split('\n')
      .every(name => name === 'b'),
    true,
    'no commit of the Factory is among them',
  );
});

test('a dirty workspace on top of the commits of the Builder publishes both, and the answer names only the commits that were already committed', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'b.txt'), 'b\n');
  g.git(g.checkout, 'add', '.');
  g.git(g.checkout, 'commit', '--quiet', '-m', 'the Builder work');
  const builder = [g.head()];
  await writeFile(join(g.checkout, 'c.txt'), 'c\n');
  const outcome = await g.checkpoint();
  assert.deepEqual(outcome, { status: 'pushed', commit: g.head(), automatic: true, commits: builder });
  // The Factory's commit holds only what was left uncommitted; the Builder's own commit is under it.
  assert.deepEqual([g.files('HEAD'), g.files('HEAD~1')], [['c.txt'], ['b.txt']]);
  assert.equal(g.git(g.checkout, 'log', '-1', '--format=%s'), checkpointCommitSubject, 'the commit of the Factory is on top of the one of the Builder');
});

test('the push is leased on the origin tip the Factory read: a tip that moved away refuses the checkpoint and stays as it is', async t => {
  const g = await guest(t);
  const read = g.tip();
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  const other = join(g.root, 'other');
  g.git(g.root, 'clone', '--quiet', '--branch', branch, g.origin, other);
  await writeFile(join(other, 'b.txt'), 'someone else\n');
  g.git(other, 'add', '.');
  g.git(other, 'commit', '--quiet', '-m', 'someone else');
  g.git(other, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`);
  const moved = g.tip();
  assert.deepEqual(await g.checkpoint({ lease: read }), { status: 'refused', code: 'PUSH_REJECTED', detail: 'the Work branch did not take the checkpoint' });
  assert.equal(g.tip(), moved);
});

test('a lease on the tip the guest already follows publishes the checkpoint on top of it', async t => {
  const g = await guest(t);
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  assert.equal((await g.checkpoint({ lease: g.tip() })).status, 'pushed');
  assert.equal(g.tip(), g.head());
});

test('hooks of the repository never run, and a value the host would not place in a script yields no program', async t => {
  const g = await guest(t);
  const marker = join(g.root, 'hook-ran');
  for (const hook of ['pre-commit', 'pre-push', 'commit-msg']) {
    await writeFile(join(g.checkout, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\nexit 1\n`);
    await chmod(join(g.checkout, '.git', 'hooks', hook), 0o755);
  }
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  assert.equal((await g.checkpoint()).status, 'pushed');
  await assert.rejects(readFile(marker), { code: 'ENOENT' });
  const request = { remote: 'https://github.com/acme/project.git', branch, lease: null, published: null, token: 'ghs_secretvalue' };
  const program = checkpointProgram(request)!;
  assert.ok(!program.script.includes('ghs_secretvalue'));
  assert.equal(program.environment?.FACTORY_GIT_TOKEN, 'ghs_secretvalue');
  for (const invalid of [
    { branch: '--upload-pack=x' },
    { branch: 'bad..branch' },
    { remote: '-x' },
    { lease: 'not-a-commit' },
    { published: 'not-a-commit' },
    { token: '' },
  ])
    assert.equal(checkpointProgram({ ...request, ...invalid }), null);
  assert.deepEqual(await runLambdaCheckpoint(localChannel(), { ...request, branch: 'bad..branch' }), {
    status: 'unavailable',
    code: 'CHECKPOINT_REQUEST_INVALID',
  });
});

test('anything but the one answer line of the program is no answer', async () => {
  const answering = (stdout: string, exitCode = 0): LambdaChannel => ({ exec: async () => ({ status: 'exited', exitCode, stdout, stderr: '' }), close() {} });
  const request = { remote: 'https://github.com/acme/project.git', branch, lease: null, published: null, token: 't' };
  const sha = 'a'.repeat(40);
  assert.deepEqual(await runLambdaCheckpoint(answering(`noise\nCHECKPOINT pushed ${sha}\n`), request), { status: 'pushed', commit: sha });
  const left = 'stash entry 0 does not apply on top of the checkpoint and was left out of it';
  assert.deepEqual(await runLambdaCheckpoint(answering(`CHECKPOINT pushed ${sha} unkept ${left}\n`), request), { status: 'pushed', commit: sha, unkept: left });
  assert.deepEqual(await runLambdaCheckpoint(answering(`CHECKPOINT pushed ${sha} unkept ${'x'.repeat(301)}\n`), request), {
    status: 'unavailable',
    code: 'CHECKPOINT_NOT_ANSWERED',
  });
  assert.deepEqual(await runLambdaCheckpoint(answering(`CHECKPOINT pushed ${sha} unkept \n`), request), {
    status: 'unavailable',
    code: 'CHECKPOINT_NOT_ANSWERED',
  });
  assert.deepEqual(await runLambdaCheckpoint(answering('CHECKPOINT refused SOMETHING_ELSE detail\n'), request), {
    status: 'unavailable',
    code: 'CHECKPOINT_NOT_ANSWERED',
  });
  assert.deepEqual(await runLambdaCheckpoint(answering(`CHECKPOINT pushed ${sha}\n`, 3), request), { status: 'unavailable', code: 'CHECKPOINT_NOT_ANSWERED' });
  assert.deepEqual(await runLambdaCheckpoint({ exec: async () => ({ status: 'lost' }), close() {} }, request), {
    status: 'unavailable',
    code: 'CHECKPOINT_CHANNEL_FAILED',
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changedSet } from '../../scripts/test-runner/changes.ts';
import { execute, scanSecrets, uncommittedFiles } from '../../scripts/test-runner/steps.ts';

function repository() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-changes-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  const commit = (message: string) => {
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '--allow-empty', '-m', message);
  };
  git('init', '-q', '-b', 'main');
  return {
    dir,
    git,
    commit,
    write: (file: string, text = 'x') => writeFileSync(join(dir, file), text),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('a branch compares against its merge base and includes the working tree, untracked and deleted files', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.write('gone.ts');
  repo.commit('base');
  repo.git('switch', '-q', '-c', 'change');
  repo.write('b.ts');
  repo.commit('committed change');
  repo.write('a.ts', 'edited');
  repo.write('new.ts');
  rmSync(join(repo.dir, 'gone.ts'));
  const change = changedSet(repo.dir, 'main');
  assert.deepEqual(change.files, ['a.ts', 'b.ts', 'gone.ts', 'new.ts']);
  assert.deepEqual(change.deleted, ['gone.ts']);
});

test('on the base tip the change is what landed with the tip commit', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.commit('one');
  repo.write('b.ts');
  repo.commit('two');
  assert.deepEqual(changedSet(repo.dir, 'main').files, ['b.ts']);
});

test('an unknown base, a root commit on the base tip, or unrelated history widen instead of reading as no change', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.commit('root');
  assert.match(changedSet(repo.dir, 'nope').widened ?? '', /base nope does not resolve/);
  assert.match(changedSet(repo.dir, 'main').widened ?? '', /no earlier commit/);
  repo.git('switch', '-q', '--orphan', 'other');
  repo.write('z.ts');
  repo.commit('unrelated');
  assert.match(changedSet(repo.dir, 'main').widened ?? '', /shares no history/);
});

test('a new branch still at the base tip measures its working tree, not the tip commit; detached at the tip measures the tip', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.commit('one');
  repo.write('b.ts');
  repo.commit('two');
  repo.git('switch', '-q', '-c', 'change');
  repo.write('c.ts');
  const change = changedSet(repo.dir, 'main');
  assert.equal(change.widened, undefined);
  assert.deepEqual(change.files, ['c.ts']);
  rmSync(join(repo.dir, 'c.ts'));
  repo.git('switch', '-q', '--detach', 'main');
  assert.deepEqual(changedSet(repo.dir, 'main').files, ['b.ts']);
});

test('the uncommitted files of the Secrets scan leave out a nested repository, which git lists as one directory entry', async t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.commit('base');
  repo.write('a.ts', 'edited');
  repo.write('new.ts');
  mkdirSync(join(repo.dir, 'tools/agent-a'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: join(repo.dir, 'tools/agent-a') });
  writeFileSync(join(repo.dir, 'tools/agent-a/inner.ts'), 'x');
  assert.deepEqual(await uncommittedFiles(repo.dir, process.env, new AbortController().signal), ['a.ts', 'new.ts']);
});

/** A repository the Secrets scan can run in: the pinned scanner of this checkout and the given tolerance policy. */
function scannable(policy: string) {
  const repo = repository();
  copyFileSync('mise.toml', join(repo.dir, 'mise.toml'));
  mkdirSync(join(repo.dir, 'scripts/test-runner'), { recursive: true });
  repo.write('scripts/test-runner/secrets-tolerated.json', policy);
  repo.commit('base');
  return repo;
}

test('an unreadable tolerance policy fails the Secrets scan under its own rule, naming the policy', async t => {
  const repo = scannable('{');
  t.after(repo.cleanup);
  const { findings } = await scanSecrets(repo.dir, process.env, new AbortController().signal);
  assert.deepEqual(
    findings.map(item => item.rule),
    ['secrets-tolerance-unreadable'],
  );
  assert.match(findings[0]!.location, /^scripts\/test-runner\/secrets-tolerated\.json: /);
});

// root reads through file modes, so the scenario does not exist for it.
test('a file the Secrets scan cannot read fails it under another rule, naming the file', { skip: process.getuid?.() === 0 }, async t => {
  const repo = scannable('{"entries": []}');
  t.after(repo.cleanup);
  repo.write('locked.ts');
  chmodSync(join(repo.dir, 'locked.ts'), 0o000);
  const { findings } = await scanSecrets(repo.dir, process.env, new AbortController().signal);
  assert.deepEqual(
    findings.map(item => item.rule),
    ['secrets-scan-unreadable'],
  );
  assert.match(findings[0]!.location, /^locked\.ts: EACCES/);
});

test('a process result keeps each stream apart from the combined output', async () => {
  const script = "process.stdout.write('{}'); process.stderr.write('warning')";
  const exit = await execute(process.execPath, ['-e', script], '.', process.env, new AbortController().signal);
  assert.deepEqual([exit.code, exit.stdout, exit.stderr, exit.output.length], [0, '{}', 'warning', 9]);
});

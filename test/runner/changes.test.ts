import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { changedSet } from '../../scripts/test-runner/changes.ts';
import { execute, gitleaksBinary, scanSecrets, uncommittedFiles } from '../../scripts/test-runner/steps.ts';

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

/** A stand-in for gitleaks that answers `version` the way the scanner does. */
function standIn(directory: string, version: string) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, 'gitleaks');
  writeFileSync(path, `#!/bin/sh\necho ${version}\n`, { mode: 0o755 });
  return path;
}

test('the pinned gitleaks is found without mise: FACTORY_GITLEAKS alone when set, else PATH, else ~/.local/bin; the pinned version is still checked', async t => {
  const root = mkdtempSync(join(tmpdir(), 'sf-gitleaks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'mise.toml'), '[tools]\ngitleaks = "9.9.9"\n');
  const home = join(root, 'home');
  const pinnedOnPath = standIn(join(root, 'on-path'), '9.9.9');
  const staleOnPath = standIn(join(root, 'stale'), '1.0.0');
  const find = (env: NodeJS.ProcessEnv) => gitleaksBinary(root, { HOME: home, ...env }, new AbortController().signal);

  assert.deepEqual(await find({ FACTORY_GITLEAKS: pinnedOnPath, PATH: '' }), { path: pinnedOnPath }, 'the explicit variable');
  assert.deepEqual(
    await find({ FACTORY_GITLEAKS: staleOnPath, PATH: dirname(pinnedOnPath) }),
    { problem: `${staleOnPath} is not gitleaks 9.9.9` },
    'the explicit variable is the only candidate',
  );
  assert.deepEqual(
    await find({ PATH: `${dirname(staleOnPath)}:${dirname(pinnedOnPath)}` }),
    { path: pinnedOnPath },
    'a stale gitleaks earlier on PATH does not hide the pinned one',
  );

  const local = standIn(join(home, '.local/bin'), '9.9.9');
  assert.deepEqual(await find({ PATH: dirname(staleOnPath) }), { path: local }, 'the account bin directory, which a guest without root installs into');

  rmSync(local);
  assert.deepEqual(
    await find({ PATH: dirname(staleOnPath) }),
    { problem: `${staleOnPath} is not gitleaks 9.9.9` },
    'only another version: it says which binary it found',
  );
  assert.deepEqual(await find({ PATH: '' }), { problem: 'gitleaks 9.9.9 is not installed (looked in FACTORY_GITLEAKS, mise, PATH and ~/.local/bin)' });
  writeFileSync(join(root, 'mise.toml'), '[tools]\n');
  assert.deepEqual(await find({ PATH: '' }), { problem: 'mise.toml pins no gitleaks version' });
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

/** A file the scanner reports: a well-formed fake AWS access key, put together here so that this file holds none. */
const credentials = (id: string) => `aws_access_key_id = ${'AKIA' + id}\naws_secret_access_key = ${'q8Vt2LmX9pR4sN7w' + 'K1zB6yH3cJ0dF5gA2eU8iO4t'}\n`;
const scanned = async (dir: string, cached = true) =>
  (await scanSecrets(dir, process.env, new AbortController().signal, cached)).findings.map(item => `${item.rule} ${item.location}`);
const scanRecord = (dir: string) => join(dir, '.git/software-factory-secrets-scan.json');

test('a history the Secrets scan recorded is not read again: it is reported from the record, a later commit is read, and integral validation reads it all', async t => {
  const repo = scannable('{"entries": []}');
  t.after(repo.cleanup);
  repo.write('first.txt', credentials('Z7QX4L2M3N5P6R7S'));
  repo.commit('first');
  const first = await scanned(repo.dir);
  assert.ok(first.length && first.every(item => item.includes('first.txt') && item.includes('(commit ')), first.join());
  const history = () => execFileSync('git', ['rev-list', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).split('\n').filter(Boolean);
  const record = readFileSync(scanRecord(repo.dir), 'utf8');
  assert.deepEqual((JSON.parse(record) as { scanned: string[] }).scanned, history());
  // The record is what is reported, since nothing is left to read: a line it names differently is reported as it names it.
  const altered = record.replaceAll('"line":1,', '"line":77,');
  writeFileSync(scanRecord(repo.dir), altered);
  assert.ok((await scanned(repo.dir)).some(item => item.includes('first.txt:77:')));
  assert.deepEqual(await scanned(repo.dir, false), first, 'integral validation reads the history');
  assert.equal(readFileSync(scanRecord(repo.dir), 'utf8'), altered, 'and writes no record');
  // A scan under other attributes is another scan (they decide the patch git prints for a commit): the history is read again.
  mkdirSync(join(repo.dir, '.git/info'), { recursive: true });
  writeFileSync(join(repo.dir, '.git/info/attributes'), '*.md text\n');
  assert.deepEqual(await scanned(repo.dir), first);
  repo.write('second.txt', credentials('Y6PW3K2L4M5N7Q6R'));
  repo.commit('second');
  const both = await scanned(repo.dir);
  assert.deepEqual(
    both.filter(item => item.includes('first.txt')),
    first,
  );
  assert.deepEqual(
    both.filter(item => item.includes('second.txt')).map(item => item.split(' ')[0]),
    first.map(item => item.split(' ')[0]),
    both.join(),
  );
  // A commit that left the history of HEAD is no longer reported.
  repo.git('reset', '-q', '--hard', 'HEAD~1');
  assert.deepEqual(await scanned(repo.dir), first);
});

test('a process result keeps each stream apart from the combined output', async () => {
  const script = "process.stdout.write('{}'); process.stderr.write('warning')";
  const exit = await execute(process.execPath, ['-e', script], '.', process.env, new AbortController().signal);
  assert.deepEqual([exit.code, exit.stdout, exit.stderr, exit.output.length], [0, '{}', 'warning', 9]);
});

test('the change set carries each changed test list as it is at the base and in the change; one missing at the base widens, naming it', t => {
  const repo = repository();
  t.after(repo.cleanup);
  mkdirSync(join(repo.dir, 'test'));
  repo.write('test/tiers.json', 'base tiers');
  repo.write('test/levels.json', 'levels');
  repo.commit('base');
  repo.git('switch', '-q', '-c', 'change');
  repo.write('test/tiers.json', 'committed tiers');
  repo.commit('committed change');
  repo.write('test/tiers.json', 'work tiers');
  const lists = ['test/tiers.json', 'test/levels.json', 'test/other.json'];
  assert.deepEqual(changedSet(repo.dir, 'main', undefined, lists).lists, { 'test/tiers.json': { base: 'base tiers', work: 'work tiers' } });
  rmSync(join(repo.dir, 'test/tiers.json'));
  assert.deepEqual(changedSet(repo.dir, 'main', undefined, lists).lists, { 'test/tiers.json': { base: 'base tiers' } });
  repo.write('test/other.json', 'new');
  assert.match(changedSet(repo.dir, 'main', undefined, lists).widened ?? '', /^the base test\/other\.json cannot be read at [0-9a-f]{12}$/);
  assert.equal(changedSet(repo.dir, 'main').widened, undefined, 'without lists to compare, nothing is read');
});

/** A branch over `factory/lower` with its own commit and a trunk commit it does not contain; `origin/factory/lower` resolves. */
function stackedRepository() {
  const repo = repository();
  repo.write('a.ts');
  repo.commit('main base');
  repo.git('switch', '-q', '-c', 'factory/lower');
  repo.write('stack.ts');
  repo.commit('the stack change');
  const stackTip = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo.dir, encoding: 'utf8' }).trim();
  repo.git('switch', '-q', 'main');
  repo.write('trunk.ts');
  repo.commit('the trunk change');
  repo.git('update-ref', 'refs/remotes/origin/factory/lower', stackTip);
  repo.git('switch', '-q', '-c', 'work', stackTip);
  repo.write('mine.ts');
  repo.commit('my change');
  return repo;
}

test('FACTORY_BASE compares against origin/<base>, reports that base, and without it the policy base stands', t => {
  const repo = stackedRepository();
  t.after(repo.cleanup);
  const stacked = changedSet(repo.dir, 'main', undefined, [], { FACTORY_BASE: 'factory/lower' });
  assert.deepEqual(stacked.files, ['mine.ts'], 'only what changed since the Base branch');
  assert.equal(stacked.base, 'origin/factory/lower');
  const fromTrunk = changedSet(repo.dir, 'main');
  assert.equal(fromTrunk.base, 'main', 'no variable: the policy base');
  assert.deepEqual(fromTrunk.files, ['mine.ts', 'stack.ts'], 'the stack is part of the change against the trunk');
});

test('VALIDATION_BASE wins over FACTORY_BASE when both are set', t => {
  const repo = stackedRepository();
  t.after(repo.cleanup);
  const change = changedSet(repo.dir, 'main', undefined, [], { VALIDATION_BASE: 'main', FACTORY_BASE: 'factory/lower' });
  assert.equal(change.base, 'main');
  assert.deepEqual(change.files, ['mine.ts', 'stack.ts']);
});

test('an origin/<FACTORY_BASE> that does not resolve widens and names the base in the reason', t => {
  const repo = stackedRepository();
  t.after(repo.cleanup);
  const change = changedSet(repo.dir, 'main', undefined, [], { FACTORY_BASE: 'factory/missing' });
  assert.equal(change.base, 'origin/factory/missing');
  assert.match(change.widened ?? '', /the comparison base origin\/factory\/missing does not resolve/);
});

test('a trunk Work compares against origin/<trunk> and keeps measuring the tip commit it measured against the local branch', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.write('a.ts');
  repo.commit('one');
  repo.write('b.ts');
  repo.commit('two');
  repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  const change = changedSet(repo.dir, 'main', undefined, [], { FACTORY_BASE: 'main' });
  assert.equal(change.base, 'origin/main');
  assert.deepEqual(change.files, ['b.ts'], 'on the trunk tip, the change is still the tip commit');
});

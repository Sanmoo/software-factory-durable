import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkCommitMessages } from '../../scripts/test-runner/commit-messages.ts';
import { scanCommitMessages } from '../../scripts/test-runner/steps.ts';

function repository() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-commits-'));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const identity = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];
  let files = 0;
  const commit = (message: string) => {
    writeFileSync(join(dir, `file-${files++}.md`), 'x');
    git('add', '-A');
    git(...identity, 'commit', '-q', '--cleanup=verbatim', '-m', message);
    return git('rev-parse', '--short', 'HEAD');
  };
  git('init', '-q', '-b', 'main');
  commit('chore: base');
  return { dir, git, identity, commit, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test('a branch whose commits follow the rule has no finding and counts the commits it read', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  repo.commit('feat(runner): confere as mensagens de commit');
  repo.commit('fix: corrige o corte\n\nO corpo explica o porquê.');
  repo.commit('docs(guides): the subject may be in English');
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', commits: 3, findings: [] });
});

test('every commit off the rule is reported at once, with its short SHA, its subject and the rule it breaks', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  const bare = repo.commit('corrige a mensagem');
  const unknown = repo.commit('feature(runner): tipo fora da lista');
  const long = 'fix: ' + 'a'.repeat(116);
  const tooLong = repo.commit(long);
  const glued = repo.commit('test: corpo sem linha em branco\nO corpo colado ao assunto.');
  const result = checkCommitMessages(repo.dir, 'main');
  assert.ok('findings' in result);
  assert.equal(result.commits, 4);
  assert.deepEqual(
    result.findings.map(finding => [finding.sha, finding.subject, finding.rule]),
    [
      [bare, 'corrige a mensagem', 'prefix'],
      [unknown, 'feature(runner): tipo fora da lista', 'prefix'],
      [tooLong, long, 'length'],
      [glued, 'test: corpo sem linha em branco', 'blank-line'],
    ],
  );
});

test('a subject of exactly 120 characters with accents is within the limit, counted in characters, not bytes', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  const subject = 'docs: ' + 'ção'.repeat(38);
  assert.equal([...subject].length, 120);
  repo.commit(subject);
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', commits: 1, findings: [] });
});

test('the Factory checkpoint commit has no exemption and fails the prefix rule', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  const checkpoint = repo.commit('WIP: automatic Factory checkpoint');
  const result = checkCommitMessages(repo.dir, 'main');
  assert.ok('findings' in result);
  assert.deepEqual(
    result.findings.map(finding => [finding.sha, finding.rule]),
    [[checkpoint, 'prefix']],
  );
});

test('a merge commit, whose subject comes from git, is left out', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  repo.commit('feat: lado da branch');
  repo.git('switch', '-q', 'main');
  repo.commit('fix: lado da base');
  repo.git('switch', '-q', 'change');
  repo.git(...repo.identity, 'merge', '-q', '--no-edit', 'main');
  assert.match(repo.git('log', '-1', '--format=%s'), /^Merge branch/);
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', commits: 1, findings: [] });
});

test('HEAD at the base, or behind it, reads 0 commits', t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.commit('não segue a regra, mas já está na base');
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', commits: 0, findings: [] });
  repo.git('switch', '-q', '--detach', 'HEAD~1');
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', commits: 0, findings: [] });
});

test('a base that does not resolve, or shares no history with HEAD, fails with the reason instead of reading 0 commits', t => {
  const repo = repository();
  t.after(repo.cleanup);
  assert.deepEqual(checkCommitMessages(repo.dir, 'nope'), { base: 'nope', failure: 'the base nope does not resolve to a commit' });
  repo.git('switch', '-q', '--orphan', 'other');
  repo.commit('chore: história sem relação');
  assert.deepEqual(checkCommitMessages(repo.dir, 'main'), { base: 'main', failure: 'HEAD shares no history with main' });
});

test('the commit-messages step of the runner fails on a commit off the rule and passes on a documentation-only branch on the rule', async t => {
  const repo = repository();
  t.after(repo.cleanup);
  repo.git('switch', '-q', '-c', 'change');
  repo.commit('docs: só documentação');
  const passed = await scanCommitMessages(repo.dir, 'main', {});
  assert.equal(passed.ok, true);
  assert.equal(passed.check, 'commit-messages');
  assert.deepEqual(passed.findings, []);
  assert.match(passed.output ?? '', /1 commits? since the merge base with main/);
  const bad = repo.commit('atualiza o guia');
  const failed = await scanCommitMessages(repo.dir, 'main', { VALIDATION_BASE: 'main' });
  assert.equal(failed.ok, false);
  assert.deepEqual(
    failed.findings?.map(finding => finding.rule),
    ['commit-message:prefix'],
  );
  assert.ok(failed.findings?.[0]?.location.startsWith(`${bad} "atualiza o guia": `), failed.findings?.[0]?.location);
  const unresolved = await scanCommitMessages(repo.dir, 'main', { VALIDATION_BASE: 'nope' });
  assert.equal(unresolved.ok, false);
  assert.deepEqual(unresolved.findings, [{ rule: 'commit-message:base', location: 'the base nope does not resolve to a commit' }]);
});

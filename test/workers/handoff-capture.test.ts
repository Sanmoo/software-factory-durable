import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handoffBranchRefusal, handoffFailureDetailSchema, handoffSummarySchema, parseHandoffSummary } from '../../src/workers/handoff.js';
import { handoffCommand } from '../../src/workers/handoff-program.js';
import { handoffCaptureProgram, reviewerReadLineBytes } from './long-line-patch.fixture.js';
import { captureHandoff } from '../../src/workers/builder-handoff.js';

// The capture program is GUEST code (constant, Factory-owned, run by the Host through the Builder's own binding). This test runs the same
// constant against a TEST-OWNED local repository on the host, with the guest paths passed as arguments; it is never run on a guest tree here.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'f',
      GIT_AUTHOR_EMAIL: 'f@x',
      GIT_COMMITTER_NAME: 'f',
      GIT_COMMITTER_EMAIL: 'f@x',
    },
  }).trim();
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'handoff-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'workspace', 'checkout');
  const artifacts = join(dir, 'artifacts');
  await mkdir(checkout, { recursive: true });
  git(checkout, 'init', '-q', '-b', 'main');
  await writeFile(join(checkout, 'kept.txt'), 'kept\n');
  await writeFile(join(checkout, 'removed.txt'), 'bye\n');
  await writeFile(join(checkout, 'staged.txt'), 'one\n');
  await writeFile(join(checkout, 'unstaged.txt'), 'one\n');
  await writeFile(join(checkout, '.gitignore'), 'build/\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  const base = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', '-b', 'factory/3-abcdef12');
  await writeFile(join(checkout, 'committed.txt'), 'new committed\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'work');
  await writeFile(join(checkout, 'staged.txt'), 'two\n');
  git(checkout, 'add', 'staged.txt');
  await writeFile(join(checkout, 'unstaged.txt'), 'two\n');
  await unlink(join(checkout, 'removed.txt'));
  await mkdir(join(checkout, 'docs'));
  await writeFile(join(checkout, 'docs', 'untracked.md'), '# new\n');
  await mkdir(join(checkout, 'build'));
  await writeFile(join(checkout, 'build', 'generated.bin'), 'ignored output');
  for (const [kind, version, complete] of [
    ['spec', 'v1', false],
    ['spec', 'v2', true],
    ['instructions', 'v1', true],
  ] as const) {
    await mkdir(join(artifacts, kind, version), { recursive: true });
    await writeFile(join(artifacts, kind, version, 'sources.json'), JSON.stringify({ version, complete }));
  }
  return { dir, checkout, artifacts, base };
}
const run = (f: { checkout: string; artifacts: string; base: string }, round = '1', preserve?: string, branch?: string) =>
  execFileSync(
    '/usr/bin/python3',
    [
      '-I',
      '-S',
      '-c',
      handoffCaptureProgram,
      f.checkout,
      f.artifacts,
      round,
      f.base,
      '/workspace/checkout',
      '/artifacts',
      ...(preserve === undefined && branch === undefined ? [] : ['capture', preserve ?? '-', ...(branch === undefined ? [] : [branch])]),
    ],
    { encoding: 'utf8', stdio: 'pipe' },
  );

test('AC1: the handoff index covers committed, staged, unstaged, new and removed paths with Git/base metadata, without a clean tree or candidate commit', async t => {
  const f = await fixture(t);
  const summary = JSON.parse(run(f));
  const index = JSON.parse(await readFile(join(f.artifacts, 'review', 'r1', 'index.json'), 'utf8'));
  assert.equal(summary.indexSha256, sha(await readFile(join(f.artifacts, 'review', 'r1', 'index.json'))));
  assert.deepEqual(
    [summary.round, summary.index, summary.base, summary.branch, summary.head, summary.mergeBase],
    [1, '/artifacts/review/r1/index.json', f.base, 'factory/3-abcdef12', git(f.checkout, 'rev-parse', 'HEAD'), f.base],
  );
  const byPath = Object.fromEntries(index.entries.map((entry: { path: string }) => [entry.path, entry]));
  assert.deepEqual(Object.keys(byPath).sort(), ['committed.txt', 'docs/untracked.md', 'removed.txt', 'staged.txt', 'unstaged.txt']);
  assert.equal(byPath['committed.txt'].committed, 'A');
  assert.equal(byPath['staged.txt'].staged, 'M');
  assert.equal(byPath['unstaged.txt'].unstaged, 'M');
  assert.equal(byPath['removed.txt'].unstaged, 'D');
  assert.equal(byPath['removed.txt'].present, false);
  assert.equal(byPath['docs/untracked.md'].untracked, true);
  assert.equal(byPath['docs/untracked.md'].guestPath, '/workspace/checkout/docs/untracked.md');
  assert.equal(byPath['unstaged.txt'].sha256, sha('two\n'), 'identity by content hash of the working file');
  assert.equal(byPath['build/generated.bin'], undefined, 'ignored generated output is not part of the proposal');
  assert.deepEqual(summary.counts, { entries: 5, committed: 1, staged: 1, unstaged: 2, untracked: 1, removed: 1 });
  // Preserved request/instructions versions: the latest COMPLETE version, by path and hash.
  assert.deepEqual([summary.spec.version, summary.spec.sources], ['v2', '/artifacts/spec/v2/sources.json']);
  assert.equal(summary.instructions.version, 'v1');
  for (const name of ['committed', 'staged', 'unstaged'] as const) {
    const patch = await readFile(join(f.artifacts, 'review', 'r1', `${name}.patch`));
    assert.equal(summary.patches[name].sha256, sha(patch));
    assert.equal(summary.patches[name].path, `/artifacts/review/r1/${name}.patch`);
  }
  assert.match(await readFile(join(f.artifacts, 'review', 'r1', 'staged.patch'), 'utf8'), /\+two/);
  assert.match(await readFile(join(f.artifacts, 'review', 'r1', 'committed.patch'), 'utf8'), /new committed/);
  assert.match(index.reviewerNote, /read/);
});

test('a handoff refused for the checkout branch names the expected branch and the state found, or a detached HEAD by its commit', () => {
  const expected = 'factory/3-abcdef12';
  assert.equal(handoffBranchRefusal(expected, { branch: expected, head: 'b'.repeat(40) }), null);
  const other = handoffBranchRefusal(expected, { branch: 'factory/3-other', head: 'b'.repeat(40) })!;
  assert.match(other, /^HANDOFF_BRANCH_MISMATCH: .*no review round happened/);
  assert.match(other, new RegExp(`Expected branch '${expected}'`));
  assert.match(other, /branch 'factory\/3-other'/);
  const detached = handoffBranchRefusal(expected, { branch: null, head: 'b'.repeat(40) })!;
  assert.match(detached, /^HANDOFF_BRANCH_MISMATCH: /);
  assert.match(detached, /HEAD destacado em b{40}/);
  assert.match(detached, new RegExp(`Expected branch '${expected}'`));
  assert.match(detached, /call handoff again/);
  const closing = handoffBranchRefusal(expected, { branch: 'factory/3-other', head: 'b'.repeat(40) }, true)!;
  assert.match(closing, /end your turn/);
  assert.doesNotMatch(closing, /call handoff again/);
});

test('a capture off the expected branch reports the summary without leaving round files, so the same round is captured after the fix', async t => {
  const f = await fixture(t);
  const refused = JSON.parse(run(f, '1', undefined, 'factory/3-other'));
  assert.equal(refused.branch, 'factory/3-abcdef12');
  await assert.rejects(readFile(join(f.artifacts, 'review', 'r1', 'index.json'), 'utf8'), 'no index of a refused capture exists');
  const captured = JSON.parse(run(f, '1', undefined, 'factory/3-abcdef12'));
  assert.equal(captured.round, 1);
  assert.equal(captured.branch, 'factory/3-abcdef12');
  assert.ok((await readFile(join(f.artifacts, 'review', 'r1', 'index.json'), 'utf8')).length > 0);
});

test('the identity of the committed patch is kept by a clean rebase onto a moved base, and changes with the patch', async t => {
  const f = await fixture(t);
  const first = JSON.parse(run(f));
  assert.match(first.patchId, /^[0-9a-f]{40}$/);
  git(f.checkout, 'stash', '-q', '-u');
  git(f.checkout, 'checkout', '-q', 'main');
  await writeFile(join(f.checkout, 'kept.txt'), 'a line above\nkept\n');
  git(f.checkout, 'commit', '-q', '-am', 'the base moves');
  const moved = git(f.checkout, 'rev-parse', 'HEAD');
  git(f.checkout, 'checkout', '-q', 'factory/3-abcdef12');
  git(f.checkout, 'rebase', '-q', 'main');
  const rebased = JSON.parse(run({ ...f, base: moved }, '2'));
  assert.notEqual(rebased.head, first.head);
  assert.equal(rebased.patchId, first.patchId);
  await writeFile(join(f.checkout, 'committed.txt'), 'another change\n');
  git(f.checkout, 'commit', '-q', '-am', 'more work');
  assert.notEqual(JSON.parse(run({ ...f, base: moved }, '3')).patchId, first.patchId);
});

test('AC1: a round directory is never overwritten and invalid inputs are refused before any effect', async t => {
  const f = await fixture(t);
  run(f);
  assert.throws(() => run(f), 'second capture of the same round fails instead of overwriting');
  assert.throws(() => run(f, '../x'));
  assert.throws(() =>
    execFileSync('/usr/bin/python3', ['-I', '-S', '-c', handoffCaptureProgram, f.checkout, f.artifacts, '2', 'HEAD', '/workspace/checkout', '/artifacts'], {
      stdio: 'pipe',
    }),
  );
  const command = handoffCommand(2, f.base, reviewerReadLineBytes);
  assert.ok(command.length < 16384, 'fits the Builder Bash command bound');
  assert.match(
    command,
    /^exec \/usr\/bin\/python3 -I -S - \/workspace\/checkout \/artifacts 2 [0-9a-f]{40} \/workspace\/checkout \/artifacts <<'FACTORY_HANDOFF_EOF'\n/,
  );
  assert.throws(() => handoffCommand(0, f.base, reviewerReadLineBytes));
  assert.throws(() => handoffCommand(1, 'main', reviewerReadLineBytes));
});

test('real-run fix 1: the capture works on a checkout git sees as owned by someone else (guest root over the FUSE uid), without system/global config', async t => {
  const f = await fixture(t);
  // Git's own test switch reproduces "dubious ownership" on the host; the system safe.directory of the guest profile is NOT read (NOSYSTEM).
  const marker = '"GIT_OPTIONAL_LOCKS": "0"}';
  assert.ok(handoffCaptureProgram.includes(marker));
  const program = handoffCaptureProgram.replace(marker, '"GIT_OPTIONAL_LOCKS": "0", "GIT_TEST_ASSUME_DIFFERENT_OWNER": "1"}');
  const summary = JSON.parse(
    execFileSync('/usr/bin/python3', ['-I', '-S', '-c', program, f.checkout, f.artifacts, '1', f.base, '/workspace/checkout', '/artifacts'], {
      encoding: 'utf8',
      stdio: 'pipe',
    }),
  );
  assert.equal(summary.counts.entries, 5);
  assert.match(handoffCaptureProgram, /"-c", "safe\.directory=" \+ checkout/, 'only the exact checkout is trusted, on the command line');
  assert.match(handoffCaptureProgram, /"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "\/dev\/null"/, 'isolation kept');
});

test('real-run fix 2: every failure writes one machine code line to stderr, and the Host surfaces it in the handoff failure', async t => {
  const f = await fixture(t);
  const failure = (args: string[]) => {
    try {
      execFileSync('/usr/bin/python3', ['-I', '-S', '-c', handoffCaptureProgram, ...args], { encoding: 'utf8', stdio: 'pipe' });
    } catch (error) {
      return String((error as { stderr: string }).stderr);
    }
    assert.fail('expected a failure');
  };
  assert.equal(
    failure([f.checkout, f.artifacts, '1', 'f'.repeat(40), '/workspace/checkout', '/artifacts']),
    'FACTORY_HANDOFF_ERROR GIT_FAILED git-merge-base\n',
  );
  assert.equal(failure([f.checkout, f.artifacts, 'x', f.base, '/workspace/checkout', '/artifacts']), 'FACTORY_HANDOFF_ERROR INPUT_INVALID input\n');
  run(f);
  assert.equal(failure([f.checkout, f.artifacts, '1', f.base, '/workspace/checkout', '/artifacts']), 'FACTORY_HANDOFF_ERROR ROUND_EXISTS write\n');
  const context = { workId: 'w', executionId: 'e', invocationId: 'b', role: 'builder' as const, environmentRef: 'env', bootRef: 'boot', phaseId: 'p' };
  const sandbox = {
    async executeTool(_context: unknown, _call: unknown, onData?: (data: Buffer) => void | Promise<void>) {
      await onData?.(Buffer.from('FACTORY_HANDOFF_ERROR GIT_FAILED git-head\n'));
      return {
        status: 'success' as const,
        format: 'text' as const,
        reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
        bytes: 41,
        encoding: 'base64' as const,
        data: '',
        nextOffset: 0,
        exitCode: 3,
      };
    },
  };
  assert.deepEqual(await captureHandoff(context, sandbox, 1, f.base, reviewerReadLineBytes, new AbortController().signal), {
    round: 1,
    status: 'failure',
    code: 'HANDOFF_CAPTURE_FAILED',
    detail: 'GIT_FAILED:git-head',
  });
});

test('ticket 21: with `preserve` the capture reports whether the authorized remote tip is an ancestor of HEAD (constant program, never the model)', async t => {
  const f = await fixture(t);
  const human = git(f.checkout, 'rev-parse', 'HEAD'); // the "remote" commit to preserve
  git(f.checkout, 'stash', '-q', '-u');
  await writeFile(join(f.checkout, 'factory.txt'), 'factory on top\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'factory rebased on top of the human commit');
  const kept = JSON.parse(run(f, '1', human));
  assert.deepEqual(kept.preserved, { commit: human, ancestor: true });
  assert.deepEqual(JSON.parse(await readFile(join(f.artifacts, 'review', 'r1', 'index.json'), 'utf8')).preserved, kept.preserved, 'the index carries it too');
  git(f.checkout, 'reset', '-q', '--hard', f.base); // the human commit dropped (rewritten history)
  await writeFile(join(f.checkout, 'factory.txt'), 'factory only\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'factory without the human commit');
  assert.deepEqual(JSON.parse(run(f, '2', human)).preserved, { commit: human, ancestor: false });
  assert.deepEqual(JSON.parse(run(f, '3', '9'.repeat(40))).preserved, { commit: '9'.repeat(40), ancestor: false }, 'a commit never fetched is not preserved');
  assert.deepEqual(JSON.parse(run(f, '4')).preserved, undefined, 'absent unless asked');
  assert.deepEqual(
    JSON.parse(run(f, '6', human, 'factory/3-abcdef12')).preserved,
    { commit: human, ancestor: false },
    'the expected branch travels with preserve',
  );
  assert.throws(
    () =>
      execFileSync(
        '/usr/bin/python3',
        ['-I', '-S', '-c', handoffCaptureProgram, f.checkout, f.artifacts, '5', f.base, '/workspace/checkout', '/artifacts', 'probe', human],
        { stdio: 'pipe' },
      ),
    /status 2|exit/i,
    'probe mode never takes a preserve argument',
  );
  assert.match(handoffCommand(1, f.base, reviewerReadLineBytes, human), new RegExp(` capture ${human} <<'FACTORY_HANDOFF_EOF'`));
  assert.throws(() => handoffCommand(1, f.base, reviewerReadLineBytes, 'not-a-commit'), /HANDOFF_INPUT_INVALID/);
  const summary = JSON.stringify(kept);
  assert.throws(() => parseHandoffSummary(summary, 1, f.base), /HANDOFF_CAPTURE_INVALID/, 'an unrequested ancestry answer is refused');
  assert.throws(() => parseHandoffSummary(summary, 1, f.base, '9'.repeat(40)), /HANDOFF_CAPTURE_INVALID/, 'an answer about another commit is refused');
  assert.deepEqual(parseHandoffSummary(summary, 1, f.base, human).preserved, { commit: human, ancestor: true });
});

test("q34-ghadv-v2/v3: a reconciliation capture writes the Builder's OWN patch (authorized tip..HEAD) and lists only its own changed files; the human file is context", async t => {
  const f = await fixture(t);
  git(f.checkout, 'stash', '-q', '-u');
  await writeFile(join(f.checkout, 'human.md'), '# human\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'human commit on the Factory branch');
  const human = git(f.checkout, 'rev-parse', 'HEAD');
  await writeFile(join(f.checkout, 'factory.md'), 'factory result on top of the human commit\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'factory rebased on top');
  await writeFile(join(f.checkout, 'notes.md'), 'untracked own work\n');
  const summary = JSON.parse(run(f, '1', human));
  assert.ok(summary.changed.includes('/workspace/checkout/human.md'), 'the base-relative listing still shows the human file (context)');
  assert.deepEqual(
    summary.ownChanged,
    ['/workspace/checkout/committed.txt', '/workspace/checkout/factory.md', '/workspace/checkout/notes.md'].filter(path => !path.endsWith('committed.txt')),
    'only what changed on top of the authorized tip (and the working tree)',
  );
  assert.equal(summary.ownChangedTruncated, false);
  const own = await readFile(join(f.artifacts, 'review', 'r1', 'own.patch'), 'utf8');
  assert.equal(summary.patches.own.path, '/artifacts/review/r1/own.patch');
  assert.equal(summary.patches.own.sha256, sha(own));
  assert.match(own, /factory\.md/);
  assert.doesNotMatch(own, /human\.md/, 'the human commit is never part of the own patch');
  assert.deepEqual(parseHandoffSummary(JSON.stringify(summary), 1, f.base, human).patches.own, summary.patches.own);
  // Not an ancestor (the human commit dropped): no own patch is offered, the verification refuses it anyway.
  git(f.checkout, 'reset', '-q', '--hard', f.base);
  await writeFile(join(f.checkout, 'factory.md'), 'factory only\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'factory without the human commit');
  const dropped = JSON.parse(run(f, '2', human));
  assert.deepEqual([dropped.patches.own, dropped.ownChanged], [undefined, undefined]);
  const plain = JSON.parse(run(f, '3'));
  assert.deepEqual([plain.patches.own, plain.ownChanged], [undefined, undefined], 'absent outside a reconciliation');
  const forged = JSON.stringify({ ...plain, ownChanged: [] });
  assert.throws(() => parseHandoffSummary(forged, 3, f.base), /HANDOFF_CAPTURE_INVALID/, 'an own listing without a preserved ancestor is refused');
});

test('the handoff lists the commits of the branch since the base, oldest first, so a reviewer can check "one commit per step"', async t => {
  const f = await fixture(t);
  const long = '🚀'.repeat(150);
  for (const step of ['step two', long]) {
    await writeFile(join(f.checkout, `${step.length}.txt`), `${step}\n`);
    git(f.checkout, 'add', '.');
    git(f.checkout, 'commit', '-q', '-m', step, '-m', 'body never listed');
  }
  const summary = parseHandoffSummary(run(f), 1, f.base);
  const log = git(f.checkout, 'log', '--reverse', '--format=%H', `${f.base}..HEAD`).split('\n');
  assert.deepEqual(summary.commits, [
    { sha: log[0], subject: 'work', author: 'f' },
    { sha: log[1], subject: 'step two', author: 'f' },
    { sha: log[2], subject: '🚀'.repeat(100), author: 'f' },
  ]);
  assert.deepEqual([summary.commitsTruncated, summary.commitCount], [false, 3]);
  const index = JSON.parse(await readFile(join(f.artifacts, 'review', 'r1', 'index.json'), 'utf8'));
  assert.deepEqual(index.commits, summary.commits, 'the reviewer reads the same list in the index');
});

test('the handoff names the merge commits of the branch since the base, and none for a branch without one', async t => {
  const f = await fixture(t);
  assert.deepEqual(parseHandoffSummary(run(f), 1, f.base).merges, [], 'a linear branch has no merge commit');
  // The base moved on main and the Work branch took it by merge.
  git(f.checkout, 'stash', '-q', '--include-untracked');
  git(f.checkout, 'checkout', '-q', 'main');
  git(f.checkout, 'commit', '-q', '--allow-empty', '-m', 'main moved');
  const moved = git(f.checkout, 'rev-parse', 'HEAD');
  git(f.checkout, 'checkout', '-q', 'factory/3-abcdef12');
  git(f.checkout, 'merge', '-q', '--no-ff', '-m', 'Merge main', 'main');
  const merge = git(f.checkout, 'rev-parse', 'HEAD');
  const summary = parseHandoffSummary(run(f, '2'), 2, f.base);
  assert.deepEqual(summary.merges, [merge]);
  assert.ok(
    summary.commits!.some(commit => commit.sha === moved),
    'the base commits it took are in its range as well, never as a merge',
  );
  const index = JSON.parse(await readFile(join(f.artifacts, 'review', 'r2', 'index.json'), 'utf8'));
  assert.deepEqual(index.merges, [merge], 'the reviewer reads the same list in the index');
  assert.deepEqual(parseHandoffSummary(run({ ...f, base: moved }, '3'), 3, moved).merges, [merge], 'over the moved base, the merge is still its own');
});

test('a branch with more than 20 commits lists the latest 20 and declares the truncation', async t => {
  const f = await fixture(t);
  for (let i = 0; i < 22; i++) git(f.checkout, 'commit', '-q', '--allow-empty', '-m', `step ${i}`);
  const summary = parseHandoffSummary(run(f), 1, f.base);
  assert.equal(summary.commits!.length, 20);
  assert.deepEqual([summary.commits![0]!.subject, summary.commits![19]!.subject], ['step 2', 'step 21']);
  assert.deepEqual([summary.commitsTruncated, summary.commitCount], [true, 23]);
});

test('the size of a patch is not held to the counter bound, while a counter above the bound is still refused', async t => {
  const f = await fixture(t);
  await writeFile(join(f.checkout, 'asset.txt'), `${'x'.repeat(1_100_000)}\n`);
  git(f.checkout, 'add', 'asset.txt');
  git(f.checkout, 'commit', '-q', '-m', 'a large asset');
  const summary = JSON.parse(run(f));
  assert.ok(summary.patches.committed.bytes > 1_000_000, 'the capture program reports a patch above the old bound');
  assert.ok(parseHandoffSummary(JSON.stringify(summary), 1, f.base).patches.committed.bytes > 1_000_000, 'and the round of review starts on that summary');
  const large = 1_138_516;
  const patches = {
    committed: { ...summary.patches.committed, bytes: large },
    staged: { ...summary.patches.staged, bytes: large },
    unstaged: { ...summary.patches.unstaged, bytes: large },
    own: { path: '/artifacts/review/r1/own.patch', bytes: Number.MAX_SAFE_INTEGER, sha256: summary.patches.committed.sha256 },
  };
  const captured = { ...summary, patches, ownChanged: [], ownChangedTruncated: false, preserved: { commit: '9'.repeat(40), ancestor: true } };
  const parsed = parseHandoffSummary(JSON.stringify(captured), 1, f.base, '9'.repeat(40));
  assert.deepEqual(
    [parsed.patches.committed.bytes, parsed.patches.staged.bytes, parsed.patches.unstaged.bytes, parsed.patches.own!.bytes],
    [large, large, large, Number.MAX_SAFE_INTEGER],
    'only the size of the guest file travels in the summary, so a patch above the counter bound is part of a valid one',
  );
  const refused = (input: unknown) => {
    const result = handoffSummarySchema.safeParse(input);
    return result.success ? [] : result.error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`);
  };
  assert.equal(handoffSummarySchema.safeParse({ ...captured, commitCount: 1_000_000 }).success, true, 'the counter bound itself is accepted');
  assert.deepEqual(refused({ ...captured, counts: { ...summary.counts, entries: 1_000_001 } }), ['counts.entries:too_big']);
  assert.deepEqual(refused({ ...captured, commitCount: 1_000_001 }), ['commitCount:too_big']);
  const bytes = (value: number) => refused({ ...captured, patches: { ...patches, committed: { ...patches.committed, bytes: value } } });
  assert.deepEqual(bytes(-1), ['patches.committed.bytes:too_small'], 'a patch size stays a non-negative integer');
  assert.deepEqual([...new Set(bytes(Number.MAX_SAFE_INTEGER + 1))], ['patches.committed.bytes:too_big'], 'and stays a safe one');
});

test('a refused summary tells the capture which field failed and with which problem code, never a value or text of the guest', async t => {
  const f = await fixture(t);
  const summary = JSON.parse(run(f));
  const context = { workId: 'w', executionId: 'e', invocationId: 'b', role: 'builder' as const, environmentRef: 'env', bootRef: 'boot', phaseId: 'p' };
  const captured = (input: unknown) =>
    captureHandoff(
      context,
      {
        async executeTool(_context: unknown, _call: unknown, onData?: (data: Buffer) => void | Promise<void>) {
          await onData?.(Buffer.from(JSON.stringify(input)));
          return {
            status: 'success' as const,
            format: 'text' as const,
            reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
            bytes: 1,
            encoding: 'base64' as const,
            data: '',
            nextOffset: 0,
            exitCode: 0,
          };
        },
      },
      1,
      f.base,
      reviewerReadLineBytes,
      new AbortController().signal,
    );
  assert.deepEqual(await captured({ ...summary, counts: { ...summary.counts, entries: 1_000_001 } }), {
    round: 1,
    status: 'failure',
    code: 'HANDOFF_CAPTURE_INVALID',
    detail: 'counts.entries:too_big',
  });
  assert.deepEqual(await captured({ ...summary, patches: { ...summary.patches, committed: { ...summary.patches.committed, bytes: -1 } } }), {
    round: 1,
    status: 'failure',
    code: 'HANDOFF_CAPTURE_INVALID',
    detail: 'patches.committed.bytes:too_small',
  });
  const unrecognized = await captured({ ...summary, ['guest-value '.repeat(20)]: 1 });
  assert.deepEqual(unrecognized, { round: 1, status: 'failure', code: 'HANDOFF_CAPTURE_INVALID', detail: '$:unrecognized_keys' });
  assert.doesNotMatch(JSON.stringify(unrecognized), /guest-value/, 'a key the guest chose never reaches the record');
  assert.deepEqual(await captured({ ...summary, round: 2 }), { round: 1, status: 'failure', code: 'HANDOFF_CAPTURE_INVALID' }, 'a mismatch carries no field');
  for (const detail of ['counts.entries:too_big', 'patches.committed.bytes:too_small', '$:unrecognized_keys', 'GIT_FAILED:git-head'])
    assert.ok(handoffFailureDetailSchema.safeParse(detail).success, `${detail} is a detail the record carries`);
  assert.equal(handoffFailureDetailSchema.safeParse('the guest said no').success, false, 'never free text of the guest');
});

// The patches the Reviewer reads describe each changed binary file by path and never by content, so regenerated images no longer bury the text
// of the change in thousands of lines of `GIT binary patch`. The identity of the patch keeps the binary content in its input.
const png = (seed: number) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]), Buffer.alloc(2048, seed)]);

async function imageFixture(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'handoff804-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'workspace', 'checkout');
  const artifacts = join(dir, 'artifacts');
  await mkdir(join(checkout, 'assets'), { recursive: true });
  git(checkout, 'init', '-q', '-b', 'main');
  await writeFile(join(checkout, 'notes.md'), 'notes\n');
  await writeFile(join(checkout, 'assets', 'kept.png'), png(1));
  await writeFile(join(checkout, 'assets', 'gone.png'), png(2));
  git(checkout, 'add', '.');
  git(checkout, 'commit', '-q', '-m', 'base');
  const base = git(checkout, 'rev-parse', 'HEAD');
  git(checkout, 'checkout', '-q', '-b', 'factory/804-ddd9cd12');
  return { dir, checkout, artifacts, base };
}
const patchText = (f: { artifacts: string }, round: number, name: string) => readFile(join(f.artifacts, 'review', `r${round}`, `${name}.patch`), 'utf8');

test('AC1/AC2: with images changed, committed, staged, unstaged and own patches name every changed binary path and carry none of its content', async t => {
  const f = await imageFixture(t);
  await writeFile(join(f.checkout, 'assets', 'fresh.png'), png(3));
  await writeFile(join(f.checkout, 'assets', 'kept.png'), png(4));
  await writeFile(join(f.checkout, 'notes.md'), 'notes\nadded line\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'regenerate the images');
  git(f.checkout, 'rm', '-q', 'assets/gone.png');
  await writeFile(join(f.checkout, 'assets', 'kept.png'), png(5));
  const summary = parseHandoffSummary(run(f, '1', f.base), 1, f.base, f.base);
  const notice = /^Binary files .* differ$/m;
  const cases = {
    committed: { names: ['assets/fresh.png', 'assets/kept.png'], absent: ['assets/gone.png'] },
    staged: { names: ['assets/gone.png'], absent: ['assets/fresh.png', 'assets/kept.png'] },
    unstaged: { names: ['assets/kept.png'], absent: ['assets/fresh.png', 'assets/gone.png'] },
    own: { names: ['assets/fresh.png', 'assets/kept.png'], absent: ['assets/gone.png'] },
  } as const;
  for (const [name, wanted] of Object.entries(cases)) {
    const patch = await patchText(f, 1, name);
    for (const path of wanted.names) assert.match(patch, new RegExp(`^diff --git a/${path} b/${path}$`, 'm'), `${name} names ${path}`);
    for (const path of wanted.absent) assert.doesNotMatch(patch, new RegExp(`diff --git a/${path} `), `${name} never shows ${path}`);
    assert.match(patch, notice, `${name} says the binary changed without its content`);
    assert.doesNotMatch(patch, /GIT binary patch/, `${name} carries no binary payload`);
    assert.doesNotMatch(patch, /^(literal|delta) [0-9]+$/m, `${name} carries no encoded binary block`);
    assert.ok(patch.length < 4096, `${name} stays a few lines (${patch.length} bytes)`);
  }
  const committed = await patchText(f, 1, 'committed');
  assert.match(committed, /^\+added line$/m, 'AC2: every changed line of text is still shown');
  for (const name of ['committed', 'staged', 'unstaged', 'own'] as const) {
    assert.ok(summary.patches[name]!.bytes > 0, `${name} is not empty: a change of images alone still writes a patch`);
    assert.equal(summary.patches[name]!.bytes, (await readFile(join(f.artifacts, 'review', 'r1', `${name}.patch`))).length);
  }
});

test('AC3/AC4: a change of images only still writes a non-empty, fully readable patch that the round keeps as a required input', async t => {
  const f = await imageFixture(t);
  await writeFile(join(f.checkout, 'assets', 'kept.png'), png(6));
  git(f.checkout, 'commit', '-q', '-m', 'regenerate one image', '-a');
  const handoff = parseHandoffSummary(run(f, '1'), 1, f.base);
  const patch = await patchText(f, 1, 'committed');
  // A round keeps every non-empty patch as a required input (the rule that lists them in src/control/rules/review.ts): a change of images
  // alone still starts a review, on a patch a reviewer reads to its end.
  assert.ok(handoff.patches.committed.bytes > 0, 'the patch of a binary-only change is not empty');
  assert.match(patch, /^Binary files a\/assets\/kept\.png and b\/assets\/kept\.png differ$/m);
  assert.doesNotMatch(patch, /GIT binary patch/);
  assert.ok(patch.length < 1024, `the whole patch is a few lines a reviewer reads to the end (${patch.length} bytes)`);
  assert.ok(patch.split('\n').length <= 8, 'and no longer than a handful of lines');
});

test('AC5: changing only the bytes of an image changes both the patchId and the content identity of the proposal', async t => {
  const f = await imageFixture(t);
  await writeFile(join(f.checkout, 'assets', 'kept.png'), png(7));
  git(f.checkout, 'commit', '-q', '-m', 'regenerate one image', '-a');
  const first = JSON.parse(run(f, '1'));
  assert.match(first.patchId, /^[0-9a-f]{40}$/);
  await writeFile(join(f.checkout, 'assets', 'kept.png'), png(8));
  git(f.checkout, 'commit', '-q', '--amend', '--no-edit', '-a');
  const amended = JSON.parse(run(f, '2'));
  assert.deepEqual([amended.changed, amended.counts], [first.changed, first.counts], 'the same single path changed: only the bytes of the image differ');
  assert.notEqual(amended.content.sha256, first.content.sha256, 'the content identity of the proposal follows the bytes of the image');
  assert.notEqual(amended.patchId, first.patchId, 'and so does the identity of the patch, computed with the binary content');
});

test('the capture reads the Workflow patch the Builder wrote in the artifact area, and the tree of the workflow directory at HEAD', async t => {
  const f = await fixture(t);
  const without = JSON.parse(run(f));
  assert.equal(without.workflowPatch, undefined, 'no Workflow patch without the file');
  assert.equal(without.workflowsTree, null, 'HEAD has no workflow directory');
  const patch = 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n+on: pull_request\n';
  await writeFile(join(f.artifacts, 'workflow.patch'), patch);
  const withPatch = JSON.parse(run(f, '2'));
  assert.deepEqual(withPatch.workflowPatch, { bytes: Buffer.byteLength(patch), sha256: sha(patch), text: patch });
  assert.deepEqual(parseHandoffSummary(JSON.stringify(withPatch), 2, f.base).workflowPatch, withPatch.workflowPatch);
  const index = JSON.parse(await readFile(join(f.artifacts, 'review', 'r2', 'index.json'), 'utf8'));
  assert.deepEqual(index.workflowPatch, withPatch.workflowPatch, 'the reviewers see it in the index');
  // A workflow change on the branch (the developer applies the patch) moves the tree the capture reports.
  await mkdir(join(f.checkout, '.github', 'workflows'), { recursive: true });
  await writeFile(join(f.checkout, '.github', 'workflows', 'ci.yml'), 'on: pull_request\n');
  git(f.checkout, 'add', '.github');
  git(f.checkout, 'commit', '-q', '-m', 'apply the workflow patch');
  const applied = JSON.parse(run(f, '3'));
  assert.equal(applied.workflowsTree, git(f.checkout, 'rev-parse', 'HEAD:.github/workflows'));
});

test('a Workflow patch too large for the capture, or not UTF-8 text, is recorded by its size and hash alone', async t => {
  const f = await fixture(t);
  const large = '+x\n'.repeat(12000);
  await writeFile(join(f.artifacts, 'workflow.patch'), large);
  assert.deepEqual(JSON.parse(run(f)).workflowPatch, { bytes: Buffer.byteLength(large), sha256: sha(large), text: null });
  const binary = Buffer.from([0xff, 0xfe, 0x00]);
  await writeFile(join(f.artifacts, 'workflow.patch'), binary);
  assert.deepEqual(JSON.parse(run(f, '2')).workflowPatch, { bytes: 3, sha256: sha(binary), text: null });
});

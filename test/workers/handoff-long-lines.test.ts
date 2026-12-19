import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { handoffCommand } from '../../src/workers/handoff-program.js';
import { reviewerReadLineBytes } from '../../src/workers/read-limits.js';
import { capture, caseDirectory, caseFiles, caseRepository, diffOptions, git } from './long-line-patch.fixture.js';

// Level H: the constant capture program, over a TEST-OWNED repository shaped like the Case. A line of a patch longer than the byte limit of
// the Reviewer's read can never be covered by any window, so the program breaks it into consecutive pieces. The oracle is Git itself: the
// expected patch is what `git diff` prints, and the pieces are joined here by a rule written apart from the program.
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const marker = /^<continuation of the line above, part (\d+) of (\d+)> /;
const bytesOf = (line: string) => Buffer.byteLength(line, 'utf8');
const longest = (text: string) => Math.max(...text.split('\n').map(bytesOf));
/** The text a patch had before its long lines were broken: each continuation joins the line above it, without its marker. */
const joined = (patch: string) => {
  const lines: string[] = [];
  for (const line of patch.split('\n')) {
    const match = marker.exec(line);
    if (match && lines.length > 0) lines[lines.length - 1] += line.slice(match[0].length);
    else lines.push(line);
  }
  return lines.join('\n');
};
const written = (artifacts: string, round: number, name: string) => readFile(join(artifacts, 'review', `r${round}`, `${name}.patch`), 'utf8');
const patchIdOf = (checkout: string, base: string) =>
  execFileSync('/usr/bin/git', ['patch-id', '--stable'], {
    input: git(checkout, 'diff', '--binary', ...diffOptions, base, 'HEAD'),
    encoding: 'utf8',
  }).split(' ')[0];

test('the committed patch of the Case has no line over the byte limit of the Reviewer read, and joining the pieces gives back what Git printed', async t => {
  const f = await caseRepository(t);
  const raw = git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD');
  assert.ok(longest(raw) > reviewerReadLineBytes, 'the Case patch has lines over the limit');
  const summary = capture(f, 1);
  const patch = await written(f.artifacts, 1, 'committed');
  assert.ok(longest(patch) <= reviewerReadLineBytes, `no line over ${reviewerReadLineBytes} bytes, the longest has ${longest(patch)}`);
  assert.equal(joined(patch), raw, 'joined without the markers it is the text Git printed, byte for byte');
  assert.deepEqual(
    [summary.patches.committed.bytes, summary.patches.committed.sha256],
    [Buffer.byteLength(patch), sha(patch)],
    'the size and the hash describe the file written, which is the file the Reviewer reads',
  );
  assert.ok(summary.patches.committed.bytes > Buffer.byteLength(raw), 'the pieces carry markers, so the written file is longer than the diff');
});

test('a long line becomes consecutive pieces and each continuation says which part of how many it is', async t => {
  const f = await caseRepository(t);
  capture(f, 1);
  const lines = (await written(f.artifacts, 1, 'committed')).split('\n');
  const start = lines.findIndex(line => line.startsWith('+{"data":"') && bytesOf(line) > 40_000);
  assert.ok(start > 0, `the first piece of ${caseFiles[0][0]} is a diff line`);
  const parts = [lines[start]!];
  for (let at = start + 1; marker.test(lines[at] ?? ''); at++) parts.push(lines[at]!);
  assert.equal(parts.length, 2, `${caseFiles[0][1]} bytes need two pieces of at most ${reviewerReadLineBytes}`);
  assert.deepEqual(marker.exec(parts[1]!)!.slice(1), ['2', '2']);
});

test('a patch with no long line at all is written byte for byte as Git prints it, and the line at the limit stays whole', async t => {
  const f = await caseRepository(t);
  await writeFile(join(f.checkout, 'edge.txt'), 'a'.repeat(reviewerReadLineBytes - 1) + '\n');
  git(f.checkout, 'rm', '-q', '-r', '--', caseDirectory);
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'test: only a line at the limit');
  await writeFile(join(f.checkout, 'src.ts'), 'export const short = 2;\n');
  git(f.checkout, 'add', 'src.ts');
  await writeFile(join(f.checkout, 'src.ts'), 'export const short = 3;\n');
  capture(f, 1);
  assert.equal(await written(f.artifacts, 1, 'committed'), git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD'));
  assert.equal(await written(f.artifacts, 1, 'staged'), git(f.checkout, 'diff', ...diffOptions, '--cached'));
  assert.equal(await written(f.artifacts, 1, 'unstaged'), git(f.checkout, 'diff', ...diffOptions));
  assert.ok((await written(f.artifacts, 1, 'committed')).includes('+' + 'a'.repeat(reviewerReadLineBytes - 1) + '\n'));
});

test('the identity of the committed patch is the one of the diff Git printed, with the lines whole', async t => {
  const f = await caseRepository(t);
  const summary = capture(f, 1);
  assert.match(summary.patchId ?? '', /^[0-9a-f]{40}$/);
  assert.equal(summary.patchId, patchIdOf(f.checkout, f.base));
});

test('the marker is never the start of a line Git prints, so a joined patch has no false continuation', async t => {
  const f = await caseRepository(t);
  const raw = git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD');
  assert.equal(
    raw.split('\n').some(line => marker.test(line)),
    false,
  );
});

test('the line the capture breaks at is the limit it is given: a read with a lower limit gets lower pieces', async t => {
  const f = await caseRepository(t);
  const limit = 8192;
  capture(f, 1, [], limit);
  const patch = await written(f.artifacts, 1, 'committed');
  assert.ok(longest(patch) <= limit && longest(patch) > limit - 200, `pieces fill the limit of ${limit}, the longest has ${longest(patch)}`);
  assert.equal(joined(patch), git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD'));
  assert.throws(() => handoffCommand(1, f.base, 0), /HANDOFF_INPUT_INVALID/);
});

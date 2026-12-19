import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { reviewerReadLineBytes } from '../../src/workers/read-limits.js';
import { capture, caseRepository, diffOptions, git, oneLine } from './long-line-patch.fixture.js';

// Level H, as handoff-long-lines.test.ts: the other patches the capture writes, and a line of multibyte characters.
const marker = /^<continuation of the line above, part (\d+) of (\d+)> /;
const bytesOf = (line: string) => Buffer.byteLength(line, 'utf8');
const longest = (text: string) => Math.max(...text.split('\n').map(bytesOf));
const joined = (patch: string) => {
  const lines: string[] = [];
  for (const line of patch.split('\n')) {
    const match = marker.exec(line);
    if (match && lines.length > 0) lines[lines.length - 1] += line.slice(match[0].length);
    else lines.push(line);
  }
  return lines.join('\n');
};
const written = (artifacts: string, name: string) => readFile(join(artifacts, 'review', 'r1', `${name}.patch`), 'utf8');

test('the staged and the unstaged patch break their long lines too', async t => {
  const f = await caseRepository(t);
  await writeFile(join(f.checkout, 'staged.json'), oneLine(55_000, 3) + '\n');
  git(f.checkout, 'add', 'staged.json');
  await writeFile(join(f.checkout, 'src.ts'), 'export const short = ' + JSON.stringify(oneLine(70_000, 5)) + ';\n');
  capture(f, 1);
  for (const [name, args] of [
    ['staged', ['--cached']],
    ['unstaged', []],
  ] as const) {
    const patch = await written(f.artifacts, name);
    const raw = git(f.checkout, 'diff', ...diffOptions, ...args);
    assert.ok(longest(raw) > reviewerReadLineBytes, `the ${name} diff has a long line`);
    assert.ok(longest(patch) <= reviewerReadLineBytes, `no line over the limit in ${name}.patch`);
    assert.equal(joined(patch), raw);
  }
});

test('the own patch of a reconciliation breaks its long lines too', async t => {
  const f = await caseRepository(t);
  const tip = git(f.checkout, 'rev-parse', 'HEAD').trim();
  await writeFile(join(f.checkout, 'own.json'), oneLine(52_000, 9) + '\n');
  git(f.checkout, 'add', 'own.json');
  git(f.checkout, 'commit', '-q', '-m', 'test: the Builder work after the incorporated tip');
  const summary = capture(f, 1, ['capture', tip]);
  assert.ok(summary.patches.own, 'a reconciliation writes own.patch');
  const own = await written(f.artifacts, 'own');
  const raw = git(f.checkout, 'diff', ...diffOptions, tip, 'HEAD');
  assert.ok(longest(raw) > reviewerReadLineBytes);
  assert.ok(longest(own) <= reviewerReadLineBytes);
  assert.equal(joined(own), raw);
});

test('a line of multibyte characters is cut between characters, never inside one, and joins back byte for byte', async t => {
  const f = await caseRepository(t);
  await mkdir(join(f.checkout, 'texts'));
  await writeFile(join(f.checkout, 'texts', 'long.txt'), 'ação 🙂 界 '.repeat(14_000) + '\n');
  git(f.checkout, 'add', '.');
  git(f.checkout, 'commit', '-q', '-m', 'test: multibyte');
  capture(f, 1);
  // A fatal decoder refuses a piece that ends inside a character.
  const patch = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(join(f.artifacts, 'review', 'r1', 'committed.patch')));
  assert.ok(longest(patch) <= reviewerReadLineBytes);
  assert.equal(joined(patch), git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD'));
});

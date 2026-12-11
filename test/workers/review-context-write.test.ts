import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { writeReviewContext } from '../../src/workers/builder-handoff.js';

// The write program is GUEST code (constant, Factory-owned, run by the Host through the Builder's own binding, like the handoff capture).
// This double plays the Builder binding: it runs each fixed command with bash on the host, with the guest `/artifacts` argument pointed at a
// TEST-OWNED directory. Nothing here runs on a guest tree.
const context = { workId: 'w', executionId: 'e', invocationId: 'b', role: 'builder' as const, environmentRef: 'env', bootRef: 'boot', phaseId: 'p' };
const sha = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

async function guest(t: { after(fn: () => Promise<void>): void }) {
  const artifacts = await mkdtemp(join(tmpdir(), 'review-context-'));
  t.after(() => rm(artifacts, { recursive: true, force: true }));
  await mkdir(join(artifacts, 'review', 'r2'), { recursive: true });
  const commands: string[] = [];
  const sandbox = {
    async executeTool(_context: unknown, call: unknown, onData?: (data: Buffer) => void | Promise<void>) {
      const { command } = call as { command: string };
      commands.push(command);
      const ran = spawnSync('/bin/bash', ['-c', command.replaceAll(' /artifacts ', ` ${artifacts} `)], { encoding: 'buffer' });
      await onData?.(Buffer.concat([ran.stdout, ran.stderr]));
      return {
        status: 'success' as const,
        format: 'text' as const,
        reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
        bytes: ran.stdout.length,
        encoding: 'base64' as const,
        data: '',
        nextOffset: 0,
        exitCode: ran.status ?? 1,
      };
    },
  };
  return { artifacts, commands, sandbox };
}

test('the review context is written exclusively at /artifacts/review/rN/context-aK.md, and the sha256 returned is the content written', async t => {
  const g = await guest(t);
  // Larger than one guest command carries, with text a third party wrote (quotes, a heredoc-looking line, non-ASCII).
  const content = `# Review context\n\n${"a 'quoted' line\nFACTORY_CONTEXT_EOF\nção ✓\n".repeat(2000)}`;
  const written = await writeReviewContext(context, g.sandbox, { round: 2, attempt: 3, content }, new AbortController().signal);
  assert.deepEqual(written, { status: 'written', path: '/artifacts/review/r2/context-a3.md', sha256: sha(content) });
  assert.equal(await readFile(join(g.artifacts, 'review', 'r2', 'context-a3.md'), 'utf8'), content);
  assert.ok(g.commands.length > 1, 'a content beyond one command is written in parts');
});

test('the write is refused when the file already exists, and never overwrites it', async t => {
  const g = await guest(t);
  await writeFile(join(g.artifacts, 'review', 'r2', 'context-a1.md'), 'earlier');
  const written = await writeReviewContext(context, g.sandbox, { round: 2, attempt: 1, content: 'new' }, new AbortController().signal);
  assert.deepEqual(written, { status: 'failure', code: 'REVIEW_CONTEXT_EXISTS' });
  assert.equal(await readFile(join(g.artifacts, 'review', 'r2', 'context-a1.md'), 'utf8'), 'earlier');
});

test('a round directory the capture did not create is a failed write, never a created one', async t => {
  const g = await guest(t);
  const written = await writeReviewContext(context, g.sandbox, { round: 3, attempt: 1, content: 'x' }, new AbortController().signal);
  assert.deepEqual(written, { status: 'failure', code: 'REVIEW_CONTEXT_WRITE_FAILED' });
});

test('the program is fixed: the content only travels as base64 data, never as part of the command', async t => {
  const g = await guest(t);
  const write = (content: string) => writeReviewContext(context, g.sandbox, { round: 2, attempt: 1, content }, new AbortController().signal);
  await write("$(touch /tmp/pwned) `id` '; rm -rf / #");
  const [command] = g.commands;
  const [program, data] = command!.split("<<'FACTORY_CONTEXT_EOF'\n");
  assert.match(program!, /^exec \/usr\/bin\/python3 -I -S -c '[^']+' \/artifacts 2 1 0 last \d+ [0-9a-f]{64} $/);
  assert.match(data!, /^[A-Za-z0-9+/=]*\nFACTORY_CONTEXT_EOF\n$/);
  await rm(join(g.artifacts, 'review', 'r2', 'context-a1.md'));
  await write('other content');
  assert.equal(g.commands[1]!.split(' /artifacts ')[0], program!.split(' /artifacts ')[0], 'the same program whatever the content');
});

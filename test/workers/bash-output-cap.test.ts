import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { test, type TestContext } from 'node:test';
import { bashOutputCapBytes, builderBash, reviewerBash } from '../../src/workers/bash.js';
import type { ToolContext, ToolProjection } from '../../src/sandbox/index.js';

const context = (role: 'builder' | 'standards'): ToolContext => ({
  workId: 'cap-work',
  executionId: 'cap-exec',
  invocationId: 'cap-inv',
  role,
  environmentRef: 'cap-env',
  bootRef: 'cap-boot',
  phaseId: 'cap-phase',
});

/** The host disk is held: every native write to the output file stays pending in memory until the stream ends. */
async function holdHostDisk(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'cap-'));
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  const original = fs.createWriteStream;
  const streams: fs.WriteStream[] = [];
  fs.createWriteStream = ((...args: Parameters<typeof original>) => {
    const stream = original(...args);
    stream.cork();
    streams.push(stream);
    return stream;
  }) as typeof original;
  syncBuiltinESMExports();
  t.after(async () => {
    fs.createWriteStream = original;
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
  return streams;
}

for (const role of ['builder', 'standards'] as const)
  test(`${role}: with the host disk held, the native tool's pending output stops at the cap while the command runs to its end`, async t => {
    const streams = await holdHostDisk(t);
    const chunk = Buffer.from(('y'.repeat(1023) + '\n').repeat(1024));
    let pending = 0;
    let sent = 0;
    const sandbox: ToolProjection = {
      async executeTool(_context, _call, onData) {
        while (sent < bashOutputCapBytes + 8 * chunk.length) {
          await onData!(chunk);
          sent += chunk.length;
        }
        pending = streams.reduce((total, stream) => total + stream.writableLength, 0);
        return {
          status: 'success',
          format: 'text',
          reference: { workId: 'cap-work', id: randomUUID() },
          bytes: sent,
          nextOffset: 0,
          encoding: 'base64',
          data: '',
          exitCode: 0,
        };
      },
    };
    const tool = role === 'builder' ? builderBash(context(role), sandbox) : reviewerBash(context(role), sandbox);
    const result = await tool.execute('cap', { command: 'yes' }, undefined, undefined, {} as never);
    assert.equal(streams.length, 1);
    assert.ok(pending <= bashOutputCapBytes, `pending ${pending} past the cap`);
    assert.ok(pending > bashOutputCapBytes - chunk.length, `pending ${pending}: the disk was not held`);
    assert.equal(result.isError, undefined);
    assert.match(result.content.map(c => (c.type === 'text' ? c.text : '')).join(''), /\[Output cut at 64MB: .*the command ran to its end\.\]$/);
  });

for (const role of ['builder', 'standards'] as const)
  test(`${role}: a command aborted while the host disk holds its output ends with the abort as its cause`, async t => {
    const streams = await holdHostDisk(t);
    const controller = new AbortController();
    const sandbox: ToolProjection = {
      async executeTool(_context, _call, onData, signal) {
        await onData!(Buffer.from('y\n'.repeat(60000)));
        controller.abort();
        assert.equal(signal?.aborted, true);
        return { status: 'failure', code: 'TOOL_CHANNEL_CLOSED' };
      },
    };
    const tool = role === 'builder' ? builderBash(context(role), sandbox) : reviewerBash(context(role), sandbox);
    const outcome = tool.execute('abort', { command: 'yes' }, controller.signal, undefined, {} as never);
    await assert.rejects(outcome, role === 'builder' ? /^Error: Command aborted \(effects unknown\)$/ : /\n\nCommand aborted$/);
    assert.equal(streams.length, 1, 'the output was being written to the host disk');
  });

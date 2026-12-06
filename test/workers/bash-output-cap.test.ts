import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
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

for (const role of ['builder', 'standards'] as const)
  test(`${role}: with the host disk held, the native tool's pending output stops at the cap while the command runs to its end`, async t => {
    const root = await mkdtemp('/tmp/cap-');
    const previous = process.env.TMPDIR;
    process.env.TMPDIR = root;
    // The host disk is held: every native write stays pending in memory until the stream ends.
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

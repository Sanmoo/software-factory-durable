import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { bashOutputCapBytes, builderBash, reviewerBash } from '../../src/workers/bash.js';
import { createSandbox, type ReadResult, type ToolContext, type ToolProjection } from '../../src/sandbox/index.js';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';

/**
 * What one command may pass to the model (bashOutputCapBytes) through the real owner: the output past the cap is cut in the result while
 * the guest copy and the Records keep the whole output. Both cases push more than the cap through the real transport, so they belong to the
 * integral validation (test/tiers.json); validation by change proves the cut itself with a plain projection (bash-output-cap.test.ts).
 */
const context: ToolContext = {
  workId: 'copy-work',
  executionId: 'copy-exec',
  invocationId: 'copy-inv',
  role: 'builder',
  environmentRef: 'copy-env',
  bootRef: 'copy-boot',
  phaseId: 'copy-phase',
};
const qualified = { copyOutput: true, profileOrigin: 'factory-lambda-ssh-channel-v1' as const };
async function privateTemporary(t: TestContext) {
  const root = await mkdtemp('/tmp/n145-');
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = root;
  t.after(async () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    await rm(root, { recursive: true, force: true });
  });
}

test('output past the cap ends the command normally, says so to the model, and the guest copy keeps the WHOLE Records output', async t => {
  await privateTemporary(t);
  const line = 'x'.repeat(1023) + '\n';
  const source = Buffer.from(line.repeat(bashOutputCapBytes / 1024 + 1024) + 'PAST-THE-CAP\n');
  let copied = Buffer.alloc(0);
  const f = await nativeOwner(
    context,
    {
      exec(_argv, options) {
        if (typeof options.stdin === 'string') {
          // The command exits after its last byte: an earlier exit would leave the tail to the Sandbox's grace after exit.
          let exited!: () => void;
          const result = new Promise<{ exitCode: number }>(resolve => (exited = () => resolve({ exitCode: 0 })));
          return {
            async *output() {
              for (let i = 0; i < source.length; i += 1 << 20) yield { stream: 'stdout' as const, data: source.subarray(i, i + (1 << 20)) };
              exited();
            },
            result,
          };
        }
        return {
          async *output() {
            assert.ok(options.stdin && typeof options.stdin !== 'string');
            const chunks: Buffer[] = [];
            for await (const chunk of options.stdin) chunks.push(chunk);
            copied = Buffer.concat(chunks);
            yield {
              stream: 'stdout' as const,
              data: Buffer.from(JSON.stringify({ bytes: copied.length, sha256: createHash('sha256').update(copied).digest('hex') })),
            };
          },
          result: Promise.resolve({ exitCode: 0 }),
        };
      },
    },
    qualified,
  );
  t.after(() => f.close());
  let critical = 0;
  const result = await builderBash(context, createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }), () => critical++, true).execute(
    'cap',
    { command: 'data' },
    undefined,
    undefined,
    {} as never,
  );
  assert.equal(critical, 0);
  assert.equal(result.isError, undefined);
  const text = result.content.map(c => (c.type === 'text' ? c.text : '')).join('');
  assert.ok(text.endsWith('[Output cut at 64MB: only the first 64MB of this command reached this result; the command ran to its end.]'), text.slice(-400));
  assert.equal(text.includes('PAST-THE-CAP'), false);
  assert.equal(copied.length, source.length);
  assert.ok(copied.equals(source), 'the guest copy is the Records output, not the cut one');
  assert.ok(text.includes(`Full output: ${(result.details as { fullOutputPath: string }).fullOutputPath}]`));
});
test('reviewer output past the cap is cut in the result, while the Sandbox Records keep the WHOLE output', async t => {
  await privateTemporary(t);
  const reviewer = { ...context, role: 'standards' as const };
  const line = 'x'.repeat(1023) + '\n';
  const source = Buffer.from(line.repeat(bashOutputCapBytes / 1024 + 1024) + 'PAST-THE-CAP\n');
  const f = await nativeOwner(reviewer, {
    exec() {
      // The command exits after its last byte: an earlier exit would leave the tail to the Sandbox's grace after exit.
      let exited!: () => void;
      const result = new Promise<{ exitCode: number }>(resolve => (exited = () => resolve({ exitCode: 0 })));
      return {
        async *output() {
          for (let i = 0; i < source.length; i += 1 << 20) yield { stream: 'stdout' as const, data: source.subarray(i, i + (1 << 20)) };
          exited();
        },
        result,
      };
    },
  });
  t.after(() => f.close());
  const owner = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
  let reference: Extract<ReadResult, { status: 'success' }>['reference'] | undefined;
  const sandbox: ToolProjection = {
    async executeTool(...args) {
      const reply = await owner.executeTool(...args);
      if (reply.status === 'success') reference = reply.reference;
      return reply;
    },
  };
  const result = await reviewerBash(reviewer, sandbox).execute('cap', { command: 'data' }, undefined, undefined, {} as never);
  const text = result.content.map(c => (c.type === 'text' ? c.text : '')).join('');
  assert.ok(text.endsWith('[Output cut at 64MB: only the first 64MB of this command reached this result; the command ran to its end.]'), text.slice(-400));
  assert.equal(text.includes('PAST-THE-CAP'), false);
  const recorded = createHash('sha256');
  let offset = 0;
  for (;;) {
    const page = await f.records.read({ reference: reference!, offset, limit: 65536 });
    assert.equal(page.state, 'complete');
    recorded.update(page.data);
    offset = page.nextOffset;
    if (offset >= page.bytes) break;
  }
  assert.equal(offset, source.length);
  assert.equal(recorded.digest('hex'), createHash('sha256').update(source).digest('hex'), 'the Records keep the whole output, not the cut one');
});

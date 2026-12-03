import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createRecords } from '../../src/records/index.js';
import type { ReadBinding, ToolContext } from '../../src/sandbox/read-tools.js';
import { fileGuest, nativeOwner } from './native-owner.fixture.js';

// The copy of a Builder's MCP result at the owner the Gondolin adapter serves: the worker recorded the whole text in the Records of the
// installation, and the owner streams that capture into a new file of the guest. The guest is a double of the fixed programs.
const builder: ToolContext = {
  workId: 'mcp-work',
  executionId: 'mcp-exec',
  invocationId: 'mcp-invocation',
  role: 'builder',
  environmentRef: 'mcp-env',
  bootRef: 'mcp-boot',
  phaseId: 'mcp-phase',
};
const qualified = { profileOrigin: 'factory-development-gondolin-0.14.0-stdin-capacity-v1' as const };

async function owner(t: TestContext, context: ToolContext, options: Pick<ReadBinding, 'profileOrigin' | 'copyOutput'> = qualified) {
  const disk = fileGuest();
  const f = await nativeOwner(context, disk.vm, options);
  t.after(() => f.close());
  // The worker's own Records instance over the SAME root, as in production.
  const records = await createRecords({ root: join(f.root, 'records') });
  const { phaseId: _phase, ...captureContext } = context;
  const recorded = async (text: string, callId: string) => {
    const output = await records.openOutput({ ...captureContext, callId });
    const bytes = Buffer.from(text);
    for (let offset = 0; offset < bytes.length; offset += 65536) await output.write(bytes.subarray(offset, offset + 65536));
    const capture = await output.finish();
    return { reference: capture.reference, callId, bytes: capture.bytes };
  };
  const tools = await f.connect();
  t.after(() => tools.close());
  let calls = 0;
  const copy = (capture: Awaited<ReturnType<typeof recorded>>) =>
    tools.executeTool({ name: 'mcp-result', operation: 'copy', capture, callId: `copy-${(calls += 1)}` });
  return { disk, recorded, tools, copy };
}

const copiedPath = (result: Awaited<ReturnType<Awaited<ReturnType<typeof owner>>['copy']>>) => {
  assert.equal(result.status, 'success', JSON.stringify(result));
  return (JSON.parse(Buffer.from(result.status === 'success' ? result.data : '', 'base64').toString()) as { path: string }).path;
};

test("the owner writes a Builder's MCP result whole into its own /artifacts file, the Builder reads it back, and MCP copies spend no Bash copy", async t => {
  // Only the qualified stream: the Host policy of the Bash output copies is absent.
  const { disk, recorded, tools, copy } = await owner(t, builder);
  const text = 'página π da fonte\n'.repeat(4000);
  const path = copiedPath(await copy(await recorded(text, 'mcp-large')));
  assert.match(path, /^\/artifacts\/factory-mcp-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.txt$/);
  assert.equal(disk.files.get(path)?.toString(), text);
  const capture = await tools.executeTool({ name: 'read', operation: 'capture', path, callId: 'read-capture' });
  assert.equal(capture.status, 'success', JSON.stringify(capture));
  assert.equal(capture.status === 'success' && capture.bytes, Buffer.byteLength(text));
  // More copies than the 32 Bash output copies of an invocation: only the call budget of the Execution bounds them.
  const small = await recorded('{"página": 1}', 'mcp-small');
  const paths = new Set<string>();
  for (let index = 0; index < 33; index += 1) paths.add(copiedPath(await copy(small)));
  assert.equal(paths.size, 33);
});

test('an MCP result copy is refused, before any guest effect, to a reviewer, under an unqualified profile and for a capture of another call', async t => {
  const reviewer = await owner(t, { ...builder, role: 'spec' });
  assert.deepEqual(await reviewer.copy(await reviewer.recorded('texto', 'mcp-review')), { status: 'failure', code: 'MCP_COPY_DENIED' });
  const unqualified = await owner(t, builder, {});
  assert.deepEqual(await unqualified.copy(await unqualified.recorded('texto', 'mcp-legacy')), { status: 'failure', code: 'MCP_COPY_DENIED' });
  const other = await owner(t, builder);
  const capture = await other.recorded('texto', 'mcp-own');
  const foreign = await other.copy({ ...capture, callId: 'mcp-other' });
  assert.deepEqual(foreign, { status: 'failure', code: 'MCP_COPY_EFFECTS_OR_CAPTURE_UNKNOWN' });
  for (const disk of [reviewer.disk, unqualified.disk, other.disk]) assert.equal(disk.files.size, 0);
});

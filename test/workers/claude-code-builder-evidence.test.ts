import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { visualEvidenceDirectory } from '../../src/contracts/index.js';
import { png, withMetadata } from './fixtures/images.js';
import { buildInProcess } from './claude-code-harness.fixture.js';

// On the Claude Code Harness, whose `read` is the same one served to the binary by MCP: an image of the Visual evidence
// directory arrives as an image block, and a refusal is the text of the tool result, never the end of the session.

test('on the Claude Code Harness the Builder reads an evidence image as a block', { timeout: remainingMs() }, async t => {
  const path = `${visualEvidenceDirectory}/shot.png`;
  const run = await buildInProcess(t, [{ toolUse: { name: 'mcp__factory__read', input: { path } } }, { text: 'Seen.' }], {
    files: { [path]: png },
  });
  assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
  const served = run.harness.calls.find(call => call.name === 'mcp__factory__read')!;
  assert.equal(served.result.isError, undefined);
  assert.deepEqual(served.result.content, [
    { type: 'text', text: 'Read image file [image/png]' },
    { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
  ]);
  // The session goes on: the next request carries the image to the model.
  assert.equal(run.harness.requests, 2);
});

test(
  'on the Claude Code Harness an evidence image over the limit is a tool error naming the limit, and the session continues',
  { timeout: remainingMs() },
  async t => {
    const path = `${visualEvidenceDirectory}/wide.png`;
    const run = await buildInProcess(t, [{ toolUse: { name: 'mcp__factory__read', input: { path } } }, { text: 'Capture again.' }], {
      files: { [path]: withMetadata(png, Buffer.from('x'.repeat(1200))) },
      imageSourceMaxBytes: 1000,
    });
    assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
    const served = run.harness.calls.find(call => call.name === 'mcp__factory__read')!;
    assert.equal(served.result.isError, true);
    assert.match(JSON.stringify(served.result.content), /READ_IMAGE_TOO_LARGE/);
    assert.match(JSON.stringify(served.result.content), /1000 bytes/);
    assert.equal(run.harness.requests, 2, 'the refusal is the tool result text, not the end of the session');
  },
);

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { buildInProcess, lastHarness } from './claude-code-harness.fixture.js';

// A Builder's policies on the Claude Code Harness, by import, with the Harness doubled: the model check and the tool byte bound. What only
// the binary or the worker process does, and how the binary ends a session the budget closed, is proved in
// claude-code-builder-process.test.ts.

test('a response from another model than the configured one ends the activation as a model mismatch', { timeout: remainingMs() }, async t => {
  const write = { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'x' } };
  await assert.rejects(buildInProcess(t, [{ toolUse: write, model: 'claude-other-model' }, { text: 'never' }]), /WORKER_MODEL_MISMATCH/);
  // Nothing follows the divergent response: neither its tool call nor another request.
  assert.deepEqual([lastHarness().requests, lastHarness().calls], [1, []]);
});

test('a tool call whose input passes the tool byte bound is refused before it runs and closes the session', { timeout: remainingMs() }, async t => {
  const run = await buildInProcess(t, [
    { toolUse: { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'x'.repeat(300_000) } } },
    { text: 'never' },
  ]);
  assert.deepEqual([run.result.status, run.result.limitExceeded], ['interrupted', 'tool-bytes'], JSON.stringify(run.result));
  assert.deepEqual(run.disk.calls, []);
  assert.equal(run.harness.requests, 1);
});

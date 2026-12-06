import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTriagerDetails } from '../../src/workers/index.js';
import { remainingMs } from '../runner/budget.js';
import { modelId } from './claude-code-guest.fixture.js';
import { triageInProcess } from './claude-code-harness.fixture.js';
import { validVerdict } from './claude-code-triager.fixture.js';

// The `triager-v1` budget of a Triager's attempt on the Claude Code Harness, and the usage and transcript the operator reads of it, with the
// Harness doubled. The budget's numbers are the Pi's: 48 requests, 160 tool calls, 256 KiB per tool call.
const use = (name: string, input: Record<string, unknown>) => ({ name: `mcp__factory__${name}`, input });
const refusedClone = use('request_clone', { repository: 'acme/other' });

test('a model request past the triager-v1 count closes a Triager attempt on Claude Code by its requests', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [...Array.from({ length: 49 }, () => ({ toolUse: refusedClone })), { toolUse: use('concluir_triagem', validVerdict) }]);
  assert.deepEqual(
    [run.completion.status, 'closedBy' in run.completion && run.completion.closedBy, 'toolCalls' in run.completion && run.completion.toolCalls],
    ['interrupted', 'requests', { request_clone: 48 }],
  );
  assert.equal(run.harness.requests, 49, 'counted once its response is observed');
  assert.deepEqual(run.verdicts, []);
});

test('a tool call past the triager-v1 count closes a Triager attempt on Claude Code by its tools', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ toolUses: Array.from({ length: 161 }, () => refusedClone) }, { toolUse: use('concluir_triagem', validVerdict) }]);
  assert.deepEqual(
    [run.completion.status, 'closedBy' in run.completion && run.completion.closedBy, 'toolCalls' in run.completion && run.completion.toolCalls],
    ['interrupted', 'tools', { request_clone: 160 }],
  );
  assert.equal(run.cloneRequests.length, 160, 'the call past the count never runs');
});

test('a tool call over the triager-v1 tool bytes interrupts a Triager attempt on Claude Code, closed by no count', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ toolUse: use('request_clone', { repository: 'x'.repeat(256 * 1024 + 1) }) }]);
  assert.deepEqual([run.completion.status, 'closedBy' in run.completion && run.completion.closedBy, run.cloneRequests], ['interrupted', null, []]);
});

test('the usage and the transcript of a Triager attempt on Claude Code are read from what the attempt kept', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ toolUse: refusedClone }, { toolUse: use('concluir_triagem', validVerdict) }]);
  assert.equal(run.completion.status, 'completed');
  const details = createTriagerDetails(run.root);
  const attempt = run.directory.split('/').at(-1)!;
  const usage = await details.usage(attempt);
  assert.ok(usage.state === 'read', JSON.stringify(usage));
  const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 };
  assert.deepEqual(
    { ...usage, sessionId: null },
    {
      state: 'read',
      sessionId: null,
      entries: [
        { id: 'msg_1', provider: 'anthropic', model: modelId, outcome: 'ok', tokens, cost: 0 },
        { id: 'msg_2', provider: 'anthropic', model: modelId, outcome: 'ok', tokens, cost: 0.001 },
      ],
      malformed: 0,
      integrity: 'unverified',
    },
  );
  const transcript = await details.read({ attempt, offset: 0, limit: 4096 });
  assert.ok(transcript.state === 'read', JSON.stringify(transcript));
  assert.deepEqual(JSON.parse(transcript.text), { sessionId: usage.sessionId }, 'the native session the attempt preserved');
});

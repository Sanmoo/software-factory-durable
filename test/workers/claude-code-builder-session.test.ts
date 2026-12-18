import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { buildInProcess, lastHarness, type HarnessTurn } from './claude-code-harness.fixture.js';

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

test('a Builder on Claude Code announces exactly the Factory tools its policies derive, the Nota do Builder included', { timeout: remainingMs() }, async t => {
  const run = await buildInProcess(t, [{ text: 'Done.' }]);
  assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
  // The inventory the model is offered, fixed here so a tool the session gains (or loses) is not missed by the process test alone.
  assert.deepEqual([...(run.harness.options[0]!.allowedTools ?? [])].sort(), [
    'mcp__factory__ask_user',
    'mcp__factory__bash',
    'mcp__factory__edit',
    'mcp__factory__read',
    'mcp__factory__ticket_note',
    'mcp__factory__write',
  ]);
});

test(
  'with the Ticket the Host serves, a Builder on Claude Code has read_ticket, and its call returns the whole Ticket',
  { timeout: remainingMs() },
  async t => {
    const ticket = `Ticket: GitHub issue acme/project#3.\nComment 1 of 1, by dona (OWNER) at t:\n${'Spec of ten kilobytes. '.repeat(500)}\n`;
    const run = await buildInProcess(t, [{ toolUse: { name: 'mcp__factory__read_ticket', input: {} } }, { text: 'Read the Ticket.' }], { ticket });
    assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
    assert.ok((run.harness.options[0]!.allowedTools ?? []).includes('mcp__factory__read_ticket'));
    const served = run.harness.calls.find(call => call.name === 'mcp__factory__read_ticket')!;
    assert.ok(JSON.stringify(served.result.content).includes('Spec of ten kilobytes. Spec of ten kilobytes.') && served.result.isError !== true);
    assert.ok((run.result.sessionTools as string[]).includes('read_ticket'), 'the tool is part of the session a continuation is matched against');
  },
);

/** The end of a Builder on Claude Code as its worker reports it: how it ended and the failure facts that go with it. */
const endedWith = (result: Record<string, unknown>) =>
  Object.fromEntries(
    ['status', 'harnessFailure', 'quotaResetsAt', 'sdkError', 'providerUnavailable'].filter(key => key in result).map(key => [key, result[key]]),
  );

test(
  'a rate limit that ends a Builder on Claude Code is classified by the evidence the binary gave, with its SDK error class',
  { timeout: remainingMs() },
  async t => {
    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    const write = { name: 'mcp__factory__write', input: { path: 'a.txt', content: 'x' } };
    const cases: { what: string; turns: HarnessTurn[]; ended: Record<string, unknown> }[] = [
      {
        what: 'a quota the subscription rejected, with the reset the event gave',
        turns: [{ quota: resetsAt }],
        ended: { status: 'interrupted', harnessFailure: 'quota-limit', quotaResetsAt: new Date(resetsAt * 1000).toISOString() },
      },
      {
        what: 'a quota the subscription rejected, without a reset',
        turns: [{ quota: null }],
        ended: { status: 'interrupted', harnessFailure: 'quota-limit' },
      },
      {
        what: 'a final rate_limit the binary did not retry, without a quota event',
        turns: [{ fail: 'rate_limit' }],
        ended: { status: 'interrupted', harnessFailure: 'quota-limit' },
      },
      {
        what: 'a final rate_limit the binary retried and gave up on',
        turns: [{ retries: ['rate_limit'], fail: 'rate_limit' }],
        ended: { status: 'interrupted', harnessFailure: 'rate-limit', sdkError: 'rate_limit' },
      },
      {
        what: 'a final overloaded the binary retried and gave up on',
        turns: [{ retries: ['overloaded'], fail: 'overloaded' }],
        ended: { status: 'interrupted', harnessFailure: 'rate-limit', sdkError: 'overloaded' },
      },
      {
        what: 'a final overloaded without a retry',
        turns: [{ fail: 'overloaded' }],
        ended: { status: 'interrupted', harnessFailure: 'rate-limit', sdkError: 'overloaded' },
      },
      {
        what: 'a final server_error, which stays a transient provider failure',
        turns: [{ fail: 'server_error' }],
        ended: { status: 'interrupted', providerUnavailable: true },
      },
      {
        what: 'a rate_limit the binary retried and then answered, before a later rate_limit it did not retry',
        turns: [{ retries: ['rate_limit'], toolUse: write }, { fail: 'rate_limit' }],
        ended: { status: 'interrupted', harnessFailure: 'quota-limit' },
      },
    ];
    for (const item of cases) {
      const run = await buildInProcess(t, item.turns);
      assert.deepEqual(endedWith(run.result), item.ended, item.what);
    }
  },
);

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { buildInProcess } from './claude-code-harness.fixture.js';

// Which path ended a Builder's session on the Claude Code Harness, as the cause the Execution records: the owner's signal, the invocation
// deadline, a model request after the turns halted, or a tool failure, with the call in flight when it ended. The Harness is doubled; the
// tools, the owner transport and the Records are real.

const bash = (command: string) => ({ toolUse: { name: 'mcp__factory__bash', input: { command } } });

test('the owner signal ends the session with its own cause and the call in flight', { timeout: remainingMs() }, async t => {
  const owner = new AbortController();
  const run = await buildInProcess(t, [bash('echo hi'), { text: 'never sent: the owner aborted' }], {
    signal: owner.signal,
    onBash: async () => owner.abort(),
  });
  const cause = run.result.cause as { kind: string; inFlight?: { tool: string; elapsedMs: number } };
  assert.deepEqual([run.result.status, cause.kind, cause.inFlight?.tool], ['interrupted', 'owner-abort', 'bash'], JSON.stringify(run.result));
});

test('the invocation deadline ends the session with its own cause', { timeout: remainingMs() }, async t => {
  const run = await buildInProcess(t, [{ waitMs: 300 }], { deadlineMs: 20 });
  assert.deepEqual(run.result.cause, { kind: 'deadline' }, JSON.stringify(run.result));
  assert.equal(run.result.status, 'interrupted');
  assert.equal('inFlight' in (run.result.cause as object), false);
});

test('a model request after the turns halted ends the session with the halt cause', { timeout: remainingMs() }, async t => {
  const run = await buildInProcess(t, [bash('echo one'), bash('echo two')], { bootSwap: AbortSignal.abort() });
  assert.deepEqual(run.result.cause, { kind: 'halt' }, JSON.stringify(run.result));
  assert.equal(run.result.status, 'interrupted');
});

test('a tool failure ends the session naming the call in flight, and never its text', { timeout: remainingMs() }, async t => {
  const command = 'GITHUB_TOKEN=segredo-sintetico ./gradlew test';
  const run = await buildInProcess(t, [bash(command), { text: 'never sent: the tool failed' }], {
    onBash: async () => {
      throw new Error('the guest channel dropped');
    },
  });
  const cause = run.result.cause as { kind: string; tool?: string; inFlight?: { tool: string; elapsedMs: number } };
  assert.deepEqual([run.result.status, cause.kind], ['interrupted', 'tool-failure'], JSON.stringify(run.result));
  assert.equal(cause.inFlight?.tool, 'bash');
  assert.ok(cause.inFlight!.elapsedMs >= 0);
  assert.equal(JSON.stringify(run.result).includes('segredo-sintetico'), false);
});

test('the first path that ends the session keeps its cause when a tool failure fires later', { timeout: remainingMs() }, async t => {
  // The deadline is the injected time: the test fires the session's deadline from inside the Bash call in flight, so the order of the two
  // paths never depends on how long the session took to reach its first tool call. The duration below only arms the deadline.
  const deadline = new AbortController();
  const run = await buildInProcess(t, [bash('echo slow'), { text: 'never sent: the deadline ended the session' }], {
    deadlineMs: 20,
    deadline: deadline.signal,
    onBash: async () => {
      deadline.abort();
      throw new Error('the guest channel dropped after the deadline');
    },
  });
  assert.deepEqual([run.result.status, (run.result.cause as { kind: string }).kind], ['interrupted', 'deadline'], JSON.stringify(run.result));
  // The later path did fire: the tool call came back to the session as a failed call.
  assert.equal(run.harness.calls.at(-1)?.result.isError, true, JSON.stringify(run.harness.calls));
});

test('a command that exceeds its own timeout names the filtered, bounded command and the call in flight', { timeout: remainingMs() }, async t => {
  // Registered as known with the worker's Records by the owner fixture: the cause carries the filtered, bounded text.
  const secret = 'synthetic-secret';
  const command = `GITHUB_TOKEN=${secret} ` + 'x'.repeat(1200);
  const run = await buildInProcess(t, [{ toolUse: { name: 'mcp__factory__bash', input: { command, timeout: 0.01 } } }, { text: 'never sent' }], {
    // The guest never answers: the command's own timeout is what ends it.
    onBash: () => new Promise(() => {}),
  });
  const cause = run.result.cause as {
    kind: string;
    command?: string;
    timeoutSeconds?: number;
    durationMs?: number;
    inFlight?: { tool: string; elapsedMs: number };
  };
  assert.deepEqual([run.result.status, cause.kind, cause.timeoutSeconds, cause.inFlight?.tool], ['interrupted', 'command-timeout', 0.01, 'bash']);
  assert.ok(cause.inFlight!.elapsedMs >= cause.durationMs! && cause.durationMs! >= 1000, JSON.stringify(cause));
  assert.equal(cause.command, `GITHUB_TOKEN=█ ${'x'.repeat(1200)}`.slice(0, 512));
  assert.equal(JSON.stringify(run.result).includes(secret), false);
});

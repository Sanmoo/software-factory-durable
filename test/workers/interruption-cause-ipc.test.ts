import assert from 'node:assert/strict';
import { test } from 'node:test';
import { interruptionCauseField } from '../../src/platform/host/index.js';

/** The cause as it crosses the worker/owner channel: a JSON message, where an absent field stays absent. */
const wire = (value: unknown) => JSON.parse(JSON.stringify(value ?? null));

// What Control accepts as the cause of an interrupted Builder: each path the worker knows, bounded, and nothing else. A cause that does
// not validate is dropped whole, so a malformed one never reaches the durable record and never becomes free text.

test('every path that can end a session round-trips, with the call in flight when it knew one', () => {
  const causes = [
    { kind: 'command-timeout', command: 'ls', timeoutSeconds: 5, durationMs: 10 },
    { kind: 'owner-abort' },
    { kind: 'deadline' },
    { kind: 'halt' },
    { kind: 'tool-failure', inFlight: { tool: 'bash', elapsedMs: 1200 } },
    { kind: 'provider-refusal', status: 401, message: 'Invalid credential' },
  ];
  for (const cause of causes) assert.deepEqual(wire(interruptionCauseField.parse(cause)), cause);
});

test('a cause that is not one the worker can produce is dropped, never turned into text', () => {
  for (const cause of [
    { kind: 'unknown-path', detail: 'free text' },
    { kind: 'halt', command: 'rm -rf /' },
    { kind: 'deadline', timeoutSeconds: 1 },
    { kind: 'tool-failure', command: 'rm -rf /' },
    { kind: 'provider-refusal', status: 502, message: 'a transient failure is never a refusal' },
    { kind: 'provider-refusal', status: 401, message: 'x'.repeat(5000) },
  ])
    assert.deepEqual(wire(interruptionCauseField.parse(cause)), null, JSON.stringify(cause));
});

test('a malformed in-flight call drops only itself: the path that ended the session stays', () => {
  for (const cause of [
    { kind: 'tool-failure', inFlight: { tool: 'BASH', elapsedMs: 1 } },
    { kind: 'owner-abort', inFlight: { tool: 'bash', elapsedMs: -1 } },
  ])
    assert.deepEqual(wire(interruptionCauseField.parse(cause)), { kind: cause.kind });
  assert.equal(interruptionCauseField.parse(undefined), undefined);
});

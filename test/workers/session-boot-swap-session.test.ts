import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { context, installation, runSession } from './session-boot-swap.fixture.js';

// A Builder's session by import, with no boot swap: the swap itself crosses the worker's IPC (session-boot-swap.test.ts).
test('a Builder that is never told of a swap is unaffected: the same conversation runs to its end', { timeout: remainingMs() }, async t => {
  const { worker } = await installation(t);
  const paths = await worker('bootA', 'aaaa');
  // The fixture ends the turn only for a continuation: without the directive the session asks the provider again after the command.
  const ran = await runSession(t, paths, context(1), 'continue\nFactory continuation of the SAME session after a planned boot swap: no swap is due here.');
  assert.equal(ran.result.status, 'completed');
  assert.equal(ran.requests.length, 1);
});

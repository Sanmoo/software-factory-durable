// A Builder worker in a transient systemd unit of its own, as under the Gondolin boot owner, killed abruptly: nothing in the worker can
// clean up, and no Claude Code process may outlive it. Needs the user manager (`requires` in test/tiers.json).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { claudeCodeProcesses, launch } from './claude-code-worker.fixture.js';

test('after an abrupt kill, a worker in a systemd unit leaves no Claude Code process alive', { timeout: remainingMs() }, async t => {
  let during: number[] = [];
  const run = await launch(
    t,
    [{ toolUse: { name: 'mcp__factory__bash', input: { command: 'sleep 1' } } }, { text: 'done', model: 'claude-other-model' }, { text: 'never' }],
    {
      unit: true,
      async onBash(child, directory) {
        during = await claudeCodeProcesses(directory);
        child.kill('SIGKILL');
      },
    },
  );
  assert.equal(during.length, 1, run.output + JSON.stringify(run.messages));
  const requests = run.api.requests.length;
  await untilHolds('no Claude Code process alive', async () => (await claudeCodeProcesses(run.directory)).length === 0);
  // Once no binary is left, no request can come any more; the kill reached the binary while the tool ran, before any other request.
  assert.equal(run.api.requests.length, requests, 'no request reached the API after the worker ended');
  assert.equal(run.api.messages().length, 1);
});

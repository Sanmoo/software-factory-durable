import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';
import { triagerAttempt, type TriagerAttemptOptions } from './claude-code-triager.fixture.js';
import { claudeCodeProcesses } from './claude-code-worker.fixture.js';

// The Harness failures of a Triager attempt on Claude Code, at the process boundary of its agent: the real agent process, the pinned binary
// as its subprocess and the attempt's channel to its Host, with the scripted Anthropic API producing each failure. Each ends the attempt
// without a Verdict by the Triage's attempt rules: the agent process exits and leaves no binary behind, so the attempt holds no capacity.

/** An attempt run to its end against the scripted API, with the credential `credential` picks from the API's: its completion and what the API got. */
async function failed(
  t: TestContext,
  turns: ScriptedTurn[],
  credential: (api: Awaited<ReturnType<typeof anthropicApi>>) => TriagerAttemptOptions['credential'],
) {
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  const attempt = await triagerAttempt(t, { baseUrl: api.baseUrl, credential: credential(api) });
  const { agent } = attempt.activation;
  const child = spawn(agent.executable, [...agent.argv], { env: { ...agent.env }, stdio: 'ignore', detached: true });
  const exited = once(child, 'exit');
  t.after(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* the whole group already ended */
    }
  });
  const completion = await attempt.activation.completed;
  assert.deepEqual(await exited, [0, null], 'the agent process ended by itself');
  assert.deepEqual(await claudeCodeProcesses(attempt.profileDirectory), [], 'no binary outlives the attempt');
  assert.deepEqual(attempt.verdicts, []);
  return { completion, api };
}

test('a credential the API refuses ends the attempt as a refused credential, at its first retry', { timeout: remainingMs() }, async t => {
  const refused = 'sk-ant-api03-' + 'refused';
  const { completion, api } = await failed(t, [{ text: 'never answered' }], () => ({ type: 'api-key', value: refused }));
  assert.deepEqual(completion, { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' });
  // The binary retries a 401 for minutes; the attempt ends at the first retry.
  assert.ok(api.requests.length < 10, `${api.requests.length} requests`);
});

test('a quota the subscription ran out of ends the attempt as a quota limit', { timeout: remainingMs() }, async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3600;
  const { completion, api } = await failed(t, [{ quota: resetsAt }], api => ({ type: 'subscription-token', value: api.subscriptionToken }));
  assert.deepEqual(completion, { status: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT' });
  assert.equal(api.messages().length, 1, 'the rejected request is not retried');
});

test('a credit balance the API says is too low ends the attempt as a lack of credits, without retrying', { timeout: remainingMs() }, async t => {
  const { completion, api } = await failed(t, [{ creditBalance: true }], api => ({ type: 'api-key', value: api.apiKey }));
  assert.deepEqual(completion, { status: 'failure', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' });
  assert.equal(api.messages().length, 1, 'the binary does not retry a balance too low');
});

test('a model the provider does not find ends the attempt as a failure with the code the other roles use', { timeout: remainingMs() }, async t => {
  const { completion } = await failed(t, [{ modelNotFound: true }], api => ({ type: 'api-key', value: api.apiKey }));
  assert.deepEqual(completion, { status: 'failure', code: 'WORKER_MODEL_NOT_FOUND' });
});

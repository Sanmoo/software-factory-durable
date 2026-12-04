import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readClaudeCodeCredential } from '../../src/workers/claude-code.js';
import { harnessFailureOf, quotaOf, refusalOf, toolGuard } from '../../src/workers/claude-code-session.js';

const announced = ['mcp__factory__bash', 'mcp__factory__write'];
const init = (tools: string[], model = 'claude-factory-test') => ({ type: 'system', subtype: 'init', tools, model, session_id: 's' }) as unknown as SDKMessage;

test('an announced inventory other than the derived set, or another model, refuses the session', () => {
  assert.equal(refusalOf(init(['mcp__factory__write', 'mcp__factory__bash']), announced, 'claude-factory-test'), undefined);
  assert.equal(refusalOf(init([...announced, 'Read']), announced, 'claude-factory-test'), 'WORKER_TOOLS_DRIFT');
  assert.equal(refusalOf(init(['mcp__factory__bash']), announced, 'claude-factory-test'), 'WORKER_TOOLS_DRIFT');
  assert.equal(refusalOf(init(announced, 'claude-other'), announced, 'claude-factory-test'), 'WORKER_MODEL_MISMATCH');
  const answer = (model: string) => ({ type: 'assistant', message: { model } }) as unknown as SDKMessage;
  assert.equal(refusalOf(answer('claude-factory-test'), announced, 'claude-factory-test'), undefined);
  assert.equal(refusalOf(answer('claude-other'), announced, 'claude-factory-test'), 'WORKER_MODEL_MISMATCH');
});

test('a failed request is classified by the class the binary gives it: credential, model, or transient provider failure', () => {
  const answer = (error: string) => ({ type: 'assistant', error, message: { model: '<synthetic>' } }) as unknown as SDKMessage;
  const retry = (error: string) => ({ type: 'system', subtype: 'api_retry', error }) as unknown as SDKMessage;
  for (const error of [
    'authentication_failed',
    'oauth_org_not_allowed',
    'account_on_hold',
    'verification_required',
    'billing_error',
    'cloud_credential_error',
  ]) {
    assert.equal(harnessFailureOf(answer(error)), 'credential-refused', error);
    assert.equal(harnessFailureOf(retry(error)), 'credential-refused', `the first retry of ${error}`);
  }
  assert.equal(harnessFailureOf(answer('model_not_found')), 'model-not-found');
  assert.equal(harnessFailureOf(retry('model_not_found')), 'model-not-found');
  // The quota limit ends the session once the binary gave up; with an API key it retries a 429 first, as any limit of the minute.
  assert.equal(harnessFailureOf(answer('rate_limit')), 'quota-limit');
  assert.equal(harnessFailureOf(retry('rate_limit')), undefined);
  for (const error of ['overloaded', 'server_error']) {
    assert.equal(harnessFailureOf(answer(error)), 'provider-unavailable', error);
    assert.equal(harnessFailureOf(retry(error)), undefined, `the binary retries ${error}`);
  }
  for (const error of ['invalid_request', 'unknown', 'max_output_tokens']) assert.equal(harnessFailureOf(answer(error)), undefined, error);
  assert.equal(harnessFailureOf({ type: 'assistant', message: { model: 'claude-factory-test' } } as unknown as SDKMessage), undefined);
  // The binary's own message for a failed request is not an answer from another model.
  assert.equal(refusalOf(answer('authentication_failed'), announced, 'claude-factory-test'), undefined);
});

test('the quota event gives the reset of a rejected request and the paid overage of an allowed one', () => {
  const event = (info: Record<string, unknown>) => ({ type: 'rate_limit_event', rate_limit_info: info }) as unknown as SDKMessage;
  assert.deepEqual(quotaOf(event({ status: 'rejected', resetsAt: 1796346048, overageStatus: 'rejected', isUsingOverage: false })), {
    resetsAt: '2026-12-04T01:00:48.000Z',
  });
  assert.deepEqual(quotaOf(event({ status: 'rejected', resetsAt: 1796346048, overageStatus: 'allowed', isUsingOverage: true })), { overage: true });
  assert.deepEqual(quotaOf(event({ status: 'allowed_warning', resetsAt: 1796346048 })), {});
  assert.deepEqual(quotaOf(event({ status: 'rejected' })), {});
  assert.deepEqual(quotaOf(event({ status: 'rejected', resetsAt: Number.NaN })), {});
  assert.deepEqual(quotaOf({ type: 'assistant', message: { model: 'claude-factory-test' } } as unknown as SDKMessage), {});
});

test('the tool hook denies a call outside the set, and its own failure blocks the call', async () => {
  const guard = toolGuard(announced);
  assert.equal(guard.onFailure, 'block');
  const decide = (tool_name: string) =>
    guard.hooks[0]!({ hook_event_name: 'PreToolUse', tool_name, tool_input: {} } as unknown as HookInput, undefined, { signal: new AbortController().signal });
  assert.deepEqual(await decide('mcp__factory__bash'), {});
  assert.deepEqual(await decide('Bash'), {
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'Not a Factory tool.' },
  });
});

test('the credential file is read only as a private regular file with its declared type, value and creation date', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cc-credential-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const credential = { type: 'subscription-token', value: 'sk-ant-oat01-' + 'test', createdAt: '2026-12-03T00:00:00.000Z' };
  const file = join(root, 'claude-code.json');
  await writeFile(file, JSON.stringify(credential), { mode: 0o600 });
  assert.deepEqual(await readClaudeCodeCredential(file), credential);
  const refused = async (path: string) => assert.rejects(readClaudeCodeCredential(path), { message: 'WORKER_CREDENTIAL_INVALID' });
  await symlink(file, join(root, 'link.json'));
  await refused(join(root, 'link.json'));
  await writeFile(join(root, 'open.json'), JSON.stringify(credential), { mode: 0o644 });
  await refused(join(root, 'open.json'));
  await writeFile(join(root, 'untyped.json'), JSON.stringify({ ...credential, type: 'password' }), { mode: 0o600 });
  await refused(join(root, 'untyped.json'));
  await refused(join(root, 'absent.json'));
  await refused('relative.json');
});

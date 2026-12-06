import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readClaudeCodeCredential, saveClaudeCodeCredential } from '../../src/workers/claude-code.js';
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

test('the login saves a private credential file, replaces a private one, and refuses a value of the wrong format, an open file, an open directory or a link without writing', async t => {
  const base = await mkdtemp(join(tmpdir(), 'cc-credential-save-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const root = join(await realpath(base), 'root');
  await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
  const file = join(root, 'credentials', 'claude-code.json');
  const token = 'sk-ant-oat01-' + 'a'.repeat(80) + '-bBcC_9AA';
  const apiKey = 'sk-ant-api03-' + 'k'.repeat(90) + 'AA';
  const refused = (code: string, type: 'subscription-token' | 'api-key', value: string) =>
    assert.rejects(saveClaudeCodeCredential(root, type, value), (error: Error) => error.message === code);
  for (const [type, value] of [
    ['subscription-token', 'not-a-token'],
    ['subscription-token', apiKey],
    ['api-key', token],
  ] as const) {
    await refused('CLAUDE_CODE_CREDENTIAL_FORMAT', type, value);
    await assert.rejects(stat(file));
  }
  await saveClaudeCodeCredential(root, 'subscription-token', token);
  const saved = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(Object.keys(saved).sort(), ['createdAt', 'type', 'value']);
  assert.equal(saved.type, 'subscription-token');
  assert.equal(saved.value, token);
  assert.ok(Math.abs(Date.parse(saved.createdAt) - Date.now()) < 60_000);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  await saveClaudeCodeCredential(root, 'api-key', apiKey);
  assert.equal(JSON.parse(await readFile(file, 'utf8')).value, apiKey, 'a second login replaces a private file');
  assert.equal((await stat(file)).mode & 0o777, 0o600);

  await rm(file);
  await writeFile(file, 'previous', { mode: 0o644 });
  await chmod(file, 0o644);
  await refused('CLAUDE_CODE_CREDENTIAL_PATH', 'api-key', apiKey);
  assert.equal(await readFile(file, 'utf8'), 'previous');
  await rm(file);
  await chmod(join(root, 'credentials'), 0o755);
  await refused('CLAUDE_CODE_CREDENTIAL_PATH', 'api-key', apiKey);
  await assert.rejects(stat(file));
  await chmod(join(root, 'credentials'), 0o700);
  const elsewhere = join(base, 'elsewhere');
  await mkdir(elsewhere, { mode: 0o700 });
  await symlink(join(elsewhere, 'claude-code.json'), file);
  await refused('CLAUDE_CODE_CREDENTIAL_PATH', 'api-key', apiKey);
  await assert.rejects(stat(join(elsewhere, 'claude-code.json')));
});

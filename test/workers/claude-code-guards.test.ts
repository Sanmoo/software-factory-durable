import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readClaudeCodeCredential, saveClaudeCodeCredential } from '../../src/workers/claude-code.js';
import { harnessClassifier, quotaOf, refusalOf, toolGuard } from '../../src/workers/claude-code-session.js';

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

test('a failed request is classified by the class the binary gives it, and a rate limit by the evidence the session gives', () => {
  const answer = (error: string) => ({ type: 'assistant', error, message: { model: '<synthetic>' } }) as unknown as SDKMessage;
  const retry = (error: string) => ({ type: 'system', subtype: 'api_retry', error }) as unknown as SDKMessage;
  const rejected = (resetsAt?: number) =>
    ({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', ...(resetsAt === undefined ? {} : { resetsAt }) } }) as unknown as SDKMessage;
  const answered = () => ({ type: 'assistant', message: { model: 'claude-factory-test', content: [] } }) as unknown as SDKMessage;
  const classify = (messages: SDKMessage[]) => {
    const seen = harnessClassifier();
    return messages.map(message => seen(message));
  };
  for (const error of [
    'authentication_failed',
    'oauth_org_not_allowed',
    'account_on_hold',
    'verification_required',
    'billing_error',
    'cloud_credential_error',
  ]) {
    assert.deepEqual(classify([answer(error)]), [{ failure: 'credential-refused' }], error);
    assert.deepEqual(classify([retry(error)]), [{ failure: 'credential-refused' }], `the first retry of ${error}`);
  }
  assert.deepEqual(classify([answer('model_not_found')]), [{ failure: 'model-not-found' }]);
  assert.deepEqual(classify([retry('model_not_found')]), [{ failure: 'model-not-found' }]);
  // A rate_limit is the credential's quota when the subscription rejected it or when the binary did not retry it; the retried one is the
  // provider's rate limit, as an overloaded is.
  assert.deepEqual(classify([answer('rate_limit')]), [{ failure: 'quota-limit' }]);
  assert.deepEqual(classify([rejected(), answer('rate_limit')]), [undefined, { failure: 'quota-limit' }]);
  assert.deepEqual(classify([rejected(1796346048), answer('rate_limit')]), [undefined, { failure: 'quota-limit' }]);
  assert.deepEqual(classify([retry('rate_limit'), answer('rate_limit')]), [undefined, { failure: 'rate-limit', sdkError: 'rate_limit' }]);
  assert.deepEqual(
    classify([retry('rate_limit'), answered(), answer('rate_limit')]),
    [undefined, undefined, { failure: 'quota-limit' }],
    'a later response without error ends the retries before it',
  );
  assert.deepEqual(classify([retry('overloaded'), answer('overloaded')]), [undefined, { failure: 'rate-limit', sdkError: 'overloaded' }]);
  assert.deepEqual(classify([answer('overloaded')]), [{ failure: 'rate-limit', sdkError: 'overloaded' }]);
  for (const error of ['server_error']) {
    assert.deepEqual(classify([answer(error)]), [{ failure: 'provider-unavailable' }], error);
    assert.deepEqual(classify([retry(error), answer(error)]), [undefined, { failure: 'provider-unavailable' }], `the binary retries ${error}`);
  }
  for (const error of ['invalid_request', 'unknown', 'max_output_tokens']) assert.deepEqual(classify([answer(error)]), [undefined], error);
  assert.deepEqual(classify([{ type: 'assistant', message: { model: 'claude-factory-test' } } as unknown as SDKMessage]), [undefined]);
  // The binary's own message for a failed request is not an answer from another model.
  assert.equal(refusalOf(answer('authentication_failed'), announced, 'claude-factory-test'), undefined);
});

test('a lack of credits is classified only when the refusal that ends the session says it', () => {
  const classify = (messages: SDKMessage[]) => {
    const seen = harnessClassifier();
    return messages.map(message => seen(message));
  };
  const own = (error: string, text?: string) =>
    ({
      type: 'assistant',
      error,
      message: { model: '<synthetic>', content: text === undefined ? [] : [{ type: 'text', text }] },
    }) as unknown as SDKMessage;
  const event = (info: Record<string, unknown>) => ({ type: 'rate_limit_event', rate_limit_info: info }) as unknown as SDKMessage;
  const retry = (error: string) => ({ type: 'system', subtype: 'api_retry', error }) as unknown as SDKMessage;
  const answered = () => ({ type: 'assistant', message: { model: 'claude-factory-test', content: [{ type: 'text', text: 'ok' }] } }) as unknown as SDKMessage;
  const credits = { failure: 'credits-exhausted' };

  // The binary's own message that the balance is too low is explicit; any other billing refusal is the generic one, a refused credential.
  assert.deepEqual(classify([own('billing_error', 'Credit balance is too low')]), [credits]);
  assert.deepEqual(classify([own('billing_error', 'Credit balance is too low · Add funds: https://platform.claude.com/settings/billing')]), [credits]);
  for (const generic of [undefined, '', 'Billing error', 'Your organization has no credit balance to review', 'Request failed: credit balance is too low']) {
    assert.deepEqual(classify([own('billing_error', generic)]), [{ failure: 'credential-refused' }], String(generic));
  }
  // An account on hold, a credential the provider refused or a verification it asks for never become a balance, whatever text they carry.
  for (const error of ['account_on_hold', 'authentication_failed', 'oauth_org_not_allowed', 'verification_required', 'cloud_credential_error'])
    assert.deepEqual(classify([own(error, 'Credit balance is too low')]), [{ failure: 'credential-refused' }], error);
  // Only the binary's own message counts: the words of another model's answer are not a Harness fact.
  const said = {
    type: 'assistant',
    error: 'billing_error',
    message: { model: 'claude-factory-test', content: [{ type: 'text', text: 'Credit balance is too low' }] },
  };
  assert.deepEqual(classify([said as unknown as SDKMessage]), [{ failure: 'credential-refused' }]);
  // The first retry cannot tell: it carries no text, so the session ends there as the generic billing refusal, never as a lack of credits.
  assert.deepEqual(classify([retry('billing_error')]), [{ failure: 'credential-refused' }]);

  // A subscription request rejected for credits, confirmed by the final rate_limit, with or without the binary's retries before it.
  const required = { status: 'rejected', errorCode: 'credits_required', resetsAt: 1796346048 };
  assert.deepEqual(classify([event(required), own('rate_limit')]), [undefined, credits]);
  assert.deepEqual(classify([retry('rate_limit'), event(required), own('rate_limit')]), [undefined, undefined, credits]);
  // The event alone ends nothing, and a request that went through afterwards, or a renewed quota, clears it: the later 429 is its own.
  assert.deepEqual(classify([event(required)]), [undefined]);
  assert.deepEqual(classify([event(required), answered(), own('rate_limit')]), [undefined, undefined, { failure: 'quota-limit' }]);
  assert.deepEqual(classify([event(required), event({ status: 'allowed' }), own('rate_limit')]), [undefined, undefined, { failure: 'quota-limit' }]);
  // The paid overage disabled for lack of credits is not a lack of credits: an accepted request says nothing of the balance, and a request
  // the plan's own quota rejected stays that quota, with the reset the event gives.
  const overage = { overageStatus: 'rejected', overageDisabledReason: 'out_of_credits' };
  assert.deepEqual(classify([event({ status: 'allowed', ...overage }), answered()]), [undefined, undefined]);
  assert.deepEqual(classify([event({ status: 'allowed', ...overage }), own('rate_limit')]), [undefined, { failure: 'quota-limit' }]);
  assert.deepEqual(classify([event({ status: 'rejected', resetsAt: 1796346048, ...overage }), own('rate_limit')]), [undefined, { failure: 'quota-limit' }]);
  // A request that failed for another reason after such an event is not a balance either.
  assert.deepEqual(classify([event(required), own('invalid_request')]), [undefined, undefined]);
  assert.deepEqual(classify([event(required), own('server_error')]), [undefined, { failure: 'provider-unavailable' }]);
  assert.deepEqual(classify([event(required), own('overloaded')]), [undefined, { failure: 'rate-limit', sdkError: 'overloaded' }]);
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

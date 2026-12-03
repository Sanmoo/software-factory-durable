import assert from 'node:assert/strict';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { HookInput, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { readClaudeCodeCredential } from '../../src/workers/claude-code.js';
import { refusalOf, toolGuard } from '../../src/workers/claude-code-session.js';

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

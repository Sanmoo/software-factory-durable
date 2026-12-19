import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSdkMcpServer, query, type SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { remainingMs } from '../runner/budget.js';
import { claudeCodeEnvironment, claudeCodeExecutable, mcpOutputTokens, mcpResultChars } from '../../src/workers/index.js';
import { mcpTool } from '../../src/workers/claude-code-session.js';
import { reviewerReadLineBytes } from '../../src/workers/read-limits.js';
import { anthropicApi } from './anthropic-api.fixture.js';

// The ceiling of what the Claude Code binary hands to the model of one Factory tool result, proved against the pinned binary and the API
// double: the model's request is what the model received.

/** Dense text of exactly `bytes` characters: hashes and ids as a patch of recorded JSON holds, the costliest content in tokens. */
function dense(bytes: number) {
  let text = '';
  for (let at = 0; text.length < bytes; at++) {
    const digest = createHash('sha1').update(String(at)).digest('hex');
    text += `"${digest}","${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}",`;
  }
  return text.slice(0, bytes);
}

/** The Factory `read` as the session serves it, answering every call with `window`. */
const readTool = (window: string, signal: AbortSignal) =>
  mcpTool(
    {
      name: 'read',
      label: 'read',
      description: 'Reads a file.',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      execute: async () => ({ content: [{ type: 'text', text: window }], details: undefined }),
    } as never,
    signal,
  );

/** What the model received of the one `read` call: the text of the tool result in its next request. */
async function receivedByTheModel(t: { after(fn: () => unknown): void }, window: string, options: { declared: boolean; environment?: Record<string, string> }) {
  const root = await mkdtemp(join(tmpdir(), 'claude-code-ceiling-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'work'));
  const api = await anthropicApi([{ toolUse: { name: 'mcp__factory__read', input: { path: '/artifacts/review/r1/committed.patch' } } }, { text: 'done' }]);
  t.after(() => api.close());
  const served = readTool(window, new AbortController().signal);
  const { _meta: _declared, ...bare } = served;
  const tools = [options.declared ? served : bare];
  const factory = createSdkMcpServer({ name: 'factory', version: '1.0.0', tools });
  const messages: SDKMessage[] = [];
  for await (const message of query({
    prompt: 'Read the patch.',
    options: {
      pathToClaudeCodeExecutable: claudeCodeExecutable(),
      cwd: join(root, 'work'),
      env: {
        ...claudeCodeEnvironment,
        ...options.environment,
        PATH: '/usr/bin:/bin',
        HOME: join(root, 'home'),
        CLAUDE_CONFIG_DIR: join(root, 'config'),
        ANTHROPIC_BASE_URL: api.baseUrl,
        ANTHROPIC_API_KEY: api.apiKey,
      },
      tools: [],
      mcpServers: { factory },
      strictMcpConfig: true,
      settingSources: [],
      systemPrompt: 'You are a test agent.',
      model: 'claude-factory-test',
      permissionMode: 'dontAsk',
      allowedTools: ['mcp__factory__read'],
    },
  }))
    messages.push(message);
  const request = JSON.stringify(api.messages()[1]!.messages);
  return { request, messages };
}

test('the ceiling on a tool result covers the biggest window the Factory read can show, at one token per byte', () => {
  assert.equal(claudeCodeEnvironment.MAX_MCP_OUTPUT_TOKENS, '100000');
  assert.equal(mcpOutputTokens, 100000);
  assert.ok(mcpOutputTokens >= reviewerReadLineBytes, `${mcpOutputTokens} tokens hold ${reviewerReadLineBytes} bytes`);
  assert.ok(mcpResultChars >= reviewerReadLineBytes, `${mcpResultChars} characters hold ${reviewerReadLineBytes} bytes`);
});

test(
  'the binary hands the model the whole window of the biggest size the Factory read shows, dense as recorded JSON is',
  { timeout: remainingMs() },
  async t => {
    const window = dense(reviewerReadLineBytes);
    const { request, messages } = await receivedByTheModel(t, window, { declared: true });
    assert.ok(request.includes(JSON.stringify(window).slice(1, -1)), 'every character of the window is in the request to the model');
    assert.doesNotMatch(request, /persisted-output/);
    assert.deepEqual(
      messages.filter(message => message.type === 'result').map(message => message.subtype),
      ['success'],
    );
  },
);

test(
  'without the size the tool declares, the binary keeps a window of that size from the model and sends a pointer to a file: the premise of the declaration',
  { timeout: remainingMs() },
  async t => {
    const { request } = await receivedByTheModel(t, dense(reviewerReadLineBytes), { declared: false });
    assert.match(request, /persisted-output/);
    assert.match(request, /Output too large/);
  },
);

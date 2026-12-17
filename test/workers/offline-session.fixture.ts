import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createRecords } from '../../src/records/index.js';
import { createSandbox, type ToolContext, type ToolProjection } from '../../src/sandbox/index.js';
import { piProfileId } from '../../src/contracts/index.js';
import type { Invocation } from '../../src/workers/worker-start.js';
import { createWorkerSession } from './pi-session.fixture.js';
import type { nativeOwner } from '../sandbox/native-owner.fixture.js';

/** One streamed model turn: tool calls, or the closing text. */
export type Turn = { toolCalls: { id: string; name: string; arguments: unknown }[] } | { text: string };

/**
 * The provider HTTP boundary only, for a worker session run by import (the forked worker gets the same script from a preload):
 * every request but one to a local server of the test goes to the offline URL with the synthetic key; `turn` sees the request body and its 1-based count.
 */
export function offlineProvider(t: TestContext, turn: (body: string, request: number) => Turn) {
  let requests = 0;
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    // A local server of the test (the MCP source of a Builder) is reached for real; nothing else leaves the process.
    if (url.startsWith('http://127.0.0.1:')) return original(input, init);
    assert.equal(url, 'https://offline.invalid/chat/completions');
    const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
    assert.equal(headers.get('authorization'), 'Bearer synthetic-key');
    const body = input instanceof Request ? await input.text() : String(init?.body);
    const next = turn(body, ++requests);
    const choices =
      'text' in next
        ? [
            { index: 0, delta: { role: 'assistant', content: next.text }, finish_reason: null },
            { index: 0, delta: {}, finish_reason: 'stop' },
          ]
        : [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: next.toolCalls.map((call, index) => ({
                  index,
                  id: call.id,
                  type: 'function',
                  function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                })),
              },
              finish_reason: null,
            },
            { index: 0, delta: {}, finish_reason: 'tool_calls' },
          ];
    const events = choices.map(
      choice => 'data: ' + JSON.stringify({ id: `response-${requests}`, object: 'chat.completion.chunk', created: 1, model: 'reader', choices: [choice] }),
    );
    return new Response(events.join('\n\n') + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { requests: () => requests };
}

/** The offline API-key profile of a Pi session, in its profile directory. */
export const offlineProfile = (directory: string) => ({
  id: piProfileId,
  directory,
  systemPrompt: 'Private offline worker fixture.',
  providerId: 'offline-fixture',
  modelId: 'reader',
  apiKey: 'synthetic-key',
  provider: {
    api: 'openai-completions' as const,
    baseUrl: 'https://offline.invalid',
    models: [
      {
        id: 'reader',
        name: 'Reader',
        reasoning: false,
        input: ['text'] as 'text'[],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 1000,
      },
    ],
  },
});

/**
 * A Builder or reviewer session by import over the real owner transport and the worker's own Records under `worker-records` (or
 * `recordsRoot`: the owner's, as in production), with the offline API-key profile the forked worker tests use.
 */
export async function offlineSession(
  f: Awaited<ReturnType<typeof nativeOwner>>,
  context: ToolContext,
  knownSecrets: readonly string[],
  options: Omit<Parameters<typeof createWorkerSession>[0], 'profile' | 'records' | 'sandbox'> & { sandbox?: ToolProjection } = {},
  recordsRoot = join(f.root, 'worker-records'),
) {
  const directory = join(f.root, 'profile');
  for (const path of [directory, join(directory, 'sessions'), recordsRoot]) await mkdir(path, { mode: 0o700, recursive: true });
  const records = await createRecords({ root: recordsRoot });
  for (const secret of [...knownSecrets, 'synthetic-key']) records.registerSecret(secret);
  const profile = offlineProfile(directory);
  const { sandbox, ...sessionOptions } = options;
  const worker = createWorkerSession({
    ...sessionOptions,
    profile,
    records,
    sandbox: sandbox ?? createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint }),
  });
  return {
    directory,
    recordsRoot,
    /** `policies`: further Host policies of the invocation (the MCP sources of a Builder, for one). */
    activate: (prompt: string, policies: Partial<Omit<Invocation, 'context' | 'prompt' | 'signal'>> = {}) =>
      worker.activate({ ...policies, context, prompt, signal: f.authority.signal }),
  };
}

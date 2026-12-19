import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { opencodeGoUsageUrl } from '../../../src/workers/opencode-go.js';
import { chatCompletionsUrl, providerRequestsFile, syntheticKey } from '../opencode-go-api.fixture.js';

// Test-only external HTTP boundary of a worker process on opencode-go: the chat completions address of the Pi catalog's opencode-go
// model answers every request with a refused key, so the session ends at its first provider call. Never forwards fetch.
assert.deepEqual(Object.keys(process.env).sort(), ['LANG', 'LC_ALL', 'NODE_DISABLE_COMPILE_CACHE', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME']);
/** How the doubled provider answers, by the marker the request's prompt carries (`[failure:<kind>]`): a refused key unless it says otherwise. */
const answers: Record<string, { status: number; body: string; usage?: object }> = {
  quota: {
    status: 429,
    body: '{"type":"error","error":{"type":"GoUsageLimitError","message":"Usage limit reached"}}',
    usage: {
      usage: { rolling: { status: 'rate-limited', resetsAt: '2026-12-10T05:00:00Z' }, weekly: { status: 'rate-limited', resetsAt: '2026-12-14T00:00:00Z' } },
    },
  },
  // The 402 of a plan used up (met by the Builders of #1234 and #1236, 19/12): the plan's own error type under a 402, and its meters rate-limited.
  plan402: {
    status: 402,
    body: '{"type":"error","error":{"type":"GoUsageLimitError","message":"Your OpenCode Go limit is used up. Use balance is on, but the workspace balance is empty."}}',
    usage: { usage: { weekly: { status: 'rate-limited', resetsAt: '2026-12-14T00:00:00Z' } } },
  },
  rate: { status: 429, body: '{"error":{"type":"rate_limit_exceeded","message":"Rate limit exceeded."}}', usage: { usage: { rolling: { status: 'ok' } } } },
};
let marked: keyof typeof answers | undefined;
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
  const seen = (extra: object) => appendFile(join(process.env.TMPDIR!, providerRequestsFile), JSON.stringify(extra) + '\n', { mode: 0o600 });
  if (url === opencodeGoUsageUrl) {
    await seen({ url, keyFromCredentialFile: headers.get('authorization') === `Bearer ${syntheticKey}` });
    const usage = marked && answers[marked]?.usage;
    return usage ? Response.json(usage) : new Response('{}', { status: 404 });
  }
  const text = input instanceof Request ? await input.text() : String(init?.body);
  const body = JSON.parse(text) as { model?: unknown };
  marked = /\[failure:(\w+)\]/.exec(text)?.[1];
  // The test reads what reached the provider, never the key itself, in the worker's own temporary directory: the Host's channel takes
  // no message of a test.
  await seen({ url, model: body.model, keyFromCredentialFile: headers.get('authorization') === `Bearer ${syntheticKey}` });
  if (url !== chatCompletionsUrl) return new Response('{}', { status: 404 });
  const answer = marked && answers[marked];
  if (answer) return new Response(answer.body, { status: answer.status, headers: { 'content-type': 'application/json' } });
  return new Response('{"error":{"type":"authentication_error","message":"Invalid credential"}}', {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
};

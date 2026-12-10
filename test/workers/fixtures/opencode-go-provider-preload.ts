import assert from 'node:assert/strict';
import { appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chatCompletionsUrl, providerRequestsFile, syntheticKey } from '../opencode-go-api.fixture.js';

// Test-only external HTTP boundary of a worker process on opencode-go: the chat completions address of the Pi catalog's opencode-go
// model answers every request with a refused key, so the session ends at its first provider call. Never forwards fetch.
assert.deepEqual(Object.keys(process.env).sort(), ['LANG', 'LC_ALL', 'NODE_DISABLE_COMPILE_CACHE', 'PATH', 'TMPDIR', 'XDG_CACHE_HOME']);
globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const url = input instanceof Request ? input.url : String(input);
  const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
  const body = JSON.parse(input instanceof Request ? await input.text() : String(init?.body)) as { model?: unknown };
  // The test reads what reached the provider, never the key itself, in the worker's own temporary directory: the Host's channel takes
  // no message of a test.
  const seen = { url, model: body.model, keyFromCredentialFile: headers.get('authorization') === `Bearer ${syntheticKey}` };
  await appendFile(join(process.env.TMPDIR!, providerRequestsFile), JSON.stringify(seen) + '\n', { mode: 0o600 });
  if (url !== chatCompletionsUrl) return new Response('{}', { status: 404 });
  return new Response('{"error":{"type":"authentication_error","message":"Invalid credential"}}', {
    status: 401,
    headers: { 'content-type': 'application/json' },
  });
};

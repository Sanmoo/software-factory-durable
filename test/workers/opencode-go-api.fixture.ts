import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { piProfileId } from '../../src/contracts/index.js';
import { saveOpencodeGoCredential, opencodeGoUsageUrl } from '../../src/workers/opencode-go.js';

/** The chat completions address of the opencode-go model in the Pi catalog, the only one a session may reach. */
export const chatCompletionsUrl = 'https://opencode.ai/inference/go/openai/v1/chat/completions';
/** The file, in a worker process's TMPDIR, where the provider preload of that process notes each request it answered. */
export const providerRequestsFile = 'opencode-go-provider-requests.jsonl';
/** A synthetic OpenCode key, written in parts so the secret scanner does not take it for a real one. */
export const syntheticKey = 'oc_' + 'sk_' + 'SYNTHETIC-opencode-go-key-0123456789';

/** One answer of the double: tool calls, the closing text, or an HTTP refusal with its body and, optionally, its own headers. */
export type Step =
  | { toolCalls: { id: string; name: string; arguments: unknown }[] }
  | { text: string }
  | { status: number; body: string; headers?: Record<string, string> };
export type SeenRequest = { headers: Record<string, string>; body: Record<string, unknown> };

/**
 * The OpenCode Go API at its HTTP boundary, for sessions run by import: chat completions answer `steps` in order (the last one repeats);
 * the usage endpoint answers `usage` (absent: 404). A local server of the test is reached for real; nothing else leaves the process.
 */
export function opencodeGoApi(t: TestContext, steps: Step[], usage?: object) {
  const requests: SeenRequest[] = [];
  const usageRequests: Record<string, string>[] = [];
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.startsWith('http://127.0.0.1:')) return original(input, init);
    const headers = Object.fromEntries(input instanceof Request ? input.headers : new Headers(init?.headers));
    if (url === opencodeGoUsageUrl) {
      usageRequests.push(headers);
      return usage ? Response.json(usage) : new Response('{}', { status: 404 });
    }
    assert.equal(url, chatCompletionsUrl);
    requests.push({ headers, body: JSON.parse(input instanceof Request ? await input.text() : String(init?.body)) as Record<string, unknown> });
    const step = steps[Math.min(requests.length, steps.length) - 1]!;
    if ('status' in step) return new Response(step.body, { status: step.status, headers: { 'content-type': 'application/json', ...step.headers } });
    const delta =
      'text' in step
        ? { role: 'assistant', content: step.text }
        : {
            role: 'assistant',
            tool_calls: step.toolCalls.map((call, index) => ({
              index,
              id: call.id,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            })),
          };
    const chunks = [
      { index: 0, delta, finish_reason: null },
      { index: 0, delta: {}, finish_reason: 'text' in step ? 'stop' : 'tool_calls' },
    ].map(
      choice =>
        'data: ' + JSON.stringify({ id: `r-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'deepseek-v4.1-flash', choices: [choice] }),
    );
    return new Response(chunks.join('\n\n') + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return { requests, usageRequests };
}

/** A private installation root with its opencode-go credential file, written as `factory login --provider opencode-go` writes it. */
export async function opencodeGoInstallation(t: { after(fn: () => Promise<void>): void }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-opencode-go-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await saveOpencodeGoCredential(root, syntheticKey);
  return { root, credentialFile: join(root, 'credentials', 'opencode-go.json') };
}

/** The production profile of a role on opencode-go, as the composition launches it, in its worker's profile directory. */
export const opencodeGoProfile = (directory: string, credentialFile: string, thinkingLevel: 'low' | 'high' | 'max' = 'high') => ({
  id: piProfileId,
  directory,
  systemPrompt: 'Factory opencode-go fixture. No personal resources.',
  auth: 'api-key' as const,
  providerId: 'opencode-go' as const,
  modelId: 'deepseek-v4.1-flash' as const,
  api: 'openai-completions' as const,
  thinkingLevel,
  credentialFile,
});

/** The boot owner's side of a worker's secrets: what it was asked to register and acknowledge. */
export function ownerSecrets(root: string) {
  const registered: string[] = [];
  return {
    registered,
    oauth: {
      factoryRoot: root,
      registerSecret: (value: string) => void registered.push(value),
      acknowledgeSecrets: async (values: readonly string[]) => void registered.push(...values),
      publicInputIsSafe: () => true,
    },
  };
}

/** Every file under `directory` (recursively) whose bytes contain `secret`, except `allowed`. */
export async function filesHolding(directory: string, secret: string, allowed: readonly string[] = []): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true, recursive: true })) {
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile() || allowed.includes(path)) continue;
    if ((await readFile(path)).includes(secret)) found.push(path);
  }
  return found;
}

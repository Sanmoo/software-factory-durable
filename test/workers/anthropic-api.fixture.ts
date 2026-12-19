import assert from 'node:assert/strict';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

type ToolUse = { name: string; input: Record<string, unknown> };
/**
 * One scripted assistant turn: a text answer that ends the turn, one tool call, or several in the same response; `model` answers as another
 * model than the one asked; `overage`, the answer ran in the subscription's paid overage. `quota`: the subscription's quota rejects the
 * request, with its reset (epoch seconds). `spendLimit`: the API key reached its spend cap (`enforced_spend_limit_reached`) and the API
 * rejects the request without a retry. `modelNotFound`: the API does not know the model asked (404).
 */
export type ScriptedTurn = (
  | { text: string }
  | { toolUse: ToolUse }
  | { toolUses: ToolUse[] }
  | { quota: number }
  | { spendLimit: true }
  | { creditBalance: true }
  | { modelNotFound: true }
) & {
  model?: string;
  overage?: true;
};
export type MessagesBody = { model: string; system?: unknown; tools?: { name: string }[]; messages: unknown[]; output_config?: { effort?: string } };
export type ReceivedRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: string };
export type AnthropicApi = {
  baseUrl: string;
  port: number;
  apiKey: string;
  /** The subscription token the double accepts, as the bearer of its requests. */
  subscriptionToken: string;
  /** Every request received, in order, whatever its path. */
  requests: ReceivedRequest[];
  /** The bodies of the Messages API calls, parsed. */
  messages(): MessagesBody[];
  close(): Promise<void>;
};

// Split so the secrets scanner does not take the fictitious key for a real one.
const apiKey = 'sk-ant-api03-' + 'factory-test-double';
const subscriptionToken = 'sk-ant-oat01-' + 'factory-test-double';
const messagesPath = /^\/v1\/messages(\?|$)/;

/**
 * A loopback double of the Anthropic Messages API: each Messages call answers the next scripted turn as a stream. A wrong key or token
 * gets 401, a quota turn 429 with the subscription's quota headers, a model-not-found turn 404 for it and every later call, any other path 404, and a call past the script 400 (never retried), so an unexpected call shows in `requests` and fails the session.
 */
export async function anthropicApi(turns: readonly ScriptedTurn[]): Promise<AnthropicApi> {
  const requests: ReceivedRequest[] = [];
  let next = 0;
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', chunk => chunks.push(chunk as Buffer));
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      const path = request.url ?? '';
      requests.push({ method: request.method ?? '', path, headers: request.headers, body });
      const fail = (status: number, type: string, headers: Record<string, string> = {}, message = `test double: ${type}`) => {
        response.writeHead(status, { 'content-type': 'application/json', ...headers });
        response.end(JSON.stringify({ type: 'error', error: { type, message } }));
      };
      if (request.method !== 'POST' || !messagesPath.test(path)) return fail(404, 'not_found_error');
      if (request.headers['x-api-key'] !== apiKey && request.headers.authorization !== `Bearer ${subscriptionToken}`) return fail(401, 'authentication_error');
      const turn = turns[next++];
      if (!turn) return fail(400, 'invalid_request_error');
      if ('modelNotFound' in turn) {
        // The model stays unknown: the binary's retries get the same answer.
        next--;
        return fail(404, 'not_found_error');
      }
      if ('spendLimit' in turn) {
        // The spend cap of an API key: a 429 carrying the error code that says it is a limit, not a temporary throttle, and never retried.
        response.writeHead(429, { 'content-type': 'application/json', 'x-should-retry': 'false' });
        response.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: 'rate_limit_error',
              message: 'test double: enforced_spend_limit_reached',
              details: { error_code: 'enforced_spend_limit_reached' },
            },
          }),
        );
        return;
      }
      if ('creditBalance' in turn)
        return fail(
          400,
          'invalid_request_error',
          {},
          'Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.',
        );
      const unified = 'anthropic-ratelimit-unified';
      if ('quota' in turn)
        return fail(429, 'rate_limit_error', {
          [`${unified}-status`]: 'rejected',
          [`${unified}-reset`]: String(turn.quota),
          [`${unified}-representative-claim`]: 'five_hour',
          [`${unified}-overage-status`]: 'rejected',
        });
      const model = turn.model ?? (JSON.parse(body) as { model: string }).model;
      const id = `${next}`;
      const uses = 'toolUse' in turn ? [turn.toolUse] : 'toolUses' in turn ? turn.toolUses : [];
      const blocks = uses.length
        ? uses.map((use, index) => ({
            start: { type: 'tool_use', id: `toolu_${id}_${index}`, name: use.name, input: {} },
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(use.input) },
          }))
        : [{ start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: 'text' in turn ? turn.text : '' } }];
      // As the API streams it: the output count is final only in `message_delta`.
      const usage = { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 };
      const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage };
      const stop = uses.length ? 'tool_use' : 'end_turn';
      const overage = turn.overage
        ? { [`${unified}-status`]: 'rejected', [`${unified}-overage-status`]: 'allowed', [`${unified}-overage-in-use`]: 'true' }
        : {};
      response.writeHead(200, { 'content-type': 'text/event-stream', ...overage });
      for (const [type, data] of [
        ['message_start', { message }],
        ...blocks.flatMap(
          (block, index) =>
            [
              ['content_block_start', { index, content_block: block.start }],
              ['content_block_delta', { index, delta: block.delta }],
              ['content_block_stop', { index }],
            ] as const,
        ),
        ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }],
        ['message_stop', {}],
      ] as const)
        response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      response.end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    apiKey,
    subscriptionToken,
    requests,
    messages: () => requests.filter(item => messagesPath.test(item.path)).map(item => JSON.parse(item.body)),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

type Block = { cache_control?: unknown };
/** `value` without its cache points: they mark where the cache is read, not what it holds. */
const uncached = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(uncached)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).flatMap(([key, item]) => (key === 'cache_control' ? [] : [[key, uncached(item)]])))
      : value;
/** Each message with its content as blocks: a text content is its one text block. */
const blocksOf = (body: MessagesBody) =>
  (body.messages as { role: string; content: string | Block[] }[]).map(message => ({
    role: message.role,
    content: typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content,
  }));

/**
 * `request` repeats `earlier` from the start up to the last cache point of `earlier`: the same tools, system prompt and messages, so the
 * cache `earlier` wrote serves it. The cache points themselves are not compared.
 */
export function assertRepeatsCachedPrefix(request: MessagesBody, earlier: MessagesBody) {
  assert.deepEqual(uncached(request.tools), uncached(earlier.tools));
  assert.deepEqual(uncached(request.system), uncached(earlier.system));
  const cached = blocksOf(earlier);
  const index = cached.findLastIndex(message => message.content.some(block => (block as Block).cache_control !== undefined));
  assert.ok(index >= 0, `no cache point in ${JSON.stringify(earlier.messages)}`);
  const end = cached[index]!.content.findLastIndex(block => (block as Block).cache_control !== undefined) + 1;
  const prefix = (messages: typeof cached) => uncached([...messages.slice(0, index), { ...messages[index]!, content: messages[index]?.content.slice(0, end) }]);
  assert.deepEqual(prefix(blocksOf(request)), prefix(cached));
}

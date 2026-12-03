import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';

type ToolUse = { name: string; input: Record<string, unknown> };
/**
 * One scripted assistant turn: a text answer that ends the turn, one tool call, or several in the same response; `model` answers as another
 * model than the one asked.
 */
export type ScriptedTurn = ({ text: string } | { toolUse: ToolUse } | { toolUses: ToolUse[] }) & { model?: string };
export type ReceivedRequest = { method: string; path: string; headers: IncomingHttpHeaders; body: string };
export type AnthropicApi = {
  baseUrl: string;
  port: number;
  apiKey: string;
  /** Every request received, in order, whatever its path. */
  requests: ReceivedRequest[];
  /** The bodies of the Messages API calls, parsed. */
  messages(): { model: string; system?: unknown; tools?: { name: string }[]; messages: unknown[]; output_config?: { effort?: string } }[];
  close(): Promise<void>;
};

// Split so the secrets scanner does not take the fictitious key for a real one.
const apiKey = 'sk-ant-api03-' + 'factory-test-double';
const messagesPath = /^\/v1\/messages(\?|$)/;

/**
 * A loopback double of the Anthropic Messages API: each Messages call answers the next scripted turn as a stream. A wrong key
 * gets 401, any other path 404, and a call past the script 400 (never retried), so an unexpected call shows in `requests` and fails the session.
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
      const fail = (status: number, type: string) => {
        response.writeHead(status, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ type: 'error', error: { type, message: `test double: ${type}` } }));
      };
      if (request.method !== 'POST' || !messagesPath.test(path)) return fail(404, 'not_found_error');
      if (request.headers['x-api-key'] !== apiKey) return fail(401, 'authentication_error');
      const turn = turns[next++];
      if (!turn) return fail(400, 'invalid_request_error');
      const model = turn.model ?? (JSON.parse(body) as { model: string }).model;
      const id = `${next}`;
      const uses = 'toolUse' in turn ? [turn.toolUse] : 'toolUses' in turn ? turn.toolUses : [];
      const blocks = uses.length
        ? uses.map((use, index) => ({
            start: { type: 'tool_use', id: `toolu_${id}_${index}`, name: use.name, input: {} },
            delta: { type: 'input_json_delta', partial_json: JSON.stringify(use.input) },
          }))
        : [{ start: { type: 'text', text: '' }, delta: { type: 'text_delta', text: 'text' in turn ? turn.text : '' } }];
      const usage = { input_tokens: 10, output_tokens: 5 };
      const message = { id: `msg_${id}`, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage };
      const stop = uses.length ? 'tool_use' : 'end_turn';
      response.writeHead(200, { 'content-type': 'text/event-stream' });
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
        ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } }],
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
    requests,
    messages: () => requests.filter(item => messagesPath.test(item.path)).map(item => JSON.parse(item.body)),
    close: () => new Promise<void>(resolve => server.close(() => resolve())),
  };
}

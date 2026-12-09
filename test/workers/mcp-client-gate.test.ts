import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openMcpTools, sourceClient } from '../../src/workers/mcp-client.js';
import { hostileInstruction, mcpSource } from '../control/mcp-source-fixture.js';

// The selection of tools holds at the call. The session declares only the selected tools, so no
// call of the model reaches a tool outside the profile (triage-mcp-profiles.test.ts: such a name is "not found"). This file drives the
// second barrier itself, the gate of the one client every call to a server goes through, against a real local MCP server.
test('a call for a tool outside the active profile is refused by the client at the call (MCP_TOOL_NOT_IN_PROFILE) and never reaches the server', async t => {
  const source = await mcpSource(t);
  const stop = new AbortController();
  const client = sourceClient(
    { server: 'fonte', url: source.url, tokenFile: null, tools: ['buscar_erros'] },
    null,
    { requestTimeoutMs: 5000, startupTimeoutMs: 5000 },
    stop.signal,
  );
  t.after(() => client.close());
  // The server does offer the tool: only the profile keeps it out.
  assert.ok((await client.catalogue())?.some(tool => tool.name === 'apagar_dados'));
  const before = source.methods.length;
  await assert.rejects(client.call('apagar_dados', { consulta: 'tudo' }, stop.signal), /^Error: MCP_TOOL_NOT_IN_PROFILE$/);
  assert.deepEqual([source.calls, source.methods.length], [[], before], 'nothing of the refused call was sent to the server');
  const allowed = await client.call('buscar_erros', { consulta: 'cart' }, stop.signal);
  assert.match(allowed.content[0]!.text, /3 erros para buscar_erros/);
  assert.deepEqual(source.calls, [{ name: 'buscar_erros', arguments: { consulta: 'cart' } }]);
});

test('with `tools: all` the same gate lets every tool of the server through', async t => {
  const source = await mcpSource(t);
  const stop = new AbortController();
  const client = sourceClient(
    { server: 'fonte', url: source.url, tokenFile: null, tools: 'all' },
    null,
    { requestTimeoutMs: 5000, startupTimeoutMs: 5000 },
    stop.signal,
  );
  t.after(() => client.close());
  await client.call('apagar_dados', { consulta: 'tudo' }, stop.signal);
  assert.deepEqual(
    source.calls.map(item => item.name),
    ['apagar_dados'],
  );
});

const call = (client: ReturnType<typeof sourceClient>, name: string, signal: AbortSignal) =>
  client.call(name, { consulta: 'x' }, signal).then(
    result => result.content[0]!.text,
    (error: Error) => error.message,
  );

test('an unavailable, a slow and a giant source answer that call with an error or a cut; the source is used again after them, with one request per call', async t => {
  const source = await mcpSource(t);
  const stop = new AbortController();
  const client = sourceClient(
    { server: 'fonte', url: source.url, tokenFile: null, tools: 'all' },
    null,
    { requestTimeoutMs: 300, startupTimeoutMs: 5000 },
    stop.signal,
  );
  t.after(() => client.close());
  assert.ok(await client.catalogue(), 'connected while the source answers');
  source.mode('unavailable');
  assert.match(await call(client, 'buscar_erros', stop.signal), /^MCP_SOURCE_UNAVAILABLE: /);
  source.mode('slow');
  assert.match(await call(client, 'buscar_erros', stop.signal), /^MCP_SOURCE_TIMEOUT: /);
  source.mode('giant');
  const giant = await call(client, 'buscar_erros', stop.signal);
  for (const part of [/truncated/, /INICIO /, / FIM/]) assert.match(giant.slice(0, 200) + giant.slice(-200), part);
  assert.ok(Buffer.byteLength(giant) < 24_000, 'the giant answer was cut');
  // What a source answers is handed on as data, word for word.
  source.mode('hostile');
  assert.equal(await call(client, 'buscar_erros', stop.signal), hostileInstruction);
  source.mode('ok');
  assert.match(await call(client, 'consultar_trace', stop.signal), /3 erros para consultar_trace/);
  assert.deepEqual(
    source.calls.map(item => item.name),
    ['buscar_erros', 'buscar_erros', 'buscar_erros', 'buscar_erros', 'consultar_trace'],
    'nothing is retried behind a call',
  );
});

test('a source down when the session opens keeps the named tools of its profile; an answer over the size the client accepts is an error of the call', async t => {
  const source = await mcpSource(t, { giantBytes: 6 * 1024 * 1024 });
  source.mode('unavailable');
  const stop = new AbortController();
  const mcp = await openMcpTools(
    {
      requestTimeoutMs: 300,
      startupTimeoutMs: 300,
      sources: [{ server: 'fonte', url: source.url, tokenFile: null, tools: ['buscar_erros', 'consultar_trace'] }],
    },
    stop.signal,
    () => false,
  );
  t.after(() => mcp.close());
  assert.deepEqual(
    mcp.tools.map(tool => tool.name),
    ['mcp__fonte__buscar_erros', 'mcp__fonte__consultar_trace'],
  );
  const [tool] = mcp.tools;
  const run = () =>
    (tool!.execute as unknown as (id: string, args: unknown, signal: AbortSignal) => Promise<{ content: { text: string }[] }>)(
      'c',
      { consulta: 'a' },
      stop.signal,
    ).then(
      result => result.content[0]!.text,
      (error: Error) => error.message,
    );
  assert.match(await run(), /^MCP_SOURCE_UNAVAILABLE: /);
  source.mode('giant');
  assert.match(await run(), /^MCP_RESULT_TOO_LARGE: /);
});

test('the session declares the selected tools the server offers, and none it does not', async t => {
  const source = await mcpSource(t);
  const stop = new AbortController();
  const mcp = await openMcpTools(
    {
      requestTimeoutMs: 5000,
      startupTimeoutMs: 5000,
      sources: [{ server: 'fonte', url: source.url, tokenFile: null, tools: ['consultar_trace', 'ausente_do_servidor'] }],
    },
    stop.signal,
    () => false,
  );
  t.after(() => mcp.close());
  assert.deepEqual(
    mcp.tools.map(tool => tool.name),
    ['mcp__fonte__consultar_trace'],
  );
});

test('with a journal, every call is recorded before it reaches the server; a refused or failed call gets its outcome, a result its copy, under the same callId', async t => {
  const source = await mcpSource(t);
  const stop = new AbortController();
  const entries: unknown[][] = [];
  let next = 0;
  let recordable = true;
  const client = sourceClient(
    { server: 'fonte', url: source.url, tokenFile: null, tools: ['buscar_erros'] },
    null,
    { requestTimeoutMs: 300, startupTimeoutMs: 5000 },
    stop.signal,
    {
      async call(...entry) {
        if (!recordable) throw new Error('disk full');
        entries.push(['call', ...entry, source.calls.length]);
        return `call-${++next}`;
      },
      async outcome(...entry) {
        entries.push(['outcome', ...entry]);
      },
      async copy(callId, text) {
        entries.push(['copy', callId, text]);
        return { path: '/artifacts/x.txt', bytes: text.length };
      },
    },
  );
  t.after(() => client.close());
  await assert.rejects(client.call('apagar_dados', { consulta: 'tudo' }, stop.signal), /^Error: MCP_TOOL_NOT_IN_PROFILE$/);
  await client.call('buscar_erros', { consulta: 'cart' }, stop.signal);
  source.mode('slow');
  await assert.rejects(client.call('buscar_erros', { consulta: 'lenta' }, stop.signal), /^Error: MCP_SOURCE_TIMEOUT: /);
  assert.deepEqual(entries, [
    ['call', 'fonte', 'apagar_dados', { consulta: 'tudo' }, 0],
    ['outcome', 'call-1', 'fonte', 'apagar_dados', 'MCP_TOOL_NOT_IN_PROFILE'],
    ['call', 'fonte', 'buscar_erros', { consulta: 'cart' }, 0],
    ['copy', 'call-2', '3 erros para buscar_erros: TypeError em cart.js'],
    ['call', 'fonte', 'buscar_erros', { consulta: 'lenta' }, 1],
    ['outcome', 'call-3', 'fonte', 'buscar_erros', 'MCP_SOURCE_TIMEOUT'],
  ]);
  source.mode('ok');
  recordable = false;
  const before = source.calls.length;
  await assert.rejects(client.call('buscar_erros', { consulta: 'cart' }, stop.signal), /^Error: MCP_CALL_NOT_RECORDED: /);
  assert.equal(source.calls.length, before, 'a call that could not be recorded is not made');
});

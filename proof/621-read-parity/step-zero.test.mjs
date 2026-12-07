// node --test proof/621-read-parity/step-zero.test.mjs (sem rede: um servidor MCP dublê local; token sintético).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { listServerTools, stepZero } from './step-zero.mjs';

const TOKEN = 'ATSyntheticServiceAccountKey0123456789';

/** A Streamable HTTP MCP server: session id, SSE or JSON answers, tools paged by cursor, Bearer checked. */
async function server(
  t,
  {
    sse = true,
    pages = [
      ['getAccessibleAtlassianResources', 'getJiraIssue'],
      ['listJiraProjects', 'searchJiraIssuesUsingJql', 'listJiraIssueRemoteIssueLinks'],
    ],
    status = 200,
  } = {},
) {
  const seen = [];
  const http = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({
      method: request.method,
      auth: request.headers.authorization,
      session: request.headers['mcp-session-id'],
      version: request.headers['mcp-protocol-version'],
      accept: request.headers.accept,
      body: body && JSON.parse(body),
    });
    if (status !== 200) return response.writeHead(status).end('{"error":"nope"}');
    if (request.headers.authorization !== `Bearer ${TOKEN}`) return response.writeHead(401).end();
    if (request.method === 'DELETE') return response.writeHead(204).end();
    const message = JSON.parse(body);
    if (!('id' in message)) return response.writeHead(202).end();
    let result;
    if (message.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'dublê', version: '1' } };
    if (message.method === 'tools/list') {
      const index = Number(message.params?.cursor ?? 0);
      result = {
        tools: pages[index].map(name => ({ name, inputSchema: { type: 'object' } })),
        ...(index + 1 < pages.length ? { nextCursor: String(index + 1) } : {}),
      };
    }
    const answer = JSON.stringify({ jsonrpc: '2.0', id: message.id, result });
    const headers = message.method === 'initialize' ? { 'mcp-session-id': 'sess-1' } : {};
    if (sse) response.writeHead(200, { ...headers, 'content-type': 'text/event-stream' }).end(`event: message\ndata: ${answer}\n\n`);
    else response.writeHead(200, { ...headers, 'content-type': 'application/json' }).end(answer);
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  return { url: `http://127.0.0.1:${http.address().port}/v2/mcp?tools=all`, seen };
}

async function files(
  t,
  url,
  tools = ['getAccessibleAtlassianResources', 'listJiraProjects', 'getJiraIssue', 'searchJiraIssuesUsingJql', 'listJiraIssueRemoteIssueLinks'],
) {
  const dir = await mkdtemp(join(tmpdir(), 'step-zero-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'token'), `${TOKEN}\n`, { mode: 0o600 });
  await writeFile(
    join(dir, 'snippet.yaml'),
    `# comentário\nmcpServers:\n  - id: atlassian\n    url: ${url}\n    tokenFile: credentials/atlassian-mcp-token\n\nmcpProfiles:\n  - id: jira-leitura\n    server: atlassian\n    tools:\n${tools.map(name => `      - ${name}`).join('\n')}\n\ntriager:\n  mcpProfiles: [jira-leitura]\n`,
  );
  return { token: join(dir, 'token'), snippet: join(dir, 'snippet.yaml') };
}

test('lists every page of tools with the Bearer key, in one session, as MCP Streamable HTTP asks', async t => {
  const { url, seen } = await server(t);
  const { token } = await files(t, url);
  const tools = await listServerTools(url, token);
  assert.deepEqual(tools, ['getAccessibleAtlassianResources', 'getJiraIssue', 'listJiraProjects', 'searchJiraIssuesUsingJql', 'listJiraIssueRemoteIssueLinks']);
  assert.deepEqual(
    seen.map(request => [request.method, request.body?.method ?? null, request.session ?? null]),
    [
      ['POST', 'initialize', null],
      ['POST', 'notifications/initialized', 'sess-1'],
      ['POST', 'tools/list', 'sess-1'],
      ['POST', 'tools/list', 'sess-1'],
      ['DELETE', null, 'sess-1'],
    ],
  );
  assert.ok(seen.every(request => request.auth === `Bearer ${TOKEN}`));
  assert.ok(seen.slice(1).every(request => request.version === '2025-06-18'));
  assert.ok(
    seen.filter(request => request.method === 'POST').every(request => /application\/json/.test(request.accept) && /text\/event-stream/.test(request.accept)),
  );
});

test('a plain JSON answer works as well as SSE', async t => {
  const { url } = await server(t, { sse: false });
  const { token } = await files(t, url);
  assert.equal((await listServerTools(url, token)).length, 5);
});

test('step zero passes when every tool of the Profile is listed and names what it compared', async t => {
  const { url } = await server(t);
  const { token, snippet } = await files(t, url);
  const report = await stepZero(snippet, token);
  assert.deepEqual(report, {
    ok: true,
    url,
    listed: 5,
    profile: ['getAccessibleAtlassianResources', 'listJiraProjects', 'getJiraIssue', 'searchJiraIssuesUsingJql', 'listJiraIssueRemoteIssueLinks'],
    missing: [],
    jiraTools: ['getJiraIssue', 'listJiraIssueRemoteIssueLinks', 'listJiraProjects', 'searchJiraIssuesUsingJql'],
  });
});

test('step zero stops when a tool of the Profile is not listed (only Teamwork Graph tools, for instance)', async t => {
  const { url } = await server(t, { pages: [['getAccessibleAtlassianResources', 'getTeamworkGraphContext']] });
  const { token, snippet } = await files(t, url);
  const report = await stepZero(snippet, token);
  assert.equal(report.ok, false);
  assert.deepEqual(report.missing, ['listJiraProjects', 'getJiraIssue', 'searchJiraIssuesUsingJql', 'listJiraIssueRemoteIssueLinks']);
  assert.deepEqual(report.jiraTools, []);
});

test('an HTTP refusal is reported by status only, never with the key', async t => {
  const { url } = await server(t, { status: 401 });
  const { token } = await files(t, url);
  await assert.rejects(listServerTools(url, token), error => error.message === 'MCP_HTTP_401');
});

test('the key file must be private: a group- or world-readable file is refused before any request', async t => {
  const { url, seen } = await server(t);
  const { token } = await files(t, url);
  await chmod(token, 0o640);
  await assert.rejects(listServerTools(url, token), error => error.message === 'TOKEN_FILE_UNSAFE');
  assert.equal(seen.length, 0);
});

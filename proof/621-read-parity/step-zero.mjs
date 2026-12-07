// Passo zero da prova de paridade de leitura (spec #621, ticket #628). Código descartável: branch local, nunca main.
//
// Antes de qualquer orçamento de modelo: lista as ferramentas do servidor MCP direto, com a API key da service account, e confere
// que toda ferramenta do Perfil do trecho de configuração aparece. Fala MCP Streamable HTTP (initialize → notifications/initialized →
// tools/list seguindo nextCursor → DELETE da sessão) sem dependência. A key é lida do arquivo como a Factory a lê e só vai no
// cabeçalho Authorization: Bearer; nada do que este script imprime a contém.
//
//   node step-zero.mjs <config-snippet.yaml> <arquivo da key>   → JSON no stdout; exit 0 se toda ferramenta do Perfil aparece, 1 se não.
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { relative } from 'node:path';

const PROTOCOL = '2025-06-18';

/** Como o cliente MCP da Factory: arquivo regular deste usuário, privado, um link, até 4096 bytes, uma linha sem espaço. */
async function readKey(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!file) throw new Error('TOKEN_FILE_UNREADABLE');
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid() || info.mode & 0o077 || info.nlink !== 1 || info.size > 4096) throw new Error('TOKEN_FILE_UNSAFE');
    const key = (await file.readFile('utf8')).trim();
    if (!key || /\s/.test(key)) throw new Error('TOKEN_FILE_INVALID');
    return key;
  } finally {
    await file.close();
  }
}

/** The JSON-RPC answer to `id`, from a JSON body or from the `data:` events of an SSE body. */
function answerOf(contentType, body, id) {
  const messages = /text\/event-stream/.test(contentType ?? '')
    ? body
        .split(/\r?\n\r?\n/)
        .map(event =>
          event
            .split(/\r?\n/)
            .filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart())
            .join('\n'),
        )
        .filter(Boolean)
        .map(data => JSON.parse(data))
    : [JSON.parse(body)];
  const answer = messages.flat().find(message => message.id === id);
  if (!answer) throw new Error('MCP_NO_ANSWER');
  if (answer.error) throw new Error(`MCP_ERROR_${answer.error.code}`);
  return answer.result;
}

export async function listServerTools(url, keyFile) {
  const key = await readKey(keyFile);
  let session = null;
  let version = null;
  let id = 0;
  const post = async (method, params, notification = false) => {
    const message = { jsonrpc: '2.0', method, ...(params ? { params } : {}), ...(notification ? {} : { id: ++id }) };
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${key}`,
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        ...(session ? { 'mcp-session-id': session } : {}),
        ...(version ? { 'mcp-protocol-version': version } : {}),
      },
      body: JSON.stringify(message),
    }).catch(() => {
      throw new Error('MCP_UNREACHABLE');
    });
    const body = await response.text();
    if (!response.ok) throw new Error(`MCP_HTTP_${response.status}`);
    session ??= response.headers.get('mcp-session-id');
    return notification ? null : answerOf(response.headers.get('content-type'), body, message.id);
  };
  const initialized = await post('initialize', {
    protocolVersion: PROTOCOL,
    capabilities: {},
    clientInfo: { name: 'software-factory-proof-621-step-zero', version: '1' },
  });
  version = initialized.protocolVersion;
  await post('notifications/initialized', null, true);
  const tools = [];
  let cursor;
  do {
    const page = await post('tools/list', cursor === undefined ? undefined : { cursor });
    tools.push(...page.tools.map(tool => tool.name));
    cursor = page.nextCursor;
  } while (cursor !== undefined && cursor !== null);
  if (session)
    await fetch(url, { method: 'DELETE', headers: { authorization: `Bearer ${key}`, 'mcp-session-id': session, 'mcp-protocol-version': version } }).catch(
      () => {},
    );
  return tools;
}

/** The server URL and the Profile's tools, read from the snippet of this proof (its fixed layout, not YAML in general). */
async function profileOf(snippetFile) {
  const text = await readFile(snippetFile, 'utf8');
  const url = text.match(/^\s*url:\s*(\S+)\s*$/m)?.[1];
  const lines = text.split('\n');
  const tools = [];
  for (const line of lines.slice(lines.findIndex(line => /^\s*tools:\s*$/.test(line)) + 1)) {
    const item = line.match(/^\s+-\s+(\S+)\s*$/);
    if (!item) break;
    tools.push(item[1]);
  }
  if (!url || !tools.length) throw new Error('SNIPPET_UNREADABLE');
  return { url, tools };
}

export async function stepZero(snippetFile, keyFile) {
  const { url, tools: profile } = await profileOf(snippetFile);
  const listed = await listServerTools(url, keyFile);
  const missing = profile.filter(name => !listed.includes(name));
  return { ok: missing.length === 0, url, listed: listed.length, profile, missing, jiraTools: listed.filter(name => /Jira/.test(name)).sort() };
}

if (process.argv[1] && relative(process.argv[1], new URL(import.meta.url).pathname) === '') {
  try {
    const report = await stepZero(process.argv[2], process.argv[3]);
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    // Only our own codes: an error never carries a body nor the key.
    process.stdout.write(`${JSON.stringify({ ok: false, code: /^[A-Z_0-9-]+$/.test(error.message) ? error.message : 'STEP_ZERO_FAILED' })}\n`);
    process.exitCode = 1;
  }
}

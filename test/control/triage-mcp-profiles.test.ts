import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { SourceTriage, TicketSource } from '../../src/control/types.js';
import type { McpRegistration } from '../../src/workers/index.js';
import { applyLabel, remoteIssue } from './doubles.js';
import { mcpSource } from './mcp-source-fixture.js';
import { call, firstPrompt, toolNames, toolResults, trackerWrites, triageWorld } from './triage-investigation-fixture.js';

// The Triager session gets the tools of the active MCP Profiles through a client in its own process. The
// Triager is the real worker under a scripted provider; the external source is a local MCP server.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const githubSource: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
function triageIssue(number: number) {
  const issue = remoteIssue(number, { labels: [], title: 'Total errado', body: 'Detalhes.' });
  applyLabel(issue, 'needs-triage');
  return issue;
}
const verdict = { outcome: 'needs-info', category: 'bug', text: 'Falta dizer em que versão o total ficou errado.' };
const sourceToken = 'mcp_' + 'TRIAGEsourceCANARY';
const registration = (url: string, overrides: Partial<McpRegistration> = {}): McpRegistration => ({
  servers: [{ id: 'fonte', url, tokenFile: 'credentials/fonte-token' }],
  profiles: [
    { id: 'investigar-erros', server: 'fonte', tools: ['buscar_erros', 'consultar_trace'] },
    { id: 'inativo', server: 'fonte', tools: 'all' },
  ],
  active: ['investigar-erros'],
  ...overrides,
});
const world = (t: Parameters<typeof triageWorld>[0], mcp: McpRegistration, script: Parameters<typeof triageWorld>[1]['script']) =>
  triageWorld(t, { github: { issues: [triageIssue(7)], pulls: {} }, sources: [githubSource], script, mcp, credentials: { 'fonte-token': `${sourceToken}\n` } });
const sessionTools = ['bash', 'concluir_triagem', 'mcp__fonte__buscar_erros', 'mcp__fonte__consultar_trace', 'read', 'request_clone'];

test('only the tools of the active MCP Profile exist in the session; a tool outside it is refused at the call, directly, by codemode and by tool_search, and the server never sees it; no MCP of the operator is inherited', async t => {
  const source = await mcpSource(t, { token: sourceToken });
  // The operator's own agent directory, with a personal MCP server: where an SDK session would look by default.
  const personal = await mcpSource(t, { tools: ['pessoal'] });
  const home = await mkdtemp(join(tmpdir(), 'factory-triage-home-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  await mkdir(join(home, '.pi', 'agent'), { recursive: true });
  await writeFile(join(home, '.pi', 'agent', 'mcp.json'), JSON.stringify({ mcpServers: { pessoal: { url: personal.url, exposure: 'direct' } } }));
  const before = { HOME: process.env.HOME, PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR };
  Object.assign(process.env, { HOME: home, PI_CODING_AGENT_DIR: join(home, '.pi', 'agent') });
  t.after(() => {
    for (const [name, value] of Object.entries(before))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
  const w = await world(t, registration(source.url), [
    () => call('mcp__fonte__buscar_erros', { consulta: 'cart' }),
    () => call('mcp__fonte__apagar_dados', { consulta: 'tudo' }),
    () => call('codemode', { code: 'return await tools.mcp__fonte__apagar_dados({ consulta: "tudo" });' }),
    () => call('tool_search', { query: 'apagar_dados' }),
    () => call('mcp__pessoal__pessoal', { consulta: 'x' }),
    () => call('concluir_triagem', verdict),
  ]);
  await w.start();
  const request = await w.investigated();
  assert.equal(request.state, 'publishing');
  // The catalogue the model sees: the profile's two tools, never the third tool of the server nor the operator's server.
  for (const body of w.bodies) assert.deepEqual(toolNames(body), sessionTools);
  assert.match(toolResults(w.bodies[1]!).at(-1)!, /3 erros para buscar_erros/);
  // Each call outside the profile is refused where it is made.
  for (const index of [2, 3, 4, 5]) assert.match(toolResults(w.bodies[index]!).at(-1)!, /not found/i, `call ${index}`);
  assert.deepEqual(source.calls, [{ name: 'buscar_erros', arguments: { consulta: 'cart' } }], 'the server registered the allowed call only');
  assert.deepEqual(personal.methods, [], 'the personal MCP server of the operator was never contacted');
  // The credential reached the server and nothing else: no prompt, no bootstrap, no transcript.
  assert.deepEqual([...source.authorizations], [`Bearer ${sourceToken}`]);
  assert.ok(!w.bodies.join('\n').includes(sourceToken), 'the token is in no model request');
  for (const [path, content] of Object.entries(await w.attemptFiles())) assert.ok(!content.includes(sourceToken), `${path} carries the token`);
  // Operator metadata of the attempt: the active profiles and how many times each tool ran.
  const attempt = request.attempts![0]!;
  assert.deepEqual(attempt.mcpProfiles, ['investigar-erros']);
  assert.match(firstPrompt(w.bodies[0]!), /- acme\/project: no MCP source\n/, "the Triager's own Profiles are not the Builder's reach");
  assert.deepEqual(attempt.end?.toolCalls, { concluir_triagem: 1, mcp__fonte__buscar_erros: 1 });
  assert.deepEqual(trackerWrites(w.github.calls.map(item => item.method)), []);
});

test('MCP: an answer of the source that carries its own token is withheld from the model', async t => {
  const source = await mcpSource(t, { token: sourceToken, echo: sourceToken });
  const w = await world(t, registration(source.url), [() => call('mcp__fonte__buscar_erros', { consulta: 'cart' }), () => call('concluir_triagem', verdict)]);
  await w.start();
  const request = await w.investigated();
  assert.equal(request.state, 'publishing');
  assert.match(toolResults(w.bodies[1]!).at(-1)!, /TOOL_OUTPUT_WITHHELD/);
  assert.ok(!w.bodies.join('\n').includes(sourceToken));
  assert.ok(!(await w.transcript(request)).includes(sourceToken));
});

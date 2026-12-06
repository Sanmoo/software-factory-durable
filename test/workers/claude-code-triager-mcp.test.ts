import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import type { McpRegistration } from '../../src/workers/index.js';
import { mcpSource } from '../control/mcp-source-fixture.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';
import { triagerAttempt, validVerdict } from './claude-code-triager.fixture.js';
import { claudeCodeProcesses } from './claude-code-worker.fixture.js';

// The active MCP Profiles of a Triager attempt on the Claude Code Harness, at the boundary of its agent process: the real agent, the pinned
// binary and the attempt's channel. The Anthropic API (scripted on loopback) and the MCP servers (local doubles) are the only doubles.
const call = (name: string, input: Record<string, unknown>): ScriptedTurn => ({ toolUse: { name: `mcp__factory__${name}`, input } });
const sourceToken = 'mcp_' + 'TRIAGERccSOURCEcanary';
const registration = (url: string): McpRegistration => ({
  servers: [{ id: 'fonte', url, tokenFile: 'credentials/fonte-token' }],
  profiles: [{ id: 'investigar-erros', server: 'fonte', tools: ['buscar_erros', 'consultar_trace'] }],
  active: ['investigar-erros'],
});
const lastResult = (body: { messages: unknown[] }) => JSON.stringify(body.messages.at(-1));

/** An attempt with the Profile of `source` active, its agent process started against the scripted API. */
async function started(
  t: TestContext,
  source: Awaited<ReturnType<typeof mcpSource>>,
  script: (attempt: Awaited<ReturnType<typeof triagerAttempt>>) => ScriptedTurn[],
) {
  const turns: ScriptedTurn[] = [];
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  const attempt = await triagerAttempt(t, { baseUrl: api.baseUrl, credential: { type: 'api-key', value: api.apiKey }, mcp: registration(source.url) });
  await writeFile(join(attempt.root, 'credentials', 'fonte-token'), `${sourceToken}\n`, { mode: 0o600 });
  turns.push(...script(attempt));
  const { agent } = attempt.activation;
  const child = spawn(agent.executable, [...agent.argv], { env: { ...agent.env }, stdio: 'ignore', detached: true });
  const exited = once(child, 'exit');
  t.after(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* the whole group already ended */
    }
  });
  return { api, attempt, exited };
}

test(
  'a Triager on Claude Code gets the selected tools of its active MCP Profiles from the client in its process; the binary never sees the server',
  { timeout: remainingMs() },
  async t => {
    const source = await mcpSource(t, { token: sourceToken });
    let binaries: string[] = [];
    const run = await started(t, source, attempt => [
      call('mcp__fonte__buscar_erros', { consulta: 'cart' }),
      call('mcp__fonte__apagar_dados', { consulta: 'tudo' }),
      call('bash', { command: `touch ${attempt.temporary}/started; sleep 1` }),
      call('concluir_triagem', validVerdict),
    ]);
    // What the binary runs with, read while it runs: its command line and environment.
    await untilHolds('the command to run', () => existsSync(join(run.attempt.temporary, 'started')));
    for (const pid of await claudeCodeProcesses(run.attempt.profileDirectory))
      binaries = [...binaries, await readFile(`/proc/${pid}/cmdline`, 'utf8'), await readFile(`/proc/${pid}/environ`, 'utf8')];
    const completion = await run.attempt.activation.completed;
    assert.deepEqual(await run.exited, [0, null]);
    assert.ok(completion.status === 'completed', JSON.stringify(completion));
    assert.deepEqual(
      [completion.concluded, completion.sessionTools, completion.toolCalls],
      [
        true,
        ['bash', 'concluir_triagem', 'mcp__fonte__buscar_erros', 'mcp__fonte__consultar_trace', 'read', 'request_clone'],
        { mcp__fonte__buscar_erros: 1, bash: 1, concluir_triagem: 1 },
      ],
    );

    // The inventory announced and checked before the first inference: the Triager's tools and the Profile's two, never the third.
    const bodies = run.api.messages();
    for (const body of bodies)
      assert.deepEqual(body.tools?.map(item => item.name).sort(), [
        'mcp__factory__bash',
        'mcp__factory__concluir_triagem',
        'mcp__factory__mcp__fonte__buscar_erros',
        'mcp__factory__mcp__fonte__consultar_trace',
        'mcp__factory__read',
        'mcp__factory__request_clone',
      ]);
    assert.match(lastResult(bodies[1]!), /3 erros para buscar_erros/, 'the result of the server came back to the session');
    assert.deepEqual(source.calls, [{ name: 'buscar_erros', arguments: { consulta: 'cart' } }], 'the server registered the selected call only');
    assert.deepEqual([...source.authorizations], [`Bearer ${sourceToken}`], 'the token reached the server, from the agent process');

    // Neither the server's address nor its token reaches the binary, the model or the transcript.
    assert.notDeepEqual(binaries, []);
    const transcript = await readFile(join(run.attempt.root, completion.transcript!), 'utf8');
    for (const secret of [source.url, sourceToken]) {
      assert.ok(!binaries.some(text => text.includes(secret)), `the binary got ${secret}`);
      assert.ok(!run.api.requests.some(request => request.body.includes(secret)), `a request carries ${secret}`);
      assert.ok(!transcript.includes(secret), `the transcript carries ${secret}`);
    }
  },
);

test('a result of an MCP tool that carries a registered secret is withheld from a Triager on Claude Code', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken, echo: sourceToken });
  const run = await started(t, source, () => [call('mcp__fonte__buscar_erros', { consulta: 'cart' }), call('concluir_triagem', validVerdict)]);
  const completion = await run.attempt.activation.completed;
  assert.ok(completion.status === 'completed' && completion.concluded, JSON.stringify(completion));
  assert.deepEqual(completion.toolCalls, { mcp__fonte__buscar_erros: 1, concluir_triagem: 1 });
  assert.equal(source.calls.length, 1);
  assert.match(lastResult(run.api.messages()[1]!), /TOOL_OUTPUT_WITHHELD/);
  assert.ok(!run.api.requests.some(request => request.body.includes(sourceToken)), 'no request carries the token');
  assert.ok(!(await readFile(join(run.attempt.root, completion.transcript!), 'utf8')).includes(sourceToken), 'the transcript carries no token');
});

test(
  'a Triager on Claude Code calls a tool of a source that did not answer at the start with the arguments the model gave',
  { timeout: remainingMs() },
  async t => {
    const source = await mcpSource(t, { token: sourceToken });
    source.mode('unavailable');
    const run = await started(t, source, attempt => [
      // The source answers again while this command waits for it.
      call('bash', { command: `touch ${attempt.temporary}/started; while [ ! -e ${attempt.temporary}/go ]; do sleep 0.05; done` }),
      call('mcp__fonte__buscar_erros', { consulta: 'cart' }),
      call('concluir_triagem', validVerdict),
    ]);
    await untilHolds('the command to run', () => existsSync(join(run.attempt.temporary, 'started')));
    source.mode('ok');
    await writeFile(join(run.attempt.temporary, 'go'), '');
    const completion = await run.attempt.activation.completed;
    assert.ok(completion.status === 'completed' && completion.concluded, JSON.stringify(completion));
    assert.deepEqual(source.calls.at(-1), { name: 'buscar_erros', arguments: { consulta: 'cart' } });
    assert.match(lastResult(run.api.messages()[2]!), /3 erros para buscar_erros/);
  },
);

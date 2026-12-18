import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { McpRegistration } from '../../src/workers/index.js';
import { mcpSource } from '../control/mcp-source-fixture.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { modelId } from './claude-code-guest.fixture.js';
import { triageInProcess } from './claude-code-harness.fixture.js';
import { cartSource, validVerdict, type triagerAttempt } from './claude-code-triager.fixture.js';

// A Triager's attempt on the Claude Code Harness, by import, with the Harness doubled: its tools in the attempt's shell, the Host's clone and
// Verdict, and the completion it reports. What only the binary or the agent process does is proved in claude-code-triager-process.test.ts.
const use = (name: string, input: Record<string, unknown>) => ({ name: `mcp__factory__${name}`, input });
const call = (name: string, input: Record<string, unknown>) => ({ toolUse: use(name, input) });
const resultText = (result: { content: unknown[] }) => JSON.stringify(result.content);

test(
  'a Triager on Claude Code investigates in the attempt shell with the Pi tools and its accepted Verdict completes the attempt',
  { timeout: remainingMs() },
  async t => {
    const run = await triageInProcess(t, attempt => [
      call('request_clone', { repository: 'acme/other' }),
      call('request_clone', { repository: 'acme/project' }),
      call('bash', { command: 'cat ../clones/acme__project/cart.js; pwd' }),
      call('read', { path: join(attempt.clone, 'cart.js') }),
      call('concluir_triagem', { ...validVerdict, outcome: 'maybe' }),
      call('concluir_triagem', validVerdict),
    ]);
    const { completion, harness } = run;
    assert.ok(completion.status === 'completed', JSON.stringify(completion));
    assert.deepEqual(
      { ...completion, transcript: null },
      {
        status: 'completed',
        concluded: true,
        transcript: null,
        sessionTools: ['bash', 'concluir_triagem', 'read', 'request_clone'],
        toolCalls: { request_clone: 2, bash: 1, read: 1, concluir_triagem: 2 },
        closedBy: null,
      },
    );
    assert.ok(completion.transcript && existsSync(join(run.root, completion.transcript)));
    assert.ok(join(run.root, completion.transcript).startsWith(join(run.profileDirectory, 'sessions') + '/'), 'the transcript is the attempt own copy');

    const [options] = harness.options;
    assert.deepEqual(
      [options!.tools, [...options!.allowedTools!].sort(), Object.keys(options!.mcpServers!), options!.model, options!.systemPrompt],
      [
        [],
        ['mcp__factory__bash', 'mcp__factory__concluir_triagem', 'mcp__factory__read', 'mcp__factory__request_clone'],
        ['factory'],
        modelId,
        'You are the Factory Triager of this test.',
      ],
    );
    assert.equal(options!.resume, undefined, 'always a new session');
    const [otherClone, clone, bash, read, refused, accepted] = harness.calls.map(item => item.result);
    assert.deepEqual(
      [otherClone!.isError, resultText(otherClone!)],
      [true, JSON.stringify([{ type: 'text', text: 'CLONE_NOT_A_CANDIDATE: acme/other is not a candidate of this Triage.' }])],
    );
    assert.match(resultText(clone!), /Cloned acme\/project at commit [0-9a-f]{40}/);
    assert.ok(resultText(bash!).includes(JSON.stringify(cartSource).slice(1, -1)), 'the command ran in the attempt shell');
    assert.ok(resultText(bash!).includes(run.temporary), 'in its temporary directory');
    assert.match(resultText(read!), /1\\texport const total/);
    assert.deepEqual([refused!.isError, /VERDICT_OUTCOME_INVALID/.test(resultText(refused!))], [true, true], 'the errors go back to the session');
    assert.match(resultText(accepted!), /Verdict recorded/);
    assert.deepEqual(run.cloneRequests, ['acme/other', 'acme/project']);
    assert.deepEqual(run.verdicts, [{ ...validVerdict, outcome: 'maybe' }, validVerdict]);
  },
);

test('after the accepted Verdict of a Triager on Claude Code no other call of its response runs', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ toolUses: [use('concluir_triagem', validVerdict), use('bash', { command: 'touch after-verdict' })] }]);
  assert.deepEqual(
    [run.completion.status, 'toolCalls' in run.completion && run.completion.toolCalls, resultText(run.harness.calls[1]!.result)],
    ['completed', { concluir_triagem: 1 }, JSON.stringify([{ type: 'text', text: 'TRIAGE_CONCLUDED' }])],
  );
  assert.equal(existsSync(join(run.temporary, 'after-verdict')), false);
});

test('a response of another model than the profile one ends a Triager attempt on Claude Code without a Verdict', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ ...call('concluir_triagem', validVerdict), model: 'claude-other' }]);
  assert.deepEqual(run.completion, { status: 'failure', code: 'WORKER_MODEL_MISMATCH' });
  assert.deepEqual(run.verdicts, []);
});

test('a Triager prompt carrying the credential of its Claude Code entry is refused before any session opens', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ text: 'never asked' }], { ticket: 'acme/project#7\nTitle: token sk-ant-api03-' + 'harness-double' });
  assert.deepEqual([run.completion, run.harness.options.length], [{ status: 'failure', code: 'WORKER_BOOTSTRAP_INVALID' }, 0]);
});

test('a Triager prompt over the triager-v1 prompt bytes is refused on Claude Code before any session opens', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ text: 'never asked' }], { ticket: 'x'.repeat(1024 * 1024 + 1) });
  assert.deepEqual([run.completion, run.harness.options.length], [{ status: 'failure', code: 'WORKER_QUALIFICATION_CLOSED' }, 0]);
});

test('an inventory other than the Triager set ends its attempt on Claude Code before any request to the model', { timeout: remainingMs() }, async t => {
  const announce = ['mcp__factory__bash', 'mcp__factory__read', 'mcp__factory__request_clone', 'mcp__factory__concluir_triagem', 'Bash'];
  const run = await triageInProcess(t, [{ announce }, call('concluir_triagem', validVerdict)]);
  assert.deepEqual([run.completion, run.harness.requests, run.verdicts], [{ status: 'failure', code: 'WORKER_TOOLS_DRIFT' }, 0, []]);
});

test('a binary that ends without announcing a session fails the Triager attempt as a failed session', { timeout: remainingMs() }, async t => {
  const run = await triageInProcess(t, [{ announce: null }, call('concluir_triagem', validVerdict)]);
  assert.deepEqual([run.completion, run.harness.requests, run.verdicts], [{ status: 'failure', code: 'TRIAGER_SESSION_FAILED' }, 0, []]);
});

// The active MCP Profiles of a Triager attempt: the MCP client runs in the agent's own process, here the test's. That the binary never
// sees the server is proved at the agent process boundary in claude-code-triager-mcp.test.ts.
const sourceToken = 'mcp_' + 'TRIAGERccSOURCEcanary';
const registration = (url: string): McpRegistration => ({
  servers: [{ id: 'fonte', url, tokenFile: 'credentials/fonte-token' }],
  profiles: [{ id: 'investigar-erros', server: 'fonte', tools: ['buscar_erros', 'consultar_trace'] }],
  active: ['investigar-erros'],
});
type Attempt = Awaited<ReturnType<typeof triagerAttempt>>;
/** The turns of an attempt whose root, known only once the attempt exists, holds the token file the registration names. */
const withToken =
  <Turns>(turns: (attempt: Attempt) => Turns) =>
  (attempt: Attempt) => {
    writeFileSync(join(attempt.root, 'credentials', 'fonte-token'), `${sourceToken}\n`, { mode: 0o600 });
    return turns(attempt);
  };

test('a result of an MCP tool that carries a registered secret is withheld from a Triager on Claude Code', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken, echo: sourceToken });
  const run = await triageInProcess(
    t,
    withToken(() => [call('mcp__fonte__buscar_erros', { consulta: 'cart' }), call('concluir_triagem', validVerdict)]),
    { mcp: registration(source.url) },
  );
  const { completion } = run;
  assert.ok(completion.status === 'completed' && completion.concluded, JSON.stringify(completion));
  assert.deepEqual(completion.toolCalls, { mcp__fonte__buscar_erros: 1, concluir_triagem: 1 });
  assert.equal(source.calls.length, 1);
  assert.match(resultText(run.harness.calls[0]!.result), /TOOL_OUTPUT_WITHHELD/);
  assert.ok(!JSON.stringify(run.harness.calls).includes(sourceToken), 'no tool result carries the token back to the session');
});

test(
  'a Triager on Claude Code calls a tool of a source that did not answer at the start with the arguments the model gave',
  { timeout: remainingMs() },
  async t => {
    const source = await mcpSource(t, { token: sourceToken });
    source.mode('unavailable');
    let temporary: string | undefined;
    const running = triageInProcess(
      t,
      withToken(attempt => {
        temporary = attempt.temporary;
        return [
          // The source answers again while this command waits for it.
          call('bash', { command: `touch ${attempt.temporary}/started; while [ ! -e ${attempt.temporary}/go ]; do sleep 0.05; done` }),
          call('mcp__fonte__buscar_erros', { consulta: 'cart' }),
          call('concluir_triagem', validVerdict),
        ];
      }),
      { mcp: registration(source.url) },
    );
    await untilHolds('the command to run', () => temporary !== undefined && existsSync(join(temporary, 'started')));
    source.mode('ok');
    await writeFile(join(temporary!, 'go'), '');
    const { completion, harness } = await running;
    assert.ok(completion.status === 'completed' && completion.concluded, JSON.stringify(completion));
    assert.deepEqual(source.calls.at(-1), { name: 'buscar_erros', arguments: { consulta: 'cart' } });
    assert.match(resultText(harness.calls[1]!.result), /3 erros para buscar_erros/);
  },
);

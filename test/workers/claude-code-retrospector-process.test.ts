import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { ended, remainingMs } from '../runner/budget.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';
import { modelId } from './claude-code-guest.fixture.js';
import { retrospectorAttempt, validResult, type RetrospectorAttemptOptions } from './claude-code-retrospector.fixture.js';
import { claudeCodeProcesses } from './claude-code-worker.fixture.js';

// The process boundary of a Retrospector attempt on the Claude Code Harness: the real agent process (its `runRetrospectorAgent`, without
// the pi SDK), the pinned binary as its subprocess and the attempt's real channel to its Host. Only the Anthropic API (scripted on
// loopback) and the attempt's shell (unconfined) are doubles. The Retrospector's policies are proved on the doubled Harness in
// claude-code-retrospector-session.test.ts.
const call = (name: string, input: Record<string, unknown>): ScriptedTurn => ({ toolUse: { name: `mcp__factory__${name}`, input } });

/** An attempt whose agent process runs against the scripted API; `script` gets the attempt and returns its turns. */
async function started(
  t: TestContext,
  script: (attempt: Awaited<ReturnType<typeof retrospectorAttempt>>) => ScriptedTurn[],
  options: Partial<RetrospectorAttemptOptions> = {},
) {
  const turns: ScriptedTurn[] = [];
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  const attempt = await retrospectorAttempt(t, { baseUrl: api.baseUrl, credential: { type: 'api-key', value: api.apiKey }, ...options });
  turns.push(...script(attempt));
  const { agent } = attempt;
  const child = spawn(agent.executable, [...agent.argv], { env: { ...agent.env }, stdio: 'ignore', detached: true });
  const exited = ended(child, () => 'the Retrospector agent process');
  t.after(() => {
    try {
      process.kill(-child.pid!, 'SIGKILL');
    } catch {
      /* the whole group already ended */
    }
  });
  return { api, attempt, child, exited };
}

test(
  'a Retrospector on Claude Code reads the clone in the attempt shell with the derived inventory only, its accepted result ends it and no secret leaves',
  { timeout: remainingMs() },
  async t => {
    // The process that starts the attempt holds a tracker and an MCP token, as a Host does: none may reach the model or the transcript.
    const held = { GH_TOKEN: 'ghs_' + 'RETROtrackerCANARY', FACTORY_MCP_TOKEN: 'mcp-' + 'RETROsourceCANARY' };
    Object.assign(process.env, held);
    t.after(() => Object.keys(held).forEach(name => delete process.env[name]));
    const run = await started(t, attempt => [
      call('bash', { command: `cat ${attempt.clone}/cart.js; pwd` }),
      call('read', { path: join(attempt.clone, 'cart.js') }),
      call('concluir_retro', validResult),
      { text: 'A request after the result.' },
    ]);
    const completion = await run.attempt.activation.completed;
    assert.deepEqual(await run.exited, { code: 0, signal: null });
    assert.ok(completion.status === 'completed', JSON.stringify(completion));
    assert.deepEqual(
      { ...completion, transcript: null },
      {
        status: 'completed',
        concluded: true,
        transcript: null,
        sessionTools: ['bash', 'concluir_retro', 'read'],
        toolCalls: { bash: 1, read: 1, concluir_retro: 1 },
        closedBy: null,
      },
    );
    assert.deepEqual(run.attempt.conclusions, [{ result: validResult, withheldSecrets: [] }]);

    const bodies = run.api.messages();
    assert.equal(bodies.length, 3, 'the accepted result ended the session: no request after it');
    for (const body of bodies) {
      assert.deepEqual(body.tools?.map(item => item.name).sort(), ['mcp__factory__bash', 'mcp__factory__concluir_retro', 'mcp__factory__read']);
      assert.equal(body.model, modelId);
    }
    assert.match(JSON.stringify(bodies[0]!.system), /You are the Factory Retrospector of this test\./);
    assert.match(JSON.stringify(bodies[0]!.messages[0]), /acme\/project#7/);
    assert.match(JSON.stringify(bodies[2]!.messages.at(-1)), /items\.reduce/, 'the command ran in the attempt shell');

    const transcript = join(run.attempt.root, completion.transcript!);
    assert.ok(transcript.startsWith(join(run.attempt.profileDirectory, 'sessions') + '/'));
    const content = await readFile(transcript, 'utf8');
    assert.match(content, /concluir_retro/);
    for (const secret of [run.api.apiKey, ...Object.values(held)]) {
      assert.ok(!content.includes(secret), 'the transcript carries no secret');
      assert.ok(!run.api.requests.some(request => request.body.includes(secret)), 'no request body carries a secret');
    }
    assert.deepEqual(await claudeCodeProcesses(run.attempt.profileDirectory), [], 'the binary ended with the attempt');
  },
);

test('a result refused by the Host goes back as a resend request on Claude Code, and the corrected result records', { timeout: remainingMs() }, async t => {
  const invalid = { works: [], candidates: [] };
  const run = await started(t, () => [call('concluir_retro', invalid), call('concluir_retro', validResult)]);
  const completion = await run.attempt.activation.completed;
  assert.deepEqual(await run.exited, { code: 0, signal: null });
  assert.deepEqual(
    [completion.status, 'concluded' in completion && completion.concluded, 'toolCalls' in completion && completion.toolCalls],
    ['completed', true, { concluir_retro: 2 }],
  );
  assert.deepEqual(run.attempt.conclusions, [
    { result: invalid, withheldSecrets: [] },
    { result: validResult, withheldSecrets: [] },
  ]);
  const bodies = run.api.messages();
  assert.equal(bodies.length, 2, 'the resend request was one more model request of the same session');
  assert.match(JSON.stringify(bodies[1]!.messages), /Your result was not accepted by the Factory/);
  assert.match(JSON.stringify(bodies[1]!.messages), /RETRO_RESULT_WORKS_INVALID/);
  assert.deepEqual(await claudeCodeProcesses(run.attempt.profileDirectory), [], 'the binary ended with the attempt');
});

test(
  'a terminal refusal of the result ends a Retrospector session on Claude Code with no further request to the model',
  { timeout: remainingMs() },
  async t => {
    const run = await started(t, () => [call('concluir_retro', validResult), { text: 'A request after the refused result.' }], {
      conclude: async () => ({
        status: 'refused',
        errors: [{ code: 'RETRO_RESULT_WORKS_INVALID', message: 'The result must list the works.' }],
        terminal: true,
      }),
    });
    const completion = await run.attempt.activation.completed;
    assert.deepEqual(await run.exited, { code: 0, signal: null });
    assert.deepEqual(
      [completion.status, 'concluded' in completion && completion.concluded, 'toolCalls' in completion && completion.toolCalls],
      ['completed', true, { concluir_retro: 1 }],
    );
    assert.deepEqual(run.attempt.conclusions, [{ result: validResult, withheldSecrets: [] }]);
    assert.equal(run.api.messages().length, 1, 'the terminal refusal is terminal: the session asked the model nothing more');
    assert.deepEqual(await claudeCodeProcesses(run.attempt.profileDirectory), [], 'the binary ended with the attempt');
  },
);

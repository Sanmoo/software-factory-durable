import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRetrospectorDetails } from '../../src/workers/index.js';
import { remainingMs } from '../runner/budget.js';
import { modelId } from './claude-code-guest.fixture.js';
import { retrospectorInProcess } from './claude-code-harness.fixture.js';
import { cartSource, validResult } from './claude-code-retrospector.fixture.js';

// A Retrospector's attempt on the Claude Code Harness, by import, with the Harness doubled: its tools in the attempt's shell, the Host's
// result validation, and the completion it reports. What only the binary or the agent process does is proved in
// claude-code-retrospector-process.test.ts.
const use = (name: string, input: Record<string, unknown>) => ({ name: `mcp__factory__${name}`, input });
const call = (name: string, input: Record<string, unknown>) => ({ toolUse: use(name, input) });
const resultText = (result: { content: unknown[] }) => JSON.stringify(result.content);

test(
  'a Retrospector on Claude Code investigates in the attempt shell with the Pi tools and its accepted result completes the attempt',
  { timeout: remainingMs() },
  async t => {
    const run = await retrospectorInProcess(t, attempt => [
      call('bash', { command: `cat ${attempt.clone}/cart.js; pwd` }),
      call('read', { path: join(attempt.clone, 'cart.js') }),
      call('concluir_retro', validResult),
    ]);
    const { completion, harness } = run;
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
    assert.ok(completion.transcript && existsSync(join(run.root, completion.transcript)));
    assert.ok(join(run.root, completion.transcript).startsWith(join(run.profileDirectory, 'sessions') + '/'), 'the transcript is the attempt own copy');

    const [options] = harness.options;
    assert.deepEqual(
      [
        options!.tools,
        [...options!.allowedTools!].sort(),
        Object.keys(options!.mcpServers!),
        options!.model,
        options!.systemPrompt,
        options!.settingSources,
        options!.strictMcpConfig,
      ],
      [
        [],
        ['mcp__factory__bash', 'mcp__factory__concluir_retro', 'mcp__factory__read'],
        ['factory'],
        modelId,
        'You are the Factory Retrospector of this test.',
        [],
        true,
      ],
    );
    // The session has its own private Claude Code configuration and inherits nothing from the agent's home.
    assert.equal(options!.env!.HOME, join(run.profileDirectory, 'claude-code-config'));
    assert.equal(options!.env!.CLAUDE_CONFIG_DIR, join(run.profileDirectory, 'claude-code-config'));
    assert.equal(options!.resume, undefined, 'always a new session');
    const [bash, read, accepted] = harness.calls.map(item => item.result);
    assert.ok(resultText(bash!).includes(JSON.stringify(cartSource).slice(1, -1)), 'the command ran in the attempt shell');
    assert.ok(resultText(bash!).includes(run.temporary), 'in its temporary directory');
    assert.match(resultText(read!), /1\\texport const total/);
    assert.match(resultText(accepted!), /Recorded the result of this Retro\./);
    assert.deepEqual(run.conclusions, [validResult]);
  },
);

test('after the accepted result of a Retrospector on Claude Code no other call of its response runs', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [{ toolUses: [use('concluir_retro', validResult), use('bash', { command: 'touch after-retro' })] }]);
  assert.deepEqual(
    [run.completion.status, 'toolCalls' in run.completion && run.completion.toolCalls, resultText(run.harness.calls[1]!.result)],
    ['completed', { concluir_retro: 1 }, JSON.stringify([{ type: 'text', text: 'RETRO_CONCLUDED' }])],
  );
  assert.equal(existsSync(join(run.temporary, 'after-retro')), false);
});

test('a result refused by the Host ends a Retrospector attempt on Claude Code without a recorded result', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [call('concluir_retro', { works: [], candidates: [] })]);
  assert.deepEqual([run.completion.status, 'concluded' in run.completion && run.completion.concluded], ['completed', true]);
  assert.deepEqual(run.conclusions, [{ works: [], candidates: [] }]);
  assert.deepEqual([Boolean(run.harness.calls[0]!.result.isError), /RETRO_RESULT_INVALID/.test(resultText(run.harness.calls[0]!.result))], [false, true]);
});

test('a response of another model than the profile one ends a Retrospector attempt on Claude Code without a result', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [{ ...call('concluir_retro', validResult), model: 'claude-other' }]);
  assert.deepEqual(run.completion, { status: 'failure', code: 'WORKER_MODEL_MISMATCH' });
  assert.deepEqual(run.conclusions, []);
});

test('a Retrospector prompt carrying the credential of its Claude Code entry is refused before any session opens', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [{ text: 'never asked' }], { index: 'acme/project#7\nTitle: token sk-ant-api03-' + 'harness-double' });
  assert.deepEqual([run.completion, run.harness.options.length], [{ status: 'failure', code: 'WORKER_BOOTSTRAP_INVALID' }, 0]);
});

test('a Retrospector prompt over the retro-v1 prompt bytes is refused on Claude Code before any session opens', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [{ text: 'never asked' }], { index: 'x'.repeat(1024 * 1024 + 1) });
  assert.deepEqual([run.completion, run.harness.options.length], [{ status: 'failure', code: 'WORKER_QUALIFICATION_CLOSED' }, 0]);
});

test('an inventory other than the Retrospector set ends its attempt on Claude Code before any request to the model', { timeout: remainingMs() }, async t => {
  const announce = ['mcp__factory__bash', 'mcp__factory__read', 'mcp__factory__concluir_retro', 'Bash'];
  const run = await retrospectorInProcess(t, [{ announce }, call('concluir_retro', validResult)]);
  assert.deepEqual([run.completion, run.harness.requests, run.conclusions], [{ status: 'failure', code: 'WORKER_TOOLS_DRIFT' }, 0, []]);
});

test('a binary that ends without announcing a session fails the Retrospector attempt as a failed session', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [{ announce: null }, call('concluir_retro', validResult)]);
  assert.deepEqual([run.completion, run.harness.requests, run.conclusions], [{ status: 'failure', code: 'RETROSPECTOR_SESSION_FAILED' }, 0, []]);
});

test('the usage of a Retrospector attempt on Claude Code is read from the record the attempt kept', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [call('bash', { command: 'true' }), call('concluir_retro', validResult)]);
  assert.equal(run.completion.status, 'completed');
  const details = createRetrospectorDetails(run.root);
  const attempt = run.directory.split('/').at(-1)!;
  const usage = await details.usage(attempt);
  assert.ok(usage.state === 'read', JSON.stringify(usage));
  const tokens = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 };
  assert.deepEqual(
    { ...usage, sessionId: null },
    {
      state: 'read',
      sessionId: null,
      entries: [
        { id: 'msg_1', provider: 'anthropic', model: modelId, outcome: 'ok', tokens, cost: 0 },
        { id: 'msg_2', provider: 'anthropic', model: modelId, outcome: 'ok', tokens, cost: 0.001 },
      ],
      malformed: 0,
      integrity: 'unverified',
    },
  );
});

test('a model request past the retro-v1 count closes a Retrospector attempt on Claude Code by its requests', { timeout: remainingMs() }, async t => {
  const run = await retrospectorInProcess(t, [...Array.from({ length: 49 }, () => call('bash', { command: 'true' })), call('concluir_retro', validResult)]);
  assert.deepEqual(
    [run.completion.status, 'closedBy' in run.completion && run.completion.closedBy, 'toolCalls' in run.completion && run.completion.toolCalls],
    ['interrupted', 'requests', { bash: 48 }],
  );
  assert.equal(run.harness.requests, 49, 'counted once its response is observed');
  assert.deepEqual(run.conclusions, []);
});

import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { createSandbox, type ToolContext } from '../../src/sandbox/index.js';
import { executeSession } from '../../src/workers/claude-code-session.js';
import * as harness from '../../src/workers/harness/index.js';
import type { McpSources } from '../../src/workers/mcp-selection.js';
import { startWorker, type Invocation } from '../../src/workers/worker-start.js';
import { mcpSource } from '../control/mcp-source-fixture.js';
import { remainingMs } from '../runner/budget.js';
import { fileGuest, nativeOwner } from '../sandbox/native-owner.fixture.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';
import { baseCommit, context, modelId } from './claude-code-guest.fixture.js';

// A Builder session on the Claude Code Harness by import, with the tools of its repository's active MCP Profiles: the pinned binary against
// the loopback double of the Anthropic API, the real owner transport and Records over a guest of files, and a local MCP server as the
// external source. The client of the source runs in this process, as in the worker.
const sourceToken = 'mcp_' + 'BUILDERccSOURCEcanary';
const call = (name: string, input: Record<string, unknown> = { consulta: 'cart' }) => ({ name: `mcp__factory__${name}`, input });
const turn = (name: string, input?: Record<string, unknown>): ScriptedTurn => ({ toolUse: call(name, input) });
const lastResult = (body: { messages: unknown[] }) => JSON.stringify(body.messages.at(-1));
const copyPath = /\/artifacts\/factory-mcp-[0-9a-f-]{36}\.txt/;

type Policies = Partial<Pick<Invocation, 'builderBudget' | 'handoff' | 'review'>> & {
  role?: ToolContext['role'];
  /** The boot swap becomes due when the owner writes the copy of an MCP result in the guest, while that call runs. */
  swapOnCopy?: true;
};

/** A Builder (or, with `role`, a Reviewer) session with the Profile of `url` active, run to its result against the scripted API. */
async function session(t: TestContext, url: string, turns: ScriptedTurn[], policies: Policies = {}) {
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  const disk = fileGuest();
  const swap = new AbortController();
  const vm: typeof disk.vm = {
    exec(argv, options) {
      if (policies.swapOnCopy && argv.includes('stream')) swap.abort();
      return disk.vm.exec(argv, options);
    },
  };
  const bound: ToolContext = { ...context, role: policies.role ?? 'builder' };
  const builder = bound.role === 'builder';
  const f = await nativeOwner(bound, vm, { profileOrigin: 'factory-lambda-ssh-channel-v1' });
  t.after(() => f.close());
  const tokenFile = join(f.root, 'fonte-token');
  await writeFile(tokenFile, `${sourceToken}\n`, { mode: 0o600 });
  const directory = join(f.root, 'profile');
  await mkdir(join(directory, 'sessions'), { recursive: true, mode: 0o700 });
  const credentialFile = join(f.root, 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: api.apiKey, createdAt: new Date().toISOString() }), { mode: 0o600 });
  const profile = {
    harness: 'claude-code' as const,
    directory,
    systemPrompt: 'You are the Factory Builder of this test.',
    providerId: 'anthropic' as const,
    modelId,
    credentialFile,
    baseUrl: api.baseUrl,
  };
  const mcp: McpSources = { requestTimeoutMs: 5000, startupTimeoutMs: 5000, sources: [{ server: 'fonte', url, tokenFile, tools: ['buscar_erros'] }] };
  const { role: _role, swapOnCopy: _swap, ...rest } = policies;
  const invocation: Invocation = {
    context: bound,
    prompt: builder ? 'Implement the Ticket.' : 'Review round 1.',
    signal: new AbortController().signal,
    modelBudget: builder ? 'builder-v1' : 'reviewer-v1',
    mcp,
    ...rest,
  };
  const receipt = await startWorker(profile, f.records, invocation, harness);
  const oauth = { acknowledgeSecrets: async () => {}, registerSecret: (value: string) => f.records.registerSecret(value), publicInputIsSafe: () => true };
  const sandbox = createSandbox({ adapter: 'lambda', root: f.root, toolEndpoint: f.owner.endpoint });
  const options = {
    profile,
    records: f.records,
    sandbox,
    oauth,
    bootSwap: swap.signal,
    // No test hands off: a round that never comes ends at once.
    onHandoff: async () => ({ kind: 'review-results', round: 1, end: true }) as never,
  };
  const result = executeSession(options, invocation, receipt) as Promise<Record<string, unknown>>;
  return { api, disk, f, result };
}

test(
  'a Builder on Claude Code with an active MCP Profile starts, is offered the selected tools of its source and gets their results back',
  { timeout: remainingMs() },
  async t => {
    const source = await mcpSource(t, { token: sourceToken });
    const run = await session(t, source.url, [turn('mcp__fonte__buscar_erros'), turn('mcp__fonte__apagar_dados', { consulta: 'tudo' }), { text: 'done' }]);
    const result = await run.result;
    assert.equal(result.status, 'completed', JSON.stringify(result));
    // The inventory checked before the first inference: the Builder's own tools and the Profile's selected one, never another of the source.
    const bodies = run.api.messages();
    for (const body of bodies)
      assert.deepEqual(body.tools?.map(item => item.name).sort(), [
        'mcp__factory__bash',
        'mcp__factory__mcp__fonte__buscar_erros',
        'mcp__factory__ticket_note',
        'mcp__factory__write',
      ]);
    assert.match(lastResult(bodies[1]!), /3 erros para buscar_erros/, 'the result of the source came back to the model');
    assert.deepEqual(source.calls, [{ name: 'buscar_erros', arguments: { consulta: 'cart' } }], 'the server registered the selected call only');
    assert.deepEqual([...source.authorizations], [`Bearer ${sourceToken}`], 'the token reached the server, from this process');
    // The profile a continuation is matched against stays the Builder's own tools; the calls per server are counted for the Execution.
    assert.deepEqual([result.sessionTools, result.mcpCalls], [['bash', 'ticket_note', 'write'], { fonte: 1 }]);
  },
);

test(
  'the whole result of an MCP call of a Builder on Claude Code is copied in the guest, and the token reaches no request, Record or transcript',
  { timeout: remainingMs() },
  async t => {
    const source = await mcpSource(t, { token: sourceToken });
    const run = await session(t, source.url, [turn('mcp__fonte__buscar_erros'), { text: 'done' }]);
    const result = await run.result;
    assert.equal(result.status, 'completed', JSON.stringify(result));
    const delivered = lastResult(run.api.messages()[1]!);
    const path = copyPath.exec(delivered)?.[0];
    assert.ok(path, delivered);
    assert.match(run.disk.files.get(path)!.toString(), /^3 erros para buscar_erros/, 'the file holds the result');
    assert.equal(typeof result.sessionFile, 'string', 'the session the binary wrote is preserved');
    assert.ok(!run.api.requests.some(request => request.body.includes(sourceToken)), 'no request carries the token');
    // The Records, the preserved session (the transcript) and everything the binary wrote under the profile.
    for (const entry of await readdir(run.f.root, { recursive: true, withFileTypes: true }))
      if (entry.isFile() && entry.name !== 'fonte-token')
        assert.ok(!(await readFile(join(entry.parentPath, entry.name))).includes(sourceToken), `${entry.name} carries the token`);
  },
);

test('an answer of the source that carries its own token is withheld from a Builder on Claude Code, without a copy', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken, echo: sourceToken });
  const run = await session(t, source.url, [turn('mcp__fonte__buscar_erros'), { text: 'done' }]);
  const result = await run.result;
  assert.equal(result.status, 'completed', JSON.stringify(result));
  assert.equal(source.calls.length, 1);
  assert.match(lastResult(run.api.messages()[1]!), /TOOL_OUTPUT_WITHHELD/);
  assert.ok(!run.api.requests.some(request => request.body.includes(sourceToken)), 'no request carries the token');
  assert.equal(run.disk.files.size, 0, 'a withheld answer gets no copy');
});

test('a Builder on Claude Code in review rounds that stops for a boot swap reports the MCP calls of its activation', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken });
  const run = await session(t, source.url, [{ toolUses: [call('mcp__fonte__buscar_erros'), call('bash', { command: 'echo late' })] }], {
    handoff: { baseCommit, branch: 'factory/1-x', rounds: { first: 1, max: 3 } },
    swapOnCopy: true,
  });
  const result = await run.result;
  assert.equal(result.status, 'boot-swap', JSON.stringify(result));
  assert.deepEqual(result.mcpCalls, { fonte: 1 });
  assert.equal(run.api.messages().length, 1, 'no request after the swap');
});

test('an MCP call of a Builder on Claude Code counts in the tool calls of its budget', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken });
  const run = await session(t, source.url, [turn('mcp__fonte__buscar_erros'), turn('mcp__fonte__buscar_erros'), { text: 'never' }], {
    builderBudget: { requests: 10, tools: 1, deadlineMs: 60_000 },
  });
  const result = await run.result;
  assert.deepEqual([result.status, result.budgetExhausted], ['interrupted', 'tools'], JSON.stringify(result));
  assert.equal(source.calls.length, 1, 'the call over the budget never reached the server');
  assert.deepEqual(result.mcpCalls, { fonte: 1 });
});

test('a Reviewer on Claude Code with MCP sources is refused before any request, and its source is never contacted', { timeout: remainingMs() }, async t => {
  const source = await mcpSource(t, { token: sourceToken });
  const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] };
  const run = await session(t, source.url, [{ text: 'never' }], { role: 'spec', review: review as never });
  await assert.rejects(run.result, /WORKER_POLICY_ROLE_DENIED/);
  assert.deepEqual([run.api.requests.length, source.methods], [0, []]);
});

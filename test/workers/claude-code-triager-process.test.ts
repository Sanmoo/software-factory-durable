import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { anthropicApi, type ScriptedTurn } from './anthropic-api.fixture.js';
import { modelId } from './claude-code-guest.fixture.js';
import { triagerAttempt, validVerdict } from './claude-code-triager.fixture.js';
import { claudeCodeProcesses } from './claude-code-worker.fixture.js';

// The process boundary of a Triager attempt on the Claude Code Harness: the real agent process (its `runTriagerAgent`, without the pi SDK),
// the pinned binary as its subprocess and the attempt's real channel to its Host. Only the Anthropic API (scripted on loopback) and the
// attempt's shell (unconfined) are doubles. The Triager's policies are proved on the doubled Harness in claude-code-triager-session.test.ts.
const call = (name: string, input: Record<string, unknown>): ScriptedTurn => ({ toolUse: { name: `mcp__factory__${name}`, input } });

/** An attempt whose agent process runs against the scripted API; `script` gets the attempt and returns its turns. */
async function started(t: TestContext, script: (attempt: Awaited<ReturnType<typeof triagerAttempt>>) => ScriptedTurn[]) {
  const turns: ScriptedTurn[] = [];
  const api = await anthropicApi(turns);
  t.after(() => api.close());
  const attempt = await triagerAttempt(t, { baseUrl: api.baseUrl, credential: { type: 'api-key', value: api.apiKey } });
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
  return { api, attempt, child, exited };
}

test(
  'a Triager on Claude Code runs its attempt with the pinned binary: the derived inventory only, the Verdict ends it and no secret leaves',
  { timeout: remainingMs() },
  async t => {
    // The process that starts the attempt holds a tracker and an MCP token, as a Host does: none may reach the model or the transcript.
    const held = { GH_TOKEN: 'ghs_' + 'TRIAGERtrackerCANARY', FACTORY_MCP_TOKEN: 'mcp-' + 'TRIAGERsourceCANARY' };
    const inherited = Object.keys(held).map(name => [name, process.env[name]] as const);
    Object.assign(process.env, held);
    t.after(() => {
      for (const [name, value] of inherited)
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
    });
    const run = await started(t, attempt => [
      call('request_clone', { repository: 'acme/project' }),
      call('bash', { command: `cat ${attempt.clone}/cart.js` }),
      call('concluir_triagem', validVerdict),
      { text: 'A request after the Verdict.' },
    ]);
    const completion = await run.attempt.activation.completed;
    assert.deepEqual(await run.exited, [0, null]);
    assert.ok(completion.status === 'completed', JSON.stringify(completion));
    assert.deepEqual(
      { ...completion, transcript: null },
      {
        status: 'completed',
        concluded: true,
        transcript: null,
        sessionTools: ['bash', 'concluir_triagem', 'read', 'request_clone'],
        toolCalls: { request_clone: 1, bash: 1, concluir_triagem: 1 },
        closedBy: null,
        harnessFailure: null,
        quotaResetsAt: null,
      },
    );
    assert.deepEqual(run.attempt.verdicts, [validVerdict]);

    const bodies = run.api.messages();
    assert.equal(bodies.length, 3, 'the accepted Verdict ended the session: no request after it');
    for (const body of bodies) {
      assert.deepEqual(body.tools?.map(item => item.name).sort(), [
        'mcp__factory__bash',
        'mcp__factory__concluir_triagem',
        'mcp__factory__read',
        'mcp__factory__request_clone',
      ]);
      assert.equal(body.model, modelId);
    }
    assert.match(JSON.stringify(bodies[0]!.system), /You are the Factory Triager of this test\./);
    assert.match(JSON.stringify(bodies[0]!.messages[0]), /acme\/project#7/);
    assert.match(JSON.stringify(bodies[2]!.messages.at(-1)), /items\.reduce/, 'the command ran in the attempt shell');

    // The transcript is the attempt's copy of the native session, and nothing secret is in it or in any request.
    const transcript = join(run.attempt.root, completion.transcript!);
    assert.ok(transcript.startsWith(join(run.attempt.profileDirectory, 'sessions') + '/'));
    const content = await readFile(transcript, 'utf8');
    assert.match(content, /concluir_triagem/);
    for (const secret of [run.api.apiKey, ...Object.values(held)]) {
      assert.ok(!content.includes(secret), 'the transcript carries no secret');
      assert.ok(!run.api.requests.some(request => request.body.includes(secret)), 'no request body carries a secret');
    }
    assert.deepEqual(await claudeCodeProcesses(run.attempt.profileDirectory), [], 'the binary ended with the attempt');
  },
);

test('the Claude Code binary of a Triager attempt ends when its agent process dies by SIGKILL', { timeout: remainingMs() }, async t => {
  const run = await started(t, () => [call('bash', { command: 'touch started; sleep 30' })]);
  await untilHolds('the command to run', () => existsSync(join(run.attempt.temporary, 'started')));
  assert.notDeepEqual(await claudeCodeProcesses(run.attempt.profileDirectory), []);
  run.child.kill('SIGKILL');
  await run.exited;
  await untilHolds('the binary to end', async () => (await claudeCodeProcesses(run.attempt.profileDirectory)).length === 0);
  assert.deepEqual(await run.attempt.activation.completed, { status: 'failure', code: 'TRIAGER_CHANNEL_CLOSED' });
});

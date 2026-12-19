import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { modelId } from './claude-code-guest.fixture.js';
import { triageInProcess, type HarnessTurn } from './claude-code-harness.fixture.js';
import { cartSource, validVerdict } from './claude-code-triager.fixture.js';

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

/** What a failed request of the model does to an attempt: the failure the Harness gives it, with the code the Builder and the Reviewers give the same cause. */
const resetsAt = Math.floor(Date.now() / 1000) + 7200;
const failures: { what: string; turns: HarnessTurn[]; completion: Record<string, unknown> }[] = [
  {
    what: 'a balance too low',
    turns: [{ fail: 'billing_error', says: 'Credit balance is too low' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' },
  },
  {
    what: 'a request rejected for credits',
    turns: [{ events: [{ status: 'rejected', errorCode: 'credits_required', resetsAt }], fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' },
  },
  { what: 'a quota the subscription rejected', turns: [{ quota: resetsAt }], completion: { status: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT' } },
  {
    what: 'a final rate_limit the binary did not retry',
    turns: [{ fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_QUOTA_LIMIT' },
  },
  {
    what: 'a rate_limit the binary retried and gave up on',
    turns: [{ retries: ['rate_limit'], fail: 'rate_limit' }],
    completion: { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT' },
  },
  { what: 'an overloaded provider', turns: [{ fail: 'overloaded' }], completion: { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT' } },
  { what: 'a generic billing_error', turns: [{ fail: 'billing_error' }], completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' } },
  {
    what: 'an account on hold',
    turns: [{ fail: 'account_on_hold', says: 'Credit balance is too low' }],
    completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' },
  },
  { what: 'a refused credential', turns: [{ retry: 'authentication_failed' }], completion: { status: 'failure', code: 'WORKER_CREDENTIAL_REFUSED' } },
  { what: 'a model the provider does not know', turns: [{ retry: 'model_not_found' }], completion: { status: 'failure', code: 'WORKER_MODEL_NOT_FOUND' } },
  { what: 'a final server_error', turns: [{ fail: 'server_error' }], completion: { status: 'interrupted', concluded: false, closedBy: 'provider' } },
  {
    what: 'a request the provider refused as invalid',
    turns: [{ fail: 'invalid_request', says: 'Credit balance is too low' }],
    completion: { status: 'interrupted', concluded: false, closedBy: null },
  },
  {
    what: 'a paid overage disabled for lack of credits on a request that went through',
    turns: [{ events: [{ status: 'allowed', overageStatus: 'rejected', overageDisabledReason: 'out_of_credits' }], text: 'No result.' }],
    completion: { status: 'completed', concluded: false, closedBy: null },
  },
];
/** The completion of an attempt without its transcript and tool tallies. */
const reported = (completion: Record<string, unknown>) => ({ ...completion, transcript: undefined, toolCalls: undefined, sessionTools: undefined });

test(
  'a failed request of the model ends a Triager attempt on Claude Code with the code of its cause, as the other roles say it',
  { timeout: remainingMs() },
  async t => {
    for (const item of failures) {
      const run = await triageInProcess(t, item.turns);
      assert.deepEqual(JSON.parse(JSON.stringify(reported(run.completion))), item.completion, item.what);
      assert.deepEqual(run.verdicts, [], item.what);
    }
  },
);

test('a Verdict the Control accepted stays the result of a Triager attempt whatever the failure after it', { timeout: remainingMs() }, async t => {
  for (const item of failures.filter(({ completion }) => completion.status !== 'completed')) {
    const run = await triageInProcess(t, [call('concluir_triagem', validVerdict), ...item.turns]);
    assert.ok(run.completion.status === 'completed', `${item.what}: ${JSON.stringify(run.completion)}`);
    assert.equal(run.completion.concluded, true, item.what);
    assert.equal(run.completion.closedBy, null, item.what);
    assert.deepEqual(run.verdicts, [validVerdict], item.what);
  }
});

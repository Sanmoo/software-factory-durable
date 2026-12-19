import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { reviewerBudgetV1 } from '../../src/contracts/index.js';
import { remainingMs } from '../runner/budget.js';
import { installation } from './claude-code-guest.fixture.js';
import { reviewInProcess, type HarnessTurn } from './claude-code-harness.fixture.js';

// A Reviewer's policies on the Claude Code Harness, by import, with the Harness doubled: the opinion, its codes and its budget. What only
// the binary or the worker process does is proved in claude-code-reviewer-process.test.ts.
const index = '/artifacts/review/r1/index.json';
const sources = '/artifacts/spec/v1/sources.json';
const files = { [index]: '{"round":1}\n', [sources]: '["a"]\n', '/workspace/checkout/src/a.ts': 'export const a = 1;\n' };
const review = (required: string[]) => ({ round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required, missing: [] });
const use = (path: string) => ({ name: 'mcp__factory__read', input: { path } });
const read = (path: string) => ({ toolUse: use(path) });
const verdict = (conclusion: 'clean' | 'findings', override: Record<string, unknown> = {}) =>
  '```json\n' +
  JSON.stringify({
    role: 'spec',
    conclusion,
    coverage: { scope: 'broad', justification: 'Whole proposal and its preserved sources.', examined: ['/workspace/checkout/src/a.ts'] },
    findings: [],
    limitations: [],
    ...override,
  }) +
  '\n```';
type Run = Awaited<ReturnType<typeof reviewInProcess>>;
const ended = ({ result }: Run) => [result.status, result.opinion.conclusion, result.opinion.code];

test(
  'a clean verdict of a Reviewer on Claude Code that did not read a required input fully is downgraded to incomplete',
  { timeout: remainingMs() },
  async t => {
    const run = await reviewInProcess(t, [read(index), { text: verdict('clean') }], { files, review: review([index, sources]) });
    const { opinion } = run.result;
    assert.deepEqual([opinion.conclusion, opinion.code], ['incomplete', null]);
    assert.deepEqual(opinion.hostChecks, {
      reads: 1,
      failedReads: [],
      requiredNotFullyRead: [sources],
      downgraded: ['REQUIRED_INPUT_NOT_FULLY_READ'],
      bashCalls: 0,
    });
  },
);

test(
  'a required input a Reviewer on Claude Code reads with read, following the continuation to the end, counts as fully read',
  { timeout: remainingMs() },
  async t => {
    const large = '/workspace/checkout/src/large.ts';
    const body = Array.from({ length: 2500 }, (_, line) => `line ${line}`).join('\n') + '\n';
    const run = await reviewInProcess(
      t,
      [read(large), { toolUse: { name: 'mcp__factory__read', input: { path: large, offset: 2001 } } }, { text: verdict('clean') }],
      { files: { ...files, [large]: body }, review: review([large]) },
    );
    assert.match(JSON.stringify(run.harness.calls[0]!.result.content), /Use offset=2001 to continue/);
    assert.deepEqual(
      [run.result.opinion.conclusion, run.result.opinion.hostChecks],
      ['clean', { reads: 2, failedReads: [], requiredNotFullyRead: [], downgraded: [], bashCalls: 0 }],
    );
  },
);

for (const [what, text] of [
  ['wraps in prose', `Here is my verdict:\n${verdict('clean')}`],
  ['leaves out', ''],
] as const)
  test(`a verdict a Reviewer on Claude Code ${what} is a failure, never zero findings`, { timeout: remainingMs() }, async t => {
    // The model answers the same way to the resubmission requests, so the attempt ends on its last message.
    const { result } = await reviewInProcess(t, [{ text }, { text }, { text }], { files, review: review([]) });
    assert.deepEqual([result.opinion.conclusion, result.opinion.code, result.opinion.findings], ['failure', 'REVIEW_VERDICT_INVALID', []]);
  });

test(
  'a final message out of format gets a resubmission turn of the SAME session, and the valid answer is the attempt opinion',
  { timeout: remainingMs() },
  async t => {
    // A final message whose object lost its closing brace: the JSON never opens.
    const broken = verdict('clean').replace(/}\n```$/, '\n```');
    const run = await reviewInProcess(t, [{ text: broken }, { text: verdict('clean') }], { files, review: review([]) });
    assert.deepEqual([run.harness.requests, run.result.status], [2, 'completed'], 'the resubmission was one more model request of the same session');
    assert.deepEqual(
      [run.result.opinion.conclusion, run.result.opinion.code, run.result.opinion.resubmissions],
      ['clean', null, [{ code: 'parse', messageSha256: createHash('sha256').update(broken).digest('hex') }]],
    );
  },
);

test(
  'three refused final messages: exactly two resubmission turns, and the attempt ends REVIEW_VERDICT_INVALID with the last message over its limit',
  { timeout: remainingMs() },
  async t => {
    const truncated = verdict('clean').replace(/}\n```$/, '\n```');
    const tooLong = verdict('clean', { coverage: { scope: 'broad', justification: 'y'.repeat(1549), examined: [] } });
    const run = await reviewInProcess(t, [{ text: 'Everything looks fine.' }, { text: truncated }, { text: tooLong }], { files, review: review([]) });
    assert.equal(run.harness.requests, 3, 'the first turn and exactly two resubmission turns: the limit is never passed');
    const { opinion } = run.result;
    assert.deepEqual([opinion.conclusion, opinion.code], ['failure', 'REVIEW_VERDICT_INVALID']);
    assert.deepEqual(
      (opinion.resubmissions as { code: string }[] | undefined)?.map(item => item.code),
      ['format', 'parse'],
    );
    assert.deepEqual(opinion.overLimit, [{ path: 'coverage.justification', limit: 1500, size: 1549, unit: 'characters' }]);
  },
);

test(
  'a verdict refused by role or by basis is NOT sent back on Claude Code: only a format error gets a resubmission request',
  { timeout: remainingMs() },
  async t => {
    const wrongBasis = verdict('findings', {
      findings: [{ id: 'X', basis: 'rule', reference: 'r', location: { path: '/workspace/checkout/src/a.ts' }, summary: 's' }],
    });
    for (const [expected, refused] of [
      ['REVIEW_VERDICT_ROLE_MISMATCH', verdict('clean', { role: 'standards' })],
      ['REVIEW_VERDICT_BASIS_INVALID', wrongBasis],
    ] as const) {
      const run = await reviewInProcess(t, [{ text: refused }], { files, review: review([]) });
      assert.equal(run.harness.requests, 1, `${expected} gets no resubmission turn`);
      assert.deepEqual([run.result.opinion.conclusion, run.result.opinion.code], ['failure', expected]);
      assert.equal('resubmissions' in run.result.opinion, false);
    }
  },
);

test(
  'a budget that runs out while asking for the Opinion again ends REVIEWER_BUDGET_EXHAUSTED, with the request the session carried',
  { timeout: remainingMs() },
  async t => {
    // Two requests of budget: the first turn and its resubmission turn. The third one passes it and closes the session.
    const run = await reviewInProcess(t, [{ text: 'First.' }, { text: 'Second.' }, { text: 'Third.' }], {
      files,
      review: review([]),
      reviewerBudget: { requests: 2, tools: 160, deadlineMs: 30 * 60_000 },
    });
    assert.equal(run.harness.requests, 3, 'the resubmission turn was a request of the same session, and the one past the budget closed it');
    const { opinion } = run.result;
    assert.deepEqual([opinion.conclusion, opinion.code], ['cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
    assert.deepEqual(
      (opinion.resubmissions as { code: string }[] | undefined)?.map(item => item.code),
      ['format'],
      'the one request the session carried is recorded; the one the budget refused is not',
    );
  },
);

test(
  'a credential the Harness refuses ends a Reviewer on Claude Code with its own failure code, apart from a transient provider failure',
  { timeout: remainingMs() },
  async t => {
    const run = await reviewInProcess(t, [{ retry: 'authentication_failed' }], { files, review: review([]) });
    assert.deepEqual([...ended(run), run.result.opinion.findings], ['interrupted', 'failure', 'WORKER_CREDENTIAL_REFUSED', []]);
    // Ended at the first retry, without waiting for the others.
    assert.equal(run.harness.requests, 1);
  },
);

test('a quota the subscription ran out of ends a Reviewer on Claude Code with its own failure code and the reset', { timeout: remainingMs() }, async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 7200;
  const run = await reviewInProcess(t, [{ quota: resetsAt }], { files, review: review([]) });
  assert.deepEqual(
    [...ended(run), run.result.opinion.quotaResetsAt],
    ['interrupted', 'failure', 'WORKER_HARNESS_QUOTA_LIMIT', new Date(resetsAt * 1000).toISOString()],
  );
  assert.equal(run.harness.requests, 1, 'never retried');
});

test('a final rate_limit the binary did not retry ends a Reviewer on Claude Code as a quota limit without a reset', { timeout: remainingMs() }, async t => {
  const run = await reviewInProcess(t, [{ fail: 'rate_limit' }], { files, review: review([]) });
  assert.deepEqual([...ended(run), run.result.opinion.quotaResetsAt], ['interrupted', 'failure', 'WORKER_HARNESS_QUOTA_LIMIT', undefined]);
  assert.equal('sdkError' in run.result.opinion, false, 'a quota wait keeps no SDK error class');
});

test('a rate limit of the provider ends a Reviewer on Claude Code with the rate failure code and the SDK error class', { timeout: remainingMs() }, async t => {
  for (const [error, requests] of [
    ['rate_limit', 2],
    ['overloaded', 2],
  ] as const) {
    const run = await reviewInProcess(t, [{ retries: [error], fail: error }], { files, review: review([]) });
    assert.deepEqual([...ended(run), run.result.opinion.sdkError], ['interrupted', 'failure', 'WORKER_HARNESS_RATE_LIMIT', error]);
    assert.equal(run.result.opinion.quotaResetsAt, undefined);
    assert.equal(run.harness.requests, requests, `the retry and the final request of ${error}`);
  }
});

test(
  'each Reviewer on Claude Code ends with the failure code its cause has, a lack of credits only when the final refusal says it',
  { timeout: remainingMs() },
  async t => {
    const resetsAt = Math.floor(Date.now() / 1000) + 7200;
    const cases: { what: string; turns: HarnessTurn[]; code: string | null; conclusion: string }[] = [
      {
        what: 'a balance too low',
        turns: [{ fail: 'billing_error', says: 'Credit balance is too low' }],
        code: 'WORKER_HARNESS_CREDITS_EXHAUSTED',
        conclusion: 'failure',
      },
      {
        what: 'a request rejected for credits',
        turns: [{ events: [{ status: 'rejected', errorCode: 'credits_required', resetsAt }], fail: 'rate_limit' }],
        code: 'WORKER_HARNESS_CREDITS_EXHAUSTED',
        conclusion: 'failure',
      },
      { what: 'a generic billing_error', turns: [{ fail: 'billing_error' }], code: 'WORKER_CREDENTIAL_REFUSED', conclusion: 'failure' },
      { what: 'an account on hold', turns: [{ fail: 'account_on_hold' }], code: 'WORKER_CREDENTIAL_REFUSED', conclusion: 'failure' },
      { what: 'a model the provider does not know', turns: [{ retry: 'model_not_found' }], code: 'WORKER_MODEL_NOT_FOUND', conclusion: 'failure' },
      { what: 'a final server_error', turns: [{ fail: 'server_error' }], code: 'WORKER_PROVIDER_UNAVAILABLE', conclusion: 'failure' },
      { what: 'a request the provider refused as invalid', turns: [{ fail: 'invalid_request' }], code: 'REVIEWER_INTERRUPTED', conclusion: 'cancelled' },
      {
        what: 'a paid overage disabled for lack of credits on a rejected quota',
        turns: [{ events: [{ status: 'rejected', resetsAt, overageDisabledReason: 'out_of_credits' }], fail: 'rate_limit' }],
        code: 'WORKER_HARNESS_QUOTA_LIMIT',
        conclusion: 'failure',
      },
    ];
    for (const role of ['standards', 'spec'] as const) {
      for (const item of cases) {
        const run = await reviewInProcess(t, item.turns, { files, review: review([]), role });
        const { opinion } = run.result;
        assert.deepEqual([run.result.status, opinion.conclusion, opinion.code], ['interrupted', item.conclusion, item.code], `${role}: ${item.what}`);
        assert.equal(opinion.quotaResetsAt === undefined, item.code !== 'WORKER_HARNESS_QUOTA_LIMIT', `${role}: ${item.what}: only a quota carries a reset`);
        assert.equal('sdkError' in opinion, false, `${role}: ${item.what}`);
        assert.deepEqual(opinion.findings, [], `${role}: ${item.what}: a failure is never zero findings`);
      }
    }
  },
);

// The budget of a Reviewer on Claude Code: the numbers of `reviewer-v1`, with the relaxations of the Builder's on this Harness.
const reads = (count: number) => Array.from({ length: count }, (_, item) => use(`checkout/f${item}`));

test(
  'a Reviewer read past the reviewer-v1 tool calls is refused before it runs and cancels the opinion as budget exhausted',
  { timeout: remainingMs() },
  async t => {
    const run = await reviewInProcess(t, [{ toolUses: reads(reviewerBudgetV1.toolCalls + 1) }, { text: 'never' }], { files, review: review([]) });
    assert.deepEqual(ended(run), ['interrupted', 'cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
    assert.ok(run.disk.calls.length <= reviewerBudgetV1.toolCalls, String(run.disk.calls.length));
    assert.equal(run.harness.requests, 1);
  },
);

test(
  'a Reviewer read whose input passes the tool byte bound is refused before it runs and interrupts the opinion, as on the Pi',
  { timeout: remainingMs() },
  async t => {
    const run = await reviewInProcess(t, [read(`checkout/${'x'.repeat(300_000)}`), { text: 'never' }], { files, review: review([]) });
    assert.deepEqual(ended(run), ['interrupted', 'cancelled', 'REVIEWER_INTERRUPTED']);
    assert.deepEqual(run.disk.calls, []);
  },
);

test(
  'Reviewer requests are counted from the observed responses: the session passes the reviewer-v1 limit by at most one request',
  { timeout: remainingMs() },
  async t => {
    const turns = [...reads(reviewerBudgetV1.requests + 2).map(item => ({ toolUse: item })), { text: 'never' }];
    const run = await reviewInProcess(t, turns, { files, review: review([]) });
    assert.deepEqual(ended(run), ['interrupted', 'cancelled', 'REVIEWER_BUDGET_EXHAUSTED']);
    assert.ok(run.harness.requests <= reviewerBudgetV1.requests + 1, String(run.harness.requests));
    assert.equal(run.disk.calls.length, reviewerBudgetV1.requests);
  },
);

// The adapter's read-only bash of a Reviewer on Claude Code: the same set the Host derives on the Pi, and the same opinion.
const bash = (command: string, timeout?: number) => ({ name: 'mcp__factory__bash', input: { command, ...(timeout ? { timeout } : {}) } });

test(
  "a Reviewer on Claude Code has exactly read and the sandbox's bash, counts its bash calls, and a failed bash is only that call's error",
  { timeout: remainingMs() },
  async t => {
    const run = await reviewInProcess(
      t,
      [{ toolUse: bash('rg -n "a =" src') }, { toolUse: bash('sleep 600') }, { toolUse: bash('sleep 5', 1) }, read(index), { text: verdict('clean') }],
      {
        files,
        review: review([index]),
        lostBash: ['sleep 600'],
        // Only the command with a timeout outlasts it.
        onBash: async command => {
          if (command === 'sleep 5') await new Promise(resolve => setTimeout(resolve, 1500));
        },
      },
    );
    assert.deepEqual(ended(run), ['completed', 'clean', null]);
    const [options] = run.harness.options;
    assert.deepEqual(options!.tools, [], 'no native tool');
    assert.deepEqual([...options!.allowedTools!].sort(), ['mcp__factory__bash', 'mcp__factory__read']);
    assert.equal(run.harness.requests, 5);
    const results = run.harness.calls.map(call => JSON.stringify(call.result));
    assert.match(results[0]!, /bash-ran/);
    assert.doesNotMatch(results[0]!, /"isError":true/);
    assert.match(results[1]!, /"isError":true/);
    assert.match(results[2]!, /timed out.*"isError":true/);
    assert.deepEqual(
      run.disk.calls,
      ['bash rg -n "a =" src', 'bash sleep 600', 'bash sleep 5', `read ${index}`],
      'the read after the failed commands reached the guest',
    );
    assert.deepEqual(run.result.opinion.hostChecks, { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [], bashCalls: 3 });
  },
);

test('a required input a Reviewer on Claude Code saw only through bash is not read: the opinion is incomplete', { timeout: remainingMs() }, async t => {
  const run = await reviewInProcess(t, [{ toolUse: bash(`cat ${index}`) }, { text: verdict('clean') }], { files, review: review([index]) });
  const { opinion } = run.result;
  assert.deepEqual([opinion.conclusion, opinion.code], ['incomplete', null]);
  assert.deepEqual(opinion.hostChecks, {
    reads: 0,
    failedReads: [],
    requiredNotFullyRead: [index],
    downgraded: ['REQUIRED_INPUT_NOT_FULLY_READ'],
    bashCalls: 1,
  });
});

test(
  'a Reviewer on Claude Code opens a new session, the reason it replaced the earlier one in the opinion: given by the owner, or a copy out of place',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const from = join(installed.root, 'r', 'boot-a', 'w-aaaaaa', 'profile', 'sessions', 'earlier.jsonl');
    const round = (session: Record<string, string>) => ({ ...review([]), round: 2, session });

    // The owner's reason (outside the boot, lost, unsafe, its copy failed) reaches the opinion; the round goes on in a new session.
    const owner = await installed.worker('boot-a', 'bbbbbb');
    const replaced = await reviewInProcess(t, [{ text: verdict('clean') }], {
      files,
      directory: owner.profile,
      review: round({ mode: 'replaced', from, code: 'SESSION_UNSAFE' }),
    });
    const first = replaced.result;
    assert.deepEqual([first.status, first.opinion.conclusion], ['completed', 'clean']);
    assert.ok(first.sessionFile, 'a new session was preserved');
    assert.deepEqual(first.opinion.session, { file: first.sessionFile, mode: 'replaced', from, code: 'SESSION_UNSAFE' });

    // A copy outside the worker's own sessions directory is never resumed.
    const other = await installed.worker('boot-a', 'cccccc');
    const copy = join(other.sessions, '0b6c4c3e-6f0a-4d47-9a8e-5d7c1f2a3b4c.jsonl');
    await writeFile(copy, 'not a session\n', { mode: 0o600 });
    const elsewhere = await installed.worker('boot-a', 'dddddd');
    const outside = await reviewInProcess(t, [{ text: verdict('clean') }], {
      files,
      directory: elsewhere.profile,
      review: round({ mode: 'continued', from, file: copy }),
    });
    const third = outside.result;
    assert.ok(third.sessionFile);
    assert.deepEqual(third.opinion.session, { file: third.sessionFile, mode: 'replaced', from, code: 'SESSION_OPEN_FAILED' });
  },
);

test(
  'with the Ticket the Host serves, a Reviewer on Claude Code also has read_ticket: it returns the whole Ticket, which is no read of a required input',
  { timeout: remainingMs() },
  async t => {
    const ticket = `Ticket: Jira Card PAG-42.\nDescription:\n${'Spec line. '.repeat(1500)}\nComment 1 of 1:\nAlso USD.\n`;
    const run = await reviewInProcess(t, [{ toolUse: { name: 'mcp__factory__read_ticket', input: {} } }, read(index), { text: verdict('clean') }], {
      files,
      review: review([index]),
      ticket,
    });
    assert.deepEqual(ended(run), ['completed', 'clean', null]);
    assert.ok((run.harness.options[0]!.allowedTools ?? []).includes('mcp__factory__read_ticket'));
    const served = run.harness.calls.find(call => call.name === 'mcp__factory__read_ticket')!;
    assert.ok(JSON.stringify(served.result.content).includes('Also USD.') && served.result.isError !== true);
    assert.equal((run.result.opinion.hostChecks as { reads: number }).reads, 1);
  },
);

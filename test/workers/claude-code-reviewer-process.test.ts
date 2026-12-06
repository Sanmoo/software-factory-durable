import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { reviewerBudgetV1 } from '../../src/contracts/index.js';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { ticketPage } from '../../src/control/rules/ticket-reading.js';
import { prepareReviewerContinuation } from '../../src/platform/host/index.js';
import { booted, claudeCodeConfiguration, claudeCodeProcesses, context, installation, launch, modelId } from './claude-code-worker.fixture.js';

// A Reviewer on the Claude Code Harness at the worker process boundary: the same harness as the Builder's, with the Reviewer's policies.
const index = '/artifacts/review/r1/index.json';
const sources = '/artifacts/spec/v1/sources.json';
const files = { [index]: '{"round":1}\n', [sources]: '["a"]\n', '/workspace/checkout/src/a.ts': 'export const a = 1;\n' };
const review = (required: string[]) => ({ review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required, missing: [] } });
const use = (path: string) => ({ name: 'mcp__factory__read', input: { path } });
const read = (path: string) => ({ toolUse: use(path) });
const verdict = (conclusion: 'clean' | 'findings') =>
  '```json\n' +
  JSON.stringify({
    role: 'spec',
    conclusion,
    coverage: { scope: 'broad', justification: 'Whole proposal and its preserved sources.', examined: ['/workspace/checkout/src/a.ts'] },
    findings: [],
    limitations: [],
  }) +
  '\n```';
type Run = Awaited<ReturnType<typeof launch>>;
const resultOf = (run: Run) => {
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.ok(result, JSON.stringify(run.messages) + run.output);
  return result as Record<string, unknown> & { opinion: Record<string, unknown> & { reference: { id: string } } };
};

test(
  'a Spec Reviewer on Claude Code reads through the Factory read in the Sandbox, with no native tool, and preserves the opinion before returning it',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(
      t,
      [
        { toolUses: [use(index), use(sources)] },
        { toolUse: { name: 'Bash', input: { command: 'touch /tmp/native-ran' } } },
        read('checkout/src/a.ts'),
        { text: verdict('clean') },
      ],
      { role: 'spec', files, bootstrap: review([index, sources]) },
    );
    assert.equal(run.code, 0, run.output);
    const result = resultOf(run);
    // The same result a Reviewer on the Pi gives its owner.
    assert.deepEqual(Object.keys(result).sort(), ['kind', 'opinion', 'receipt', 'sessionFile', 'status']);
    assert.equal(result.status, 'completed');
    assert.deepEqual(run.disk.calls, [`read ${index}`, `read ${sources}`, 'read /workspace/checkout/src/a.ts']);

    // The inventory is exactly the Factory read and the Ticket tool; the native call was never a tool; the Factory prompt is the system prompt.
    const bodies = run.api.messages();
    assert.equal(bodies.length, 4);
    for (const body of bodies) {
      assert.deepEqual(
        body.tools?.map(item => item.name),
        ['mcp__factory__read', 'mcp__factory__read_ticket'],
      );
      assert.equal(body.model, modelId);
    }
    assert.match(JSON.stringify(bodies[2]!.messages.at(-1)), /No such tool available: Bash/);
    assert.match(JSON.stringify(bodies[0]!.system), /You are the Factory Reviewer of this test\./);

    // The Host observations and the verdict, as the Pi composes them for the same reads.
    const { opinion } = result;
    assert.deepEqual([opinion.role, opinion.conclusion, opinion.code], ['spec', 'clean', null]);
    assert.deepEqual(opinion.hostChecks, { reads: 3, failedReads: [], requiredNotFullyRead: [], downgraded: [] });
    assert.deepEqual(opinion.model, { providerId: 'anthropic', modelId });

    // Durable before the result left the worker; the start receipt names the Harness.
    const recorded = (id: string) => join(run.f.root, 'worker-records', context.workId, 'evidence', id);
    await readFile(join(recorded(opinion.reference.id), 'complete.json'));
    const stored = JSON.parse(await readFile(join(recorded(opinion.reference.id), 'output'), 'utf8'));
    assert.deepEqual([stored.event.kind, stored.context.callId, stored.context.role], ['review-opinion', 'review-opinion', 'spec']);
    const receipt = JSON.parse(await readFile(join(recorded((result.receipt as { id: string }).id), 'output'), 'utf8'));
    assert.deepEqual([receipt.event.harness, receipt.event.suppliedContext.role], ['claude-code', 'spec']);
  },
);

test(
  'a Spec Reviewer on Claude Code reads the whole Ticket with the Factory tool, which no read of the Sandbox could give it',
  { timeout: remainingMs() },
  async t => {
    const reading = `Ticket content: GitHub issue acme/project#3.\n${'The spec line, kept whole. '.repeat(2000)}END-OF-THE-TICKET`;
    const first = ticketPage(reading, 0);
    const second = ticketPage(reading, first.next!);
    const tool = (input: Record<string, unknown>) => ({ toolUse: { name: 'mcp__factory__read_ticket', input } });
    const run = await launch(t, [tool({}), tool({ offset: first.next }), tool({ offset: second.next }), read(index), { text: verdict('clean') }], {
      role: 'spec',
      files,
      bootstrap: review([index]),
      answer(message, child) {
        if (message.kind !== 'worker-ticket-read') return;
        child.send({
          kind: 'worker-ticket-text',
          version: 1,
          id: message.id,
          context: { ...context, role: 'spec' },
          answer: { status: 'page', ...ticketPage(reading, message.offset as number) },
        });
      },
    });
    assert.equal(run.code, 0, run.output);
    assert.equal(resultOf(run).opinion.conclusion, 'clean');
    const results = run.api.messages().map(body => JSON.stringify(body.messages.at(-1)));
    assert.ok(results[3]!.includes('END-OF-THE-TICKET') && results[3]!.includes('end of the Ticket.'), 'the last part ends the Ticket');
    assert.deepEqual(run.disk.calls, [`read ${index}`], 'the Ticket is read through the host, never in the Sandbox');
  },
);

test(
  'a clean verdict of a Reviewer on Claude Code that did not read a required input fully is downgraded to incomplete',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [read(index), { text: verdict('clean') }], { role: 'spec', files, bootstrap: review([index, sources]) });
    const { opinion } = resultOf(run);
    assert.deepEqual([opinion.conclusion, opinion.code], ['incomplete', null]);
    assert.deepEqual(opinion.hostChecks, { reads: 1, failedReads: [], requiredNotFullyRead: [sources], downgraded: ['REQUIRED_INPUT_NOT_FULLY_READ'] });
  },
);

for (const [what, text] of [
  ['wraps in prose', `Here is my verdict:\n${verdict('clean')}`],
  ['leaves out', ''],
] as const)
  test(`a verdict a Reviewer on Claude Code ${what} is a failure, never zero findings`, { timeout: remainingMs() }, async t => {
    const run = await launch(t, [{ text }], { role: 'spec', files, bootstrap: review([]) });
    const { opinion } = resultOf(run);
    assert.deepEqual([opinion.conclusion, opinion.code, opinion.findings], ['failure', 'REVIEW_VERDICT_INVALID', []]);
  });

test('a response from another model than the configured one ends a Reviewer on Claude Code with the Pi code', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ text: verdict('clean'), model: 'claude-other-model' }], { role: 'spec', files, bootstrap: review([]) });
  assert.equal(run.code, 1);
  assert.deepEqual(
    run.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
    [{ kind: 'worker-error', code: 'WORKER_MODEL_MISMATCH' }],
  );
});

test(
  'a credential the Harness refuses ends a Reviewer on Claude Code with its own failure code, apart from a transient provider failure',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [{ text: 'never answered' }], { role: 'spec', files, bootstrap: review([]), credential: 'sk-ant-api03-' + 'refused' });
    assert.equal(run.code, 0, run.output);
    const { status, opinion } = resultOf(run);
    assert.deepEqual([status, opinion.conclusion, opinion.code, opinion.findings], ['interrupted', 'failure', 'WORKER_CREDENTIAL_REFUSED', []]);
    assert.ok(run.api.messages().length < 6, String(run.api.messages().length));
  },
);

test('a quota the subscription ran out of ends a Reviewer on Claude Code with its own failure code and the reset', { timeout: remainingMs() }, async t => {
  const resetsAt = Math.floor(Date.now() / 1000) + 7200;
  const run = await launch(t, [{ quota: resetsAt }], { role: 'spec', files, bootstrap: review([]), subscription: true });
  assert.equal(run.code, 0, run.output);
  const { status, opinion } = resultOf(run);
  assert.deepEqual(
    [status, opinion.conclusion, opinion.code, opinion.quotaResetsAt],
    ['interrupted', 'failure', 'WORKER_HARNESS_QUOTA_LIMIT', new Date(resetsAt * 1000).toISOString()],
  );
  assert.equal(run.api.messages().length, 1, 'never retried');
});

// The budget of a Reviewer on Claude Code: the numbers of `reviewer-v1`, with the relaxations of the Builder's on this Harness.
const reads = (count: number) => Array.from({ length: count }, (_, item) => use(`checkout/f${item}`));
const cancelled = (run: Run) => {
  const { status, opinion } = resultOf(run);
  return [status, opinion.conclusion, opinion.code];
};

test(
  'a Reviewer read past the reviewer-v1 tool calls is refused before it runs and cancels the opinion as budget exhausted',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [{ toolUses: reads(reviewerBudgetV1.toolCalls + 1) }, { text: 'never' }], { role: 'spec', files, bootstrap: review([]) });
    assert.deepEqual(cancelled(run), ['interrupted', 'cancelled', 'REVIEWER_BUDGET_EXHAUSTED'], JSON.stringify(run.messages));
    assert.ok(run.disk.calls.length <= reviewerBudgetV1.toolCalls, String(run.disk.calls.length));
    assert.equal(run.api.messages().length, 1);
  },
);

test(
  'a Reviewer read whose input passes the tool byte bound is refused before it runs and interrupts the opinion, as on the Pi',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [read(`checkout/${'x'.repeat(300_000)}`), { text: 'never' }], { role: 'spec', files, bootstrap: review([]) });
    assert.deepEqual(cancelled(run), ['interrupted', 'cancelled', 'REVIEWER_INTERRUPTED'], JSON.stringify(run.messages));
    assert.deepEqual(run.disk.calls, []);
  },
);

test(
  'Reviewer requests are counted from the observed responses: the session passes the reviewer-v1 limit by at most one request',
  { timeout: remainingMs() },
  async t => {
    const turns = [...reads(reviewerBudgetV1.requests + 2).map(item => ({ toolUse: item })), { text: 'never' }];
    const run = await launch(t, turns, { role: 'spec', files, bootstrap: review([]) });
    assert.deepEqual(cancelled(run), ['interrupted', 'cancelled', 'REVIEWER_BUDGET_EXHAUSTED'], JSON.stringify(run.messages));
    assert.ok(run.api.messages().length <= reviewerBudgetV1.requests + 1, String(run.api.messages().length));
    assert.equal(run.disk.calls.length, reviewerBudgetV1.requests);
  },
);

test(
  "a Reviewer's usage is read from its worker's own file beside its opinion's session, with the token fields of today",
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const { boot, tree } = booted(installed.root);
    const worker = await installed.worker(tree, 'spec');
    const run = await launch(t, [read(index), { text: verdict('clean') }], { role: 'spec', files, bootstrap: review([]), directory: worker.profile });
    const { opinion } = resultOf(run);
    const file = (opinion.session as { file: string }).file;
    const usage = await claudeCodeConfiguration(installed.root).observeUsage({ workId: context.workId, boot, session: { file } });
    assert.equal(usage.state, 'read', JSON.stringify(usage));
    assert.ok(usage.state === 'read');
    // A Reviewer's session has no recorded hash: measured, never complete.
    assert.equal(usage.integrity, 'unverified');
    assert.deepEqual(
      usage.entries.map(entry => [entry.id, entry.provider, entry.model, entry.tokens.total]),
      ['msg_1', 'msg_2'].map(id => [id, 'anthropic', modelId, 20]),
    );
    assert.ok((usage.entries[1]!.cost ?? 0) > 0, JSON.stringify(usage.entries));
  },
);

// The adapter's read-only bash of a Reviewer on Claude Code: the same set the Host derives on the Pi, and the same opinion.
const bash = (command: string, timeout?: number) => ({ name: 'mcp__factory__bash', input: { command, ...(timeout ? { timeout } : {}) } });
const withBash = (required: string[]) => ({ ...review(required), reviewerBash: true });

test(
  "with the adapter's bash, a Reviewer on Claude Code has exactly read and bash, counts its bash calls, and a failed bash is only that call's error",
  { timeout: remainingMs() },
  async t => {
    const run = await launch(
      t,
      [
        { toolUse: bash('rg -n "a =" src') },
        { toolUse: bash('sleep 600') },
        { toolUse: bash('sleep 5', 1) },
        { toolUse: { name: 'Bash', input: { command: 'touch /tmp/native-ran' } } },
        read(index),
        { text: verdict('clean') },
      ],
      { role: 'spec', files, bootstrap: withBash([index]), lostBash: ['sleep 600'], onBash: () => new Promise(resolve => setTimeout(resolve, 1500)) },
    );
    assert.equal(run.code, 0, run.output);
    const { status, opinion } = resultOf(run);
    assert.equal(status, 'completed');
    const bodies = run.api.messages();
    assert.equal(bodies.length, 6);
    for (const body of bodies)
      assert.deepEqual(
        body.tools?.map(item => item.name),
        ['mcp__factory__bash', 'mcp__factory__read', 'mcp__factory__read_ticket'],
      );
    assert.match(JSON.stringify(bodies[1]!.messages.at(-1)), /bash-ran/);
    assert.match(JSON.stringify(bodies[2]!.messages.at(-1)), /"is_error":true/);
    assert.match(JSON.stringify(bodies[3]!.messages.at(-1)), /timed out.*"is_error":true/);
    assert.match(JSON.stringify(bodies[4]!.messages.at(-1)), /No such tool available: Bash/);
    assert.deepEqual(
      run.disk.calls,
      ['bash rg -n "a =" src', 'bash sleep 600', 'bash sleep 5', `read ${index}`],
      'the read after the failed commands reached the guest',
    );
    assert.deepEqual([opinion.conclusion, opinion.code], ['clean', null]);
    assert.deepEqual(opinion.hostChecks, { reads: 1, failedReads: [], requiredNotFullyRead: [], downgraded: [], bashCalls: 3 });
  },
);

test('a required input a Reviewer on Claude Code saw only through bash is not read: the opinion is incomplete', { timeout: remainingMs() }, async t => {
  const run = await launch(t, [{ toolUse: bash(`cat ${index}`) }, { text: verdict('clean') }], { role: 'spec', files, bootstrap: withBash([index]) });
  const { opinion } = resultOf(run);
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
  'a later round of a Reviewer on Claude Code continues the earlier session of its boot: the owner copies it and the new worker resumes it',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const first = await installed.worker('boot-a', 'aaaaaa');
    const one = await launch(t, [{ text: `FIRST-ROUND-MARKER\n${verdict('clean')}` }], {
      role: 'spec',
      files,
      directory: first.profile,
      bootstrap: review([]),
    });
    const earlier = resultOf(one);
    assert.deepEqual(earlier.opinion.session, { file: earlier.sessionFile, mode: 'new', from: null, code: null });
    const from = earlier.sessionFile as string;
    const original = await readFile(from);

    const second = await installed.worker('boot-a', 'bbbbbb');
    const session = await prepareReviewerContinuation(join(installed.root, 'r', 'boot-a'), second.profile, from);
    assert.equal(session.mode, 'continued');
    const later = { review: { ...review([]).review, round: 2, session } };
    const two = await launch(t, [{ text: verdict('clean') }], { role: 'spec', files, directory: second.profile, bootstrap: later });
    const result = resultOf(two);

    // The first request to the API double carries the earlier round's turns; the session goes on in the copy, the original unchanged.
    const [request] = two.api.messages();
    assert.match(JSON.stringify(request!.messages), /FIRST-ROUND-MARKER/);
    assert.ok(session.mode === 'continued'); // narrows its type
    assert.equal(result.sessionFile, session.file);
    assert.deepEqual(result.opinion.session, { file: session.file, mode: 'continued', from, code: null });
    assert.deepEqual(await readFile(from), original);
  },
);

test(
  'a Reviewer on Claude Code opens a new session, the reason it replaced the earlier one in the opinion: given by the owner, a copy out of place, or one the binary cannot resume',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const from = join(installed.root, 'r', 'boot-a', 'w-aaaaaa', 'profile', 'sessions', 'earlier.jsonl');
    const round = (session: Record<string, string>) => ({ review: { ...review([]).review, round: 2, session } });

    // The owner's reason (outside the boot, lost, unsafe, its copy failed) reaches the opinion; the round goes on in a new session.
    const owner = await installed.worker('boot-a', 'bbbbbb');
    const replaced = await launch(t, [{ text: verdict('clean') }], {
      role: 'spec',
      files,
      directory: owner.profile,
      bootstrap: round({ mode: 'replaced', from, code: 'SESSION_UNSAFE' }),
    });
    const first = resultOf(replaced);
    assert.deepEqual([first.status, first.opinion.conclusion], ['completed', 'clean']);
    assert.deepEqual(first.opinion.session, { file: first.sessionFile, mode: 'replaced', from, code: 'SESSION_UNSAFE' });

    // A copy the binary cannot resume: the round goes on in a new session, and the copy is left as it was.
    const broken = await installed.worker('boot-a', 'cccccc');
    const copy = join(broken.sessions, '0b6c4c3e-6f0a-4d47-9a8e-5d7c1f2a3b4c.jsonl');
    await writeFile(copy, 'not a session\n', { mode: 0o600 });
    const unresumed = await launch(t, [{ text: verdict('clean') }], {
      role: 'spec',
      files,
      directory: broken.profile,
      bootstrap: round({ mode: 'continued', from, file: copy }),
    });
    const second = resultOf(unresumed);
    assert.deepEqual([second.status, second.opinion.conclusion], ['completed', 'clean']);
    assert.deepEqual(second.opinion.session, { file: second.sessionFile, mode: 'replaced', from, code: 'SESSION_OPEN_FAILED' });
    assert.notEqual(second.sessionFile, copy);
    assert.equal(await readFile(copy, 'utf8'), 'not a session\n');

    // A copy outside the worker's own sessions directory is never resumed.
    const elsewhere = await installed.worker('boot-a', 'dddddd');
    const outside = await launch(t, [{ text: verdict('clean') }], {
      role: 'spec',
      files,
      directory: elsewhere.profile,
      bootstrap: round({ mode: 'continued', from, file: copy }),
    });
    const third = resultOf(outside);
    assert.deepEqual(third.opinion.session, { file: third.sessionFile, mode: 'replaced', from, code: 'SESSION_OPEN_FAILED' });
  },
);

// The two Reviewers of a round run at the same time, each with its own binary; how their workers end does not depend on the role.
for (const end of ['an abort its owner asked for', 'their failure', 'an abrupt kill'] as const)
  test(`after ${end}, two Reviewers on Claude Code running at the same time leave no Claude Code process alive`, { timeout: remainingMs() }, async t => {
    // Both workers wait inside their first read until the other is in its own: then both binaries are alive at once.
    const during: number[][] = [];
    let arrive!: () => void;
    const both = new Promise<void>(resolve => (arrive = resolve));
    const reviewer = (role: 'standards' | 'spec') =>
      launch(t, [read(index), { text: verdict('clean'), model: 'claude-other-model' }, { text: 'never' }], {
        role,
        files,
        bootstrap: review([]),
        async onRead(child, directory) {
          during.push(await claudeCodeProcesses(directory));
          if (during.length === 2) arrive();
          await both;
          if (end === 'an abort its owner asked for') {
            child.send({ kind: 'abort' });
            // The abort arrives while the read runs: the read answers only once it ended the binary.
            await untilHolds('the abort ended the binary', async () => (await claudeCodeProcesses(directory)).length === 0);
          }
          if (end === 'an abrupt kill') child.kill('SIGKILL');
        },
      });
    const runs = await Promise.all([reviewer('standards'), reviewer('spec')]);
    assert.deepEqual(
      during.map(pids => pids.length),
      [1, 1],
      runs.map(run => run.output).join(''),
    );
    for (const run of runs) {
      const requests = run.api.requests.length;
      await untilHolds('no Claude Code process alive', async () => (await claudeCodeProcesses(run.directory)).length === 0);
      assert.equal(run.api.requests.length, requests, 'no request reached the API after the worker ended');
      // The worker failed on the response after the read's; an abort or a kill reached the binary while the read ran.
      if (end === 'their failure')
        assert.ok(
          run.messages.some(message => message.code === 'WORKER_MODEL_MISMATCH'),
          JSON.stringify(run.messages),
        );
      else assert.equal(run.api.messages().length, 1);
    }
  });

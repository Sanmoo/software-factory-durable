import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { remainingMs, untilHolds } from '../runner/budget.js';
import { prepareReviewerContinuation } from '../../src/platform/host/index.js';
import { assertRepeatsCachedPrefix } from './anthropic-api.fixture.js';
import { context, installation, modelId } from './claude-code-guest.fixture.js';
import { booted, claudeCodeConfiguration, claudeCodeProcesses, launch } from './claude-code-worker.fixture.js';

// A Reviewer on the Claude Code Harness at the worker process boundary: the same harness as the Builder's, with the Reviewer's policies.
// Only what needs the binary or the worker process is here; the Reviewer's policies on the doubled Harness are in
// claude-code-reviewer-session.test.ts.
const index = '/artifacts/review/r1/index.json';
const sources = '/artifacts/spec/v1/sources.json';
const files = { [index]: '{"round":1}\n', [sources]: '["a"]\n', '/workspace/checkout/src/a.ts': 'export const a = 1;\n' };
const review = (required: string[]) => ({ review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required, missing: [] } });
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
type Run = Awaited<ReturnType<typeof launch>>;
const resultOf = (run: Run) => {
  const result = run.messages.find(message => message.kind === 'worker-result');
  assert.ok(result, JSON.stringify(run.messages) + run.output);
  return result as Record<string, unknown> & { opinion: Record<string, unknown> & { reference: { id: string } } };
};

test(
  'a Spec Reviewer on Claude Code reads through the Factory read in the Sandbox, with no native tool, preserves the opinion before returning it, records its usage, and its later round continues the session',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const { boot, tree } = booted(installed.root);
    const first = await installed.worker(tree, 'aaaaaa');
    const run = await launch(
      t,
      [
        { toolUses: [use(index), use(sources)] },
        { toolUse: { name: 'Bash', input: { command: 'touch /tmp/native-ran' } } },
        read('checkout/src/a.ts'),
        { text: verdict('clean') },
      ],
      { role: 'spec', files, bootstrap: review([index, sources]), directory: first.profile },
    );
    assert.equal(run.code, 0, run.output);
    const result = resultOf(run);
    // The same result a Reviewer on the Pi gives its owner.
    assert.deepEqual(Object.keys(result).sort(), ['kind', 'opinion', 'receipt', 'sessionFile', 'status']);
    assert.equal(result.status, 'completed');
    assert.deepEqual(run.disk.calls, [`read ${index}`, `read ${sources}`, 'read /workspace/checkout/src/a.ts']);

    // The inventory is exactly the Factory read and bash; the native call was never a tool; the Factory prompt is the system prompt.
    const bodies = run.api.messages();
    assert.equal(bodies.length, 4);
    for (const body of bodies) {
      assert.deepEqual(body.tools?.map(item => item.name).sort(), ['mcp__factory__bash', 'mcp__factory__read']);
      assert.equal(body.model, modelId);
    }
    assert.match(JSON.stringify(bodies[2]!.messages.at(-1)), /No such tool available: Bash/);
    assert.match(JSON.stringify(bodies[0]!.system), /You are the Factory Reviewer of this test\./);

    // The Host observations and the verdict, as the Pi composes them for the same reads.
    const { opinion } = result;
    assert.deepEqual([opinion.role, opinion.conclusion, opinion.code], ['spec', 'clean', null]);
    assert.deepEqual(opinion.hostChecks, { reads: 3, failedReads: [], requiredNotFullyRead: [], downgraded: [], bashCalls: 0 });
    assert.deepEqual(opinion.model, { providerId: 'anthropic', modelId });
    assert.deepEqual(opinion.session, { file: result.sessionFile, mode: 'new', from: null, code: null });

    // Durable before the result left the worker; the start receipt names the Harness.
    const recorded = (id: string) => join(run.f.root, 'worker-records', context.workId, 'evidence', id);
    await readFile(join(recorded(opinion.reference.id), 'complete.json'));
    const stored = JSON.parse(await readFile(join(recorded(opinion.reference.id), 'output'), 'utf8'));
    assert.deepEqual([stored.event.kind, stored.context.callId, stored.context.role], ['review-opinion', 'review-opinion', 'spec']);
    const receipt = JSON.parse(await readFile(join(recorded((result.receipt as { id: string }).id), 'output'), 'utf8'));
    assert.deepEqual([receipt.event.harness, receipt.event.suppliedContext.role], ['claude-code', 'spec']);

    // Its usage is read from its worker's own file beside its opinion's session, with the token fields of today.
    const from = result.sessionFile as string;
    const usage = await claudeCodeConfiguration(installed.root).observeUsage({ workId: context.workId, boot, session: { file: from } });
    assert.equal(usage.state, 'read', JSON.stringify(usage));
    assert.ok(usage.state === 'read');
    // A Reviewer's session has no recorded hash: measured, never complete.
    assert.equal(usage.integrity, 'unverified');
    assert.deepEqual(
      usage.entries.map(entry => [entry.id, entry.provider, entry.model, entry.tokens.total]),
      ['msg_1', 'msg_2', 'msg_3', 'msg_4'].map(id => [id, 'anthropic', modelId, 20]),
    );
    assert.ok((usage.entries[3]!.cost ?? 0) > 0, JSON.stringify(usage.entries));

    // A later round continues the earlier session of its boot: the owner copies it and the new worker resumes it.
    const original = await readFile(from);
    const second = await installed.worker(tree, 'bbbbbb');
    const session = await prepareReviewerContinuation(join(installed.root, 'r', tree), second.profile, from);
    assert.equal(session.mode, 'continued');
    const later = { review: { ...review([]).review, round: 2, session } };
    const two = await launch(t, [{ text: verdict('clean') }], { role: 'spec', files, directory: second.profile, bootstrap: later });
    const continued = resultOf(two);

    // The first request to the API double carries the earlier round's turns; the session goes on in the copy, the original unchanged.
    const [request] = two.api.messages();
    assert.match(JSON.stringify(request!.messages), /touch \/tmp\/native-ran/);
    // In another working directory, it repeats the earlier round's last request up to its cache point: the cache serves it.
    assertRepeatsCachedPrefix(request!, bodies.at(-1)!);
    assert.ok(session.mode === 'continued'); // narrows its type
    assert.equal(continued.sessionFile, session.file);
    assert.deepEqual(continued.opinion.session, { file: session.file, mode: 'continued', from, code: null });
    assert.deepEqual(await readFile(from), original);
  },
);

test(
  'a Reviewer on Claude Code whose copy the binary cannot resume opens a new session, the copy left as it was and the reason in the opinion',
  { timeout: remainingMs() },
  async t => {
    const installed = await installation(t);
    const from = join(installed.root, 'r', 'boot-a', 'w-aaaaaa', 'profile', 'sessions', 'earlier.jsonl');
    const broken = await installed.worker('boot-a', 'cccccc');
    const copy = join(broken.sessions, '0b6c4c3e-6f0a-4d47-9a8e-5d7c1f2a3b4c.jsonl');
    await writeFile(copy, 'not a session\n', { mode: 0o600 });
    const run = await launch(t, [{ text: verdict('clean') }], {
      role: 'spec',
      files,
      directory: broken.profile,
      bootstrap: { review: { ...review([]).review, round: 2, session: { mode: 'continued', from, file: copy } } },
    });
    const result = resultOf(run);
    assert.deepEqual([result.status, result.opinion.conclusion], ['completed', 'clean']);
    assert.deepEqual(result.opinion.session, { file: result.sessionFile, mode: 'replaced', from, code: 'SESSION_OPEN_FAILED' });
    assert.notEqual(result.sessionFile, copy);
    assert.equal(await readFile(copy, 'utf8'), 'not a session\n');
  },
);

// The Reviewers of a round run at the same time, each with its own binary; how their workers end does not depend on the role.
const ends = ['an abort its owner asked for', 'its failure', 'an abrupt kill'] as const;
test(`Reviewers on Claude Code running at the same time leave no Claude Code process alive after ${ends.join(', ')}`, { timeout: remainingMs() }, async t => {
  // Each worker waits inside its first read until every other is in its own: then all binaries are alive at once.
  const during: number[][] = [];
  let arrive!: () => void;
  const all = new Promise<void>(resolve => (arrive = resolve));
  const reviewer = (end: (typeof ends)[number], role: 'standards' | 'spec') =>
    launch(t, [read(index), { text: verdict('clean'), model: 'claude-other-model' }, { text: 'never' }], {
      role,
      files,
      bootstrap: review([]),
      async onRead(child, directory) {
        during.push(await claudeCodeProcesses(directory));
        if (during.length === ends.length) arrive();
        await all;
        if (end === 'an abort its owner asked for') {
          child.send({ kind: 'abort' });
          // The abort arrives while the read runs: the read answers only once it ended the binary.
          await untilHolds('the abort ended the binary', async () => (await claudeCodeProcesses(directory)).length === 0);
        }
        if (end === 'an abrupt kill') child.kill('SIGKILL');
      },
    });
  const runs = await Promise.all(ends.map((end, item) => reviewer(end, item % 2 ? 'spec' : 'standards')));
  assert.deepEqual(
    during.map(pids => pids.length),
    ends.map(() => 1),
    runs.map(run => run.output).join(''),
  );
  for (const [item, run] of runs.entries()) {
    const requests = run.api.requests.length;
    await untilHolds('no Claude Code process alive', async () => (await claudeCodeProcesses(run.directory)).length === 0);
    assert.equal(run.api.requests.length, requests, 'no request reached the API after the worker ended');
    // The worker failed on the response after the read's, from another model than the configured one, with the Pi code; an abort or a
    // kill reached the binary while the read ran.
    if (ends[item] === 'its failure') {
      assert.equal(run.code, 1);
      assert.deepEqual(
        run.messages.filter(message => message.kind === 'worker-error' || message.kind === 'worker-result'),
        [{ kind: 'worker-error', code: 'WORKER_MODEL_MISMATCH' }],
      );
    } else assert.equal(run.api.messages().length, 1);
  }
});

// The Pedido de reenvio on Claude Code: a final message that is not an Opinion goes back to the SAME open session as one more user turn, as on
// the Pi, with the same fixed request text. The route is the loopback API double: what the model receives is the request. Which messages are
// refused, the bound of the requests and their charge to the budget are in claude-code-reviewer-session.test.ts.
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const unescapedQuotes = `\`\`\`json\n{"role":"spec","conclusion":"clean","coverage":{"scope":"broad","justification":"skill section "Observações dos Revisores"","examined":["/workspace/checkout/src/a.ts"]},"findings":[],"limitations":[]}\n\`\`\``;
const tooLong = verdict('clean', { coverage: { scope: 'broad', justification: 'x'.repeat(1549), examined: [] } });
/** The user turn the binary added for the last request: what the session was asked, never the conversation it already carries. */
const lastUserTurn = (body: { messages: unknown[] }) => {
  const message = body.messages.at(-1) as { role: string; content: { type: string; text?: string }[] };
  return { role: message.role, text: message.content.map(block => block.text ?? '').join('\n') };
};

test(
  'final messages out of format are sent back on the SAME session, each as a user turn that names its error and never repeats the refused text: a JSON that does not open, then a justification over its limit',
  { timeout: remainingMs() },
  async t => {
    const run = await launch(t, [{ text: unescapedQuotes }, { text: tooLong }, { text: verdict('clean') }], { role: 'spec', files, bootstrap: review([]) });
    assert.equal(run.code, 0, run.output);
    const result = resultOf(run);
    const { opinion } = result;
    assert.deepEqual([result.status, opinion.conclusion, opinion.code], ['completed', 'clean', null]);
    assert.deepEqual(opinion.resubmissions, [
      { code: 'parse', messageSha256: digest(unescapedQuotes) },
      { code: 'limit', messageSha256: digest(tooLong) },
    ]);
    const bodies = run.api.messages();
    assert.equal(bodies.length, 3, 'the first turn and exactly one resubmission turn of the same session for each refused message');
    const parse = lastUserTurn(bodies[1]!);
    assert.equal(parse.role, 'user');
    assert.match(parse.text, /not an Opinion in the required format \(parse\)/);
    assert.match(parse.text, /the JSON does not open: .*at position \d+/, 'the Reviewer is told where its JSON broke');
    assert.match(parse.text, /do not redo the review/);
    assert.doesNotMatch(parse.text, /"role"|"coverage"|"justification"|Observações dos Revisores/, 'the request never repeats the refused text');
    const limit = lastUserTurn(bodies[2]!);
    assert.equal(limit.role, 'user');
    assert.match(limit.text, /coverage\.justification: 1549 characters \(limit 1500 characters\)/);
    assert.doesNotMatch(limit.text, /x{10}/, 'the request never repeats the refused text');
  },
);

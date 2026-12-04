import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { context, launch, modelId } from './claude-code-worker.fixture.js';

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

    // The inventory is exactly the Factory read; the native call was never a tool; the Factory prompt is the system prompt.
    const bodies = run.api.messages();
    assert.equal(bodies.length, 4);
    for (const body of bodies) {
      assert.deepEqual(
        body.tools?.map(item => item.name),
        ['mcp__factory__read'],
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

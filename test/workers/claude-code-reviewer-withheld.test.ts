import assert from 'node:assert/strict';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { reviewInProcess } from './claude-code-harness.fixture.js';

// What the Claude Code binary relays to the Reviewer's model is what its read covers: a result the binary keeps from the model is a failed
// read, never coverage. The binary's own ceiling on a result is proved against the binary in claude-code-result-ceiling.test.ts.
const patchPath = '/artifacts/review/r1/committed.patch';
const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [patchPath], missing: [] };
const files = { [patchPath]: 'first\nsecond\nthird\n' };
const verdict =
  '```json\n' +
  JSON.stringify({
    role: 'spec',
    conclusion: 'clean',
    coverage: { scope: 'broad', justification: 'The whole patch.', examined: [patchPath] },
    findings: [],
    limitations: [],
  }) +
  '\n```';
const pointer = '<persisted-output>\nOutput too large (52.5KB). Full output saved to: /tmp/tool-results/toolu_1_0.json\n\nPreview (first 2KB):\n[]';
const read = (offset?: number, relayed?: string) => ({
  toolUse: { name: 'mcp__factory__read', input: { path: patchPath, ...(offset === undefined ? {} : { offset }) } },
  ...(relayed === undefined ? {} : { relayed }),
});
type Checks = { reads: number; failedReads: unknown[]; requiredNotFullyRead: string[] };

test('a Reviewer session starts the binary with the ceiling on a tool result', { timeout: remainingMs() }, async t => {
  const run = await reviewInProcess(t, [read(), { text: verdict }], { files, review });
  assert.ok(run.harness.options.length > 0);
  for (const options of run.harness.options) assert.equal(options.env?.MAX_MCP_OUTPUT_TOKENS, '100000');
});

test('a read the binary relays whole covers the patch', { timeout: remainingMs() }, async t => {
  const run = await reviewInProcess(t, [read(), { text: verdict }], { files, review });
  const checks = run.result.opinion.hostChecks as Checks;
  assert.deepEqual([checks.failedReads, checks.requiredNotFullyRead, run.result.opinion.conclusion], [[], [], 'clean']);
});

test('a read the binary kept from the model is a failed read and leaves the patch not fully read', { timeout: remainingMs() }, async t => {
  const run = await reviewInProcess(t, [read(undefined, pointer), { text: verdict }], { files, review });
  const checks = run.result.opinion.hostChecks as Checks;
  assert.deepEqual(checks.failedReads, [{ path: patchPath, code: 'READ_RESULT_WITHHELD' }]);
  assert.deepEqual(checks.requiredNotFullyRead, [patchPath]);
  assert.equal(run.result.opinion.conclusion, 'incomplete');
});

test('the binary refusing a result over its ceiling is the same: the window it names is not covered', { timeout: remainingMs() }, async t => {
  const refusal = 'Error: result (122,880 characters) exceeds maximum allowed tokens. Output has been saved to /tmp/tool-results/toolu_1_0.json.';
  const run = await reviewInProcess(t, [read(1, refusal), { text: verdict }], { files, review });
  const checks = run.result.opinion.hostChecks as Checks;
  assert.deepEqual(checks.failedReads, [{ path: patchPath, code: 'READ_RESULT_WITHHELD', offset: 1 }]);
  assert.deepEqual(checks.requiredNotFullyRead, [patchPath]);
});

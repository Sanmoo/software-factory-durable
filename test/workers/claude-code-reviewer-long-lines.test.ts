import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { reviewerReadLineBytes } from '../../src/workers/read-limits.js';
import { reviewInProcess } from './claude-code-harness.fixture.js';
import { capture, caseRepository, diffOptions, git, readWindows } from './long-line-patch.fixture.js';

// A Reviewer on the Claude Code Harness reads a patch of the Case with the real read, observed by the Host as in production. The patch is the
// one the capture program writes, and the raw diff Git prints for the same change is the one that could never be read. The Pi side of the
// same proof is in review-session.test.ts.
const patchPath = '/artifacts/review/r1/committed.patch';
const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [patchPath], missing: [] };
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
const reads = (offsets: number[]) => ({
  toolUses: offsets.map((offset, at) => ({ id: `read-${at}`, name: 'mcp__factory__read', input: { path: patchPath, offset } })),
});

test('a Reviewer on Claude Code reads the committed patch of the Case in full: no required input is left unread', { timeout: remainingMs() }, async t => {
  const f = await caseRepository(t);
  capture(f, 1);
  const patch = await readFile(join(f.artifacts, 'review', 'r1', 'committed.patch'), 'utf8');
  const { offsets, stuckAt } = readWindows(patch);
  assert.equal(stuckAt, null, 'every window of the written patch shows at least one line');
  assert.ok(offsets.length > 3, `${offsets.length} windows: the patch is read by following the continuations`);
  const run = await reviewInProcess(t, [reads(offsets), { text: verdict }], { files: { [patchPath]: patch }, review });
  assert.deepEqual(
    [run.result.opinion.conclusion, run.result.opinion.hostChecks],
    ['clean', { reads: offsets.length, failedReads: [], requiredNotFullyRead: [], downgraded: [], bashCalls: 0 }],
  );
});

test(
  'the diff Git prints for the same change is the defect: its first long line gives no window, so the patch stays not fully read',
  { timeout: remainingMs() },
  async t => {
    const f = await caseRepository(t);
    const raw = git(f.checkout, 'diff', ...diffOptions, f.base, 'HEAD');
    const { offsets, stuckAt } = readWindows(raw);
    assert.ok(stuckAt !== null, 'a window that starts at a line over the limit shows none');
    const run = await reviewInProcess(t, [reads([...offsets, stuckAt + 1, stuckAt + 2]), { text: verdict }], { files: { [patchPath]: raw }, review });
    const refused = run.harness.calls.find(call => JSON.stringify(call.result.content).includes('exceeds'));
    assert.match(JSON.stringify(refused?.result.content), /Line \d+ is \d+(\.\d+)?KB, exceeds 50\.0KB limit/);
    assert.deepEqual(
      [run.result.opinion.conclusion, (run.result.opinion.hostChecks as { requiredNotFullyRead: string[] }).requiredNotFullyRead],
      ['incomplete', [patchPath]],
    );
  },
);

test(
  'the limit the capture breaks lines at is the one of the read: a line of that many bytes is read, one byte more is not',
  { timeout: remainingMs() },
  async t => {
    for (const [bytes, covered] of [
      [reviewerReadLineBytes, true],
      [reviewerReadLineBytes + 1, false],
    ] as const) {
      const text = 'x'.repeat(bytes) + '\ntail\n';
      const run = await reviewInProcess(t, [reads([1, 2]), { text: verdict }], { files: { [patchPath]: text }, review });
      assert.deepEqual(
        (run.result.opinion.hostChecks as { requiredNotFullyRead: string[] }).requiredNotFullyRead,
        covered ? [] : [patchPath],
        `${bytes} bytes in one line`,
      );
    }
  },
);

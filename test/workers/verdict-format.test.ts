import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { composeOpinion } from '../../src/workers/review.js';
import { reviewVerdictFormat, reviewVerdictLimits } from '../../src/contracts/index.js';

// Rules over the reviewer's FINAL message. Fixtures are the two real final assistant texts of the q12-review-v2 run (no secrets).
const input = (role: 'spec' | 'standards', finalText: string) =>
  composeOpinion({
    role,
    invocationId: `${role}-x`,
    status: 'completed',
    finalText,
    sessionFile: null,
    review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] },
    model: { providerId: 'openai', modelId: 'gpt-6-luna' },
    profile: { id: 'p', modelBudget: 'reviewer-v1' },
    host: { reads: 3, failedReads: [], requiredNotFullyRead: [] },
  });
const clean = {
  role: 'spec',
  conclusion: 'clean',
  coverage: { scope: 'broad', justification: 'j', examined: ['/workspace/checkout/a.md'] },
  findings: [],
  limitations: [],
};

test('real-run q12-review-v2 fix: the Spec final message (one fenced json block, checkout-relative examined path) now parses; the Standards prose+block stays invalid', async () => {
  const spec = input('spec', await readFile('test/workers/fixtures/real-run-q12v2-spec-final.txt', 'utf8'));
  assert.deepEqual([spec.conclusion, spec.code], ['clean', null]);
  assert.deepEqual(spec.coverage!.examined, ['/workspace/checkout/docs/factory-smoke.md'], 'relative paths are read as checkout paths');
  const standards = input('standards', await readFile('test/workers/fixtures/real-run-q12v2-standards-final.txt', 'utf8'));
  assert.deepEqual(
    [standards.conclusion, standards.code, standards.findings],
    ['failure', 'REVIEW_VERDICT_INVALID', []],
    'prose around the verdict is never accepted',
  );
});

test('verdict format: a bare object or exactly one fenced block is the whole message; anything else is invalid, never extracted from prose', () => {
  const json = JSON.stringify(clean);
  for (const ok of [json, `  ${json}\n`, '```json\n' + json + '\n```', '\n```\n' + JSON.stringify(clean, null, 2) + '\n```\n'])
    assert.equal(input('spec', ok).conclusion, 'clean', ok);
  for (const bad of [
    'All good, no findings.',
    `Verdict: ${json}`,
    `${json}\nDone.`,
    '```json\n' + json + '\n```\nThanks',
    '```json\n' + json + '\n```\n```json\n' + json + '\n```',
    '```json\n{"role":"spec"}\n```',
    '```json\n' + JSON.stringify({ ...clean, coverage: { ...clean.coverage, examined: ['../etc/passwd'] } }) + '\n```',
  ]) {
    assert.deepEqual([input('spec', bad).conclusion, input('spec', bad).code], ['failure', 'REVIEW_VERDICT_INVALID'], bad);
  }
});

test("reviewer prompt contract: the final message must be ONLY the verdict object, offering only the bases the reviewer's role accepts, with clean and findings examples of that role", () => {
  for (const role of ['standards', 'spec'] as const) {
    const format = reviewVerdictFormat(role);
    assert.match(format, /Your FINAL message must be ONLY the JSON verdict object/);
    assert.match(format, /no prose before or after/);
    const examples = [...format.matchAll(/Example \((clean|with findings)\): (\{.*?\})(?= Example| Paths|$)/g)];
    assert.deepEqual(
      examples.map(match => match[1]),
      ['clean', 'with findings'],
    );
    for (const [, , example] of examples) {
      assert.equal(JSON.parse(example!).role, role, 'the examples follow the reviewer role');
      assert.equal(input(role, example!).code, null, 'the examples themselves parse');
    }
  }
  const standards = reviewVerdictFormat('standards');
  assert.match(standards, /"basis":"rule"\|"heuristic"/);
  assert.match(standards, /basis "requirement" is refused/, 'the Standards reviewer is told requirement is refused');
  assert.doesNotMatch(standards, /"basis":"[^"]*"\|"requirement"|"basis":"requirement"/);
  const spec = reviewVerdictFormat('spec');
  assert.match(spec, /"basis":"requirement"[,}]/);
  assert.doesNotMatch(spec, /"rule"|"heuristic"/);
});

test('a finding whose basis the role does not accept refuses the whole verdict: Standards with requirement, Spec with any other basis', () => {
  const finding = (basis: string) => ({ id: 'S1', basis, reference: 'r', location: { path: '/workspace/checkout/a.ts', line: 1 }, summary: 's' });
  const verdict = (role: 'spec' | 'standards', basis: string) => JSON.stringify({ ...clean, role, conclusion: 'findings', findings: [finding(basis)] });
  assert.equal(input('standards', verdict('standards', 'requirement')).code, 'REVIEW_VERDICT_BASIS_INVALID');
  assert.equal(input('spec', verdict('spec', 'rule')).code, 'REVIEW_VERDICT_BASIS_INVALID');
});

/** A verdict with the field named as in the limits (`findings[].summary`) set to `size` characters or items. */
function sized(field: string, size: number) {
  const verdict = structuredClone({
    ...clean,
    conclusion: 'findings',
    findings: [{ id: 'S1', basis: 'requirement', reference: 'r', location: { path: '/workspace/checkout/a.ts' }, summary: 's' }],
    limitations: [{ code: 'OTHER', detail: 'd' }],
  }) as Record<string, unknown>;
  const keys = field.replace(/\[\]/g, '.0').split('.');
  const parent = keys.slice(0, -1).reduce((at: Record<string, unknown>, key) => at[key] as Record<string, unknown>, verdict);
  const last = keys.at(-1)!;
  const list = Array.isArray(parent[last]) ? (parent[last] as unknown[]) : null;
  if (list) parent[last] = Array.from({ length: size }, () => list[0]);
  else parent[last] = field.endsWith('path') || field === 'coverage.examined[]' ? `/workspace/${'a'.repeat(size - '/workspace/'.length)}` : 'x'.repeat(size);
  return JSON.stringify(verdict);
}

test('the prompt lists each verdict field limit, and the schema accepts that size and refuses one more, naming the field, limit and size', () => {
  const format = reviewVerdictFormat('spec');
  for (const [field, { max, unit }] of Object.entries(reviewVerdictLimits)) {
    assert.ok(format.includes(`${field} at most ${max} ${unit}`), field);
    const accepted = input('spec', sized(field, max));
    assert.equal(accepted.code, null, `${field} at its limit is accepted`);
    const refused = input('spec', sized(field, max + 1));
    const path = field.replace(/\[\]/g, '[0]');
    assert.deepEqual([refused.code, refused.overLimit], ['REVIEW_VERDICT_INVALID', [{ path, limit: max, size: max + 1, unit }]], field);
  }
});

test('a summary over its limit refuses the verdict with the field, its limit and the size received, never its content', () => {
  const refused = input('spec', sized('findings[].summary', 1302));
  assert.deepEqual(refused.overLimit, [{ path: 'findings[0].summary', limit: 800, size: 1302, unit: 'characters' }]);
  assert.doesNotMatch(JSON.stringify(refused), /xxxx/);
});

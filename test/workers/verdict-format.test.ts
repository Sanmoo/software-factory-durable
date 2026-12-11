import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { checkVerdict, composeOpinion, opinionSchema, resubmissionRequest } from '../../src/workers/review.js';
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
  notes: [{ detail: 'd' }],
};
/** The same verdict with no note declared at all. */
const withoutNotes = (({ notes: _notes, ...rest }) => rest)(clean);
/** A recorded opinion as Control reads it back, with the fields an earlier Release wrote (no `notes`). */
const recorded = {
  version: 1,
  role: 'spec',
  round: 1,
  attempt: 1,
  invocationId: 'spec-x',
  reference: { workId: 'w', id: '11111111-2222-4333-8444-555555555555' },
  session: { file: null },
  model: { providerId: 'openai', modelId: 'gpt-6-luna' },
  profile: { id: 'p', modelBudget: 'reviewer-v1' },
  input: { handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] },
  conclusion: 'clean',
  code: null,
  coverage: { scope: 'broad', justification: 'j', examined: [] },
  findings: [],
  limitations: [],
  hostChecks: { reads: 0, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
  finalMessageSha256: null,
  recordedAt: '2026-12-10T00:00:00.000Z',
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

test('a clean verdict that records a note keeps the note and stays clean', () => {
  const opinion = input('spec', JSON.stringify({ ...clean, notes: [{ detail: 'This review is read-only: the build and the scripts were not run.' }] }));
  assert.deepEqual([opinion.conclusion, opinion.code], ['clean', null]);
  assert.deepEqual(opinion.notes, [{ detail: 'This review is read-only: the build and the scripts were not run.' }]);
});

test('a limitation the reviewer could only flag as OTHER becomes a note, after the declared ones, and no longer downgrades the opinion', () => {
  const opinion = input(
    'spec',
    JSON.stringify({ ...clean, notes: [{ detail: 'First note.' }], limitations: [{ code: 'OTHER', detail: 'I did not run the Validations.' }] }),
  );
  assert.deepEqual([opinion.conclusion, opinion.limitations, opinion.hostChecks.downgraded], ['clean', [], []]);
  assert.deepEqual(opinion.notes, [{ detail: 'First note.' }, { detail: 'I did not run the Validations.' }]);
});

test('each real limitation code still makes the opinion incomplete, with the reason and the limitation kept', () => {
  for (const code of ['SOURCE_UNREADABLE', 'TRUNCATION_NOT_OVERCOME', 'CONTEXT_INSUFFICIENT'] as const) {
    const opinion = input('spec', JSON.stringify({ ...withoutNotes, limitations: [{ code, detail: 'd' }] }));
    assert.deepEqual(
      [opinion.conclusion, opinion.hostChecks.downgraded, opinion.limitations],
      ['incomplete', ['REVIEWER_DECLARED_LIMITATION'], [{ code, detail: 'd' }]],
      code,
    );
    assert.equal(opinion.notes, undefined, `${code} is never a note`);
  }
});

test('a verdict without notes is valid, and a note over its limit refuses the verdict with the field and the size', () => {
  const without = input('spec', JSON.stringify(withoutNotes));
  assert.deepEqual([without.conclusion, without.code, without.notes], ['clean', null, undefined]);
  const tooMany = input('spec', sized('notes', reviewVerdictLimits.notes.max + 1));
  assert.deepEqual(
    [tooMany.code, tooMany.overLimit],
    ['REVIEW_VERDICT_INVALID', [{ path: 'notes', limit: reviewVerdictLimits.notes.max, size: reviewVerdictLimits.notes.max + 1, unit: 'items' }]],
  );
  const longest = reviewVerdictLimits['notes[].detail'].max + 1;
  const tooLong = input('spec', sized('notes[].detail', longest));
  assert.deepEqual(
    [tooLong.code, tooLong.overLimit],
    ['REVIEW_VERDICT_INVALID', [{ path: 'notes[0].detail', limit: reviewVerdictLimits['notes[].detail'].max, size: longest, unit: 'characters' }]],
  );
});

test('the observations of the opinion are its notes plus the OTHER limitations, and the opinion limit applies to that whole list', () => {
  const many = reviewVerdictLimits.notes.max;
  const declared = Array.from({ length: many - 1 }, () => ({ detail: 'n' }));
  const atLimit = input('spec', JSON.stringify({ ...withoutNotes, notes: declared, limitations: [{ code: 'OTHER', detail: 'o' }] }));
  assert.deepEqual([atLimit.code, atLimit.conclusion, atLimit.limitations, atLimit.notes?.length], [null, 'clean', [], many]);
  const refused = input(
    'spec',
    JSON.stringify({ ...withoutNotes, notes: Array.from({ length: many }, () => ({ detail: 'n' })), limitations: [{ code: 'OTHER', detail: 'o' }] }),
  );
  assert.deepEqual(
    [refused.code, refused.overLimit],
    ['REVIEW_VERDICT_INVALID', [{ path: 'notes', limit: many, size: many + 1, unit: 'items' }]],
    'an opinion that would carry more observations than its schema accepts is refused, with the field and the size',
  );
});

test('a recorded opinion without notes passes the schema of the opinion, and one with notes carries them', () => {
  assert.equal(opinionSchema.safeParse(recorded).success, true, 'an opinion of an earlier Release stays readable');
  assert.deepEqual(opinionSchema.parse(recorded).notes, undefined);
  assert.deepEqual(opinionSchema.parse({ ...recorded, notes: [{ detail: 'n' }] }).notes, [{ detail: 'n' }]);
  assert.equal(opinionSchema.safeParse({ ...recorded, notes: [{ code: 'OTHER', detail: 'n' }] }).success, false, 'a note is only a text');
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
    limitations: [{ code: 'SOURCE_UNREADABLE', detail: 'd' }],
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

test('the check of the final message names each refusal: format, parse with its position, schema with path and rule, limit with field, size and unit', () => {
  const accepted = checkVerdict(JSON.stringify(clean));
  assert.equal(accepted.success, true);
  assert.deepEqual(accepted.success && accepted.verdict.conclusion, 'clean');

  const notJson = checkVerdict('All good, no findings.');
  assert.deepEqual(!notJson.success && notJson.refusal.code, 'format');
  assert.match(!notJson.success ? notJson.refusal.description : '', /is not one JSON object/);

  const truncated = checkVerdict(
    `{"role":"spec","conclusion":"clean","coverage":{"scope":"broad","justification":"j","examined":["/workspace/checkout/a.md"]},"findings":[],"limitations":[]`,
  );
  assert.deepEqual(!truncated.success && truncated.refusal.code, 'parse');
  assert.match(!truncated.success ? truncated.refusal.description : '', /does not open: .*at position \d+/);

  const unescaped = checkVerdict(
    '```json\n{"role":"spec","conclusion":"clean","coverage":{"scope":"broad","justification":"the "Reviewer notes" fact","examined":["/workspace/checkout/a.md"]},"findings":[],"limitations":[]}\n```',
  );
  assert.deepEqual(!unescaped.success && unescaped.refusal.code, 'parse');
  assert.match(!unescaped.success ? unescaped.refusal.description : '', /at position \d+/);

  const schema = checkVerdict(JSON.stringify({ ...clean, coverage: { ...clean.coverage, scope: 'partial' } }));
  assert.deepEqual(!schema.success && schema.refusal.code, 'schema');
  assert.match(!schema.success ? schema.refusal.description : '', /coverage\.scope: invalid_value/);

  const limited = checkVerdict(JSON.stringify({ ...clean, coverage: { ...clean.coverage, justification: 'x'.repeat(1549) } }));
  assert.deepEqual(!limited.success && limited.refusal.code, 'limit');
  assert.match(!limited.success ? limited.refusal.description : '', /coverage\.justification: 1549 characters \(limit 1500 characters\)/);
});

test('the resubmission request carries the error and asks only for the whole Opinion again, never the refused text', () => {
  const marker = 'REFUSED-MESSAGE-MARKER';
  const broken = '```json\n{"role":"spec","conclusion":"clean","coverage":{"scope":"broad","justification":"' + marker + '\n```';
  const check = checkVerdict(broken);
  assert.ok(!check.success);
  const request = resubmissionRequest(check.refusal);
  assert.match(request, /not an Opinion in the required format \(parse\)/, 'the error class travels with the request');
  assert.match(request, /at position \d+/, 'so does the position of the parse error');
  assert.doesNotMatch(request, new RegExp(marker), 'never the refused text');
  assert.match(request, /do not redo the review/);
  assert.match(request, /ONLY the whole Opinion again/);
  assert.doesNotMatch(request, /```/, 'the request never repeats the whole refused block');
  // The engine quotes a fragment of the input back in some of its messages (`Unexpected token 'c', ..."nclusion":clean}" is not valid JSON`).
  const excerpt = checkVerdict('{"role":"spec","conclusion":clean}');
  assert.ok(!excerpt.success);
  assert.doesNotMatch(resubmissionRequest(excerpt.refusal), /nclusion|conclusion|"role"/, 'no fragment of the refused text reaches the request');
});

test('an Opinion records the resubmission requests of its attempt, and one without them stays exactly as today', () => {
  const message = (text: string) => `\`\`\`json\n${text}\n\`\`\``;
  const resubmissions = [{ code: 'parse' as const, messageSha256: 'a'.repeat(64) }];
  const composed = composeOpinion({
    role: 'spec',
    invocationId: 'spec-x',
    status: 'completed',
    finalText: message(JSON.stringify(clean)),
    sessionFile: null,
    review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] },
    model: { providerId: 'openai', modelId: 'gpt-6-luna' },
    profile: { id: 'p', modelBudget: 'reviewer-v1' },
    host: { reads: 1, failedReads: [], requiredNotFullyRead: [] },
    resubmissions,
  });
  assert.deepEqual([composed.conclusion, composed.code, composed.resubmissions], ['clean', null, resubmissions]);
  assert.equal('resubmissions' in input('spec', message(JSON.stringify(clean))), false, 'no resubmission, no field');
  const failed = composeOpinion({
    role: 'spec',
    invocationId: 'spec-x',
    status: 'completed',
    finalText: 'no verdict at all',
    sessionFile: null,
    review: { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] },
    model: { providerId: 'openai', modelId: 'gpt-6-luna' },
    profile: { id: 'p', modelBudget: 'reviewer-v1' },
    host: { reads: 1, failedReads: [], requiredNotFullyRead: [] },
    resubmissions,
  });
  assert.deepEqual([failed.conclusion, failed.code, failed.resubmissions], ['failure', 'REVIEW_VERDICT_INVALID', resubmissions]);
});

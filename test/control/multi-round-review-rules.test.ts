import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyCapture,
  deliveryPrompt,
  exemptionPrompt,
  inheritedFindings,
  inheritedRounds,
  mergeCommitCapture,
  planReviews,
  refusalPrompt,
  verifyExecution,
} from '../../src/control/rules/review.js';
import type { HandoffDeclarations } from '../../src/contracts/index.js';
import type { ExecutionView, ReviewRoundView } from '../../src/control/types.js';
import { exempt, gate, identity, opinion, questions, reviewer, round, sources, summary, verify, type RoundInput } from './review-rounds-fixture.js';

// Rules level (R): pure functions over canonical types: when a new round is needed, and Control's end-of-Execution verification.

test('a changed content or context needs a new round; unchanged content and a commit holding exactly the reviewed content do not', () => {
  const reviewed = [round(1)];
  assert.deepEqual(
    classifyCapture({ summary: summary(2, { sha256: '8'.repeat(64) }), identity: identity(), rounds: reviewed }),
    { kind: 'review' },
    'content changed',
  );
  const unchanged = classifyCapture({ summary: summary(2), identity: identity(), rounds: reviewed });
  assert.deepEqual(unchanged, {
    kind: 'exemption',
    exemption: { kind: 'unchanged', reviewedRound: 1, head: 'b'.repeat(40), reviewedHead: 'b'.repeat(40), contentSha256: '7'.repeat(64) },
  });
  const commit = classifyCapture({ summary: summary(2, { clean: true, headMatches: true }, { head: 'd'.repeat(40) }), identity: identity(), rounds: reviewed });
  assert.equal(commit.kind === 'exemption' && commit.exemption.kind, 'identical-commit');
  assert.equal(
    classifyCapture({ summary: summary(2, { clean: false, headMatches: true }, { head: 'd'.repeat(40) }), identity: identity(), rounds: reviewed }).kind,
    'review',
    'not clean: not proven',
  );
  assert.equal(
    classifyCapture({ summary: summary(2, { clean: true, headMatches: false }, { head: 'd'.repeat(40) }), identity: identity(), rounds: reviewed }).kind,
    'review',
    'HEAD does not hold it',
  );
  // Context changes: request/instructions version, rebase (merge-base), unknown or inconsistent host identity, an earlier capture format.
  assert.equal(
    classifyCapture({
      summary: summary(2, {}, { spec: { version: 'v2', sources: '/artifacts/spec/v2/sources.json', sha256: '9'.repeat(64) } }),
      identity: identity(),
      rounds: reviewed,
    }).kind,
    'review',
  );
  assert.equal(classifyCapture({ summary: summary(2, {}, { mergeBase: 'e'.repeat(40) }), identity: identity(), rounds: reviewed }).kind, 'review');
  assert.equal(classifyCapture({ summary: summary(2), identity: identity(false), rounds: reviewed }).kind, 'review');
  assert.equal(classifyCapture({ summary: summary(2), identity: { status: 'unavailable', code: 'X' }, rounds: reviewed }).kind, 'review');
  const { content: _content, ...legacy } = summary(2);
  assert.equal(classifyCapture({ summary: legacy, identity: identity(), rounds: reviewed }).kind, 'review');
  // An old approval is never reused automatically: an incomplete or not applicable reviewed round always needs a new round.
  assert.equal(classifyCapture({ summary: summary(2), identity: identity(), rounds: [{ ...round(1), conclusion: 'incomplete' }] }).kind, 'review');
  assert.equal(classifyCapture({ summary: summary(2), identity: identity(), rounds: [{ ...round(1), applicability: 'invalidated' }] }).kind, 'review');
  assert.equal(classifyCapture({ summary: summary(1), identity: identity(), rounds: [] }).kind, 'review');
  // An exemption compares with the latest REVIEWED round, not with an intermediate exemption.
  const later = classifyCapture({
    summary: summary(3, { clean: true, headMatches: true }, { head: 'd'.repeat(40) }),
    identity: identity(),
    rounds: [round(1), exempt(2, 'unchanged', 1)],
  });
  assert.equal(later.kind === 'exemption' && later.exemption.reviewedRound, 1);
  assert.match(
    exemptionPrompt({ round: 3, exemption: (later as { exemption: NonNullable<ReviewRoundView['exemption']> }).exemption, conclusion: 'clean' }),
    /holds exactly the content reviewed in round 1/,
  );
});

test("a new round continues the same role's previous session when known; the Builder is told to hand off again with treatments and gates", () => {
  const [standards, spec] = planReviews({
    executionId: 'e',
    round: 2,
    attempt: 1,
    handoff: summary(2),
    previousSessions: { standards: '/run/w-a/profile/sessions/s.jsonl', spec: null },
  });
  assert.equal(standards!.review.continueFrom, '/run/w-a/profile/sessions/s.jsonl');
  assert.equal('continueFrom' in spec!.review, false);
  const prompt = deliveryPrompt({
    round: 1,
    conclusion: 'findings',
    applicability: 'current',
    reasons: [],
    multi: true,
    reviewers: { standards: { opinion: opinion('standards', 1, ['H1']), failure: null }, spec: { opinion: null, failure: { code: 'REVIEWER_UNAVAILABLE' } } },
  });
  assert.match(prompt, /call handoff again, alone, with `treatments` for EVERY finding listed above for round 1/);
  assert.match(prompt, /a reviewer without findings gets NO treatment, never a placeholder/, 'real-run regression q13-rounds-v3');
  assert.match(prompt, /ask_user/);
  assert.doesNotMatch(prompt, /Do not call handoff again/);
});

test('a fixed finding reviewed again, a non-adopted one justified, the declared gates recorded and an identical commit verify', () => {
  const rounds = [
    round(1, { findings: { spec: ['S1'], standards: ['H1'] } }),
    round(2, {
      content: '8',
      declarations: {
        treatments: [
          { round: 1, role: 'spec', findingId: 'S1', outcome: 'fixed', justification: 'Added it.', evidence: null, authorization: null },
          {
            round: 1,
            role: 'standards',
            findingId: 'H1',
            outcome: 'not-adopted',
            justification: 'Heuristic; the Ticket names the file.',
            evidence: null,
            authorization: { kind: 'preserved-source', reference: '/artifacts/spec/v1/ticket.json#body' },
          },
        ],
        gates: [gate('docs', 'passed')],
      },
    }),
    exempt(3, 'identical-commit', 2, { content: '8', head: 'd', clean: true, closing: true }),
  ];
  const result = verify(rounds);
  assert.deepEqual(result.reasons, []);
  assert.equal(result.status, 'verified');
  assert.deepEqual([result.reviewedRound, result.finalRound, result.applicability.kind, result.applicability.head], [2, 3, 'identical-commit', 'd'.repeat(40)]);
  assert.deepEqual(
    result.treatments.map(item => [item.round, item.role, item.findingId, item.outcome]),
    [
      [1, 'standards', 'H1', 'not-adopted'],
      [1, 'spec', 'S1', 'fixed'],
    ],
  );
  assert.deepEqual(result.gates, [{ id: 'docs', outcome: 'passed', reason: null, requiredCheck: null }]);
});

test('untreated findings, a fix never reviewed and uncorrelated authorizations are recorded in the items; only an unknown finding is a reason', () => {
  const declared = (treatments: HandoffDeclarations['treatments']) => ({ treatments, gates: [gate('docs', 'passed')] });
  const fix = (findingId: string, extra: object = {}) => ({
    round: 1,
    role: 'spec' as const,
    findingId,
    outcome: 'fixed' as const,
    justification: 'j',
    evidence: null,
    authorization: null,
    ...extra,
  });
  const result = verify([
    round(1, { findings: { spec: ['S1', 'S2', 'S3'] } }),
    exempt(2, 'unchanged', 1, {
      declarations: declared([
        fix('S1'),
        fix('S9'),
        { ...fix('S3'), outcome: 'not-adopted', authorization: { kind: 'question', questionId: '33333333-2222-4333-8444-555555555555' } },
      ]),
    }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.equal(result.status, 'not-verified');
  assert.deepEqual(result.reasons, ['TREATMENT_UNKNOWN_FINDING:1/spec/S9']);
  assert.deepEqual(
    result.treatments.map(item => [item.findingId, item.outcome, item.divergences]),
    [
      ['S1', 'fixed', ['fix-not-reviewed']],
      ['S2', 'missing', []],
      ['S3', 'not-adopted', ['authorization-not-correlated']],
    ],
  );
  const withoutUnknown = verify([
    round(1, { findings: { spec: ['S1', 'S2', 'S3'] } }),
    exempt(2, 'unchanged', 1, {
      declarations: declared([
        fix('S1'),
        { ...fix('S3'), outcome: 'not-adopted', authorization: { kind: 'question', questionId: '33333333-2222-4333-8444-555555555555' } },
      ]),
    }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([withoutUnknown.status, withoutUnknown.reasons], ['verified', []], 'the divergences alone never block');
});

test('the Builder decides alone not to adopt a finding of any basis; a cited authorization that does not match is a divergence', () => {
  const declared = (treatments: HandoffDeclarations['treatments']) => ({ treatments, gates: [gate('docs', 'passed')] });
  const finding = (id: string) => ({
    round: 1,
    role: 'spec' as const,
    findingId: id,
    outcome: 'not-adopted' as const,
    justification: 'The Ticket does not require it.',
    evidence: null,
    authorization: null,
  });
  // Requirement finding, no authorization: verified, the justification alone stands, without a Question.
  let result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    exempt(2, 'unchanged', 1, { declarations: declared([finding('S1')]) }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons, result.treatments[0]!.divergences], ['verified', [], []]);
  // An answered Question of THIS Work, when the Builder chose to consult the operator, and a listed preserved source both correlate.
  result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    exempt(2, 'unchanged', 1, {
      declarations: declared([{ ...finding('S1'), authorization: { kind: 'question', questionId: '22222222-2222-4333-8444-555555555555' } }]),
    }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons], ['verified', []]);
  result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    exempt(2, 'unchanged', 1, {
      declarations: declared([{ ...finding('S1'), authorization: { kind: 'preserved-source', reference: '/artifacts/spec/v1/ticket.json#body' } }]),
    }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons, result.treatments[0]!.divergences], ['verified', [], []]);
  // A heuristic finding (Standards) keeps justification-only.
  result = verify([
    round(1, { findings: { standards: ['H1'] } }),
    exempt(2, 'unchanged', 1, { declarations: declared([{ ...finding('H1'), role: 'standards' }]) }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons], ['verified', []]);
});

test("a preserved-source authorization only counts when the file exists and is listed in that version's sources.json", () => {
  const unlisted = { kind: 'preserved-source' as const, reference: '/artifacts/spec/v1/not-listed.md#body' };
  const result = verify([
    round(1, { findings: { standards: ['H1'] } }),
    exempt(2, 'unchanged', 1, {
      declarations: {
        treatments: [
          { round: 1, role: 'standards', findingId: 'H1', outcome: 'not-adopted', justification: 'Heuristic.', evidence: null, authorization: unlisted },
        ],
        gates: [gate('docs', 'passed')],
      },
    }),
    exempt(3, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons, result.treatments[0]!.divergences], ['verified', [], ['authorization-not-correlated']]);
});

test('a fix is only reviewed by a different-content round AFTER its treatment was declared', () => {
  const fix = { round: 1, role: 'spec' as const, findingId: 'S1', outcome: 'fixed' as const, justification: 'Added it.', evidence: null, authorization: null };
  // r2 reviewed changed content but BEFORE the treatment was declared (r3): the fix is not reviewed.
  let result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    round(2, { content: '8' }),
    exempt(3, 'unchanged', 2, { declarations: { treatments: [fix], gates: [gate('docs', 'passed')] } }),
    exempt(4, 'unchanged', 2, { closing: true }),
  ]);
  assert.deepEqual([result.reasons, result.treatments[0]!.divergences], [[], ['fix-not-reviewed']]);
  // A review of the changed content AFTER the treatment declaration satisfies it.
  result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    exempt(2, 'unchanged', 1, { declarations: { treatments: [fix], gates: [gate('docs', 'passed')] } }),
    round(3, { content: '8' }),
    exempt(4, 'unchanged', 2, { closing: true }),
  ]);
  assert.deepEqual(result.treatments[0]!.divergences, []);
  // A finding raised on content its round did not capture: no review can prove a change of it.
  const uncaptured = round(1, { findings: { spec: ['S1'] } });
  result = verify([
    { ...uncaptured, handoff: { ...uncaptured.handoff, summary: null } },
    exempt(2, 'unchanged', 1, { declarations: { treatments: [fix], gates: [gate('docs', 'passed')] } }),
    round(3, { content: '8' }),
    exempt(4, 'unchanged', 2, { closing: true }),
  ]);
  assert.deepEqual(result.treatments[0]!.divergences, ['fix-not-reviewed']);
});

test('only the findings of review rounds are owed a treatment; an exemption round reviews nothing', () => {
  const exemption = exempt(2, 'unchanged', 1, { closing: true, declarations: { gates: [gate('docs', 'passed')] } });
  const result = verify([round(1), { ...exemption, reviewers: round(2, { findings: { spec: ['S9'] } }).reviewers }]);
  assert.deepEqual(result.treatments, []);
});

test('a fix declared and reviewed by the SAME capture is reviewed after the declaration; a later restatement does not move it', () => {
  const fix = { round: 1, role: 'spec' as const, findingId: 'S1', outcome: 'fixed' as const, justification: 'Added it.', evidence: null, authorization: null };
  // The declaring capture starts the round that reviews the changed content, so equality (>=) is still after the declaration.
  let result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    round(2, { content: '8', declarations: { treatments: [fix], gates: [gate('docs', 'passed')] } }),
    exempt(3, 'unchanged', 2, { content: '8', closing: true }),
  ]);
  assert.deepEqual([result.status, result.treatments[0]!.divergences], ['verified', []], 'the review of the declaring capture qualifies');
  // Round 2 declares the fix; round 3 is a later different-content review. A restatement in round 4 must not delay the declaration.
  result = verify([
    round(1, { findings: { spec: ['S1'] } }),
    round(2, { content: '8', declarations: { treatments: [fix], gates: [gate('docs', 'passed')] } }),
    round(3, { content: '9' }),
    exempt(4, 'unchanged', 3, { content: '9', declarations: { treatments: [fix], gates: [gate('docs', 'passed')] }, closing: true }),
  ]);
  assert.deepEqual([result.status, result.treatments[0]!.divergences], ['verified', []], 'the first declaration fixes when the treatment happened');
});

test('a gate the Builder declares failed or not run is recorded with its reason and never blocks the verification', () => {
  const result = verify([
    round(1, {
      declarations: {
        gates: [
          gate('lint', 'failed', { reason: 'two lint errors I did not fix' }),
          gate('e2e', 'not-run', { reason: 'the scenario needs a browser the sandbox does not have' }),
          gate('test', 'passed'),
          gate('ci', 'not-run', { requiredCheck: 'ci/build', reason: 'the job runs on GitHub only' }),
        ],
      },
    }),
    exempt(2, 'unchanged', 1, { closing: true }),
  ]);
  assert.deepEqual([result.status, result.reasons], ['verified', []], 'a declared failure or a gate not run never makes the Execution unverified');
  assert.deepEqual(result.gates, [
    { id: 'lint', outcome: 'failed', reason: 'two lint errors I did not fix', requiredCheck: null },
    { id: 'e2e', outcome: 'not-run', reason: 'the scenario needs a browser the sandbox does not have', requiredCheck: null },
    { id: 'test', outcome: 'passed', reason: null, requiredCheck: null },
    { id: 'ci', outcome: 'not-run', reason: 'the job runs on GitHub only', requiredCheck: 'ci/build' },
  ]);
  assert.deepEqual(result.requiredChecks, ['ci/build'], 'the GitHub required check stays observed by the GitHub readiness');
});

test('content changed after the reviewed round, a missing closing capture or a failed reviewer never verify; no declared gate is no reason', () => {
  const gates = { gates: [gate('docs', 'passed')] };
  assert.deepEqual(verify([round(1, { declarations: gates }), round(2, { kind: 'exemption', content: '8', closing: true })]).reasons, ['REVIEW_NOT_CURRENT']);
  assert.deepEqual(verify([round(1, { declarations: gates })]).reasons, ['CONTENT_AFTER_LAST_CAPTURE_UNKNOWN']);
  assert.deepEqual(verify([round(1, { declarations: gates, closing: true })]).reasons, [], 'a closing capture reviewed by its own round');
  const failed = round(1, { declarations: gates, closing: true, conclusion: 'incomplete' });
  failed.reviewers.spec = reviewer('spec', 1, null);
  assert.deepEqual(verify([failed]).reasons, ['SPEC_OPINION_MISSING', 'REVIEW_INCOMPLETE']);
  assert.deepEqual(
    verify([round(1, { closing: true })]).reasons,
    [],
    'a delivery without declared gates verifies: quality is the project quality gate and the human review of the PR',
  );
  assert.deepEqual(verify([]).reasons, ['NO_REVIEW_ROUND']);
  const foreign = round(1, { declarations: gates, closing: true });
  foreign.reviewers.standards.opinion = {
    ...foreign.reviewers.standards.opinion!,
    input: { ...foreign.reviewers.standards.opinion!.input, handoffIndexSha256: 'f'.repeat(64) },
  };
  assert.deepEqual(verify([foreign]).reasons, ['STANDARDS_OPINION_NOT_CORRELATED']);
});

test('initial, continuation and recovery prompts all keep `review-rounds=multi` only when rounds are composed', async () => {
  const { continuationPrompt, initialPrompt } = await import('../../src/control/rules/continuation.js');
  const { recoveryPrompt } = await import('../../src/control/rules/questions.js');
  const base = {
    ticketUrl: 'https://github.com/acme/project/issues/3',
    repository: 'acme/project',
    base: 'main',
    baseCommit: 'a'.repeat(40),
    branch: 'factory/3-abc',
    checkout: '/workspace/checkout',
    workId: 'w',
    executionId: 'e2',
  };
  const initial = (reviewRounds: boolean) => initialPrompt({ ...base, reviews: true, scopeUpdates: [], reviewRounds });
  assert.match(initial(true), /^\/implement \S+ .* reviews=factory-handoff review-rounds=multi$/);
  assert.doesNotMatch(initial(false), /review-rounds=multi/);
  const continued = (reviewRounds: boolean) => {
    const value = continuationPrompt({
      executionId: 'e2',
      previousExecutionId: 'e1',
      skillDirectory: '/artifacts/factory/skill-pack/p',
      answer: { questionId: 'q1', text: 'Use docs/a.md', author: 'Sanmoo', origin: 'github-comment' },
      scopeUpdates: [],
      reviewRounds,
    });
    return value.kind === 'prompt' ? value.prompt : '';
  };
  assert.match(continued(true), /^continue\n[\s\S]*\nExecution context: reviews=factory-handoff review-rounds=multi\n/);
  assert.doesNotMatch(continued(false), /review-rounds=multi/);
  const recovered = (reviewRounds: boolean) =>
    recoveryPrompt({
      ...base,
      skillDirectory: '/artifacts/factory/skill-pack/p',
      previousExecutionId: 'e1',
      question: null,
      answer: { text: 'docs/a.md', author: 'Sanmoo', origin: 'github-comment' },
      replacement: { reason: 'SESSION_LOST' },
      reviewRounds,
    });
  assert.match(recovered(true), /previous-execution=e1 reviews=factory-handoff review-rounds=multi\n/);
  assert.doesNotMatch(recovered(false), /review-rounds=multi/);
});

test('an Execution inherits the delivered review rounds of the predecessors it continues after a Question', () => {
  type Earlier = Pick<ExecutionView, 'executionId' | 'request' | 'end' | 'review'>;
  const delivered = (number: number, findings: RoundInput['findings'] = {}) => ({
    ...round(number, { findings }),
    delivery: { requestedAt: 'now', outcome: 'delivered' as const, code: null, promptSha256: 'p' },
  });
  const execution = (executionId: string, previous: string | null, outcome: string | null, rounds: ReviewRoundView[]): Earlier => ({
    executionId,
    request: {
      resume: previous ? { previousExecutionId: previous, questionId: null, answerSha256: null, reason: 'QUESTION_ANSWERED' } : null,
    } as unknown as ExecutionView['request'],
    end: outcome ? ({ outcome } as NonNullable<ExecutionView['end']>) : null,
    review: { rounds } as NonNullable<ExecutionView['review']>,
  });
  const a = execution('a', null, 'completed', [delivered(1, { spec: ['S9'] })]);
  const b = execution('b', 'a', 'question', [
    delivered(2, { spec: ['S1'] }),
    round(3, { findings: { spec: ['S2'] } }),
    { ...delivered(4), kind: 'exemption' as const },
  ]);
  const c = execution('c', 'b', 'question', [delivered(5, { standards: ['T1'] })]);
  const d = execution('d', 'c', null, []);
  const inherited = inheritedRounds(d, [a, b, c]);
  assert.deepEqual(
    inherited.map(item => item.round),
    [2, 5],
    'transitive over Questions; undelivered and exemption rounds and the completed Execution are not inherited',
  );
  assert.deepEqual(inheritedFindings(inherited), [
    { round: 2, standards: [], spec: ['S1'] },
    { round: 5, standards: ['T1'], spec: [] },
  ]);
  assert.deepEqual(inheritedRounds(execution('e', null, null, []), [a, b]), [], 'no resume: nothing inherited');
  assert.deepEqual(inheritedRounds(execution('f', 'a', null, []), [a]), [], 'a completed predecessor was verified on its own');
  assert.deepEqual(inheritedRounds(execution('g', 'g', null, []), [a]), [], 'a self reference ends the chain');
});

test('a declared treatment of an inherited finding is known and validated; an untreated inherited finding is not owed', () => {
  const inherited = [round(4, { findings: { spec: ['S1'] } })];
  const declarations = (treatments: HandoffDeclarations['treatments']) => ({ gates: [gate('docs', 'passed')], treatments });
  const authorized = {
    round: 4,
    role: 'spec' as const,
    findingId: 'S1',
    outcome: 'not-adopted' as const,
    justification: 'j',
    evidence: null,
    authorization: { kind: 'question' as const, questionId: '22222222-2222-4333-8444-555555555555' },
  };
  const own = (treatments: HandoffDeclarations['treatments']) => [
    round(5, { content: '8', declarations: declarations(treatments) }),
    round(6, {
      content: '8',
      closing: true,
      kind: 'exemption',
      exemption: { kind: 'unchanged', reviewedRound: 5, head: 'b'.repeat(40), reviewedHead: 'b'.repeat(40), contentSha256: '8'.repeat(64) },
    }),
  ];
  const run = (rounds: ReviewRoundView[], with_: ReviewRoundView[] | undefined) =>
    verifyExecution({
      at: 'now',
      workId: 'w',
      rounds,
      ...(with_ ? { inherited: with_ } : {}),
      question: id => questions[id] ?? null,
      source: reference => sources.has(reference.split('#')[0]!),
    });
  const treated = run(own([authorized]), inherited);
  assert.deepEqual([treated.status, treated.reasons], ['verified', []]);
  assert.deepEqual(treated.treatments, [
    { round: 4, role: 'spec', findingId: 'S1', outcome: 'not-adopted', basis: 'requirement', summary: 's', justification: 'j', divergences: [] },
  ]);
  assert.deepEqual(
    run(own([authorized]), undefined).reasons,
    ['TREATMENT_UNKNOWN_FINDING:4/spec/S1'],
    'without the inherited round the treatment is unknown (the defect)',
  );
  assert.deepEqual([run(own([]), inherited).status, run(own([]), inherited).treatments], ['verified', []], 'not owed: round 5 reviewed the content again');
  const unauthorized = run(own([{ ...authorized, authorization: { kind: 'question', questionId: 'unknown' } }]), inherited);
  assert.deepEqual(
    [unauthorized.status, unauthorized.reasons, unauthorized.treatments[0]!.divergences],
    ['verified', [], ['authorization-not-correlated']],
    'still judged: its divergence is recorded',
  );
  assert.deepEqual(run(own([{ ...authorized, findingId: 'S2' }]), inherited).reasons, ['TREATMENT_UNKNOWN_FINDING:4/spec/S2']);
});

const merge = '7'.repeat(40);
const rebase = { state: 'complete' as const, value: ['rebase' as const] };
/** A capture whose own range holds `merge`, in a repository that accepts only rebase, with nothing that exempts it. */
const mergeCapture = (input: Partial<Parameters<typeof mergeCommitCapture>[0]> = {}) =>
  mergeCommitCapture({
    summary: summary(1, {}, { merges: [merge] }),
    methods: rebase,
    human: false,
    verified: [],
    rounds: [],
    last: false,
    ...input,
  });

test('a capture whose own range holds a merge commit, in a repository that accepts only rebase, goes back to the Builder before any reviewer', () => {
  assert.deepEqual(mergeCapture(), { kind: 'refusal', refusal: { code: 'MERGE_COMMIT_REBASE_ONLY', head: 'b'.repeat(40), merges: [merge] } });
  assert.deepEqual(mergeCapture({ rounds: [round(1)] })?.kind, 'refusal', 'an earlier reviewed round does not use the refusal');
});

test('the merge commit refusal is never made without a merge commit, with methods that are not only rebase, over a human commit, twice, last, or over a verified head', () => {
  const kept = {
    'no merge commit': mergeCapture({ summary: summary(1, {}, { merges: [] }) }),
    'a capture of an earlier Factory version': mergeCapture({ summary: summary(1) }),
    'unknown methods': mergeCapture({ methods: { state: 'unknown', code: 'MERGE_METHODS_NOT_READ', nextStep: 'read them' } }),
    'methods never read': mergeCapture({ methods: undefined }),
    'merge commit accepted': mergeCapture({ methods: { state: 'complete', value: ['merge', 'rebase'] } }),
    'squash accepted': mergeCapture({ methods: { state: 'complete', value: ['squash', 'rebase'] } }),
    'no method': mergeCapture({ methods: { state: 'complete', value: [] } }),
    'a human commit': mergeCapture({ human: true }),
    'a reconciliation capture': mergeCapture({ summary: summary(1, {}, { merges: [merge], preserved: { commit: '1'.repeat(40), ancestor: true } }) }),
    'already refused in this Execution': mergeCapture({ rounds: [round(1), { ...round(2), kind: 'refusal' }] }),
    'the last capture of the activation': mergeCapture({ last: true }),
    'a head the Work verified or published': mergeCapture({ verified: ['c'.repeat(40), 'b'.repeat(40)] }),
  };
  assert.deepEqual(
    Object.entries(kept).filter(([, refusal]) => refusal !== null),
    [],
  );
});

test('the refusal prompt names the head, the merge commits and the base, asks for a rebase and a new handoff, and says it is returned once', () => {
  const prompt = refusalPrompt({
    round: 3,
    base: 'main',
    refusal: { code: 'MERGE_COMMIT_REBASE_ONLY', head: 'b'.repeat(40), merges: [merge, '8'.repeat(40)] },
  });
  assert.match(prompt, /^FACTORY REVIEW — capture 3: no reviewer ran and nothing was verified or published: MERGE_COMMIT_REBASE_ONLY: /);
  assert.ok(prompt.includes(`${'b'.repeat(40)} holds the merge commit(s) ${merge}, ${'8'.repeat(40)} in the Work's own range over main: `), prompt);
  assert.match(prompt, /accepts only rebase, and a rebase-merge drops a merge commit/);
  assert.match(prompt, /Redo the update of the Work branch over its base by rebase/);
  assert.match(prompt, /Then call handoff again\.\nThis refusal is returned once in this Execution: the next capture is reviewed as usual/);
});

test('a refused capture is neither a reviewed round nor the content verified: the Execution stands on the rounds after it', () => {
  const refused: ReviewRoundView = { ...round(1, { head: '6' }), kind: 'refusal', conclusion: null, applicability: null };
  const result = verify([refused, round(2, { declarations: { gates: [gate('test-ci', 'passed')] } }), exempt(3, 'unchanged', 2, { closing: true })]);
  assert.deepEqual([result.status, result.reasons, result.reviewedRound], ['verified', [], 2]);
  assert.deepEqual(verify([round(1), { ...refused, round: 2, closing: true }]).reasons, ['REVIEW_NOT_CURRENT'], 'a refusal is never the content verified');
});

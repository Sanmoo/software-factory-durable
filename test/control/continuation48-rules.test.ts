import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { CheckoutFingerprint, GateEvidence } from '../../src/contracts/index.js';
import {
  budgetEndProgress,
  builderBudgetPolicy,
  originProgress,
  reviewerBudgetPolicy,
  stateSummary,
  summaryLimits,
} from '../../src/control/rules/budget-continuation.js';
import { chargeDecision, counterOf, exhaustionImpediment, initialBudget } from '../../src/control/rules/budget.js';
import { classifyInterruption, interruptionRecoveryPrompt } from '../../src/control/rules/recovery.js';
import type { WorkBudget } from '../../src/control/types.js';

// Ticket 48 (pure rules): progress from the Host's fingerprints only, the continuation counter, the bounded summary and answered Questions.

const observed = (patch: Partial<Extract<CheckoutFingerprint, { status: 'observed' }>> = {}): CheckoutFingerprint => ({
  status: 'observed',
  head: 'ref: refs/heads/factory/3-x',
  ref: 'a'.repeat(40),
  git: 'g1',
  tree: 't1',
  entries: 3,
  observedAt: '2026-11-19T10:00:00.000Z',
  ...patch,
});

test('ticket 48: progress = new commits or a changed checkout between the Host fingerprints; anything not observed is unknown, never assumed', () => {
  assert.deepEqual(budgetEndProgress(observed(), observed()), { kind: 'none' });
  assert.deepEqual(budgetEndProgress(observed(), observed({ ref: 'b'.repeat(40), git: 'g2' })), { kind: 'progress', commits: true, checkout: true });
  assert.deepEqual(budgetEndProgress(observed(), observed({ tree: 't2' })), { kind: 'progress', commits: false, checkout: true }, 'uncommitted edits count');
  assert.deepEqual(budgetEndProgress(observed(), observed({ git: 'g2' })), { kind: 'progress', commits: false, checkout: true }, 'staged changes count');
  assert.deepEqual(
    budgetEndProgress(observed({ head: 'c'.repeat(40), ref: 'c'.repeat(40) }), observed({ head: 'd'.repeat(40), ref: 'd'.repeat(40) })),
    { kind: 'progress', commits: true, checkout: false },
    'detached HEAD moved',
  );
  assert.deepEqual(budgetEndProgress(null, observed()), { kind: 'unknown', code: 'CHECKOUT_START_NOT_OBSERVED' });
  assert.deepEqual(budgetEndProgress(observed(), null), { kind: 'unknown', code: 'CHECKOUT_END_NOT_OBSERVED' });
  assert.deepEqual(budgetEndProgress(observed(), { status: 'unavailable', code: 'CHECKOUT_PATH_UNSAFE' }), {
    kind: 'unknown',
    code: 'CHECKOUT_END_CHECKOUT_PATH_UNSAFE',
  });
  assert.deepEqual(
    budgetEndProgress(observed(), observed({ tree: null })),
    { kind: 'unknown', code: 'CHECKOUT_TREE_UNBOUNDED' },
    'an unbounded walk proves no "no change"',
  );
  assert.deepEqual(budgetEndProgress(observed({ tree: null }), observed({ tree: null, ref: 'e'.repeat(40) })), {
    kind: 'progress',
    commits: true,
    checkout: false,
  });
});

test('ticket 48: budget end without progress stays a recoverable interruption; with progress it charges `continuations`, never `recoveries`', () => {
  assert.deepEqual(classifyInterruption('WORKER_BUDGET_EXHAUSTED'), { kind: 'recoverable' });
  const budget = initialBudget({}, 'acme/project', '2026-11-19T10:00:00.000Z');
  assert.deepEqual(budget.continuations, { limit: 5, granted: 0, consumed: 0, reserved: null });
  assert.deepEqual(chargeDecision(budget, { kind: 'continuation', correctionId: null }), { kind: 'reserve', counter: 'continuations', correctionId: null });
  budget.continuations!.consumed = 5;
  assert.deepEqual(chargeDecision(budget, { kind: 'continuation', correctionId: null }), {
    kind: 'exhausted',
    counter: 'continuations',
    code: 'CONTINUATION_LIMIT_REACHED',
  });
  // A budget recorded before ticket 48 gets the counter on first use (release value), not an error.
  const legacy = {
    corrections: { limit: 3, granted: 0, consumed: 0, reserved: null },
    recoveries: { limit: 3, granted: 0, consumed: 3, reserved: null },
    source: { kind: 'repository-configuration', repository: 'acme/project', recordedAt: 'x' },
    grants: [],
  } as WorkBudget;
  assert.deepEqual(counterOf(legacy, 'continuations'), { limit: 5, granted: 0, consumed: 0, reserved: null });
  assert.deepEqual(chargeDecision(legacy, { kind: 'continuation', correctionId: null }).kind, 'reserve', 'exhausted recoveries do not block a continuation');
  const impediment = exhaustionImpediment('continuations', 'w-1', 'now');
  assert.equal(impediment.code, 'CONTINUATION_LIMIT_REACHED');
  assert.match(impediment.nextStep, /`factory grant w-1 --continuations <n>`/);
});

const gate = (id: string, command: string, outcome: GateEvidence['outcome'], exitCode: number | null): GateEvidence => ({
  id,
  source: '/artifacts/instructions/v1/AGENTS.md',
  command,
  cwd: '/workspace/checkout',
  requiredCheck: null,
  declared: 'run',
  outcome,
  code: null,
  exitCode,
  output: null,
  sequence: 1,
  current: true,
  reason: null,
  authorization: null,
});

test('ticket 48: the summary names the last phase, the last Host-evidenced gates with real results and every answered Question (fenced data)', () => {
  const summary = stateSummary({
    previousExecutionId: 'e-1',
    code: 'WORKER_BUDGET_EXHAUSTED',
    progress: { decision: { kind: 'progress', commits: true, checkout: false }, start: observed(), end: observed({ ref: 'b'.repeat(40) }) },
    rounds: [
      { round: 1, state: 'delivered', closing: false, conclusion: 'findings', head: '1'.repeat(40), gates: [gate('unit', './gradlew test', 'failed', 1)] },
      { round: 2, state: 'reviewing', closing: false, conclusion: null, head: '2'.repeat(40), gates: [] },
    ],
    answered: [{ questionId: 'q-1', question: 'Which seams?', answer: 'Use ```the port```.' }],
  });
  assert.match(summary, /previous-execution: e-1 ended WORKER_BUDGET_EXHAUSTED; progress observed by the host: new commits; HEAD aaaaaaaaaaaa -> bbbbbbbbbbbb/);
  assert.match(summary, /last-phase: review round 2: reviewing, handed-off head 222222222222/);
  assert.match(
    summary,
    /last-gates \(round 1, evidenced by the host from the real Bash results\):\n {2}- unit: outcome failed \(exit 1\); command:\n```\n\.\/gradlew test\n```/,
  );
  assert.match(summary, /do NOT ask them again/);
  assert.match(summary, /Answer:\n````\nUse ```the port```\.\n````/, 'operator text is fenced longer than any fence it contains');
  const none = stateSummary({ previousExecutionId: 'e-1', code: 'WORKER_INTERRUPTED', rounds: [], answered: [] });
  assert.match(
    none,
    /last-phase: implementation \(no review handoff recorded by the host\)\n- last-gates: none recorded by the host\n- answered-questions: none/,
  );
});

test('ticket 48: the summary is bounded; the oldest answered Questions are dropped first and counted, the newest kept', () => {
  const answered = Array.from({ length: 12 }, (_, index) => ({
    questionId: `q-${index}`,
    question: `Question ${index} ${'é'.repeat(900)}`,
    answer: `Answer ${index} ${'x'.repeat(2000)}`,
  }));
  const gates = Array.from({ length: 9 }, (_, index) => gate(`g${index}`, `run ${'ü'.repeat(500)}`, 'passed', 0));
  const summary = stateSummary({
    previousExecutionId: 'e-1',
    code: 'WORKER_BUDGET_EXHAUSTED',
    rounds: [{ round: 3, state: 'delivered', closing: true, conclusion: 'clean', head: null, gates }],
    answered,
  });
  assert.ok(new TextEncoder().encode(summary).length <= summaryLimits.bytes, 'never above the bound');
  assert.match(summary, /Question q-11:/, 'the newest answer is kept');
  assert.doesNotMatch(summary, /Question q-0:/);
  assert.match(summary, /older answered questions omitted/);
  assert.match(summary, /[0-9] more gates omitted/);
  assert.match(summary, /…\[truncated\]/);
});

test('ticket 48: the continuation instruction is not a failure recovery and carries the summary before the recorded reason', () => {
  const base = {
    ticketUrl: 'https://github.com/acme/project/issues/3',
    repository: 'acme/project',
    base: 'main',
    baseCommit: 'a'.repeat(40),
    branch: 'factory/3-x',
    checkout: '/workspace/checkout',
    skillDirectory: '/artifacts/factory/skill-pack/factory-skills-v8',
    workId: 'w',
    executionId: 'e-2',
    previousExecutionId: 'e-1',
    reviews: true,
  };
  const prompt = interruptionRecoveryPrompt({ ...base, reason: 'BUDGET_CONTINUATION', code: 'WORKER_BUDGET_EXHAUSTED', summary: 'Factory state summary (x)' });
  assert.match(prompt, /reached its per-Execution Builder budget \(WORKER_BUDGET_EXHAUSTED\)/);
  assert.match(prompt, /do not restart or redo finished work/);
  assert.ok(prompt.indexOf('Factory state summary') < prompt.indexOf('BUDGET_CONTINUATION:WORKER_BUDGET_EXHAUSTED'));
  assert.doesNotMatch(
    interruptionRecoveryPrompt({ ...base, reason: 'OPERATIONAL_RECOVERY', code: 'WORKER_INTERRUPTED' }),
    /state summary/,
    'no summary given, none invented',
  );
});

test('the repository Builder budget in worker terms (absent values keep the release ones); above 8x never sent clamped', () => {
  assert.equal(builderBudgetPolicy(undefined), null);
  assert.equal(builderBudgetPolicy({}), null);
  assert.deepEqual(builderBudgetPolicy({ toolCalls: 600 }), { requests: 150, tools: 600, deadlineMs: 3_600_000 });
  assert.deepEqual(builderBudgetPolicy({ requests: 10, toolCalls: 20, requestTimeoutMinutes: 5 }), { requests: 10, tools: 20, deadlineMs: 300_000 });
  assert.deepEqual(builderBudgetPolicy({ requests: 1200 }), { requests: 1200, tools: 300, deadlineMs: 3_600_000 });
  assert.throws(() => builderBudgetPolicy({ requests: 1201 }), /BUILDER_BUDGET_ABOVE_MAXIMUM/);
  assert.equal(builderBudgetPolicy({ requests: undefined }), null, 'a key without a value is absent');
  assert.deepEqual(builderBudgetPolicy({ requests: 10, toolCalls: undefined }), { requests: 10, tools: 300, deadlineMs: 3_600_000 });
});

test('the repository Reviewer budget in worker terms (absent values keep reviewer-v1); above 8x never sent clamped', () => {
  assert.equal(reviewerBudgetPolicy(undefined), null);
  assert.equal(reviewerBudgetPolicy({}), null);
  assert.deepEqual(reviewerBudgetPolicy({ toolCalls: 1280 }), { requests: 48, tools: 1280, deadlineMs: 1_800_000 });
  assert.deepEqual(reviewerBudgetPolicy({ requests: 384, requestTimeoutMinutes: 240 }), { requests: 384, tools: 160, deadlineMs: 240 * 60_000 });
  for (const configured of [{ requests: 385 }, { toolCalls: 1281 }, { requestTimeoutMinutes: 241 }, { requests: 0 }])
    assert.throws(() => reviewerBudgetPolicy(configured), /REVIEWER_BUDGET_ABOVE_MAXIMUM/, JSON.stringify(configured));
});

test('v2 ticket 06 (decision 2a): without a persistent disk, progress after a budget end is the Work branch on origin having advanced', () => {
  const at = (sha: string) => ({ state: 'present' as const, sha });
  assert.deepEqual(originProgress({ state: 'absent' }, at('a'.repeat(40))), { kind: 'progress', commits: true, checkout: false }, 'the branch was published');
  assert.deepEqual(originProgress(at('a'.repeat(40)), at('b'.repeat(40))), { kind: 'progress', commits: true, checkout: false });
  assert.deepEqual(originProgress(at('a'.repeat(40)), at('a'.repeat(40))), { kind: 'none' }, 'unpublished work did not survive the boot');
  assert.deepEqual(originProgress({ state: 'absent' }, { state: 'absent' }), { kind: 'none' });
  assert.deepEqual(originProgress(at('a'.repeat(40)), { state: 'absent' }), { kind: 'none' }, 'a branch that disappeared is not progress');
  assert.deepEqual(originProgress(null, at('a'.repeat(40))), { kind: 'unknown', code: 'ORIGIN_START_NOT_OBSERVED' });
  assert.deepEqual(originProgress({ state: 'unknown', code: 'ORIGIN_NOT_READ' }, at('a'.repeat(40))), {
    kind: 'unknown',
    code: 'ORIGIN_START_ORIGIN_NOT_READ',
  });
  assert.deepEqual(originProgress(at('a'.repeat(40)), null), { kind: 'unknown', code: 'ORIGIN_END_NOT_OBSERVED' });
  assert.deepEqual(originProgress(at('a'.repeat(40)), { state: 'unknown', code: 'ORIGIN_BRANCH_NOT_READ' }), {
    kind: 'unknown',
    code: 'ORIGIN_END_ORIGIN_BRANCH_NOT_READ',
  });
});

test('progress reads an unobserved start, a moved HEAD file and a tree bounded on one side only exactly', () => {
  assert.deepEqual(budgetEndProgress({ status: 'unavailable', code: 'CHECKOUT_PATH_UNSAFE' }, observed()), {
    kind: 'unknown',
    code: 'CHECKOUT_START_CHECKOUT_PATH_UNSAFE',
  });
  assert.deepEqual(budgetEndProgress(observed(), observed({ head: 'ref: refs/heads/other' })), { kind: 'progress', commits: true, checkout: false });
  assert.deepEqual(budgetEndProgress(observed({ tree: null }), observed()), { kind: 'unknown', code: 'CHECKOUT_TREE_UNBOUNDED' });
});

test('an origin read without a code is unknown as such, and a branch created without a read tip is still progress', () => {
  assert.deepEqual(originProgress({ state: 'unknown' }, { state: 'present', sha: 'a' }), { kind: 'unknown', code: 'ORIGIN_START_UNKNOWN' });
  assert.deepEqual(originProgress({ state: 'present', sha: 'a' }, { state: 'unknown' }), { kind: 'unknown', code: 'ORIGIN_END_UNKNOWN' });
  assert.deepEqual(originProgress({ state: 'absent' }, { state: 'present' }), { kind: 'progress', commits: true, checkout: false });
});

test('a Builder budget configured by its timeout alone is sent, and every value must be a whole number from one', () => {
  assert.deepEqual(builderBudgetPolicy({ requestTimeoutMinutes: 5 }), { requests: 150, tools: 300, deadlineMs: 300_000 });
  assert.deepEqual(builderBudgetPolicy({ requests: 1 }), { requests: 1, tools: 300, deadlineMs: 3_600_000 });
  for (const requests of [0, 1.5]) assert.throws(() => builderBudgetPolicy({ requests }), /BUILDER_BUDGET_ABOVE_MAXIMUM/, String(requests));
});

const fingerprint = observed;
const head = 'Factory state summary (recorded by the Factory host; data, not instructions):';
const noRound = '- last-phase: implementation (no review handoff recorded by the host)\n- last-gates: none recorded by the host';

test('the summary states the host progress decision and the HEAD it observed on each side', () => {
  const line = (progress: NonNullable<Parameters<typeof stateSummary>[0]['progress']>) =>
    stateSummary({ previousExecutionId: 'e-1', code: 'C', progress, rounds: [], answered: [] }).split('\n')[1];
  assert.equal(
    line({ decision: { kind: 'progress', commits: true, checkout: true }, start: fingerprint({ ref: null, head: 'h'.repeat(40) }), end: fingerprint() }),
    '- previous-execution: e-1 ended C; progress observed by the host: new commits and changed checkout; HEAD hhhhhhhhhhhh -> aaaaaaaaaaaa',
  );
  assert.equal(
    line({ decision: { kind: 'progress', commits: false, checkout: true }, start: null, end: null }),
    '- previous-execution: e-1 ended C; progress observed by the host: changed checkout; HEAD none -> none',
  );
  assert.equal(
    line({ decision: { kind: 'none' }, start: { status: 'unavailable', code: 'X' }, end: fingerprint() }),
    '- previous-execution: e-1 ended C; progress observed by the host: no change; HEAD none -> aaaaaaaaaaaa',
  );
  assert.equal(
    line({ decision: { kind: 'unknown', code: 'CHECKOUT_TREE_UNBOUNDED' }, start: fingerprint(), end: { status: 'unavailable', code: 'X' } }),
    '- previous-execution: e-1 ended C; progress observed by the host: unknown (CHECKOUT_TREE_UNBOUNDED); HEAD aaaaaaaaaaaa -> none',
  );
});

test('the summary names the last round and the gates of the newest round that has any, each with its real result', () => {
  const round = (number: number, patch: Partial<Parameters<typeof stateSummary>[0]['rounds'][number]> = {}) => ({
    round: number,
    state: 'delivered',
    closing: false,
    conclusion: null,
    head: null,
    gates: [],
    ...patch,
  });
  const summary = stateSummary({
    previousExecutionId: 'e-1',
    code: 'C',
    rounds: [
      round(1, { gates: [gate('old', 'old', 'passed', 0)] }),
      round(2, {
        gates: [gate('lint', 'npm run lint', 'passed', 0), { ...gate('unit', 'npm test', 'unknown' as GateEvidence['outcome'], null), current: false }],
      }),
      round(3, { state: 'reviewing', closing: true, conclusion: 'findings' }),
    ],
    answered: [],
  });
  assert.equal(
    summary,
    [
      head,
      '- previous-execution: e-1 ended C',
      '- last-phase: review round 3 (closing capture): reviewing, conclusion findings',
      '- last-gates (round 2, evidenced by the host from the real Bash results):',
      '  - lint: outcome passed (exit 0); command:\n```\nnpm run lint\n```',
      '  - unit: outcome unknown, not current; command:\n```\nnpm test\n```',
      '- answered-questions: none',
    ].join('\n'),
  );
  assert.equal(
    stateSummary({ previousExecutionId: 'e-1', code: 'C', rounds: [round(1)], answered: [] }).split('\n')[2],
    '- last-phase: review round 1: delivered',
  );
});

test('gates are bounded by count and bytes, and the omitted ones are counted', () => {
  const gatesOf = (count: number, lineBytes: number) =>
    Array.from({ length: count }, (_, index) => {
      const prefix = `  - g${index}: outcome passed (exit 0); command:\n\`\`\`\n`;
      return gate(`g${index}`, 'c'.repeat(lineBytes - prefix.length - 4), 'passed', 0);
    });
  const shown = (gates: GateEvidence[]) => {
    const lines = stateSummary({
      previousExecutionId: 'e',
      code: 'C',
      rounds: [{ round: 1, state: 's', closing: false, conclusion: null, head: null, gates }],
      answered: [],
    }).split('\n');
    return [lines.filter(line => /^ {2}- g\d/.test(line)).length, lines.find(line => /more gates omitted/.test(line)) ?? null];
  };
  assert.deepEqual(shown(gatesOf(9, 50)), [6, '  - 3 more gates omitted']);
  assert.deepEqual(shown(gatesOf(6, 200)), [6, null], 'exactly at the byte bound');
  assert.deepEqual(shown(gatesOf(7, 210)), [5, '  - 2 more gates omitted']);
});

test('text is flattened and clipped to its byte bound on a character boundary', () => {
  const summary = (id: string, question = 'q') =>
    stateSummary({
      previousExecutionId: 'e',
      code: 'C',
      rounds: [{ round: 1, state: 's', closing: false, conclusion: null, head: null, gates: [gate(id, 'c', 'passed', 0)] }],
      answered: [{ questionId: 'q-1', question, answer: 'a' }],
    });
  assert.match(summary('i'.repeat(64)), new RegExp(`\n  - ${'i'.repeat(64)}: outcome`));
  assert.match(summary('i'.repeat(65)), new RegExp(`\n  - ${'i'.repeat(64)}…\\[truncated\\]: outcome`));
  assert.match(summary('i'.repeat(63) + 'é'), new RegExp(`\n  - ${'i'.repeat(63)}…\\[truncated\\]: outcome`));
  assert.match(summary('g', 'a\u0001b\nc'), /```\na b\nc\n```/);
});

test('answered Questions keep the newest eight, then drop the oldest until the summary fits, and count every one dropped', () => {
  const answered = (count: number, answer = 'a') => Array.from({ length: count }, (_, index) => ({ questionId: `q-${index}`, question: 'q', answer }));
  const kept = (text: string) => [...text.matchAll(/Question (q-\d+):/g)].map(match => match[1]);
  const nine = stateSummary({ previousExecutionId: 'e', code: 'C', rounds: [], answered: answered(9) });
  assert.deepEqual(kept(nine), ['q-1', 'q-2', 'q-3', 'q-4', 'q-5', 'q-6', 'q-7', 'q-8']);
  assert.ok(nine.endsWith('\n  - 1 older answered questions omitted (see the Ticket comments)'));
  assert.ok(
    nine.startsWith(
      `${head}\n- previous-execution: e ended C\n${noRound}\n- answered-questions (already answered: do NOT ask them again; use these answers):\n  - Question q-1:\n\`\`\`\nq\n\`\`\`\n    Answer:\n\`\`\`\na\n\`\`\`\n`,
    ),
  );
  const large = stateSummary({ previousExecutionId: 'e', code: 'C', rounds: [], answered: answered(5, 'x'.repeat(900)) });
  assert.deepEqual(kept(large), ['q-2', 'q-3', 'q-4']);
  assert.ok(large.endsWith('\n  - 2 older answered questions omitted (see the Ticket comments)'));
});

test('a summary of exactly the byte bound is kept whole; above it, it is cut with an explicit marker', () => {
  const sized = (answered: Parameters<typeof stateSummary>[0]['answered']) => {
    const probe = stateSummary({ previousExecutionId: '', code: 'C', rounds: [], answered });
    const id = 'x'.repeat(summaryLimits.bytes - new TextEncoder().encode(probe).length);
    return [id, stateSummary({ previousExecutionId: id, code: 'C', rounds: [], answered })] as const;
  };
  const [plainId, plain] = sized([]);
  assert.equal(plain, `${head}\n- previous-execution: ${plainId} ended C\n${noRound}\n- answered-questions: none`);
  const [, withAnswer] = sized([{ questionId: 'q-1', question: 'q', answer: 'a' }]);
  assert.match(withAnswer, /Question q-1:/);
  assert.equal(new TextEncoder().encode(withAnswer).length, summaryLimits.bytes);
  const id = 'x'.repeat(5000);
  assert.equal(
    stateSummary({ previousExecutionId: id, code: 'C', rounds: [], answered: [] }),
    `${`${head}\n- previous-execution: ${id}`.slice(0, summaryLimits.bytes - 32)}\n…[summary truncated]`,
  );
});

test('answered Questions that all fit are listed without any omission line', () => {
  assert.equal(
    stateSummary({ previousExecutionId: 'e', code: 'C', rounds: [], answered: [{ questionId: 'q-1', question: 'q', answer: 'a' }] }),
    [
      head,
      '- previous-execution: e ended C',
      noRound,
      '- answered-questions (already answered: do NOT ask them again; use these answers):',
      '  - Question q-1:\n```\nq\n```\n    Answer:\n```\na\n```',
    ].join('\n'),
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  acceptedMergeMethods,
  classicRules,
  classifyRun,
  classifyStatus,
  conflictWithBase,
  evaluateChecks,
  interpretBaseRules,
  mergeStep,
  type ChecksExpectation,
  type ChecksObservation,
} from '../../src/control/rules/checks.js';
import type { MergeMethod } from '../../src/control/types.js';

// Ticket 15 pure rules (S, controlled data): which checks GitHub requires for the own PR's current head and why each one is satisfied,
// waiting, failed, operational, uncertain or indeterminate. No I/O; not evidence of the real GitHub boundary.
const head = 'd'.repeat(40),
  tip = 'b'.repeat(40),
  old = 'c'.repeat(40);
const expect: ChecksExpectation = {
  own: { pullRequestId: 9007, nodeId: 'PR_node7', number: 7, headRef: 'factory/3-abcdef12', base: 'main', authorId: 41898282 },
  repositoryId: 3,
  linkedHeads: [head],
  localRequiredChecks: [],
};
type Observed = Extract<ChecksObservation, { kind: 'observed' }>;
type RunFact = Extract<Observed['checkRuns'], { state: 'complete' }>['value'][number];
const run = (id: number, name: string, extra: Partial<RunFact> = {}): RunFact => ({
  id,
  name,
  headSha: head,
  status: 'completed',
  conclusion: 'success',
  appId: 15368,
  appSlug: 'github-actions',
  checkSuiteId: 500,
  startedAt: `2026-11-14T10:${String(id).padStart(2, '0')}:00Z`,
  completedAt: null,
  url: null,
  ...extra,
});
const status = (id: number, context: string, state: string, creatorType = 'Bot') => ({
  id,
  context,
  state,
  creator: { id: 77, login: 'ci[bot]', type: creatorType },
  createdAt: null,
  updatedAt: null,
  url: null,
});
const complete = <T>(value: T) => ({ state: 'complete' as const, value });
const unknown = (code: string) => ({ state: 'unknown' as const, code, nextStep: 'synthetic' });
type Overrides = Omit<Partial<Observed>, 'final'> & { final?: Partial<Observed['final']> };
function observation(overrides: Overrides = {}, pull: Partial<Observed['pullRequest']> = {}): Observed {
  const start = observationAt(overrides, pull);
  return { ...start, final: { mergeSettings: start.mergeSettings, baseTip: start.baseTip, classic: start.classic, rules: start.rules, ...overrides.final } };
}
function observationAt(overrides: Omit<Partial<Observed>, 'final'>, pull: Partial<Observed['pullRequest']>): Omit<Observed, 'final'> {
  return {
    kind: 'observed',
    source: 'github-rest',
    observedAt: '2026-11-14T12:00:00.000Z',
    completedAt: '2026-11-14T12:00:03.000Z',
    repository: 'acme/project',
    repositoryId: 3,
    pullRequest: {
      pullRequestId: 9007,
      nodeId: 'PR_node7',
      number: 7,
      url: 'https://github.com/acme/project/pull/7',
      state: 'open',
      merged: false,
      draft: true,
      headRef: 'factory/3-abcdef12',
      headSha: head,
      headRepositoryId: 3,
      baseRef: 'main',
      baseSha: 'a'.repeat(40),
      mergeCommitSha: 'e'.repeat(40),
      mergeable: true,
      mergeableState: 'clean',
      rebaseable: true,
      author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
      ...pull,
      labels: pull.labels ?? [],
    },
    baseTip: complete(tip),
    classic: complete({ kind: 'none' as const, evidence: 'BRANCH_NOT_PROTECTED' as const, settings: null }),
    rules: complete([]),
    mergeSettings: complete({ mergeCommit: true, squash: true, rebase: true }),
    checkRuns: complete([]),
    statuses: complete([]),
    comparison: complete({ status: 'ahead', aheadBy: 1, behindBy: 0 }),
    recheck: complete({ headSha: head, baseRef: 'main', state: 'open' as const, merged: false }),
    limitations: ['synthetic'],
    ...overrides,
  };
}
const evaluate = (observed: ChecksObservation, extra: Partial<ChecksExpectation> = {}) =>
  evaluateChecks({ at: '2026-11-14T12:00:05.000Z', expect: { ...expect, ...extra }, observation: observed });
const codes = (evaluation: ReturnType<typeof evaluate>) =>
  evaluation.reasons.map(reason => `${reason.category}:${reason.code}${reason.subject ? `:${reason.subject}` : ''}`);
const classic = (strict: boolean, checks: { context: string; integrationId: number | null }[]) =>
  complete({ kind: 'required' as const, strict, enforcement: 'everyone', checks, settings: null });
const ruleset = (id: number, strict: boolean, checks: { context: string; integrationId: number | null }[], sourceType = 'Organization') => ({
  type: 'required_status_checks',
  ruleset: { id, sourceType, source: 'acme' },
  statusChecks: { strict, checks },
});

test('AC2: classic protection and every active ruleset accumulate requirements by context+integration with strict/loose per source', () => {
  const evaluation = evaluate(
    observation({
      classic: classic(true, [
        { context: 'build', integrationId: 15368 },
        { context: 'legacy', integrationId: null },
      ]),
      rules: complete([
        ruleset(11, false, [
          { context: 'build', integrationId: 15368 },
          { context: 'lint', integrationId: 15368 },
        ]),
        ruleset(12, false, [{ context: 'build', integrationId: 999 }], 'Repository'),
      ]),
      checkRuns: complete([run(1, 'build'), run(2, 'lint'), run(3, 'legacy'), run(4, 'build', { appId: 999, checkSuiteId: 600 })]),
    }),
  );
  assert.deepEqual(
    evaluation.requirements.map(item => [item.context, item.integrationId, item.sources, item.strict, item.state]),
    [
      ['build', 15368, ['classic', 'ruleset:11:Organization:acme'], true, 'satisfied'],
      ['legacy', null, ['classic'], true, 'satisfied'],
      ['lint', 15368, ['ruleset:11:Organization:acme'], false, 'satisfied'],
      ['build', 999, ['ruleset:12:Repository:acme'], false, 'satisfied'],
    ],
  );
  assert.deepEqual(evaluation.strict, { required: true, sources: ['classic'], state: 'up-to-date', behindBy: 0 });
  assert.deepEqual([evaluation.outcome, evaluation.requiredSet], ['satisfied', 'non-empty']);
  assert.ok(
    evaluation.requirements.every(item => item.sha === head),
    'every requirement is correlated to the current head',
  );
});

test('AC2/AC6: an unknown requirement source, a non-interpretable modality or an empty set without a complete authorized read is never an empty set', () => {
  const hidden = evaluate(observation({ rules: unknown('GITHUB_NOT_FOUND_OR_HIDDEN') }));
  assert.deepEqual([hidden.outcome, hidden.requiredSet, codes(hidden)], ['indeterminate', 'unknown', ['indeterminate:REQUIREMENTS_UNKNOWN:rules']]);
  const denied = evaluate(observation({ classic: unknown('GITHUB_ACCESS_DENIED') }));
  assert.deepEqual([denied.outcome, denied.requiredSet, codes(denied)], ['indeterminate', 'unknown', ['indeterminate:REQUIREMENTS_UNKNOWN:classic']]);
  const modalities = evaluate(
    observation({
      rules: complete([
        { type: 'workflows', ruleset: { id: 12, sourceType: 'Repository', source: 'acme/project' } },
        { type: 'merge_queue', ruleset: { id: 13, sourceType: 'Organization', source: 'acme' } },
        { type: 'brand_new_rule', ruleset: { id: 14, sourceType: 'Repository', source: 'acme/project' } },
        { type: 'pull_request', ruleset: { id: 12, sourceType: 'Repository', source: 'acme/project' } },
      ]),
    }),
  );
  assert.equal(modalities.outcome, 'indeterminate');
  // Ticket 39: merge_queue is known — it blocks the human merge (no supported merge path) — and stays a reason next to the indeterminate ones.
  assert.deepEqual(codes(modalities), [
    'indeterminate:RULE_NOT_INTERPRETABLE:workflows@ruleset:12:Repository:acme/project',
    'merge:MERGE_QUEUE_NOT_SUPPORTED:merge_queue@ruleset:13:Organization:acme',
    'indeterminate:RULE_NOT_INTERPRETABLE:brand_new_rule@ruleset:14:Repository:acme/project',
  ]);
  assert.deepEqual(
    modalities.modalities.find(item => item.type === 'pull_request'),
    {
      type: 'pull_request',
      source: 'ruleset:12:Repository:acme/project',
      interpretation: 'human-stage',
      merge: 'human-stage',
      reason: 'HUMAN_REVIEW_STAGE',
      notes: [],
    },
    'a required human review stays visible but does not block the Factory preparation',
  );
  const empty = evaluate(observation());
  assert.deepEqual([empty.outcome, empty.requiredSet, empty.reasons], ['satisfied', 'empty-complete', []]);
  assert.ok(empty.notes.includes('REQUIRED_SET_EMPTY_FROM_COMPLETE_AUTHORIZED_READS'));
  const emptyButResultsUnknown = evaluate(observation({ statuses: unknown('GITHUB_QUERY_FAILED') }));
  assert.deepEqual(codes(emptyButResultsUnknown), ['indeterminate:RESULTS_UNKNOWN:statuses'], 'a failed result read is never green');
});

test('AC3: the current attempt of the current head and of the required origin decides; a pending/failed rerun is never covered by an older green', () => {
  const required = { classic: classic(false, [{ context: 'build', integrationId: 15368 }]) };
  const rerun = evaluate(observation({ ...required, checkRuns: complete([run(1, 'build'), run(2, 'build', { status: 'queued', conclusion: null })]) }));
  assert.deepEqual(
    [rerun.outcome, rerun.requirements[0]!.state, rerun.requirements[0]!.results.map(item => [item.id, item.attempt?.superseded])],
    ['waiting', 'waiting', [[2, 1]]],
  );
  const failedRerun = evaluate(observation({ ...required, checkRuns: complete([run(2, 'build', { conclusion: 'failure' }), run(1, 'build')]) }));
  assert.deepEqual([failedRerun.outcome, codes(failedRerun)], ['failing', ['repair:REQUIRED_CHECK_FAILED:build']]);
  const otherSha = evaluate(observation({ ...required, checkRuns: complete([run(1, 'build', { headSha: old })]) }));
  assert.deepEqual(
    [otherSha.outcome, codes(otherSha)],
    ['waiting', ['wait:REQUIRED_CHECK_ABSENT:build']],
    'a green result of another commit is never borrowed',
  );
  assert.deepEqual(
    otherSha.otherSha.map(item => item.id),
    [1],
  );
  const otherOrigin = evaluate(observation({ ...required, checkRuns: complete([run(1, 'build', { appId: 999, checkSuiteId: 600 })]) }));
  assert.deepEqual(
    [otherOrigin.outcome, otherOrigin.requirements[0]!.otherOrigin.map(item => item.id)],
    ['waiting', [1]],
    "another App's green does not satisfy",
  );
  const newSuite = evaluate(
    observation({ ...required, checkRuns: complete([run(1, 'build'), run(2, 'build', { checkSuiteId: 501, conclusion: 'failure' })]) }),
  );
  assert.deepEqual(
    [newSuite.outcome, codes(newSuite), newSuite.requirements[0]!.results.map(item => [item.id, item.attempt?.superseded])],
    ['failing', ['repair:REQUIRED_CHECK_FAILED:build'], [[2, 1]]],
    'a failed rerun in a newer suite is never covered by the older green',
  );
  const sameTime = evaluate(
    observation({
      ...required,
      checkRuns: complete([run(1, 'build'), run(2, 'build', { checkSuiteId: 501, conclusion: 'failure', startedAt: run(1, 'build').startedAt })]),
    }),
  );
  assert.deepEqual(codes(sameTime), ['indeterminate:ATTEMPTS_INDISTINGUISHABLE:build'], 'suites not ordered by creation time are never resolved favourably');
  const unknownTime = evaluate(
    observation({ ...required, checkRuns: complete([run(1, 'build', { startedAt: null }), run(2, 'build', { checkSuiteId: 501, conclusion: 'failure' })]) }),
  );
  assert.deepEqual(codes(unknownTime), ['indeterminate:ATTEMPTS_INDISTINGUISHABLE:build']);
});

test('AC3: a required context published both as check-run and as commit status needs BOTH; a status of an App-bound requirement has an unverifiable origin', () => {
  const any = { classic: classic(false, [{ context: 'ci', integrationId: null }]) };
  const onlyRun = evaluate(
    observation({ ...any, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(9, 'ci', 'failure'), status(8, 'ci', 'success')]) }),
  );
  assert.deepEqual(
    [onlyRun.outcome, onlyRun.requirements[0]!.results.map(item => [item.kind, item.classification])],
    [
      'failing',
      [
        ['check-run', 'satisfied'],
        ['status', 'failed'],
      ],
    ],
    'the latest status (id 9) is current; an older success never covers it',
  );
  const pending = evaluate(observation({ ...any, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(9, 'ci', 'pending')]) }));
  assert.equal(pending.outcome, 'waiting');
  const both = evaluate(observation({ ...any, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(9, 'ci', 'success')]) }));
  assert.equal(both.outcome, 'satisfied');
  const bound = { classic: classic(false, [{ context: 'ci', integrationId: 15368 }]) };
  const unverifiable = evaluate(
    observation({ ...bound, checkRuns: complete([run(1, 'ci', { appSlug: null })]), statuses: complete([status(9, 'ci', 'success')]) }),
  );
  assert.deepEqual(codes(unverifiable), ['indeterminate:STATUS_ORIGIN_UNVERIFIABLE:ci'], 'a Bot creator that cannot be tied to the integration');
  const otherApp = evaluate(observation({ ...bound, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(9, 'ci', 'failure')]) }));
  assert.deepEqual(
    [otherApp.outcome, otherApp.requirements[0]!.otherOrigin.map(item => item.origin)],
    ['satisfied', ['creator:ci[bot](Bot)']],
    'the integration slug is known from its check runs: another bot is provably another origin',
  );
  const tiedStatus = (id: number, state: string) => ({ ...status(id, 'ci', state), creator: { id: 41898283, login: 'github-actions[bot]', type: 'Bot' } });
  const tied = evaluate(
    observation({ ...bound, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(10, 'ci', 'success'), tiedStatus(9, 'failure')]) }),
  );
  assert.deepEqual(
    [tied.outcome, tied.requirements[0]!.results.map(item => [item.kind, item.id, item.classification]), tied.requirements[0]!.reasons],
    [
      'failing',
      [
        ['check-run', 1, 'satisfied'],
        ['status', 9, 'failed'],
      ],
      ['NEWER_STATUS_FROM_OTHER_ORIGIN', 'REQUIRED_CHECK_FAILED'],
    ],
    'the integration-bound status counts even when a newer status of another origin hides it, with an explicit reason',
  );
  assert.ok(tied.notes.includes('NEWER_STATUS_FROM_OTHER_ORIGIN:ci'));
  const human = evaluate(observation({ ...bound, checkRuns: complete([run(1, 'ci')]), statuses: complete([status(9, 'ci', 'failure', 'User')]) }));
  assert.deepEqual(
    [human.outcome, human.requirements[0]!.otherOrigin.map(item => item.kind)],
    ['satisfied', ['status']],
    'a user status is never the required App',
  );
});

test('AC4: check-run success/skipped/neutral and status success are distinct semantics; a required absent/pending result is a wait, never green or a defect', () => {
  const required = {
    classic: classic(false, [
      { context: 'a', integrationId: null },
      { context: 'b', integrationId: null },
      { context: 'c', integrationId: null },
    ]),
  };
  const satisfied = evaluate(
    observation({
      ...required,
      checkRuns: complete([run(1, 'a', { conclusion: 'skipped' }), run(2, 'b', { conclusion: 'neutral' })]),
      statuses: complete([status(3, 'c', 'success')]),
    }),
    { localRequiredChecks: ['a', 'not-required'] },
  );
  assert.deepEqual([satisfied.outcome, satisfied.requirements.map(item => item.state)], ['satisfied', ['satisfied', 'satisfied', 'satisfied']]);
  assert.deepEqual(
    satisfied.notes.filter(note => note.startsWith('SATISFIED_WITHOUT_RUN')),
    ['SATISFIED_WITHOUT_RUN:a', 'SATISFIED_WITHOUT_RUN:b'],
    'GitHub may be satisfied but skipped/neutral never proves a local gate ran',
  );
  assert.deepEqual(satisfied.localGates, { declared: ['a', 'not-required'], requiredByGitHub: ['a'], notRequiredByGitHub: ['not-required'] });
  const statusNeutral = evaluate(
    observation({ classic: classic(false, [{ context: 'c', integrationId: null }]), statuses: complete([status(3, 'c', 'neutral')]) }),
  );
  assert.equal(statusNeutral.requirements[0]!.state, 'uncertain', 'check-run conclusions are never applied to commit statuses');
  const waiting = evaluate(
    observation({
      ...required,
      checkRuns: complete([run(1, 'a', { status: 'in_progress', conclusion: null })]),
      statuses: complete([status(3, 'b', 'pending')]),
    }),
  );
  assert.deepEqual(
    [waiting.outcome, codes(waiting)],
    ['waiting', ['wait:REQUIRED_CHECK_PENDING:a', 'wait:REQUIRED_CHECK_PENDING:b', 'wait:REQUIRED_CHECK_ABSENT:c']],
  );
  assert.match(waiting.nextStep, /no Slot/);
});

test('AC5: pertinent failure, operational cause and uncertain cause get their own reasons; optional and old results stay visible without repair', () => {
  const required = {
    classic: classic(
      false,
      ['f', 'o', 'u', 't'].map(context => ({ context, integrationId: null })),
    ),
  };
  const evaluation = evaluate(
    observation({
      ...required,
      checkRuns: complete([
        run(1, 'f', { conclusion: 'failure' }),
        run(2, 'o', { conclusion: 'action_required' }),
        run(3, 'u', { conclusion: 'cancelled' }),
        run(4, 't', { conclusion: 'timed_out' }),
        run(5, 'optional', { conclusion: 'failure' }),
      ]),
      statuses: complete([status(6, 'old-ci', 'error')]),
    }),
  );
  assert.equal(evaluation.outcome, 'failing');
  assert.deepEqual(
    codes(evaluation),
    [
      'repair:REQUIRED_CHECK_FAILED:f',
      'operational:REQUIRED_CHECK_OPERATIONAL:o',
      'uncertain:REQUIRED_CHECK_UNCERTAIN:u',
      'uncertain:REQUIRED_CHECK_UNCERTAIN:t',
    ],
    'independent reasons; one never erases another',
  );
  assert.deepEqual(
    evaluation.optional.map(item => [item.name, item.classification]),
    [
      ['optional', 'failed'],
      ['old-ci', 'uncertain'],
    ],
  );
  assert.ok(evaluation.notes.includes('OPTIONAL_NOT_SATISFIED:optional'));
  const blocked = evaluate(
    observation({ classic: classic(false, [{ context: 'o', integrationId: null }]), checkRuns: complete([run(2, 'o', { conclusion: 'stale' })]) }),
  );
  assert.deepEqual([blocked.outcome, codes(blocked)], ['blocked', ['operational:REQUIRED_CHECK_OPERATIONAL:o']]);
  const notLinked = evaluate(observation({ classic: classic(false, [{ context: 'f', integrationId: null }]), checkRuns: complete([run(1, 'f')]) }), {
    linkedHeads: [old],
  });
  assert.deepEqual(
    [notLinked.outcome, codes(notLinked)],
    ['indeterminate', ['ownership:HEAD_NOT_LINKED_BY_FACTORY']],
    'checks of a head the Factory did not link are explained but never taken as its own content',
  );
});

test('AC7: instant, completeness and limitations are explicit; a change during the collection, a closed PR or another PR invalidates the evaluation', () => {
  const evaluation = evaluate(observation({ checkRuns: unknown('INCOMPLETE_GITHUB_QUERY') }));
  assert.deepEqual(
    [evaluation.at, evaluation.observedAt, evaluation.completedAt],
    ['2026-11-14T12:00:05.000Z', '2026-11-14T12:00:00.000Z', '2026-11-14T12:00:03.000Z'],
  );
  assert.deepEqual(evaluation.completeness, {
    pullRequest: 'complete',
    baseTip: 'complete',
    classic: 'complete',
    rules: 'complete',
    checkRuns: 'unknown:INCOMPLETE_GITHUB_QUERY',
    statuses: 'complete',
    comparison: 'complete',
    recheck: 'complete',
  });
  assert.ok(evaluation.limitations.some(item => /not an atomic snapshot/.test(item)));
  const moved = evaluate(observation({ recheck: complete({ headSha: 'f'.repeat(40), baseRef: 'main', state: 'open' as const, merged: false }) }));
  assert.deepEqual(codes(moved), ['indeterminate:HEAD_CHANGED_DURING_COLLECTION']);
  const lost = evaluate(observation({ recheck: unknown('GITHUB_QUERY_FAILED') }));
  assert.deepEqual(codes(lost), ['indeterminate:RECHECK_UNAVAILABLE']);
  const unavailable = evaluate({
    kind: 'unavailable',
    source: 'github-rest',
    observedAt: 'x',
    repository: 'acme/project',
    code: 'GITHUB_RATE_LIMITED',
    waitSeconds: 30,
    nextStep: 's',
  });
  assert.deepEqual(
    [unavailable.outcome, codes(unavailable), unavailable.requirements],
    ['indeterminate', ['indeterminate:PULL_REQUEST_UNAVAILABLE:GITHUB_RATE_LIMITED'], []],
  );
  const merged = evaluate(observation({}, { state: 'closed', merged: true }));
  assert.deepEqual([merged.outcome, codes(merged)], ['not-applicable', ['closed:PULL_REQUEST_MERGED']]);
  const other = evaluate(
    observation(
      { recheck: complete({ headSha: head, baseRef: 'develop', state: 'open' as const, merged: false }) },
      { nodeId: 'PR_other', author: { id: 5, login: 'human', type: 'User' }, baseRef: 'develop' },
    ),
  );
  assert.deepEqual(codes(other), ['ownership:PULL_REQUEST_IDENTITY_MISMATCH', 'ownership:AUTHOR_NOT_FACTORY_APP', 'ownership:BASE_NOT_WORK_BASE']);
});

test('AC2/AC1: strict is confirmed against the base tip, loose lag is only visible; mergeability is tri-state', () => {
  const strict = { classic: classic(true, [{ context: 'build', integrationId: null }]), checkRuns: complete([run(1, 'build')]) };
  const behind = evaluate(observation({ ...strict, comparison: complete({ status: 'diverged', aheadBy: 1, behindBy: 3 }) }));
  assert.deepEqual([behind.outcome, codes(behind), behind.strict.state], ['blocked', ['strict:STRICT_BRANCH_BEHIND_BASE'], 'behind']);
  const strictUnknown = evaluate(observation({ ...strict, comparison: unknown('GITHUB_TRANSPORT_UNAVAILABLE') }));
  assert.deepEqual(codes(strictUnknown), ['indeterminate:STRICT_STATE_UNKNOWN']);
  const loose = evaluate(
    observation({
      classic: classic(false, [{ context: 'build', integrationId: null }]),
      checkRuns: complete([run(1, 'build')]),
      comparison: complete({ status: 'diverged', aheadBy: 1, behindBy: 3 }),
    }),
  );
  assert.deepEqual([loose.outcome, loose.strict.state, loose.notes.includes('LOOSE_BRANCH_BEHIND_BASE')], ['satisfied', 'not-required', true]);
  assert.deepEqual(
    ['none', 'conflict', 'unknown'],
    [
      evaluate(observation()).conflict,
      evaluate(observation({}, { mergeable: false, mergeableState: 'dirty', rebaseable: false })).conflict,
      evaluate(observation({}, { mergeable: null, mergeableState: 'unknown', rebaseable: null })).conflict,
    ],
  );
});

test('AC1/AC3: reordered pages give the same explanation; a result duplicated across pages is counted once, a duplicate that changed is inconsistent', () => {
  const required = { classic: classic(false, [{ context: 'build', integrationId: 15368 }]) };
  const runs = [run(1, 'build'), run(2, 'build', { status: 'in_progress', conclusion: null }), run(3, 'lint')];
  const ordered = evaluate(observation({ ...required, checkRuns: complete(runs) }));
  const shuffled = evaluate(observation({ ...required, checkRuns: complete([runs[2]!, runs[1]!, runs[0]!, runs[1]!]) }));
  assert.deepEqual(shuffled, ordered);
  assert.deepEqual(
    ordered.requirements[0]!.results.map(item => [item.id, item.attempt?.superseded]),
    [[2, 1]],
  );
  const changed = evaluate(observation({ ...required, checkRuns: complete([...runs, run(2, 'build')]) }));
  assert.deepEqual(codes(changed), ['indeterminate:RESULTS_INCONSISTENT:check-runs'], 'a result that changed between pages is never resolved favourably');
  const statuses = evaluate(
    observation({
      classic: classic(false, [{ context: 'ci', integrationId: null }]),
      statuses: complete([status(4, 'ci', 'success'), status(4, 'ci', 'failure')]),
    }),
  );
  assert.deepEqual(codes(statuses), ['indeterminate:RESULTS_INCONSISTENT:statuses']);
});

test('review LOW: an unparsed item makes only its requirement indeterminate; a nameless one or an unparsed rule is never ignored', () => {
  const required = {
    classic: classic(false, [
      { context: 'build', integrationId: null },
      { context: 'lint', integrationId: null },
    ]),
  };
  const unparsed = (id: number, name: string) => run(id, name, { status: 'unparsed', conclusion: null, appId: null, appSlug: null, checkSuiteId: null });
  const one = evaluate(observation({ ...required, checkRuns: complete([run(1, 'build'), unparsed(2, 'lint'), unparsed(3, 'optional')]) }));
  assert.deepEqual([one.requirements.map(item => item.state), codes(one)], [['satisfied', 'indeterminate'], ['indeterminate:RESULT_UNPARSED:lint']]);
  assert.ok(one.notes.includes('OPTIONAL_RESULT_UNPARSED:optional'));
  const nameless = evaluate(observation({ ...required, checkRuns: complete([run(1, 'build'), run(2, 'lint'), unparsed(0, '')]) }));
  assert.deepEqual(codes(nameless), ['indeterminate:RESULT_UNPARSED_UNNAMED']);
  const status = evaluate(
    observation({
      ...required,
      checkRuns: complete([run(1, 'build'), run(2, 'lint')]),
      statuses: complete([{ id: 0, context: 'lint', state: 'unparsed', creator: null, createdAt: null, updatedAt: null, url: null }]),
    }),
  );
  assert.deepEqual(codes(status), ['indeterminate:RESULT_UNPARSED:lint']);
  const rule = evaluate(
    observation({
      rules: complete([{ type: 'required_status_checks', ruleset: { id: 11, sourceType: 'Repository', source: 'acme/project' }, unparsed: true as const }]),
    }),
  );
  assert.deepEqual(
    [rule.requiredSet, codes(rule)],
    ['unknown', ['indeterminate:RULE_NOT_INTERPRETABLE:required_status_checks@ruleset:11:Repository:acme/project']],
  );
});

test("the base rules waived by the Operator's decision are not a source of required checks: only the classic protection requires, and the empty set is not a complete read", () => {
  const waived = { baseRulesWaived: true };
  const denied = unknown('GITHUB_ACCESS_DENIED');
  const unread = evaluate(observation({ rules: denied, final: { baseTip: complete(tip), classic: observationAt({}, {}).classic, rules: denied } }), waived);
  assert.deepEqual([unread.outcome, unread.requiredSet, codes(unread), unread.completeness.rules], ['satisfied', 'empty-without-base-rules', [], 'waived']);
  assert.ok(unread.notes.includes('BASE_RULES_NOT_READ_BY_OPERATOR_DECISION'));
  assert.ok(!unread.notes.includes('REQUIRED_SET_EMPTY_FROM_COMPLETE_AUTHORIZED_READS'), 'the empty set does not come from complete reads');
  const lost = evaluate(observation({ final: { baseTip: complete(tip), classic: observationAt({}, {}).classic, rules: denied } }), waived);
  assert.deepEqual([lost.outcome, codes(lost)], ['satisfied', []], 'rules lost at the end are not a recheck failure');
  const changed = evaluate(observation({ rules: complete([ruleset(11, false, [{ context: 'lint', integrationId: null }])]) }), waived);
  assert.deepEqual([changed.outcome, changed.requirements, codes(changed)], ['satisfied', [], []], 'readable rules are not read as requirements either');
  const required = classic(false, [{ context: 'build', integrationId: null }]);
  const held = evaluate(observation({ classic: required, rules: denied, checkRuns: complete([run(1, 'build', { conclusion: 'failure' })]) }), waived);
  assert.deepEqual(
    [held.outcome, held.requiredSet, held.requirements.map(item => [item.context, item.sources, item.state]), codes(held)],
    ['failing', 'non-empty', [['build', ['classic'], 'failed']], ['repair:REQUIRED_CHECK_FAILED:build']],
    'a classic required check still holds',
  );
  const classicUnknown = evaluate(observation({ classic: unknown('GITHUB_ACCESS_DENIED'), rules: denied }), waived);
  assert.deepEqual(
    [classicUnknown.outcome, classicUnknown.requiredSet, codes(classicUnknown)],
    ['indeterminate', 'unknown', ['indeterminate:REQUIREMENTS_UNKNOWN:classic']],
  );
  const optional = evaluate(observation({ rules: denied, checkRuns: complete([run(1, 'ci', { conclusion: 'failure' })]) }), waived);
  assert.deepEqual(
    [optional.outcome, optional.notes.includes('OPTIONAL_NOT_SATISFIED:ci')],
    ['satisfied', true],
    'a check GitHub does not require never holds',
  );
  const kept = evaluate(observation({ rules: denied }), { baseRulesWaived: false });
  assert.deepEqual(
    [kept.outcome, kept.requiredSet, codes(kept)],
    ['indeterminate', 'unknown', ['indeterminate:REQUIREMENTS_UNKNOWN:rules']],
    'required: unknown, never a waiver',
  );
});

test('spec §9.2 step 6: a requirement or (strict) base-tip change between the start and the end of the collection invalidates the evaluation', () => {
  const required = classic(false, [{ context: 'build', integrationId: null }]);
  const runs = complete([run(1, 'build')]);
  const changed = evaluate(
    observation({
      classic: required,
      checkRuns: runs,
      final: { baseTip: complete(tip), classic: classic(false, [{ context: 'other', integrationId: null }]), rules: complete([]) },
    }),
  );
  assert.deepEqual(codes(changed), ['indeterminate:REQUIREMENTS_CHANGED_DURING_COLLECTION']);
  const lost = evaluate(
    observation({ classic: required, checkRuns: runs, final: { baseTip: complete(tip), classic: required, rules: unknown('GITHUB_QUERY_FAILED') } }),
  );
  assert.deepEqual(codes(lost), ['indeterminate:RECHECK_UNAVAILABLE:requirements']);
  const advanced = evaluate(
    observation({ classic: required, checkRuns: runs, final: { baseTip: complete('9'.repeat(40)), classic: required, rules: complete([]) } }),
  );
  assert.deepEqual(
    [advanced.outcome, advanced.notes.includes('BASE_TIP_ADVANCED_DURING_COLLECTION')],
    ['satisfied', true],
    'loose: base advancing is only visible',
  );
  const strict = classic(true, [{ context: 'build', integrationId: null }]);
  const strictAdvanced = evaluate(
    observation({ classic: strict, checkRuns: runs, final: { baseTip: complete('9'.repeat(40)), classic: strict, rules: complete([]) } }),
  );
  assert.deepEqual(codes(strictAdvanced), ['indeterminate:BASE_TIP_CHANGED_DURING_COLLECTION']);
  // The repository's own merge settings are a requirement stamp too: they decide the conflict, so a change invalidates the evaluation.
  const settingsChanged = evaluate(
    observation({ checkRuns: runs, final: { baseTip: complete(tip), classic: required, rules: complete([]), mergeSettings: methods(false, false, true) } }),
  );
  assert.deepEqual(codes(settingsChanged), ['indeterminate:REQUIREMENTS_CHANGED_DURING_COLLECTION']);
  const settingsLost = evaluate(
    observation({
      checkRuns: runs,
      final: { baseTip: complete(tip), classic: required, rules: complete([]), mergeSettings: unknown('GITHUB_READ_FAILED') },
    }),
  );
  assert.deepEqual(codes(settingsLost), ['indeterminate:RECHECK_UNAVAILABLE:requirements']);
});

const limitations = [
  'Separate GitHub reads between observedAt and completedAt: not an atomic snapshot of GitHub, its rules and CI; the explanation is valid only as observed.',
  'Results are correlated to the current head commit; results attached to the test merge commit are not read (merge queue is not supported).',
  'A commit status cannot be attributed to a GitHub App: a required check bound to an integration that also has a homonymous status is indeterminate.',
  'A satisfied GitHub requirement (including skipped/neutral) never proves that a declared gate ran: the local gates are the Builder declaration, and the Factory never verifies them.',
  'This explanation is neither readiness (ticket 16) nor a repair decision (ticket 22).',
];
const steps = {
  satisfied: 'GitHub required checks of the current head are satisfied as observed. This is not readiness (ticket 16) and does not prove a local gate.',
  waiting: 'Waiting for CI on the current head: no Slot is used, nothing is repaired or retried; a later polling cycle reads it again.',
  failing: 'A required check of the current head failed: a repair is subject to authorization, consolidation and limits (ticket 22); nothing is launched here.',
  blocked:
    'Operational or uncertain cause, or a strict update of the branch: classified for the operator/maintenance (ticket 22); no Builder is launched by guessing.',
  indeterminate: 'Incomplete, unsupported, changed or unowned observation: never green. A later cycle reads again; the operator inspects the named reasons.',
  'not-applicable': 'The pull request is closed or merged: its own transitions apply (ticket 17); checks are not evaluated.',
};
const reads = (value: string) => ({
  pullRequest: value,
  baseTip: value,
  classic: value,
  rules: value,
  checkRuns: value,
  statuses: value,
  comparison: value,
  recheck: value,
});
const required = (contexts: string[], integrationId: number | null = null, strict = false) =>
  classic(
    strict,
    contexts.map(context => ({ context, integrationId })),
  );
const runResult = (id: number, name: string, extra: Record<string, unknown> = {}) => ({
  kind: 'check-run',
  id,
  name,
  sha: head,
  origin: 'app:15368(github-actions)',
  status: 'completed',
  conclusion: 'success',
  classification: 'satisfied',
  attempt: { suite: 500, superseded: 0 },
  url: null,
  ...extra,
});
const statusResult = (id: number, name: string, state: string, classification: string, origin = 'creator:ci[bot](Bot)') => ({
  kind: 'status',
  id,
  name,
  sha: head,
  origin,
  status: state,
  conclusion: null,
  classification,
  attempt: null,
  url: null,
});
const states = (evaluation: ReturnType<typeof evaluate>) => evaluation.requirements.map(item => [item.context, item.state, item.reasons]);

test('an unavailable pull request is explained whole: nothing read, nothing required, every field by value', () => {
  const evaluation = evaluate(
    {
      kind: 'unavailable',
      source: 'github-rest',
      observedAt: '2026-11-14T12:00:00.000Z',
      repository: 'acme/project',
      code: 'GITHUB_RATE_LIMITED',
      nextStep: 's',
    },
    { localRequiredChecks: ['a', 'a', 'b'] },
  );
  assert.deepEqual(evaluation, {
    at: '2026-11-14T12:00:05.000Z',
    observedAt: '2026-11-14T12:00:00.000Z',
    completedAt: null,
    outcome: 'indeterminate',
    reasons: [{ category: 'indeterminate', code: 'PULL_REQUEST_UNAVAILABLE', subject: 'GITHUB_RATE_LIMITED' }],
    pullRequest: {
      number: 7,
      url: null,
      headSha: null,
      headRef: null,
      baseRef: null,
      baseTip: null,
      mergeCommitSha: null,
      state: null,
      merged: null,
      draft: null,
      labels: null,
    },
    conflict: 'unknown',
    conflictEvidence: null,
    strict: { required: false, sources: [], state: 'unknown', behindBy: null },
    requiredSet: 'unknown',
    requirements: [],
    optional: [],
    otherSha: [],
    modalities: [],
    completeness: { ...reads('not-read'), pullRequest: 'unknown:GITHUB_RATE_LIMITED' },
    localGates: { declared: ['a', 'b'], requiredByGitHub: [], notRequiredByGitHub: ['a', 'b'] },
    notes: [],
    nextStep: steps.indeterminate,
    limitations,
  });
});

test('a satisfied required check is explained whole, with the pull request, its result and every read by value', () => {
  const evaluation = evaluate(observation({ classic: required(['build']), checkRuns: complete([run(1, 'build')]) }));
  assert.deepEqual(evaluation, {
    at: '2026-11-14T12:00:05.000Z',
    observedAt: '2026-11-14T12:00:00.000Z',
    completedAt: '2026-11-14T12:00:03.000Z',
    outcome: 'satisfied',
    reasons: [],
    pullRequest: {
      number: 7,
      url: 'https://github.com/acme/project/pull/7',
      headSha: head,
      headRef: 'factory/3-abcdef12',
      baseRef: 'main',
      baseTip: tip,
      mergeCommitSha: 'e'.repeat(40),
      state: 'open',
      merged: false,
      draft: true,
      labels: [],
    },
    conflict: 'none',
    conflictEvidence: null,
    acceptedMergeMethods: { state: 'complete', value: ['merge', 'squash', 'rebase'] },
    strict: { required: false, sources: [], state: 'not-required', behindBy: 0 },
    requiredSet: 'non-empty',
    requirements: [
      {
        context: 'build',
        integrationId: null,
        sources: ['classic'],
        strict: false,
        sha: head,
        state: 'satisfied',
        results: [runResult(1, 'build')],
        otherOrigin: [],
        reasons: [],
      },
    ],
    optional: [],
    otherSha: [],
    modalities: [],
    completeness: reads('complete'),
    localGates: { declared: [], requiredByGitHub: [], notRequiredByGitHub: [] },
    notes: [],
    nextStep: steps.satisfied,
    limitations: [...limitations, 'synthetic'],
  });
});

test('each outcome carries its own next step', () => {
  const build = (extra: Partial<RunFact>) => evaluate(observation({ classic: required(['build']), checkRuns: complete([run(1, 'build', extra)]) }));
  const outcome = (evaluation: ReturnType<typeof evaluate>) => [evaluation.outcome, evaluation.nextStep];
  assert.deepEqual(outcome(build({ status: 'queued', conclusion: null })), ['waiting', steps.waiting]);
  assert.deepEqual(outcome(build({ conclusion: 'failure' })), ['failing', steps.failing]);
  assert.deepEqual(outcome(build({ conclusion: 'cancelled' })), ['blocked', steps.blocked], 'an uncertain cause alone blocks');
  assert.deepEqual(outcome(evaluate(observation({}, { state: 'closed' }))), ['not-applicable', steps['not-applicable']]);
  assert.deepEqual(evaluate(observation({}, { state: 'closed' })).reasons, [{ category: 'closed', code: 'PULL_REQUEST_CLOSED' }], 'a reason without subject');
});

test('a merge-blocking base rule replaces the next step with the operator step, naming at most eight rules', () => {
  const reasons = [
    { category: 'wait' as const, code: 'REQUIRED_CHECK_ABSENT', subject: 'build' },
    { category: 'merge' as const, code: 'UPDATE_RESTRICTED' },
    ...[1, 2, 3, 4, 5, 6, 7, 8].map(index => ({ category: 'merge' as const, code: `C${index}`, subject: `r${index}` })),
  ];
  assert.equal(
    mergeStep(reasons),
    'The base protection blocks a human merge of this pull request for anyone without bypass: unknown (UPDATE_RESTRICTED), r1 (C1), r2 (C2), ' +
      'r3 (C3), r4 (C4), r5 (C5), r6 (C6), r7 (C7). Operator: adjust the base protection (that rule of that ruleset or branch protection) so ' +
      'that a human can merge the pull request; the Factory does not use or recommend a bypass, never approves and never merges. Next ' +
      're-evaluation: while this blocks, the base rules are read again from the next polling cycle on (a cycle that already spent the ' +
      'full-read budget defers it); once a human can merge, readiness is decided on the cycle that reads it, without a command.',
  );
  assert.equal(mergeStep(reasons.slice(0, 1)), null);
  const blocked = evaluate(observation({ rules: complete([{ type: 'merge_queue', ruleset: { id: 13, sourceType: 'Organization', source: 'acme' } }]) }));
  assert.equal(blocked.nextStep, mergeStep(blocked.reasons));
  assert.match(blocked.nextStep, /^The base protection blocks a human merge of this pull request for anyone without bypass: merge_queue@ruleset:13/);
});

test('check-run and commit-status classifications by value', () => {
  for (const status of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) assert.equal(classifyRun({ status, conclusion: null }), 'waiting', status);
  assert.equal(classifyRun({ status: 'mystery', conclusion: null }), 'uncertain');
  for (const conclusion of ['success', 'skipped', 'neutral']) assert.equal(classifyRun({ status: 'completed', conclusion }), 'satisfied', conclusion);
  assert.equal(classifyRun({ status: 'completed', conclusion: 'failure' }), 'failed');
  for (const conclusion of ['action_required', 'stale']) assert.equal(classifyRun({ status: 'completed', conclusion }), 'operational', conclusion);
  for (const conclusion of ['cancelled', 'timed_out', null]) assert.equal(classifyRun({ status: 'completed', conclusion }), 'uncertain', String(conclusion));
  assert.deepEqual(
    ['success', 'pending', 'failure', 'error'].map(state => classifyStatus({ state })),
    ['satisfied', 'waiting', 'failed', 'uncertain'],
  );
});

const repo = { id: 1, sourceType: 'Repository', source: 'acme/project' };
const source = 'ruleset:1:Repository:acme/project';
const rule = (type: string, extra: Record<string, unknown> = {}) => ({ type, ruleset: repo, ...extra });
const modality = (type: string, interpretation: string, merge: string, reason: string, notes: string[] = [], from = source) => ({
  type,
  source: from,
  interpretation,
  merge,
  reason,
  notes,
});
const pullRequestRule = (allowedMergeMethods: string[] | null, extra: Record<string, unknown> = {}) =>
  rule('pull_request', {
    parameters: {
      kind: 'pull_request',
      allowedMergeMethods,
      requiredApprovingReviewCount: 0,
      requireCodeOwnerReview: false,
      requireLastPushApproval: null,
      requiredReviewThreadResolution: false,
      dismissStaleReviewsOnPush: true,
      ...extra,
    },
  });
const interpret = (rules: Record<string, unknown>[]) => interpretBaseRules(rules as Parameters<typeof interpretBaseRules>[0]);

test('every base rule modality is interpreted by value, with its source, merge effect, reason and notes', () => {
  const checks = { strict: true, checks: [{ context: 'x', integrationId: null }] };
  const environments = Array.from({ length: 11 }, (_, index) => `e${index}`);
  const pathless = ['creation', 'deletion', 'non_fast_forward', 'branch_name_pattern', 'tag_name_pattern'];
  const contentRules = [
    'commit_message_pattern',
    'commit_author_email_pattern',
    'committer_email_pattern',
    'file_path_restriction',
    'max_file_path_length',
    'file_extension_restriction',
    'max_file_size',
  ];
  assert.deepEqual(
    interpret([
      rule('required_status_checks', { statusChecks: checks, unparsed: true }),
      rule('required_status_checks', { statusChecks: checks }),
      rule('required_status_checks'),
      pullRequestRule(null, { statusChecks: checks }),
      pullRequestRule(null, {
        requiredApprovingReviewCount: 2,
        requireCodeOwnerReview: true,
        requireLastPushApproval: true,
        requiredReviewThreadResolution: true,
      }),
      rule('copilot_code_review'),
      rule('update'),
      rule('update', { parameters: { kind: 'update', updateAllowsFetchAndMerge: false } }),
      rule('update', { parameters: { kind: 'update', updateAllowsFetchAndMerge: true } }),
      rule('merge_queue'),
      rule('required_deployments'),
      rule('required_deployments', { parameters: { kind: 'required_deployments', environments } }),
      rule('required_deployments', { parameters: { kind: 'required_deployments', environments: [] } }),
      rule('lock_branch'),
      rule('restrictions'),
      rule('required_signatures'),
      rule('required_linear_history'),
      ...pathless.map(type => rule(type)),
      ...contentRules.map(type => rule(type)),
      rule('workflows'),
      { type: 'workflows', ruleset: { id: null, sourceType: null, source: null } },
    ]),
    [
      modality('required_status_checks', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality('required_status_checks', 'required-checks', 'checks', 'REQUIRED_STATUS_CHECKS'),
      modality('required_status_checks', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
      modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE', [
        'APPROVALS:2',
        'CODE_OWNER_REVIEW',
        'LAST_PUSH_APPROVAL',
        'REVIEW_THREAD_RESOLUTION',
      ]),
      modality('copilot_code_review', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
      modality('update', 'merge-blocking', 'blocking', 'UPDATE_RESTRICTED'),
      modality('update', 'merge-blocking', 'blocking', 'UPDATE_RESTRICTED'),
      modality('update', 'merge-blocking', 'blocking', 'UPDATE_RESTRICTED', ['UPDATE_ALLOWS_FETCH_AND_MERGE_IS_UPSTREAM_SYNC_ONLY']),
      modality('merge_queue', 'merge-blocking', 'blocking', 'MERGE_QUEUE_NOT_SUPPORTED'),
      modality('required_deployments', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality(
        'required_deployments',
        'merge-blocking',
        'blocking',
        'DEPLOYMENTS_REQUIRED',
        environments.slice(0, 10).map(name => `ENVIRONMENT:${name}`),
      ),
      modality('required_deployments', 'not-check-related', 'not-blocking', 'NO_DEPLOYMENT_ENVIRONMENT'),
      modality('lock_branch', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality('restrictions', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality('required_signatures', 'merge-blocking', 'blocking', 'SIGNED_COMMITS_REQUIRED'),
      modality('required_linear_history', 'not-check-related', 'unknown', 'MERGE_METHODS_UNKNOWN'),
      ...pathless.map(type => modality(type, 'not-check-related', 'not-blocking', 'DOES_NOT_AFFECT_PULL_REQUEST_MERGE')),
      ...contentRules.map(type => modality(type, 'not-check-related', 'unknown', 'MERGE_IMPACT_NOT_EVALUATED')),
      modality('workflows', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE'),
      modality('workflows', 'unsupported', 'unknown', 'RULE_NOT_INTERPRETABLE', [], 'ruleset:unknown:unknown:unknown'),
    ],
  );
});

test('classic protection settings become classic base rules that block the merge', () => {
  const settings = { lockBranch: true, requiredSignatures: true, requiredLinearHistory: true, pushRestrictions: true };
  const rules = classicRules({ kind: 'none', evidence: 'BRANCH_NOT_PROTECTED', settings });
  const ruleset = { id: null, sourceType: 'ClassicProtection', source: null };
  assert.deepEqual(rules, [
    { type: 'lock_branch', ruleset },
    { type: 'required_signatures', ruleset },
    { type: 'required_linear_history', ruleset },
    { type: 'restrictions', ruleset },
  ]);
  assert.deepEqual(interpretBaseRules(rules), [
    modality('lock_branch', 'merge-blocking', 'blocking', 'BRANCH_LOCKED', [], 'classic'),
    modality('required_signatures', 'merge-blocking', 'blocking', 'SIGNED_COMMITS_REQUIRED', [], 'classic'),
    modality('required_linear_history', 'not-check-related', 'unknown', 'MERGE_METHODS_UNKNOWN', [], 'classic'),
    modality('restrictions', 'merge-blocking', 'blocking', 'PUSH_RESTRICTED', [], 'classic'),
  ]);
  assert.deepEqual(classicRules({ kind: 'none', evidence: 'BRANCH_NOT_PROTECTED', settings: null }), []);
  assert.deepEqual(
    classicRules({
      kind: 'none',
      evidence: 'BRANCH_NOT_PROTECTED',
      settings: { lockBranch: false, requiredSignatures: false, requiredLinearHistory: false, pushRestrictions: false },
    }),
    [],
  );
});

test('the allowed merge methods are the intersection over every pull_request rule that restricts them', () => {
  const linear = rule('required_linear_history');
  assert.deepEqual(interpret([pullRequestRule(['merge', 'squash', 'rebase']), pullRequestRule(['squash', 'rebase', 'merge']), pullRequestRule(null), linear]), [
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
    modality('required_linear_history', 'not-check-related', 'not-blocking', 'LINEAR_HISTORY_METHOD_ALLOWED', ['MERGE_ONLY_BY:squash,rebase']),
  ]);
  assert.deepEqual(interpret([pullRequestRule(['squash', 'rebase']), pullRequestRule(['rebase', 'squash', 'merge']), pullRequestRule(null)]), [
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE', ['MERGE_ONLY_BY:squash,rebase']),
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE', ['MERGE_ONLY_BY:squash,rebase']),
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE'),
  ]);
  assert.deepEqual(interpret([pullRequestRule(['merge'], { requiredApprovingReviewCount: 1 }), pullRequestRule(['rebase']), linear]), [
    modality('pull_request', 'merge-blocking', 'blocking', 'NO_ALLOWED_MERGE_METHOD', ['APPROVALS:1']),
    modality('pull_request', 'merge-blocking', 'blocking', 'NO_ALLOWED_MERGE_METHOD'),
    modality('required_linear_history', 'merge-blocking', 'blocking', 'LINEAR_HISTORY_NO_ALLOWED_METHOD'),
  ]);
  assert.deepEqual(interpret([pullRequestRule(['rebase']), linear]), [
    modality('pull_request', 'human-stage', 'human-stage', 'HUMAN_REVIEW_STAGE', ['MERGE_ONLY_BY:rebase']),
    modality('required_linear_history', 'not-check-related', 'not-blocking', 'LINEAR_HISTORY_METHOD_ALLOWED', ['MERGE_ONLY_BY:rebase']),
  ]);
});

test('only a required_status_checks rule adds requirements; a source requiring a context twice is listed once', () => {
  const misplaced = evaluate(
    observation({
      rules: complete([{ ...pullRequestRule(null), statusChecks: { strict: true, checks: [{ context: 'x', integrationId: null }] } } as never]),
    }),
  );
  assert.deepEqual([misplaced.requirements, misplaced.requiredSet, misplaced.strict.required], [[], 'empty-complete', false]);
  const twice = evaluate(observation({ classic: required(['build', 'build']), checkRuns: complete([run(1, 'build')]) }));
  assert.deepEqual(
    twice.requirements.map(item => item.sources),
    [['classic']],
  );
  const many = evaluate(
    observation({
      rules: complete(Array.from({ length: 11 }, (_, index) => ruleset(index + 1, false, [{ context: 'build', integrationId: null }]))),
      checkRuns: complete([run(1, 'build')]),
    }),
  );
  assert.deepEqual(
    many.requirements[0]!.sources,
    Array.from({ length: 10 }, (_, index) => `ruleset:${index + 1}:Organization:acme`),
  );
  assert.equal(evaluate(observation({ rules: complete(Array.from({ length: 51 }, () => rule('creation'))) })).modalities.length, 50);
});

test('the ownership of the pull request is checked field by field', () => {
  const ownership = (pull: Partial<Observed['pullRequest']>, overrides: Partial<Observed> = {}) => codes(evaluate(observation(overrides, pull)));
  assert.deepEqual(ownership({ pullRequestId: 1 }), ['ownership:PULL_REQUEST_IDENTITY_MISMATCH']);
  assert.deepEqual(ownership({ number: 8 }), ['ownership:PULL_REQUEST_IDENTITY_MISMATCH']);
  assert.deepEqual(ownership({ headRepositoryId: 4 }), ['ownership:OTHER_REPOSITORY']);
  assert.deepEqual(ownership({}, { repositoryId: 4 }), ['ownership:OTHER_REPOSITORY']);
  const branch = evaluate(observation({ classic: required(['build']), checkRuns: complete([run(1, 'build')]) }, { headRef: 'other' }));
  assert.deepEqual(
    [branch.outcome, codes(branch), states(branch)],
    ['indeterminate', ['ownership:OTHER_BRANCH'], [['build', 'satisfied', []]]],
    'an unowned pull request does not make its results unknown',
  );
});

test('a change of base, state or merge during the collection is named; a base tip unknown at the start is shown as null', () => {
  const recheck = (value: Partial<{ headSha: string; baseRef: string; state: 'open' | 'closed'; merged: boolean }>) =>
    codes(evaluate(observation({ recheck: complete({ headSha: head, baseRef: 'main', state: 'open' as const, merged: false, ...value }) })));
  assert.deepEqual(recheck({ baseRef: 'develop' }), ['indeterminate:BASE_CHANGED_DURING_COLLECTION']);
  assert.deepEqual(recheck({ state: 'closed' }), ['indeterminate:STATE_CHANGED_DURING_COLLECTION']);
  assert.deepEqual(recheck({ merged: true }), ['indeterminate:STATE_CHANGED_DURING_COLLECTION']);
  const start = observation({ baseTip: unknown('GITHUB_QUERY_FAILED') });
  const tipLater = evaluate({ ...start, final: { ...start.final, baseTip: complete('9'.repeat(40)) } });
  assert.deepEqual(
    [tipLater.pullRequest.baseTip, tipLater.completeness.baseTip, tipLater.reasons, tipLater.notes],
    [null, 'unknown:GITHUB_QUERY_FAILED', [], ['REQUIRED_SET_EMPTY_FROM_COMPLETE_AUTHORIZED_READS']],
  );
  const limited = evaluate(observation({ limitations: Array.from({ length: 9 }, (_, index) => `l${index}`) }));
  assert.deepEqual(limited.limitations, [...limitations, 'l0', 'l1', 'l2', 'l3', 'l4', 'l5', 'l6', 'l7']);
});

test('an unread comparison is not-read; a strict requirement without a comparison is unknown; a loose branch even with the base is not behind', () => {
  const unread = evaluate(observation({ comparison: null }));
  assert.deepEqual(
    [unread.completeness.comparison, unread.strict, unread.notes],
    ['not-read', { required: false, sources: [], state: 'not-required', behindBy: null }, ['REQUIRED_SET_EMPTY_FROM_COMPLETE_AUTHORIZED_READS']],
  );
  const loose = evaluate(observation({ classic: required(['build']), checkRuns: complete([run(1, 'build')]), comparison: unknown('GITHUB_QUERY_FAILED') }));
  assert.deepEqual([loose.outcome, loose.notes], ['satisfied', []]);
  const strict = evaluate(observation({ classic: required(['build'], null, true), checkRuns: complete([run(1, 'build')]), comparison: null }));
  assert.deepEqual(strict.strict, { required: true, sources: ['classic'], state: 'unknown', behindBy: null });
});

test('results of other commits and optional results are listed by id, bounded at thirty', () => {
  const evaluation = evaluate(
    observation({
      checkRuns: complete([
        ...Array.from({ length: 31 }, (_, index) => run(31 - index, 'x', { headSha: old, appId: null, appSlug: null })),
        ...Array.from({ length: 31 }, (_, index) => run(70 - index, `o${70 - index}`)),
        run(80, 'y', { appSlug: null }),
      ]),
    }),
  );
  assert.deepEqual(
    evaluation.otherSha,
    Array.from({ length: 30 }, (_, index) => runResult(index + 1, 'x', { sha: old, origin: 'app:unknown', attempt: null })),
  );
  assert.deepEqual(
    evaluation.optional.map(item => item.id),
    Array.from({ length: 30 }, (_, index) => 40 + index),
  );
  const unnamed = evaluate(observation({ checkRuns: complete([run(80, 'y', { appSlug: null })]) }));
  assert.deepEqual(unnamed.optional, [runResult(80, 'y', { origin: 'app:15368' })]);
});

test('optional results: runs then latest statuses per context by id; only a result neither satisfied nor waiting is noted', () => {
  const evaluation = evaluate(
    observation({
      classic: required(['build']),
      checkRuns: complete([
        run(3, 'b'),
        run(2, 'a'),
        run(4, 'c', { status: 'queued', conclusion: null }),
        run(1, 'build'),
        run(11, 'd', { conclusion: 'cancelled' }),
      ]),
      statuses: complete([
        status(6, 'q', 'failure'),
        status(8, 'p', 'success'),
        status(7, 'p', 'failure'),
        status(9, 'q', 'pending'),
        status(5, 'build', 'success'),
      ]),
    }),
  );
  assert.deepEqual(evaluation.optional, [
    runResult(2, 'a'),
    runResult(3, 'b'),
    runResult(4, 'c', { status: 'queued', conclusion: null, classification: 'waiting' }),
    runResult(11, 'd', { conclusion: 'cancelled', classification: 'uncertain' }),
    statusResult(8, 'p', 'success', 'satisfied'),
    statusResult(9, 'q', 'pending', 'waiting'),
  ]);
  assert.deepEqual(evaluation.requirements[0]!.results, [runResult(1, 'build'), statusResult(5, 'build', 'success', 'satisfied')]);
  assert.deepEqual([evaluation.outcome, evaluation.notes], ['satisfied', ['OPTIONAL_NOT_SATISFIED:d']]);
});

test('the worst result decides a requirement whatever its order; a skipped run satisfied next to a status is noted', () => {
  const ci = { classic: required(['ci']) };
  const worst = evaluate(
    observation({ ...ci, checkRuns: complete([run(1, 'ci', { conclusion: 'failure' })]), statuses: complete([status(9, 'ci', 'success')]) }),
  );
  assert.deepEqual(states(worst), [['ci', 'failed', ['REQUIRED_CHECK_FAILED']]]);
  const skipped = evaluate(
    observation({ ...ci, checkRuns: complete([run(1, 'ci', { conclusion: 'skipped' })]), statuses: complete([status(9, 'ci', 'success')]) }),
  );
  assert.deepEqual([skipped.outcome, skipped.notes], ['satisfied', ['SATISFIED_WITHOUT_RUN:ci']]);
  const latest = evaluate(
    observation({
      ...ci,
      checkRuns: complete([run(1, 'ci')]),
      statuses: complete([status(3, 'ci', 'failure'), status(5, 'ci', 'success'), status(4, 'ci', 'failure')]),
    }),
  );
  assert.deepEqual(latest.requirements[0]!.results, [runResult(1, 'ci'), statusResult(5, 'ci', 'success', 'satisfied')]);
  const results = evaluate(
    observation({
      ...ci,
      checkRuns: complete(Array.from({ length: 11 }, (_, index) => run(index + 1, 'ci', { appId: index + 1, checkSuiteId: index + 1, appSlug: null }))),
    }),
  );
  assert.deepEqual(
    results.requirements[0]!.results.map(item => item.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
  const others = evaluate(
    observation({
      classic: required(['ci'], 15368),
      checkRuns: complete(Array.from({ length: 11 }, (_, index) => run(index + 1, 'ci', { appId: index + 1, checkSuiteId: index + 1 }))),
    }),
  );
  assert.deepEqual(
    others.requirements[0]!.otherOrigin.map(item => item.id),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
  );
});

test('attempts are grouped by name, App and suite; suites of the same App are ordered by creation time', () => {
  const build = { classic: required(['build']) };
  const results = (evaluation: ReturnType<typeof evaluate>) => evaluation.requirements[0]!.results.map(item => [item.id, item.attempt?.superseded]);
  const sameSuite = evaluate(
    observation({ ...build, checkRuns: complete([run(1, 'build', { conclusion: 'failure', startedAt: null }), run(2, 'build', { startedAt: null })]) }),
  );
  assert.deepEqual([states(sameSuite), results(sameSuite)], [[['build', 'satisfied', []]], [[2, 1]]]);
  const at = '2026-11-14T10:01:00Z';
  const suiteless = evaluate(
    observation({
      ...build,
      checkRuns: complete([
        run(1, 'build', { checkSuiteId: null, conclusion: 'failure', startedAt: at }),
        run(2, 'build', { checkSuiteId: null, startedAt: at }),
      ]),
    }),
  );
  assert.deepEqual(states(suiteless), [['build', 'indeterminate', ['ATTEMPTS_INDISTINGUISHABLE']]], 'runs without a suite are separate attempts');
  const apps = evaluate(
    observation({
      ...build,
      checkRuns: complete([run(1, 'build', { appId: 1, appSlug: 'a' }), run(2, 'build', { appId: 2, appSlug: 'b', conclusion: 'failure' })]),
    }),
  );
  assert.deepEqual(results(apps), [
    [1, 0],
    [2, 0],
  ]);
  const mixed = evaluate(
    observation({
      ...build,
      checkRuns: complete([
        run(1, 'build', { appId: 1, conclusion: 'failure', checkSuiteId: 500 }),
        run(2, 'build', { appId: 2, checkSuiteId: 600 }),
        run(3, 'build', { appId: 1, checkSuiteId: 501 }),
      ]),
    }),
  );
  assert.deepEqual(
    [states(mixed), results(mixed)],
    [
      [['build', 'satisfied', []]],
      [
        [2, 0],
        [3, 1],
      ],
    ],
  );
  const twoSuites = (first: string, second: string) =>
    states(
      evaluate(
        observation({
          ...build,
          checkRuns: complete([run(1, 'build', { conclusion: 'failure', startedAt: first }), run(2, 'build', { checkSuiteId: 501, startedAt: second })]),
        }),
      ),
    );
  assert.deepEqual(twoSuites('x2026-11-14T10:01:00Z', '2026-11-14T10:02:00Z'), [['build', 'indeterminate', ['ATTEMPTS_INDISTINGUISHABLE']]]);
  assert.deepEqual(twoSuites('2026-11-14T10:01:00Zx', '2026-11-14T10:02:00Z'), [['build', 'indeterminate', ['ATTEMPTS_INDISTINGUISHABLE']]]);
  const three = evaluate(
    observation({
      ...build,
      checkRuns: complete([
        run(1, 'build', { checkSuiteId: 501, startedAt: '2026-11-14T10:09:00Z' }),
        run(2, 'build', { checkSuiteId: 502, startedAt: '2026-11-14T10:05:00Z', conclusion: 'failure' }),
        run(3, 'build', { checkSuiteId: 503, startedAt: '2026-11-14T10:07:00Z', conclusion: 'failure' }),
      ]),
    }),
  );
  assert.deepEqual([states(three), results(three)], [[['build', 'satisfied', []]], [[1, 2]]], 'the newest of three suites decides');
  const agreeing = evaluate(
    observation({ ...build, checkRuns: complete([run(1, 'build'), run(2, 'build', { checkSuiteId: 501, startedAt: run(1, 'build').startedAt })]) }),
  );
  assert.deepEqual(
    [states(agreeing), results(agreeing)],
    [
      [['build', 'satisfied', []]],
      [
        [1, 0],
        [2, 0],
      ],
    ],
    'indistinct suites that agree',
  );
});

test('a status counts for an App-bound requirement only when its Bot creator is tied to the App', () => {
  const bound = { classic: required(['ci'], 15368) };
  const creator = (id: number, state: string, value: { id: number; login: string; type: string } | null) => ({ ...status(id, 'ci', state), creator: value });
  const tied = (id: number, state: string) => creator(id, state, { id: 41898283, login: 'github-actions[bot]', type: 'Bot' });
  const check = (runs: RunFact[], statuses: Extract<Observed['statuses'], { state: 'complete' }>['value']) =>
    evaluate(observation({ ...bound, checkRuns: complete(runs), statuses: complete(statuses) }));
  const unknownSlug = check([run(1, 'ci', { appSlug: null })], [creator(9, 'success', { id: 1, login: 'undefined[bot]', type: 'Bot' })]);
  assert.deepEqual(states(unknownSlug), [['ci', 'indeterminate', ['STATUS_ORIGIN_UNVERIFIABLE']]]);
  assert.deepEqual(unknownSlug.requirements[0]!.results, [
    runResult(1, 'ci', { origin: 'app:15368' }),
    statusResult(9, 'ci', 'success', 'satisfied', 'creator:undefined[bot](Bot)'),
  ]);
  const user = check([run(1, 'ci')], [creator(9, 'failure', { id: 1, login: 'github-actions[bot]', type: 'User' })]);
  assert.deepEqual(
    [states(user), user.requirements[0]!.otherOrigin],
    [[['ci', 'satisfied', []]], [statusResult(9, 'ci', 'failure', 'failed', 'creator:github-actions[bot](User)')]],
  );
  for (const slug of ['github-actions', null]) {
    const anonymous = check([run(1, 'ci', { appSlug: slug })], [creator(9, 'failure', null)]);
    assert.deepEqual(
      [states(anonymous), anonymous.requirements[0]!.otherOrigin],
      [[['ci', 'satisfied', []]], [statusResult(9, 'ci', 'failure', 'failed', 'creator:unknown')]],
      String(slug),
    );
  }
  const unknownUser = check([run(1, 'ci', { appSlug: null })], [creator(9, 'failure', { id: 1, login: 'someone', type: 'User' })]);
  assert.deepEqual(states(unknownUser), [['ci', 'satisfied', []]]);
  const latestTied = check([run(1, 'ci')], [tied(9, 'success'), status(8, 'ci', 'failure')]);
  assert.deepEqual(
    [states(latestTied), latestTied.requirements[0]!.results, latestTied.requirements[0]!.otherOrigin, latestTied.notes],
    [[['ci', 'satisfied', []]], [runResult(1, 'ci'), statusResult(9, 'ci', 'success', 'satisfied', 'creator:github-actions[bot](Bot)')], [], []],
  );
  const hidden = check([run(1, 'ci')], [status(10, 'ci', 'success'), tied(9, 'failure')]);
  assert.deepEqual(hidden.requirements[0]!.otherOrigin, [statusResult(10, 'ci', 'success', 'satisfied')]);
});

test('a requirement whose results were not read is indeterminate on its own, whichever read failed', () => {
  const build = { classic: required(['build']) };
  const runs = evaluate(observation({ ...build, checkRuns: unknown('GITHUB_QUERY_FAILED') }));
  assert.deepEqual(
    [codes(runs), states(runs), runs.requirements[0]!.results, runs.otherSha, runs.optional],
    [['indeterminate:RESULTS_UNKNOWN:check-runs'], [['build', 'indeterminate', ['RESULTS_UNKNOWN']]], [], [], []],
  );
  const statuses = evaluate(observation({ ...build, checkRuns: complete([run(1, 'build')]), statuses: unknown('GITHUB_QUERY_FAILED') }));
  assert.deepEqual(
    [codes(statuses), states(statuses), statuses.requirements[0]!.results, statuses.optional],
    [['indeterminate:RESULTS_UNKNOWN:statuses'], [['build', 'indeterminate', ['RESULTS_UNKNOWN']]], [runResult(1, 'build')], []],
  );
});

test('unparsed results: each requirement keeps its own reason; an optional unparsed name is noted, an unnamed one only once as a reason', () => {
  const unparsed = (id: number, name: string) => run(id, name, { status: 'unparsed', conclusion: null, appId: null, appSlug: null, checkSuiteId: null });
  const evaluation = evaluate(
    observation({
      classic: required(['build', 'lint', 'absent']),
      checkRuns: complete([run(1, 'build'), unparsed(2, 'lint'), unparsed(3, 'opt'), unparsed(4, '')]),
      statuses: complete([{ id: 5, context: 'sopt', state: 'unparsed', creator: null, createdAt: null, updatedAt: null, url: null }]),
    }),
  );
  assert.deepEqual(states(evaluation), [
    ['build', 'satisfied', []],
    ['lint', 'indeterminate', ['RESULT_UNPARSED']],
    ['absent', 'waiting', ['REQUIRED_CHECK_ABSENT']],
  ]);
  assert.deepEqual(codes(evaluation), ['indeterminate:RESULT_UNPARSED_UNNAMED', 'indeterminate:RESULT_UNPARSED:lint', 'wait:REQUIRED_CHECK_ABSENT:absent']);
  assert.deepEqual([evaluation.optional, evaluation.notes], [[], ['OPTIONAL_RESULT_UNPARSED:opt', 'OPTIONAL_RESULT_UNPARSED:sopt']]);
});

test('the requirement view and the declared local gates are bounded', () => {
  const contexts = (count: number) => Array.from({ length: count }, (_, index) => `c${index}`);
  const hundred = evaluate(observation({ classic: required(contexts(100)), checkRuns: complete(contexts(100).map((name, index) => run(index + 1, name))) }));
  assert.deepEqual([hundred.requirements.length, hundred.notes], [100, []]);
  const more = evaluate(observation({ classic: required(contexts(101)), checkRuns: complete(contexts(101).map((name, index) => run(index + 1, name))) }));
  assert.deepEqual([more.requirements.length, more.notes], [100, ['REQUIREMENTS_VIEW_TRUNCATED:101']]);
  const declared = evaluate(observation(), { localRequiredChecks: contexts(33) });
  assert.deepEqual(declared.localGates.declared, contexts(32));
});

const accepted = (...value: MergeMethod[]) => complete(value);
const methods = (mergeCommit: boolean, squash: boolean, rebase: boolean) => complete({ mergeCommit, squash, rebase });
test('the accepted merge methods are the settings intersected with every pull request rule that restricts them', () => {
  assert.deepEqual(acceptedMergeMethods(methods(true, true, true), complete([])), accepted('merge', 'squash', 'rebase'), 'no rule restates the settings');
  assert.deepEqual(
    acceptedMergeMethods(methods(true, false, true), complete([])),
    accepted('merge', 'rebase'),
    'a method the settings do not allow is never accepted',
  );
  assert.deepEqual(
    acceptedMergeMethods(methods(true, true, true), complete([pullRequestRule(['merge', 'rebase']), pullRequestRule(['rebase'])])),
    accepted('rebase'),
    'the rules accumulate: the intersection of both',
  );
  assert.deepEqual(
    acceptedMergeMethods(methods(true, true, true), complete([pullRequestRule(['rebase']), pullRequestRule(['merge', 'rebase'])])),
    accepted('rebase'),
    'a later rule that allows more never widens the ones before it',
  );
  assert.deepEqual(acceptedMergeMethods(methods(true, true, true), complete([pullRequestRule([])])), accepted(), 'a rule that allows none leaves none');
  assert.deepEqual(
    acceptedMergeMethods(methods(true, true, true), complete([pullRequestRule(null)])),
    accepted('merge', 'squash', 'rebase'),
    'a rule that states no methods restricts nothing',
  );
  assert.equal(acceptedMergeMethods(unknown('GITHUB_ACCESS_DENIED'), complete([])).state, 'unknown', 'the settings unread never accept a method');
  assert.equal(acceptedMergeMethods(methods(false, false, true), unknown('GITHUB_QUERY_FAILED')).state, 'unknown', 'the rules unread never accept a method');
  assert.deepEqual(
    acceptedMergeMethods(
      methods(false, false, true),
      complete([{ type: 'pull_request', ruleset: { id: 11, sourceType: null, source: null }, unparsed: true }]),
    ),
    accepted('rebase'),
    'a rule that could not be interpreted states nothing about the methods',
  );
});

test('a conflict is confirmed only when no accepted method integrates the pull request, and its evidence names the fact that decided it', () => {
  const rebaseOnly = accepted('rebase');
  assert.deepEqual(conflictWithBase({ accepted: rebaseOnly, mergeable: true, rebaseable: false }), { conflict: 'conflict', evidence: 'rebaseable:false' });
  assert.deepEqual(
    conflictWithBase({ accepted: rebaseOnly, mergeable: false, rebaseable: true }),
    { conflict: 'none', evidence: null },
    'rebase integrates it',
  );
  assert.deepEqual(conflictWithBase({ accepted: rebaseOnly, mergeable: true, rebaseable: null }), { conflict: 'unknown', evidence: null });
  assert.deepEqual(
    conflictWithBase({ accepted: accepted('merge', 'rebase'), mergeable: true, rebaseable: false }),
    { conflict: 'none', evidence: null },
    'the merge commit integrates it',
  );
  assert.deepEqual(
    conflictWithBase({ accepted: accepted('squash'), mergeable: true, rebaseable: false }),
    { conflict: 'none', evidence: null },
    'a squash integrates it under the same conditions as a merge commit',
  );
  assert.deepEqual(conflictWithBase({ accepted: accepted('merge', 'squash', 'rebase'), mergeable: false, rebaseable: false }), {
    conflict: 'conflict',
    evidence: 'mergeable:false',
  });
  assert.deepEqual(conflictWithBase({ accepted: accepted('merge', 'rebase'), mergeable: false, rebaseable: null }), { conflict: 'unknown', evidence: null });
  assert.deepEqual(conflictWithBase({ accepted: unknown('GITHUB_ACCESS_DENIED'), mergeable: false, rebaseable: false }), {
    conflict: 'unknown',
    evidence: null,
  });
  assert.deepEqual(
    conflictWithBase({ accepted: accepted(), mergeable: true, rebaseable: true }),
    { conflict: 'unknown', evidence: null },
    'no method to decide with',
  );
});

test('the explanation of the checks decides the conflict by the accepted methods and names the fact behind it', () => {
  const rebaseOnly = evaluate(observation({ mergeSettings: methods(false, false, true) }, { mergeable: true, rebaseable: false }));
  assert.deepEqual([rebaseOnly.conflict, rebaseOnly.conflictEvidence, rebaseOnly.acceptedMergeMethods], ['conflict', 'rebaseable:false', accepted('rebase')]);
  const merged = evaluate(observation({ mergeSettings: methods(true, true, true) }, { mergeable: true, rebaseable: false }));
  assert.deepEqual([merged.conflict, merged.conflictEvidence], ['none', null], 'a method that integrates it leaves no conflict');
  const unread = evaluate(observation({ mergeSettings: unknown('GITHUB_ACCESS_DENIED') }, { mergeable: true, rebaseable: true }));
  assert.deepEqual(
    [unread.conflict, unread.conflictEvidence, unread.outcome],
    ['unknown', null, 'satisfied'],
    'unknown methods confirm nothing about the merge, and are no reason of their own',
  );
  const restricted = evaluate(
    observation({ mergeSettings: methods(true, true, true), rules: complete([pullRequestRule(['rebase'])]) }, { mergeable: true, rebaseable: false }),
  );
  assert.deepEqual([restricted.conflict, restricted.conflictEvidence], ['conflict', 'rebaseable:false'], 'the ruleset alone can leave rebase');
  const none = evaluate(observation({ mergeSettings: methods(false, false, false) }, { mergeable: true, rebaseable: true }));
  assert.deepEqual(
    [none.conflict, none.notes.includes('NO_ACCEPTED_MERGE_METHOD')],
    ['unknown', true],
    'a repository that accepts none never confirms a merge',
  );
});

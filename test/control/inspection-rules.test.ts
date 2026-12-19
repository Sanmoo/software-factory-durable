// Pure rules of the correlated inspection and consumption (no I/O, no clock).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  aggregateUsage,
  bootConsumption,
  boundedListWork,
  captureRemoval,
  captureState,
  compactWork,
  entryLinks,
  inspectionLimits,
  sessionCopy,
  trimEntry,
  chainOf,
  combineAggregates,
  definitionTransitions,
  entryRole,
  fitPage,
  heldExecutionOf,
  heldExecutions,
  historyEntries,
  page,
  pageArguments,
  pageState,
  phaseOf,
  usageActivity,
  sessionLocator,
  unreturnedFailure,
  usageSubjects,
  type UsageSubject,
} from '../../src/control/rules/inspection.js';
import { costCeilingView, costGap, costSpent } from '../../src/control/rules/budget.js';
import { executionsOf } from '../../src/control/rules/executions.js';
import type { ExecutionView, UsageObservation, WorkView } from '../../src/control/types.js';

type Work = Omit<WorkView, 'dispatch' | 'limits'>;
type Entry = Work['history'][number];
const at = '2026-11-15T10:00:00.000Z';
function work(overrides: Partial<Work> = {}): Work {
  return {
    work_id: '11111111-2222-4333-8444-555555555555',
    cycle: 1,
    predecessor: null,
    ticket: {
      tracker: 'github',
      repository: 'acme/project',
      repositoryId: 3,
      issueId: 30,
      nodeId: 'I_3',
      number: 3,
      url: 'https://github.com/acme/project/issues/3',
    },
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    result: 'open',
    authorization: {} as Work['authorization'],
    queue: { category: 'normal', sequence: 1, pending: false },
    impediments: [],
    dependencies: { latest: null, lastComplete: null },
    execution: null,
    branch: null,
    pullRequest: null,
    previousExecutions: [],
    questions: [],
    inputs: { cursor: null },
    budget: null,
    correction: null,
    pendingRecovery: null,
    admittedAt: at,
    history: [],
    ...overrides,
  };
}
/** An ended implementation Execution with one delivered, clean review round and no reviewer yet; only what the rules read. */
function basisExecution(executionId: string, overrides: Record<string, unknown> = {}): ExecutionView {
  return {
    executionId,
    invocationId: `${executionId}-inv`,
    mode: 'initial',
    state: 'ended',
    slot: { held: false, capacity: 1, reservedAt: at, releasedAt: at },
    dispatch: { intent: 'prepare-start-activate', phase: 'stopped', environment: null, boot: null, updatedAt: at },
    request: { policies: { skillPack: 'factory-skills-v6', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 } },
    start: { receiptId: 'r', confirmedAt: at },
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed' },
    held: null,
    review: { rounds: [{ round: 1, attempt: 1, state: 'delivered', reviewers: {}, conclusion: 'clean' }], verification: { status: 'verified', gates: [] } },
    ...overrides,
  } as unknown as ExecutionView;
}
const history: Work['history'] = [
  { at, event: 'admitted', origin: 'github-polling', sequence: 1 },
  { at, event: 'execution-started', origin: 'controller-dispatch', executionId: 'e-1' },
  { at, event: 'reviewer-started', origin: 'controller-dispatch', executionId: 'e-1', detail: 'r1:standards' },
  { at, event: 'reviewer-ended', origin: 'controller-dispatch', executionId: 'e-1', detail: 'r1:spec:clean' },
  { at, event: 'question-recorded', origin: 'controller-dispatch', questionId: 'q-1' },
  { at, event: 'execution-started', origin: 'controller-dispatch', executionId: 'e-2' },
  { at, event: 'budget-consumed', origin: 'controller-budget', executionId: 'e-2', detail: 'corrections' },
];

test('AC2 history entries carry sequence, role and links; filters by Execution and role compose', () => {
  const all = historyEntries(work({ history }), {});
  assert.deepEqual(
    all.map(item => [item.sequence, item.role]),
    [
      [0, null],
      [1, 'builder'],
      [2, 'standards'],
      [3, 'spec'],
      [4, null],
      [5, 'builder'],
      [6, null],
    ],
  );
  assert.deepEqual(all[4]!.links, { questionId: 'q-1' });
  assert.deepEqual(
    historyEntries(work({ history }), { execution: 'e-1' }).map(item => item.sequence),
    [1, 2, 3],
  );
  assert.deepEqual(
    historyEntries(work({ history }), { execution: 'e-1', role: 'spec' }).map(item => item.sequence),
    [3],
  );
  assert.deepEqual(
    historyEntries(work({ history }), { role: 'builder' }).map(item => item.sequence),
    [1, 5],
  );
  assert.equal(entryRole({ at, event: 'reviewer-started', origin: 'controller-dispatch', executionId: 'e', detail: 'not-a-round' }), 'builder');
});

test('AC2 pages are bounded and stable; fitting to a frame keeps a cursor to the rest', () => {
  assert.deepEqual(pageArguments({ limit: 10_000, cursor: -3 }), { cursor: 0, limit: 200 });
  const items = Array.from({ length: 7 }, (_, index) => index);
  const first = page(items, 9, { limit: 3 });
  assert.deepEqual([first.items, first.page.nextCursor, first.page.filtered, first.page.total], [[0, 1, 2], 3, 7, 9]);
  const last = page(items, 7, { cursor: 6, limit: 3 });
  assert.deepEqual([last.items, last.page.nextCursor], [[6], null]);
  const fitted = fitPage(first.items, first.page, kept => kept.length * 100, 150);
  assert.deepEqual([fitted.items, fitted.page.nextCursor, fitted.page.fitted, fitted.page.returned], [[0], 1, true, 1]);
});

test('AC4 evidence states: incomplete capture is partial, a page short of the end is truncated, removal wins, absent stays absent', () => {
  assert.equal(captureState({ state: 'partial' }, null), 'partial');
  assert.equal(captureState({ state: 'complete' }, 'expired'), 'expired');
  assert.equal(pageState({ state: 'complete', nextOffset: 10, bytes: 20 }), 'truncated');
  assert.equal(pageState({ state: 'complete', nextOffset: 20, bytes: 20 }), 'complete');
  assert.equal(pageState({ state: 'partial', nextOffset: 20, bytes: 20 }), 'partial');
  assert.equal(pageState({ state: 'absent', nextOffset: 0, bytes: 0 }), 'absent');
});

const subject = (overrides: Partial<UsageSubject> = {}): UsageSubject => ({
  executionId: 'e-1',
  role: 'builder',
  round: null,
  attempt: null,
  invocationId: 'i',
  outcome: 'completed',
  session: { sessionId: 's', mode: 'new' },
  missing: null,
  ...overrides,
});
const read = (ids: string[], options: { cost?: number | null; outcome?: 'ok' | 'error' | 'aborted'; malformed?: number } = {}): UsageObservation => ({
  state: 'read',
  sessionId: 's',
  malformed: options.malformed ?? 0,
  entries: ids.map(id => ({
    id,
    provider: 'p',
    model: 'm',
    outcome: options.outcome ?? 'ok',
    tokens: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, total: 16 },
    cost: options.cost === undefined ? 0.5 : options.cost,
  })),
});

test('AC6 a continued session is never summed again; failures/aborts count; unavailable is not zero', () => {
  const counted = new Set<string>();
  const first = usageActivity(subject(), read(['a', 'b']), counted);
  const continued = usageActivity(
    subject({ executionId: 'e-2', session: { sessionId: 's', mode: 'continue' } }),
    read(['a', 'b', 'c'], { outcome: 'aborted' }),
    counted,
  );
  assert.deepEqual([first.entries, first.tokens?.total, first.cost?.total], [2, 32, 1]);
  assert.deepEqual([continued.entries, continued.carriedEntries, continued.failedOrAborted, continued.tokens?.total], [1, 2, 1, 16]);
  const lost = usageActivity(subject({ executionId: 'e-3' }), { state: 'lost', code: 'SESSION_FILE_MISSING' }, counted);
  assert.deepEqual([lost.measurement, lost.tokens, lost.cost, lost.session.state], ['unavailable', null, null, 'absent']);
  const removed = usageActivity(subject({ executionId: 'e-4' }), { state: 'lost', code: 'SESSION_FILE_MISSING' }, counted, true);
  assert.deepEqual([removed.session.state, removed.code], ['removed', 'SESSION_REMOVED_BY_CLEANUP']);
  const missing = usageActivity(subject({ missing: { state: 'unknown', code: 'SESSION_NOT_RECORDED' } }), null, counted);
  assert.deepEqual([missing.measurement, missing.code], ['unavailable', 'SESSION_NOT_RECORDED']);
  const total = aggregateUsage([first, continued, lost]);
  assert.deepEqual([total.measurement, total.measured, total.unavailable, total.tokens?.total], ['partial', 2, 1, 48]);
  assert.equal(aggregateUsage([lost]).tokens, null, 'nothing measured is never a zero');
  assert.equal(aggregateUsage([]).measurement, 'unavailable');
  assert.equal(aggregateUsage([first]).measurement, 'complete');
});

test('AC6/AC7 unknown per-entry cost or unreadable entries make the measurement partial; cost is an SDK estimate without invented currency', () => {
  const noCost = usageActivity(subject(), read(['a'], { cost: null }), new Set());
  assert.deepEqual([noCost.measurement, noCost.cost], ['complete', null]);
  const gaps = usageActivity(subject(), read(['a'], { malformed: 2 }), new Set());
  assert.deepEqual([gaps.measurement, gaps.code], ['partial', 'USAGE_ENTRIES_UNREADABLE']);
  const measured = usageActivity(subject(), read(['a']), new Set());
  assert.deepEqual(measured.cost, { total: 0.5, unit: 'sdk-catalog-estimate', currency: null });
  const installation = combineAggregates([aggregateUsage([measured]), aggregateUsage([gaps])]);
  assert.deepEqual([installation.measurement, installation.tokens?.total], ['partial', 32]);
  assert.equal(combineAggregates([aggregateUsage([])]).measurement, 'unavailable');
});

test('AC6 usage subjects: one Builder per Execution plus each reviewer attempt that ran; carried opinions are not a new activity', () => {
  const execution = basisExecution('e-1');
  const reviewer = (role: 'standards' | 'spec', source?: 'carried') => ({
    invocationId: `${role}-i`,
    phaseId: 'p',
    promptSha256: 'x',
    state: 'ended' as const,
    requestedAt: at,
    receiptId: 'r',
    endedAt: at,
    failure: null,
    cessation: 'completion-observed' as const,
    input: { required: [], missing: [] },
    ...(source ? { source } : {}),
    opinion: {
      version: 1 as const,
      role,
      round: 1,
      attempt: 1,
      invocationId: `${role}-i`,
      reference: { workId: 'w', id: 'o' },
      session: { file: `/root/r/b/w-${role}/profile/sessions/s.jsonl` },
      model: { providerId: 'prov', modelId: `model-${role}` },
      profile: { id: 'p', modelBudget: null },
      input: { handoffIndexSha256: 'h', required: [], missing: [] },
      conclusion: 'clean' as const,
      code: null,
      coverage: null,
      findings: [],
      limitations: [],
      hostChecks: { reads: 0, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
      finalMessageSha256: null,
      recordedAt: at,
    },
  });
  execution.review!.rounds[0]!.reviewers = { standards: reviewer('standards'), spec: reviewer('spec', 'carried') };
  const subjects = usageSubjects(work({ execution }));
  assert.deepEqual(
    subjects.map(item => [item.role, item.missing?.code ?? null]),
    [
      ['builder', 'SESSION_NOT_RECORDED'],
      ['standards', null],
    ],
  );
  const chain = chainOf(work({ execution, history }), [], { ageSeconds: value => (value ? 60 : null), timeoutSeconds: null, lastPolledAt: at });
  assert.deepEqual(chain.models, [
    { role: 'standards', provider: 'prov', model: 'model-standards', source: 'opinion' },
    { role: 'spec', provider: 'prov', model: 'model-spec', source: 'opinion' },
  ]);
  assert.deepEqual(
    chain.references.map(item => item.kind),
    ['start-receipt', 'opinion', 'reviewer-session', 'opinion', 'reviewer-session'],
  );
  assert.equal(chain.executions[0]!.reviews[0]!.reviewers.find(item => item.role === 'spec')!.source, 'carried');
  assert.deepEqual(chain.observations[0], { source: 'polling', observedAt: at, ageSeconds: 60, completeness: 'unproven' }, 'no completeness proof given');
  assert.equal(chain.observations[1]!.completeness, 'not-evaluated');
});

test('the chain names the Model profile each role ran under, once for a Profile the roles share, and says nothing of a record that has none', () => {
  const named = basisExecution('e-1', {
    end: {
      at,
      outcome: 'completed',
      code: null,
      cessation: 'confirmed',
      session: { ref: 's-1', sha256: 'h', sessionId: 's-1', profile: { providerId: 'prov', modelId: 'm-builder', modelProfile: 'shared' } },
    },
  });
  const reviewer = (role: 'standards' | 'spec', model: { providerId: string; modelId: string; modelProfile?: string }) => ({
    invocationId: `${role}-i`,
    phaseId: 'p',
    promptSha256: 'x',
    state: 'ended' as const,
    requestedAt: at,
    receiptId: 'r',
    endedAt: at,
    failure: null,
    cessation: 'completion-observed' as const,
    input: { required: [], missing: [] },
    opinion: {
      version: 1 as const,
      role,
      round: 1,
      attempt: 1,
      invocationId: `${role}-i`,
      reference: { workId: 'w', id: `o-${role}` },
      session: { file: null },
      model,
      profile: { id: 'p', modelBudget: null },
      input: { handoffIndexSha256: 'h', required: [], missing: [] },
      conclusion: 'clean' as const,
      code: null,
      coverage: null,
      findings: [],
      limitations: [],
      hostChecks: { reads: 0, failedReads: [], requiredNotFullyRead: [], downgraded: [] },
      finalMessageSha256: null,
      recordedAt: at,
    },
  });
  named.review!.rounds[0]!.reviewers = {
    standards: reviewer('standards', { providerId: 'prov', modelId: 'm-builder', modelProfile: 'shared' }),
    // A record written before the Profiles had names: no name, and the inspection still reads it.
    spec: reviewer('spec', { providerId: 'prov', modelId: 'm-old' }),
  };
  const chain = chainOf(work({ execution: named, history }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: at });
  assert.deepEqual(chain.models, [
    { role: 'builder', provider: 'prov', model: 'm-builder', modelProfile: 'shared', source: 'builder-session' },
    { role: 'standards', provider: 'prov', model: 'm-builder', modelProfile: 'shared', source: 'opinion' },
    { role: 'spec', provider: 'prov', model: 'm-old', source: 'opinion' },
  ]);
});

test('each review round shows the branch its capture read, or that HEAD was detached', () => {
  const review = (round: number, branch: string | null, summary: boolean = true) => ({
    round,
    attempt: 1,
    state: 'delivered',
    conclusion: 'clean',
    handoff: { summary: summary ? { branch, head: 'b'.repeat(40) } : null },
    reviewers: {},
  });
  const execution = basisExecution('e-1', {
    review: {
      rounds: [review(1, 'factory/3-abcdef12'), review(2, null), review(3, null, false)],
      verification: { status: 'verified', gates: [] },
    },
  });
  const chain = chainOf(work({ execution }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(
    chain.executions[0]!.reviews.map(item => item.branch),
    ['factory/3-abcdef12', 'HEAD destacado', null],
  );
});

test('AC1 phase/wait is derived in priority order and always names the next step it knows', () => {
  assert.equal(phaseOf(work(), []).code, 'idle');
  assert.deepEqual(phaseOf(work({ impediments: [{ code: 'RECOVERY_BLOCKED', scope: 'work', owner: 'operator', nextStep: 'decide' }] }), []), {
    code: 'blocked',
    waitingFor: 'impediment:RECOVERY_BLOCKED',
    nextStep: 'decide',
  });
  assert.equal(phaseOf(work({ queue: { category: 'repair', sequence: 1, pending: true } }), []).code, 'queued-repair');
  const notPublishable = [{ code: 'PUBLICATION_NOT_PUBLISHABLE', scope: 'work' as const, owner: 'developer' as const, nextStep: 'resume' }];
  assert.equal(phaseOf(work({ queue: { category: 'normal', sequence: 1, pending: true }, impediments: notPublishable }), []).code, 'queued');
  assert.equal(phaseOf(work({ impediments: notPublishable }), []).code, 'blocked');
  assert.equal(
    phaseOf(
      work({
        result: 'delivered',
        cleanup: {
          state: 'pending',
          eligibility: { eligible: true, reasons: [], checkedAt: at },
          evidence: [],
          resources: [],
          protected: [],
          sweeps: 1,
          lastSweepAt: at,
          nextStep: 'retry',
        },
      }),
      [],
    ).code,
    'delivered-cleanup-pending',
  );
  const question = { questionId: 'q-1', state: 'open' } as never;
  assert.equal(
    phaseOf(work({ impediments: [{ code: 'QUESTION_PENDING', scope: 'work', owner: 'developer', nextStep: 'answer' }] }), [question]).code,
    'awaiting-answer',
  );
});

test('the chain tells whether a resumed Builder continued the earlier session or replaced it, and why', () => {
  const session = { mode: 'replace', reason: 'SESSION_UNREADABLE', previousExecutionId: 'e-1', previous: null, decidedAt: at };
  const resumed = basisExecution('e-2', { request: { policies: null, session } });
  const chain = chainOf(work({ execution: resumed }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(chain.executions[0]!.session, { mode: 'replace', reason: 'SESSION_UNREADABLE' });
});

test('review LOW: a pager always makes progress — a single oversized entry is returned trimmed with a marker', () => {
  const big = historyEntries(work({ history: [{ at, event: 'checks-evaluated', origin: 'controller-checks', detail: 'z'.repeat(10_000) }] }), {});
  const paged = page(big, 1, {});
  const fitted = fitPage(paged.items, paged.page, items => JSON.stringify(items).length, 3000, trimEntry);
  assert.equal(fitted.items.length, 1);
  assert.match((fitted.items[0]!.entry as { detail: string }).detail, /\[TRUNCATED 10000 characters\]$/);
  assert.equal(fitted.page.nextCursor, null);
});

test('review LOW: freshness is `complete` only with a completeness proof; otherwise unproven/incomplete', () => {
  const chain = chainOf(work({ feedback: { requests: [], pullRequestCursor: null, observedAt: at, ignored: [] } }), [], {
    ageSeconds: () => 1,
    timeoutSeconds: null,
    lastPolledAt: at,
  });
  assert.deepEqual(
    chain.observations.map(item => [item.source, item.completeness]),
    [
      ['polling', 'unproven'],
      ['dependencies', 'not-evaluated'],
      ['feedback', 'unproven'],
    ],
  );
  const proven = chainOf(work(), [], { ageSeconds: () => 1, timeoutSeconds: null, lastPolledAt: at, lastPolledCompleteness: 'complete' });
  assert.equal(proven.observations[0]!.completeness, 'complete');
});

test('review MED: a reviewer session without a recorded hash is measured but never complete', () => {
  const unverified = usageActivity(subject({ role: 'standards' }), { ...read(['a']), integrity: 'unverified' } as UsageObservation, new Set());
  assert.deepEqual([unverified.measurement, unverified.code], ['partial', 'SESSION_INTEGRITY_UNVERIFIED']);
});

// Acceptance finding A7: a lost Execution never returned its session, so nothing was recorded on its end; the tokens it spent were dropped.
test('A7: the Builder of a LOST Execution is measured from the session its invocation left in the lost boot: partial, with a code that says how it ended', () => {
  const lostExecution = {
    ...basisExecution('e-lost'),
    start: { receiptId: 'r', confirmedAt: at },
    end: { at, outcome: 'failure' as const, code: 'SANDBOX_ENVIRONMENT_ENDED', cessation: 'confirmed' as const, session: null },
  };
  lostExecution.dispatch = { ...lostExecution.dispatch, boot: 'boot-current' };
  const failed = {
    ...basisExecution('e-failed'),
    start: { receiptId: 'r', confirmedAt: at },
    end: { at, outcome: 'failure' as const, code: 'WORKER_SKILL_PACK_DRIFT', cessation: 'confirmed' as const, session: null },
  };
  const loss = {
    at,
    executionId: 'e-lost',
    boot: 'boot-lost',
    environment: null,
    reason: 'Terminated',
    terminatedAt: null,
    confirmed: { commit: null, source: 'none' as const, branch: 'b', origin: { state: 'unknown' as const, code: 'X' } },
    consumption: { executionMs: 1 },
    session: { invocationId: lostExecution.invocationId, disposition: 'conserved-as-evidence' as const },
    marker: { state: 'absent' as const },
  } as unknown as NonNullable<Work['losses']>[number];
  const subjects = usageSubjects(work({ previousExecutions: [lostExecution, failed], losses: [loss] }));
  assert.deepEqual(
    subjects.map(item => [item.executionId, item.missing?.code ?? null, item.lost ?? null]),
    [
      ['e-lost', null, { boot: 'boot-lost' }],
      ['e-failed', 'SESSION_NOT_RECORDED', null],
    ],
    'only a recorded loss, or a failure in a known boot, is searched; a failure without a boot stays unrecorded',
  );
  const lost = subjects[0]!;
  assert.deepEqual(sessionLocator(work({ previousExecutions: [lostExecution, failed], losses: [loss] }), lost), {
    invocation: { executionId: 'e-lost', invocationId: lostExecution.invocationId },
  });
  const counted = new Set<string>();
  const unverified = (observation: UsageObservation): UsageObservation =>
    observation.state === 'read' ? { ...observation, integrity: 'unverified' } : observation;
  const measured = usageActivity(lost, unverified(read(['a', 'b'], { outcome: 'aborted' })), counted);
  assert.deepEqual(
    [
      measured.measurement,
      measured.code,
      measured.entries,
      measured.tokens?.total,
      measured.failedOrAborted,
      measured.session.sessionId,
      measured.session.state,
    ],
    ['partial', 'SESSION_ENDED_BY_LOSS', 2, 32, 2, 's', 'partial'],
  );
  assert.deepEqual(
    [aggregateUsage([measured]).measurement, aggregateUsage([measured]).tokens?.total],
    ['partial', 32],
    'its tokens enter the total, which stays partial',
  );
  // Entries the SDK wrote but that cannot be read are still the stronger reason.
  assert.equal(usageActivity(lost, unverified(read(['c'], { malformed: 1 })), new Set()).code, 'USAGE_ENTRIES_UNREADABLE');
  // Nothing found for the invocation (a boot launched before the launch record existed, or a worker that wrote no session): unavailable, never zero.
  const unfound = usageActivity(lost, { state: 'unavailable', code: 'SESSION_NOT_RECORDED' }, new Set());
  assert.deepEqual([unfound.measurement, unfound.code, unfound.tokens, unfound.session.state], ['unavailable', 'SESSION_NOT_RECORDED', null, 'unknown']);
  const removed = usageActivity(lost, { state: 'lost', code: 'SESSION_FILE_MISSING' }, new Set(), true);
  assert.deepEqual([removed.measurement, removed.code], ['unavailable', 'SESSION_REMOVED_BY_CLEANUP']);
});

test('the boot consumption of a Work that went through two kinds of sandbox names both and sums their measured boots', () => {
  const boot = (id: string, seconds: number) =>
    ({ boot: id, begin: 'start', end: 'end', size: 's', startedAt: at, endedAt: at, seconds, state: 'measured' }) as const;
  const view = bootConsumption([
    { status: 'reported', name: 'First sandbox', unit: 'first-seconds', boots: [boot('a', 10)] },
    { status: 'reported', name: 'Second sandbox', unit: 'second-seconds', boots: [boot('b', 5)] },
    { status: 'reported', name: 'First sandbox', unit: 'first-seconds', boots: [boot('c', 1)] },
  ]);
  assert.deepEqual([view.sandboxes, view.seconds, view.measured], [['First sandbox', 'Second sandbox'], 16, 3]);
  assert.deepEqual(bootConsumption([{ status: 'unavailable', code: 'BOOT_USAGE_NOT_MEASURED' }]).sandboxes, []);
});

test('the inspection limits bound a page to 50 by default, 200 at most, and a log page to 16 KiB', () => {
  assert.deepEqual({ ...inspectionLimits }, { defaultPage: 50, maxPage: 200, logPageBytes: 16384 });
  assert.ok(Object.isFrozen(inspectionLimits));
});

test('a role comes from a reviewer event detail, else from the dispatch, clock or recovery origin of an Execution event', () => {
  const entry = (event: string, origin: string, detail?: unknown, executionId: string | null = 'e') =>
    ({ at, event, origin, ...(executionId === null ? {} : { executionId }), ...(detail === undefined ? {} : { detail }) }) as Entry;
  const cases: [Entry, string | null][] = [
    [entry('reviewer-started', 'controller-dispatch', 'r1:standards', ''), null],
    [entry('reviewer-started', 'controller-dispatch', 'r1:standards', null), null],
    [entry('opinion-recorded', 'controller-budget', 'r12:spec'), 'spec'],
    [entry('reviewer-ended', 'controller-budget', 'r3:standards:clean'), 'standards'],
    [entry('reviewer-ended', 'controller-budget', 'r3:standardsx'), null],
    [entry('reviewer-ended', 'controller-budget', 'xr3:spec'), null],
    [entry('reviewer-ended', 'controller-budget', 'r:spec'), null],
    [entry('xreviewer-ended', 'controller-budget', 'r1:spec'), null],
    [entry('execution-started', 'controller-budget', 'r1:spec'), null],
    [entry('reviewer-ended', 'controller-budget', 7), null],
    [entry('reviewer-ended', 'controller-budget', ['r1:spec']), null],
    [entry('execution-started', 'controller-dispatch'), 'builder'],
    [entry('clock-fired', 'controller-clock'), 'builder'],
    [entry('recovered', 'controller-recovery'), 'builder'],
    [entry('recovered', 'controller-recovery', 'r1:spec'), 'builder'],
  ];
  assert.deepEqual(
    cases.map(([item]) => entryRole(item)),
    cases.map(([, role]) => role),
  );
});

test('the links of an entry are its non-empty string identities, nothing else', () => {
  const entry = {
    at,
    event: 'x',
    origin: 'controller-dispatch',
    executionId: 'e',
    questionId: 'q',
    correctionId: 'c',
    feedbackId: 'f',
    scopeUpdateId: 's',
    evaluationId: 'v',
    detail: 'd',
  } as unknown as Entry;
  assert.deepEqual(entryLinks(entry), { executionId: 'e', questionId: 'q', correctionId: 'c', feedbackId: 'f', scopeUpdateId: 's', evaluationId: 'v' });
  assert.deepEqual(entryLinks({ at, event: 'x', origin: 'o', executionId: '', questionId: 3 } as unknown as Entry), {});
  assert.deepEqual(historyEntries(work({ history: [{ at, event: 'admitted', origin: 'github-polling', sequence: 1 }] }), {}), [
    { sequence: 0, role: null, executionId: null, links: {}, entry: { at, event: 'admitted', origin: 'github-polling', sequence: 1 } },
  ]);
});

test('page arguments take only safe non-negative cursors and positive limits up to the maximum', () => {
  assert.deepEqual(
    [{}, { cursor: 2, limit: 1 }, { cursor: 0, limit: 0 }, { limit: 200 }, { limit: 201 }, { cursor: 1.5, limit: 2.5 }, { cursor: -1, limit: -1 }].map(filter =>
      pageArguments(filter),
    ),
    [
      { cursor: 0, limit: 50 },
      { cursor: 2, limit: 1 },
      { cursor: 0, limit: 50 },
      { cursor: 0, limit: 200 },
      { cursor: 0, limit: 200 },
      { cursor: 0, limit: 50 },
      { cursor: 0, limit: 50 },
    ],
  );
  assert.deepEqual(page(['a', 'b', 'c'], 5, { cursor: 1, limit: 1 }), {
    items: ['b'],
    page: { cursor: 1, limit: 1, returned: 1, filtered: 3, total: 5, nextCursor: 2, fitted: false },
  });
  assert.deepEqual(page(['a', 'b', 'c'], 5, { cursor: 2, limit: 1 }).page.nextCursor, null);
});

test('fitting a page cuts it by thirds from the end, keeps a cursor past what it kept, and leaves a fitting page untouched', () => {
  const items = Array.from({ length: 10 }, (_, index) => index);
  const view = { cursor: 2, limit: 10, returned: 10, filtered: 12, total: 12, nextCursor: null, fitted: false };
  const fits = fitPage(items, view, () => 1, 1);
  assert.equal(fits.items, items);
  assert.equal(fits.page, view);
  assert.deepEqual(
    fitPage(
      items,
      view,
      kept => kept.length * 10,
      50,
      () => -1,
    ),
    {
      items: [0, 1, 2, 3],
      page: { ...view, returned: 4, nextCursor: 6, fitted: true },
    },
  );
  assert.deepEqual(
    fitPage(items, view, () => 100, 50),
    { items: [], page: { ...view, returned: 0, nextCursor: 2, fitted: true } },
  );
  const empty = { ...view, returned: 0, filtered: 2 };
  assert.deepEqual(
    fitPage(
      [],
      empty,
      () => 100,
      50,
      item => item,
    ),
    { items: [], page: empty },
  );
});

test('a trimmed entry keeps its first 2048 characters and says how long it was; an entry without detail is unchanged', () => {
  const entryOf = (detail?: string) =>
    historyEntries(
      work({ history: [{ at, event: 'checks-evaluated', origin: 'controller-checks', ...(detail === undefined ? {} : { detail }) } as Entry] }),
      {},
    )[0]!;
  const plain = entryOf();
  assert.deepEqual(trimEntry(plain), plain);
  assert.equal((trimEntry(entryOf('abc')).entry as { detail: string }).detail, 'abc[TRUNCATED 3 characters]');
  const long = (trimEntry(entryOf('a'.repeat(2048) + 'b'.repeat(952))).entry as { detail: string }).detail;
  assert.equal(long, 'a'.repeat(2048) + '[TRUNCATED 3000 characters]');
  const listed = { ...plain, entry: { ...plain.entry, detail: ['x'] } } as unknown as typeof plain;
  assert.deepEqual(trimEntry(listed), listed);
});

test('the Executions of a Work are the earlier ones, then the current one unless it is already among them', () => {
  const first = basisExecution('e-1');
  const second = basisExecution('e-2');
  assert.deepEqual(
    executionsOf(work({ previousExecutions: [first], execution: second })).map(item => item.executionId),
    ['e-1', 'e-2'],
  );
  assert.deepEqual(
    executionsOf(work({ previousExecutions: [first, second], execution: basisExecution('e-1') })).map(item => item.executionId),
    ['e-1', 'e-2'],
  );
  assert.deepEqual(
    executionsOf(work({ execution: second })).map(item => item.executionId),
    ['e-2'],
  );
});

test('the chain names each Execution by its purpose, in request priority', () => {
  const purpose = (request: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    chainOf(work({ execution: basisExecution('e', { request: { policies: null, ...request }, ...extra }) }), [], {
      ageSeconds: () => null,
      timeoutSeconds: null,
      lastPolledAt: null,
    }).executions[0]!.purpose;
  assert.deepEqual(
    [
      purpose({ publication: {}, reconciliation: {}, repair: {}, resume: {} }, { interruption: {}, mode: 'recovery' }),
      purpose({ reconciliation: {}, repair: {}, resume: {} }, { interruption: {}, mode: 'recovery' }),
      purpose({ repair: {}, resume: {} }, { interruption: {}, mode: 'recovery' }),
      purpose({ resume: {} }, { interruption: {}, mode: 'recovery' }),
      purpose({ resume: {} }, { mode: 'recovery' }),
      purpose({}, { mode: 'recovery' }),
      purpose({}),
    ],
    ['publication', 'reconciliation', 'repair', 'recovery', 'resumption', 'recovery', 'implementation'],
  );
});

test('a chained Execution carries its outcome, charge, duration, recoveries, blocked request and start, and every reviewer that ran', () => {
  const execution = basisExecution('e-1', {
    state: 'held',
    dispatch: { intent: 'prepare-start-activate', phase: 'booted', environment: 'env-1', boot: 'boot-1', updatedAt: at },
    end: null,
    held: { code: 'HELD_CODE' },
    charge: { kind: 'corrections', state: 'charged' },
    timing: { duration: { kind: 'measured' } },
    recovery: [{}, {}],
    blockedRequest: { reference: 'ref', code: 'REQUEST_LOST', override: { request_id: 'o-1', at, operator: 'op', extra: 'x' } },
    blockedStart: { code: 'START_REFUSED', detail: 'd', retry: { request_id: 'r-1', at, remedy: 'rebuild', extra: 'x' } },
    review: {
      verification: { status: 'refused', gates: [] },
      rounds: [
        {
          round: 1,
          attempt: 2,
          kind: 'final',
          branch: null,
          conclusion: 'findings',
          reviewers: {
            standards: { state: 'failed', failure: { code: 'REVIEWER_FAILED' } },
            spec: {
              state: 'ended',
              attempt: 3,
              source: 'carried',
              opinion: { conclusion: 'clean', reference: { workId: 'w', id: 'o' }, session: {}, model: { providerId: 'pv', modelId: 'mv' } },
            },
          },
        },
        {
          round: 2,
          attempt: 1,
          conclusion: null,
          reviewers: {
            spec: {
              state: 'ended',
              opinion: { conclusion: 'findings', reference: { workId: 'w', id: 'p' }, session: {}, model: { providerId: 'pv', modelId: 'mv' } },
            },
          },
        },
        { round: 3, attempt: 1, conclusion: null, reviewers: { standards: { state: 'started' } } },
        { round: 4, attempt: 1, conclusion: null },
      ],
    },
  });
  const chain = chainOf(work({ execution }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(chain.executions, [
    {
      executionId: 'e-1',
      mode: 'initial',
      state: 'held',
      phase: 'booted',
      purpose: 'implementation',
      outcome: null,
      code: 'HELD_CODE',
      cause: null,
      adapter: null,
      definitionCommit: null,
      environment: 'env-1',
      boot: 'boot-1',
      startedAt: at,
      harness: 'pi',
      profile: null,
      endedAt: null,
      charge: 'corrections:charged',
      duration: 'measured',
      verification: 'refused',
      treatments: [],
      gates: [],
      recoveries: 2,
      mcp: { active: null, calls: {} },
      blockedRequest: { reference: 'ref', code: 'REQUEST_LOST', state: 'overridden', override: { request_id: 'o-1', at, operator: 'op' } },
      blockedStart: { code: 'START_REFUSED', detail: 'd', state: 'retried', retry: { request_id: 'r-1', at, remedy: 'rebuild' } },
      reviews: [
        {
          round: 1,
          attempt: 2,
          kind: 'final',
          branch: null,
          conclusion: 'findings',
          reviewers: [
            { role: 'standards', state: 'failed', attempt: 1, conclusion: 'REVIEWER_FAILED', source: null, opinion: null, harness: null, profile: null },
            { role: 'spec', state: 'ended', attempt: 3, conclusion: 'clean', source: 'carried', opinion: 'w/o', harness: null, profile: null },
          ],
        },
        {
          round: 2,
          attempt: 1,
          kind: 'review',
          branch: null,
          conclusion: null,
          reviewers: [
            { role: 'spec', state: 'ended', attempt: 1, conclusion: 'findings', source: 'notification', opinion: 'w/p', harness: null, profile: null },
          ],
        },
        {
          round: 3,
          attempt: 1,
          kind: 'review',
          branch: null,
          conclusion: null,
          reviewers: [{ role: 'standards', state: 'started', attempt: 1, conclusion: null, source: null, opinion: null, harness: null, profile: null }],
        },
        { round: 4, attempt: 1, kind: 'review', branch: null, conclusion: null, reviewers: [] },
      ],
    },
  ]);
  assert.deepEqual(chain.references, [
    { kind: 'start-receipt', executionId: 'e-1', reference: 'r' },
    { kind: 'opinion', executionId: 'e-1', reference: 'w/o' },
    { kind: 'opinion', executionId: 'e-1', reference: 'w/p' },
  ]);
  const bare = basisExecution('e-2', {
    start: null,
    request: { policies: {}, mcpProfiles: ['erros', 'traces'] },
    end: {
      at,
      outcome: 'failure',
      code: 'END_CODE',
      cessation: 'confirmed',
      cause: { kind: 'tool-failure', inFlight: { tool: 'bash', elapsedMs: 7 } },
      mcpCalls: { fonte: 2 },
    },
    held: { code: 'HELD_CODE' },
    review: undefined,
    blockedRequest: { reference: 'ref', code: 'REQUEST_LOST', override: null },
    blockedStart: { code: 'START_REFUSED', detail: null, retry: null },
  });
  assert.deepEqual(chainOf(work({ execution: bare }), [], { ageSeconds: () => null, timeoutSeconds: 9, lastPolledAt: null }).executions[0], {
    executionId: 'e-2',
    mode: 'initial',
    state: 'ended',
    phase: 'stopped',
    purpose: 'implementation',
    outcome: 'failure',
    code: 'END_CODE',
    cause: { kind: 'tool-failure', inFlight: { tool: 'bash', elapsedMs: 7 } },
    adapter: null,
    definitionCommit: null,
    environment: null,
    boot: null,
    startedAt: null,
    harness: null,
    profile: null,
    endedAt: at,
    charge: null,
    duration: 'not-started',
    verification: null,
    treatments: [],
    gates: null,
    recoveries: 0,
    mcp: { active: ['erros', 'traces'], calls: { fonte: 2 } },
    blockedRequest: { reference: 'ref', code: 'REQUEST_LOST', state: 'blocking', override: null },
    blockedStart: { code: 'START_REFUSED', detail: null, state: 'blocking', retry: null },
    reviews: [],
  });
  const started = chainOf(work({ execution: basisExecution('e-3', { end: null, timing: {}, review: { rounds: [] } }) }), [], {
    ageSeconds: () => null,
    timeoutSeconds: null,
    lastPolledAt: null,
  });
  assert.deepEqual(
    [
      started.executions[0]!.duration,
      started.executions[0]!.outcome,
      started.executions[0]!.code,
      started.executions[0]!.blockedRequest,
      started.executions[0]!.blockedStart,
      started.executions[0]!.verification,
    ],
    ['unknown', null, null, null, null, null],
  );
});

test('a chained Execution lists each finding of its verification with its treatment, justification and divergences; an earlier record says what is unknown', () => {
  const treatments = [
    {
      round: 1,
      role: 'spec',
      findingId: 'S1',
      outcome: 'not-adopted',
      basis: 'requirement',
      summary: 'A página não cita o Ticket',
      justification: 'O Ticket não pede a citação',
      divergences: [],
    },
    { round: 1, role: 'standards', findingId: 'H1', outcome: 'fixed', basis: 'heuristic', summary: 's', justification: 'j', divergences: ['fix-not-reviewed'] },
    { round: 2, role: 'standards', findingId: 'H2', outcome: 'missing', basis: 'rule', summary: 's', justification: null, divergences: [] },
    { round: 1, role: 'spec', findingId: 'S2', outcome: 'missing' },
  ];
  const execution = basisExecution('e-1', { review: { rounds: [], verification: { status: 'not-verified', gates: [], treatments } } });
  const chain = chainOf(work({ execution }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(chain.executions[0]!.treatments, [
    { ...treatments[0], unknown: [] },
    { ...treatments[1], unknown: [] },
    { ...treatments[2], unknown: [] },
    {
      round: 1,
      role: 'spec',
      findingId: 'S2',
      outcome: 'missing',
      basis: null,
      summary: null,
      justification: null,
      divergences: null,
      unknown: ['basis', 'summary', 'justification', 'divergences'],
    },
  ]);
  const compacted = compactWork({ ...work({ execution }), dispatch: null, limits: null } as unknown as WorkView);
  assert.deepEqual(compacted.execution!.review!.verification!.treatments, [], 'the compacted Work leaves them to the chain');
});

test('a chained Execution shows its declared gates with result and reason, an empty list when none was declared, nothing before its verification', () => {
  const chained = (review: unknown) =>
    chainOf(work({ execution: basisExecution('e-1', { review }) }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null }).executions[0]!
      .gates;
  const round = (number: number, gates: { id: string; outcome: string; reason: string | null }[]) => ({
    round: number,
    attempt: 1,
    conclusion: 'clean',
    reviewers: {},
    declarations: { treatments: [], gates },
  });
  assert.deepEqual(chained({ rounds: [round(1, [])], verification: { status: 'verified', reasons: [], gates: [] } }), [], 'no gate declared');
  assert.equal(chained({ rounds: [round(1, [])] }), null, 'not verified yet: nothing to say about gates');
  assert.equal(
    chainOf(work({ execution: basisExecution('e-1', { review: undefined }) }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null })
      .executions[0]!.gates,
    null,
    'inspections are not composed: no review and nothing to say about gates',
  );
  const declared = {
    rounds: [
      round(1, [{ id: 'old', outcome: 'passed', reason: null }]),
      round(2, [
        { id: 'test', outcome: 'passed', reason: null },
        { id: 'bench', outcome: 'failed', reason: 'no GPU in the guest' },
      ]),
      round(3, []),
    ],
    verification: {
      status: 'verified',
      reasons: [],
      gates: [
        { id: 'test', outcome: 'passed', reason: null, requiredCheck: null },
        { id: 'bench', outcome: 'failed', reason: 'no GPU in the guest', requiredCheck: null },
      ],
    },
  };
  assert.deepEqual(
    chained(declared),
    [
      { id: 'test', outcome: 'passed', reason: null },
      { id: 'bench', outcome: 'failed', reason: 'no GPU in the guest' },
    ],
    'the declaration as the verification recorded it: what the Builder declared and why',
  );
  // A verification recorded before the declaration carried a reason has none: the view says null, never undefined.
  const legacy = { ...declared, verification: { ...declared.verification, gates: [{ id: 'old', outcome: 'passed', requiredCheck: null }] } };
  assert.deepEqual(chained(legacy), [{ id: 'old', outcome: 'passed', reason: null }]);
});

test('the chain of a Jira Work correlates its questions, sessions, models, evidence and every side dimension with its freshness', () => {
  const session = (ref: string, modelId: string) => ({ ref, sha256: `${ref}-sha`, sessionId: ref, profile: { providerId: 'prov', modelId } });
  const ended = (executionId: string, modelId: string) =>
    basisExecution(executionId, { end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: session(`s-${executionId}`, modelId) } });
  const jira = work({
    ticket: { tracker: 'jira', key: 'PROJ-1', url: 'https://jira.example/browse/PROJ-1' } as never,
    branch: 'factory/proj-1',
    previousExecutions: [ended('e-1', 'model-a'), ended('e-2', 'model-a'), ended('e-3', 'model-b')],
    execution: basisExecution('e-4', { start: null, end: null, request: { policies: { skillPack: 'pack' } } }),
    history: [
      { at, event: 'admitted', origin: 'jira-polling', sequence: 1 },
      { at, event: 'question-recorded', origin: 'controller-dispatch', questionId: 'q-1' },
      { at: '2026-11-15T11:00:00.000Z', event: 'execution-started', origin: 'controller-dispatch', executionId: 'e-4' },
    ] as never,
    dependencies: { latest: { observedAt: 'deps-at', completeness: 'complete' }, lastComplete: null } as never,
    correction: { correctionId: 'c-1', trigger: 'feedback', consumed: false } as never,
    corrections: [{}, {}] as never,
    feedback: { observedAt: null, requests: [{ state: 'pending' }, { state: 'done' }, { state: 'pending' }] } as never,
    publication: {
      state: 'linked',
      discoveries: [
        { observedAt: 'old', outcome: 'incomplete', branch: { state: 'present' } },
        { observedAt: 'pub-at', outcome: 'found', branch: { state: 'present' } },
      ],
      pullRequest: { number: 7, url: 'https://pr/7', draft: true, merged: false, state: 'open' },
      verified: { head: 'h' },
      nextStep: 'publish-step',
    } as never,
    checks: {
      latest: {
        observedAt: 'checks-at',
        at: 'checks-evaluated-at',
        completeness: { a: 'complete', b: 'not-applicable' },
        outcome: 'success',
        pullRequest: { headSha: 'h' },
      },
    } as never,
    readiness: {
      latest: { at: 'ready-at', decision: 'ready', source: 'github' },
      internal: 'ready',
      flag: { observed: 'ready-for-review' },
      nextStep: 'merge-it',
    } as never,
    delivery: {
      state: 'watching',
      observations: [
        { observedAt: 'old', outcome: 'unavailable' },
        { observedAt: 'delivery-at', outcome: 'merged' },
      ],
      merge: { mergedAt: 'merged-at', mergeCommitSha: 'm' },
    } as never,
    cleanup: {
      state: 'pending',
      evidence: [{ reference: { workId: 'w', id: 'ev' } }, { reference: null }],
      resources: [{ kind: 'branch', state: 'removed', extra: 1 }],
      nextStep: 'clean-it',
    } as never,
  });
  const questions = [
    {
      questionId: 'q-1',
      executionId: 'e-1',
      state: 'answered',
      publication: { state: 'published', comment: { url: 'https://c/1' } },
      content: { reference: { workId: 'w', id: 'qc1' } },
    },
    {
      questionId: 'q-2',
      executionId: 'e-4',
      state: 'open',
      publication: { state: 'pending', comment: null },
      content: { reference: { workId: 'w', id: 'qc2' } },
    },
  ] as never[];
  const ages: (string | null)[] = [];
  const chain = chainOf(jira, questions, {
    ageSeconds: value => (ages.push(value), value ? 5 : null),
    timeoutSeconds: 600,
    lastPolledAt: null,
    lastPolledCompleteness: 'complete',
  });
  const { executions, phase, ...rest } = chain;
  assert.deepEqual(
    executions.map(item => item.executionId),
    ['e-1', 'e-2', 'e-3', 'e-4'],
  );
  assert.equal(phase.code, 'awaiting-answer');
  assert.deepEqual(rest, {
    ticket: { key: 'PROJ-1', url: 'https://jira.example/browse/PROJ-1' },
    work: { work_id: '11111111-2222-4333-8444-555555555555', cycle: 1, predecessor: null, result: 'open', admittedAt: at, branch: 'factory/proj-1' },
    lastActivity: { at: '2026-11-15T11:00:00.000Z', event: 'execution-started' },
    questions: [
      { questionId: 'q-1', executionId: 'e-1', state: 'answered', publication: 'published', url: 'https://c/1' },
      { questionId: 'q-2', executionId: 'e-4', state: 'open', publication: 'pending', url: null },
    ],
    corrections: { current: { correctionId: 'c-1', trigger: 'feedback', consumed: false }, closed: 2, feedback: { pending: 2, total: 3 } },
    publication: { state: 'linked', pullRequest: { number: 7, url: 'https://pr/7', draft: true, state: 'open' }, verifiedHead: 'h', nextStep: 'publish-step' },
    checks: { outcome: 'success', headSha: 'h', at: 'checks-evaluated-at' },
    readiness: { internal: 'ready', flag: 'ready-for-review', nextStep: 'merge-it' },
    delivery: { state: 'watching', mergedAt: 'merged-at', mergeCommitSha: 'm' },
    cleanup: { state: 'pending', resources: [{ kind: 'branch', state: 'removed' }], nextStep: 'clean-it' },
    references: [
      { kind: 'question-content', executionId: 'e-1', reference: 'w/qc1' },
      { kind: 'question-content', executionId: 'e-4', reference: 'w/qc2' },
      { kind: 'start-receipt', executionId: 'e-1', reference: 'r' },
      { kind: 'builder-session', executionId: 'e-1', reference: 's-e-1' },
      { kind: 'start-receipt', executionId: 'e-2', reference: 'r' },
      { kind: 'builder-session', executionId: 'e-2', reference: 's-e-2' },
      { kind: 'start-receipt', executionId: 'e-3', reference: 'r' },
      { kind: 'builder-session', executionId: 'e-3', reference: 's-e-3' },
      { kind: 'preserved-evidence', executionId: null, reference: 'w/ev' },
    ],
    models: [
      { role: 'builder', provider: 'prov', model: 'model-a', source: 'builder-session' },
      { role: 'builder', provider: 'prov', model: 'model-b', source: 'builder-session' },
    ],
    configuration: { builder: { skillPack: 'pack' }, timeoutSeconds: 600 },
    observations: [
      { source: 'polling', observedAt: null, ageSeconds: null, completeness: 'not-observed-this-run' },
      { source: 'dependencies', observedAt: 'deps-at', ageSeconds: 5, completeness: 'complete' },
      { source: 'publication', observedAt: 'pub-at', ageSeconds: 5, completeness: 'complete' },
      { source: 'checks', observedAt: 'checks-at', ageSeconds: 5, completeness: 'complete' },
      { source: 'readiness', observedAt: 'ready-at', ageSeconds: 5, completeness: 'derived-github' },
      { source: 'delivery', observedAt: 'delivery-at', ageSeconds: 5, completeness: 'complete' },
      { source: 'feedback', observedAt: null, ageSeconds: null, completeness: 'not-observed' },
    ],
  });
  assert.deepEqual(ages, [null, 'deps-at', 'pub-at', 'checks-at', 'ready-at', 'delivery-at', null]);
  const empty = chainOf(work(), [], { ageSeconds: () => 1, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(
    [empty.lastActivity, empty.publication, empty.checks, empty.readiness, empty.delivery, empty.cleanup, empty.corrections, empty.configuration],
    [null, null, null, null, null, null, { current: null, closed: 0, feedback: { pending: 0, total: 0 } }, { builder: null, timeoutSeconds: null }],
  );
  assert.deepEqual(empty.ticket, { repository: 'acme/project', number: 3, url: 'https://github.com/acme/project/issues/3' });
});

test('the freshness of each side read is incomplete when the read says so, and absent sides are not observed', () => {
  const observations = (overrides: Partial<Work>) =>
    chainOf(work(overrides), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null })
      .observations.slice(2)
      .map(item => [item.source, item.completeness]);
  const publication = (discoveries: unknown[]) => ({ state: 'linked', discoveries, pullRequest: null, verified: null, nextStep: null }) as never;
  const delivery = (observations: unknown[]) => ({ state: 'merged', observations }) as never;
  assert.deepEqual(
    [
      ...observations({ publication: publication([]) }),
      ...observations({ publication: publication([{ observedAt: at, outcome: 'incomplete', branch: { state: 'present' } }]) }),
      ...observations({ publication: publication([{ observedAt: at, outcome: 'found', branch: { state: 'unknown' } }]) }),
      ...observations({ delivery: delivery([]) }),
      ...observations({ delivery: delivery([{ observedAt: at, outcome: 'unavailable' }]) }),
      ...observations({ delivery: delivery([{ observedAt: at, outcome: 'merge-unconfirmed' }]) }),
      ...observations({ checks: { latest: { observedAt: at, completeness: { a: 'complete', b: 'partial' }, pullRequest: { headSha: 'h' } } } as never }),
      ...observations({ readiness: { latest: { at, decision: 'unknown', source: 'github' }, flag: {} } as never }),
    ],
    [
      ['publication', 'not-observed'],
      ['publication', 'incomplete'],
      ['publication', 'incomplete'],
      ['delivery', 'not-observed'],
      ['delivery', 'incomplete'],
      ['delivery', 'incomplete'],
      ['checks', 'incomplete'],
      ['readiness', 'incomplete'],
    ],
  );
  const merged = chainOf(
    work({
      publication: {
        state: 'merged',
        discoveries: [],
        pullRequest: { number: 1, url: 'u', draft: false, merged: true, state: 'closed' },
        verified: null,
        nextStep: null,
      } as never,
      delivery: { state: 'merged', observations: [] } as never,
      correction: { correctionId: 'c', consumed: true } as never,
    }),
    [],
    { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null },
  );
  assert.deepEqual(
    [merged.publication, merged.delivery, merged.corrections.current],
    [
      { state: 'merged', pullRequest: { number: 1, url: 'u', draft: false, state: 'merged' }, verifiedHead: null, nextStep: null },
      { state: 'merged', mergedAt: null, mergeCommitSha: null },
      { correctionId: 'c', trigger: null, consumed: true },
    ],
  );
});

test('the phase follows priority: delivered, a cancellation stopping on a held Execution, held, executing or reviewing, open question, impediment, queue, awaiting human, publication, idle', () => {
  const cleanup = (state: string) => ({ state, nextStep: `next-${state}` }) as never;
  const running = (state: string, held: boolean, roundState = 'delivered') =>
    basisExecution('e', { state, slot: { held }, review: { rounds: [{ state: 'delivered' }, { state: roundState }] } });
  const blocking = { impediments: [{ code: 'X', scope: 'work', owner: 'operator', nextStep: 'fix' }] } as Partial<Work>;
  const open = [{ questionId: 'q-9', state: 'open' }] as never[];
  const cancelling = {
    execution: basisExecution('e-7', {
      state: 'held',
      slot: { held: true },
      end: null,
      held: { code: 'REVIEWER_RETRY_LIMIT', phase: 'review', at, nextStep: 'decide' },
    }),
    cancellation: { request_id: 'c', requestedAt: at, state: 'stopping', ceasedAt: null, executionId: 'e-7', nextStep: 'stop' },
  } as Partial<Work>;
  const watching = (internal: string, observed = 'ready') => ({
    delivery: { state: 'watching' } as never,
    readiness: { internal, flag: { observed }, nextStep: 'ready-step' } as never,
  });
  const cases: [Partial<Work>, never[], ReturnType<typeof phaseOf>][] = [
    [{ result: 'delivered', execution: running('started', true), ...blocking }, open, { code: 'delivered', waitingFor: null, nextStep: null }],
    [{ result: 'delivered', cleanup: cleanup('complete') }, [], { code: 'delivered', waitingFor: null, nextStep: null }],
    [
      { ...cancelling, ...blocking },
      open,
      {
        code: 'cancelling-held',
        waitingFor: 'held:REVIEWER_RETRY_LIMIT',
        nextStep:
          'The cancellation waits for the confirmed cessation of Execution e-7, which is held with REVIEWER_RETRY_LIMIT since ' +
          '2026-11-15T10:00:00.000Z; its Slot stays occupied until a controller restart confirms that cessation.',
      },
    ],
    [
      { ...cancelling, cancellation: { ...cancelling.cancellation!, state: 'ceased' } },
      [],
      { code: 'held', waitingFor: 'held:REVIEWER_RETRY_LIMIT', nextStep: 'decide' },
    ],
    [
      { result: 'delivered', cleanup: cleanup('waiting') },
      [],
      { code: 'delivered-cleanup-waiting', waitingFor: 'cleanup-eligibility', nextStep: 'next-waiting' },
    ],
    [{ result: 'delivered', cleanup: cleanup('failed') }, [], { code: 'delivered-cleanup-failed', waitingFor: 'cleanup', nextStep: 'next-failed' }],
    [{ execution: running('started', true), ...blocking }, open, { code: 'executing', waitingFor: null, nextStep: null }],
    [{ execution: running('reserved', true, 'reviewing') }, [], { code: 'reviewing', waitingFor: null, nextStep: null }],
    [
      { execution: basisExecution('e', { state: 'started', slot: { held: true }, review: undefined }) },
      [],
      { code: 'executing', waitingFor: null, nextStep: null },
    ],
    [{ execution: running('started', false) }, [], { code: 'idle', waitingFor: null, nextStep: null }],
    [{ execution: running('ended', true) }, [], { code: 'idle', waitingFor: null, nextStep: null }],
    [
      blocking,
      [{ questionId: 'q-1', state: 'answered' }, ...open] as never[],
      { code: 'awaiting-answer', waitingFor: 'question:q-9', nextStep: 'Answer with `factory answer q-9 <text>` or on the Ticket.' },
    ],
    [{ ...blocking, queue: { category: 'normal', sequence: 1, pending: true } }, [], { code: 'blocked', waitingFor: 'impediment:X', nextStep: 'fix' }],
    [
      { queue: { category: 'normal', sequence: 1, pending: true }, ...watching('ready') },
      [],
      { code: 'queued', waitingFor: 'slot-or-dependencies', nextStep: null },
    ],
    [{ queue: { category: 'repair', sequence: 1, pending: true } }, [], { code: 'queued-repair', waitingFor: 'slot-or-dependencies', nextStep: null }],
    [
      { ...watching('ready'), publication: { state: 'linked' } as never },
      [],
      { code: 'awaiting-human', waitingFor: 'human-review-and-merge', nextStep: 'ready-step' },
    ],
    // A merge of the own pull request whose delivery is not decided yet is no human review, ready evidence or not.
    [
      {
        delivery: { state: 'watching', observations: [{ outcome: 'merge-unconfirmed' }], nextStep: 'reach-step' } as never,
        readiness: { internal: 'ready', flag: { observed: 'ready' }, nextStep: 'ready-step' } as never,
      },
      [],
      { code: 'awaiting-readiness', waitingFor: 'delivery', nextStep: 'reach-step' },
    ],
    [watching('ready', 'draft'), [], { code: 'awaiting-readiness', waitingFor: 'readiness', nextStep: 'ready-step' }],
    [watching('ready', 'unknown'), [], { code: 'awaiting-readiness', waitingFor: 'readiness', nextStep: 'ready-step' }],
    [watching('not-ready'), [], { code: 'awaiting-readiness', waitingFor: 'readiness', nextStep: 'ready-step' }],
    [watching('unknown'), [], { code: 'awaiting-readiness', waitingFor: 'readiness', nextStep: 'ready-step' }],
    [{ delivery: { state: 'watching' } as never }, [], { code: 'idle', waitingFor: null, nextStep: null }],
    [
      { delivery: { state: 'merged' } as never, readiness: { internal: 'ready', nextStep: 's' } as never },
      [],
      { code: 'idle', waitingFor: null, nextStep: null },
    ],
    [
      {
        execution: basisExecution('e-held', {
          state: 'held',
          slot: { held: true, capacity: 1, reservedAt: at, releasedAt: null },
          end: null,
          held: { code: 'REVALIDATE_UNEXPECTED_FAILURE', phase: 'booted', at, nextStep: 'The Slot stays occupied until a controller restart.' },
        }),
      },
      [],
      { code: 'held', waitingFor: 'held:REVALIDATE_UNEXPECTED_FAILURE', nextStep: 'The Slot stays occupied until a controller restart.' },
    ],
    [{ ...blocking }, [], { code: 'blocked', waitingFor: 'impediment:X', nextStep: 'fix' }],
    [{ publication: { state: 'linked', nextStep: 'pub-step' } as never }, [], { code: 'publication-linked', waitingFor: null, nextStep: 'pub-step' }],
    // A Delivered Base whose merge commit was not read yet: the Work waits with that code, before its queue or its publication.
    [
      {
        baseMergeCommitUnread: { code: 'BASE_MERGE_COMMIT_UNREAD', base: 'w-base', branch: 'factory/1-a', since: 'at', nextStep: 'unread-step' },
        queue: { category: 'normal', sequence: 1, pending: true },
      },
      [],
      { code: 'BASE_MERGE_COMMIT_UNREAD', waitingFor: 'base-merge-commit:w-base', nextStep: 'unread-step' },
    ],
    [
      {
        result: 'cancelled',
        baseMergeCommitUnread: { code: 'BASE_MERGE_COMMIT_UNREAD', base: 'w-base', branch: 'factory/1-a', since: 'at', nextStep: 'unread-step' },
      },
      [],
      { code: 'idle', waitingFor: null, nextStep: null },
    ],
  ];
  assert.deepEqual(
    cases.map(([overrides, questions]) => phaseOf(work(overrides), questions)),
    cases.map(([, , phase]) => phase),
  );
});

test('a measured activity reports its tokens, models, failures and rounded cost; an unmeasured one says why, never zero', () => {
  const entry = (id: string, provider: string, model: string, outcome: string, cost: number | null) => ({
    id,
    provider,
    model,
    outcome,
    tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
    cost,
  });
  const observation = {
    state: 'read',
    sessionId: 's',
    malformed: 0,
    entries: [entry('a', 'p', 'm1', 'error', 0.1), entry('b', 'p', 'm2', 'ok', 0.2), entry('c', 'p', 'm1', 'ok', 0)],
  } as UsageObservation;
  const reviewer = subject({ role: 'spec', round: 2, attempt: 3, invocationId: 'inv', outcome: 'clean', session: { sessionId: null, mode: 'continue' } });
  assert.deepEqual(usageActivity(reviewer, observation, new Set()), {
    executionId: 'e-1',
    role: 'spec',
    round: 2,
    attempt: 3,
    invocationId: 'inv',
    outcome: 'clean',
    session: { sessionId: 's', mode: 'continue', state: 'complete' },
    models: [
      { provider: 'p', model: 'm1' },
      { provider: 'p', model: 'm2' },
    ],
    measurement: 'complete',
    code: null,
    carriedEntries: 0,
    entries: 3,
    failedOrAborted: 1,
    tokens: { input: 3, output: 6, cacheRead: 9, cacheWrite: 12, total: 30 },
    cost: { total: 0.3, unit: 'sdk-catalog-estimate', currency: null },
  });
  const carried = usageActivity(subject({ session: null }), observation, new Set(['s:a', 's:b', 's:c']));
  assert.deepEqual(
    [carried.session, carried.entries, carried.carriedEntries, carried.tokens, carried.cost, carried.models],
    [
      { sessionId: 's', mode: null, state: 'complete' },
      0,
      3,
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      { total: 0, unit: 'sdk-catalog-estimate', currency: null },
      [],
    ],
  );
  const unmeasured = {
    executionId: 'e-1',
    role: 'builder',
    round: null,
    attempt: null,
    invocationId: 'i',
    outcome: 'completed',
    models: [],
    measurement: 'unavailable',
    carriedEntries: 0,
    entries: 0,
    failedOrAborted: 0,
    tokens: null,
    cost: null,
  };
  assert.deepEqual(usageActivity(subject(), null, new Set()), {
    ...unmeasured,
    session: { sessionId: 's', mode: 'new', state: 'unknown' },
    code: 'USAGE_OBSERVATION_NOT_COMPOSED',
  });
  assert.deepEqual(usageActivity(subject({ session: null }), { state: 'unavailable', code: 'SESSION_NOT_RECORDED' } as UsageObservation, new Set()), {
    ...unmeasured,
    session: { sessionId: null, mode: null, state: 'unknown' },
    code: 'SESSION_NOT_RECORDED',
  });
  const missing = subject({ missing: { state: 'absent', code: 'NOT_STARTED' } });
  assert.deepEqual(usageActivity(missing, observation, new Set(), true), {
    ...unmeasured,
    session: { sessionId: 's', mode: 'new', state: 'absent' },
    code: 'NOT_STARTED',
  });
});

test('a lost session the cleanup removed is removed or expired by who removed it; a read session is never relabelled', () => {
  const lost = { state: 'lost', code: 'SESSION_FILE_MISSING' } as UsageObservation;
  const removal = (removedBy: boolean | 'expired' | 'removed', observation: UsageObservation = lost) => {
    const activity = usageActivity(subject(), observation, new Set(), removedBy);
    return [activity.session.state, activity.code];
  };
  assert.deepEqual(
    [removal(false), removal(true), removal('removed'), removal('expired'), removal('expired', read(['a']))],
    [
      ['absent', 'SESSION_FILE_MISSING'],
      ['removed', 'SESSION_REMOVED_BY_CLEANUP'],
      ['removed', 'SESSION_REMOVED_BY_EXPLICIT_CLEANUP'],
      ['expired', 'SESSION_EXPIRED_BY_RETENTION'],
      ['complete', null],
    ],
  );
});

test('aggregates sum only measured activities and carry a cost only when every measured part has one', () => {
  const complete = usageActivity(subject(), read(['a'], { cost: 0.1 }), new Set());
  const costless = usageActivity(subject(), read(['b'], { cost: null }), new Set());
  const partial = usageActivity(subject(), read(['c'], { cost: 0.2, malformed: 1 }), new Set());
  const unavailable = usageActivity(subject(), null, new Set());
  const tokens = (times: number) => ({ input: 10 * times, output: 5 * times, cacheRead: times, cacheWrite: 0, total: 16 * times });
  const estimate = (total: number) => ({ total, unit: 'sdk-catalog-estimate', currency: null });
  assert.deepEqual(aggregateUsage([complete, partial]), {
    measurement: 'partial',
    activities: 2,
    measured: 2,
    unavailable: 0,
    tokens: tokens(2),
    cost: estimate(0.3),
  });
  assert.deepEqual(aggregateUsage([complete, costless]), {
    measurement: 'complete',
    activities: 2,
    measured: 2,
    unavailable: 0,
    tokens: tokens(2),
    cost: null,
  });
  assert.deepEqual(aggregateUsage([unavailable]), { measurement: 'unavailable', activities: 1, measured: 0, unavailable: 1, tokens: null, cost: null });
  assert.deepEqual(aggregateUsage([]), { measurement: 'unavailable', activities: 0, measured: 0, unavailable: 0, tokens: null, cost: null });
  const empty = aggregateUsage([]);
  assert.deepEqual(combineAggregates([aggregateUsage([complete]), empty, aggregateUsage([partial])]), {
    measurement: 'partial',
    activities: 2,
    measured: 2,
    unavailable: 0,
    tokens: tokens(2),
    cost: estimate(0.3),
  });
  assert.deepEqual(combineAggregates([aggregateUsage([complete]), empty]), {
    measurement: 'complete',
    activities: 1,
    measured: 1,
    unavailable: 0,
    tokens: tokens(1),
    cost: estimate(0.1),
  });
  assert.equal(
    combineAggregates([{ ...aggregateUsage([complete]), unavailable: 1 }]).measurement,
    'partial',
    'an unavailable activity is never complete, whatever a part claims',
  );
  assert.deepEqual(combineAggregates([aggregateUsage([complete]), aggregateUsage([unavailable])]), {
    measurement: 'partial',
    activities: 2,
    measured: 1,
    unavailable: 1,
    tokens: tokens(1),
    cost: estimate(0.1),
  });
  assert.equal(combineAggregates([aggregateUsage([complete]), aggregateUsage([costless])]).cost, null);
  assert.deepEqual(combineAggregates([]), { measurement: 'unavailable', activities: 0, measured: 0, unavailable: 0, tokens: null, cost: null });
});

test('usage subjects: the Builder session of each Execution, and each reviewer that started, with why a session cannot be read', () => {
  const session = { ref: 'ref-1', sha256: 'sha-1', sessionId: 'sid-1', profile: { providerId: 'p', modelId: 'm' } };
  const opinion = (file: string | null, mode?: string) => ({ conclusion: 'clean', session: { file, ...(mode ? { mode } : {}) } });
  const recorded = basisExecution('e-1', {
    request: { policies: null, session: { mode: 'continue' } },
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session },
    review: {
      rounds: [
        {
          round: 1,
          reviewers: {
            standards: { state: 'ended', invocationId: 'rs', receiptId: 'x', attempt: 2, opinion: opinion('/s/standards.jsonl', 'continue') },
            spec: { state: 'not-required', invocationId: 'rn', receiptId: null },
          },
        },
        {
          round: 2,
          reviewers: {
            standards: { state: 'failed', invocationId: 'rf', receiptId: null, failure: { code: 'REVIEWER_UNREACHABLE' } },
            spec: { state: 'ended', invocationId: 'rp', receiptId: null, opinion: opinion(null) },
          },
        },
        { round: 3, reviewers: { standards: { state: 'started', invocationId: 'rx', receiptId: 'y' } } },
        { round: 4 },
      ],
    },
  });
  const unstarted = basisExecution('e-2', { start: null, end: null, state: 'reserved', review: undefined });
  const uncertain = { ...unstarted, dispatch: { ...unstarted.dispatch, boot: 'boot-1' } };
  const subjects = usageSubjects(work({ previousExecutions: [recorded], execution: uncertain }));
  assert.deepEqual(subjects, [
    {
      executionId: 'e-1',
      role: 'builder',
      activation: 'working',
      round: null,
      attempt: null,
      invocationId: 'e-1-inv',
      outcome: 'completed',
      session: { sessionId: 'sid-1', mode: 'continue' },
      missing: null,
    },
    {
      executionId: 'e-1',
      role: 'standards',
      round: 1,
      attempt: 2,
      invocationId: 'rs',
      outcome: 'clean',
      session: { sessionId: null, mode: 'continue' },
      missing: null,
    },
    {
      executionId: 'e-1',
      role: 'standards',
      round: 2,
      attempt: 1,
      invocationId: 'rf',
      outcome: 'REVIEWER_UNREACHABLE',
      session: null,
      missing: { state: 'absent', code: 'NOT_STARTED' },
    },
    {
      executionId: 'e-1',
      role: 'spec',
      round: 2,
      attempt: 1,
      invocationId: 'rp',
      outcome: 'clean',
      session: { sessionId: null, mode: 'new' },
      missing: { state: 'unknown', code: 'SESSION_NOT_RECORDED' },
    },
    {
      executionId: 'e-1',
      role: 'standards',
      round: 3,
      attempt: 1,
      invocationId: 'rx',
      outcome: 'started',
      session: null,
      missing: { state: 'unknown', code: 'SESSION_NOT_RECORDED' },
    },
    {
      executionId: 'e-2',
      role: 'builder',
      activation: 'working',
      round: null,
      attempt: null,
      invocationId: 'e-2-inv',
      outcome: 'reserved',
      session: null,
      missing: { state: 'absent', code: 'NOT_STARTED' },
    },
  ]);
  const freshSession = basisExecution('e-3', { end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session }, review: undefined });
  assert.deepEqual(usageSubjects(work({ execution: freshSession }))[0]!.session, { sessionId: 'sid-1', mode: 'new' });
});

const unstartedReviewer = (invocationId: string, overrides: Record<string, unknown> = {}) => ({
  state: 'failed',
  invocationId,
  receiptId: null,
  failure: { code: 'REVIEWER_LAUNCH_REFUSED' },
  cessation: 'never-started',
  ...overrides,
});
/** A Work whose Executions never confirmed a start: one released, one without a boot, one with a boot (uncertain), with their Reviewers. */
const unstartedActivities = (uncertain: boolean) => {
  const notStarted = { start: null, end: null, review: undefined };
  const released = basisExecution('e-released', { ...notStarted, state: 'released' });
  const bootless = basisExecution('e-bootless', { ...notStarted, state: 'reserved' });
  const booted = basisExecution('e-booted', { ...notStarted, state: 'reserved' });
  const reviewed = basisExecution('e-reviewed', {
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: { ref: 'ref-1', sha256: 'sha-1', sessionId: 'sid-1' } },
    review: {
      rounds: [
        {
          round: 1,
          reviewers: {
            standards: unstartedReviewer('never'),
            spec: uncertain ? unstartedReviewer('requested', { state: 'requested', failure: null, cessation: null }) : unstartedReviewer('never-spec'),
          },
        },
      ],
    },
  });
  const executions = [released, { ...released, executionId: 'e-released-booted', dispatch: { ...released.dispatch, boot: 'boot-1' } }, bootless, reviewed];
  if (uncertain) executions.push({ ...booted, dispatch: { ...booted.dispatch, boot: 'boot-2' } });
  return work({ previousExecutions: executions.slice(0, -1), execution: executions.at(-1)! });
};

test('usage subjects: an activity known to have run no model is not one; any other activity without a start stays without measurement', () => {
  assert.deepEqual(
    usageSubjects(unstartedActivities(false)).map(item => [item.executionId, item.role, item.invocationId]),
    [['e-reviewed', 'builder', 'e-reviewed-inv']],
    'a released Execution without a start (with a boot or without), one without a boot, and a never-started Reviewer without a receipt ran nothing',
  );
  assert.deepEqual(
    usageSubjects(unstartedActivities(true)).map(item => [item.executionId, item.role, item.invocationId, item.missing?.code ?? null]),
    [
      ['e-reviewed', 'builder', 'e-reviewed-inv', null],
      ['e-reviewed', 'spec', 'requested', 'NOT_STARTED'],
      ['e-booted', 'builder', 'e-booted-inv', 'NOT_STARTED'],
    ],
    'an uncertain start with a boot and a Reviewer requested but not yet confirmed may have run',
  );
  const receipted = basisExecution('e-1', { review: { rounds: [{ round: 1, reviewers: { standards: unstartedReviewer('r', { receiptId: 'x' }) } }] } });
  assert.deepEqual(
    usageSubjects(work({ execution: receipted })).map(item => [item.role, item.invocationId]),
    [
      ['builder', 'e-1-inv'],
      ['standards', 'r'],
    ],
    'a Reviewer with a start receipt ran, whatever its cessation says',
  );
  const releasedAfterStart = basisExecution('e-1', { state: 'released', review: undefined });
  assert.equal(usageSubjects(work({ execution: releasedAfterStart })).length, 1, 'a released Execution that started ran');
});

test('the cost and its ceiling view: a Work whose only unstarted activities ran nothing is complete, without a lower bound nor an unmeasured ceiling', () => {
  const observe = (item: UsageSubject) => (item.missing ? null : { ...read([item.invocationId!], { cost: 0.25 }), sessionId: item.invocationId! });
  const spentOf = (target: Work) => {
    const counted = new Set<string>();
    const activities = usageSubjects(target).map(item => usageActivity(item, observe(item), counted));
    return { aggregate: aggregateUsage(activities), spent: costSpent(activities) };
  };
  const ceiling = { limitUsd: 10, grantedUsd: 0 };
  const ranNothing = spentOf(unstartedActivities(false));
  assert.deepEqual([ranNothing.aggregate.measurement, ranNothing.aggregate.activities, ranNothing.aggregate.unavailable], ['complete', 1, 0]);
  assert.deepEqual(ranNothing.spent, { usd: 0.25, measurement: 'complete', measured: 1, unmeasured: 0 });
  assert.deepEqual(
    [costCeilingView(ceiling, ranNothing.spent).measurement, costCeilingView(ceiling, ranNothing.spent).ceilingWithoutMeasurement, costGap(0)],
    ['complete', false, ''],
  );
  const mayHaveRun = spentOf(unstartedActivities(true));
  assert.deepEqual(mayHaveRun.spent, { usd: 0.25, measurement: 'partial', measured: 1, unmeasured: 2 }, 'an activity that may have run keeps the cost a floor');
  assert.equal(costCeilingView(ceiling, mayHaveRun.spent).ceilingWithoutMeasurement, true);
  assert.equal(costGap(mayHaveRun.spent.unmeasured), ', a lower bound: 2 activities have no cost measurement');
});

test('a lost Builder is looked up in the last boot that lost it, only when it ended without a session', () => {
  const loss = (executionId: string, boot: string) => ({ executionId, boot }) as never;
  const losses = [loss('e-1', 'boot-a'), loss('e-other', 'boot-x'), loss('e-1', 'boot-b')];
  const ended = basisExecution('e-1', { review: undefined, request: { policies: null, session: { mode: 'continue' } } });
  assert.deepEqual(usageSubjects(work({ execution: ended, losses }))[0], {
    executionId: 'e-1',
    role: 'builder',
    activation: 'working',
    round: null,
    attempt: null,
    invocationId: 'e-1-inv',
    outcome: 'completed',
    session: { sessionId: null, mode: 'continue' },
    missing: null,
    lost: { boot: 'boot-b' },
  });
  assert.deepEqual(usageSubjects(work({ execution: basisExecution('e-1', { review: undefined }), losses }))[0]!.session, { sessionId: null, mode: 'new' });
  const running = usageSubjects(work({ execution: basisExecution('e-1', { review: undefined, end: null, state: 'started' }), losses }))[0]!;
  assert.deepEqual([running.missing, running.lost, running.outcome], [{ state: 'unknown', code: 'SESSION_NOT_RECORDED' }, undefined, 'started']);
  const returned = basisExecution('e-1', {
    review: undefined,
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: { sessionId: 'sid' } },
  });
  assert.equal('lost' in usageSubjects(work({ execution: returned, losses }))[0]!, false, 'a returned session is never looked up in a lost boot');
  const unrecorded = usageSubjects(work({ execution: basisExecution('e-1', { review: undefined }) }))[0]!;
  assert.deepEqual([unrecorded.missing, 'lost' in unrecorded], [{ state: 'unknown', code: 'SESSION_NOT_RECORDED' }, false]);
});

test('a session is located by the Builder ref or by the file of the reviewer of that round and invocation, else nowhere', () => {
  const execution = basisExecution('e-1', {
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: { ref: 'ref-1', sha256: 'sha-1' } },
    review: {
      rounds: [
        { round: 1, reviewers: { spec: { invocationId: 'r1', opinion: { session: { file: '/f/one.jsonl' } } } } },
        {
          round: 2,
          reviewers: {
            spec: { invocationId: 'r2', opinion: { session: { file: null } } },
            standards: { invocationId: 'r3', opinion: { session: { file: '/f/three.jsonl' } } },
          },
        },
        { round: 3 },
      ],
    },
  });
  const owner = work({ execution });
  const reviewer = (round: number, role: 'spec' | 'standards', invocationId: string) => subject({ role, round, invocationId });
  assert.deepEqual(
    [
      sessionLocator(owner, subject()),
      sessionLocator(owner, subject({ missing: { state: 'absent', code: 'NOT_STARTED' } })),
      sessionLocator(owner, subject({ executionId: 'e-9' })),
      sessionLocator(work({ execution: basisExecution('e-1') }), subject()),
      sessionLocator(owner, reviewer(1, 'spec', 'r1')),
      sessionLocator(owner, reviewer(2, 'spec', 'r1')),
      sessionLocator(owner, reviewer(1, 'spec', 'r2')),
      sessionLocator(owner, reviewer(2, 'spec', 'r2')),
      sessionLocator(owner, reviewer(2, 'standards', 'r3')),
      sessionLocator(owner, reviewer(3, 'standards', 'r3')),
      sessionLocator(work({ execution: basisExecution('e-1', { review: undefined }) }), reviewer(1, 'spec', 'r1')),
      sessionLocator(
        work({ execution: basisExecution('e-1', { review: { rounds: [{ round: 1, reviewers: { spec: { invocationId: 'r1' } } }] } }) }),
        reviewer(1, 'spec', 'r1'),
      ),
      sessionLocator(work({ execution: basisExecution('e-1', { end: null }) }), subject()),
    ],
    [{ ref: 'ref-1', sha256: 'sha-1' }, null, null, null, { file: '/f/one.jsonl' }, null, null, null, { file: '/f/three.jsonl' }, null, null, null, null],
  );
});

test('the Records copy of a session is the preserved one of that Execution and role, unless a removal took it', () => {
  const preserved = (id: string, role: string, sha256: string, extra: Record<string, unknown> = {}) => ({
    id,
    executionId: 'e-1',
    role,
    state: 'preserved',
    sha256,
    sourceRef: 'sessions/s.jsonl',
    ...extra,
  });
  const retention = (removals: unknown[]) =>
    ({
      sessions: [
        preserved('session:e-1-failed', 'builder', 'sha-1', { state: 'failed' }),
        preserved('session:e-1-other', 'builder', 'sha-1', { executionId: 'e-2' }),
        preserved('session:e-1--rv-standards', 'reviewer', 'sha-2', { sourceRef: 'sessions/r.jsonl' }),
        preserved('session:e-1', 'builder', 'sha-1'),
      ],
      removals,
    }) as never;
  const owner = (removals: unknown[]) => work({ retention: retention(removals) });
  const builder = subject();
  const standards = subject({ role: 'standards' });
  const file = { file: '/root/e/profile/sessions/r.jsonl' };
  assert.deepEqual(
    [
      sessionCopy(owner([]), builder, { ref: 'r', sha256: 'sha-1' }),
      sessionCopy(owner([]), builder, { ref: 'r', sha256: 'sha-9' }),
      sessionCopy(owner([]), builder, null),
      sessionCopy(owner([]), builder, { invocation: { executionId: 'e-other', invocationId: 'i-other' } }),
      sessionCopy(owner([]), standards, file),
      sessionCopy(owner([]), standards, { file: '/root/e/profile/xsessions/r.jsonl' }),
      sessionCopy(owner([]), standards, { file: '/root/e/profile/sessions/s.jsonl' }),
      sessionCopy(owner([]), standards, null),
      sessionCopy(owner([]), standards, { ref: 'r', sha256: 'sha-2' }),
      sessionCopy(work(), builder, null),
    ],
    [
      { copy: { name: 'e-1', sha256: 'sha-1' }, removal: null },
      { copy: null, removal: null },
      { copy: { name: 'e-1', sha256: 'sha-1' }, removal: null },
      { copy: { name: 'e-1', sha256: 'sha-1' }, removal: null },
      { copy: { name: 'e-1--rv-standards', sha256: 'sha-2' }, removal: null },
      { copy: null, removal: null },
      { copy: null, removal: null },
      { copy: null, removal: null },
      { copy: null, removal: null },
      { copy: null, removal: null },
    ],
  );
  const removal = (kind: string, id: string, outcome: string, origin: string) => ({ kind, id, outcome, origin });
  assert.deepEqual(
    [
      sessionCopy(owner([removal('session', 'session:e-1', 'removed', 'retention')]), builder, null),
      sessionCopy(owner([removal('session', 'session:e-1', 'removed', 'operator')]), builder, null),
      sessionCopy(
        owner([
          removal('session', 'session:e-1', 'failed', 'retention'),
          removal('log', 'session:e-1', 'removed', 'retention'),
          removal('session', 'session:e-2', 'removed', 'retention'),
        ]),
        builder,
        null,
      ),
    ],
    [
      { copy: null, removal: 'expired' },
      { copy: null, removal: 'removed' },
      { copy: { name: 'e-1', sha256: 'sha-1' }, removal: null },
    ],
  );
  // A copy preserved with the usage record of its Claude Code worker carries the hash of that record's copy.
  const withUsage = work({
    retention: { sessions: [preserved('session:e-1', 'builder', 'sha-1', { usage: { sha256: 'sha-u', bytes: 9 } })], removals: [] } as never,
  });
  assert.deepEqual(sessionCopy(withUsage, builder, null), { copy: { name: 'e-1', sha256: 'sha-1', usage: { sha256: 'sha-u' } }, removal: null });
});

test('a capture removed by retention is expired, by an explicit cleanup removed; a failed or other removal leaves it', () => {
  const owner = work({
    retention: {
      sessions: [],
      removals: [
        { kind: 'log', id: 'log:c-1', outcome: 'removed', origin: 'retention' },
        { kind: 'log', id: 'log:c-2', outcome: 'removed', origin: 'operator' },
        { kind: 'log', id: 'log:c-3', outcome: 'failed', origin: 'retention' },
        { kind: 'session', id: 'log:c-4', outcome: 'removed', origin: 'retention' },
      ],
    } as never,
  });
  assert.deepEqual(
    ['c-1', 'c-2', 'c-3', 'c-4', 'c-5'].map(capture => captureRemoval(owner, capture)),
    ['expired', 'removed', null, null, null],
  );
  assert.equal(captureRemoval(work(), 'c-1'), null);
  assert.deepEqual(
    [captureState({ state: 'complete' }, null), captureState({ state: 'partial' }, 'removed'), captureState({ state: 'partial' }, null)],
    ['complete', 'removed', 'partial'],
  );
});

test('a compacted Work keeps the current Execution without rounds, the last discovery and no side histories, and says how to see the rest', () => {
  const full = {
    ...work({
      history,
      previousExecutions: [basisExecution('e-0')],
      execution: basisExecution('e-1'),
      publication: { state: 'linked', discoveries: [{ n: 1 }, { n: 2 }, { n: 3 }], divergences: [{ d: 1 }] } as never,
      checks: { latest: { outcome: 'success' }, history: [{ h: 1 }] } as never,
    }),
    dispatch: null,
    limits: null,
  } as unknown as WorkView;
  const compacted = compactWork(full);
  assert.deepEqual(
    { ...compacted, execution: null, dispatch: undefined },
    {
      ...full,
      execution: null,
      dispatch: undefined,
      history: [],
      previousExecutions: [],
      publication: { state: 'linked', discoveries: [{ n: 3 }], divergences: [] },
      checks: { latest: { outcome: 'success' }, history: [] },
      compacted: {
        history: 7,
        previousExecutions: 1,
        nextStep: 'factory history 11111111-2222-4333-8444-555555555555 (history), factory show 11111111-2222-4333-8444-555555555555 --limit <n> (executions)',
      },
    },
  );
  assert.deepEqual(compacted.execution, { ...basisExecution('e-1'), review: { rounds: [], verification: { status: 'verified', gates: [], treatments: [] } } });
  const bare = { ...work({ execution: basisExecution('e-1', { review: undefined }) }), dispatch: null, limits: null } as unknown as WorkView;
  const compactBare = compactWork(bare);
  assert.equal(compactBare.execution, bare.execution);
  assert.deepEqual(['publication' in compactBare, 'checks' in compactBare], [false, false]);
});

test('a listed Work that outgrew its page is compacted, or, when even that does not fit, kept to a summary that does not grow with it', () => {
  const listed = (overrides: Partial<Work>) =>
    ({
      ...work(overrides),
      dispatch: { state: 'held', reasons: ['BOOT_CAPACITY_WAIT'] },
      limits: null,
      phase: { code: 'blocked', waitingFor: 'impediment:X', nextStep: 'do it' },
      heldExecution: null,
    }) as unknown as WorkView & { phase: ReturnType<typeof phaseOf>; heldExecution: null };
  const full = listed({
    history,
    previousExecutions: [basisExecution('e-0')],
    execution: basisExecution('e-1'),
    impediments: [{ code: 'X', scope: 'work', owner: 'operator', since: at, nextStep: 'do it' }],
    dependencies: { latest: { conclusion: 'pending', stackedOn: { label: '#2' }, evaluationId: 'ev' } as never, lastComplete: null },
    readiness: { internal: 'ready', flag: { observed: 'draft', conversions: [] }, latest: {} } as never,
    stack: { base: 'b', ticket: '#2', basePullRequest: 2, stack: null, at },
    bootDeferral: { code: 'BOOT_CAPACITY_WAIT', executionId: 'e-1', requestedAt: at, notBefore: at, waitSeconds: 5, attempt: 1 },
    notices: [{ body: 'n' }] as never,
    unpublishedClaim: { state: 'failed', code: 'CLAIM_FAILED', owner: 'operator', failures: 2, nextStep: 'retry' },
  });
  const offered: unknown[] = [];
  assert.deepEqual(
    boundedListWork(full, item => offered.push(item) > 0),
    compactWork(full),
  );
  assert.deepEqual(offered, [compactWork(full)]);
  const id = '11111111-2222-4333-8444-555555555555';
  const base = {
    work_id: id,
    cycle: 1,
    predecessor: null,
    ticket: full.ticket,
    repository: full.repository,
    result: 'open',
    queue: full.queue,
    dispatch: full.dispatch,
    branch: null,
    pullRequest: null,
    pendingRecovery: null,
    omitted: { nextStep: `factory show ${id}, factory history ${id}` },
    phase: full.phase,
    heldExecution: null,
  };
  assert.deepEqual(
    boundedListWork(full, () => false),
    {
      ...base,
      impediments: [{ code: 'X', nextStep: 'do it' }],
      execution: { executionId: 'e-1', state: 'ended', dispatch: { phase: 'stopped' } },
      dependencies: { latest: { conclusion: 'pending', stackedOn: { label: '#2' } } },
      readiness: { internal: 'ready', flag: { observed: 'draft' } },
      stack: { ticket: '#2' },
      bootDeferral: { code: 'BOOT_CAPACITY_WAIT' },
      unpublishedClaim: { state: 'failed', code: 'CLAIM_FAILED', owner: 'operator', failures: 2, nextStep: 'retry' },
    },
  );
  const bare = listed({
    dependencies: { latest: { conclusion: 'satisfied' } as never, lastComplete: null },
    stack: { base: 'b', basePullRequest: 2, stack: null, at },
  });
  assert.deepEqual(
    boundedListWork(bare, () => false),
    {
      ...base,
      impediments: [],
      execution: null,
      dependencies: { latest: { conclusion: 'satisfied' } },
      stack: {},
    },
  );
  const conflicted = { code: 'STACK_TRUNK_CONFLICT' as const, baseHead: '1'.repeat(40), head: '2'.repeat(40), since: at, nextStep: 'wait for the merge' };
  assert.deepEqual(
    boundedListWork(listed({ stack: { base: 'b', ticket: '#2', basePullRequest: 2, stack: null, at, trunkConflict: conflicted } }), () => false).stack,
    { ticket: '#2', trunkConflict: conflicted },
    'the summary keeps the trunk conflict of the stack',
  );
  const own = { ...conflicted, code: 'STACK_OWN_TRUNK_CONFLICT' as const, nextStep: 'the conflict is its own' };
  assert.deepEqual(
    boundedListWork(listed({ stack: { base: 'b', ticket: '#2', basePullRequest: 2, stack: null, at, trunkConflict: own } }), () => false).stack,
    { ticket: '#2', trunkConflict: own },
    'the summary keeps the own trunk conflict of the stack',
  );
  assert.deepEqual(boundedListWork(listed({}), () => false).dependencies, { latest: null });
  const notStacked = { code: 'STACKS_UNOBSERVED', readCode: 'GITHUB_RATE_LIMITED' };
  const waiting = listed({ dependencies: { latest: { conclusion: 'pending', notStacked, evaluationId: 'ev' } as never, lastComplete: null } });
  assert.deepEqual(
    boundedListWork(waiting, () => false).dependencies,
    { latest: { conclusion: 'pending', notStacked } },
    'the summary keeps why the Work did not stack',
  );
});

test('boot consumption sums only measured boots; a running, unknown or unreported boot makes it a lower bound, never zero', () => {
  const boot = (id: string, state: string, seconds: unknown) =>
    ({ boot: id, begin: 'b', end: 'e', size: 's', startedAt: at, endedAt: at, seconds, state }) as never;
  const reported = (name: string, boots: never[]) => ({ status: 'reported', name, unit: `${name}-seconds`, boots }) as const;
  const nothing = { sandboxes: [], unit: null, seconds: null, measured: 0, running: 0, unknown: 0, notRun: 0, omitted: 0, items: [] };
  assert.deepEqual(bootConsumption([]), { ...nothing, lowerBound: false, measurement: 'unavailable', code: 'ENVIRONMENT_NOT_PREPARED' });
  assert.deepEqual(bootConsumption([null]), { ...nothing, lowerBound: false, measurement: 'unavailable', code: 'BOOT_USAGE_OBSERVATION_FAILED' });
  assert.deepEqual(bootConsumption([{ status: 'unavailable', code: 'BOOT_USAGE_NOT_MEASURED' }]), {
    ...nothing,
    lowerBound: false,
    measurement: 'unavailable',
    code: 'BOOT_USAGE_NOT_MEASURED',
  });
  const boots = [
    boot('a', 'measured', 1.2345),
    boot('b', 'measured', 0),
    boot('c', 'not-run', null),
    boot('d', 'running', null),
    boot('e', 'measured', -1),
    boot('f', 'measured', Number.POSITIVE_INFINITY),
    boot('g', 'measured', '3'),
    boot('h', 'lost', 2),
  ];
  assert.deepEqual(bootConsumption([reported('one', boots)], 3), {
    sandboxes: ['one'],
    unit: 'one-seconds',
    seconds: 1.235,
    measured: 2,
    running: 1,
    unknown: 4,
    notRun: 1,
    lowerBound: true,
    measurement: 'partial',
    code: null,
    omitted: 5,
    items: boots.slice(-3),
  });
  assert.deepEqual(bootConsumption([reported('one', [boot('a', 'measured', 2), boot('c', 'not-run', null)])]), {
    sandboxes: ['one'],
    unit: 'one-seconds',
    seconds: 2,
    measured: 1,
    running: 0,
    unknown: 0,
    notRun: 1,
    lowerBound: false,
    measurement: 'complete',
    code: null,
    omitted: 0,
    items: [boot('a', 'measured', 2), boot('c', 'not-run', null)],
  });
  const withGap = bootConsumption([reported('one', [boot('a', 'measured', 2)]), null]);
  assert.deepEqual([withGap.seconds, withGap.lowerBound, withGap.measurement, withGap.code], [2, true, 'partial', 'BOOT_USAGE_OBSERVATION_FAILED']);
  const onlyRunning = bootConsumption([reported('one', [boot('d', 'running', null)])]);
  assert.deepEqual([onlyRunning.seconds, onlyRunning.lowerBound, onlyRunning.measurement], [null, true, 'unavailable']);
  const notRunOnly = bootConsumption([reported('one', [boot('c', 'not-run', null)])]);
  assert.deepEqual([notRunOnly.seconds, notRunOnly.lowerBound, notRunOnly.measurement], [0, false, 'complete']);
  assert.equal(
    bootConsumption([
      reported(
        'one',
        Array.from({ length: 51 }, (_, index) => boot(`b${index}`, 'measured', 1)),
      ),
    ]).omitted,
    1,
  );
});

test('a Builder that failed after its session existed is measured from it, marked by its end; one that failed before has no session', () => {
  const ref = {
    ref: 'r/boot/w-1/profile/sessions/s.jsonl',
    sessionId: 's',
    sha256: 'a'.repeat(64),
    bytes: 10,
    format: 'pi-session-jsonl-v3' as const,
    profile: { sdkProfile: 'p', providerId: 'prov', modelId: 'm', skillPack: null, tools: [] },
  };
  const failed = (executionId: string, code: string, end: Record<string, unknown>) =>
    basisExecution(executionId, { end: { at, outcome: 'failure', code, cessation: 'confirmed', session: null, ...end } });
  const executions = [
    failed('e-interrupted', 'WORKER_INTERRUPTED', { session: ref }),
    failed('e-budget', 'WORKER_BUDGET_EXHAUSTED', { session: ref }),
    failed('e-before', 'WORKER_INTERRUPTED', { sessionAbsent: true }),
    { ...failed('e-unreturned', 'WORKER_EXECUTION_UNCERTAIN', {}), dispatch: { ...basisExecution('x').dispatch, boot: 'boot-1' } } as ExecutionView,
  ];
  const subjects = usageSubjects(work({ previousExecutions: executions })).filter(item => item.role === 'builder');
  assert.deepEqual(
    subjects.map(item => [item.endedBy, item.unreturned]),
    [
      ['interruption', undefined],
      ['budget', undefined],
      [undefined, undefined],
      ['interruption', true],
    ],
  );
  // The session a Builder left without returning it is looked up by its invocation: no hash was recorded, so it is read unverified.
  const observed = (item: UsageSubject): UsageObservation | null =>
    item.missing ? null : item.unreturned ? ({ ...read(['a']), integrity: 'unverified' } as UsageObservation) : read(['a']);
  const measured = subjects.map(item => usageActivity(item, observed(item), new Set()));
  assert.deepEqual(
    measured.map(item => [item.executionId, item.measurement, item.code, item.tokens?.total ?? null, item.session.state]),
    [
      ['e-interrupted', 'complete', 'SESSION_ENDED_BY_INTERRUPTION', 16, 'complete'],
      ['e-budget', 'complete', 'SESSION_ENDED_BY_BUDGET', 16, 'complete'],
      ['e-before', 'unavailable', 'SESSION_NOT_CREATED', null, 'absent'],
      ['e-unreturned', 'partial', 'SESSION_ENDED_BY_INTERRUPTION', 16, 'complete'],
    ],
  );
  assert.deepEqual(sessionLocator(work({ previousExecutions: executions }), subjects[3]!), {
    invocation: { executionId: 'e-unreturned', invocationId: 'e-unreturned-inv' },
  });
  assert.deepEqual(sessionLocator(work({ previousExecutions: executions }), subjects[1]!), { ref: ref.ref, sha256: ref.sha256 });
  // Entries the SDK wrote but that cannot be read stay the stronger reason.
  assert.equal(usageActivity(subjects[0]!, read(['b'], { malformed: 1 }), new Set()).code, 'USAGE_ENTRIES_UNREADABLE');
});

test('a Reviewer whose worker died after it started is looked up by its invocation in its boot; one never started or in an unknown boot is not', () => {
  const reviewer = (invocationId: string, receiptId: string | null) => ({
    invocationId,
    phaseId: 'p',
    promptSha256: 'x',
    state: 'failed' as const,
    requestedAt: at,
    receiptId,
    endedAt: at,
    opinion: null,
    failure: { code: 'WORKER_PROCESS_FAILED' },
    cessation: 'completion-observed' as const,
    input: { required: [], missing: [] },
  });
  const execution = { ...basisExecution('e-1'), dispatch: { ...basisExecution('x').dispatch, boot: 'boot-1' } } as ExecutionView;
  execution.review!.rounds[0]!.reviewers = { standards: reviewer('standards-i', 'r'), spec: reviewer('spec-i', null) };
  const owner = work({ execution });
  const [standards, spec] = usageSubjects(owner).filter(item => item.role !== 'builder');
  assert.deepEqual([standards!.unreturned, standards!.missing, spec!.unreturned, spec!.missing?.code], [true, null, undefined, 'NOT_STARTED']);
  assert.deepEqual(standards!.session, { sessionId: null, mode: 'new' }, 'its session is a new one, not yet named');
  assert.deepEqual(sessionLocator(owner, standards!), { invocation: { executionId: 'e-1', invocationId: 'standards-i' } });
  const measured = usageActivity(standards!, { ...read(['a']), integrity: 'unverified' } as UsageObservation, new Set());
  assert.deepEqual([measured.measurement, measured.code, measured.tokens?.total], ['partial', 'SESSION_ENDED_BY_INTERRUPTION', 16]);
  const unbooted = { ...execution, dispatch: { ...execution.dispatch, boot: null } } as ExecutionView;
  const [orphan] = usageSubjects(work({ execution: unbooted })).filter(item => item.role === 'standards');
  assert.deepEqual([orphan!.unreturned, orphan!.missing?.code], [undefined, 'SESSION_NOT_RECORDED']);
  const ended = { ...execution, review: { ...execution.review!, rounds: [{ ...execution.review!.rounds[0]! }] } } as ExecutionView;
  ended.review!.rounds[0]!.reviewers = { standards: { ...reviewer('standards-i', 'r'), state: 'ended', failure: null }, spec: reviewer('spec-i', null) };
  const [unfailed] = usageSubjects(work({ execution: ended })).filter(item => item.role === 'standards');
  assert.deepEqual([unfailed!.unreturned, unfailed!.missing?.code], [undefined, 'SESSION_NOT_RECORDED'], 'a Reviewer that did not fail is not searched');
});

test('a held Execution occupying its Slot gives the phase held above a Question, an Impediment, the queue, the published PR and the publication; without the Slot there is no held phase, and cancelling-held and delivered keep precedence', () => {
  const heldExecution = (overrides: Record<string, unknown> = {}) =>
    basisExecution('e-held', {
      state: 'held',
      slot: { held: true, capacity: 1, reservedAt: at, releasedAt: null },
      end: null,
      held: { code: 'REVALIDATE_UNEXPECTED_FAILURE', phase: 'booted', at, nextStep: 'The Slot stays occupied until a controller restart.' },
      ...overrides,
    });
  const heldPhase = {
    code: 'held',
    waitingFor: 'held:REVALIDATE_UNEXPECTED_FAILURE',
    nextStep: 'The Slot stays occupied until a controller restart.',
  };
  assert.deepEqual(phaseOf(work({ execution: heldExecution() }), []), heldPhase);
  assert.equal(phaseOf(work({ execution: heldExecution({ slot: { held: false, capacity: 1, reservedAt: at, releasedAt: at } }) }), []).code, 'idle');
  assert.equal(phaseOf(work({ execution: heldExecution({ held: null }) }), []).code, 'idle');
  assert.equal(
    phaseOf(work({ execution: heldExecution(), impediments: [{ code: 'RECOVERY_BLOCKED', scope: 'work', owner: 'operator', nextStep: 'fix' }] }), []).code,
    'held',
    'the Execution occupying its Slot is no Blocked',
  );
  assert.equal(
    phaseOf(work({ execution: heldExecution() }), [{ questionId: 'q-1', state: 'open' } as never]).code,
    'held',
    'an open Question does not hide the Hold',
  );
  assert.equal(phaseOf(work({ execution: heldExecution(), queue: { category: 'normal', sequence: 1, pending: true } }), []).code, 'held');
  assert.equal(phaseOf(work({ execution: heldExecution(), publication: { state: 'linked', nextStep: 'pub-step' } as never }), []).code, 'held');
  assert.deepEqual(
    phaseOf(
      work({
        execution: heldExecution(),
        delivery: { state: 'watching' } as never,
        readiness: { internal: 'ready', flag: { observed: 'ready' }, nextStep: 'ready-step' } as never,
      }),
      [],
    ),
    heldPhase,
    'a published PR under observation does not show awaiting-human or awaiting-readiness while the Slot is held',
  );
  assert.deepEqual(
    phaseOf(
      work({
        execution: heldExecution(),
        delivery: { state: 'watching', observations: [{ outcome: 'merge-unconfirmed' }], nextStep: 'reach-step' } as never,
        readiness: { internal: 'not-ready', flag: { observed: 'draft' }, nextStep: 'ready-step' } as never,
      }),
      [],
    ),
    heldPhase,
  );
  assert.equal(phaseOf(work({ result: 'delivered', execution: heldExecution() }), []).code, 'delivered', 'a Delivered Work keeps its phase');
  const cancellation = { request_id: 'c', requestedAt: at, state: 'stopping' as const, ceasedAt: null, executionId: 'e-held', nextStep: 'stop' };
  assert.deepEqual(phaseOf(work({ execution: heldExecution(), cancellation }), []), {
    code: 'cancelling-held',
    waitingFor: 'held:REVALIDATE_UNEXPECTED_FAILURE',
    nextStep:
      'The cancellation waits for the confirmed cessation of Execution e-held, which is held with REVALIDATE_UNEXPECTED_FAILURE since ' +
      '2026-11-15T10:00:00.000Z; its Slot stays occupied until a controller restart confirms that cessation.',
  });
  assert.deepEqual(work({ execution: heldExecution() }).impediments, [], 'the held phase is derived, never a recorded Impediment');
});

test('an Execution held while it still occupies its Slot is shown with its Work, code and since when; a released or running one is not', () => {
  const held = (executionId: string, slot: boolean) =>
    basisExecution(executionId, {
      state: 'held',
      slot: { held: slot },
      end: null,
      held: { code: 'START_PRESERVED_DISK_CHECK_REQUIRED', phase: 'boot', at, nextStep: 'check the disk' },
    });
  const retained = work({ execution: held('e-2', true), previousExecutions: [basisExecution('e-1')] });
  assert.deepEqual(heldExecutionOf(retained), {
    work_id: retained.work_id,
    executionId: 'e-2',
    code: 'START_PRESERVED_DISK_CHECK_REQUIRED',
    since: at,
    nextStep: 'check the disk',
  });
  assert.equal(heldExecutionOf(work({ execution: held('e-3', false) })), null, 'a held Execution whose Slot was released occupies nothing');
  assert.equal(
    heldExecutionOf(work({ execution: { ...held('e-5', true), state: 'ended' } }))?.executionId,
    'e-5',
    'a hold recorded after the end keeps the state ended',
  );
  assert.equal(heldExecutionOf(work({ execution: basisExecution('e-6', { slot: { held: true } }) })), null, 'an end without a hold record');
  assert.equal(heldExecutionOf(work({ execution: basisExecution('e-4', { state: 'started', slot: { held: true } }) })), null);
  assert.equal(heldExecutionOf(work({ execution: { ...held('e-7', true), state: 'started' } })), null, 'a hold record of an Execution running again');
  assert.equal(heldExecutionOf(work()), null);
  assert.deepEqual(
    heldExecutions([work(), retained]).map(item => item.executionId),
    ['e-2'],
  );
});

test('a Builder that never started is not looked up in a lost boot nor searched after a failure', () => {
  const unstarted = basisExecution('e-1', {
    review: undefined,
    start: null,
    end: { at, outcome: 'failure', code: 'WORKER_INTERRUPTED', cessation: 'confirmed', session: null },
  });
  const losses = [{ executionId: 'e-1', boot: 'boot-1' } as never];
  const subject = usageSubjects(work({ execution: { ...unstarted, dispatch: { ...unstarted.dispatch, boot: 'boot-1' } }, losses }))[0]!;
  assert.equal('lost' in subject || 'unreturned' in subject, false);
});

test('a failed Builder is searched in its boot only when it started and returned no session, nor said none existed', () => {
  const failed = { start: { receiptId: 'r', confirmedAt: at }, end: { at, outcome: 'failure', session: null }, dispatch: { boot: 'boot-1' } } as Parameters<
    typeof unreturnedFailure
  >[0];
  assert.equal(unreturnedFailure(failed), true);
  assert.equal(unreturnedFailure({ ...failed, start: null }), false);
  assert.equal(unreturnedFailure({ ...failed, end: { ...failed.end!, outcome: 'completed' } }), false);
  assert.equal(unreturnedFailure({ ...failed, end: { ...failed.end!, sessionAbsent: true } }), false);
  assert.equal(unreturnedFailure({ ...failed, dispatch: { ...failed.dispatch, boot: null } }), false);
  assert.equal(unreturnedFailure({ ...failed, end: null }), false);
});

test('show says the Harness and the profile of each started Execution: the ones on its start receipt, the Pi for a receipt recorded before the Harness existed', () => {
  const profile = { runtime: 'claude-code-2.1.335', model: 'claude-any-id', credential: 'subscription-token' };
  const recorded = basisExecution('e-1', { start: { receiptId: 'r', confirmedAt: at, harness: 'claude-code', profile } });
  const old = basisExecution('e-2');
  const unstarted = basisExecution('e-3', { start: null, state: 'reserved' });
  const chain = chainOf(work({ previousExecutions: [recorded, old], execution: unstarted }), [], {
    ageSeconds: () => null,
    timeoutSeconds: null,
    lastPolledAt: null,
  });
  assert.deepEqual(
    chain.executions.map(item => [item.executionId, item.harness, item.profile]),
    [
      ['e-1', 'claude-code', profile],
      ['e-2', 'pi', null],
      ['e-3', null, null],
    ],
  );
});

test('show says the Harness and the profile of each started Reviewer: the ones on its start receipt, the Pi for one recorded before them', () => {
  const profile = { runtime: 'claude-code-2.1.335', model: 'claude-spec', credential: 'api-key' };
  const execution = basisExecution('e-1', {
    review: {
      rounds: [
        {
          round: 1,
          attempt: 1,
          conclusion: null,
          reviewers: {
            standards: { state: 'started', receiptId: 'r-standards' },
            spec: { state: 'started', receiptId: 'r-spec', harness: 'claude-code', profile },
          },
        },
        { round: 2, attempt: 1, conclusion: null, reviewers: { spec: { state: 'requested', receiptId: null } } },
      ],
    },
  });
  const chain = chainOf(work({ execution }), [], { ageSeconds: () => null, timeoutSeconds: null, lastPolledAt: null });
  assert.deepEqual(
    chain.executions[0]!.reviews.flatMap(round => round.reviewers.map(reviewer => [round.round, reviewer.role, reviewer.harness, reviewer.profile])),
    [
      [1, 'standards', 'pi', null],
      [1, 'spec', 'claude-code', profile],
      [2, 'spec', null, null],
    ],
  );
});

/** The Work of the transition test, holding an Execution in the given state (and, when it has one, the commit that Execution fixed). */
const workHolding = (executionId: string, state: ExecutionView['state'], definitionCommit?: string) =>
  work({
    work_id: `w-${executionId}`,
    execution: { ...basisExecution(executionId), state, ...(definitionCommit === undefined ? {} : { definitionCommit }) } as ExecutionView,
  });

test('the transition lists the Executions still running under a replaced Factory definition, each with the commit it fixed', () => {
  const previous = 'a'.repeat(40);
  const inForce = 'b'.repeat(40);
  // The one in progress under the definition that was replaced, and the one in progress under the one in force: only the first is a
  // transition. A transition ends with its Execution, and an Execution recorded before it fixed a commit has none to show.
  const works = [
    workHolding('started-old', 'started', previous),
    workHolding('reserved-old', 'reserved', previous),
    workHolding('started-current', 'started', inForce),
    workHolding('reserved-current', 'reserved', inForce),
    workHolding('ended-old', 'ended', previous),
    workHolding('held-old', 'held', previous),
    workHolding('released-old', 'released', previous),
    workHolding('legacy', 'started'),
  ];
  assert.deepEqual(definitionTransitions(works, inForce), [
    { work_id: 'w-started-old', executionId: 'started-old', commit: previous },
    { work_id: 'w-reserved-old', executionId: 'reserved-old', commit: previous },
  ]);
  assert.deepEqual(definitionTransitions([], inForce), [], 'nothing to show without a Work in progress');
});

/** An ended Execution that published in its own boot: its working session recorded by its end, and the publication activation of the boot. */
function publishedInBoot(publication: Record<string, unknown>, overrides: Record<string, unknown> = {}): ExecutionView {
  return basisExecution('e-1', {
    dispatch: { intent: 'prepare-start-activate', phase: 'stopped', environment: 'env-1', boot: 'boot-1', updatedAt: at },
    end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: { ref: 'ref-w', sha256: 'sha-w', sessionId: 'sid-w' } },
    review: {
      rounds: [{ round: 1, reviewers: { standards: { state: 'ended', invocationId: 'rs', receiptId: 'x', opinion: { session: { file: '/s/s.jsonl' } } } } }],
    },
    inBootPublication: { invocationId: 'pub-inv', head: 'h', branch: 'b', requestedAt: at, ...publication },
    ...overrides,
  });
}
const publicationSession = { ref: 'ref-p', sha256: 'sha-p', sessionId: 'sid-p' };

test('usage subjects: the publication of the boot is a Builder activity of its own, `bootPublication`, after the reviewers; the working session is `working`', () => {
  const owner = work({ execution: publishedInBoot({ outcome: { at, status: 'completed', code: null }, session: publicationSession }) });
  const subjects = usageSubjects(owner);
  assert.deepEqual(
    subjects.map(item => [item.role, item.activation, item.invocationId]),
    [
      ['builder', 'working', 'e-1-inv'],
      ['standards', undefined, 'rs'],
      ['builder', 'bootPublication', 'pub-inv'],
    ],
  );
  assert.deepEqual(subjects[2], {
    executionId: 'e-1',
    role: 'builder',
    activation: 'bootPublication',
    round: null,
    attempt: null,
    invocationId: 'pub-inv',
    outcome: 'completed',
    session: { sessionId: 'sid-p', mode: 'new' },
    missing: null,
  });
  // Read by the reference and the hash the publication recorded, never from the working session nor its Records copy.
  assert.deepEqual(sessionLocator(owner, subjects[2]!), { ref: 'ref-p', sha256: 'sha-p' });
  assert.deepEqual(sessionLocator(owner, subjects[0]!), { ref: 'ref-w', sha256: 'sha-w' });
});

test('a measured publication activity says its kind of activation, and sums only the entries no earlier activity counted', () => {
  const entry = (id: string, cost: number) => ({
    id,
    provider: 'p',
    model: 'm',
    outcome: 'ok',
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    cost,
  });
  const owner = work({ execution: publishedInBoot({ outcome: { at, status: 'completed', code: null }, session: publicationSession }) });
  const [working, , publication] = usageSubjects(owner);
  const counted = new Set<string>();
  const first = usageActivity(working!, { state: 'read', sessionId: 'sid-w', malformed: 0, entries: [entry('a', 1)] } as UsageObservation, counted);
  // The publication session as the Description gate left it: the entries the publication wrote, carried again by the correction that continued it.
  const continued = { state: 'read', sessionId: 'sid-p', malformed: 0, entries: [entry('p1', 0.18), entry('p2', 0.02)] } as UsageObservation;
  const published = usageActivity(publication!, continued, counted);
  assert.deepEqual([first.activation, published.activation, published.cost?.total, published.entries], ['working', 'bootPublication', 0.2, 2]);
  assert.deepEqual(usageActivity(publication!, continued, counted).cost?.total, 0, 'entries already counted are never summed twice');
  const reviewer = usageActivity(subject({ role: 'spec', round: 1 }), null, new Set());
  assert.equal('activation' in reviewer, false, 'a Reviewer has no kind of Builder activation');
});

test('a publication recorded without its session is looked up by its invocation in the boot of the Execution, or in the boot that lost it', () => {
  const old = work({ execution: publishedInBoot({ outcome: { at, status: 'completed', code: null } }) });
  const searched = usageSubjects(old)[2]!;
  assert.deepEqual(
    [searched.activation, searched.session, searched.missing, searched.unreturned],
    ['bootPublication', { sessionId: null, mode: 'new' }, null, true],
  );
  assert.deepEqual(sessionLocator(old, searched), { invocation: { executionId: 'e-1', invocationId: 'pub-inv' } });
  // The boot was lost while it published: the session is looked up in that boot and measured as ended by the loss.
  const lost = work({
    execution: publishedInBoot({}, { end: { at, outcome: 'failure', code: 'BOOT_LOST', cessation: 'confirmed' } }),
    losses: [{ executionId: 'e-1', boot: 'boot-1' } as never],
  });
  const lostSubject = usageSubjects(lost).find(item => item.activation === 'bootPublication')!;
  assert.deepEqual([lostSubject.lost, lostSubject.missing], [{ boot: 'boot-1' }, null]);
  assert.deepEqual(sessionLocator(lost, lostSubject), { invocation: { executionId: 'e-1', invocationId: 'pub-inv' } });
  // Without a boot to look in, it is not measured, with the codes that already exist; while the Execution runs, nothing is recorded yet.
  const unbooted = work({
    execution: publishedInBoot(
      { outcome: { at, status: 'completed', code: null } },
      { dispatch: { intent: 'x', phase: 'stopped', environment: null, boot: null, updatedAt: at } },
    ),
  });
  assert.deepEqual(usageSubjects(unbooted)[2]!.missing, { state: 'unknown', code: 'SESSION_NOT_RECORDED' });
  const running = work({ execution: publishedInBoot({}, { end: null, state: 'started' }) });
  assert.deepEqual(usageSubjects(running).at(-1)!.missing, { state: 'unknown', code: 'SESSION_NOT_RECORDED' });
  const refused = work({ execution: publishedInBoot({ outcome: { at, status: 'not-started', code: 'PUBLICATION_ACTIVATION_FAILED' } }) });
  assert.deepEqual(usageSubjects(refused)[2]!.missing, { state: 'absent', code: 'NOT_STARTED' });
});

test('each Builder session of an Execution reads its own Records copy: the publication the copy of its invocation, the working session the copy without one', () => {
  const copy = (id: string, sha256: string, invocationId?: string) => ({
    id,
    executionId: 'e-1',
    role: 'builder',
    state: 'preserved',
    sha256,
    sourceRef: 'sessions/s.jsonl',
    ...(invocationId ? { invocationId } : {}),
  });
  const owner = (removals: unknown[]) =>
    work({
      execution: publishedInBoot({ outcome: { at, status: 'completed', code: null }, session: publicationSession }),
      retention: { sessions: [copy('session:e-1--iv-publication', 'sha-p', 'pub-inv'), copy('session:e-1', 'sha-w')], removals } as never,
    });
  const [working, , publication] = usageSubjects(owner([]));
  const copies = (removals: unknown[]) =>
    [working!, publication!].map(subject => sessionCopy(owner(removals), subject, sessionLocator(owner(removals), subject)));
  assert.deepEqual(copies([]), [
    { copy: { name: 'e-1', sha256: 'sha-w' }, removal: null },
    { copy: { name: 'e-1--iv-publication', sha256: 'sha-p' }, removal: null },
  ]);
  // A copy the retention or an explicit cleanup removed says so, for that session only.
  const removed = (origin: string) => [{ kind: 'session', id: 'session:e-1--iv-publication', outcome: 'removed', origin }];
  assert.deepEqual(copies(removed('retention')), [
    { copy: { name: 'e-1', sha256: 'sha-w' }, removal: null },
    { copy: null, removal: 'expired' },
  ]);
  assert.deepEqual(copies(removed('explicit'))[1], { copy: null, removal: 'removed' });
  // Without a copy of its own invocation, the publication is never measured from the working session's copy.
  const alone = work({
    execution: publishedInBoot({ outcome: { at, status: 'completed', code: null }, session: { ...publicationSession, sha256: 'sha-w' } }),
    retention: { sessions: [copy('session:e-1', 'sha-w')], removals: [] } as never,
  });
  const published = usageSubjects(alone)[2]!;
  assert.deepEqual(sessionCopy(alone, published, sessionLocator(alone, published)), { copy: null, removal: null });
});

test('the Records copy of the working session is never the copy of the publication session of the same Execution', () => {
  const retention = {
    sessions: [{ id: 'session:e-1', executionId: 'e-1', role: 'builder', state: 'preserved', sha256: 'sha-w', sourceRef: 's' }],
    removals: [],
  };
  const owner = work({ execution: publishedInBoot({ outcome: { at, status: 'completed', code: null } }), retention } as never);
  const [working, , publication] = usageSubjects(owner);
  assert.equal(sessionCopy(owner, working!, sessionLocator(owner, working!)).copy?.name, 'e-1');
  assert.deepEqual(sessionCopy(owner, publication!, sessionLocator(owner, publication!)), { copy: null, removal: null });
});

/** A refusal of a gate and the correction it was returned to, recorded `minutes` after `at`. */
const refusalAnswered = (minutes: number, correction: Record<string, unknown>) => ({
  at: new Date(Date.parse(at) + minutes * 60_000).toISOString(),
  correction: { status: 'completed', code: null, ...correction },
});
const freshSession = (name: string) => ({ ref: `ref-${name}`, sha256: `sha-${name}`, sessionId: `sid-${name}` });

test('usage subjects: each fresh session a gate refusal was returned to is a Builder activity of its own kind; a correction that continued the session is none', () => {
  const execution = publishedInBoot(
    {
      outcome: { at, status: 'completed', code: null },
      session: publicationSession,
      descriptionGate: {
        attempts: [
          { reasons: ['LOCAL_PATH_AS_LINK'], pullRequest: { number: 4, url: 'u' }, ...refusalAnswered(3, { invocationId: 'desc-continued' }) },
          {
            reasons: ['LOCAL_PATH_AS_LINK'],
            pullRequest: { number: 4, url: 'u' },
            ...refusalAnswered(4, { invocationId: 'desc-fresh', fresh: { session: freshSession('d') } }),
          },
        ],
      },
    },
    {
      preservationGate: {
        occasion: 'completed',
        attempts: [
          { outcome: 'refused', code: 'WORKSPACE_UNTRACKED', ...refusalAnswered(1, { invocationId: 'pres-fresh', fresh: { session: freshSession('p') } }) },
          { outcome: 'refused', code: 'WORKSPACE_UNTRACKED', ...refusalAnswered(2, { invocationId: 'pres-continued' }) },
          { outcome: 'accepted', code: null, at },
        ],
      },
    },
  );
  const owner = work({ execution });
  const subjects = usageSubjects(owner);
  assert.deepEqual(
    subjects.map(item => [item.role, item.activation, item.invocationId]),
    [
      ['builder', 'working', 'e-1-inv'],
      ['standards', undefined, 'rs'],
      ['builder', 'bootPublication', 'pub-inv'],
      ['builder', 'preservationCorrection', 'pres-fresh'],
      ['builder', 'descriptionCorrection', 'desc-fresh'],
    ],
  );
  assert.deepEqual(subjects[3], {
    executionId: 'e-1',
    role: 'builder',
    activation: 'preservationCorrection',
    round: null,
    attempt: null,
    invocationId: 'pres-fresh',
    outcome: 'completed',
    session: { sessionId: 'sid-p', mode: 'new' },
    missing: null,
  });
  // Each is read by the reference and the hash its correction recorded, never from the Records copy of the working session.
  assert.deepEqual(sessionLocator(owner, subjects[3]!), { ref: 'ref-p', sha256: 'sha-p' });
  assert.deepEqual(sessionLocator(owner, subjects[4]!), { ref: 'ref-d', sha256: 'sha-d' });
  const retained = work({
    execution,
    retention: { sessions: [{ id: 'session:e-1', executionId: 'e-1', role: 'builder', state: 'preserved', sha256: 'sha-p' }], removals: [] } as never,
  });
  const working = { ...subjects[3]!, activation: 'working' as const };
  assert.deepEqual(sessionCopy(retained, working, { ref: 'ref-p', sha256: 'sha-p' }).copy, { name: 'e-1', sha256: 'sha-p' });
  assert.deepEqual(sessionCopy(retained, subjects[3]!, { ref: 'ref-p', sha256: 'sha-p' }).copy, null);
});

test('the fresh session of a correction in an Execution that only publishes is a `descriptionCorrection` activity after its working session', () => {
  const owner = work({
    execution: basisExecution('e-1', {
      dispatch: { intent: 'prepare-start-activate', phase: 'stopped', environment: 'env-1', boot: 'boot-1', updatedAt: at },
      end: { at, outcome: 'completed', code: null, cessation: 'confirmed', session: { ref: 'ref-w', sha256: 'sha-w', sessionId: 'sid-w' } },
      publicationDescriptionGate: {
        attempts: [
          {
            reasons: ['LOCAL_PATH_AS_LINK'],
            pullRequest: { number: 4, url: 'u' },
            ...refusalAnswered(1, { invocationId: 'desc-fresh', fresh: { session: freshSession('d') } }),
          },
        ],
      },
    }),
  });
  const subjects = usageSubjects(owner);
  assert.deepEqual(
    subjects.map(item => [item.activation, item.invocationId, item.session?.sessionId]),
    [
      ['working', 'e-1-inv', 'sid-w'],
      ['descriptionCorrection', 'desc-fresh', 'sid-d'],
    ],
  );
  assert.deepEqual(sessionLocator(owner, subjects[1]!), { ref: 'ref-d', sha256: 'sha-d' });
});

test('a fresh correction that returned no session is looked up by its invocation in the boot of the ended Execution, or in the boot that lost it', () => {
  const failed = { invocationId: 'pres-fresh', status: 'failure', code: 'WORKER_CHANNEL_LOST', fresh: { session: null } };
  const gate = { preservationGate: { occasion: 'completed', attempts: [{ outcome: 'refused', code: 'WORKSPACE_UNTRACKED', ...refusalAnswered(1, failed) }] } };
  const ended = work({ execution: publishedInBoot({ outcome: { at, status: 'completed', code: null }, session: publicationSession }, gate) });
  const searched = usageSubjects(ended).at(-1)!;
  assert.deepEqual(
    [searched.activation, searched.outcome, searched.session, searched.missing, searched.unreturned],
    ['preservationCorrection', 'failure', { sessionId: null, mode: 'new' }, null, true],
  );
  assert.deepEqual(sessionLocator(ended, searched), { invocation: { executionId: 'e-1', invocationId: 'pres-fresh' } });
  const lost = work({
    execution: publishedInBoot({}, { ...gate, end: { at, outcome: 'failure', code: 'BOOT_LOST', cessation: 'confirmed' } }),
    losses: [{ executionId: 'e-1', boot: 'boot-1' } as never],
  });
  const lostSubject = usageSubjects(lost).find(item => item.activation === 'preservationCorrection')!;
  assert.deepEqual([lostSubject.lost, lostSubject.missing], [{ boot: 'boot-1' }, null]);
  assert.deepEqual(sessionLocator(lost, lostSubject), { invocation: { executionId: 'e-1', invocationId: 'pres-fresh' } });
  // While the Execution runs, the session is not recorded yet: it counts as not measured.
  const running = work({ execution: publishedInBoot({}, { ...gate, end: null, state: 'started' }) });
  assert.deepEqual(usageSubjects(running).find(item => item.activation === 'preservationCorrection')!.missing, {
    state: 'unknown',
    code: 'SESSION_NOT_RECORDED',
  });
});

test('a fresh correction activity sums only the entries no earlier activity counted', () => {
  const entry = (id: string, cost: number) => ({
    id,
    provider: 'p',
    model: 'm',
    outcome: 'ok',
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    cost,
  });
  const gate = {
    preservationGate: {
      occasion: 'completed',
      attempts: [
        { outcome: 'refused', code: 'WORKSPACE_UNTRACKED', ...refusalAnswered(1, { invocationId: 'pres-fresh', fresh: { session: freshSession('p') } }) },
      ],
    },
  };
  const [working, , , correction] = usageSubjects(work({ execution: publishedInBoot({ session: publicationSession }, gate) }));
  const counted = new Set<string>();
  usageActivity(working!, { state: 'read', sessionId: 'sid-w', malformed: 0, entries: [entry('a', 1)] } as UsageObservation, counted);
  const fresh = { state: 'read', sessionId: 'sid-p', malformed: 0, entries: [entry('c1', 0.3)] } as UsageObservation;
  const measured = usageActivity(correction!, fresh, counted);
  assert.deepEqual([measured.activation, measured.measurement, measured.cost?.total], ['preservationCorrection', 'complete', 0.3]);
});

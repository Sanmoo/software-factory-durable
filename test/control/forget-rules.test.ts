import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  forgetBasis,
  forgetLosses,
  forgetPlanNextStep,
  forgetRefusals,
  forgottenNextStep,
  forgottenNotRecoverable,
  minimalMemoryOf,
  pendingResources,
  type ForgetFacts,
} from '../../src/control/rules/forget.js';
import { ownCycleFor, evaluateDependencies } from '../../src/control/rules/dependencies.js';
import type { ExecutionView, ForgetTree } from '../../src/control/types.js';

// Ticket 31 pure rules (spec §12.4 `forget`, §4.2): eligibility, plan of losses, minimal memory and its use by own-dependency classification.
type Work = Parameters<typeof forgetRefusals>[0];
const tree = (overrides: Partial<ForgetTree> = {}): ForgetTree => ({
  completeness: 'complete',
  observedAt: 'now',
  present: true,
  leftover: false,
  files: 12,
  directories: 4,
  bytes: 900,
  unsafe: [],
  ...overrides,
});
const facts = (overrides: Partial<ForgetFacts> = {}): ForgetFacts => ({
  running: false,
  questions: [],
  tree: tree(),
  repositoryConfigured: true,
  ...overrides,
});
const pull = {
  pullRequestId: 9042,
  nodeId: 'PR_own42',
  number: 42,
  url: 'https://github.com/acme/project/pull/42',
  headRef: 'factory/3-own',
  base: 'main',
  heads: ['a'.repeat(40)],
};
function work(overrides: Record<string, unknown> = {}): Work {
  return {
    work_id: 'w-1',
    cycle: 2,
    predecessor: 'w-0',
    ticket: { tracker: 'github', repository: 'acme/project', repositoryId: 3, issueId: 7003, nodeId: 'I', number: 3, url: 'u' },
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    result: 'delivered',
    branch: null,
    authorization: { basis: { label: { id: 55, name: 'ready-for-agent' } } },
    queue: { sequence: 4 },
    execution: {
      executionId: 'e-1',
      state: 'ended',
      slot: { held: false },
      dispatch: { boot: 'b', environment: null },
      end: { cessation: 'confirmed' },
    } as unknown as ExecutionView,
    previousExecutions: [],
    impediments: [],
    cancellation: null,
    closure: null,
    readiness: null,
    publication: null,
    pendingRecovery: null,
    retention: null,
    forget: null,
    questions: ['q-1'],
    history: [{ event: 'admitted' }],
    scopeUpdates: [{ reason: 'SECRET REQUEST TEXT' }],
    delivery: { state: 'delivered', pullRequest: pull, observations: [], merge: { confirmedAt: '2026-11-01T00:00:00.000Z' } },
    cleanup: { state: 'complete', resources: [{ id: 'remote-branch:x', state: 'removed' }], explicit: null },
    ...overrides,
  } as unknown as Work;
}
const codes = (subject: Work, input: Partial<ForgetFacts> = {}) => forgetRefusals(subject, facts(input)).map(item => item.code);

test('AC1/AC2: only an ended Work with nothing pending is eligible; open/closed-unmerged/stopping/protected/resource-holding/unsafe are refused', () => {
  assert.deepEqual(codes(work()), []);
  assert.deepEqual(codes(work({ result: 'open' })), ['WORK_NOT_ENDED']);
  assert.deepEqual(codes(work({ result: 'closed-unmerged' })), ['CANCEL_REQUIRED'], 'a PR closed without merge needs cancel first');
  assert.deepEqual(codes(work({ delivery: { state: 'watching', pullRequest: pull, observations: [], merge: null } })), ['DELIVERY_NOT_CONFIRMED']);
  const cancelled = { result: 'cancelled', delivery: null, cleanup: null };
  assert.deepEqual(codes(work({ ...cancelled, cancellation: { state: 'ceased' } })), []);
  assert.deepEqual(codes(work({ ...cancelled, cancellation: { state: 'stopping' } })), ['CANCELLATION_STOPPING', 'PROTECTED']);
  const withdrawn = [{ questionId: 'q', state: 'withdrawn', publication: { state: 'published' } } as never];
  assert.deepEqual(codes(work({ ...cancelled, cancellation: { state: 'ceased' } }), { questions: withdrawn }), [], 'a Question withdrawn by the cancellation');
  // A cancelled cycle with its own PR not observed closed: a later human merge would still deliver it.
  const published = { publication: { pullRequest: { ...pull, headSha: 'a'.repeat(40) }, linkedHeads: [] } };
  assert.deepEqual(codes(work({ ...cancelled, ...published, cancellation: { state: 'ceased' } })), ['PULL_REQUEST_NOT_CLOSED']);
  assert.deepEqual(
    codes(
      work({
        ...cancelled,
        ...published,
        cancellation: { state: 'ceased' },
        delivery: { state: 'watching', pullRequest: pull, merge: null, observations: [{ outcome: 'closed-unmerged' }] },
      }),
    ),
    [],
  );
  assert.deepEqual(codes(work(), { running: true }), ['PROTECTED']);
  assert.deepEqual(codes(work(), { questions: [{ questionId: 'q', state: 'open', publication: { state: 'published' } } as never] }), ['PROTECTED']);
  assert.deepEqual(codes(work({ pendingRecovery: { reason: 'x', requestedAt: 'x' } })), ['RECOVERY_PENDING']);
  assert.deepEqual(codes(work({ cleanup: { state: 'pending', resources: [{ id: 'remote-branch:x', state: 'kept' }], explicit: null } })), [
    'RESOURCES_PENDING',
  ]);
  assert.deepEqual(codes(work({ retention: { plans: [{ planId: 'p', state: 'confirmed', items: [{ state: 'planned' }] }], removals: [] } })), [
    'CLEANUP_PLAN_PENDING',
  ]);
  assert.deepEqual(codes(work({ forget: { plans: [{ state: 'removing' }] } })), ['FORGET_IN_PROGRESS']);
  assert.deepEqual(codes(work({ forget: { plans: [{ state: 'confirmed' }] } })), [], 'a confirmed plan not started never blocks (a newer plan supersedes it)');
  assert.deepEqual(codes(work({ retention: { plans: [], removals: [{ id: 'log:a', outcome: 'indeterminate' }] } })), ['DETAIL_REMOVAL_UNSETTLED']);
  assert.deepEqual(
    codes(work({ retention: { plans: [], removals: [{ id: 'log:a', outcome: 'failed' }] } })),
    [],
    'a known failed removal leaves the file: forget deletes it',
  );
  assert.deepEqual(codes(work(), { tree: null }), ['RECORDS_NOT_COMPOSED']);
  assert.deepEqual(codes(work(), { tree: tree({ completeness: 'incomplete', unsafe: ['w-1/evidence/link'] }) }), ['RECORDS_TREE_UNSAFE']);
  // An own environment not removed yet is a pending resource (cancelled: never its branch or GitHub).
  const withEnvironment = work({
    ...cancelled,
    cancellation: { state: 'ceased' },
    execution: {
      executionId: 'e-1',
      state: 'ended',
      slot: { held: false },
      dispatch: { boot: 'b', environment: `env-${'a'.repeat(64)}` },
      end: { cessation: 'confirmed' },
    },
  });
  assert.deepEqual(
    pendingResources(withEnvironment, true).map(id => id.split(':')[0]),
    ['environment', 'checkout', 'local-branch', 'temporaries'],
  );
  assert.match(forgetRefusals(withEnvironment, facts())[0]!.detail, /--select environment.*forget never removes a resource/);
});

test('AC3: the minimal memory keeps identities, order/link, result and the delivered PR/merge fact; never request content, logs or opinions', () => {
  const memory = minimalMemoryOf(work(), { at: 'now', request_id: 'r', planId: 'p' });
  assert.deepEqual(memory, {
    work_id: 'w-1',
    ticket: work().ticket,
    repository: work().repository,
    cycle: 2,
    predecessor: 'w-0',
    sequence: 4,
    result: 'delivered',
    pullRequest: { number: 42, pullRequestId: 9042, nodeId: 'PR_own42', url: 'https://github.com/acme/project/pull/42' },
    mergeConfirmed: true,
    mergeConfirmedAt: '2026-11-01T00:00:00.000Z',
    label: { id: 55, name: 'ready-for-agent' },
    questions: ['q-1'],
    watch: null,
    forgottenAt: 'now',
    request_id: 'r',
    planId: 'p',
  });
  assert.ok(!JSON.stringify(memory).includes('SECRET REQUEST TEXT'));
  const cancelled = minimalMemoryOf(work({ result: 'cancelled', delivery: null }), { at: 'now', request_id: 'r', planId: 'p' });
  assert.deepEqual([cancelled.result, cancelled.pullRequest, cancelled.mergeConfirmed, cancelled.mergeConfirmedAt], ['cancelled', null, false, null]);
});

test('AC5: from the minimal memory alone an own delivered blocker is satisfied, a cancelled one is not, a new cycle is the evaluated one; never external', () => {
  const node = (issueId: number, blockedBy: number[] | null, state: 'open' | 'closed' = 'open') => ({
    issueId,
    nodeId: `N${issueId}`,
    repository: 'acme/project',
    repositoryId: 3,
    number: issueId,
    url: `u${issueId}`,
    state,
    stateReason: state === 'closed' ? 'completed' : null,
    access: 'read' as const,
    repositoryRole: 'executable' as const,
    blockedBy,
  });
  const graph = { rootIssueId: 5, nodes: [node(5, [3]), node(3, [], 'closed')], problems: [] };
  const delivered = { work_id: 'w-1', cycle: 1, result: 'delivered' as const, mergeConfirmed: true };
  const memoryOnly = ownCycleFor({ indexed: { current: 'w-1', previous: [] }, memory: [delivered], records: {} });
  assert.equal(memoryOnly?.source, 'minimal-memory');
  assert.equal(evaluateDependencies({ graph, own: { 3: memoryOnly } }).conclusion, 'satisfied');
  const cancelled = ownCycleFor({
    indexed: { current: 'w-1', previous: [] },
    memory: [{ ...delivered, result: 'cancelled', mergeConfirmed: false }],
    records: {},
  });
  const refused = evaluateDependencies({ graph, own: { 3: cancelled } });
  assert.deepEqual([refused.conclusion, refused.blockers[0]?.classification, refused.reasons[0]?.code], ['pending', 'own', 'OWN_CYCLE_CANCELLED']);
  const successor = ownCycleFor({
    indexed: { current: 'w-2', previous: ['w-1'] },
    memory: [delivered, { work_id: 'w-2', cycle: 2, result: 'open', mergeConfirmed: false }],
    records: {},
  });
  assert.deepEqual(
    evaluateDependencies({ graph, own: { 3: successor } }).reasons[0]?.code,
    'OWN_CYCLE_NOT_DELIVERED',
    'the new cycle never inherits the old merge',
  );
});

test('AC6: the plan names what becomes unrecoverable, what stays and what forget never reaches; the forgotten view is never "not found" or "expired"', () => {
  const plan = forgetLosses(work(), facts());
  assert.match(plan.losses[0]!, /whole Records area \(12 file\(s\), 900 bytes\)/);
  assert.match(plan.losses[2]!, /1 Question\(s\).*erased from their receipts/);
  assert.match(plan.losses[3]!, /stops counting in installation totals/);
  assert.match(plan.keeps[0]!, /Ticket acme\/project#3 \(issue 7003\), Work w-1, cycle 2 after w-0, result delivered, pull request #42/);
  assert.match(plan.keeps[1]!, /never admit it again.*factory new/);
  assert.match(
    plan.warnings[0]!,
    /Not erased: GitHub.*controller storage is scrubbed \(VACUUM, then the WAL is truncated\).*SQLite free pages or the WAL.*memory\.scrub/,
  );
  assert.deepEqual(plan.records, { files: 12, bytes: 900, present: true, leftover: false });
  assert.match(forgetLosses(work(), facts({ tree: tree({ present: false, files: 0 }) })).losses[0]!, /no Records area left/);
  assert.match(
    forgottenNextStep(minimalMemoryOf(work(), { at: 'T', request_id: 'r', planId: 'p' })),
    /not an expired or missing record.*factory new acme\/project#3/,
  );
  // D-07: the forgotten view says whether the storage scrub completed; a record without one (forgotten before D-07) counts as pending.
  const memory = minimalMemoryOf(work(), { at: 'T', request_id: 'r', planId: 'p' });
  assert.match(forgottenNextStep(memory), /scrub PENDING: until it completes, the deleted controller records may remain in SQLite free pages\/WAL/);
  assert.match(
    forgottenNextStep({ ...memory, scrub: { state: 'pending', attempts: 1, lastAttemptAt: 'A', code: 'SQLITE_FULL', scrubbedAt: null } }),
    /last attempt A: SQLITE_FULL/,
  );
  assert.match(
    forgottenNextStep({ ...memory, scrub: { state: 'scrubbed', attempts: 1, lastAttemptAt: 'S', code: null, scrubbedAt: 'S' } }),
    /Controller storage scrubbed at S\./,
  );
  for (const state of ['planned', 'refused', 'superseded', 'confirmed', 'dropped', 'removing', 'failed', 'indeterminate', 'forgotten'] as const) {
    assert.ok(forgetPlanNextStep({ state, planId: 'p', refusals: [], code: 'X' }).length > 10, state);
  }
  assert.notEqual(forgetBasis(work(), facts()), forgetBasis(work(), facts({ tree: tree({ files: 13 }) })), 'a changed tree makes the plan obsolete');
  assert.equal(forgetBasis(work(), facts()), forgetBasis(work(), facts()));
});

test('Jira ticket 09: a delivered Work whose Card link or delivery notice is still unsettled is not forgotten (its pending reference stays visible)', () => {
  const refusals = forgetRefusals(work(), facts({ jiraUnsettled: ['EFFECT_UNSETTLED:jira-link:w-1', 'EFFECT_UNSETTLED:jira-notice:e-9'] }));
  assert.deepEqual(
    refusals.map(item => item.code),
    ['PROTECTED'],
  );
  assert.match(refusals[0]!.detail, /EFFECT_UNSETTLED:jira-link:w-1, EFFECT_UNSETTLED:jira-notice:e-9/);
  assert.deepEqual(codes(work(), { jiraUnsettled: [] }), [], 'settled: eligible again');
});

const env = (letter: string) => `env-${letter.repeat(64)}`;
const ranOn = (executionId: string, environment: string | null, end: unknown = { cessation: 'confirmed' }) =>
  ({ executionId, state: 'ended', slot: { held: false }, dispatch: { boot: 'b', environment }, end }) as unknown as ExecutionView;
const ownPublication = { publication: { pullRequest: { ...pull, headSha: 'a'.repeat(40) }, linkedHeads: ['b'.repeat(40)] } };
const refusals = (subject: Work, input: Partial<ForgetFacts> = {}) => forgetRefusals(subject, facts(input));

test('each refusal says exactly why and what to do, never changing anything to become eligible', () => {
  assert.deepEqual(refusals(work({ result: 'open' })), [
    {
      code: 'WORK_NOT_ENDED',
      detail: 'The cycle is still open: only a delivered or cancelled Work can be forgotten (`factory cancel <work>` first; forget never cancels).',
    },
  ]);
  assert.deepEqual(refusals(work({ result: 'closed-unmerged' })), [
    {
      code: 'CANCEL_REQUIRED',
      detail:
        'The own pull request was closed without merge and the cycle can still continue (reopening it resumes the Work): `factory cancel <work>` first; forget never cancels implicitly.',
    },
  ]);
  const unconfirmed = [{ code: 'DELIVERY_NOT_CONFIRMED', detail: 'The delivery has no confirmed merge recorded.' }];
  assert.deepEqual(refusals(work({ delivery: null })), unconfirmed);
  assert.deepEqual(refusals(work({ delivery: { state: 'delivered', pullRequest: pull, observations: [], merge: null } })), unconfirmed);
  assert.deepEqual(refusals(work({ delivery: { state: 'watching', pullRequest: pull, observations: [], merge: { confirmedAt: 'T' } } })), unconfirmed);
  const cancelled = { result: 'cancelled', delivery: null, cleanup: null };
  assert.deepEqual(refusals(work({ ...cancelled, cancellation: null })), [
    { code: 'CANCELLATION_STOPPING', detail: "The cancellation has not confirmed the cessation of the cycle's activity yet." },
  ]);
  assert.deepEqual(
    refusals(
      work({
        ...cancelled,
        ...ownPublication,
        cancellation: { state: 'ceased' },
        delivery: { state: 'watching', pullRequest: pull, merge: null, observations: [] },
      }),
    ),
    [
      {
        code: 'PULL_REQUEST_NOT_CLOSED',
        detail:
          "The cancelled cycle's own pull request is not observed closed: a later human merge would still deliver it. Close it on GitHub; the Factory observes it, then plan again.",
      },
    ],
  );
  assert.deepEqual(
    refusals(work({ result: 'open', pendingRecovery: { reason: 'x', requestedAt: 'x' } })).map(item => item.code),
    ['WORK_NOT_ENDED', 'PROTECTED'],
  );
  assert.deepEqual(refusals(work({ pendingRecovery: { reason: 'x', requestedAt: 'x' } })), [
    { code: 'RECOVERY_PENDING', detail: 'An operational recovery is still pending for this Work.' },
  ]);
  assert.deepEqual(refusals(work({ retention: { plans: [], removals: [{ id: 'log:a', outcome: 'intended' }] } })), [
    { code: 'PROTECTED', detail: 'Still needed: DETAIL_REMOVAL_UNSETTLED.' },
  ]);
  assert.deepEqual(refusals(work({ forget: { plans: [{ state: 'confirmed' }, { state: 'removing' }] } })), [
    { code: 'FORGET_IN_PROGRESS', detail: 'A forget of this Work is deleting its Records area now.' },
  ]);
  assert.deepEqual(refusals(work(), { tree: null }), [
    { code: 'RECORDS_NOT_COMPOSED', detail: 'No Records area port is composed: the history cannot be deleted (nothing is assumed absent).' },
  ]);
  assert.deepEqual(refusals(work(), { tree: tree({ completeness: 'incomplete', unsafe: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'] }) }), [
    {
      code: 'RECORDS_TREE_UNSAFE',
      detail: 'The Records area holds entries that are never followed or removed (u1, u2, u3, u4, u5); inspect it as the administrator.',
    },
  ]);
  assert.deepEqual(
    refusals(work(), { tree: tree({ completeness: 'incomplete', unsafe: [] }) })[0]!.detail,
    'The Records area holds entries that are never followed or removed (unreadable); inspect it as the administrator.',
  );
});

test('pending resources, executing cleanup plans and unsettled removals are named, bounded, with the cleanup that settles them', () => {
  const holding = work({
    branch: 'factory/3-own',
    cleanup: null,
    execution: ranOn('e-3', env('c')),
    previousExecutions: [ranOn('e-1', env('a')), ranOn('e-2', env('b'))],
  });
  const ids = (letter: string) => ['environment', 'checkout', 'local-branch', 'temporaries'].map(kind => `${kind}:${env(letter)}`);
  assert.deepEqual(pendingResources(holding, true), [...ids('a'), ...ids('b'), ...ids('c'), 'remote-branch:factory/3-own']);
  assert.deepEqual(pendingResources(holding, false), [...ids('a'), ...ids('b'), ...ids('c')]);
  assert.deepEqual(refusals(holding), [
    {
      code: 'RESOURCES_PENDING',
      detail:
        `Own resources are not removed or proven absent: ${[...ids('a'), ...ids('b')].join(', ')}. ` +
        'Clean them first (`factory cleanup <work> --select environment,remote-branch`); forget never removes a resource.',
    },
  ]);
  const retention = {
    plans: [
      { planId: 'p1', state: 'confirmed', items: [{ state: 'removed' }, { state: 'intended' }] },
      { planId: 'p2', state: 'confirmed', items: [{ state: 'planned' }] },
      { planId: 'p3', state: 'planned', items: [{ state: 'planned' }] },
      { planId: 'p4', state: 'confirmed', items: [{ state: 'removed' }] },
    ],
    removals: ['l1', 'l2', 'l3', 'l4', 'l5'].map(id => ({ id, outcome: 'indeterminate' })),
  };
  assert.deepEqual(refusals(work({ retention })), [
    { code: 'CLEANUP_PLAN_PENDING', detail: 'A confirmed explicit cleanup is still executing (p1, p2).' },
    {
      code: 'DETAIL_REMOVAL_UNSETTLED',
      detail:
        '5 log/session removal(s) have an unknown result (l1, l2, l3, l4): the next sweep settles an absent one; otherwise decide with `factory cleanup <work> --select logs,sessions`.',
    },
  ]);
});

test('the plan basis is exactly the facts it was computed from, with absent facts as null', () => {
  const full = work({
    result: 'cancelled',
    cancellation: { state: 'ceased' },
    delivery: { state: 'watching', pullRequest: pull, observations: [], merge: null },
    previousExecutions: [ranOn('e-0', null, null)],
    cleanup: { state: 'complete', resources: [{ id: 'r', state: 'removed' }], explicit: null },
  });
  assert.equal(
    forgetBasis(full, facts({ questions: [{ questionId: 'q', state: 'open', publication: { state: 'published' } } as never] })),
    JSON.stringify({
      result: 'cancelled',
      cancellation: 'ceased',
      delivery: 'watching',
      running: false,
      executions: [
        ['e-0', 'ended', null],
        ['e-1', 'ended', 'confirmed'],
      ],
      questions: [['q', 'open']],
      cleanup: [['r', 'removed']],
      tree: ['complete', true, false, 12, 900],
    }),
  );
  assert.equal(
    forgetBasis(work({ cancellation: null, delivery: null, cleanup: null, execution: null }), facts({ tree: null })),
    JSON.stringify({ result: 'delivered', cancellation: null, delivery: null, running: false, executions: [], questions: [], cleanup: null, tree: null }),
  );
});

test('the memory confirms a merge only for a delivered Work with its merge, watches only a cancelled own pull request, and keeps a GitHub label only', () => {
  const memory = (overrides: Record<string, unknown>) => minimalMemoryOf(work(overrides), { at: 'now', request_id: 'r', planId: 'p' });
  const merged = { state: 'delivered', pullRequest: pull, observations: [], merge: { confirmedAt: 'T' } };
  for (const overrides of [{ result: 'cancelled', delivery: merged }, { delivery: null }, { delivery: { ...merged, state: 'watching' } }]) {
    const kept = memory(overrides);
    assert.deepEqual([kept.pullRequest, kept.mergeConfirmed, kept.mergeConfirmedAt], [null, false, null], JSON.stringify(overrides));
  }
  assert.deepEqual(memory({ questions: undefined }).questions, []);
  assert.equal(memory(ownPublication).watch, null, 'a delivered cycle watches nothing');
  const own = { ...pull, heads: ['b'.repeat(40), 'a'.repeat(40)] };
  assert.deepEqual(memory({ ...ownPublication, result: 'cancelled', delivery: null, branch: 'factory/3-own' }).watch, {
    pullRequest: own,
    branch: 'factory/3-own',
    state: 'watching',
    lastReadAt: null,
    lastOutcome: null,
  });
  const observed = {
    state: 'watching',
    pullRequest: pull,
    merge: null,
    observations: [{ outcome: 'open' }, { outcome: 'open' }, { outcome: 'closed-unmerged' }],
  };
  assert.equal(memory({ ...ownPublication, result: 'cancelled', delivery: observed }).watch?.lastOutcome, 'closed-unmerged');
  assert.equal(memory({ ...ownPublication, result: 'cancelled', delivery: { ...observed, observations: [] } }).watch?.lastOutcome, null);
  assert.equal(memory({ authorization: undefined }).label, null);
  assert.equal(memory({ authorization: { source: 'jira-rest', basis: { label: { id: 1, name: 'x' } } } }).label, null);
  assert.equal(memory({ authorization: { source: 'github' } }).label, null);
});

test('the plan of losses is exactly what goes, what stays and what is never reached', () => {
  const closing =
    'The Ticket stays indexed: label, polling and restarts never admit it again; only an explicit `factory new <owner/repo#number>` starts another cycle, which becomes the evaluated one.';
  const warnings = [
    'Not erased: GitHub (issue, comments, pull request, branch), copies outside the Records area (backups, exports, earlier copies of the storage, terminal output). After the forget the controller storage is scrubbed (VACUUM, then the WAL is truncated) so the deleted controller records do not stay in SQLite free pages or the WAL; `show <work>` says whether that scrub completed (`memory.scrub`). An external copy can bring deleted data back.',
  ];
  assert.deepEqual(forgetLosses(work(), facts()), {
    losses: [
      "The Work's whole Records area (12 file(s), 900 bytes): logs, start receipts, review opinions and their forwards, mutation intents/results, Question records, Host evidence, " +
        'session copies and preserved evidence. None of it can be read, paged or recovered afterwards.',
      'The Work record: history (1 event(s)), 1 Execution(s) with their summaries, reviews, gates, decisions, scope updates, budget counters, delivery/cleanup/retention records and references.',
      "1 Question(s) with their texts and answers; the text or reason of this Work's answer/update-scope/authorize-readiness requests is erased from their receipts (a replay of those request ids is then refused, never re-applied).",
      'This Work stops counting in installation totals and aggregates (status says how many Works are forgotten).',
    ],
    keeps: [
      'Minimal memory: Ticket acme/project#3 (issue 7003), Work w-1, cycle 2 after w-0, result delivered, pull request #42 with its merge confirmed at 2026-11-01T00:00:00.000Z.',
      closing,
      'As a native blocker it stays an OWN Ticket satisfied by this delivered cycle (until a new cycle exists); never re-evaluated as external.',
    ],
    warnings,
    records: { files: 12, bytes: 900, present: true, leftover: false },
  });
  const cancelled = forgetLosses(
    work({ ...ownPublication, result: 'cancelled', delivery: null, predecessor: null, execution: null, questions: [] }),
    facts({ tree: tree({ present: false, leftover: true, files: 2, bytes: 10 }) }),
  );
  assert.equal(
    cancelled.losses[0],
    "The Work's whole Records area (2 file(s), 10 bytes): logs, start receipts, review opinions and their forwards, mutation intents/results, Question records, Host evidence, " +
      'session copies and preserved evidence. None of it can be read, paged or recovered afterwards.',
  );
  assert.match(cancelled.losses[1]!, /^The Work record: history \(1 event\(s\)\), 0 Execution\(s\) with/);
  assert.deepEqual(cancelled.keeps, [
    'Minimal memory: Ticket acme/project#3 (issue 7003), Work w-1, cycle 2, result cancelled.',
    closing,
    'As a native blocker it stays an OWN Ticket NOT satisfied by this cancelled cycle; never re-evaluated as external.',
    'The own pull request #42 of this cancelled cycle stays watched from the memory: a later confirmed human merge still delivers it (spec §12.3).',
  ]);
  const unwatched = forgetLosses(work({ result: 'cancelled', delivery: null }), facts({ tree: null }));
  assert.equal(unwatched.keeps.length, 3);
  assert.equal(unwatched.losses[0], 'The Work has no Records area left (nothing on disk to delete); only its controller record goes.');
  assert.equal(unwatched.records, null);
});

test('each plan state says exactly what happened and what comes next', () => {
  const said = (state: Parameters<typeof forgetPlanNextStep>[0]['state']) =>
    forgetPlanNextStep({
      state,
      planId: 'p-1',
      refusals: [
        { code: 'A', detail: 'a' },
        { code: 'B', detail: 'b' },
      ],
      code: 'X',
    });
  assert.deepEqual((['planned', 'refused', 'superseded', 'confirmed', 'dropped', 'removing', 'failed', 'indeterminate', 'forgotten'] as const).map(said), [
    'Review the losses, then `factory forget-confirm <work> p-1`. Nothing was deleted; the plan is revalidated when confirmed and again just before the deletion.',
    'Not eligible (A, B); nothing was deleted and nothing was changed to make it eligible.',
    'Superseded by a newer plan of this Work: it can no longer be confirmed.',
    'Confirmed: the retention desk (with the Records port composed) revalidates it again just before the deletion (intent recorded before it); then only the minimal memory remains. Until it starts, a newer eligible `factory forget` plan supersedes it.',
    'Dropped at revalidation (X): nothing was deleted. Plan again if still wanted.',
    'Deleting the Records area (intent recorded); the result follows.',
    'The deletion did not complete (X); the Work and what is left of its Records stay. Nothing is retried implicitly: inspect, then plan again.',
    'The result of the deletion was not recorded (X); the Work stays. Nothing is retried implicitly: `factory forget <work>` plans again from what is left.',
    'Forgotten: only the minimal cycle memory remains.',
  ]);
  assert.deepEqual(forgottenNotRecoverable, [
    'history',
    'logs',
    'sessions',
    'reviews and opinions',
    'decisions and gates',
    'Questions and answers',
    'request content',
    'preserved evidence',
    'budget/usage of this Work',
  ]);
});

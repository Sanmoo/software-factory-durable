import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  classifyDetails,
  explicitPlanNextStep,
  inUse,
  planBasis,
  planExplicitCleanup,
  retentionDeadline,
  retentionNextStep,
  retentionProtections,
  retentionState,
  revalidateItem,
  type PlanFacts,
} from '../../src/control/rules/retention.js';
import type { DetailInventory, ExecutionView, WorkView } from '../../src/control/types.js';

// Ticket 30 pure rules (spec §12.3/§12.4) with controlled instants (milliseconds): deadline, protection, use and the explicit plan.
const day = 86_400_000;
const merge = Date.UTC(2026, 10, 1);
type Work = Parameters<typeof retentionProtections>[0];
function execution(overrides: Partial<ExecutionView> = {}): ExecutionView {
  return {
    executionId: 'e-1',
    state: 'ended',
    slot: { held: false },
    dispatch: { boot: 'boot-1', environment: 'env-x' },
    end: { cessation: 'confirmed', outcome: 'completed' },
    ...overrides,
  } as unknown as ExecutionView;
}
function work(overrides: Record<string, unknown> = {}): Work {
  return {
    work_id: 'w-1',
    result: 'delivered',
    execution: execution(),
    previousExecutions: [],
    impediments: [],
    cancellation: null,
    closure: null,
    readiness: null,
    publication: null,
    pendingRecovery: null,
    retention: null,
    delivery: { state: 'delivered', merge: { confirmedAt: new Date(merge).toISOString() } } as unknown as WorkView['delivery'],
    cleanup: { state: 'complete', resources: [], explicit: null } as unknown as WorkView['cleanup'],
    ...overrides,
  } as Work;
}
const inventory = (
  items: DetailInventory['items'] = [
    { id: 'log:a', kind: 'log', executionId: 'e-1', bytes: 10, state: 'complete' },
    { id: 'session:e-1', kind: 'session', executionId: 'e-1', bytes: 20, state: 'complete', sha256: 'f'.repeat(64) },
  ],
): DetailInventory => ({ completeness: 'complete', observedAt: 'now', items, evidence: 1, unknown: [] });
const facts = (overrides: Partial<PlanFacts> = {}): PlanFacts => ({
  running: false,
  questions: [],
  inventory: inventory(),
  repositoryConfigured: true,
  plannedResources: [],
  ...overrides,
});

test('AC1: delivered logs/sessions are eligible `days` after the CONFIRMED merge (configurable); undelivered results never get a deadline', () => {
  assert.equal(retentionDeadline(work(), merge, 30), merge + 30 * day);
  assert.equal(retentionDeadline(work(), merge, 7), merge + 7 * day, 'configurable');
  for (const result of ['open', 'cancelled', 'closed-unmerged'] as const) assert.equal(retentionDeadline(work({ result }), merge, 30), null, result);
  assert.equal(
    retentionDeadline(work({ delivery: { state: 'watching', merge: null } as unknown as WorkView['delivery'] }), merge, 30),
    null,
    'no confirmed merge, no deadline',
  );
  const due = merge + 30 * day;
  const decide = (subject: Work, now: number, protections: string[] = []) =>
    classifyDetails(subject, inventory(), { protections, now, dueAtMs: retentionDeadline(subject, merge, 30) }).map(item => item.decision);
  assert.deepEqual(decide(work(), due - 1), ['retained', 'retained']);
  assert.deepEqual(decide(work(), due), ['eligible', 'eligible']);
});

test('AC2: undelivered Works (open/blocked/cancelled/closed without merge) keep everything whatever the age; no removal to free space', () => {
  for (const result of ['open', 'cancelled', 'closed-unmerged'] as const) {
    const subject = work({ result, delivery: null, cleanup: null });
    const decisions = classifyDetails(subject, inventory(), { protections: [], now: merge + 4000 * day, dueAtMs: retentionDeadline(subject, merge, 30) });
    assert.deepEqual(
      decisions.map(item => [item.decision, item.reason]),
      [
        ['retained', 'UNDELIVERED_RETAINED_UNTIL_EXPLICIT_CLEANUP'],
        ['retained', 'UNDELIVERED_RETAINED_UNTIL_EXPLICIT_CLEANUP'],
      ],
    );
    assert.equal(retentionState({ class: 'undelivered', dueAtMs: null, now: merge + 4000 * day, protections: [], remaining: 2, explicit: false }), 'retained');
  }
  assert.match(
    retentionNextStep({ class: 'undelivered', dueAt: null, protections: [], state: 'retained', removed: { logs: 0, sessions: 0, bytes: 0 }, days: 30 }),
    /kept in full until an explicit `factory cleanup`.*never removed to free space/,
  );
});

test('AC3: needed evidence and resources in use are protected past the deadline; the end of a protection makes them eligible with no new period', () => {
  const due = merge + 30 * day;
  const later = due + 90 * day;
  const cases: [string, Work, PlanFacts['questions'], boolean, string][] = [
    ['activity', work(), [], true, 'ACTIVITY_RUNNING'],
    ['slot', work({ execution: execution({ slot: { held: true } as ExecutionView['slot'] }) }), [], false, 'EXECUTION_OCCUPYING:e-1'],
    ['cessation', work({ execution: execution({ end: { cessation: 'unconfirmed' } as ExecutionView['end'] }) }), [], false, 'CESSATION_UNCONFIRMED:e-1'],
    ['question', work(), [{ questionId: 'q-1', state: 'open', publication: { state: 'published' } as never }], false, 'QUESTION_OPEN:q-1'],
    [
      'question effect',
      work(),
      [{ questionId: 'q-2', state: 'answered', publication: { state: 'uncertain' } as never }],
      false,
      'EFFECT_UNSETTLED:question-publication:q-2',
    ],
    ...(['conflict', 'failed'] as const).map((state): [string, Work, PlanFacts['questions'], boolean, string] => [
      `question effect ${state}`,
      work({ result: 'cancelled', cancellation: { state: 'ceased' } }),
      [{ questionId: 'q-4', state: 'withdrawn', publication: { state } as never }],
      false,
      'EFFECT_UNSETTLED:question-publication:q-4',
    ]),
    [
      'withdrawn question effect',
      work({ result: 'cancelled', cancellation: { state: 'ceased' } }),
      [{ questionId: 'q-3', state: 'withdrawn', publication: { state: 'attempting' } as never }],
      false,
      'EFFECT_UNSETTLED:question-publication:q-3',
    ],
    [
      'readiness effect',
      work({ readiness: { effect: { effectId: 'r-1', state: 'attempted' } } as unknown as WorkView['readiness'] }),
      [],
      false,
      'EFFECT_UNSETTLED:readiness:r-1',
    ],
    [
      'cleanup',
      work({ cleanup: { state: 'pending', resources: [{ id: 'remote-branch:x', state: 'failed' }] } as unknown as WorkView['cleanup'] }),
      [],
      false,
      'CLEANUP_PENDING',
    ],
    [
      'removal unsettled',
      work({ retention: { removals: [{ outcome: 'intended' }] } as unknown as WorkView['retention'] }),
      [],
      false,
      'DETAIL_REMOVAL_UNSETTLED',
    ],
  ];
  for (const [name, subject, questions, running, reason] of cases) {
    const protections = retentionProtections(subject, { running, questions });
    assert.ok(protections.includes(reason), `${name}: ${protections.join(',')}`);
    const decisions = classifyDetails(subject, inventory(), { protections, now: later, dueAtMs: due });
    assert.ok(
      decisions.every(item => item.decision !== 'eligible'),
      name,
    );
    assert.equal(retentionState({ class: 'delivered', dueAtMs: due, now: later, protections, remaining: 2, explicit: false }), 'protected', name);
  }
  // Recovery of a cycle that can still continue protects; on a cancelled (ended) cycle the impediment no longer needs the details.
  const blocked = { impediments: [{ code: 'RECOVERY_BLOCKED', scope: 'work', nextStep: '' }] };
  assert.ok(retentionProtections(work({ ...blocked, result: 'open' }), { running: false, questions: [] }).includes('IMPEDIMENT:RECOVERY_BLOCKED'));
  assert.deepEqual(retentionProtections(work({ ...blocked, result: 'cancelled', cleanup: null }), { running: false, questions: [] }), []);
  // A cancelled Work awaits no answer: a withdrawn Question, one still `open` on it, or a publication never sent protects nothing.
  const cancelled = work({ result: 'cancelled', cancellation: { state: 'ceased' }, cleanup: null });
  for (const [state, publication] of [
    ['withdrawn', 'published'],
    ['open', 'published'],
    ['withdrawn', 'intended'],
  ])
    assert.deepEqual(
      retentionProtections(cancelled, { running: false, questions: [{ questionId: 'q-1', state, publication: { state: publication } } as never] }),
      [],
      `${state}/${publication}`,
    );
  // The protection ends at day 120: the deadline is still the merge + 30, so it is eligible at once (no new 30 days).
  assert.deepEqual(
    classifyDetails(work(), inventory(), { protections: [], now: later, dueAtMs: retentionDeadline(work(), merge, 30) }).map(item => item.decision),
    ['eligible', 'eligible'],
  );
  // A partial capture of an Execution not ended with confirmed cessation is in use, whatever the class.
  const partial = { id: 'log:p', kind: 'log' as const, executionId: 'e-2', bytes: 1, state: 'partial' as const };
  assert.equal(inUse(work(), partial), true, 'unknown Execution: may still be written');
  assert.equal(inUse(work({ previousExecutions: [execution({ executionId: 'e-2' })] }), partial), false, 'ended and ceased: an incomplete capture, not in use');
  assert.match(
    retentionNextStep({
      class: 'delivered',
      dueAt: 'D',
      protections: ['CLEANUP_PENDING'],
      state: 'protected',
      removed: { logs: 0, sessions: 0, bytes: 0 },
      days: 30,
    }),
    /still needed \(CLEANUP_PENDING\).*no new period/,
  );
});

test('AC4/AC8: expired details are explained (counts and removals), never an empty list; summary/history/reviews/decisions/evidence stay', () => {
  const text = retentionNextStep({
    class: 'delivered',
    dueAt: '2026-12-01T00:00:00.000Z',
    protections: [],
    state: 'expired',
    removed: { logs: 3, sessions: 1, bytes: 99 },
    days: 30,
  });
  assert.match(text, /expired: removed by retention after 2026-12-01/);
  assert.match(text, /3 log\(s\), 1 session\(s\), 99 bytes \(see removals: they are not missing\)/);
  assert.match(text, /Summary, history, references, reviews, decisions and preserved evidence stay until explicit history deletion/);
});

test('AC5/AC7: explicit plan — losses, warnings and refusals; a cycle that can continue needs `cancel` first; nothing protected or unproven is selected', () => {
  for (const result of ['open', 'closed-unmerged'] as const) {
    const plan = planExplicitCleanup(work({ result, delivery: null, cleanup: null }), ['logs', 'sessions', 'environment'], facts());
    assert.deepEqual(plan.items, [], result);
    assert.deepEqual(
      plan.refusals.map(item => [item.target, item.code]),
      [
        ['logs', 'CANCEL_REQUIRED'],
        ['sessions', 'CANCEL_REQUIRED'],
        ['environment', 'CANCEL_REQUIRED'],
      ],
    );
    assert.match(plan.refusals[0]!.detail, /`factory cancel <work>` first; cleanup never cancels implicitly/);
  }
  const cancelled = work({
    result: 'cancelled',
    delivery: null,
    cleanup: null,
    cancellation: { state: 'ceased' } as WorkView['cancellation'],
    retention: {
      removals: [],
      sessions: [{ id: 'session:e-1', role: 'builder', executionId: 'e-1', state: 'preserved', sha256: 'f'.repeat(64) }],
    } as unknown as WorkView['retention'],
  });
  const plan = planExplicitCleanup(
    cancelled,
    ['logs', 'sessions', 'environment', 'remote-branch'],
    facts({
      plannedResources: [
        { id: 'environment:env-x', kind: 'environment', target: 'env-x/root.qcow2' },
        { id: 'remote-branch:b', kind: 'remote-branch', target: 'b' },
      ],
    }),
  );
  assert.deepEqual(
    plan.items.map(item => [item.id, item.kind]),
    [
      ['log:a', 'log'],
      ['session:e-1', 'session'],
      ['environment:env-x', 'environment'],
    ],
  );
  assert.deepEqual(
    plan.refusals.map(item => item.code),
    ['REMOTE_BRANCH_NOT_DELIVERED'],
    'cancellation never touches GitHub',
  );
  assert.equal(plan.losses.length, 3);
  assert.match(plan.losses[1]!, /can never be continued or inspected again/);
  assert.ok(
    plan.warnings.some(item => /`resume` does not recreate a session and `factory new` starts a new cycle/.test(item)),
    plan.warnings.join('|'),
  );
  assert.ok(plan.warnings.some(item => /evidence and recorded sessions are preserved first/.test(item)));
  // Protected (Question publication not settled), incomplete inventory, unrecorded session ownership, in-use partial capture.
  const asked = planExplicitCleanup(
    cancelled,
    ['logs'],
    facts({ questions: [{ questionId: 'q', state: 'withdrawn', publication: { state: 'attempting' } as never }] }),
  );
  assert.deepEqual([asked.items.length, asked.refusals[0]?.code], [0, 'PROTECTED']);
  const incomplete = planExplicitCleanup(cancelled, ['logs'], facts({ inventory: { ...inventory(), completeness: 'incomplete' } }));
  assert.ok(incomplete.refusals.some(item => item.code === 'INVENTORY_INCOMPLETE'));
  assert.deepEqual(incomplete.items, [], 'review MED: an incomplete inventory plans nothing (losses = what may be removed)');
  assert.deepEqual(incomplete.losses, []);
  const unproven = planExplicitCleanup(
    cancelled,
    ['sessions'],
    facts({ inventory: inventory([{ id: 'session:e-9', kind: 'session', executionId: 'e-9', bytes: 1, state: 'complete', sha256: 'a'.repeat(64) }]) }),
  );
  assert.deepEqual(
    unproven.refusals.map(item => item.code),
    ['NOT_OWN_EXECUTION'],
    'a session copy not named after an Execution of this Work is kept',
  );
  const stillRunning = planExplicitCleanup({ ...cancelled, execution: execution({ state: 'started' }) }, ['logs'], facts());
  assert.equal(stillRunning.items.length, 0);
  // Delivered: refused/kept own resources are planned for ONE fresh attempt; concluded ones are not selectable.
  const delivered = work({
    cleanup: {
      state: 'pending',
      explicit: null,
      resources: [
        { id: 'remote-branch:b', kind: 'remote-branch', target: 'acme:b', state: 'kept' },
        { id: 'environment:env-x', kind: 'environment', target: 't', state: 'removed' },
      ],
    } as unknown as WorkView['cleanup'],
  });
  const resources = planExplicitCleanup(delivered, ['remote-branch', 'environment'], facts());
  assert.deepEqual(
    resources.items.map(item => item.id),
    ['remote-branch:b'],
  );
  assert.deepEqual(
    resources.refusals.map(item => item.code),
    ['NOTHING_TO_REMOVE'],
  );
});

test('AC6: revalidation at execution — an old plan never removes what became active, protected or continuable', () => {
  const cancelled = work({ result: 'cancelled', delivery: null, cleanup: null });
  const item = { id: 'log:a', kind: 'log' as const, target: 'log:a', bytes: 10, loss: '', state: 'planned' as const, code: null };
  assert.equal(revalidateItem(cancelled, item, { running: false, questions: [] }), null);
  assert.equal(revalidateItem(cancelled, item, { running: true, questions: [] }), 'BECAME_PROTECTED:ACTIVITY_RUNNING');
  assert.equal(revalidateItem({ ...cancelled, result: 'open' }, item, { running: false, questions: [] }), 'CANCEL_REQUIRED');
  assert.equal(
    revalidateItem(cancelled, item, {
      running: false,
      questions: [],
      inventory: inventory([{ id: 'log:a', kind: 'log', executionId: 'e-9', bytes: 1, state: 'partial' }]),
    }),
    'RESOURCE_IN_USE',
  );
  assert.notEqual(
    planBasis(cancelled, { running: false }),
    planBasis({ ...cancelled, execution: execution({ state: 'started' }) }, { running: false }),
    'a changed fact makes the plan obsolete',
  );
});

const none = { running: false, questions: [] };
const settled = (state: string) => ({ effectId: 'x-1', state });

test('every protection is named exactly and only while it holds; a settled Work has none', () => {
  assert.deepEqual(retentionProtections(work(), none), [], 'a settled delivered Work with a complete cleanup');
  assert.deepEqual(retentionProtections(work({ execution: null }), none), [], 'no current Execution');
  // A never booted Execution has no cessation to confirm; a booted one without an end record has not confirmed it.
  assert.deepEqual(retentionProtections(work({ execution: execution({ dispatch: { boot: null } as ExecutionView['dispatch'], end: null }) }), none), []);
  assert.deepEqual(retentionProtections(work({ execution: execution({ end: null }) }), none), ['CESSATION_UNCONFIRMED:e-1']);
  for (const state of ['intended', 'attempted'])
    assert.deepEqual(
      retentionProtections(work({ readiness: { effect: settled(state) } as unknown as WorkView['readiness'] }), none),
      ['EFFECT_UNSETTLED:readiness:x-1'],
      state,
    );
  assert.deepEqual(retentionProtections(work({ readiness: { effect: settled('confirmed') } as unknown as WorkView['readiness'] }), none), []);
  for (const state of ['intended', 'attempted'])
    assert.deepEqual(
      retentionProtections(work({ closure: { reopen: settled(state) } as unknown as WorkView['closure'] }), none),
      ['EFFECT_UNSETTLED:reopen:x-1'],
      state,
    );
  for (const state of ['confirmed', 'not-applied'])
    assert.deepEqual(retentionProtections(work({ closure: { reopen: settled(state) } as unknown as WorkView['closure'] }), none), [], state);
  assert.deepEqual(retentionProtections(work({ publication: { state: 'requested' } as unknown as WorkView['publication'] }), none), [
    'EFFECT_UNSETTLED:publication',
  ]);
  assert.deepEqual(retentionProtections(work({ publication: { state: 'published' } as unknown as WorkView['publication'] }), none), []);
  // A Claim whose send may have gone out, in conflict, or refused keeps its Work; one never sent, published or withdrawn does not.
  const claimed = (state: string) => work({ claim: { claimId: 'c-1', publication: { state } } as unknown as WorkView['claim'] });
  for (const state of ['attempting', 'uncertain', 'conflict', 'failed'])
    assert.deepEqual(retentionProtections(claimed(state), none), ['EFFECT_UNSETTLED:claim:c-1'], state);
  for (const state of ['intended', 'published', 'withdrawn']) assert.deepEqual(retentionProtections(claimed(state), none), [], state);
  // So does any Notice, reply or Incorporation report of the Work, each one named.
  const commented = (state: string) =>
    work({
      notices: [
        { noticeId: 'n-1', publication: { state } },
        { noticeId: 'n-2', publication: { state: 'published' } },
      ],
      feedback: { replies: [{ replyId: 'r-1', publication: { state } }] },
      incorporationReports: [{ reportId: 'i-1', publication: { state } }],
    } as unknown as Partial<WorkView>);
  for (const state of ['attempting', 'uncertain', 'conflict', 'failed'])
    assert.deepEqual(
      retentionProtections(commented(state), none),
      ['EFFECT_UNSETTLED:notice:n-1', 'EFFECT_UNSETTLED:reply:r-1', 'EFFECT_UNSETTLED:report:i-1'],
      state,
    );
  for (const state of ['intended', 'published', 'withdrawn']) assert.deepEqual(retentionProtections(commented(state), none), [], state);
  // The Delivery report of the Work is one more comment of its own: an unsettled send keeps the Work and names the effect.
  const reported = (state: string) => work({ deliveryReport: { publication: { effectId: 'd-1', state } } } as unknown as Partial<WorkView>);
  for (const state of ['attempting', 'uncertain', 'conflict', 'failed'])
    assert.deepEqual(retentionProtections(reported(state), none), ['EFFECT_UNSETTLED:delivery-report:d-1'], state);
  for (const state of ['intended', 'published', 'withdrawn']) assert.deepEqual(retentionProtections(reported(state), none), [], state);
  assert.deepEqual(retentionProtections(work({ cancellation: { state: 'stopping' } }), none), ['CANCELLATION_STOPPING']);
  assert.deepEqual(retentionProtections(work({ result: 'closed-unmerged', pendingRecovery: {} }), none), ['RECOVERY_PENDING']);
  assert.deepEqual(retentionProtections(work({ result: 'delivered', pendingRecovery: {} }), none), [], 'a delivered cycle continues no recovery');
  const impediments = ['RECOVERY_BLOCKED', 'RECOVERY_CESSATION_UNCONFIRMED', 'RECOVERY_START_UNCERTAIN', 'BUDGET_EXHAUSTED'].map(code => ({ code }));
  assert.deepEqual(retentionProtections(work({ result: 'open', impediments }), none), [
    'IMPEDIMENT:RECOVERY_BLOCKED',
    'IMPEDIMENT:RECOVERY_CESSATION_UNCONFIRMED',
    'IMPEDIMENT:RECOVERY_START_UNCERTAIN',
  ]);
  // The resource cleanup protects while it still waits, retries a resource automatically, or has an explicit plan not swept yet.
  const cleanup = (value: Record<string, unknown>) => work({ cleanup: { state: 'complete', resources: [], explicit: null, ...value } });
  assert.deepEqual(retentionProtections(cleanup({ state: 'waiting' }), none), ['CLEANUP_PENDING']);
  assert.deepEqual(retentionProtections(cleanup({ explicit: { consumed: false } }), none), ['CLEANUP_PENDING']);
  assert.deepEqual(retentionProtections(cleanup({ explicit: { consumed: true } }), none), []);
  assert.deepEqual(
    retentionProtections(
      cleanup({
        state: 'pending',
        resources: [
          { id: 'a', state: 'removed' },
          { id: 'b', state: 'failed' },
        ],
      }),
      none,
    ),
    ['CLEANUP_PENDING'],
  );
  assert.deepEqual(retentionProtections(cleanup({ state: 'pending', resources: [{ id: 'a', state: 'kept' }] }), none), [], 'kept waits for the operator');
});

test('a delivered Work without a delivered state or a confirmed merge has no retention deadline', () => {
  const merged = { merge: { confirmedAt: new Date(merge).toISOString() } };
  assert.equal(retentionDeadline(work({ delivery: null }), merge, 30), null);
  assert.equal(retentionDeadline(work({ delivery: { state: 'watching', ...merged } as unknown as WorkView['delivery'] }), merge, 30), null);
  assert.equal(retentionDeadline(work(), null, 30), null);
  assert.equal(retentionDeadline(work(), Number.NaN, 30), null);
});

test('each detail decision carries its item and the exact reason', () => {
  const due = merge + 30 * day;
  const log = { id: 'log:x', kind: 'log' as const, executionId: 'e-9', bytes: 1, state: 'complete' as const };
  const session = { id: 'session:e-0', kind: 'session' as const, executionId: 'e-0', bytes: 2, state: 'complete' as const, sha256: 'a' };
  const foreign = { id: 'session:e-9', kind: 'session' as const, executionId: 'e-9', bytes: 3, state: 'complete' as const, sha256: 'b' };
  const subject = work({ previousExecutions: [execution({ executionId: 'e-0' })] });
  const classify = (target: Work, protections: string[], now: number, dueAtMs: number | null) =>
    classifyDetails(target, inventory([log, session, foreign]), { protections, now, dueAtMs });
  assert.deepEqual(classify(subject, [], due, due), [
    { item: log, decision: 'eligible', reason: 'RETENTION_EXPIRED' },
    { item: session, decision: 'eligible', reason: 'RETENTION_EXPIRED' },
    { item: foreign, decision: 'retained', reason: 'NOT_OWN_EXECUTION' },
  ]);
  assert.deepEqual(
    classify(subject, ['A', 'B'], due, due).map(item => [item.decision, item.reason]),
    [
      ['protected', 'A,B'],
      ['protected', 'A,B'],
      ['retained', 'NOT_OWN_EXECUTION'],
    ],
  );
  assert.deepEqual(
    classify(subject, [], due - 1, due).map(item => item.reason),
    ['RETENTION_PERIOD_RUNNING', 'RETENTION_PERIOD_RUNNING', 'NOT_OWN_EXECUTION'],
  );
  for (const [target, dueAtMs] of [
    [work({ result: 'cancelled', previousExecutions: [execution({ executionId: 'e-0' })] }), due],
    [subject, null],
  ] as const)
    assert.deepEqual(
      classify(target, [], due + day, dueAtMs).map(item => item.reason),
      ['UNDELIVERED_RETAINED_UNTIL_EXPLICIT_CLEANUP', 'UNDELIVERED_RETAINED_UNTIL_EXPLICIT_CLEANUP', 'NOT_OWN_EXECUTION'],
    );
  assert.deepEqual(classify(work({ execution: execution({ state: 'started' }) }), [], due, due), [
    { item: log, decision: 'in-use', reason: 'RESOURCE_IN_USE' },
    { item: session, decision: 'in-use', reason: 'RESOURCE_IN_USE' },
    { item: foreign, decision: 'in-use', reason: 'RESOURCE_IN_USE' },
  ]);
});

test('a detail is in use while any Execution occupies, or while its partial capture may still be written', () => {
  const complete = { id: 'log:c', kind: 'log' as const, executionId: 'e-1', bytes: 1, state: 'complete' as const };
  const partial = { ...complete, state: 'partial' as const };
  assert.equal(inUse(work({ previousExecutions: [execution({ executionId: 'e-0', state: 'started' })] }), complete), true);
  assert.equal(inUse(work(), complete), false);
  assert.equal(inUse(work({ execution: execution({ state: 'held' }) }), partial), true, 'not ended');
  assert.equal(inUse(work({ execution: execution({ end: null }) }), partial), true, 'booted, no end record');
  assert.equal(inUse(work({ execution: execution({ end: { cessation: 'unconfirmed' } as ExecutionView['end'] }) }), partial), true);
  assert.equal(inUse(work({ execution: execution({ dispatch: { boot: null } as ExecutionView['dispatch'], end: null }) }), partial), false, 'never booted');
  assert.equal(inUse(work(), partial), false);
});

test('the retention state follows class, deadline, protections and what remains', () => {
  const due = merge + 30 * day;
  const state = (input: Partial<Parameters<typeof retentionState>[0]>) =>
    retentionState({ class: 'delivered', dueAtMs: due, now: due, protections: [], remaining: 2, explicit: false, ...input });
  assert.equal(state({}), 'eligible', 'at the deadline itself');
  assert.equal(state({ remaining: 0 }), 'expired');
  assert.equal(state({ protections: ['A'] }), 'protected');
  assert.equal(state({ now: due - 1 }), 'retained');
  assert.equal(state({ dueAtMs: null }), 'retained');
  assert.equal(state({ class: 'undelivered' }), 'retained');
  assert.equal(state({ class: 'undelivered', explicit: true }), 'explicitly-cleaned');
});

test('the retention next step names the state, its deadline and every removal', () => {
  const step = (state: Parameters<typeof retentionNextStep>[0]['state'], removed = { logs: 0, sessions: 0, bytes: 0 }) =>
    retentionNextStep({ class: 'delivered', dueAt: 'D', protections: ['A', 'B'], state, removed, days: 30 });
  const gone = ' Removed so far: 2 log(s), 2 session(s), 9 bytes (see removals: they are not missing).';
  assert.equal(
    step('retained'),
    'Delivered: logs/sessions are kept until D (30 days after the confirmed merge), then removed by the daily/boot sweep if nothing needs them.',
  );
  assert.equal(
    step('protected', { logs: 2, sessions: 2, bytes: 9 }),
    'Retention period ended (D) but the details are still needed (A, B); they become eligible at the first sweep after that ends, with no new period.' + gone,
  );
  assert.equal(step('eligible'), 'Retention period ended (D); the next sweep removes the remaining logs/sessions.');
  assert.equal(step('explicitly-cleaned'), 'Details were removed by an explicit operator cleanup before any deadline.');
  assert.equal(
    step('expired'),
    'Logs/sessions expired: removed by retention after D. Summary, history, references, reviews, decisions and preserved evidence stay until explicit history deletion.',
  );
});

test('the plan basis records exactly the facts a plan depends on', () => {
  const subject = work({
    cancellation: { state: 'ceased' },
    previousExecutions: [execution({ executionId: 'e-0', end: null })],
    cleanup: { state: 'pending', resources: [{ id: 'r', state: 'failed' }] },
  });
  assert.deepEqual(JSON.parse(planBasis(subject, { running: true })), {
    result: 'delivered',
    cancellation: 'ceased',
    running: true,
    executions: [
      ['e-0', 'ended', false, null],
      ['e-1', 'ended', false, 'confirmed'],
    ],
    cleanup: ['pending', [['r', 'failed']]],
    delivery: 'delivered',
  });
  assert.deepEqual(JSON.parse(planBasis(work({ delivery: null, cleanup: null }), none)), {
    result: 'delivered',
    cancellation: null,
    running: false,
    executions: [['e-1', 'ended', false, 'confirmed']],
    cleanup: null,
    delivery: null,
  });
});

test('the explicit plan next step tells what each plan state allows', () => {
  const next = (state: Parameters<typeof explicitPlanNextStep>[0]['state'], items: unknown[] = []) =>
    explicitPlanNextStep({ state, planId: 'p-1', items: items as never });
  assert.equal(
    next('planned', [{}]),
    'Review the losses, then `factory cleanup-confirm <work> p-1`. Nothing was removed; the plan is revalidated when confirmed and again per item.',
  );
  assert.equal(next('planned'), 'Nothing can be removed with this selection (see refusals). Nothing was removed.');
  assert.equal(next('superseded'), 'Superseded by a newer plan of this Work: it can no longer be confirmed.');
  assert.equal(
    next('confirmed'),
    'Confirmed: each item is revalidated just before its removal; per-item results follow (an intent without result is indeterminate, never retried implicitly).',
  );
  assert.equal(next('executed'), "Executed: see each item's result. Failed/indeterminate items are not retried implicitly; plan again to decide.");
});

test('revalidation drops an item only for the current protection, use or session change that concerns it', () => {
  const log = { id: 'log:a', kind: 'log' as const, target: 'log:a', bytes: 10, loss: '', sha256: null, state: 'planned' as const, code: null };
  const session = { ...log, id: 'session:e-1', kind: 'session' as const, target: 'session:e-1', sha256: 'f' };
  const delivered = work();
  const busy = { id: 'log:busy', kind: 'log' as const, executionId: 'e-9', bytes: 1, state: 'partial' as const };
  const current = (sha256: string) => ({ ...none, inventory: inventory([busy, { ...busy, id: 'session:e-1', kind: 'session', state: 'complete', sha256 }]) });
  assert.equal(revalidateItem(work({ result: 'closed-unmerged' }), log, none), 'CANCEL_REQUIRED');
  assert.equal(
    revalidateItem(work({ cancellation: { state: 'stopping' } }), log, { running: true, questions: [] }),
    'BECAME_PROTECTED:ACTIVITY_RUNNING,CANCELLATION_STOPPING',
  );
  assert.equal(revalidateItem(work({ cleanup: { state: 'waiting', resources: [] } }), log, none), null, 'the resource cleanup needs no details');
  assert.equal(revalidateItem(work({ retention: { removals: [{ outcome: 'intended' }] } }), log, none), null);
  assert.equal(revalidateItem(delivered, log, { ...none, inventory: inventory([]) }), null, 'gone from the inventory');
  assert.equal(revalidateItem(delivered, session, { ...none, inventory: inventory([]) }), null);
  assert.equal(revalidateItem(delivered, log, { ...none, inventory: inventory([busy, { ...busy, id: 'log:a', state: 'complete' }]) }), null);
  assert.equal(revalidateItem(delivered, session, current('f')), null);
  assert.equal(revalidateItem(delivered, session, current('g')), 'SESSION_CHANGED_SINCE_PLAN');
  assert.equal(
    revalidateItem(delivered, { ...session, sha256: 'f' }, { ...none, inventory: inventory([{ ...busy, id: 'session:e-1', kind: 'session' }]) }),
    'RESOURCE_IN_USE',
  );
  assert.equal(
    revalidateItem(delivered, { ...log, id: 'environment:x', kind: 'environment' }, { ...none, inventory: inventory([{ ...busy, id: 'environment:x' }]) }),
    null,
  );
});

const sessionLoss = (id: string, bytes: number) => `Session of Execution ${id} (${bytes} bytes) is gone: it can never be continued or inspected again.`;
const logLoss = (id: string, executionId: string, bytes: number) => `Log ${id} of Execution ${executionId} (${bytes} bytes) can no longer be read or paged.`;
const inEnvironment = (executionId: string) => ({
  target: `session:${executionId}`,
  code: 'SESSION_IN_ENVIRONMENT',
  detail: 'This recorded session still lives in its environment runtime: it is preserved when the environment is cleaned; plan `sessions` again after that.',
});
const unproven = 'This session copy is not named after an Execution of this Work (or has no hash): its ownership cannot be proved, it is kept.';
const inUseDetail = 'Its Execution has not ended with confirmed cessation.';
const deliveredSessions = 'Removing sessions loses the agent conversation of a delivered Work; delivery and its history stand.';
const cancelledSessions =
  'Removing sessions of a cancelled cycle: no later command resumes them — `resume` does not recreate a session and `factory new` starts a new cycle with a new session.';
const logsWarning = 'Removing logs loses the tool outputs of this Work; summaries, reviews, decisions and preserved evidence are kept.';
const recorded = { cessation: 'confirmed', session: {} } as ExecutionView['end'];

test('an explicit plan of details lists each loss, refusal and warning exactly', () => {
  const subject = work({
    previousExecutions: [execution({ executionId: 'e-0', end: recorded })],
    execution: execution({ end: recorded }),
    retention: { removals: [], sessions: [{ id: 'session:e-1' }, { id: 'session:other' }] },
  });
  const items: DetailInventory['items'] = [
    { id: 'log:a', kind: 'log', executionId: 'e-1', bytes: 10, state: 'complete' },
    { id: 'log:b', kind: 'log', executionId: null, bytes: 5, state: 'complete' },
    { id: 'log:p', kind: 'log', executionId: 'e-9', bytes: 1, state: 'partial' },
    { id: 'session:e-1', kind: 'session', executionId: 'e-1', bytes: 20, state: 'complete', sha256: 'f' },
    { id: 'session:e-0', kind: 'session', executionId: 'e-0', bytes: 3, state: 'complete' },
  ];
  const plan = planExplicitCleanup(subject, ['sessions', 'logs'], facts({ inventory: inventory(items) }));
  const planned = { state: 'planned', code: null };
  assert.deepEqual(plan, {
    items: [
      { id: 'session:e-1', kind: 'session', target: 'session:e-1', bytes: 20, sha256: 'f', ...planned, loss: sessionLoss('e-1', 20) },
      { id: 'log:a', kind: 'log', target: 'log:a', bytes: 10, sha256: null, ...planned, loss: logLoss('log:a', 'e-1', 10) },
      { id: 'log:b', kind: 'log', target: 'log:b', bytes: 5, sha256: null, ...planned, loss: logLoss('log:b', '?', 5) },
    ],
    refusals: [
      inEnvironment('e-0'),
      { target: 'session:e-0', code: 'NOT_OWN_EXECUTION', detail: unproven },
      { target: 'log:p', code: 'RESOURCE_IN_USE', detail: inUseDetail },
    ],
    losses: [sessionLoss('e-1', 20), logLoss('log:a', 'e-1', 10), logLoss('log:b', '?', 5)],
    warnings: [deliveredSessions, logsWarning],
  });
  // A cancelled cycle: a recorded session without a preserved copy stays in its environment; logs all in use warn nothing.
  const cancelled = work({ result: 'cancelled', cancellation: { state: 'ceased' }, delivery: null, cleanup: null, execution: execution({ end: recorded }) });
  const busy = planExplicitCleanup(cancelled, ['sessions', 'logs'], facts({ inventory: inventory([items[2]!, items[3]!]) }));
  assert.deepEqual(busy.refusals, [inEnvironment('e-1'), { target: 'log:p', code: 'RESOURCE_IN_USE', detail: inUseDetail }]);
  assert.deepEqual(busy.warnings, [cancelledSessions]);
  // Sessions all refused warn nothing; an Execution never booted has no recorded session.
  const foreign = planExplicitCleanup(
    work({ previousExecutions: [execution({ executionId: 'e-0', dispatch: { boot: null } as ExecutionView['dispatch'], end: null })] }),
    ['logs', 'sessions'],
    facts({ inventory: inventory([items[0]!, { id: 'session:e-9', kind: 'session', executionId: 'e-9', bytes: 1, state: 'complete', sha256: 'a' }]) }),
  );
  assert.deepEqual(foreign.refusals, [{ target: 'session:e-9', code: 'NOT_OWN_EXECUTION', detail: unproven }]);
  assert.deepEqual(foreign.warnings, [logsWarning]);
  assert.deepEqual(planExplicitCleanup(work(), ['logs', 'sessions'], facts({ inventory: inventory([]) })), {
    items: [],
    refusals: [
      { target: 'logs', code: 'NOTHING_TO_REMOVE', detail: 'No logs of this Work are present in the Records area.' },
      { target: 'sessions', code: 'NOTHING_TO_REMOVE', detail: 'No sessions of this Work are present in the Records area.' },
    ],
    losses: [],
    warnings: [],
  });
  assert.deepEqual(planExplicitCleanup(work(), ['logs'], facts({ inventory: null })).refusals, [
    {
      target: 'logs',
      code: 'INVENTORY_INCOMPLETE',
      detail: "The Records inventory is incomplete: nothing is selected from it (absence is never assumed). Inspect the Work's Records area.",
    },
  ]);
});

test('an explicit plan is refused for what is still needed, but never waits for the resource cleanup or an unsettled detail removal', () => {
  const needed = planExplicitCleanup(
    work(),
    ['logs', 'sessions', 'environment', 'remote-branch'],
    facts({ running: true, questions: [{ questionId: 'q', state: 'open', publication: { state: 'published' } as never }] }),
  );
  assert.deepEqual(needed.refusals, [
    { target: 'logs', code: 'PROTECTED', detail: 'Still needed: ACTIVITY_RUNNING, QUESTION_OPEN:q.' },
    { target: 'sessions', code: 'PROTECTED', detail: 'Still needed: ACTIVITY_RUNNING, QUESTION_OPEN:q.' },
    { target: 'environment', code: 'PROTECTED', detail: 'Still needed or in use: ACTIVITY_RUNNING, QUESTION_OPEN:q.' },
    { target: 'remote-branch', code: 'PROTECTED', detail: 'Still needed or in use: ACTIVITY_RUNNING, QUESTION_OPEN:q.' },
  ]);
  const resource = (kind: string, target: string, state: string) => ({ id: `${kind}:${target}`, kind, target, state });
  const subject = work({
    retention: { removals: [{ outcome: 'intended' }], sessions: [] },
    cleanup: {
      state: 'waiting',
      explicit: null,
      resources: [
        resource('environment', 'x', 'pending'),
        resource('checkout', 'c', 'failed'),
        resource('local-branch', 'lb', 'kept'),
        resource('temporaries', 't', 'refused'),
        resource('lost-markers', 'refs/x', 'indeterminate'),
        resource('environment', 'old', 'removed'),
        resource('remote-branch', 'b', 'kept'),
      ],
    },
  });
  const removed = (kind: string, target: string) => `${kind} ${target} is removed after its evidence and recorded sessions are preserved.`;
  const own = (kind: string, target: string, loss: string) => ({
    id: `${kind}:${target}`,
    kind: 'environment',
    target,
    bytes: null,
    state: 'planned',
    code: null,
    loss,
  });
  const plan = planExplicitCleanup(subject, ['logs', 'environment', 'remote-branch'], facts({ repositoryConfigured: false }));
  assert.deepEqual(
    plan.items.map(item => item.id),
    ['log:a', 'environment:x', 'checkout:c', 'local-branch:lb', 'temporaries:t', 'lost-markers:refs/x'],
  );
  assert.deepEqual(plan.items.slice(1), [
    own('environment', 'x', removed('environment', 'x')),
    own('checkout', 'c', removed('checkout', 'c')),
    own('local-branch', 'lb', removed('local-branch', 'lb')),
    own('temporaries', 't', removed('temporaries', 't')),
    own(
      'lost-markers',
      'refs/x',
      'Loss marker refs refs/x are deleted from origin (the commits a dead environment pushed there as best effort); no branch or pull request is touched.',
    ),
  ]);
  assert.deepEqual(plan.refusals, [{ target: 'remote-branch', code: 'REPOSITORY_NOT_CONFIGURED', detail: 'No configured repository scope.' }]);
  assert.deepEqual(plan.warnings, [logsWarning, 'One fresh, revalidated attempt per own resource; a refused/kept resource is never forced.']);
  const branch = planExplicitCleanup(subject, ['remote-branch'], facts());
  assert.deepEqual(branch.items, [
    {
      id: 'remote-branch:b',
      kind: 'remote-branch',
      target: 'b',
      bytes: null,
      state: 'planned',
      code: null,
      loss: 'Remote branch b is deleted only while its tip is still the merged own head.',
    },
  ]);
  assert.deepEqual(branch.warnings, []);
  assert.deepEqual(planExplicitCleanup(work({ cleanup: null }), ['environment'], facts()).refusals, [
    { target: 'environment', code: 'NOTHING_TO_REMOVE', detail: 'Every own resource of this kind is already removed or proven absent.' },
  ]);
});

test('a cancelled cycle plans the own environment resources its cleanup has not concluded', () => {
  const cancelled = work({
    result: 'cancelled',
    cancellation: { state: 'ceased' },
    delivery: null,
    cleanup: {
      state: 'complete',
      explicit: null,
      resources: [
        { id: 'checkout:c', state: 'removed' },
        { id: 'environment:x', state: 'failed' },
      ],
    },
  });
  const plannedResources = [
    { id: 'environment:x', kind: 'environment', target: 'x' },
    { id: 'checkout:c', kind: 'checkout', target: 'c' },
    { id: 'temporaries:t', kind: 'temporaries', target: 't' },
    { id: 'remote-branch:b', kind: 'remote-branch', target: 'b' },
  ];
  const plan = planExplicitCleanup(cancelled, ['environment'], facts({ plannedResources }));
  assert.deepEqual(
    plan.items.map(item => [item.id, item.loss]),
    [
      ['environment:x', 'environment x is removed after its evidence and recorded sessions are preserved.'],
      ['temporaries:t', 'temporaries t is removed after its evidence and recorded sessions are preserved.'],
    ],
  );
  assert.deepEqual(plan.warnings, [
    'The environment of a cancelled cycle is destroyed (evidence and recorded sessions are preserved first); `factory new` never reuses it.',
  ]);
  assert.deepEqual(
    planExplicitCleanup({ ...cancelled, cleanup: { ...cancelled.cleanup!, resources: [] } }, ['environment'], facts({ plannedResources })).items.map(
      item => item.id,
    ),
    ['environment:x', 'checkout:c', 'temporaries:t'],
  );
  assert.deepEqual(planExplicitCleanup(cancelled, ['remote-branch'], facts({ plannedResources })).refusals, [
    {
      target: 'remote-branch',
      code: 'REMOTE_BRANCH_NOT_DELIVERED',
      detail: "Cancellation never deletes the branch or touches GitHub; only a delivered Work's own branch is cleaned.",
    },
  ]);
});

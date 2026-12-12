import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  availableOf,
  budgetCounters,
  chargeDecision,
  classifyOverrun,
  costCeilingView,
  costLimitImpediment,
  costSpent,
  counterOf,
  counterView,
  defaultLimits,
  durationView,
  executionTimeoutSeconds,
  exhaustionImpediment,
  grantDecision,
  initialBudget,
  overrunNotExcludedImpediment,
  timeoutImpediment,
  timeoutReached,
} from '../../src/control/rules/budget.js';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';
import type { WorkBudget } from '../../src/control/types.js';

// Rules level (Q11): deterministic functions over canonical inputs; no SQLite, GitHub or clock (callers pass every instant/elapsed value).
const at = '2026-11-14T10:00:00.000Z';
const budget = (patch: Partial<Record<'corrections' | 'recoveries', Partial<WorkBudget['corrections']>>> = {}): WorkBudget => {
  const base = initialBudget({}, 'acme/project', at);
  return { ...base, corrections: { ...base.corrections, ...patch.corrections }, recoveries: { ...base.recoveries, ...patch.recoveries } };
};

test('AC1: separate configurable correction/recovery limits, default three/three, snapshot of the repository configuration', () => {
  const defaults = initialBudget({}, 'acme/project', at);
  assert.deepEqual(
    [defaults.corrections, defaults.recoveries],
    [
      { limit: 3, granted: 0, consumed: 0, reserved: null },
      { limit: 3, granted: 0, consumed: 0, reserved: null },
    ],
  );
  assert.deepEqual(defaults.source, { kind: 'repository-configuration', repository: 'acme/project', recordedAt: at });
  const configured = initialBudget({ correctionLimit: 0, recoveryLimit: 5 }, 'acme/project', at);
  assert.deepEqual([configured.corrections.limit, configured.recoveries.limit], [0, 5]);
  assert.deepEqual(defaults.grants, []);
});

test('AC1/AC2: a correction reserves once, a consumed correction is preserved (question/continuation), a recovery reserves its own counter', () => {
  assert.deepEqual(chargeDecision(budget(), { kind: 'none' }), { kind: 'none' }, 'an initial implementation charges no correction');
  assert.deepEqual(chargeDecision(budget(), { kind: 'correction', correctionId: 'c1', consumed: false }), {
    kind: 'reserve',
    counter: 'corrections',
    correctionId: 'c1',
  });
  assert.deepEqual(
    chargeDecision(budget({ corrections: { consumed: 3 } }), { kind: 'correction', correctionId: 'c1', consumed: true }),
    { kind: 'preserve', correctionId: 'c1' },
    'its continuation keeps the identity/charge even with no budget left',
  );
  assert.deepEqual(chargeDecision(budget(), { kind: 'recovery', correctionId: 'c1' }), { kind: 'reserve', counter: 'recoveries', correctionId: 'c1' });
  assert.deepEqual(chargeDecision(budget({ corrections: { consumed: 3 } }), { kind: 'correction', correctionId: 'c2', consumed: false }), {
    kind: 'exhausted',
    counter: 'corrections',
    code: 'CORRECTION_LIMIT_REACHED',
  });
  assert.deepEqual(
    chargeDecision(budget({ recoveries: { consumed: 2, reserved: 'e1' } }), { kind: 'recovery', correctionId: null }),
    { kind: 'exhausted', counter: 'recoveries', code: 'RECOVERY_LIMIT_REACHED' },
    'an uncertain reservation still occupies the budget',
  );
  assert.deepEqual(
    chargeDecision(budget({ corrections: { limit: 0, granted: 1 } }), { kind: 'correction', correctionId: 'c3', consumed: false }).kind,
    'reserve',
  );
});

test('a reconciliation of a human change reserves one correction, without a correction of its own, and stops on the exhausted correction budget', () => {
  assert.deepEqual(chargeDecision(budget(), { kind: 'reconciliation' }), { kind: 'reserve', counter: 'corrections', correctionId: null });
  assert.deepEqual(chargeDecision(budget({ corrections: { consumed: 2, reserved: 'e1' } }), { kind: 'reconciliation' }), {
    kind: 'exhausted',
    counter: 'corrections',
    code: 'CORRECTION_LIMIT_REACHED',
  });
  assert.deepEqual(
    chargeDecision(budget({ corrections: { limit: 1, consumed: 1, granted: 1 } }), { kind: 'reconciliation' }),
    { kind: 'reserve', counter: 'corrections', correctionId: null },
    'a grant (the answer continue) lets it run',
  );
});

test('AC1/AC3: availability counts limit + grants - consumed - reservation and is never negative; the view never hides a reservation', () => {
  assert.equal(availableOf({ limit: 3, granted: 2, consumed: 4, reserved: 'e1' }), 0);
  assert.equal(availableOf({ limit: 3, granted: 2, consumed: 3, reserved: null }), 2);
  assert.equal(availableOf({ limit: 1, granted: 0, consumed: 5, reserved: null }), 0);
  assert.deepEqual(counterView({ limit: 3, granted: 1, consumed: 3, reserved: 'e9' }), {
    limit: 3,
    granted: 1,
    effectiveLimit: 4,
    consumed: 3,
    reserved: 1,
    reservedBy: 'e9',
    available: 0,
    exhausted: true,
  });
});

test('AC3: a grant applies only through an open current Work with a positive bounded amount; it never resets counters', () => {
  assert.deepEqual(grantDecision({ work: { result: 'open', current: true }, amount: 2 }), { kind: 'apply' });
  assert.deepEqual(grantDecision({ work: null, amount: 2 }), { kind: 'refuse', code: 'WORK_NOT_FOUND' });
  assert.deepEqual(grantDecision({ work: { result: 'delivered', current: true }, amount: 1 }), { kind: 'refuse', code: 'WORK_NOT_OPEN' });
  assert.deepEqual(grantDecision({ work: { result: 'open', current: false }, amount: 1 }), { kind: 'refuse', code: 'WORK_NOT_CURRENT' });
  for (const amount of [0, -1, 1.5, 101, Number.NaN])
    assert.deepEqual(grantDecision({ work: { result: 'open', current: true }, amount }), { kind: 'refuse', code: 'GRANT_AMOUNT_INVALID' }, String(amount));
});

test('the Tempo limite of an Execution is the value its repository declares, or the release default of 4 h when it declares none', () => {
  assert.equal(executionTimeoutSeconds(undefined), 14400, 'a repository that declares no timeoutSeconds');
  assert.equal(executionTimeoutSeconds(300), 300, 'a declared value still wins');
});

test('AC4/AC5/AC6: timeout is reached only on the local monotonic elapsed value; no timeout means no cut at 60 minutes or any other value', () => {
  assert.equal(timeoutReached(null, 61 * 60 * 1000), false, 'absent timeout: no implicit 60 min cut');
  assert.equal(timeoutReached(null, Number.MAX_SAFE_INTEGER), false);
  assert.equal(timeoutReached(120, 119999), false);
  assert.equal(timeoutReached(120, 120000), true);
});

test('AC6: proven, estimated and unknown durations stay distinct; an overrun that cannot be excluded blocks automatic resumption', () => {
  assert.equal(
    classifyOverrun({ timeoutSeconds: null, measuredMs: null, lowerBoundMs: 10 }),
    'not-applicable',
    'without timeout imprecision is only observability',
  );
  assert.equal(classifyOverrun({ timeoutSeconds: 60, measuredMs: 59000, lowerBoundMs: null }), 'within', 'cessation before the limit demonstrated');
  assert.equal(classifyOverrun({ timeoutSeconds: 60, measuredMs: 60000, lowerBoundMs: null }), 'proven');
  assert.equal(classifyOverrun({ timeoutSeconds: 60, measuredMs: null, lowerBoundMs: 61000 }), 'proven', 'a proven lower bound already overran');
  assert.equal(
    classifyOverrun({ timeoutSeconds: 60, measuredMs: null, lowerBoundMs: 1000 }),
    'not-excludable',
    'lost end after a crash: never zero, never within',
  );
  assert.equal(classifyOverrun({ timeoutSeconds: 60, measuredMs: null, lowerBoundMs: null }), 'not-excludable');
});

test('AC5/AC7: duration presentation: live monotonic, measured, lower bound with calendar estimate, unknown is never zero, silence is not a stall', () => {
  const timing = {
    timeoutSeconds: 120,
    clock: 'controller-monotonic' as const,
    origin: 'run-1',
    startedAt: at,
    lastActivity: { at: '2026-11-14T10:00:30.000Z', elapsedMs: 30000, event: 'review-handoff' },
    duration: null,
    timeout: null,
    overrun: null,
  };
  const live = durationView(timing, { elapsedMs: 45000 });
  assert.deepEqual([live.state, live.elapsedMs, live.clock, live.lastActivity?.event], ['running', 45000, 'controller-monotonic', 'review-handoff']);
  assert.match(live.note, /silence is not a stall/i);
  const measured = durationView({ ...timing, duration: { kind: 'measured', elapsedMs: 50000, endedAt: '2026-11-14T10:00:50.000Z' } }, null);
  assert.deepEqual([measured.state, measured.elapsedMs], ['measured', 50000]);
  const lower = durationView({ ...timing, duration: { kind: 'lower-bound', provenMs: 30000, calendarEstimateMs: 7200000, reconciledAt: at } }, null);
  assert.deepEqual([lower.state, lower.elapsedMs, lower.lowerBoundMs, lower.calendarEstimateMs], ['lower-bound', null, 30000, 7200000]);
  assert.match(lower.note, /calendar estimate is not proof/i);
  const unknown = durationView(timing, null);
  assert.deepEqual(
    [unknown.state, unknown.elapsedMs, unknown.lowerBoundMs],
    ['unknown', null, 30000],
    'not live in this process and not reconciled: unknown, never zero',
  );
  assert.equal(durationView(null, null).state, 'not-recorded');
  assert.equal(durationView({ ...timing, startedAt: null, lastActivity: null }, null).state, 'not-started');
});

test('a budget recorded before continuations existed gets the release continuation counter on first use, and only then', () => {
  const legacy = () => {
    const recorded = budget() as Partial<WorkBudget>;
    delete recorded.continuations;
    return recorded as WorkBudget;
  };
  const corrections = legacy();
  assert.equal(counterOf(corrections, 'corrections'), corrections.corrections);
  assert.equal(counterOf(corrections, 'recoveries'), corrections.recoveries);
  assert.equal(corrections.continuations, undefined);
  const continuations = legacy();
  const counter = counterOf(continuations, 'continuations');
  assert.deepEqual(counter, { limit: 5, granted: 0, consumed: 0, reserved: null });
  assert.equal(continuations.continuations, counter);
  assert.equal(counterOf(continuations, 'continuations'), counter, 'an existing counter is kept');
});

test('a counter with capacity left is not exhausted, and a continuation reserves the continuation counter', () => {
  assert.deepEqual(counterView({ limit: 3, granted: 0, consumed: 1, reserved: null }), {
    limit: 3,
    granted: 0,
    effectiveLimit: 3,
    consumed: 1,
    reserved: 0,
    reservedBy: null,
    available: 2,
    exhausted: false,
  });
  assert.deepEqual(chargeDecision(budget(), { kind: 'continuation', correctionId: 'c1' }), { kind: 'reserve', counter: 'continuations', correctionId: 'c1' });
  const spent = budget();
  spent.continuations = { ...spent.continuations!, consumed: 5 };
  assert.deepEqual(chargeDecision(spent, { kind: 'continuation', correctionId: null }), {
    kind: 'exhausted',
    counter: 'continuations',
    code: 'CONTINUATION_LIMIT_REACHED',
  });
  assert.deepEqual(grantDecision({ work: { result: 'open', current: true }, amount: 100 }), { kind: 'apply' });
});

test('each exhausted counter tells the operator exactly how to grant more', () => {
  assert.deepEqual(exhaustionImpediment('corrections', 'w-1', at), {
    code: 'CORRECTION_LIMIT_REACHED',
    scope: 'work',
    owner: 'developer',
    since: at,
    nextStep:
      'The correction budget of this Work is exhausted; nothing is retried automatically. ' +
      'Grant more explicitly with `factory grant w-1 --corrections <n>` (history is kept, counters are never reset).',
  });
  assert.deepEqual(exhaustionImpediment('recoveries', 'w-1', at), {
    code: 'RECOVERY_LIMIT_REACHED',
    scope: 'work',
    owner: 'developer',
    since: at,
    nextStep:
      'The operational recovery budget of this Work is exhausted; nothing is retried automatically. ' +
      'Grant more explicitly with `factory grant w-1 --recoveries <n>` (history is kept, counters are never reset).',
  });
  assert.deepEqual(exhaustionImpediment('continuations', 'w-1', at), {
    code: 'CONTINUATION_LIMIT_REACHED',
    scope: 'work',
    owner: 'developer',
    since: at,
    nextStep:
      'The Builder reached its per-Execution budget again after progress, and the continuations of this Work are exhausted; ' +
      'nothing continues automatically. Inspect the progress (`factory show w-1`), then grant more explicitly with ' +
      '`factory grant w-1 --continuations <n>` (history is kept, counters are never reset), or `factory cancel w-1`.',
  });
});

test('a zero timeout without any duration evidence still cannot exclude an overrun', () => {
  assert.equal(classifyOverrun({ timeoutSeconds: 0, measuredMs: null, lowerBoundMs: null }), 'not-excludable');
});

test('the timeout impediments name the timeout, the evidence and the next step', () => {
  assert.deepEqual(timeoutImpediment(120, at, 'measured'), {
    code: 'EXECUTION_TIMEOUT',
    scope: 'work',
    owner: 'developer',
    since: at,
    nextStep:
      'The Execution reached its configured timeout (120 s per Execution, measured on the controller monotonic clock); ' +
      'it is interrupted/blocked for intervention. Nothing is retried automatically and no new clock is started for it; ' +
      'a grant does not remove this impediment. The Factory asks on the Ticket whether to try again in a new Execution with a new clock ' +
      '(`continue`) or end the Work (`end`). Inspect with `factory show`.',
  });
  assert.match(timeoutImpediment(120, at, 'lower-bound').nextStep, /\(120 s per Execution, proven lower bound on the controller monotonic clock\)/);
  assert.deepEqual(overrunNotExcludedImpediment(60, at), {
    code: 'TIMEOUT_OVERRUN_NOT_EXCLUDED',
    scope: 'work',
    owner: 'none',
    since: at,
    nextStep:
      'The end of the previous Execution was lost (controller restart); with a configured timeout of 60 s an overrun cannot be ' +
      'excluded from the evidence. The Factory resumes the Work by itself in one operational recovery once nothing of the Execution can still act.',
  });
});

test('every duration state carries its evidence and its explanation', () => {
  const timing = {
    timeoutSeconds: 120,
    clock: 'controller-monotonic' as const,
    origin: 'run-1',
    startedAt: at,
    lastActivity: null,
    duration: null,
    timeout: null,
    overrun: null,
  };
  const base = { clock: 'controller-monotonic', startedAt: at, lastActivity: null, lowerBoundMs: null, calendarEstimateMs: null };
  const silence = 'Silence is not a stall: tools and commands may run silently; cancellation remains an explicit operator decision.';
  assert.deepEqual(durationView(null, null), {
    ...base,
    clock: null,
    startedAt: null,
    state: 'not-recorded',
    elapsedMs: null,
    note: 'No duration evidence was recorded for this Execution (earlier Factory version).',
  });
  assert.deepEqual(durationView({ ...timing, startedAt: null }, null), {
    ...base,
    startedAt: null,
    state: 'not-started',
    elapsedMs: null,
    note: 'No confirmed start: no active duration.',
  });
  assert.deepEqual(durationView({ ...timing, duration: { kind: 'measured', elapsedMs: 5, endedAt: at } }, null), {
    ...base,
    state: 'measured',
    elapsedMs: 5,
    note: 'Measured by the controller monotonic clock from the confirmed start to the observed end.',
  });
  assert.deepEqual(durationView(timing, { elapsedMs: 7 }), {
    ...base,
    state: 'running',
    elapsedMs: 7,
    note: `Live monotonic duration of the running Execution. ${silence}`,
  });
  assert.deepEqual(durationView(timing, null), {
    ...base,
    state: 'unknown',
    elapsedMs: null,
    note: `Not measured by this controller process: the duration is unknown (never zero) until reconciled. ${silence}`,
  });
});

test('the cost ceiling is fixed at admission from the repository configuration and defaults to ten dollars', () => {
  assert.deepEqual(initialBudget({}, 'acme/project', at).cost, { limitUsd: 10, grantedUsd: 0, grants: [] });
  assert.deepEqual(initialBudget({ costLimitUsd: 25 }, 'acme/project', at).cost, { limitUsd: 25, grantedUsd: 0, grants: [] });
  assert.equal(defaultLimits.costUsd, 10);
});

const measured = (total: number, measurement: 'complete' | 'partial' = 'complete') => ({ measurement, cost: { total } });

test('the spend sums what the activities measured, counts a partial measurement and never counts an unavailable one', () => {
  assert.deepEqual(costSpent([]), { usd: 0, measurement: 'unavailable', measured: 0, unmeasured: 0 }, 'a Work with no activity has spent nothing measurable');
  assert.deepEqual(costSpent([measured(0.5), measured(0.25)]), { usd: 0.75, measurement: 'complete', measured: 2, unmeasured: 0 });
  assert.deepEqual(
    costSpent([measured(0.5), measured(0.25, 'partial')]),
    { usd: 0.75, measurement: 'partial', measured: 2, unmeasured: 0 },
    'the known part of a partial measurement counts and makes the sum partial',
  );
  assert.deepEqual(
    costSpent([measured(0.5), { measurement: 'unavailable', cost: null }, { measurement: 'complete', cost: null }]),
    { usd: 0.5, measurement: 'partial', measured: 1, unmeasured: 2 },
    'an activity without a cost measurement counts nothing and does not hide the one that has a cost',
  );
  assert.deepEqual(costSpent([{ measurement: 'unavailable', cost: null }]), { usd: 0, measurement: 'unavailable', measured: 0, unmeasured: 1 });
  assert.deepEqual(
    costSpent([{ measurement: 'unavailable', cost: { total: 99 } }]),
    { usd: 0, measurement: 'unavailable', measured: 0, unmeasured: 1 },
    'an activity whose measurement is unavailable spends nothing, whatever it reports',
  );
  assert.equal(costSpent([measured(0.1), measured(0.2)]).usd, 0.3, 'the sum carries no floating noise');
});

test('with the spend equal to or above the ceiling the next Execution is not charged; a Budget without a ceiling never exhausts it', () => {
  const cost = (limitUsd: number, grantedUsd = 0): WorkBudget => ({ ...budget(), cost: { limitUsd, grantedUsd, grants: [] } });
  const spent = (usd: number) => costSpent([measured(usd)]);
  const correction = { kind: 'correction', correctionId: 'c1', consumed: false } as const;
  assert.deepEqual(chargeDecision(cost(10), correction, spent(9.99)), { kind: 'reserve', counter: 'corrections', correctionId: 'c1' });
  assert.deepEqual(
    chargeDecision(cost(10), correction, spent(10)),
    { kind: 'cost-exhausted', code: 'COST_LIMIT_REACHED' },
    'equal to the ceiling is exhausted',
  );
  assert.deepEqual(chargeDecision(cost(1), correction, spent(3.5)), { kind: 'cost-exhausted', code: 'COST_LIMIT_REACHED' });
  assert.deepEqual(
    chargeDecision(cost(10, 10), correction, spent(19.5)),
    { kind: 'reserve', counter: 'corrections', correctionId: 'c1' },
    'a granted ceiling raises it',
  );
  assert.deepEqual(chargeDecision(cost(10, 10), correction, spent(20)), { kind: 'cost-exhausted', code: 'COST_LIMIT_REACHED' });
  const recorded = budget();
  delete recorded.cost;
  assert.deepEqual(
    chargeDecision(recorded, correction, spent(1000)),
    { kind: 'reserve', counter: 'corrections', correctionId: 'c1' },
    'a Budget recorded before the ceiling has none',
  );
  assert.deepEqual(
    chargeDecision(cost(10), { kind: 'none' }, spent(12)),
    { kind: 'cost-exhausted', code: 'COST_LIMIT_REACHED' },
    'the ceiling comes first, whatever the motive',
  );
  assert.deepEqual(
    chargeDecision(cost(10), correction, costSpent([{ measurement: 'unavailable', cost: null }])),
    {
      kind: 'reserve',
      counter: 'corrections',
      correctionId: 'c1',
    },
    'an activity with no measurement spends nothing and never refuses the admission',
  );
});

test('the Impediment of the cost ceiling belongs to the developer and says the spend, the ceiling and its exit', () => {
  assert.equal(impedimentOwner('COST_LIMIT_REACHED'), 'developer');
  assert.deepEqual(costLimitImpediment('w1', at, costSpent([measured(12.345)]), 10), {
    code: 'COST_LIMIT_REACHED',
    scope: 'work',
    since: at,
    owner: 'developer',
    nextStep:
      'The estimated cost of this Work reached its ceiling (US$ 12.35 of US$ 10.00). Nothing runs until someone decides, and the Factory asks the developer ' +
      'on the Ticket whether to continue, with another whole ceiling, or to end the Work; the Operator may extend the ceiling with ' +
      '`factory grant w1 --cost <usd>`. Inspect with `factory show w1`.',
  });
  assert.match(
    costLimitImpediment('w1', at, costSpent([measured(12), { measurement: 'unavailable', cost: null }]), 10).nextStep,
    /\(US\$ 12\.00 of US\$ 10\.00, a lower bound: 1 activity has no cost measurement\)/,
  );
  assert.match(
    costLimitImpediment('w1', at, costSpent([measured(12), { measurement: 'unavailable', cost: null }, { measurement: 'unavailable', cost: null }]), 10)
      .nextStep,
    /a lower bound: 2 activities have no cost measurement/,
  );
});

test('the cost counter as the views present it: the ceiling in force, the spend measured against it and what it still covers', () => {
  const cost = { limitUsd: 10, grantedUsd: 5 };
  assert.deepEqual(costCeilingView(cost, costSpent([measured(0.5), measured(0.25)])), {
    limitUsd: 10,
    grantedUsd: 5,
    ceilingUsd: 15,
    spentUsd: 0.75,
    availableUsd: 14.25,
    measurement: 'complete',
    ceilingWithoutMeasurement: false,
  });
  assert.deepEqual(
    costCeilingView(cost, costSpent([measured(0.5), { measurement: 'unavailable', cost: null }])),
    {
      limitUsd: 10,
      grantedUsd: 5,
      ceilingUsd: 15,
      spentUsd: 0.5,
      availableUsd: 14.5,
      measurement: 'partial',
      ceilingWithoutMeasurement: true,
    },
    'an activity without a measurement is a lower bound AND the ceiling that does not protect the Work',
  );
  assert.deepEqual(
    costCeilingView({ limitUsd: 10, grantedUsd: 0 }, costSpent([])),
    { limitUsd: 10, grantedUsd: 0, ceilingUsd: 10, spentUsd: 0, availableUsd: 10, measurement: 'unavailable', ceilingWithoutMeasurement: false },
    'a Work with no activity yet has spent nothing measurable and has no gap to show',
  );
  assert.equal(
    costCeilingView({ limitUsd: 1, grantedUsd: 0 }, costSpent([measured(2.5)])).availableUsd,
    0,
    'a spend past the ceiling leaves nothing available, never a negative figure',
  );
  assert.equal(
    costCeilingView({ limitUsd: 1, grantedUsd: 0 }, costSpent([measured(0.1), measured(0.2)])).availableUsd,
    0.7,
    'the available figure carries no floating noise',
  );
});

test('the Budget counters as the views present them: the release continuations of an old record and every grant of the Budget', () => {
  const recorded = initialBudget({ correctionLimit: 2 }, 'acme/project', at);
  recorded.corrections.granted = 1;
  recorded.grants.push({
    at,
    request_id: 'r0',
    origin: 'local-cli',
    counter: 'corrections',
    amount: 1,
    before: { limit: 2, granted: 0, consumed: 0, reserved: null },
    after: { limit: 2, granted: 1, consumed: 0, reserved: null },
  });
  recorded.cost!.grants.push({ at, request_id: 'r1', origin: 'local-cli', amountUsd: 5, spentUsd: 1 });
  assert.deepEqual(budgetCounters(recorded), {
    corrections: { limit: 2, granted: 1, effectiveLimit: 3, consumed: 0, reserved: 0, reservedBy: null, available: 3, exhausted: false },
    recoveries: { limit: 3, granted: 0, effectiveLimit: 3, consumed: 0, reserved: 0, reservedBy: null, available: 3, exhausted: false },
    continuations: { limit: 5, granted: 0, effectiveLimit: 5, consumed: 0, reserved: 0, reservedBy: null, available: 5, exhausted: false },
    grants: 2,
  });
  const old = initialBudget({}, 'acme/project', at);
  delete old.continuations;
  delete old.cost;
  assert.equal(budgetCounters(old).continuations!.limit, defaultLimits.continuations, 'a record without the counter presents the release value');
  assert.equal(budgetCounters(null).corrections, null, 'a Work whose Budget was never recorded presents no counter at all');
  assert.deepEqual(budgetCounters(undefined), { corrections: null, recoveries: null, continuations: null, grants: 0 });
});

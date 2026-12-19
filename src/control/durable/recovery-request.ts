import { availableOf, counterOf, exhaustionCodes, exhaustionImpediment, initialBudget } from '../rules/budget.js';
import {
  bootCapacityWait,
  harnessRateCode,
  harnessQuotaWait,
  harnessRateWait,
  isHarnessWait,
  recoveryBackoff,
  recoveryRequest,
  unconfirmedStartSettlement,
} from '../rules/recovery.js';
import type { WorkRecord } from './work-record.js';
import type { HarnessWait } from '../types.js';

/**
 * Inside a commit (ticket 26, spec §4.4): an interrupted Execution whose failure is a transient operational one returns the Work to its SAME
 * queue position as ONE pending operational recovery, with the persisted wait derived from the recoveries already consumed. A repeated
 * request keeps the pending one (no earlier deadline, no second unit); an exhausted counter becomes the visible impediment at once.
 */
export function applyRecoveryRequest(
  work: WorkRecord,
  input: { executionId: string | null; code: string; at: string; serviceSeconds?: number | null; reason?: string },
) {
  // Assign then read back: the stored record, never the detached value `??=` returns.
  if (!work.budget) work.budget = initialBudget({}, work.repository.repository, input.at);
  const budget = work.budget;
  const pending = work.pendingRecovery;
  const decision = recoveryRequest({
    pending: pending ? { notBeforeMs: pending.notBefore ? Date.parse(pending.notBefore) : null, requestedAtMs: Date.parse(pending.requestedAt) } : null,
    consumed: budget.recoveries.consumed,
    requestedAtMs: Date.parse(input.at),
    serviceSeconds: input.serviceSeconds ?? null,
  });
  const reason = input.reason ?? `interrupted:${input.code}`;
  if (decision.kind === 'keep') {
    work.history.push({
      at: input.at,
      event: 'recovery-wait-kept',
      origin: 'controller-recovery',
      executionId: input.executionId,
      detail: `${reason.slice(0, 160)}; notBefore ${pending!.notBefore}`,
    });
  } else {
    work.pendingRecovery = {
      ...(pending ?? { reason, requestedAt: input.at, executionId: input.executionId }),
      notBefore: new Date(decision.notBeforeMs).toISOString(),
      waitSeconds: decision.waitSeconds,
      attempt: decision.attempt,
    };
    work.history.push(
      decision.kind === 'fill'
        ? {
            at: input.at,
            event: 'recovery-wait-kept',
            origin: 'controller-recovery',
            executionId: input.executionId,
            detail: `${reason.slice(0, 160)}; notBefore ${work.pendingRecovery.notBefore}`,
          }
        : {
            at: input.at,
            event: 'recovery-requested',
            origin: 'controller-budget',
            executionId: input.executionId,
            detail: `${reason.slice(0, 160)}; wait ${decision.waitSeconds}s`,
          },
    );
  }
  if (availableOf(budget.recoveries) === 0 && !work.impediments.some(item => item.code === exhaustionCodes.recoveries)) {
    work.impediments.push(exhaustionImpediment('recoveries', work.work_id, input.at));
    work.history.push({
      at: input.at,
      event: 'budget-exhausted',
      origin: 'controller-budget',
      executionId: null,
      detail: `recoveries:${budget.recoveries.consumed}/${budget.recoveries.limit + budget.recoveries.granted}`,
    });
  }
  work.queue = { ...work.queue, pending: true };
  return decision.kind === 'keep' ? ('already-open' as const) : ('requested' as const);
}

/**
 * Inside a commit (ticket 48): a Builder budget end WITH Host-observed progress returns the Work to its SAME queue position as ONE pending
 * continuation, charged to the Work's own `continuations` counter (not `recoveries`) and without a wait (nothing failed). Exhausted
 * continuations become the visible CONTINUATION_LIMIT_REACHED impediment at once, with `factory grant <work> --continuations <n>` as its exit.
 */
export function applyContinuationRequest(work: WorkRecord, input: { executionId: string; code: string; at: string; detail: string }) {
  if (!work.budget) work.budget = initialBudget({}, work.repository.repository, input.at);
  const counter = counterOf(work.budget, 'continuations');
  if (work.pendingRecovery) {
    work.history.push({
      at: input.at,
      event: 'recovery-wait-kept',
      origin: 'controller-recovery',
      executionId: input.executionId,
      detail: `budget-continuation:${input.code}; pending kept`,
    });
  } else {
    work.pendingRecovery = {
      reason: `budget-continuation:${input.code}`,
      requestedAt: input.at,
      executionId: input.executionId,
      notBefore: input.at,
      waitSeconds: 0,
      attempt: counter.consumed,
      kind: 'budget-continuation',
    };
    work.history.push({
      at: input.at,
      event: 'continuation-requested',
      origin: 'controller-budget',
      executionId: input.executionId,
      detail: `${input.detail}; continuations ${counter.consumed}/${counter.limit + counter.granted}`.slice(0, 512),
    });
  }
  if (availableOf(counter) === 0 && !work.impediments.some(item => item.code === exhaustionCodes.continuations)) {
    work.impediments.push(exhaustionImpediment('continuations', work.work_id, input.at));
    work.history.push({
      at: input.at,
      event: 'budget-exhausted',
      origin: 'controller-budget',
      executionId: null,
      detail: `continuations:${counter.consumed}/${counter.limit + counter.granted}`,
    });
  }
  work.queue = { ...work.queue, pending: true };
}

/**
 * Inside a commit: after a Contact loss in a row (1st, 2nd, 3rd), the Work returns through the queue like an operational recovery, with a
 * persisted wait of 5, 15 or 45 min and NO unit of `recoveries` charged. The history says the cause, until when and that nothing was charged.
 */
export function applyContactLossWait(
  work: WorkRecord,
  input: { executionId: string; cause: string; run: number; waitSeconds: number; at: string },
): 'requested' | 'already-open' {
  const pending = work.pendingRecovery;
  if (pending?.kind === 'contact-loss' && pending.executionId === input.executionId) return 'already-open';
  const notBefore = new Date(Date.parse(input.at) + input.waitSeconds * 1000).toISOString();
  work.pendingRecovery = {
    ...(pending ?? {}),
    reason: `contact-loss:${input.cause}`,
    requestedAt: pending?.requestedAt ?? input.at,
    executionId: input.executionId,
    notBefore,
    waitSeconds: input.waitSeconds,
    attempt: input.run,
    kind: 'contact-loss',
  };
  work.history.push({
    at: input.at,
    event: 'boot-deferred',
    origin: 'controller-recovery',
    executionId: input.executionId,
    detail:
      `${input.cause}; contact loss wait ${input.waitSeconds}s (${input.waitSeconds / 60} min, ${input.run} in a row); until ${notBefore}; nothing charged`.slice(
        0,
        512,
      ),
  });
  work.queue = { ...work.queue, pending: true };
  return 'requested';
}

/**
 * Inside a commit (ticket 50): a boot/preparation refused for lack of host memory/storage, with nothing started, keeps the Work's queue position
 * behind a persisted capacity wait that grows while the refusals repeat (reset by the next operational boot). No budget unit is touched.
 */
export function applyBootDeferral(work: WorkRecord, input: { executionId: string; code: string; detail?: string | null; at: string }) {
  const unconfirmed = unconfirmedStartSettlement({ code: input.code, previous: work.bootDeferral });
  // An Unconfirmed start counts only the Unconfirmed start waits in a row: another code's wait starts its 15/60 s wait over.
  // A Harness wait is not a capacity refusal: a run of capacity refusals after it starts at its second wait, whatever the Harness counted.
  const attempt =
    unconfirmed?.kind === 'wait'
      ? unconfirmed.unconfirmedStarts - 1
      : work.bootDeferral
        ? (isHarnessWait(work.bootDeferral.code) ? 0 : work.bootDeferral.attempt) + 1
        : 0;
  const waitSeconds = bootCapacityWait(attempt);
  const notBefore = new Date(Date.parse(input.at) + waitSeconds * 1000).toISOString();
  work.bootDeferral = {
    code: input.code,
    executionId: input.executionId,
    requestedAt: input.at,
    notBefore,
    waitSeconds,
    attempt,
    ...(unconfirmed?.kind === 'wait' ? { unconfirmedStarts: unconfirmed.unconfirmedStarts } : {}),
    ...(input.detail ? { detail: input.detail.slice(0, 512) } : {}),
  };
  work.history.push({
    at: input.at,
    event: 'boot-deferred',
    origin: 'controller-recovery',
    executionId: input.executionId,
    detail: `${input.code}${input.detail ? ` (${input.detail.slice(0, 256)})` : ''}; capacity wait ${waitSeconds}s (attempt ${attempt + 1}); nothing started, nothing charged`,
  });
  work.queue = { ...work.queue, pending: true };
}

/** The wait of a Harness limit at `atMs`: until the reset the Harness gave, else the fixed interval (quota) or the rate wait of its run. */
function harnessWaitOf(code: string, quota: HarnessWait | undefined, atMs: number) {
  const reset = quota?.resetsAt ? Date.parse(quota.resetsAt) : Number.NaN;
  const given = Number.isFinite(reset) && reset > atMs;
  if (code !== harnessRateCode || given) return { ...harnessQuotaWait(given ? reset : null, atMs), given };
  return { ...harnessRateWait(quota?.streak ?? 0, atMs), given };
}
/** What the event of a Harness wait says of it: whose limit, until when and why that long. */
function harnessWaitDetail(code: string, credential: string | null, notBefore: string, why: string) {
  const whose = credential ?? 'the Builder credential';
  const what = code === harnessRateCode ? `the provider's rate limit of ${whose}` : `the Harness quota of ${whose}`;
  return `${code}; ${what} waits until ${notBefore}${why}; nothing charged`;
}

/**
 * Inside a commit: the Harness ran out of the quota of the role's credential, or its provider limited the rate of that credential with the
 * quota left. The Work keeps its queue position behind the persisted wait, until the reset the Harness gave, else the fixed interval (quota)
 * or the rate wait that grows with the rate limits in a row of the credential (`HarnessWait.streak`); the wait is the credential's
 * (`harnessWaitHold`). No budget unit is touched and nothing blocks.
 */
export function applyHarnessWait(work: WorkRecord, input: { executionId: string; code: string; quota: HarnessWait | undefined; at: string }) {
  const credential = input.quota?.credential ?? null;
  const rate = input.code === harnessRateCode;
  const streak = rate ? (input.quota?.streak ?? 0) : 0;
  const { notBeforeMs, waitSeconds, given } = harnessWaitOf(input.code, input.quota, Date.parse(input.at));
  const notBefore = new Date(notBeforeMs).toISOString();
  work.bootDeferral = { code: input.code, executionId: input.executionId, requestedAt: input.at, notBefore, waitSeconds, attempt: streak, credential };
  const why = given ? '' : rate ? ` (${waitSeconds} s, rate limit ${streak + 1} in a row)` : ' (no reset given: fixed interval)';
  work.history.push({
    at: input.at,
    event: rate ? 'harness-rate-wait' : 'harness-quota-wait',
    origin: 'controller-recovery',
    executionId: input.executionId,
    detail: harnessWaitDetail(input.code, credential, notBefore, why),
  });
  work.queue = { ...work.queue, pending: true };
}

/** Whether the persisted capacity wait of a Work still runs at `nowMs` (calendar); a Harness wait is the credential's, never this. */
export const bootDeferralRunning = (work: Pick<WorkRecord, 'bootDeferral'>, nowMs: number) =>
  !isHarnessWait(work.bootDeferral?.code) && recoveryBackoff(work.bootDeferral?.notBefore ? Date.parse(work.bootDeferral.notBefore) : null, nowMs);

/** Whether the persisted recovery wait of a Work still runs at `nowMs` (calendar). */
export const backoffRunning = (work: Pick<WorkRecord, 'pendingRecovery'>, nowMs: number) =>
  recoveryBackoff(work.pendingRecovery?.notBefore ? Date.parse(work.pendingRecovery.notBefore) : null, nowMs);

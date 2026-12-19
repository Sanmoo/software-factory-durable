import { availableOf, counterOf, exhaustionCodes, exhaustionImpediment, initialBudget } from '../rules/budget.js';
import { providerMessageLimit, type UsageQueryResult } from '../../contracts/index.js';
import {
  bootCapacityWait,
  harnessCreditsCode,
  harnessRateCode,
  harnessQuotaWait,
  harnessRateWait,
  harnessRateWaitsSeconds,
  harnessRetryAfterMaxSeconds,
  harnessRetryAfterWait,
  isHarnessWait,
  recoveryBackoff,
  recoveryRequest,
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
 * Inside a commit (ticket 50): a boot/preparation refused for lack of host memory/storage, with nothing started, keeps the Work's queue position
 * behind a persisted capacity wait that grows while the refusals repeat (reset by the next operational boot). No budget unit is touched.
 */
export function applyBootDeferral(work: WorkRecord, input: { executionId: string; code: string; detail?: string | null; at: string }) {
  // A Harness wait is not a capacity refusal: a run of capacity refusals after it starts at its second wait, whatever the Harness counted.
  const attempt = work.bootDeferral ? (isHarnessWait(work.bootDeferral.code) ? 0 : work.bootDeferral.attempt) + 1 : 0;
  const waitSeconds = bootCapacityWait(attempt);
  const notBefore = new Date(Date.parse(input.at) + waitSeconds * 1000).toISOString();
  work.bootDeferral = {
    code: input.code,
    executionId: input.executionId,
    requestedAt: input.at,
    notBefore,
    waitSeconds,
    attempt,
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

/** Where the wait's deadline came from, as the wait's history event names it. */
type HarnessWaitSource = 'retry-after' | 'usage-reset' | 'rate-backoff' | 'fixed-interval';
/**
 * The wait of a Harness limit at `atMs` and where its deadline came from: the provider's `Retry-After` (bounded), else the reset the
 * usage endpoint gave, else the fixed interval (quota) or the rate wait of its run (fixed interval once its run outgrows the schedule).
 */
function harnessWaitOf(code: string, quota: HarnessWait | undefined, atMs: number) {
  if (quota?.retryAfterSeconds !== undefined) return { ...harnessRetryAfterWait(quota.retryAfterSeconds, atMs), source: 'retry-after' as const };
  const reset = resetAhead(quota, atMs);
  if (reset !== null) return { ...harnessQuotaWait(reset, atMs), source: 'usage-reset' as const };
  const streak = quota?.streak ?? 0;
  if (code !== harnessRateCode) return { ...harnessQuotaWait(null, atMs), source: 'fixed-interval' as const };
  const source = streak < harnessRateWaitsSeconds.length ? ('rate-backoff' as const) : ('fixed-interval' as const);
  return { ...harnessRateWait(streak, atMs), source };
}
/** The reset the Harness gave, when it is still ahead of `atMs`; else null. */
function resetAhead(quota: HarnessWait | undefined, atMs: number) {
  const reset = quota?.resetsAt ? Date.parse(quota.resetsAt) : Number.NaN;
  return Number.isFinite(reset) && reset > atMs ? reset : null;
}
/** The `Retry-After` the provider asked for, as the wait's event says it, cut when it passed the ceiling. */
const retryAfterWhy = (quota: HarnessWait | undefined, waitSeconds: number) =>
  (quota?.retryAfterSeconds ?? 0) > harnessRetryAfterMaxSeconds ? `Retry-After cut to ${waitSeconds} s` : `Retry-After: ${waitSeconds} s`;
/** The position of a rate limit in its credential's run, and the SDK error class that ended a Claude Code session. */
const rateLimitWhy = (quota: HarnessWait | undefined, waitSeconds: number, streak: number) =>
  `${waitSeconds} s, rate limit ${streak + 1} in a row${quota?.sdkError ? `; SDK error ${quota.sdkError}` : ''}`;
/** Why the wait lasts that long, as its event says it (nothing for a reset the usage endpoint gave). */
function harnessWaitWhy(source: HarnessWaitSource, quota: HarnessWait | undefined, waitSeconds: number, streak: number) {
  if (source === 'retry-after') return retryAfterWhy(quota, waitSeconds);
  if (source === 'rate-backoff' || (source === 'fixed-interval' && quota?.streak !== undefined)) return rateLimitWhy(quota, waitSeconds, streak);
  return source === 'fixed-interval' ? 'no reset given: fixed interval' : '';
}
/** The provider's 429 as the wait's event keeps it: its HTTP status and its message (already filtered, bounded to `providerMessageLimit`). */
function harnessAnswerDetail(quota: HarnessWait | undefined) {
  const refusal = quota?.providerRefusal;
  return refusal ? `; provider status ${refusal.status}, message ${JSON.stringify(refusal.message.slice(0, providerMessageLimit))}` : '';
}
/** The usage endpoint's answer as the wait's event keeps it. */
function harnessUsageDetail(usage: UsageQueryResult | undefined) {
  if (!usage) return '';
  if (usage.kind === 'exhausted') return `; usage query ${usage.resetsAt ? `medidor esgotado até ${usage.resetsAt}` : 'medidor esgotado sem reset'}`;
  if (usage.kind === 'not-exhausted') return '; usage query sem medidor esgotado';
  return `; usage query consulta falhou: ${usage.reason}`;
}
/** What the event of a Harness wait says of it: whose limit, until when, where its deadline came from, the 429's answer, the usage query. */
function harnessWaitDetail(code: string, quota: HarnessWait | undefined, notBefore: string, source: HarnessWaitSource, why: string) {
  const credential = quota?.credential ?? null;
  const whose = credential ?? 'the Builder credential';
  const what =
    code === harnessRateCode
      ? `the provider's rate limit of ${whose}`
      : code === harnessCreditsCode
        ? `the credit balance of ${whose}`
        : `the Harness quota of ${whose}`;
  const reason = why ? ` (${why})` : '';
  return (
    `${code}; ${what} waits until ${notBefore}; source ${source}${reason}` +
    `${harnessAnswerDetail(quota)}${harnessUsageDetail(quota?.usageQuery)}; nothing charged`
  );
}

/**
 * Inside a commit: the Harness ran out of the quota of the role's credential, or its provider limited the rate of that credential with the
 * quota left. The Work keeps its queue position behind the persisted wait: the wait the provider asked for (`Retry-After`), else until the
 * reset the Harness gave, else the fixed interval (quota) or the rate wait that grows with the rate limits in a row of the credential
 * (`HarnessWait.streak`); the wait is the credential's (`harnessWaitHold`). No budget unit is touched and nothing blocks.
 */
export function applyHarnessWait(work: WorkRecord, input: { executionId: string; code: string; quota: HarnessWait | undefined; at: string }) {
  const credential = input.quota?.credential ?? null;
  const rate = input.code === harnessRateCode;
  const streak = rate ? (input.quota?.streak ?? 0) : 0;
  const { notBeforeMs, waitSeconds, source } = harnessWaitOf(input.code, input.quota, Date.parse(input.at));
  const notBefore = new Date(notBeforeMs).toISOString();
  work.bootDeferral = { code: input.code, executionId: input.executionId, requestedAt: input.at, notBefore, waitSeconds, attempt: streak, credential };
  const why = harnessWaitWhy(source, input.quota, waitSeconds, streak);
  work.history.push({
    at: input.at,
    event: rate ? 'harness-rate-wait' : 'harness-quota-wait',
    origin: 'controller-recovery',
    executionId: input.executionId,
    detail: harnessWaitDetail(input.code, input.quota, notBefore, source, why),
  });
  work.queue = { ...work.queue, pending: true };
}

/** Whether the persisted capacity wait of a Work still runs at `nowMs` (calendar); a Harness wait is the credential's, never this. */
export const bootDeferralRunning = (work: Pick<WorkRecord, 'bootDeferral'>, nowMs: number) =>
  !isHarnessWait(work.bootDeferral?.code) && recoveryBackoff(work.bootDeferral?.notBefore ? Date.parse(work.bootDeferral.notBefore) : null, nowMs);

/** Whether the persisted recovery wait of a Work still runs at `nowMs` (calendar). */
export const backoffRunning = (work: Pick<WorkRecord, 'pendingRecovery'>, nowMs: number) =>
  recoveryBackoff(work.pendingRecovery?.notBefore ? Date.parse(work.pendingRecovery.notBefore) : null, nowMs);

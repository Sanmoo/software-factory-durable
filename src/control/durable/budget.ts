import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  BudgetCost,
  BudgetCostGrant,
  BudgetCounter,
  BudgetGrant,
  ClosedCorrection,
  ControlReceipt,
  ConfiguredRepository,
  GrantCounter,
  RepairReason,
} from '../types.js';
import { ticketKey } from '../rules/admission.js';
import {
  availableOf,
  costCeilingView,
  costLimitCode,
  counterOf,
  counterView,
  exhaustionCodes,
  exhaustionImpediment,
  grantDecision,
  initialBudget,
  initialCost,
  type BudgetCounterName,
  type CostSpent,
} from '../rules/budget.js';
import { allOf, guardedChange, openCurrentWork, ticketIndexIn, loadWork, type TicketIndex, type WorkRecord } from './work-record.js';
import { requestIn } from './documents.js';
import { activeExecution } from './execution.js';
import { applyRecoveryRequest } from './recovery-request.js';
import type { Session } from './store.js';
import { settleFeedback } from './feedback.js';
import { withdrawFactoryQuestion } from './questions.js';
import { undeliveredHuman } from '../rules/feedback.js';
import { freeCorrection } from '../rules/repair.js';

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
type Limits = Pick<ConfiguredRepository, 'correctionLimit' | 'recoveryLimit' | 'costLimitUsd'>;
type GrantInput = { request_id: string; operation: 'grant'; work_id: string; counter: GrantCounter; amount: number; origin: 'local-cli' };
/** The spend of a Work, measured by the caller from the activities it observed: what the cost grant is granted against. */
type Measure = (work: WorkRecord) => Promise<CostSpent>;
/** The budget AS STORED in the document: assign first, then read it back (`??=` returns the detached value, whose later mutations are lost). */
export function ensureBudget(work: WorkRecord, limits: Limits | undefined, at: string) {
  if (!work.budget) work.budget = initialBudget(limits ?? {}, work.repository.repository, at);
  return work.budget;
}
const copy = (counter: BudgetCounter): BudgetCounter => ({ ...counter });

/**
 * Explicit grant (spec §4.4/§11.3), "Aceitar resposta/comando" boundary: deduplication by request identity, the decision, the added capacity
 * with before/after history and the removal of ONLY the exhaustion impediment it resolves share one commit. Counters are never reset and
 * nothing is launched: a pending correction/recovery proceeds through the normal queue and revalidation.
 */
export async function grantBudget(
  session: Session,
  input: GrantInput,
  limits: (repository: string) => Limits | undefined,
  measure: Measure,
): Promise<Extract<ControlReceipt, { operation: 'grant' }> | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const request = await requestIn(tx, input.request_id);
    if (request.input) {
      if (JSON.stringify(request.input) !== JSON.stringify(input)) return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
      return JSON.parse(JSON.stringify(request.receipt)) as Extract<ControlReceipt, { operation: 'grant' }>;
    }
    const index = await ticketIndexIn(tx);
    const work = await loadWork(tx, input.work_id);
    const decision = grantDecision({
      work: work ? { result: work.result, current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id } : null,
      amount: input.amount,
    });
    const base = {
      kind: 'durable' as const,
      request_id: input.request_id,
      operation: 'grant' as const,
      work_id: input.work_id,
      counter: input.counter,
      amount: input.amount,
    };
    let receipt: Extract<ControlReceipt, { operation: 'grant' }>;
    if (decision.kind === 'refuse' || !work)
      receipt = { ...base, outcome: 'not-applied', reason: decision.kind === 'refuse' ? decision.code : 'WORK_NOT_FOUND', budget: null, cost: null };
    else {
      const now = new Date().toISOString();
      const granted = await grantIn(tx, work, input, limits(work.repository.repository), measure, now);
      receipt = { ...base, outcome: 'accepted', reason: null, ...granted };
    }
    request.input = input;
    request.receipt = receipt;
    return JSON.parse(JSON.stringify(receipt)) as typeof receipt;
  }, BACKGROUND_CONTEXT);
}

/**
 * The grant itself, in the request's commit: the counter (its before/after history) or the cost ceiling (measured against the Work's
 * spend right now), and the withdrawal of the budget Question the new capacity makes moot. Nothing is launched: a pending correction or
 * recovery proceeds through the normal queue and revalidation.
 */
async function grantIn(
  tx: Tx,
  work: WorkRecord,
  input: GrantInput,
  limits: Limits | undefined,
  measure: Measure,
  now: string,
): Promise<Pick<Extract<ControlReceipt, { operation: 'grant' }>, 'budget' | 'cost'>> {
  if (input.counter === 'cost') {
    const spent = await measure(work);
    const cost = applyCostGrant(work, limits, { request_id: input.request_id, origin: 'local-cli', amountUsd: input.amount, spentUsd: spent.usd }, now);
    // A granted ceiling always leaves the cost Impediment: the Question waiting for that decision is withdrawn with it.
    await withdrawFactoryQuestion(tx, work, { cost: true }, 'local-cli', now);
    return { budget: null, cost: costCeilingView(cost, spent) };
  }
  const counter = applyGrant(work, limits, { request_id: input.request_id, origin: 'local-cli', counter: input.counter, amount: input.amount }, now);
  // The block left through `factory grant`: the budget Question still waiting for it is withdrawn.
  if (availableOf(counter) > 0) await withdrawFactoryQuestion(tx, work, { budget: input.counter }, 'local-cli', now);
  return { budget: counterView(counter), cost: null };
}

/**
 * A grant in the caller's commit: the added capacity with before/after history and the removal of ONLY the exhaustion impediment it
 * resolves. Counters are never reset and nothing is launched. Returns the counter as stored.
 */
export function applyGrant(
  work: WorkRecord,
  limits: Limits | undefined,
  grant: Pick<BudgetGrant, 'request_id' | 'origin' | 'answer' | 'counter' | 'amount'>,
  at: string,
): BudgetCounter {
  const budget = ensureBudget(work, limits, at);
  const counter = counterOf(budget, grant.counter);
  const before = copy(counter);
  counter.granted += grant.amount;
  budget.grants.push({ at, ...grant, before, after: copy(counter) });
  if (availableOf(counter) > 0) work.impediments = work.impediments.filter(item => item.code !== exhaustionCodes[grant.counter]);
  recordGrant(work, { at, ...grant }, `${grant.counter}:+${grant.amount}:${grant.request_id}`);
  return counter;
}

/**
 * A granted ceiling in the caller's commit: one whole ceiling more, never a reset of what was spent, with its place in the ceiling's
 * history; the Work leaves the cost Impediment at once, because the next admission measures the spend again.
 */
export function applyCostGrant(
  work: WorkRecord,
  limits: Limits | undefined,
  grant: Pick<BudgetCostGrant, 'request_id' | 'origin' | 'answer' | 'amountUsd' | 'spentUsd'>,
  at: string,
): BudgetCost {
  const budget = ensureBudget(work, limits, at);
  // A Budget recorded before the ceiling existed gets one with the limit its admission would have fixed, never a silent release default.
  const cost = (budget.cost ??= initialCost(limits?.costLimitUsd));
  cost.grantedUsd += grant.amountUsd;
  cost.grants.push({ at, ...grant });
  work.impediments = work.impediments.filter(item => item.code !== costLimitCode);
  recordGrant(work, { at, ...grant }, `cost:+${grant.amountUsd}:${grant.request_id}`);
  return cost;
}

/**
 * Who the grant's history names: `local-cli` only for a bare `factory grant`, and the controller when the capacity came from an answer to
 * a Question of the Work (a `continue`), wherever that answer was written.
 */
const grantOrigin = (grant: { origin: BudgetGrant['origin']; answer?: unknown }) =>
  grant.origin === 'local-cli' && !grant.answer ? 'local-cli' : 'controller-budget';

/**
 * The audit entry both grant verbs leave in the Work's history, in the caller's commit: who granted, and the counter or the cost ceiling
 * with its amount and the request that asked for it.
 */
const recordGrant = (work: WorkRecord, grant: { at: string; origin: BudgetGrant['origin']; answer?: unknown }, detail: string) =>
  work.history.push({ at: grant.at, event: 'budget-granted', origin: grantOrigin(grant), executionId: null, detail });

type Opened = 'opened' | 'requested' | 'already-open' | 'refused';
/** Shared commit of the charge triggers: open, current Work without an active Execution; pending again in its SAME queue position. */
async function charge(
  session: Session,
  work_id: string,
  limits: (repository: string) => Limits | undefined,
  counter: BudgetCounterName,
  mutate: (work: WorkRecord, at: string, index: TicketIndex) => Opened,
): Promise<Opened> {
  const opened = await guardedChange(
    session,
    work_id,
    allOf(openCurrentWork, work => !activeExecution(work.execution ?? null)),
    async (work, tx) => {
      const now = new Date().toISOString();
      ensureBudget(work, limits(work.repository.repository), now);
      const outcome = mutate(work, now, await ticketIndexIn(tx));
      if (outcome === 'refused' || outcome === 'already-open') return outcome;
      markPending(work, counter, now);
      return outcome;
    },
  );
  return opened === 'stale' ? 'refused' : opened;
}
/** Pending again; exhaustion is visible at once (no activation is attempted to discover it); only an explicit grant resolves it. */
function markPending(work: WorkRecord, counter: BudgetCounterName, now: string) {
  const budget = work.budget!;
  const stored = counterOf(budget, counter);
  if (availableOf(stored) === 0 && !work.impediments.some(item => item.code === exhaustionCodes[counter])) {
    work.impediments.push(exhaustionImpediment(counter, work.work_id, now));
    work.history.push({
      at: now,
      event: 'budget-exhausted',
      origin: 'controller-budget',
      executionId: null,
      detail: `${counter}:${stored.consumed}/${stored.limit + stored.granted}`,
    });
  }
  work.queue = { ...work.queue, pending: true };
}

/** Closes the Work's correction into its bounded history (inside a commit); the Work leaves the repair category, keeping its admission position. */
export function closeCorrection(
  work: WorkRecord,
  at: string,
  outcome: ClosedCorrection['outcome'],
  facts: { head: string | null; basisExecutionId: string | null },
) {
  const correction = work.correction;
  if (!correction) return;
  work.corrections = [
    ...(work.corrections ?? []),
    {
      correctionId: correction.correctionId,
      sequence: correction.sequence ?? null,
      openedAt: correction.openedAt,
      closedAt: at,
      charged: correction.consumed,
      outcome,
      reasons: correction.reasons ?? [],
      head: facts.head,
      basisExecutionId: facts.basisExecutionId,
    },
  ].slice(-10);
  // Ticket 23: only the human requests DELIVERED to a started Execution of a charged correction are treated; every other one (never
  // delivered: superseded/internal/unpublishable closure, or a correction that never started) waits again — never silently lost.
  const undelivered = new Set(
    undeliveredHuman(correction, [...work.previousExecutions, ...(work.execution ? [work.execution] : [])]).map(item => item.subject ?? ''),
  );
  settleFeedback(work, correction.correctionId, correction.consumed, at, outcome, undelivered);
  work.correction = null;
  const { repairSequence: _sequence, ...queue } = work.queue;
  work.queue = { ...queue, category: 'normal' };
  work.history.push({
    at,
    event: 'correction-closed',
    origin: 'controller-repair',
    correctionId: correction.correctionId,
    detail: `${outcome}${facts.head ? `:${facts.head}` : ''}`,
  });
}

/**
 * Inside a commit (shared by the module seam and ticket 22's repair observation): opens a correction with a stable identity and a NEW repair
 * sequence; the Work enters the repair category (selected before normal Works, FIFO, no preemption). A correction not yet charged absorbs
 * the new reason (same identity/charge); an already charged one is closed (`superseded`) and a NEW correction opens.
 */
export function openCorrectionIn(
  work: WorkRecord,
  index: TicketIndex,
  at: string,
  reason: string,
  repair?: { reasons: RepairReason[]; headSha: string | null; basisExecutionId: string | null; trigger?: 'effective-impediment' | 'human-feedback' },
): Opened {
  if (work.correction && !work.correction.consumed) {
    // Same identity and charge, but the reason that motivated it is never silently lost.
    if (work.correction.reason !== reason)
      work.history.push({ at, event: 'correction-reason-added', origin: 'controller-budget', executionId: null, detail: reason.slice(0, 200) });
    return 'already-open';
  }
  if (work.correction) closeCorrection(work, at, 'superseded', { head: null, basisExecutionId: null });
  const sequence = (index.repairSequence ?? 0) + 1;
  index.repairSequence = sequence;
  work.correction = {
    correctionId: randomUUID(),
    reason,
    openedAt: at,
    consumed: false,
    sequence,
    ...(repair
      ? {
          trigger: repair.trigger ?? ('effective-impediment' as const),
          reasons: repair.reasons,
          headSha: repair.headSha,
          basisExecutionId: repair.basisExecutionId,
        }
      : { trigger: 'internal' as const }),
  };
  work.queue = { ...work.queue, category: 'repair', repairSequence: sequence };
  work.history.push({ at, event: 'correction-opened', origin: 'controller-budget', executionId: null, detail: work.correction.correctionId });
  return 'opened';
}
/** Opens (inside a commit) and marks pending with the visible exhaustion check; the caller already verified the Work is current and idle. */
export function openCorrectionPending(
  work: WorkRecord,
  index: TicketIndex,
  at: string,
  reason: string,
  limits: Limits | undefined,
  repair: Parameters<typeof openCorrectionIn>[4],
): Opened {
  ensureBudget(work, limits, at);
  const outcome = openCorrectionIn(work, index, at, reason, repair);
  if (outcome !== 'opened') return outcome;
  // A free correction is never charged: no exhaustion to show.
  if (freeCorrection(work.correction?.reasons)) work.queue = { ...work.queue, pending: true };
  else markPending(work, 'corrections', at);
  return outcome;
}

/**
 * Module-internal trigger of the repair flows (tickets 22/23; not a public Control operation): opens a correction with a stable identity.
 * A correction not yet charged absorbs the new reason (same identity/charge); an already charged one is closed and a NEW correction opens.
 */
export const openCorrection = (session: Session, work_id: string, reason: string, limits: (repository: string) => Limits | undefined) =>
  charge(session, work_id, limits, 'corrections', (work, at, index) => openCorrectionIn(work, index, at, reason));

/**
 * Module-internal trigger of the recovery flow (ticket 26): the next Execution of the Work is an operational recovery (one unit), after the
 * persisted wait (5/15/45 s by recoveries already consumed). A repeated request keeps the pending one: no earlier deadline, no second unit.
 */
export const requestOperationalRecovery = (session: Session, work_id: string, reason: string, limits: (repository: string) => Limits | undefined) =>
  charge(session, work_id, limits, 'recoveries', (work, at) => applyRecoveryRequest(work, { executionId: null, code: 'REQUESTED', at, reason }));

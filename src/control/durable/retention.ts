import { createHash, randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type {
  ControlInput,
  ControlReceipt,
  DetailInventory,
  DetailPorts,
  DetailRemoval,
  DetailRemovalView,
  ExplicitCleanupPlan,
  PlannedCleanupResource,
  PreservedSessionView,
  RetentionEvent,
  RetentionView,
} from '../types.js';
import { concluded, ownEnvironments } from '../rules/delivery.js';
import { extraBuilderSessions, unreturnedFailure } from '../rules/inspection.js';
import {
  classifyDetails,
  defaultRetentionDays,
  explicitPlanNextStep,
  planBasis,
  planExplicitCleanup,
  retentionDeadline,
  retentionNextStep,
  retentionProtections,
  retentionState,
  revalidateItem,
  type DetailDecision,
  type PlanFacts,
} from '../rules/retention.js';
import { guardedChange, loadWork, workExists, type WorkRecord } from './work-record.js';
import { requestIn } from './documents.js';
import { initialCleanup } from './delivery.js';
import type { Session } from './store.js';

// Ticket 30 durable commits (spec §12.3/§12.4): every detail removal records its intent BEFORE the effect and its result after it; each commit
// re-checks the Work. Records I/O (inventory, preservation, removal) happens OUTSIDE the commits.

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
type CleanupInput = Extract<ControlInput, { operation: 'cleanup-plan' | 'cleanup-confirm' }>;
type CleanupReceipt = Extract<ControlReceipt, { operation: 'cleanup-plan' | 'cleanup-confirm' }>;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const removalsKept = 500;
const plansKept = 10;
const history = (
  work: WorkRecord,
  event: RetentionEvent,
  detail: string,
  at = new Date().toISOString(),
  origin: 'controller-retention' | 'local-cli' = 'controller-retention',
) => work.history.push({ at, event, origin, detail: detail.slice(0, 512) });

/** The Work's retention view, created on first use (records written before ticket 30 have none). */
export function retentionOf(work: WorkRecord, days = work.retention?.days ?? defaultRetentionDays): RetentionView {
  work.retention ??= {
    class: work.result === 'delivered' ? 'delivered' : 'undelivered',
    days,
    dueAt: dueAtOf(work, days),
    protections: [],
    state: 'retained',
    inventory: null,
    sessions: [],
    removals: [],
    removed: { logs: 0, sessions: 0, bytes: 0 },
    plans: [],
    sweeps: 0,
    lastSweepAt: null,
    nextStep: '',
  };
  return work.retention;
}
/** Deadline of the Work's details (ISO), from its confirmed merge instant. */
export function dueAtMsOf(work: WorkRecord, days: number): number | null {
  const confirmedAt = work.delivery?.merge?.confirmedAt;
  return retentionDeadline(work, confirmedAt ? Date.parse(confirmedAt) : null, days);
}
const dueAtOf = (work: WorkRecord, days: number) => {
  const ms = dueAtMsOf(work, days);
  return ms === null ? null : new Date(ms).toISOString();
};
function refresh(work: WorkRecord, view: RetentionView, input: { now: number; protections: string[] }) {
  view.class = work.result === 'delivered' ? 'delivered' : 'undelivered';
  view.dueAt = dueAtOf(work, view.days);
  view.protections = [...input.protections];
  const remaining = view.inventory ? view.inventory.logs + view.inventory.sessions : 1;
  view.state = retentionState({
    class: view.class,
    dueAtMs: dueAtMsOf(work, view.days),
    now: input.now,
    protections: view.protections,
    remaining,
    explicit: view.removals.some(item => item.origin === 'explicit' && (item.outcome === 'removed' || item.outcome === 'absent')),
  });
  view.nextStep = retentionNextStep(view);
  const failed = view.sessions.filter(item => item.state === 'failed');
  if (failed.length)
    view.nextStep +=
      ` ${failed.length} session file(s) could not be copied safely (${failed
        .map(item => `${item.sourceRef}: ${item.code}`)
        .join('; ')
        .slice(0, 300)}): ` +
      'their environment is kept (nothing is followed or repaired); inspect or remove that file as the administrator, then the next sweep copies the rest and removes the environment.';
}
const onWork = <T>(session: Session, work_id: string, change: (work: WorkRecord, tx: Tx) => T | Promise<T>) =>
  guardedChange(session, work_id, workExists, change);

/** Preservation result of one recorded Builder session (a preserved copy is never replaced or downgraded). */
export async function recordSessionPreservation(session: Session, work_id: string, entry: PreservedSessionView) {
  return onWork(session, work_id, work => {
    const view = retentionOf(work);
    const existing = view.sessions.find(item => item.id === entry.id);
    if (existing?.state === 'preserved') {
      // A copy preserved before its usage record was gains it on a later preservation; nothing else of it changes.
      if (existing.usage || entry.state !== 'preserved' || !entry.usage) return 'kept' as const;
      existing.usage = { ...entry.usage };
      history(work, 'details-preserved', `${entry.id}:usage`, entry.at);
      return 'recorded' as const;
    }
    view.sessions = [...view.sessions.filter(item => item.id !== entry.id), copy(entry)];
    history(work, 'details-preserved', `${entry.id}:${entry.state}${entry.code ? `:${entry.code}` : ''}`, entry.at);
    return 'recorded' as const;
  });
}

/** The boot holding the session an Execution never returned: the one a recorded loss took, else, after a failure, its own. */
function unreturnedSessionBoot(work: WorkRecord, execution: WorkRecord['previousExecutions'][number]): string | null {
  const loss = (work.losses ?? []).findLast(item => item.executionId === execution.executionId);
  return loss?.boot ?? (unreturnedFailure(execution) ? execution.dispatch.boot : null);
}

/** A session to preserve; the recorded Builder session carries its format (read as such), a found one is opaque bytes. */
type SessionSource = Parameters<DetailPorts['preserveSession']>[0]['session'];
/** The Builder session an Execution left, if any; `failed` when the copy a lost Execution left in its boot could not be read. */
async function builderSessionOf(
  details: DetailPorts,
  work: WorkRecord,
  execution: WorkRecord['previousExecutions'][number],
): Promise<SessionSource | null | 'failed'> {
  const recorded: SessionSource | null = execution.end?.session ?? null;
  // An Execution lost or failed without returning its session: the one its invocation left in that boot is its Builder session copy.
  const boot = recorded ? null : unreturnedSessionBoot(work, execution);
  if (!boot || !details.lostSession) return recorded;
  try {
    return await details.lostSession({
      workId: work.work_id,
      boot,
      executionId: execution.executionId,
      invocationId: execution.invocationId,
    });
  } catch {
    return 'failed';
  }
}

/**
 * The name of the Records copy of a Builder session an Execution recorded beside its working one (`<execution>`): `<execution>--iv-<16 hex>`,
 * the tag of the invocation that left it, so one Execution keeps one copy per Builder invocation.
 */
export const builderSessionCopyName = (executionId: string, invocationId: string) =>
  `${executionId}--iv-${createHash('sha256').update(invocationId).digest('hex').slice(0, 16)}`;

/** A failed copy keeps its environment; one already preserved keeps it only when its usage record cannot follow it. */
function blocksRemoval(work: WorkRecord, id: string, result: Awaited<ReturnType<DetailPorts['preserveSession']>>) {
  if (result.status !== 'failed') return false;
  return !work.retention?.sessions.some(item => item.id === id && item.state === 'preserved') || result.code.startsWith('USAGE_RECORD_');
}

/**
 * Before an environment is removed (spec §12.1 "antes de remover ambiente preservar o que sustenta registros retidos"): every recorded Builder
 * session of the Work's Executions in that environment is copied to the Records area: the working session as `<execution>`, and each other
 * session the Execution recorded (#1169: the publication of the boot) as the copy of its invocation. `lost` (already gone) is recorded and
 * does not block; a failed copy blocks the removal of that environment.
 */
export async function preserveSessions(session: Session, details: DetailPorts, work: WorkRecord, environment: string): Promise<'preserved' | 'failed'> {
  const executions = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].filter(item => item.dispatch.environment === environment);
  const preserve = preserverOf(session, details, work);
  for (const execution of executions) {
    const builderRefs = await preserveBuilderSessions(details, work, execution, preserve);
    if (builderRefs === 'failed') return 'failed';
    if ((await preserveBootSessions(session, details, work, execution, builderRefs, preserve)) === 'failed') return 'failed';
  }
  return 'preserved';
}

type Execution = WorkRecord['previousExecutions'][number];
/** Copies one session into Records and records the result; `failed` when that result keeps the environment. */
type Preserve = (
  execution: { executionId: string },
  role: 'builder' | 'reviewer',
  name: string,
  source: SessionSource,
  invocationId?: string,
) => Promise<'preserved' | 'failed'>;

function preserverOf(session: Session, details: DetailPorts, work: WorkRecord): Preserve {
  type Result = Awaited<ReturnType<DetailPorts['preserveSession']>>;
  // Settled: preserved with its usage record, or lost. A copy preserved without one is copied again (`already`) while its environment exists,
  // so a usage record beside it goes too.
  const done = (id: string) => work.retention?.sessions.some(item => item.id === id && ((item.state === 'preserved' && item.usage) || item.state === 'lost'));
  return async (execution, role, name, source, invocationId) => {
    const id = `session:${name}`;
    if (done(id)) return 'preserved';
    const result: Result = await details
      .preserveSession({ workId: work.work_id, executionId: execution.executionId, ...(name !== execution.executionId ? { name } : {}), session: source })
      .catch((): Result => ({ status: 'failed', code: 'SESSION_PRESERVATION_FAILED' }));
    const base = {
      id,
      role,
      executionId: execution.executionId,
      sourceRef: source.ref,
      at: new Date().toISOString(),
      ...(invocationId ? { invocationId } : {}),
    };
    await recordSessionPreservation(
      session,
      work.work_id,
      result.status === 'preserved' || result.status === 'already'
        ? { ...base, sha256: result.sha256, bytes: result.bytes, state: 'preserved', code: null, ...(result.usage ? { usage: result.usage } : {}) }
        : { ...base, sha256: source.sha256, bytes: source.bytes, state: result.status, code: 'code' in result ? result.code : null },
    );
    return blocksRemoval(work, id, result) ? 'failed' : 'preserved';
  };
}

/**
 * The Builder sessions of one Execution: its working session as `<execution>`, then each other session it recorded as the copy of its
 * invocation. Gives back their refs, so the boot's other sessions are never copied again as someone else's.
 */
async function preserveBuilderSessions(details: DetailPorts, work: WorkRecord, execution: Execution, preserve: Preserve): Promise<Set<string> | 'failed'> {
  const recorded = await builderSessionOf(details, work, execution);
  if (recorded === 'failed') return 'failed';
  if (recorded && (await preserve(execution, 'builder', execution.executionId, recorded)) === 'failed') return 'failed';
  const refs = new Set(recorded ? [recorded.ref] : []);
  for (const extra of extraBuilderSessions(execution)) {
    const name = builderSessionCopyName(execution.executionId, extra.invocationId);
    if ((await preserve(execution, 'builder', name, extra.session, extra.invocationId)) === 'failed') return 'failed';
    refs.add(extra.session.ref);
  }
  return refs;
}

/** Supervisor decision (ticket 30): the other agent sessions of the same boot (reviewers) are retained details too, copied first as well. */
async function preserveBootSessions(
  session: Session,
  details: DetailPorts,
  work: WorkRecord,
  execution: Execution,
  builderRefs: Set<string>,
  preserve: Preserve,
): Promise<'preserved' | 'failed'> {
  if (!execution.dispatch.boot || !details.runtimeSessions) return 'preserved';
  let found: Awaited<ReturnType<NonNullable<DetailPorts['runtimeSessions']>>>;
  try {
    found = await details.runtimeSessions({ boot: execution.dispatch.boot });
  } catch {
    return 'failed';
  }
  for (const source of found.filter(item => !builderRefs.has(item.ref))) {
    const name = details.reviewerSessionName({ executionId: execution.executionId, ref: source.ref });
    if ('code' in source) {
      // Not safely readable (e.g. a symlink or foreign file): never followed or copied; the environment is kept and the record names it.
      await recordSessionPreservation(session, work.work_id, {
        id: `session:${name}`,
        role: 'reviewer',
        executionId: execution.executionId,
        sourceRef: source.ref,
        sha256: '',
        bytes: 0,
        at: new Date().toISOString(),
        state: 'failed',
        code: source.code,
      });
      return 'failed';
    }
    if ((await preserve(execution, 'reviewer', name, source)) === 'failed') return 'failed';
  }
  return 'preserved';
}

/**
 * One retention evaluation of a Work (a sweep): lost intents become indeterminate, an indeterminate removal absent from a COMPLETE inventory is
 * concluded `absent`, the inventory summary, protections, deadline and state are recorded. Returns the eligible details (delivered, past the
 * deadline fixed by the confirmed merge, unprotected, not in use).
 */
export async function recordRetentionSweep(
  session: Session,
  work_id: string,
  input: { days: number; now: number; facts: Pick<PlanFacts, 'running' | 'questions'>; inventory: DetailInventory | null },
): Promise<{ eligible: DetailDecision[]; view: RetentionView } | 'stale'> {
  return onWork(session, work_id, work => {
    const at = new Date(input.now).toISOString();
    const view = retentionOf(work, input.days);
    view.days = input.days;
    for (const item of view.removals)
      if (item.outcome === 'intended') Object.assign(item, { outcome: 'indeterminate', resultAt: at, code: 'RESULT_NOT_RECORDED' });
    for (const plan of view.plans)
      for (const item of plan.items) if (item.state === 'intended') Object.assign(item, { state: 'indeterminate', code: 'RESULT_NOT_RECORDED' });
    if (input.inventory?.completeness === 'complete') {
      const present = new Set(input.inventory.items.map(item => item.id));
      for (const item of view.removals)
        if (item.outcome === 'indeterminate' && !present.has(item.id)) {
          Object.assign(item, { outcome: 'absent', code: 'ABSENT_IN_COMPLETE_INVENTORY', resultAt: at });
          count(view, item);
        }
      // A detail proven absent no longer needs the never-retry mark (nothing remains to remove).
      if (view.unsettledIds) view.unsettledIds = view.unsettledIds.filter(id => present.has(id));
    }
    if (input.inventory)
      view.inventory = {
        completeness: input.inventory.completeness,
        observedAt: input.inventory.observedAt,
        evidence: input.inventory.evidence,
        unknown: input.inventory.unknown.length,
        logs: input.inventory.items.filter(item => item.kind === 'log').length,
        sessions: input.inventory.items.filter(item => item.kind === 'session').length,
        bytes: input.inventory.items.reduce((sum, item) => sum + item.bytes, 0),
        kept: Object.values(input.inventory.kept ?? {}).reduce((sum, value) => sum + value, 0),
      };
    const protections = retentionProtections(work, input.facts);
    const before = view.sweeps === 0 ? 'first' : JSON.stringify([view.state, view.class, view.protections]);
    view.sweeps++;
    view.lastSweepAt = at;
    refresh(work, view, { now: input.now, protections });
    const decisions =
      input.inventory && input.inventory.completeness === 'complete'
        ? classifyDetails(work, input.inventory, { protections, now: input.now, dueAtMs: dueAtMsOf(work, input.days) })
        : [];
    // An item whose removal result is unknown is never removed again implicitly; the operator decides through an explicit plan.
    // Review MED: the never-retry set survives the bounded `removals` window (`unsettledIds`).
    const unsettled = new Set([
      ...(view.unsettledIds ?? []),
      ...view.removals.filter(item => item.outcome === 'indeterminate' || item.outcome === 'failed' || item.outcome === 'refused').map(item => item.id),
    ]);
    view.unsettledIds = [...unsettled];
    const eligible = decisions.filter(item => item.decision === 'eligible' && !unsettled.has(item.item.id));
    // History only when the evaluation changed or something becomes removable (a daily sweep of an unchanged Work adds nothing).
    if (eligible.length || before !== JSON.stringify([view.state, view.class, view.protections])) {
      history(
        work,
        'retention-evaluated',
        `${view.state}:${view.class}:${eligible.length} eligible${protections.length ? `:protected:${protections.join(',')}` : ''}`,
        at,
      );
    }
    return { eligible, view: copy(view) };
  });
}
const count = (view: RetentionView, item: DetailRemovalView) => {
  if (item.outcome !== 'removed' && item.outcome !== 'absent') return;
  if (item.kind === 'log') view.removed.logs++;
  else view.removed.sessions++;
  if (item.outcome === 'removed') view.removed.bytes += item.bytes;
};

/**
 * Durable intent BEFORE removing the given details. Refused (nothing recorded) unless `recheck(work)` — the current rule evaluated on the record
 * inside this commit — still allows every one of them.
 */
export async function recordDetailIntent(
  session: Session,
  work_id: string,
  items: { id: string; kind: 'log' | 'session'; executionId: string | null; bytes: number }[],
  origin: { kind: 'retention' | 'explicit'; request_id: string | null; planId: string | null },
  recheck: (work: WorkRecord, tx: Tx) => string | null | Promise<string | null>,
): Promise<{ kind: 'recorded'; effects: Record<string, string> } | { kind: 'refused'; code: string } | 'stale'> {
  return onWork(session, work_id, async (work, tx) => {
    const code = await recheck(work, tx);
    if (code) return { kind: 'refused' as const, code };
    const view = retentionOf(work);
    const at = new Date().toISOString();
    const effects: Record<string, string> = {};
    for (const item of items) {
      if (view.removals.some(entry => entry.id === item.id && entry.outcome === 'intended'))
        return { kind: 'refused' as const, code: 'REMOVAL_ALREADY_INTENDED' };
      effects[item.id] = randomUUID();
      view.removals.push({
        effectId: effects[item.id]!,
        id: item.id,
        kind: item.kind,
        executionId: item.executionId,
        bytes: item.bytes,
        origin: origin.kind,
        request_id: origin.request_id,
        planId: origin.planId,
        intentAt: at,
        resultAt: null,
        outcome: 'intended',
        code: null,
      });
    }
    view.removals = view.removals.slice(-removalsKept);
    const plan = origin.planId ? view.plans.find(entry => entry.planId === origin.planId) : undefined;
    for (const item of plan?.items ?? []) if (effects[item.id]) item.state = 'intended';
    history(
      work,
      'detail-removal-intended',
      `${origin.kind}${origin.planId ? `:${origin.planId}` : ''}:${items.length}:${items
        .slice(0, 8)
        .map(item => item.id)
        .join(',')}`,
      at,
    );
    return { kind: 'recorded' as const, effects };
  });
}

/** Results of removals, per detail; only the attempt with this effect id is completed (a stale result changes nothing). */
export async function recordDetailResults(session: Session, work_id: string, results: { effectId: string; result: DetailRemoval }[], now: number) {
  return onWork(session, work_id, work => {
    const view = retentionOf(work);
    const at = new Date().toISOString();
    const recorded: string[] = [];
    for (const { effectId, result } of results) {
      const item = view.removals.find(entry => entry.effectId === effectId);
      if (!item || item.outcome !== 'intended') continue;
      Object.assign(item, { outcome: result.outcome, code: result.code, resultAt: at });
      count(view, item);
      const marks = new Set(view.unsettledIds ?? []);
      if (result.outcome === 'removed' || result.outcome === 'absent') marks.delete(item.id);
      else marks.add(item.id);
      view.unsettledIds = [...marks];
      const plan = item.planId ? view.plans.find(entry => entry.planId === item.planId) : undefined;
      const planned = plan?.items.find(entry => entry.id === item.id && entry.state === 'intended');
      if (planned) Object.assign(planned, { state: result.outcome, code: result.code });
      recorded.push(`${item.id}:${result.outcome}`);
    }
    for (const plan of view.plans)
      if (plan.state === 'confirmed' && plan.items.every(item => item.state !== 'planned' && item.state !== 'intended')) {
        plan.state = 'executed';
        plan.nextStep = explicitPlanNextStep(plan);
      }
    if (view.inventory) {
      for (const entry of results) {
        const item = view.removals.find(removal => removal.effectId === entry.effectId);
        if (item && (entry.result.outcome === 'removed' || entry.result.outcome === 'absent')) {
          if (item.kind === 'log') view.inventory.logs = Math.max(0, view.inventory.logs - 1);
          else view.inventory.sessions = Math.max(0, view.inventory.sessions - 1);
          view.inventory.bytes = Math.max(0, view.inventory.bytes - item.bytes);
        }
      }
    }
    refresh(work, view, { now, protections: view.protections });
    if (recorded.length) history(work, 'detail-removal-result', `${recorded.length}:${recorded.slice(0, 8).join(',')}`, at);
    return recorded.length ? ('recorded' as const) : ('stale' as const);
  });
}

/**
 * Review MED: a confirmed explicit RESOURCE cleanup is revalidated again when the resource cleanup is about to execute it; if the Work's details
 * are needed now (open Question, unsettled effect, activity…), the plan's resource part is dropped with that reason and the plan consumed: nothing
 * is removed by it and nothing is left for the automatic retries.
 */
export async function dropExplicitResources(session: Session, work_id: string, planId: string, code: string, now: number) {
  return onWork(session, work_id, work => {
    if (!work.cleanup?.explicit || work.cleanup.explicit.planId !== planId || work.cleanup.explicit.consumed) return 'stale' as const;
    work.cleanup.explicit.consumed = true;
    const view = retentionOf(work);
    const plan = view.plans.find(entry => entry.planId === planId);
    const at = new Date().toISOString();
    for (const item of plan?.items ?? []) if (item.state === 'handed-to-cleanup') Object.assign(item, { state: 'dropped', code });
    if (plan && plan.items.every(item => item.state !== 'planned' && item.state !== 'intended')) {
      plan.state = 'executed';
      plan.nextStep = explicitPlanNextStep(plan);
    }
    history(work, 'cleanup-item-dropped', `${planId}:resources:${code}`, at);
    refresh(work, view, { now, protections: view.protections });
    return 'recorded' as const;
  });
}

/** Plan items settled by the execution-time revalidation without any effect (dropped: needed/active now; absent: already gone). */
export async function settlePlanItems(
  session: Session,
  work_id: string,
  planId: string,
  updates: { id: string; state: 'dropped' | 'absent'; code: string }[],
  now: number,
) {
  return onWork(session, work_id, work => {
    const view = retentionOf(work);
    const plan = view.plans.find(entry => entry.planId === planId);
    if (!plan || plan.state !== 'confirmed') return 'stale' as const;
    const at = new Date().toISOString();
    for (const update of updates) {
      const item = plan.items.find(entry => entry.id === update.id && entry.state === 'planned');
      if (!item) continue;
      Object.assign(item, { state: update.state, code: update.code });
      history(work, 'cleanup-item-dropped', `${planId}:${update.id}:${update.state}:${update.code}`, at);
    }
    if (plan.items.every(item => item.state !== 'planned' && item.state !== 'intended')) {
      plan.state = 'executed';
      plan.nextStep = explicitPlanNextStep(plan);
    }
    refresh(work, view, { now, protections: view.protections });
    return 'recorded' as const;
  });
}

/** Deduplicated "Aceitar comando" (same identity + content → recorded receipt; other content → conflict), as ticket 25 does. */
async function command(
  session: Session,
  input: CleanupInput,
  decide: (tx: Tx) => Promise<CleanupReceipt>,
): Promise<CleanupReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const request = await requestIn(tx, input.request_id);
    if (request.input) {
      if (JSON.stringify(request.input) !== JSON.stringify(input)) return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
      return copy(request.receipt) as CleanupReceipt;
    }
    const receipt = await decide(tx);
    request.input = input;
    request.receipt = receipt;
    return copy(receipt);
  }, BACKGROUND_CONTEXT);
}
const receiptOf = (input: CleanupInput, outcome: CleanupReceipt['outcome'], reason: string | null, plan: ExplicitCleanupPlan | null): CleanupReceipt => ({
  kind: 'durable',
  request_id: input.request_id,
  operation: input.operation,
  work_id: input.work_id,
  outcome,
  reason,
  plan: plan ? copy(plan) : null,
});

/**
 * `cleanup-plan` (spec §12.4): the plan of losses of the selection, computed from the CURRENT facts (inventory read just before), is recorded and
 * waits for confirmation; an older unconfirmed plan of the Work is superseded. Nothing is removed and nothing else changes.
 */
export async function acceptCleanupPlan(session: Session, input: CleanupInput & { operation: 'cleanup-plan' }, facts: (work: WorkRecord) => PlanFacts) {
  return command(session, input, async tx => {
    const work = await loadWork(tx, input.work_id);
    if (!work) return receiptOf(input, 'not-applied', 'WORK_NOT_FOUND', null);
    const current = facts(work);
    const computed = planExplicitCleanup(work, input.select, current);
    const at = new Date().toISOString();
    const view = retentionOf(work);
    // Review LOW: a plan that can remove nothing never supersedes a valid pending plan.
    if (computed.items.length)
      for (const plan of view.plans)
        if (plan.state === 'planned') {
          plan.state = 'superseded';
          plan.nextStep = explicitPlanNextStep(plan);
        }
    const plan: ExplicitCleanupPlan = {
      planId: randomUUID(),
      request_id: input.request_id,
      work_id: work.work_id,
      createdAt: at,
      select: [...new Set(input.select)],
      state: 'planned',
      confirmedBy: null,
      confirmedAt: null,
      basis: planBasis(work, current),
      ...computed,
      nextStep: '',
    };
    plan.nextStep = explicitPlanNextStep(plan);
    view.plans = [...view.plans, plan].slice(-plansKept);
    history(work, 'cleanup-planned', `${input.request_id}:${plan.planId}:${plan.items.length} item(s):${plan.refusals.length} refused`, at, 'local-cli');
    return receiptOf(input, 'accepted', plan.items.length ? null : 'NOTHING_TO_REMOVE', plan);
  });
}

/**
 * `cleanup-confirm`: the plan is revalidated NOW (spec §12.4 "plano antigo não permite apagar recurso agora ativo/necessário"): an item the current
 * facts no longer allow is dropped with its reason, never removed. Detail items are then executed by the retention desk (revalidated again per item);
 * own resources are handed to the resource cleanup as ONE explicit sweep (environment of a cancelled Work; fresh attempt of a delivered Work's
 * refused/kept/failed resources).
 */
export async function acceptCleanupConfirm(session: Session, input: CleanupInput & { operation: 'cleanup-confirm' }, facts: (work: WorkRecord) => PlanFacts) {
  return command(session, input, async tx => {
    const work = await loadWork(tx, input.work_id);
    if (!work) return receiptOf(input, 'not-applied', 'WORK_NOT_FOUND', null);
    const view = retentionOf(work);
    const plan = view.plans.find(item => item.planId === input.plan_id);
    if (!plan) return receiptOf(input, 'not-applied', 'PLAN_NOT_FOUND', null);
    if (plan.state === 'superseded') return receiptOf(input, 'not-applied', 'PLAN_SUPERSEDED', plan);
    if (plan.state !== 'planned') return receiptOf(input, 'already-satisfied', 'PLAN_ALREADY_CONFIRMED', plan);
    const current = facts(work);
    const at = new Date().toISOString();
    const obsolete = planBasis(work, current) !== plan.basis;
    const dropped: string[] = [];
    for (const item of plan.items) {
      const code = revalidateItem(work, item, current);
      if (code) {
        Object.assign(item, { state: 'dropped' as const, code });
        dropped.push(`${item.id}:${code}`);
      }
    }
    // An own resource is still a planned resource of the Work (ownership), not concluded (a removed/absent one is not removed again).
    const resources = plan.items.filter(item => item.state === 'planned' && (item.kind === 'environment' || item.kind === 'remote-branch'));
    for (const item of resources) {
      const known = work.cleanup?.resources.find(entry => entry.id === item.id);
      const planned = current.plannedResources.some(entry => entry.id === item.id);
      if ((known && concluded(known.state)) || (!known && !planned)) {
        Object.assign(item, { state: 'dropped' as const, code: known ? 'ALREADY_CONCLUDED' : 'NOT_OWN_RESOURCE' });
        continue;
      }
      item.state = 'handed-to-cleanup';
    }
    const handed = plan.items.filter(item => item.state === 'handed-to-cleanup');
    if (handed.length) {
      work.cleanup ??= initialCleanup(at);
      // Delivered: refused/kept/failed/indeterminate get ONE fresh revalidated attempt under this plan (explicitPending); their recorded state is
      // never rewritten, so a plan dropped at execution leaves nothing to the automatic retries.
      work.cleanup.explicit = { request_id: input.request_id, planId: plan.planId, at, consumed: false, resources: handed.map(item => item.id) };
      history(work, 'cleanup-explicit-resources', `${plan.planId}:${handed.map(item => item.id).join(',')}`, at);
    }
    plan.state = plan.items.some(item => item.state === 'planned') ? 'confirmed' : 'executed';
    plan.confirmedBy = input.request_id;
    plan.confirmedAt = at;
    plan.nextStep = explicitPlanNextStep(plan);
    history(work, 'cleanup-confirmed', `${input.request_id}:${plan.planId}${obsolete ? ':obsolete-plan-revalidated' : ''}`, at, 'local-cli');
    for (const item of dropped) history(work, 'cleanup-item-dropped', `${plan.planId}:${item}`, at);
    const left = plan.items.filter(item => item.state === 'planned' || item.state === 'handed-to-cleanup').length;
    return receiptOf(
      input,
      left ? 'accepted' : 'not-applied',
      left ? (obsolete ? 'PLAN_OBSOLETE_REVALIDATED' : null) : 'NOTHING_LEFT_AFTER_REVALIDATION',
      plan,
    );
  });
}

/** Own resources the resource cleanup would plan now for this Work (environment kinds, and the remote branch of a delivered Work). */
export const plannedResourcesOf = (work: WorkRecord, planned: PlannedCleanupResource[]) =>
  planned
    .filter(item => item.environment === null || ownEnvironments(work).includes(item.environment))
    .map(item => ({ id: item.id, kind: item.kind, target: item.target }));

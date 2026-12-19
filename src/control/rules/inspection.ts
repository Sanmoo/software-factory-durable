// Ticket 29 (spec §2.3 `inspect`, §11.3 history/logs, §12.1-12.2): pure presentation rules of the correlated inspection and consumption.
// Nothing here is authority: the Work's dimensions stay the source; these rules only correlate, page and classify them, without I/O or clocks.
import { detachedHeadLabel, harnessOf, type BootUsageReport, type Harness, type StartProfile } from '../../contracts/index.js';
import { notPublishableImpediment } from './dependencies.js';
import { nothingToPublishImpediment } from './nothing-to-publish.js';
import { budgetExhaustedCode } from './budget-continuation.js';
import { awaitsAnswer } from './questions.js';
import { readyForHumanReview } from './readiness.js';
import { executionsOf } from './executions.js';
import type { BuilderActivationKind } from './builder-activation.js';
import type {
  BootConsumptionView,
  ChainExecutionView,
  ChainTreatmentView,
  ChainView,
  CostEstimate,
  DefinitionTransitionView,
  EvidenceState,
  ExecutionView,
  GateCorrectionView,
  HeldExecutionView,
  HistoryEntryView,
  InspectionFilter,
  InspectionRole,
  DependencyEvaluation,
  ListWorkSummary,
  ObservationView,
  PageView,
  QuestionView,
  TokenUsage,
  UsageActivityView,
  UsageAggregate,
  UsageMeasurement,
  UsageObservation,
  TreatmentDetail,
  VerificationTreatment,
  SessionRef,
  WorkView,
} from '../types.js';

type Work = Omit<WorkView, 'dispatch' | 'limits'>;
type Entry = Work['history'][number];

export const inspectionLimits = Object.freeze({ defaultPage: 50, maxPage: 200, logPageBytes: 16384 });

const reviewerDetail = /^r\d+:(standards|spec)(?::|$)/;
/** Role an entry belongs to: reviewer events by their `r<round>:<role>` detail, other Execution events to the Builder, the rest to the Work. */
export function entryRole(entry: Entry): InspectionRole | null {
  if (!('executionId' in entry) || !entry.executionId) return null;
  const detail = 'detail' in entry && typeof entry.detail === 'string' ? entry.detail : '';
  const reviewer = reviewerDetail.exec(detail);
  if (reviewer && /^(reviewer-|opinion-)/.test(entry.event)) return reviewer[1] as InspectionRole;
  return entry.origin === 'controller-dispatch' || entry.origin === 'controller-clock' || entry.origin === 'controller-recovery' ? 'builder' : null;
}

/** Identities an entry refers to (Execution, Question, correction, feedback, scope update), for navigation. */
export function entryLinks(entry: Entry): Record<string, string> {
  const links: Record<string, string> = {};
  for (const key of ['executionId', 'questionId', 'correctionId', 'feedbackId', 'scopeUpdateId', 'evaluationId'] as const) {
    const value = (entry as Record<string, unknown>)[key];
    if (typeof value === 'string' && value) links[key] = value;
  }
  return links;
}

/** Bounded page arguments: absent = defaults; invalid values never widen the page. */
export function pageArguments(filter: InspectionFilter): { cursor: number; limit: number } {
  const cursor = Number.isSafeInteger(filter.cursor) && filter.cursor! >= 0 ? filter.cursor! : 0;
  const limit = Number.isSafeInteger(filter.limit) && filter.limit! >= 1 ? Math.min(filter.limit!, inspectionLimits.maxPage) : inspectionLimits.defaultPage;
  return { cursor, limit };
}

export function page<T>(items: T[], total: number, filter: InspectionFilter): { items: T[]; page: PageView } {
  const { cursor, limit } = pageArguments(filter);
  const slice = items.slice(cursor, cursor + limit);
  const next = cursor + slice.length;
  return {
    items: slice,
    page: { cursor, limit, returned: slice.length, filtered: items.length, total, nextCursor: next < items.length ? next : null, fitted: false },
  };
}

/** History filtered by Execution/role, oldest first, each entry with its sequence (index in the Work's append-only history). */
export function historyEntries(work: Work, filter: InspectionFilter): HistoryEntryView[] {
  return work.history
    .map((entry, sequence) => ({
      sequence,
      role: entryRole(entry),
      executionId: 'executionId' in entry ? (entry.executionId ?? null) : null,
      links: entryLinks(entry),
      entry,
    }))
    .filter(item => (filter.execution === undefined || item.executionId === filter.execution) && (filter.role === undefined || item.role === filter.role));
}

/** Cut a page from its end until its serialization fits `maxBytes` (one protocol frame); at least one item, else nothing. */
/** A pager always makes progress: a single item larger than the budget is returned through `trim` (a marked, bounded form of it). */
export function fitPage<T, Trimmed = T>(
  items: T[],
  pageView: PageView,
  size: (items: T[]) => number,
  maxBytes: number,
  trim?: (item: T) => Trimmed,
): { items: (T | Trimmed)[]; page: PageView } {
  let fitting = items;
  while (fitting.length > 0 && size(fitting) > maxBytes) fitting = fitting.slice(0, Math.max(0, Math.floor(fitting.length * 0.7)));
  const trimmed = fitting.length === 0 && items.length > 0 && trim !== undefined;
  const kept: (T | Trimmed)[] = trimmed ? [trim(items[0]!)] : fitting;
  if (kept.length === items.length && !trimmed) return { items, page: pageView };
  const next = pageView.cursor + kept.length;
  return { items: kept, page: { ...pageView, returned: kept.length, nextCursor: next < pageView.filtered ? next : null, fitted: true } };
}

/**
 * The Work's Execution with a hold that still occupies its Slot, i.e. its cessation is not confirmed; null when none. An Execution whose end
 * was recorded before the hold keeps the state `ended`, so the hold record and the Slot decide, not the state.
 */
export function heldExecutionOf(work: Work): HeldExecutionView | null {
  for (const { executionId, state, slot, held } of executionsOf(work))
    if (held && slot.held && (state === 'held' || state === 'ended'))
      return { work_id: work.work_id, executionId, code: held.code, since: held.at, nextStep: held.nextStep };
  return null;
}

export const heldExecutions = (works: Work[]) => works.map(heldExecutionOf).filter(item => item !== null);

/**
 * The Executions still running under a Factory definition the installation replaced, each in the commit it fixed at its dispatch: the
 * transition, shown while it lasts. An Execution in the commit in force shows nothing, and neither does one recorded before an Execution
 * fixed its commit: that commit is never inferred.
 */
export function definitionTransitions(works: readonly Pick<Work, 'work_id' | 'execution'>[], commitInForce: string): DefinitionTransitionView[] {
  const items: DefinitionTransitionView[] = [];
  for (const { work_id, execution } of works) {
    const commit = execution?.definitionCommit;
    if (!execution || !commit || commit === commitInForce) continue;
    // Only an Execution in progress: the transition ends with it, never lingering on a record that already ended.
    if (execution.state === 'reserved' || execution.state === 'started') items.push({ work_id, executionId: execution.executionId, commit });
  }
  return items;
}

function purposeOf(execution: ExecutionView): ChainExecutionView['purpose'] {
  if (execution.request.publication) return 'publication';
  if (execution.request.reconciliation) return 'reconciliation';
  if (execution.request.repair) return 'repair';
  if (execution.interruption) return 'recovery';
  if (execution.request.resume) return 'resumption';
  return execution.mode === 'recovery' ? 'recovery' : 'implementation';
}

/** The Harness on the Execution's start receipt (one recorded before the Harness existed is the Pi's); null before it started. */
const startedHarness = (execution: ExecutionView) => (execution.start ? harnessOf(execution.start.harness) : null);
/** As an Execution's, for a Reviewer: the Harness on its start receipt (the Pi on an older one) and the profile it names. */
const reviewerStart = (reviewer: { receiptId: string | null; harness?: Harness; profile?: StartProfile }) => ({
  harness: reviewer.receiptId ? harnessOf(reviewer.harness) : null,
  profile: reviewer.profile ?? null,
});
/** The runtime, model and kind of credential on the start receipt; null before the start or on an older receipt. */
const startedProfile = (execution: ExecutionView) => execution.start?.profile ?? null;
/** As in a Triage attempt: the Profiles of the Execution (null: none, also in an older record) and its calls per MCP server. */
const mcpOf = (execution: ExecutionView): ChainExecutionView['mcp'] => ({
  active: execution.request.mcpProfiles ?? null,
  calls: execution.end?.mcpCalls ?? {},
});

/** The adapter an Execution names, null in the view for one recorded before storage format 5. */
const adapterView = (execution: ExecutionView) => execution.adapter ?? null;
/** The interruption cause its worker knew (the code is unchanged); null = unknown, never invented. */
const interruptionCauseOf = (execution: ExecutionView) => execution.end?.cause ?? null;
/** Whether a resumed Builder continued the earlier session or started a new one, and why; absent for an Execution that decided nothing. */
const sessionOf = (execution: ExecutionView): Pick<ChainExecutionView, 'session'> =>
  execution.request.session ? { session: { mode: execution.request.session.mode, reason: execution.request.session.reason } } : {};
// Every detail of the type, once: a detail added to the treatment item and missing here fails to compile.
const treatmentDetails = Object.keys({ basis: true, summary: true, justification: true, divergences: true } satisfies Record<
  TreatmentDetail,
  true
>) as TreatmentDetail[];
/** A treatment item of the verification, as listed; a detail a verification recorded before it existed is unknown, never empty. */
const treatmentShown = (item: VerificationTreatment): ChainTreatmentView => ({
  round: item.round,
  role: item.role,
  findingId: item.findingId,
  outcome: item.outcome,
  basis: item.basis ?? null,
  summary: item.summary ?? null,
  justification: item.justification ?? null,
  divergences: item.divergences ?? null,
  unknown: treatmentDetails.filter(detail => item[detail] === undefined),
});
const treatmentsOf = (execution: ExecutionView) => (execution.review?.verification?.treatments ?? []).map(treatmentShown);
/** The gates the Builder declared, as the verification recorded them (result and the reason it gave); [] when none was declared, null before
 * the verification. The Builder's own word, never a verification of the Host. */
function gatesOf(execution: ExecutionView): ChainExecutionView['gates'] {
  const verification = execution.review?.verification;
  if (!verification) return null;
  // A verification recorded before the declaration carried a reason has none: the null the view documents, never undefined.
  return verification.gates.map(gate => ({ id: gate.id, outcome: gate.outcome, reason: gate.reason ?? null }));
}
/** The Factory definition commit the Execution fixed; null on a record written before it (never inferred). */
const definitionCommitOf = (execution: ExecutionView) => execution.definitionCommit ?? null;
function chainExecution(execution: ExecutionView): ChainExecutionView {
  return {
    executionId: execution.executionId,
    mode: execution.mode,
    state: execution.state,
    phase: execution.dispatch.phase,
    purpose: purposeOf(execution),
    outcome: execution.end?.outcome ?? null,
    code: execution.end?.code ?? execution.held?.code ?? null,
    cause: interruptionCauseOf(execution),
    adapter: adapterView(execution),
    definitionCommit: definitionCommitOf(execution),
    environment: execution.dispatch.environment,
    boot: execution.dispatch.boot,
    startedAt: execution.start?.confirmedAt ?? null,
    harness: startedHarness(execution),
    profile: startedProfile(execution),
    endedAt: execution.end?.at ?? null,
    charge: execution.charge ? `${execution.charge.kind}:${execution.charge.state}` : null,
    duration: execution.timing?.duration?.kind ?? (execution.start ? 'unknown' : 'not-started'),
    verification: execution.review?.verification?.status ?? null,
    treatments: treatmentsOf(execution),
    gates: gatesOf(execution),
    recoveries: execution.recovery?.length ?? 0,
    mcp: mcpOf(execution),
    ...sessionOf(execution),
    blockedRequest: execution.blockedRequest
      ? {
          reference: execution.blockedRequest.reference,
          code: execution.blockedRequest.code,
          state: execution.blockedRequest.override ? 'overridden' : 'blocking',
          override: execution.blockedRequest.override
            ? {
                request_id: execution.blockedRequest.override.request_id,
                at: execution.blockedRequest.override.at,
                operator: execution.blockedRequest.override.operator,
              }
            : null,
        }
      : null,
    blockedStart: execution.blockedStart
      ? {
          code: execution.blockedStart.code,
          detail: execution.blockedStart.detail,
          state: execution.blockedStart.retry ? 'retried' : 'blocking',
          retry: execution.blockedStart.retry
            ? { request_id: execution.blockedStart.retry.request_id, at: execution.blockedStart.retry.at, remedy: execution.blockedStart.retry.remedy }
            : null,
        }
      : null,
    reviews: (execution.review?.rounds ?? []).map(round => ({
      round: round.round,
      attempt: round.attempt,
      kind: round.kind ?? 'review',
      branch: round.handoff?.summary ? (round.handoff.summary.branch ?? detachedHeadLabel) : null,
      conclusion: round.conclusion,
      reviewers: (['standards', 'spec'] as const)
        .filter(role => round.reviewers?.[role])
        .map(role => {
          const reviewer = round.reviewers[role];
          return {
            role,
            state: reviewer.state,
            attempt: reviewer.attempt ?? 1,
            conclusion: reviewer.opinion?.conclusion ?? reviewer.failure?.code ?? null,
            source: reviewer.source ?? (reviewer.opinion ? 'notification' : null),
            opinion: reviewer.opinion ? `${reviewer.opinion.reference.workId}/${reviewer.opinion.reference.id}` : null,
            ...reviewerStart(reviewer),
          };
        }),
    })),
  };
}

/** Phase of a cancellation stopping on a held Execution: a cancellation never retries a blocked start, and only the restart reconciliation
 * confirms the cessation, so its Slot stays occupied until then; null when no cancellation waits on the Hold. */
function cancellingHeldPhase(work: Work, held: HeldExecutionView): ChainView['phase'] | null {
  if (work.cancellation?.state !== 'stopping') return null;
  return {
    code: 'cancelling-held',
    waitingFor: 'held:' + held.code,
    nextStep:
      `The cancellation waits for the confirmed cessation of Execution ${held.executionId}, which is held with ${held.code} ` +
      `since ${held.since}; its Slot stays occupied until a controller restart confirms that cessation.`,
  };
}

/** Phase of the Execution running while it occupies its Slot: reviewing while a round reviews, executing otherwise; null when none runs. */
function runningPhase(work: Work): ChainView['phase'] | null {
  const execution = work.execution;
  if (!execution || (execution.state !== 'started' && execution.state !== 'reserved') || !execution.slot.held) return null;
  const reviewing = execution.review?.rounds.some(round => round.state === 'reviewing');
  return { code: reviewing ? 'reviewing' : 'executing', waitingFor: null, nextStep: null };
}

/** The phase decided by the Execution occupying the Slot: a cancellation waiting on a held one, a held one, or one executing or reviewing. */
function occupiedPhase(work: Work): ChainView['phase'] | null {
  const held = heldExecutionOf(work);
  if (!held) return runningPhase(work);
  const cancelling = cancellingHeldPhase(work, held);
  if (cancelling) return cancelling;
  // A Hold that still occupies its Slot shows the Work as held above every wait or stop it would otherwise show.
  return { code: 'held', waitingFor: 'held:' + held.code, nextStep: held.nextStep };
}

/** Phase/wait of a Work already Delivered: its cleanup while it is not complete. */
function deliveredPhase(work: Work): ChainView['phase'] {
  const cleanup = work.cleanup;
  if (!cleanup || cleanup.state === 'complete') return { code: 'delivered', waitingFor: null, nextStep: null };
  return {
    code: 'delivered-cleanup-' + cleanup.state,
    waitingFor: cleanup.state === 'waiting' ? 'cleanup-eligibility' : 'cleanup',
    nextStep: cleanup.nextStep,
  };
}

/** The wait of an open Work for the merge commit of a Delivered Base it publishes over, with the next step; null when it does not wait. */
function baseMergeWait(work: Work): ChainView['phase'] | null {
  const unread = work.result === 'open' ? (work.baseMergeCommitUnread ?? null) : null;
  return unread ? { code: unread.code, waitingFor: 'base-merge-commit:' + unread.base, nextStep: unread.nextStep } : null;
}

/**
 * The own pull request observed MERGED while its delivery is not decided (no read proved yet that its merge commit reaches the trunk): the
 * Work waits for that decision, and a pull request that is already merged is no human review.
 */
const ownMergePending = (work: Pick<Work, 'delivery'>) =>
  work.delivery?.state === 'watching' && work.delivery.observations?.at(-1)?.outcome === 'merge-unconfirmed';

/** The phase of an open Work whose own pull request is published: a delivery decision still pending, or the human review; null otherwise. */
function publishedPhase(work: Pick<Work, 'delivery' | 'readiness'>): ChainView['phase'] | null {
  if (ownMergePending(work)) return { code: 'awaiting-readiness', waitingFor: 'delivery', nextStep: work.delivery!.nextStep };
  if (work.delivery?.state !== 'watching' || !work.readiness) return null;
  // The CLI, the Painel and the E2E terms read Pronto para revisão humana from this phase only.
  return readyForHumanReview(work.readiness)
    ? { code: 'awaiting-human', waitingFor: 'human-review-and-merge', nextStep: work.readiness.nextStep }
    : { code: 'awaiting-readiness', waitingFor: 'readiness', nextStep: work.readiness.nextStep };
}

/**
 * The phase of an open Work with no pending decision of its own: a Delivered Base unread, its queue, the human review or publication, or
 * idle.
 */
function waitingPhase(work: Work): ChainView['phase'] {
  // A Delivered Base whose merge commit was not read yet: the Work waits for the read that brings it, publishing nothing over that branch.
  const waiting = baseMergeWait(work);
  if (waiting) return waiting;
  if (work.queue.pending) return { code: work.queue.category === 'repair' ? 'queued-repair' : 'queued', waitingFor: 'slot-or-dependencies', nextStep: null };
  const published = publishedPhase(work);
  if (published) return published;
  if (work.publication) return { code: 'publication-' + work.publication.state, waitingFor: null, nextStep: work.publication.nextStep };
  return { code: 'idle', waitingFor: null, nextStep: null };
}

/** Phase/wait of the Work from its dimensions, in priority order (presentation only). */
export function phaseOf(work: Work, questions: QuestionView[]): ChainView['phase'] {
  // A Work already re-queued has taken a refused publication's next step: it shows as queued, not blocked.
  const first = work.impediments.find(item => !(work.queue.pending && (item.code === notPublishableImpediment || item.code === nothingToPublishImpediment)));
  const open = questions.find(question => awaitsAnswer(question, work));
  if (work.result === 'delivered') return deliveredPhase(work);
  const occupied = occupiedPhase(work);
  if (occupied) return occupied;
  if (open)
    return {
      code: 'awaiting-answer',
      waitingFor: 'question:' + open.questionId,
      nextStep: `Answer with \`factory answer ${open.questionId} <text>\` or on the Ticket.`,
    };
  if (first) return { code: 'blocked', waitingFor: 'impediment:' + first.code, nextStep: first.nextStep };
  return waitingPhase(work);
}

/** The correlated chain of one Work (spec §12.1): identities, Executions/reviews, stages and references, plus observation freshness. */
export function chainOf(
  work: Work,
  questions: QuestionView[],
  input: {
    timeoutSeconds: number | null;
    lastPolledAt: string | null;
    /** Completeness of the repository's latest polling read (null: not observed this run). */ lastPolledCompleteness?: string | null;
    /** Seconds since an instant (injected calendar), null when unknown. */ ageSeconds(at: string | null): number | null;
  },
): ChainView {
  const ageOf = (at: string | null) => input.ageSeconds(at);
  const executions = executionsOf(work);
  const references: ChainView['references'] = [];
  const models: ChainView['models'] = [];
  const seenModel = new Set<string>();
  // The Profile's name is shown when the record has one: a record written before the Profiles had names says nothing of it.
  const model = (role: InspectionRole, provider: string, name: string, source: 'builder-session' | 'opinion', modelProfile?: string) => {
    const key = `${role}:${provider}:${name}:${modelProfile ?? ''}`;
    if (!seenModel.has(key)) {
      seenModel.add(key);
      models.push({ role, provider, model: name, ...(modelProfile === undefined ? {} : { modelProfile }), source });
    }
  };
  for (const question of questions)
    references.push({
      kind: 'question-content',
      executionId: question.executionId,
      reference: `${question.content.reference.workId}/${question.content.reference.id}`,
    });
  for (const execution of executions) {
    if (execution.start) references.push({ kind: 'start-receipt', executionId: execution.executionId, reference: execution.start.receiptId });
    const session = execution.end?.session;
    if (session) {
      references.push({ kind: 'builder-session', executionId: execution.executionId, reference: session.ref });
      model('builder', session.profile.providerId, session.profile.modelId, 'builder-session', session.profile.modelProfile);
    }
    for (const round of execution.review?.rounds ?? [])
      for (const role of ['standards', 'spec'] as const) {
        const opinion = round.reviewers?.[role]?.opinion;
        if (!opinion) continue;
        references.push({ kind: 'opinion', executionId: execution.executionId, reference: `${opinion.reference.workId}/${opinion.reference.id}` });
        if (opinion.session.file) references.push({ kind: 'reviewer-session', executionId: execution.executionId, reference: opinion.session.file });
        model(role, opinion.model.providerId, opinion.model.modelId, 'opinion', opinion.model.modelProfile);
      }
  }
  for (const evidence of work.cleanup?.evidence ?? [])
    if (evidence.reference) {
      references.push({ kind: 'preserved-evidence', executionId: null, reference: `${evidence.reference.workId}/${evidence.reference.id}` });
    }
  const last = work.history.at(-1);
  const pull = work.publication?.pullRequest ?? null;
  const observations: ObservationView[] = [
    // `complete` only with the read's own completeness proof; an observation without it is `unproven`.
    {
      source: 'polling',
      observedAt: input.lastPolledAt,
      ageSeconds: ageOf(input.lastPolledAt),
      completeness: !input.lastPolledAt ? 'not-observed-this-run' : (input.lastPolledCompleteness ?? 'unproven'),
    },
    {
      source: 'dependencies',
      observedAt: work.dependencies.latest?.observedAt ?? null,
      ageSeconds: ageOf(work.dependencies.latest?.observedAt ?? null),
      completeness: work.dependencies.latest?.completeness ?? 'not-evaluated',
    },
  ];
  if (work.publication) {
    const discovery = work.publication.discoveries.at(-1);
    observations.push({
      source: 'publication',
      observedAt: discovery?.observedAt ?? null,
      ageSeconds: ageOf(discovery?.observedAt ?? null),
      completeness: discoveryCompleteness(discovery),
    });
  }
  if (work.checks)
    observations.push({
      source: 'checks',
      observedAt: work.checks.latest.observedAt,
      ageSeconds: ageOf(work.checks.latest.observedAt),
      completeness: Object.values(work.checks.latest.completeness).every(value => value === 'complete' || value === 'not-applicable')
        ? 'complete'
        : 'incomplete',
    });
  if (work.readiness)
    observations.push({
      source: 'readiness',
      observedAt: work.readiness.latest.at,
      ageSeconds: ageOf(work.readiness.latest.at),
      completeness: work.readiness.latest.decision === 'unknown' ? 'incomplete' : `derived-${work.readiness.latest.source}`,
    });
  if (work.delivery) {
    const read = work.delivery.observations.at(-1);
    observations.push({
      source: 'delivery',
      observedAt: read?.observedAt ?? null,
      ageSeconds: ageOf(read?.observedAt ?? null),
      completeness: deliveryCompleteness(read),
    });
  }
  if (work.feedback)
    observations.push({
      source: 'feedback',
      observedAt: work.feedback.observedAt,
      ageSeconds: ageOf(work.feedback.observedAt),
      completeness: work.feedback.observedAt ? 'unproven' : 'not-observed',
    });
  const feedback = work.feedback?.requests ?? [];
  return {
    ticket:
      work.ticket.tracker === 'github'
        ? { repository: work.ticket.repository, number: work.ticket.number, url: work.ticket.url }
        : { key: work.ticket.key, url: work.ticket.url },
    work: { work_id: work.work_id, cycle: work.cycle, predecessor: work.predecessor, result: work.result, admittedAt: work.admittedAt, branch: work.branch },
    phase: phaseOf(work, questions),
    lastActivity: last ? { at: last.at, event: last.event } : null,
    executions: executions.map(chainExecution),
    questions: questions.map(question => ({
      questionId: question.questionId,
      executionId: question.executionId,
      state: question.state,
      publication: question.publication.state,
      url: question.publication.comment?.url ?? null,
    })),
    corrections: {
      current: work.correction
        ? { correctionId: work.correction.correctionId, trigger: work.correction.trigger ?? null, consumed: work.correction.consumed }
        : null,
      closed: work.corrections?.length ?? 0,
      feedback: { pending: feedback.filter(item => item.state === 'pending').length, total: feedback.length },
    },
    publication: work.publication
      ? {
          state: work.publication.state,
          pullRequest: pull ? { number: pull.number, url: pull.url, draft: pull.draft, state: pull.merged ? 'merged' : pull.state } : null,
          verifiedHead: work.publication.verified?.head ?? null,
          nextStep: work.publication.nextStep,
        }
      : null,
    checks: work.checks ? { outcome: work.checks.latest.outcome, headSha: work.checks.latest.pullRequest.headSha, at: work.checks.latest.at } : null,
    readiness: work.readiness ? { internal: work.readiness.internal, flag: work.readiness.flag.observed, nextStep: work.readiness.nextStep } : null,
    delivery: work.delivery
      ? { state: work.delivery.state, mergedAt: work.delivery.merge?.mergedAt ?? null, mergeCommitSha: work.delivery.merge?.mergeCommitSha ?? null }
      : null,
    cleanup: work.cleanup
      ? { state: work.cleanup.state, resources: work.cleanup.resources.map(item => ({ kind: item.kind, state: item.state })), nextStep: work.cleanup.nextStep }
      : null,
    references,
    models,
    configuration: { builder: executions.at(-1)?.request.policies ?? null, timeoutSeconds: input.timeoutSeconds },
    observations,
  };
}

/** Completeness of the latest publication discovery: an incomplete read or an unknown own branch is `incomplete`. */
function discoveryCompleteness(discovery: NonNullable<Work['publication']>['discoveries'][number] | undefined): string {
  if (!discovery) return 'not-observed';
  return discovery.outcome === 'incomplete' || discovery.branch.state === 'unknown' ? 'incomplete' : 'complete';
}

/** Completeness of the latest delivery read: an unavailable read or an unconfirmed merge is `incomplete`. */
function deliveryCompleteness(read: NonNullable<Work['delivery']>['observations'][number] | undefined): string {
  if (!read) return 'not-observed';
  return read.outcome === 'unavailable' || read.outcome === 'merge-unconfirmed' ? 'incomplete' : 'complete';
}

// ---- Consumption ----

const zero = (): TokenUsage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });
const add = (a: TokenUsage, b: TokenUsage): TokenUsage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
  total: a.total + b.total,
});

/** One role activity whose usage is to be measured: its session as recorded, and the evidence state of that session if already known. */
export type UsageSubject = {
  executionId: string;
  role: InspectionRole;
  /** The kind of Builder activation whose session this is: `working` for the session the end records; absent for a Reviewer. */
  activation?: BuilderActivationKind;
  round: number | null;
  attempt: number | null;
  invocationId: string | null;
  outcome: string | null;
  session: { sessionId: string | null; mode: string | null } | null;
  /** Why no session can be read (never recorded, removed by an own cleanup...), or null when it should be read. */
  missing: { state: EvidenceState; code: string } | null;
  /** Acceptance finding A7: the Builder of an Execution whose boot was LOST. It returned no session, so none was recorded; the session it
   * left in the lost `boot` is looked up by its invocation and, when found, measured as partial (it ended by loss, with no recorded hash). */
  lost?: { boot: string };
  /** A Builder that failed after its session existed: measured from it, and marked by how it ended. */
  endedBy?: 'interruption' | 'budget';
  /** A Builder (or a Reviewer, without an opinion) that failed without returning its session: it is looked up by its invocation in its own boot and read unverified. */
  unreturned?: true;
};
/** The code of a measured session that ended by the loss of its boot (finding A7): counted, never complete. */
export const sessionEndedByLossCode = 'SESSION_ENDED_BY_LOSS';
const endedByCodes = { interruption: 'SESSION_ENDED_BY_INTERRUPTION', budget: 'SESSION_ENDED_BY_BUDGET' } as const;

/**
 * Usage of one activity from its session observation. `counted` holds `sessionId:entryId` of entries already attributed to an earlier
 * activity of the Work: a continued session carries them and they are never summed again (spec §12.1). Mutates `counted`.
 */
export function usageActivity(
  subject: UsageSubject,
  observation: UsageObservation | null,
  counted: Set<string>,
  removedByCleanup: boolean | 'expired' | 'removed' = false,
): UsageActivityView {
  subject = withCleanupRemoval(subject, observation, removedByCleanup);
  const base = activityBase(subject);
  if (subject.missing || !observation || observation.state !== 'read') {
    const code = subject.missing?.code ?? (observation && observation.state !== 'read' ? observation.code : 'USAGE_OBSERVATION_NOT_COMPOSED');
    const state: EvidenceState = subject.missing?.state ?? (observation?.state === 'lost' ? 'absent' : 'unknown');
    return {
      ...base,
      session: { sessionId: subject.session?.sessionId ?? null, mode: subject.session?.mode ?? null, state },
      models: [],
      measurement: 'unavailable',
      code,
      carriedEntries: 0,
      entries: 0,
      failedOrAborted: 0,
      tokens: null,
      cost: null,
    };
  }
  let tokens = zero();
  let cost = 0;
  let costKnown = true;
  let carried = 0;
  let entries = 0;
  let failed = 0;
  const models = new Map<string, { provider: string | null; model: string | null }>();
  for (const entry of observation.entries) {
    const key = `${observation.sessionId}:${entry.id}`;
    if (counted.has(key)) {
      carried++;
      continue;
    }
    counted.add(key);
    entries++;
    tokens = add(tokens, entry.tokens);
    if (entry.cost === null) costKnown = false;
    else cost += entry.cost;
    if (entry.outcome === 'error' || entry.outcome === 'aborted') failed++;
    models.set(`${entry.provider}:${entry.model}`, { provider: entry.provider, model: entry.model });
  }
  // Entries the SDK wrote but we cannot read, or a session whose integrity cannot be verified (no recorded hash): partial, never complete.
  // A session that ended by the loss of its boot (finding A7) is what was written until then: counted, and partial too.
  const partial = observation.malformed > 0 || observation.integrity === 'unverified' || Boolean(subject.lost);
  return {
    ...base,
    session: { sessionId: observation.sessionId, mode: subject.session?.mode ?? null, state: subject.lost ? 'partial' : 'complete' },
    models: [...models.values()],
    measurement: partial ? 'partial' : 'complete',
    code: measuredCode(subject, observation.malformed, partial),
    carriedEntries: carried,
    entries,
    failedOrAborted: failed,
    tokens,
    cost:
      costKnown && entries > 0
        ? { total: round(cost), unit: 'sdk-catalog-estimate', currency: null }
        : entries === 0
          ? { total: 0, unit: 'sdk-catalog-estimate', currency: null }
          : null,
  };
}

/** What names an activity in the views: its Execution, role and kind of Builder activation, round, attempt, invocation and outcome. */
const activityBase = (subject: UsageSubject) => ({
  executionId: subject.executionId,
  role: subject.role,
  ...(subject.activation ? { activation: subject.activation } : {}),
  round: subject.round,
  attempt: subject.attempt,
  invocationId: subject.invocationId,
  outcome: subject.outcome,
});

/** Why a measured session is not plainly complete, or how it ended; null when nothing is to say. */
function measuredCode(subject: UsageSubject, malformed: number, partial: boolean): string | null {
  if (malformed > 0) return 'USAGE_ENTRIES_UNREADABLE';
  if (subject.lost) return sessionEndedByLossCode;
  if (subject.endedBy) return endedByCodes[subject.endedBy];
  return partial ? 'SESSION_INTEGRITY_UNVERIFIED' : null;
}

/** A session file the Work's own cleanup removed is `removed`; one whose Records copy a retention sweep removed is `expired` (ticket 30). Never absent or zero. */
function withCleanupRemoval(subject: UsageSubject, observation: UsageObservation | null, removedByCleanup: boolean | 'expired' | 'removed'): UsageSubject {
  if (subject.missing || observation?.state !== 'lost' || !removedByCleanup) return subject;
  return {
    ...subject,
    missing:
      removedByCleanup === 'expired'
        ? { state: 'expired', code: 'SESSION_EXPIRED_BY_RETENTION' }
        : { state: 'removed', code: removedByCleanup === 'removed' ? 'SESSION_REMOVED_BY_EXPLICIT_CLEANUP' : 'SESSION_REMOVED_BY_CLEANUP' },
  };
}

const round = (value: number) => Math.round(value * 1e9) / 1e9;

/** Aggregate of activities: totals sum ONLY measured parts; `complete` only when every activity is complete (zero only when observed). */
export function aggregateUsage(activities: UsageActivityView[]): UsageAggregate {
  const measured = activities.filter(item => item.measurement !== 'unavailable');
  const unavailable = activities.length - measured.length;
  const measurement: UsageMeasurement =
    activities.length === 0
      ? 'unavailable'
      : measured.length === 0
        ? 'unavailable'
        : measured.every(item => item.measurement === 'complete') && unavailable === 0
          ? 'complete'
          : 'partial';
  const tokens = measured.length ? measured.reduce((sum, item) => add(sum, item.tokens!), zero()) : null;
  const costs = measured.map(item => item.cost);
  const cost: CostEstimate | null =
    measured.length && costs.every(item => item !== null)
      ? { total: round(costs.reduce((sum, item) => sum + item!.total, 0)), unit: 'sdk-catalog-estimate', currency: null }
      : null;
  return { measurement, activities: activities.length, measured: measured.length, unavailable, tokens, cost };
}

/** Aggregate of aggregates (Work → installation), with the same completeness rule. */
export function combineAggregates(parts: UsageAggregate[]): UsageAggregate {
  const activities = parts.reduce((sum, item) => sum + item.activities, 0);
  const measured = parts.reduce((sum, item) => sum + item.measured, 0);
  const unavailable = parts.reduce((sum, item) => sum + item.unavailable, 0);
  const withTokens = parts.filter(item => item.tokens);
  const measurement: UsageMeasurement =
    measured === 0
      ? 'unavailable'
      : unavailable === 0 && parts.every(item => item.measurement === 'complete' || item.activities === 0)
        ? 'complete'
        : 'partial';
  const costParts = parts.filter(item => item.measured > 0);
  return {
    measurement,
    activities,
    measured,
    unavailable,
    tokens: withTokens.length ? withTokens.reduce((sum, item) => add(sum, item.tokens!), zero()) : null,
    cost:
      costParts.length && costParts.every(item => item.cost)
        ? { total: round(costParts.reduce((sum, item) => sum + item.cost!.total, 0)), unit: 'sdk-catalog-estimate', currency: null }
        : null,
  };
}

/**
 * The role activities of a Work, oldest first, in the order their activations ran: the working session of each Builder Execution, each
 * reviewer attempt (failures included when they ran), the session that published in the boot, then each fresh session a refusal of a gate
 * was returned to. A correction that continued a session is measured by that session and is no activity of its own.
 * An activity known to have run no model is not one: it adds no cost and never makes the cost a lower bound, and the history still shows it.
 */
export function usageSubjects(work: Work): UsageSubject[] {
  const subjects: UsageSubject[] = [];
  for (const execution of executionsOf(work)) {
    if (!builderRanNothing(execution)) subjects.push(builderSubject(work, execution));
    subjects.push(...reviewerSubjects(execution));
    if (execution.inBootPublication) subjects.push(publicationSubject(work, execution, execution.inBootPublication));
    subjects.push(...freshCorrections(execution).map(item => correctionSubject(work, execution, item)));
  }
  return subjects;
}

type InBootPublication = NonNullable<ExecutionView['inBootPublication']>;
type FreshCorrection = {
  activation: 'preservationCorrection' | 'descriptionCorrection';
  at: string;
  correction: GateCorrectionView & { fresh: NonNullable<GateCorrectionView['fresh']> };
};

/** The corrections of the gates of an Execution that ran in a fresh session, in the order of the refusals they answered. */
function freshCorrections(execution: ExecutionView): FreshCorrection[] {
  const of = (activation: FreshCorrection['activation'], attempts: readonly { at: string; correction?: GateCorrectionView }[] | undefined) =>
    (attempts ?? []).flatMap(({ at, correction }) => (correction?.fresh ? [{ activation, at, correction: { ...correction, fresh: correction.fresh } }] : []));
  return [
    ...of('preservationCorrection', execution.preservationGate?.attempts),
    ...of('descriptionCorrection', execution.inBootPublication?.descriptionGate?.attempts),
    ...of('descriptionCorrection', execution.publicationDescriptionGate?.attempts),
  ].sort((a, b) => a.at.localeCompare(b.at));
}

/**
 * The fresh session a refusal of a gate was returned to, as the correction recorded it: read by its reference and hash. A correction that
 * returned none is looked up by its invocation once the Execution ended: in the boot a recorded loss took, else in the boot of the Execution.
 */
function correctionSubject(work: Work, execution: ExecutionView, { activation, correction }: FreshCorrection): UsageSubject {
  const base = {
    executionId: execution.executionId,
    role: 'builder' as const,
    activation,
    round: null,
    attempt: null,
    invocationId: correction.invocationId,
    outcome: correction.status ?? 'started',
  };
  if (correction.fresh.session) return { ...base, session: { sessionId: correction.fresh.session.sessionId, mode: 'new' }, missing: null };
  return { ...base, ...searchedSession(work, execution) };
}

/** A session an activation ran without returning it: looked up by its invocation in a lost boot or in the boot of the ended Execution. */
function searchedSession(work: Work, execution: ExecutionView): Pick<UsageSubject, 'session' | 'missing' | 'lost' | 'unreturned'> {
  const loss = lossOf(work, execution, true);
  if (loss) return { session: { sessionId: null, mode: 'new' }, missing: null, lost: { boot: loss.boot } };
  if (execution.end && execution.dispatch.boot) return { session: { sessionId: null, mode: 'new' }, missing: null, unreturned: true };
  return { session: null, missing: { state: 'unknown', code: 'SESSION_NOT_RECORDED' } };
}

/**
 * Every Builder session an Execution recorded beside the working session its end records, by the invocation that left it: the session the
 * publication of the boot left and each fresh session a refusal of a gate was returned to. Each one is an activity of the Work and is
 * preserved in Records before its environment goes.
 */
export function extraBuilderSessions(execution: ExecutionView): { invocationId: string; session: SessionRef }[] {
  const publication = execution.inBootPublication;
  return [
    ...(publication?.session ? [{ invocationId: publication.invocationId, session: publication.session }] : []),
    ...freshCorrections(execution).flatMap(({ correction }) =>
      correction.fresh.session ? [{ invocationId: correction.invocationId, session: correction.fresh.session }] : [],
    ),
  ];
}

/**
 * The session that published in the boot, as its Description gate left it: read by its recorded reference and hash. A publication recorded
 * without it is looked up by its invocation once the Execution ended: in the boot a recorded loss took, else in the boot of the Execution.
 */
function publicationSubject(work: Work, execution: ExecutionView, publication: InBootPublication): UsageSubject {
  const base = {
    executionId: execution.executionId,
    role: 'builder' as const,
    activation: 'bootPublication' as const,
    round: null,
    attempt: null,
    invocationId: publication.invocationId,
    outcome: publication.outcome?.status ?? 'started',
  };
  if (publication.outcome?.status === 'not-started') return { ...base, session: null, missing: { state: 'absent', code: 'NOT_STARTED' } };
  if (publication.session) return { ...base, session: { sessionId: publication.session.sessionId, mode: 'new' }, missing: null };
  return { ...base, ...searchedSession(work, execution) };
}

/** Each reviewer attempt of an Execution that ran: one carried from an earlier round is not a new activity. */
function reviewerSubjects(execution: ExecutionView): UsageSubject[] {
  const subjects: UsageSubject[] = [];
  for (const reviewRound of execution.review?.rounds ?? [])
    for (const role of ['standards', 'spec'] as const) {
      const reviewer = reviewRound.reviewers?.[role];
      if (reviewer && reviewerRan(reviewer)) subjects.push(reviewerSubject(execution, reviewRound.round, role, reviewer));
    }
  return subjects;
}

/**
 * A Builder without a confirmed start that is `released` (the proof of non-start that releases its Budget reservation unconsumed: an
 * activation refused at revalidation, a Recovery that confirmed no worker began) or that never had a boot ran no model. An uncertain start
 * after a boot may have run and stays without measurement.
 */
const builderRanNothing = (execution: ExecutionView) => execution.start === null && (execution.state === 'released' || !execution.dispatch.boot);

/**
 * A Reviewer attempt of the Work's own: not one that was not required, nor an opinion carried from an earlier round, nor one without a
 * start receipt whose cessation proves it never started (it ran no model). One requested and not yet confirmed may have run.
 */
const reviewerRan = (reviewer: ReviewerView) =>
  reviewer.state !== 'not-required' && reviewer.source !== 'carried' && !(reviewer.receiptId === null && reviewer.cessation === 'never-started');

function reviewerSubject(execution: ExecutionView, round: number, role: 'standards' | 'spec', reviewer: ReviewerView): UsageSubject {
  const base = {
    executionId: execution.executionId,
    role,
    round,
    attempt: reviewer.attempt ?? 1,
    invocationId: reviewer.invocationId,
    outcome: reviewerOutcome(reviewer),
  };
  if (reviewerUnreturned(execution, reviewer))
    return { ...base, session: { sessionId: null, mode: 'new' }, missing: null, unreturned: true, endedBy: 'interruption' };
  const { opinion } = reviewer;
  return {
    ...base,
    session: opinion ? { sessionId: null, mode: opinion.session.mode ?? 'new' } : null,
    missing: reviewerMissing(reviewer, opinion?.session.file ?? null),
  };
}

const reviewerOutcome = (reviewer: ReviewerView) => reviewer.opinion?.conclusion ?? reviewer.failure?.code ?? reviewer.state;

/** A Reviewer that started and failed without an opinion in a known boot: its worker's usage record is looked up there. */
const reviewerUnreturned = (execution: ExecutionView, reviewer: ReviewerView) =>
  !reviewer.opinion?.session.file && reviewer.receiptId !== null && reviewer.state === 'failed' && Boolean(execution.dispatch.boot);

function builderSubject(work: Work, execution: ExecutionView): UsageSubject {
  const session = execution.end?.session ?? null;
  const search = searchOf(work, execution, session);
  const searched = Boolean(search.lost || search.unreturned);
  return {
    executionId: execution.executionId,
    role: 'builder',
    activation: 'working',
    round: null,
    attempt: null,
    invocationId: execution.invocationId,
    outcome: execution.end?.outcome ?? execution.state,
    session: builderSession(execution, session, searched),
    missing: builderMissing(execution, session, searched),
    ...search,
    ...endedByOf(execution, Boolean(session || search.unreturned)),
  };
}

/** Where the session a Builder never returned is looked up: finding A7, the boot a recorded loss took; else, after a failure, its own boot. */
function searchOf(work: Work, execution: ExecutionView, session: RecordedSession): Pick<UsageSubject, 'lost' | 'unreturned'> {
  if (session) return {};
  const loss = lossOf(work, execution, execution.start !== null);
  if (loss) return { lost: { boot: loss.boot } };
  return unreturnedFailure(execution) ? { unreturned: true } : {};
}

/** A started Builder that failed in a known boot without returning its session, nor saying none existed: its session is searched there. */
export function unreturnedFailure(execution: Pick<ExecutionView, 'start' | 'end' | 'dispatch'>): boolean {
  const end = execution.end;
  return execution.start !== null && end?.outcome === 'failure' && !end.session && !end.sessionAbsent && Boolean(execution.dispatch.boot);
}

type Loss = NonNullable<Work['losses']>[number];
type RecordedSession = NonNullable<ExecutionView['end']>['session'] | null;
type ReviewerView = NonNullable<NonNullable<NonNullable<ExecutionView['review']>['rounds'][number]['reviewers']>['standards']>;

/** Finding A7: the recorded loss of a started Execution that returned no session (`sessionless`), whose session is in the lost boot. */
function lossOf(work: Work, execution: ExecutionView, sessionless: boolean): Loss | undefined {
  return sessionless && execution.end ? (work.losses ?? []).findLast(item => item.executionId === execution.executionId) : undefined;
}

function builderSession(execution: ExecutionView, session: RecordedSession, searched: boolean): UsageSubject['session'] {
  if (session) return { sessionId: session.sessionId, mode: execution.request.session?.mode ?? 'new' };
  return searched ? { sessionId: null, mode: execution.request.session?.mode ?? 'new' } : null;
}

/** A Builder that failed with a recorded session ended by its budget or by another interruption. */
function endedByOf(execution: ExecutionView, session: boolean): Pick<UsageSubject, 'endedBy'> {
  if (!session || execution.end?.outcome !== 'failure') return {};
  return { endedBy: execution.end.code === budgetExhaustedCode ? 'budget' : 'interruption' };
}

function builderMissing(execution: ExecutionView, session: RecordedSession, searched: boolean): UsageSubject['missing'] {
  if (execution.start === null) return { state: 'absent', code: 'NOT_STARTED' };
  // The worker ended before its session file existed: there is no session, which is not the same as a reference never recorded.
  if (!session && execution.end?.sessionAbsent) return { state: 'absent', code: 'SESSION_NOT_CREATED' };
  return !session && !searched ? { state: 'unknown', code: 'SESSION_NOT_RECORDED' } : null;
}

function reviewerMissing(reviewer: ReviewerView, file: string | null): UsageSubject['missing'] {
  if (reviewer.receiptId === null && reviewer.state !== 'ended') return { state: 'absent', code: 'NOT_STARTED' };
  return !file ? { state: 'unknown', code: 'SESSION_NOT_RECORDED' } : null;
}

/**
 * Where the usage of one activity is read: the Builder's recorded session with its hash, a Reviewer's recorded file, or the invocation to
 * look the session up by (a lost boot, a worker that ended without returning it).
 */
export type SessionLocator = { ref: string; sha256: string } | { file: string } | { invocation: { executionId: string; invocationId: string } };

/** Session `file` of a subject (reviewers) or the Builder ref, for the usage port; null when nothing can be read. */
export function sessionLocator(work: Work, subject: UsageSubject): SessionLocator | null {
  if (subject.missing) return null;
  const execution = executionsOf(work).find(item => item.executionId === subject.executionId);
  if (!execution) return null;
  if (subject.role === 'builder') return builderLocator(execution, subject);
  const reviewer = (execution.review?.rounds ?? [])
    .map(item => (item.round === subject.round ? item.reviewers?.[subject.role as 'standards' | 'spec'] : undefined))
    .find(item => item?.invocationId === subject.invocationId);
  if (reviewer?.opinion?.session.file) return { file: reviewer.opinion.session.file };
  return reviewer && subject.unreturned ? { invocation: { executionId: execution.executionId, invocationId: reviewer.invocationId } } : null;
}

/** The Builder's recorded session ref; for a lost boot (finding A7), its invocation to look the session up by. */
function builderLocator(execution: ExecutionView, subject: UsageSubject): SessionLocator | null {
  if (subject.activation === 'bootPublication') return publicationLocator(execution, subject);
  if (subject.activation === 'preservationCorrection' || subject.activation === 'descriptionCorrection') return correctionLocator(execution, subject);
  if (execution.end?.session) return { ref: execution.end.session.ref, sha256: execution.end.session.sha256 };
  return subject.lost || subject.unreturned ? { invocation: { executionId: execution.executionId, invocationId: execution.invocationId } } : null;
}

/** The session the publication of the boot recorded; without one, its invocation to look the session up by. */
function publicationLocator(execution: ExecutionView, subject: UsageSubject): SessionLocator | null {
  const publication = execution.inBootPublication;
  if (!publication) return null;
  if (publication.session) return { ref: publication.session.ref, sha256: publication.session.sha256 };
  return subject.lost || subject.unreturned ? { invocation: { executionId: execution.executionId, invocationId: publication.invocationId } } : null;
}

/** The fresh session a correction recorded; without one, its invocation to look the session up by. */
function correctionLocator(execution: ExecutionView, subject: UsageSubject): SessionLocator | null {
  const found = freshCorrections(execution).find(item => item.activation === subject.activation && item.correction.invocationId === subject.invocationId);
  if (!found) return null;
  const { session } = found.correction.fresh;
  if (session) return { ref: session.ref, sha256: session.sha256 };
  return subject.lost || subject.unreturned ? { invocation: { executionId: execution.executionId, invocationId: found.correction.invocationId } } : null;
}

/**
 * Ticket 30: the Records copy of a subject's session (Builder: `session:<execution>` with the recorded hash; reviewer: the `--rv-` copy whose
 * source is the recorded file), preserved before its environment was removed; and whether that copy was itself removed afterwards
 * (`expired` by a retention sweep, `removed` by an explicit cleanup).
 */
export function sessionCopy(
  work: Work,
  subject: UsageSubject,
  locator: SessionLocator | null,
): { copy: { name: string; sha256: string; usage?: { sha256: string } } | null; removal: 'expired' | 'removed' | null } {
  const preserved = copiedSessions(work, subject).find(
    item =>
      item.executionId === subject.executionId &&
      item.state === 'preserved' &&
      (subject.role === 'builder'
        ? item.role === 'builder' && (!locator || !('sha256' in locator) || item.sha256 === locator.sha256)
        : item.role === 'reviewer' && !!locator && 'file' in locator && locator.file.endsWith(`/${item.sourceRef}`)),
  );
  if (!preserved) return { copy: null, removal: null };
  const removal = (work.retention?.removals ?? []).find(item => item.kind === 'session' && item.id === preserved.id && item.outcome === 'removed');
  return {
    copy: removal
      ? null
      : { name: preserved.id.slice('session:'.length), sha256: preserved.sha256, ...(preserved.usage ? { usage: { sha256: preserved.usage.sha256 } } : {}) },
    removal: removal ? (removal.origin === 'retention' ? 'expired' : 'removed') : null,
  };
}

/**
 * The Records copies that may hold a subject's session: a Builder session the Execution recorded beside its working one is the copy of its
 * own invocation, and the working session the copy of none.
 */
const copiedSessions = (work: Work, subject: UsageSubject) => {
  const invocationId = subject.role === 'builder' && subject.activation && subject.activation !== 'working' ? subject.invocationId : null;
  return (work.retention?.sessions ?? []).filter(item => (item.invocationId ?? null) === invocationId);
};

/** Ticket 30: a capture id the Work's retention or explicit cleanup removed (`log:<id>`): `expired` / `removed`, else null. */
export function captureRemoval(work: Work, capture: string): 'expired' | 'removed' | null {
  const removal = (work.retention?.removals ?? []).find(item => item.kind === 'log' && item.id === `log:${capture}` && item.outcome === 'removed');
  return removal ? (removal.origin === 'retention' ? 'expired' : 'removed') : null;
}

/** Evidence state of a listed capture (spec §12.2): incomplete captures are `partial`, never `complete`; removal evidence wins. */
export function captureState(capture: { state: 'complete' | 'partial' }, removal: 'removed' | 'expired' | null): EvidenceState {
  if (removal) return removal;
  return capture.state === 'complete' ? 'complete' : 'partial';
}

/** Evidence state of one page read: the full content is `complete` only when this page reaches its end; otherwise it is `truncated`. */
export function pageState(read: { state: 'complete' | 'partial' | 'absent'; nextOffset: number; bytes: number }): EvidenceState {
  if (read.state === 'absent') return 'absent';
  if (read.state === 'partial') return 'partial';
  return read.nextOffset >= read.bytes ? 'complete' : 'truncated';
}

/** Bounded, marked form of a history entry whose detail alone exceeds a page (the full entry stays in the authority). */
export function trimEntry(item: HistoryEntryView): HistoryEntryView {
  const detail = 'detail' in item.entry && typeof item.entry.detail === 'string' ? item.entry.detail : '';
  return {
    ...item,
    entry: { ...item.entry, ...(detail ? { detail: `${detail.slice(0, 2048)}[TRUNCATED ${detail.length} characters]` } : {}) } as HistoryEntryView['entry'],
  };
}

/** Without its rounds, and without the treatment items of its verification, which grow with the findings (the chain pages them). */
const compactReview = (review: NonNullable<ExecutionView['review']>) => ({
  ...review,
  rounds: [],
  ...(review.verification ? { verification: { ...review.verification, treatments: [] } } : {}),
});
/** Compacted Work view (to fit one frame): no history, no earlier Executions, current Execution without review rounds or treatment items, bounded side histories. */
export function compactWork<T extends WorkView>(work: T): T {
  const execution = work.execution && work.execution.review ? { ...work.execution, review: compactReview(work.execution.review) } : work.execution;
  return {
    ...work,
    history: [],
    previousExecutions: [],
    execution,
    ...(work.publication ? { publication: { ...work.publication, discoveries: work.publication.discoveries.slice(-1), divergences: [] } } : {}),
    ...(work.checks ? { checks: { ...work.checks, history: [] } } : {}),
    compacted: {
      history: work.history.length,
      previousExecutions: work.previousExecutions.length,
      nextStep: `factory history ${work.work_id} (history), factory show ${work.work_id} --limit <n> (executions)`,
    },
  };
}

/** A listed Work that alone outgrew its page: compacted, or, when even that does not `fit`, its bounded summary, so a page always answers. */
export function boundedListWork<T extends WorkView & { phase: ChainView['phase']; heldExecution: HeldExecutionView | null }>(
  work: T,
  fits: (item: unknown) => boolean,
) {
  const compact = compactWork(work);
  return fits(compact) ? compact : { ...listSummary(work), phase: work.phase, heldExecution: work.heldExecution };
}

/** What the compact listing keeps of the latest Dependency evaluation: its conclusion and where the Work stands on a stack, or why not. */
const latestSummary = ({ conclusion, stackedOn, notStacked }: DependencyEvaluation): ListWorkSummary['dependencies']['latest'] => ({
  conclusion,
  ...(stackedOn ? { stackedOn } : {}),
  ...(notStacked ? { notStacked } : {}),
});
/** A Work's bounded `list` form; nothing that grows with its history, Questions or rounds (that stays in `show`/`history`). */
function listSummary(work: WorkView): ListWorkSummary {
  const { execution, dependencies, readiness, stack, bootDeferral } = work;
  return {
    work_id: work.work_id,
    cycle: work.cycle,
    predecessor: work.predecessor,
    ticket: work.ticket,
    repository: work.repository,
    result: work.result,
    queue: work.queue,
    dispatch: work.dispatch,
    branch: work.branch,
    pullRequest: work.pullRequest,
    pendingRecovery: work.pendingRecovery,
    impediments: work.impediments.map(({ code, nextStep }) => ({ code, nextStep })),
    execution: execution ? { executionId: execution.executionId, state: execution.state, dispatch: { phase: execution.dispatch.phase } } : null,
    dependencies: {
      latest: dependencies.latest ? latestSummary(dependencies.latest) : null,
    },
    ...(readiness ? { readiness: { internal: readiness.internal, flag: { observed: readiness.flag.observed } } } : {}),
    ...(stack
      ? { stack: { ...(stack.ticket === undefined ? {} : { ticket: stack.ticket }), ...(stack.trunkConflict ? { trunkConflict: stack.trunkConflict } : {}) } }
      : {}),
    ...(bootDeferral ? { bootDeferral: { code: bootDeferral.code } } : {}),
    ...(work.unpublishedClaim ? { unpublishedClaim: work.unpublishedClaim } : {}),
    omitted: { nextStep: `factory show ${work.work_id}, factory history ${work.work_id}` },
  };
}

/**
 * v2 ticket 14 (V2-32): the seconds of one Work's boots, folded from what the sandbox reported for each of its environments (`null`: the
 * report could not be obtained). Only measured boots are summed. A boot still running, or whose final observation was not possible, makes
 * the total a lower bound and is counted apart: unknown is never zero. A refused start ran nothing and adds nothing.
 */
export function bootConsumption(reports: readonly (BootUsageReport | null)[], limit = 50): BootConsumptionView {
  const reported = reports.filter((report): report is Extract<BootUsageReport, { status: 'reported' }> => report?.status === 'reported');
  const missing = reports.find(report => report?.status !== 'reported');
  const code =
    reports.length === 0
      ? 'ENVIRONMENT_NOT_PREPARED'
      : missing === undefined
        ? null
        : missing === null
          ? 'BOOT_USAGE_OBSERVATION_FAILED'
          : (missing as { code: string }).code;
  const boots = reported.flatMap(report => report.boots);
  let milliseconds = 0,
    measured = 0,
    running = 0,
    unknown = 0,
    notRun = 0;
  for (const boot of boots) {
    if (boot.state === 'measured' && typeof boot.seconds === 'number' && Number.isFinite(boot.seconds) && boot.seconds >= 0) {
      measured++;
      milliseconds += Math.round(boot.seconds * 1000);
    } else if (boot.state === 'not-run') notRun++;
    else if (boot.state === 'running') running++;
    else unknown++;
  }
  const lowerBound = running + unknown > 0 || (reported.length > 0 && code !== null);
  const nothing = reported.length === 0 || (measured === 0 && lowerBound);
  return {
    sandboxes: [...new Set(reported.map(report => report.name))],
    unit: reported[0]?.unit ?? null,
    seconds: nothing ? null : milliseconds / 1000,
    measured,
    running,
    unknown,
    notRun,
    lowerBound,
    measurement: nothing ? 'unavailable' : lowerBound ? 'partial' : 'complete',
    code,
    omitted: Math.max(0, boots.length - limit),
    items: boots.slice(-limit),
  };
}

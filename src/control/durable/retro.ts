import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily } from '@earendil-works/pi-durable';
import { z } from 'zod';
import { ticketLabel } from '../rules/admission.js';
import { availableOf } from '../rules/budget.js';
import { executionsOf } from '../rules/executions.js';
import {
  difficultWorkSignals,
  holdsRetroCapacity,
  retroCancelledByOperator,
  retroEligible,
  retroEnabled,
  retroOutputs,
  retroSettlement,
  retroWorkPasses,
  type RetroWorkFacts,
} from '../rules/retro.js';
import { retroNextDueAt } from '../rules/retro-schedule.js';
import { retroHasReport, retroReportCandidateCounts, retroReportSlice, retroReportsToRemove } from '../rules/retro-report.js';
import { retroPublicationPlan } from '../rules/retro-publication.js';
import {
  retroResultNotRecorded,
  type RetroCandidateRejection,
  type RetroCandidateView as RetroResultCandidate,
  type RetroWorkResult,
} from '../rules/retro-result.js';
import type {
  BudgetCounter,
  Control,
  ControlInput,
  ControlQuery,
  ControlReceipt,
  ControlStatus,
  ExecutionView,
  RetroCandidatePublication,
  RetroCandidateView,
  RetroCancelReceipt,
  RetroOptions,
  RetroRecord,
  RetroRepositoryOutput,
  RetroStatusView,
  RetroSummaryCandidate,
  RetroSummaryView,
  RetroView,
  RetroWorkView,
  RetrosView,
} from '../types.js';
import type { InvestigationIntent, InvestigationStop } from '../../sandbox/index.js';
import { acceptOnce, requestIn } from './documents.js';
import { viewBudgetBytes } from './inspection.js';
import { retroReportTextOf, type RetroReports } from './retro-report.js';
import { readWorks, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The Retro as the factory records it: one document per Retro, the installation-wide index of them, and the reading of both. Every rule
// about WHICH Works a Retro takes is in rules/retro.ts; here the facts of each Work are taken from its record, a Retro enters the queue in
// ONE commit (idempotent by the identity of the operator's request), it starts in another commit that settles its Works, and each attempt
// of the Retrospector and its result are recorded on top of it.

/** How one attempt of the Retrospector ended: its code, what the environment answered to the stop and the investigation time it took. */
export type RetroAttemptEnd = {
  at: string;
  code: string;
  cessation: InvestigationStop;
  spentMs: number;
};
/** What the session of one attempt cost, read from the file the Harness left: never reported by the agent. */
export type RetroUsageRecord = { state: 'measured' | 'unavailable'; usd: number | null; code: string | null };

/** One attempt of a Retro: the Control records the intent before the environment exists, then the invocation, its end and its cost. */
export type RetroAttempt = {
  attempt: string;
  ordinal: number;
  startedAt: string;
  environment: InvestigationIntent & { invocation?: string };
  /** The identity of the running release, recorded when it ran (null on records older than this field). */
  release: string | null;
  /** The pack the session runs, as the activation reported it (operator metadata). */
  skillPack: { id: string; version: string; manifestSha256: string } | null;
  /** When the session was activated, the last instant its record gained before an interruption: null until then. */
  activatedAt: string | null;
  end: RetroAttemptEnd | null;
  usage: RetroUsageRecord | null;
};

/** The publication of a Retro still `publishing`: its latest hold, the attempts already made and when the next one may run. */
export type RetroPublishing = {
  hold?: { code: string; at: string } | null;
  /** How many publication attempts the Retro already had; the ceiling ends it. */
  attempts?: number;
  /** The instant (ISO) the next attempt may run; absent: the next pass. */
  nextAttemptAt?: string | null;
};
/**
 * Where the report of a completed Retro stands: `pending` when the completion commit left it to be stored after that commit, `failed`
 * with the code the Operator reads and the instant of the last refusal (a later pass tries again), and `written` once stored.
 */
export type RetroReportState = { state: 'pending' | 'failed' | 'written'; code: string | null; at: string | null };
/** One Retro as it is recorded: what the Operator reads, the attempts of its Retrospector, its publication and its report. */
export type RetroDocument = {
  retro: RetroRecord | null;
  attempts?: RetroAttempt[];
  publishing?: RetroPublishing | null;
  reportState?: RetroReportState | null;
};
/** What an older document (one attempt only) recorded, read as the same document with its attempt list. */
type LegacyRetroDocument = Omit<RetroDocument, 'retro'> & {
  retro?: RetroRecord | null;
  attempt?: RetroAttempt | null;
  usage?: RetroUsageRecord | null;
};

/** The code the Operator reads when the report of a completed Retro could not be stored. */
export const retroReportWriteFailed = 'RETRO_REPORT_WRITE_FAILED';

/** The installation-wide index of the Retros: their arrival order and, per Work, the completed Retro that passed it. */
export type RetroIndexRecord = { sequence: number; order: string[]; passed: Record<string, string> };

/** One document per Retro, keyed by its identity. */
export const retros = defineDocFamily<RetroDocument, null>({
  kind: 'factory.retro',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => ({ retro: null }),
  checkpointWhen: () => true,
});

/** Arrival order, the Retro identities in it, and the Works a completed Retro passed (Work → Retro). */
export const retroIndex = defineDoc<RetroIndexRecord>({
  kind: 'factory.retro-index',
  version: 1,
  scope: 'session',
  initial: () => ({ sequence: 0, order: [], passed: {} }),
  checkpointWhen: () => true,
});

/** One recorded Candidate as this release reads it: its identity, text and publication default when an older record lacked them. */
const normalizedCandidate = (candidate: RetroCandidateView): RetroCandidateView => ({
  ...candidate,
  text: candidate.text ?? '',
  candidate_id: candidate.candidate_id ?? '',
  publication: candidate.publication ?? null,
});
/** A record written before the queue has no `startedAt`: its registration is the start it knew. */
const startedAtOf = (retro: { registeredAt: string; startedAt?: string | null }): string | null =>
  retro.startedAt === undefined ? retro.registeredAt : retro.startedAt;
/** The hold of the publication as the view shows it: the latest hold of a publishing Retro, null otherwise. */
const publishingHoldOf = (document: Readonly<Pick<RetroDocument, 'publishing'>>): RetroSummaryView['publishingHold'] => document.publishing?.hold ?? null;
/** One handed Work as this release reads it: a field an older record did not keep is its default. */
const normalizedWork = (work: RetroWorkView): RetroWorkView => ({
  ...work,
  state: work.state ?? null,
  reference: work.reference ?? null,
  admittedAt: work.admittedAt ?? null,
  endedAt: work.endedAt ?? null,
});
/** The code an attempt that registered its result ends with (the success code of `RetroAttemptEnd.code`). */
export const retroResultRecorded = 'RETRO_RESULT_RECORDED';

/**
 * The end of the one attempt an older document recorded. A Retro still investigating has its attempt open: the reconciliation stops and
 * ends it. A Retro the older release already ended had its attempt stopped before it settled, so the attempt ends with the Retro, its
 * stop confirmed: it holds no capacity and is never reconciled again, and the cost it recorded stays as it is.
 */
function legacyEnd(retro: RetroRecord | null | undefined, attempt: RetroAttempt): RetroAttemptEnd | null {
  if (!retro || retro.state === 'investigating' || retro.state === 'queued') return null;
  const at = retro.endedAt ?? attempt.startedAt;
  return {
    at,
    code: retro.state === 'failed' ? (retro.code ?? retroResultNotRecorded) : retroResultRecorded,
    cessation: { cessationConfirmed: true, evidence: 'unit-inactive' },
    spentMs: Math.max(0, Date.parse(at) - Date.parse(attempt.startedAt)),
  };
}

/** The attempts an older document recorded as one attempt, with its cost and the defaults of the fields it did not have. */
function legacyAttempts(document: LegacyRetroDocument): RetroAttempt[] {
  const attempt = document.attempt;
  if (!attempt) return [];
  const partial = attempt as Partial<RetroAttempt>;
  return [
    {
      attempt: attempt.attempt,
      ordinal: partial.ordinal ?? 1,
      startedAt: attempt.startedAt,
      environment: attempt.environment,
      release: partial.release ?? null,
      skillPack: attempt.skillPack ?? null,
      activatedAt: partial.activatedAt ?? null,
      end: partial.end ?? legacyEnd(document.retro, attempt),
      usage: partial.usage ?? document.usage ?? null,
    },
  ];
}

/** The attempts of a document inside a commit, converting a document of the older shape once (the transaction writes the new shape). */
function attemptsOfDocument(document: LegacyRetroDocument): RetroAttempt[] {
  if (!document.attempts) {
    document.attempts = legacyAttempts(document);
    delete document.attempt;
    delete document.usage;
  }
  return document.attempts;
}

/** The report state as this release reads it: none when the document never recorded one. */
const normalizedReport = (report: RetroReportState | null | undefined): RetroReportState | null =>
  report ? { state: report.state, code: report.code ?? null, at: report.at ?? null } : null;
/** The code of the last refused store of a report, while it is not stored yet; null otherwise. */
const reportCodeOf = (report: RetroReportState | null | undefined): string | null => (report?.state === 'failed' ? (report.code ?? null) : null);

/** A Retro document as this release reads it: a field an older document did not record is its default, never a guess. */
const normalized = (document: Readonly<LegacyRetroDocument> | null | undefined): RetroDocument | null =>
  document?.retro
    ? {
        retro: {
          ...document.retro,
          publishingHold: publishingHoldOf(document),
          rejectedCandidates: document.retro.rejectedCandidates ?? [],
          startedAt: startedAtOf(document.retro),
          endedAt: document.retro.endedAt ?? null,
          costUsd: document.retro.costUsd ?? null,
          reportCode: reportCodeOf(document.reportState),
          candidates: (document.retro.candidates ?? []).map(normalizedCandidate),
          works: document.retro.works.map(normalizedWork),
        },
        attempts: (document.attempts ?? legacyAttempts(document)).map(attempt => ({ ...attempt, release: attempt.release ?? null })),
        publishing: document.publishing ?? null,
        reportState: normalizedReport(document.reportState),
      }
    : null;

/** Every recorded Retro document, in arrival order. */
export async function readRetroDocuments(session: Session): Promise<RetroDocument[]> {
  const index = await session.snapshot(retroIndex, BACKGROUND_CONTEXT);
  const recorded: RetroDocument[] = [];
  for (const retro_id of index?.order ?? []) {
    const document = normalized(await session.snapshot(retros, retro_id, BACKGROUND_CONTEXT));
    if (document?.retro) recorded.push(document);
  }
  return recorded;
}

/** Every recorded Retro, in arrival order, as the Operator reads it. */
export const readRetros = async (session: Session): Promise<RetroRecord[]> => (await readRetroDocuments(session)).map(document => document.retro!);

/** One recorded Retro document, or nothing. */
export const readRetroDocument = async (session: Session, retro_id: string): Promise<RetroDocument | undefined> =>
  normalized(await session.snapshot(retros, retro_id, BACKGROUND_CONTEXT)) ?? undefined;

/** The Works a completed Retro already passed, as the index records them. */
export const passedWorks = async (session: Session): Promise<ReadonlySet<string>> =>
  new Set(Object.keys((await session.snapshot(retroIndex, BACKGROUND_CONTEXT))?.passed ?? {}));

/** The repository a `retro run` names, when the installation serves it; otherwise the code of its refusal. */
function servedRepository(options: RetroOptions | undefined, repository: string): { repository: string } | { refused: string } {
  // Without the block, or with both outputs off, no repository has a Retro: no command registers anything.
  if (!options || !retroEnabled(retroOutputs(options.settings))) return { refused: 'RETRO_NOT_ENABLED' };
  const served = options.repositories.find(name => name.toLowerCase() === repository.toLowerCase());
  if (served === undefined) return { refused: 'RETRO_REPOSITORY_NOT_SERVED' };
  // A repository whose repository output is unavailable has no Retro either when its factory output is off.
  return retroActiveFor(options, served) ? { repository: served } : { refused: 'RETRO_NOT_ENABLED' };
}

/**
 * The repository output's target for a repository: only with `retro.repository` on and a GitHub Ticket source with Triage on serving it;
 * an unavailable output behaves as if it were off.
 */
export function retroRepositoryTarget(options: RetroOptions | undefined, repository: string): RetroRepositoryOutput | undefined {
  if (!options || !options.settings.repository) return undefined;
  const lower = repository.toLowerCase();
  return options.repositoryOutputs?.find(output => output.repository.toLowerCase() === lower);
}
/** Which destinations are on for a repository, as the result validation discards Candidates of a destination that is off. */
export function retroAvailableOutputs(options: RetroOptions | undefined, repository: string): { repository: boolean; factory: boolean } {
  return { ...retroOutputs(options?.settings), repository: retroRepositoryTarget(options, repository) !== undefined };
}
/** Whether the Host can run the Retro's Investigation Environment (true when the options say nothing). */
export const retroHostAvailable = (options: RetroOptions | undefined): boolean => options?.hostAvailable !== false;
/** Whether a repository has a Retro: the Host can run it and at least one of its outputs is on and available. */
export function retroActiveFor(options: RetroOptions | undefined, repository: string): boolean {
  return retroHostAvailable(options) && retroEnabled(retroAvailableOutputs(options, repository));
}

/** Whether the Work exhausted what its Budget gave it: a counter with nothing left, or the spend that refused the next Execution. */
function budgetExhausted(work: WorkRecord): boolean {
  const exhausted = (counter: BudgetCounter | undefined) => counter !== undefined && availableOf(counter) === 0;
  return work.costMeasurement != null || exhausted(work.budget?.corrections) || exhausted(work.budget?.recoveries) || exhausted(work.budget?.continuations);
}

/** The refusals of one gate across every Execution of the Work. */
const refusedBy = (executions: readonly ExecutionView[], gate: (execution: ExecutionView) => number) =>
  executions.reduce((total, execution) => total + gate(execution), 0);

/** The Executions the Factory started alone after a failure (a Recovery), over every Execution of the Work. */
const recoveriesOf = (executions: readonly ExecutionView[]) => executions.filter(execution => execution.interruption?.reason === 'OPERATIONAL_RECOVERY').length;

/** The refusals of the Preservation gate and of the Description gate of a Work, over every one of its Executions. */
function gateRefusals(executions: readonly ExecutionView[]) {
  const preservation = refusedBy(executions, execution => execution.preservationGate?.attempts.filter(attempt => attempt.outcome === 'refused').length ?? 0);
  const description = refusedBy(
    executions,
    execution => (execution.publicationDescriptionGate?.attempts.length ?? 0) + (execution.inBootPublication?.descriptionGate?.attempts.length ?? 0),
  );
  return { preservation, description };
}

/** Whether the Work's details (logs and sessions) still exist: the retention or an explicit cleanup did not remove them. */
const detailsExist = (work: WorkRecord) => work.retention?.state !== 'expired' && work.retention?.state !== 'explicitly-cleaned';
/** The corrections of the Work: the closed ones and the one under way. */
const correctionsOf = (work: WorkRecord) => (work.corrections?.length ?? 0) + (work.correction ? 1 : 0);
/** The human changes the Factory incorporated into the Work. */
const humanCommitsOf = (work: WorkRecord) => work.incorporationReports?.length ?? 0;
/** When the Work ended: the confirmed merge of a delivered one or the cancellation of a cancelled one; null when not recorded. */
const endedAtOf = (work: WorkRecord): string | null =>
  work.result === 'delivered'
    ? (work.delivery?.merge?.confirmedAt ?? null)
    : work.result === 'cancelled'
      ? (work.cancellation?.ceasedAt ?? work.cancellation?.requestedAt ?? null)
      : null;

/**
 * What one Work tells a Retro, taken from its record: how it ended, whether its details still exist, whether a completed Retro passed it,
 * the count behind each signal and what it spent. The one reading of a Work's facts, shared by the Retro's choice of Works and by the index
 * it writes for each handed one, so both speak of the same signals.
 */
export function workFactsOf(work: WorkRecord, known: { details: boolean; passed: boolean; costUsd: number }): RetroWorkFacts {
  const executions = executionsOf(work);
  const gates = gateRefusals(executions);
  return {
    work_id: work.work_id,
    ticket: ticketLabel(work.ticket),
    result: work.result,
    details: known.details,
    passed: known.passed,
    corrections: correctionsOf(work),
    losses: work.losses?.length ?? 0,
    recoveries: recoveriesOf(executions),
    questions: work.questions.length,
    budgetExhausted: budgetExhausted(work),
    preservationGateRefusals: gates.preservation,
    descriptionGateRefusals: gates.description,
    humanCommits: humanCommitsOf(work),
    costUsd: known.costUsd,
  };
}

/** What one Work tells a Retro, with its cost measured by the caller and whether a completed Retro already passed it. */
async function factsOf(work: WorkRecord, passed: ReadonlySet<string>, cost: (work: WorkRecord) => Promise<number>): Promise<RetroWorkFacts> {
  return workFactsOf(work, { details: detailsExist(work), passed: passed.has(work.work_id), costUsd: await cost(work) });
}

/** What accepting a Retro command needs: the block with the repositories it serves and the installation's calendar instant. */
type RetroEnqueueDependencies = { options: RetroOptions | undefined; now: () => string };

/** What starting a queued Retro needs: the installation's calendar instant and the cost of each Work (the tie-break of equal signals). */
type RetroStartDependencies = { now: () => string; cost: (work: WorkRecord) => Promise<number> };

/** Appends one queued Retro of the repository to the index and returns the record it created. */
function appendQueuedRetro(index: RetroIndexRecord, repository: string, registeredAt: string): RetroRecord {
  const record: RetroRecord = {
    retro_id: randomUUID(),
    repository,
    registeredAt,
    sequence: index.sequence + 1,
    state: 'queued',
    code: null,
    publishingHold: null,
    works: [],
    candidates: [],
    rejectedCandidates: [],
    passed: 0,
    startedAt: null,
    endedAt: null,
    costUsd: null,
  };
  index.sequence = record.sequence;
  index.order.push(record.retro_id);
  return record;
}

/** Registers one Retro waiting in the installation's queue for its turn (the schedule or a command): nothing runs before it starts. */
export async function enqueueRetro(session: Session, repository: string, registeredAt: string): Promise<RetroSummaryView> {
  return session.commit(async tx => {
    const record = appendQueuedRetro(await tx.doc(retroIndex), repository, registeredAt);
    (await tx.doc(retros, record.retro_id, null)).retro = record;
    return summaryOf(record);
  }, BACKGROUND_CONTEXT);
}

/**
 * `factory retro run <owner/repo>`: the Retro enters the installation's queue now, regardless of the period, in one commit with the
 * operator's request identity (a repeated identity answers what was recorded, never a second Retro). Its Works are chosen when it leaves
 * the queue, so a Work whose details were cleaned meanwhile is never handed over.
 */
export async function acceptRetroRun(
  session: Session,
  command: Extract<ControlInput, { operation: 'retro-run' }>,
  deps: RetroEnqueueDependencies,
): Promise<ControlReceipt | { kind: 'refused'; code: string }> {
  const target = servedRepository(deps.options, command.repository);
  if ('refused' in target) return { kind: 'refused', code: target.refused };
  return session.commit(async tx => {
    const request = await requestIn(tx, command.request_id);
    if (request.input) {
      if (request.input.operation !== 'retro-run' || request.input.repository.toLowerCase() !== target.repository.toLowerCase())
        return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' };
      return { ...(request.receipt as ControlReceipt) };
    }
    const record = appendQueuedRetro(await tx.doc(retroIndex), target.repository, deps.now());
    (await tx.doc(retros, record.retro_id, null)).retro = record;
    const receipt: ControlReceipt = {
      kind: 'durable',
      request_id: command.request_id,
      operation: 'retro-run',
      outcome: 'accepted',
      repository: record.repository,
      retro_id: record.retro_id,
      state: record.state,
      code: record.code,
      works: record.works,
    };
    request.input = command;
    request.receipt = receipt;
    return receipt;
  }, BACKGROUND_CONTEXT);
}

/** What starting one queued Retro did: it is now investigating with the Works it chose, or it completed without investigation. */
export type RetroStart = { retro_id: string; state: 'investigating' | 'completed' };

/**
 * Starts one queued Retro: its Works are read from the repository now (a Work whose details were cleaned is not eligible), the hard ones
 * are handed to the Retrospector or, without one, the eligible Works pass at once. A Retro that is no longer queued is left as it is.
 */
export async function startQueuedRetro(session: Session, retro_id: string, deps: RetroStartDependencies): Promise<RetroStart | null> {
  const retro = (await readRetroDocument(session, retro_id))?.retro;
  if (!retro || retro.state !== 'queued') return null;
  const passed = await passedWorks(session);
  const works = (await readWorks(session)).filter(work => work.repository.repository.toLowerCase() === retro.repository.toLowerCase());
  const facts = await Promise.all(works.map(work => factsOf(work, passed, deps.cost)));
  const settlement = retroSettlement(facts);
  return session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'queued') return null;
    const startedAt = deps.now();
    document.retro.startedAt = startedAt;
    document.retro.code = null;
    if (settlement.state === 'investigating') {
      const byId = new Map(works.map(work => [work.work_id, work]));
      const chosen: RetroWorkView[] = settlement.chosen.map(work => ({
        work_id: work.work_id,
        ticket: work.ticket,
        signals: difficultWorkSignals(work),
        costUsd: work.costUsd,
        state: null,
        reference: null,
        admittedAt: byId.get(work.work_id)?.admittedAt ?? null,
        endedAt: byId.get(work.work_id) ? endedAtOf(byId.get(work.work_id)!) : null,
      }));
      document.retro.state = 'investigating';
      document.retro.works = chosen;
      document.retro.passed = 0;
      document.retro.endedAt = null;
      return { retro_id, state: 'investigating' as const };
    }
    const index = await tx.doc(retroIndex);
    let passing = 0;
    for (const work_id of settlement.passing) {
      if (work_id in index.passed) continue;
      index.passed[work_id] = retro_id;
      passing++;
    }
    document.retro.state = 'completed';
    document.retro.works = [];
    document.retro.candidates = [];
    document.retro.passed = passing;
    document.retro.endedAt = startedAt;
    return { retro_id, state: 'completed' as const };
  }, BACKGROUND_CONTEXT);
}

/** The Retros of one repository, in arrival order: the one reading the schedule and the status share. */
const retrosOf = (records: readonly RetroRecord[], repository: string) =>
  records.filter(record => record.repository.toLowerCase() === repository.toLowerCase()).sort((a, b) => a.sequence - b.sequence);

/** The start (ms) of the last Retro of the repository that started, or null when none did: the instant its period counts from. */
const lastStartedAtOf = (records: readonly RetroRecord[]): number | null =>
  records
    .flatMap(record => (record.startedAt === null ? [] : [Date.parse(record.startedAt)]))
    .filter(Number.isFinite)
    .reduce<number | null>((latest, at) => (latest === null || at > latest ? at : latest), null);

/** What the schedule reads of one repository: the start of its last Retro, whether one is pending, whether an eligible Work exists. */
export type RetroRepositoryFacts = { lastStartedAt: number | null; pending: boolean; hasEligibleWork: boolean };

/** The schedule facts of one repository, from the Retros it has and the eligible Works of it now. */
export function scheduleFactsOf(
  records: readonly RetroRecord[],
  repository: string,
  works: readonly WorkRecord[],
  passed: ReadonlySet<string>,
): RetroRepositoryFacts {
  const ofRepository = retrosOf(records, repository);
  const hasEligibleWork = works.some(
    work =>
      work.repository.repository.toLowerCase() === repository.toLowerCase() &&
      retroEligible(workFactsOf(work, { details: detailsExist(work), passed: passed.has(work.work_id), costUsd: 0 })),
  );
  return {
    lastStartedAt: lastStartedAtOf(ofRepository),
    pending: ofRepository.some(record => record.state === 'queued' || record.state === 'investigating' || record.state === 'publishing'),
    hasEligibleWork,
  };
}

/**
 * One attempt of the Retrospector, recorded BEFORE the environment starts: only a Retro `investigating`, with every earlier attempt
 * confirmed stopped, takes one.
 */
export async function startRetroAttempt(
  session: Session,
  retro_id: string,
  attempt: { attempt: string; startedAt: string; environment: InvestigationIntent; release?: string | null },
): Promise<boolean> {
  return session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'investigating') return false;
    const attempts = attemptsOfDocument(document);
    if (attempts.some(holdsRetroCapacity)) return false;
    attempts.push({
      attempt: attempt.attempt,
      ordinal: attempts.length + 1,
      startedAt: attempt.startedAt,
      environment: attempt.environment,
      release: attempt.release ?? null,
      skillPack: null,
      activatedAt: null,
      end: null,
      usage: null,
    });
    return true;
  }, BACKGROUND_CONTEXT);
}

/** The pack the session of an attempt runs, as the activation reported it (operator metadata; absent when the activation never came). */
export async function recordRetroPack(session: Session, retro_id: string, attempt: string, skillPack: NonNullable<RetroAttempt['skillPack']>): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const found = attemptsOfDocument(document).find(item => item.attempt === attempt);
    if (found) found.skillPack = skillPack;
  }, BACKGROUND_CONTEXT);
}

/** The invocation the environment gave the attempt, recorded once it is open (a start whose outcome was never recorded keeps none). */
export async function recordRetroInvocation(session: Session, retro_id: string, attempt: string, invocation: string, at: string): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const found = attemptsOfDocument(document).find(item => item.attempt === attempt);
    if (found && !found.environment.invocation) {
      found.environment = { ...found.environment, invocation };
      found.activatedAt = at;
    }
  }, BACKGROUND_CONTEXT);
}

/** The cost of one attempt, recorded before the Retro settles; the Retro shows the sum of the measured attempts, never a zero. */
export async function recordRetroAttemptUsage(session: Session, retro_id: string, attempt: string, usage: RetroUsageRecord): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const attempts = attemptsOfDocument(document);
    const found = attempts.find(item => item.attempt === attempt);
    if (!found || !document.retro) return;
    found.usage = usage;
    const measured = attempts.flatMap(item => (item.usage?.usd === null || item.usage?.usd === undefined ? [] : [item.usage.usd]));
    document.retro.costUsd = measured.length ? measured.reduce((total, usd) => total + usd, 0) : null;
  }, BACKGROUND_CONTEXT);
}

/**
 * The Retrospector's result, recorded in ONE commit together with the end of its attempt: the state of every handed Work, the Candidates in
 * the order it gave them, each with its identity and where its publication stands, and the ones that fell alone with the reason. A handed
 * Work passes only when its state passes (`investigated` or `addressed`); `not-reached` stays eligible. The repository's eligible Works
 * that are not difficult pass in the first completed Retro after their closure, so they pass here too. With repository Candidates to
 * publish the Retro stays `publishing` until they are resolved; otherwise it completes. `tickets` is `retro.tickets`, the ceiling of
 * Tickets the Retro creates.
 */
export async function recordRetroResult(
  session: Session,
  retro_id: string,
  attempt: string,
  result: {
    works: readonly RetroWorkResult[];
    candidates: readonly RetroResultCandidate[];
    rejected: readonly RetroCandidateRejection[];
  },
  end: RetroAttemptEnd,
  tickets: number,
): Promise<'recorded' | 'not-investigating'> {
  // Read before the one commit: the repository's eligible Works that are not difficult, under the Works already passed.
  const open = await readRetroDocument(session, retro_id);
  const repository = open?.retro?.repository.toLowerCase();
  const passed = await passedWorks(session);
  const nonDifficult = repository
    ? (await readWorks(session))
        .filter(work => work.repository.repository.toLowerCase() === repository)
        .filter(work => {
          const facts = workFactsOf(work, { details: detailsExist(work), passed: passed.has(work.work_id), costUsd: 0 });
          return retroEligible(facts) && difficultWorkSignals(facts).length === 0;
        })
        .map(work => work.work_id)
    : [];
  return session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const found = attemptsOfDocument(document).find(item => item.attempt === attempt);
    if (found) found.end = end;
    if (!document.retro || document.retro.state !== 'investigating') return 'not-investigating' as const;
    const states = new Map(result.works.map(work => [work.work_id, work]));
    const overCeiling = new Set(retroPublicationPlan(result.candidates, tickets).overCeiling);
    const candidates: RetroCandidateView[] = result.candidates.map(candidate => {
      const view: RetroCandidateView = { ...candidate, candidate_id: randomUUID(), publication: null };
      if (candidate.destination === 'factory') return view;
      if (overCeiling.has(candidate))
        return {
          ...view,
          publication: {
            state: 'not-published',
            code: 'RETRO_TICKETS_CEILING',
            reason: `The Retro already reaches the ceiling of ${tickets} Tickets (retro.tickets); this Candidate was not published.`,
          },
        };
      return { ...view, publication: { state: 'pending' } };
    });
    const publishing = candidates.some(candidate => candidate.publication?.state === 'pending');
    document.retro.state = publishing ? 'publishing' : 'completed';
    document.retro.code = null;
    document.retro.endedAt = end.at;
    document.retro.candidates = candidates;
    document.retro.rejectedCandidates = [...result.rejected];
    document.publishing = publishing ? { hold: null, attempts: 0, nextAttemptAt: null } : null;
    document.retro.works = document.retro.works.map(work => {
      const stated = states.get(work.work_id);
      return { ...work, state: stated?.state ?? null, reference: stated?.reference ?? null };
    });
    const index = await tx.doc(retroIndex);
    const passing = document.retro.works.filter(work => work.state !== null && retroWorkPasses(work.state));
    for (const work of passing) index.passed[work.work_id] = retro_id;
    document.retro.passed += passing.length;
    // A non-difficult Work that another Retro passed while this one ran is left to that Retro.
    for (const work_id of nonDifficult) {
      if (work_id in index.passed) continue;
      index.passed[work_id] = retro_id;
      document.retro.passed += 1;
    }
    leaveReportPending(document);
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

/**
 * Records where one Candidate's publication stands, in ONE commit. When no repository Candidate is left pending, the Retro concludes;
 * a pass that went on also clears the hold of the publication.
 */
export async function recordRetroCandidatePublication(
  session: Session,
  retro_id: string,
  candidate_id: string,
  publication: RetroCandidatePublication,
): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'publishing') return;
    const candidate = document.retro.candidates.find(item => item.candidate_id === candidate_id);
    if (!candidate || candidate.publication?.state !== 'pending') return;
    candidate.publication = publication;
    document.publishing = { ...(document.publishing ?? {}), hold: null, nextAttemptAt: null };
    if (document.retro.candidates.some(item => item.publication?.state === 'pending')) return;
    document.retro.state = 'completed';
    leaveReportPending(document);
  }, BACKGROUND_CONTEXT);
}

/** The publication attempt could not go on: the hold, the attempts made and the next instant are kept; no Candidate changes state. */
export async function holdRetroPublication(
  session: Session,
  retro_id: string,
  code: string,
  at: string,
  next: { attempts: number; nextAttemptAt: string },
): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'publishing') return;
    document.publishing = { ...(document.publishing ?? {}), hold: { code, at }, attempts: next.attempts, nextAttemptAt: next.nextAttemptAt };
  }, BACKGROUND_CONTEXT);
}

/** Concludes a Retro whose publication has nothing pending left (a record that got there without the last Candidate commit). */
export async function completeRetroPublication(session: Session, retro_id: string): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'publishing') return;
    if (document.retro.candidates.some(item => item.publication?.state === 'pending')) return;
    document.retro.state = 'completed';
    document.publishing = { ...(document.publishing ?? {}), hold: null, nextAttemptAt: null };
    leaveReportPending(document);
  }, BACKGROUND_CONTEXT);
}

/**
 * The end of an attempt that registered no result, in ONE commit: the attempt keeps its end and the Retro either stays `investigating`
 * for its next attempt or fails with the code the outcome names. A Retro that already ended (cancelled by the operator) keeps its code.
 */
export async function endRetroAttempt(
  session: Session,
  retro_id: string,
  attempt: string,
  end: RetroAttemptEnd,
  outcome: (attempts: readonly RetroAttempt[]) => { retry: true } | { retry: false; code: string },
): Promise<'retrying' | 'failed' | 'not-investigating'> {
  return session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const attempts = attemptsOfDocument(document);
    const found = attempts.find(item => item.attempt === attempt);
    if (!found) return 'not-investigating' as const;
    found.end = end;
    if (!document.retro || document.retro.state !== 'investigating') return 'not-investigating' as const;
    const decision = outcome(attempts);
    if (decision.retry) return 'retrying' as const;
    document.retro.state = 'failed';
    document.retro.code = decision.code;
    document.retro.endedAt = end.at;
    return 'failed' as const;
  }, BACKGROUND_CONTEXT);
}

/** The stop of an ended attempt that the environment had not confirmed is confirmed later: the capacity it held is released. */
export async function recordRetroCessation(session: Session, retro_id: string, attempt: string, cessation: InvestigationStop): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    const found = attemptsOfDocument(document).find(item => item.attempt === attempt);
    if (found?.end) found.end = { ...found.end, cessation };
  }, BACKGROUND_CONTEXT);
}

/** A Retro that ends without a result: the code says why, and every Work of it stays eligible (nothing passes). */
export async function failRetro(session: Session, retro_id: string, code: string, at: string): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'investigating') return;
    document.retro.state = 'failed';
    document.retro.code = code;
    document.retro.endedAt = at;
  }, BACKGROUND_CONTEXT);
}

/** The `retro-run` request as the controller accepts it: the identity, the repository as the operator typed it and the origin. */
const retroRunRequest = z.strictObject({
  request_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  operation: z.literal('retro-run'),
  repository: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  origin: z.literal('local-cli'),
});
/** The `retro-cancel` request: the identity of the command, the Retro it names and the origin. */
const retroCancelRequest = z.strictObject({
  request_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  operation: z.literal('retro-cancel'),
  retro_id: z.uuid(),
  origin: z.literal('local-cli'),
});

const cancelSteps = {
  shown: (id: string) => `factory retro ${id} shows the Retro as it is now.`,
  notFound: 'No Retro with this identity; list them with `factory retros`.',
  stopped: 'The Retro is over and its Retrospector is being stopped; the next Retro starts only once that stop is confirmed.',
  cancelled: 'The Retro is over: nothing was published, no report was written and its Works stay eligible for the next Retro.',
  ended: 'This Retro already ended: a Retro that completed or failed never moves.',
  publishing:
    'This Retro already ended its investigation and recorded its result; some of its issues may already exist, so it is not cancelled. Its publication ends by itself, within its ceiling of attempts.',
};
/** What the operator does after `retro cancel`: what the command changed, or why nothing changed. */
function cancelStep(input: { retro_id: string }, after: { attempt: string | null } | null, reason: string | null): string {
  if (reason === 'RETRO_NOT_FOUND') return cancelSteps.notFound;
  if (reason === 'RETRO_ALREADY_ENDED') return `${cancelSteps.ended} ${cancelSteps.shown(input.retro_id)}`;
  if (reason === 'RETRO_PUBLISHING') return `${cancelSteps.publishing} ${cancelSteps.shown(input.retro_id)}`;
  return after?.attempt ? cancelSteps.stopped : cancelSteps.cancelled;
}

/** The receipt of `retro cancel`: the Retro as the command left it, or why nothing changed. */
function cancelReceipt(
  input: { request_id: string; retro_id: string },
  after: { state: RetroSummaryView['state']; code: string | null; attempt: string | null } | null,
  outcome: RetroCancelReceipt['outcome'],
  reason: string | null,
): RetroCancelReceipt {
  const nextStep = cancelStep(input, after, reason);
  return {
    kind: 'durable',
    request_id: input.request_id,
    operation: 'retro-cancel',
    retro_id: input.retro_id,
    outcome,
    reason,
    state: after?.state ?? null,
    code: after?.code ?? null,
    attempt: after?.attempt ?? null,
    nextStep,
  };
}

/**
 * `factory retro cancel <id>`: a Retro not yet finished (queued or investigating) ends as failed with `CANCELLED_BY_OPERATOR` in the commit
 * that records the receipt, so the intent is durable before the attempt is interrupted; a Retro that already ended is refused with its
 * reason. Nothing is published and every Work of it stays eligible.
 */
export async function acceptRetroCancel(
  session: Session,
  input: { request_id: string; operation: 'retro-cancel'; retro_id: string; origin: 'local-cli' },
  deps: { now: () => string; interrupt?: ((retro_id: string) => Promise<void>) | undefined },
): Promise<RetroCancelReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  const result = await acceptOnce(session, input, async tx => {
    const document = await tx.doc(retros, input.retro_id, null);
    const retro = document.retro;
    if (!retro) return cancelReceipt(input, null, 'not-applied', 'RETRO_NOT_FOUND');
    if (retro.state === 'publishing') return cancelReceipt(input, { state: retro.state, code: retro.code, attempt: null }, 'not-applied', 'RETRO_PUBLISHING');
    if (retro.state !== 'investigating' && retro.state !== 'queued')
      return cancelReceipt(input, { state: retro.state, code: retro.code, attempt: null }, 'not-applied', 'RETRO_ALREADY_ENDED');
    const attempt = attemptsOfDocument(document).find(item => !item.end)?.attempt ?? null;
    retro.state = 'failed';
    retro.code = retroCancelledByOperator;
    retro.endedAt = deps.now();
    return cancelReceipt(input, { state: retro.state, code: retro.code, attempt }, 'accepted', null);
  });
  // After the receipt: the answer never waits for the stop, which the environment may take long to confirm.
  if (result.kind === 'durable' && result.outcome === 'accepted' && result.attempt)
    void deps.interrupt?.(input.retro_id).catch(() => {
      // The cancellation is already recorded and acknowledged; a stop that fails is settled from the observation of the attempt.
    });
  return result;
}

/**
 * The Retro's own commands, wrapped around the installation's: `retro run <owner/repo>` and `retro cancel <id>` are accepted here,
 * `retros`/`retro <id>` and the Retro section of `status` are read here; every other operation and query belongs to the installation's own
 * tables.
 */
export function retroDesk(
  deps: {
    session: Session;
    reports?: RetroReports | undefined;
    interrupt?: ((retro_id: string) => Promise<void>) | undefined;
  } & RetroEnqueueDependencies,
) {
  const { session } = deps;
  async function withStatus(view: Awaited<ReturnType<Control['inspect']>>): Promise<Awaited<ReturnType<Control['inspect']>>> {
    if (!deps.options || !deps.options.repositories.some(repository => retroActiveFor(deps.options, repository))) return view;
    return { ...(view as ControlStatus), retro: retroStatusView(await readRetros(session), deps.options) };
  }
  return {
    async inspect(query: ControlQuery, inner: Control['inspect']): ReturnType<Control['inspect']> {
      if (query.kind === 'retros') return retroListView(await readRetros(session));
      if (query.kind === 'retro') return retroDetailView(await readRetros(session), query.retro_id, deps.reports, query.reportOffset);
      const view = await inner(query);
      return query.kind === 'status' ? withStatus(view) : view;
    },
    async accept(input: ControlInput, inner: Control['accept']): ReturnType<Control['accept']> {
      if (input.operation === 'retro-cancel') {
        const parsed = retroCancelRequest.safeParse(input);
        return parsed.success ? acceptRetroCancel(session, parsed.data, deps) : { kind: 'refused' as const, code: 'INVALID_COMMAND' };
      }
      if (input.operation !== 'retro-run') return inner(input);
      const parsed = retroRunRequest.safeParse(input);
      return parsed.success ? acceptRetroRun(session, parsed.data, deps) : { kind: 'refused' as const, code: 'INVALID_COMMAND' };
    },
  };
}

/** The Retro section of `status`: for each served repository, its latest Retro with its result and when the next one is due. */
export function retroStatusView(records: readonly RetroRecord[], options: RetroOptions): RetroStatusView {
  return {
    repositories: options.repositories
      .filter(repository => retroActiveFor(options, repository))
      .map(repository => {
        const ofRepository = retrosOf(records, repository);
        const last = ofRepository.at(-1) ?? null;
        const nextDue = retroNextDueAt(options.settings.everyDays, lastStartedAtOf(ofRepository));
        return {
          repository,
          last: last
            ? {
                retro_id: last.retro_id,
                state: last.state,
                code: last.code,
                publishingHold: last.publishingHold,
                reportCode: last.reportCode ?? null,
                registeredAt: last.registeredAt,
                startedAt: last.startedAt,
                endedAt: last.endedAt,
              }
            : null,
          nextDueAt: nextDue === null ? null : new Date(nextDue).toISOString(),
        };
      }),
  };
}

/** The cost of the installation's Retros as `factory usage` shows it: the Retrospector is no Work's role, so it never enters a Work's total. */
export function retroUsageView(documents: readonly RetroDocument[]) {
  const items = documents.flatMap(document =>
    document.retro
      ? [{ retro_id: document.retro.retro_id, repository: document.retro.repository, state: document.retro.state, usd: document.retro.costUsd }]
      : [],
  );
  const measured = items.filter(item => item.usd !== null);
  return {
    state:
      items.length === 0
        ? ('none' as const)
        : measured.length === items.length
          ? ('measured' as const)
          : measured.length
            ? ('partial' as const)
            : ('unavailable' as const),
    usd: measured.length ? measured.reduce((total, item) => total + (item.usd ?? 0), 0) : null,
    count: items.length,
    items,
    note: 'The Retrospector is not a role of any Work: its cost is read from the session of each attempt, never summed into a Work.',
  };
}

/** The release that ran the Retro: the latest attempt's, or the one-attempt shape of an older document. */
const releaseOf = (document: Readonly<RetroDocument>): string | null =>
  document.attempts?.at(-1)?.release ?? (document as Readonly<RetroDocument & { attempt?: RetroAttempt | null }>).attempt?.release ?? null;

/** In a completion commit: a Retro that leaves a report has it stored after the commit, never inside the transaction. */
function leaveReportPending(document: RetroDocument): void {
  if (document.retro && retroHasReport(document.retro)) document.reportState = { state: 'pending', code: null, at: null };
}

/** The code of a store refusal the Operator reads: the store's own stable code, or the generic one. */
const reportFailureCode = (error: unknown): string =>
  error instanceof Error && /^RETRO_REPORT_[A-Z_]{1,48}$/.test(error.message) ? error.message : retroReportWriteFailed;

/**
 * Stores the report of one completed Retro whose report is pending or failed, OUTSIDE any transaction, then records in one commit that
 * it is `written`, or `failed` with the code and instant the Operator reads; a failed one is tried again by a later pass.
 */
export async function storeRetroReport(session: Session, reports: RetroReports, retro_id: string, at: string): Promise<void> {
  const document = await readRetroDocument(session, retro_id);
  const state = document?.reportState?.state;
  if (!document?.retro || !retroHasReport(document.retro) || (state !== 'pending' && state !== 'failed')) return;
  const text = retroReportTextOf(document.retro, releaseOf(document));
  const outcome: RetroReportState = await reports.write(retro_id, text).then(
    () => ({ state: 'written' as const, code: null, at }),
    (error: unknown) => ({ state: 'failed' as const, code: reportFailureCode(error), at }),
  );
  await session.commit(async tx => {
    const current = await tx.doc(retros, retro_id, null);
    if (!current.retro || (current.reportState?.state !== 'pending' && current.reportState?.state !== 'failed')) return;
    current.reportState = outcome;
  }, BACKGROUND_CONTEXT);
}

/** One pass over the completed Retros whose report is still pending or failed: each is stored, in arrival order. */
export async function storePendingRetroReports(session: Session, reports: RetroReports, at: string): Promise<void> {
  for (const document of await readRetroDocuments(session)) {
    const state = document.reportState?.state;
    if (state === 'pending' || state === 'failed')
      await storeRetroReport(session, reports, document.retro!.retro_id, at).catch(() => {
        // The refusal is recorded as `failed` with its code in the document; a later pass tries the report again.
      });
  }
}

/** Removes the reports past the Work details retention, keeping the last report of each repository; returns the identities removed. */
export async function sweepRetroReports(session: Session, reports: RetroReports, input: { days: number; nowMs: number }): Promise<string[]> {
  // The durable record first: an installation with no Retro that leaves a report never touches the report directory.
  const reported = (await readRetros(session)).filter(retro => retroHasReport(retro));
  if (!reported.length) return [];
  const existing = new Set(await reports.list());
  const records = reported
    .filter(retro => existing.has(retro.retro_id))
    .map(retro => ({
      retro_id: retro.retro_id,
      repository: retro.repository,
      sequence: retro.sequence,
      atMs: Date.parse(retro.endedAt ?? retro.startedAt ?? retro.registeredAt),
    }));
  const remove = retroReportsToRemove(records, input);
  for (const retro_id of remove) await reports.remove(retro_id).catch(() => 'failed' as const);
  return remove;
}

/** One Retro as the views show it: its facts and its Candidates without their text, which only the stored report carries. */
const summaryOf = (retro: RetroRecord): RetroSummaryView => ({
  ...retro,
  leavesReport: retroHasReport(retro),
  candidateCounts: retroReportCandidateCounts({ candidates: retro.candidates, rejected: retro.rejectedCandidates }),
  candidates: retro.candidates.map(({ text: _text, ...candidate }): RetroSummaryCandidate => candidate),
});

/** The Retros as `factory retros` lists them, in arrival order: never the report, which only `factory retro <id>` reads. */
export function retroListView(records: readonly RetroRecord[]): RetrosView {
  const sorted = [...records].sort((a, b) => a.sequence - b.sequence);
  return {
    kind: 'retros',
    scope: 'installation',
    retros: sorted.map(summaryOf),
    nextStep: records.length
      ? 'Inspect one with `factory retro <id>`.'
      : 'No Retro was registered yet: with the `retro` block in the Factory definition, the schedule registers one when a repository is due, and `factory retro run <owner/repo>` queues one now.',
  };
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** The share of one frame the facts of a Retro may take before its Candidates are left to the report. */
const retroFactsBudgetBytes = Math.floor(viewBudgetBytes / 2);
/** What the view keeps free beside the measured frame, for the page fields that change after measuring. */
const retroPageMarginBytes = 1024;

/**
 * The facts of one Retro bounded to its share of the frame: the Candidates are kept in order while they fit, then the rejected
 * Candidates; the ones left out are counted, since the stored report still carries every one of them. Each item is measured once.
 */
function boundedFacts(retro: RetroSummaryView): { facts: RetroSummaryView; omitted: { candidates: number; rejectedCandidates: number } | null } {
  let used = sizeOf({ ...retro, candidates: [], rejectedCandidates: [] });
  const fitting = <T>(items: readonly T[]): T[] => {
    const kept: T[] = [];
    for (const item of items) {
      const size = sizeOf(item) + 1;
      if (used + size > retroFactsBudgetBytes) break;
      used += size;
      kept.push(item);
    }
    return kept;
  };
  const candidates = fitting(retro.candidates);
  const rejectedCandidates = candidates.length === retro.candidates.length ? fitting(retro.rejectedCandidates) : [];
  const omitted = {
    candidates: retro.candidates.length - candidates.length,
    rejectedCandidates: retro.rejectedCandidates.length - rejectedCandidates.length,
  };
  return { facts: { ...retro, candidates, rejectedCandidates }, omitted: omitted.candidates || omitted.rejectedCandidates ? omitted : null };
}

/**
 * One Retro by identity as `factory retro <id>` shows it, bounded to one frame: its facts, and the page of its stored report that starts
 * at `reportOffset`; when the report goes on, `nextStep` names the command that reads the next page. Or the absence of one with that
 * identity.
 */
export async function retroDetailView(
  records: readonly RetroRecord[],
  retro_id: string,
  reports?: RetroReports | undefined,
  reportOffset = 0,
): Promise<RetroView> {
  const retro = records.find(record => record.retro_id === retro_id);
  if (!retro) return { kind: 'retro-not-found', retro_id, nextStep: 'No Retro with this identity; list them with `factory retros`.' };
  const { facts, omitted } = boundedFacts(summaryOf(retro));
  const stored = reports && retroHasReport(retro) ? await reports.read(retro_id) : null;
  if (stored === null) return { kind: 'retro', retro: { ...facts, report: null, reportPage: null }, nextStep: null, omitted };
  const nextStepOf = (offset: number) => `Read the rest of the report with \`factory retro ${retro_id} --offset ${offset}\`.`;
  const frame: RetroView = {
    kind: 'retro',
    retro: { ...facts, report: '', reportPage: { offset: stored.length, length: stored.length, nextOffset: stored.length } },
    nextStep: nextStepOf(stored.length),
    omitted,
  };
  const page = retroReportSlice(stored, reportOffset, viewBudgetBytes - sizeOf(frame) - retroPageMarginBytes);
  return {
    kind: 'retro',
    retro: { ...facts, report: page.text, reportPage: { offset: page.offset, length: page.length, nextOffset: page.nextOffset } },
    nextStep: page.nextOffset === null ? null : nextStepOf(page.nextOffset),
    omitted,
  };
}

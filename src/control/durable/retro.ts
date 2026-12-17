import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily } from '@earendil-works/pi-durable';
import { z } from 'zod';
import { ticketLabel } from '../rules/admission.js';
import { availableOf } from '../rules/budget.js';
import { executionsOf } from '../rules/executions.js';
import { difficultWorkSignals, retroEligible, retroEnabled, retroOutputs, retroSettlement, retroWorkPasses, type RetroWorkFacts } from '../rules/retro.js';
import { retroNextDueAt } from '../rules/retro-schedule.js';
import { retroPublicationPlan } from '../rules/retro-publication.js';
import type { RetroCandidateRejection, RetroCandidateView as RetroResultCandidate, RetroWorkResult } from '../rules/retro-result.js';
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
  RetroOptions,
  RetroRepositoryOutput,
  RetroStatusView,
  RetroSummaryView,
  RetroView,
  RetroWorkView,
  RetrosView,
} from '../types.js';
import type { InvestigationIntent } from '../../sandbox/index.js';
import { requestIn } from './documents.js';
import { readWorks, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The Retro as the factory records it: one document per Retro, the installation-wide index of them, and the reading of both. Every rule
// about WHICH Works a Retro takes is in rules/retro.ts; here the facts of each Work are taken from its record, a Retro enters the queue in
// ONE commit (idempotent by the identity of the operator's request), it starts in another commit that settles its Works, and the
// Retrospector's one attempt and its result are recorded on top of it.

/** The Retrospector's one attempt of a Retro: the Control records the intent before the environment exists, then the invocation. */
export type RetroAttempt = {
  attempt: string;
  startedAt: string;
  environment: InvestigationIntent & { invocation?: string };
  /** The pack the session runs, as the activation reported it (operator metadata). */
  skillPack: { id: string; version: string; manifestSha256: string } | null;
};
/** What the session of the attempt cost, read from the file the Harness left: never reported by the agent. */
export type RetroUsageRecord = { state: 'measured' | 'unavailable'; usd: number | null; code: string | null };

/** The publication of a Retro still `publishing`: its latest hold, the attempts already made and when the next one may run. */
export type RetroPublishing = {
  hold?: { code: string; at: string } | null;
  /** How many publication attempts the Retro already had; the ceiling ends it. */
  attempts?: number;
  /** The instant (ISO) the next attempt may run; absent: the next pass. */
  nextAttemptAt?: string | null;
};
/** One Retro as it is recorded: what the Operator reads, the attempt of its Retrospector and the cost of that session. */
export type RetroDocument = {
  retro: RetroSummaryView | null;
  attempt?: RetroAttempt | null;
  usage?: RetroUsageRecord | null;
  publishing?: RetroPublishing | null;
};
export type RetroRecord = RetroSummaryView;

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

/** One recorded Candidate as this release reads it: its identity and publication default when an older record lacked them. */
const normalizedCandidate = (candidate: RetroCandidateView): RetroCandidateView => ({
  ...candidate,
  candidate_id: candidate.candidate_id ?? '',
  publication: candidate.publication ?? null,
});
/** A record written before the queue has no `startedAt`: its registration is the start it knew. */
const startedAtOf = (retro: RetroSummaryView): string | null => (retro.startedAt === undefined ? retro.registeredAt : retro.startedAt);
/** The hold of the publication as the view shows it: the latest hold of a publishing Retro, null otherwise. */
const publishingHoldOf = (document: Readonly<RetroDocument>): RetroSummaryView['publishingHold'] => document.publishing?.hold ?? null;

/** A Retro document as this release reads it: a field an older document did not record is its default, never a guess. */
const normalized = (document: Readonly<RetroDocument> | null | undefined): RetroDocument | null =>
  document?.retro
    ? {
        retro: {
          ...document.retro,
          publishingHold: publishingHoldOf(document),
          rejectedCandidates: document.retro.rejectedCandidates ?? [],
          startedAt: startedAtOf(document.retro),
          endedAt: document.retro.endedAt ?? null,
          costUsd: document.retro.costUsd ?? null,
          candidates: (document.retro.candidates ?? []).map(normalizedCandidate),
          works: document.retro.works.map(work => ({ ...work, state: work.state ?? null, reference: work.reference ?? null })),
        },
        attempt: document.attempt ?? null,
        usage: document.usage ?? null,
        publishing: document.publishing ?? null,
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
/** Whether a repository has a Retro: at least one of its outputs is on and available. */
export function retroActiveFor(options: RetroOptions | undefined, repository: string): boolean {
  return retroEnabled(retroAvailableOutputs(options, repository));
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
function appendQueuedRetro(index: RetroIndexRecord, repository: string, registeredAt: string): RetroSummaryView {
  const record: RetroSummaryView = {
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
    return record;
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
      const chosen: RetroWorkView[] = settlement.chosen.map(work => ({
        work_id: work.work_id,
        ticket: work.ticket,
        signals: difficultWorkSignals(work),
        costUsd: work.costUsd,
        state: null,
        reference: null,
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
 * The Retrospector's attempt as the Control records it BEFORE the environment starts, with the pack the activation reported. Only a Retro
 * `investigating` without an attempt takes one: an attempt is never started twice for the same Retro.
 */
export async function startRetroAttempt(
  session: Session,
  retro_id: string,
  attempt: Omit<RetroAttempt, 'skillPack'> & { skillPack: RetroAttempt['skillPack'] },
): Promise<boolean> {
  return session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro || document.retro.state !== 'investigating' || document.attempt) return false;
    document.attempt = attempt;
    return true;
  }, BACKGROUND_CONTEXT);
}

/** The pack the session of the attempt runs, as the activation reported it (operator metadata; absent when the activation never came). */
export async function recordRetroPack(session: Session, retro_id: string, skillPack: NonNullable<RetroAttempt['skillPack']>): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (document.attempt) document.attempt.skillPack = skillPack;
  }, BACKGROUND_CONTEXT);
}

/** The invocation the environment gave the attempt, recorded once it is open (a start whose outcome was never recorded keeps none). */
export async function recordRetroInvocation(session: Session, retro_id: string, invocation: string): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (document.attempt && !document.attempt.environment.invocation) document.attempt.environment = { ...document.attempt.environment, invocation };
  }, BACKGROUND_CONTEXT);
}

/**
 * The Retrospector's result, recorded in ONE commit: the state of every handed Work, the Candidates in the order it gave them, each with
 * its identity and where its publication stands, and the ones that fell alone with the reason. A handed Work passes only when its state
 * passes (`investigated` or `addressed`); `not-reached` stays eligible. The repository's eligible Works that are not difficult pass in the
 * first completed Retro after their closure, so they pass here too. With repository Candidates to publish the Retro stays `publishing`
 * until they are resolved; otherwise it completes. `tickets` is `retro.tickets`, the ceiling of Tickets the Retro creates.
 */
export async function recordRetroResult(
  session: Session,
  retro_id: string,
  result: {
    works: readonly RetroWorkResult[];
    candidates: readonly RetroResultCandidate[];
    rejected: readonly RetroCandidateRejection[];
  },
  at: string,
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
    document.retro.endedAt = at;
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

/** What the Retrospector's session cost, recorded once its file stopped growing (null: not measurable, never a zero). */
export async function recordRetroUsage(session: Session, retro_id: string, usage: RetroUsageRecord): Promise<void> {
  await session.commit(async tx => {
    const document = await tx.doc(retros, retro_id, null);
    if (!document.retro) return;
    document.usage = usage;
    document.retro.costUsd = usage.usd;
  }, BACKGROUND_CONTEXT);
}

/** The `retro-run` request as the controller accepts it: the identity, the repository as the operator typed it and the origin. */
const retroRunRequest = z.strictObject({
  request_id: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
  operation: z.literal('retro-run'),
  repository: z.string().regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/),
  origin: z.literal('local-cli'),
});

/**
 * The Retro's own commands, wrapped around the installation's: `retro run <owner/repo>` is registered here and `retros`/`retro <id>` are
 * read here; the Retro section of `status` is read here too; every other operation and query belongs to the installation's own tables.
 */
export function retroDesk(deps: { session: Session } & RetroEnqueueDependencies) {
  const { session } = deps;
  async function withStatus(view: Awaited<ReturnType<Control['inspect']>>): Promise<Awaited<ReturnType<Control['inspect']>>> {
    if (!deps.options || !deps.options.repositories.some(repository => retroActiveFor(deps.options, repository))) return view;
    return { ...(view as ControlStatus), retro: retroStatusView(await readRetros(session), deps.options) };
  }
  return {
    async inspect(query: ControlQuery, inner: Control['inspect']): ReturnType<Control['inspect']> {
      if (query.kind === 'retros') return retroListView(await readRetros(session));
      if (query.kind === 'retro') return retroDetailView(await readRetros(session), query.retro_id);
      const view = await inner(query);
      return query.kind === 'status' ? withStatus(view) : view;
    },
    async accept(input: ControlInput, inner: Control['accept']): ReturnType<Control['accept']> {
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

/** The Retros as `factory retros` lists them, in arrival order. */
export function retroListView(records: readonly RetroRecord[]): RetrosView {
  return {
    kind: 'retros',
    scope: 'installation',
    retros: [...records].sort((a, b) => a.sequence - b.sequence),
    nextStep: records.length
      ? 'Inspect one with `factory retro <id>`.'
      : 'No Retro was registered yet: with the `retro` block in the Factory definition, the schedule registers one when a repository is due, and `factory retro run <owner/repo>` queues one now.',
  };
}

/** One Retro by identity, or the absence of one with that identity. */
export function retroDetailView(records: readonly RetroRecord[], retro_id: string): RetroView {
  const retro = records.find(record => record.retro_id === retro_id);
  return retro ? { kind: 'retro', retro } : { kind: 'retro-not-found', retro_id, nextStep: 'No Retro with this identity; list them with `factory retros`.' };
}

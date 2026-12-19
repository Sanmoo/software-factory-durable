import { impediment } from '../rules/impediment-owner.js';
import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { GitHubTicketRef, JiraTicketRef, TicketRef } from '../../issue-tracker/index.js';
import type { StackSupportObservation } from '../../code-repository/index.js';
import type { EnvironmentDeclarationObservation } from '../../contracts/index.js';
import { definitionRemovalImpeded } from '../rules/definition-removal.js';
import { environmentImpedimentCodes, environmentNotEvaluated, environmentOutcome } from '../rules/environment.js';
import type {
  ControlInput,
  ControlReceipt,
  DependencyEvaluation,
  ForgottenWork,
  Impediment,
  JiraAuthorizationEvidence,
  WorkClaim,
  WorkEnvironment,
} from '../types.js';
import { installationPaused, ticketKey } from '../rules/admission.js';
import { claimBody } from '../rules/claims.js';
import { initialBudget } from '../rules/budget.js';
import { relabelCycleDecision } from '../rules/cycles.js';
import type { NewCycleRefusalCode } from '../rules/new-cycle.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import {
  dependencyImpedimentCodes,
  dependencyImpediments,
  deliveriesOwed,
  ownCycleFor,
  stackBase,
  publishedOverTrunk,
  stackedBase,
  type BaseFacts,
  type DeliveryInBase,
  type OwnCycle,
  type OwnCycleFacts,
  type StackBase,
  type StackPlace,
  type StackDependencies,
} from '../rules/dependencies.js';
import { readyForHumanReview } from '../rules/readiness.js';
import { stackStopImpediment } from '../rules/stack-stops.js';
import type { Session } from './store.js';
import { installationIn, requestIn } from './documents.js';
import {
  allOf,
  createWork,
  guardedChange,
  loadWork,
  openCurrentWork,
  readTicketIndex,
  readWork,
  readWorks,
  ticketIndexIn,
  workExists,
  type WorkRecord,
} from './work-record.js';

/**
 * Every request whose input carries operator text (answer, update-scope, authorize-readiness) is linked to its Work in the SAME commit as
 * the request, whatever its outcome (accepted or not-applied), so `forget` erases all of them. Kept on the Work record (an optional field of
 * `factory.work`: no new document kind).
 */
export async function linkRequest(tx: Parameters<Parameters<Session['commit']>[0]>[0], work_id: string, request_id: string) {
  const work = await loadWork(tx, work_id);
  if (!work) return;
  const linked = work.contentRequests ?? [];
  if (!linked.includes(request_id)) work.contentRequests = [...linked, request_id];
}

export type AdmissionEvidence = GitHubAdmissionEvidence | JiraAdmissionEvidence;
/**
 * A Jira Card re-read by ID and decided eligible with the current configuration immediately before the commit, so no stale listing admits it.
 * `repository.repositoryId` is the destination's GitHub identity (observed by the GitHub polling of that repository), never a Jira fact.
 */
export type JiraAdmissionEvidence = {
  ticket: JiraTicketRef;
  repository: { repository: string; repositoryId: number; base: string };
  observedAt: string;
  authorization: JiraAuthorizationEvidence;
  environment?: EnvironmentDeclarationObservation;
};
export type GitHubAdmissionEvidence = {
  ticket: GitHubTicketRef;
  repository: { repository: string; repositoryId: number; base: string };
  observedAt: string;
  label: { id: number; name: string };
  publication: { observedAt: string; limitations: string[] };
  /** The read of the `.factory/` directory at the base tip made by the polling round that admits the Work (always present there).
   * Absent only for callers that read no declaration (tests); such a Work has no `environment` and is never gated by it. */
  environment?: EnvironmentDeclarationObservation;
};
export type AdmissionResult =
  | { kind: 'admitted'; work_id: string; sequence: number }
  | { kind: 'existing'; work_id: string }
  | { kind: 'paused' }
  /** The label back on a Ticket whose cycle ended did not start the next one: the ended cycle still holds it, for these reasons. */
  | { kind: 'refused'; work_id: string; codes: NewCycleRefusalCode[] };

export async function initialize(session: Session) {
  await session.commit(async tx => {
    await installationIn(tx);
    await ticketIndexIn(tx);
  }, BACKGROUND_CONTEXT);
}

/** Replaced by the first Dependency evaluation of the same polling round, whatever the tracker. */
const admissionImpediments = (admittedAt: string): Impediment[] => [
  impediment({
    code: 'DEPENDENCIES_NOT_EVALUATED',
    scope: 'work',
    since: admittedAt,
    nextStep: 'The Dependency evaluation must complete before any dispatch; the next polling round evaluates it.',
  }),
];

/** Ticket 44: the outcome of the environment declaration read in the admitting round (null when the caller read none). */
function admissionEnvironment(evidence: AdmissionEvidence, work_id: string, admittedAt: string) {
  const initial = evidence.environment ? environmentNotEvaluated(admittedAt) : null;
  return initial && evidence.environment
    ? environmentOutcome(initial.environment, evidence.environment, {
        workId: work_id,
        repository: evidence.repository.repository,
        base: evidence.repository.base,
        at: admittedAt,
      })
    : null;
}

/** The authorization recorded at admission, from the Card re-read by ID (Jira) or from the GitHub polling read. */
function admissionAuthorization(jira: JiraAdmissionEvidence | null, github: GitHubAdmissionEvidence | null): WorkRecord['authorization'] {
  return jira
    ? {
        state: 'authorized',
        observedAt: jira.observedAt,
        ...structuredClone(jira.authorization),
        tracking:
          'Authorization recorded at admission from the Card re-read by ID; later reads of the entry label track it. Absence from a listing is never treated as withdrawal.',
      }
    : {
        state: 'authorized',
        source: 'github-rest',
        observedAt: github!.observedAt,
        basis: { repositoryConfigured: true, issueState: 'open', label: github!.label },
        publication: {
          observedAt: github!.publication.observedAt,
          completeness: 'complete',
          associatedPullRequests: 0,
          limitations: github!.publication.limitations,
        },
        tracking:
          'Authorization recorded at admission. While the Work is open, complete reads of the Ticket that find it closed or without the label in a row cancel it; absence from a listing is never treated as withdrawal.',
      };
}

/**
 * Inside the admission commit, the Ticket's current cycle: the cycle that answers for the label (`existing`; a forgotten one has no record,
 * and only `factory new` follows it), an ended one whose label back is refused (the reasons recorded on it), or the predecessor of the new cycle.
 */
async function endedCycle(
  tx: Parameters<Parameters<Session['commit']>[0]>[0],
  entry: { current: string; previous: string[] } | undefined,
): Promise<
  | Extract<AdmissionResult, { kind: 'existing' | 'refused' }>
  | { kind: 'admit'; predecessor: WorkRecord | null; predecessorId: string | null; cycle: number; previous: string[] }
> {
  if (!entry) return { kind: 'admit', predecessor: null, predecessorId: null, cycle: 1, previous: [] };
  const work_id = entry.current;
  const current = await loadWork(tx, work_id);
  if (!current) return { kind: 'existing', work_id };
  const decision = relabelOf(current);
  if (decision.kind === 'current') return { kind: 'existing', work_id };
  if (decision.kind === 'accept')
    return { kind: 'admit', predecessor: current, predecessorId: work_id, cycle: current.cycle + 1, previous: [...entry.previous, work_id] };
  if (current.newCycleRefusal?.codes.join() !== decision.codes.join()) current.newCycleRefusal = { codes: decision.codes, since: new Date().toISOString() };
  return { kind: 'refused', work_id, codes: decision.codes };
}
type PollingOrigin = 'github-polling' | 'jira-polling';
/** What the label on the Ticket asks of its current cycle. */
const relabelOf = (current: WorkRecord) => relabelCycleDecision(current, ownPullRequestOf(current) !== null);
/** The first event of an admitted Work: its admission, or the cycle that follows an ended one. */
function admissionEvent(
  predecessor: WorkRecord | null,
  at: { at: string; origin: PollingOrigin; sequence: number; cycle: number },
): WorkRecord['history'][number] {
  if (!predecessor) return { at: at.at, event: 'admitted', origin: at.origin, sequence: at.sequence };
  return { at: at.at, event: 'cycle-created', origin: at.origin, detail: `label:predecessor:${predecessor.work_id}:cycle:${at.cycle}` };
}
/** The ended cycle once its successor is admitted: nothing refuses the Ticket any more. */
function succeeded(predecessor: WorkRecord | null, work_id: string, origin: PollingOrigin, at: string) {
  if (!predecessor) return;
  predecessor.newCycleRefusal = null;
  predecessor.history.push({ at, event: 'successor-created', origin, detail: `label:${work_id}` });
}

/**
 * The Work's only Claim, intended in the commit that creates the Work: a restart or another polling cycle never records another, and a new
 * cycle is a new Work with its own.
 */
export function newClaim(authorization: WorkRecord['authorization'], at: string): WorkClaim {
  return {
    claimId: randomUUID(),
    body: claimBody({ authorization }),
    recordedAt: at,
    publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
  };
}

/**
 * Admit-Work transaction (spec §3.4): absence of a current cycle in the index, the global pause, the Work record, the index entry and the
 * admission sequence are read and written in ONE real Session commit. Concurrent or repeated callers serialise on Pi Durable's commit line.
 */
export async function admitTicket(
  session: Session,
  evidence: AdmissionEvidence,
  /** Configured limits of the repository, captured with the Work (spec §4.4); later configuration changes never alter them. */
  limits: { correctionLimit?: number | undefined; recoveryLimit?: number | undefined } = {},
): Promise<AdmissionResult> {
  const key = ticketKey(evidence.ticket);
  return session.commit(async tx => {
    const index = await ticketIndexIn(tx);
    const existing = index.tickets[key];
    const before = await endedCycle(tx, existing);
    // Polling holds a paused installation before this commit; a pause committed meanwhile admits nothing, and a refusal admits nothing either.
    if (before.kind !== 'admit') return before;
    if (installationPaused(await installationIn(tx))) return { kind: 'paused' as const };
    const { predecessor, cycle, previous } = before;
    const work_id = randomUUID();
    const sequence = index.admissionSequence + 1;
    const admittedAt = new Date().toISOString();
    const jira = evidence.ticket.tracker === 'jira' ? (evidence as JiraAdmissionEvidence) : null;
    const github = jira ? null : (evidence as GitHubAdmissionEvidence);
    const origin = jira ? ('jira-polling' as const) : ('github-polling' as const);
    // Replaced by the first Dependency evaluation of the same polling round; a crash in between keeps the Work held.
    const impediments = admissionImpediments(admittedAt);
    // Ticket 44: the environment declaration read at the base tip in the same round, pinned with the Work (or the impediment saying why not).
    const outcome = admissionEnvironment(evidence, work_id, admittedAt);
    if (outcome?.impediment) impediments.push(outcome.impediment);
    const authorization = admissionAuthorization(jira, github);
    await createWork(tx, {
      work_id,
      cycle,
      predecessor: before.predecessorId,
      ticket: evidence.ticket,
      repository: evidence.repository,
      result: 'open',
      authorization,
      queue: { category: 'normal', sequence, pending: true },
      impediments,
      dependencies: { latest: null, lastComplete: null },
      execution: null,
      branch: null,
      pullRequest: null,
      previousExecutions: [],
      questions: [],
      inputs: { cursor: null },
      admittedAt,
      budget: initialBudget(limits, evidence.repository.repository, admittedAt),
      correction: null,
      pendingRecovery: null,
      history: [
        admissionEvent(predecessor, { at: admittedAt, origin, sequence, cycle }),
        ...(outcome?.event ? [{ at: admittedAt, event: 'environment-evaluated' as const, origin, detail: outcome.event }] : []),
      ],
      ...(outcome ? { environment: outcome.environment } : {}),
      claim: newClaim(authorization, admittedAt),
    });
    index.admissionSequence = sequence;
    index.tickets[key] = { current: work_id, previous };
    index.memory = {
      ...(index.memory ?? {}),
      [key]: { cycles: [...(index.memory?.[key]?.cycles ?? []), { work_id, cycle, result: 'open', mergeConfirmed: false }] },
    };
    succeeded(predecessor, work_id, origin, admittedAt);
    index.order.push(work_id);
    return { kind: 'admitted' as const, work_id, sequence };
  }, BACKGROUND_CONTEXT);
}

/**
 * Open Works of one repository with their own pull request published and no pending queue work, by admission sequence, minus the ones the
 * definition in force no longer serves: their place waits for the definition to serve them again.
 */
export async function publishedWorks(session: Session, repositoryId: number): Promise<WorkRecord[]> {
  return (await readWorks(session)).filter(
    work =>
      work.repository.repositoryId === repositoryId &&
      work.result === 'open' &&
      !work.queue.pending &&
      work.publication?.state === 'published' &&
      !definitionRemovalImpeded(work),
  );
}

/**
 * Open Works with pending queue work of one repository (by immutable id), FIFO by admission sequence, minus the ones the definition in force no
 * longer serves: nothing of them is read while their Impediment lasts.
 */
export async function pendingWorks(session: Session, repositoryId: number): Promise<WorkRecord[]> {
  return (await readWorks(session)).filter(
    work => work.repository.repositoryId === repositoryId && work.result === 'open' && work.queue.pending && !definitionRemovalImpeded(work),
  );
}

/**
 * Local facts of Dependencies that are Factory Tickets, by index key. Sources: the index (current/previous cycles), the
 * explicit minimal memory written with each admission (kept even if an index entry or Work record disappears) and the Work records.
 * Classification itself is the pure `ownCycleFor`: indexed or remembered is own, never external; no record and no memory is 'missing'.
 */
export async function ownCycles(session: Session, tickets: string[]): Promise<Record<string, OwnCycleFacts>> {
  const index = await readTicketIndex(session);
  const result: Record<string, OwnCycleFacts> = {};
  for (const ticket of new Set(tickets)) {
    const entry = index?.tickets[ticket],
      remembered = index?.memory?.[ticket]?.cycles;
    if (!entry && !remembered) continue;
    const records: Record<string, OwnCycle | undefined> = {};
    for (const id of new Set([...(entry ? [entry.current, ...entry.previous] : []), ...(remembered ?? []).map(item => item.work_id)])) {
      const work = await readWork(session, id);
      // Ticket 17 produces delivery: `delivered` only with the confirmed merge of the cycle's own pull request recorded in the same commit.
      if (work)
        records[id] = {
          work_id: id,
          cycle: work.cycle,
          result: work.result,
          mergeConfirmed: work.result === 'delivered' && work.delivery?.state === 'delivered' && Boolean(work.delivery.merge),
        };
    }
    const facts = ownCycleFor({ ...(entry ? { indexed: entry } : {}), ...(remembered ? { memory: remembered } : {}), records });
    if (facts) result[ticket] = facts;
  }
  return result;
}

/**
 * What the Factory knows of each pending own direct Dependency's Work, by work_id, and of every Work below it in its pile: Base candidates.
 * shortcut: a pile deeper than 64 Works is read only that far (it then makes no single pile); raise it if specs grow that long.
 */
async function baseFacts(session: Session, blockers: StackDependencies['blockers']): Promise<Record<string, BaseFacts>> {
  const bases: Record<string, BaseFacts> = {};
  const queue = blockers.filter(item => !item.satisfied && item.work_id).map(item => item.work_id!);
  for (let read = 0; queue.length && read < 64; read++) {
    const work_id = queue.shift()!;
    if (bases[work_id]) continue;
    const base = await readWork(session, work_id);
    if (!base) continue;
    bases[work_id] = baseFactsOf(base);
    if (bases[work_id].below) queue.push(bases[work_id].below);
  }
  return bases;
}
const baseFactsOf = (base: WorkRecord): BaseFacts => {
  const pull = base.publication?.state === 'published' ? base.publication.pullRequest : null;
  return {
    repositoryId: base.repository.repositoryId,
    open: base.result === 'open',
    delivered: base.result === 'delivered' && Boolean(base.delivery?.merge),
    branch: base.branch ?? null,
    pullRequest: pull ? { number: pull.number, branch: pull.headRef } : null,
    ready: Boolean(base.readiness && readyForHumanReview(base.readiness)),
    below: stackedBase(base),
  };
};
/** The branch each of the Work's Executions started over, oldest first, or null where it started over the trunk. */
const startedOver = (work: WorkRecord): (string | null)[] =>
  [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].map(execution =>
    execution.request.base === work.repository.base ? null : execution.request.base,
  );
/** The branches, other than the trunk, the Work's Executions started over: it started stacked over each. */
const stackedStarts = (work: WorkRecord): string[] => startedOver(work).filter(base => base !== null);
/** Whether the Work's last Execution started over another branch than the trunk: it started stacked. */
const startedStacked = (work: WorkRecord): boolean => (startedOver(work).at(-1) ?? null) !== null;

/**
 * The Base a Work may start stacked over now, the delivered Base that released it, or why it did not stack (the pure `stackBase` over the
 * Work records), in a repository with `stackedPullRequests` on; null when nothing is pending. Before the Work's first start stacked, GitHub
 * must offer native stacks in the repository (`support`, read only then; undefined when no reader is composed): without them the Work waits for the merge.
 */
export async function stackBaseFor(
  session: Session,
  work_id: string,
  result: StackDependencies,
  support: () => Promise<StackSupportObservation | undefined>,
  contains?: CommitContainment,
): Promise<StackPlace | null> {
  const work = await readWork(session, work_id);
  if (!work) return null;
  const target = {
    repositoryId: work.repository.repositoryId,
    started: startedStacked(work),
    startedOver: stackedStarts(work),
    published: publishedOverTrunk(work),
    joined: work.stack?.stack != null,
    pileNotMoved: work.stackStop?.cause === 'pile-not-moved',
  };
  return stackOver(session, target, result, support, contains);
}
/** Dependencies named by their index key are linked to their Ticket's current Work, as own; unfound ones stay external. */
async function withOwnWorks(session: Session, blockers: StackDependencies['blockers']): Promise<StackDependencies['blockers']> {
  if (!blockers.some(item => item.ticket && !item.work_id)) return blockers;
  const index = await readTicketIndex(session);
  return blockers.map(item => {
    const current = item.ticket && !item.work_id ? index?.tickets[item.ticket]?.current : undefined;
    return current ? { ...item, work_id: current, classification: 'own' as const } : item;
  });
}
/** Native stacks are read only before a first start stacked or a first join: a release follows either, read before it. */
const stacksSeen = (target: { started: boolean; joined: boolean }) => target.started || target.joined;
/**
 * Whether `ref` (a branch or a commit) holds `commit` on the trunk's repository: null when the comparison could not be read, which never
 * lets a Work start over that `ref`.
 */
export type CommitContainment = (commit: string, ref: string) => Promise<boolean | null>;
/**
 * Whether the Base holds the delivery on the trunk of each satisfied own Dependency the Work owes it, by that Dependency's Work: its merge
 * commit read against the Base's branch and against the head its pull request was last seen at. One Base that lacks it lacks it for the
 * Work; a comparison that could not be read, or none composed, is `unread`. A Dependency with no merge commit known is left out.
 */
async function deliveriesIn(
  session: Session,
  target: { joined: boolean; published: boolean },
  result: StackDependencies,
  base: StackBase,
  contains: CommitContainment | undefined,
): Promise<Record<string, DeliveryInBase>> {
  const owed = deliveriesOwed({ result, ...target });
  const delivered: Record<string, DeliveryInBase> = {};
  if (!owed.length) return delivered;
  const pull = (await readWork(session, base.work_id))?.publication;
  const heads = [base.branch, pull?.state === 'published' ? (pull.pullRequest?.headSha ?? null) : null].filter((ref): ref is string => Boolean(ref));
  for (const item of owed) {
    const commit = (await readWork(session, item.work_id!))?.delivery?.merge?.mergeCommitSha;
    if (!commit) continue;
    const held: (boolean | null)[] = [];
    for (const ref of new Set(heads)) {
      held.push((await contains?.(commit, ref)) ?? null);
      if (held.at(-1) === false) break;
    }
    delivered[item.work_id!] = held.includes(false) ? 'missing' : held.includes(null) ? 'unread' : 'contained';
  }
  return delivered;
}
async function stackOver(
  session: Session,
  target: { repositoryId: number; started: boolean; startedOver: readonly string[]; published: boolean; joined: boolean; pileNotMoved: boolean },
  result: StackDependencies,
  support: () => Promise<StackSupportObservation | undefined>,
  contains?: CommitContainment,
): Promise<StackPlace | null> {
  if (result.conclusion !== 'pending') return null;
  const blockers = await withOwnWorks(session, result.blockers);
  const judged = { result: { ...result, blockers }, ...target, bases: await baseFacts(session, blockers) };
  const first = stackBase(judged);
  // Only a Base the rule would go onto is read for the deliveries it owes, so a Work with none to wait for costs no comparison.
  const found =
    first && 'stackedOn' in first ? stackBase({ ...judged, delivered: await deliveriesIn(session, target, judged.result, first.stackedOn, contains) }) : first;
  if (!found || !('stackedOn' in found) || stacksSeen(target)) return found;
  // Undefined: no reader of native stacks is composed, so nothing observed them.
  const read = await support();
  if (read?.kind === 'supported') return found;
  if (read?.kind === 'unsupported') return { notStacked: { code: 'STACKS_UNSUPPORTED' } };
  return { notStacked: { code: 'STACKS_UNOBSERVED', ...(read ? { readCode: read.code } : {}) } };
}

/** The last complete evaluation after `evaluation`: itself when complete and conclusive, otherwise the previous one. */
function lastCompleteOf(evaluation: DependencyEvaluation, previous: NonNullable<WorkRecord['dependencies']>['lastComplete']) {
  return evaluation.completeness === 'complete' && evaluation.conclusion !== 'inconclusive'
    ? { evaluationId: evaluation.evaluationId, observedAt: evaluation.observedAt, conclusion: evaluation.conclusion }
    : previous;
}

/** A pile that could not move waits for the Done of its Dependencies: once they are satisfied, its stop lifts and the Work goes on. */
function liftUnmovedPile(work: WorkRecord, evaluation: DependencyEvaluation) {
  if (work.stackStop?.cause !== 'pile-not-moved' || evaluation.conclusion !== 'satisfied') return;
  work.stackStop = null;
  work.impediments = work.impediments.filter(item => item.code !== stackStopImpediment);
  work.history.push({ at: evaluation.evaluatedAt, event: 'stack-resumed', origin: 'controller-publication', executionId: null, detail: 'pile-not-moved' });
}

/**
 * Record one evaluation on the CURRENT cycle of its Ticket, in one commit: latest evaluation, last complete one, dependency impediments
 * (others untouched) and a history entry only when the conclusion changes. A Work no longer open/pending/current is left unchanged.
 */
export async function recordDependencies(
  session: Session,
  work_id: string,
  evaluation: DependencyEvaluation,
  /** Ticket 16: also the published own PR's Work (readiness re-reads its dependencies before every recheck). */
  options: { published?: boolean } = {},
): Promise<'recorded' | 'skipped'> {
  // Pending queue work, or the Execution reserved for it (revalidation immediately before activation, spec §3.4).
  const awaited = (work: WorkRecord) =>
    work.queue.pending || work.execution?.state === 'reserved' || Boolean(options.published && work.publication?.state === 'published');
  const recorded = await guardedChange(session, work_id, allOf(openCurrentWork, awaited), work => {
    const previous = work.dependencies ?? { latest: null, lastComplete: null };
    const before = previous.latest?.conclusion ?? null;
    const known = new Map(work.impediments.map(item => [item.code, item.since]));
    const derived = dependencyImpediments(evaluation, evaluation.evaluatedAt).map(({ owner, ...item }) =>
      impediment({ ...item, since: known.get(item.code) ?? item.since }, owner),
    );
    work.impediments = [...work.impediments.filter(item => !(dependencyImpedimentCodes as readonly string[]).includes(item.code)), ...derived];
    liftUnmovedPile(work, evaluation);
    // A read outside the polling round saw no listing: the summary of the last one still stands for what was read since.
    const summary = evaluation.summary ?? previous.latest?.summary;
    work.dependencies = {
      latest: summary ? { ...evaluation, summary } : evaluation,
      lastComplete: lastCompleteOf(evaluation, previous.lastComplete),
    };
    if (before !== evaluation.conclusion)
      work.history.push({
        at: evaluation.evaluatedAt,
        event: 'dependencies-changed',
        origin: evaluation.source === 'jira-rest' ? 'jira-polling' : 'github-polling',
        before,
        after: evaluation.conclusion,
        evaluationId: evaluation.evaluationId,
      });
    return 'recorded' as const;
  });
  return recorded === 'stale' ? 'skipped' : recorded;
}

/**
 * Record one read of the environment declaration on an open Work (one commit: state, environment impediments, history on a change), by
 * polling or by the dispatch of an Execution. A legacy Work is left unchanged. Returns the Work's environment after the commit.
 */
export async function recordEnvironment(
  session: Session,
  work_id: string,
  observation: EnvironmentDeclarationObservation,
  origin: 'github-polling' | 'controller-dispatch' = 'github-polling',
): Promise<{ kind: 'recorded' | 'skipped'; environment: WorkEnvironment | undefined }> {
  const recorded = await guardedChange(
    session,
    work_id,
    work => work.result === 'open',
    work => {
      const at = new Date().toISOString();
      const outcome = environmentOutcome(work.environment, observation, {
        workId: work_id,
        repository: work.repository.repository,
        base: work.repository.base,
        at,
      });
      // Read after the commit settles: a plain copy, never the transaction's view.
      if (!outcome) return { kind: 'skipped' as const, environment: work.environment && (JSON.parse(JSON.stringify(work.environment)) as WorkEnvironment) };
      const known = new Map(work.impediments.map(item => [item.code, item.since]));
      work.impediments = [
        ...work.impediments.filter(item => !(environmentImpedimentCodes as readonly string[]).includes(item.code)),
        ...(outcome.impediment ? [{ ...outcome.impediment, since: known.get(outcome.impediment.code) ?? outcome.impediment.since ?? at }] : []),
      ];
      work.environment = outcome.environment;
      if (outcome.event) work.history.push({ at, event: 'environment-evaluated', origin, detail: outcome.event });
      return { kind: 'recorded' as const, environment: outcome.environment };
    },
  );
  return recorded === 'stale' ? { kind: 'skipped' as const, environment: undefined } : recorded;
}

/**
 * Jira ticket 04: a fresh observation by ID of a Jira Work's Card carries another visible key (PAG-42 -> FIN-18): update the presentation
 * (`ticket.key`/`url`) of the current Work with a history entry, in one commit. Identity, destination and index key never change.
 */
export async function recordTicketPresentation(
  session: Session,
  work_id: string,
  fresh: JiraTicketRef,
  origin: 'jira-polling' | 'controller-dispatch' = 'jira-polling',
): Promise<'recorded' | 'unchanged'> {
  const recorded = await guardedChange(session, work_id, workExists, work => {
    if (work.ticket.tracker !== 'jira' || work.ticket.siteId !== fresh.siteId || work.ticket.issueId !== fresh.issueId) return 'unchanged' as const;
    if (work.ticket.key === fresh.key && work.ticket.url === fresh.url) return 'unchanged' as const;
    const before = work.ticket.key;
    work.ticket = { ...work.ticket, key: fresh.key, url: fresh.url };
    work.history.push({ at: new Date().toISOString(), event: 'ticket-presentation-changed', origin, detail: `${before} -> ${fresh.key}`.slice(0, 600) });
    return 'recorded' as const;
  });
  return recorded === 'stale' ? 'unchanged' : recorded;
}
/** Jira ticket 04: open Works with pending queue work admitted from one Jira source (site + project), FIFO. */
export async function pendingJiraWorks(session: Session, source: { siteId: string; projectId: string }): Promise<WorkRecord[]> {
  return (await readWorks(session)).filter(
    work =>
      work.ticket.tracker === 'jira' &&
      work.ticket.siteId === source.siteId &&
      work.authorization.source === 'jira-rest' &&
      work.authorization.basis.projectId === source.projectId &&
      work.result === 'open' &&
      work.queue.pending,
  );
}

/** Open Works admitted from one Jira source (site + project) with their own pull request published and no pending queue work, by admission sequence. */
export async function publishedJiraWorks(session: Session, source: { siteId: string; projectId: string }): Promise<WorkRecord[]> {
  return (await readWorks(session)).filter(
    work =>
      work.ticket.tracker === 'jira' &&
      work.ticket.siteId === source.siteId &&
      work.authorization.source === 'jira-rest' &&
      work.authorization.basis.projectId === source.projectId &&
      work.result === 'open' &&
      !work.queue.pending &&
      work.publication?.state === 'published',
  );
}

/**
 * The current cycle of a listed Ticket as polling sees it: `relabeled` when the admission label on it may ask for another cycle (it ended
 * and the label's exit was confirmed), so the Ticket is read and evaluated as for an admission.
 */
export async function polledWork(session: Session, ticket: TicketRef): Promise<{ work_id: string; relabeled: boolean } | undefined> {
  const work_id = await indexedWork(session, ticket);
  if (!work_id) return undefined;
  const current = await readWork(session, work_id);
  return { work_id, relabeled: current ? relabelOf(current).kind !== 'current' : false };
}
export async function indexedWork(session: Session, ticket: TicketRef): Promise<string | undefined> {
  return (await readTicketIndex(session))?.tickets[ticketKey(ticket)]?.current;
}
/** Ticket 31: the minimal memory of every forgotten Work (admission order), or of one. */
export async function readForgotten(session: Session): Promise<ForgottenWork[]> {
  const index = await readTicketIndex(session);
  return Object.values(index?.forgotten ?? {}).sort((a, b) => a.sequence - b.sequence);
}
export async function readForgottenWork(session: Session, work_id: string): Promise<ForgottenWork | undefined> {
  return (await readTicketIndex(session))?.forgotten?.[work_id];
}
/** Pause/unpause: receipt, history and pause change share one real Session commit (no deferred persistence). */
export async function acceptPauseCommand(
  session: Session,
  command: Extract<ControlInput, { operation: 'pause' | 'unpause' }>,
): Promise<ControlReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const current = await installationIn(tx);
    const request = await requestIn(tx, command.request_id);
    if (request.input) {
      if (request.input.operation !== command.operation || request.input.origin !== command.origin) {
        return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
      }
      return { ...request.receipt! };
    }
    const paused = command.operation === 'pause';
    const receipt: ControlReceipt = {
      kind: 'durable',
      request_id: command.request_id,
      operation: command.operation,
      paused,
      historySequence: current.history.length + 1,
    };
    current.history.push({ request_id: command.request_id, operation: command.operation, before: current.paused, after: paused, origin: command.origin });
    current.paused = paused;
    request.input = command;
    request.receipt = receipt;
    return receipt;
  }, BACKGROUND_CONTEXT);
}

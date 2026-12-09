import { impediment } from '../rules/impediment-owner.js';
import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily } from '@earendil-works/pi-durable';
import type { GitHubTicketRef, JiraTicketRef, TicketRef } from '../../issue-tracker/index.js';
import type { StackSupportObservation } from '../../code-repository/index.js';
import type { EnvironmentDeclarationObservation } from '../../contracts/index.js';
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
  WorkView,
} from '../types.js';
import { ticketKey } from '../rules/admission.js';
import { claimBody } from '../rules/claims.js';
import { initialBudget } from '../rules/budget.js';
import { relabelCycleDecision } from '../rules/cycles.js';
import type { NewCycleRefusalCode } from '../rules/new-cycle.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import {
  dependencyImpedimentCodes,
  dependencyImpediments,
  ownCycleFor,
  stackBase,
  stackedBase,
  type BaseFacts,
  type OwnCycle,
  type OwnCycleFacts,
  type StackPlace,
  type StackDependencies,
} from '../rules/dependencies.js';
import { readyForHumanReview } from '../rules/readiness.js';
import { currentWork } from '../rules/divergence-records.js';
import type { Session } from './store.js';

type History = { request_id: string; operation: 'pause' | 'unpause'; before: boolean; after: boolean; origin: 'local-cli' };
/** Ticket 33: one controller run of this storage (spec §11.4: only a confirmed cessation/persistence is a clean stop; a crash leaves `current`). */
export type ControllerRun = {
  runId: string;
  startedAt: string;
  /** An earlier interruption (crash, uncertain or failed end) not yet settled by a reconciling boot (ticket 26) when this run started. */
  pendingReconciliation?: boolean;
};
export type ControllerRunEnd = ControllerRun & {
  endedAt: string;
  end: 'clean' | 'uncertain' | 'failed';
  /** This run performed ticket 26's boot reconciliation. */
  reconciled?: boolean;
  /** An interruption is still not settled after this run (it had one pending and did not reconcile, or it ended interrupted itself). */
  reconciliationPending?: boolean;
};
/** Ticket 33: explicitly requested, supported storage migrations applied to this storage, oldest first. */
export type StorageMigration = { upgradeId: string; migration: string; from: number; to: number; at: string; release: string; previousRelease: string | null };
type Installation = {
  paused: boolean;
  history: History[];
  /** The automatic pause of the application of a Factory definition, apart from the Operator's: absent when none. Each start lifts it. */
  definitionPause?: { commit: string };
  /** Storage format identity (3 since the Jira origin, 4 since Triage, 5 since the Slots per Sandbox adapter, 6 since every Dependency
   * evaluation is in the current record, 7 since its access evidence is neutral text, 8 since no divergence waits for a Question, 9 since
   * the conversation seam's publication states) and the record of every migration applied. */
  storage: { format: 9; migrations: StorageMigration[] };
  /** Storage format 2 (ticket 33): `current` is the run that has not recorded its end (alive, or crashed); `last` the latest recorded end. */
  lifecycle: { current: ControllerRun | null; last: ControllerRunEnd | null };
  /** Per prefix, the last short reference the installation handed out (`Q-17`); never handed out again (format 9; absent: none yet). */
  references?: Record<string, number>;
};
/** factory-storage-1-to-2 (ticket 33): format 1 recorded no controller lifecycle, so nothing proves how its last run ended and nothing is invented. */
const installationOneToTwo = (value: Record<string, unknown>) => ({
  ...value,
  storage: { format: 2, migrations: [] },
  lifecycle: { current: null, last: null },
});
/** factory-storage-2-to-3 (Jira ticket 02): only the format identity changes; pause, history, migration records and lifecycle are kept. */
const installationTwoToThree = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 3 } });
/** factory-storage-3-to-4: only the format identity changes; no Triage request is created. */
const installationThreeToFour = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 4 } });
/** factory-storage-4-to-5: only the format identity changes in the installation (the Slots record is replaced by the migration itself). */
const installationFourToFive = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 5 } });
/** factory-storage-5-to-6: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationFiveToSix = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 6 } });
/** factory-storage-6-to-7: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationSixToSeven = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 7 } });
/** factory-storage-7-to-8: only the format identity changes in the installation (the migration itself rewrites every Work and Question). */
const installationSevenToEight = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 8 } });
/** factory-storage-8-to-9: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationEightToNine = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 9 } });
/**
 * Version 9 = storage format 9 (the conversation seam's publication states; version 8 = format 8, no divergence waits for a Question; version 7 = format 7, access evidence as neutral text; version 6 = format 6, Dependency evaluations in the current record; version 5 = format 5, Slots per Sandbox adapter; version 4 = format 4, Triage; version 3 = format 3, Jira; version 2 =
 * format 2). Older storages are
 * NEVER migrated lazily: the operational open refuses them (STORAGE_MIGRATION_REQUIRED) and only the explicitly requested upgrade migration
 * commits this conversion, all at once. An older installation passes through exactly the conversions of its path, in order.
 */
export const installation = defineDoc<Installation>({
  kind: 'factory.installation',
  version: 9,
  scope: 'session',
  initial: () => ({ paused: false, history: [], storage: { format: 9, migrations: [] }, lifecycle: { current: null, last: null } }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (![1, 2, 3, 4, 5, 6, 7, 8].includes(fromVersion)) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    const two = fromVersion === 1 ? installationOneToTwo(value as Record<string, unknown>) : (value as Record<string, unknown>);
    const three = fromVersion >= 3 ? two : installationTwoToThree(two);
    const four = fromVersion >= 4 ? three : installationThreeToFour(three);
    const five = fromVersion >= 5 ? four : installationFourToFive(four);
    const six = fromVersion >= 6 ? five : installationFiveToSix(five);
    const seven = fromVersion >= 7 ? six : installationSixToSeven(six);
    const eight = fromVersion >= 8 ? seven : installationSevenToEight(seven);
    return installationEightToNine(eight) as unknown as Installation;
  },
});
/** Identified ingresses (CLI request ids, `github-comment-<id>` for comments, `jira-comment-<site>-<issue>-<comment>` for Jira Card comments) with
 * their single durable result. */
export const requests = defineDocFamily<
  {
    input:
      | ControlInput
      | { request_id: string; operation: 'answer'; origin: 'github-comment' | 'jira-comment' }
      | { request_id: string; operation: 'repair'; work_id: string; reason: string; origin: 'github-comment' }
      /** Jira ticket 06: a `/factory` comment of a Jira Card that did not apply (its guidance/ignored receipt). */
      /** `accountId: null`: Jira gave no author (the comment was ignored, never applied). */
      | {
          request_id: string;
          operation: 'jira-comment';
          work_id: string;
          origin: 'jira-comment';
          comment: { siteId: string; issueId: string; commentId: string; accountId: string | null };
        }
      /** Jira ticket 07: `/factory cancel` on the Work's origin Card (its cancel receipt, the same cancellation as the local `cancel`). */
      | {
          request_id: string;
          operation: 'cancel';
          work_id: string;
          origin: 'jira-comment';
          comment: { siteId: string; issueId: string; commentId: string; accountId: string };
        }
      | null;
    receipt: ControlReceipt | null;
  },
  null
>({
  kind: 'factory.request',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => ({ input: null, receipt: null }),
  checkpointWhen: () => true,
});
/** Installation-level Ticket → cycle index and FIFO admission sequence (spec §3.2), committed with each Work. */
/** `memory`: explicit minimal memory per Ticket key (spec §12.4) — cycle identity/order, result and confirmed merge; absent in pre-08 storage. */
/** `forgotten` (ticket 31): minimal memory of each Work whose history `forget` deleted, by Work id. Such a Work leaves `order` (no Work record
 * remains) but stays named by `tickets` (never re-admitted) and by `memory` (own-dependency evaluation). */
type TicketIndex = {
  admissionSequence: number;
  tickets: Record<string, { current: string; previous: string[] }>;
  order: string[];
  /** Ticket 22: last repair sequence given to a new correction (installation-wide FIFO of the repair category). */
  repairSequence?: number;
  memory?: Record<string, { cycles: OwnCycle[] }>;
  forgotten?: Record<string, ForgottenWork>;
};
export type { TicketIndex };
export const ticketIndex = defineDoc<TicketIndex>({
  kind: 'factory.ticket-index',
  version: 1,
  scope: 'session',
  initial: () => ({ admissionSequence: 0, tickets: {}, order: [] }),
  checkpointWhen: () => true,
});
/**
 * Every request whose input carries operator text (answer, update-scope, authorize-readiness) is linked to its Work in the SAME commit as
 * the request, whatever its outcome (accepted or not-applied), so `forget` erases all of them. Kept on the Work record (an optional field of
 * `factory.work`: no new document kind).
 */
export async function linkRequest(tx: Parameters<Parameters<Session['commit']>[0]>[0], work_id: string, request_id: string) {
  const document = await tx.doc(works, work_id, null);
  if (!document.work) return;
  const linked = document.work.contentRequests ?? [];
  if (!linked.includes(request_id)) document.work.contentRequests = [...linked, request_id];
}
export type WorkRecord = Omit<WorkView, 'dispatch' | 'limits'>;
/**
 * Version 5 = storage format 9: the Claim's publication in the conversation seam's states (version 4 = format 8, no divergence waits for
 * the answer to a Question; version 3 = format 7, the access evidence of the Dependency evaluation as neutral text; version 2 = format 6,
 * the evaluation in the current record). Like the installation, an older Work is converted only by the explicitly requested
 * factory-storage-5-to-6, 6-to-7, 7-to-8 and 8-to-9, which rewrite every Work in their commit; an older Work passes through the
 * conversions of its path, in order.
 */
export const works = defineDocFamily<{ work: WorkRecord | null }, null>({
  kind: 'factory.work',
  version: 5,
  scope: 'session',
  family: true,
  initial: () => ({ work: null }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (![1, 2, 3, 4].includes(fromVersion)) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    return currentWork(fromVersion, value) as unknown as { work: WorkRecord | null };
  },
});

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
    await tx.doc(installation);
    await tx.doc(ticketIndex);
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
  const current = (await tx.doc(works, work_id, null)).work;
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
    const index = await tx.doc(ticketIndex);
    const existing = index.tickets[key];
    const before = await endedCycle(tx, existing);
    // Polling holds a paused installation before this commit; a pause committed meanwhile admits nothing, and a refusal admits nothing either.
    if (before.kind !== 'admit') return before;
    if (installationPaused(await tx.doc(installation))) return { kind: 'paused' as const };
    const { predecessor, cycle, previous } = before;
    const work_id = randomUUID();
    const document = await tx.doc(works, work_id, null);
    if (document.work) throw new Error('WORK_IDENTITY_COLLISION');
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
    document.work = {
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
    };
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
 * Lifecycle of an Execution recorded before the credential lifecycle (ticket 20), derived from its execution state: an Execution that is no
 * longer reserved/started is `withdrawn` for an unknown legacy reason; otherwise `active` when it holds a grant.
 */
export function legacyCredentialLifecycle(execution: NonNullable<WorkRecord['execution']>): NonNullable<WorkRecord['execution']>['credentialLifecycle'] {
  const over = execution.end !== null || ['ended', 'released', 'held'].includes(execution.state);
  return {
    state: over ? 'withdrawn' : execution.credentialIssuance ? 'active' : 'none',
    withdrawnAt: null,
    reason: over ? 'legacy-unknown' : null,
    renewal: 'enabled',
    renewalStop: null,
    workerNotice: null,
  };
}
const normalize = (work: WorkRecord): WorkRecord => ({
  ...work,
  dependencies: work.dependencies ?? { latest: null, lastComplete: null },
  execution: work.execution
    ? {
        ...work.execution,
        credentialRenewals: work.execution.credentialRenewals ?? [],
        credentialLifecycle: work.execution.credentialLifecycle
          ? { ...work.execution.credentialLifecycle, workerNotice: work.execution.credentialLifecycle.workerNotice ?? null }
          : legacyCredentialLifecycle(work.execution),
      }
    : null,
  branch: work.branch ?? null,
  previousExecutions: work.previousExecutions ?? [],
  questions: work.questions ?? [],
  inputs: work.inputs ?? { cursor: null },
  budget: work.budget ?? null,
  correction: work.correction ?? null,
  pendingRecovery: work.pendingRecovery ?? null,
});

/** Open Works with pending queue work of one repository (by immutable id), FIFO by admission sequence. */
export async function pendingWorks(session: Session, repositoryId: number): Promise<WorkRecord[]> {
  return (await readWorks(session)).filter(work => work.repository.repositoryId === repositoryId && work.result === 'open' && work.queue.pending);
}

/**
 * Local facts of Dependencies that are Factory Tickets, by index key. Sources: the index (current/previous cycles), the
 * explicit minimal memory written with each admission (kept even if an index entry or Work record disappears) and the Work records.
 * Classification itself is the pure `ownCycleFor`: indexed or remembered is own, never external; no record and no memory is 'missing'.
 */
export async function ownCycles(session: Session, tickets: string[]): Promise<Record<string, OwnCycleFacts>> {
  const index = await session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
  const result: Record<string, OwnCycleFacts> = {};
  for (const ticket of new Set(tickets)) {
    const entry = index?.tickets[ticket],
      remembered = index?.memory?.[ticket]?.cycles;
    if (!entry && !remembered) continue;
    const records: Record<string, OwnCycle | undefined> = {};
    for (const id of new Set([...(entry ? [entry.current, ...entry.previous] : []), ...(remembered ?? []).map(item => item.work_id)])) {
      const work = (await session.snapshot(works, id, BACKGROUND_CONTEXT))?.work;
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
    const base = (await session.snapshot(works, work_id, BACKGROUND_CONTEXT))?.work;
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
): Promise<StackPlace | null> {
  const work = (await session.snapshot(works, work_id, BACKGROUND_CONTEXT))?.work;
  if (!work) return null;
  return stackOver(session, { repositoryId: work.repository.repositoryId, started: startedStacked(work), startedOver: stackedStarts(work) }, result, support);
}
/** Dependencies named by their index key are linked to their Ticket's current Work, as own; unfound ones stay external. */
async function withOwnWorks(session: Session, blockers: StackDependencies['blockers']): Promise<StackDependencies['blockers']> {
  if (!blockers.some(item => item.ticket && !item.work_id)) return blockers;
  const index = await session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
  return blockers.map(item => {
    const current = item.ticket && !item.work_id ? index?.tickets[item.ticket]?.current : undefined;
    return current ? { ...item, work_id: current, classification: 'own' as const } : item;
  });
}
async function stackOver(
  session: Session,
  target: { repositoryId: number; started: boolean; startedOver: readonly string[] },
  result: StackDependencies,
  support: () => Promise<StackSupportObservation | undefined>,
): Promise<StackPlace | null> {
  if (result.conclusion !== 'pending') return null;
  const blockers = await withOwnWorks(session, result.blockers);
  const found = stackBase({ result: { ...result, blockers }, ...target, bases: await baseFacts(session, blockers) });
  // Native stacks are read only for a first start stacked: a release follows a start stacked, read before it.
  if (!found || !('stackedOn' in found) || target.started) return found;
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
  return session.commit(async tx => {
    const index = await tx.doc(ticketIndex);
    const document = await tx.doc(works, work_id, null);
    const work = document.work;
    // Pending queue work, or the Execution reserved for it (revalidation immediately before activation, spec §3.4).
    if (
      !work ||
      work.result !== 'open' ||
      !(work.queue.pending || work.execution?.state === 'reserved' || (options.published && work.publication?.state === 'published')) ||
      index.tickets[ticketKey(work.ticket)]?.current !== work_id
    )
      return 'skipped' as const;
    const previous = work.dependencies ?? { latest: null, lastComplete: null };
    const before = previous.latest?.conclusion ?? null;
    const known = new Map(work.impediments.map(item => [item.code, item.since]));
    const derived = dependencyImpediments(evaluation, evaluation.evaluatedAt).map(({ owner, ...item }) =>
      impediment({ ...item, since: known.get(item.code) ?? item.since }, owner),
    );
    work.impediments = [...work.impediments.filter(item => !(dependencyImpedimentCodes as readonly string[]).includes(item.code)), ...derived];
    work.dependencies = {
      latest: evaluation,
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
  }, BACKGROUND_CONTEXT);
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
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const work = document.work;
    if (!work || work.result !== 'open') return { kind: 'skipped' as const, environment: undefined };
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
  }, BACKGROUND_CONTEXT);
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
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    if (!work || work.ticket.tracker !== 'jira' || work.ticket.siteId !== fresh.siteId || work.ticket.issueId !== fresh.issueId) return 'unchanged' as const;
    if (work.ticket.key === fresh.key && work.ticket.url === fresh.url) return 'unchanged' as const;
    const before = work.ticket.key;
    work.ticket = { ...work.ticket, key: fresh.key, url: fresh.url };
    work.history.push({ at: new Date().toISOString(), event: 'ticket-presentation-changed', origin, detail: `${before} -> ${fresh.key}`.slice(0, 600) });
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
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
  return (await session.snapshot(ticketIndex, BACKGROUND_CONTEXT))?.tickets[ticketKey(ticket)]?.current;
}
export async function readWorks(session: Session): Promise<WorkRecord[]> {
  const index = await session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
  const result: WorkRecord[] = [];
  for (const id of index?.order ?? []) {
    const work = (await session.snapshot(works, id, BACKGROUND_CONTEXT))?.work;
    if (!work) throw new Error('WORK_INDEX_INCONSISTENT');
    result.push(normalize(work));
  }
  return result.sort((a, b) => a.queue.sequence - b.queue.sequence);
}
export async function readWork(session: Session, work_id: string): Promise<WorkRecord | undefined> {
  const work = (await session.snapshot(works, work_id, BACKGROUND_CONTEXT))?.work;
  return work ? normalize(work) : undefined;
}
/** Ticket 31: the minimal memory of every forgotten Work (admission order), or of one. */
export async function readForgotten(session: Session): Promise<ForgottenWork[]> {
  const index = await session.snapshot(ticketIndex, BACKGROUND_CONTEXT);
  return Object.values(index?.forgotten ?? {}).sort((a, b) => a.sequence - b.sequence);
}
export async function readForgottenWork(session: Session, work_id: string): Promise<ForgottenWork | undefined> {
  return (await session.snapshot(ticketIndex, BACKGROUND_CONTEXT))?.forgotten?.[work_id];
}
/** Admission, dispatch and new Triage investigations hold under either pause: the Operator's or the application's. */
export const installationPaused = (current: Installation) => current.paused || current.definitionPause !== undefined;
/** Pauses the installation automatically to apply the Factory definition of `commit` (a newer tip replaces the commit). */
export async function recordDefinitionPause(session: Session, commit: string) {
  await session.commit(async tx => {
    (await tx.doc(installation)).definitionPause = { commit };
  }, BACKGROUND_CONTEXT);
}
export async function readInstallation(session: Session): Promise<Installation> {
  const current = await session.snapshot(installation, BACKGROUND_CONTEXT);
  if (!current) throw new Error('INSTALLATION_STATE_MISSING');
  return current;
}
export async function readRequest(session: Session, request_id: string): Promise<ControlReceipt | null> {
  return (await session.snapshot(requests, request_id, BACKGROUND_CONTEXT))?.receipt ?? null;
}

/** Pause/unpause: receipt, history and pause change share one real Session commit (no deferred persistence). */
export async function acceptPauseCommand(
  session: Session,
  command: Extract<ControlInput, { operation: 'pause' | 'unpause' }>,
): Promise<ControlReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const current = await tx.doc(installation);
    const request = await tx.doc(requests, command.request_id, null);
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

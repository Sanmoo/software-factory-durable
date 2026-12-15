import { randomUUID } from 'node:crypto';
import type { DependencyObservation, DependencySummary, GitHubTicketRef, JiraTicketRef, TicketRef } from '../../issue-tracker/index.js';
import { attributed } from '../../contracts/index.js';
import type { EnvironmentDeclarationObservation } from '../../contracts/index.js';
import type { WorkEnvironment } from '../types.js';
import type {
  AccessDependencies,
  CandidateView,
  ConfiguredRepository,
  DependencyEvaluation,
  JiraSourcePollView,
  PollingClock,
  PollingView,
  RepositoryPollView,
  TicketSource,
} from '../types.js';
import { evaluateEntry, evaluatePublication, pollDelaySeconds, type Hold, type PublicationFacts } from '../rules/admission.js';
import { newCycleRefusalSteps, type NewCycleRefusalCode } from '../rules/new-cycle.js';
import {
  dependenciesMayHaveChanged,
  evaluateDependencies,
  startBranch,
  type DependencyConclusion,
  type OwnCycleFacts,
  type StackPlace,
  type StackDependencies,
} from '../rules/dependencies.js';
import { suspendsAdmission } from '../rules/triage.js';
import { environmentCommit } from '../rules/environment.js';
import { readEnvironmentAt } from './environment-read.js';
import { pollingReserve } from '../rules/github-quota.js';
import type { TriageDiscovery } from './triage-discovery.js';
import type { AdmissionEvidence, AdmissionResult } from './admission.js';
import type { WorkRecord } from './work-record.js';
import { evaluateJiraTicket, type JiraCandidateEvaluation } from './jira-evaluation.js';
import type { TicketAccessOf } from './ticket-access.js';

const maxTimer = 2 ** 31 - 1;

/** One FRESH read of a Ticket's Dependencies through the Dependency port and its evaluation for the given attempt (polling round or dispatch
 * attempt), whatever its tracker. An unexpected read failure is an inconclusive observation, never a release. */
export async function evaluateWorkDependencies(
  ticketAccess: TicketAccessOf,
  ownCycles: (tickets: string[]) => Promise<Record<string, OwnCycleFacts>>,
  ticket: TicketRef,
  attemptId: string,
  /** The Base the Work may stack over, or the delivered Base that released it, given this evaluation (absent: nothing stacks). */
  stackBase?: (result: DependencyConclusion) => Promise<StackPlace | null>,
): Promise<{ evaluation: DependencyEvaluation; observation: DependencyObservation }> {
  const observation = await ticketAccess(ticket).readDependencies();
  const own = await ownCycles(observation.dependencies.flatMap(item => (item.ticket === null ? [] : [item.ticket])));
  const result = evaluateDependencies({ observation, own });
  const place = (await stackBase?.(result)) ?? null;
  return {
    observation,
    evaluation: {
      evaluationId: randomUUID(),
      attemptId,
      source: observation.source,
      observedAt: observation.observedAt,
      evaluatedAt: new Date().toISOString(),
      access: observation.access,
      completeness: result.completeness,
      conclusion: result.conclusion,
      blockers: result.blockers,
      reasons: result.reasons,
      limitations: observation.limitations,
      ...place,
    },
  };
}
export const systemClock: PollingClock = {
  monotonic: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>(resolve => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(
        () => {
          signal.removeEventListener('abort', stop);
          resolve();
        },
        Math.min(Math.max(ms, 0), maxTimer),
      );
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      signal.addEventListener('abort', stop, { once: true });
    }),
};

type Unavailable = { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
type RepositoryState = { scope: ConfiguredRepository; dueAt: number; failures: number; view: RepositoryPollView };
type JiraSource = Extract<TicketSource, { tracker: 'jira' }>;
/** An open Work with its own pull request published, with its last Dependency evaluation (and the listing summary it saw). */
type PublishedWork = {
  work_id: string;
  ticket: TicketRef;
  dependencies?: { latest: DependencyEvaluation | null } | undefined;
  stackStop?: { cause: string } | null | undefined;
};
type SourceState = { source: JiraSource; dueAt: number; failures: number; view: JiraSourcePollView };

/**
 * Jira ticket 04: the polling round whose evaluation may release a Work. GitHub: the round of its destination repository (native graph);
 * Jira: the round of its ORIGIN source (site + project recorded at admission), never the GitHub round of the destination.
 */
export function attemptKey(work: Pick<WorkRecord, 'ticket' | 'repository' | 'authorization'>): string {
  if (work.ticket.tracker !== 'jira') return work.repository.repository.toLowerCase();
  return jiraSourceKey({ siteId: work.ticket.siteId, projectId: work.authorization.source === 'jira-rest' ? work.authorization.basis.projectId : '' });
}
const jiraSourceKey = (source: { siteId: string; projectId: string }) => `jira:${encodeURIComponent(source.siteId)}:${encodeURIComponent(source.projectId)}`;
/** Jira failures that count as a failed round for backoff (transient), like GitHub's. */
const jiraTransient = new Set(['POLLING_QUERY_FAILED', 'JIRA_UNAVAILABLE', 'JIRA_TIMEOUT', 'JIRA_TRANSPORT_UNAVAILABLE', 'JIRA_RATE_LIMITED']);

/** The larger of two service-indicated waits; an absent one neither shortens nor opens a wait. */
const widerWait = (current: number | undefined, next: number | undefined) => (next === undefined ? current : Math.max(current ?? 0, next));
/** An evaluation with the listing's summary it answers, when the round had one. */
const withSummary = (evaluation: DependencyEvaluation, summary: DependencySummary | undefined) => (summary ? { ...evaluation, summary } : evaluation);
/** Whether a Jira evaluation failed on a transient observation (a failed round for backoff). */
const jiraTransientIn = (reasons: readonly { observedCode?: string | undefined }[]) =>
  reasons.some(reason => reason.observedCode && jiraTransient.has(reason.observedCode));
/** What an unread observation contributes to its round: the service-indicated wait and, for a transient code, a failed round (backoff). */
function unavailableSignals(
  facts: { kind: 'observed' } | { kind: 'unavailable'; code: string; waitSeconds?: number | undefined },
  transientCodes: ReadonlySet<string>,
): { waitSeconds?: number; failed?: true } {
  if (facts.kind !== 'unavailable') return {};
  return {
    ...(facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
    ...(transientCodes.has(facts.code) ? { failed: true as const } : {}),
  };
}
type JiraTracker = NonNullable<NonNullable<AccessDependencies['trackers']>['jira']>;

/** A pending Work as polling reads it: its Ticket, its declaration and what says on which base its next checkout is built. */
type PendingWork = { work_id: string; ticket: TicketRef; environment?: WorkEnvironment | undefined } & Parameters<typeof environmentCommit>[0] &
  Parameters<typeof startBranch>[0];

/**
 * Single sequential polling loop in the existing owner (no scheduler/broker). Each cycle visits due repositories one at a time, so
 * queries never overlap; the next wait honours service-indicated waits and backoff. Admission itself is the durable commit in admission.ts.
 */
export function createPoller(deps: {
  access: AccessDependencies;
  /** The reads of an admitted Ticket, from its tracker. */
  ticketAccess: TicketAccessOf;
  intervalSeconds: number;
  clock: PollingClock;
  paused(): Promise<boolean>;
  /** The Ticket's current cycle; `relabeled`: it ended and the label on it asks for another, so the Ticket is evaluated as for an admission. */
  indexed(ticket: TicketRef): Promise<{ work_id: string; relabeled: boolean } | undefined>;
  admit(evidence: AdmissionEvidence): Promise<AdmissionResult>;
  pending(repositoryId: number): Promise<PendingWork[]>;
  /** Open Works of the repository with their own pull request published and no pending queue work, with their last evaluation. */
  published?(repositoryId: number): Promise<PublishedWork[]>;
  /** Whether the repository has an open Work (read only when the GitHub rate limit is in its reserve). */
  openWorks?(repository: string): Promise<boolean>;
  /** Jira ticket 04: open pending Works admitted from one Jira source; and the presentation update of a Work whose Card key changed. */
  pendingJira?(source: { siteId: string; projectId: string }): Promise<(PendingWork & { repository: { repository: string } })[]>;
  /** Open Works admitted from one Jira source with their own pull request published and no pending queue work, with their last evaluation. */
  publishedJira?(source: { siteId: string; projectId: string }): Promise<PublishedWork[]>;
  presentation?(work_id: string, fresh: JiraTicketRef): Promise<unknown>;
  /** Jira ticket 05: once per Jira source round, after its admissions: the round's evaluated Cards (notices on the Card, reconciliation). */
  noticeImpediments?(source: JiraSource, candidates: JiraCandidateEvaluation[]): Promise<unknown>;
  /** Record a read of the environment declaration on a pending Work. */
  recordEnvironment?(work_id: string, observation: EnvironmentDeclarationObservation): Promise<unknown>;
  ownCycles(tickets: string[]): Promise<Record<string, OwnCycleFacts>>;
  /** The Base a Work may stack over, given its pending Dependencies. */
  stackBase?(work_id: string, result: StackDependencies): Promise<StackPlace | null>;
  record(work_id: string, evaluation: DependencyEvaluation): Promise<unknown>;
  /**
   * The views of one repository's round, once its listing was observed: the admission refusals they show are recorded durably (and told on
   * their Tickets by the Notice desk), the ones they find gone are ended. Not called for a listing that was not observed.
   */
  refusals?(round: { repository: string; label: string; views: CandidateView[] }): Promise<unknown>;
  /** Called after every completed polling iteration (same loop; no scheduler). */
  afterCycle?(): Promise<void>;
  /** Called with the end of every completed polling iteration, in both loops of `run` (the unit's watchdog). */
  heartbeat?: (() => void) | undefined;
  /** Triage requests of the sources with a `triage` block, discovered in the same sequential rounds. */
  triage?: TriageDiscovery;
}) {
  // The ticket tracker and code repository of the definition in force: re-read at every cycle, with the repositories and sources.
  let { tracker, repository } = deps.access;
  const interval = deps.intervalSeconds;
  /**
   * One list of polling states reconciled with the definition in force: what it no longer configures is dropped, what it keeps is updated
   * in place (due time, failures and last view preserved) and what it adds enters due at once.
   */
  function reconcile<T, C>(
    current: T[],
    configured: readonly C[],
    keyOf: (entry: T) => string,
    keyOfConfigured: (item: C) => string,
    update: (kept: T, item: C) => void,
    enter: (item: C) => T,
  ) {
    for (let index = current.length - 1; index >= 0; index -= 1)
      if (!configured.some(item => keyOfConfigured(item) === keyOf(current[index]!))) current.splice(index, 1);
    for (const item of configured) {
      const kept = current.find(entry => keyOf(entry) === keyOfConfigured(item));
      if (kept) update(kept, item);
      else current.push(enter(item));
    }
  }
  /** The polling state of one configured repository, due at once. */
  const repositoryState = (scope: ConfiguredRepository): RepositoryState => ({
    scope,
    dueAt: 0,
    failures: 0,
    view: {
      repository: scope.repository,
      label: scope.label,
      state: 'pending',
      observedAt: null,
      completeness: null,
      absenceProven: false,
      consecutiveFailures: 0,
      nextPollInSeconds: null,
      candidates: null,
    },
  });
  const repositories: RepositoryState[] = deps.access.repositories.map(repositoryState);
  /** The polling state of one Jira source of the definition in force, due at once. */
  const sourceState = (source: JiraSource): SourceState => ({
    source,
    dueAt: 0,
    failures: 0,
    view: {
      tracker: 'jira' as const,
      siteId: source.siteId,
      projectId: source.projectId,
      label: source.label,
      discover: source.discover,
      state: 'pending' as const,
      observedAt: null,
      completeness: null,
      absenceProven: false as const,
      consecutiveFailures: 0,
      nextPollInSeconds: null,
      candidates: null,
    },
  });
  const sources: SourceState[] = deps.access.sources.filter((source): source is JiraSource => source.tracker === 'jira').map(sourceState);
  /** The identity of a Jira source: its site and its project. */
  const sourceKeyOf = (source: JiraSource) => `${source.siteId}:${source.projectId}`;
  /**
   * The repositories and Ticket sources polled are the ones of the definition in force, read again at every cycle. A repository
   * (or a source) the definition adds is admitted from the cycle after its application; one it removes stops being polled. What stays keeps
   * its due time, its failures and its last view.
   */
  function syncDefinitionInForce() {
    ({ tracker, repository } = deps.access);
    reconcile(
      repositories,
      deps.access.repositories,
      entry => entry.scope.repository.toLowerCase(),
      scope => scope.repository.toLowerCase(),
      (kept, scope) => void (kept.scope = scope),
      repositoryState,
    );
    reconcile(
      sources,
      deps.access.sources.filter((source): source is JiraSource => source.tracker === 'jira'),
      entry => sourceKeyOf(entry.source),
      sourceKeyOf,
      (kept, source) => void (kept.source = source),
      sourceState,
    );
  }
  // Jira ticket 04: GitHub identity of each executable repository, from its latest complete listing in this owner run (destination of a Jira Work).
  const repositoryIds = new Map<string, number>();
  let state: PollingView['state'] = repositories.length ? 'starting' : 'disabled';
  let cycles = 0;
  let lastCycleAt: string | null = null;
  // Polling round per repository; only evaluations of the current round may release a dispatch (in memory: a restart makes none current).
  const attempts = new Map<string, string>();
  // Unexpected adapter exceptions are explicit failures of that observation, never empty/green results.
  const guarded = async <T>(repo: string, read: () => Promise<T>): Promise<T | Unavailable> => {
    try {
      return await read();
    } catch {
      return {
        kind: 'unavailable',
        observedAt: new Date().toISOString(),
        code: 'POLLING_QUERY_FAILED',
        nextStep: `Unexpected failure while observing ${repo}; nothing is concluded from it. Inspect controller logs; polling retries with backoff.`,
      };
    }
  };

  // Transient/unexpected failures of per-candidate reads count as a failed cycle for backoff, like a failed listing.
  // shortcut: a linked pull request whose read failed counts whatever the failure (a 404 too), as the adapter keeps one code for it;
  // upgrade when a permanent failure of that read is seen backing the polling off.
  const transient = new Set([
    'POLLING_QUERY_FAILED',
    'GITHUB_TRANSPORT_UNAVAILABLE',
    'GITHUB_QUERY_FAILED',
    'GITHUB_READ_FAILED',
    'ENVIRONMENT_READ_FAILED',
    'ASSOCIATED_PULL_REQUEST_NOT_READ',
  ]);
  type Pending = {
    ref: GitHubTicketRef;
    configured: ConfiguredRepository;
    ticket: GitHubTicketRef;
    observedAt: string;
    label: { id: number; name: string };
    relabeled: boolean;
  };
  type Outcome = { view: CandidateView; waitSeconds?: number; failed?: boolean };
  // Only a GitHub source with `discover: true` admits new Tickets; the round
  // still lists and re-evaluates the repository, so Works already admitted keep being tracked.
  const discovers = (configured: ConfiguredRepository) =>
    deps.access.sources.some(
      source => source.tracker === 'github' && source.discover && source.repository.toLowerCase() === configured.repository.toLowerCase(),
    );
  const held = (ref: TicketRef, holds: Hold[], observedAt = new Date().toISOString()): CandidateView => ({ ticket: ref, observedAt, outcome: 'held', holds });
  /** In a source with a `triage` block, `needs-triage` present suspends admission by the admission label. */
  const suspendedByTriage: Hold = {
    code: 'ADMISSION_SUSPENDED_BY_TRIAGE',
    nextStep:
      'The Ticket carries needs-triage in a source with Triage: admission by the admission label is suspended and nothing is written to the Ticket. ' +
      'It is admitted on a later poll once needs-triage is gone.',
  };

  /** The Work that answers for a listed Ticket; none when it was never admitted or its label asks for another cycle. */
  const answeringWork = (indexed: { work_id: string; relabeled: boolean } | undefined) => (indexed?.relabeled === false ? indexed.work_id : undefined);
  const pausedAtAdmission: Hold = { code: 'GLOBAL_PAUSE', nextStep: 'Pause committed before admission; unpause to admit on the next poll.' };
  const refusalHolds = (codes: readonly NewCycleRefusalCode[]) => codes.map(code => ({ code, nextStep: newCycleRefusalSteps[code] }));
  const relabeledLimitation = 'Another cycle of a Ticket the Factory worked on: the pull requests associated with it are not read, as for `new`.';

  /** Entry authorization of a re-read GitHub Ticket; `needs-triage` in a source with a `triage` block suspends it whatever else holds. */
  function entryDecision(configured: ConfiguredRepository, ref: GitHubTicketRef, facts: Parameters<typeof evaluateEntry>[0]['facts']) {
    const triage = deps.triage?.githubTriage(configured.repository);
    const labels = facts.kind === 'observed' ? facts.labels.map(label => label.name) : [];
    if (triage && suspendsAdmission(triage, labels, false)) return { authorized: false as const, holds: [suspendedByTriage] };
    return evaluateEntry({ configuredLabel: configured.label, listed: ref, facts });
  }
  /** Why a Card is not a candidate: suspended by `needs-triage`, or its entry label is gone. Neither is commented. */
  const notCandidateHold = (source: JiraSource, evaluated: JiraCandidateEvaluation): Hold =>
    evaluated.suspendedByTriage
      ? suspendedByTriage
      : {
          code: 'LABEL_NOT_PRESENT',
          nextStep: `The Card no longer carries the entry label "${source.label}" in its project; nothing is admitted and nothing is commented.`,
        };
  /** Triage requests of a repository's source, after its admissions (one pass at a time). */
  const githubTriageRound = async (scope: ConfiguredRepository) => {
    await deps.triage?.github(scope);
  };

  /** Phase 1: index, pause, configured repository and current Ticket facts. Authorized candidates wait for the shared publication read. */
  async function entry(ref: GitHubTicketRef): Promise<Outcome | { pending: Pending }> {
    const existing = await deps.indexed(ref);
    const answering = answeringWork(existing);
    if (answering) return { view: { ticket: ref, observedAt: new Date().toISOString(), outcome: 'existing', work_id: answering } };
    if (await deps.paused())
      return {
        view: held(ref, [{ code: 'GLOBAL_PAUSE', nextStep: 'Global pause holds new admissions; tracking continues. Unpause to admit on the next poll.' }]),
      };
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === ref.repository.toLowerCase());
    if (configured && !discovers(configured))
      return {
        view: held(ref, [
          {
            code: 'SOURCE_DISCOVERY_DISABLED',
            nextStep:
              'This repository is not a GitHub Ticket source with discovery on; add `{tracker: github, repository, discover: true}` to ticketSources to admit new Tickets.',
          },
        ]),
      };
    if (!configured) {
      const result = evaluateEntry({ configuredLabel: undefined, listed: ref, facts: { kind: 'unavailable', code: 'NOT_READ', nextStep: '' } });
      return { view: held(ref, result.authorized ? [] : result.holds) };
    }
    const facts = await guarded(configured.repository, () => tracker.readTicket(ref));
    const decision = entryDecision(configured, ref, facts);
    if (decision.authorized && facts.kind === 'observed')
      return { pending: { ref, configured, ticket: facts.ticket, observedAt: facts.observedAt, label: decision.label, relabeled: existing !== undefined } };
    return { view: held(ref, decision.authorized ? [] : decision.holds, facts.observedAt), ...unavailableSignals(facts, transient) };
  }

  /**
   * ONE read of the environment declaration per configured repository and commit (null: the tip of `base`, the trunk unless a Stacked
   * Work starts over its Base's branch) per round, shared by the Works admitted and re-evaluated in that round.
   */
  const environmentReads = new Map<string, Promise<EnvironmentDeclarationObservation>>();
  const readEnvironment = (configured: ConfiguredRepository, attemptId: string, commit: string | null = null, base = configured.base) => {
    const key = `${attemptId}:${configured.repository.toLowerCase()}:${commit ?? `tip:${base}`}`;
    let read = environmentReads.get(key);
    if (!read) {
      read = readEnvironmentAt(repository, configured, commit, base);
      for (const old of environmentReads.keys()) if (!old.startsWith(`${attemptId}:`)) environmentReads.delete(old);
      environmentReads.set(key, read);
    }
    return read;
  };

  /** Phase 2: ONE publication read per configured repository per cycle, where each authorized candidate reads its own timeline and the pull
   * requests it links (a Ticket's failure stays with that Ticket), then admission. */
  async function publish(pending: Pending[], attemptId: string): Promise<Map<Pending, Outcome>> {
    const outcomes = new Map<Pending, Outcome>();
    const groups = new Map<ConfiguredRepository, Pending[]>();
    for (const item of pending) {
      // Another cycle of a Ticket the Factory worked on: the earlier cycles' pull requests are associated with it, and, as for `new`, nothing
      // of them is adopted or decides the new cycle.
      if (item.relabeled) outcomes.set(item, await admitGitHub(item, attemptId, { observedAt: item.observedAt, limitations: [relabeledLimitation] }));
      else groups.set(item.configured, [...(groups.get(item.configured) ?? []), item]);
    }
    for (const [configured, items] of groups) {
      const publication = await guarded(configured.repository, () =>
        repository.findPublication({ repo: configured, issueNumbers: items.map(item => item.ref.number), knownBranches: [] }),
      );
      for (const item of items) {
        const issue = publication.kind === 'observed' ? publication.issues[String(item.ref.number)] : undefined;
        const facts: PublicationFacts =
          publication.kind !== 'observed'
            ? publication
            : !issue
              ? { kind: 'unavailable', code: 'PUBLICATION_NOT_REPORTED', nextStep: 'The adapter did not report this Ticket; nothing is concluded.' }
              : issue.completeness === 'incomplete'
                ? {
                    kind: 'unavailable',
                    code: issue.code,
                    nextStep: issue.nextStep,
                    ...(issue.waitSeconds !== undefined ? { waitSeconds: issue.waitSeconds } : {}),
                  }
                : { kind: 'observed', repositoryId: publication.repositoryId, candidates: issue.candidates };
        const decision = evaluatePublication({ facts, ownBranches: [] });
        if (!decision.clear || publication.kind !== 'observed') {
          outcomes.set(item, {
            view: held(item.ref, decision.clear ? [] : decision.holds, publication.observedAt),
            ...(facts.kind === 'unavailable' && facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
            ...(facts.kind === 'unavailable' && transient.has(facts.code) ? { failed: true } : {}),
          });
          continue;
        }
        outcomes.set(item, await admitGitHub(item, attemptId, { observedAt: publication.observedAt, limitations: publication.limitations }));
      }
    }
    return outcomes;
  }
  async function admitGitHub(item: Pending, attemptId: string, publication: { observedAt: string; limitations: string[] }): Promise<Outcome> {
    const { configured } = item;
    const environment = await readEnvironment(configured, attemptId);
    const admitted = await deps.admit({
      ticket: item.ticket,
      repository: { repository: configured.repository, repositoryId: item.ticket.repositoryId, base: configured.base },
      observedAt: item.observedAt,
      label: item.label,
      publication,
      environment,
    });
    if (admitted.kind === 'paused') return { view: held(item.ref, [pausedAtAdmission]) };
    if (admitted.kind === 'refused') return { view: held(item.ref, refusalHolds(admitted.codes)) };
    return { view: { ticket: item.ref, observedAt: new Date().toISOString(), outcome: admitted.kind, work_id: admitted.work_id } };
  }

  /**
   * The declaration of a pending Work is re-read each round at the base its next checkout is built on, so that what the Work shows is
   * what its next Execution prepares: until it is pinned, and while that base is the tip of the base branch or another commit than the
   * pinned one. Returns what that read contributes to the round (a service-indicated wait, a transient failure).
   */
  async function refreshEnvironment(
    work: PendingWork,
    configured: ConfiguredRepository | undefined,
    attemptId: string,
  ): Promise<{ waitSeconds: number | undefined; failed: boolean }> {
    const commit = environmentCommit(work);
    const current = work.environment;
    if (!configured || !deps.recordEnvironment || !current || (current.state === 'pinned' && current.pin.commit === commit))
      return { waitSeconds: undefined, failed: false };
    const observation = await readEnvironment(configured, attemptId, commit, startBranch(work));
    await deps.recordEnvironment(work.work_id, observation);
    if (observation.kind !== 'unavailable') return { waitSeconds: undefined, failed: false };
    return { waitSeconds: observation.waitSeconds, failed: transient.has(observation.code) };
  }

  /**
   * Phase 3: fresh native dependency evaluation of every open pending Work of the repository, in FIFO order, recorded durably with the
   * round's attempt id. Tracking continues while paused. A wait window stops the round; the rest stay not current (held).
   */
  async function dependencies(
    listing: { repositoryId: number; dependencySummaries: Record<number, DependencySummary> },
    attemptId: string,
    configured: ConfiguredRepository,
  ): Promise<{ waitSeconds?: number; failed: boolean }> {
    let waitSeconds: number | undefined;
    let failed = false;
    for (const work of await deps.pending(listing.repositoryId)) {
      if (waitSeconds !== undefined) break;
      // The GitHub round evaluates only Works whose Ticket ORIGIN is GitHub; a Work of another origin in this destination is never judged here.
      if (work.ticket.tracker !== 'github') continue;
      const refreshed = await refreshEnvironment(work, configured, attemptId);
      waitSeconds = widerWait(waitSeconds, refreshed.waitSeconds);
      if (refreshed.failed) failed = true;
      const evaluated = await evaluateAndRecord(work, attemptId, listing.dependencySummaries[work.ticket.issueId]);
      waitSeconds = widerWait(waitSeconds, evaluated.waitSeconds);
      failed ||= evaluated.failed;
    }
    if (waitSeconds !== undefined) return { waitSeconds, failed };
    const reread = await attributed(deps.access.github, 'dependency-rereads', async () =>
      rereadPublished((await deps.published?.(listing.repositoryId)) ?? [], 'github', listing.dependencySummaries, attemptId),
    );
    return { ...(reread.waitSeconds !== undefined ? { waitSeconds: reread.waitSeconds } : {}), failed: failed || reread.failed };
  }

  /**
   * The published Works of the repository whose Ticket's summary in the listing changed since their last evaluation, or says nothing: their
   * Dependencies are read again in full, so that a Dependency linked after the publication is noticed at no request while nothing changes.
   * A Work whose Ticket the listing did not show is left as it is.
   */
  async function rereadPublished(
    published: PublishedWork[],
    tracker: TicketRef['tracker'],
    summaries: Record<number | string, DependencySummary>,
    attemptId: string,
  ): Promise<{ waitSeconds?: number; failed: boolean }> {
    let waitSeconds: number | undefined;
    let failed = false;
    for (const work of published) {
      if (waitSeconds !== undefined) break;
      const listed = rereadDue(work, tracker, summaries);
      if (!listed) {
        await placeAgain(work);
        continue;
      }
      const evaluated = await evaluateAndRecord(work, attemptId, listed);
      waitSeconds = widerWait(waitSeconds, evaluated.waitSeconds);
      failed ||= evaluated.failed;
    }
    return { ...(waitSeconds !== undefined ? { waitSeconds } : {}), failed };
  }

  /**
   * A published Work that waits only because its Dependency has no pull request yet (a transitory wait) has its place on the stack judged
   * again on every round from its last evaluation and the local facts of the Base: the Dependency's publication changes no summary, so it is
   * noticed at no request to the tracker. A new place is recorded; the same wait is left as it is. So is the place of a Work whose own pile
   * could not be moved onto its Dependency: it waits for the Done.
   */
  async function placeAgain(work: PublishedWork) {
    const latest = work.dependencies?.latest;
    if (!latest || !placeDue(work, latest)) return;
    const place = (await deps.stackBase?.(work.work_id, latest)) ?? null;
    if (place && 'notStacked' in place && place.notStacked.code === 'BASE_NOT_PUBLISHED') return;
    const { stackedOn: _stackedOn, released: _released, notStacked: _notStacked, ...observed } = latest;
    await deps.record(work.work_id, { ...observed, evaluationId: randomUUID(), evaluatedAt: new Date().toISOString(), ...place });
  }

  /** Whether the Work's place is judged again: it waits for its Dependency to publish, or its pile could not move onto it (it waits for the Done). */
  const placeDue = (work: PublishedWork, latest: DependencyEvaluation) =>
    latest.notStacked?.code === 'BASE_NOT_PUBLISHED' || (Boolean(latest.stackedOn) && work.stackStop?.cause === 'pile-not-moved');

  /** The listing's summary of a published Work's Ticket when its Dependencies must be read again. */
  function rereadDue(work: PublishedWork, tracker: TicketRef['tracker'], summaries: Record<number | string, DependencySummary>): DependencySummary | undefined {
    // A listing summarizes only its own tracker's Tickets (a Jira issue id and a GitHub one may be the same number).
    const listed = work.ticket.tracker === tracker ? summaries[work.ticket.issueId] : undefined;
    return listed && dependenciesMayHaveChanged(listed, work.dependencies?.latest?.summary) ? listed : undefined;
  }

  /** One fresh evaluation of a Work's Dependencies, recorded with the listing's summary it answers; returns what its read contributes to the round. */
  async function evaluateAndRecord(
    work: { work_id: string; ticket: TicketRef },
    attemptId: string,
    summary: DependencySummary | undefined,
  ): Promise<{ waitSeconds: number | undefined; failed: boolean }> {
    const { evaluation, observation } = await evaluateWorkDependencies(
      deps.ticketAccess,
      deps.ownCycles,
      work.ticket,
      attemptId,
      async result => (await deps.stackBase?.(work.work_id, result)) ?? null,
    );
    await deps.record(work.work_id, withSummary(evaluation, summary));
    let waitSeconds: number | undefined;
    let failed = false;
    const transientCodes = work.ticket.tracker === 'jira' ? jiraTransient : transient;
    for (const problem of observation.problems) {
      waitSeconds = widerWait(waitSeconds, problem.waitSeconds);
      if (problem.observedCode && transientCodes.has(problem.observedCode)) failed = true;
    }
    return { waitSeconds, failed };
  }

  /** What the views of a round that observed the repository's listing say of the admission refusals of its Tickets (recorded before any Notice is sent). */
  const recordRefusals = (scope: ConfiguredRepository, views: CandidateView[]) => deps.refusals?.({ repository: scope.repository, label: scope.label, views });

  /**
   * With the GitHub rate limit in its reserve, a repository without an open Work waits for the window to end: what is left goes to the
   * Works. Its last observation stays, with the reason; nothing is listed and no Ticket is admitted meanwhile.
   */
  async function reserved(entry_: RepositoryState): Promise<boolean> {
    const quota = deps.access.github?.quota(entry_.scope.installationId);
    if (!pollingReserve({ quota, openWorks: false })) return false;
    const reserve = pollingReserve({ quota, openWorks: (await deps.openWorks?.(entry_.scope.repository)) ?? true });
    if (!reserve) return false;
    entry_.view = {
      ...entry_.view,
      // Never observed yet: it is not read, as a repository whose listing is unavailable.
      ...(entry_.view.state === 'pending' ? { state: 'unavailable' as const, completeness: 'incomplete' as const } : {}),
      code: 'GITHUB_QUOTA_RESERVED',
      waitSeconds: reserve.waitSeconds,
      nextStep:
        `${reserve.remaining} of ${reserve.limit} GitHub requests are left until the window ends; they go to the open Works. ` +
        'This repository has none, so it is polled again when the window ends.',
      nextPollInSeconds: reserve.waitSeconds,
    };
    entry_.dueAt = deps.clock.monotonic() + reserve.waitSeconds * 1000;
    return true;
  }

  /** One repository's round, unless the rate limit's reserve holds it back. */
  async function pollRepository(entry_: RepositoryState) {
    if (!(await reserved(entry_))) await cycle(entry_);
  }

  async function cycle(entry_: RepositoryState) {
    const attemptId = randomUUID();
    attempts.set(entry_.scope.repository.toLowerCase(), attemptId);
    const listing = await guarded(entry_.scope.repository, () => tracker.listCandidates(entry_.scope));
    let delay: number;
    if (listing.kind !== 'observed') {
      entry_.failures++;
      delay = pollDelaySeconds({
        intervalSeconds: interval,
        outcome: 'unavailable',
        consecutiveFailures: entry_.failures,
        ...(listing.waitSeconds !== undefined ? { waitSeconds: listing.waitSeconds } : {}),
      });
      entry_.view = {
        repository: entry_.scope.repository,
        label: entry_.scope.label,
        state: 'unavailable',
        observedAt: listing.observedAt,
        completeness: 'incomplete',
        absenceProven: false,
        code: listing.code,
        ...(listing.waitSeconds !== undefined ? { waitSeconds: listing.waitSeconds } : {}),
        nextStep: `Listing unavailable; absence of Tickets, labels or pull requests is not concluded. ${listing.nextStep}`,
        consecutiveFailures: entry_.failures,
        nextPollInSeconds: delay,
        candidates: null,
      };
    } else {
      const slots: (Outcome | { pending: Pending } | { notEvaluated: TicketRef })[] = [];
      let waitSeconds: number | undefined;
      const wait = (outcome: Outcome) => {
        if (outcome.waitSeconds !== undefined) waitSeconds = Math.max(waitSeconds ?? 0, outcome.waitSeconds);
      };
      for (const ref of listing.candidates) {
        if (waitSeconds !== undefined) {
          slots.push({ notEvaluated: ref });
          continue;
        }
        const result = await entry(ref);
        if ('view' in result) wait(result);
        slots.push(result);
      }
      const pending = slots.flatMap(slot => ('pending' in slot ? [slot.pending] : []));
      const published = pending.length && waitSeconds === undefined ? await publish(pending, attemptId) : new Map<Pending, Outcome>();
      for (const outcome of published.values()) wait(outcome);
      const outcomes: Outcome[] = slots.map(slot =>
        'notEvaluated' in slot
          ? {
              view: {
                ticket: slot.notEvaluated,
                observedAt: new Date().toISOString(),
                outcome: 'not-evaluated',
                reason: 'GitHub wait window open; evaluated on a later poll.',
              },
            }
          : 'pending' in slot
            ? (published.get(slot.pending) ?? {
                view: {
                  ticket: slot.pending.ref,
                  observedAt: new Date().toISOString(),
                  outcome: 'not-evaluated',
                  reason: 'GitHub wait window open; evaluated on a later poll.',
                },
              })
            : slot,
      );
      let failed = outcomes.some(outcome => outcome.failed);
      if (waitSeconds === undefined) {
        const evaluated = await dependencies(listing, attemptId, entry_.scope);
        if (evaluated.waitSeconds !== undefined) waitSeconds = evaluated.waitSeconds;
        failed ||= evaluated.failed;
      }
      entry_.failures = failed ? entry_.failures + 1 : 0;
      delay = pollDelaySeconds({
        intervalSeconds: interval,
        outcome: failed ? 'unavailable' : 'observed',
        consecutiveFailures: entry_.failures,
        ...(waitSeconds !== undefined ? { waitSeconds } : {}),
      });
      repositoryIds.set(entry_.scope.repository.toLowerCase(), listing.repositoryId);
      const views = outcomes.map(outcome => outcome.view);
      entry_.view = {
        repository: entry_.scope.repository,
        label: entry_.scope.label,
        state: 'observed',
        observedAt: listing.observedAt,
        completeness: 'complete',
        absenceProven: false,
        ...(waitSeconds !== undefined ? { code: 'GITHUB_WAIT_WINDOW', waitSeconds } : failed ? { code: 'CANDIDATE_EVALUATION_FAILED' } : {}),
        consecutiveFailures: entry_.failures,
        nextPollInSeconds: delay,
        candidates: views,
      };
      await recordRefusals(entry_.scope, views);
      // An unlisted repository concludes nothing, for Triage as for admission.
      await githubTriageRound(entry_.scope);
    }
    entry_.dueAt = deps.clock.monotonic() + delay * 1000;
  }

  const executable = () => deps.access.repositories.map(scope => scope.repository);
  const waitOf = (reasons: readonly { waitSeconds?: number }[]) =>
    reasons.reduce<number | undefined>((max, reason) => (reason.waitSeconds === undefined ? max : Math.max(max ?? 0, reason.waitSeconds)), undefined);
  /** What a Jira evaluation's reasons contribute to the Card's outcome: the longest wait and a transient failure. */
  const jiraSignals = (reasons: readonly { waitSeconds?: number; observedCode?: string | undefined }[]) => {
    const waitSeconds = waitOf(reasons);
    return { ...(waitSeconds !== undefined ? { waitSeconds } : {}), ...(jiraTransientIn(reasons) ? { failed: true } : {}) };
  };

  /**
   * One listed Card: index -> pause -> FRESH re-read by ID with the CURRENT source configuration (label, components ->
   * destination) -> admission of an eligible Card to its single revalidated destination, whatever its Dependencies (the round's pending
   * Works evaluate them next, as GitHub's). Refusals create nothing and write nothing to Jira (impediment notices come from the source round); index
   * and pause are checked again inside the admission commit.
   */
  async function jiraEntry(source: JiraSource, ref: JiraTicketRef, attemptId: string): Promise<Outcome & { evaluated?: JiraCandidateEvaluation }> {
    const tracker = deps.access.trackers!.jira!;
    const existing = answeringWork(await deps.indexed(ref));
    if (existing) {
      await deps.presentation?.(existing, ref);
      return { view: { ticket: ref, observedAt: new Date().toISOString(), outcome: 'existing', work_id: existing } };
    }
    if (await deps.paused())
      return {
        view: held(ref, [{ code: 'GLOBAL_PAUSE', nextStep: 'Global pause holds new admissions; tracking continues. Unpause to admit on the next poll.' }]),
      };
    let evaluated;
    try {
      evaluated = await evaluateJiraTicket({ tracker, source, authorizedRepositories: executable(), ticket: ref });
    } catch {
      return {
        view: held(ref, [
          {
            code: 'JIRA_TICKET_UNVERIFIABLE',
            observedCode: 'POLLING_QUERY_FAILED',
            nextStep: 'Unexpected failure while re-reading the Card; nothing is concluded. Polling retries with backoff.',
          },
        ]),
        failed: true,
      };
    }
    const { evaluation, ticket, observedAt } = evaluated;
    if (evaluation.decision === 'not-candidate')
      return {
        evaluated,
        view: held(ticket, [notCandidateHold(source, evaluated)], observedAt),
      };
    if (evaluation.decision !== 'eligible') return { evaluated, view: held(ticket, evaluation.reasons, observedAt), ...jiraSignals(evaluation.reasons) };
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === evaluation.repository.toLowerCase())!;
    const repositoryId = repositoryIds.get(configured.repository.toLowerCase());
    if (repositoryId === undefined)
      return {
        view: held(
          ticket,
          [
            {
              code: 'DESTINATION_NOT_OBSERVED',
              nextStep: `The GitHub identity of ${configured.repository} was not observed by its polling in this run yet; the Card is admitted on a later poll.`,
            },
          ],
          observedAt,
        ),
      };
    return admitJiraCard(source, evaluated, configured, repositoryId, attemptId);
  }

  /** Admission of an eligible Card to its revalidated destination, with the round's environment read, so the Work starts from current facts. */
  async function admitJiraCard(
    source: JiraSource,
    evaluated: JiraCandidateEvaluation,
    configured: ConfiguredRepository,
    repositoryId: number,
    attemptId: string,
  ): Promise<Outcome & { evaluated?: JiraCandidateEvaluation }> {
    const { ticket, observedAt } = evaluated;
    const environment = await readEnvironment(configured, attemptId);
    const admitted = await deps.admit({
      ticket,
      repository: { repository: configured.repository, repositoryId, base: configured.base },
      observedAt,
      environment,
      authorization: {
        source: 'jira-rest',
        basis: {
          sourceConfigured: true,
          siteId: source.siteId,
          projectId: source.projectId,
          label: { name: source.label },
          route: {
            componentIds: source.routes
              .filter(
                route => route.repository.toLowerCase() === configured.repository.toLowerCase() && (evaluated.components ?? []).includes(route.componentId),
              )
              .map(route => route.componentId),
            repository: configured.repository,
          },
        },
      },
    });
    if (admitted.kind === 'paused') return { view: held(ticket, [pausedAtAdmission]) };
    // The Card is told why its label did not start another cycle, as any blocked Card is.
    if (admitted.kind === 'refused') {
      const reasons = refusalHolds(admitted.codes);
      return { evaluated: { ...evaluated, evaluation: { decision: 'blocked', reasons } }, view: held(ticket, reasons, observedAt) };
    }
    // An admitted Card is passed to the notices too: eligible withdraws an unsent impediment notice.
    return { evaluated, view: { ticket, observedAt: new Date().toISOString(), outcome: admitted.kind, work_id: admitted.work_id } };
  }

  const notices = (source: JiraSource, candidates: JiraCandidateEvaluation[]) => deps.noticeImpediments?.(source, candidates).catch(() => undefined);

  /** Jira ticket 04: one round of a Jira source (listing + admissions when discovery is on; re-evaluation of its pending Works always). */
  async function jiraCycle(entry_: SourceState) {
    const { source } = entry_;
    const attemptId = randomUUID();
    attempts.set(jiraSourceKey(source), attemptId);
    const base = {
      tracker: 'jira' as const,
      siteId: source.siteId,
      projectId: source.projectId,
      label: source.label,
      discover: source.discover,
      absenceProven: false as const,
    };
    const tracker = deps.access.trackers?.jira;
    const unavailable = (code: string, nextStep: string, observedAt: string, waitSeconds?: number) => {
      entry_.failures++;
      const delay = pollDelaySeconds({
        intervalSeconds: interval,
        outcome: 'unavailable',
        consecutiveFailures: entry_.failures,
        ...(waitSeconds !== undefined ? { waitSeconds } : {}),
      });
      entry_.view = {
        ...base,
        state: 'unavailable',
        observedAt,
        completeness: 'incomplete',
        code,
        ...(waitSeconds !== undefined ? { waitSeconds } : {}),
        nextStep,
        consecutiveFailures: entry_.failures,
        nextPollInSeconds: delay,
        candidates: null,
      };
      entry_.dueAt = deps.clock.monotonic() + delay * 1000;
    };
    if (!tracker) {
      unavailable('JIRA_TRACKER_NOT_COMPOSED', 'This installation has no Jira adapter composed; nothing is read from the source.', new Date().toISOString());
      return;
    }
    const discovered = source.discover
      ? await jiraDiscovery(source, tracker, attemptId)
      : {
          kind: 'observed' as const,
          observedAt: null,
          candidates: null,
          dependencySummaries: {},
          evaluatedCards: [],
          waitSeconds: undefined,
          failed: false,
        };
    if (discovered.kind !== 'observed') {
      const { listing } = discovered;
      unavailable(
        listing.code,
        `Listing unavailable; absence of Cards or labels is not concluded. ${listing.nextStep}`,
        listing.observedAt,
        listing.waitSeconds,
      );
      // Reconciliation of earlier notices still runs (a safe read); nothing new is evaluated.
      await notices(source, []);
      return;
    }
    // Ticket 05: impediment notices of this round's evaluated Cards, after the admissions (one pass at a time, never overlapping).
    await notices(source, discovered.evaluatedCards);
    const pending = await jiraTracking(source, attemptId, discovered.waitSeconds, discovered.dependencySummaries);
    settleJiraRound(entry_, base, {
      ...pending,
      failed: discovered.failed || pending.failed,
      observedAt: discovered.observedAt,
      candidates: discovered.candidates,
    });
    await deps.triage?.jira(source);
  }

  /** Jira ticket 04: the listing of a discovering source and the admission of its Cards, one at a time until Jira asks to wait. */
  async function jiraDiscovery(source: JiraSource, tracker: JiraTracker, attemptId: string) {
    const listing = await guarded(source.siteId, () =>
      tracker.listCandidates({ tracker: 'jira', siteId: source.siteId, url: source.url, projectId: source.projectId, label: source.label }),
    );
    if (listing.kind !== 'observed') return { kind: 'unavailable' as const, listing };
    let waitSeconds: number | undefined;
    let failed = false;
    const candidates: CandidateView[] = [];
    const evaluatedCards: JiraCandidateEvaluation[] = [];
    for (const ref of listing.candidates) {
      if (waitSeconds !== undefined) {
        candidates.push({
          ticket: ref,
          observedAt: new Date().toISOString(),
          outcome: 'not-evaluated',
          reason: 'Jira asked to wait; evaluated on a later poll.',
        });
        continue;
      }
      const outcome = await jiraEntry(source, ref, attemptId);
      if (outcome.evaluated) evaluatedCards.push(outcome.evaluated);
      waitSeconds = widerWait(waitSeconds, outcome.waitSeconds);
      failed ||= Boolean(outcome.failed);
      candidates.push(outcome.view);
    }
    return {
      kind: 'observed' as const,
      observedAt: listing.observedAt,
      candidates,
      dependencySummaries: listing.dependencySummaries,
      evaluatedCards,
      waitSeconds,
      failed,
    };
  }

  /**
   * Pending Works of a Jira source: a FRESH Dependency evaluation of this round (tracking continues while paused or with discovery off),
   * recorded with the listing's summary of the Card (none without a listing).
   */
  async function jiraPending(
    source: JiraSource,
    attemptId: string,
    waitSeconds: number | undefined,
    summaries: Record<string, DependencySummary>,
  ): Promise<{ waitSeconds: number | undefined; failed: boolean }> {
    let failed = false;
    for (const work of (await deps.pendingJira?.(source)) ?? []) {
      if (waitSeconds !== undefined) break;
      if (work.ticket.tracker !== 'jira') continue;
      const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
      const refreshed = await refreshEnvironment(work, configured, attemptId);
      waitSeconds = widerWait(waitSeconds, refreshed.waitSeconds);
      if (refreshed.failed) failed = true;
      const { observation, evaluation } = await evaluateWorkDependencies(
        deps.ticketAccess,
        deps.ownCycles,
        work.ticket,
        attemptId,
        async result => (await deps.stackBase?.(work.work_id, result)) ?? null,
      );
      // The Card re-read by ID names it as Jira does now.
      if (observation.root) await deps.presentation?.(work.work_id, { ...work.ticket, key: observation.root.label, url: observation.root.url });
      await deps.record(work.work_id, withSummary(evaluation, summaries[work.ticket.issueId]));
      waitSeconds = widerWait(waitSeconds, waitOf(observation.problems));
      if (jiraTransientIn(observation.problems)) failed = true;
    }
    return { waitSeconds, failed };
  }

  /** The Dependency tracking of a Jira source round: its pending Works, then its published Works whose Card's links changed in the listing. */
  async function jiraTracking(source: JiraSource, attemptId: string, waitSeconds: number | undefined, summaries: Record<string, DependencySummary>) {
    const pending = await jiraPending(source, attemptId, waitSeconds, summaries);
    if (pending.waitSeconds !== undefined) return pending;
    const reread = await attributed(deps.access.github, 'dependency-rereads', async () =>
      rereadPublished((await deps.publishedJira?.(source)) ?? [], 'jira', summaries, attemptId),
    );
    return { waitSeconds: reread.waitSeconds, failed: pending.failed || reread.failed };
  }

  /** The observed view of a completed Jira source round and its next due time (backoff on a failed round, a service-indicated wait). */
  function settleJiraRound(
    entry_: SourceState,
    base: Pick<JiraSourcePollView, 'tracker' | 'siteId' | 'projectId' | 'label' | 'discover' | 'absenceProven'>,
    round: { waitSeconds: number | undefined; failed: boolean; observedAt: string | null; candidates: CandidateView[] | null },
  ) {
    const { waitSeconds, failed } = round;
    entry_.failures = failed ? entry_.failures + 1 : 0;
    const delay = pollDelaySeconds({
      intervalSeconds: interval,
      outcome: failed ? 'unavailable' : 'observed',
      consecutiveFailures: entry_.failures,
      ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    });
    entry_.view = {
      ...base,
      state: 'observed',
      observedAt: round.observedAt,
      completeness: entry_.source.discover ? 'complete' : null,
      ...(waitSeconds !== undefined ? { code: 'JIRA_WAIT_WINDOW', waitSeconds } : failed ? { code: 'CANDIDATE_EVALUATION_FAILED' } : {}),
      consecutiveFailures: entry_.failures,
      nextPollInSeconds: delay,
      candidates: round.candidates,
    };
    entry_.dueAt = deps.clock.monotonic() + delay * 1000;
  }

  /** One pass over repositories or sources: each due one polls in turn, stopping at a signal. */
  async function pollDue<T extends { dueAt: number }>(entries: T[], signal: AbortSignal, poll: (entry: T) => Promise<void>) {
    for (const entry of entries) {
      if (signal.aborted) break;
      if (entry.dueAt <= deps.clock.monotonic()) await poll(entry);
    }
  }

  /** When the next configured repository or source is due, or one interval from now when the definition gives none. */
  const nextDueSeconds = (pollingSomething: () => boolean, repositories: readonly RepositoryState[], sources: readonly SourceState[]) =>
    pollingSomething() ? Math.min(...repositories.map(entry => entry.dueAt), ...sources.map(entry => entry.dueAt)) : deps.clock.monotonic() + interval * 1000;
  return {
    /** Current polling round of a Work's evaluation source (see `attemptKey`); null before its first round in this owner run. */
    currentAttempt(work: Pick<WorkRecord, 'ticket' | 'repository' | 'authorization'>): string | null {
      return attempts.get(attemptKey(work)) ?? null;
    },
    view(): PollingView {
      const now = deps.clock.monotonic();
      const due = (view: { state: string }, dueAt: number) => (view.state === 'pending' ? null : Math.max(0, Math.ceil((dueAt - now) / 1000)));
      return {
        state,
        intervalSeconds: interval,
        cycles,
        lastCycleAt,
        source: 'in-memory-observation',
        repositories: repositories.map(entry => ({ ...entry.view, nextPollInSeconds: due(entry.view, entry.dueAt) })),
        ...(sources.length ? { sources: sources.map(entry => ({ ...entry.view, nextPollInSeconds: due(entry.view, entry.dueAt) })) } : {}),
        ...(deps.triage?.views().length ? { triage: deps.triage.views() } : {}),
      };
    },
    /** The GitHub identity of an executable repository as its latest listing observed it (undefined: not observed in this run). */
    repositoryId: (repository: string) => repositoryIds.get(repository.toLowerCase()),
    /** Resolves when signalled; rejects only for durable-authority failures (never for remote observation failures). */
    async run(signal: AbortSignal): Promise<void> {
      /** The end of one completed iteration: the cycle's own work, then the unit's signal for it (never a failure of the cycle). */
      const iterationEnded = async () => {
        if (!signal.aborted && deps.afterCycle) await deps.afterCycle();
        deps.heartbeat?.();
      };
      if (!repositories.length && !sources.length && !deps.afterCycle) {
        // Nothing to observe and no cycle after it: never a busy loop.
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener('abort', () => resolve(), { once: true });
        });
        return;
      }
      /** Whether the definition in force gives this owner anything to poll. */
      const pollingSomething = () => repositories.length > 0 || sources.length > 0;
      /** When the next configured repository or source is due (nothing configured: one interval from now). */
      const nextDueAt = () => nextDueSeconds(pollingSomething, repositories, sources);
      try {
        while (!signal.aborted) {
          // The definition in force decides what is polled: an application may bring the first repository, or another source.
          syncDefinitionInForce();
          if (pollingSomething()) {
            state = 'polling';
            await deps.triage?.sweep();
            await pollDue(repositories, signal, pollRepository);
            // Jira sources after the GitHub repositories: a destination's GitHub identity is then observed in this iteration.
            await pollDue(sources, signal, jiraCycle);
            cycles++;
            lastCycleAt = new Date().toISOString();
          }
          await iterationEnded();
          if (signal.aborted) break;
          state = pollingSomething() ? 'sleeping' : 'disabled';
          await deps.clock.sleep(Math.max(0, nextDueAt() - deps.clock.monotonic()), signal);
        }
      } finally {
        state = 'stopped';
      }
    },
  };
}

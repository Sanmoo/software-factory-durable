import type { AccessDependencies, ChecksEvaluation, ChecksView, ConfiguredRepository } from '../types.js';
import { evaluateChecks, type ChecksExpectation, type ChecksObservation } from '../rules/checks.js';
import { definitionRemovalImpeded } from '../rules/definition-removal.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { outOfDraftBlock, requiresBaseProtection } from '../rules/publication.js';
import { allOf, guardedChange, openCurrentWork, readWork, type WorkRecord } from './work-record.js';
import { observeBaseMerge } from './base-merge.js';
import type { Session } from './store.js';

// Ticket 15 (spec §9.2): explanation of the GitHub required checks of the Work's linked own pull request (ticket 14), as TRACKING inside the
// existing owner loop: safe reads outside any commit, one commit per explanation, never a Slot, a queue entry, an impediment, a repair or a
// readiness decision. Nothing new: no broker, scheduler or registry.

/**
 * `requirementsBase`: the trunk, whose rules GitHub applies to the pull request, also when it targets its Base's branch in a stack. Only the
 * rules: the base tip read with them stays the pull request's own base's (its Base's branch in a stack), the one a Repair goes onto.
 */
export type ChecksTarget = { number: number; nodeId: string; expect: ChecksExpectation; requirementsBase: string };

/** The Operator's `requireBaseProtection: false` waives the base rules as a source of required checks; absent or true, they are required. */
const rulesWaiver = (configured: Pick<ConfiguredRepository, 'requireBaseProtection'> | undefined) =>
  requiresBaseProtection(configured?.requireBaseProtection) ? {} : { baseRulesWaived: true };

function targetOf(
  work: WorkRecord,
  publication: WorkRecord['publication'] | null | undefined,
  configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>,
): ChecksTarget | null {
  const pull = publication?.pullRequest;
  if (work.result !== 'open' || !publication || !pull) return null;
  return {
    number: pull.number,
    nodeId: pull.nodeId,
    requirementsBase: work.repository.base,
    expect: {
      own: {
        pullRequestId: pull.pullRequestId,
        nodeId: pull.nodeId,
        number: pull.number,
        headRef: pull.headRef,
        base: publication.base,
        authorId: pull.author.id,
      },
      repositoryId: work.repository.repositoryId,
      linkedHeads: [...new Set([pull.headSha, ...(publication.linkedHeads ?? [])])].slice(0, 20),
      localRequiredChecks: [...(publication.verified?.requiredChecks ?? [])].slice(0, 32),
      ...rulesWaiver(configured),
    },
  };
}

/**
 * The linked own PR of an open Work whose publication is `published`, or null: nothing else is ever evaluated or adopted here.
 * `configured`, the Work's repository configuration, carries the Operator's decision on the base rules; absent, they are required.
 */
export function checksTarget(work: WorkRecord, configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>): ChecksTarget | null {
  const publication = work.result === 'open' && work.publication?.state === 'published' ? work.publication : null;
  return targetOf(work, publication, configured);
}

/**
 * The linked own PR of an open Work whose last publication was refused (`not-publishable`): the fresh revalidation of an open correction
 * reads it before its Repair starts. Never tracked nor adopted for readiness.
 */
export function repairOwnPullRequestTarget(work: WorkRecord, configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>): ChecksTarget | null {
  const publication = work.result === 'open' && work.publication?.state === 'not-publishable' ? work.publication : null;
  return ownPullRequestOf(work) !== null ? targetOf(work, publication, configured) : null;
}

/**
 * The linked own PR of an open Work whose publication is blocked because that PR is out of draft (`outOfDraftBlock`): the readiness pass reads it to
 * return it to draft, never to mark it ready.
 */
export function outOfDraftTarget(work: WorkRecord, configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>): ChecksTarget | null {
  return work.result === 'open' && outOfDraftBlock(work) ? targetOf(work, work.publication, configured) : null;
}

/** The own PR the readiness pass evaluates: the published one, or the one whose publication is blocked because it is out of draft. */
export function readinessTarget(work: WorkRecord, configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>): ChecksTarget | null {
  return checksTarget(work, configured) ?? outOfDraftTarget(work, configured);
}

/** The own PR whose checks a repair reads: the published one, or the refused one of an open correction. */
export function repairChecksTarget(work: WorkRecord, configured?: Pick<ConfiguredRepository, 'requireBaseProtection'>): ChecksTarget | null {
  return checksTarget(work, configured) ?? repairOwnPullRequestTarget(work, configured);
}

const codes = (evaluation: ChecksEvaluation) =>
  evaluation.reasons.map(reason => `${reason.category}:${reason.code}${reason.subject ? `:${reason.subject}` : ''}`);
const summary = (evaluation: ChecksEvaluation): ChecksView['history'][number] => ({
  at: evaluation.at,
  headSha: evaluation.pullRequest.headSha,
  outcome: evaluation.outcome,
  reasons: codes(evaluation),
});

/**
 * Records one explanation for the PR it was computed for: only while the Work is still open, current and linked to that SAME own PR.
 * An identical explanation replaces the latest one; a different one (outcome, head or reasons) pushes the previous one to the bounded
 * history and appends one history event. Never touches queue, Slots, impediments or the publication record.
 */
export async function recordChecks(
  session: Session,
  work_id: string,
  target: Pick<ChecksTarget, 'number' | 'nodeId'>,
  evaluation: ChecksEvaluation,
): Promise<'recorded' | 'stale'> {
  const sameTarget = (work: WorkRecord) => {
    const current = repairChecksTarget(work) ?? outOfDraftTarget(work);
    return !!current && current.number === target.number && current.nodeId === target.nodeId;
  };
  return guardedChange(session, work_id, allOf(openCurrentWork, sameTarget), work => {
    const previous = work.checks?.latest ?? null;
    const changed =
      !previous ||
      previous.outcome !== evaluation.outcome ||
      previous.pullRequest.headSha !== evaluation.pullRequest.headSha ||
      JSON.stringify(codes(previous)) !== JSON.stringify(codes(evaluation));
    const history = work.checks?.history ?? [];
    work.checks = { latest: evaluation, history: changed && previous ? [...history, summary(previous)].slice(-10) : history };
    if (changed)
      work.history.push({
        at: evaluation.at,
        event: 'checks-evaluated',
        origin: 'controller-checks',
        detail:
          `${evaluation.outcome}@${evaluation.pullRequest.headSha ?? 'unknown'}:${evaluation.reasons.map(reason => `${reason.code}${reason.subject ? `:${reason.subject}` : ''}`).join(',')}`.slice(
            0,
            512,
          ),
      });
    return 'recorded' as const;
  });
}

/** Equality of two explanations apart from their instants: an identical one is never rewritten (no commit). */
export const checksFingerprint = (evaluation: ChecksEvaluation) => JSON.stringify({ ...evaluation, at: null, observedAt: null, completedAt: null });
const stable = new Set<ChecksEvaluation['outcome']>(['satisfied', 'failing', 'blocked', 'not-applicable']);
/** Largest service-indicated wait (seconds) of any read of the observation (rate limit), or 0. */
const waitOf = (observation: ChecksObservation | { kind: 'unchanged' }) => {
  if (observation.kind === 'unchanged') return 0;
  if (observation.kind === 'unavailable') return observation.waitSeconds ?? 0;
  const reads = [
    observation.baseTip,
    observation.classic,
    observation.rules,
    observation.checkRuns,
    observation.statuses,
    observation.comparison,
    observation.recheck,
    observation.final.baseTip,
    observation.final.classic,
    observation.final.rules,
  ];
  return Math.max(0, ...reads.map(read => (read && read.state === 'unknown' ? (read.waitSeconds ?? 0) : 0)));
};

export type ChecksTrackerOptions = {
  session: Session;
  access: AccessDependencies;
  readWorks(): Promise<WorkRecord[]>;
  busy(work_id: string): boolean;
  /** Monotonic clock (the polling clock in production). */
  clock?: { monotonic(): number };
  /** Per-Work minimum interval between reads (production: the polling interval). */
  minIntervalMs?: number;
  /** A stable explanation (satisfied/failing/blocked/not-applicable) of an unchanged head is fully re-read only this often; in between a
   * light read of the PR alone detects a new head. Default: 10 x minIntervalMs. A base rule blocking the human merge, and a mergeability
   * GitHub is still computing, are fully re-read sooner: see `nextFullDue`. */
  stableIntervalMs?: number;
  /** At most this many PR reads per pass. */
  perPass?: number;
  /** Rate bound per unit of time: at most `reads` FULL collections per `ms` (sliding window) for the whole installation. */
  window?: { ms: number; reads: number };
};

/**
 * The checks tracking pass, run by the owner loop AFTER each polling cycle and its dispatch tick (never on the dispatch critical path).
 * Per Work: a minimum interval, exponential backoff on unavailable reads honouring GitHub's waits, light reads of an unchanged stable head,
 * and a global sliding-window bound on full collections. A Work with a running activity is skipped. An explanation identical to the
 * recorded one is not committed. Memory only (rebuilt after restart: then every linked PR is due once).
 */
/**
 * The explanation of a full read (none for a light read that found nothing new). GitHub's rebase of a Stacked Work after its Base's merge, once adopted, is explained against the record it
 * became (trunk, new head). shortcut: a refused candidate reads its signals again on each full read (bounded by the schedule); its reasons
 * reach the Work's history only when they change. The checks adopt GitHub's rebase and retarget only: the Factory's own push is the
 * Discovery's, which re-reads a base change on each cycle.
 */
async function explain(input: {
  session: Session;
  repository: AccessDependencies['repository'];
  configured: ConfiguredRepository | undefined;
  work: WorkRecord;
  works: readonly WorkRecord[];
  target: ChecksTarget;
  observation: ChecksObservation | { kind: 'unchanged' };
}): Promise<{ target: ChecksTarget; evaluation: ChecksEvaluation | null }> {
  const { configured, observation } = input;
  if (observation.kind === 'unchanged') return { target: input.target, evaluation: null };
  const evaluation = evaluateChecks({ at: new Date().toISOString(), expect: input.target.expect, observation });
  if (!configured || observation.kind !== 'observed') return { target: input.target, evaluation };
  const adopted = await observeBaseMerge({ ...input, repo: configured, pull: evaluation.pullRequest });
  const fresh = adopted?.outcome === 'adopted' ? await readWork(input.session, input.work.work_id) : undefined;
  const target = fresh ? checksTarget(fresh, configured) : null;
  return target
    ? { target, evaluation: evaluateChecks({ at: new Date().toISOString(), expect: target.expect, observation }) }
    : { target: input.target, evaluation };
}

type Schedule = { dueAt: number; fullDueAt: number; failures: number; unknown: UnknownRun | null };
/** The full reads of an unchanged head and base that GitHub answered with unknown mergeability, and the pull request they read. */
type UnknownRun = { reads: number; key: string };
/** Whether this is the same question to GitHub: a new head or a new base makes the mergeability a new one, so a run restarts. */
const mergeabilityKey = (pull: ChecksEvaluation['pullRequest']) => `${pull.headSha ?? 'unknown'}|${pull.baseRef ?? 'unknown'}|${pull.baseTip ?? 'unknown'}`;

export function createChecksTracker(deps: ChecksTrackerOptions) {
  const clock = deps.clock ?? { monotonic: () => performance.now() };
  const minIntervalMs = deps.minIntervalMs ?? 60000;
  const stableIntervalMs = deps.stableIntervalMs ?? 10 * minIntervalMs;
  const perPass = deps.perPass ?? 2;
  const window = deps.window ?? { ms: 10 * 60000, reads: 20 };
  const schedule = new Map<string, Schedule>();
  const full: number[] = [];
  const configuredOf = (work: WorkRecord) => deps.access.repositories.find(item => item.repository.toLowerCase() === work.repository.repository.toLowerCase());
  /**
   * The unknown-mergeability run this full read leaves: null when it knew the mergeability. GitHub recomputes the mergeability of every open
   * pull request when the base moves, so an unknown one is transient evidence; its deadline backs off, so a run of unknown answers never
   * spends the installation's read window on one pull request.
   */
  const unknownRun = (state: Schedule, evaluation: ChecksEvaluation | null): UnknownRun | null => {
    if (!evaluation || evaluation.conflict !== 'unknown') return null;
    const key = mergeabilityKey(evaluation.pullRequest);
    return { key, reads: state.unknown?.key === key ? state.unknown.reads + 1 : 1 };
  };
  /**
   * When the next FULL collection of the pull request is due, and the unknown-mergeability run it leaves for it. A light read leaves the
   * deadline as it was; an unreadable observation is due at once. A base rule blocking the human merge is re-read every polling cycle, so its
   * removal reaches readiness without a command. An unknown mergeability is re-read on the next polling cycle as well, and only a run of
   * unknown answers backs off, one, two, four and eight cycles, never past the stable interval.
   */
  const nextFullDue = (
    observation: ChecksObservation | { kind: 'unchanged' },
    evaluation: ChecksEvaluation | null,
    state: Schedule,
    now: number,
  ): Pick<Schedule, 'fullDueAt' | 'unknown'> => {
    if (observation.kind === 'unchanged') return { fullDueAt: state.fullDueAt, unknown: state.unknown };
    if (observation.kind !== 'observed') return { fullDueAt: 0, unknown: null };
    const unknown = unknownRun(state, evaluation);
    if (evaluation?.reasons.some(reason => reason.category === 'merge')) return { fullDueAt: now + minIntervalMs, unknown };
    if (unknown) return { fullDueAt: now + Math.min(minIntervalMs * 2 ** Math.min(unknown.reads - 1, 3), stableIntervalMs), unknown };
    return { fullDueAt: now + stableIntervalMs, unknown: null };
  };
  /** No Execution is about to touch the Work and the dispatcher is not working on it: its checks are read only then. */
  const untouched = (work: WorkRecord): boolean => {
    const active = work.execution?.state === 'reserved' || work.execution?.state === 'started';
    return !active && !deps.busy(work.work_id);
  };
  /**
   * A Work whose checks are read now: it has a linked own pull request, nothing is about to touch it, its turn is due and the definition in
   * force still serves the Work (nothing of it is read while its removal lasts).
   */
  const dueNow = (work: WorkRecord, now: number): { work: WorkRecord; target: ChecksTarget; at: number } | null => {
    const target = checksTarget(work, configuredOf(work));
    if (!target || !untouched(work) || definitionRemovalImpeded(work)) return null;
    const at = schedule.get(work.work_id)?.dueAt ?? Number.NEGATIVE_INFINITY;
    return at <= now ? { work, target, at } : null;
  };
  return {
    async pass(signal: AbortSignal) {
      const now = clock.monotonic();
      while (full.length && full[0]! <= now - window.ms) full.shift();
      const listing = await deps.readWorks();
      const due = listing.flatMap(work => dueNow(work, now) ?? []).sort((a, b) => a.at - b.at);
      let reads = 0;
      for (const { work, target } of due) {
        if (signal.aborted || reads >= perPass) return;
        const state = schedule.get(work.work_id) ?? { dueAt: 0, fullDueAt: Number.NEGATIVE_INFINITY, failures: 0, unknown: null };
        const latest = work.checks?.latest ?? null;
        const light =
          latest !== null && stable.has(latest.outcome) && latest.pullRequest.headSha !== null && latest.pullRequest.baseRef !== null && now < state.fullDueAt;
        if (!light && full.length >= window.reads) continue;
        reads++;
        const configured = configuredOf(work);
        const unavailable = (code: string): ChecksObservation => ({
          kind: 'unavailable',
          source: 'github-rest',
          observedAt: new Date().toISOString(),
          repository: work.repository.repository,
          code,
          nextStep: 'Nothing about the checks is concluded; a later cycle reads again.',
        });
        let observation: ChecksObservation | { kind: 'unchanged' };
        if (!configured) observation = unavailable('REPOSITORY_NOT_CONFIGURED');
        else {
          try {
            observation = await deps.access.repository.readPullRequest({
              repo: configured,
              number: target.number,
              requirementsBase: target.requirementsBase,
              ...(light
                ? {
                    unless: {
                      headSha: latest.pullRequest.headSha!,
                      baseRef: latest.pullRequest.baseRef!,
                      // Ticket 16: a draft/ready flip (e.g. a human ready) makes the light read a full one.
                      ...(latest.pullRequest.draft !== null ? { draft: latest.pullRequest.draft } : {}),
                    },
                  }
                : {}),
            });
          } catch {
            observation = unavailable('PULL_REQUEST_QUERY_FAILED');
          }
        }
        if (signal.aborted) return;
        // Every full collection counts against the window, including a light read that found a new head (the adapter then reads everything).
        if (observation.kind !== 'unchanged') full.push(now);
        const failures = observation.kind === 'unavailable' ? state.failures + 1 : 0;
        const delay = Math.max(minIntervalMs * 2 ** Math.min(failures, 4), waitOf(observation) * 1000);
        const explained = await explain({ session: deps.session, repository: deps.access.repository, configured, work, works: listing, target, observation });
        const { evaluation } = explained;
        schedule.set(work.work_id, { dueAt: now + delay, failures, ...nextFullDue(observation, evaluation, state, now) });
        if (!evaluation) continue;
        if (latest && checksFingerprint(latest) === checksFingerprint(evaluation)) continue;
        await recordChecks(deps.session, work.work_id, explained.target, evaluation);
      }
    },
  };
}

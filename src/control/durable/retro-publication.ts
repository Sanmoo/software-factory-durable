import type { JiraTicketRef, JiraTrackerScope, RetroIssueRef } from '../../issue-tracker/index.js';
import type {
  AccessDependencies,
  ConfiguredRepository,
  JiraOriginTracker,
  RetroCandidatePublication,
  RetroCandidateView,
  RetroOptions,
  RetroRepositoryOutput,
  RetroRecord,
} from '../types.js';
import {
  retroCandidateIssueBody,
  retroCandidateTitle,
  retroPublicationAttemptLimit,
  retroPublicationBackoffMs,
  type RetroIssueEvidence,
} from '../rules/retro-publication.js';
import {
  completeRetroPublication,
  holdRetroPublication,
  readRetroDocument,
  readRetros,
  recordRetroCandidatePublication,
  retroRepositoryTarget,
} from './retro.js';
import { codeOf } from '../rules/effect-failures.js';
import { readWorks, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The publication of the repository Candidates of a Retro result: a GitHub issue or a Jira Card with a Triage request, in the result order,
// up to retro.tickets (the ceiling is already recorded in each Candidate's publication). Before creating, the Factory finds the Candidate's
// marker, so a restart or a lost answer never creates the same issue or Card twice; a transient failure holds and is tried again after a
// growing spacing, up to a ceiling: once the ceiling is spent the still pending Candidates stay not published and the Retro concludes. A
// definitive refusal leaves the Candidate not published with the code, and a rate limit holds until the tracker's window ends and spends no
// attempt of the ceiling.

/** The codes a pending Candidate is left with when the configured access cannot publish it. */
const retroPublicationUnavailable = {
  output: 'RETRO_REPOSITORY_OUTPUT_UNAVAILABLE',
  access: 'RETRO_PUBLICATION_UNAVAILABLE',
  search: 'RETRO_MARKER_SEARCH_FAILED',
} as const;
/** The code of an attempt that threw without a code of its own. */
const retroPublicationFailed = 'RETRO_PUBLICATION_FAILED';
/** The code the still pending Candidates receive when the Retro spent its ceiling of publication attempts. */
const retroPublicationExhausted = 'RETRO_PUBLICATION_ATTEMPTS_EXHAUSTED';
const exhaustedReason = `The Retro spent its ceiling of ${retroPublicationAttemptLimit} publication attempts; this Candidate is not published.`;

const outputUnavailableReason = 'The repository output is off or no Ticket source with Triage serves this repository; no issue is created.';
const accessUnavailableReason = 'The installation composed no access to publish the issue of a Candidate.';
const jiraAccessUnavailableReason = 'The installation composed no Jira access to publish the Card of a Candidate.';

type RetroIssueTracker = AccessDependencies['tracker'] & Required<Pick<AccessDependencies['tracker'], 'findRetroIssue' | 'createRetroIssue'>>;
type GitHubTarget = Extract<RetroRepositoryOutput, { tracker: 'github' }>;
type JiraTarget = Extract<RetroRepositoryOutput, { tracker: 'jira' }>;
/** Where one repository output can write: the tracker, its target and configured scope. */
type PublicationAccess =
  | { kind: 'github'; target: GitHubTarget; scope: ConfiguredRepository; tracker: RetroIssueTracker }
  | { kind: 'jira'; target: JiraTarget; scope: JiraTrackerScope; tracker: JiraOriginTracker };
/** What a pass needs to write the pending Candidates of one tracker: where it can write and the cited Works. */
type Publication = PublicationAccess & { works: ReadonlyMap<string, WorkRecord> };
/** What one marker search answered, normalized for both trackers. */
type SearchOutcome<Ref> = { kind: 'observed'; items: readonly Ref[] } | { kind: 'unavailable'; code: string; waitSeconds?: number | undefined };
/** What stopped a pass: the code and, for a rate limit, the tracker's wait in seconds. */
type Held = { held: string; waitSeconds?: number | undefined };
/** The outcome of one Candidate of the pass: the next one, or what stopped the pass. */
type Step = 'next' | Held;
/** The item the tracker already has for a Candidate, found by its marker. */
type Existing<Ref> = { kind: 'found'; ref: Ref } | Held | 'create';
/** The result of one creation on either tracker, as the publication reads it. */
type RetroCreateResult<Ref> =
  { kind: 'created'; ref: Ref } | { kind: 'failed'; code: string; nextStep: string; waitSeconds?: number | undefined } | { kind: 'unknown'; code: string };

export function createRetroPublications(deps: {
  session: Session;
  options: RetroOptions | undefined;
  access?: AccessDependencies | undefined;
  /** The Control calendar instant, in ms: the spacing between publication attempts runs on it. */
  now(): number;
  /** One polling period in ms: the base of the growing spacing between publication attempts. */
  baseMs: number;
  stopped(): boolean;
  paused(): Promise<boolean>;
}) {
  const { session } = deps;
  const nowIso = () => new Date(deps.now()).toISOString();
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const pendingOf = (retro: RetroRecord) => retro.candidates.filter(candidate => candidate.publication?.state === 'pending');

  /** Records every pending Candidate of the Retro with the same reason, one commit each; the last one concludes the Retro. */
  async function notPublished(retro_id: string, pending: readonly RetroCandidateView[], code: string, reason: string) {
    for (const candidate of pending) {
      if (deps.stopped()) return;
      await recordRetroCandidatePublication(session, retro_id, candidate.candidate_id, { state: 'not-published', code, reason });
    }
  }

  /** The body of one Candidate: its marker, the header with the Retro, its text and the links of the Works it cites. */
  function issueBody(retro: RetroRecord, candidate: RetroCandidateView, works: Publication['works']): string {
    const evidence: RetroIssueEvidence[] = candidate.works.map(cited => {
      const work = works.get(cited.work_id);
      return {
        ticket: cited.ticket,
        ticketUrl: work?.ticket.url ?? null,
        pullRequest: work?.pullRequest ?? work?.publication?.pullRequest ?? null,
        moment: cited.moment,
      };
    });
    return retroCandidateIssueBody({
      candidate_id: candidate.candidate_id,
      retro: { retro_id: retro.retro_id, repository: retro.repository, registeredAt: retro.registeredAt },
      text: candidate.text,
      evidence,
    });
  }

  /** The GitHub access of one repository output, or why the installation cannot publish its issues. */
  function githubAccess(target: GitHubTarget): PublicationAccess | { reason: string } {
    const scope = deps.access?.repositories.find(item => same(item.repository, target.repository));
    const tracker = deps.access?.tracker;
    if (!scope || !tracker?.findRetroIssue || !tracker.createRetroIssue) return { reason: accessUnavailableReason };
    return { kind: 'github', target, scope, tracker: tracker as RetroIssueTracker };
  }

  /** The Jira access of one repository output, or why the installation cannot publish its Cards. */
  function jiraAccess(target: JiraTarget): PublicationAccess | { reason: string } {
    const tracker = deps.access?.trackers?.jira;
    if (!tracker?.findRetroCard || !tracker.createRetroCard) return { reason: jiraAccessUnavailableReason };
    const scope: JiraTrackerScope = { tracker: 'jira', siteId: target.siteId, url: target.url, projectId: target.projectId, label: target.retroLabel };
    return { kind: 'jira', target, scope, tracker };
  }

  /** Where one repository output can write, or the reason the configured access cannot publish its Candidates. */
  function publicationAccess(target: RetroRepositoryOutput): PublicationAccess | { reason: string } {
    return target.tracker === 'github' ? githubAccess(target) : jiraAccess(target);
  }

  /** Where the publication can write, or null after recording why its pending Candidates stay not published. */
  async function publicationOf(retro: RetroRecord, pending: readonly RetroCandidateView[]): Promise<Publication | null> {
    const target = retroRepositoryTarget(deps.options, retro.repository);
    if (!target) {
      await notPublished(retro.retro_id, pending, retroPublicationUnavailable.output, outputUnavailableReason);
      return null;
    }
    const access = publicationAccess(target);
    if ('reason' in access) {
      await notPublished(retro.retro_id, pending, retroPublicationUnavailable.access, access.reason);
      return null;
    }
    const works = new Map((await readWorks(session)).map(work => [work.work_id, work]));
    return { ...access, works };
  }

  /**
   * Reads one marker search into the item the Candidate already has: the lowest-numbered match when a duplicate exists, a hold when
   * the search did not conclude, `create` when none exists.
   */
  async function existingItem<Ref>(search: () => Promise<SearchOutcome<Ref>>, idOf: (ref: Ref) => number): Promise<Existing<Ref>> {
    const found = await search().catch(() => null);
    if (!found) return { held: retroPublicationUnavailable.search };
    if (found.kind !== 'observed') return { held: found.code, waitSeconds: found.waitSeconds };
    if (!found.items.length) return 'create';
    return { kind: 'found', ref: [...found.items].sort((a, b) => idOf(a) - idOf(b))[0]! };
  }

  /** The issue the Candidate already has on GitHub, found by its marker. */
  function existingIssue(publication: Extract<Publication, { kind: 'github' }>, candidate: RetroCandidateView): Promise<Existing<RetroIssueRef>> {
    return existingItem(
      async () => {
        const found = await publication.tracker.findRetroIssue(publication.scope, publication.target.retroLabel, candidate.candidate_id);
        return found.kind === 'observed' ? { kind: 'observed', items: found.issues } : found;
      },
      issue => issue.number,
    );
  }

  /** The Card the Candidate already has on Jira, found by its marker. */
  function existingCard(publication: Extract<Publication, { kind: 'jira' }>, candidate: RetroCandidateView): Promise<Existing<JiraTicketRef>> {
    return existingItem(
      async () => {
        const found = await publication.tracker.findRetroCard(publication.scope, candidate.candidate_id);
        return found.kind === 'observed' ? { kind: 'observed', items: found.cards } : found;
      },
      card => Number(card.issueId),
    );
  }

  const githubPublished = (issue: RetroIssueRef): RetroCandidatePublication => ({
    state: 'published',
    issue: { repository: issue.repository, number: issue.number, url: issue.url },
  });
  const cardPublished = (card: JiraTicketRef): RetroCandidatePublication => ({
    state: 'published',
    issue: { tracker: 'jira', siteId: card.siteId, issueId: card.issueId, key: card.key, url: card.url },
  });

  /**
   * One pending Candidate on either tracker: the item it already has (found by its marker), its creation, a definitive refusal recorded as
   * not published, or a hold for the next attempt. `existing` and `create` are the tracker's own operations; `published` is how its item
   * reads in the report.
   */
  async function publishCandidate<Ref>(
    retro_id: string,
    candidate: RetroCandidateView,
    tracker: {
      existing: () => Promise<Existing<Ref>>;
      create: () => Promise<RetroCreateResult<Ref>>;
      published: (ref: Ref) => RetroCandidatePublication;
    },
  ): Promise<Step> {
    const existing = await tracker.existing();
    if (existing === 'create') {
      const created = await tracker.create();
      if (created.kind === 'created') {
        await recordRetroCandidatePublication(session, retro_id, candidate.candidate_id, tracker.published(created.ref));
        return 'next';
      }
      if (created.kind === 'unknown') return { held: created.code };
      if (created.waitSeconds !== undefined) return { held: created.code, waitSeconds: created.waitSeconds };
      await recordRetroCandidatePublication(session, retro_id, candidate.candidate_id, {
        state: 'not-published',
        code: created.code,
        reason: created.nextStep,
      });
      return 'next';
    }
    if ('held' in existing) return existing;
    await recordRetroCandidatePublication(session, retro_id, candidate.candidate_id, tracker.published(existing.ref));
    return 'next';
  }

  /** One pending Candidate on GitHub: an issue with the Retro and Triage request labels. */
  function publishGitHub(retro: RetroRecord, publication: Extract<Publication, { kind: 'github' }>, candidate: RetroCandidateView) {
    return publishCandidate(retro.retro_id, candidate, {
      existing: () => existingIssue(publication, candidate),
      create: async () => {
        const created = await publication.tracker.createRetroIssue(publication.scope, {
          candidateId: candidate.candidate_id,
          title: retroCandidateTitle(candidate.title),
          body: issueBody(retro, candidate, publication.works),
          labels: [publication.target.retroLabel, publication.target.triageRequestLabel],
        });
        return created.kind === 'created' ? { kind: 'created' as const, ref: created.issue } : created;
      },
      published: githubPublished,
    });
  }

  /** One pending Candidate on Jira: a Card of the configured type and route component, with the Retro and Triage request labels. */
  function publishJira(retro: RetroRecord, publication: Extract<Publication, { kind: 'jira' }>, candidate: RetroCandidateView) {
    return publishCandidate(retro.retro_id, candidate, {
      existing: () => existingCard(publication, candidate),
      create: async () => {
        const created = await publication.tracker.createRetroCard(publication.scope, {
          candidateId: candidate.candidate_id,
          title: retroCandidateTitle(candidate.title),
          body: issueBody(retro, candidate, publication.works),
          markdown: true,
          labels: [publication.target.retroLabel, publication.target.triageRequestLabel],
          issueTypeId: publication.target.issueTypeId,
          componentId: publication.target.componentId,
        });
        return created.kind === 'created' ? { kind: 'created' as const, ref: created.card } : created;
      },
      published: cardPublished,
    });
  }

  /** The attempts a Retro already had and whether the growing spacing allows the next one on this pass. */
  function attemptState(progress: { attempts?: number; nextAttemptAt?: string | null } | null | undefined) {
    const attempts = progress?.attempts ?? 0;
    const nextAt = progress?.nextAttemptAt ? Date.parse(progress.nextAttemptAt) : Number.NaN;
    return { attempts, ready: !Number.isFinite(nextAt) || deps.now() >= nextAt };
  }

  /** One attempt over the pending Candidates: what held the pass, or null when all were processed or publication is off. */
  async function attemptPending(retro: RetroRecord, pending: readonly RetroCandidateView[]): Promise<Held | null> {
    const publication = await publicationOf(retro, pending);
    if (!publication) return null;
    for (const candidate of pending) {
      if (deps.stopped()) return null;
      const step = publication.kind === 'github' ? await publishGitHub(retro, publication, candidate) : await publishJira(retro, publication, candidate);
      if (step !== 'next') return step;
    }
    return null;
  }

  /**
   * A held attempt (`attempts` already counts it): a rate limit spends no attempt and waits the tracker's whole window; otherwise the
   * next attempt waits further away, or the ceiling spent leaves the pending Candidates not published.
   */
  async function holdAfterAttempt(retro_id: string, { held, waitSeconds }: Held, attempts: number) {
    if (waitSeconds !== undefined) {
      const waitMs = Math.max(waitSeconds * 1000, deps.baseMs);
      await holdRetroPublication(session, retro_id, held, nowIso(), { attempts: attempts - 1, nextAttemptAt: new Date(deps.now() + waitMs).toISOString() });
      return;
    }
    if (attempts >= retroPublicationAttemptLimit) {
      const retro = (await readRetroDocument(session, retro_id))?.retro;
      if (retro) await notPublished(retro_id, pendingOf(retro), retroPublicationExhausted, exhaustedReason);
      return;
    }
    await holdRetroPublication(session, retro_id, held, nowIso(), {
      attempts,
      nextAttemptAt: new Date(deps.now() + retroPublicationBackoffMs(attempts, deps.baseMs)).toISOString(),
    });
  }

  /**
   * One publication pass of a Retro: before the spacing it does nothing; otherwise it makes one attempt, and a hold either schedules
   * the next attempt further away or, with the ceiling spent, concludes the Retro with the still pending Candidates not published.
   */
  async function drive(retro_id: string) {
    const document = await readRetroDocument(session, retro_id);
    const retro = document?.retro;
    if (!retro || retro.state !== 'publishing') return;
    const pending = pendingOf(retro);
    if (!pending.length) {
      await completeRetroPublication(session, retro_id);
      return;
    }
    const { attempts, ready } = attemptState(document?.publishing);
    if (!ready) return;
    if (attempts >= retroPublicationAttemptLimit) {
      await notPublished(retro.retro_id, pending, retroPublicationExhausted, exhaustedReason);
      return;
    }
    const held = await attemptPending(retro, pending);
    if (held !== null) await holdAfterAttempt(retro_id, held, attempts + 1);
  }

  /**
   * An attempt that threw (the tracker or the storage failing instead of answering) is held like any other, with the code of the failure:
   * the Retro shows why it is still publishing, and the attempt counts toward the spacing and the ceiling.
   */
  async function failedAttempt(retro_id: string, error: unknown) {
    const document = await readRetroDocument(session, retro_id);
    if (document?.retro?.state !== 'publishing') return;
    await holdAfterAttempt(retro_id, { held: codeOf(error, retroPublicationFailed) }, attemptState(document.publishing).attempts + 1);
  }

  return {
    /** One pass: every Retro in `publishing`, in arrival order; a paused installation publishes none. */
    async pass() {
      if (deps.stopped() || !deps.options) return;
      for (const retro of await readRetros(session)) {
        if (retro.state !== 'publishing') continue;
        if (deps.stopped() || (await deps.paused())) return;
        await drive(retro.retro_id).catch(error => failedAttempt(retro.retro_id, error));
      }
    },
  };
}

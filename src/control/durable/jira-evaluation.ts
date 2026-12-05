import { createHash } from 'node:crypto';
import type { JiraCandidateObservation, JiraTicketObservation, JiraTicketRef, JiraUnavailable } from '../../issue-tracker/index.js';
import type { AccessDependencies, JiraOriginTracker, TicketContent, TicketSource } from '../types.js';
import { jiraAuthorizationFacts } from '../rules/cycles.js';
import { suspendsAdmission } from '../rules/triage.js';
import type { WorkRecord } from './admission.js';
import { evaluateJiraCandidate, routeTicket, ticketUnverifiable, type JiraEvaluation, type RouteDecision } from '../rules/jira-admission.js';

type JiraSource = Extract<TicketSource, { tracker: 'jira' }>;
/** One evaluated candidate: the fresh identity read by ID (key/url may have changed), the decision and the facts behind it. */
export type JiraCandidateEvaluation = {
  ticket: JiraTicketRef;
  evaluation: JiraEvaluation;
  observedAt: string;
  route: RouteDecision | null;
  /** Jira ticket 04: the component IDs read (null = not read or not complete), for the admission evidence. */
  components?: string[] | null;
  /** The Card carries `needs-triage` in a source with a `triage` block, so it is no candidate for admission now. */
  suspendedByTriage?: true;
};
export type JiraSourceEvaluation =
  | {
      kind: 'evaluated';
      siteId: string;
      projectId: string;
      observedAt: string;
      limitations: string[];
      candidates: JiraCandidateEvaluation[];
      /** Candidates left for the next poll after Jira asked to wait (429/5xx with Retry-After): never a tight loop. */
      deferred: JiraTicketRef[];
    }
  | { kind: 'unavailable'; siteId: string; projectId: string; listing: Extract<JiraCandidateObservation, { kind: 'unavailable' }> };

/** The component IDs of a Card (`null`: the list was not read completely). */
const componentIds = (components: readonly { id: string }[] | null | undefined) => components?.map(item => item.id) ?? null;

/**
 * Whether ONE Jira Ticket may be admitted now, from a fresh read by ID (a listing may be stale) with the CURRENT source configuration: label,
 * project, components -> destination. Its Dependencies are no part of it: the admitted Work evaluates them through the Dependency port, as
 * any Work. Read-only: it creates no Work, comments nothing and dispatches nothing.
 */
export async function evaluateJiraTicket(input: {
  tracker: JiraOriginTracker;
  source: JiraSource;
  authorizedRepositories: readonly string[];
  ticket: JiraTicketRef;
}): Promise<JiraCandidateEvaluation> {
  const { tracker, source } = input;
  const observation = await tracker.readTicket(input.ticket);
  if (observation.kind === 'unavailable') {
    return { ticket: input.ticket, evaluation: ticketUnverifiable(observation), observedAt: observation.observedAt, route: null };
  }
  const ticket = observation.ticket;
  const candidacy = candidacyOf(source, observation);
  if (candidacy !== 'candidate') {
    const base = {
      ticket,
      evaluation: { decision: 'not-candidate' as const, reasons: [] as [] },
      observedAt: observation.observedAt,
      route: null,
    };
    return candidacy === 'suspended' ? { ...base, suspendedByTriage: true } : base;
  }
  const route = routeTicket({
    components: componentIds(observation.components),
    routes: source.routes,
    authorizedRepositories: input.authorizedRepositories,
  });
  return {
    ticket,
    evaluation: evaluateJiraCandidate({ labelPresent: true, route }),
    observedAt: observation.observedAt,
    route,
    components: componentIds(observation.components),
  };
}

/**
 * Whether a re-read Card is a candidate for admission from this source: in its project, with its entry label and, where the source has a
 * `triage` block (available on this Host or not), without `needs-triage` (no admission, no notice, nothing read further).
 */
function candidacyOf(source: JiraSource, observation: Extract<JiraTicketObservation, { kind: 'observed' }>) {
  if (observation.projectId !== source.projectId || !observation.labels.includes(source.label)) return 'not-candidate' as const;
  return source.triage && suspendsAdmission(source.triage, observation.labels, true) ? ('suspended' as const) : ('candidate' as const);
}

/**
 * Evaluation of a Jira source's candidates without admission (Jira ticket 03): one JQL listing over every page, then each candidate
 * re-read and decided with the current configuration. An incomplete listing evaluates nothing. When Jira asks to wait, the remaining
 * candidates are deferred to the next poll. Nothing is persisted, published or dispatched; ticket 04 admits from these decisions.
 */
export async function evaluateJiraSource(input: {
  tracker: JiraOriginTracker;
  source: JiraSource;
  authorizedRepositories: readonly string[];
}): Promise<JiraSourceEvaluation> {
  const { tracker, source } = input;
  const listing = await tracker.listCandidates({ tracker: 'jira', siteId: source.siteId, url: source.url, projectId: source.projectId, label: source.label });
  if (listing.kind === 'unavailable') return { kind: 'unavailable', siteId: source.siteId, projectId: source.projectId, listing };
  const candidates: JiraCandidateEvaluation[] = [];
  const deferred: JiraTicketRef[] = [];
  for (const ticket of listing.candidates) {
    if (candidates.some(item => item.evaluation.reasons.some(reason => reason.waitSeconds !== undefined))) {
      deferred.push(ticket);
      continue;
    }
    candidates.push(await evaluateJiraTicket({ ...input, ticket }));
  }
  return {
    kind: 'evaluated',
    siteId: source.siteId,
    projectId: source.projectId,
    observedAt: listing.observedAt,
    limitations: listing.limitations,
    candidates,
    deferred,
  };
}

/** Jira ticket 04: the ORIGIN source of a Jira Work (site + project recorded at admission) in the configuration in force; undefined when gone. */
export function jiraSourceOf(access: Pick<AccessDependencies, 'sources'>, work: Pick<WorkRecord, 'ticket' | 'authorization'>): JiraSource | undefined {
  if (work.ticket.tracker !== 'jira' || work.authorization.source !== 'jira-rest') return undefined;
  const { siteId } = work.ticket,
    { projectId } = work.authorization.basis;
  return access.sources.find((source): source is JiraSource => source.tracker === 'jira' && source.siteId === siteId && source.projectId === projectId);
}
const notComposed = (siteId: string): JiraUnavailable => ({
  kind: 'unavailable',
  source: 'jira-rest',
  observedAt: new Date().toISOString(),
  siteId,
  completeness: 'incomplete',
  code: 'JIRA_TRACKER_NOT_COMPOSED',
  nextStep: 'This installation has no Jira adapter composed; nothing is read from the Card.',
});
const failedRead = (siteId: string): JiraUnavailable => ({
  kind: 'unavailable',
  source: 'jira-rest',
  observedAt: new Date().toISOString(),
  siteId,
  completeness: 'incomplete',
  code: 'POLLING_QUERY_FAILED',
  nextStep: 'Unexpected failure while reading the Card; nothing is concluded.',
});

/** Jira ticket 04: one complete re-read by ID of a Jira Work's Card and what it concludes about its authorization (origin label). */
export async function observeJiraAuthorization(access: Pick<AccessDependencies, 'sources' | 'trackers'>, work: Pick<WorkRecord, 'ticket' | 'authorization'>) {
  if (work.ticket.tracker !== 'jira') throw new Error('TICKET_ORIGIN_NOT_JIRA');
  const tracker = access.trackers?.jira;
  const observation: JiraTicketObservation = !tracker
    ? notComposed(work.ticket.siteId)
    : await tracker.readTicket(work.ticket).catch(() => failedRead((work.ticket as JiraTicketRef).siteId));
  const source = jiraSourceOf(access, work);
  return { observation, facts: jiraAuthorizationFacts({ source, observation }) };
}

/** Jira ticket 04 (agent context): the Card's text for the Builder, read by the controller with its own adapter. */
export async function readJiraContent(
  access: Pick<AccessDependencies, 'trackers'>,
  ticket: JiraTicketRef,
): Promise<{ kind: 'observed'; content: TicketContent } | { kind: 'unavailable'; code: string }> {
  const tracker = access.trackers?.jira;
  if (!tracker) return { kind: 'unavailable', code: 'JIRA_TRACKER_NOT_COMPOSED' };
  const read = await tracker.readTicketContent(ticket).catch(() => failedRead(ticket.siteId));
  if (read.kind !== 'observed') return { kind: 'unavailable', code: read.code };
  const sha256 = createHash('sha256')
    .update(JSON.stringify([read.summary, read.description]))
    .digest('hex');
  return {
    kind: 'observed',
    content: {
      source: 'jira-rest',
      key: read.ticket.key,
      url: read.ticket.url,
      observedAt: read.observedAt,
      summary: read.summary,
      description: read.description,
      truncated: read.truncated,
      sha256,
    },
  };
}

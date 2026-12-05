import { createHash, randomUUID } from 'node:crypto';
import type {
  JiraBlocker,
  JiraBlockersObservation,
  JiraCandidateObservation,
  JiraLinkTypesObservation,
  JiraTicketObservation,
  JiraTicketRef,
  JiraUnavailable,
} from '../../issue-tracker/index.js';
import type { AccessDependencies, DependencyEvaluation, JiraOriginTracker, TicketContent, TicketSource } from '../types.js';
import type { StackBase, StackDependencies } from '../rules/dependencies.js';
import { ticketKey } from '../rules/admission.js';
import { jiraAuthorizationFacts } from '../rules/cycles.js';
import { suspendsAdmission } from '../rules/triage.js';
import type { WorkRecord } from './admission.js';
import { evaluateJiraCandidate, routeTicket, ticketUnverifiable, type JiraEvaluation, type JiraReason, type RouteDecision } from '../rules/jira-admission.js';

type JiraSource = Extract<TicketSource, { tracker: 'jira' }>;
/** One evaluated candidate: the fresh identity read by ID (key/url may have changed), the decision and the facts behind it. */
export type JiraCandidateEvaluation = {
  ticket: JiraTicketRef;
  evaluation: JiraEvaluation;
  observedAt: string;
  route: RouteDecision | null;
  /** The visible-blockers fact (spec §3.3): `null` when not reached (unreadable Ticket or label gone). */
  blockers: JiraBlockersObservation | null;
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
 * Whether ONE Jira Ticket may start now (spec §3 steps 1-3), from a fresh read by ID with the CURRENT source configuration: label, project,
 * components -> destination, links -> catalogue -> visible blockers' status category. Read-only: it creates no Work, comments nothing and
 * dispatches nothing. `catalogue` lets one evaluation round read the site's link types once.
 */
export async function evaluateJiraTicket(input: {
  tracker: JiraOriginTracker;
  source: JiraSource;
  authorizedRepositories: readonly string[];
  ticket: JiraTicketRef;
  catalogue?: () => Promise<JiraLinkTypesObservation>;
}): Promise<JiraCandidateEvaluation> {
  const { tracker, source } = input;
  const observation = await tracker.readTicket(input.ticket);
  if (observation.kind === 'unavailable') {
    return { ticket: input.ticket, evaluation: ticketUnverifiable(observation), observedAt: observation.observedAt, route: null, blockers: null };
  }
  const ticket = observation.ticket;
  const candidacy = candidacyOf(source, observation);
  if (candidacy !== 'candidate') {
    const base = {
      ticket,
      evaluation: { decision: 'not-candidate' as const, reasons: [] as [] },
      observedAt: observation.observedAt,
      route: null,
      blockers: null,
    };
    return candidacy === 'suspended' ? { ...base, suspendedByTriage: true } : base;
  }
  const route = routeTicket({
    components: componentIds(observation.components),
    routes: source.routes,
    authorizedRepositories: input.authorizedRepositories,
  });
  const { links, blockers } = await tracker.readVisibleBlockers(ticket, observation.links, observation.observedAt, input.catalogue);
  const evaluation = evaluateJiraCandidate({
    labelPresent: true,
    route,
    links,
    blockers: blockers.kind === 'observed' ? { kind: 'observed', blockers: blockers.blockers } : blockers,
  });
  return {
    ticket,
    evaluation,
    observedAt: observation.observedAt,
    route,
    blockers,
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
  let types: Promise<JiraLinkTypesObservation> | undefined;
  const catalogue = () => (types ??= tracker.readLinkTypes(source.siteId));
  const candidates: JiraCandidateEvaluation[] = [];
  const deferred: JiraTicketRef[] = [];
  for (const ticket of listing.candidates) {
    if (candidates.some(item => item.evaluation.reasons.some(reason => reason.waitSeconds !== undefined))) {
      deferred.push(ticket);
      continue;
    }
    candidates.push(await evaluateJiraTicket({ ...input, ticket, catalogue }));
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

const visibleLimitation = 'Jira visible blockers: only what the configured account can see; an empty list is not global absence, nor an atomic snapshot.';
const browse = (root: JiraTicketRef, key: string) => `${new URL(root.url).origin}/browse/${key}`;
/** A Jira reason as a dependency reason of the Work (local view: the neighbour is named only in the controller's own records). */
const reasonOf = (root: JiraTicketRef) => (reason: JiraReason) => ({
  code: reason.code,
  nextStep: reason.nextStep,
  ...(reason.blocker ? { url: browse(root, reason.blocker.key) } : {}),
  ...(reason.observedCode ? { observedCode: reason.observedCode } : {}),
  ...(reason.waitSeconds !== undefined ? { waitSeconds: reason.waitSeconds } : {}),
});

/**
 * A Card's visible blockers not in Done as the pending Dependencies the stack rule judges, each named by its index key so that its Work of
 * the Factory is found as for any Ticket (external until then), and labelled by its key.
 */
export const jiraStackDependencies = (root: JiraTicketRef, blockers: readonly JiraBlocker[]): StackDependencies => ({
  conclusion: 'pending',
  blockers: blockers
    .filter(blocker => blocker.statusCategory !== 'done')
    .map(blocker => ({
      ticket: ticketKey({ tracker: 'jira', siteId: root.siteId, issueId: blocker.issueId }),
      url: browse(root, blocker.key),
      label: blocker.key,
      classification: 'external' as const,
      work_id: null,
      satisfied: false,
    })),
});
/**
 * The dependency evaluation an eligible admission carries (its blockers were read just before the commit, all in Done). A
 * Card admitted to start stacked (`stacked`) carries its pending blockers instead, with the Base it starts over.
 */
export function admittedJiraEvaluation(
  blockers: Extract<JiraBlockersObservation, { kind: 'observed' }>,
  attemptId: string,
  stacked?: { stackedOn: StackBase; reasons: readonly JiraReason[] },
): DependencyEvaluation {
  return {
    evaluationId: randomUUID(),
    attemptId,
    source: 'jira-rest',
    observedAt: blockers.observedAt,
    evaluatedAt: new Date().toISOString(),
    principals: [],
    completeness: 'complete',
    conclusion: stacked ? 'pending' : 'satisfied',
    blockers: [],
    reasons: stacked ? stacked.reasons.map(reasonOf(blockers.root)) : [],
    limitations: [visibleLimitation],
    jira: { blockers: structuredClone(blockers.blockers) },
    ...(stacked ? { stackedOn: stacked.stackedOn } : {}),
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

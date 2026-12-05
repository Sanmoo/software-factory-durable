// Jira ticket 03 (spec §3 steps 1-2): pure rules deciding whether a Jira candidate may be admitted. No I/O, clock, storage or Jira types:
// callers pass the observed facts. A decision here never creates Work, comments or dispatches.
import type { NewCycleRefusalCode } from './new-cycle.js';

export type RouteDecision =
  { kind: 'single'; repository: string } | { kind: 'none' } | { kind: 'divergent'; repositories: string[] } | { kind: 'unverifiable' };

/**
 * Destination of a Jira Ticket from its CURRENT component IDs (`null` = the list was not read completely). The distinct authorized
 * repositories routed by its components: one = the destination; zero or several = no Work. An unrouted component is ignored; a partial
 * list is never "zero routes".
 */
export function routeTicket(input: {
  components: readonly string[] | null;
  routes: readonly { componentId: string; repository: string }[];
  authorizedRepositories: readonly string[];
}): RouteDecision {
  if (input.components === null) return { kind: 'unverifiable' };
  const authorized = new Set(input.authorizedRepositories.map(name => name.toLowerCase()));
  const destinations = new Map<string, string>();
  for (const route of input.routes) {
    if (input.components.includes(route.componentId) && authorized.has(route.repository.toLowerCase()))
      destinations.set(route.repository.toLowerCase(), route.repository);
  }
  const repositories = [...destinations.values()].sort();
  if (repositories.length === 0) return { kind: 'none' };
  return repositories.length === 1 ? { kind: 'single', repository: repositories[0]! } : { kind: 'divergent', repositories };
}

export type JiraReasonCode =
  | 'JIRA_ROUTE_NONE'
  | 'JIRA_ROUTE_DIVERGENT'
  | 'JIRA_COMPONENTS_UNVERIFIABLE'
  | 'JIRA_TICKET_UNVERIFIABLE'
  /** The label back on a Card whose cycle ended: what still keeps it from another cycle. */
  | NewCycleRefusalCode;
/**
 * One reason a Jira candidate may not be admitted. `nextStep` is safe to show to whoever marked the Card; `observedCode` is local diagnosis
 * only. Dependencies are no reason: a Card with a pending or inconclusive Dependency is admitted and waits as a pending Work.
 */
export type JiraReason = {
  code: JiraReasonCode;
  nextStep: string;
  repositories?: string[];
  observedCode?: string;
  waitSeconds?: number;
};
export type JiraEvaluation =
  | { decision: 'eligible'; repository: string; reasons: [] }
  | { decision: 'blocked' | 'unverifiable'; reasons: JiraReason[] }
  /** The entry label is gone, or the Card left the source project: no Work and no comment. */
  | { decision: 'not-candidate'; reasons: [] };

const unverifiableCodes: ReadonlySet<JiraReasonCode> = new Set(['JIRA_COMPONENTS_UNVERIFIABLE', 'JIRA_TICKET_UNVERIFIABLE']);

/** The destination criterion: none, divergent or an unreadable component list is a reason; a single destination is none. */
function routeReasons(route: RouteDecision): JiraReason[] {
  if (route.kind === 'none')
    return [
      {
        code: 'JIRA_ROUTE_NONE',
        nextStep: 'No component of the Card routes to an authorized repository; set one routed component or adjust the routes.',
      },
    ];
  if (route.kind === 'divergent')
    return [
      {
        code: 'JIRA_ROUTE_DIVERGENT',
        repositories: route.repositories,
        nextStep: `The Card's components route to different repositories (${route.repositories.join(', ')}); keep components that route to one repository.`,
      },
    ];
  if (route.kind === 'unverifiable')
    return [
      {
        code: 'JIRA_COMPONENTS_UNVERIFIABLE',
        nextStep: 'The component list could not be read completely; nothing is concluded, the next poll reads it again.',
      },
    ];
  return [];
}

/**
 * Whether a re-read Jira candidate may be admitted (spec §3 steps 1-2). Label absent = not a candidate. Otherwise only the destination is
 * judged: none or divergent = blocked; an unreadable component list = unverifiable; a single destination = eligible. A failure never admits.
 */
export function evaluateJiraCandidate(input: { labelPresent: boolean; route: RouteDecision }): JiraEvaluation {
  if (!input.labelPresent) return { decision: 'not-candidate', reasons: [] };
  const { route } = input;
  if (route.kind === 'single') return { decision: 'eligible', repository: route.repository, reasons: [] };
  const reasons = routeReasons(route);
  return { decision: reasons.some(reason => !unverifiableCodes.has(reason.code)) ? 'blocked' : 'unverifiable', reasons };
}

/** The Ticket itself could not be re-read by ID: nothing is concluded (local diagnosis only; intent is unknown, so no comment). */
export function ticketUnverifiable(facts: { code: string; waitSeconds?: number; nextStep: string }): JiraEvaluation {
  return {
    decision: 'unverifiable',
    reasons: [
      {
        code: 'JIRA_TICKET_UNVERIFIABLE',
        observedCode: facts.code,
        ...(facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
        nextStep: `The Card could not be re-read (${facts.code}); nothing is concluded. ${facts.nextStep}`,
      },
    ],
  };
}

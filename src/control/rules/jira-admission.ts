// Jira ticket 03 (spec §3 steps 1-3): pure rules deciding whether a Jira candidate may start. No I/O, clock, storage or Jira types:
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

/**
 * What one link of a Card means for it, as the Jira adapter judged it (catalogue, direction, the operator's indications); the adapter's
 * `LinkDirection`, repeated here because a pure rule never imports a tracker module.
 */
export type LinkDirection =
  | { kind: 'blocker'; issueId: string; key: string }
  | { kind: 'not-blocker' }
  | { kind: 'needs-operator'; code: 'JIRA_LINK_TYPE_CUSTOM' | 'JIRA_LINK_DIRECTION_AMBIGUOUS'; linkId: string; typeId: string }
  | { kind: 'unverifiable'; code: 'JIRA_LINK_TYPE_INCONSISTENT'; linkId: string };

/** Status category of each neighbour classified as blocker, read by ID; or why that could not be done (never an empty list). */
export type JiraBlockerFacts =
  | { kind: 'observed'; blockers: readonly { issueId: string; key: string; statusCategory: string }[] }
  | { kind: 'unavailable'; code: string; waitSeconds?: number; nextStep: string };
export type JiraReasonCode =
  | 'JIRA_ROUTE_NONE'
  | 'JIRA_ROUTE_DIVERGENT'
  | 'JIRA_BLOCKER_NOT_DONE'
  | 'JIRA_LINK_TYPE_CUSTOM'
  | 'JIRA_LINK_DIRECTION_AMBIGUOUS'
  | 'JIRA_COMPONENTS_UNVERIFIABLE'
  | 'JIRA_BLOCKERS_UNVERIFIABLE'
  | 'JIRA_LINK_TYPE_INCONSISTENT'
  | 'JIRA_TICKET_UNVERIFIABLE'
  /** The label back on a Card whose cycle ended: what still keeps it from another cycle. */
  | NewCycleRefusalCode;
/**
 * One reason a Jira candidate may not start. `nextStep` is safe to show to whoever marked the Card: it never names a neighbour (which may
 * belong to a restricted project). `blocker`, `linkId` and `observedCode` are local diagnosis only.
 */
export type JiraReason = {
  code: JiraReasonCode;
  nextStep: string;
  repositories?: string[];
  blocker?: { issueId: string; key: string };
  linkId?: string;
  observedCode?: string;
  waitSeconds?: number;
};
export type JiraEvaluation =
  | { decision: 'eligible'; repository: string; reasons: [] }
  | { decision: 'blocked' | 'unverifiable'; reasons: JiraReason[] }
  /** The entry label is gone, or the Card left the source project: no Work and no comment. */
  | { decision: 'not-candidate'; reasons: [] };

const unverifiableCodes: ReadonlySet<JiraReasonCode> = new Set([
  'JIRA_COMPONENTS_UNVERIFIABLE',
  'JIRA_BLOCKERS_UNVERIFIABLE',
  'JIRA_LINK_TYPE_INCONSISTENT',
  'JIRA_TICKET_UNVERIFIABLE',
]);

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

/** A link of the Card that needs the operator, or disagrees with the catalogue, is a reason. */
function linkReasons(link: LinkDirection): JiraReason[] {
  if (link.kind === 'needs-operator')
    return [
      {
        code: link.code,
        linkId: link.linkId,
        nextStep:
          (link.code === 'JIRA_LINK_TYPE_CUSTOM'
            ? `The Card has a custom link type (ID ${link.typeId}) whose blocking meaning is unknown`
            : `The site's Blocks link type (ID ${link.typeId}) is edited or duplicated, so its direction is ambiguous`) +
          `; the operator must declare it in the Jira source's linkTypes ({ id: '${link.typeId}', blocks: inward | outward | none }) or remove the link.`,
      },
    ];
  if (link.kind === 'unverifiable')
    return [
      {
        code: link.code,
        linkId: link.linkId,
        nextStep: "A link of the Card disagrees with the site's link type catalogue; nothing is concluded, the next poll reads it again.",
      },
    ];
  return [];
}

/** Unverifiable blockers are one reason; otherwise each visible blocker not in the Done category is one. */
function blockerReasons(facts: JiraBlockerFacts): JiraReason[] {
  if (facts.kind === 'unavailable')
    return [
      {
        code: 'JIRA_BLOCKERS_UNVERIFIABLE',
        observedCode: facts.code,
        ...(facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
        nextStep: `The visible blockers could not be verified (${facts.code}); this never releases the Card. ${facts.nextStep}`,
      },
    ];
  return facts.blockers
    .filter(blocker => blocker.statusCategory !== 'done')
    .map(blocker => ({
      code: 'JIRA_BLOCKER_NOT_DONE',
      blocker: { issueId: blocker.issueId, key: blocker.key },
      nextStep: 'A visible blocker of the Card is not in a Done status category; finish it or remove the "is blocked by" link.',
    }));
}

/**
 * Whether a re-read Jira candidate may start (spec §3 steps 1-3). Label absent = not a candidate. Otherwise every reason is collected: any
 * known impediment (no or divergent destination, a visible blocker not in the Done category, a link that needs the operator) = blocked;
 * only facts that could not be verified = unverifiable; none = eligible for its single destination. A failure never releases.
 */
export function evaluateJiraCandidate(input: {
  labelPresent: boolean;
  route: RouteDecision;
  links: readonly LinkDirection[];
  blockers: JiraBlockerFacts;
}): JiraEvaluation {
  if (!input.labelPresent) return { decision: 'not-candidate', reasons: [] };
  const { route } = input;
  const reasons: JiraReason[] = [...routeReasons(route), ...input.links.flatMap(linkReasons), ...blockerReasons(input.blockers)];
  if (!reasons.length && route.kind === 'single') return { decision: 'eligible', repository: route.repository, reasons: [] };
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

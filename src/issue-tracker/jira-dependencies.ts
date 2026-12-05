import type { DependencyObservation, DependencyObservationProblem, ObservedDependency } from '../contracts/index.js';
import type {
  JiraBlocker,
  JiraBlockersObservation,
  JiraIssueStatusObservation,
  JiraLink,
  JiraLinkType,
  JiraLinkTypeIndication,
  JiraLinkTypesObservation,
  JiraTicketObservation,
  JiraTicketRef,
  JiraUnavailable,
  LinkDirection,
} from './jira-types.js';

export type { LinkDirection } from './jira-types.js';

// The Jira side of the Dependency port: which visible links of a Card block it (site catalogue, direction, the operator's indications), the
// status category of those neighbours, and the pure mapping of both to the neutral observation the Control judges.

const standardBlocks = { name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
/** Jira's built-in link types that never mean blocking, with their default labels (an edited label makes them custom). */
const standardNonBlocking = [
  { name: 'Relates', inward: 'relates to', outward: 'relates to' },
  { name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' },
  { name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
  { name: 'Issue split', inward: 'split from', outward: 'split to' },
  { name: 'Polaris work item link', inward: 'is implemented by', outward: 'implements' },
];
const same = (a: { name: string; inward: string; outward: string }, b: { name: string; inward: string; outward: string }) =>
  a.name === b.name && a.inward === b.inward && a.outward === b.outward;

/**
 * Meaning of one observed link for the root Ticket, judged by the site catalogue, never by searching the word "blocks": the type must be
 * the catalogue's single `Blocks` with its default labels; then the `inwardIssue` neighbour ("is blocked by") blocks the root and the
 * `outwardIssue` one is blocked by it. A custom type, a second `Blocks` or edited labels need the operator; a link whose type is absent
 * from the catalogue or differs from it is unverifiable. A type that would need the operator follows the operator's `linkTypes` indication
 * for its ID, when there is one; an indication never overrides the unambiguous `Blocks` or a built-in non-blocking type.
 */
export function blockerDirection(input: { catalogue: readonly JiraLinkType[]; link: JiraLink; linkTypes?: readonly JiraLinkTypeIndication[] }): LinkDirection {
  const { link } = input;
  const listed = input.catalogue.find(type => type.id === link.type.id);
  if (!listed || !same(listed, link.type)) return { kind: 'unverifiable', code: 'JIRA_LINK_TYPE_INCONSISTENT', linkId: link.linkId };
  const blocker: LinkDirection = { kind: 'blocker', issueId: link.issue.issueId, key: link.issue.key };
  const needsOperator = (code: 'JIRA_LINK_TYPE_CUSTOM' | 'JIRA_LINK_DIRECTION_AMBIGUOUS'): LinkDirection => {
    const indicated = input.linkTypes?.find(item => item.id === listed.id);
    if (!indicated) return { kind: 'needs-operator', code, linkId: link.linkId, typeId: listed.id };
    return indicated.blocks === link.end ? blocker : { kind: 'not-blocker' };
  };
  const blockLike = (type: JiraLinkType) =>
    type.name === standardBlocks.name || [type.name, type.inward, type.outward].some(text => /block|bloque/i.test(text));
  if (blockLike(listed)) {
    const blocksTypes = input.catalogue.filter(blockLike);
    if (blocksTypes.length !== 1 || !same(listed, standardBlocks)) return needsOperator('JIRA_LINK_DIRECTION_AMBIGUOUS');
    return link.end === 'inward' ? blocker : { kind: 'not-blocker' };
  }
  return standardNonBlocking.some(type => same(type, listed)) ? { kind: 'not-blocker' } : needsOperator('JIRA_LINK_TYPE_CUSTOM');
}

/** Upper bound of distinct blocker neighbours read for one Card; beyond it the blockers are unverifiable (never a partial list). */
const maxBlockerReads = 50;
const visibleOnly = 'Visible to the configured account only: an empty list is not global absence of blockers, nor an atomic snapshot.';
/** The reads behind a Card's visible blockers. */
export type JiraBlockerSource = {
  readLinkTypes(siteId: string): Promise<JiraLinkTypesObservation>;
  readIssueStatus(siteId: string, issueId: string): Promise<JiraIssueStatusObservation>;
};

/**
 * The visible blockers of a Card from its links as just read (`null`: not read completely, never "no link"): the catalogue (once per call of
 * `catalogue`) gives each link its direction, then each distinct blocker neighbour's status category is read by ID. A failed read stops.
 */
export async function jiraVisibleBlockers(
  reads: JiraBlockerSource,
  root: JiraTicketRef,
  observed: readonly JiraLink[] | null,
  readAt: string,
  catalogue: () => Promise<JiraLinkTypesObservation>,
  linkTypes: readonly JiraLinkTypeIndication[],
): Promise<{ links: LinkDirection[]; blockers: JiraBlockersObservation }> {
  const unavailable = (code: string, nextStep: string, observedAt: string): JiraUnavailable => ({
    kind: 'unavailable',
    source: 'jira-rest',
    observedAt,
    siteId: root.siteId,
    completeness: 'incomplete',
    code,
    nextStep,
  });
  if (observed === null)
    return {
      links: [],
      blockers: unavailable('JIRA_LINKS_UNVERIFIABLE', "The Card's links were not read completely; the next poll reads them again.", readAt),
    };
  if (!observed.length)
    return {
      links: [],
      blockers: { kind: 'observed', source: 'jira-rest', observedAt: readAt, root, coverage: 'visible', blockers: [], limitations: [visibleOnly] },
    };
  const types = await catalogue();
  if (types.kind === 'unavailable') return { links: [], blockers: types };
  const links = observed.map(link => blockerDirection({ catalogue: types.types, link, linkTypes }));
  const neighbours = [...new Set(links.flatMap(link => (link.kind === 'blocker' ? [link.issueId] : [])))];
  if (neighbours.length > maxBlockerReads)
    return { links, blockers: unavailable('JIRA_BLOCKERS_TOO_MANY', `More than ${maxBlockerReads} visible blockers; nothing is concluded.`, types.observedAt) };
  const blockers: JiraBlocker[] = [];
  let observedAt = types.observedAt > readAt ? types.observedAt : readAt;
  for (const issueId of neighbours) {
    const status = await reads.readIssueStatus(root.siteId, issueId);
    if (status.kind === 'unavailable') return { links, blockers: status };
    blockers.push({ issueId, key: status.key, statusCategory: status.statusCategory });
    if (status.observedAt > observedAt) observedAt = status.observedAt;
  }
  return { links, blockers: { kind: 'observed', source: 'jira-rest', observedAt, root, coverage: 'visible', blockers, limitations: [visibleOnly] } };
}

const limitation = 'Jira visible blockers: only what the configured account can see; an empty list is not global absence, nor an atomic snapshot.';
const browse = (root: JiraTicketRef, key: string) => `${new URL(root.url).origin}/browse/${key}`;
const indexKey = (root: JiraTicketRef, issueId: string) => `jira:site:${encodeURIComponent(root.siteId)}:issue:${encodeURIComponent(issueId)}`;
const unread = (code: string, facts: Pick<JiraUnavailable, 'code' | 'waitSeconds' | 'nextStep'>, nextStep: string): DependencyObservationProblem => ({
  code,
  cause: 'read',
  observedCode: facts.code,
  ...(facts.waitSeconds !== undefined ? { waitSeconds: facts.waitSeconds } : {}),
  nextStep: `${nextStep} (${facts.code}); nothing is concluded. ${facts.nextStep}`,
});

/** A link of the Card that needs a person (the operator's indication, or a corrected link) or disagrees with the catalogue. */
function linkProblem(link: LinkDirection): DependencyObservationProblem[] {
  if (link.kind === 'needs-operator' && link.code === 'JIRA_LINK_TYPE_CUSTOM')
    return [
      {
        code: link.code,
        cause: 'link-type',
        nextStep:
          `The Card has a custom link type (ID ${link.typeId}) whose blocking meaning is unknown; the operator must declare it in the Jira ` +
          `source's linkTypes ({ id: '${link.typeId}', blocks: inward | outward | none }).`,
      },
    ];
  if (link.kind === 'needs-operator')
    return [
      {
        code: link.code,
        cause: 'link-direction',
        nextStep:
          `The site's Blocks link type (ID ${link.typeId}) is edited or duplicated, so the direction of the Card's link is ambiguous; ` +
          `replace it by an "is blocked by" link of the standard Blocks type, or the operator declares it in the Jira source's linkTypes.`,
      },
    ];
  if (link.kind === 'unverifiable')
    return [
      {
        code: link.code,
        cause: 'read',
        nextStep: "A link of the Card disagrees with the site's link type catalogue; nothing is concluded, the next poll reads it again.",
      },
    ];
  return [];
}

/**
 * The neutral observation of a Card's direct Dependencies: each visible blocker neighbour, Done when its status category is Done. When their
 * status could not be read, each linked blocker is of unknown status and the failed read is a problem (with the wait Jira asked for).
 */
export function jiraDependencyObservation(input: {
  root: JiraTicketRef;
  links: readonly LinkDirection[];
  blockers: JiraBlockersObservation;
}): DependencyObservation {
  const { root, blockers } = input;
  const problems = input.links.flatMap(linkProblem);
  const of = (issueId: string, key: string, done: boolean | null): ObservedDependency => ({
    ticket: indexKey(root, issueId),
    url: browse(root, key),
    label: key,
    done,
  });
  let dependencies: ObservedDependency[];
  if (blockers.kind === 'observed') dependencies = blockers.blockers.map(item => of(item.issueId, item.key, item.statusCategory === 'done'));
  else {
    problems.push(unread('JIRA_BLOCKERS_UNVERIFIABLE', blockers, 'The visible blockers could not be verified'));
    const linked = new Map(input.links.flatMap(link => (link.kind === 'blocker' ? [[link.issueId, link.key] as const] : [])));
    dependencies = [...linked].map(([issueId, key]) => of(issueId, key, null));
  }
  return {
    source: 'jira-rest',
    observedAt: blockers.observedAt,
    completeness: problems.some(problem => problem.cause === 'read') ? 'incomplete' : 'complete',
    dependencies,
    problems,
    principals: [],
    limitations: [limitation],
    root: { label: root.key, url: root.url },
  };
}

/** A Card that could not be re-read by ID: nothing is concluded about its Dependencies. */
export function unreadCardObservation(ticket: JiraTicketRef, facts: JiraUnavailable): DependencyObservation {
  return {
    source: 'jira-rest',
    observedAt: facts.observedAt,
    completeness: 'incomplete',
    dependencies: [],
    problems: [{ ...unread('JIRA_TICKET_UNVERIFIABLE', facts, 'The Card could not be re-read'), url: ticket.url }],
    principals: [],
    limitations: [limitation],
  };
}

/** One fresh read by ID of a Card's direct Dependencies: the Card's links, the site catalogue and each blocker neighbour's status. */
export async function readJiraDependencies(
  reads: JiraBlockerSource & { readTicket(ticket: JiraTicketRef): Promise<JiraTicketObservation> },
  ticket: JiraTicketRef,
  linkTypes: readonly JiraLinkTypeIndication[],
): Promise<DependencyObservation> {
  const card = await reads.readTicket(ticket);
  if (card.kind === 'unavailable') return unreadCardObservation(ticket, card);
  const fresh = card.ticket;
  const { links, blockers } = await jiraVisibleBlockers(reads, fresh, card.links, card.observedAt, () => reads.readLinkTypes(fresh.siteId), linkTypes);
  return jiraDependencyObservation({ root: fresh, links, blockers });
}

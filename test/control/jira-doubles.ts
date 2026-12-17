// Jira ticket 04: an in-memory Jira site behind the Jira tracker contract (JiraOriginTracker). Every call is recorded, unexpected ones
// included (a Proxy records any method not modelled and answers unavailable), so a test can assert absence of comments/writes.
import {
  jiraCommentBody,
  jiraCommentText,
  jiraInputsOf,
  readJiraDependencies,
  type JiraLinkTypeIndication,
  type JiraComponentEvent,
  type JiraLabelEvent,
  type JiraLink,
  type JiraLinkType,
  type JiraStatusCategory,
  type JiraTicketRef,
  type JiraTriageWrite,
  type JiraVisibleComment,
  type TriageWriteResult,
  type DependencySummary,
} from '../../src/issue-tracker/index.js';
import type { JiraOriginTracker, TicketSource } from '../../src/control/types.js';
import { isClaimComment } from '../../src/control/rules/jira-notices.js';

export const site = { siteId: 'site-A', url: 'https://equipe.atlassian.net' };
export const blocksType: JiraLinkType = { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
export type JiraCard = {
  issueId: string;
  key: string;
  projectId: string;
  labels: string[];
  components: string[] | null;
  links: JiraLink[] | null;
  statusCategory: JiraStatusCategory;
  summary: string | null;
  description?: string | null;
  /** The closing resolution's name (`Done`, `Won't Do`, ...): the reason of a closed Card. */
  resolution?: string | null;
  /** When Jira created the Card, ISO: the order of the Retro memory. */
  created?: string;
  /** The Card type the Factory created it with (`retro.issueTypeId`). */
  issueTypeId?: string | null;
  /** The Card's label changes as its changelog reports them (`relabel` keeps it with `labels`). */
  labelEvents?: JiraLabelEvent[];
  /** The Card's component changes as its changelog reports them. */
  componentEvents?: JiraComponentEvent[];
  /** What the listing says of the Card's links, instead of the one its `links` give (`null` links: absent). */
  dependencySummary?: DependencySummary;
};
/**
 * How one writeTriage goes wrong. `unknown-applied`/`unknown-not-applied`: no answer, applied or not. `failed`: a
 * passing refusal (rate limit), nothing applied. `forbidden`/`rejected`: Jira's 403/400, nothing applied. `retained`: accepted and never
 * applied. `anonymous`: applied, and the changelog names no author. `unmarked`: applied by the Factory's account without the request's mark.
 */
export type JiraTriageFault = 'unknown-applied' | 'unknown-not-applied' | 'failed' | 'forbidden' | 'rejected' | 'retained' | 'anonymous' | 'unmarked';
export type JiraRemote = {
  cards: JiraCard[];
  /** What the listing returns (refs as listed then); absent = the cards carrying the label now. */
  listed?: JiraTicketRef[];
  catalogue?: JiraLinkType[];
  /** The operator's link type indications of the site (the source's `linkTypes`), as the composition hands them to the adapter. */
  linkTypes?: JiraLinkTypeIndication[];
  listFailure?: { code: string; waitSeconds?: number };
  /** readLabelHistory answers unavailable with this code while set. */
  labelHistoryFailure?: string;
  /** Consumed one per writeTriage (absent = applied and accepted). */
  triageWrites?: (JiraTriageFault | undefined)[];
  /** Called after each writeTriage reached the site, before its answer: what somebody else does to the Card between two writes. */
  afterTriageWrite?: (write: JiraTriageWrite, card: JiraCard) => void;
  /** Per issue id: the re-read fails with this code. */
  readFailures?: Record<string, string>;
  /** Called after the listing, before any re-read (models an edit between discovery and admission). */
  afterListing?: () => void;
  /** Jira ticket 06: outcome of the next comment POSTs (default ok): `lost-created` = created, answer lost; `lost-not-created` = not created, unknown. */
  postOutcomes?: ('ok' | 'lost-created' | 'lost-not-created')[];
  /** Comment listings (inputs and reconciliation) answer unavailable while set. */
  commentsFailure?: string;
  /** Inputs ignore the cursor (a re-delivery of every comment, as after a lost cursor). */
  redeliver?: boolean;
  /** Jira ticket 08: outcomes of the next remote link upserts (default applied). `lost`: Jira applies it but the answer is lost (unknown). */
  linkOutcomes?: ('applied' | 'lost' | 'down')[];
  /**
   * Jira ticket 09: outcomes of the next comment POSTs (default published). `lost`: created, answer lost; `twice`: two copies created, answer
   * lost; `refused`: refused, nothing created.
   */
  commentOutcomes?: ('published' | 'lost' | 'down' | 'twice' | 'refused')[];
  /** Jira ticket 09: the whole site is unreachable for comments, links and the account read (listing via `listFailure`). */
  down?: boolean;
  /**
   * Outcomes of the next Claim sends, one per send (default published). `unknown-created`: created, answer lost; `unknown-not-created`:
   * nothing created, answer lost; `failed`: refused; `rate-limited`: refused with Jira's wait. Nothing created but on `unknown-created`.
   */
  claimOutcomes?: ('unknown-created' | 'unknown-not-created' | 'failed' | 'rate-limited')[];
  /** Comment listings that fail, one per listing, before anything else answers. */
  listingFailures?: { code: string; waitSeconds?: number }[];
  /**
   * Outcomes of the next Retro Card creations, one per creation (default created). `unknown-created`: created, answer lost;
   * `unknown-not-created`: nothing created, answer lost; `failed`: Jira refused the Card; `rate-limited`: refused with Jira's wait.
   */
  retroCardOutcomes?: ('created' | 'unknown-created' | 'unknown-not-created' | 'failed' | 'rate-limited')[];
};
export const jiraSource = (overrides: Partial<Extract<TicketSource, { tracker: 'jira' }>> = {}): Extract<TicketSource, { tracker: 'jira' }> => ({
  tracker: 'jira',
  siteId: site.siteId,
  url: site.url,
  projectId: '10010',
  label: 'factory-ready',
  discover: true,
  routes: [
    { componentId: '10022', repository: 'acme/project' },
    { componentId: '10021', repository: 'acme/other' },
  ],
  ...overrides,
});
export const card = (issueId: string, key: string, overrides: Partial<JiraCard> = {}): JiraCard => ({
  issueId,
  key,
  projectId: '10010',
  labels: ['factory-ready'],
  components: ['10022'],
  links: [],
  statusCategory: 'new',
  summary: `Summary ${key}`,
  ...overrides,
});
let changelogSequence = 60000;
/** A person edits the Card's labels (label set and changelog together), in one changelog entry. */
export function relabel(item: JiraCard, change: { add?: string[]; remove?: string[] }, accountId = 'acc-stranger') {
  edit(item, change, { accountId });
}
/**
 * One edit of a Card's labels and components, in one changelog entry. `accountId: null`: the changelog names no author; `mark`: what the
 * caller sent as `historyMetadata`.
 */
export function edit(
  item: JiraCard,
  change: { add?: string[]; remove?: string[]; components?: string[] },
  origin: { accountId: string | null; mark?: string },
) {
  const eventId = String((changelogSequence += 1));
  const at = new Date().toISOString();
  const author = origin.accountId === null ? null : { tracker: 'jira' as const, accountId: origin.accountId };
  const mark = origin.mark === undefined ? {} : { mark: origin.mark };
  const components = (change.components ?? []).filter(id => !item.components?.includes(id));
  if (components.length) item.components = [...(item.components ?? []), ...components];
  item.componentEvents = [
    ...(item.componentEvents ?? []),
    ...components.map(componentId => ({ eventId, action: 'added' as const, componentId, at, author, ...mark })),
  ];
  const removed = (change.remove ?? []).filter(label => item.labels.includes(label));
  const added = (change.add ?? []).filter(label => !item.labels.includes(label));
  item.labels = [...item.labels.filter(label => !removed.includes(label)), ...added];
  item.labelEvents = [
    ...(item.labelEvents ?? []),
    ...removed.map(label => ({ eventId, action: 'removed' as const, label, at, author, ...mark })),
    ...added.map(label => ({ eventId, action: 'added' as const, label, at, author, ...mark })),
  ];
}
export const refOf = (item: Pick<JiraCard, 'issueId' | 'key'>): JiraTicketRef => ({
  tracker: 'jira',
  siteId: site.siteId,
  issueId: item.issueId,
  key: item.key,
  url: `${site.url}/browse/${item.key}`,
});
export const blockedBy = (linkId: string, issueId: string, key: string): JiraLink => ({ linkId, type: blocksType, end: 'inward', issue: { issueId, key } });

/** The listing's summary of a Card's links, as the adapter makes it (every link by type, end and neighbour, sorted). */
const listedSummary = (item: JiraCard | undefined): DependencySummary =>
  item?.dependencySummary ??
  (item?.links
    ? {
        kind: 'read',
        value: item.links
          .map(link => `${link.type.id}:${link.end}:${link.issue.issueId}`)
          .sort()
          .join(','),
      }
    : { kind: 'absent' });

export function jiraDoubles(remote: JiraRemote) {
  const calls: { method: string; args?: unknown }[] = [];
  const observedAt = () => new Date().toISOString();
  const unavailable = (code: string, waitSeconds?: number) => ({
    kind: 'unavailable' as const,
    source: 'jira-rest' as const,
    observedAt: observedAt(),
    siteId: site.siteId,
    completeness: 'incomplete' as const,
    code,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    nextStep: `synthetic ${code}`,
  });
  // Ticket 05's impediment notices: comments the Factory account posts on a Card (the only write the doubles model).
  const comments: Record<string, JiraVisibleComment[]> = {};
  let commentSequence = 10040;
  /**
   * The Claims the Factory posted, per Card: kept apart from `comments` and their sends out of `calls`, so a test of another comment is
   * unaffected by the Claim every admitted Work owes; the listing of the Card shows them, as Jira would.
   */
  const claims: Record<string, JiraVisibleComment[]> = {};
  /** Every Claim send, by the Card's issue id, whatever its outcome. */
  const claimSends: string[] = [];
  // Jira ticket 08: the remote links of each Card by globalId, as Jira keeps them (an upsert by globalId never makes a second one).
  const links: Record<string, Record<string, { url: string; title: string; id: string }>> = {};
  let linkSequence = 20000;
  const find = (issueId: string) => remote.cards.find(item => item.issueId === issueId);
  const retroMarker = (candidateId: string) => `<!-- software-factory:retro-candidate:${candidateId} -->`;
  const retroCards = (scope: { projectId: string; label: string }) =>
    remote.cards.filter(item => item.projectId === scope.projectId && item.labels.includes(scope.label));
  let retroCardSequence = 90000;
  const modelled: Partial<JiraOriginTracker> = {
    listCandidates: async scope => {
      calls.push({ method: 'listCandidates', args: scope });
      if (remote.listFailure) return unavailable(remote.listFailure.code, remote.listFailure.waitSeconds);
      const candidates = remote.listed ?? remote.cards.filter(item => item.projectId === scope.projectId && item.labels.includes(scope.label)).map(refOf);
      remote.afterListing?.();
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        siteId: scope.siteId,
        projectId: scope.projectId,
        label: scope.label,
        completeness: 'complete',
        candidates: structuredClone(candidates),
        dependencySummaries: Object.fromEntries(candidates.map(ref => [ref.issueId, listedSummary(find(ref.issueId))])),
        limitations: ['synthetic'],
      };
    },
    readTicket: async ticket => {
      calls.push({ method: 'readTicket', args: ticket.issueId });
      const failure = remote.readFailures?.[ticket.issueId];
      if (failure) return unavailable(failure);
      const found = find(ticket.issueId);
      if (!found) return unavailable('JIRA_NOT_FOUND');
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        completeness: 'complete',
        ticket: refOf(found),
        projectId: found.projectId,
        labels: [...found.labels],
        components: found.components?.map(id => ({ id, name: `c${id}` })) ?? null,
        statusCategory: found.statusCategory,
        summary: found.summary,
        links: found.links ? structuredClone(found.links) : null,
      };
    },
    readLabelHistory: async ticket => {
      calls.push({ method: 'readLabelHistory', args: ticket.issueId });
      const found = find(ticket.issueId);
      if (remote.labelHistoryFailure || !found) return unavailable(remote.labelHistoryFailure ?? 'JIRA_NOT_FOUND');
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        ticket,
        completeness: 'complete',
        events: structuredClone(found.labelEvents ?? []),
        components: structuredClone(found.componentEvents ?? []),
        limitations: [],
      };
    },
    readTicketContent: async ticket => {
      calls.push({ method: 'readTicketContent', args: ticket.issueId });
      const found = find(ticket.issueId);
      if (!found) return unavailable('JIRA_NOT_FOUND');
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        ticket: refOf(found),
        summary: found.summary,
        description: found.description ?? null,
        truncated: false,
      };
    },
    // The Card keeps the ADF the send carried and shows its projection on a read, as Jira does.
    commentText: comment => jiraCommentText(comment),
    publishComment: async (ticket, comment) => {
      if (isClaimComment(comment.lines[0] ?? '')) {
        claimSends.push(ticket.issueId);
        const outcome = remote.claimOutcomes?.shift();
        const at = observedAt();
        if (outcome === 'failed') return { kind: 'failed', observedAt: at, code: 'JIRA_REQUEST_REFUSED', nextStep: 'synthetic' };
        if (outcome === 'rate-limited') return { kind: 'failed', observedAt: at, code: 'JIRA_RATE_LIMITED', waitSeconds: 60, nextStep: 'synthetic' };
        if (outcome === 'unknown-not-created') return { kind: 'unknown', observedAt: at, code: 'JIRA_TIMEOUT', nextStep: 'synthetic lost answer' };
        const commentId = String((commentSequence += 1));
        const text = jiraCommentText(comment);
        (claims[ticket.issueId] ??= []).push({ commentId, authorAccountId: 'acc-factory', text, createdAt: at, updatedAt: at, restricted: false });
        if (outcome === 'unknown-created') return { kind: 'unknown', observedAt: at, code: 'JIRA_TIMEOUT', nextStep: 'synthetic lost answer' };
        return {
          kind: 'published',
          observedAt: at,
          commentId,
          createdAt: at,
          authorAccountId: 'acc-factory',
          url: `${ticket.url}?focusedCommentId=${commentId}`,
        };
      }
      calls.push({ method: 'publishComment', args: { issueId: ticket.issueId, lines: comment.lines, ...(comment.markdown ? { markdown: true } : {}) } });
      const outcome = remote.down ? 'down' : (remote.commentOutcomes?.shift() ?? 'published');
      if (outcome === 'down') return { kind: 'unknown', observedAt: observedAt(), code: 'JIRA_UNAVAILABLE', nextStep: 'synthetic' };
      if (outcome === 'refused') return { kind: 'failed', observedAt: observedAt(), code: 'JIRA_REQUEST_REFUSED', nextStep: 'synthetic' };
      const posted = remote.postOutcomes?.shift() ?? 'ok';
      if (posted === 'lost-not-created') return { kind: 'unknown', observedAt: observedAt(), code: 'JIRA_TIMEOUT', nextStep: 'synthetic lost answer' };
      const commentId = String((commentSequence += 1)),
        at = observedAt();
      (comments[ticket.issueId] ??= []).push({
        commentId,
        authorAccountId: 'acc-factory',
        text: jiraCommentText(comment),
        createdAt: at,
        updatedAt: at,
        restricted: false,
      });
      if (outcome === 'twice') {
        const copy = String((commentSequence += 1));
        comments[ticket.issueId]!.push({
          commentId: copy,
          authorAccountId: 'acc-factory',
          text: jiraCommentText(comment),
          createdAt: at,
          updatedAt: at,
          restricted: false,
        });
      }
      if (outcome !== 'published' || posted === 'lost-created')
        return { kind: 'unknown', observedAt: at, code: 'JIRA_TIMEOUT', nextStep: 'synthetic lost answer' };
      return {
        kind: 'published',
        observedAt: at,
        commentId,
        createdAt: at,
        authorAccountId: 'acc-factory',
        url: `${ticket.url}?focusedCommentId=${commentId}`,
      };
    },
    // The comment or the one edit of a Triage publication, applied as the Factory's account would.
    writeTriage: async (ticket, write): Promise<TriageWriteResult> => {
      calls.push({ method: 'writeTriage', args: { issueId: ticket.issueId, write, ...(write.kind === 'comment' ? { body: jiraCommentBody(write) } : {}) } });
      const fault = remote.triageWrites?.shift();
      const found = find(ticket.issueId);
      const refused = { failed: 'JIRA_RATE_LIMITED', forbidden: 'JIRA_FORBIDDEN', rejected: 'JIRA_REQUEST_REJECTED' }[fault as string];
      if (!found || refused) return { kind: 'failed', observedAt: observedAt(), code: refused ?? 'JIRA_NOT_FOUND', nextStep: 'synthetic' };
      if (fault !== 'unknown-not-applied' && fault !== 'retained') {
        if (write.kind === 'comment') {
          const at = observedAt();
          const text = jiraCommentText(write);
          (comments[ticket.issueId] ??= []).push({
            commentId: String((commentSequence += 1)),
            authorAccountId: 'acc-factory',
            text,
            createdAt: at,
            updatedAt: at,
            restricted: false,
          });
        } else {
          const origin = {
            accountId: fault === 'anonymous' ? null : 'acc-factory',
            ...(fault === 'anonymous' || fault === 'unmarked' ? {} : { mark: write.mark }),
          };
          edit(found, { add: write.addLabels, remove: write.removeLabels, components: write.addComponents }, origin);
        }
        remote.afterTriageWrite?.(write, found);
      }
      if (fault?.startsWith('unknown')) return { kind: 'unknown', observedAt: observedAt(), code: 'JIRA_TIMEOUT', nextStep: 'synthetic' };
      return { kind: 'accepted', observedAt: observedAt() };
    },
    // As the Jira client does: the edit of a Triage, marked by the Work.
    removeAdmissionLabel: (ticket, label, workId) =>
      modelled.writeTriage!(ticket, { kind: 'edit', mark: `software-factory:label-exit:${workId}`, addLabels: [], removeLabels: [label], addComponents: [] }),
    listComments: async ticket => {
      calls.push({ method: 'listComments', args: ticket.issueId });
      const failure = remote.listingFailures?.shift();
      if (failure) return unavailable(failure.code, failure.waitSeconds);
      if (remote.down) return unavailable('JIRA_UNAVAILABLE');
      if (remote.commentsFailure) return unavailable(remote.commentsFailure);
      const listed = [...(comments[ticket.issueId] ?? []), ...(claims[ticket.issueId] ?? [])];
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        siteId: site.siteId,
        issueId: ticket.issueId,
        completeness: 'complete',
        comments: structuredClone(listed.sort((a, b) => Number(a.commentId) - Number(b.commentId))),
        limitations: [],
      };
    },
    readInputs: async (ticket, cursor) => {
      calls.push({ method: 'readInputs', args: ticket.issueId });
      const listing =
        remote.down || remote.commentsFailure
          ? unavailable(remote.commentsFailure ?? 'JIRA_UNAVAILABLE')
          : {
              kind: 'observed' as const,
              source: 'jira-rest' as const,
              observedAt: observedAt(),
              siteId: site.siteId,
              issueId: ticket.issueId,
              completeness: 'complete' as const,
              comments: structuredClone(comments[ticket.issueId] ?? []),
              limitations: [],
            };
      return jiraInputsOf(ticket, listing, remote.redeliver ? null : cursor);
    },
    readAccount: async siteId => {
      calls.push({ method: 'readAccount' });
      if (remote.down) return unavailable('JIRA_UNAVAILABLE');
      return { kind: 'observed', source: 'jira-rest', observedAt: observedAt(), siteId, accountId: 'acc-factory' };
    },
    upsertRemoteLink: async (ticket, link) => {
      calls.push({ method: 'upsertRemoteLink', args: { issueId: ticket.issueId, ...link } });
      const outcome = remote.down ? 'down' : (remote.linkOutcomes?.shift() ?? 'applied');
      if (outcome === 'down') return { kind: 'unknown', observedAt: observedAt(), code: 'JIRA_UNAVAILABLE', nextStep: 'synthetic' };
      const card = (links[ticket.issueId] ??= {});
      const id = card[link.globalId]?.id ?? String((linkSequence += 1));
      card[link.globalId] = { url: link.url, title: link.title, id };
      return outcome === 'lost'
        ? { kind: 'unknown', observedAt: observedAt(), code: 'JIRA_TIMEOUT', nextStep: 'synthetic' }
        : { kind: 'applied', observedAt: observedAt(), linkId: id };
    },
    findRetroCard: async (scope, candidateId) => {
      calls.push({ method: 'findRetroCard', args: { scope, candidateId } });
      const marker = retroMarker(candidateId);
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: observedAt(),
        completeness: 'complete',
        cards: retroCards(scope)
          .filter(item => (item.description ?? '').split('\n')[0] === marker)
          .map(item => refOf(item)),
        limitations: ['synthetic'],
      };
    },
    listRetroCards: async scope => {
      calls.push({ method: 'listRetroCards', args: scope });
      const cards = [...retroCards(scope)]
        .sort((a, b) => Number(b.created ? Date.parse(b.created) : b.issueId) - Number(a.created ? Date.parse(a.created) : a.issueId))
        .map(item => ({
          ticket: refOf(item),
          title: item.summary,
          state: item.statusCategory === 'done' ? ('closed' as const) : ('open' as const),
          stateReason: item.statusCategory === 'done' ? (item.resolution ?? null) : null,
          order: item.created ? Date.parse(item.created) : Number(item.issueId),
        }));
      return { kind: 'observed', source: 'jira-rest', observedAt: observedAt(), completeness: 'complete', cards, limitations: ['synthetic'] };
    },
    createRetroCard: async (scope, write) => {
      calls.push({
        method: 'createRetroCard',
        args: {
          scope,
          candidateId: write.candidateId,
          title: write.title,
          body: write.body,
          ...(write.markdown ? { markdown: true } : {}),
          labels: write.labels,
          issueTypeId: write.issueTypeId,
          componentId: write.componentId,
        },
      });
      const outcome = remote.retroCardOutcomes?.shift() ?? 'created';
      if (outcome === 'failed')
        return {
          kind: 'failed' as const,
          observedAt: observedAt(),
          code: 'JIRA_REQUEST_REJECTED',
          nextStep: 'Jira refused the Card creation; nothing was created.',
        };
      if (outcome === 'rate-limited')
        return { kind: 'failed' as const, observedAt: observedAt(), code: 'JIRA_RATE_LIMITED', waitSeconds: 60, nextStep: 'synthetic' };
      retroCardSequence += 1;
      const created: JiraCard = {
        issueId: String(retroCardSequence),
        key: `${scope.projectId === '10010' ? 'PAG' : 'OTHER'}-${retroCardSequence - 80000}`,
        projectId: scope.projectId,
        labels: [...write.labels],
        components: [write.componentId],
        links: [],
        statusCategory: 'new',
        summary: write.title,
        description: write.body,
        issueTypeId: write.issueTypeId,
        created: new Date(Date.UTC(2026, 0, 2, 0, 0, retroCardSequence - 90000)).toISOString(),
      };
      if (outcome !== 'unknown-not-created') remote.cards.push(created);
      if (outcome === 'unknown-created' || outcome === 'unknown-not-created')
        return { kind: 'unknown' as const, observedAt: observedAt(), code: 'JIRA_TIMEOUT', nextStep: 'synthetic lost answer' };
      return { kind: 'created' as const, observedAt: observedAt(), card: refOf(created) };
    },
    readLinkTypes: async siteId => {
      calls.push({ method: 'readLinkTypes', args: siteId });
      return { kind: 'observed', source: 'jira-rest', observedAt: observedAt(), siteId, types: structuredClone(remote.catalogue ?? [blocksType]) };
    },
    readIssueStatus: async (siteId, issueId) => {
      calls.push({ method: 'readIssueStatus', args: issueId });
      const found = find(issueId);
      if (!found) return unavailable('JIRA_NOT_FOUND');
      return { kind: 'observed', source: 'jira-rest', observedAt: observedAt(), siteId, issueId, key: found.key, statusCategory: found.statusCategory };
    },
    // The adapter's own assembly over these modelled reads: direction and the mapping to the neutral observation are the adapter's.
    readDependencies: ticket => {
      calls.push({ method: 'readDependencies', args: ticket.issueId });
      return readJiraDependencies(reads, ticket, remote.linkTypes ?? []);
    },
  };
  const reads = modelled as Required<Pick<JiraOriginTracker, 'readTicket' | 'readLinkTypes' | 'readIssueStatus'>>;
  const tracker = new Proxy(modelled, {
    get(target, name: string) {
      if (name in target) return target[name as keyof typeof target];
      if (name === 'then') return undefined;
      return async (...args: unknown[]) => {
        calls.push({ method: `unexpected:${name}`, args });
        return unavailable('JIRA_CAPABILITY_NOT_AVAILABLE');
      };
    },
  }) as JiraOriginTracker;
  /** Jira ticket 06: a comment written on the Card by `accountId` (the Factory's shared account by default), a second after now. */
  /** `accountId: null`: Jira gave no author; `text: null`: the body was not a valid ADF document. */
  const write = (issueId: string, text: string | null, options: { accountId?: string | null; edited?: boolean; restricted?: boolean } = {}) => {
    const commentId = String((commentSequence += 1));
    const created = new Date(Date.now() + 1000).toISOString();
    (comments[issueId] ??= []).push({
      commentId,
      authorAccountId: options.accountId === undefined ? 'acc-factory' : options.accountId,
      text,
      createdAt: created,
      updatedAt: options.edited ? new Date(Date.now() + 2000).toISOString() : created,
      restricted: Boolean(options.restricted),
    });
    return commentId;
  };
  return { tracker, calls, comments, claims, claimSends, write, links, methods: () => calls.map(call => call.method) };
}

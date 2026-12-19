// Jira Cloud adapter of the issue tracker (spec §1-§5), re-exported by the module's index.
import { z } from 'zod';
import { jiraInputOrder, retroCandidateMarker } from '../contracts/index.js';
import type { DependencyReads, DependencySummary, IssueTracker, TriageWriteResult } from './tracker-types.js';
import { readJiraDependencies } from './jira-dependencies.js';
import type {
  JiraAccessDiagnostic,
  JiraBlockerReads,
  JiraCapabilityFact,
  JiraComment,
  JiraCommentListing,
  JiraComments,
  JiraComponentEvent,
  JiraContentReads,
  JiraInputCursor,
  JiraInputsObservation,
  JiraLabelEvent,
  JiraRemoteLinks,
  JiraRetro,
  JiraRetroCardMemoryFact,
  JiraRetroCardResult,
  JiraRetroCardWrite,
  JiraTicketRef,
  JiraTrackerScope,
  JiraTriageWrite,
  JiraUnavailable,
  JiraVisibleComment,
  JiraWriteNotApplied,
} from './jira-types.js';
import { jiraStatusCategories } from './jira-types.js';
import { adfPlainText } from './jira-adf-text.js';
import { adfProjection, jiraCommentBody, jiraCommentText, type AdfNode } from './jira-markdown.js';
import type { JiraRequest, JiraResponse, JiraTransport } from './jira-http.js';

/**
 * Jira ticket 06: the inputs after `cursor` from a COMPLETE listing of the Card's comments (an incomplete one is returned as is: nothing
 * concluded). The observation's cursor is the last listed input (or the given cursor): the Control stores it only after processing them.
 */
export function jiraInputsOf(ticket: JiraTicketRef, listing: JiraCommentListing, cursor: JiraInputCursor | null): JiraInputsObservation {
  if (listing.kind !== 'observed') return listing;
  const comments = [...listing.comments]
    .sort((a, b) => jiraInputOrder(a, b))
    .filter(item => cursor === null || jiraInputOrder(item, cursor) > 0)
    .map((item): JiraComment => ({
      ref: { tracker: 'jira', siteId: ticket.siteId, issueId: ticket.issueId, commentId: item.commentId },
      url: `${ticket.url}?focusedCommentId=${item.commentId}`,
      author: item.authorAccountId === null ? null : { tracker: 'jira', accountId: item.authorAccountId },
      body: item.text,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      restricted: item.restricted,
    }));
  const last = comments.at(-1);
  return {
    kind: 'observed',
    source: 'jira-rest',
    observedAt: listing.observedAt,
    ticket,
    completeness: 'complete',
    comments,
    cursor: last ? { tracker: 'jira', createdAt: last.createdAt, commentId: last.ref.commentId } : cursor,
    limitations: [...listing.limitations],
  };
}

const jiraId = z.string().regex(/^[1-9][0-9]{0,17}$/);
const jiraKey = z.string().regex(/^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,17}$/);
const jiraLinkTypeSchema = z.object({ id: jiraId, name: z.string().min(1).max(255), inward: z.string().min(1).max(255), outward: z.string().min(1).max(255) });
const jiraLinkSchema = z
  .object({
    id: jiraId,
    type: jiraLinkTypeSchema,
    inwardIssue: z.object({ id: jiraId, key: jiraKey }).optional(),
    outwardIssue: z.object({ id: jiraId, key: jiraKey }).optional(),
  })
  .refine(link => (link.inwardIssue === undefined) !== (link.outwardIssue === undefined));
const jiraIssueSchema = z.object({
  id: jiraId,
  key: jiraKey,
  fields: z.object({
    labels: z.array(z.string().min(1).max(255)),
    // Absent = not read (failFast=false or not returned): a partial read, never an empty list.
    components: z.unknown().optional(),
    issuelinks: z.unknown().optional(),
    summary: z.string().max(4096).nullable().optional(),
    project: z.object({ id: jiraId }),
    status: z.object({ statusCategory: z.object({ key: z.enum(jiraStatusCategories) }) }),
  }),
});
const jiraComponentsSchema = z.array(z.object({ id: jiraId, name: z.string().max(255) }));
const jiraStatusSchema = z.object({
  id: jiraId,
  key: jiraKey,
  fields: z.object({ status: z.object({ statusCategory: z.object({ key: z.enum(jiraStatusCategories) }) }) }),
});
const jiraContentSchema = z.object({
  id: jiraId,
  key: jiraKey,
  fields: z.object({ summary: z.string().max(4096).nullable().optional(), description: z.unknown().optional() }),
});
/** Bound of the description handed to the Builder (characters of plain text); beyond it the text says it was cut. */
const maxDescriptionChars = 64000;
const jiraLinkTypesSchema = z.object({ issueLinkTypes: z.array(jiraLinkTypeSchema).max(500) });
const jiraSearchIssueSchema = z.object({
  id: jiraId,
  key: jiraKey,
  fields: z.object({ project: z.object({ id: jiraId }) }).passthrough(),
});
type JiraSearchIssue = z.infer<typeof jiraSearchIssueSchema>;
const jiraSearchPageSchema = z.object({
  issues: z.array(jiraSearchIssueSchema).max(5000),
  nextPageToken: z.string().min(1).max(4096).optional(),
  isLast: z.boolean(),
});
const jiraRetroCardFieldsSchema = z.object({
  project: z.object({ id: jiraId }),
  summary: z.string().max(4096).nullable().optional(),
  created: z.string().min(1).max(64).optional(),
  status: z.object({ statusCategory: z.object({ key: z.enum(jiraStatusCategories) }) }),
  resolution: z
    .object({ name: z.string().max(255) })
    .nullable()
    .optional(),
});
const jiraCreatedIssueSchema = z.object({ id: jiraId, key: jiraKey });
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const jiraLabelPattern = /^\S{1,255}$/;
/** Bound of one listing: beyond it the listing is unavailable, never truncated. */
const maxSearchPages = 50;
const visibleOnly = 'Only what the configured account can see; the last page ends this query, it is neither global completeness nor an atomic snapshot.';
/** ADF node as read back: Jira may add attributes and marks, and only text, hard breaks and nesting matter to the projection. */
const adfNodeSchema: z.ZodType<AdfNode> = z.lazy(() =>
  z.object({ type: z.string().max(64), text: z.string().max(65536).optional(), content: z.array(adfNodeSchema).max(2000).optional() }),
);
const adfDocSchema = z.object({ type: z.literal('doc'), content: z.array(adfNodeSchema).max(2000) });
const jiraCommentCreatedSchema = z.object({
  id: jiraId,
  created: z.string().min(1).max(64),
  author: z.object({ accountId: z.string().min(1).max(128) }).optional(),
});
const jiraCommentSchema = z.object({
  id: jiraId,
  author: z.object({ accountId: z.string().max(128).optional() }).optional(),
  body: z.unknown(),
  created: z.string().min(1).max(64),
  updated: z.string().min(1).max(64),
  visibility: z.object({ type: z.string(), value: z.string().optional() }).nullable().optional(),
});
const jiraCommentPageSchema = z.object({ startAt: z.number().int().min(0), total: z.number().int().min(0), comments: z.array(jiraCommentSchema).max(5000) });
/** Refusals that prove the comment was NOT created (Jira answered 4xx, or nothing was sent); anything else after a send may have created it. */
const commentNotCreated = new Set([
  'JIRA_UNAUTHENTICATED',
  'JIRA_FORBIDDEN',
  'JIRA_NOT_FOUND',
  'JIRA_RATE_LIMITED',
  'JIRA_REQUEST_REJECTED',
  'JIRA_REQUEST_REFUSED',
  'JIRA_CREDENTIAL_UNAVAILABLE',
  'JIRA_SITE_URL_INVALID',
]);
const maxJiraCommentPages = 50;
const jiraChangelogPageSchema = z.object({
  startAt: z.number().int().min(0),
  total: z.number().int().min(0),
  values: z
    .array(
      z.object({
        id: jiraId,
        author: z.object({ accountId: z.string().max(128).optional() }).optional(),
        created: z.string().min(1).max(64),
        items: z
          .array(
            z.object({
              field: z.string().max(255),
              fieldId: z.string().max(255).optional(),
              from: z.unknown().optional(),
              to: z.unknown().optional(),
              fromString: z.string().nullable().optional(),
              toString: z.unknown().optional(),
            }),
          )
          .max(1000),
        // Supplied by whoever made the edit; anything that is not a short `type` is read as no mark, never as an invalid changelog.
        historyMetadata: z.unknown().optional(),
      }),
    )
    .max(5000),
});
const maxJiraChangelogPages = 50;
/** One verified changelog page, only when it starts where the read is. */
function changelogPageOf(body: unknown, startAt: number) {
  const page = jiraChangelogPageSchema.safeParse(body);
  if (!page.success || page.data.startAt !== startAt) return null;
  return page.data;
}
/** Jira writes the `labels` field of a changelog item as the space-separated set before and after (labels never contain spaces). */
const labelSet = (text: unknown) => (typeof text === 'string' ? text.split(' ').filter(Boolean) : []);
type ChangelogEntry = z.infer<typeof jiraChangelogPageSchema>['values'][number];
/** Who made one changelog entry and the mark its caller supplied (`historyMetadata.type`), when there is one. */
function entryOrigin(entry: ChangelogEntry) {
  const author = entry.author?.accountId ? { tracker: 'jira' as const, accountId: entry.author.accountId } : null;
  const mark = z.object({ type: z.string().min(1).max(255) }).safeParse(entry.historyMetadata);
  return { at: entry.created, author, ...(mark.success ? { mark: mark.data.type } : {}) };
}
const componentIdOf = (value: unknown) => (typeof value === 'string' && jiraId.safeParse(value).success ? value : null);
/** The component changes of one changelog entry: each `Component` item carries the id it removed (`from`) or added (`to`). */
function componentChanges(entry: ChangelogEntry): JiraComponentEvent[] {
  return entry.items
    .filter(item => item.fieldId === 'components' || item.field === 'Component')
    .flatMap(item => {
      const removed = componentIdOf(item.from);
      const added = componentIdOf(item.to);
      return [...(removed ? [{ action: 'removed' as const, componentId: removed }] : []), ...(added ? [{ action: 'added' as const, componentId: added }] : [])];
    })
    .map(change => ({ eventId: entry.id, ...change, ...entryOrigin(entry) }));
}
/** The label changes of one changelog entry: what its `labels` items added and removed. */
function labelChanges(entry: ChangelogEntry): JiraLabelEvent[] {
  return entry.items
    .filter(item => item.field === 'labels')
    .flatMap(item => {
      // `toString` is read as an own property: on a parsed object the name otherwise resolves to Object.prototype.toString.
      const before = labelSet(item.fromString);
      const after = labelSet(Object.hasOwn(item, 'toString') ? item.toString : null);
      return [
        ...before.filter(label => !after.includes(label)).map(label => ({ action: 'removed' as const, label })),
        ...after.filter(label => !before.includes(label)).map(label => ({ action: 'added' as const, label })),
      ];
    })
    .map(change => ({ eventId: entry.id, ...change, ...entryOrigin(entry) }));
}

/** The relative operations of one Triage edit: each label and component is added or removed on its own, never as a replaced set. */
function triageUpdate(write: Extract<JiraTriageWrite, { kind: 'edit' }>) {
  const labels = [...write.addLabels.map(add => ({ add })), ...write.removeLabels.map(remove => ({ remove }))];
  const components = write.addComponents.map(id => ({ add: { id } }));
  return { ...(labels.length ? { labels } : {}), ...(components.length ? { components } : {}) };
}
type RefusedResponse = Extract<JiraResponse, { ok: false }>;
/** A write Jira did not accept: a refusal that proves nothing was applied, or an outcome nobody knows (`doubt` says what follows). */
function notApplied(response: RefusedResponse, doubt: string): JiraWriteNotApplied {
  if (!commentNotCreated.has(response.code)) return { kind: 'unknown', observedAt: response.observedAt, code: response.code, nextStep: doubt };
  const wait = response.waitSeconds !== undefined ? { waitSeconds: response.waitSeconds } : {};
  return { kind: 'failed', observedAt: response.observedAt, code: response.code, ...wait, nextStep: response.nextStep };
}
/** The creation refusal: a 400 is Jira refusing the Card (nothing created, never retried in the same Retro); the rest as a write. */
function cardNotCreated(response: RefusedResponse): JiraRetroCardResult {
  const outcome = notApplied(response, 'The Card may have been created; the Candidate marker is searched before any new creation.');
  return outcome.kind === 'failed' && outcome.code === 'JIRA_REQUEST_REJECTED'
    ? {
        ...outcome,
        nextStep:
          'Jira refused the Card creation; nothing was created. Check the required fields of the project and the configured `retro.issueTypeId` and route component; the Candidate stays in the report as not published.',
      }
    : outcome;
}
const siteNotWritten = () => ({
  kind: 'failed' as const,
  observedAt: new Date().toISOString(),
  code: 'JIRA_SITE_NOT_CONFIGURED',
  nextStep: 'Only explicitly configured Jira sites are written; nothing was sent.',
});

/** Project permissions the Factory's account needs (reads; ordinary comments; remote links); the Retro also needs Create issues. */
const jiraPermissions = [
  { key: 'BROWSE_PROJECTS', name: 'Browse projects' },
  { key: 'ADD_COMMENTS', name: 'Add comments' },
  { key: 'LINK_ISSUES', name: 'Link issues' },
] as const;
const jiraCreateIssuePermission = { key: 'CREATE_ISSUES', name: 'Create issues' } as const;
const jiraPermissionsSchema = z.object({ permissions: z.record(z.string(), z.object({ havePermission: z.boolean().optional() })) });
/** One page of the project's create metadata (the Card types the account may create), as Jira Cloud answers `/issue/createmeta/.../issuetypes`. */
const jiraCardTypesSchema = z.object({
  issueTypes: z.array(z.object({ id: jiraId, name: z.string().min(1).max(255) })).max(200),
  startAt: z.number().int().nonnegative().optional(),
  maxResults: z.number().int().positive().optional(),
  total: z.number().int().nonnegative(),
});
// The listing's bound: pages of up to 200 (Jira's maximum), at most five (far above a project's Card types).
const cardTypePageSize = 200;
const cardTypePages = 5;
type JiraCardType = { id: string; name: string };
/** The Card types as one line for the operator: `10101 (Task), 10102 (Bug)`, or `none`. */
const cardTypesText = (types: readonly JiraCardType[]) => (types.length ? types.map(item => `${item.id} (${item.name})`).join(', ') : 'none');
/** What to ask the Jira administrator for, or what Jira did not answer: never a request to widen the Factory's own access. */
const permissionsNextStep = (missing: readonly { name: string }[], open: readonly { name: string }[], projectId: string): string =>
  missing.length
    ? `Ask a Jira administrator to grant the configured account ${missing.map(item => `"${item.name}"`).join(', ')} on project ${projectId} ` +
      '(the Factory never requests or widens access itself).'
    : `Jira did not answer for ${open.map(item => `"${item.name}"`).join(', ')}; nothing is concluded.`;
type JiraAccessFacts = NonNullable<JiraAccessDiagnostic['facts']>;
const unverifiedAccessFacts = (retro: boolean): JiraAccessFacts => ({
  projectRead: 'unverified',
  commentCreate: 'unverified',
  remoteLinks: 'unverified',
  ...(retro ? { issueCreate: 'unverified' as const } : {}),
  commentAudience: 'unverified',
  blockerVisibility: 'unverified',
});
type JiraAccessBase = { source: 'jira-rest'; purpose: 'tracker'; siteId: string; projectId: string; limitations: string[] };
/** A blocked account diagnosis on a read that concluded nothing: its code and next step, every fact unverified. */
const blockedAccess = (
  base: JiraAccessBase,
  facts: JiraAccessFacts,
  failure: { observedAt: string; code: string; nextStep: string },
): JiraAccessDiagnostic => ({
  ...base,
  observedAt: failure.observedAt,
  status: 'blocked',
  code: failure.code,
  completeness: 'incomplete',
  nextStep: failure.nextStep,
  facts,
});
/** One verified page of the create metadata, or null when unreadable or starting somewhere else than the requested offset. */
function cardTypesPageOf(body: unknown, startAt: number): { types: JiraCardType[]; total: number } | null {
  const parsed = jiraCardTypesSchema.safeParse(body);
  if (!parsed.success || (parsed.data.startAt !== undefined && parsed.data.startAt !== startAt)) return null;
  return { types: parsed.data.issueTypes, total: parsed.data.total };
}
const appendCardTypes = (seen: Set<string>, into: JiraCardType[], types: readonly JiraCardType[]) => {
  for (const item of types)
    if (!seen.has(item.id)) {
      seen.add(item.id);
      into.push(item);
    }
};
/** The account's own permissions read and the keys it asked for: the Factory's reads, comments, links and, with the Retro on, Create issues. */
function permissionDiagnostic(
  base: JiraAccessBase,
  scope: JiraTrackerScope,
  facts: JiraAccessFacts,
  observedAt: string,
  missing: readonly { name: string }[],
  open: readonly { name: string }[],
  ok: boolean,
): JiraAccessDiagnostic {
  return {
    ...base,
    observedAt,
    status: ok ? 'ok' : 'blocked',
    code: ok ? 'JIRA_ACCESS_OK' : missing.length ? 'JIRA_PERMISSION_MISSING' : 'JIRA_PERMISSION_UNVERIFIED',
    completeness: open.length ? 'incomplete' : 'complete',
    facts,
    ...(scope.retro ? { retro: { issueTypeId: scope.retro.issueTypeId, known: null as boolean | null } } : {}),
    nextStep: ok
      ? 'The configured account holds the project permissions the Factory uses; comment audience and blocker visibility are not provable by it.'
      : permissionsNextStep(missing, open, scope.projectId),
  };
}
const accessLimitation =
  "Permissions of the configured account only: who can see the Factory's comments, and blockers in projects it cannot read, are not verified.";

/** JQL string literal: quotes and backslashes escaped (labels are validated without spaces). */
const jqlString = (value: string) => `"${value.replace(/[\\"]/g, character => `\\${character}`)}"`;

/** The listing's scope is exactly the configured one (site, project and label). */
const configuredAs = (configured: JiraTrackerScope | undefined, scope: JiraTrackerScope): configured is JiraTrackerScope =>
  configured !== undefined && configured.projectId === scope.projectId && configured.label === scope.label;
const searchBody = (jql: string, token: string | undefined, fields: readonly string[] = ['project', 'issuelinks']) => ({
  jql,
  fields,
  maxResults: 100,
  ...(token === undefined ? {} : { nextPageToken: token }),
});
/** One verified page of the JQL search, only when every issue belongs to the project. */
function searchPageOf(body: unknown, projectId: string) {
  const parsed = jiraSearchPageSchema.safeParse(body);
  if (!parsed.success || parsed.data.issues.some(item => item.fields.project.id !== projectId)) return null;
  return parsed.data;
}
/** The card identity of a listed issue of a configured scope: (site, issue) with the key and URL as presentation. */
const ticketRefOf = (scope: JiraTrackerScope, issueId: string, key: string): JiraTicketRef => ({
  tracker: 'jira',
  siteId: scope.siteId,
  issueId,
  key,
  url: `${scope.url}/browse/${key}`,
});
/** Whether a Retro Card write carries what the creation names: the Candidate marker, a Card type, a route component and labels. */
function validRetroCard(write: JiraRetroCardWrite): boolean {
  const marker = retroCandidateMarker(write.candidateId);
  return (
    uuidPattern.test(write.candidateId) &&
    write.body.split('\n')[0] === marker &&
    jiraId.safeParse(write.issueTypeId).success &&
    jiraId.safeParse(write.componentId).success &&
    write.labels.every(label => jiraLabelPattern.test(label))
  );
}
/** Recency order of a listed Retro Card: its creation instant in ms, or the sequence of its key when the answer has no instant. */
function retroCardOrder(created: string | undefined, key: string): number {
  const at = created ? Date.parse(created) : Number.NaN;
  return Number.isFinite(at) ? at : Number(key.slice(key.lastIndexOf('-') + 1));
}
/**
 * What a listed Card's links say of its Dependencies, for the Control to notice a change without reading them: every link (type, end,
 * neighbour), sorted. Wider than the "is blocked by" ones, since a custom blocking type is only known with the catalogue: a changed
 * non-blocking link costs one full read, never a missed Dependency.
 */
function listedLinkSummary(raw: unknown): DependencySummary {
  if (raw === undefined || raw === null) return { kind: 'absent' };
  const links = z.array(jiraLinkSchema).max(1000).safeParse(raw);
  if (!links.success) return { kind: 'unreadable' };
  const value = links.data
    .map(link => (link.inwardIssue ? `${link.type.id}:inward:${link.inwardIssue.id}` : `${link.type.id}:outward:${link.outwardIssue!.id}`))
    .sort()
    .join(',');
  return { kind: 'read', value };
}
/** A next page token not seen before (a repeated or absent one would not reach the end). */
const freshToken = (token: string | undefined, tokens: ReadonlySet<string>): token is string => token !== undefined && !tokens.has(token);
/** The description as plain text: `null` when absent, `invalid` when present but not an ADF document. */
function descriptionText(description: unknown) {
  if (description === null || description === undefined) return null;
  return adfPlainText(description, maxDescriptionChars) ?? 'invalid';
}
const descriptionFields = (text: { text: string; truncated: boolean } | null) => ({ description: text?.text ?? null, truncated: text?.truncated ?? false });
/** One verified comment page, only when it starts where the listing is. */
function commentPageOf(body: unknown, startAt: number) {
  const page = jiraCommentPageSchema.safeParse(body);
  if (!page.success || page.data.startAt !== startAt) return null;
  return page.data;
}
function visibleComment(item: z.infer<typeof jiraCommentSchema>): JiraVisibleComment {
  const body = adfDocSchema.safeParse(item.body);
  return {
    commentId: item.id,
    authorAccountId: item.author?.accountId || null,
    text: body.success ? adfProjection(body.data) : null,
    createdAt: item.created,
    updatedAt: item.updated,
    restricted: Boolean(item.visibility),
  };
}

/**
 * Jira Cloud adapter of the common tracker contract: composition, the re-read by ID, the JQL listing (all pages, `nextPageToken`/`isLast`
 * of the enhanced search), the re-read with components and links, the link type catalogue and a neighbour's status category; the visible blockers and the Dependency port, with the direction of links and the operator's link type
 * indications of each site (jira-dependencies). The transport of each configured site is created lazily, on the first request to that
 * site. Nothing here admits Work or authorizes commands.
 */
export function createJiraTracker(options: {
  scopes: JiraTrackerScope[];
  transport: (scope: JiraTrackerScope) => JiraTransport;
}): IssueTracker<'jira'> & DependencyReads<'jira'> & JiraRemoteLinks & JiraBlockerReads & JiraContentReads & JiraComments & JiraRetro {
  const transports = new Map<string, JiraTransport>();
  const site = (siteId: string) => options.scopes.find(scope => scope.siteId === siteId);
  const transportOf = (scope: JiraTrackerScope) => {
    let transport = transports.get(scope.siteId);
    if (!transport) {
      transport = options.transport(scope);
      transports.set(scope.siteId, transport);
    }
    return transport;
  };
  const unavailable = (siteId: string, code: string, nextStep: string, observedAt = new Date().toISOString(), waitSeconds?: number): JiraUnavailable => ({
    kind: 'unavailable',
    source: 'jira-rest',
    observedAt,
    siteId,
    completeness: 'incomplete',
    code,
    ...(waitSeconds !== undefined ? { waitSeconds } : {}),
    nextStep,
  });
  const linkTypesOf = (siteId: string) => site(siteId)?.linkTypes ?? [];
  /** The configured listing of a scope (site, project and label): the adapter lists only what was configured. */
  const listingScope = (scope: JiraTrackerScope) => options.scopes.find(candidate => candidate.siteId === scope.siteId && configuredAs(candidate, scope));
  /**
   * One bounded JQL listing of a configured scope: every page, in the order Jira gives them; the issues of the project, or the fact that
   * concludes nothing. A page missing its end, repeating a token or naming another project is never a shorter list.
   */
  async function jqlListing(scope: JiraTrackerScope, jql: string, fields: readonly string[]) {
    const tokens = new Set<string>();
    let token: string | undefined;
    let observedAt = '';
    const issues: JiraSearchIssue[] = [];
    for (let pages = 0; ; pages += 1) {
      if (pages >= maxSearchPages)
        return {
          ok: false as const,
          fact: unavailable(
            scope.siteId,
            'JIRA_SEARCH_TOO_LARGE',
            `More than ${maxSearchPages} result pages; narrow the project/label. Nothing is concluded.`,
            observedAt,
          ),
        };
      const answer = await read(scope.siteId, { method: 'POST', path: '/rest/api/3/search/jql', body: searchBody(jql, token, fields) });
      if (!answer.ok) return { ok: false as const, fact: answer.fact };
      observedAt ||= answer.observedAt;
      const page = searchPageOf(answer.body, scope.projectId);
      if (!page) return { ok: false as const, fact: invalid(scope.siteId, answer.observedAt) };
      issues.push(...page.issues);
      if (page.isLast) return { ok: true as const, issues, observedAt };
      token = page.nextPageToken;
      if (!freshToken(token, tokens))
        return {
          ok: false as const,
          fact: unavailable(
            scope.siteId,
            'JIRA_SEARCH_INCOMPLETE',
            'The JQL pages did not reach their end; nothing is concluded, the next poll lists again.',
            answer.observedAt,
          ),
        };
      tokens.add(token);
    }
  }
  const notConfigured = (siteId: string) => unavailable(siteId, 'JIRA_SITE_NOT_CONFIGURED', 'Only explicitly configured Jira sites are read.');
  const notAvailable = (siteId: string) =>
    unavailable(siteId, 'JIRA_CAPABILITY_NOT_AVAILABLE', 'This release does not read it from Jira yet; nothing is concluded.');
  const invalid = (siteId: string, observedAt: string) =>
    unavailable(siteId, 'JIRA_OBSERVATION_INVALID', 'Jira returned an answer that could not be verified; nothing is concluded.', observedAt);
  const notSent = () => ({
    kind: 'failed' as const,
    observedAt: new Date().toISOString(),
    code: 'JIRA_CAPABILITY_NOT_AVAILABLE',
    nextStep: 'This release does not write to Jira yet; nothing was sent.',
  });
  /** One GET/POST of a configured site: the 200 body, or the unavailable fact that concludes nothing. */
  async function read(siteId: string, request: JiraRequest): Promise<{ ok: true; body: unknown; observedAt: string } | { ok: false; fact: JiraUnavailable }> {
    const scope = site(siteId);
    if (!scope) return { ok: false, fact: notConfigured(siteId) };
    const response = await transportOf(scope).request(request);
    if (!response.ok) return { ok: false, fact: unavailable(siteId, response.code, response.nextStep, response.observedAt, response.waitSeconds) };
    if (response.status !== 200) return { ok: false, fact: invalid(siteId, response.observedAt) };
    return { ok: true, body: response.body, observedAt: response.observedAt };
  }
  /** One PUT of the Card's labels and components, marked in its changelog by `mark`. */
  async function editCard(ticket: JiraTicketRef, edit: Extract<JiraTriageWrite, { kind: 'edit' }>): Promise<TriageWriteResult> {
    const scope = site(ticket.siteId);
    if (!scope) return siteNotWritten();
    const response = await transportOf(scope).request({
      method: 'PUT',
      path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}`,
      body: { update: triageUpdate(edit), historyMetadata: { type: edit.mark, description: 'Software Factory Triage' } },
    });
    if (!response.ok) return notApplied(response, 'The edit may have been applied; the Card is read before anything else is written.');
    return { kind: 'accepted', observedAt: response.observedAt };
  }
  /** One page of the project's Card types the account may create, or the failure that concluded nothing. */
  async function cardTypesPage(scope: JiraTrackerScope, startAt: number) {
    const answer = await read(scope.siteId, {
      method: 'GET',
      path: `/rest/api/3/issue/createmeta/${encodeURIComponent(scope.projectId)}/issuetypes`,
      query: { startAt: String(startAt), maxResults: String(cardTypePageSize) },
    });
    if (!answer.ok) return { ok: false as const, observedAt: answer.fact.observedAt, code: answer.fact.code, nextStep: answer.fact.nextStep };
    const page = cardTypesPageOf(answer.body, startAt);
    if (!page)
      return {
        ok: false as const,
        observedAt: answer.observedAt,
        code: 'JIRA_OBSERVATION_INVALID',
        nextStep: 'Jira returned a Card types answer that could not be verified; nothing is concluded.',
      };
    return { ok: true as const, observedAt: answer.observedAt, page };
  }
  /**
   * One bounded listing of the project's Card types the account may create (`/issue/createmeta/{project}/issuetypes`), walking its pages;
   * an incomplete or unreadable listing concludes nothing, so no Card type absence is ever proved from it.
   */
  async function listCardTypes(scope: JiraTrackerScope) {
    const issueTypes: JiraCardType[] = [];
    const seen = new Set<string>();
    let startAt = 0;
    let observedAt = '';
    for (let pages = 0; pages < cardTypePages; pages += 1) {
      const answer = await cardTypesPage(scope, startAt);
      if (!answer.ok) return answer;
      observedAt ||= answer.observedAt;
      appendCardTypes(seen, issueTypes, answer.page.types);
      startAt += answer.page.types.length;
      if (startAt >= answer.page.total) return { ok: true as const, observedAt, issueTypes };
      if (answer.page.types.length === 0) break;
    }
    return {
      ok: false as const,
      observedAt,
      code: 'JIRA_ISSUE_TYPES_INCOMPLETE',
      nextStep: 'The Card type pages did not reach their end; nothing is concluded. Check the project and the account permissions.',
    };
  }
  /** The Retro part of the account diagnosis, once the permissions are granted: the project's Card types and the configured `issueTypeId`. */
  async function retroAccess(
    base: JiraAccessBase,
    scope: JiraTrackerScope,
    retro: { issueTypeId: string | null },
    facts: JiraAccessFacts,
    observedAt: string,
  ): Promise<JiraAccessDiagnostic> {
    const listed = await listCardTypes(scope);
    if (!listed.ok)
      return {
        ...base,
        observedAt: listed.observedAt || observedAt,
        status: 'blocked',
        code: listed.code,
        completeness: 'incomplete',
        nextStep: listed.nextStep,
        facts,
        retro: { issueTypeId: retro.issueTypeId, known: null },
      };
    const known = retro.issueTypeId === null ? null : listed.issueTypes.some(item => item.id === retro.issueTypeId);
    const retroFact = { issueTypeId: retro.issueTypeId, known };
    const nextStep =
      known === true
        ? 'The configured account holds the project permissions the Factory uses, and retro.issueTypeId is a Card type of the project; comment audience and blocker visibility are not provable by it.'
        : known === null
          ? 'The configured account holds the project permissions the Factory uses; set retro.issueTypeId to one of the Card types in issueTypes, in the Jira source. Comment audience and blocker visibility are not provable by it.'
          : listed.issueTypes.length
            ? `The configured retro.issueTypeId "${retro.issueTypeId}" is not a Card type of project ${scope.projectId}; set it to one of: ${cardTypesText(listed.issueTypes)} (the Factory does not guess or fill custom fields).`
            : `The configured retro.issueTypeId "${retro.issueTypeId}" is not a Card type of project ${scope.projectId}, which returned no Card type for this account; check the project and the Create issues permission.`;
    return {
      ...base,
      observedAt: listed.observedAt,
      status: known === false ? 'blocked' : 'ok',
      code: known === false ? 'JIRA_ISSUE_TYPE_UNKNOWN' : 'JIRA_ACCESS_OK',
      completeness: 'complete',
      facts,
      issueTypes: listed.issueTypes,
      retro: retroFact,
      nextStep,
    };
  }
  /** The account's own permissions read on the project: the keys the Factory needs, and Create issues with the Retro on. */
  async function permissionsAnswer(scope: JiraTrackerScope) {
    const required = scope.retro ? [...jiraPermissions, jiraCreateIssuePermission] : [...jiraPermissions];
    const answer = await read(scope.siteId, {
      method: 'GET',
      path: '/rest/api/3/mypermissions',
      query: { projectId: scope.projectId, permissions: required.map(item => item.key).join(',') },
    });
    return { required, answer };
  }
  const tracker: ReturnType<typeof createJiraTracker> = {
    // One read of the account's own permissions on the configured project (diagnosis only, never a request for more access).
    async checkAccess(scope) {
      const unverified = unverifiedAccessFacts(Boolean(scope.retro));
      const base: JiraAccessBase = {
        source: 'jira-rest',
        purpose: 'tracker',
        siteId: scope.siteId,
        projectId: scope.projectId,
        limitations: [accessLimitation],
      };
      const { required, answer } = await permissionsAnswer(scope);
      if (!answer.ok) return blockedAccess(base, unverified, { observedAt: answer.fact.observedAt, code: answer.fact.code, nextStep: answer.fact.nextStep });
      const parsed = jiraPermissionsSchema.safeParse(answer.body);
      if (!parsed.success)
        return blockedAccess(base, unverified, {
          observedAt: answer.observedAt,
          code: 'JIRA_OBSERVATION_INVALID',
          nextStep: 'Jira returned a permissions answer that could not be verified; nothing is concluded.',
        });
      const fact = (key: string): JiraCapabilityFact => {
        const have = parsed.data.permissions[key]?.havePermission;
        return have === true ? 'granted' : have === false ? 'missing' : 'unverified';
      };
      const facts: JiraAccessFacts = {
        ...unverified,
        projectRead: fact('BROWSE_PROJECTS'),
        commentCreate: fact('ADD_COMMENTS'),
        remoteLinks: fact('LINK_ISSUES'),
        ...(scope.retro ? { issueCreate: fact('CREATE_ISSUES') } : {}),
      };
      const missing = required.filter(item => fact(item.key) === 'missing');
      const open = required.filter(item => fact(item.key) === 'unverified');
      const ok = !missing.length && !open.length;
      if (scope.retro && ok) return retroAccess(base, scope, scope.retro, facts, answer.observedAt);
      return permissionDiagnostic(base, scope, facts, answer.observedAt, missing, open, ok);
    },
    async listCandidates(scope) {
      // A site may carry several configured listings (other projects; the needs-triage label of a source with Triage).
      const configured = listingScope(scope);
      if (!configured) return notConfigured(scope.siteId);
      const jql = `project = ${scope.projectId} AND labels = ${jqlString(scope.label)}`;
      const listed = await jqlListing(scope, jql, ['project', 'issuelinks']);
      if (!listed.ok) return listed.fact;
      const seen = new Map<string, JiraTicketRef>();
      const dependencySummaries: Record<string, DependencySummary> = {};
      for (const item of listed.issues) {
        if (seen.has(item.id)) continue;
        seen.set(item.id, ticketRefOf(configured, item.id, item.key));
        dependencySummaries[item.id] = listedLinkSummary(item.fields.issuelinks);
      }
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: listed.observedAt,
        siteId: scope.siteId,
        projectId: scope.projectId,
        label: scope.label,
        completeness: 'complete',
        candidates: [...seen.values()],
        dependencySummaries,
        limitations: [visibleOnly],
      };
    },
    async readTicket(ticket) {
      const answer = await read(ticket.siteId, {
        method: 'GET',
        path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}`,
        query: { fields: 'labels,components,issuelinks,status,summary,project' },
      });
      if (!answer.ok) return answer.fact;
      const parsed = jiraIssueSchema.safeParse(answer.body);
      if (!parsed.success || parsed.data.id !== ticket.issueId) return invalid(ticket.siteId, answer.observedAt);
      const { key, fields } = parsed.data;
      const components = jiraComponentsSchema.safeParse(fields.components);
      const links = z.array(jiraLinkSchema).max(1000).safeParse(fields.issuelinks);
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: answer.observedAt,
        completeness: 'complete',
        ticket: { tracker: 'jira', siteId: ticket.siteId, issueId: ticket.issueId, key, url: `${site(ticket.siteId)!.url}/browse/${key}` },
        projectId: fields.project.id,
        labels: fields.labels,
        components: components.success ? components.data.map(item => ({ id: item.id, name: item.name })) : null,
        statusCategory: fields.status.statusCategory.key,
        summary: fields.summary ?? null,
        links: links.success
          ? links.data.map(link => {
              const neighbour = (link.inwardIssue ?? link.outwardIssue)!;
              return {
                linkId: link.id,
                type: { id: link.type.id, name: link.type.name, inward: link.type.inward, outward: link.type.outward },
                end: link.inwardIssue ? ('inward' as const) : ('outward' as const),
                issue: { issueId: neighbour.id, key: neighbour.key },
              };
            })
          : null,
      };
    },
    async findRetroCard(scope, candidateId) {
      const configured = listingScope(scope);
      if (!configured) return notConfigured(scope.siteId);
      if (!uuidPattern.test(candidateId)) throw new Error('INVALID_CANDIDATE_ID');
      const marker = retroCandidateMarker(candidateId);
      const jql = `project = ${scope.projectId} AND labels = ${jqlString(scope.label)}`;
      const listed = await jqlListing(scope, jql, ['project', 'description']);
      if (!listed.ok) return listed.fact;
      const cards: JiraTicketRef[] = [];
      for (const item of listed.issues) {
        const description = item.fields.description;
        if (description === undefined || description === null) continue;
        const parsed = adfDocSchema.safeParse(description);
        if (!parsed.success) return invalid(scope.siteId, listed.observedAt);
        if (adfProjection(parsed.data).split('\n')[0] !== marker) continue;
        cards.push(ticketRefOf(configured, item.id, item.key));
      }
      return {
        kind: 'observed' as const,
        source: 'jira-rest' as const,
        observedAt: listed.observedAt,
        completeness: 'complete' as const,
        cards,
        limitations: [visibleOnly, 'Only Cards carrying the Retro label whose description starts with the Candidate marker count.'],
      };
    },
    async listRetroCards(scope) {
      const configured = listingScope(scope);
      if (!configured) return notConfigured(scope.siteId);
      const jql = `project = ${scope.projectId} AND labels = ${jqlString(scope.label)} ORDER BY created DESC`;
      const listed = await jqlListing(scope, jql, ['project', 'summary', 'status', 'resolution', 'created']);
      if (!listed.ok) return listed.fact;
      const cards: JiraRetroCardMemoryFact[] = [];
      for (const item of listed.issues) {
        const parsed = jiraRetroCardFieldsSchema.safeParse(item.fields);
        if (!parsed.success) return invalid(scope.siteId, listed.observedAt);
        const state = parsed.data.status.statusCategory.key === 'done' ? ('closed' as const) : ('open' as const);
        cards.push({
          ticket: ticketRefOf(configured, item.id, item.key),
          title: parsed.data.summary ?? null,
          state,
          stateReason: state === 'closed' ? (parsed.data.resolution?.name ?? null) : null,
          order: retroCardOrder(parsed.data.created, item.key),
        });
      }
      return {
        kind: 'observed' as const,
        source: 'jira-rest' as const,
        observedAt: listed.observedAt,
        completeness: 'complete' as const,
        cards,
        limitations: [visibleOnly, 'One bounded listing of the most recent Cards carrying the Retro label is not an atomic snapshot.'],
      };
    },
    async createRetroCard(scope, write) {
      const observedAt = new Date().toISOString();
      const configured = listingScope(scope);
      if (!configured)
        return {
          kind: 'failed' as const,
          observedAt,
          code: 'JIRA_SITE_NOT_CONFIGURED',
          nextStep: 'Only configured Jira projects receive the Cards of Retro Candidates; nothing was sent.',
        };
      if (!validRetroCard(write))
        return {
          kind: 'failed' as const,
          observedAt,
          code: 'INVALID_RETRO_CARD',
          nextStep: 'The Card needs the Candidate marker on the first line, a Card type, a route component and valid labels; nothing was sent.',
        };
      const description = jiraCommentBody({ lines: write.body.split('\n'), ...(write.markdown ? { markdown: true } : {}) });
      const response = await transportOf(configured).request({
        method: 'POST',
        path: '/rest/api/3/issue',
        body: {
          fields: {
            project: { id: configured.projectId },
            issuetype: { id: write.issueTypeId },
            summary: write.title,
            description,
            labels: [...write.labels],
            components: [{ id: write.componentId }],
          },
        },
      });
      if (!response.ok) return cardNotCreated(response);
      const created = jiraCreatedIssueSchema.safeParse(response.body);
      if (!created.success || (response.status !== 200 && response.status !== 201))
        return {
          kind: 'unknown' as const,
          observedAt: response.observedAt,
          code: 'JIRA_CREATE_RESPONSE_INVALID',
          nextStep: 'Jira accepted the creation with an unreadable answer; the Candidate marker is searched before any new creation.',
        };
      return { kind: 'created' as const, observedAt: response.observedAt, card: ticketRefOf(configured, created.data.id, created.data.key) };
    },
    async readLabelHistory(ticket) {
      // By entry id: an entry repeated on a later page (a concurrent change) is read once, at its first position (a Map keeps it).
      const entries = new Map<string, Parameters<typeof labelChanges>[0]>();
      let startAt = 0;
      let observedAt = '';
      for (let pages = 0; ; pages += 1) {
        if (pages >= maxJiraChangelogPages)
          return unavailable(
            ticket.siteId,
            'JIRA_CHANGELOG_TOO_LARGE',
            `More than ${maxJiraChangelogPages} changelog pages; nothing is concluded.`,
            observedAt || undefined,
          );
        const answer = await read(ticket.siteId, {
          method: 'GET',
          path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}/changelog`,
          query: { startAt: String(startAt), maxResults: '100' },
        });
        if (!answer.ok) return answer.fact;
        observedAt ||= answer.observedAt;
        const page = changelogPageOf(answer.body, startAt);
        if (!page) return invalid(ticket.siteId, answer.observedAt);
        for (const entry of page.values) entries.set(entry.id, entry);
        startAt += page.values.length;
        if (startAt >= page.total) break;
        if (!page.values.length)
          return unavailable(
            ticket.siteId,
            'JIRA_CHANGELOG_INCOMPLETE',
            'A changelog page ended before the announced total; nothing is concluded, the next poll reads again.',
            answer.observedAt,
          );
      }
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt,
        ticket,
        completeness: 'complete',
        events: [...entries.values()].flatMap(labelChanges),
        components: [...entries.values()].flatMap(componentChanges),
        limitations: [visibleOnly, 'A label the Card was created with has no changelog entry.'],
      };
    },
    async readTicketContent(ticket) {
      const answer = await read(ticket.siteId, {
        method: 'GET',
        path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}`,
        query: { fields: 'summary,description' },
      });
      if (!answer.ok) return answer.fact;
      const parsed = jiraContentSchema.safeParse(answer.body);
      if (!parsed.success || parsed.data.id !== ticket.issueId) return invalid(ticket.siteId, answer.observedAt);
      const text = descriptionText(parsed.data.fields.description);
      // A description that is present but not an ADF document is not guessed at.
      if (text === 'invalid') return invalid(ticket.siteId, answer.observedAt);
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: answer.observedAt,
        ticket: {
          tracker: 'jira',
          siteId: ticket.siteId,
          issueId: ticket.issueId,
          key: parsed.data.key,
          url: `${site(ticket.siteId)!.url}/browse/${parsed.data.key}`,
        },
        summary: parsed.data.fields.summary ?? null,
        ...descriptionFields(text),
      };
    },
    async readLinkTypes(siteId) {
      const answer = await read(siteId, { method: 'GET', path: '/rest/api/3/issueLinkType' });
      if (!answer.ok) return answer.fact;
      const parsed = jiraLinkTypesSchema.safeParse(answer.body);
      if (!parsed.success) return invalid(siteId, answer.observedAt);
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: answer.observedAt,
        siteId,
        types: parsed.data.issueLinkTypes.map(type => ({ id: type.id, name: type.name, inward: type.inward, outward: type.outward })),
      };
    },
    async readIssueStatus(siteId, issueId) {
      const answer = await read(siteId, { method: 'GET', path: `/rest/api/3/issue/${encodeURIComponent(issueId)}`, query: { fields: 'status' } });
      if (!answer.ok) return answer.fact;
      const parsed = jiraStatusSchema.safeParse(answer.body);
      if (!parsed.success || parsed.data.id !== issueId) return invalid(siteId, answer.observedAt);
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt: answer.observedAt,
        siteId,
        issueId,
        key: parsed.data.key,
        statusCategory: parsed.data.fields.status.statusCategory.key,
      };
    },
    commentText(comment) {
      return jiraCommentText(comment);
    },
    async publishComment(ticket, comment) {
      const scope = site(ticket.siteId);
      if (!scope) return siteNotWritten();
      const response = await transportOf(scope).request({
        method: 'POST',
        path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}/comment`,
        body: { body: jiraCommentBody(comment) },
      });
      if (!response.ok) return notApplied(response, 'The comment may have been created; it is reconciled before any new POST.');
      const created = jiraCommentCreatedSchema.safeParse(response.body);
      if (!created.success)
        return {
          kind: 'unknown',
          observedAt: response.observedAt,
          code: 'JIRA_COMMENT_RESPONSE_INVALID',
          nextStep: 'Jira accepted the POST with an unreadable answer; it is reconciled before any new POST.',
        };
      return {
        kind: 'published',
        observedAt: response.observedAt,
        commentId: created.data.id,
        createdAt: created.data.created,
        authorAccountId: created.data.author?.accountId ?? null,
        url: `${scope.url}/browse/${ticket.key}?focusedCommentId=${created.data.id}`,
      };
    },
    // The comment of a Triage publication, or its one edit of the Card. Nothing but labels and components is ever named.
    async writeTriage(ticket, write): Promise<TriageWriteResult> {
      if (write.kind === 'comment') {
        const posted = await tracker.publishComment(ticket, { lines: write.lines, ...(write.markdown ? { markdown: write.markdown } : {}) });
        return posted.kind === 'published' ? { kind: 'accepted', observedAt: posted.observedAt } : posted;
      }
      return editCard(ticket, write);
    },
    // The Card's edit, marked by the Work whose cycle ended.
    removeAdmissionLabel(ticket, label, workId) {
      return editCard(ticket, { kind: 'edit', mark: `software-factory:label-exit:${workId}`, addLabels: [], removeLabels: [label], addComponents: [] });
    },
    async listComments(ticket) {
      const comments = new Map<string, JiraVisibleComment>();
      let startAt = 0;
      let observedAt = '';
      for (let pages = 0; ; pages += 1) {
        if (pages >= maxJiraCommentPages)
          return unavailable(
            ticket.siteId,
            'JIRA_COMMENTS_TOO_MANY',
            `More than ${maxJiraCommentPages} comment pages; nothing is concluded.`,
            observedAt || undefined,
          );
        const answer = await read(ticket.siteId, {
          method: 'GET',
          path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}/comment`,
          query: { startAt: String(startAt), maxResults: '100', orderBy: 'created' },
        });
        if (!answer.ok) return answer.fact;
        observedAt ||= answer.observedAt;
        const page = commentPageOf(answer.body, startAt);
        if (!page) return invalid(ticket.siteId, answer.observedAt);
        for (const item of page.comments) comments.set(item.id, visibleComment(item));
        startAt += page.comments.length;
        if (startAt >= page.total) break;
        if (!page.comments.length)
          return unavailable(
            ticket.siteId,
            'JIRA_COMMENTS_INCOMPLETE',
            'A comment page ended before the announced total; nothing is concluded, the next poll reads again.',
            answer.observedAt,
          );
      }
      return {
        kind: 'observed',
        source: 'jira-rest',
        observedAt,
        siteId: ticket.siteId,
        issueId: ticket.issueId,
        completeness: 'complete',
        comments: [...comments.values()],
        limitations: [visibleOnly],
      };
    },
    async readAccount(siteId) {
      const answer = await read(siteId, { method: 'GET', path: '/rest/api/3/myself' });
      if (!answer.ok) return answer.fact;
      const parsed = z.object({ accountId: z.string().min(1).max(128) }).safeParse(answer.body);
      if (!parsed.success) return invalid(siteId, answer.observedAt);
      return { kind: 'observed', source: 'jira-rest', observedAt: answer.observedAt, siteId, accountId: parsed.data.accountId };
    },
    async readDependencyGraph(ticket) {
      return notAvailable(ticket.siteId);
    },
    async readDependencies(ticket) {
      return readJiraDependencies(tracker, ticket, linkTypesOf(ticket.siteId));
    },
    // Jira ticket 06: the inputs of a Work are the visible comments of its origin Card after the processed cursor (all pages, or nothing).
    async readInputs(ticket, cursor) {
      return jiraInputsOf(ticket, await tracker.listComments(ticket), cursor);
    },
    async findQuestion(ticket) {
      return notAvailable(ticket.siteId);
    },
    async findReply(ticket) {
      return notAvailable(ticket.siteId);
    },
    async postComment() {
      return notSent();
    },
    async upsertRemoteLink(ticket, link) {
      const at = new Date().toISOString();
      if (
        !/^software-factory:work:[0-9a-f-]{1,64}$/.test(link.globalId) ||
        !/^https:\/\/[^\s]{1,2000}$/.test(link.url) ||
        !link.title.trim() ||
        link.title.length > 255
      ) {
        return {
          kind: 'failed',
          observedAt: at,
          code: 'JIRA_REMOTE_LINK_INVALID',
          nextStep: 'The link was refused locally (globalId, https URL or title); nothing was sent.',
        };
      }
      const scope = site(ticket.siteId);
      if (!scope)
        return {
          kind: 'failed',
          observedAt: at,
          code: 'JIRA_SITE_NOT_CONFIGURED',
          nextStep: 'Only explicitly configured Jira sites are written; nothing was sent.',
        };
      const response = await transportOf(scope).request({
        method: 'POST',
        path: `/rest/api/3/issue/${encodeURIComponent(ticket.issueId)}/remotelink`,
        body: { globalId: link.globalId, object: { url: link.url, title: link.title } },
      });
      if (!response.ok) {
        return commentNotCreated.has(response.code)
          ? {
              kind: 'failed',
              observedAt: response.observedAt,
              code: response.code,
              ...(response.waitSeconds !== undefined ? { waitSeconds: response.waitSeconds } : {}),
              nextStep: response.nextStep,
            }
          : {
              kind: 'unknown',
              observedAt: response.observedAt,
              code: response.code,
              nextStep: 'The link may have been applied; the same upsert by globalId is sent again later.',
            };
      }
      const applied = z.object({ id: z.union([z.number().int().nonnegative(), z.string().regex(/^\d{1,20}$/)]) }).safeParse(response.body);
      if (!applied.success)
        return {
          kind: 'unknown',
          observedAt: response.observedAt,
          code: 'JIRA_REMOTE_LINK_RESPONSE_INVALID',
          nextStep: 'Jira answered with an unreadable body; the same upsert is sent again later.',
        };
      return { kind: 'applied', observedAt: response.observedAt, linkId: String(applied.data.id) };
    },
  };
  return tracker;
}

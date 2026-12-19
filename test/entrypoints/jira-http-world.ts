// Jira ticket 10: one Jira Cloud site as raw HTTP, behind the production host transport (`composeProductionAccess({ jira: { send } })`).
// It models only what the Factory's Jira adapter uses (enhanced JQL search, issue re-reads, link type catalogue, comments, account, remote
// links; the one issue edit of a Triage publication and the changelog it leaves). Every exchange is recorded, unexpected ones included (answered 404), so a test can assert the absence of any other write
// (status, assignee, resolution). Synthetic IDs only: it is not a Jira tenant and proves nothing about real permissions or audiences.
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { JiraHttpExchange, JiraHttpResult } from '../../src/issue-tracker/index.js';

export const jiraOrigin = 'https://equipe.atlassian.net';
/** `blockedBy`: the IDs of the world's Cards linked to it as "is blocked by" (standard `Blocks`); `done`: its status is in the Done category. */
export type HttpCard = {
  id: string;
  key: string;
  projectId: string;
  labels: string[];
  components: string[];
  summary: string;
  /** The Card's description as plain text (one ADF paragraph per line); a Card the Factory creates keeps its ADF document. */
  description?: string;
  descriptionDocument?: unknown;
  /** The Card type the Factory created it with (`issueTypeId`); null for a Card a scenario planted. */
  issueTypeId?: string | null;
  /** The closing resolution's name (`Done`, `Won't Do`, ...): the reason of a closed Card. */
  resolution?: string | null;
  /** When Jira created the Card, ISO: the order of the memory listing. */
  created?: string;
  blockedBy?: string[];
  done?: boolean;
};
/** One refused or lost answer to POST /rest/api/3/issue: `created` says whether the Card exists anyway. */
export type HttpIssueFault = { status: number; created?: boolean };
export type HttpComment = { id: string; accountId: string; text: string; created: string; updated: string };
type ChangelogItem = { field: string; fieldId: string; from: string | null; fromString: string | null; to: string | null; toString: string | null };
/** One changelog entry as Jira lists it; `author` and `historyMetadata` are absent when the edit carried none. */
export type HttpChange = { id: string; author?: { accountId: string }; created: string; items: ChangelogItem[]; historyMetadata?: unknown };
type IssueUpdate = { labels?: { add?: string; remove?: string }[]; components?: { add?: { id: string } }[] };

const adf = (text: string) => ({
  type: 'doc',
  version: 1,
  content: text.split('\n').map(line => (line ? { type: 'paragraph', content: [{ type: 'text', text: line }] } : { type: 'paragraph' })),
});
const textOf = (body: unknown) =>
  ((body as { content?: { content?: { text?: string }[] }[] }).content ?? [])
    .map(block => (block.content ?? []).map(node => node.text ?? '').join(''))
    .join('\n');

/** The project's Card types the create metadata lists (the IDs the operator sets in `retro.issueTypeId`). */
const defaultCardTypes = [
  { id: '10101', name: 'Task' },
  { id: '10102', name: 'Bug' },
];
/** `cardTypes`: the project's Card types for the create metadata; `deniedPermissions`: permission keys `mypermissions` answers without. */
export function jiraHttpWorld(cards: HttpCard[], options: { cardTypes?: { id: string; name: string }[]; deniedPermissions?: string[] } = {}) {
  const exchanges: JiraHttpExchange[] = [];
  const unexpected: string[] = [];
  const comments: Record<string, HttpComment[]> = {};
  const links: Record<string, Record<string, { id: number; url: string; title: string }>> = {};
  const changelog: Record<string, HttpChange[]> = {};
  /** HTTP statuses of the next issue edits (`PUT`), one each; a refused edit changes nothing. Absent = applied, `204`. */
  const editFaults: number[] = [];
  /** HTTP status of every comment POST while set: a known refusal, nothing is created. Absent = created, `201`. */
  const commentFault: { status?: number } = {};
  /** HTTP statuses of the next issue creations (`POST /rest/api/3/issue`), one each; `created` says whether the Card exists anyway. */
  const issueFaults: HttpIssueFault[] = [];
  let commentSequence = 10040;
  let linkSequence = 20000;
  let changeSequence = 60000;
  let issueSequence = 0;
  /** One edit of a Card's labels and components by relative operations, with the changelog entry Jira would keep for it. */
  const edit = (card: HttpCard, update: IssueUpdate, origin: { accountId?: string; historyMetadata?: unknown } = { accountId: 'acc-person' }) => {
    const before = [...card.labels];
    for (const operation of update.labels ?? []) {
      if (operation.add && !card.labels.includes(operation.add)) card.labels.push(operation.add);
      if (operation.remove) card.labels = card.labels.filter(label => label !== operation.remove);
    }
    const items: ChangelogItem[] = [];
    if (before.join(' ') !== card.labels.join(' '))
      items.push({ field: 'labels', fieldId: 'labels', from: null, fromString: before.join(' '), to: null, toString: card.labels.join(' ') });
    for (const operation of update.components ?? []) {
      const id = operation.add?.id;
      if (!id || card.components.includes(id)) continue;
      card.components.push(id);
      items.push({ field: 'Component', fieldId: 'components', from: null, fromString: null, to: id, toString: `c${id}` });
    }
    if (!items.length) return;
    (changelog[card.id] ??= []).push({
      id: String((changeSequence += 1)),
      ...(origin.accountId ? { author: { accountId: origin.accountId } } : {}),
      created: new Date().toISOString(),
      items,
      ...(origin.historyMetadata === undefined ? {} : { historyMetadata: origin.historyMetadata }),
    });
  };
  const json = (body: unknown, status = 200): JiraHttpResult => ({
    kind: 'response',
    status,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const find = (id: string) => cards.find(item => item.id === id);
  const statusOf = (card: HttpCard) => ({ statusCategory: { key: card.done ? 'done' : 'new' } });
  const blocksType = { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
  const linksOf = (card: HttpCard) =>
    (card.blockedBy ?? []).map((id, index) => ({ id: String(30000 + index), type: blocksType, inwardIssue: { id, key: find(id)!.key } }));
  /** The fields an enhanced JQL search returns, only the ones the request names. */
  const searchFields = (card: HttpCard, requested: readonly string[]) => {
    const fields: Record<string, unknown> = {};
    for (const name of requested) {
      if (name === 'project') fields['project'] = { id: card.projectId };
      if (name === 'issuelinks') fields['issuelinks'] = linksOf(card);
      if (name === 'description') fields['description'] = card.descriptionDocument ?? (card.description ? adf(card.description) : null);
      if (name === 'summary') fields['summary'] = card.summary;
      if (name === 'status') fields['status'] = statusOf(card);
      if (name === 'resolution') fields['resolution'] = card.resolution ? { name: card.resolution } : null;
      if (name === 'created') fields['created'] = card.created ?? '2026-12-13T12:00:00.000Z';
    }
    return fields;
  };
  /** One Card the Factory creates from the fields of POST /rest/api/3/issue, with the next identity of its project. */
  const createCard = (fields: {
    project?: { id?: string };
    issuetype?: { id?: string };
    summary?: string;
    description?: unknown;
    labels?: string[];
    components?: { id?: string }[];
  }): HttpCard => {
    const projectId = String(fields.project?.id ?? '');
    const prefix = cards.find(item => item.projectId === projectId)?.key.split('-')[0] ?? 'PAG';
    const sequence = Math.max(0, ...cards.map(item => Number(item.key.split('-')[1] ?? 0))) + 1;
    issueSequence += 1;
    const id = String(81050 + issueSequence);
    const created: HttpCard = {
      id,
      key: `${prefix}-${sequence}`,
      projectId,
      labels: [...(fields.labels ?? [])],
      components: (fields.components ?? []).flatMap(component => (component.id ? [component.id] : [])),
      summary: String(fields.summary ?? ''),
      descriptionDocument: fields.description,
      issueTypeId: typeof fields.issuetype?.id === 'string' ? fields.issuetype.id : null,
      created: new Date().toISOString(),
    };
    cards.push(created);
    return created;
  };
  const send = async (exchange: JiraHttpExchange): Promise<JiraHttpResult> => {
    exchanges.push(exchange);
    const url = new URL(exchange.url);
    const path = url.pathname;
    const body = exchange.body ? (JSON.parse(exchange.body) as Record<string, unknown>) : {};
    if (url.origin !== jiraOrigin) {
      unexpected.push(`${exchange.method} ${exchange.url}`);
      return json({}, 404);
    }
    if (exchange.method === 'POST' && path === '/rest/api/3/search/jql') {
      const jql = String(body.jql);
      const listed = cards.filter(item => jql.includes(`project = ${item.projectId} `) && item.labels.some(label => jql.includes(`labels = "${label}"`)));
      const requested = Array.isArray(body.fields) ? body.fields.map(String) : ['project', 'issuelinks'];
      return json({ issues: listed.map(item => ({ id: item.id, key: item.key, fields: searchFields(item, requested) })), isLast: true });
    }
    if (exchange.method === 'POST' && path === '/rest/api/3/issue') {
      const fault = issueFaults.shift();
      if (fault && !fault.created) return json({ errorMessages: ['synthetic refusal'] }, fault.status);
      const fields = (body.fields ?? {}) as Parameters<typeof createCard>[0];
      const complete = fields.project?.id && fields.issuetype?.id && fields.summary && fields.description;
      if (!complete) {
        unexpected.push(`${exchange.method} ${exchange.url} ${exchange.body}`);
        return json({ errorMessages: ['synthetic: missing required field'] }, 400);
      }
      const created = createCard(fields);
      if (fault) return json({ errorMessages: ['synthetic refusal'] }, fault.status);
      return json({ id: created.id, key: created.key, self: `${jiraOrigin}/rest/api/3/issue/${created.id}` }, 201);
    }
    if (exchange.method === 'GET' && path === '/rest/api/3/issueLinkType') return json({ issueLinkTypes: [blocksType] });
    if (exchange.method === 'GET' && path === '/rest/api/3/myself') return json({ accountId: 'acc-factory' });
    if (exchange.method === 'GET' && path === '/rest/api/3/mypermissions' && url.searchParams.get('projectId') === '10010') {
      const denied = new Set(options.deniedPermissions ?? []);
      return json({
        permissions: Object.fromEntries((url.searchParams.get('permissions') ?? '').split(',').map(key => [key, { key, havePermission: !denied.has(key) }])),
      });
    }
    const issueTypesPath = /^\/rest\/api\/3\/issue\/createmeta\/([^/]+)\/issuetypes$/.exec(path);
    if (exchange.method === 'GET' && issueTypesPath) {
      const all = options.cardTypes ?? defaultCardTypes;
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
      return json({ issueTypes: all.slice(startAt, startAt + maxResults), startAt, maxResults, total: all.length });
    }
    const issue = /^\/rest\/api\/3\/issue\/(\d+)(\/comment|\/remotelink|\/changelog)?$/.exec(path);
    const card = issue ? find(issue[1]!) : undefined;
    if (issue && card && !issue[2] && exchange.method === 'PUT') {
      const fault = editFaults.shift();
      if (fault) return json({ errorMessages: ['synthetic refusal'] }, fault);
      // Only what a Triage publication may name: any other key (fields, transition, a set replaced) is a write the Factory never makes.
      const update = (body.update ?? {}) as IssueUpdate & Record<string, unknown>;
      const allowed =
        Object.keys(body).every(key => key === 'update' || key === 'historyMetadata') &&
        Object.keys(update).every(key => key === 'labels' || key === 'components');
      if (!allowed) {
        unexpected.push(`${exchange.method} ${exchange.url} ${exchange.body}`);
        return json({ errorMessages: ['synthetic: not modelled'] }, 400);
      }
      edit(card, update, { accountId: 'acc-factory', historyMetadata: body.historyMetadata });
      return { kind: 'response', status: 204, headers: {}, body: '' };
    }
    if (issue && card && issue[2] === '/changelog' && exchange.method === 'GET') {
      const all = changelog[card.id] ?? [];
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      return json({ startAt, maxResults: 100, total: all.length, values: all.slice(startAt, startAt + 100) });
    }
    if (issue && card && !issue[2] && exchange.method === 'GET') {
      const fields = url.searchParams.get('fields');
      if (fields === 'summary,description')
        return json({
          id: card.id,
          key: card.key,
          fields: { summary: card.summary, description: card.descriptionDocument ?? (card.description ? adf(card.description) : null) },
        });
      if (fields === 'status') return json({ id: card.id, key: card.key, fields: { status: statusOf(card) } });
      return json({
        id: card.id,
        key: card.key,
        fields: {
          labels: card.labels,
          components: card.components.map(id => ({ id, name: `c${id}` })),
          issuelinks: linksOf(card),
          summary: card.summary,
          project: { id: card.projectId },
          status: statusOf(card),
        },
      });
    }
    if (issue && card && issue[2] === '/comment' && exchange.method === 'GET') {
      const all = comments[card.id] ?? [];
      return json({
        startAt: Number(url.searchParams.get('startAt') ?? 0),
        total: all.length,
        comments: all.map(item => ({ id: item.id, author: { accountId: item.accountId }, body: adf(item.text), created: item.created, updated: item.updated })),
      });
    }
    if (issue && card && issue[2] === '/comment' && exchange.method === 'POST') {
      if (commentFault.status) return json({ errorMessages: ['synthetic refusal'] }, commentFault.status);
      const id = String((commentSequence += 1)),
        created = new Date().toISOString();
      (comments[card.id] ??= []).push({ id, accountId: 'acc-factory', text: textOf(body.body), created, updated: created });
      return json({ id, created, author: { accountId: 'acc-factory' } }, 201);
    }
    if (issue && card && issue[2] === '/remotelink' && exchange.method === 'POST') {
      const object = body.object as { url: string; title: string };
      const existing = (links[card.id] ??= {})[String(body.globalId)];
      const id = existing?.id ?? (linkSequence += 1);
      links[card.id]![String(body.globalId)] = { id, url: object.url, title: object.title };
      return json({ id }, existing ? 200 : 201);
    }
    unexpected.push(`${exchange.method} ${exchange.url}`);
    return json({ errorMessages: ['synthetic: not modelled'] }, 404);
  };
  /** A comment written on the Card by a person (the Factory's shared account by default), a second after now. */
  const write = (issueId: string, text: string, accountId = 'acc-factory') => {
    const id = String((commentSequence += 1)),
      created = new Date(Date.now() + 1000).toISOString();
    (comments[issueId] ??= []).push({ id, accountId, text, created, updated: created });
    return id;
  };
  const posted = (issueId: string) => (comments[issueId] ?? []).filter(item => item.text.startsWith('[Software Factory · ')).map(item => item.text);
  const requests = () => exchanges.map(exchange => `${exchange.method} ${new URL(exchange.url).pathname}`);
  return { send, exchanges, unexpected, cards, comments, links, changelog, editFaults, commentFault, issueFaults, edit, write, posted, requests };
}

/**
 * The world as a local HTTP server on port 0, with its state. The production transport keeps the origin,
 * the credential and the failure handling; its raw exchange (`send`) travels a real socket to this server instead of TLS to the
 * configured site, and the server answers as the site would (the request is handed to the world under the site's origin).
 */
export async function jiraHttpServer(world: Pick<ReturnType<typeof jiraHttpWorld>, 'send'>) {
  const server = createServer((incoming, outgoing) => {
    const chunks: Buffer[] = [];
    incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
    incoming.on('end', () => {
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(incoming.headers)) if (typeof value === 'string') headers[name] = value;
      const body = Buffer.concat(chunks).toString('utf8');
      void world
        .send({ method: incoming.method as JiraHttpExchange['method'], url: `${jiraOrigin}${incoming.url}`, headers, ...(body ? { body } : {}) })
        .then(result => {
          if (result.kind === 'failed') return void outgoing.destroy();
          outgoing.writeHead(result.status, result.headers);
          outgoing.end(result.body);
        });
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  /** The raw exchange of the transport, sent to the local server: same method, path, query, headers and body. */
  const send = (exchange: JiraHttpExchange): Promise<JiraHttpResult> =>
    new Promise(resolve => {
      const url = new URL(exchange.url);
      const outgoing = httpRequest(
        { host: '127.0.0.1', port, method: exchange.method, path: `${url.pathname}${url.search}`, headers: exchange.headers, agent: false },
        response => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('error', () => resolve({ kind: 'failed', reason: 'network' }));
          response.on('end', () => {
            const headers: Record<string, string> = {};
            for (const [name, value] of Object.entries(response.headers)) if (typeof value === 'string') headers[name.toLowerCase()] = value;
            resolve({ kind: 'response', status: response.statusCode ?? 0, headers, body: Buffer.concat(chunks).toString('utf8') });
          });
        },
      );
      outgoing.on('error', () => resolve({ kind: 'failed', reason: 'network' }));
      outgoing.end(exchange.body);
    });
  return { port, send, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

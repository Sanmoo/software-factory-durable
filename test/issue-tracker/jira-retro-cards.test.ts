import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import { createJiraTracker, type JiraRequest, type JiraResponse, type JiraRetroCardWrite } from '../../src/issue-tracker/index.js';

// The Retro operations of the Jira adapter: one Card per repository Candidate (project, type, component, labels, description with the
// marker on the first line), the marker search before any creation and the listing of the Retro Cards of the memory. The transport is a
// recording double: the adapter names closed REST v3 paths and validates what comes back.
const scope = { tracker: 'jira' as const, siteId: 'site-A', url: 'https://equipe.atlassian.net', projectId: '10010', label: 'factory:retro' };
const candidateId = '0b9c6a52-3d3e-4c8f-9a51-000000000101';
const marker = retroCandidateMarker(candidateId);
const at = '2026-12-13T10:00:00.000Z';
const adf = (...lines: string[]) => ({
  type: 'doc',
  version: 1,
  content: lines.map(text => (text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' })),
});
const write = (patch: Partial<JiraRetroCardWrite> = {}): JiraRetroCardWrite => ({
  candidateId,
  title: 'Um check para o total do carrinho',
  body: `${marker}\n\n**Candidato de Retro, gerado por IA**\n\nO Work corrigiu o mesmo erro duas vezes.`,
  markdown: true,
  labels: ['factory:retro', 'needs-triage'],
  issueTypeId: '10101',
  componentId: '10022',
  ...patch,
});

function recording(respond: (request: JiraRequest) => JiraResponse) {
  const calls: JiraRequest[] = [];
  return {
    calls,
    transport: {
      request: async (request: JiraRequest) => {
        calls.push(request);
        return respond(request);
      },
    },
  };
}
const ok = (body: unknown, status = 200): JiraResponse => ({ ok: true, status, body, observedAt: at });
const failure = (code: string, status?: number, waitSeconds?: number): JiraResponse => ({
  ok: false,
  code,
  ...(status === undefined ? {} : { status }),
  ...(waitSeconds === undefined ? {} : { waitSeconds }),
  observedAt: at,
  nextStep: 'fixed step',
});

test('the Card is created in the project with the configured type, the route component, the two labels and the description with the marker literal', async () => {
  const { calls, transport } = recording(request => (request.path === '/rest/api/3/issue' ? ok({ id: '81050', key: 'PAG-50' }, 201) : ok({})));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const created = await tracker.createRetroCard(scope, write());
  assert.equal(created.kind, 'created', JSON.stringify(created));
  if (created.kind !== 'created') return;
  assert.deepEqual(created.card, { tracker: 'jira', siteId: 'site-A', issueId: '81050', key: 'PAG-50', url: 'https://equipe.atlassian.net/browse/PAG-50' });
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call!.method, 'POST');
  assert.equal(call!.path, '/rest/api/3/issue');
  const fields = (call!.body as { fields: Record<string, unknown> }).fields;
  assert.deepEqual(fields.project, { id: '10010' }, 'the Card is born in the project of the source');
  assert.deepEqual(fields.issuetype, { id: '10101' }, 'the type is the configured `issueTypeId`');
  assert.deepEqual(fields.components, [{ id: '10022' }], 'the component is the route of the repository');
  assert.deepEqual(fields.labels, ['factory:retro', 'needs-triage'], 'the Retro label and the Triage request label');
  assert.equal(fields.summary, 'Um check para o total do carrinho');
  const description = fields.description as { type: string; content: { type: string; content?: { text?: string; marks?: { type: string }[] }[] }[] };
  assert.equal(description.type, 'doc');
  assert.deepEqual(description.content[0], { type: 'paragraph', content: [{ type: 'text', text: marker }] }, 'the marker is the literal first line');
  assert.ok(JSON.stringify(description).includes('strong'), 'the rest is converted from Markdown: the fixed header is bold');
  assert.ok(!JSON.stringify(description).includes('**'), 'the Markdown syntax itself does not stay in the description');
});

test('without the flag the description is one plain paragraph per line; the plain body keeps the marker first', async () => {
  const { calls, transport } = recording(() => ok({ id: '81050', key: 'PAG-50' }, 201));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const lines = `${marker}\nCandidato de Retro, gerado por IA\nO Work corrigiu o mesmo erro.`;
  const { markdown: _markdown, ...plain } = write();
  const created = await tracker.createRetroCard(scope, { ...plain, body: lines });
  assert.equal(created.kind, 'created');
  const description = (calls[0]!.body as { fields: { description: { content: { content?: { text?: string }[] }[] } } }).fields.description.content;
  assert.deepEqual(
    description.map(paragraph => paragraph.content?.[0]?.text ?? ''),
    [marker, 'Candidato de Retro, gerado por IA', 'O Work corrigiu o mesmo erro.'],
    'one paragraph per line, in plain text',
  );
});

test('a 400 refusal of Jira is definitive and names the refusal; a 5xx, a timeout or an unreadable answer is unknown; a 429 carries the wait', async () => {
  const run = async (response: JiraResponse) => {
    const { transport } = recording(() => response);
    return createJiraTracker({ scopes: [scope], transport: () => transport }).createRetroCard(scope, write());
  };
  const refused = await run(failure('JIRA_REQUEST_REJECTED', 400));
  assert.deepEqual([refused.kind, refused.kind === 'failed' && refused.code], ['failed', 'JIRA_REQUEST_REJECTED']);
  if (refused.kind === 'failed') {
    assert.match(refused.nextStep, /nothing was created/);
    assert.match(refused.nextStep, /required fields/);
    assert.equal(refused.waitSeconds, undefined);
  }
  for (const [code, status] of [
    ['JIRA_UNAVAILABLE', 502],
    ['JIRA_TIMEOUT', undefined],
    ['JIRA_TRANSPORT_UNAVAILABLE', undefined],
  ] as const) {
    const unknown = await run(failure(code, status));
    assert.equal(unknown.kind, 'unknown', `${code} may have created the Card`);
    assert.equal(unknown.kind === 'unknown' && unknown.code, code);
  }
  const limited = await run(failure('JIRA_RATE_LIMITED', 429, 60));
  assert.deepEqual(
    [limited.kind, limited.kind === 'failed' && limited.code, limited.kind === 'failed' && limited.waitSeconds],
    ['failed', 'JIRA_RATE_LIMITED', 60],
  );
  const unreadable = await run(ok({ self: 'https://equipe.atlassian.net/rest/api/3/issue/1' }, 201));
  assert.equal(unreadable.kind, 'unknown');
  assert.equal(unreadable.kind === 'unknown' && unreadable.code, 'JIRA_CREATE_RESPONSE_INVALID');
});

test('a write without the marker on the first line, without a Card type or with invalid labels is refused locally, and an unconfigured project receives nothing', async () => {
  const { calls, transport } = recording(() => ok({ id: '81050', key: 'PAG-50' }, 201));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  for (const [name, patch] of [
    ['no marker first', { body: 'Candidato\n' }],
    ['another marker', { candidateId: '0b9c6a52-3d3e-4c8f-9a51-000000000999' }],
    ['no type', { issueTypeId: '' }],
    ['no component', { componentId: 'x' }],
    ['a label with space', { labels: ['factory retro'] }],
  ] as const) {
    const result = await tracker.createRetroCard(scope, write(patch));
    assert.deepEqual([result.kind, result.kind === 'failed' && result.code], ['failed', 'INVALID_RETRO_CARD'], name);
  }
  const foreign = await tracker.createRetroCard({ ...scope, projectId: '10099' }, write());
  assert.deepEqual([foreign.kind, foreign.kind === 'failed' && foreign.code], ['failed', 'JIRA_SITE_NOT_CONFIGURED']);
  assert.equal(calls.length, 0, 'nothing was sent');
});

test('the marker search lists the Cards of the Retro label in the project and finds the one whose description starts with the marker', async () => {
  const listed = [
    { id: '81042', key: 'PAG-42', fields: { project: { id: '10010' }, description: adf('outro texto') } },
    { id: '81043', key: 'PAG-43', fields: { project: { id: '10010' }, description: adf(marker, '', 'Candidato de Retro, gerado por IA') } },
    { id: '81044', key: 'PAG-44', fields: { project: { id: '10010' }, description: null } },
  ];
  const { calls, transport } = recording(() => ok({ issues: listed, isLast: true }));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const found = await tracker.findRetroCard(scope, candidateId);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/rest/api/3/search/jql',
      body: { jql: 'project = 10010 AND labels = "factory:retro"', fields: ['project', 'description'], maxResults: 100 },
    },
  ]);
  assert.equal(found.kind, 'observed', JSON.stringify(found));
  if (found.kind !== 'observed') return;
  assert.deepEqual(
    found.cards.map(card => [card.issueId, card.key, card.url]),
    [['81043', 'PAG-43', 'https://equipe.atlassian.net/browse/PAG-43']],
    'only the Card whose description starts with the marker is the Candidate',
  );
  const none = await createJiraTracker({
    scopes: [scope],
    transport: () => recording(() => ok({ issues: listed.slice(0, 1), isLast: true })).transport,
  }).findRetroCard(scope, candidateId);
  assert.deepEqual(none.kind === 'observed' && none.cards, []);
  await assert.rejects(() => tracker.findRetroCard(scope, 'not-a-uuid'), /INVALID_CANDIDATE_ID/);
});

test('the marker search is unavailable when the description is not ADF, the page fails or the scope is not configured', async () => {
  const malformed = recording(() =>
    ok({ issues: [{ id: '81043', key: 'PAG-43', fields: { project: { id: '10010' }, description: 'texto puro' } }], isLast: true }),
  );
  const invalid = await createJiraTracker({ scopes: [scope], transport: () => malformed.transport }).findRetroCard(scope, candidateId);
  assert.equal(invalid.kind === 'unavailable' && invalid.code, 'JIRA_OBSERVATION_INVALID');
  const failed = recording(() => failure('JIRA_UNAVAILABLE', 502));
  const unavailable = await createJiraTracker({ scopes: [scope], transport: () => failed.transport }).findRetroCard(scope, candidateId);
  assert.equal(unavailable.kind === 'unavailable' && unavailable.code, 'JIRA_UNAVAILABLE');
  const foreign = await createJiraTracker({ scopes: [scope], transport: () => recording(() => ok({})).transport }).findRetroCard(
    { ...scope, projectId: '10099' },
    candidateId,
  );
  assert.equal(foreign.kind === 'unavailable' && foreign.code, 'JIRA_SITE_NOT_CONFIGURED');
});

test('the Retro Cards of the memory come newest first with their state, the resolution of a closed Card and the creation order', async () => {
  const issues = [
    {
      id: '81050',
      key: 'PAG-50',
      fields: {
        project: { id: '10010' },
        summary: 'Proposta concluída',
        status: { statusCategory: { key: 'done' } },
        resolution: { name: 'Done' },
        created: '2026-12-13T12:00:00.000Z',
      },
    },
    {
      id: '81049',
      key: 'PAG-49',
      fields: {
        project: { id: '10010' },
        summary: 'Proposta aberta',
        status: { statusCategory: { key: 'new' } },
        resolution: null,
        created: '2026-12-13T11:00:00.000Z',
      },
    },
  ];
  const { calls, transport } = recording(() => ok({ issues, isLast: true }));
  const listed = await createJiraTracker({ scopes: [scope], transport: () => transport }).listRetroCards(scope);
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/rest/api/3/search/jql',
      body: {
        jql: 'project = 10010 AND labels = "factory:retro" ORDER BY created DESC',
        fields: ['project', 'summary', 'status', 'resolution', 'created'],
        maxResults: 100,
      },
    },
  ]);
  assert.equal(listed.kind, 'observed', JSON.stringify(listed));
  if (listed.kind !== 'observed') return;
  assert.deepEqual(
    listed.cards.map(card => [card.ticket.key, card.title, card.state, card.stateReason, card.order]),
    [
      ['PAG-50', 'Proposta concluída', 'closed', 'Done', Date.parse('2026-12-13T12:00:00.000Z')],
      ['PAG-49', 'Proposta aberta', 'open', null, Date.parse('2026-12-13T11:00:00.000Z')],
    ],
  );
  assert.deepEqual(listed.cards[0]!.ticket, {
    tracker: 'jira',
    siteId: 'site-A',
    issueId: '81050',
    key: 'PAG-50',
    url: 'https://equipe.atlassian.net/browse/PAG-50',
  });
  const malformed = recording(() => ok({ issues: [{ id: '81049', key: 'PAG-49', fields: { project: { id: '10010' } } }], isLast: true }));
  const invalid = await createJiraTracker({ scopes: [scope], transport: () => malformed.transport }).listRetroCards(scope);
  assert.equal(invalid.kind === 'unavailable' && invalid.code, 'JIRA_OBSERVATION_INVALID');
});

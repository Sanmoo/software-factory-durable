import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import { createJiraTracker, type JiraRequest, type JiraResponse, type JiraRetroCardWrite } from '../../src/issue-tracker/index.js';

// The wire contract of the Jira Retro operations, over a recording transport: the exact fields of the creation (and the description's
// literal first line and Markdown conversion), the local refusals before anything is sent, the JQL bodies of the marker search and of
// the memory listing, and the answers that leave an observation unavailable. What the created Card, the marker search and the memory
// listing mean at the HTTP boundary is asserted once over the Jira HTTP world in test/entrypoints/jira-retro-cards.test.ts.
const scope = { tracker: 'jira' as const, siteId: 'site-A', url: 'https://equipe.atlassian.net', projectId: '10010', label: 'factory:retro' };
const candidateId = '0b9c6a52-3d3e-4c8f-9a51-000000000101';
const marker = retroCandidateMarker(candidateId);
const at = '2026-12-13T10:00:00.000Z';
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
type Description = { type: string; content: { type: string; content?: { text?: string; marks?: { type: string }[] }[] }[] };
const sentDescription = (calls: readonly JiraRequest[]): Description => (calls[0]!.body as { fields: { description: Description } }).fields.description;

test('the creation names only project, type, summary, description, labels and component, and the description converts Markdown after the literal marker', async () => {
  const { calls, transport } = recording(() => ok({ id: '81050', key: 'PAG-50' }, 201));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const created = await tracker.createRetroCard(scope, write());
  assert.equal(created.kind, 'created', JSON.stringify(created));
  assert.deepEqual(
    calls.map(call => [call.method, call.path, call.query]),
    [['POST', '/rest/api/3/issue', undefined]],
    'one creation request, nothing else',
  );
  const fields = (calls[0]!.body as { fields: Record<string, unknown> }).fields;
  assert.deepEqual(
    Object.keys(fields).sort(),
    ['components', 'description', 'issuetype', 'labels', 'project', 'summary'],
    'no other field is ever filled: no custom field, status, assignee or resolution',
  );
  const description = sentDescription(calls);
  assert.equal(description.type, 'doc');
  assert.deepEqual(description.content[0], { type: 'paragraph', content: [{ type: 'text', text: marker }] }, 'the marker is the literal first line');
  assert.ok(JSON.stringify(description).includes('strong'), 'the rest is converted from Markdown: the fixed header is bold');
  assert.ok(!JSON.stringify(description).includes('**'), 'the Markdown syntax itself does not stay in the description');
});

test('without the flag the description is one plain paragraph per line, with the marker first', async () => {
  const { calls, transport } = recording(() => ok({ id: '81050', key: 'PAG-50' }, 201));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const lines = `${marker}\nCandidato de Retro, gerado por IA\nO Work corrigiu o mesmo erro.`;
  const { markdown: _markdown, ...plain } = write();
  const created = await tracker.createRetroCard(scope, { ...plain, body: lines });
  assert.equal(created.kind, 'created');
  assert.deepEqual(
    sentDescription(calls).content.map(paragraph => paragraph.content?.[0]?.text ?? ''),
    [marker, 'Candidato de Retro, gerado por IA', 'O Work corrigiu o mesmo erro.'],
    'one paragraph per line, in plain text',
  );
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

test('a rate-limited creation carries the wait, and an unreadable 201 is unknown: the marker is searched before any new creation', async () => {
  const limited = await createJiraTracker({
    scopes: [scope],
    transport: () => recording(() => failure('JIRA_RATE_LIMITED', 429, 60)).transport,
  }).createRetroCard(scope, write());
  assert.deepEqual(
    [limited.kind, limited.kind === 'failed' && limited.code, limited.kind === 'failed' && limited.waitSeconds],
    ['failed', 'JIRA_RATE_LIMITED', 60],
  );
  const unreadable = await createJiraTracker({
    scopes: [scope],
    transport: () => recording(() => ok({ self: 'https://equipe.atlassian.net/rest/api/3/issue/1' }, 201)).transport,
  }).createRetroCard(scope, write());
  assert.equal(unreadable.kind, 'unknown');
  assert.equal(unreadable.kind === 'unknown' && unreadable.code, 'JIRA_CREATE_RESPONSE_INVALID');
});

test('the marker search reads the description of the Cards of the configured project and label, page by page, and never concludes from a bad answer', async () => {
  const listed = [{ id: '81043', key: 'PAG-43', fields: { project: { id: '10010' }, description: null } }];
  const { calls, transport } = recording(() => ok({ issues: listed, isLast: true }));
  const tracker = createJiraTracker({ scopes: [scope], transport: () => transport });
  const found = await tracker.findRetroCard(scope, candidateId);
  assert.equal(found.kind, 'observed', JSON.stringify(found));
  assert.deepEqual(calls, [
    {
      method: 'POST',
      path: '/rest/api/3/search/jql',
      body: { jql: 'project = 10010 AND labels = "factory:retro"', fields: ['project', 'description'], maxResults: 100 },
    },
  ]);
  const second = recording(request =>
    (request.body as { nextPageToken?: string }).nextPageToken
      ? ok({ issues: [], isLast: true })
      : ok({ issues: [{ id: '81043', key: 'PAG-43', fields: { project: { id: '10010' }, description: null } }], isLast: false, nextPageToken: 'T2' }),
  );
  const paged = await createJiraTracker({ scopes: [scope], transport: () => second.transport }).findRetroCard(scope, candidateId);
  assert.equal(paged.kind, 'observed');
  assert.deepEqual(
    second.calls.map(call => (call.body as { nextPageToken?: string }).nextPageToken),
    [undefined, 'T2'],
    'all the pages, never only the first',
  );
  await assert.rejects(() => tracker.findRetroCard(scope, 'not-a-uuid'), /INVALID_CANDIDATE_ID/);
  const cases: [string, (request: JiraRequest) => JiraResponse, string][] = [
    [
      'description not ADF',
      () => ok({ issues: [{ id: '81043', key: 'PAG-43', fields: { project: { id: '10010' }, description: 'texto puro' } }], isLast: true }),
      'JIRA_OBSERVATION_INVALID',
    ],
    ['page without end', () => ok({ issues: [], isLast: false }), 'JIRA_SEARCH_INCOMPLETE'],
    [
      'another project',
      () => ok({ issues: [{ id: '81043', key: 'OPS-1', fields: { project: { id: '10099' }, description: null } }], isLast: true }),
      'JIRA_OBSERVATION_INVALID',
    ],
    ['failed page', () => failure('JIRA_UNAVAILABLE', 502), 'JIRA_UNAVAILABLE'],
  ];
  for (const [name, respond, code] of cases) {
    const result = await createJiraTracker({ scopes: [scope], transport: () => recording(respond).transport }).findRetroCard(scope, candidateId);
    assert.equal(result.kind === 'unavailable' && result.code, code, name);
  }
  const foreign = await createJiraTracker({ scopes: [scope], transport: () => recording(() => ok({})).transport }).findRetroCard(
    { ...scope, projectId: '10099' },
    candidateId,
  );
  assert.equal(foreign.kind === 'unavailable' && foreign.code, 'JIRA_SITE_NOT_CONFIGURED');
});

test('the memory listing reads the newest Cards of the configured project and label first, and a page without the fields of the memory is unavailable', async () => {
  const issue = {
    id: '81049',
    key: 'PAG-49',
    fields: { project: { id: '10010' }, summary: 'Proposta', status: { statusCategory: { key: 'new' } }, created: '2026-12-13T11:00:00.000Z' },
  };
  const { calls, transport } = recording(() => ok({ issues: [issue], isLast: true }));
  const listed = await createJiraTracker({ scopes: [scope], transport: () => transport }).listRetroCards(scope);
  assert.equal(listed.kind, 'observed', JSON.stringify(listed));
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
  const malformed = recording(() => ok({ issues: [{ id: '81049', key: 'PAG-49', fields: { project: { id: '10010' } } }], isLast: true }));
  const invalid = await createJiraTracker({ scopes: [scope], transport: () => malformed.transport }).listRetroCards(scope);
  assert.equal(invalid.kind === 'unavailable' && invalid.code, 'JIRA_OBSERVATION_INVALID');
  const foreign = await createJiraTracker({ scopes: [scope], transport: () => recording(() => ok({})).transport }).listRetroCards({ ...scope, label: 'other' });
  assert.equal(foreign.kind === 'unavailable' && foreign.code, 'JIRA_SITE_NOT_CONFIGURED');
});

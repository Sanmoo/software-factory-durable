import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import { createJiraHttpTransport, createJiraTracker, type JiraRetroCardWrite, type JiraTrackerScope } from '../../src/issue-tracker/index.js';
import { jiraHttpWorld, jiraOrigin, type HttpCard } from './jira-http-world.js';

// The Retro Candidate Card on Jira, through the production HTTP transport over the local Jira world: the Card is born in the project of the
// source with the configured type, the route component and the two labels; the marker finds it before any new creation; a definitive
// refusal creates nothing; the memory lists the Retro Cards with state and closing reason. The token only travels in the Authorization
// header. Synthetic IDs only: not a Jira tenant.
const candidateId = '0b9c6a52-3d3e-4c8f-9a51-000000000101';
const marker = retroCandidateMarker(candidateId);
const token = 'synthetic-jira-token-SENTINEL';
const scope: JiraTrackerScope = { tracker: 'jira', siteId: 'site-A', url: jiraOrigin, projectId: '10010', label: 'factory:retro' };
const site = { siteId: 'site-A', url: jiraOrigin, email: 'fabrica@example.org', credential: async () => token };
const write = (patch: Partial<JiraRetroCardWrite> = {}): JiraRetroCardWrite => ({
  candidateId,
  title: 'Dizer no AGENTS.md onde estão as decisões de banco',
  body: `${marker}\n\n**Candidato de Retro, gerado por IA**\n\nO Builder parou para perguntar o banco.\n\n**Evidência**\n\n- [PAG-42](https://equipe.atlassian.net/browse/PAG-42) — Correção c-1`,
  markdown: true,
  labels: ['factory:retro', 'needs-triage'],
  issueTypeId: '10101',
  componentId: '10022',
  ...patch,
});
function siteOf(cards: HttpCard[]) {
  const world = jiraHttpWorld(cards);
  const transport = createJiraHttpTransport(site, { send: world.send });
  return { world, tracker: createJiraTracker({ scopes: [scope], transport: () => transport }) };
}
const ticketCard: HttpCard = { id: '81042', key: 'PAG-42', projectId: '10010', labels: [], components: ['10022'], summary: 'Factory smoke' };

test('the Retro Card is born in the project with the configured type, the route component and both labels, and the token stays in the Authorization header', async () => {
  const { world, tracker } = siteOf([structuredClone(ticketCard)]);
  const created = await tracker.createRetroCard(scope, write());
  assert.equal(created.kind, 'created', JSON.stringify(created));
  if (created.kind !== 'created') return;
  assert.equal(created.card.key, 'PAG-43');
  assert.equal(created.card.url, `${jiraOrigin}/browse/PAG-43`);
  const card = world.cards.find(item => item.key === 'PAG-43')!;
  assert.equal(card.projectId, '10010', 'the project of the source');
  assert.equal(card.issueTypeId, '10101', 'the type of `issueTypeId`');
  assert.deepEqual(card.components, ['10022'], 'the component of the route to the repository');
  assert.deepEqual(card.labels, ['factory:retro', 'needs-triage'], 'the Retro label and the Triage request label');
  assert.equal(card.summary, 'Dizer no AGENTS.md onde estão as decisões de banco', 'the summary is the title of the Candidate');
  const description = JSON.stringify(card.descriptionDocument);
  assert.ok(description.includes(marker), 'the marker is in the description');
  assert.ok(description.includes('Candidato de Retro, gerado por IA'));
  assert.ok(description.includes(`"href":"${jiraOrigin}/browse/PAG-42"`), 'the evidence links the Card of the cited Work');
  assert.deepEqual(world.unexpected, [], 'nothing but the creation was sent');
  const post = world.exchanges.find(exchange => exchange.method === 'POST' && new URL(exchange.url).pathname === '/rest/api/3/issue')!;
  assert.deepEqual(Object.keys(post).sort(), ['body', 'headers', 'method', 'url']);
  assert.match(post.headers['authorization'] ?? '', /^Basic /);
  for (const exchange of world.exchanges) {
    assert.ok(!exchange.url.includes(token), 'the token never enters the URL');
    assert.ok(!(exchange.body ?? '').includes(token), 'the token never enters the body');
    for (const [name, value] of Object.entries(exchange.headers))
      if (name !== 'authorization') assert.ok(!value.includes(token), `the token never enters ${name}`);
  }
  const found = await tracker.findRetroCard(scope, candidateId);
  assert.equal(found.kind, 'observed', JSON.stringify(found));
  assert.deepEqual(
    found.kind === 'observed' && found.cards.map(item => [item.issueId, item.key, item.url]),
    [[created.card.issueId, 'PAG-43', `${jiraOrigin}/browse/PAG-43`]],
    'the marker finds the Card before any new creation',
  );
  const other = await tracker.findRetroCard(scope, '0b9c6a52-3d3e-4c8f-9a51-000000000102');
  assert.deepEqual(other.kind === 'observed' && other.cards, [], 'another Candidate finds nothing');
});

test('a definitive refusal of the project creates nothing; a transient 5xx is unknown and the marker finds the Card it made', async () => {
  const { world, tracker } = siteOf([structuredClone(ticketCard)]);
  world.issueFaults.push({ status: 400 });
  const refused = await tracker.createRetroCard(scope, write());
  assert.deepEqual([refused.kind, refused.kind === 'failed' && refused.code], ['failed', 'JIRA_REQUEST_REJECTED']);
  assert.equal(world.cards.length, 1, 'no Card was created');
  assert.deepEqual(world.unexpected, [], 'the refusal was a modelled answer');
  world.issueFaults.push({ status: 502, created: true });
  const unknown = await tracker.createRetroCard(scope, write());
  assert.deepEqual([unknown.kind, unknown.kind === 'unknown' && unknown.code], ['unknown', 'JIRA_UNAVAILABLE']);
  const found = await tracker.findRetroCard(scope, candidateId);
  assert.equal(found.kind === 'observed' && found.cards.length, 1, 'the marker finds the Card created before the lost answer');
});

test('the memory lists the Retro Cards of the project with state and closing reason, newest first', async () => {
  const retroCard = (id: string, key: string, patch: Partial<HttpCard>): HttpCard => ({
    id,
    key,
    projectId: '10010',
    labels: ['factory:retro'],
    components: ['10022'],
    summary: `Proposta ${key}`,
    ...patch,
  });
  const { world, tracker } = siteOf([
    structuredClone(ticketCard),
    retroCard('81050', 'PAG-50', { summary: 'Proposta concluída', done: true, resolution: 'Done', created: '2026-12-13T12:00:00.000Z' }),
    retroCard('81049', 'PAG-49', { summary: 'Proposta recusada', done: true, resolution: "Won't Do", created: '2026-12-13T11:00:00.000Z' }),
    retroCard('81048', 'PAG-48', { summary: 'Proposta aberta', created: '2026-12-13T10:00:00.000Z' }),
  ]);
  const listed = await tracker.listRetroCards(scope);
  assert.equal(listed.kind, 'observed', JSON.stringify(listed));
  if (listed.kind !== 'observed') return;
  assert.deepEqual(
    listed.cards.map(card => [card.ticket.key, card.title, card.state, card.stateReason]),
    [
      ['PAG-50', 'Proposta concluída', 'closed', 'Done'],
      ['PAG-49', 'Proposta recusada', 'closed', "Won't Do"],
      ['PAG-48', 'Proposta aberta', 'open', null],
    ],
  );
  assert.deepEqual(world.unexpected, []);
  assert.ok(
    world.exchanges.some(exchange => exchange.method === 'POST' && (exchange.body ?? '').includes('ORDER BY created DESC')),
    'the listing asks Jira for the most recent Cards first',
  );
});

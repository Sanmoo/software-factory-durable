import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { githubWorld, issue, worldScope, type World } from './github-world-fixture.js';

// The memory of a Retro as the GitHub adapter reads it: the issues carrying the Retro label, open and closed, the most recent first,
// under the Factory's read-only tracker grant. I-local: real IssueTracker adapter, issuer and gh transport over the local world; NOT
// evidence of the real GitHub boundary.

async function compose(t: Parameters<typeof githubWorld>[0], world: World, scenario?: string) {
  const fixture = await githubWorld(t, world, scenario);
  const github = createGitHubAccess({ root: fixture.root, executable: fixture.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, tracker: createIssueTracker({ github, scopes: [worldScope] }) };
}

const retroLabels = [{ id: 901, name: 'factory:retro' }];
const retroIssue = (number: number, title: string, patch: Partial<World['issues'][number]> = {}) => issue(number, { title, labels: retroLabels, ...patch });

test('the memory lists the issues carrying the Retro label, open and closed, with title, state and close reason, under one read-only grant', async t => {
  const world = await compose(t, {
    issues: [
      issue(3),
      retroIssue(12, 'Proposta recusada', { state: 'closed', state_reason: 'not_planned' }),
      retroIssue(11, 'Proposta aberta'),
      issue(10, { title: 'Outro Ticket', labels: [{ id: 55, name: 'bug' }] }),
    ],
    pulls: [],
  });
  const listed = await world.tracker.listRetroIssues!(worldScope, 'factory:retro');
  assert.equal(listed.kind, 'observed', JSON.stringify(listed));
  if (listed.kind !== 'observed') return;
  assert.deepEqual(
    listed.issues.map(item => [item.ticket.number, item.ticket.url, item.title, item.state, item.stateReason]),
    [
      [12, 'https://github.com/acme/project/issues/12', 'Proposta recusada', 'closed', 'not_planned'],
      [11, 'https://github.com/acme/project/issues/11', 'Proposta aberta', 'open', null],
    ],
    'only the issues carrying the Retro label, the most recent first',
  );
  assert.equal(listed.issues[0]!.ticket.repositoryId, 3);
  assert.equal(listed.issues[0]!.ticket.issueId, 7012);
  const trace = await world.trace();
  const grants = trace.filter(entry => entry.endpoint.includes('access_tokens'));
  assert.equal(grants.length, 1, 'one grant for the read');
  assert.deepEqual(grants[0]!.permissions, { metadata: 'read', issues: 'read' }, 'the read uses the Factory read-only tracker grant');
  assert.deepEqual(
    trace.filter(entry => entry.method !== 'GET' && !entry.endpoint.includes('access_tokens') && entry.endpoint !== '/installation/token'),
    [],
    'reading the memory writes nothing to the tracker',
  );
  const read = trace.find(entry => entry.method === 'GET' && entry.endpoint.startsWith('/repos/acme/project/issues?'));
  assert.ok(read, 'the issues listing was read');
  const query = new URL(read.endpoint, 'https://api.github.com').searchParams;
  assert.deepEqual(
    [query.get('state'), query.get('labels'), query.get('sort'), query.get('direction'), query.get('per_page')],
    ['all', 'factory:retro', 'created', 'desc', '100'],
    'open and closed issues of the Retro label, newest first',
  );
});

test('the page of the listing brings the newest Retro issues first', async t => {
  const numbers = Array.from({ length: 55 }, (_, index) => 100 + index);
  const world = await compose(t, { issues: [issue(3), ...numbers.map(number => retroIssue(number, `Proposta ${number}`))], pulls: [] });
  const listed = await world.tracker.listRetroIssues!(worldScope, 'factory:retro');
  assert.equal(listed.kind, 'observed', JSON.stringify(listed));
  if (listed.kind !== 'observed') return;
  assert.equal(listed.issues.length, 55);
  assert.deepEqual([listed.issues[0]?.ticket.number, listed.issues.at(-1)?.ticket.number], [154, 100], 'the newest issue comes first');
});

test('an unavailable listing and a repository without the source are refusals, never an empty memory', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], transportFailures: ['/repos/acme/project/issues?'] });
  const failed = await world.tracker.listRetroIssues!(worldScope, 'factory:retro');
  assert.equal(failed.kind, 'unavailable', JSON.stringify(failed));
  if (failed.kind === 'unavailable') assert.equal(failed.code, 'GITHUB_TRANSPORT_UNAVAILABLE');
  const foreign = await world.tracker.listRetroIssues!({ ...worldScope, repository: 'acme/elsewhere' }, 'factory:retro');
  assert.deepEqual(foreign.kind === 'unavailable' && [foreign.code, foreign.repository], ['REPOSITORY_NOT_CONFIGURED', 'acme/elsewhere']);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { retroCandidateMarker } from '../../src/contracts/index.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { githubWorld, issue, worldScope, type World } from './github-world-fixture.js';

// The GitHub issue one repository Candidate becomes: one single-use issues:write grant of that repository, revoked right after, the
// missing labels created before the issue, and the marker search that makes the creation idempotent. I-local: real IssueTracker adapter,
// issuer and gh transport over the local world; NOT evidence of the real GitHub boundary.
async function compose(t: Parameters<typeof githubWorld>[0], world: World, scenario?: string) {
  const fixture = await githubWorld(t, world, scenario, { inProcess: true });
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, tracker: createIssueTracker({ github, scopes: [worldScope] }) };
}
const candidateId = '0b9c6a52-3d3e-4c8f-9a51-000000000101';
const marker = retroCandidateMarker(candidateId);
const issueWrite = {
  candidateId,
  title: 'Um check para o total do carrinho',
  body: `${marker}\n\n**Candidato de Retro, gerado por IA**\n\nO Work corrigiu o mesmo erro duas vezes.`,
  labels: ['factory:retro', 'needs-triage'],
};
const sentOperations = (trace: Awaited<ReturnType<Awaited<ReturnType<typeof compose>>['trace']>>) =>
  trace.filter(entry => entry.method !== 'GET' && !entry.endpoint.includes('access_tokens') && entry.endpoint !== '/installation/token');

test('a Retro Candidate becomes an issue with its two labels, even when the Retro label does not exist yet, under one revoked issues:write grant of that repository', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [] });
  const created = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(created.kind, 'created', JSON.stringify(created));
  if (created.kind !== 'created') return;
  assert.equal(created.issue.repository, 'acme/project');
  assert.match(created.issue.url, /^https:\/\/github\.com\/acme\/project\/issues\/\d+$/);
  assert.equal(created.revocation, 'revoked');

  const trace = await world.trace();
  assert.deepEqual(
    sentOperations(trace).map(entry => [entry.method, entry.endpoint, entry.request ?? entry.body]),
    [
      ['POST', '/repos/acme/project/labels', { name: 'factory:retro', color: 'ededed' }],
      ['POST', '/repos/acme/project/issues', { title: issueWrite.title, body: issueWrite.body, labels: issueWrite.labels }],
    ],
    'the missing Retro label is created and the issue names both labels',
  );
  const grants = trace.filter(entry => entry.endpoint.includes('access_tokens'));
  assert.equal(grants.length, 1, 'one single-use grant for the whole publication');
  assert.deepEqual(grants[0]!.permissions, { metadata: 'read', issues: 'write' });
  assert.equal(grants[0]!.repository, 'acme/project', 'the grant is of that repository only');
  assert.equal(trace.filter(entry => entry.endpoint === '/installation/token' && entry.method === 'DELETE').length, 1, 'the grant is revoked');

  const read = await world.tracker.readTicket({
    tracker: 'github',
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7000 + created.issue.number,
    nodeId: `I_node${created.issue.number}`,
    number: created.issue.number,
    url: created.issue.url,
  });
  assert.equal(read.kind, 'observed');
  assert.deepEqual(
    read.kind === 'observed' && [read.state, read.labels.map(label => label.name).sort()],
    ['open', ['factory:retro', 'needs-triage']],
    'the issue is open with both labels',
  );

  const search = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', candidateId);
  assert.equal(search.kind, 'observed');
  assert.deepEqual(
    search.kind === 'observed' && search.issues.map(item => [item.repository, item.number, item.url]),
    [['acme/project', created.issue.number, created.issue.url]],
    'the marker finds the issue before any new creation',
  );
  const other = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', '0b9c6a52-3d3e-4c8f-9a51-000000000102');
  assert.deepEqual(other.kind === 'observed' && other.issues, [], 'another Candidate marker finds nothing');
});

test('a 5xx creation is unknown and the marker finds the issue it made; a 4xx changed nothing and every grant is revoked', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], issueFaults: [{ status: 502, created: true }] });
  const unknown = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(unknown.kind, 'unknown', JSON.stringify(unknown));
  assert.equal(unknown.revocation, 'revoked');
  const search = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', candidateId);
  assert.equal(search.kind, 'observed');
  assert.equal(search.kind === 'observed' && search.issues.length, 1, 'the marker finds the issue created before the lost answer');
  assert.equal((await world.trace()).filter(entry => entry.endpoint === '/installation/token' && entry.method === 'DELETE').length, 1);

  await world.update(value => {
    value.issueFaults = [{ status: 422, created: false }];
  });
  const otherId = '0b9c6a52-3d3e-4c8f-9a51-000000000102';
  const refused = await world.tracker.createRetroIssue!(worldScope, {
    ...issueWrite,
    candidateId: otherId,
    body: `${retroCandidateMarker(otherId)}\n\n**Candidato de Retro, gerado por IA**`,
  });
  assert.equal(refused.kind, 'failed', JSON.stringify(refused));
  assert.equal(refused.kind === 'failed' && refused.code, 'GITHUB_QUERY_FAILED');
  assert.equal(refused.revocation, 'revoked');
  const after = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', otherId);
  assert.deepEqual(after.kind === 'observed' && after.issues, [], 'a refused creation made no issue');

  const foreign = await world.tracker.createRetroIssue!({ ...worldScope, repository: 'acme/elsewhere' }, { ...issueWrite, candidateId: otherId });
  assert.deepEqual(foreign.kind === 'failed' && [foreign.kind, foreign.code], ['failed', 'REPOSITORY_NOT_CONFIGURED']);
  const invalid = await world.tracker.createRetroIssue!(worldScope, { ...issueWrite, candidateId: otherId, body: 'no marker here' });
  assert.deepEqual(invalid.kind === 'failed' && [invalid.kind, invalid.code], ['failed', 'INVALID_RETRO_ISSUE']);
});

test('a transient failure of the grant issuance is unknown, and the next attempt creates the issue once', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], transportFailures: ['access_tokens'] });
  const failed = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(failed.kind, 'unknown', JSON.stringify(failed));
  assert.equal(failed.kind === 'unknown' && failed.code, 'GITHUB_TOKEN_ISSUANCE_UNKNOWN');
  assert.equal(failed.revocation, 'not-issued');
  await world.update(value => {
    value.transportFailures = [];
  });
  const search = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', candidateId);
  assert.deepEqual(search.kind === 'observed' && search.issues, [], 'no issue was created without a grant');
  const created = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(created.kind, 'created', JSON.stringify(created));
  const trace = await world.trace();
  assert.equal(
    trace.filter(entry => entry.endpoint === '/installation/token' && entry.method === 'DELETE').length,
    1,
    'only the successful attempt revokes a grant',
  );
});

test('a transient failure reading the installation is unknown too, never a definitive refusal', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], transportFailures: ['/app/installations/2'] });
  const failed = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(failed.kind, 'unknown', JSON.stringify(failed));
  assert.equal(failed.kind === 'unknown' && failed.code, 'GITHUB_TRANSPORT_UNAVAILABLE');
  assert.equal(failed.revocation, 'not-issued');
});

test('a refusal of the grant issuance is a definitive failure, not an unknown one', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [] }, 'known-post-rejected');
  const refused = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(refused.kind, 'failed', JSON.stringify(refused));
  assert.equal(refused.kind === 'failed' && refused.code, 'GITHUB_ACCESS_DENIED');
  assert.equal(refused.revocation, 'not-issued');
});

test('a 422 of the label creation other than already_exists (an invalid name) refuses the publication and creates no issue', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], labelRefusals: ['factory:retro'] });
  const refused = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(refused.kind, 'failed', JSON.stringify(refused));
  assert.equal(refused.kind === 'failed' && refused.code, 'GITHUB_QUERY_FAILED');
  assert.equal(refused.revocation, 'revoked');
  const after = await world.tracker.findRetroIssue!(worldScope, 'factory:retro', issueWrite.candidateId);
  assert.deepEqual(after.kind === 'observed' && after.issues, [], 'a refused label made no issue');
});

test('a label created by another write between the listing and the POST (422 already_exists) is not a refusal', async t => {
  const world = await compose(t, { issues: [issue(3)], pulls: [], labelRaces: ['factory:retro'] });
  const created = await world.tracker.createRetroIssue!(worldScope, issueWrite);
  assert.equal(created.kind, 'created', JSON.stringify(created));
  if (created.kind !== 'created') return;
  const stored: string[] = [];
  await world.update(state => {
    stored.push(...(state.labels ?? []).map(label => label.name));
  });
  assert.ok(stored.includes('factory:retro'), 'the racing write created the Retro label');
  const read = await world.tracker.readTicket({
    tracker: 'github',
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7000 + created.issue.number,
    nodeId: `I_node${created.issue.number}`,
    number: created.issue.number,
    url: created.issue.url,
  });
  assert.equal(read.kind, 'observed');
  assert.deepEqual(
    read.kind === 'observed' && read.labels.map(label => label.name).sort(),
    ['factory:retro', 'needs-triage'],
    'the issue still carries both labels after the race',
  );
});

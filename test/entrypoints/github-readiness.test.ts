import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, issue, pull, worldScope, type World } from './github-world-fixture.js';
import { gateNotPassedLabel } from '../../src/contracts/index.js';

// Ticket 16, I-local: the real CodeRepository `setDraft` (Q4B), GitHub access/issuer and gh transport; only gh/GitHub and the App HTTPS
// endpoints are substituted by the local world fixture. NOT evidence of the real GitHub boundary (that is the ticket 16 real-run recipe).
const head = 'd'.repeat(40);
const own = (overrides: Partial<ReturnType<typeof pull>> = {}) =>
  pull(7, {
    head: { ref: 'factory/3-abcdef12', sha: head, repo: { id: 3 } },
    draft: true,
    user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
    ...overrides,
  });
async function compose(t: Parameters<typeof githubWorld>[0], world: Partial<World> = {}) {
  const fixture = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [own()],
      checks: {
        branches: { main: { sha: 'b'.repeat(40), protected: false } },
        compare: { [`${'b'.repeat(40)}...${head}`]: { status: 'ahead', ahead_by: 1, behind_by: 0 } },
      },
      ...world,
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, github, repository: createCodeRepository({ github }) };
}
const pr = { repo: worldScope, number: 7, nodeId: 'PR_node7' };
const effect = { effectId: '5f0c0e2e-0000-4000-8000-000000000016' };

test('AC3: ONE ready-for-review mutation on the own PR node under a fresh single-use grant (metadata R, contents W, pull requests W) used for nothing else, revoked after', async t => {
  const world = await compose(t);
  // Invalid input is refused locally: nothing issued, nothing sent.
  const sent = (await world.trace()).length;
  const refused = await world.repository.setDraft({ ...pr, nodeId: 'PR"){ mergePullRequest' }, false, effect);
  assert.deepEqual(
    [refused.kind, refused.kind !== 'applied' ? refused.code : null, refused.revocation],
    ['known-failure', 'INVALID_DRAFT_CONVERSION', 'not-issued'],
  );
  assert.equal((await world.trace()).length, sent, 'nothing sent, no grant issued');
  const before = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.equal(before.kind === 'observed' ? before.pullRequest.draft : null, true);
  const issuedBefore = (await world.trace()).filter(entry => entry.endpoint.includes('access_tokens')).length;
  const result = await world.repository.setDraft(pr, false, effect);
  assert.deepEqual([result.kind, result.kind === 'applied' ? [result.draft, result.headSha] : null, result.revocation], ['applied', [false, head], 'revoked']);
  const trace = await world.trace();
  const issued = trace.filter(entry => entry.endpoint.includes('access_tokens'));
  assert.equal(issued.length, issuedBefore + 1, 'a NEW grant, never the cached read grants');
  assert.deepEqual(issued.at(-1)!.permissions, { metadata: 'read', contents: 'write', pull_requests: 'write' });
  const grant = (issued.at(-1) as { sequence?: number }).sequence;
  const used = trace.filter(entry => (entry as { grant?: number }).grant === grant);
  assert.deepEqual(
    used.map(entry => [entry.method, entry.endpoint]),
    [
      ['POST', 'graphql'],
      ['DELETE', '/installation/token'],
    ],
    'the grant serves exactly the mutation and its revocation',
  );
  const mutation = JSON.parse(used[0]!.body!) as { query: string; variables: Record<string, string> };
  assert.match(
    mutation.query,
    /^mutation\(\$id: ID!, \$cid: String\) \{ markPullRequestReadyForReview\(input: \{pullRequestId: \$id, clientMutationId: \$cid\}\)/,
  );
  assert.deepEqual(mutation.variables, { id: 'PR_node7', cid: effect.effectId }, 'correlated by the effect identity');
  assert.ok(
    trace.every(entry => entry.method === 'GET' || entry.endpoint.includes('access_tokens') || entry === used[0] || entry === used[1]),
    'no other write',
  );
  const after = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.equal(after.kind === 'observed' ? after.pullRequest.draft : null, false, 'the observation is a separate read');
  assert.doesNotMatch(JSON.stringify(result), /synthetic-installation-secret/);
  const back = await world.repository.setDraft(pr, true, { effectId: '5f0c0e2e-0000-4000-8000-000000000017' });
  assert.equal(back.kind === 'applied' ? back.draft : null, true);
  assert.match(
    (JSON.parse((await world.trace()).filter(entry => entry.endpoint === 'graphql').at(-1)!.body!) as { query: string }).query,
    /convertPullRequestToDraft/,
  );
});

test('a 5xx or a lost transport after the mutation is UNKNOWN (it may have applied), never retried; revocation always attempted', async t => {
  const ambiguous = await compose(t, { graphqlFault: { status: 502, applied: true } });
  const unknown = await ambiguous.repository.setDraft(pr, false, effect);
  assert.deepEqual([unknown.kind, unknown.revocation], ['unknown', 'revoked']);
  assert.equal((await ambiguous.trace()).filter(entry => entry.endpoint === 'graphql').length, 1, 'no automatic retry');
  const discovered = await ambiguous.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.equal(discovered.kind === 'observed' ? discovered.pullRequest.draft : null, false, 'discovery shows the ambiguous mutation did apply');
  await ambiguous.update(value => {
    delete value.graphqlFault;
    value.transportFailures = ['graphql'];
  });
  const transport = await ambiguous.repository.setDraft(pr, true, { effectId: '5f0c0e2e-0000-4000-8000-000000000018' });
  assert.deepEqual([transport.kind, transport.kind !== 'applied' ? transport.code : null], ['unknown', 'GITHUB_TRANSPORT_UNAVAILABLE']);
});

// On a private repository the service refuses BOTH draft/ready mutations (reported as GITHUB_GRAPHQL_FORBIDDEN) unless the grant carries
// Contents W; the world answers as it does, so this test fails if the grant loses it. The applied conversion is what keeps the Work from
// stopping at CONVERSION_NOT_APPLIED.
test('in a private repository both draft/ready conversions are applied under a fresh grant each, revoked after', async t => {
  const world = await compose(t, { repositories: [{ name: 'acme/project', id: 3, installation: 2, private: true }] });
  const ready = await world.repository.setDraft(pr, false, effect);
  const back = await world.repository.setDraft(pr, true, { effectId: '5f0c0e2e-0000-4000-8000-000000000019' });
  assert.deepEqual(
    [
      [ready.kind, ready.kind === 'applied' ? ready.draft : null, ready.revocation],
      [back.kind, back.kind === 'applied' ? back.draft : null, back.revocation],
    ],
    [
      ['applied', false, 'revoked'],
      ['applied', true, 'revoked'],
    ],
  );
  const trace = await world.trace();
  const issued = trace.filter(entry => entry.endpoint.includes('access_tokens'));
  assert.deepEqual(
    issued.map(entry => entry.permissions),
    [
      { metadata: 'read', contents: 'write', pull_requests: 'write' },
      { metadata: 'read', contents: 'write', pull_requests: 'write' },
    ],
    'each conversion under its own fresh grant carrying the permission a private repository needs',
  );
  for (const grant of issued.map(entry => entry.sequence)) {
    assert.deepEqual(
      trace.filter(entry => entry.grant === grant).map(entry => [entry.method, entry.endpoint]),
      [
        ['POST', 'graphql'],
        ['DELETE', '/installation/token'],
      ],
      'single use: the mutation and its revocation, nothing else',
    );
  }
});

test('the declared-gate warning label is put or taken by one relative write under its own single-use grant (metadata R, pull requests W), revoked after; a label already gone is applied', async t => {
  const world = await compose(t);
  const added = await world.repository.setGateLabel({ repo: worldScope, number: 7 }, gateNotPassedLabel, true);
  assert.deepEqual([added.kind, added.kind === 'applied' ? added.present : null, added.revocation], ['applied', true, 'revoked']);
  let trace = await world.trace();
  const issued = trace.filter(entry => entry.endpoint.includes('access_tokens'));
  assert.deepEqual(issued.at(-1)!.permissions, { metadata: 'read', pull_requests: 'write' }, 'its own reduced grant, no issues or contents write');
  const grant = issued.at(-1)!.sequence;
  const used = trace.filter(entry => entry.grant === grant);
  assert.deepEqual(
    used.map(entry => [entry.method, entry.endpoint]),
    [
      ['GET', '/repos/acme/project'],
      ['POST', '/repos/acme/project/issues/7/labels'],
      ['DELETE', '/installation/token'],
    ],
    'the grant serves the repository check, the one label write and its revocation',
  );
  assert.deepEqual(used[1]!.request, { labels: [gateNotPassedLabel] }, 'a relative label POST, never the whole label set');
  assert.ok((world.github.usage().byOrigin.readiness?.requests ?? 0) >= 2, 'the requests count under the readiness origin of the Panel');
  await world.update(current =>
    assert.deepEqual(
      current.pulls[0]!.labels?.map(label => label.name),
      [gateNotPassedLabel],
    ),
  );
  // Taking off a label that is no longer there is the desired state: GitHub answers 404 and the write is applied.
  await world.update(current => {
    current.pulls[0]!.labels = [];
  });
  const absent = await world.repository.setGateLabel({ repo: worldScope, number: 7 }, gateNotPassedLabel, false);
  assert.deepEqual([absent.kind, absent.kind === 'applied' ? absent.present : null, absent.revocation], ['applied', false, 'revoked']);
  trace = await world.trace();
  assert.equal(
    trace.filter(entry => entry.method === 'DELETE' && entry.endpoint.includes('/issues/7/labels/factory%3Agate-not-passed')).length,
    1,
    'one DELETE of that relative name, with no retry',
  );
  // A label present leaves by one DELETE of that relative name.
  assert.equal((await world.repository.setGateLabel({ repo: worldScope, number: 7 }, gateNotPassedLabel, true)).kind, 'applied');
  const removed = await world.repository.setGateLabel({ repo: worldScope, number: 7 }, gateNotPassedLabel, false);
  assert.deepEqual([removed.kind, removed.kind === 'applied' ? removed.present : null], ['applied', false]);
  await world.update(current => assert.deepEqual(current.pulls[0]!.labels ?? [], []));
  // A 5xx is unknown (it may have applied) and is never retried by the adapter.
  await world.update(current => {
    current.gateLabelFault = { status: 502, applied: true };
  });
  const posts = async () => (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint === '/repos/acme/project/issues/7/labels').length;
  const before = await posts();
  const unknown = await world.repository.setGateLabel({ repo: worldScope, number: 7 }, gateNotPassedLabel, true);
  assert.deepEqual([unknown.kind, unknown.revocation], ['unknown', 'revoked']);
  assert.equal(await posts(), before + 1, 'the ambiguous write was sent once and not repeated');
});

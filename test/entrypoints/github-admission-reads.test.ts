import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, issue, pull, worldScope, crossReferenced, connected, type World } from './github-world-fixture.js';

const code = (observation: object) => ('code' in observation ? observation.code : undefined);
// Real adapters/issuer/transport; only gh/GitHub (and App HTTPS) are substituted by the local world fixture.
async function compose(t: Parameters<typeof githubWorld>[0], world: World, scenario?: string) {
  const fixture = await githubWorld(t, world, scenario, { inProcess: true });
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, tracker: createIssueTracker({ github, scopes: [worldScope] }), repository: createCodeRepository({ github }) };
}

test('listCandidates returns only open labelled issues with stable qualified identities across Link pages, without bodies', async t => {
  const world = await compose(t, {
    pageSize: 1,
    issues: [
      issue(1),
      issue(2, { labels: [{ id: 56, name: 'Ready-For-Agent' }] }),
      issue(3, { labels: [] }),
      issue(4, { state: 'closed', state_reason: 'completed' }),
      issue(5, { pull_request: {} }),
      issue(6),
    ],
    pulls: [],
  });
  const observed = await world.tracker.listCandidates(worldScope);
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.equal(observed.completeness, 'complete');
  assert.equal(observed.repositoryId, 3);
  assert.deepEqual(
    observed.candidates.map(ticket => ticket.number),
    [1, 2, 6],
  );
  assert.deepEqual(observed.candidates[0], {
    tracker: 'github',
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7001,
    nodeId: 'I_node1',
    number: 1,
    url: 'https://github.com/acme/project/issues/1',
  });
  assert.doesNotMatch(JSON.stringify(observed), /SPEC-BODY|synthetic-installation-secret/);
  const trace = await world.trace();
  assert.ok(
    trace.some(entry => entry.endpoint.startsWith('/repositories/3/issues?')),
    'GitHub id-based next links are followed',
  );
});

test("listCandidates carries what GitHub summarizes of each candidate's Dependencies: the open and total counts, or that it says nothing", async t => {
  const world = await compose(t, {
    issues: [
      issue(1, { blocked_by: [{ number: 4 }, { number: 5 }] }),
      issue(2, { issue_dependencies_summary: null }),
      issue(3, { issue_dependencies_summary: { blocked_by: 'one' } }),
      issue(4, { labels: [] }),
      issue(5, { labels: [], state: 'closed', state_reason: 'completed' }),
    ],
    pulls: [],
  });
  const observed = await world.tracker.listCandidates(worldScope);
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.dependencySummaries, {
    7001: { kind: 'read', value: '1/2' },
    7002: { kind: 'absent' },
    7003: { kind: 'unreadable' },
  });
  assert.equal((await world.trace()).filter(entry => entry.endpoint.includes('/dependencies/')).length, 0, 'no request beyond the listing');
});

test('listCandidates never turns a later-page failure into partial success or proven absence', async t => {
  const world = await compose(t, { pageSize: 1, issues: [issue(1), issue(2)], pulls: [], faults: { 'page=2': { status: 503 } } });
  const observed = await world.tracker.listCandidates(worldScope);
  assert.equal(observed.kind, 'unavailable');
  assert.equal(observed.completeness, 'incomplete');
  assert.equal(observed.code, 'GITHUB_QUERY_FAILED');
  assert.equal('candidates' in observed, false);
  assert.doesNotMatch(JSON.stringify(observed), /synthetic-installation-secret/);
});

test('rate limit headers are honoured: the wait is reported and no further request is sent before it elapses', async t => {
  const world = await compose(t, {
    issues: [issue(1)],
    pulls: [],
    faults: { '/issues?': { status: 403, headers: { 'retry-after': '120', 'x-ratelimit-remaining': '0' } } },
  });
  const first = await world.tracker.listCandidates(worldScope);
  assert.equal(first.kind, 'unavailable');
  assert.equal(first.code, 'GITHUB_RATE_LIMITED');
  assert.equal(first.waitSeconds, 120);
  const before = (await world.trace()).length;
  const second = await world.tracker.listCandidates(worldScope);
  assert.equal(code(second), 'GITHUB_RATE_LIMITED');
  assert.ok(second.kind === 'unavailable' && second.waitSeconds !== undefined && second.waitSeconds > 0 && second.waitSeconds <= 120);
  assert.equal((await world.trace()).length, before, 'no request while the reported window is open');
});

test('an exhausted remaining quota on a successful response defers the next read until reset', async t => {
  const world = await compose(t, { issues: [issue(1)], pulls: [], exhaustRateLimit: true });
  assert.equal((await world.tracker.listCandidates(worldScope)).kind, 'observed');
  const before = (await world.trace()).length;
  const deferred = await world.tracker.listCandidates(worldScope);
  assert.equal(code(deferred), 'GITHUB_RATE_LIMITED');
  assert.equal((await world.trace()).length, before);
});

test('readTicket returns state, reason, labels and identity only; unconfigured repositories are refused without a request', async t => {
  const world = await compose(t, { issues: [issue(1, { state: 'closed', state_reason: 'not_planned' })], pulls: [] });
  const ref = {
    tracker: 'github' as const,
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7001,
    nodeId: 'I_node1',
    number: 1,
    url: 'https://github.com/acme/project/issues/1',
  };
  const observed = await world.tracker.readTicket(ref);
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.ticket, ref);
  assert.equal(observed.state, 'closed');
  assert.equal(observed.stateReason, 'not_planned');
  assert.deepEqual(observed.labels, [{ id: 55, name: 'ready-for-agent' }]);
  assert.equal(observed.pullRequest, false);
  assert.doesNotMatch(JSON.stringify(observed), /SPEC-BODY/);
  const before = (await world.trace()).length;
  const refused = await world.tracker.readTicket({ ...ref, repository: 'acme/other' });
  assert.equal(refused.kind, 'unavailable');
  assert.equal(refused.code, 'REPOSITORY_NOT_CONFIGURED');
  assert.equal((await world.trace()).length, before);
});

test('readTicket counts the sub-issues GitHub reports, open or closed, and leaves the count unknown when GitHub gives none', async t => {
  const summary = (total: number, completed: number) => ({ total, completed, percent_completed: total ? Math.round((completed * 100) / total) : 0 });
  const world = await compose(t, {
    issues: [
      issue(1),
      issue(2, { sub_issues_summary: summary(2, 1) }),
      issue(3, { sub_issues_summary: summary(2, 2) }),
      issue(4, { sub_issues_summary: null }),
    ],
    pulls: [],
  });
  const count = async (number: number) => {
    const ref = { tracker: 'github' as const, repository: 'acme/project', repositoryId: 3, issueId: 7000 + number, nodeId: `I_node${number}`, number, url: '' };
    const observed = await world.tracker.readTicket(ref);
    return observed.kind === 'observed' ? observed.subIssues : observed.code;
  };
  assert.equal(await count(1), 0);
  assert.equal(await count(2), 2);
  assert.equal(await count(3), 2, 'closed sub-issues still count');
  assert.equal(await count(4), null);
});

// Ticket 53 (pilot 35, #126): the issue's `updated_at` moves with every comment, including the Factory's own Question and answer comments.
// The Factory's Ticket read never carries it (nor the comment count), so a comment can never look like a change of the Ticket.
test('readTicket is the same observation when only comments moved the issue (updated_at, comment count): no timestamp is a Ticket change', async t => {
  const ref = {
    tracker: 'github' as const,
    repository: 'acme/project',
    repositoryId: 3,
    issueId: 7001,
    nodeId: 'I_node1',
    number: 1,
    url: 'https://github.com/acme/project/issues/1',
  };
  const read = async (overrides: Parameters<typeof issue>[1]) => {
    const world = await compose(t, { issues: [issue(1, overrides)], pulls: [] });
    const observed = await world.tracker.readTicket(ref);
    assert.equal(observed.kind, 'observed');
    const { observedAt: _observedAt, ...rest } = observed as Extract<typeof observed, { kind: 'observed' }>;
    return rest;
  };
  const before = await read({ updated_at: '2026-11-18T10:00:00Z', comments: 0 });
  const after = await read({ updated_at: '2026-11-18T12:34:56Z', comments: 2 });
  assert.deepEqual(after, before);
  assert.doesNotMatch(JSON.stringify(after), /updated|2026-11-18|comments/i);
});

const issueOf = (observed: Awaited<ReturnType<ReturnType<typeof createCodeRepository>['findPublication']>>, number: number) =>
  observed.kind === 'observed' ? observed.issues[String(number)] : undefined;

test('operational reads reuse one reduced in-memory grant per purpose and only ever issue GET requests', async t => {
  const world = await compose(t, { issues: [issue(1)], pulls: [pull(1)] });
  const listed = await world.tracker.listCandidates(worldScope);
  assert.equal(listed.kind, 'observed');
  if (listed.kind !== 'observed') return;
  await world.tracker.readTicket(listed.candidates[0]!);
  await world.tracker.listCandidates(worldScope);
  await world.repository.findPublication({ repo: worldScope, issueNumbers: [1], knownBranches: [] });
  await world.repository.findPublication({ repo: worldScope, issueNumbers: [1], knownBranches: [] });
  const trace = await world.trace();
  const posts = trace.filter(entry => entry.method === 'POST');
  // tracker-read, repository-read (pulls) and association-read (issue timeline): each least privilege, none with write.
  assert.deepEqual(
    posts.map(entry => entry.permissions),
    [
      { metadata: 'read', issues: 'read' },
      { metadata: 'read', pull_requests: 'read' },
      { metadata: 'read', issues: 'read' },
    ],
  );
  assert.ok(trace.filter(entry => entry.credential === 'installation').every(entry => entry.method === 'GET'));
  assert.ok(!trace.some(entry => /labels\/|assignees|projects|\/comments/.test(entry.endpoint.split('?')[0]!)), 'no triage/project/status endpoints');
});

test('an unknown token issuance is never repeated automatically by later polling reads', async t => {
  const world = await compose(t, { issues: [issue(1)], pulls: [] }, 'uncertain-post');
  const first = await world.tracker.listCandidates(worldScope);
  assert.equal(code(first), 'GITHUB_TOKEN_ISSUANCE_UNKNOWN');
  const second = await world.tracker.listCandidates(worldScope);
  assert.equal(code(second), 'GITHUB_TOKEN_ISSUANCE_UNKNOWN');
  assert.match(second.kind === 'unavailable' ? second.nextStep : '', /Do not repeat POST automatically/);
  assert.equal(world.native.tokenPosts, 1);
});

test('a 429 on token issuance opens the rate window: no further issuance POST until it elapses', async t => {
  const world = await compose(t, { issues: [issue(1)], pulls: [] }, 'post-rate-limit-429');
  const first = await world.tracker.listCandidates(worldScope);
  assert.deepEqual([code(first), first.kind === 'unavailable' && first.waitSeconds], ['GITHUB_RATE_LIMITED', 37]);
  const second = await world.tracker.listCandidates(worldScope);
  assert.equal(code(second), 'GITHUB_RATE_LIMITED');
  assert.equal(world.native.tokenPosts, 1, 'known-rejected issuance is not repeated inside the window');
});

test('findPublication reports closing-reference, native timeline and known-branch pull requests with GitHub identities', async t => {
  const world = await compose(t, {
    issues: [
      issue(1, {
        timeline: [crossReferenced(11), crossReferenced(10), crossReferenced(13), crossReferenced(30, 'acme/other'), connected(17), { event: 'labeled' }],
      }),
    ],
    pulls: [
      pull(10, { body: 'Fixes #1' }),
      pull(11, { body: 'see #1 for context' }),
      // A closing keyword in the title alone leaves no cross-reference on the Ticket's timeline: not associated (accepted blind spot).
      pull(12, { title: 'resolves: acme/project#1' }),
      pull(13, { body: 'Closes https://github.com/acme/project/issues/1', state: 'closed', merged_at: '2026-01-01T00:00:00Z' }),
      pull(14, { body: 'fixes acme/other#1' }),
      pull(15, { body: 'fixes #12' }),
      pull(16, { head: { ref: 'factory/work-x', repo: { id: 3 } } }),
      pull(17),
    ],
  });
  const observed = await world.repository.findPublication({ repo: worldScope, issueNumbers: [1], knownBranches: ['factory/work-x', 'factory/work-x'] });
  const result = issueOf(observed, 1);
  assert.equal(result?.completeness, 'complete');
  if (result?.completeness !== 'complete') return;
  assert.deepEqual(
    result.candidates.map(candidate => [candidate.number, candidate.association]),
    [
      [10, ['closing-reference', 'cross-reference']],
      [11, ['cross-reference']],
      [13, ['closing-reference', 'cross-reference']],
      [16, ['known-branch']],
      [17, ['development-link']],
    ],
  );
  assert.deepEqual(result.candidates[2], {
    pullRequestId: 9013,
    nodeId: 'PR_node13',
    number: 13,
    url: 'https://github.com/acme/project/pull/13',
    state: 'closed',
    merged: true,
    headRef: 'human/change-13',
    headRepositoryId: 3,
    author: { id: 10, login: 'someone', type: 'User' },
    association: ['closing-reference', 'cross-reference'],
    headSha: 'c'.repeat(40),
    baseRef: 'main',
    draft: false,
    body: 'Closes https://github.com/acme/project/issues/1',
  });
  // Only the Ticket's pull requests are read: each distinct known branch's by `head=`, each one the timeline links by number, never the history.
  assert.deepEqual(
    (await world.trace())
      .filter(entry => entry.credential === 'installation' && entry.endpoint.includes('/pulls'))
      .map(entry => entry.endpoint)
      .sort(),
    [
      '/repos/acme/project/pulls/10',
      '/repos/acme/project/pulls/11',
      '/repos/acme/project/pulls/13',
      '/repos/acme/project/pulls/17',
      '/repos/acme/project/pulls?state=all&head=acme%3Afactory%2Fwork-x&per_page=30&page=1',
    ],
  );
  assert.ok(observed.kind === 'observed' && observed.limitations.some(limitation => /other repositories/i.test(limitation)));
  assert.ok(
    observed.kind === 'observed' && !observed.limitations.some(limitation => /manual .*not observable/i.test(limitation)),
    'limitation text stays accurate',
  );
});

test('an association that cannot be identified, or a failed timeline, is incomplete — never an empty candidate list', async t => {
  const world = await compose(t, {
    issues: [issue(1, { timeline: [connected()] }), issue(2, { timeline: [connected(), connected(undefined, 'disconnected')] }), issue(3)],
    pulls: [],
    faults: { '/issues/3/timeline': { status: 502 } },
  });
  const observed = await world.repository.findPublication({ repo: worldScope, issueNumbers: [1, 2, 3], knownBranches: [] });
  assert.deepEqual([issueOf(observed, 1)?.completeness, (issueOf(observed, 1) as { code?: string }).code], ['incomplete', 'ASSOCIATION_UNIDENTIFIED']);
  assert.equal(issueOf(observed, 2)?.completeness, 'complete', 'a disconnected link cancels the unidentified connection');
  assert.deepEqual([issueOf(observed, 3)?.completeness, (issueOf(observed, 3) as { code?: string }).code], ['incomplete', 'GITHUB_QUERY_FAILED']);
  assert.equal(issueOf(observed, 3) && 'candidates' in issueOf(observed, 3)!, false);
});

test('each Ticket reads only the pull requests its timeline links; a failed or missing one leaves that Ticket incomplete, never the others', async t => {
  const world = await compose(t, {
    issues: [
      issue(1),
      issue(2, { timeline: [crossReferenced(10)] }),
      issue(3, { timeline: [crossReferenced(11)] }),
      issue(4, { timeline: [crossReferenced(40)] }),
    ],
    pulls: [pull(10, { body: 'Fixes #2' }), pull(11, { body: 'Fixes #3' }), pull(12, { body: 'Fixes #1' })],
    faults: { '/pulls/11': { status: 502 } },
  });
  const observed = await world.repository.findPublication({ repo: worldScope, issueNumbers: [1, 2, 3, 4], knownBranches: [] });
  assert.deepEqual(
    [1, 2, 3, 4].map(n => {
      const r = issueOf(observed, n);
      return r?.completeness === 'complete' ? r.candidates.map(c => c.number) : r?.code;
    }),
    [[], [10], 'ASSOCIATED_PULL_REQUEST_NOT_READ', 'ASSOCIATED_PULL_REQUEST_NOT_READ'],
  );
  const failed = issueOf(observed, 3);
  assert.ok(failed?.completeness === 'incomplete' && /#11\b/.test(failed.nextStep) && /GITHUB_QUERY_FAILED/.test(failed.nextStep), JSON.stringify(failed));
  const missing = issueOf(observed, 4);
  assert.ok(missing?.completeness === 'incomplete' && /#40\b/.test(missing.nextStep), JSON.stringify(missing));
  const trace = (await world.trace()).filter(entry => entry.credential === 'installation');
  assert.equal(trace.filter(entry => /\/pulls\?/.test(entry.endpoint)).length, 0, 'no pull request listing without a known branch');
  assert.deepEqual([...new Set(trace.filter(entry => /\/pulls\/\d+$/.test(entry.endpoint)).map(entry => entry.endpoint))].sort(), [
    '/repos/acme/project/pulls/10',
    '/repos/acme/project/pulls/11',
    '/repos/acme/project/pulls/40',
  ]);
  assert.equal(trace.filter(entry => entry.endpoint.includes('/timeline')).length, 4, 'one timeline read per Ticket');
  // A failed read of a known branch's pull requests is no observation at all, never a branch without pull requests.
  const branchFailed = await compose(t, { issues: [issue(1)], pulls: [pull(10)], faults: { '/pulls?': { status: 502 } } });
  const unavailable = await branchFailed.repository.findPublication({ repo: worldScope, issueNumbers: [1], knownBranches: ['factory/1-x'] });
  assert.equal(unavailable.kind, 'unavailable');
  assert.equal('issues' in unavailable, false);
});

test('configured owner/repository casing differs from GitHub canonical URLs without breaking identity', async t => {
  const world = await compose(t, { issues: [issue(1, { timeline: [crossReferenced(10)] })], pulls: [pull(10, { body: 'Fixes #1' })] });
  const mixed = { ...worldScope, repository: 'Acme/Project' };
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const listed = await createIssueTracker({ github, scopes: [mixed] }).listCandidates(mixed);
  assert.equal(listed.kind, 'observed');
  assert.deepEqual(listed.kind === 'observed' && listed.candidates.map(ticket => ticket.issueId), [7001]);
  const found = issueOf(await createCodeRepository({ github }).findPublication({ repo: mixed, issueNumbers: [1], knownBranches: [] }), 1);
  assert.deepEqual(found?.completeness === 'complete' && found.candidates.map(candidate => [candidate.number, candidate.association]), [
    [10, ['closing-reference', 'cross-reference']],
  ]);
});

test('readEnvironmentDeclaration with a commit reads the declaration AT that commit, without reading the tip of the base', async t => {
  const started = 'c'.repeat(40);
  const world = await compose(t, {
    issues: [],
    pulls: [],
    refs: { main: 'a'.repeat(40) },
    factoryDirectoriesAt: { 'acme/project': { [started]: { Dockerfile: 'FROM docker.io/library/debian:trixie-slim\n' } } },
  });
  const listed = await world.repository.readEnvironmentDeclaration!({ repo: worldScope, base: 'main', commit: started });
  assert.equal(listed.kind, 'listed');
  assert.equal('commit' in listed && listed.commit, started);
  assert.deepEqual(listed.kind === 'listed' && listed.entries.map(entry => Buffer.from(entry.content!, 'base64').toString()), [
    'FROM docker.io/library/debian:trixie-slim\n',
  ]);
  const endpoints = (await world.trace()).map(entry => entry.endpoint);
  assert.ok(!endpoints.some(endpoint => endpoint.includes('/git/matching-refs/')), 'no read of the tip of the base');
  assert.ok(endpoints.some(endpoint => endpoint.endsWith(`/contents/.factory/Dockerfile?ref=${started}`)));
  const invalid = await world.repository.readEnvironmentDeclaration!({ repo: worldScope, base: 'main', commit: 'not a commit' });
  assert.equal(invalid.kind === 'unavailable' && invalid.code, 'INVALID_COMMIT');
});

test('the .factory/ directory is read at the base tip commit through the narrow Contents grant, every file with its content and hash', async t => {
  const dockerfile = 'FROM debian:bookworm\nCOPY setup/install.sh /tmp/\n';
  const install = '#!/bin/sh\napt-get install -y git\n';
  const fixture = await githubWorld(
    t,
    {
      issues: [],
      pulls: [],
      refs: { main: 'a'.repeat(40) },
      factoryDirectories: { 'acme/project': { Dockerfile: dockerfile, 'setup/install.sh': install } },
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const read = await createCodeRepository({ github }).readEnvironmentDeclaration!({ repo: worldScope, base: 'main' });
  const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
  assert.deepEqual(read.kind === 'listed' && [read.commit, read.entries], [
    'a'.repeat(40),
    [
      { path: 'Dockerfile', type: 'file', size: dockerfile.length, content: Buffer.from(dockerfile).toString('base64'), sha256: sha256(dockerfile) },
      { path: 'setup/install.sh', type: 'file', size: install.length, content: Buffer.from(install).toString('base64'), sha256: sha256(install) },
    ],
  ]);
  const reads = (await fixture.trace()).filter(entry => entry.endpoint.includes('/contents/')).map(entry => entry.endpoint);
  assert.ok(reads.length > 0 && reads.every(endpoint => endpoint.endsWith(`?ref=${'a'.repeat(40)}`)), 'only the pinned commit, never a moving branch name');
});

test('an absent .factory/ is missing, a transport failure is never absence; symlinks and submodules are reported as such; a directory past the bounds is not downloaded', async t => {
  const read = async (directory: NonNullable<World['factoryDirectories']>) => {
    const fixture = await githubWorld(t, { issues: [], pulls: [], factoryDirectories: directory }, 'world', { inProcess: true });
    const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
    const observed = await createCodeRepository({ github }).readEnvironmentDeclaration!({ repo: worldScope, base: 'main' });
    return { observed, contents: (await fixture.trace()).filter(entry => entry.endpoint.includes('/contents/')).length };
  };
  const { observedAt: _observedAt, ...absent } = (await read({ 'acme/project': null })).observed;
  assert.deepEqual(absent, { kind: 'missing', commit: 'b'.repeat(40) });
  const failing = await githubWorld(t, { issues: [], pulls: [], faults: { '/contents/': { status: 503 } } }, 'world', { inProcess: true });
  const failingAccess = createGitHubAccess({ root: failing.root, gh: failing.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  assert.equal((await createCodeRepository({ github: failingAccess }).readEnvironmentDeclaration!({ repo: worldScope, base: 'main' })).kind, 'unavailable');
  const odd = (await read({ 'acme/project': { Dockerfile: 'FROM alpine\n', link: { symlink: '../secrets' }, vendor: { submodule: true } } })).observed;
  assert.deepEqual(odd.kind === 'listed' && odd.entries.map(entry => [entry.path, entry.type]), [
    ['Dockerfile', 'file'],
    ['link', 'symlink'],
    ['vendor', 'other'],
  ]);
  const large = await read({ 'acme/project': Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`f${index}`, 'x'])) });
  assert.equal(large.observed.kind === 'listed' && large.observed.entries.length, 70);
  assert.equal(large.contents, 1, 'one listing, no file content fetched');
});

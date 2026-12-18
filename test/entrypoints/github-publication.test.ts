import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, issue, pull, worldScope } from './github-world-fixture.js';

// Ticket 14, adapter level: real issuer, transport and CodeRepository adapter; gh/GitHub (and App HTTPS) substituted by the local world
// fixture. NOT evidence of the real GitHub boundary (that is the one-shot real recipe).
const project = { repository: 'acme/project', installationId: 2, workflows: false };
const branch = 'factory/3-0b9c6a52';
const head = 'd'.repeat(40);
const marker = '<!-- software-factory:work:0b9c6a52-3d3e-4c8f-9a51-000000000001 -->';

test('AC2/AC6: discovery reports the own branch tip and each correlated pull request with head commit, base, draft flag and body', async t => {
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [
        pull(4, {
          head: { ref: branch, sha: head, repo: { id: 3 } },
          draft: true,
          body: `${marker}\nCloses #3`,
          user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
        }),
      ],
      refs: { [branch]: head, [`${branch}-other`]: 'e'.repeat(40) },
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const observed = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch] });
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.branches, { [branch]: { state: 'present', sha: head } }, 'the exact ref only, never a prefix match');
  const issue3 = observed.issues['3']!;
  assert.equal(issue3.completeness, 'complete');
  if (issue3.completeness !== 'complete') return;
  assert.deepEqual(
    issue3.candidates.map(item => [item.number, item.headSha, item.baseRef, item.draft, item.association, item.author.type]),
    [[4, head, 'main', true, ['closing-reference', 'known-branch'], 'Bot']],
  );
  assert.ok(issue3.candidates[0]!.body!.startsWith(marker));
  const reads = (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('access_tokens')).map(entry => entry.permissions);
  assert.ok(
    reads.some(item => JSON.stringify(item) === JSON.stringify({ metadata: 'read', contents: 'read', pull_requests: 'read', administration: 'read' })),
    'refs/rules read with Contents R and Administration R (rulesets), never a write',
  );
  assert.ok(
    reads.every(item => !Object.values(item ?? {}).includes('write')),
    'discovery never holds a write grant',
  );
  // An absent own branch is proven only by a complete read; a failed ref read is unknown, never absence. Admission reads no refs.
  const absent = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: ['factory/3-gone'] });
  assert.ok(absent.kind === 'observed' && absent.branches['factory/3-gone']?.state === 'absent');
  await world.update(value => {
    value.faults = { 'matching-refs': { status: 502 } };
  });
  const unknown = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch] });
  assert.ok(unknown.kind === 'observed' && unknown.branches[branch]!.state === 'unknown');
  assert.doesNotMatch(JSON.stringify(unknown), /synthetic-installation-secret/);
  const admission = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [] });
  assert.ok(admission.kind === 'observed' && Object.keys(admission.branches).length === 0, 'admission reads no refs');
});

test('a branch-only correlation reads the own refs and pull requests of the known branch, never an issue timeline; an empty one is refused', async t => {
  const own = 'factory/jira-81017-0b9c6a52';
  const app = { id: 41898282, login: 'factory-app[bot]', type: 'Bot' };
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      refs: { [own]: head },
      pulls: [
        pull(4, {
          head: { ref: own, sha: head, repo: { id: 3 } },
          draft: true,
          body: `${marker}\nJira Card PAG-42: https://equipe.atlassian.net/browse/PAG-42`,
          user: app,
        }),
        // A human pull request naming the Card on another branch is not on the own branch: never reported as a candidate.
        pull(5, { head: { ref: 'feature/pag-42', sha: 'e'.repeat(40), repo: { id: 3 } }, body: 'Fixes PAG-42', user: { id: 7, login: 'ana', type: 'User' } }),
        // A fork with the same branch name is another repository.
        pull(6, { head: { ref: own, sha: 'f'.repeat(40), repo: { id: 99 } }, body: marker, user: app }),
      ],
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const read = await repository.findPublication({ repo: worldScope, issueNumbers: [], knownBranches: [own] });
  assert.ok(read.kind === 'observed');
  if (read.kind !== 'observed') return;
  assert.deepEqual([read.issues, read.branches[own]], [{}, { state: 'present', sha: head }]);
  assert.deepEqual(Object.keys(read.branchCandidates ?? {}), [own]);
  assert.deepEqual(
    read.branchCandidates![own]!.map(item => [item.number, item.headSha, item.association, item.author.login]),
    [[4, head, ['known-branch'], 'factory-app[bot]']],
  );
  assert.deepEqual(
    (await world.trace()).filter(entry => /\/issues\//.test(entry.endpoint)),
    [],
    'no issue (timeline) read',
  );
  await assert.rejects(repository.findPublication({ repo: worldScope, issueNumbers: [], knownBranches: [] }), /INVALID_PUBLICATION_CORRELATION/);
});

test('review MED 3: the Factory App bot identity is pinned from GET /app (slug) and the bot user read with an installation token', async t => {
  const world = await githubWorld(t, { issues: [issue(3)], pulls: [] }, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  assert.deepEqual(await github.appIdentity(project), { login: 'factory-app[bot]', id: 41898282 });
  const reads = (await world.trace()).filter(entry => entry.endpoint.startsWith('/users/'));
  assert.deepEqual(
    reads.map(entry => [entry.endpoint, entry.credential]),
    [['/users/factory-app%5Bbot%5D', 'installation']],
  );
  await world.update(value => {
    value.appSlug = 'renamed';
  });
  const renamed = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  assert.deepEqual(await renamed.appIdentity(project), { login: 'renamed[bot]', id: 41898282 }, 'the slug of THIS App is used');
});

test('the activity of a busy trunk is its newest page, read whole despite the cursor GitHub pages it by: the merges since the snapshot are all in it', async t => {
  const tip = (n: number) => n.toString(16).padStart(40, '0');
  // Newest first: 101 operator merges, the trunk now at the newest one.
  const merges = Array.from({ length: 101 }, (_, index) => ({
    before: tip(index + 1),
    after: tip(index),
    activity_type: 'pr_merge',
    timestamp: 'x',
    actor: { login: 'operator-one', id: 77 },
  }));
  const world = await githubWorld(
    t,
    { issues: [issue(3)], pulls: [], refs: { main: tip(0), [branch]: head }, activity: { 'refs/heads/main': merges } },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const since = { 'refs/heads/main': tip(3), [`refs/heads/${branch}`]: head };
  const read = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], refs: true, refsSince: since });
  const activity = read.kind === 'observed' ? read.refActivity?.['refs/heads/main'] : undefined;
  assert.ok(activity?.state === 'complete', 'a cursor to a next page is not a failed read');
  assert.deepEqual(
    [activity.truncated, activity.entries.length, activity.entries.slice(0, 3).map(entry => [entry.type, entry.actor?.login, entry.before, entry.after])],
    [
      true,
      100,
      [
        ['pr_merge', 'operator-one', tip(1), tip(0)],
        ['pr_merge', 'operator-one', tip(2), tip(1)],
        ['pr_merge', 'operator-one', tip(3), tip(2)],
      ],
    ],
  );
  assert.deepEqual(
    (await world.trace()).map(entry => entry.endpoint).filter(endpoint => endpoint.includes('/activity')),
    ['/repos/acme/project/activity?ref=refs%2Fheads%2Fmain&per_page=100&page=1'],
    'the next page is never read',
  );
});

test('the push activity of every changed ref is read up to the reading limit of one pass, and the refs Control explains are left out of it', async t => {
  const tip = (n: number) => n.toString(16).padStart(40, '0');
  const names = Array.from({ length: 33 }, (_, index) => `people-${String(index + 1).padStart(2, '0')}`);
  const push = (before: string, after: string) => ({ before, after, activity_type: 'push', timestamp: 'x', actor: { login: 'operator-one', id: 77 } });
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [],
      refs: { [branch]: head, ...Object.fromEntries(names.map((name, index) => [name, tip(index + 1)])) },
      activity: Object.fromEntries(names.map((name, index) => [`refs/heads/${name}`, [push(tip(0), tip(index + 1))]])),
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const since = { [`refs/heads/${branch}`]: head, 'refs/heads/main': 'b'.repeat(40) };
  const started = (await world.trace()).length;
  const read = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], refs: true, refsSince: since });
  assert.ok(read.kind === 'observed');
  if (read.kind !== 'observed') return;
  assert.deepEqual(
    [Object.keys(read.refActivity ?? {}).length, read.refActivity?.['refs/heads/people-20']?.state, read.refActivity?.['refs/heads/people-33']],
    [32, 'complete', undefined],
    'the whole changed set up to the limit of one pass: past sixteen refs, and never the thirty-third',
  );
  assert.deepEqual(read.refActivityIncomplete, { read: 32, total: 33 }, 'the read that stopped says how far it went');
  const askedFrom = async (from: number) =>
    (await world.trace())
      .slice(from)
      .map(entry => entry.endpoint)
      .filter(endpoint => endpoint.includes('/activity'));
  assert.equal((await askedFrom(started)).length, 32, 'one activity read per changed ref that was read, and never one more');

  // The refs Control's own records already explain are neither read nor counted: they never use up a reading of the pass.
  await world.update(value => {
    value.refs = { ...value.refs, 'people-34': tip(34) };
  });
  const secondStart = (await world.trace()).length;
  const explained = await repository.findPublication({
    repo: worldScope,
    issueNumbers: [3],
    knownBranches: [branch],
    refs: true,
    refsSince: since,
    refsExplained: [
      { ref: 'refs/heads/people-01', tips: [tip(1)] },
      { ref: 'refs/heads/people-33', tips: [tip(33)] },
      { ref: 'refs/heads/people-34', tips: [tip(34)] },
    ],
  });
  assert.ok(explained.kind === 'observed');
  if (explained.kind !== 'observed') return;
  assert.deepEqual(
    [Object.keys(explained.refActivity ?? {}).length, explained.refActivityIncomplete, explained.refActivity?.['refs/heads/people-01']],
    [31, undefined, undefined],
    'the explained refs are left out of the set the pass reads',
  );
  const explainedReads = await askedFrom(secondStart);
  assert.deepEqual(
    [explainedReads.length, explainedReads.some(endpoint => /people-(01|33|34)/.test(endpoint))],
    [31, false],
    'no activity is read of a ref Control explains',
  );
});

test('review MED 4: discovery lists every branch and tag tip and reports whether the base requires PRs without App bypass', async t => {
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [],
      refs: { [branch]: head },
      tags: { v1: 'e'.repeat(40) },
      branchRules: {
        main: [
          { type: 'pull_request', ruleset_id: 7 },
          { type: 'deletion', ruleset_id: 7 },
        ],
      },
      rulesets: { 7: { enforcement: 'active', current_user_can_bypass: 'never' } },
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const observed = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], refs: true, base: 'main' });
  assert.ok(observed.kind === 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.refs, {
    state: 'complete',
    refs: { 'refs/heads/main': 'b'.repeat(40), [`refs/heads/${branch}`]: head, 'refs/tags/v1': 'e'.repeat(40) },
  });
  assert.deepEqual(observed.baseProtection, { state: 'pull-request-required', sources: ['ruleset:7'] });
  // With the request's snapshot: who moved each ref that changed since it, other than the known branches.
  const deletion = {
    before: '1'.repeat(40),
    after: '0'.repeat(40),
    activity_type: 'branch_deletion',
    timestamp: 'x',
    actor: { login: 'operator-one', id: 77 },
  };
  await world.update(value => {
    value.activity = { 'refs/heads/gone': [deletion] };
  });
  const since = { 'refs/heads/main': 'b'.repeat(40), [`refs/heads/${branch}`]: 'e'.repeat(40), 'refs/heads/gone': '1'.repeat(40) };
  const started = (await world.trace()).length;
  const moved = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], refs: true, refsSince: since });
  assert.ok(moved.kind === 'observed');
  assert.deepEqual(moved.refActivity, {
    'refs/heads/gone': {
      state: 'complete',
      truncated: false,
      entries: [{ before: '1'.repeat(40), after: '0'.repeat(40), type: 'branch_deletion', actor: { login: 'operator-one', id: 77 }, at: 'x' }],
    },
    'refs/tags/v1': { state: 'complete', truncated: false, entries: [] },
  });
  assert.deepEqual(
    (await world.trace())
      .slice(started)
      .map(entry => entry.endpoint)
      .filter(endpoint => endpoint.includes('/activity')),
    ['/repos/acme/project/activity?ref=refs%2Fheads%2Fgone&per_page=100&page=1', '/repos/acme/project/activity?ref=refs%2Ftags%2Fv1&per_page=100&page=1'],
    'only the changed refs, never the unchanged base nor the own branch',
  );
  const unsnapped = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], refs: true });
  assert.equal(unsnapped.kind === 'observed' ? unsnapped.refActivity : 'unavailable', undefined, 'without a snapshot, no activity is read');
  await world.update(value => {
    value.branchRules = { main: [7, 9].map(ruleset_id => ({ type: 'pull_request', ruleset_id })) };
    value.rulesets = { 7: { enforcement: 1 as unknown as string }, 9: { enforcement: 'active', current_user_can_bypass: 'never' } };
  });
  const before = (await world.trace()).length;
  const invalid = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [], base: 'main' });
  assert.ok(invalid.kind === 'observed');
  assert.deepEqual(invalid.baseProtection, { state: 'unknown', code: 'INVALID_GITHUB_PAYLOAD' });
  const reads = (await world.trace()).slice(before).map(entry => entry.endpoint);
  assert.ok(
    reads.some(endpoint => endpoint.endsWith('/rulesets/7')) && !reads.some(endpoint => endpoint.endsWith('/rulesets/9') || endpoint.endsWith('/protection')),
    'an invalid ruleset ends the read before any further ruleset or the classic protection',
  );
  await world.update(value => {
    value.faults = { '/rules/branches/': { status: 502 }, 'matching-refs/tags': { status: 502 } };
  });
  const failed = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [], refs: true, base: 'main' });
  assert.ok(failed.kind === 'observed');
  assert.deepEqual([failed.refs?.state, failed.baseProtection?.state], ['unknown', 'unknown'], 'a failed listing is never a partial snapshot');
});

test('ticket 21: with `compareFrom` discovery reads the comparison of the Factory-known tip with the own branch tip (commits with linked accounts, files)', async t => {
  const human = '1'.repeat(40);
  const commit = (sha: string, author: { login: string; id: number } | null, name: string, message: string) => ({
    sha,
    author,
    commit: { author: { name }, message },
  });
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [],
      refs: { [branch]: human },
      checks: {
        compare: {
          [`${head}...${human}`]: {
            status: 'ahead',
            ahead_by: 2,
            behind_by: 0,
            total_commits: 2,
            commits: [
              commit('2'.repeat(40), { login: 'operator-one', id: 77 }, 'Operator', 'Fix wording\n\nlonger body'),
              commit(human, null, 'Unknown Person', 'Second edit'),
            ],
            files: [{ filename: 'docs/a.md' }],
          },
        },
      },
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const observed = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], compareFrom: head });
  assert.ok(observed.kind === 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.comparison, {
    state: 'complete',
    from: head,
    to: human,
    status: 'ahead',
    aheadBy: 2,
    behindBy: 0,
    files: ['docs/a.md'],
    truncated: false,
    commits: [
      { sha: '2'.repeat(40), author: { login: 'operator-one', id: 77 }, authorName: 'Operator', subject: 'Fix wording' },
      { sha: human, author: null, authorName: 'Unknown Person', subject: 'Second edit' },
    ],
  });
  const missing = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch], compareFrom: 'e'.repeat(40) });
  assert.ok(missing.kind === 'observed' && missing.comparison?.state === 'unknown', 'a failed comparison is unknown, never an empty difference');
});

// The pull request listing of a busy repository passes the 2 MiB a `gh` answer may have.
test('the listing asks the page size the caller gives, follows GitHub next and still refuses paging in the endpoint or a size outside 1..100', async t => {
  const world = await githubWorld(t, { issues: [], pulls: [1, 2, 3, 4, 5].map(number => pull(number)) }, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const listed = await github.read(worldScope, 'repository-read', session => session.list('/repos/acme/project/pulls?state=all', { perPage: 2 }));
  assert.ok(listed.ok);
  assert.equal(listed.value.length, 5);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/pulls')).map(entry => entry.endpoint),
    [
      '/repos/acme/project/pulls?state=all&per_page=2&page=1',
      '/repositories/3/pulls?state=all&per_page=2&page=2',
      '/repositories/3/pulls?state=all&per_page=2&page=3',
    ],
  );
  for (const [endpoint, perPage] of [
    ['/repos/acme/project/pulls?state=all&per_page=2', undefined],
    ['/repos/acme/project/pulls?state=all&page=2', 2],
    ['/repos/acme/project/pulls?state=all', 0],
    ['/repos/acme/project/pulls?state=all', 101],
    ['/repos/acme/project/pulls?state=all', 2.5],
  ] as const) {
    const refused = await github.read(worldScope, 'repository-read', session => session.list(endpoint, perPage === undefined ? {} : { perPage }));
    assert.ok(!refused.ok && refused.code === 'INVALID_ENDPOINT', `${endpoint} ${perPage}`);
  }
});

test("findPublication reads a known branch's pull requests in small pages", async t => {
  const world = await githubWorld(t, { issues: [issue(3)], pulls: [pull(4, { head: { ref: branch, repo: { id: 3 } } })] }, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  assert.equal((await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch] })).kind, 'observed');
  assert.ok((await world.trace()).some(entry => entry.endpoint === '/repos/acme/project/pulls?state=all&head=acme%3Afactory%2F3-0b9c6a52&per_page=30&page=1'));
});

// The 2 MiB limit is on the output of the gh process (the third-party binary the access starts): only the world's executable reaches it.
test('through the gh process, an answer above the gh limit has its own code, a failure without output stays transport', async t => {
  const world = await githubWorld(t, {
    issues: [issue(3)],
    pulls: [pull(4, { head: { ref: branch, repo: { id: 3 } }, body: 'x'.repeat(2.5 * 1024 * 1024) })],
  });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const large = await createCodeRepository({ github }).findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [branch] });
  assert.ok(large.kind === 'unavailable' && large.code === 'GITHUB_RESPONSE_TOO_LARGE', JSON.stringify(large).slice(0, 300));
  assert.match(large.nextStep, /GitHub answered/);
  // The fixture prints nothing for an endpoint it does not know: a failure without output.
  const silent = await github.read(worldScope, 'repository-read', session => session.get('/repos/acme/project/unknown'));
  assert.ok(!silent.ok && silent.code === 'GITHUB_TRANSPORT_UNAVAILABLE');
});

test('without association, findPublication reads the known branch tips while the pull request reads fail, and neither a pull request nor a timeline', async t => {
  const world = await githubWorld(
    t,
    {
      issues: [issue(3)],
      pulls: [pull(4)],
      refs: { main: 'a'.repeat(40), [branch]: head },
      faults: { '/pulls': { status: 502 } },
    },
    'world',
    { inProcess: true },
  );
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const read = await createCodeRepository({ github }).findPublication({
    repo: worldScope,
    issueNumbers: [],
    knownBranches: [branch, 'main'],
    association: false,
  });
  assert.ok(read.kind === 'observed', JSON.stringify(read));
  assert.deepEqual(read.branches, { [branch]: { state: 'present', sha: head }, main: { state: 'present', sha: 'a'.repeat(40) } });
  assert.deepEqual([read.issues, read.branchCandidates], [{}, undefined]);
  assert.ok(!(await world.trace()).some(entry => /\/pulls|\/timeline/.test(entry.endpoint)));
});

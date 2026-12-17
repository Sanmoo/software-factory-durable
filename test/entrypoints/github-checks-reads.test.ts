import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { checkRun, commitStatus, githubWorld, pull, worldScope, type ChecksWorld, type World } from './github-world-fixture.js';

// Ticket 15 adapter level (I with a substituted boundary): the real CodeRepository adapter, GitHub access, gh transport, pagination and
// rate limiting; only gh/GitHub (and the App HTTPS endpoints) are replaced by the local world fixture. Not evidence of real GitHub.
const head = 'd'.repeat(40),
  tip = 'b'.repeat(40);
const own = pull(7, {
  head: { ref: 'factory/3-abcdef12', repo: { id: 3 } },
  user: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
  body: '<!-- software-factory:work:x -->',
});
const checksWorld = (overrides: Partial<ChecksWorld> = {}): ChecksWorld => ({
  details: { 7: { head_sha: head, mergeable: null, mergeable_state: 'unknown', rebaseable: false, merge_commit_sha: 'e'.repeat(40) } },
  branches: {
    main: {
      sha: tip,
      protected: true,
      protection: {
        enabled: true,
        required_status_checks: { enforcement_level: 'everyone', contexts: ['build'], checks: [{ context: 'build', app_id: 15368 }] },
      },
    },
  },
  requiredStatusChecks: {
    main: {
      strict: true,
      contexts: ['build', 'legacy'],
      checks: [
        { context: 'build', app_id: 15368 },
        { context: 'legacy', app_id: null },
      ],
    },
  },
  rules: {
    main: [
      {
        type: 'required_status_checks',
        ruleset_source_type: 'Organization',
        ruleset_source: 'acme',
        ruleset_id: 11,
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [{ context: 'lint', integration_id: 15368 }, { context: 'ci/external' }],
        },
      },
      { type: 'workflows', ruleset_source_type: 'Repository', ruleset_source: 'acme/project', ruleset_id: 12, parameters: { workflows: [] } },
      {
        type: 'pull_request',
        ruleset_source_type: 'Repository',
        ruleset_source: 'acme/project',
        ruleset_id: 12,
        parameters: { required_approving_review_count: 1 },
      },
    ],
  },
  checkRuns: { [head]: [checkRun(1, 'build'), checkRun(2, 'build', { status: 'queued', conclusion: null }), checkRun(3, 'lint', { conclusion: 'skipped' })] },
  statuses: { [head]: [commitStatus(20, 'ci/external', 'pending'), commitStatus(19, 'ci/external', 'success')] },
  compare: { [`${tip}...${head}`]: { status: 'diverged', ahead_by: 2, behind_by: 1 } },
  ...overrides,
});

/** Classic protection exactly as `GET /repos/{o}/{r}/branches/{b}/protection` returns it (what the R-GH-CHECKS `classic` step creates). */
const classicPayload = {
  url: 'https://api.github.com/repos/acme/project/branches/main/protection',
  required_status_checks: {
    url: 'https://api.github.com/repos/acme/project/branches/main/protection/required_status_checks',
    strict: true,
    contexts: ['build'],
    contexts_url: 'https://api.github.com/repos/acme/project/branches/main/protection/required_status_checks/contexts',
    checks: [{ context: 'build', app_id: 15368 }],
  },
  required_signatures: { url: 'https://api.github.com/repos/acme/project/branches/main/protection/required_signatures', enabled: false },
  enforce_admins: { url: 'https://api.github.com/repos/acme/project/branches/main/protection/enforce_admins', enabled: false },
  required_linear_history: { enabled: false },
  allow_force_pushes: { enabled: false },
  allow_deletions: { enabled: false },
  block_creations: { enabled: false },
  required_conversation_resolution: { enabled: false },
  lock_branch: { enabled: false },
  allow_fork_syncing: { enabled: false },
};

async function compose(t: Parameters<typeof githubWorld>[0], world: Partial<World>) {
  // Classic protection exists in the default world (enabled: true): its full payload is served unless a test overrides it.
  const fixture = await githubWorld(t, { issues: [], pulls: [own], classicProtection: { main: classicPayload }, ...world });
  const github = createGitHubAccess({ root: fixture.root, executable: fixture.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, repository: createCodeRepository({ github }) };
}

test('AC1: one read of the own PR covers identity/head/base/test merge/tri-state mergeability, classic + rulesets, paginated check-runs and statuses', async t => {
  const world = await compose(t, { pageSize: 1, checks: checksWorld() });
  const observed = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.pullRequest, {
    pullRequestId: 9007,
    nodeId: 'PR_node7',
    number: 7,
    url: 'https://github.com/acme/project/pull/7',
    state: 'open',
    merged: false,
    draft: true,
    headRef: 'factory/3-abcdef12',
    headSha: head,
    headRepositoryId: 3,
    baseRef: 'main',
    baseSha: 'a'.repeat(40),
    mergeCommitSha: 'e'.repeat(40),
    mergeable: null,
    mergeableState: 'unknown',
    rebaseable: false,
    author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
    labels: [],
  });
  assert.deepEqual(observed.mergeSettings, { state: 'complete', value: { mergeCommit: true, squash: true, rebase: true } }, 'the repository settings');
  assert.deepEqual(observed.final.mergeSettings, observed.mergeSettings, 'read again at the end of the collection');
  assert.deepEqual(observed.baseTip, { state: 'complete', value: tip });
  assert.deepEqual(observed.classic, {
    state: 'complete',
    value: {
      kind: 'required',
      strict: true,
      enforcement: 'everyone',
      checks: [
        { context: 'build', integrationId: 15368 },
        { context: 'legacy', integrationId: null },
      ],
      settings: { lockBranch: false, requiredSignatures: false, requiredLinearHistory: false, pushRestrictions: false },
    },
  });
  assert.equal(observed.rules.state, 'complete');
  assert.deepEqual(
    observed.rules.state === 'complete' && observed.rules.value.map(rule => [rule.type, rule.ruleset.id, rule.ruleset.sourceType, rule.statusChecks ?? null]),
    [
      [
        'required_status_checks',
        11,
        'Organization',
        {
          strict: false,
          checks: [
            { context: 'lint', integrationId: 15368 },
            { context: 'ci/external', integrationId: null },
          ],
        },
      ],
      ['workflows', 12, 'Repository', null],
      ['pull_request', 12, 'Repository', null],
    ],
    'inherited (organization) and repository rules are all kept',
  );
  assert.deepEqual(
    observed.checkRuns.state === 'complete' &&
      observed.checkRuns.value.map(run => [run.id, run.name, run.status, run.conclusion, run.appId, run.checkSuiteId, run.headSha]),
    [
      [1, 'build', 'completed', 'success', 15368, 500, head],
      [2, 'build', 'queued', null, 15368, 500, head],
      [3, 'lint', 'completed', 'skipped', 15368, 500, head],
    ],
    'every page of every attempt',
  );
  assert.deepEqual(observed.statuses.state === 'complete' && observed.statuses.value.map(item => [item.id, item.context, item.state, item.creator?.login]), [
    [20, 'ci/external', 'pending', 'ci-bot[bot]'],
    [19, 'ci/external', 'success', 'ci-bot[bot]'],
  ]);
  assert.deepEqual(observed.comparison, { state: 'complete', value: { status: 'diverged', aheadBy: 2, behindBy: 1 } });
  assert.deepEqual(observed.recheck, { state: 'complete', value: { headSha: head, baseRef: 'main', state: 'open', merged: false } });
  assert.ok(observed.limitations.some(item => /not an atomic/.test(item)));
  const trace = await world.trace();
  const operational = trace.filter(entry => entry.credential === 'installation');
  assert.ok(operational.length > 0 && operational.every(entry => entry.method === 'GET'), 'read-only: every installation request is a GET');
  const issued = trace.filter(entry => entry.endpoint.endsWith('/access_tokens'));
  assert.deepEqual(
    issued.map(entry => entry.permissions),
    [
      { metadata: 'read', contents: 'read', pull_requests: 'read', checks: 'read', statuses: 'read', administration: 'read' },
      { metadata: 'read', contents: 'write' },
    ],
    'two reduced grants, each issued once and reused: the read-only one and the one the repository merge methods need',
  );
  assert.ok(
    trace.some(entry => entry.endpoint.includes('/check-runs?filter=all&per_page=100&page=2')),
    'object-wrapped pages are followed',
  );
  assert.doesNotMatch(JSON.stringify(observed), /synthetic-installation-secret/);
});

test('the merge settings of the repository are read with the requirements, and a payload without them is unknown, never false', async t => {
  const served = await compose(t, { checks: checksWorld(), mergeSettings: { allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: true } });
  const read = await served.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(read.kind === 'observed');
  assert.deepEqual(read.mergeSettings, { state: 'complete', value: { mergeCommit: false, squash: false, rebase: true } });
  assert.deepEqual(read.final.mergeSettings, read.mergeSettings);
  const unserved = await compose(t, { checks: checksWorld(), mergeSettings: null });
  const absent = await unserved.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(absent.kind === 'observed');
  assert.deepEqual(
    [absent.mergeSettings.state, absent.mergeSettings.state === 'unknown' && absent.mergeSettings.code],
    ['unknown', 'INVALID_GITHUB_PAYLOAD'],
    'a field GitHub did not return is unknown: no method becomes allowed by its absence',
  );
  const trace = await served.trace();
  assert.ok(
    trace.filter(entry => entry.credential === 'installation' && entry.endpoint === '/repos/acme/project' && entry.method === 'GET').length >= 1,
    'the settings come from the repository read',
  );
  const settings = trace
    .filter(entry => entry.endpoint.endsWith('/access_tokens'))
    .filter(entry => JSON.stringify(entry.permissions) === JSON.stringify({ metadata: 'read', contents: 'write' }));
  assert.equal(settings.length, 1, 'the repository settings are read under a grant of their own, never the read-only one');
  const grant = (settings[0] as { sequence?: number }).sequence;
  const used = trace.filter(entry => (entry as { grant?: number }).grant === grant);
  assert.ok(
    used.length >= 1 && used.every(entry => entry.method === 'GET' && entry.endpoint === '/repos/acme/project'),
    'that grant sends GETs of the repository read, and nothing else',
  );
});

// The regression these tests did not catch: the read once asked a grant GitHub serves the repository WITHOUT `allow_*_merge`, so every
// evaluation saw unknown methods and no Work could become ready. The double now answers as GitHub does, so asking the wrong grant fails.
test('the double serves the repository merge methods only to a grant with contents:write, so asking the read-only grant fails', async t => {
  const world = await compose(t, { checks: checksWorld() });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const readOnly = await github.read(worldScope, 'checks-read', async session => (await session.get('/repos/acme/project')) as object);
  assert.ok(readOnly.ok);
  assert.deepEqual(
    ['allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge'].filter(field => field in readOnly.value),
    [],
    'a read-only grant gets the repository without the merge methods',
  );
  const writes = await github.read(worldScope, 'merge-settings-read', async session => (await session.get('/repos/acme/project')) as object);
  assert.ok(writes.ok);
  assert.deepEqual(
    ['allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge'].filter(field => field in writes.value),
    ['allow_merge_commit', 'allow_squash_merge', 'allow_rebase_merge'],
    'the merge-settings grant gets them, so the read that asks it can never stay unknown by permission',
  );
});

test('AC1/AC2: a truncated check-run listing, a hidden rule set or protection and a missing branch are unknown, never an empty requirement or result', async t => {
  const world = await compose(t, {
    pageSize: 1,
    checks: checksWorld({ checkRunsTotalOffset: 1, requiredStatusChecks: {} }),
    faults: { '/rules/branches/': { status: 404 } },
  });
  const observed = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(observed.kind === 'observed');
  assert.deepEqual([observed.checkRuns.state, observed.checkRuns.state === 'unknown' && observed.checkRuns.code], ['unknown', 'INCOMPLETE_GITHUB_QUERY']);
  assert.deepEqual([observed.rules.state, observed.rules.state === 'unknown' && observed.rules.code], ['unknown', 'GITHUB_NOT_FOUND_OR_HIDDEN']);
  assert.deepEqual(
    [observed.classic.state, observed.classic.state === 'unknown' && observed.classic.code],
    ['unknown', 'GITHUB_NOT_FOUND_OR_HIDDEN'],
    'enforced classic checks whose detail is hidden are unknown',
  );
  assert.equal(observed.statuses.state, 'complete');
});

test('denied access to the base branch never proves an unprotected base', async t => {
  const denied = await compose(t, { checks: checksWorld(), faults: { '/branches/main': { status: 403 } } });
  const d = await denied.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(d.kind === 'observed');
  assert.deepEqual([d.baseTip.state, d.classic.state, d.comparison], ['unknown', 'unknown', null]);
});

test('a hidden full classic protection never proves its settings absent', async t => {
  const hidden = await compose(t, { checks: checksWorld(), classicProtection: {} });
  const c = await hidden.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(c.kind === 'observed');
  assert.equal(c.classic.state, 'unknown', 'a 404/denied full protection read never proves the settings absent');
  assert.ok((await hidden.trace()).some(entry => entry.endpoint.endsWith('/branches/main/protection') && entry.method === 'GET'));
});

test('AC7: the re-read after the collection exposes a push during it; an unreadable pull request is unavailable', async t => {
  const moved = await compose(t, { checks: checksWorld({ details: { 7: { head_sha: head, change: { afterReads: 2, head_sha: 'f'.repeat(40) } } } }) });
  const observed = await moved.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(observed.kind === 'observed');
  assert.equal(observed.pullRequest.headSha, head);
  assert.deepEqual(observed.recheck.state === 'complete' && observed.recheck.value.headSha, 'f'.repeat(40));
  const missing = await compose(t, { checks: checksWorld() });
  const absent = await missing.repository.readPullRequest({ repo: worldScope, number: 8 });
  assert.deepEqual([absent.kind, absent.kind === 'unavailable' && absent.code], ['unavailable', 'GITHUB_NOT_FOUND_OR_HIDDEN']);
});

test('AC1: a rate limit in the middle of the collection leaves the remaining reads unknown and sends nothing more', async t => {
  const world = await compose(t, { checks: checksWorld(), faults: { '/check-runs': { status: 429, headers: { 'retry-after': '90' } } } });
  const observed = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(observed.kind === 'observed');
  assert.deepEqual([observed.checkRuns.state, observed.checkRuns.state === 'unknown' && observed.checkRuns.code], ['unknown', 'GITHUB_RATE_LIMITED']);
  assert.deepEqual([observed.statuses.state, observed.statuses.state === 'unknown' && observed.statuses.code], ['unknown', 'GITHUB_RATE_LIMITED']);
  assert.equal(observed.recheck.state, 'unknown');
  const trace = await world.trace();
  assert.equal(trace.filter(entry => entry.endpoint.includes('/statuses')).length, 0, 'no request while the window is open');
});

test('review MED 2: a light read of an unchanged head reads only the PR; a moved head gets the full collection', async t => {
  const world = await compose(t, { checks: checksWorld() });
  const light = await world.repository.readPullRequest({ repo: worldScope, number: 7, unless: { headSha: head, baseRef: 'main' } });
  assert.deepEqual([light.kind, light.kind === 'unchanged' && light.headSha], ['unchanged', head]);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.credential === 'installation' && entry.endpoint !== '/repos/acme/project').map(entry => entry.endpoint),
    ['/repos/acme/project/pulls/7'],
    'one GET',
  );
  const full = await world.repository.readPullRequest({ repo: worldScope, number: 7, unless: { headSha: 'f'.repeat(40), baseRef: 'main' } });
  assert.equal(full.kind, 'observed');
});

test('spec §9.2 step 6: requirements are read at the start and again at the end of the collection', async t => {
  const world = await compose(t, { checks: checksWorld({ rulesChange: { afterReads: 2, rules: { main: [] } } }) });
  const observed = await world.repository.readPullRequest({ repo: worldScope, number: 7 });
  assert.ok(observed.kind === 'observed');
  assert.deepEqual(
    [observed.rules.state === 'complete' && observed.rules.value.length, observed.final.rules.state === 'complete' && observed.final.rules.value.length],
    [3, 0],
  );
  assert.deepEqual(observed.final.baseTip, { state: 'complete', value: tip });
});

test("a stacked pull request reads the trunk's rules and its Base branch's tip, compared with its head", async t => {
  const baseBranch = 'factory/960-34c88f9e',
    baseTip = '9'.repeat(40);
  const world = checksWorld({
    details: { 7: { head_sha: head, base_ref: baseBranch, mergeable: false, mergeable_state: 'dirty', merge_commit_sha: null } },
    compare: { [`${baseTip}...${head}`]: { status: 'diverged', ahead_by: 2, behind_by: 3 } },
  });
  world.branches = { ...world.branches, [baseBranch]: { sha: baseTip, protected: false } };
  const composed = await compose(t, { checks: world });
  const observed = await composed.repository.readPullRequest({ repo: worldScope, number: 7, requirementsBase: 'main' });
  assert.ok(observed.kind === 'observed');
  assert.equal(observed.pullRequest.baseRef, baseBranch);
  assert.deepEqual(
    [observed.baseTip, observed.final.baseTip],
    [
      { state: 'complete', value: baseTip },
      { state: 'complete', value: baseTip },
    ],
    "the Base branch's tip, not the trunk's",
  );
  assert.deepEqual(observed.comparison, { state: 'complete', value: { status: 'diverged', aheadBy: 2, behindBy: 3 } }, 'compared with the Base tip');
  assert.equal(observed.classic.state === 'complete' && observed.classic.value.kind, 'required', "the trunk's classic protection");
  assert.equal(observed.rules.state === 'complete' && observed.rules.value.length, 3, "the trunk's rules");
  const endpoints = (await composed.trace()).map(entry => entry.endpoint);
  assert.ok(
    !endpoints.some(endpoint => endpoint.includes(`rules/branches/${baseBranch}`) || endpoint.includes(`${baseBranch}/protection`)),
    'no rule of the Base branch is read',
  );
});

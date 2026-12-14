import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { deliveryScope, deliveryWorld, mergeSha, ownPull, ownSha } from './github-delivery-fixture.js';

// Ticket 17 adapter evidence (synthetic GitHub executable; real issuer, gh transport parsing, adapters). Not proof of the real GitHub boundary.
const selection = {
  repo: deliveryScope,
  repositoryId: 3,
  branch: 'factory/3-abcdef12',
  base: 'main',
  expectedTip: ownSha,
  pullRequest: { number: 42, pullRequestId: 9042 },
};
const ref = { repo: deliveryScope, repositoryId: 3, number: 42, pullRequestId: 9042, nodeId: 'PR_own42', trunk: 'main' };
const adapter = (root: string, executable: string) =>
  createCodeRepository({ github: createGitHubAccess({ root, appId: 1, privateKeyFile: 'credentials/app.pem', executable }) });

test('readOwnMerge reports merge facts of the known own pull request under a read-only delivery grant', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha } });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.equal(observation.kind, 'observed');
  assert.deepEqual(observation.kind === 'observed' && observation.pullRequest, {
    pullRequestId: 9042,
    nodeId: 'PR_own42',
    number: 42,
    url: 'https://github.com/acme/project/pull/42',
    state: 'closed',
    draft: false,
    merged: true,
    mergedAt: '2026-11-14T12:00:00Z',
    mergeCommitSha: mergeSha,
    mergeCommitOrigin: { from: 'merged-event' },
    headRef: 'factory/3-abcdef12',
    headSha: ownSha,
    headRepositoryId: 3,
    baseRef: 'main',
    baseRepositoryId: 3,
    trunkReach: null,
    reported: { mergeCommitSha: 'absent', merged: 'value' },
  });
  const trace = await world.trace();
  assert.deepEqual(
    trace.filter(entry => entry.endpoint.includes('/issues/42/events')).map(entry => [entry.method, entry.endpoint]),
    [['GET', '/repos/acme/project/issues/42/events?per_page=100&page=1']],
    'the merged event of the issue was read in the same session',
  );
  const grants = trace.filter(entry => entry.permissions);
  assert.deepEqual(
    grants.map(entry => entry.permissions),
    [{ metadata: 'read', contents: 'read', pull_requests: 'read' }],
    'no write permission for tracking',
  );
  await world.update(state => {
    state.faults = { '/pulls/42': 502 };
  });
  const failed = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.equal(failed.kind, 'unavailable', 'a failed read is never a merge or a closure');
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-installation-secret/);
});

test('a merge_commit_sha the pull request still carries is used as is, without reading the issue events', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull({ merge_commit_sha: mergeSha })], refs: { 'factory/3-abcdef12': ownSha } });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(
    observation.kind === 'observed' && [
      observation.pullRequest.mergeCommitSha,
      observation.pullRequest.mergeCommitOrigin,
      observation.pullRequest.reported.mergeCommitSha,
    ],
    [mergeSha, { from: 'pull-request' }, 'value'],
  );
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/issues/')),
    [],
    'no event read when the pull request answers',
  );
});

test('a failed read of the issue events keeps the merge, with no commit and the reason', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha } });
  await world.update(state => {
    state.faults = { '/events': 502 };
  });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.equal(observation.kind, 'observed', 'the delivery never becomes unavailable because of the merge commit');
  assert.deepEqual(
    observation.kind === 'observed' && [observation.pullRequest.merged, observation.pullRequest.mergeCommitSha, observation.pullRequest.mergeCommitOrigin],
    [true, null, { from: 'unread', reason: 'MERGE_EVENT_READ_FAILED:GITHUB_QUERY_FAILED' }],
  );
});

test('a complete read of the issue events without a merged commit records no commit and the reason', async t => {
  const world = await deliveryWorld(t, {
    pulls: [ownPull()],
    refs: { 'factory/3-abcdef12': ownSha },
    issueEvents: { 42: [{ id: 76001, node_id: 'MEE_1', event: 'closed', commit_id: null, created_at: '2026-11-14T12:00:00Z' }] },
  });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(observation.kind === 'observed' && [observation.pullRequest.mergeCommitSha, observation.pullRequest.mergeCommitOrigin], [
    null,
    { from: 'unread', reason: 'MERGE_EVENT_ABSENT' },
  ]);
});

test('the LAST merged event of the issue names the merge commit', async t => {
  const world = await deliveryWorld(t, {
    pulls: [ownPull()],
    refs: { 'factory/3-abcdef12': ownSha },
    issueEvents: {
      42: [
        { id: 76001, node_id: 'MEE_1', event: 'merged', commit_id: 'c'.repeat(40), created_at: '2026-11-14T11:00:00Z' },
        { id: 76002, node_id: 'MEE_2', event: 'labeled', commit_id: null, created_at: '2026-11-14T11:30:00Z' },
        { id: 76003, node_id: 'MEE_3', event: 'merged', commit_id: mergeSha, created_at: '2026-11-14T12:00:00Z' },
      ],
    },
  });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(observation.kind === 'observed' && [observation.pullRequest.mergeCommitSha, observation.pullRequest.mergeCommitOrigin], [
    mergeSha,
    { from: 'merged-event' },
  ]);
});

test('a merge recorded on the Base branch of a stack reports whether its merge commit reaches the trunk', async t => {
  const onStackBase = { ref: 'factory/1-a', repo: { id: 3 } };
  const world = await deliveryWorld(t, {
    pulls: [ownPull({ base: onStackBase })],
    refs: { 'factory/3-abcdef12': ownSha },
    comparisons: { [`main...${mergeSha}`]: { status: 'behind', ahead_by: 0, behind_by: 2, total_commits: 0, commits: [] } },
  });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(observation.kind === 'observed' && [observation.pullRequest.baseRef, observation.pullRequest.trunkReach], [
    'factory/1-a',
    { state: 'on-trunk' },
  ]);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/compare/')).map(entry => [entry.method, entry.endpoint]),
    [['GET', `/repos/acme/project/compare/main...${mergeSha}`]],
    'the trunk is compared with the merge commit in the same read',
  );
  await world.update(state => {
    state.comparisons = { [`main...${mergeSha}`]: { status: 'ahead', ahead_by: 2, behind_by: 0, total_commits: 2, commits: [] } };
  });
  const ahead = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(ahead.kind === 'observed' && ahead.pullRequest.trunkReach, { state: 'not-on-trunk' }, 'ahead of the trunk is no reach');
  await world.update(state => {
    state.faults = { '/compare/': 502 };
  });
  const failed = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.equal(failed.kind, 'observed', 'the merge itself stands when only the reach could not be read');
  assert.deepEqual(failed.kind === 'observed' && failed.pullRequest.trunkReach, { state: 'unread', code: 'TRUNK_COMPARE_READ_FAILED:GITHUB_QUERY_FAILED' });
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-installation-secret/);
});

test('a pull request merged into the trunk itself proves its reach by its base, reading no comparison', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha } });
  const observation = await adapter(world.root, world.executable).readOwnMerge!(ref);
  assert.deepEqual(observation.kind === 'observed' && observation.pullRequest.trunkReach, null);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/compare/')),
    [],
    'the trunk needs no comparison with itself',
  );
});

const restDeletes = (trace: { method: string; endpoint: string }[]) =>
  trace.filter(entry => entry.method === 'DELETE' && entry.endpoint.includes('/git/refs/'));
const atomic = (trace: { method: string; endpoint: string; body?: string }[]) =>
  trace.filter(entry => entry.method === 'POST' && entry.endpoint === '/graphql');

test('cleanupBranch deletes only the own merged branch ATOMICALLY (updateRefs beforeOid = own tip) under its OWN single-use Contents W grant', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha, main: 'c'.repeat(40), 'human/other': 'd'.repeat(40) } });
  // The base and an invalid selection are refused locally, with nothing issued or sent.
  const local = await adapter(world.root, world.executable).cleanupBranch!({ ...selection, branch: 'main' }, { effectId: 'x' });
  assert.deepEqual([local.outcome, local.code, local.revocation], ['refused', 'BASE_BRANCH_PROTECTED', 'not-issued']);
  assert.deepEqual(await world.trace(), [], 'nothing was issued or sent');
  const result = await adapter(world.root, world.executable).cleanupBranch!(selection, { effectId: 'effect-1' });
  assert.equal(result.outcome, 'removed');
  assert.equal(result.tip, ownSha);
  assert.equal(result.revocation, 'revoked');
  assert.deepEqual((await world.world()).refs, { main: 'c'.repeat(40), 'human/other': 'd'.repeat(40) }, 'base and foreign branches untouched');
  const trace = await world.trace();
  assert.deepEqual(
    trace.filter(entry => entry.permissions).map(entry => entry.permissions),
    [{ metadata: 'read', contents: 'write', pull_requests: 'read' }],
  );
  assert.deepEqual(restDeletes(trace), [], 'never a non-conditional REST DELETE');
  assert.deepEqual(
    atomic(trace).map(entry => JSON.parse(entry.body!)),
    [{ repositoryId: 'R_3', refUpdates: [{ name: 'refs/heads/factory/3-abcdef12', beforeOid: ownSha, afterOid: '0'.repeat(40), force: false }] }],
    'exactly one atomic conditional delete',
  );
  const order = trace.map(entry => entry.endpoint);
  assert.equal(
    order[order.indexOf('/graphql') - 1],
    '/repos/acme/project/git/matching-refs/heads/factory/3-abcdef12?per_page=100&page=1',
    'tip re-read immediately before it',
  );
  assert.ok(
    order.indexOf('/repos/acme/project/pulls?state=open&base=factory%2F3-abcdef12&per_page=100&page=1') < order.indexOf('/graphql'),
    'stacked PRs checked before it',
  );
  assert.equal((await world.revoked()).length, 1);
});

test('cleanupBranch proves absence only from a complete read and sends nothing', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { main: 'c'.repeat(40) } });
  const result = await adapter(world.root, world.executable).cleanupBranch!(selection, { effectId: 'effect-2' });
  assert.equal(result.outcome, 'absent');
  assert.deepEqual(atomic(await world.trace()), []);
  await world.update(state => {
    state.faults = { 'matching-refs': 502 };
  });
  const unknown = await adapter(world.root, world.executable).cleanupBranch!(selection, { effectId: 'effect-3' });
  assert.equal(unknown.outcome, 'failed', 'a failed read is never absence');
  assert.deepEqual(atomic(await world.trace()), []);
});

test('cleanupBranch refuses while an open pull request uses the branch as head, then as base: nothing deleted, the grant revoked', async t => {
  const open = { state: 'open' as const, merged: false, merged_at: null, merge_commit_sha: null };
  const refs = { 'factory/3-abcdef12': ownSha };
  const world = await deliveryWorld(t, {
    pulls: [
      ownPull(),
      ownPull({ id: 9043, node_id: 'PR_43', number: 43, ...open }),
      ownPull({
        id: 9044,
        node_id: 'PR_44',
        number: 44,
        ...open,
        head: { ref: 'human/stacked', sha: 'f'.repeat(40), repo: { id: 3 } },
        base: { ref: 'factory/3-abcdef12', repo: { id: 3 } },
      }),
    ],
    refs,
  });
  const repository = adapter(world.root, world.executable);
  const used = await repository.cleanupBranch!(selection, { effectId: 'effect-r' });
  assert.deepEqual([used.outcome, used.code], ['refused', 'BRANCH_IN_USE_BY_OPEN_PULL_REQUEST']);
  await world.update(state => {
    state.pulls = state.pulls.filter(pull => pull.number !== 43);
  });
  const stacked = await repository.cleanupBranch!(selection, { effectId: 'effect-s' });
  assert.deepEqual([stacked.outcome, stacked.code], ['refused', 'BRANCH_BASE_OF_OPEN_PULL_REQUEST']);
  assert.deepEqual((await world.world()).refs, refs);
  assert.equal((await world.revoked()).length, 2, 'the cleanup grant is revoked even when nothing is deleted');
});

test('a push racing the delete is protected by the atomic precondition: nothing deleted, refused with the new tip', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha }, raceTip: 'e'.repeat(40) });
  const result = await adapter(world.root, world.executable).cleanupBranch!(selection, { effectId: 'race' });
  assert.deepEqual([result.outcome, result.code, result.tip], ['refused', 'BRANCH_TIP_CHANGED', 'e'.repeat(40)]);
  assert.deepEqual((await world.world()).refs, { 'factory/3-abcdef12': 'e'.repeat(40) });
});

test('without an atomic conditional delete for this token the branch is KEPT (never deleted without a precondition)', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha }, graphqlUnavailable: true });
  const result = await adapter(world.root, world.executable).cleanupBranch!(selection, { effectId: 'kept' });
  assert.deepEqual([result.outcome, result.code], ['kept', 'ATOMIC_DELETE_UNAVAILABLE']);
  assert.match(result.nextStep, /kept: atomic delete unavailable/);
  assert.deepEqual((await world.world()).refs, { 'factory/3-abcdef12': ownSha });
  assert.deepEqual(restDeletes(await world.trace()), []);
});

test('cleanupBranch with a lost DELETE answer is indeterminate, then a later attempt revalidates and proves absence', async t => {
  const world = await deliveryWorld(t, { pulls: [ownPull()], refs: { 'factory/3-abcdef12': ownSha }, deleteTransportLost: true });
  const repository = adapter(world.root, world.executable);
  const first = await repository.cleanupBranch!(selection, { effectId: 'effect-4' });
  assert.equal(first.outcome, 'indeterminate');
  await world.update(state => {
    delete state.deleteTransportLost;
  });
  const second = await repository.cleanupBranch!(selection, { effectId: 'effect-5' });
  assert.equal(second.outcome, 'absent');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  branchOutcome,
  cleanupEligibility,
  cleanupNextStep,
  cleanupState,
  decideMergedContent,
  decideMerge,
  deliveryNextStep,
  mergedContentQuery,
  mergedWithProof,
  environmentOutcomes,
  explicitCancelledCleanup,
  explicitPending,
  markersOutcome,
  mergeExpectation,
  mergePlan,
  mergeReads,
  ownEnvironments,
  ownPullRequestOf,
  planCleanup,
  recoverLostIntents,
  retryable,
  selectPending,
} from '../../src/control/rules/delivery.js';
import type { CleanupResourceView, ExecutionView, OwnPullRequestFacts } from '../../src/control/types.js';

// Pure ticket 17 rules (spec §12.3): merge confirmation by own PR/cycle identity, cleanup eligibility, the owned plan and per-resource results.
const own = {
  pullRequestId: 9042,
  nodeId: 'PR_own42',
  number: 42,
  url: 'https://github.com/acme/project/pull/42',
  headRef: 'factory/3-abcdef12',
  base: 'main',
  heads: ['a'.repeat(40)],
};
const expect = { repositoryId: 3, branch: 'factory/3-abcdef12', base: 'main' };
const facts = (overrides: Partial<OwnPullRequestFacts> = {}): OwnPullRequestFacts => ({
  pullRequestId: 9042,
  nodeId: 'PR_own42',
  number: 42,
  url: own.url,
  state: 'closed',
  draft: false,
  merged: true,
  mergedAt: '2026-11-14T12:00:00Z',
  mergeCommitSha: 'b'.repeat(40),
  mergeCommitOrigin: { from: 'pull-request' },
  headRef: own.headRef,
  headSha: 'a'.repeat(40),
  headRepositoryId: 3,
  baseRef: 'main',
  baseRepositoryId: 3,
  trunkReach: null,
  reported: { mergeCommitSha: 'value', merged: 'value' },
  ...overrides,
});
const env = (n: number) => `env-${String(n).repeat(64)}`;
const execution = (id: string, overrides: Partial<ExecutionView> = {}): ExecutionView => ({
  executionId: id,
  invocationId: `i-${id}`,
  mode: 'initial',
  state: 'ended',
  slot: { held: false, capacity: 1, reservedAt: 'x', releasedAt: 'y' },
  admission: { attemptId: 'a', evaluationId: 'e', authorizationObservedAt: 'x', activationAttemptId: null, activationEvaluationId: null },
  dispatch: { intent: 'prepare-start-activate', phase: 'stopped', environment: env(1), boot: 'boot-1', updatedAt: 'x' },
  request: {
    ticket: 't',
    repository: 'acme/project',
    base: 'main',
    branch: own.headRef,
    baseCommit: null,
    checkout: null,
    promptSha256: null,
    skillPack: null,
    policies: {} as ExecutionView['request']['policies'],
  },
  credential: null,
  credentialIssuance: null,
  credentialRenewals: [],
  credentialLifecycle: { state: 'withdrawn', withdrawnAt: 'x', reason: 'ended', renewal: 'stopped', renewalStop: null, workerNotice: null },
  start: { receiptId: 'r', confirmedAt: 'x' },
  end: { at: 'x', outcome: 'completed', code: null, cessation: 'confirmed' },
  held: null,
  completion: { automatic: false, reason: 'x' },
  ...overrides,
});
const delivered = {
  result: 'delivered' as const,
  branch: own.headRef,
  repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
  delivery: { state: 'delivered' as const, merge: { headSha: 'a'.repeat(40) } },
  previousExecutions: [execution('e1')],
  execution: execution('e2', { dispatch: { ...execution('e2').dispatch, environment: env(1) } }),
};

test('own pull request identity comes only from the publication link (no link, no delivery)', () => {
  assert.equal(ownPullRequestOf({}), null);
  assert.equal(ownPullRequestOf({ publication: { pullRequest: null } as never }), null);
  assert.equal(ownPullRequestOf({ publication: { pullRequest: { number: 42 } } as never }), null, 'incomplete identity is not an identity');
  const { heads: _heads, ...link } = own;
  assert.equal(ownPullRequestOf({ publication: { pullRequest: { ...link } } as never }), null, 'no published head known: no own identity');
  assert.deepEqual(
    ownPullRequestOf({
      publication: {
        branch: own.headRef,
        base: 'main',
        linkedHeads: ['c'.repeat(40), 'not-a-sha'],
        pullRequest: { ...link, headSha: 'a'.repeat(40), state: 'open', merged: false },
      } as never,
    }),
    { ...own, heads: ['c'.repeat(40), 'a'.repeat(40)] },
  );
});

test('delivery requires a confirmed merge of the SAME own pull request; closure, open or another identity never deliver', () => {
  const merged = decideMerge(own, expect, facts());
  assert.equal(merged.outcome, 'merged');
  assert.deepEqual(merged.outcome === 'merged' && merged.merge, {
    mergedAt: '2026-11-14T12:00:00Z',
    mergeCommitSha: 'b'.repeat(40),
    mergeCommitOrigin: { from: 'pull-request' },
    headSha: 'a'.repeat(40),
    pullRequestId: 9042,
    number: 42,
    url: own.url,
    mergeCommitShaReport: 'value',
  });
  assert.deepEqual(decideMerge(own, expect, facts({ merged: false, mergedAt: null, mergeCommitSha: null })), {
    outcome: 'closed-unmerged',
    reasons: ['CLOSED_WITHOUT_MERGE'],
  });
  assert.deepEqual(decideMerge(own, expect, facts({ state: 'open', merged: false, mergedAt: null, mergeCommitSha: null })), { outcome: 'open', reasons: [] });
  assert.deepEqual(decideMerge(own, expect, facts({ pullRequestId: 1, nodeId: 'PR_x', headRef: 'human/x', baseRef: 'dev', headRepositoryId: 99 })), {
    outcome: 'identity-mismatch',
    reasons: ['PULL_REQUEST_ID_MISMATCH', 'PULL_REQUEST_NODE_MISMATCH', 'HEAD_BRANCH_MISMATCH', 'HEAD_REPOSITORY_MISMATCH', 'BASE_MISMATCH'],
  });
  assert.deepEqual(decideMerge(own, expect, facts({ mergedAt: null })), { outcome: 'merge-unconfirmed', reasons: ['MERGE_EVIDENCE_INCOMPLETE'] });
  assert.deepEqual(
    decideMerge(own, expect, facts({ mergeCommitSha: null })).outcome,
    'merged',
    'merged_at on the closed own PR is the merge evidence; the merge commit is recorded when reported',
  );
  const unread = decideMerge(own, expect, facts({ mergeCommitSha: null, mergeCommitOrigin: { from: 'unread', reason: 'MERGE_EVENT_ABSENT' } }));
  assert.deepEqual(
    unread.outcome === 'merged' && [unread.merge.mergeCommitSha, unread.merge.mergeCommitOrigin],
    [null, { from: 'unread', reason: 'MERGE_EVENT_ABSENT' }],
    'a commit nobody could read is delivered with its origin and reason',
  );
  assert.deepEqual(
    decideMerge(own, expect, facts({ headSha: 'e'.repeat(40) })),
    { outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] },
    'a merged head the Factory never published (third-party push) is not own content',
  );
  assert.deepEqual(
    decideMerge(own, { ...expect, branch: null }, facts()),
    { outcome: 'identity-mismatch', reasons: ['OWN_BRANCH_UNKNOWN'] },
    "the own branch comes from Control's record, never from the linked PR compared with itself",
  );
  assert.deepEqual(
    decideMerge(own, expect, facts({ baseRepositoryId: null })),
    { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] },
    'an unknown base repository is not accepted',
  );
});

test('cleanup is eligible only after merge and confirmed cessation of every Execution of the Work', () => {
  assert.deepEqual(cleanupEligibility(delivered, false), { eligible: true, reasons: [] });
  assert.deepEqual(cleanupEligibility({ ...delivered, result: 'open' }, false).reasons, ['NOT_DELIVERED']);
  assert.deepEqual(cleanupEligibility(delivered, true).reasons, ['ACTIVITY_RUNNING']);
  const unconfirmed = { ...delivered, execution: execution('e2', { end: { at: 'x', outcome: 'failure', code: 'WORK_DELIVERED', cessation: 'unconfirmed' } }) };
  assert.deepEqual(cleanupEligibility(unconfirmed, false).reasons, ['CESSATION_UNCONFIRMED:e2']);
  const held = { ...delivered, execution: execution('e2', { state: 'held', slot: { held: true, capacity: 1, reservedAt: 'x', releasedAt: null }, end: null }) };
  assert.deepEqual(cleanupEligibility(held, false).reasons, ['SLOT_HELD:e2', 'CESSATION_UNCONFIRMED:e2']);
  const neverBooted = {
    ...delivered,
    execution: execution('e2', { state: 'released', end: null, dispatch: { ...execution('e2').dispatch, environment: null, boot: null } }),
  };
  assert.deepEqual(cleanupEligibility(neverBooted, false), { eligible: true, reasons: [] }, 'a proven non-start has nothing to cease');
});

test("the plan names only the Work's own resources and lists base, shared cache, other Works and Docker as protected", () => {
  const plan = planCleanup(delivered, { repositoryConfigured: true });
  assert.deepEqual(
    plan.resources.map(item => [item.id, item.kind, item.target]),
    [
      [`environment:${env(1)}`, 'environment', `${env(1)}/root.qcow2`],
      [`checkout:${env(1)}`, 'checkout', `${env(1)}/workspace/checkout`],
      [`local-branch:${env(1)}`, 'local-branch', `${env(1)}/workspace/checkout:refs/heads/${own.headRef}`],
      [`temporaries:${env(1)}`, 'temporaries', `${env(1)}/artifacts + boot runtime directories`],
      [`remote-branch:${own.headRef}`, 'remote-branch', `acme/project:refs/heads/${own.headRef}`],
    ],
  );
  assert.deepEqual(
    plan.protected.map(item => item.reason),
    ['BASE_BRANCH', 'SHARED_FACTORY_CACHE', 'NOT_OWNED', 'NO_GLOBAL_DOCKER_CLEANUP', 'RETAINED_HISTORY'],
  );
  assert.equal(
    planCleanup({ ...delivered, branch: 'main' }, { repositoryConfigured: true }).resources.some(item => item.kind === 'remote-branch'),
    false,
    'base is never a cleanup target',
  );
  assert.equal(
    planCleanup(
      { ...delivered, execution: execution('e2', { dispatch: { ...execution('e2').dispatch, environment: 'env-../../x' } }) },
      { repositoryConfigured: true },
    ).resources.filter(item => item.kind === 'environment').length,
    1,
    'an invalid environment reference is never planned',
  );
});

test('Sandbox and branch results map to per-resource outcomes; a failed query is never absence', () => {
  assert.deepEqual(
    environmentOutcomes({
      status: 'success',
      resources: [
        { resource: 'disk', status: 'removed' },
        { resource: 'workspace', status: 'removed' },
        { resource: 'artifacts', status: 'removed' },
        { resource: 'runtime', status: 'absent' },
      ],
    }),
    {
      environment: { outcome: 'removed', code: null },
      checkout: { outcome: 'removed', code: null },
      'local-branch': { outcome: 'removed', code: null },
      temporaries: { outcome: 'removed', code: null },
    },
  );
  assert.deepEqual(
    environmentOutcomes({
      status: 'partial',
      code: 'ENVIRONMENT_REMOVAL_PARTIAL',
      resources: [
        { resource: 'disk', status: 'removed' },
        { resource: 'workspace', status: 'refused' },
        { resource: 'artifacts', status: 'removed' },
        { resource: 'runtime', status: 'failed' },
      ],
    }),
    {
      environment: { outcome: 'removed', code: null },
      checkout: { outcome: 'refused', code: 'ENVIRONMENT_REMOVAL_PARTIAL' },
      'local-branch': { outcome: 'refused', code: 'ENVIRONMENT_REMOVAL_PARTIAL' },
      temporaries: { outcome: 'failed', code: 'ENVIRONMENT_REMOVAL_PARTIAL' },
    },
  );
  assert.deepEqual(environmentOutcomes({ status: 'indeterminate', code: 'ENVIRONMENT_LIFECYCLE_BUSY', resources: [] }).environment, {
    outcome: 'indeterminate',
    code: 'ENVIRONMENT_LIFECYCLE_BUSY',
  });
  assert.deepEqual(environmentOutcomes({ status: 'failure', code: 'CLEANUP_WORK_MISMATCH', resources: [] }).checkout, {
    outcome: 'refused',
    code: 'CLEANUP_WORK_MISMATCH',
  });
  assert.deepEqual(
    branchOutcome({ outcome: 'failed', code: 'GITHUB_READ_FAILED', observedAt: 'x', tip: null, revocation: 'revoked', nextStep: '', effectId: 'e' }),
    { outcome: 'failed', code: 'GITHUB_READ_FAILED' },
  );
});

test('retries select only pending resources; a lost result is indeterminate, never success; state separates waiting/pending/complete', () => {
  const resource = (id: string, state: CleanupResourceView['state'], attempts: CleanupResourceView['attempts'] = []): CleanupResourceView => ({
    id,
    kind: 'environment',
    target: id,
    environment: null,
    ownership: 'own',
    state,
    attempts,
  });
  const resources = [
    resource('a', 'removed'),
    resource('b', 'absent'),
    resource('c', 'failed'),
    resource('d', 'indeterminate'),
    resource('e', 'pending'),
    resource('r', 'refused'),
    resource('k', 'kept'),
    resource('f', 'pending', [{ effectId: 'x', intentAt: 't', resultAt: null, outcome: 'intended', code: null }]),
  ];
  const recovered = recoverLostIntents(resources, 'now');
  assert.deepEqual(recovered.find(item => item.id === 'f')?.attempts.at(-1), {
    effectId: 'x',
    intentAt: 't',
    resultAt: 'now',
    outcome: 'indeterminate',
    code: 'RESULT_NOT_RECORDED',
  });
  assert.equal(recovered.find(item => item.id === 'f')?.state, 'indeterminate');
  assert.deepEqual(
    selectPending(recovered).map(item => item.id),
    ['c', 'd', 'e', 'f'],
    'refused/kept are never retried automatically (operator decision)',
  );
  assert.equal(cleanupState({ eligible: false, resources: recovered }), 'waiting');
  assert.equal(cleanupState({ eligible: true, resources: recovered }), 'pending');
  assert.equal(cleanupState({ eligible: true, resources: [resource('a', 'removed'), resource('b', 'absent')] }), 'complete');
  const merged = mergePlan(
    [resource('a', 'removed')],
    [
      { id: 'a', kind: 'environment', target: 'a', environment: null, ownership: 'own' },
      { id: 'z', kind: 'remote-branch', target: 'z', environment: null, ownership: 'own' },
    ],
  );
  assert.deepEqual(
    merged.map(item => [item.id, item.state]),
    [
      ['a', 'removed'],
      ['z', 'pending'],
    ],
    'a re-plan keeps concluded results and adds only new owned resources',
  );
});

test('each cycle reads a bounded number of own pull requests, least recently read first, and keeps watching closures a human may reopen', () => {
  const link = { publication: { branch: own.headRef, base: 'main', linkedHeads: [], pullRequest: { ...own, headSha: 'a'.repeat(40) } } as never };
  const work = (id: string, result: string, lastReadAt: string | null = null, last: string | null = null) => ({
    id,
    result,
    repository: { repository: 'acme/project' },
    ...link,
    delivery: { lastReadAt, observations: last ? [{ outcome: last }] : [] },
  });
  const configured = (repository: string) => repository === 'acme/project';
  const ids = (works: { id: string }[]) => works.map(item => item.id);
  assert.deepEqual(
    ids(
      mergeReads(
        [
          work('read-late', 'open', '2026-11-14T12:00:00Z'),
          work('closed', 'closed-unmerged', '2026-11-14T10:00:00Z', 'closed-unmerged'),
          work('never', 'open'),
          work('cancelled', 'cancelled', '2026-11-14T11:00:00Z', 'open'),
        ],
        configured,
        8,
      ),
    ),
    ['never', 'closed', 'cancelled', 'read-late'],
  );
  // Not read: delivered or finished Works, a cancelled cycle whose own PR was seen closed without merge, no own PR, another repository.
  assert.deepEqual(
    ids(
      mergeReads(
        [
          work('delivered', 'delivered'),
          work('cancelled-closed', 'cancelled', null, 'closed-unmerged'),
          { ...work('unlinked', 'open'), publication: null },
          { ...work('elsewhere', 'open'), repository: { repository: 'acme/other' } },
        ],
        configured,
        8,
      ),
    ),
    [],
  );
  // A Work never observed has no delivery record, or none with an outcome: it is read first, a cancelled one too.
  const unobserved = (id: string, result: string) => ({ ...work(id, result), delivery: null });
  assert.deepEqual(
    ids(
      mergeReads(
        [work('read', 'open', '2026-11-14T12:00:00Z'), unobserved('fresh', 'open'), unobserved('cancelled', 'cancelled'), work('no-outcome', 'cancelled')],
        configured,
        8,
      ),
    ),
    ['fresh', 'cancelled', 'no-outcome', 'read'],
  );
  const many = Array.from({ length: 10 }, (_, n) => work(`w${n}`, 'open', `2026-11-14T12:00:0${9 - n}Z`));
  assert.deepEqual(ids(mergeReads(many, configured, 8)), ['w9', 'w8', 'w7', 'w6', 'w5', 'w4', 'w3', 'w2']);
});

const linkOf = (pullRequest: Record<string, unknown>, linkedHeads: unknown[] = []) =>
  ownPullRequestOf({ publication: { linkedHeads, pullRequest: { ...own, headSha: 'a'.repeat(40), ...pullRequest } } as never });

test('an own pull request link with a non-positive or non-integer number, or an empty, oversized or non-text field, is no identity', () => {
  for (const pullRequestId of [0, -1, 1.5, '9042', Number.MAX_SAFE_INTEGER + 1])
    assert.equal(linkOf({ pullRequestId }), null, `pullRequestId ${String(pullRequestId)}`);
  for (const nodeId of ['', ['PR_own42'], 'x'.repeat(257)]) assert.equal(linkOf({ nodeId }), null, `nodeId ${String(nodeId)}`);
  assert.equal(linkOf({ nodeId: 'x'.repeat(256) })?.nodeId, 'x'.repeat(256), 'the longest accepted node id');
  assert.equal(linkOf({ headRef: '' }), null);
  assert.equal(linkOf({ base: 'x'.repeat(513) }), null);
  assert.equal(linkOf({ base: 'x'.repeat(512) })?.base, 'x'.repeat(512));
  assert.equal(linkOf({ number: 1 })?.number, 1, 'the smallest positive number');
});

test('own heads are exactly 40 lowercase hex characters given as text', () => {
  assert.deepEqual(linkOf({}, ['f'.repeat(41), 'x' + 'f'.repeat(40), ['c'.repeat(40)], 'C'.repeat(40)])?.heads, ['a'.repeat(40)]);
  assert.equal(linkOf({ headSha: 'f'.repeat(41) }, ['0'.repeat(41)]), null);
  assert.deepEqual(ownPullRequestOf({ publication: { pullRequest: { ...own, headSha: 'a'.repeat(40) } } as never })?.heads, ['a'.repeat(40)]);
});

test('each identity field of the own pull request is compared on its own, and a merge needs the closed state', () => {
  assert.deepEqual(decideMerge(own, expect, facts({ number: 43 })), { outcome: 'identity-mismatch', reasons: ['PULL_REQUEST_ID_MISMATCH'] });
  assert.deepEqual(decideMerge({ ...own, headRef: 'factory/other' }, expect, facts()), { outcome: 'identity-mismatch', reasons: ['HEAD_BRANCH_MISMATCH'] });
  assert.deepEqual(decideMerge({ ...own, base: 'dev' }, expect, facts()), { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] });
  assert.deepEqual(decideMerge(own, expect, facts({ state: 'open' })), { outcome: 'merge-unconfirmed', reasons: ['MERGE_EVIDENCE_INCOMPLETE'] });
});

test("a Stacked Work's merge expects its pull request recorded on the trunk or on its Base's branch, and on no other base", () => {
  const work = { repository: { repositoryId: 3, base: 'main' }, branch: own.headRef };
  const stacked = mergeExpectation({ ...work, stack: {}, publication: { base: 'factory/2-base' } });
  assert.deepEqual(stacked, { ...expect, stackedOn: 'factory/2-base' });
  assert.deepEqual(mergeExpectation({ ...work, publication: { base: 'factory/2-base' } }), { ...expect, stackedOn: null }, 'not stacked');
  assert.deepEqual(mergeExpectation({ ...work, stack: {}, publication: null }), { ...expect, stackedOn: null }, 'stacked, never published');
  assert.deepEqual(mergeExpectation({ ...work, stack: {} }), { ...expect, stackedOn: null }, 'stacked, without a publication record');
  assert.equal(decideMerge({ ...own, base: 'factory/2-base' }, stacked, facts()).outcome, 'merged');
  assert.equal(decideMerge(own, stacked, facts()).outcome, 'merged');
  assert.deepEqual(decideMerge({ ...own, base: 'dev' }, stacked, facts()), { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] });
});

const explicitPlan = (consumed: boolean) => ({ explicit: { request_id: 'r', planId: 'p', at: 't', consumed, resources: [] } });

test('only a cancelled Work with a confirmed explicit plan not yet swept has a cancelled cleanup', () => {
  assert.equal(explicitCancelledCleanup({ result: 'cancelled', cleanup: explicitPlan(false) }), true);
  assert.equal(explicitCancelledCleanup({ result: 'delivered', cleanup: explicitPlan(false) }), false);
  assert.equal(explicitCancelledCleanup({ result: 'cancelled', cleanup: explicitPlan(true) }), false);
  assert.equal(explicitCancelledCleanup({ result: 'cancelled', cleanup: { explicit: null } }), false);
  assert.equal(explicitCancelledCleanup({ result: 'cancelled' }), false);
});

test('a cancelled Work becomes eligible for its explicit cleanup only after its cancellation ceased', () => {
  const cancelled = { ...delivered, result: 'cancelled', delivery: null, cleanup: explicitPlan(false) };
  assert.deepEqual(cleanupEligibility({ ...cancelled, cancellation: { state: 'ceased' } }, false), { eligible: true, reasons: [] });
  assert.deepEqual(cleanupEligibility({ ...cancelled, cancellation: { state: 'stopping' } }, false), { eligible: false, reasons: ['CANCELLATION_NOT_CEASED'] });
  assert.deepEqual(cleanupEligibility(cancelled, false), { eligible: false, reasons: ['CANCELLATION_NOT_CEASED'] });
});

test('a delivered result without a delivered record, or an Execution still reserved or started, keeps cleanup waiting', () => {
  const { delivery: _delivery, ...unrecorded } = delivered;
  assert.deepEqual(cleanupEligibility(unrecorded, false), { eligible: false, reasons: ['NOT_DELIVERED'] });
  assert.deepEqual(cleanupEligibility({ ...delivered, delivery: { state: 'watching', merge: { headSha: 'a'.repeat(40) } } }, false), {
    eligible: false,
    reasons: ['NOT_DELIVERED'],
  });
  for (const state of ['reserved', 'started'] as const)
    assert.deepEqual(cleanupEligibility({ ...delivered, execution: execution('e2', { state }) }, false), {
      eligible: false,
      reasons: ['ACTIVITY_NOT_ENDED:e2'],
    });
});

test('own environments are the well-formed environment references the Executions recorded, once each', () => {
  const at = (environment: unknown) => execution('e', { dispatch: { ...execution('e').dispatch, environment: environment as string } });
  assert.deepEqual(
    ownEnvironments({
      previousExecutions: [at(env(1)), at(`x${env(2)}`), at(`${env(3)}0`), at([env(4)]), at(null)],
      execution: at(env(1)),
    }),
    [env(1)],
  );
});

test('the plan states the ownership of each resource and names every protected target', () => {
  const workId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
  const originRead = { atStart: {} as never, startCommit: 'c'.repeat(40) };
  const plan = planCleanup(
    { ...delivered, work_id: workId, branch: null, previousExecutions: [execution('e1', { origin: originRead })] },
    { repositoryConfigured: true },
  );
  assert.deepEqual(plan.resources, [
    ...['environment', 'checkout', 'local-branch', 'temporaries'].map(kind => ({
      id: `${kind}:${env(1)}`,
      kind,
      target: {
        environment: `${env(1)}/root.qcow2`,
        checkout: `${env(1)}/workspace/checkout`,
        'local-branch': `${env(1)}/workspace/checkout:refs/heads/?`,
        temporaries: `${env(1)}/artifacts + boot runtime directories`,
      }[kind],
      environment: env(1),
      ownership: `Sandbox owner record of ${env(1)} names this Work (re-verified before removal)`,
    })),
    {
      id: `lost-markers:${workId}`,
      kind: 'lost-markers',
      target: `acme/project:refs/factory/lost/${workId}/*`,
      environment: null,
      ownership: "Loss marker refs named after this Work in the Factory's own ref namespace; each deleted only at the tip a complete read listed",
    },
  ]);
  assert.deepEqual(plan.protected, [
    { target: 'acme/project:refs/heads/main', reason: 'BASE_BRANCH' },
    { target: 'cache/git/3.git', reason: 'SHARED_FACTORY_CACHE' },
    { target: 'environments, branches and pull requests of other Works or unknown origin', reason: 'NOT_OWNED' },
    { target: 'Docker images/containers/volumes (host and guest daemons)', reason: 'NO_GLOBAL_DOCKER_CLEANUP' },
    { target: 'controller history, records (sessions/logs/evidence), reviews and decisions', reason: 'RETAINED_HISTORY' },
  ]);
  const branchOwnership = (work: typeof delivered | Record<string, unknown>) =>
    planCleanup(work as typeof delivered, { repositoryConfigured: true }).resources.find(item => item.kind === 'remote-branch')?.ownership;
  assert.equal(branchOwnership(delivered), `The Work's own branch; deleted only while its tip is exactly the merged own pull request head ${'a'.repeat(40)}`);
  assert.equal(
    branchOwnership({ ...delivered, delivery: { state: 'delivered', merge: null } }),
    "The Work's own branch; deleted only while its tip is exactly the merged own pull request head ?",
  );
  assert.equal(
    branchOwnership({ ...delivered, delivery: null }),
    "The Work's own branch; deleted only while its tip is exactly the merged own pull request head ?",
  );
});

const cleanupResource = (id: string, state: CleanupResourceView['state'], attempts: CleanupResourceView['attempts'] = []): CleanupResourceView => ({
  id,
  kind: 'environment',
  target: id,
  environment: null,
  ownership: 'own',
  state,
  attempts,
});
const attempt = (intentAt: string, outcome: CleanupResourceView['attempts'][number]['outcome']) => ({
  effectId: `x-${intentAt}`,
  intentAt,
  resultAt: outcome === 'intended' ? null : intentAt,
  outcome,
  code: null,
});

test('re-planning adds a new resource with no attempts; only a trailing lost intent is rewritten', () => {
  assert.deepEqual(mergePlan([], [{ id: 'z', kind: 'remote-branch', target: 'z', environment: null, ownership: 'own' }]), [
    { id: 'z', kind: 'remote-branch', target: 'z', environment: null, ownership: 'own', state: 'pending', attempts: [] },
  ]);
  const done = cleanupResource('done', 'failed', [attempt('1', 'failed')]);
  assert.deepEqual(
    recoverLostIntents([done, cleanupResource('lost', 'pending', [attempt('1', 'failed'), attempt('2', 'failed'), attempt('3', 'intended')])], 'now'),
    [
      done,
      cleanupResource('lost', 'indeterminate', [
        attempt('1', 'failed'),
        attempt('2', 'failed'),
        { effectId: 'x-3', intentAt: '3', resultAt: 'now', outcome: 'indeterminate', code: 'RESULT_NOT_RECORDED' },
      ]),
    ],
  );
});

test('a partial removal is retried automatically', () => {
  assert.equal(retryable('partial'), true);
});

test('one explicit plan attempts each named, unconcluded resource not attempted since its confirmation', () => {
  const resources = [
    cleanupResource('fresh', 'pending'),
    cleanupResource('unnamed', 'failed'),
    cleanupResource('removed', 'removed'),
    cleanupResource('refused-before', 'refused', [attempt('2026-01-01', 'refused')]),
    cleanupResource('tried-at', 'failed', [attempt('2026-01-02', 'failed')]),
    cleanupResource('tried-after', 'kept', [attempt('2026-01-01', 'kept'), attempt('2026-01-03', 'kept')]),
  ];
  assert.deepEqual(
    explicitPending(resources, { resources: ['fresh', 'removed', 'refused-before', 'tried-at', 'tried-after'], at: '2026-01-02' }).map(item => item.id),
    ['fresh', 'refused-before'],
  );
});

test('an environment removal maps unknown or missing Sandbox resources to indeterminate, and a whole failure or uncertainty to every resource', () => {
  const removed = ['disk', 'workspace', 'artifacts', 'runtime'].map(resource => ({ resource, status: 'removed' }));
  const all = (outcome: string, code: string | null) => ({
    environment: { outcome, code },
    checkout: { outcome, code },
    'local-branch': { outcome, code },
    temporaries: { outcome, code },
  });
  assert.deepEqual(environmentOutcomes({ status: 'indeterminate', code: 'BUSY', resources: removed }), all('indeterminate', 'BUSY'));
  assert.deepEqual(environmentOutcomes({ status: 'failure', code: 'SANDBOX_DOWN', resources: removed }), all('failed', 'SANDBOX_DOWN'));
  assert.deepEqual(
    environmentOutcomes({ status: 'success', resources: ['disk', 'workspace', 'artifacts', 'runtime'].map(resource => ({ resource, status: 'absent' })) }),
    all('absent', null),
  );
  assert.deepEqual(
    environmentOutcomes({
      status: 'success',
      resources: [
        { resource: 'disk', status: 'gone' },
        { resource: 'artifacts', status: 'removed' },
      ],
    }),
    {
      environment: { outcome: 'indeterminate', code: 'ENVIRONMENT_REMOVAL_INCOMPLETE' },
      checkout: { outcome: 'indeterminate', code: 'ENVIRONMENT_REMOVAL_INCOMPLETE' },
      'local-branch': { outcome: 'indeterminate', code: 'ENVIRONMENT_REMOVAL_INCOMPLETE' },
      temporaries: { outcome: 'indeterminate', code: 'ENVIRONMENT_REMOVAL_INCOMPLETE' },
    },
  );
});

test('a loss marker deletion keeps its code only when the markers are not gone', () => {
  assert.deepEqual(markersOutcome({ outcome: 'removed', code: 'OK' }), { outcome: 'removed', code: null });
  assert.deepEqual(markersOutcome({ outcome: 'absent', code: 'OK' }), { outcome: 'absent', code: null });
  assert.deepEqual(markersOutcome({ outcome: 'failed', code: 'GITHUB_WRITE_FAILED' }), { outcome: 'failed', code: 'GITHUB_WRITE_FAILED' });
});

test('the delivery next step names the delivered state or the last observation', () => {
  assert.equal(
    deliveryNextStep('delivered', 'closed-unmerged'),
    'Delivered: a human merged the own pull request and the Factory confirmed it. No new agent action follows; cleanup is reported separately.',
  );
  assert.equal(
    deliveryNextStep('watching', 'closed-unmerged'),
    'The own pull request was closed WITHOUT merge: the Work is not delivered (no automatic reopening, replacement or resumption).',
  );
  assert.equal(
    deliveryNextStep('watching', 'identity-mismatch'),
    'The observed pull request is not the linked own pull request of this cycle: nothing is delivered. Operator must inspect it on GitHub.',
  );
  assert.equal(deliveryNextStep('watching', 'unavailable'), 'The own pull request could not be read: nothing is concluded; it is read again on a later cycle.');
  assert.equal(
    deliveryNextStep('watching', 'merge-unconfirmed'),
    'The own pull request is merged, but no read proved yet that its merge commit reaches the trunk (a merge of the whole stack keeps ' +
      'every pull request on the base it had): nothing is delivered and nothing is refused; the reach is read again on a later cycle.',
  );
  assert.equal(
    deliveryNextStep('watching', 'open'),
    'Waiting for a human to merge the own pull request; the Factory never merges it. Ticket or pull request closure alone is not delivery.',
  );
});

test('the cleanup next step reports completion, the waiting reasons, or the open resources split by who acts next', () => {
  const view = (state: 'waiting' | 'pending' | 'complete', resources: CleanupResourceView[], reasons: string[] = []) =>
    cleanupNextStep({ state, eligibility: { eligible: state !== 'waiting', reasons, checkedAt: 'x' }, resources });
  assert.equal(
    view('complete', []),
    'Cleanup complete: every own resource is removed or proven absent. History, reviews, decisions and protected records are kept.',
  );
  assert.equal(view('waiting', [], ['NOT_DELIVERED', 'ACTIVITY_RUNNING']), 'Cleanup waits (NOT_DELIVERED, ACTIVITY_RUNNING). Delivery is not affected.');
  const operatorTail =
    ' refused/kept: never retried automatically and they do not hold the logs/sessions; an operator decides with ' +
    '`factory cleanup <work> --select environment|remote-branch` (one fresh revalidated attempt) or leaves them (e.g. kept: atomic delete unavailable).';
  assert.equal(
    view('pending', [cleanupResource('a', 'removed'), cleanupResource('b', 'failed'), cleanupResource('c', 'refused'), cleanupResource('d', 'kept')]),
    'Cleanup pending for 3 own resource(s) (environment:failed, environment:refused, environment:kept). Delivery stands.' +
      ' 1 retried automatically after revalidation (next controller boot or daily sweep).' +
      ` 2${operatorTail}`,
  );
  assert.equal(
    view('pending', [cleanupResource('b', 'pending')]),
    'Cleanup pending for 1 own resource(s) (environment:pending). Delivery stands. 1 retried automatically after revalidation (next controller boot or daily sweep).',
  );
  assert.equal(
    view('pending', [cleanupResource('c', 'refused')]),
    `Cleanup pending for 1 own resource(s) (environment:refused). Delivery stands. 1${operatorTail}`,
  );
});

test("a Stacked Work's merged pull request is delivered only when its merge commit is proven to reach the trunk", () => {
  const stacked = { ...own, base: 'factory/1-a' };
  const onBase = { ...expect, stackedOn: 'factory/1-a' };
  const onStackBase = facts({ baseRef: 'factory/1-a' });
  assert.equal(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: { state: 'on-trunk' } }).outcome,
    'merged',
    'the whole stack was merged into the trunk and the pull request kept the base it had',
  );
  assert.equal(decideMerge(stacked, onBase, facts()).outcome, 'merged', 'merged into the trunk itself: nothing to prove');
  assert.deepEqual(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: { state: 'not-on-trunk' } }),
    { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] },
    'merged into the Base branch and never reaching the trunk: not delivered',
  );
  assert.deepEqual(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: null }),
    { outcome: 'merge-unconfirmed', reasons: ['MERGE_TRUNK_UNCONFIRMED'] },
    'a reach nobody read is neither delivery nor a mismatch',
  );
  assert.deepEqual(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: { state: 'unread', code: 'TRUNK_COMPARE_READ_FAILED' } }),
    { outcome: 'merge-unconfirmed', reasons: ['MERGE_TRUNK_UNCONFIRMED:TRUNK_COMPARE_READ_FAILED'] },
    'an unread reach names why it could not conclude, so the operator sees it in the Work history',
  );
  assert.deepEqual(
    decideMerge(stacked, expect, facts()),
    { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] },
    'not stacked: the record must be on the trunk',
  );
  assert.deepEqual(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: { state: 'on-trunk' }, headSha: 'e'.repeat(40) }),
    { outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] },
    'a proven reach never turns a third-party head into own content',
  );
  assert.deepEqual(
    decideMerge(stacked, onBase, { ...onStackBase, trunkReach: { state: 'not-on-trunk' }, headRepositoryId: 99 }),
    { outcome: 'identity-mismatch', reasons: ['HEAD_REPOSITORY_MISMATCH', 'BASE_MISMATCH'] },
    'a definitive mismatch of its own still wins over an unproven base',
  );
});

test('a Stacked Work whose adopted base is the trunk is merged as a direct merge: no reach to the trunk is asked for', () => {
  // #1163: the adoption of the Base's merge moved the publication onto the trunk and kept the stack.
  const adopted = mergeExpectation({ repository: { repositoryId: 3, base: 'main' }, branch: own.headRef, stack: {}, publication: { base: 'main' } });
  assert.deepEqual(decideMerge(own, adopted, facts({ trunkReach: null })), {
    outcome: 'merged',
    merge: {
      mergedAt: '2026-11-14T12:00:00Z',
      mergeCommitSha: 'b'.repeat(40),
      mergeCommitOrigin: { from: 'pull-request' },
      headSha: 'a'.repeat(40),
      pullRequestId: 9042,
      number: 42,
      url: own.url,
      mergeCommitShaReport: 'value',
    },
  });
  assert.deepEqual(
    decideMerge(own, adopted, facts({ headSha: 'e'.repeat(40) })),
    { outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] },
    'the direct merge rule still asks for an own head',
  );
  assert.deepEqual(
    decideMerge(own, adopted, facts({ baseRef: 'factory/1-a' })),
    { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] },
    'once adopted onto the trunk, the old Base branch is no recorded base',
  );
});

test("a Stacked Work's pull request on its Base's branch is open, or closed without merge, as any own pull request", () => {
  const stacked = { ...own, base: 'factory/1-a' };
  const onBase = { ...expect, stackedOn: 'factory/1-a' };
  const unmerged = { merged: false, mergedAt: null, mergeCommitSha: null };
  assert.deepEqual(decideMerge(stacked, onBase, facts({ baseRef: 'factory/1-a', state: 'open', ...unmerged })), { outcome: 'open', reasons: [] });
  assert.deepEqual(decideMerge(stacked, onBase, facts({ baseRef: 'factory/1-a', state: 'closed', ...unmerged })), {
    outcome: 'closed-unmerged',
    reasons: ['CLOSED_WITHOUT_MERGE'],
  });
  assert.deepEqual(
    decideMerge(stacked, onBase, facts({ baseRef: 'factory/9-z', state: 'closed', ...unmerged })),
    { outcome: 'identity-mismatch', reasons: ['BASE_MISMATCH'] },
    'on another branch: not this Work',
  );
});

// The merged head the Factory did not publish (GitHub's rebase of a pile before the merge): the own content is proved by patch identity.
const proofBaseHead = '1'.repeat(40);
const proofPublished = '2'.repeat(40);
const proofMerged = '3'.repeat(40);
const proofBaseMerged = '4'.repeat(40);
const proofMergeCommit = '5'.repeat(40);
const proofAnchored = (base: string, digest = 'p'.repeat(64)) => ({ state: 'complete' as const, mergeBase: base, behindBy: 0, patch: digest });
const unknownRead = (code: string) => ({ state: 'unknown' as const, code });
const proofWork = {
  result: 'open',
  repository: { base: 'main' },
  stack: { base: 'w-base', basePullRequest: 7, stack: 1 },
  publication: { base: 'factory/1-a', verified: { head: proofPublished } },
};
const proofBase = {
  work_id: 'w-base',
  result: 'delivered',
  publication: { verified: { head: proofBaseHead } },
  delivery: { merge: { headSha: proofBaseMerged, mergeCommitSha: proofMergeCommit } },
};

test('a merged head measured with the same patch over the Base below each side is own content, with the proof recorded', () => {
  // The Base is the first of the pile: it entered the trunk before the rebase, so the merged side is measured over its merge commit.
  assert.deepEqual(mergedContentQuery(proofWork, [proofBase], proofMerged), {
    before: { from: proofBaseHead, to: proofPublished },
    after: { from: proofMergeCommit, to: proofMerged },
  });
  assert.deepEqual(decideMergedContent(proofWork, [proofBase], proofMerged, { before: proofAnchored(proofBaseHead), after: proofAnchored(proofMergeCommit) }), {
    outcome: 'own-content',
    proof: {
      base: 'w-base',
      baseHead: proofBaseHead,
      baseMerged: proofMergeCommit,
      publishedHead: proofPublished,
      mergedHead: proofMerged,
    },
  });
  // A Base that is itself stacked: the merged side is measured over its merged head.
  const middle = { ...proofBase, stack: { base: 'w-bottom', basePullRequest: 5, stack: 1 } };
  assert.deepEqual(mergedContentQuery(proofWork, [middle], proofMerged), {
    before: { from: proofBaseHead, to: proofPublished },
    after: { from: proofBaseMerged, to: proofMerged },
  });
  assert.deepEqual(decideMergedContent(proofWork, [middle], proofMerged, { before: proofAnchored(proofBaseHead), after: proofAnchored(proofBaseMerged) }), {
    outcome: 'own-content',
    proof: { base: 'w-base', baseHead: proofBaseHead, baseMerged: proofBaseMerged, publishedHead: proofPublished, mergedHead: proofMerged },
  });
  // GitHub's rebase already adopted on either side: the heads the Factory published are the pre-adoption ones.
  const adoptedWork = { ...proofWork, publication: { base: 'main', verified: { head: '6'.repeat(40), basisHead: proofPublished } } };
  const adoptedBase = {
    ...proofBase,
    publication: { verified: { head: '7'.repeat(40), basisHead: proofBaseHead } },
  };
  assert.deepEqual(mergedContentQuery(adoptedWork, [adoptedBase], proofMerged), {
    before: { from: proofBaseHead, to: proofPublished },
    after: { from: proofMergeCommit, to: proofMerged },
  });
});

test('a merged head whose patch differs, or that does not sit over the Base anchor, stays refused', () => {
  const decision = { outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] };
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, { before: proofAnchored(proofBaseHead), after: proofAnchored(proofMergeCommit, 'q'.repeat(64)) }),
    decision,
    'a patch the Factory did not publish is never own content',
  );
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: { ...proofAnchored(proofMergeCommit), mergeBase: '8'.repeat(40) },
    }),
    decision,
    'the merged head does not sit over the Base anchor',
  );
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: { ...proofAnchored(proofMergeCommit), behindBy: 1 },
    }),
    decision,
    'the merged head is behind the Base anchor',
  );
  assert.equal(mergedContentQuery({ ...proofWork, stack: null }, [proofBase], proofMerged), null);
  assert.deepEqual(
    decideMergedContent({ ...proofWork, stack: null }, [proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: proofAnchored(proofMergeCommit),
    }),
    decision,
    'only a Stacked Work uses the proof',
  );
  assert.deepEqual(
    decideMergedContent({ ...proofWork, publication: { verified: null } }, [proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: proofAnchored(proofMergeCommit),
    }),
    decision,
    'no published head to prove against: today’s refusal',
  );
  assert.deepEqual(
    decideMergedContent({ stack: proofWork.stack }, [proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: proofAnchored(proofMergeCommit),
    }),
    decision,
    'no publication at all: today’s refusal',
  );
  const otherBase = { ...proofBase, work_id: 'w-bottom', result: 'open' };
  assert.deepEqual(
    mergedContentQuery(proofWork, [otherBase, proofBase], proofMerged),
    mergedContentQuery(proofWork, [proofBase], proofMerged),
    'the Base the Work knows is found among the other Works',
  );
  assert.deepEqual(
    decideMergedContent(proofWork, [otherBase, proofBase], proofMerged, {
      before: proofAnchored(proofBaseHead),
      after: proofAnchored(proofMergeCommit),
    }),
    {
      outcome: 'own-content',
      proof: { base: 'w-base', baseHead: proofBaseHead, baseMerged: proofMergeCommit, publishedHead: proofPublished, mergedHead: proofMerged },
    },
  );
});

test('a comparison that does not conclude leaves the merge unconfirmed with the code of the read', () => {
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, { before: unknownRead('FILE_PATCH_ABSENT'), after: proofAnchored(proofMergeCommit) }),
    {
      outcome: 'merge-unconfirmed',
      reasons: ['PROOF_NOT_COMPARED:FILE_PATCH_ABSENT'],
    },
  );
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, { before: proofAnchored(proofBaseHead), after: unknownRead('COMPARISON_FILES_CAPPED') }),
    {
      outcome: 'merge-unconfirmed',
      reasons: ['PROOF_NOT_COMPARED:COMPARISON_FILES_CAPPED'],
    },
  );
});

test('a Base not Delivered yet leaves the merge unconfirmed, and a Delivered Base without its evidence keeps the refusal of today', () => {
  const unconfirmed = { outcome: 'merge-unconfirmed', reasons: ['BASE_NOT_DELIVERED'] };
  const refused = { outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] };
  const reads = { before: proofAnchored(proofBaseHead), after: proofAnchored(proofMergeCommit) };
  for (const [label, bases] of [
    ['Base open', [{ ...proofBase, result: 'open' }]],
    ['Base cancelled', [{ ...proofBase, result: 'cancelled' }]],
    ['Base not in the listing', []],
  ] as const) {
    assert.equal(mergedContentQuery(proofWork, bases, proofMerged), null, label);
    assert.deepEqual(decideMergedContent(proofWork, bases, proofMerged, reads), unconfirmed, label);
  }
  for (const [label, bases] of [
    ['no delivery record', [{ ...proofBase, delivery: null }]],
    ['merged head unknown', [{ ...proofBase, delivery: { merge: { headSha: '', mergeCommitSha: proofMergeCommit } } }]],
    ['merge commit unknown', [{ ...proofBase, delivery: { merge: { headSha: proofBaseMerged, mergeCommitSha: null } } }]],
    ['published head unknown', [{ ...proofBase, publication: { verified: null } }]],
  ] as const) {
    assert.equal(mergedContentQuery(proofWork, bases, proofMerged), null, label);
    assert.deepEqual(decideMergedContent(proofWork, bases, proofMerged, reads), refused, label);
  }
  assert.deepEqual(
    decideMergedContent(proofWork, [proofBase], proofMerged, null),
    { outcome: 'merge-unconfirmed', reasons: ['PROOF_NOT_COMPARED:PROOF_NOT_READ'] },
    'a proof due without its readings is not concluded',
  );
});

test('the delivery next step explains the unconfirmed merge of a rewritten stacked head and says nobody must act', () => {
  assert.equal(
    deliveryNextStep('watching', 'merge-unconfirmed', ['BASE_NOT_DELIVERED']),
    'The own pull request is merged at a head the Factory did not publish, and its Base is not Delivered yet: the own content is proved ' +
      'against the Base once it is Delivered. Nothing is delivered and nothing is refused; the Factory reads it again on a later cycle and ' +
      'no action is needed.',
  );
  assert.equal(
    deliveryNextStep('watching', 'merge-unconfirmed', ['PROOF_NOT_COMPARED:COMPARISON_FILES_CAPPED']),
    'The own pull request is merged at a head the Factory did not publish, and the proof of its own content could not be compared yet ' +
      '(PROOF_NOT_COMPARED:COMPARISON_FILES_CAPPED). Nothing is delivered and nothing is refused; the Factory reads it again on a later cycle and no action is needed.',
  );
  assert.equal(
    deliveryNextStep('watching', 'merge-unconfirmed', ['MERGE_TRUNK_UNCONFIRMED:TRUNK_COMPARE_READ_FAILED']),
    'The own pull request is merged, but no read proved yet that its merge commit reaches the trunk (a merge of the whole stack keeps ' +
      'every pull request on the base it had): nothing is delivered and nothing is refused; the reach is read again on a later cycle.',
    'the trunk reach wait keeps its own explanation',
  );
});

test('the confirmed merge of a proved head keeps the merge facts and carries the proof', () => {
  const proof = {
    base: 'w-base',
    baseHead: proofBaseHead,
    baseMerged: proofMergeCommit,
    publishedHead: proofPublished,
    mergedHead: proofMerged,
  };
  const decided = mergedWithProof(facts({ headSha: proofMerged }), proof);
  assert.equal(decided.outcome, 'merged');
  assert.deepEqual(decided.outcome === 'merged' && decided.proof, proof);
  assert.deepEqual(
    mergedWithProof(facts({ headSha: proofMerged, mergedAt: null }), proof),
    { outcome: 'merge-unconfirmed', reasons: ['MERGE_EVIDENCE_INCOMPLETE'] },
    'without the merge instant nothing is delivered',
  );
});

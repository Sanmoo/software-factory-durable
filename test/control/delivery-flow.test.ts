import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { createDeliveryDesk } from '../../src/control/durable/delivery-desk.js';
import { recordCleanupIntent } from '../../src/control/durable/delivery.js';
import { admitExecution, beginRenewal } from '../../src/control/durable/execution.js';
import { ownCycles } from '../../src/control/durable/admission.js';
import { readWork, readWorks } from '../../src/control/durable/work-record.js';
import { scope } from './doubles.js';
import type { CodeRepository, OwnPullRequestFacts, PatchProofQuery, PatchRead } from '../../src/code-repository/index.js';
import { recordAuthorization } from '../../src/control/durable/cycles.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { ownPullRequestOf } from '../../src/control/rules/delivery.js';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { deliveryRepository, environment, headSha, merged, ownFacts, realCleanupPorts, sandboxRoot, seedPublishedWork, store } from './delivery-fixture.js';

// Ticket 17 storage-real flows: Pi Durable + SQLite, REAL Sandbox removal / evidence export / Records preservation on synthetic
// Lambda environments. Doubled: GitHub (CodeRepository delivery operations). Not evidence of real GitHub/VM.
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

async function harness(t: { after(fn: () => Promise<void> | void): void }, options: { cessation?: 'confirmed' | 'unconfirmed'; active?: boolean } = {}) {
  const root = await sandboxRoot(t);
  const { session } = await store(t, root);
  const work_id = await seedPublishedWork(session, options);
  const own = await environment(root, work_id);
  const foreign = await environment(root, 'foreign-work', 'boot-99999999-2222-4333-8444-555555555555');
  const github = {
    pull: ownFacts() as ReturnType<typeof ownFacts> | 'unavailable',
    branch: { 'factory/3-own': headSha, main: 'c'.repeat(40), 'human/x': 'd'.repeat(40) } as Record<string, string>,
    branchOutcomes: [] as ('removed' | 'absent' | 'refused' | 'failed' | 'indeterminate')[],
  };
  const repository = deliveryRepository(github);
  const log: string[] = [];
  const interrupts: string[] = [];
  const running = new Set<string>();
  const desk = (cleanup = realCleanupPorts(root, log), code = repository.repository) =>
    createDeliveryDesk({
      session,
      repository: code,
      repositories: () => [scope],
      cleanup,
      running: id => running.has(id),
      interrupt: async id => {
        interrupts.push(id);
      },
      readWorks: () => readWorks(session),
      stopped: () => false,
    });
  return { root, session, work_id, own, foreign, github, repository, log, interrupts, running, desk, work: async () => (await readWork(session, work_id))! };
}

test('a failed read concludes nothing; a confirmed merge of the own PR delivers the Work and is the own-cycle merge confirmation', async t => {
  const h = await harness(t);
  const desk = h.desk();
  h.github.pull = 'unavailable';
  await desk.cycle();
  assert.equal((await h.work()).result, 'open', 'a failed read concludes nothing');
  h.github.pull = merged();
  await desk.cycle();
  const work = await h.work();
  assert.equal(work.result, 'delivered');
  assert.deepEqual(work.delivery?.merge && { ...work.delivery.merge, confirmedAt: 'x', observedAt: 'x' }, {
    mergedAt: '2026-11-14T12:00:00Z',
    mergeCommitSha: 'b'.repeat(40),
    mergeCommitOrigin: { from: 'pull-request' },
    headSha,
    pullRequestId: 9042,
    number: 42,
    url: 'https://github.com/acme/project/pull/42',
    mergeCommitShaReport: 'value',
    confirmedAt: 'x',
    observedAt: 'x',
    duringActivity: null,
  });
  assert.deepEqual(
    h.repository.calls.filter(call => call.method === 'readOwnMerge').map(call => (call.args as { number: number }).number),
    [42, 42],
    'only the linked own PR is read; no tracker/issue state is consulted',
  );
  assert.ok(work.history.some(item => item.event === 'delivery-confirmed'));
  // Producer of ticket 08's own-cycle merge confirmation (minimal memory + Work record).
  assert.deepEqual(await ownCycles(h.session, ['github:repository:3:issue:7003']), {
    'github:repository:3:issue:7003': {
      source: 'work',
      applicable: { work_id: h.work_id, cycle: 1, result: 'delivered', mergeConfirmed: true },
      previousCycles: [],
    },
  });
});

test('AC1: a merge confirmed during an active Execution is delivery; the activity is interrupted and no new agent action is admitted', async t => {
  const h = await harness(t, { active: true });
  h.github.pull = merged();
  h.running.add(h.work_id);
  await h.desk().cycle();
  const work = await h.work();
  assert.equal(work.result, 'delivered');
  assert.equal(work.delivery?.merge?.duringActivity, 'e-1');
  assert.deepEqual(h.interrupts, [h.work_id]);
  assert.equal(work.cleanup?.state, 'waiting', 'cleanup waits for the activity to cease');
  assert.deepEqual(work.cleanup?.eligibility.reasons, ['ACTIVITY_RUNNING', 'SLOT_HELD:e-1', 'ACTIVITY_NOT_ENDED:e-1']);
  assert.equal(h.log.length, 0);
  assert.deepEqual((await beginRenewal(h.session, h.work_id, 'e-1', { repositoryConfigured: true })).kind, 'refused', 'no credential renewal after delivery');
  const admission = await admitExecution(h.session, {
    work_id: h.work_id,
    attemptId: 'x',
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'x',
    request: {
      ticket: 't',
      repository: 'acme/project',
      base: 'main',
      branch: 'factory/3-own',
      policies: { skillPack: 'factory-skills-v1', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    },
  });
  assert.equal(admission.kind, 'refused');
});

test('AC2/AC3/AC5: cleanup starts only after merge + confirmed cessation, preserves evidence first and removes only own resources', async t => {
  const h = await harness(t, { cessation: 'unconfirmed' });
  h.github.pull = merged();
  const desk = h.desk();
  await desk.cycle();
  assert.equal((await h.work()).cleanup?.state, 'waiting');
  assert.deepEqual((await h.work()).cleanup?.eligibility.reasons, ['CESSATION_UNCONFIRMED:e-1']);
  assert.deepEqual(h.log, [], 'nothing preserved or removed before cessation is confirmed');
  // Cessation confirmed later (e.g. the stop result reconciled): the next cycle sweeps immediately, without waiting for any retention period.
  const { releaseAfterCessation } = await import('../../src/control/durable/execution.js');
  await releaseAfterCessation(h.session, h.work_id, 'e-1', 'confirmed');
  await desk.cycle();
  const work = await h.work();
  assert.deepEqual(h.log, [`preserve:${h.own.env}`, `remove:${h.own.env}`], 'evidence preserved BEFORE removal');
  // The Lambda adapter collected the evidence of each boot before it stopped: nothing is left to export at the cleanup.
  assert.equal(work.cleanup!.evidence[0]!.state, 'absent');
  // No disk, workspace or artifacts tree on the host: only the boots' runtime temporaries are removed.
  assert.deepEqual(
    work.cleanup!.resources.map(item => [item.kind, item.state]),
    [
      ['environment', 'absent'],
      ['checkout', 'absent'],
      ['local-branch', 'absent'],
      ['temporaries', 'removed'],
      ['remote-branch', 'removed'],
    ],
  );
  assert.equal(work.cleanup!.state, 'complete');
  assert.equal(await exists(join(h.own.directory, 'image.json')), false, 'the Work no longer holds its image');
  assert.equal(await exists(h.own.runtime), false, 'own boot runtime temporary removed');
  assert.equal(await exists(join(h.own.directory, 'boots')), true, 'the boot records (history) are kept');
  assert.equal(await exists(join(h.foreign.directory, 'image.json')), true, 'foreign image record');
  assert.equal(await exists(h.foreign.runtime), true);
  assert.equal(await exists(join(h.root, 'cache', 'git', '3.git', 'HEAD')), true, 'shared bare cache protected');
  assert.deepEqual(h.github.branch, { main: 'c'.repeat(40), 'human/x': 'd'.repeat(40) }, 'only the own remote branch is deleted');
  const branchCall = h.repository.calls.find(call => call.method === 'cleanupBranch')!.args as {
    selection: { branch: string; base: string; expectedTip: string };
  };
  assert.deepEqual([branchCall.selection.branch, branchCall.selection.base, branchCall.selection.expectedTip], ['factory/3-own', 'main', headSha]);
  assert.deepEqual(
    work.cleanup!.protected.map(item => item.reason),
    ['BASE_BRANCH', 'SHARED_FACTORY_CACHE', 'NOT_OWNED', 'NO_GLOBAL_DOCKER_CLEANUP', 'RETAINED_HISTORY'],
  );
  assert.equal(work.result, 'delivered');
  assert.ok(work.history.some(item => item.event === 'delivery-confirmed') && work.history.some(item => item.event === 'admitted'), 'history kept');
  await desk.cycle();
  assert.equal(h.log.length, 2, 'a complete cleanup is never repeated');
});

test('AC5/AC6: partial failure keeps delivery, each resource is independent, and a retry selects only the retryable ones after revalidation', async t => {
  const h = await harness(t);
  h.github.pull = merged();
  h.github.branchOutcomes = ['failed'];
  // A removal that refuses the workspace subtree while the disk and temporaries are removed.
  const ports = realCleanupPorts(h.root, h.log);
  const desk = h.desk({
    ...ports,
    async remove(input) {
      h.log.push(`remove:${input.environment}`);
      const status = (resource: string) => (resource === 'workspace' ? 'refused' : 'removed');
      return {
        status: 'partial',
        code: 'RESOURCE_REFUSED',
        resources: (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: status(resource) })),
      };
    },
  });
  await desk.cycle();
  let work = await h.work();
  assert.equal(work.result, 'delivered', 'a failed cleanup never undoes delivery');
  assert.deepEqual(
    work.cleanup!.resources.map(item => [item.kind, item.state]),
    [
      ['environment', 'removed'],
      ['checkout', 'refused'],
      ['local-branch', 'refused'],
      ['temporaries', 'removed'],
      ['remote-branch', 'failed'],
    ],
  );
  assert.equal(work.cleanup!.state, 'pending');
  assert.match(work.cleanup!.nextStep, /pending for 3 own resource/);
  assert.equal(h.github.branch['factory/3-own'], headSha, 'a failed query is not absence: the branch is still there');
  await desk.cycle();
  work = await h.work();
  assert.deepEqual(
    work.cleanup!.resources.map(item => [item.kind, item.state]),
    [
      ['environment', 'removed'],
      ['checkout', 'refused'],
      ['local-branch', 'refused'],
      ['temporaries', 'removed'],
      ['remote-branch', 'removed'],
    ],
  );
  assert.deepEqual(
    work.cleanup!.resources.map(item => item.attempts.length),
    [1, 1, 1, 1, 2],
    'only the failed resource is attempted again; refused waits for an operator',
  );
  assert.equal(h.log.filter(entry => entry.startsWith('remove')).length, 1, 'no new Sandbox removal for refused resources');
  assert.equal(h.log.filter(entry => entry.startsWith('preserve')).length, 1, 'preserved evidence is not preserved again');
  assert.equal(work.cleanup!.state, 'pending');
  assert.match(work.cleanup!.nextStep, /2 refused\/kept: never retried automatically/);
});

test('AC5: an intent without a recorded result (crash) is indeterminate, never success, and is revalidated on the next boot sweep', async t => {
  const h = await harness(t);
  h.github.pull = merged();
  // Delivery observed with cleanup not composed (e.g. dispatch closed): eligibility recorded, nothing attempted.
  const { cleanupBranch: _withoutBranchCleanup, ...readOnly } = h.repository.repository;
  await h
    .desk(
      {
        remove: async () => {
          throw new Error('not reached');
        },
        preserve: async () => ({ status: 'failed', code: 'EVIDENCE_PRESERVATION_FAILED' }),
        retrySeconds: 86400,
      },
      readOnly,
    )
    .cycle();
  assert.equal(await recordCleanupIntent(h.session, h.work_id, [`remote-branch:factory/3-own`], 'lost-effect'), 'recorded');
  // A new owner process (boot sweep) finds the intent without result.
  await h.desk().cycle();
  const work = await h.work();
  const branch = work.cleanup!.resources.find(item => item.kind === 'remote-branch')!;
  assert.deepEqual(
    branch.attempts.map(item => [item.effectId === 'lost-effect' ? 'lost' : 'retry', item.outcome, item.code]),
    [
      ['lost', 'indeterminate', 'RESULT_NOT_RECORDED'],
      ['retry', 'removed', 'BRANCH_DELETED'],
    ],
  );
});

test('AC2/AC5: evidence that cannot be preserved blocks only that environment; the own remote branch is still cleaned', async t => {
  const h = await harness(t);
  h.github.pull = merged();
  const ports = realCleanupPorts(h.root, h.log);
  await h
    .desk({
      ...ports,
      async preserve(input) {
        h.log.push(`preserve:${input.environment}`);
        return { status: 'failed', code: 'EVIDENCE_UNSAFE' };
      },
    })
    .cycle();
  const work = await h.work();
  assert.deepEqual(
    work.cleanup!.evidence.map(item => [item.state, item.code]),
    [['failed', 'EVIDENCE_UNSAFE']],
  );
  assert.deepEqual(
    work.cleanup!.resources.map(item => [item.kind, item.state, item.attempts.length]),
    [
      ['environment', 'pending', 0],
      ['checkout', 'pending', 0],
      ['local-branch', 'pending', 0],
      ['temporaries', 'pending', 0],
      ['remote-branch', 'removed', 1],
    ],
  );
  assert.deepEqual(h.log, [`preserve:${h.own.env}`], 'no removal without preserved evidence');
  assert.equal(await exists(join(h.own.directory, 'image.json')), true);
  assert.equal(await exists(h.own.runtime), true);
});

test('AC6: a failed branch cleanup is retried by the boot sweep and the daily sweep only', async t => {
  const h = await harness(t);
  h.github.pull = merged();
  h.github.branchOutcomes = ['failed', 'failed'];
  let clock = Date.now();
  const ports = { ...realCleanupPorts(h.root, h.log), retrySeconds: 86400 };
  const desk = createDeliveryDesk({
    session: h.session,
    repository: h.repository.repository,
    repositories: () => [scope],
    cleanup: ports,
    running: () => false,
    interrupt: async () => {},
    readWorks: () => readWorks(h.session),
    stopped: () => false,
    now: () => clock,
  });
  const calls = () => h.repository.calls.filter(call => call.method === 'cleanupBranch').length;
  await desk.cycle();
  await desk.cycle();
  assert.equal(calls(), 1);
  await h.desk(ports).cycle();
  assert.equal(calls(), 2, 'boot sweep');
  clock += 86400 * 1000 + 60000;
  await desk.cycle();
  assert.equal(calls(), 3, 'daily sweep');
  assert.equal((await h.work()).cleanup!.state, 'complete');
});

test("one Work's failure never stops the cycle; a failing read of the Works never aborts the owner cycle", async t => {
  const root = await sandboxRoot(t);
  const { session } = await store(t, root);
  const ids: string[] = [];
  for (let n = 1; n <= 2; n++) ids.push(await seedPublishedWork(session, { number: 100 + n, pr: 100 + n }));
  const read: string[] = [];
  const byPr = (pr: number) => ids[pr - 101]!;
  const repository: CodeRepository = {
    checkAccess() {
      throw new Error('x');
    },
    findPublication() {
      throw new Error('x');
    },
    readPullRequest() {
      throw new Error('x');
    },
    setDraft() {
      throw new Error('x');
    },
    setGateLabel() {
      throw new Error('x');
    },
    async readOwnMerge(ref) {
      read.push(byPr(ref.number));
      // Work 1: a malformed adapter answer makes its own decision throw (unexpected failure of ONE Work).
      if (ref.number === 101) return { kind: 'observed', source: 'github-rest', observedAt: 'x', repositoryId: 3, pullRequest: null as never };
      return {
        kind: 'observed',
        source: 'github-rest',
        observedAt: new Date().toISOString(),
        repositoryId: 3,
        pullRequest: ownFacts({
          number: ref.number,
          pullRequestId: 9000 + ref.number,
          nodeId: `PR_own${ref.number}`,
          url: `https://github.com/acme/project/pull/${ref.number}`,
        }),
      };
    },
  };
  const works = () => readWorks(session);
  const desk = createDeliveryDesk({
    session,
    repository,
    repositories: () => [scope],
    running: () => false,
    interrupt: async () => {},
    readWorks: works,
    stopped: () => false,
  });
  await assert.doesNotReject(desk.cycle());
  assert.deepEqual([...read].sort(), [...ids].sort(), 'the other Work is still read');
  assert.ok(
    desk.view().failures.some(item => item.work_id === ids[0] && item.step === 'merge-observation'),
    'the failure is recorded, the others continue',
  );
  const throwing = createDeliveryDesk({
    session,
    repository,
    repositories: () => [scope],
    running: () => false,
    interrupt: async () => {},
    readWorks: async () => {
      throw new Error('STORAGE_UNAVAILABLE');
    },
    stopped: () => false,
  });
  await assert.doesNotReject(throwing.cycle(), 'never aborts the owner cycle');
  assert.deepEqual(
    throwing.view().failures.map(item => item.code),
    ['STORAGE_UNAVAILABLE'],
  );
});

// The merged head GitHub rewrote on the way (a Stacked Work's pile rebased before its pull requests merge): the proof of own content.
const sha = (seed: string) => seed.repeat(40);
type StackSpec = { number: number; pr: number; branch: string; base: string; head: string };
const openPull = (work: StackSpec, head = work.head): OwnPullRequestFacts =>
  ownFacts({
    number: work.pr,
    pullRequestId: 9000 + work.pr,
    nodeId: `PR_own${work.pr}`,
    url: `https://github.com/acme/project/pull/${work.pr}`,
    headRef: work.branch,
    headSha: head,
  });
const mergedPull = (work: StackSpec, head: string, commit: string): OwnPullRequestFacts =>
  ownFacts({
    number: work.pr,
    pullRequestId: 9000 + work.pr,
    nodeId: `PR_own${work.pr}`,
    url: `https://github.com/acme/project/pull/${work.pr}`,
    headRef: work.branch,
    headSha: head,
    state: 'closed',
    merged: true,
    mergedAt: '2026-11-14T12:00:00Z',
    mergeCommitSha: commit,
    mergeCommitOrigin: { from: 'pull-request' },
    reported: { mergeCommitSha: 'value', merged: 'value' },
  });

/** The detail of one history event of the Work (null when it does not carry one). */
const detailOf = (work: WorkRecord, event: string) => {
  const found = work.history.find(item => item.event === event);
  return found && 'detail' in found ? found.detail : null;
};
const samePatch = (query: PatchProofQuery, afterDigest = 'p'.repeat(64)): { before: PatchRead; after: PatchRead } => ({
  before: { state: 'complete', from: query.before.from, to: query.before.to, mergeBase: query.before.from, behindBy: 0, patch: 'p'.repeat(64) },
  after: { state: 'complete', from: query.after.from, to: query.after.to, mergeBase: query.after.from, behindBy: 0, patch: afterDigest },
});

/** A pile of Works (each stacked on the one before it), real storage and delivery desk, GitHub (pull requests, proof read, cleanup) doubled. */
async function stackHarness(t: { after(fn: () => Promise<void> | void): void }, specs: StackSpec[]) {
  const root = await sandboxRoot(t);
  const { session } = await store(t, root);
  const byNumber: Record<number, StackSpec & { work_id: string }> = {};
  for (const [index, spec] of specs.entries()) {
    const below = index > 0 ? specs[index - 1]! : undefined;
    const baseWork = below ? byNumber[below.number]! : undefined;
    const work_id = await seedPublishedWork(session, {
      number: spec.number,
      pr: spec.pr,
      branch: spec.branch,
      base: spec.base,
      head: spec.head,
      ...(baseWork ? { stack: { base: baseWork.work_id, ticket: `#${below!.number}`, basePullRequest: below!.pr, stack: 1 } } : {}),
    });
    byNumber[spec.number] = { ...spec, work_id };
  }
  const github = {
    pulls: {} as Record<number, OwnPullRequestFacts | 'unavailable'>,
    branch: {} as Record<string, string>,
    proof: (query: PatchProofQuery): { before: PatchRead; after: PatchRead } | 'unavailable' => samePatch(query),
  };
  const repository = deliveryRepository(github);
  const desk = () =>
    createDeliveryDesk({
      session,
      repository: repository.repository,
      repositories: () => [scope],
      running: () => false,
      interrupt: async () => {},
      readWorks: () => readWorks(session),
      stopped: () => false,
    });
  const work = async (number: number) => (await readWork(session, byNumber[number]!.work_id))!;
  const proofReads = () => repository.calls.filter(call => call.method === 'readPatchProof').map(call => call.args);
  return { session, byNumber, github, repository, desk, work, proofReads };
}

test('a pile whose upper heads GitHub rewrote before their merges delivers every Work, with the proof in the history and cleanup at the merged head', async t => {
  const h = await stackHarness(t, [
    { number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') },
    { number: 4, pr: 43, branch: 'factory/4-b', base: 'factory/3-a', head: sha('2') },
    { number: 5, pr: 44, branch: 'factory/5-c', base: 'factory/4-b', head: sha('3') },
  ]);
  const bottom = h.byNumber[3]!,
    middle = h.byNumber[4]!,
    top = h.byNumber[5]!;
  const rewritten = { middle: sha('4'), top: sha('5') };
  const commits = { bottom: sha('6'), middle: sha('7'), top: sha('8') };
  h.github.pulls[42] = openPull(bottom);
  h.github.pulls[43] = openPull(middle);
  h.github.pulls[44] = openPull(top);
  await h.desk().cycle();
  // The bottom pull request merges alone; GitHub rewrites the heads of the ones above it.
  h.github.pulls[42] = mergedPull(bottom, bottom.head, commits.bottom);
  h.github.pulls[43] = openPull(middle, rewritten.middle);
  h.github.pulls[44] = openPull(top, rewritten.top);
  await h.desk().cycle();
  assert.deepEqual([(await h.work(3)).result, (await h.work(4)).result, (await h.work(5)).result], ['delivered', 'open', 'open']);
  // The middle pull request merges at its rewritten head, over the bottom's merge commit.
  h.github.branch[middle.branch] = rewritten.middle;
  h.github.pulls[43] = mergedPull(middle, rewritten.middle, commits.middle);
  await h.desk().cycle();
  const deliveredMiddle = await h.work(4);
  assert.equal(deliveredMiddle.result, 'delivered');
  assert.deepEqual([deliveredMiddle.delivery?.merge?.headSha, deliveredMiddle.delivery?.merge?.mergeCommitSha], [rewritten.middle, commits.middle]);
  assert.ok(
    deliveredMiddle.history.some(
      item =>
        item.event === 'delivery-content-proved' &&
        item.detail.includes(`${bottom.work_id}:${middle.head}->${rewritten.middle}`) &&
        item.detail.includes(`${bottom.head}->${commits.bottom}`),
    ),
    'the history records the Base used and the published and merged heads',
  );
  // The top pull request merges at its rewritten head, over the middle's merged head.
  h.github.branch[top.branch] = rewritten.top;
  h.github.pulls[44] = mergedPull(top, rewritten.top, commits.top);
  await h.desk().cycle();
  const deliveredTop = await h.work(5);
  assert.equal(deliveredTop.result, 'delivered');
  assert.deepEqual([deliveredTop.delivery?.merge?.headSha, deliveredTop.delivery?.merge?.mergeCommitSha], [rewritten.top, commits.top]);
  assert.ok(
    deliveredTop.history.some(item => item.event === 'delivery-content-proved' && item.detail.includes(`${middle.work_id}:${top.head}->${rewritten.top}`)),
  );
  assert.deepEqual(
    [await h.work(3), await h.work(4), await h.work(5)].map(work => work.result),
    ['delivered', 'delivered', 'delivered'],
    'every Work of the pile is Delivered',
  );
  assert.deepEqual(h.proofReads(), [
    { before: { from: bottom.head, to: middle.head }, after: { from: commits.bottom, to: rewritten.middle } },
    { before: { from: middle.head, to: top.head }, after: { from: rewritten.middle, to: rewritten.top } },
  ]);
  // Cleanup treated the merged head as the Work's head: each own branch was removed at exactly that tip.
  assert.deepEqual(h.github.branch, {});
  const selections = h.repository.calls
    .filter(call => call.method === 'cleanupBranch')
    .map(call => (call.args as { selection: { branch: string; expectedTip: string } }).selection);
  assert.ok(selections.some(selection => selection.branch === middle.branch && selection.expectedTip === rewritten.middle));
  assert.ok(selections.some(selection => selection.branch === top.branch && selection.expectedTip === rewritten.top));
  assert.deepEqual(
    [(deliveredMiddle.previousExecutions?.length ?? 0) + (deliveredMiddle.execution ? 1 : 0), deliveredMiddle.questions.length],
    [1, 0],
    'the proof spends no Execution and opens no Question',
  );
});

test('an upper pull request read before its Base is Delivered stays merge-unconfirmed and is delivered in a later cycle', async t => {
  const h = await stackHarness(t, [
    { number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') },
    { number: 4, pr: 43, branch: 'factory/4-b', base: 'factory/3-a', head: sha('2') },
  ]);
  const bottom = h.byNumber[3]!,
    top = h.byNumber[4]!;
  const rewritten = sha('4'),
    commit = sha('5');
  h.github.pulls[42] = openPull(bottom);
  h.github.pulls[43] = mergedPull(top, rewritten, commit);
  await h.desk().cycle();
  let work = await h.work(4);
  assert.equal(work.result, 'open');
  assert.deepEqual(work.delivery?.observations.at(-1)?.outcome === 'merge-unconfirmed' && work.delivery.observations.at(-1)?.reasons, ['BASE_NOT_DELIVERED']);
  assert.match(work.delivery!.nextStep, /its Base is not Delivered yet/);
  assert.match(work.delivery!.nextStep, /reads it again on a later cycle and no action is needed/);
  assert.ok(work.history.some(item => item.event === 'delivery-observed' && item.detail === '#43:merge-unconfirmed:BASE_NOT_DELIVERED'));
  assert.deepEqual(h.proofReads(), [], 'nothing is compared before the Base is Delivered');
  // The Base merges: it is delivered in this cycle, while the top still reads the listing that predates the delivery.
  h.github.pulls[42] = mergedPull(bottom, bottom.head, sha('6'));
  await h.desk().cycle();
  assert.equal((await h.work(3)).result, 'delivered');
  assert.equal((await h.work(4)).result, 'open');
  // The next cycle sees the Base Delivered and proves the content.
  await h.desk().cycle();
  work = await h.work(4);
  assert.equal(work.result, 'delivered');
  assert.equal(work.delivery?.merge?.headSha, rewritten);
  assert.ok(work.history.some(item => item.event === 'delivery-content-proved' && item.detail.includes(bottom.work_id)));
  assert.deepEqual(h.proofReads(), [{ before: { from: bottom.head, to: top.head }, after: { from: sha('6'), to: rewritten } }]);
});

test('a rewritten head the Factory did not publish, with a different patch, stays refused', async t => {
  const h = await stackHarness(t, [
    { number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') },
    { number: 4, pr: 43, branch: 'factory/4-b', base: 'factory/3-a', head: sha('2') },
  ]);
  const bottom = h.byNumber[3]!,
    top = h.byNumber[4]!;
  const rewritten = sha('4');
  h.github.pulls[42] = mergedPull(bottom, bottom.head, sha('6'));
  h.github.pulls[43] = openPull(top);
  await h.desk().cycle();
  assert.equal((await h.work(3)).result, 'delivered');
  h.github.proof = query => samePatch(query, 'q'.repeat(64));
  h.github.pulls[43] = mergedPull(top, rewritten, sha('7'));
  await h.desk().cycle();
  const work = await h.work(4);
  assert.equal(work.result, 'open');
  assert.deepEqual(work.delivery?.observations.at(-1)?.outcome === 'identity-mismatch' && work.delivery.observations.at(-1)?.reasons, ['HEAD_NOT_OWN_CONTENT']);
  assert.ok(
    work.history.some(item => item.event === 'delivery-observed' && 'detail' in item && item.detail.includes('#43:identity-mismatch:HEAD_NOT_OWN_CONTENT')),
  );
  assert.ok(!work.history.some(item => item.event === 'delivery-content-proved'));
});

test('a pull request off the stack with a rewritten head stays refused and never reads the proof', async t => {
  const h = await stackHarness(t, [{ number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') }]);
  const work = h.byNumber[3]!;
  h.github.pulls[42] = mergedPull(work, sha('2'), sha('3'));
  await h.desk().cycle();
  const seen = await h.work(3);
  assert.equal(seen.result, 'open');
  assert.deepEqual(seen.delivery?.observations.at(-1)?.outcome === 'identity-mismatch' && seen.delivery.observations.at(-1)?.reasons, ['HEAD_NOT_OWN_CONTENT']);
  assert.deepEqual(h.proofReads(), [], 'the proof is only for a Stacked Work');
});

test('a Work cancelled by its Ticket closing after the refusal is delivered when the proof passes', async t => {
  const h = await stackHarness(t, [
    { number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') },
    { number: 4, pr: 43, branch: 'factory/4-b', base: 'factory/3-a', head: sha('2') },
  ]);
  const bottom = h.byNumber[3]!,
    top = h.byNumber[4]!;
  const rewritten = sha('4'),
    commit = sha('5');
  h.github.pulls[42] = mergedPull(bottom, bottom.head, sha('6'));
  h.github.pulls[43] = openPull(top);
  await h.desk().cycle();
  assert.equal((await h.work(3)).result, 'delivered');
  // The refusal the earlier release recorded, then the Ticket closes: two reads without authorization cancel the Work.
  await h.session.commit(async tx => {
    const record = (await tx.doc(works, top.work_id, null)).work!;
    record.delivery = {
      state: 'watching',
      pullRequest: structuredClone(ownPullRequestOf(record)!),
      observations: [{ at: '2026-11-14T10:03:51Z', observedAt: '2026-11-14T10:03:51Z', outcome: 'identity-mismatch', reasons: ['HEAD_NOT_OWN_CONTENT'] }],
      merge: null,
      lastReadAt: '2026-11-14T10:03:51Z',
      nextStep: 'The observed pull request is not the linked own pull request of this cycle: nothing is delivered. Operator must inspect it on GitHub.',
    };
  }, BACKGROUND_CONTEXT);
  assert.equal(await recordAuthorization(h.session, top.work_id, { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN'] }), 'recorded');
  assert.equal(await recordAuthorization(h.session, top.work_id, { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN'] }), 'cancelled');
  assert.equal((await h.work(4)).result, 'cancelled');
  // The pull request merges at the rewritten head and the proof passes: delivery prevails over the cancellation.
  h.github.pulls[43] = mergedPull(top, rewritten, commit);
  await h.desk().cycle();
  const work = await h.work(4);
  assert.equal(work.result, 'delivered');
  assert.equal(work.delivery?.merge?.headSha, rewritten);
  assert.equal(work.delivery?.merge?.mergeCommitSha, commit);
  assert.ok(work.cancellation);
  const events = work.history.map(item => item.event);
  assert.ok(events.indexOf('authorization-withdrawn') < events.indexOf('delivery-confirmed'));
  assert.ok(events.indexOf('cancel-requested') < events.indexOf('delivery-confirmed'));
  assert.match(detailOf(work, 'delivery-confirmed') ?? '', /cancel-requested:/);
  assert.ok(work.history.some(item => item.event === 'delivery-content-proved' && item.detail.includes(top.head) && item.detail.includes(rewritten)));
});

test('a proof read that does not conclude leaves the merge unconfirmed with the code of the read and reads it again', async t => {
  const h = await stackHarness(t, [
    { number: 3, pr: 42, branch: 'factory/3-a', base: 'main', head: sha('1') },
    { number: 4, pr: 43, branch: 'factory/4-b', base: 'factory/3-a', head: sha('2') },
  ]);
  const bottom = h.byNumber[3]!,
    top = h.byNumber[4]!;
  const rewritten = sha('4');
  h.github.pulls[42] = mergedPull(bottom, bottom.head, sha('6'));
  h.github.pulls[43] = openPull(top);
  await h.desk().cycle();
  assert.equal((await h.work(3)).result, 'delivered');
  h.github.proof = () => 'unavailable';
  h.github.pulls[43] = mergedPull(top, rewritten, sha('7'));
  await h.desk().cycle();
  let work = await h.work(4);
  assert.equal(work.result, 'open');
  assert.deepEqual(work.delivery?.observations.at(-1)?.outcome === 'merge-unconfirmed' && work.delivery.observations.at(-1)?.reasons, [
    'PROOF_NOT_COMPARED:GITHUB_QUERY_FAILED',
  ]);
  assert.match(work.delivery!.nextStep, /could not be compared yet \(PROOF_NOT_COMPARED:GITHUB_QUERY_FAILED\)/);
  assert.match(work.delivery!.nextStep, /reads it again on a later cycle and no action is needed/);
  h.github.proof = query => samePatch(query);
  await h.desk().cycle();
  work = await h.work(4);
  assert.equal(work.result, 'delivered');
  assert.equal(work.delivery?.merge?.headSha, rewritten);
});

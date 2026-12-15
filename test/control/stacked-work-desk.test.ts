import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { admitTicket, initialize } from '../../src/control/durable/admission.js';
import { createStackedWorkDesk } from '../../src/control/durable/stacked-work-desk.js';
import type { Session } from '../../src/control/durable/store.js';
import { openStore } from './flow-storage.js';
import { readWork, readWorks, works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { impediment } from '../../src/control/rules/impediment-owner.js';
import { ownPullRequestOf } from '../../src/control/rules/delivery.js';
import type { ObservedStackStop } from '../../src/control/types.js';
import { githubDoubles, scope, ticket, type Remote } from './doubles.js';
import { observedPull, readyPublication } from './readiness-fixtures.js';

const at = '2026-12-01T10:00:00.000Z';
const sha = (hex: string) => hex.repeat(40);

async function setup(t: { after(fn: () => Promise<void>): void }, remote: Remote = { issues: [], pulls: {} }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-stacked-work-'));
  const opened = await openStore(join(dir, 'control.sqlite'));
  await initialize(opened.session);
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const github = githubDoubles(remote);
  const observations: { work_id: string | null; outcome: string; reasons: string[] }[] = [];
  const desk = createStackedWorkDesk({
    session: opened.session,
    access: { repository: github.repository, repositories: [scope] },
    observe: (work_id, outcome, reasons = []) => {
      observations.push({ work_id, outcome, reasons });
    },
  });
  return { session: opened.session, github, desk, observations };
}

/** Admits a Work for `number` in the real store, with the queue settled and no impediment, shaped by `change`. */
async function seed(session: Session, number: number, change: (work: WorkRecord) => void) {
  const admitted = await admitTicket(session, {
    ticket: ticket(number),
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    observedAt: at,
    label: { id: 55, name: 'ready-for-agent' },
    publication: { observedAt: at, limitations: [] },
  });
  if (admitted.kind !== 'admitted') throw new Error('NOT_ADMITTED');
  await session.commit(async tx => {
    const work = (await tx.doc(works, admitted.work_id, null)).work!;
    work.queue = { ...work.queue, pending: false };
    work.impediments = [];
    change(work);
  }, BACKGROUND_CONTEXT);
  return admitted.work_id;
}

/** The Work's own published pull request `number` over `base`, from `branch` at `head`. */
function publish(work: WorkRecord, input: { branch: string; base: string; number: number; head: string }) {
  const publication = readyPublication(work.work_id, { headSha: input.head });
  Object.assign(publication, { branch: input.branch, base: input.base });
  Object.assign(publication.pullRequest!, {
    pullRequestId: 9000 + input.number,
    nodeId: `PR_node${input.number}`,
    number: input.number,
    url: `https://github.com/acme/project/pull/${input.number}`,
    headRef: input.branch,
    headSha: input.head,
    base: input.base,
  });
  work.publication = publication;
  work.pullRequest = { number: input.number, url: publication.pullRequest!.url };
  work.branch = input.branch;
}

/** The Work's latest Dependency evaluation names its Base to stack on. */
function stackedOn(work: WorkRecord, base: { work_id: string; label: string; number: number; pullRequest: number; branch: string }) {
  work.dependencies = {
    latest: {
      evaluationId: 'e-1',
      attemptId: 'a-1',
      source: 'github-rest',
      observedAt: at,
      evaluatedAt: at,
      access: [],
      completeness: 'complete',
      conclusion: 'pending',
      blockers: [],
      reasons: [],
      limitations: [],
      stackedOn: {
        work_id: base.work_id,
        label: base.label,
        url: `https://github.com/acme/project/issues/${base.number}`,
        pullRequest: base.pullRequest,
        branch: base.branch,
      },
    },
    lastComplete: null,
  };
}

/** The Work's record on a native stack, right above its Base's pull request. */
function stacked(work: WorkRecord, input: { base: string; ticket: string; basePullRequest: number; stack: number }) {
  work.stack = { ...input, at };
}

/** The Work Delivered by the merge of `number`, whose merge commit GitHub gave (`commit`) or not yet (`null`). */
function delivered(work: WorkRecord, commit: string | null) {
  work.result = 'delivered';
  const own = work.publication!.pullRequest!;
  work.delivery = {
    state: 'delivered',
    pullRequest: ownPullRequestOf(work)!,
    observations: [],
    merge: {
      mergedAt: at,
      mergeCommitSha: commit,
      ...(commit ? { mergeCommitOrigin: { from: 'pull-request' as const } } : {}),
      headSha: own.headSha,
      pullRequestId: own.pullRequestId,
      number: own.number,
      url: own.url,
      confirmedAt: at,
      observedAt: at,
      duringActivity: null,
    },
    nextStep: '',
  };
}

/** #1 published with pull request #7 over the trunk, at `a`*40. */
async function withBase(session: Session, change: (work: WorkRecord) => void = () => {}) {
  return seed(session, 1, work => {
    publish(work, { branch: 'factory/1-a', base: 'main', number: 7, head: sha('a') });
    change(work);
  });
}

const pickStop = (stop: ObservedStackStop | null | undefined) =>
  stop && {
    cause: stop.cause,
    code: 'code' in stop ? stop.code : null,
    pullRequest: 'pullRequest' in stop ? stop.pullRequest : null,
    basePullRequest: 'basePullRequest' in stop ? stop.basePullRequest : null,
    top: 'top' in stop ? stop.top : null,
  };

test('the desk joins a Work published over its Base branch to the native stack of its Base and counts the read', async t => {
  const { session, github, desk, observations } = await setup(t);
  const base = await withBase(session);
  const above = await seed(session, 2, work => {
    publish(work, { branch: 'factory/2-b', base: 'factory/1-a', number: 8, head: sha('b') });
    stackedOn(work, { work_id: base, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
  });
  const listing = await readWorks(session);
  const work = listing.find(item => item.work_id === above)!;
  assert.equal(await desk.supervise(work, listing), 1, 'one GitHub read for the join');
  const joined = (await readWork(session, above))!;
  assert.deepEqual([joined.stack?.base, joined.stack?.ticket, joined.stack?.basePullRequest, joined.stack?.stack], [base, '#1', 7, 1]);
  assert.ok(joined.history.some(item => item.event === 'stack-joined'));
  assert.deepEqual(
    github.calls.filter(call => call.method === 'joinStack').map(call => call.args),
    [{ basePullRequest: 7, pullRequest: 8, baseOnStack: false }],
  );
  assert.deepEqual(observations, [{ work_id: above, outcome: 'stack-joined', reasons: [] }]);
});

test('a join refused by a stack a person arranged stops the Work with join-refused and writes nothing', async t => {
  const remote: Remote = { issues: [], pulls: {}, nativeStacks: [[7, 99]] };
  const { session, github, desk, observations } = await setup(t, remote);
  const base = await withBase(session);
  const above = await seed(session, 2, work => {
    publish(work, { branch: 'factory/2-b', base: 'factory/1-a', number: 8, head: sha('b') });
    stackedOn(work, { work_id: base, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
  });
  const listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === above)!,
      listing,
    ),
    1,
  );
  const stopped = (await readWork(session, above))!;
  assert.equal(stopped.stack, undefined, 'never stacked over the pull request of a person');
  assert.deepEqual(pickStop(stopped.stackStop), {
    cause: 'join-refused',
    code: 'BASE_NOT_STACK_TOP',
    pullRequest: 8,
    basePullRequest: 7,
    top: 99,
  });
  assert.deepEqual(
    stopped.impediments.map(item => item.code),
    ['STACK_STOPPED'],
  );
  assert.ok(stopped.history.some(item => item.event === 'stack-stopped'));
  assert.deepEqual(remote.nativeStacks, [[7, 99]], 'the stack of a person is left as it is');
  assert.equal(github.calls.filter(call => call.method === 'changePullBase').length, 0);
  assert.deepEqual(observations, [{ work_id: above, outcome: 'stack-stopped', reasons: ['join-refused'] }]);
});

test('a Work published over the trunk takes its own pile to the top of the stack of its Dependency', async t => {
  const remote: Remote = {
    issues: [],
    pulls: {},
    nativeStacks: [
      [7, 8],
      [11, 12],
    ],
  };
  const { session, github, desk, observations } = await setup(t, remote);
  const first = await withBase(session);
  await seed(session, 2, work => {
    publish(work, { branch: 'factory/2-b', base: 'factory/1-a', number: 8, head: sha('b') });
    stackedOn(work, { work_id: first, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
    stacked(work, { base: first, ticket: '#1', basePullRequest: 7, stack: 1 });
  });
  const movedBase = await seed(session, 5, work => {
    publish(work, { branch: 'factory/5-e', base: 'main', number: 11, head: sha('e') });
    stackedOn(work, { work_id: first, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
  });
  const above = await seed(session, 6, work => {
    publish(work, { branch: 'factory/6-f', base: 'factory/5-e', number: 12, head: sha('f') });
    stackedOn(work, { work_id: movedBase, label: '#5', number: 5, pullRequest: 11, branch: 'factory/5-e' });
    stacked(work, { base: movedBase, ticket: '#5', basePullRequest: 11, stack: 2 });
  });
  const listing = await readWorks(session);
  const moved = listing.find(item => item.work_id === movedBase)!;
  assert.equal(await desk.supervise(moved, listing), 1, 'the stack read of the move is counted');
  assert.deepEqual(
    github.calls.filter(call => call.method === 'moveStack').map(call => call.args),
    [{ stack: 2, pullRequests: [11, 12], base: 'factory/2-b' }],
    'the whole pile moved onto the top of the stack of its Dependency',
  );
  const movedRecord = (await readWork(session, movedBase))!;
  assert.deepEqual([movedRecord.publication?.base, movedRecord.publication?.pullRequest?.base], ['factory/2-b', 'factory/2-b']);
  assert.deepEqual(
    [movedRecord.stack?.base, movedRecord.stack?.ticket, movedRecord.stack?.basePullRequest, movedRecord.stack?.stack],
    [listing.find(item => item.ticket.number === 2)!.work_id, '#2', 8, null],
    'the top became its Base, waiting to contain its head to join',
  );
  assert.ok(movedRecord.history.some(item => item.event === 'stack-retargeted'));
  assert.equal((await readWork(session, above))!.stack?.stack, null, 'the Work above left its old stack in the record');
  assert.deepEqual(observations, [{ work_id: movedBase, outcome: 'stack-retargeted', reasons: [] }]);
});

test('a Work below closed without merge stops the Work above it, with no GitHub read', async t => {
  const { session, github, desk, observations } = await setup(t);
  const base = await withBase(session, work => {
    work.result = 'closed-unmerged';
    work.closure = { observedAt: at, pullRequest: 7, reopen: null, nextStep: 'reopen #7 to continue' };
    work.impediments = [impediment({ code: 'PULL_REQUEST_CLOSED_UNMERGED', scope: 'work', since: at, nextStep: 'reopen #7 to continue' })];
  });
  const above = await seed(session, 2, work => {
    publish(work, { branch: 'factory/2-b', base: 'factory/1-a', number: 8, head: sha('b') });
    stackedOn(work, { work_id: base, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
    stacked(work, { base, ticket: '#1', basePullRequest: 7, stack: 1 });
  });
  const listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === above)!,
      listing,
    ),
    0,
    'no GitHub read for a stop',
  );
  const stopped = (await readWork(session, above))!;
  assert.equal(stopped.stackStop?.cause, 'base-closed');
  assert.deepEqual(stopped.stackStop && 'stopped' in stopped.stackStop ? stopped.stackStop.stopped : null, {
    work_id: base,
    ticket: '#1',
    pullRequest: 7,
  });
  assert.deepEqual(
    stopped.impediments.map(item => item.code),
    ['STACK_STOPPED'],
  );
  assert.ok(stopped.history.some(item => item.event === 'stack-stopped'));
  assert.equal(github.calls.length, 0, 'a stop above a closed Work reads nothing of GitHub');
  assert.deepEqual(observations, [{ work_id: above, outcome: 'stack-stopped', reasons: ['base-closed'] }]);
  // The same stop on the next pass changes nothing: no commit and no new observation.
  const again = await readWorks(session);
  assert.equal(
    await desk.supervise(
      again.find(item => item.work_id === above)!,
      again,
    ),
    0,
  );
  assert.equal(observations.length, 1);
  assert.equal((await readWork(session, above))!.stackStop?.since, stopped.stackStop?.since);
});

test('the absent Base branch blocks the Work and lifts the block once the branch is back', async t => {
  const remote: Remote = { issues: [], pulls: {}, refs: {} };
  const { session, github, desk, observations } = await setup(t, remote);
  const base = await withBase(session);
  const blocked = await seed(session, 2, work => {
    stackedOn(work, { work_id: base, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
    work.baseAbsent = { branch: 'factory/1-a', base: '#1', since: at };
    work.impediments = [impediment({ code: 'ORIGIN_BASE_ABSENT', scope: 'work', since: at, nextStep: 'push the branch back' })];
  });
  const listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === blocked)!,
      listing,
    ),
    1,
    'origin was asked',
  );
  assert.deepEqual(
    github.calls.filter(call => call.method === 'findPublication').map(call => (call.args as { knownBranches: string[] }).knownBranches),
    [['factory/1-a', 'factory/1-a']],
    'exactly one origin read, in the pass, counted as the Work GitHub read',
  );
  const still = (await readWork(session, blocked))!;
  assert.deepEqual(still.baseAbsent, { branch: 'factory/1-a', base: '#1', since: at });
  assert.deepEqual(
    still.impediments.map(item => item.code),
    ['ORIGIN_BASE_ABSENT'],
  );
  assert.deepEqual(observations, [], 'a block that persists says nothing');
  // The branch is back on origin: the next pass lifts the block and tells the dispatcher.
  remote.refs!['factory/1-a'] = sha('c');
  const after = await readWork(session, blocked);
  assert.equal(await desk.supervise(after!, await readWorks(session)), 1);
  const lifted = (await readWork(session, blocked))!;
  assert.equal(lifted.baseAbsent, null);
  assert.deepEqual(lifted.impediments, []);
  assert.deepEqual(observations, [{ work_id: blocked, outcome: 'base-absent-lifted', reasons: ['factory/1-a'] }]);
});

test('the merge commit of a delivered Base is completed on demand and the wait lifts once it is known', async t => {
  const commit = sha('4');
  const merged = observedPull({ state: 'closed', merged: true, headSha: sha('a') });
  merged.pullRequest = { ...merged.pullRequest, headRef: 'factory/1-a', baseRef: 'main', mergeCommitSha: commit };
  const remote: Remote = { issues: [], pulls: {}, pullRequests: { 7: merged }, ownMerges: { mergedAt: { 7: at } } };
  const { session, github, desk, observations } = await setup(t, remote);
  const base = await withBase(session, work => delivered(work, null));
  const waiting = await seed(session, 2, work => {
    const publication = readyPublication(work.work_id);
    publication.state = 'awaiting-discovery';
    publication.base = 'factory/1-a';
    publication.pullRequest = null;
    work.publication = publication;
  });
  let listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === waiting)!,
      listing,
    ),
    0,
    'no GitHub read for the wait',
  );
  const recorded = (await readWork(session, waiting))!;
  assert.deepEqual(
    [recorded.baseMergeCommitUnread?.code, recorded.baseMergeCommitUnread?.base, recorded.baseMergeCommitUnread?.branch],
    ['BASE_MERGE_COMMIT_UNREAD', base, 'factory/1-a'],
  );
  assert.deepEqual(observations, [{ work_id: waiting, outcome: 'base-merge-unread-waiting', reasons: ['factory/1-a'] }]);
  // The pass reads the delivered Base own pull request, completes the commit on the Base and says a commit was recorded.
  assert.equal(await desk.completeBaseMerges(listing), true);
  listing = await readWorks(session);
  assert.equal(await desk.completeBaseMerges(listing), false, 'once completed, nothing else is read');
  const completed = (await readWork(session, base))!;
  assert.equal(completed.delivery?.merge?.mergeCommitSha, commit);
  assert.deepEqual(
    completed.history.flatMap(item => (item.event === 'delivery-merge-completed' ? [item.detail] : [])),
    [`#7:${commit}:pull-request`],
  );
  assert.deepEqual(
    github.calls.filter(call => call.method === 'readOwnMerge').map(call => (call.args as { number: number }).number),
    [7],
    'one read of the Base own pull request, only until the commit is known',
  );
  // The Works see the commit recorded in the same pass: the wait lifts.
  listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === waiting)!,
      listing,
    ),
    0,
  );
  assert.equal((await readWork(session, waiting))!.baseMergeCommitUnread, null);
  assert.deepEqual(observations.at(-1), { work_id: waiting, outcome: 'base-merge-unread-lifted', reasons: [] });
});

test('the desk counts the GitHub reads of the Base branch and of the stack together', async t => {
  const remote: Remote = { issues: [], pulls: {}, refs: { 'factory/1-a': sha('c') } };
  const { session, github, desk, observations } = await setup(t, remote);
  const base = await withBase(session);
  const above = await seed(session, 2, work => {
    publish(work, { branch: 'factory/2-b', base: 'factory/1-a', number: 8, head: sha('b') });
    stackedOn(work, { work_id: base, label: '#1', number: 1, pullRequest: 7, branch: 'factory/1-a' });
    work.baseAbsent = { branch: 'factory/1-a', base: '#1', since: at };
    work.impediments = [impediment({ code: 'ORIGIN_BASE_ABSENT', scope: 'work', since: at, nextStep: 'push the branch back' })];
  });
  const listing = await readWorks(session);
  assert.equal(
    await desk.supervise(
      listing.find(item => item.work_id === above)!,
      listing,
    ),
    2,
    'origin and the stack together',
  );
  assert.deepEqual(
    [github.calls.filter(call => call.method === 'findPublication').length, github.calls.filter(call => call.method === 'joinStack').length],
    [1, 1],
  );
  assert.deepEqual(
    observations.map(item => item.outcome),
    ['base-absent-lifted', 'stack-joined'],
  );
  assert.equal((await readWork(session, above))!.baseAbsent, null);
  assert.equal((await readWork(session, above))!.stack?.stack, 1);
});

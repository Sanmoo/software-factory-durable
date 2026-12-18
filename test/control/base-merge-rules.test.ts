import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  baseMergeCandidate,
  baseMergeCommitUnread,
  baseMergeCommitUnreadStep,
  baseMergeQuery,
  baseMergeReasons,
  baseMergedReason,
  deliveredBaseRefs,
  deliveredBaseOf,
  deliveredBaseUnreadOf,
  leftStack,
  retargetedTarget,
  sameBaseMergeCommitUnread,
  trunkMove,
  unreadBaseMerges,
  type BaseMergeFacts,
} from '../../src/control/rules/base-merge.js';

// Rule level (Q11): GitHub's rebase of a stacked pull request after its Base's merge, told from a person's change by its signals only.
const oldHead = '1'.repeat(40);
const newHead = '2'.repeat(40);
const baseHead = '3'.repeat(40);
const mergeCommit = '4'.repeat(40);
const stacked = {
  result: 'open',
  repository: { base: 'main', repositoryId: 3 },
  stack: { base: 'w-base' },
  publication: { base: 'factory/1-a', pullRequest: { headSha: oldHead } },
};
const base = {
  work_id: 'w-base',
  result: 'delivered',
  publication: { branch: 'factory/1-a' },
  delivery: { merge: { headSha: baseHead, mergeCommitSha: mergeCommit } },
};
const pull = { state: 'open' as const, merged: false, baseRef: 'main', headSha: newHead };
const adoption = baseMergeCandidate(stacked, [base], pull)!;
const patch = (mergeBase: string, digest = 'p'.repeat(64)) => ({ state: 'complete' as const, mergeBase, behindBy: 0, patch: digest });
const observed = (overrides: Partial<Extract<BaseMergeFacts, { kind: 'observed' }>> = {}): BaseMergeFacts => ({
  kind: 'observed',
  events: ['labeled', 'automatic_base_change_succeeded', 'head_ref_force_pushed'],
  before: patch(baseHead),
  after: patch(mergeCommit),
  ...overrides,
});

test('a Stacked Work whose delivered Base was merged, with its pull request now on the trunk at a new head, is a candidate', () => {
  assert.deepEqual(adoption, {
    baseWork: 'w-base',
    baseHead,
    mergeCommit,
    from: { branch: 'factory/1-a', head: oldHead },
    to: { branch: 'main', head: newHead },
  });
  assert.deepEqual(baseMergeQuery(adoption, 8), {
    number: 8,
    before: { from: baseHead, to: oldHead },
    after: { from: mergeCommit, to: newHead },
  });
});

test('no candidate without a delivered Base with a merge commit, a stack or an open pull request on the trunk', () => {
  for (const [label, work, bases, observedPull] of [
    ['Base not delivered', stacked, [{ ...base, result: 'open' }], pull],
    ['merge commit unknown', stacked, [{ ...base, delivery: { merge: { headSha: baseHead, mergeCommitSha: null } } }], pull],
    ['not on a stack, no Delivered Base of that branch in the repository', { ...stacked, stack: null }, [base], pull],
    ['already on the trunk', { ...stacked, publication: { ...stacked.publication, base: 'main' } }, [base], pull],
    ['another base than the Base branch', { ...stacked, publication: { ...stacked.publication, base: 'factory/9-z' } }, [base], pull],
    ['retargeted elsewhere', stacked, [base], { ...pull, baseRef: 'release' }],
    ['merged', stacked, [base], { ...pull, merged: true }],
    ['Work not open', { ...stacked, result: 'cancelled' }, [base], pull],
    ['pull request closed', stacked, [base], { ...pull, state: 'closed' }],
    ['no publication', { ...stacked, publication: null }, [base], pull],
    ['delivered Base without a delivery record', stacked, [{ ...base, delivery: null }], pull],
    [
      'Base published on the trunk itself',
      { ...stacked, publication: { ...stacked.publication, base: 'main' } },
      [{ ...base, publication: { branch: 'main' } }],
      pull,
    ],
  ] as const)
    assert.equal(baseMergeCandidate(work, bases, observedPull), null, label);
});

test("without the stack's record, the Delivered Base is the one Work Delivered in the repository whose branch the publication targets", () => {
  const unstacked = {
    ...stacked,
    stack: null,
    publication: { base: 'factory/1-a', pullRequest: null, verified: { head: oldHead }, attempts: [{ head: oldHead }] },
  };
  const delivered = { ...base, repository: { repositoryId: 3 } };
  assert.deepEqual(baseMergeCandidate(unstacked, [delivered], pull), adoption, 'the own pull request without a link, adopted as with the stack');
  assert.deepEqual(
    baseMergeCandidate({ result: 'open', repository: unstacked.repository, publication: unstacked.publication }, [delivered], pull),
    adoption,
    'a stack never recorded',
  );
  for (const [label, bases] of [
    ['no Delivered Work of that branch', [{ ...delivered, publication: { branch: 'factory/9-z' } }]],
    ['the Work of that branch not Delivered', [{ ...delivered, result: 'open' }]],
    ['the Work of that branch in another repository', [{ ...delivered, repository: { repositoryId: 4 } }]],
    ['two Delivered Works of that branch', [delivered, { ...delivered, work_id: 'w-other' }]],
  ] as const)
    assert.equal(baseMergeCandidate(unstacked, bases, pull), null, label);
  assert.equal(baseMergeCandidate({ ...unstacked, stack: { base: 'w-other' } }, [delivered], pull), null, 'a recorded stack names its Base');
});

test('every signal present adopts: automatic base change before the force push, new head on the merge commit, same patch', () => {
  assert.deepEqual(baseMergeReasons(adoption, observed()), []);
});

test('a missing signal is a reason, so the change stays what it is today', () => {
  for (const [facts, reasons] of [
    [observed({ events: ['base_ref_changed', 'head_ref_force_pushed'] }), ['AUTOMATIC_BASE_CHANGE_ABSENT']],
    [observed({ events: ['automatic_base_change_succeeded', 'head_ref_force_pushed', 'base_ref_changed'] }), ['BASE_CHANGED_BY_PERSON']],
    [observed({ events: ['head_ref_force_pushed', 'automatic_base_change_succeeded'] }), ['FORCE_PUSH_AFTER_BASE_CHANGE_ABSENT']],
    [observed({ after: patch('5'.repeat(40)) }), ['NEW_HEAD_NOT_ON_BASE_MERGE']],
    [observed({ after: { ...patch(mergeCommit), behindBy: 1 } }), ['NEW_HEAD_NOT_ON_BASE_MERGE']],
    [observed({ after: patch(mergeCommit, 'q'.repeat(64)) }), ['PATCH_CHANGED']],
    [observed({ before: { state: 'unknown', code: 'FILE_PATCH_ABSENT' } }), ['PREVIOUS_HEAD_NOT_COMPARED:FILE_PATCH_ABSENT']],
    [observed({ after: { state: 'unknown', code: 'COMPARISON_FILES_CAPPED' } }), ['NEW_HEAD_NOT_COMPARED:COMPARISON_FILES_CAPPED']],
    [{ kind: 'unavailable', code: 'GITHUB_QUERY_FAILED' }, ['BASE_MERGE_NOT_READ:GITHUB_QUERY_FAILED']],
  ] as const)
    assert.deepEqual(baseMergeReasons(adoption, facts), reasons);
});

test('GitHub only retargeting the pull request, at the same head, is a candidate told by its events alone: no force push, nothing compared', () => {
  const retargeted = baseMergeCandidate(stacked, [base], { ...pull, headSha: oldHead })!;
  assert.deepEqual(
    [retargeted.from, retargeted.to],
    [
      { branch: 'factory/1-a', head: oldHead },
      { branch: 'main', head: oldHead },
    ],
  );
  const unknown = { state: 'unknown' as const, code: 'FILE_PATCH_ABSENT' };
  for (const [events, reasons] of [
    [['automatic_base_change_succeeded'], []],
    [['automatic_base_change_succeeded', 'base_ref_changed'], ['BASE_CHANGED_BY_PERSON']],
    [['base_ref_changed'], ['AUTOMATIC_BASE_CHANGE_ABSENT']],
  ] as const)
    assert.deepEqual(baseMergeReasons(retargeted, observed({ events, before: unknown, after: unknown })), reasons, events.join(','));
});

// The Factory's own push of the stacked pull request over the Base's branch, during GitHub's retarget after the Base's merge (#1124).
const ownPush = baseMergeCandidate(stacked, [base], pull, true)!;
const contains = (overrides: Partial<Extract<BaseMergeFacts, { kind: 'observed' }>> = {}): BaseMergeFacts => ({
  kind: 'observed',
  events: ['automatic_base_change_succeeded'],
  before: patch(baseHead),
  after: patch('5'.repeat(40)),
  ...overrides,
});

test("the Factory's own new head on the trunk is a candidate whose comparison is the Base's merged head with that new head", () => {
  assert.deepEqual(ownPush, { ...adoption, ownPush: true });
  assert.deepEqual(baseMergeQuery(ownPush, 8), { number: 8, before: { from: baseHead, to: newHead }, after: { from: mergeCommit, to: newHead } });
  assert.equal(baseMergeCandidate(stacked, [base], { ...pull, headSha: oldHead }, true)?.ownPush, undefined, 'the same head is only a retarget');
});

test("the Factory's own push is adopted on GitHub's retarget and the Base's merged head in it, whatever the order of the push", () => {
  for (const events of [
    ['automatic_base_change_succeeded'],
    ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
    ['head_ref_force_pushed', 'automatic_base_change_succeeded'],
    ['labeled', 'automatic_base_change_succeeded', 'labeled'],
  ])
    assert.deepEqual(baseMergeReasons(ownPush, contains({ events })), [], events.join(','));
});

test("each missing condition of the Factory's own push is its reason", () => {
  for (const [label, facts, reasons] of [
    ['no retarget by GitHub', contains({ events: ['base_ref_changed'] }), ['AUTOMATIC_BASE_CHANGE_ABSENT']],
    ['a person changed the base after it', contains({ events: ['automatic_base_change_succeeded', 'base_ref_changed'] }), ['BASE_CHANGED_BY_PERSON']],
    ["the Base's merged head is not in the new head", contains({ before: patch('9'.repeat(40)) }), ['NEW_HEAD_WITHOUT_BASE_HEAD']],
    ['the new head not compared', contains({ before: { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } }), ['NEW_HEAD_NOT_COMPARED:GITHUB_QUERY_FAILED']],
    [
      'both',
      contains({ events: ['automatic_base_change_succeeded', 'base_ref_changed'], before: patch('9'.repeat(40)) }),
      ['BASE_CHANGED_BY_PERSON', 'NEW_HEAD_WITHOUT_BASE_HEAD'],
    ],
    ['not read', { kind: 'unavailable', code: 'GITHUB_QUERY_FAILED' }, ['BASE_MERGE_NOT_READ:GITHUB_QUERY_FAILED']],
  ] as const)
    assert.deepEqual(baseMergeReasons(ownPush, facts), reasons, label);
});

// The delivery of the Base before the Stacked Work's own pull request exists: the Work leaves the stack and is rebased onto the trunk.
const verifiedHead = '6'.repeat(40);
const reviewedBase = '7'.repeat(40);
const unpublished = {
  result: 'open',
  repository: { base: 'main', repositoryId: 3 },
  publication: {
    state: 'awaiting-discovery',
    base: 'factory/1-a',
    basisExecutionId: 'e-1',
    pullRequest: null,
    verified: { head: verifiedHead },
    attempts: [],
  },
  executions: [{ executionId: 'e-1', request: { baseCommit: '8'.repeat(40) }, review: { rounds: [{ versions: { base: reviewedBase } }] } }],
};
const deliveredBase = { ...base, repository: { repositoryId: 3 } };
const at = '2026-12-07T00:00:00.000Z';

test("a Work without its own pull request, published over a delivered Base's branch, has that Base delivered", () => {
  assert.deepEqual(deliveredBaseOf('factory/1-a', unpublished.repository, [deliveredBase]), { work_id: 'w-base', branch: 'factory/1-a', mergeCommit });
  const unlinked = { ...deliveredBase, publication: null, branch: 'factory/1-a' };
  assert.equal(deliveredBaseOf('factory/1-a', unpublished.repository, [unlinked])?.work_id, 'w-base', 'by its own branch, without a publication');
  for (const [label, branch, bases] of [
    ['over the trunk', 'main', [deliveredBase]],
    ['over the trunk, a Base published on the trunk itself', 'main', [{ ...deliveredBase, publication: { branch: 'main' } }]],
    ['over another branch', 'factory/9-z', [deliveredBase]],
    ['Base still open', 'factory/1-a', [{ ...deliveredBase, result: 'open' }]],
    ['merge commit unknown', 'factory/1-a', [{ ...deliveredBase, delivery: { merge: { headSha: baseHead, mergeCommitSha: null } } }]],
    ['Base of another repository', 'factory/1-a', [{ ...deliveredBase, repository: { repositoryId: 4 } }]],
    ['Base of no known repository', 'factory/1-a', [base]],
    ['delivery without merge', 'factory/1-a', [{ ...deliveredBase, delivery: { merge: null } }]],
    ['delivery unknown', 'factory/1-a', [{ ...deliveredBase, delivery: null }]],
  ] as const)
    assert.equal(deliveredBaseOf(branch, unpublished.repository, bases), null, label);
});

test("the delivery of the Base explains the trunk moved to its merge commit and the Base's branch deleted", () => {
  assert.deepEqual(deliveredBaseRefs('factory/1-a', unpublished.repository, [deliveredBase]), {
    trunk: 'main',
    mergeCommit,
    baseBranch: 'factory/1-a',
  });
  assert.equal(deliveredBaseRefs('factory/1-a', unpublished.repository, [{ ...deliveredBase, result: 'open' }]), null, 'Base still open');
  assert.equal(deliveredBaseRefs('factory/9-z', unpublished.repository, [deliveredBase]), null, 'over another branch');
});

test('the Repair onto the trunk replays only the reviewed commits of the Work: over the base they were reviewed on, onto the merge commit', () => {
  assert.deepEqual(baseMergedReason(unpublished, [deliveredBase], at), {
    code: 'BASE_MERGED',
    subject: 'main',
    headSha: verifiedHead,
    baseTip: mergeCommit,
    upstream: reviewedBase,
    observedAt: at,
    evidence: ['base-work:w-base', `merge-commit:${mergeCommit}`, `upstream:${reviewedBase}`],
  });
  const unreviewed = { ...unpublished, executions: [{ executionId: 'e-1', request: { baseCommit: '8'.repeat(40) } }] };
  assert.equal(baseMergedReason(unreviewed, [deliveredBase], at)?.upstream, '8'.repeat(40), 'without a reviewed round, the base it started on');
  const twice = {
    ...unpublished,
    executions: [{ ...unpublished.executions[0]!, review: { rounds: [{ versions: { base: '9'.repeat(40) } }, { versions: { base: reviewedBase } }] } }],
  };
  assert.equal(baseMergedReason(twice, [deliveredBase], at)?.upstream, reviewedBase, 'the last round reviewed it');
  const noRound = { ...unpublished, executions: [{ ...unpublished.executions[0]!, review: { rounds: [] } }] };
  assert.equal(baseMergedReason(noRound, [deliveredBase], at)?.upstream, '8'.repeat(40), 'a review without rounds, the base it started on');
  const basisLater = {
    ...unpublished,
    executions: [{ executionId: 'e-0', request: { baseCommit: '9'.repeat(40) } }, ...unpublished.executions],
  };
  assert.equal(baseMergedReason(basisLater, [deliveredBase], at)?.upstream, reviewedBase, 'the basis Execution, not an earlier one');
  const earlier = { ...unpublished, publication: { ...unpublished.publication, attempts: [{ head: '9'.repeat(40) }] } };
  assert.equal(baseMergedReason(earlier, [deliveredBase], at)?.code, 'BASE_MERGED', 'an attempt of an earlier head');
  const requested = { ...unpublished, publication: { ...unpublished.publication, state: 'requested' } };
  assert.equal(baseMergedReason(requested, [deliveredBase], at)?.code, 'BASE_MERGED', 'a publication requested but never attempted');
  const released = {
    ...unpublished,
    publication: { ...unpublished.publication, attempts: [{ head: verifiedHead }], baseDelivered: { head: verifiedHead } },
  };
  assert.equal(
    baseMergedReason(released, [deliveredBase], at)?.code,
    'BASE_MERGED',
    "an attempt the Base's delivery released (it left no pull request, the Base's branch deleted)",
  );
});

test('no Repair onto the trunk with an own pull request, nothing verified, an attempted publication or no delivered Base', () => {
  const publication = unpublished.publication;
  for (const [label, work, bases] of [
    ['Base still open', unpublished, [{ ...deliveredBase, result: 'open' }]],
    ['own pull request', { ...unpublished, publication: { ...publication, pullRequest: { headSha: 'd'.repeat(40) } } }, [deliveredBase]],
    ['nothing verified', { ...unpublished, publication: { ...publication, verified: null } }, [deliveredBase]],
    ['no publication', { ...unpublished, publication: null }, [deliveredBase]],
    ['published over the trunk', { ...unpublished, publication: { ...publication, base: 'main' } }, [deliveredBase]],
    ['attempted', { ...unpublished, publication: { ...publication, state: 'requested', attempts: [{ head: verifiedHead }] } }, [deliveredBase]],
    [
      'attempted, an earlier head released',
      { ...unpublished, publication: { ...publication, attempts: [{ head: verifiedHead }], baseDelivered: { head: '9'.repeat(40) } } },
      [deliveredBase],
    ],
    ['blocked', { ...unpublished, publication: { ...publication, state: 'blocked' } }, [deliveredBase]],
    ['Work not open', { ...unpublished, result: 'cancelled' }, [deliveredBase]],
    ['basis Execution unknown', { ...unpublished, executions: [] }, [deliveredBase]],
  ] as const)
    assert.equal(baseMergedReason(work, bases, at), null, label);
});

test("a Work leaves its stack when an Execution starts over the trunk after the last one started over a Base's branch", () => {
  const over = (base: string) => ({ request: { base } });
  assert.equal(leftStack([over('main'), over('factory/1-a')], 'main', 'main'), 'factory/1-a');
  assert.equal(leftStack([over('factory/1-a')], 'factory/1-a', 'main'), null, 'still over its Base');
  assert.equal(leftStack([over('factory/1-a'), over('main')], 'main', 'main'), null, 'already over the trunk');
  assert.equal(leftStack([], 'main', 'main'), null, 'a first Execution');
  assert.equal(leftStack([over('factory/1-a')], 'main', 'main'), 'factory/1-a', 'after a single Execution over the Base');
  assert.equal(leftStack([over('factory/1-a'), over('factory/1-a'), over('main')], 'main', 'main'), null, 'the last Execution decides');
});

test("a Work continuing its branch over the trunk after the delivery of the Base it started over moves onto that Base's merge commit", () => {
  const startedOn = '8'.repeat(40);
  const run = (executionId: string, base: string, baseCommit: string | null, restarted = false) => ({
    executionId,
    request: { base, baseCommit },
    ...(restarted ? { bootNotice: { origin: 'restarted' as const } } : {}),
  });
  const input = {
    executions: [run('e-1', 'factory/1-a', startedOn)],
    base: 'main',
    repository: unpublished.repository,
    bases: [deliveredBase],
    continued: true,
  };
  assert.deepEqual(trunkMove(input), { baseWork: 'w-base', upstream: startedOn, onto: mergeCommit });
  const later = [run('e-0', 'factory/1-a', null), run('e-1', 'factory/1-a', startedOn), run('e-2', 'main', mergeCommit)];
  assert.deepEqual(trunkMove({ ...input, executions: later }), { baseWork: 'w-base', upstream: startedOn, onto: mergeCommit }, 'after an earlier move too');
  for (const [label, changed] of [
    ['a branch not on origin (no commit of its own)', { continued: false }],
    ['still over its Base', { base: 'factory/1-a' }],
    ['a first Execution', { executions: [] }],
    ['started over the trunk', { executions: [run('e-1', 'main', startedOn)] }],
    ['Base not delivered', { bases: [{ ...deliveredBase, result: 'open' }] }],
    ['restarted over the trunk since', { executions: [run('e-1', 'factory/1-a', startedOn), run('e-2', 'main', '9'.repeat(40), true)] }],
    ['started on the merge commit itself', { executions: [run('e-1', 'factory/1-a', mergeCommit)] }],
  ] as const)
    assert.equal(trunkMove({ ...input, ...changed }), null, label);
});

// A Delivered Base whose merge was confirmed without a known merge commit (the API version in use no longer sends it on the pull request):
// nothing is published nor activated against its branch, and the commit is completed on demand by a later read of its own pull request.
const unreadBase = { ...deliveredBase, delivery: { merge: { headSha: baseHead, mergeCommitSha: null } } };

test('a Delivered Base whose merge commit is not known is found by its branch, so its commit can be completed on demand', () => {
  assert.deepEqual(deliveredBaseUnreadOf('factory/1-a', unpublished.repository, [unreadBase]), { work_id: 'w-base', branch: 'factory/1-a' });
  const unlinked = { ...unreadBase, publication: null, branch: 'factory/1-a' };
  assert.deepEqual(deliveredBaseUnreadOf('factory/1-a', unpublished.repository, [unlinked]), { work_id: 'w-base', branch: 'factory/1-a' }, 'by its own branch');
  for (const [label, branch, bases] of [
    ['the commit is known', 'factory/1-a', [deliveredBase]],
    ['over the trunk', 'main', [unreadBase]],
    ['over another branch', 'factory/9-z', [unreadBase]],
    ['Base still open', 'factory/1-a', [{ ...unreadBase, result: 'open' }]],
    ['Base of another repository', 'factory/1-a', [{ ...unreadBase, repository: { repositoryId: 4 } }]],
    ['delivery without merge', 'factory/1-a', [{ ...unreadBase, delivery: { merge: null } }]],
    ['delivery unknown', 'factory/1-a', [{ ...unreadBase, delivery: null }]],
    ['publication on the trunk itself', 'main', [{ ...unreadBase, publication: { branch: 'main' } }]],
  ] as const)
    assert.equal(deliveredBaseUnreadOf(branch, unpublished.repository, bases), null, label);
});

test('an open Work whose publication targets the branch of a Delivered Base waits for its merge commit', () => {
  const work = (state: string, pullRequest: unknown = null) => ({ ...unpublished, publication: { ...unpublished.publication, state, pullRequest } });
  for (const state of ['awaiting-discovery', 'requested'])
    assert.deepEqual(baseMergeCommitUnread(work(state), [unreadBase]), { work_id: 'w-base', branch: 'factory/1-a' }, state);
  for (const [label, candidate, bases] of [
    ['its own pull request exists', work('published', { headSha: verifiedHead }), [unreadBase]],
    ['already blocked', work('blocked'), [unreadBase]],
    ["the Base's commit is known", work('awaiting-discovery'), [deliveredBase]],
    ['the Base is still open', work('awaiting-discovery'), [{ ...unreadBase, result: 'open' }]],
    ['no publication', { ...unpublished, publication: null }, [unreadBase]],
    ['the Work is not open', { ...work('awaiting-discovery'), result: 'cancelled' }, [unreadBase]],
    ['published over the trunk', { ...work('awaiting-discovery'), publication: { ...unpublished.publication, base: 'main' } }, [unreadBase]],
  ] as const)
    assert.equal(baseMergeCommitUnread(candidate as typeof unpublished, bases), null, label);
});

test('only the Bases Delivered without a commit that an open Stacked Work depends on are read again', () => {
  const base = (work_id: string, mergeCommitSha: string | null) => ({
    work_id,
    result: 'delivered',
    repository: unpublished.repository,
    delivery: { merge: { headSha: baseHead, mergeCommitSha } },
  });
  const stacked = (work_id: string, result: string, over: string | null) => ({
    work_id,
    result,
    repository: unpublished.repository,
    publication: null,
    stack: over ? { base: over } : null,
  });
  const ids = (works: Parameters<typeof unreadBaseMerges>[0]) => unreadBaseMerges(works).map(work => work.work_id);
  assert.deepEqual(
    ids([base('w-base', null), base('w-known', mergeCommit), base('w-old', null), stacked('w-1', 'open', 'w-base'), stacked('w-2', 'delivered', 'w-old')]),
    ['w-base'],
    'the old delivery no open Stacked Work depends on is never re-read',
  );
  assert.deepEqual(ids([base('w-base', null), stacked('w-1', 'cancelled', 'w-base')]), [], 'a cancelled dependent reads nothing');
  assert.deepEqual(ids([base('w-base', null), stacked('w-1', 'open', null)]), [], 'a Work off the stack depends on no Base');
  // An open Work whose publication targets the Base's branch depends on it too, without being on the stack.
  const over = (work_id: string, result: string) => ({
    work_id,
    result,
    repository: unpublished.repository,
    publication: { state: 'awaiting-discovery', branch: 'factory/2-b', base: 'factory/1-a', pullRequest: null },
    stack: null,
  });
  const published = { ...base('w-base', null), publication: { state: 'published', branch: 'factory/1-a', base: 'main', pullRequest: null } };
  assert.deepEqual(ids([published, over('w-2', 'open')]), ['w-base'], 'published over the branch of that Base');
  assert.deepEqual(ids([published, over('w-2', 'delivered')]), [], 'a dependent that is no longer open reads nothing');
  // A delivery is only read for a Work that is Delivered with a merge recorded; anything else is no delivery to complete.
  const early = { work_id: 'w-early', result: 'open', repository: unpublished.repository, delivery: { merge: { headSha: baseHead, mergeCommitSha: null } } };
  assert.deepEqual(ids([early, stacked('w-1', 'open', 'w-early')]), [], 'a Base still open is not Delivered, whatever its merge record says');
  const bare = { work_id: 'w-bare', result: 'delivered', repository: unpublished.repository };
  assert.deepEqual(ids([bare, stacked('w-1', 'open', 'w-bare')]), [], 'a delivery without a merge record has no commit to complete');
});

test('the wait a pass observed is written only when it differs from the one the Work records, next step included', () => {
  const seen = { work_id: 'w-base', branch: 'factory/1-a' };
  const step = baseMergeCommitUnreadStep(seen.work_id, seen.branch);
  assert.match(step, /^The Base w-base is Delivered and its merge commit was not read yet, so nothing is published nor activated against its branch/);
  assert.match(step, /`factory\/1-a`/, 'the branch the wait is about');
  assert.match(step, /no action is needed\.$/, 'the wait ends by itself');
  const recorded = { base: 'w-base', branch: 'factory/1-a', since: 'at', nextStep: step };
  assert.equal(sameBaseMergeCommitUnread(seen, recorded), true, 'the same wait: nothing to write');
  assert.equal(sameBaseMergeCommitUnread(null, null), true, 'no wait on both sides');
  assert.equal(sameBaseMergeCommitUnread(seen, null), false, 'a wait to record');
  assert.equal(sameBaseMergeCommitUnread(null, recorded), false, 'a wait to lift');
  assert.equal(sameBaseMergeCommitUnread(seen, { ...recorded, nextStep: 'older wording' }), false, 'a next step that changed is rewritten');
  assert.equal(sameBaseMergeCommitUnread(seen, { ...recorded, branch: 'factory/2-b' }), false, 'another branch of the Base');
});

// GitHub only retargeted the own pull request after the Base's merge: the Repair onto the trunk replays the own commits from the Base's merge
// head, the one the Base was merged at.
const retargetHead = 'a'.repeat(40);
const retargeted = {
  result: 'open',
  repository: { base: 'main', repositoryId: 3 },
  publication: {
    state: 'published',
    base: 'factory/1-a',
    basisExecutionId: 'e-1',
    pullRequest: { headSha: retargetHead },
    verified: { head: retargetHead },
    baseMerge: {
      baseWork: 'w-base',
      mergeCommit,
      from: { branch: 'factory/1-a', head: retargetHead },
      to: { branch: 'main', head: retargetHead },
    },
  },
  executions: [{ executionId: 'e-1', request: { baseCommit: '8'.repeat(40) } }],
};
/** Another Delivered Work first in the listing, at another merge head: only the named Base's delivery is read. */
const olderDelivered = {
  ...deliveredBase,
  work_id: 'w-older',
  publication: { branch: 'factory/0-zero' },
  delivery: { merge: { headSha: '9'.repeat(40), mergeCommitSha: '9'.repeat(40) } },
};

test("a pull request GitHub only retargeted is repaired onto the trunk from the Base's merge head", () => {
  assert.deepEqual(retargetedTarget(retargeted, [olderDelivered, deliveredBase]), {
    head: retargetHead,
    delivered: { work_id: 'w-base', branch: 'factory/1-a', mergeCommit },
    upstream: baseHead,
  });
  assert.deepEqual(baseMergedReason(retargeted, [olderDelivered, deliveredBase], at), {
    code: 'BASE_MERGED',
    subject: 'main',
    headSha: retargetHead,
    baseTip: mergeCommit,
    upstream: baseHead,
    observedAt: at,
    evidence: ['base-work:w-base', `merge-commit:${mergeCommit}`, `upstream:${baseHead}`],
  });
});

test("the Factory's own push adopted on the trunk is repaired onto the merge commit from the Base's merge head, at the head it pushed", () => {
  const pushed = 'c'.repeat(40);
  const own = {
    ...retargeted,
    publication: {
      ...retargeted.publication,
      pullRequest: { headSha: pushed },
      verified: { head: pushed },
      baseMerge: { ...retargeted.publication.baseMerge, to: { branch: 'main', head: pushed }, ownPush: true as const },
    },
  };
  assert.deepEqual(
    [baseMergedReason(own, [deliveredBase], at)?.headSha, baseMergedReason(own, [deliveredBase], at)?.baseTip, baseMergedReason(own, [deliveredBase], at)?.upstream],
    [pushed, mergeCommit, baseHead],
  );
  const moved = { ...own, publication: { ...own.publication, pullRequest: { headSha: 'b'.repeat(40) } } };
  assert.equal(baseMergedReason(moved, [deliveredBase], at), null, 'the pull request moved past the adopted head');
});

test('no Repair onto the trunk without a retarget standing at its head or a Base that says where it was merged', () => {
  const bases = [olderDelivered, deliveredBase];
  for (const [label, work, candidates] of [
    ['the pull request moved to another head', { ...retargeted, publication: { ...retargeted.publication, pullRequest: { headSha: 'c'.repeat(40) } } }, bases],
    ['no own pull request', { ...retargeted, publication: { ...retargeted.publication, pullRequest: null } }, bases],
    [
      'rebased, not only retargeted',
      {
        ...retargeted,
        publication: { ...retargeted.publication, baseMerge: { ...retargeted.publication.baseMerge, to: { branch: 'main', head: 'c'.repeat(40) } } },
      },
      bases,
    ],
    ['the Work not open', { ...retargeted, result: 'delivered' }, bases],
    ['the Base not among the Works', retargeted, [olderDelivered]],
    ['the Base without a delivery record', retargeted, [{ work_id: 'w-base', result: 'delivered', repository: { repositoryId: 3 } }]],
    ['the delivery without its merge', retargeted, [{ ...deliveredBase, delivery: { merge: null } }]],
    ['the delivery unknown', retargeted, [{ ...deliveredBase, delivery: null }]],
  ] as const)
    assert.equal(baseMergedReason(work, candidates, at), null, label);
});

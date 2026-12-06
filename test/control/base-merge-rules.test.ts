import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseMergeCandidate, baseMergeQuery, baseMergeReasons, type BaseMergeFacts } from '../../src/control/rules/base-merge.js';

// Rule level (Q11): GitHub's rebase of a stacked pull request after its Base's merge, told from a person's change by its signals only.
const oldHead = '1'.repeat(40);
const newHead = '2'.repeat(40);
const baseHead = '3'.repeat(40);
const mergeCommit = '4'.repeat(40);
const stacked = {
  result: 'open',
  repository: { base: 'main' },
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

test('no candidate without a delivered Base with a merge commit, a stack, an open pull request on the trunk or a new head', () => {
  for (const [label, work, bases, observedPull] of [
    ['Base not delivered', stacked, [{ ...base, result: 'open' }], pull],
    ['merge commit unknown', stacked, [{ ...base, delivery: { merge: { headSha: baseHead, mergeCommitSha: null } } }], pull],
    ['not on a stack', { ...stacked, stack: null }, [base], pull],
    ['already on the trunk', { ...stacked, publication: { ...stacked.publication, base: 'main' } }, [base], pull],
    ['another base than the Base branch', { ...stacked, publication: { ...stacked.publication, base: 'factory/9-z' } }, [base], pull],
    ['retargeted elsewhere', stacked, [base], { ...pull, baseRef: 'release' }],
    ['same head', stacked, [base], { ...pull, headSha: oldHead }],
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

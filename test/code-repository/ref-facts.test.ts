// Pure decisions over the own refs: the cleanup refusal of a delivered branch and the loss markers of a Work (no request).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cleanupRefusal, workMarkers, type CleanupFacts } from '../../src/code-repository/ref-facts.js';
import { lostMarkerPrefix, lostMarkerRef } from '../../src/contracts/index.js';

const ownSha = 'a'.repeat(40);
const selection = {
  repo: { repository: 'acme/project', installationId: 2, workflows: false },
  repositoryId: 3,
  branch: 'factory/3-abcdef12',
  base: 'main',
  expectedTip: ownSha,
  pullRequest: { number: 42, pullRequestId: 9042 },
};
const merged = { pullRequestId: 9042, merged: true, headRef: 'factory/3-abcdef12', headSha: ownSha, headRepositoryId: 3 };
const confirmed: CleanupFacts = { defaultBranch: 'main', pull: merged, openHeads: 0, openStacked: 0, tip: ownSha };

test('the own merged branch at its expected tip, used by no open pull request, may be deleted; an absent tip is not a refusal', () => {
  assert.equal(cleanupRefusal(selection, confirmed), undefined);
  assert.equal(cleanupRefusal(selection, { ...confirmed, tip: null }), undefined);
  assert.equal(cleanupRefusal(selection, {}), undefined, 'nothing read yet, nothing judged');
});

test('the base and an invalid selection are refused before anything is read', () => {
  assert.equal(cleanupRefusal({ ...selection, branch: 'main' }, {}), 'BASE_BRANCH_PROTECTED');
  for (const invalid of [
    { branch: '../main' },
    { branch: '-x' },
    { branch: 'a//b' },
    { branch: 'a@{1}' },
    { branch: 'a.' },
    { branch: 'a/' },
    { branch: 'x'.repeat(201) },
    { base: 'a..b' },
    { expectedTip: 'A'.repeat(40) },
    { expectedTip: 'a'.repeat(39) },
  ])
    assert.equal(cleanupRefusal({ ...selection, ...invalid }, confirmed), 'CLEANUP_SELECTION_INVALID', JSON.stringify(invalid));
});

test('each ownership or concurrency precondition refuses by its own code, in the order the facts are read', () => {
  const refusal = (facts: CleanupFacts) => cleanupRefusal(selection, { ...confirmed, ...facts });
  assert.equal(refusal({ defaultBranch: 'factory/3-abcdef12', openHeads: 1 }), 'DEFAULT_BRANCH_PROTECTED');
  for (const pull of [
    { pullRequestId: 1 },
    { merged: false },
    { merged: null },
    { headRef: 'factory/3-other' },
    { headSha: 'e'.repeat(40) },
    { headRepositoryId: 99 },
    { headRepositoryId: null },
  ])
    assert.equal(refusal({ pull: { ...merged, ...pull }, openHeads: 1 }), 'OWN_PULL_REQUEST_NOT_CONFIRMED', JSON.stringify(pull));
  assert.equal(refusal({ openHeads: 1, openStacked: 1 }), 'BRANCH_IN_USE_BY_OPEN_PULL_REQUEST');
  assert.equal(refusal({ openStacked: 2, tip: 'e'.repeat(40) }), 'BRANCH_BASE_OF_OPEN_PULL_REQUEST');
  assert.equal(refusal({ tip: 'e'.repeat(40) }), 'BRANCH_TIP_CHANGED');
});

const workId = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
const boot = 'boot-6f2c1a52-0d6b-4a54-8a35-3d1f0f0c9a10';
const entry = (ref: string, sha = 'c'.repeat(40), type = 'commit') => ({ ref, object: { sha, type } });

test('the loss markers of a Work are only its exact marker refs pointing at a commit', () => {
  const own = lostMarkerRef(workId, boot)!;
  assert.deepEqual(
    workMarkers(
      [
        entry(own),
        entry(lostMarkerRef('1c1f6c0e-5d0e-4c53-9d53-0a4f6f1f3c22', boot)!),
        entry(`${own}/extra`),
        entry(`refs/factory/lost/${workId}/main`),
        entry(lostMarkerRef(workId, 'boot-7a3d2b63-1e7c-4b65-9b46-4e2a1a1d0b21')!, 'e'.repeat(40), 'tag'),
      ],
      workId,
    ),
    [{ ref: own, boot, sha: 'c'.repeat(40) }],
  );
  assert.deepEqual(workMarkers([], workId), [], 'a complete empty listing has no marker');
  assert.equal(workMarkers([{ ref: own, object: { sha: 'x', type: 'commit' } }], workId), null);
});

test('marker refs exist only for the Work and boot identities the Factory issues', () => {
  assert.equal(lostMarkerRef(workId, boot), `refs/factory/lost/${workId}/${boot}`);
  assert.equal(lostMarkerPrefix(workId), `refs/factory/lost/${workId}/`);
  assert.equal(lostMarkerRef('../heads/main', boot), null);
  assert.equal(lostMarkerRef(workId, 'main'), null);
  assert.equal(lostMarkerPrefix('../heads'), null);
});

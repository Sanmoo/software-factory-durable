import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess, type GhPort } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { visualEvidenceRef } from '../../src/contracts/index.js';
import { githubWorld, worldScope } from './github-world-fixture.js';

// Visual evidence adapter evidence over the in-process port of the GitHub world: Control reads the hidden evidence ref of one Work at one head
// by a listing under the read-only publication grant. Not proof of the real GitHub boundary.
const workId = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
const head = 'a'.repeat(40);
const ref = visualEvidenceRef(workId, head)!;
const adapter = (root: string, gh: GhPort) =>
  createCodeRepository({ github: createGitHubAccess({ root, appId: 1, privateKeyFile: 'credentials/app.pem', gh }) });
const selection = { repo: worldScope, repositoryId: 3, workId, head };
const base = { issues: [], pulls: [] };

const tree = [
  { path: 'screen.png', mode: '100644', type: 'blob', size: 1000 },
  { path: 'run.sh', mode: '100755', type: 'blob', size: 10 },
  { path: 'nested', mode: '040000', type: 'tree' },
];

test('readVisualEvidence finds the commit the evidence ref of the Work and head points to and its files, under a read-only grant, and nothing of another head', async t => {
  const world = await githubWorld(
    t,
    {
      ...base,
      factoryRefs: { [ref]: 'c'.repeat(40), [visualEvidenceRef(workId, 'b'.repeat(40))!]: 'd'.repeat(40), [`${ref}0`]: 'e'.repeat(40) },
      trees: { ['c'.repeat(40)]: tree },
    },
    'world',
    { inProcess: true },
  );
  assert.deepEqual(await adapter(world.root, world.gh!).readVisualEvidence!(selection), {
    state: 'present',
    ref,
    commit: 'c'.repeat(40),
    files: [
      { name: 'screen.png', size: 1000, regular: true },
      { name: 'run.sh', size: 10, regular: false },
      { name: 'nested', size: 0, regular: false },
    ],
  });
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.permissions).map(entry => entry.permissions?.contents),
    ['read'],
  );
});

test("the evidence commit's tree not readable is unknown, never a commit without files", async t => {
  const world = await githubWorld(t, { ...base, factoryRefs: { [ref]: 'c'.repeat(40) } }, 'world', { inProcess: true });
  assert.equal((await adapter(world.root, world.gh!).readVisualEvidence!(selection)).state, 'unknown');
});

test('without the evidence ref the read is absent; an unreadable listing is unknown, never absent; an identity the Factory never issues reads nothing', async t => {
  const world = await githubWorld(t, { ...base, factoryRefs: {} }, 'world', { inProcess: true });
  assert.deepEqual(await adapter(world.root, world.gh!).readVisualEvidence!(selection), { state: 'absent', ref });
  assert.deepEqual(await adapter(world.root, world.gh!).readVisualEvidence!({ ...selection, head: 'HEAD' }), {
    state: 'unknown',
    code: 'VISUAL_EVIDENCE_SELECTION_INVALID',
  });
  const faulty = await githubWorld(
    t,
    {
      ...base,
      factoryRefs: { [ref]: 'c'.repeat(40) },
      faults: { [`/git/matching-refs/${ref.slice('refs/'.length)}`]: { status: 502 } },
    },
    'world',
    { inProcess: true },
  );
  assert.equal((await adapter(faulty.root, faulty.gh!).readVisualEvidence!(selection)).state, 'unknown');
});

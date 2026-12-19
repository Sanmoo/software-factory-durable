import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from './flow-storage.js';
import { initialize } from '../../src/control/durable/admission.js';
import { readWork, ticketIndex, works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { createDiscovery, discoveryWork } from '../../src/control/durable/discovery.js';
import { ticketKey } from '../../src/control/rules/admission.js';
import type { AccessDependencies } from '../../src/control/types.js';
import { createCodeRepository, type PatchRead } from '../../src/code-repository/index.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { githubWorld, worldScope } from '../entrypoints/github-world-fixture.js';
import { app, ownPull } from './publication-doubles.js';
import { githubDoubles, scope, ticket, type Remote } from './doubles.js';

// Integration level: real Pi Durable and SQLite, the discovery operation of the Publication context, and the CodeRepository adapter over the
// GitHub world; only GitHub is doubled. The Work is the Stacked Work of the recorded case (`factory show` and `factory history` as the
// installed Factory printed them, test/entrypoints/fixtures/base-merge-1096), blocked in BASE_TARGET_CHANGED after GitHub rebased its pull
// request over the merge of its Base, and the comparisons of the adoption are the two answers GitHub gave then.
const fixtures = 'test/entrypoints/fixtures/base-merge-1096';
const read = async <T>(name: string) => JSON.parse(await readFile(`${fixtures}/${name}.json`, 'utf8')) as T;

const baseHead = '80a4e758a6a9341d3cc5982eef06bdb0ff24c232';
const mergeCommit = 'b41b676f945184f609c85354fb82122f864c279f';
const ownHead = 'b4325cf295457e9b0ac66da621d106f3cd82ed07';
const rebasedHead = '641fbd6f837881a35a30073904f2dac15d7adbed';
const baseBranch = 'factory/1095-f01e0402';
/** The Base Work as Control holds it once Delivered, from the facts GitHub gave of its pull request #1115 and its merge. */
const deliveredBase = {
  work_id: 'f01e0402-9bc6-40a0-b8b3-5a5f6ecd465e',
  result: 'delivered',
  repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
  ticket: ticket(1095),
  publication: { state: 'published', branch: baseBranch, pullRequest: { number: 1115 } },
  delivery: { merge: { headSha: baseHead, mergeCommitSha: mergeCommit } },
} as unknown as WorkRecord;

type Show = { work: WorkRecord & { compacted?: unknown; dispatch?: unknown; limits?: unknown } };
type History = { entries: { sequence: number; entry: WorkRecord['history'][number] }[] };
/**
 * The recorded Work: the Work of the first page of `factory show` with its whole history from `factory history`. Its Execution and every
 * other fact are as recorded; only the repository and the Ticket are the ones of the test's GitHub, which has one repository.
 */
async function recordedWork(): Promise<WorkRecord> {
  const { work } = await read<Show>('show-page-1');
  const history = (await Promise.all(['history-0', 'history-50', 'history-100'].map(name => read<History>(name)))).flatMap(page => page.entries);
  assert.equal(history.length, 145, 'the whole history');
  const { compacted: _compacted, dispatch: _dispatch, limits: _limits, ...record } = work;
  return {
    ...record,
    history: history.map(item => item.entry),
    repository: { ...record.repository, repository: 'acme/project', repositoryId: 3 },
    ticket: ticket(1096),
  };
}

/** The identity GitHub's two answers get from the CodeRepository adapter: the facts `readBaseMerge` brings to the adoption. */
async function recordedComparisons(t: Parameters<typeof githubWorld>[0]): Promise<{ before: PatchRead; after: PatchRead }> {
  const compare = {
    [`${baseHead}...${ownHead}`]: { status: 'ahead', ahead_by: 1, ...(await read<{ behind_by: number }>('compare-before')) },
    [`${mergeCommit}...${rebasedHead}`]: { status: 'ahead', ahead_by: 1, ...(await read<{ behind_by: number }>('compare-after')) },
  };
  const world = await githubWorld(t, { issues: [], pulls: [], checks: { compare } });
  const code = createCodeRepository({ github: createGitHubAccess({ root: world.root, appId: 1, privateKeyFile: 'credentials/app.pem', gh: world.gh }) });
  const proof = await code.readPatchProof!(worldScope, { before: { from: baseHead, to: ownHead }, after: { from: mergeCommit, to: rebasedHead } });
  assert.equal(proof.kind, 'observed');
  if (proof.kind !== 'observed') throw new Error('comparisons not observed');
  return proof;
}

test("a Work blocked in BASE_TARGET_CHANGED by GitHub's clean rebase over its Base's merge is adopted by the next discovery, with no act of anybody", async t => {
  const dir = await mkdtemp(join(tmpdir(), 'factory-base-merge-recorded-'));
  const opened = await openStore(join(dir, 'control.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const recorded = await recordedWork();
  const baseChange = recorded.publication?.baseChange;
  assert.deepEqual(
    [recorded.publication?.state, recorded.publication?.base, recorded.publication?.pullRequest?.headSha, recorded.publication?.verified?.head],
    ['base-changed', baseBranch, ownHead, ownHead],
    'the recorded state: the publication over the Base, at the head the Reviewers verified',
  );
  assert.deepEqual(
    recorded.impediments.map(item => [item.code, item.owner]),
    [['BASE_TARGET_CHANGED', 'developer']],
  );
  assert.deepEqual([baseChange?.from, baseChange?.to, baseChange?.fromAbsent], [baseBranch, 'main', true]);
  await initialize(opened.session);
  await opened.session.commit(async tx => {
    const index = await tx.doc(ticketIndex);
    index.tickets[ticketKey(recorded.ticket)] = { current: recorded.work_id, previous: [] };
    index.order.push(recorded.work_id);
    (await tx.doc(works, recorded.work_id, null)).work = recorded;
  }, BACKGROUND_CONTEXT);
  const own = recorded.publication!.pullRequest!;
  // GitHub after the merge of #1115: the Base's branch deleted, the trunk at the merge commit, and #1128 on the trunk at the rebased head.
  const refsBefore = Object.fromEntries(
    Object.entries(recorded.publication!.refsBefore ?? {})
      .filter(([ref]) => ref !== `refs/heads/${baseBranch}` && ref !== 'refs/heads/main')
      .map(([ref, sha]) => [ref.slice('refs/heads/'.length), sha]),
  );
  const remote: Remote = {
    pulls: {
      1096: [
        ownPull(recorded.work_id, recorded.branch!, rebasedHead, {
          pullRequestId: own.pullRequestId,
          nodeId: own.nodeId,
          number: own.number,
          url: own.url,
          baseRef: 'main',
        }),
      ],
    },
    issues: [],
    main: mergeCommit,
    refs: { ...refsBefore, [recorded.branch!]: rebasedHead },
    baseMerges: { [own.number]: { events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'], ...(await recordedComparisons(t)) } },
  };
  const github = githubDoubles(remote);
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [scope],
    sources: [],
    factoryApp: async () => app,
  };
  const discovery = createDiscovery({ session: opened.session, access, appIdentity: async () => app });

  const outcome = await discovery.discover(discoveryWork(recorded)!, {
    trigger: 'reconciliation',
    attempted: false,
    live: false,
    listing: [recorded, deliveredBase],
  });

  const adopted = (await readWork(opened.session, recorded.work_id))!;
  assert.equal(outcome.kind, 'base-merge-adopted', JSON.stringify(outcome.kind === 'recorded' ? outcome.decision : adopted.history.at(-1)));
  const publication = adopted.publication!;
  assert.deepEqual(
    [publication.base, publication.pullRequest?.base, publication.pullRequest?.headSha],
    ['main', 'main', rebasedHead],
    'on the trunk, at the rebased head',
  );
  assert.deepEqual(
    [publication.verified?.head, publication.verified?.basisHead],
    [rebasedHead, ownHead],
    'the verified content moved to the rebased head, no new review round',
  );
  assert.deepEqual([publication.state, publication.baseChange ?? null], ['awaiting-discovery', null], 'the next discovery reads on the trunk');
  assert.deepEqual(adopted.impediments, [], 'BASE_TARGET_CHANGED is gone, and with it the Notice that told to cancel the Work');
  assert.deepEqual(
    adopted.history.flatMap(item => (item.event === 'publication-base-merge-adopted' ? [item.detail] : [])),
    [`#${own.number}:${baseBranch}->main:${ownHead}->${rebasedHead}`],
  );
  assert.deepEqual(
    github.calls.filter(call => call.method === 'readBaseMerge').map(call => call.args),
    [{ number: own.number, before: { from: baseHead, to: ownHead }, after: { from: mergeCommit, to: rebasedHead } }],
    'the facts are the two comparisons of the recorded case',
  );
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess, type GhPort } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, worldScope } from './github-world-fixture.js';

// Adapter evidence over the in-process port of the GitHub world: the stacks API read (404 where GitHub offers no native stacks).
// Not proof of the real GitHub boundary.
const adapter = (root: string, gh: GhPort) =>
  createCodeRepository({ github: createGitHubAccess({ root, appId: 1, privateKeyFile: 'credentials/app.pem', gh }) });

test('readStackSupport: a repository with native stacks is supported, with or without stacks; a 404 of the stacks API is unsupported', async t => {
  for (const [stacks, expected] of [
    [undefined, 'supported'],
    [[{ id: 1, number: 42, open: true, base: { ref: 'main' }, pull_requests: [] }], 'supported'],
    [null, 'unsupported'],
  ] as const) {
    const world = await githubWorld(
      t,
      { issues: [], pulls: [], ...(stacks === undefined ? {} : { stacks: { 'acme/project': stacks as object[] | null } }) },
      'world',
      { inProcess: true },
    );
    assert.equal((await adapter(world.root, world.gh!).readStackSupport!(worldScope)).kind, expected);
    const reads = (await world.trace()).filter(entry => entry.endpoint.includes('/stacks'));
    assert.deepEqual(
      reads.map(entry => entry.method),
      ['GET'],
    );
  }
});

test('readStackSupport: a repository with more stacks than the probe asks for is supported although GitHub answers a Link', async t => {
  const stacks = [1, 2].map(number => ({ id: 100 + number, number, open: true, base: { ref: 'main' }, pull_requests: [] }));
  const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': stacks } }, 'world', { inProcess: true });
  const read = await adapter(world.root, world.gh!).readStackSupport!(worldScope);
  assert.equal(read.kind, 'supported');
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/stacks')).map(entry => [entry.method, entry.endpoint]),
    [['GET', '/repos/acme/project/stacks?per_page=1']],
  );
});

test('readStackSupport: a failed read is unavailable with its code, never unsupported', async t => {
  const world = await githubWorld(t, { issues: [], pulls: [], faults: { '/stacks': { status: 502 } } }, 'world', { inProcess: true });
  const read = await adapter(world.root, world.gh!).readStackSupport!(worldScope);
  assert.deepEqual([read.kind, read.kind === 'unavailable' && read.code], ['unavailable', 'GITHUB_QUERY_FAILED']);
});

test('joinStack: a new stack [Base, top], or the top added on the stack whose top is the Base; nothing written when it is already there', async t => {
  const stack = (number: number, pulls: number[]) => ({
    id: 100 + number,
    number,
    open: true,
    base: { ref: 'main' },
    pull_requests: pulls.map(n => ({ number: n })),
  });
  for (const [label, stacks, expected, writes] of [
    ['no stack yet', [], 1, [['POST', '/repos/acme/project/stacks', '{"pull_requests":[5,6]}']]],
    ['the Base on top of a stack', [stack(1, [4, 5])], 1, [['POST', '/repos/acme/project/stacks/1/add', '{"pull_requests":[6]}']]],
    ['already joined', [stack(2, [5, 6])], 2, []],
  ] as const) {
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': structuredClone([...stacks]) as object[] } }, 'world', {
      inProcess: true,
    });
    const joined = await adapter(world.root, world.gh!).joinStack!(worldScope, { basePullRequest: 5, pullRequest: 6 });
    assert.deepEqual([joined.kind, joined.kind === 'joined' && joined.stack], ['joined', expected], label);
    const posted = (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/stacks'));
    assert.deepEqual(
      posted.map(entry => [entry.method, entry.endpoint, entry.body]),
      writes,
      label,
    );
  }
});

test('joinStack: a Base below the top of its stack, or the pull request in another stack, writes nothing', async t => {
  const stack = (number: number, pulls: number[]) => ({
    id: 100 + number,
    number,
    open: true,
    base: { ref: 'main' },
    pull_requests: pulls.map(n => ({ number: n })),
  });
  for (const [stacks, code] of [
    [[stack(1, [5, 7])], 'BASE_NOT_STACK_TOP'],
    [[stack(1, [4, 6])], 'PULL_REQUEST_IN_ANOTHER_STACK'],
  ] as const) {
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': structuredClone([...stacks]) as object[] } }, 'world', {
      inProcess: true,
    });
    const joined = await adapter(world.root, world.gh!).joinStack!(worldScope, { basePullRequest: 5, pullRequest: 6 });
    assert.deepEqual([joined.kind, joined.kind !== 'joined' && joined.code], ['known-failure', code]);
    assert.equal(joined.kind !== 'joined' && joined.top, code === 'BASE_NOT_STACK_TOP' ? 7 : undefined, 'the refusal names the top');
    assert.equal((await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/stacks')).length, 0);
  }
});

test('joinStack: a Base expected on a stack but on none writes nothing; a Base at the bottom starts a new stack', async t => {
  for (const [baseOnStack, expected] of [
    [true, 'BASE_NOT_IN_STACK'],
    [false, 'joined'],
  ] as const) {
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': [] } }, 'world', { inProcess: true });
    const joined = await adapter(world.root, world.gh!).joinStack!(worldScope, { basePullRequest: 5, pullRequest: 6, baseOnStack });
    assert.equal(joined.kind === 'joined' ? 'joined' : joined.code, expected);
    const posted = (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/stacks'));
    assert.equal(posted.length, baseOnStack ? 0 : 1);
  }
});

test('readStack: the pull requests of the stack the pull request is on, bottom to top, or none once a person unstacked it', async t => {
  const stack = { id: 101, number: 1, open: true, base: { ref: 'main' }, pull_requests: [5, 6, 7].map(number => ({ number })) };
  const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': [stack] } }, 'world', { inProcess: true });
  const read = () => adapter(world.root, world.gh!).readStack!(worldScope, 6);
  assert.deepEqual(await read().then(item => item.kind === 'observed' && item.stack), { number: 1, pullRequests: [5, 6, 7] });
  // A person's unstack: GitHub drops the stack, and its pull requests stay open with their bases.
  await world.update(state => {
    state.stacks = { 'acme/project': [] };
  });
  assert.deepEqual(await read().then(item => item.kind === 'observed' && item.stack), null);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/stacks')).map(entry => [entry.method, entry.endpoint]),
    [
      ['GET', '/repos/acme/project/stacks?pull_request=6'],
      ['GET', '/repos/acme/project/stacks?pull_request=6'],
    ],
  );
});

test('readStack: a failed read is unavailable with its code', async t => {
  const world = await githubWorld(t, { issues: [], pulls: [], faults: { '/stacks': { status: 502 } } }, 'world', { inProcess: true });
  const read = await adapter(world.root, world.gh!).readStack!(worldScope, 6);
  assert.deepEqual([read.kind, read.kind === 'unavailable' && read.code], ['unavailable', 'GITHUB_QUERY_FAILED']);
});

test("changePullBase: one PATCH of the own pull request's base, to the branch of the stack's top", async t => {
  const pull = {
    id: 9006,
    node_id: 'PR_6',
    number: 6,
    title: 'x',
    body: null,
    state: 'open' as const,
    merged_at: null,
    head: { ref: 'factory/3-c', repo: { id: 3 } },
    user: { id: 1, login: 'factory-app[bot]', type: 'Bot' },
  };
  const world = await githubWorld(t, { issues: [], pulls: [pull] }, 'world', { inProcess: true });
  const changed = await adapter(world.root, world.gh!).changePullBase!(worldScope, { pullRequest: 6, base: 'factory/2-b' });
  assert.equal(changed.kind, 'changed');
  const writes = (await world.trace()).filter(entry => entry.endpoint.startsWith('/repos/') && entry.method !== 'GET');
  assert.deepEqual(
    writes.map(entry => [entry.method, entry.endpoint, entry.body]),
    [['PATCH', '/repos/acme/project/pulls/6', '{"base":"factory/2-b"}']],
  );
});

/** Pull request `number` of the Factory from `head` into `base`, open. */
const ownPull = (number: number, head: string, base: string) => ({
  id: 9000 + number,
  node_id: `PR_${number}`,
  number,
  title: 'x',
  body: null,
  state: 'open' as const,
  merged_at: null,
  head: { ref: head, repo: { id: 3 } },
  base: { ref: base },
  user: { id: 1, login: 'factory-app[bot]', type: 'Bot' },
});
const nativeStack = (number: number, pulls: number[]) => ({
  id: 100 + number,
  number,
  open: true,
  base: { ref: 'main' },
  pull_requests: pulls.map(n => ({ number: n })),
});
/** [A, C] = [#4, #5] and [B, D] = [#6, #7], each over the trunk. */
const twoPiles = (t: Parameters<typeof githubWorld>[0], extra: { mergeQueue?: number[] } = {}) =>
  githubWorld(
    t,
    {
      issues: [],
      pulls: [
        ownPull(4, 'factory/1-a', 'main'),
        ownPull(5, 'factory/2-c', 'factory/1-a'),
        ownPull(6, 'factory/3-b', 'main'),
        ownPull(7, 'factory/4-d', 'factory/3-b'),
      ],
      stacks: { 'acme/project': [nativeStack(1, [4, 5]), nativeStack(2, [6, 7])] },
      ...(extra.mergeQueue ? { mergeQueue: extra.mergeQueue } : {}),
    },
    'world',
    { inProcess: true },
  );
const writesOf = async (world: Awaited<ReturnType<typeof githubWorld>>) =>
  (await world.trace())
    .filter(entry => entry.endpoint.startsWith('/repos/') && entry.method !== 'GET')
    .map(entry => [entry.method, entry.endpoint, entry.body]);
/** The world as it is now (read through an update that changes nothing). */
async function stateOf(world: Awaited<ReturnType<typeof githubWorld>>) {
  let state: { pulls: { number: number; base?: { ref: string } }[]; stacks?: Record<string, object[] | null> } | undefined;
  await world.update(current => {
    state = structuredClone(current) as typeof state;
  });
  return state!;
}
const move = { stack: 2, pullRequests: [6, 7], base: 'factory/2-c' };

test('changePullBase: a pull request on a native stack keeps its base, as GitHub refuses it (422)', async t => {
  const world = await twoPiles(t);
  const changed = await adapter(world.root, world.gh!).changePullBase!(worldScope, { pullRequest: 6, base: 'factory/2-c' });
  assert.equal(changed.kind, 'known-failure');
  assert.equal((await stateOf(world)).pulls.find(pull => pull.number === 6)?.base?.ref, 'main');
});

test("moveStack: the pile's stack undone and its bottom pull request retargeted to the top's branch; nothing is added yet", async t => {
  const world = await twoPiles(t);
  const moved = await adapter(world.root, world.gh!).moveStack!(worldScope, move);
  assert.equal(moved.kind, 'moved');
  assert.deepEqual(await writesOf(world), [
    ['POST', '/repos/acme/project/stacks/2/unstack', '{}'],
    ['PATCH', '/repos/acme/project/pulls/6', '{"base":"factory/2-c"}'],
  ]);
  const state = await stateOf(world);
  assert.deepEqual(
    state.stacks?.['acme/project']?.map(item => (item as { pull_requests: { number: number }[] }).pull_requests.map(pull => pull.number)),
    [[4, 5]],
  );
  assert.deepEqual(
    [6, 7].map(number => state.pulls.find(pull => pull.number === number)?.base?.ref),
    ['factory/2-c', 'factory/3-b'],
  );
});

test('moveStack: a pull request of the pile queued for merge stops the move at the unstack, naming what GitHub kept on the stack', async t => {
  for (const [queued, left, writes] of [
    [[6, 7], [6, 7], 1],
    [[6], [6], 1],
  ] as const) {
    const world = await twoPiles(t, { mergeQueue: [...queued] });
    const moved = await adapter(world.root, world.gh!).moveStack!(worldScope, move);
    assert.deepEqual(
      moved.kind !== 'moved' && [moved.kind, moved.code, moved.step, moved.left],
      ['known-failure', 'STACK_LOCKED', 'unstack', left],
      `${queued}`,
    );
    assert.equal((await writesOf(world)).length, writes, `${queued}: nothing after the unstack`);
  }
});

test('moveStack: only a 422 of the unstack says the stack is locked; any other refusal is a known failure that changed nothing', async t => {
  for (const status of [400, 403, 404, 409]) {
    const world = await twoPiles(t);
    await world.update(state => {
      state.faults = { '/stacks/2/unstack': { status, body: '{"message":"refused"}' } };
    });
    const moved = await adapter(world.root, world.gh!).moveStack!(worldScope, move);
    assert.ok(moved.kind === 'known-failure' && moved.step === 'unstack' && moved.code !== 'STACK_LOCKED' && !moved.left, `${status}: not locked`);
  }
});

test('moveStack: a failure after the unstack names its step', async t => {
  const world = await twoPiles(t);
  await world.update(state => {
    state.faults = { '/pulls/6': { status: 502 } };
  });
  const moved = await adapter(world.root, world.gh!).moveStack!(worldScope, move);
  assert.deepEqual(moved.kind !== 'moved' && [moved.kind, moved.step], ['unknown', 'base']);
});

test('readPatchProof: both comparisons with where their commits sit and the identity of the patch, without the pull request timeline', async t => {
  const [baseHead, oldHead, mergeCommit, newHead] = ['1', '2', '3', '4'].map(digit => digit.repeat(40)) as [string, string, string, string];
  const file = (patch?: string) => ({ filename: 'src/a.ts', status: 'modified', ...(patch === undefined ? {} : { patch }) });
  const compared = (mergeBase: string, files: object[], behind = 0) => ({
    status: 'ahead',
    ahead_by: 1,
    behind_by: behind,
    merge_base_commit: { sha: mergeBase },
    files,
  });
  const world = await githubWorld(
    t,
    {
      issues: [],
      pulls: [],
      checks: {
        compare: {
          [`${baseHead}...${oldHead}`]: compared(baseHead, [file('@@ -1 +1 @@\n-a\n+b')]),
          // The trunk added lines above the hunk: only its line numbers moved.
          [`${mergeCommit}...${newHead}`]: compared(mergeCommit, [file('@@ -9 +9 @@\n-a\n+b')]),
          [`${mergeCommit}...${baseHead}`]: compared(mergeCommit, [file()]),
          [`${newHead}...${oldHead}`]: compared(newHead, [file('@@ -1 +1 @@\n-a\n+b')], 2),
        },
      },
    },
    'world',
    { inProcess: true },
  );
  const read = (after: { from: string; to: string }) =>
    adapter(world.root, world.gh!).readPatchProof!(worldScope, { before: { from: baseHead, to: oldHead }, after });
  const observed = await read({ from: mergeCommit, to: newHead });
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(
    [observed.before.state === 'complete' && observed.before.mergeBase, observed.after.state === 'complete' && observed.after.mergeBase],
    [baseHead, mergeCommit],
  );
  assert.ok(
    observed.before.state === 'complete' && observed.after.state === 'complete' && observed.before.patch === observed.after.patch,
    'same patch, same identity, whatever the hunk line numbers',
  );
  const shifted = await read({ from: newHead, to: oldHead });
  assert.deepEqual(
    shifted.kind === 'observed' && shifted.after,
    { state: 'complete', from: newHead, to: oldHead, mergeBase: newHead, behindBy: 2, patch: observed.before.state === 'complete' && observed.before.patch },
    'where the compared commits sit is reported as GitHub answers it',
  );
  const binary = await read({ from: mergeCommit, to: baseHead });
  assert.deepEqual(
    binary.kind === 'observed' && binary.after,
    { state: 'unknown', from: mergeCommit, to: baseHead, code: 'FILE_PATCH_ABSENT' },
    'a file without a diff proves nothing',
  );
  const missing = await read({ from: oldHead, to: newHead });
  assert.equal(missing.kind, 'unavailable', 'a failed comparison is unavailable, never a refusal by itself');
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.endpoint.includes('/timeline')),
    [],
    'only the two comparisons are read: no timeline events',
  );
});

test('readBaseMerge: the pull request timeline events and both comparisons, each with where its commits sit and the identity of its patch', async t => {
  const [baseHead, oldHead, mergeCommit, newHead] = ['1', '2', '3', '4'].map(digit => digit.repeat(40)) as [string, string, string, string];
  const file = (patch?: string) => ({ filename: 'src/a.ts', status: 'modified', ...(patch === undefined ? {} : { patch }) });
  const compared = (mergeBase: string, files: object[]) => ({ status: 'ahead', ahead_by: 1, behind_by: 0, merge_base_commit: { sha: mergeBase }, files });
  const pull = {
    id: 9008,
    node_id: 'PR_8',
    number: 8,
    title: 'x',
    body: null,
    state: 'open' as const,
    merged_at: null,
    head: { ref: 'factory/2-b', repo: { id: 3 } },
    user: { id: 1, login: 'factory-app[bot]', type: 'Bot' },
  };
  const world = await githubWorld(
    t,
    {
      issues: [],
      pulls: [{ ...pull, timeline: [{ event: 'labeled' }, { event: 'automatic_base_change_succeeded' }, { event: 'head_ref_force_pushed' }] }],
      checks: {
        compare: {
          [`${baseHead}...${oldHead}`]: compared(baseHead, [file('@@ -1 +1 @@\n-a\n+b')]),
          // The trunk added lines above the hunk: only its line numbers moved.
          [`${mergeCommit}...${newHead}`]: compared(mergeCommit, [file('@@ -4 +4 @@\n-a\n+b')]),
          [`${mergeCommit}...${baseHead}`]: compared(mergeCommit, [file()]),
        },
      },
    },
    'world',
    { inProcess: true },
  );
  const read = (after: { from: string; to: string }) =>
    adapter(world.root, world.gh!).readBaseMerge!(worldScope, { number: 8, before: { from: baseHead, to: oldHead }, after });
  const observed = await read({ from: mergeCommit, to: newHead });
  assert.equal(observed.kind, 'observed');
  if (observed.kind !== 'observed') return;
  assert.deepEqual(observed.events, ['labeled', 'automatic_base_change_succeeded', 'head_ref_force_pushed']);
  assert.deepEqual(
    [observed.before.state === 'complete' && observed.before.mergeBase, observed.after.state === 'complete' && observed.after.mergeBase],
    [baseHead, mergeCommit],
  );
  assert.ok(
    observed.before.state === 'complete' && observed.after.state === 'complete' && observed.before.patch === observed.after.patch,
    'same patch, same identity',
  );
  const binary = await read({ from: mergeCommit, to: baseHead });
  assert.deepEqual(
    binary.kind === 'observed' && binary.after,
    { state: 'unknown', from: mergeCommit, to: baseHead, code: 'FILE_PATCH_ABSENT' },
    'a file without a diff proves nothing',
  );
  const missing = await read({ from: newHead, to: mergeCommit });
  assert.equal(missing.kind, 'unavailable', 'a failed comparison is unavailable, never a refusal by itself');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, worldScope } from './github-world-fixture.js';

// Adapter evidence over the synthetic GitHub executable: the stacks API read (404 where GitHub offers no native stacks).
// Not proof of the real GitHub boundary.
const adapter = (root: string, executable: string) =>
  createCodeRepository({ github: createGitHubAccess({ root, appId: 1, privateKeyFile: 'credentials/app.pem', executable }) });

test('readStackSupport: a repository with native stacks is supported, with or without stacks; a 404 of the stacks API is unsupported', async t => {
  for (const [stacks, expected] of [
    [undefined, 'supported'],
    [[{ id: 1, number: 42, open: true, base: { ref: 'main' }, pull_requests: [] }], 'supported'],
    [null, 'unsupported'],
  ] as const) {
    const world = await githubWorld(t, { issues: [], pulls: [], ...(stacks === undefined ? {} : { stacks: { 'acme/project': stacks as object[] | null } }) });
    assert.equal((await adapter(world.root, world.executable).readStackSupport!(worldScope)).kind, expected);
    const reads = (await world.trace()).filter(entry => entry.endpoint.includes('/stacks'));
    assert.deepEqual(
      reads.map(entry => entry.method),
      ['GET'],
    );
  }
});

test('readStackSupport: a failed read is unavailable with its code, never unsupported', async t => {
  const world = await githubWorld(t, { issues: [], pulls: [], faults: { '/stacks': { status: 502 } } });
  const read = await adapter(world.root, world.executable).readStackSupport!(worldScope);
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
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': structuredClone([...stacks]) as object[] } });
    const joined = await adapter(world.root, world.executable).joinStack!(worldScope, { basePullRequest: 5, pullRequest: 6 });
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
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': structuredClone([...stacks]) as object[] } });
    const joined = await adapter(world.root, world.executable).joinStack!(worldScope, { basePullRequest: 5, pullRequest: 6 });
    assert.deepEqual([joined.kind, joined.kind !== 'joined' && joined.code], ['known-failure', code]);
    assert.equal((await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/stacks')).length, 0);
  }
});

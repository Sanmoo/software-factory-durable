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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { githubWorld, issue, worldScope } from '../entrypoints/github-world-fixture.js';

// Adapter level, through the in-process port of the GitHub world: the real access and CodeRepository adapter read the protection of
// the branch `base`; GitHub is the world. Not evidence of the real GitHub boundary.
const planMessage = JSON.stringify({
  message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.',
  documentation_url: 'https://docs.github.com/rest/branches/branch-protection#get-branch-protection',
  status: '403',
});
const permissionMessage = JSON.stringify({ message: 'Resource not accessible by integration', status: '403' });

async function reader(t: { after(fn: () => Promise<void> | void): void }) {
  const world = await githubWorld(t, { issues: [issue(3)], pulls: [] }, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: world.root, gh: world.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const repository = createCodeRepository({ github });
  const read = async (faults: Record<string, { status: number; body: string }>) => {
    await world.update(value => {
      value.faults = faults;
    });
    const observed = await repository.findPublication({ repo: worldScope, issueNumbers: [3], knownBranches: [], refs: true, base: 'main' });
    assert.equal(observed.kind, 'observed');
    return observed.kind === 'observed' ? observed : assert.fail('unavailable');
  };
  return read;
}

test("a 403 of the protection read whose message is GitHub's plan upgrade makes the protection unavailable on the plan", async t => {
  const read = await reader(t);
  const classic = await read({ '/branches/main/protection': { status: 403, body: planMessage } });
  assert.deepEqual(classic.baseProtection, { state: 'unavailable-on-plan', code: 'BASE_PROTECTION_UNAVAILABLE_ON_PLAN' });
  const rules = await read({ '/rules/branches/': { status: 403, body: planMessage } });
  assert.deepEqual(rules.baseProtection, { state: 'unavailable-on-plan', code: 'BASE_PROTECTION_UNAVAILABLE_ON_PLAN' }, 'whichever read of it GitHub refuses');
  assert.doesNotMatch(JSON.stringify(rules), /Upgrade to GitHub Pro/, 'the message classifies the read, never travels with it');
});

test('any other 403 of the protection read stays a denied access, and other reads keep a 403 of the plan as a denied access', async t => {
  const read = await reader(t);
  const permission = await read({ '/branches/main/protection': { status: 403, body: permissionMessage } });
  assert.deepEqual(permission.baseProtection, { state: 'unknown', code: 'GITHUB_ACCESS_DENIED' });
  const unreadable = await read({ '/branches/main/protection': { status: 403, body: 'Upgrade to GitHub Pro' } });
  assert.deepEqual(unreadable.baseProtection, { state: 'unknown', code: 'GITHUB_ACCESS_DENIED' }, 'a body that is not GitHub JSON');
  const unauthorized = await read({ '/branches/main/protection': { status: 401, body: planMessage } });
  assert.deepEqual(unauthorized.baseProtection, { state: 'unknown', code: 'GITHUB_ACCESS_DENIED' }, 'a 401 is never the plan');
  const refs = await read({ 'matching-refs/heads': { status: 403, body: planMessage } });
  assert.deepEqual(refs.refs, { state: 'unknown', code: 'GITHUB_ACCESS_DENIED' }, 'the refs listing is not the protection read');
});

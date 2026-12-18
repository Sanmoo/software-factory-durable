import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { githubWorld, issue, worldScope, type World } from './github-world-fixture.js';

// Real adapter and issuer through the in-process port of the gh world: the conditional header goes in the gh invocation and the
// rate-limit headers come back in its output, as they do in production.
const reset = Math.floor(Date.parse('2099-01-01T00:00:00Z') / 1000);
async function compose(t: Parameters<typeof githubWorld>[0], world: World) {
  const fixture = await githubWorld(t, world, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, github, tracker: createIssueTracker({ github, scopes: [worldScope] }) };
}
const installationRequests = async (world: Awaited<ReturnType<typeof compose>>) => (await world.trace()).filter(entry => entry.credential === 'installation');

test('the controller counts its GitHub requests by origin and shows the rate limit GitHub reported for the installation', async t => {
  const world = await compose(t, { issues: [issue(1), issue(2)], pulls: [], pageSize: 1, rateLimit: { limit: 5000, remaining: 4000, reset } });
  assert.equal((await world.tracker.listCandidates(worldScope)).kind, 'observed');
  const polled = (await installationRequests(world)).length;
  // The same read inside a pass of the publication is the publication's.
  assert.equal((await world.github.attribute('publication', () => world.tracker.listCandidates(worldScope))).kind, 'observed');
  const published = (await installationRequests(world)).length - polled;
  assert.ok(polled > 0 && published > 0);
  const usage = world.github.usage();
  assert.deepEqual(usage.byOrigin, { polling: { requests: polled, notModified: 0 }, publication: { requests: published, notModified: 0 } });
  assert.deepEqual(
    usage.quotas.map(({ observedAt: _, ...quota }) => quota),
    [
      {
        installationId: 2,
        resource: 'core',
        limit: 5000,
        remaining: 4000 - polled - published,
        used: 1000 + polled + published,
        resetAt: '2099-01-01T00:00:00.000Z',
        byOrigin: usage.byOrigin,
        // The 1000 spent before this controller started are not its own.
        unattributed: 1000,
      },
    ],
  );
  const quota = world.github.quota(2);
  assert.deepEqual([quota?.limit, quota?.remaining], [5000, 4000 - polled - published]);
  assert.ok(quota !== undefined && quota.resetInSeconds > 0);
});

test('a read repeated without change is a conditional request answered 304, outside the limit, and observes the same', async t => {
  const world = await compose(t, { issues: [issue(1)], pulls: [], etags: true, rateLimit: { limit: 5000, remaining: 5000, reset } });
  const first = await world.tracker.listCandidates(worldScope);
  const second = await world.tracker.listCandidates(worldScope);
  assert.equal(second.kind, 'observed');
  assert.deepEqual(second.kind === 'observed' && second.candidates, first.kind === 'observed' && first.candidates);
  const listings = (await installationRequests(world)).filter(entry => entry.endpoint.includes('/issues?'));
  assert.deepEqual(
    listings.map(entry => entry.notModified ?? false),
    [false, true],
  );
  const spent = (await installationRequests(world)).filter(entry => !entry.notModified).length;
  assert.equal(world.github.quota(2)?.remaining, 5000 - spent);
  assert.deepEqual(world.github.usage().byOrigin.polling, { requests: spent + 1, notModified: 1 });
  // A change is read in full: the conditional request never hides it.
  await world.update(current => current.issues.push(issue(2)));
  const third = await world.tracker.listCandidates(worldScope);
  assert.deepEqual(third.kind === 'observed' && third.candidates.map(ticket => ticket.number), [1, 2]);
});

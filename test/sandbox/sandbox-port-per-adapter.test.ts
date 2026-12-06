import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, type BootRef, type EnvironmentRef } from '../../src/sandbox/index.js';
import { accountClock, lambdaAccountFake } from './lambda-service-fake.js';
import { lambdaGuestFake, testGuestAgentSource } from './lambda-guest-fake.js';

// One Sandbox port per adapter. The environment ref is derived from the Work, so a Work that ran in both adapters has the same
// ref in each adapter's storage; each port answers only for its own adapter, never by finding the other adapter's directory.
const configuration = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const pinned = {
  path: '.factory/environment.yaml',
  commit: 'c'.repeat(40),
  sha256: 'd'.repeat(64),
  repository: 'acme/shop',
  repositoryId: 42,
  declaration: { schemaVersion: 1 as const, apk: [], images: [] },
};
const remote = 'https://github.com/acme/shop.git';
const startingCommit = '1'.repeat(40);
const token = 'ghs_builderTokenOfThisExecution';
const checkout = { repository: 'acme/shop', commit: startingCommit, branch: 'factory/work-1', credential: { token } };

test('a Work with an environment in both adapters is served by the port named, each port seeing only its own adapter', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-port-per-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = lambdaAccountFake();
  const guest = lambdaGuestFake(fake);
  guest.world.origins[remote] = { commits: [startingCommit], token };
  const clock = accountClock(fake);
  const lambda = createSandbox({
    root,
    adapter: 'lambda',
    lambdaService: fake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: guest.transport,
    lambdaBootClock: clock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
  });
  const gondolin = createSandbox({ root, adapter: 'gondolin' });
  const prepared = await lambda.prepare({ workId: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01', configuration, environment: pinned });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const started = await lambda.start({ environment, configuration, checkout });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  // The same ref in the Gondolin adapter's storage (an environment the Work left there before migrating).
  await mkdir(join(root, 'environments', environment), { recursive: true });

  // The Gondolin port reads the host checkout of its own environment; the Lambda port has none on the host.
  assert.notDeepEqual(await gondolin.observeCheckout({ environment }), { status: 'unavailable', code: 'CHECKOUT_NOT_ON_HOST' });
  assert.deepEqual(await lambda.observeCheckout({ environment }), { status: 'unavailable', code: 'CHECKOUT_NOT_ON_HOST' });
  // The Gondolin port never observes nor stops the Lambda boot.
  assert.notEqual((await gondolin.observe({ environment, boot })).lifecycle, (await lambda.observe({ environment, boot })).lifecycle);
  await gondolin.stop({ environment, boot, reason: 'end' });
  assert.equal((await lambda.observe({ environment, boot })).condition, 'active');
  assert.equal((await lambda.stop({ environment, boot, reason: 'end' })).cessationConfirmed, true);
  assert.equal((await lambda.observe({ environment, boot })).condition, 'stopped');
});

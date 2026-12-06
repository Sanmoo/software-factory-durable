import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { composeRuntimeInventory } from '../../src/entrypoints/controller/composition.js';
import { createSandbox, type BootRef, type EnvironmentRef } from '../../src/sandbox/index.js';
import { accountClock, lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { lambdaGuestFake, testGuestAgentSource } from '../sandbox/lambda-guest-fake.js';

// ADR 0011: the controller start's runtime inventory, taken for each configured Sandbox adapter, over the in-memory Lambda account
// and a synthetic Gondolin environment tree. No AWS call, no VM.
const gondolin = { adapter: 'gondolin', concurrency: 1, configuration: { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' } };
const lambdaProfile = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const lambda = { adapter: 'lambda', concurrency: 1, configuration: lambdaProfile };
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01';
const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;

async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-inventory-per-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = lambdaAccountFake();
  const clock = accountClock(fake);
  /** The Work's environment in the Lambda adapter's storage, with its boot running. */
  async function lambdaBoot() {
    const guest = lambdaGuestFake(fake);
    const commit = '1'.repeat(40);
    guest.world.origins['https://github.com/acme/shop.git'] = { commits: [commit], token: 'ghs_builderTokenOfThisExecution' };
    const sandbox = createSandbox({
      root,
      adapter: 'lambda',
      lambdaService: fake.service,
      lambdaAgent: testGuestAgentSource,
      lambdaTransport: guest.transport,
      lambdaBootClock: clock,
      lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
    });
    const pinned = { path: '.factory/environment.yaml', commit: 'c'.repeat(40), sha256: 'd'.repeat(64), repository: 'acme/shop', repositoryId: 42 };
    const prepared = await sandbox.prepare({
      workId,
      configuration: lambdaProfile,
      environment: { ...pinned, declaration: { schemaVersion: 1, apk: [], images: [] } },
    });
    assert.equal(prepared.status, 'success', JSON.stringify(prepared));
    const started = await sandbox.start({
      environment,
      configuration: lambdaProfile,
      checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: 'ghs_builderTokenOfThisExecution' } },
    });
    assert.equal(started.status, 'success', JSON.stringify(started));
    return { stop: () => sandbox.stop({ environment, boot: (started as { boot: BootRef }).boot, reason: 'end' }) };
  }
  /** The Work's environment in the Gondolin adapter's storage, prepared and never booted (stopped). */
  async function gondolinEnvironment() {
    const directory = join(root, 'environments', environment);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(
      join(directory, 'owner.json'),
      JSON.stringify({
        version: 1,
        workId,
        environment,
        configuration: gondolin.configuration,
        guestAssets: { directory: '/release/guest', manifestSha256: 'a'.repeat(64) },
      }),
      { mode: 0o600 },
    );
    await writeFile(join(directory, 'ready.json'), JSON.stringify({ environment }), { mode: 0o600 });
  }
  const inventory = (sandboxes: (typeof gondolin | typeof lambda)[]) =>
    composeRuntimeInventory({ root, effective: { sandboxes }, lambda: { service: fake.service, clock } });
  return { fake, lambdaBoot, gondolinEnvironment, inventory };
}

test('#464: each configured adapter is inventoried by its own means, and each listed environment names its adapter', async t => {
  const h = await installation(t);
  await h.gondolinEnvironment();
  await h.lambdaBoot();

  const { runtimeInventory, unavailable, refused } = await h.inventory([gondolin, lambda]);
  assert.deepEqual([unavailable, refused], [undefined, undefined]);
  assert.equal(typeof runtimeInventory, 'object');
  assert.deepEqual(typeof runtimeInventory === 'object' && runtimeInventory.environments, [
    { environment, workId, adapter: 'gondolin' },
    { environment, workId, adapter: 'lambda' },
  ]);
});

test('#464: an adapter whose inventory is unknown is named; the others stay listed, and only when every adapter is unknown is the whole inventory', async t => {
  const h = await installation(t);
  await h.gondolinEnvironment();
  h.fake.account.denied.push('lambda:ListMicrovms');

  const both = await h.inventory([gondolin, lambda]);
  assert.deepEqual(
    both.unavailable?.map(item => [item.adapter, item.code]),
    [['lambda', 'MICROVM_INVENTORY_UNAVAILABLE']],
  );
  assert.equal(typeof both.runtimeInventory, 'object');
  if (typeof both.runtimeInventory !== 'object') return;
  assert.deepEqual(both.runtimeInventory.unavailable, ['lambda']);
  assert.deepEqual(both.runtimeInventory.environments, [{ environment, workId, adapter: 'gondolin' }]);

  assert.equal((await h.inventory([lambda])).runtimeInventory, 'unknown');
});

test('#464: a retired adapter with a boot that may still run refuses the start, naming it; once stopped its environment is an orphan', async t => {
  const h = await installation(t);
  const boot = await h.lambdaBoot();

  assert.deepEqual((await h.inventory([gondolin])).refused, { code: 'SANDBOX_ADAPTER_RETIRED_ACTIVE', adapter: 'lambda', environments: [environment] });

  await boot.stop();
  const { runtimeInventory, refused } = await h.inventory([gondolin]);
  assert.equal(refused, undefined);
  assert.deepEqual(typeof runtimeInventory === 'object' && runtimeInventory.environments, [], 'never reconciled through another adapter');
});

test('#464: the stopped environments of a retired Gondolin adapter are orphans, never handed to the Lambda adapter', async t => {
  const h = await installation(t);
  await h.gondolinEnvironment();

  const { runtimeInventory, refused } = await h.inventory([lambda]);
  assert.equal(refused, undefined);
  assert.deepEqual(typeof runtimeInventory === 'object' && runtimeInventory.environments, []);
});

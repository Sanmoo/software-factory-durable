import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { composeRuntimeInventory } from '../../src/entrypoints/controller/composition.js';
import { createSandbox, installationTagKey, workTagKey, type BootRef, type EnvironmentRef } from '../../src/sandbox/index.js';
import { accountClock, lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { lambdaGuestFake, pinnedFactoryDirectory, testGuestAgentSource } from '../sandbox/lambda-guest-fake.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { daytonaGuestFake } from '../sandbox/daytona-guest-fake.js';
import { lizardAccountFake, lizardPlan, settleLizardBuild } from '../sandbox/lizard-service-fake.js';
import { lizardGuestFake } from '../sandbox/lizard-guest-fake.js';

// ADR 0011: the controller start's runtime inventory, taken for each configured Sandbox adapter, over the in-memory Lambda account and
// Daytona organization. No AWS or Daytona call, no VM.
const lambdaProfile = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const lambda = { adapter: 'lambda', concurrency: 1, configuration: lambdaProfile };
const daytonaProfile = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };
const lizardProfile = {
  adapter: 'lizard',
  schemaVersion: 1,
  installation: 'acme',
  apiKeyFile: 'credentials/lizard-api-key',
  projectId: 'proj_acme',
  region: 'us-east-1',
  size: 'small',
};
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01';
const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
/** The synthetic GitHub credential of a boot: written in parts so no secret scanner reads it as one. */
const builderToken = 'ghs_' + 'builderTokenOfThisExecution';

async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-inventory-per-adapter-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = lambdaAccountFake();
  const clock = accountClock(fake);
  /** The Work's environment in the Lambda adapter's storage, with its boot running. */
  async function lambdaBoot() {
    const guest = lambdaGuestFake(fake);
    const commit = '1'.repeat(40);
    guest.world.origins['https://github.com/acme/shop.git'] = { commits: [commit], token: builderToken };
    const sandbox = createSandbox({
      root,
      adapter: 'lambda',
      lambdaService: fake.service,
      lambdaAgent: testGuestAgentSource,
      lambdaTransport: guest.transport,
      lambdaBootClock: clock,
      lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
    });
    const prepared = await sandbox.prepare({
      workId,
      configuration: lambdaProfile,
      environment: pinnedFactoryDirectory(),
    });
    assert.equal(prepared.status, 'success', JSON.stringify(prepared));
    const started = await sandbox.start({
      environment,
      configuration: lambdaProfile,
      checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: builderToken } },
    });
    assert.equal(started.status, 'success', JSON.stringify(started));
    return { stop: () => sandbox.stop({ environment, boot: (started as { boot: BootRef }).boot, reason: 'end' }) };
  }
  /** The Work's environment in the Daytona adapter's storage, with its boot running in a Sandbox of the organization. */
  async function daytonaBoot() {
    await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, daytonaProfile.apiKeyFile), 'dtn_' + 'test-key', { mode: 0o600 });
    const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
    const organization = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } });
    const guest = daytonaGuestFake(organization);
    const commit = '1'.repeat(40);
    guest.world.origins['https://github.com/acme/shop.git'] = { commits: [commit], token: builderToken };
    const daytonaClock = { now: () => organization.account.clock.now, sleep: async (milliseconds: number) => organization.advance(milliseconds / 1000) };
    const sandbox = createSandbox({
      root,
      adapter: 'daytona',
      daytonaService: organization.service,
      daytonaAgent: testGuestAgentSource,
      daytonaTransport: guest.transport,
      daytonaBootClock: daytonaClock,
      daytonaImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...daytonaClock },
    });
    assert.equal((await sandbox.prepare({ workId, configuration: daytonaProfile, environment: pinnedFactoryDirectory() })).status, 'success');
    const started = await sandbox.start({
      environment,
      configuration: daytonaProfile,
      checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: builderToken } },
    });
    assert.equal(started.status, 'success', JSON.stringify(started));
    return { stop: () => sandbox.stop({ environment, boot: (started as { boot: BootRef }).boot, reason: 'end' }) };
  }
  /** The Work's environment in the Lizard adapter's storage, with its boot running in a Sandbox of the project. */
  async function lizardBoot() {
    await mkdir(join(root, 'credentials'), { recursive: true, mode: 0o700 });
    await writeFile(join(root, lizardProfile.apiKeyFile), ['liz', 'test-key'].join('_'), { mode: 0o600 });
    const met = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
    const account = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met } });
    const guests = lizardGuestFake(account);
    const commit = '1'.repeat(40);
    guests.world.origins['https://github.com/acme/shop.git'] = { commits: [commit], token: builderToken };
    const lizardClock = {
      now: () => account.account.clock.now,
      sleep: async (milliseconds: number) => {
        account.advance(milliseconds / 1000);
        settleLizardBuild(account);
        await new Promise(resolve => setImmediate(resolve));
      },
    };
    const sandbox = createSandbox({
      root,
      adapter: 'lizard',
      lizardService: account.service,
      lizardAgent: testGuestAgentSource,
      lizardTransport: guests.transport,
      lizardBootClock: lizardClock,
      lizardImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...lizardClock },
    });
    const prepared = await sandbox.prepare({ workId, configuration: lizardProfile, environment: pinnedFactoryDirectory() });
    assert.equal(prepared.status, 'success', JSON.stringify(prepared));
    const started = await sandbox.start({
      environment,
      configuration: lizardProfile,
      checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: builderToken } },
    });
    assert.equal(started.status, 'success', JSON.stringify(started));
    const boot = (started as { boot: BootRef }).boot;
    return {
      account,
      boot,
      service: account.service,
      clock: lizardClock,
      stop: () => sandbox.stop({ environment, boot, reason: 'end' }),
      idOf: (which: BootRef) => account.account.sandboxes.find(item => item.metadata['software-factory-boot'] === which)!.id,
    };
  }
  const inventory = (
    sandboxes: { adapter: string; concurrency: number; configuration: object }[],
    daytona?: Parameters<typeof composeRuntimeInventory>[0]['daytona'],
    lizard?: Parameters<typeof composeRuntimeInventory>[0]['lizard'],
  ) =>
    composeRuntimeInventory({
      root,
      effective: { sandboxes },
      lambda: { service: fake.service, clock },
      ...(daytona ? { daytona } : {}),
      ...(lizard ? { lizard } : {}),
    });
  return { root, fake, lambdaBoot, daytonaBoot, lizardBoot, inventory };
}

test('#464: the Lambda adapter is inventoried by its account, and each listed environment names its adapter', async t => {
  const h = await installation(t);
  await h.lambdaBoot();

  const { runtimeInventory, unavailable, refused } = await h.inventory([lambda]);
  assert.deepEqual([unavailable, refused], [undefined, undefined]);
  assert.deepEqual(typeof runtimeInventory === 'object' && runtimeInventory.environments, [{ environment, workId, adapter: 'lambda' }]);
});

test('#464: an adapter whose inventory is unknown is named, and with Lambda the only adapter the whole inventory is unknown', async t => {
  const h = await installation(t);
  h.fake.account.denied.push('lambda:ListMicrovms');

  const { runtimeInventory, unavailable } = await h.inventory([lambda]);
  assert.equal(runtimeInventory, 'unknown');
  assert.deepEqual(
    unavailable?.map(item => [item.adapter, item.code]),
    [['lambda', 'MICROVM_INVENTORY_UNAVAILABLE']],
  );
});

test("each configured adapter is reconciled with its own entry's profile", async t => {
  const h = await installation(t);
  await h.lambdaBoot();

  // The same account under another installation's profile holds nothing of it: the entry's profile is what reaches the adapter.
  const other = await h.inventory([{ ...lambda, configuration: { ...lambdaProfile, installation: 'other' } }]);
  assert.deepEqual(typeof other.runtimeInventory === 'object' && other.runtimeInventory.environments, []);
  const own = await h.inventory([lambda]);
  assert.deepEqual(typeof own.runtimeInventory === 'object' && own.runtimeInventory.environments, [{ environment, workId, adapter: 'lambda' }]);
});

test('an adapter taken out of the configuration while a boot of it lives refuses the start, naming it; once the boot ended, the start goes on', async t => {
  const h = await installation(t);
  const boot = await h.daytonaBoot();

  assert.deepEqual((await h.inventory([lambda])).refused, { code: 'SANDBOX_ADAPTER_RETIRED_ACTIVE', adapter: 'daytona', environments: [environment] });
  assert.equal((await boot.stop()).cessationConfirmed, true);
  const { runtimeInventory, refused } = await h.inventory([lambda]);
  assert.deepEqual([refused, typeof runtimeInventory === 'object' && runtimeInventory.environments], [undefined, []]);
});

test('with Lambda and Daytona configured, an unreachable Daytona organization makes only Daytona unavailable: the Lambda inventory is listed', async t => {
  const h = await installation(t);
  await h.lambdaBoot();
  await mkdir(join(h.root, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(h.root, daytonaProfile.apiKeyFile), 'dtn_' + 'test-key', { mode: 0o600 });
  const organization = daytonaAccountFake({ reachable: false });
  const daytonaClock = { now: () => organization.account.clock.now, sleep: async (milliseconds: number) => organization.advance(milliseconds / 1000) };

  const { runtimeInventory, unavailable, refused } = await h.inventory([lambda, { adapter: 'daytona', concurrency: 1, configuration: daytonaProfile }], {
    service: organization.service,
    clock: daytonaClock,
  });
  assert.equal(refused, undefined);
  assert.deepEqual(
    unavailable?.map(item => [item.adapter, item.code]),
    [['daytona', 'SANDBOX_INVENTORY_UNAVAILABLE']],
  );
  // The inventory is listed, with what Lambda holds; Daytona is named unavailable, so Control closes only its Slots.
  assert.ok(typeof runtimeInventory === 'object', JSON.stringify(runtimeInventory));
  assert.deepEqual([runtimeInventory.environments, runtimeInventory.unavailable], [[{ environment, workId, adapter: 'lambda' }], ['daytona']]);
});

test("the Lizard adapter is inventoried by its own account: the Sandbox its boot holds is listed, naming the adapter, and the installation's orphan is killed", async t => {
  const h = await installation(t);
  const boot = await h.lizardBoot();
  const orphan = await boot.service({ apiKey: ['liz', 'test-key'].join('_'), projectId: lizardProfile.projectId }).createSandbox({
    template: 'base',
    size: 'small',
    region: 'us-east-1',
    metadata: { [installationTagKey]: 'acme', [workTagKey]: 'work-gone' },
    deleteAfterSeconds: 3600,
  });
  assert.ok(orphan.ok);

  const { runtimeInventory, unavailable, refused } = await h.inventory([{ adapter: 'lizard', concurrency: 1, configuration: lizardProfile }], undefined, {
    service: boot.service,
    clock: boot.clock,
  });
  assert.deepEqual([unavailable, refused], [undefined, undefined]);
  assert.deepEqual(typeof runtimeInventory === 'object' && runtimeInventory.environments, [{ environment, workId, adapter: 'lizard' }]);
  const stateOf = (id: string) => boot.account.account.sandboxes.find(item => item.id === id)!.state;
  assert.deepEqual([stateOf(orphan.value.id), stateOf(boot.idOf(boot.boot))], ['deleted', 'running']);
});

test('with Lambda and Lizard configured, an unreachable Lizard project makes only Lizard unavailable: the Lambda inventory is listed', async t => {
  const h = await installation(t);
  await h.lambdaBoot();
  // The key is readable and the account is not: the inventory of that adapter is unknown, never empty.
  await mkdir(join(h.root, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(h.root, lizardProfile.apiKeyFile), ['liz', 'test-key'].join('_'), { mode: 0o600 });
  const account = lizardAccountFake({ reachable: false });
  const lizardClock = { now: () => account.account.clock.now, sleep: async (milliseconds: number) => account.advance(milliseconds / 1000) };

  const { runtimeInventory, unavailable, refused } = await h.inventory(
    [lambda, { adapter: 'lizard', concurrency: 1, configuration: lizardProfile }],
    undefined,
    { service: account.service, clock: lizardClock },
  );
  assert.equal(refused, undefined);
  assert.deepEqual(
    unavailable?.map(item => [item.adapter, item.code]),
    [['lizard', 'SANDBOX_INVENTORY_UNAVAILABLE']],
  );
  // The inventory is listed, with what Lambda holds; Lizard is named unavailable, so Control closes only its Slots.
  assert.ok(typeof runtimeInventory === 'object', JSON.stringify(runtimeInventory));
  assert.deepEqual([runtimeInventory.environments, runtimeInventory.unavailable], [[{ environment, workId, adapter: 'lambda' }], ['lizard']]);
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupImages,
  createSandbox,
  installationTagKey,
  reconcileRuntime,
  workTagKey,
  type BootRef,
  type DaytonaServiceFactory,
  type EnvironmentRef,
} from '../../src/sandbox/index.js';
import { daytonaAccountFake } from './daytona-service-fake.js';
import { daytonaGuestFake } from './daytona-guest-fake.js';
import { pinnedFactoryDirectory, testGuestAgentSource } from './lambda-guest-fake.js';

// The Daytona adapter's controller-start reconciliation, image cleanup and usage, over the in-memory Daytona organization and the
// in-process guest. No Daytona call; time is the organization's fake clock. Dublê não comprova fronteira substituída.
const key = 'dtn_' + 'test-key';
const configuration = {
  adapter: 'daytona',
  schemaVersion: 1,
  installation: 'acme',
  apiKeyFile: 'credentials/daytona-api-key',
  cpu: 4,
  memoryGiB: 8,
  diskGiB: 20,
};
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01';
const remote = 'https://github.com/acme/shop.git';
const commit = '1'.repeat(40);
const checkout = { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: 'ghs_' + 'builderToken' } };
const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };

async function installation(t: TestContext, wrap: (service: DaytonaServiceFactory) => DaytonaServiceFactory = service => service) {
  const root = await mkdtemp(join(tmpdir(), 'factory-daytona-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  const fake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } });
  const guest = daytonaGuestFake(fake);
  guest.world.origins[remote] = { commits: [commit], token: checkout.credential.token };
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  const service = wrap(fake.service);
  const sandbox = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: service,
    daytonaAgent: testGuestAgentSource,
    daytonaTransport: guest.transport,
    daytonaBootClock: clock,
    daytonaImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...clock },
  });
  const prepared = await sandbox.prepare({ workId, configuration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const reconcile = () => reconcileRuntime({ adapter: 'daytona', root, configuration, daytonaService: service, daytonaBootClock: clock });
  /** The periodic probe of an Unconfirmed start: the same adapter reconciliation port, in probe mode. */
  const probe = (workIds: readonly string[] = [workId]) =>
    reconcileRuntime({ adapter: 'daytona', root, configuration, daytonaService: service, daytonaBootClock: clock, probe: { workIds } });
  const cleanup = (input: { image?: string; confirm: boolean }) =>
    cleanupImages({ adapter: 'daytona', root, configuration, daytonaService: service, ...input });
  /** A Sandbox created in the organization outside any boot record of this host. */
  const plant = async (labels: Record<string, string>) => {
    const created = await fake.service({ apiKey: key }).createSandbox({
      image: fake.account.images[0]!.id,
      region: 'us-1',
      cpu: 2,
      memoryGiB: 4,
      diskGiB: 10,
      labels,
      env: {},
      deleteAfterSeconds: 3600,
    });
    assert.ok(created.ok);
    return created.value.id;
  };
  const records = async () => {
    const directory = join(root, 'daytona', 'reconciliations');
    const names = await readdir(directory).catch(() => [] as string[]);
    return Promise.all(names.map(async name => JSON.parse(await readFile(join(directory, name), 'utf8')) as Record<string, unknown>));
  };
  return { root, fake, sandbox, environment, reconcile, probe, cleanup, plant, records, start: () => sandbox.start({ environment, configuration, checkout }) };
}
const stateOf = (fake: ReturnType<typeof daytonaAccountFake>, id: string) => fake.account.sandboxes.find(item => item.id === id)!.state;

test("the reconciliation lists the Sandbox a boot record holds, deletes the installation's Sandbox nobody holds, and never touches what a direct read does not confirm", async t => {
  const { fake, environment, reconcile, plant, records, start } = await installation(t);
  const started = await start();
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  const held = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!.id;
  const orphan = await plant({ [installationTagKey]: 'acme', [workTagKey]: 'work-gone', 'software-factory-boot': 'boot-lost' });
  const other = await plant({ [installationTagKey]: 'acme-2', [workTagKey]: 'theirs' });
  const deletedMeanwhile = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  // Deleted from outside a moment ago: the search still lists it; the direct read does not.
  fake.deleteFromOutside(deletedMeanwhile);
  fake.calls.length = 0;

  assert.deepEqual(await reconcile(), {
    status: 'reconciled',
    at: new Date(fake.account.clock.now).toISOString(),
    environments: [{ environment, workId }],
    unknown: [],
  });
  assert.deepEqual(
    [stateOf(fake, held), stateOf(fake, orphan), stateOf(fake, other)],
    ['started', 'destroyed', 'started'],
    'the held Sandbox is left for Control; the orphan is deleted; the other installation is untouched',
  );
  assert.deepEqual(
    fake.calls.filter(call => call.operation === 'deleteSandbox').map(call => call.input),
    [orphan],
  );
  assert.equal(JSON.stringify(fake.calls).includes(other), false, "another installation's Sandbox is never read");
  // The orphan's end was confirmed by a direct read after the delete.
  const reads = fake.calls.filter(call => call.input === orphan).map(call => call.operation);
  assert.ok(reads.lastIndexOf('sandbox') > reads.indexOf('deleteSandbox'));
  const [record] = await records();
  assert.deepEqual(
    (record!['sandboxes'] as { sandboxId: string; workId: string; action: string; cessation: string }[]).map(item => [
      item.sandboxId,
      item.workId,
      item.action,
      item.cessation,
    ]),
    [
      [held, workId, 'listed', 'not-requested'],
      [orphan, 'work-gone', 'deleted', 'confirmed'],
    ],
  );
});

test('the reconciliation leaves alone a Sandbox it cannot read directly and reports it unknown; an organization it cannot search is unavailable, never empty', async t => {
  let unreadable = '';
  const { fake, reconcile, plant } = await installation(t, service => input => {
    const inner = service(input);
    return { ...inner, sandbox: async id => (id === unreadable ? { ok: false, failure: { kind: 'unknown', detail: 'HTTP 500' } } : inner.sandbox(id)) };
  });
  unreadable = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  const reconciled = await reconcile();
  assert.deepEqual([reconciled.status, 'unknown' in reconciled && reconciled.unknown], ['reconciled', [`daytona/sandbox/${unreadable}`]]);
  assert.equal(stateOf(fake, unreadable), 'started');

  fake.account.reachable = false;
  assert.deepEqual(await reconcile(), { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'unreachable: connect ECONNREFUSED' });
});

test('a start whose answer never came leaves its Sandbox running with nobody: the reconciliation deletes it and only then closes the start', async t => {
  let lose = false;
  const { fake, sandbox, environment, reconcile, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => {
        const created = await inner.createSandbox(request);
        return lose ? { ok: false, failure: { kind: 'unreachable', detail: 'socket hang up' } } : created;
      },
    };
  });
  lose = true;
  const started = await start();
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  const boot = (started as { boot: BootRef }).boot;
  const survivor = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!.id;
  fake.advance(10);
  const reconciled = await reconcile();
  assert.deepEqual([reconciled.status, 'environments' in reconciled && reconciled.environments], ['reconciled', []]);
  assert.equal(stateOf(fake, survivor), 'destroyed');
  const record = await sandbox.bootRecord({ environment, boot });
  assert.deepEqual([record?.phase, record?.end?.code], ['ended', 'SANDBOX_START_UNCONFIRMED']);
});

test('a probe closes an unanswered start only when the inventory proves nothing of the installation running or unverifiable, and deletes nothing', async t => {
  let lose = false;
  const { fake, sandbox, environment, probe, records, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => {
        const created = await inner.createSandbox(request);
        return lose ? { ok: false, failure: { kind: 'unreachable', detail: 'socket hang up' } } : created;
      },
    };
  });
  lose = true;
  const started = await start();
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  fake.advance(10);
  fake.calls.length = 0;
  const boot = (started as { boot: BootRef }).boot;
  const survivor = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!.id;
  // A Sandbox of the installation is still running with no record holding it: the probe leaves the start open and deletes nothing.
  const running = await probe();
  assert.deepEqual(running, { status: 'probed', at: new Date(fake.account.clock.now).toISOString(), proven: false, closed: [] });
  assert.equal(stateOf(fake, survivor), 'started');
  assert.equal(fake.calls.filter(call => call.operation === 'deleteSandbox').length, 0, 'the probe never deletes a Sandbox');
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');

  // Nothing of the installation is left running: the same decision closes the unanswered start, and still nothing is deleted or recorded.
  fake.deleteFromOutside(survivor);
  const closed = await probe();
  assert.deepEqual(closed, {
    status: 'probed',
    at: new Date(fake.account.clock.now).toISOString(),
    proven: true,
    closed: [{ environment, boot, workId }],
  });
  assert.equal(fake.calls.filter(call => call.operation === 'deleteSandbox').length, 0);
  const record = await sandbox.bootRecord({ environment, boot });
  assert.deepEqual([record?.phase, record?.end?.code], ['ended', 'SANDBOX_START_UNCONFIRMED']);
  assert.deepEqual(await records(), []);
});

test('a probe that cannot verify an installation Sandbox, or cannot search the organization, never closes the start', async t => {
  let unreadable = '';
  let refuseCreate = false;
  const { fake, sandbox, environment, probe, plant, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => (refuseCreate ? { ok: false, failure: { kind: 'unreachable', detail: 'socket hang up' } } : inner.createSandbox(request)),
      sandbox: async id => (id === unreadable ? { ok: false, failure: { kind: 'unknown', detail: 'HTTP 500' } } : inner.sandbox(id)),
    };
  });
  refuseCreate = true;
  const started = await start();
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  fake.advance(10);
  fake.calls.length = 0;
  const boot = (started as { boot: BootRef }).boot;
  unreadable = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  const unverified = await probe();
  assert.deepEqual(unverified, { status: 'probed', at: new Date(fake.account.clock.now).toISOString(), proven: false, closed: [] });
  assert.equal(stateOf(fake, unreadable), 'started');
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');

  fake.account.reachable = false;
  const unavailable = await probe();
  assert.deepEqual(unavailable, { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'unreachable: connect ECONNREFUSED' });
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');
});

test('a probe leaves a Sandbox of another installation and a Sandbox it holds untouched while proving and closing the unknown start', async t => {
  let refuseCreate = false;
  const { fake, environment, probe, plant, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => (refuseCreate ? { ok: false, failure: { kind: 'unreachable', detail: 'socket hang up' } } : inner.createSandbox(request)),
    };
  });
  refuseCreate = true;
  const started = await start();
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  fake.advance(10);
  const boot = (started as { boot: BootRef }).boot;
  const other = await plant({ [installationTagKey]: 'acme-2', [workTagKey]: 'theirs' });
  const foreign = await plant({});
  fake.advance(10);
  fake.calls.length = 0;
  const closed = await probe();
  assert.deepEqual(closed, {
    status: 'probed',
    at: new Date(fake.account.clock.now).toISOString(),
    proven: true,
    closed: [{ environment, boot, workId }],
  });
  assert.deepEqual(
    [other, foreign].map(id => stateOf(fake, id)),
    ['started', 'started'],
  );
  assert.equal(
    fake.calls.some(call => call.operation === 'deleteSandbox'),
    false,
  );
});

test('image cleanup never deletes an image a Work records or a boot runs from, deletes it with the confirmation once removable, and ignores other installations', async t => {
  const { fake, sandbox, environment, cleanup, start } = await installation(t);
  const name = fake.account.images[0]!.name;
  const theirs = { id: 'img_theirs', name: `factory-acme-2-${'c'.repeat(32)}`, status: 'ready', region: 'us-1', readyAt: 0, logs: '' };
  const building = {
    id: 'img_building',
    name: `factory-acme-${'d'.repeat(32)}`,
    status: 'building',
    region: 'us-1',
    readyAt: Number.MAX_SAFE_INTEGER,
    logs: '',
  };
  fake.account.images.push(theirs, building);
  const started = await start();
  assert.equal(started.status, 'success');

  const plan = await cleanup({ confirm: false });
  assert.deepEqual(
    [plan?.status, plan?.images.map(image => [image.imageName, image.decision, image.works, image.running])],
    [
      'planned',
      [
        [name, 'in-use', [workId], 1],
        [building.name, 'in-use', [], 0],
      ],
    ],
  );
  assert.deepEqual([(await cleanup({ image: name, confirm: true }))?.code, fake.account.images.length], ['IMAGE_IN_USE', 3]);
  assert.equal((await cleanup({ image: theirs.name, confirm: true }))?.code, 'IMAGE_NOT_FOUND');

  const boot = (started as { boot: BootRef }).boot;
  assert.equal((await sandbox.stop({ environment, boot, reason: 'end' })).status, 'success');
  const cleanupInput = { workId, workDisposition: 'delivered' as const, confirmed: true as const, evidencePreserved: true as const };
  assert.equal((await sandbox.remove({ environment, cleanup: cleanupInput })).status, 'success');
  const cleaned = await cleanup({ confirm: true });
  assert.deepEqual(
    [cleaned?.status, cleaned?.images.map(image => [image.imageName, image.outcome])],
    [
      'cleaned',
      [
        [name, 'removed'],
        [building.name, 'kept'],
      ],
    ],
  );
  assert.deepEqual(
    fake.account.images.map(image => image.id),
    [theirs.id, building.id],
  );
});

test("usage reports each boot in Sandbox-seconds from Daytona's creation to the confirmed end, unknown without Daytona's instant, and the builds per key", async t => {
  let failing = false;
  const { fake, sandbox, environment, start } = await installation(t, service => input => {
    const inner = service(input);
    // A Sandbox that errors at once never runs, so its creation instant is never read.
    return {
      ...inner,
      sandbox: async id => ((await inner.sandbox(id)).ok && failing ? { ok: true, value: { id, state: 'error', labels: {} } } : inner.sandbox(id)),
    };
  });
  const first = await start();
  assert.equal(first.status, 'success');
  const boot = (first as { boot: BootRef }).boot;
  const createdAt = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!.createdAt!;
  fake.advance(600);
  assert.equal((await sandbox.stop({ environment, boot, reason: 'end' })).status, 'success');
  const endedAt = new Date(fake.account.clock.now).toISOString();
  failing = true;
  const second = await start();
  assert.equal(second.status, 'failure');

  const usage = await sandbox.usage({ environment });
  assert.ok(usage.status === 'reported');
  assert.deepEqual([usage.name, usage.unit], ['Daytona Sandboxes', 'sandbox-seconds']);
  assert.deepEqual(
    usage.boots.map(item => [item.boot === boot, item.state, item.startedAt, item.endedAt, item.seconds, item.size]),
    [
      [true, 'measured', createdAt, endedAt, (Date.parse(endedAt) - Date.parse(createdAt)) / 1000, '4 vCPU / 8 GiB / 20 GiB disk'],
      [false, 'unknown', null, usage.boots[1]!.endedAt, null, '4 vCPU / 8 GiB / 20 GiB disk'],
    ],
  );
  const builds = await sandbox.environmentBuilds();
  assert.ok(builds.status === 'reported');
  assert.deepEqual(
    builds.keys.map(item => [item.name, item.builds, item.works, item.last.outcome]),
    [[fake.account.images[0]!.name, 1, 1, 'created']],
  );
  assert.doesNotMatch(JSON.stringify([usage, builds]), /usd|dollar|price|cost/i);
});

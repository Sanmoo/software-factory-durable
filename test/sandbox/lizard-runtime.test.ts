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
  type EnvironmentRef,
  type LizardServiceFactory,
} from '../../src/sandbox/index.js';
import { lizardAccountFake, lizardPlan, settleLizardBuild } from './lizard-service-fake.js';
import { lizardGuestFake } from './lizard-guest-fake.js';
import { pinnedFactoryDirectory, testGuestAgentSource } from './lambda-guest-fake.js';

// The Lizard adapter's controller-start reconciliation, snapshot cleanup and usage, over the in-memory Lizard account and the in-process
// guest. No Lizard call; time is the account's fake clock. Dublê não comprova fronteira substituída.
const key = ['liz', 'test-key'].join('_');
const configuration = {
  adapter: 'lizard',
  schemaVersion: 1,
  installation: 'acme',
  apiKeyFile: 'credentials/lizard-api-key',
  projectId: 'proj_acme',
  region: 'us-east-1',
  size: 'small',
};
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01';
const remote = 'https://github.com/acme/shop.git';
const startingCommit = '1'.repeat(40);
const checkout = { repository: 'acme/shop', commit: startingCommit, branch: 'factory/work-1', credential: { token: 'ghs_' + 'builderToken' } };
const met = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };

async function installation(t: TestContext, wrap: (service: LizardServiceFactory) => LizardServiceFactory = service => service) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-runtime-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met } });
  const guests = lizardGuestFake(fake);
  guests.world.origins[remote] = { commits: [startingCommit], token: checkout.credential.token };
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      settleLizardBuild(fake);
      // The account's clock is injected, so a wait also yields to the event loop: what the world does meanwhile lands.
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  const service = wrap(fake.service);
  const sandbox = createSandbox({
    root,
    adapter: 'lizard',
    lizardService: service,
    lizardAgent: testGuestAgentSource,
    lizardTransport: guests.transport,
    lizardBootClock: clock,
    lizardImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...clock },
  });
  const prepared = await sandbox.prepare({ workId, configuration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const reconcile = () => reconcileRuntime({ adapter: 'lizard', root, configuration, lizardService: service, lizardBootClock: clock });
  /** The periodic probe of an Unconfirmed start: the same adapter reconciliation port, in probe mode. */
  const probe = (workIds: readonly string[] = [workId]) =>
    reconcileRuntime({ adapter: 'lizard', root, configuration, lizardService: service, lizardBootClock: clock, probe: { workIds } });
  /** A Sandbox created in the project outside any boot record of this host (a build one, another installation's, another use's). */
  const plant = async (metadata: Record<string, string>) => {
    const created = await fake.service({ apiKey: key, projectId: configuration.projectId }).createSandbox({
      template: 'base',
      size: 'small',
      region: 'us-east-1',
      metadata,
      deleteAfterSeconds: 3600,
    });
    assert.ok(created.ok, JSON.stringify(created));
    return created.value.id;
  };
  const cleanup = (input: { image?: string; confirm: boolean }) => cleanupImages({ adapter: 'lizard', root, configuration, lizardService: service, ...input });
  const records = async () => {
    const directory = join(root, 'lizard', 'reconciliations');
    const names = await readdir(directory).catch(() => [] as string[]);
    return Promise.all(names.sort().map(async name => JSON.parse(await readFile(join(directory, name), 'utf8')) as Record<string, unknown>));
  };
  const start = () => sandbox.start({ environment, configuration, checkout });
  return { root, fake, guests, clock, sandbox, environment, reconcile, probe, cleanup, plant, records, start };
}
const stateOf = (fake: ReturnType<typeof lizardAccountFake>, id: string) => fake.account.sandboxes.find(item => item.id === id)!.state;
const sandboxOf = (fake: ReturnType<typeof lizardAccountFake>, boot: BootRef) =>
  fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;

test("the reconciliation lists the Sandbox an open boot record holds and kills the installation's orphans, confirming each by a direct read", async t => {
  const { fake, environment, reconcile, plant, records, start } = await installation(t);
  const started = await start();
  assert.equal(started.status, 'success', JSON.stringify(started));
  const held = sandboxOf(fake, (started as { boot: BootRef }).boot).id;
  // A Prepare cut short leaves the Installation's build and verification Sandboxes with nobody holding them.
  const build = await plant({ [installationTagKey]: 'acme', [workTagKey]: 'work-gone' });
  const verification = await plant({ [installationTagKey]: 'acme' });
  const other = await plant({ [installationTagKey]: 'acme-2', [workTagKey]: 'theirs' });
  // The list carries no metadata: another use of the project lists Sandboxes the Factory must never touch.
  const foreign = await plant({});
  fake.advance(10);
  fake.calls.length = 0;

  assert.deepEqual(await reconcile(), {
    status: 'reconciled',
    at: new Date(fake.account.clock.now).toISOString(),
    environments: [{ environment, workId }],
    unknown: [],
  });
  assert.deepEqual(
    [held, build, verification, other, foreign].map(id => stateOf(fake, id)),
    ['running', 'deleted', 'deleted', 'running', 'running'],
    'the held Sandbox is left for Control; the orphans are killed; another installation and another use are untouched',
  );
  assert.deepEqual(
    fake.calls.filter(call => call.operation === 'deleteSandbox').map(call => call.input),
    [build, verification],
  );
  // The list carries no metadata, so every Sandbox found is read directly before anything is decided.
  const reads = fake.calls.filter(call => call.operation === 'sandbox').map(call => call.input);
  for (const id of [held, build, verification, other, foreign]) assert.ok(reads.includes(id), id);
  // The orphan's end was confirmed by a direct read after the delete.
  const operations = fake.calls.filter(call => call.input === build).map(call => call.operation);
  assert.ok(operations.lastIndexOf('sandbox') > operations.indexOf('deleteSandbox'));
  const [record, ...rest] = await records();
  assert.deepEqual(rest, []);
  assert.deepEqual([record!['installation'], record!['evidence'], record!['listed']], ['acme', 'direct Sandbox read', 5]);
  assert.deepEqual(
    (record!['sandboxes'] as { sandboxId: string; workId: string | null; action: string; cessation: string }[]).map(item => [
      item.sandboxId,
      item.workId,
      item.action,
      item.cessation,
    ]),
    [
      [held, workId, 'listed', 'not-requested'],
      [build, 'work-gone', 'deleted', 'confirmed'],
      [verification, null, 'deleted', 'confirmed'],
    ],
  );
});

test('the reconciliation leaves alone a Sandbox it cannot read directly and reports it unknown; a project it cannot list is unavailable, never empty', async t => {
  let unreadable = '';
  const { fake, reconcile, plant } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      sandbox: async id => (id === unreadable ? { ok: false, failure: { kind: 'unknown', detail: 'HTTP 500' } } : inner.sandbox(id)),
    };
  });
  unreadable = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  const reconciled = await reconcile();
  assert.deepEqual([reconciled.status, 'unknown' in reconciled && reconciled.unknown], ['reconciled', [`lizard/sandbox/${unreadable}`]]);
  assert.equal(stateOf(fake, unreadable), 'running');

  fake.account.reachable = false;
  assert.deepEqual(await reconcile(), {
    status: 'unavailable',
    code: 'SANDBOX_INVENTORY_UNAVAILABLE',
    detail: 'unreachable connect ECONNREFUSED',
  });
});

test('a start whose answer never came leaves its Sandbox running with nobody: the reconciliation kills it and closes the start only when nothing was left unverifiable', async t => {
  let lose = false;
  let unreadable = '';
  const { fake, sandbox, environment, reconcile, plant, records, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => {
        const created = await inner.createSandbox(request);
        return lose ? { ok: false, failure: { kind: 'unreachable', detail: 'socket hang up' } } : created;
      },
      sandbox: async id => (id === unreadable ? { ok: false, failure: { kind: 'unknown', detail: 'HTTP 500' } } : inner.sandbox(id)),
    };
  });
  lose = true;
  const started = await start();
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  const boot = (started as { boot: BootRef }).boot;
  const survivor = sandboxOf(fake, boot).id;
  // A Sandbox the read cannot reach could be the one that start left: while it is unknown the start stays open.
  unreadable = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  const first = await reconcile();
  assert.deepEqual([first.status, 'unknown' in first && first.unknown], ['reconciled', [`lizard/sandbox/${unreadable}`]]);
  assert.equal(stateOf(fake, survivor), 'deleted');
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');

  // Nothing is left unverifiable: the survivor is gone and the start that never recorded an id is closed.
  fake.deleteFromOutside(unreadable);
  const second = await reconcile();
  assert.deepEqual([second.status, 'unknown' in second && second.unknown], ['reconciled', []]);
  const record = await sandbox.bootRecord({ environment, boot });
  assert.deepEqual([record?.phase, record?.end?.code], ['ended', 'SANDBOX_START_UNCONFIRMED']);
  // The round of each reconciliation stays recorded.
  assert.equal((await records()).length, 2);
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
  const survivor = sandboxOf(fake, boot).id;
  // A Sandbox of the installation is still running with no record holding it: the probe leaves the start open and deletes nothing.
  const running = await probe();
  assert.deepEqual(running, { status: 'probed', at: new Date(fake.account.clock.now).toISOString(), proven: false, closed: [] });
  assert.equal(stateOf(fake, survivor), 'running');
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

test('a probe that cannot verify an installation Sandbox, or cannot list the project, never closes the start', async t => {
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
  fake.advance(10);
  assert.deepEqual([started.status, (started as { code: string }).code], ['indeterminate', 'SANDBOX_START_UNCONFIRMED']);
  const boot = (started as { boot: BootRef }).boot;
  unreadable = await plant({ [installationTagKey]: 'acme' });
  fake.advance(10);
  const unverified = await probe();
  assert.deepEqual(unverified, { status: 'probed', at: new Date(fake.account.clock.now).toISOString(), proven: false, closed: [] });
  assert.equal(stateOf(fake, unreadable), 'running');
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');

  // The project cannot be listed: unknown inventory, the start stays open.
  fake.account.reachable = false;
  const unavailable = await probe();
  assert.deepEqual(unavailable, { status: 'unavailable', code: 'SANDBOX_INVENTORY_UNAVAILABLE', detail: 'unreachable connect ECONNREFUSED' });
  assert.equal((await sandbox.bootRecord({ environment, boot }))?.phase, 'requested');
});

test('a probe leaves a Sandbox of another installation and another use untouched while proving and closing the unknown start', async t => {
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
    ['running', 'running'],
  );
  assert.equal(
    fake.calls.some(call => call.operation === 'deleteSandbox'),
    false,
  );
});

test('snapshot cleanup keeps what a Work records, a boot runs from or is being taken, deletes the unused ones of the installation once confirmed, and ignores other installations', async t => {
  const { fake, sandbox, environment, cleanup, start } = await installation(t);
  const workSnapshot = fake.account.snapshots[0]!;
  const theirs = {
    id: 'snap_theirs',
    name: `factory-acme-2-${'c'.repeat(32)}`,
    status: 'ready',
    region: 'us-east-1',
    projectId: 'proj_acme',
    sandboxId: 'sbx_build',
    readyAt: 0,
  };
  const untaken = {
    id: 'snap_taken',
    name: `factory-acme-${'d'.repeat(32)}`,
    status: 'building',
    region: 'us-east-1',
    projectId: 'proj_acme',
    sandboxId: 'sbx_build',
    readyAt: Number.MAX_SAFE_INTEGER,
  };
  const unused = {
    id: 'snap_unused',
    name: `factory-acme-${'e'.repeat(32)}`,
    status: 'ready',
    region: 'us-east-1',
    projectId: 'proj_acme',
    sandboxId: 'sbx_build',
    readyAt: 0,
  };
  fake.account.snapshots.push(theirs, untaken, unused);
  const started = await start();
  assert.equal(started.status, 'success', JSON.stringify(started));

  const plan = await cleanup({ confirm: false });
  assert.equal(plan?.status, 'planned');
  assert.deepEqual(Object.fromEntries(plan!.images.map(image => [image.imageName, [image.decision, image.works, image.running]])), {
    [workSnapshot.name]: ['in-use', [workId], 1],
    [untaken.name]: ['in-use', [], 0],
    [unused.name]: ['removable', [], 0],
  });
  assert.deepEqual(
    fake.account.snapshots.map(snapshot => snapshot.id),
    [workSnapshot.id, theirs.id, untaken.id, unused.id],
  );
  assert.deepEqual([(await cleanup({ image: workSnapshot.name, confirm: true }))?.code, fake.account.snapshots.length], ['IMAGE_IN_USE', 4]);
  assert.equal((await cleanup({ image: theirs.name, confirm: true }))?.code, 'IMAGE_NOT_FOUND');

  const boot = (started as { boot: BootRef }).boot;
  assert.equal((await sandbox.stop({ environment, boot, reason: 'end' })).status, 'success');
  const cleanupInput = { workId, workDisposition: 'delivered' as const, confirmed: true as const, evidencePreserved: true as const };
  assert.equal((await sandbox.remove({ environment, cleanup: cleanupInput })).status, 'success');
  const cleaned = await cleanup({ confirm: true });
  assert.deepEqual(
    [cleaned?.status, Object.fromEntries(cleaned!.images.map(image => [image.imageName, image.outcome]))],
    [
      'cleaned',
      {
        [workSnapshot.name]: 'removed',
        [untaken.name]: 'kept',
        [unused.name]: 'removed',
      },
    ],
  );
  assert.deepEqual(
    fake.account.snapshots.map(snapshot => snapshot.id),
    [theirs.id, untaken.id],
  );
});

test("usage reports each boot in Sandbox-seconds from Lizard's own instant to the confirmed end, unknown without it, never zero, and the builds per key", async t => {
  let refused = false;
  let hideStartedAt = false;
  const { fake, sandbox, environment, start } = await installation(t, service => input => {
    const inner = service(input);
    return {
      ...inner,
      createSandbox: async request => (refused ? { ok: false, failure: { kind: 'limit', code: 'SANDBOX_LIMIT_REACHED' } } : inner.createSandbox(request)),
      sandbox: async id => {
        const read = await inner.sandbox(id);
        if (!hideStartedAt || !read.ok) return read;
        // A Sandbox whose start instant never reached the host: the boot knows no beginning, so its seconds are unknown, never zero.
        const { startedAt, ...rest } = read.value;
        return { ok: true, value: rest };
      },
    };
  });
  const first = await start();
  assert.equal(first.status, 'success', JSON.stringify(first));
  const measured = (first as { boot: BootRef }).boot;
  fake.advance(600);
  assert.equal((await sandbox.stop({ environment, boot: measured, reason: 'end' })).status, 'success');

  hideStartedAt = true;
  const second = await start();
  assert.equal(second.status, 'success', JSON.stringify(second));
  const unknown = (second as { boot: BootRef }).boot;
  fake.advance(60);
  assert.equal((await sandbox.stop({ environment, boot: unknown, reason: 'end' })).status, 'success');

  refused = true;
  const third = await start();
  assert.deepEqual([third.status, (third as { code: string }).code], ['failure', 'SANDBOX_START_REFUSED']);

  const usage = await sandbox.usage({ environment });
  assert.ok(usage.status === 'reported');
  assert.deepEqual([usage.name, usage.unit], ['Lizard Sandboxes', 'sandbox-seconds']);
  const endedAt = (await sandbox.bootRecord({ environment, boot: measured }))!.end!.at!;
  assert.deepEqual(
    usage.boots.map(item => [item.boot === measured, item.state, item.startedAt, item.endedAt, item.seconds, item.size]),
    [
      [
        true,
        'measured',
        sandboxOf(fake, measured).startedAt,
        endedAt,
        (Date.parse(endedAt) - Date.parse(sandboxOf(fake, measured).startedAt!)) / 1000,
        'small',
      ],
      [false, 'unknown', null, (await sandbox.bootRecord({ environment, boot: unknown }))!.end!.at, null, 'small'],
      [false, 'not-run', null, null, 0, 'small'],
    ],
  );
  const builds = await sandbox.environmentBuilds();
  assert.ok(builds.status === 'reported');
  assert.deepEqual(
    builds.keys.map(item => [item.name, item.builds, item.works, item.last.outcome]),
    [[fake.account.snapshots[0]!.name, 1, 1, 'created']],
  );
  assert.doesNotMatch(JSON.stringify([usage, builds]), /usd|dollar|price|cost/i);
});

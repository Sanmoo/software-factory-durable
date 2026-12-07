import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, installationTagKey, workTagKey, type BootRef, type DaytonaSandboxRequest, type EnvironmentRef } from '../../src/sandbox/index.js';
import { daytonaAccountFake } from './daytona-service-fake.js';
import { daytonaGuestFake } from './daytona-guest-fake.js';
import { pinnedFactoryDirectory, testGuestAgentSource } from './lambda-guest-fake.js';

// A whole boot under the Daytona adapter, without an agent, over the in-memory Daytona organization and the in-process guest reached by the
// preview URL of the bridge port. No Daytona call, no ssh, no socket; time is the organization's fake clock.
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
const startingCommit = '1'.repeat(40);
const builderToken = 'ghs_' + 'builderTokenOfThisExecution';
const checkout = { repository: 'acme/shop', commit: startingCommit, branch: 'factory/work-1', credential: { token: builderToken } };
const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };

async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-daytona-boot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  const fake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } });
  const guest = daytonaGuestFake(fake);
  guest.world.origins[remote] = { commits: [startingCommit], token: builderToken };
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  const sandbox = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: fake.service,
    daytonaAgent: testGuestAgentSource,
    daytonaTransport: guest.transport,
    daytonaBootClock: clock,
    daytonaImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...clock },
  });
  const prepared = await sandbox.prepare({ workId, configuration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  fake.calls.length = 0;
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const start = () => sandbox.start({ environment, configuration, checkout });
  /** The Sandboxes Start created (the verification Sandbox of Prepare is not one). */
  const created = () => fake.calls.filter(call => call.operation === 'createSandbox').map(call => call.input as DaytonaSandboxRequest);
  const sandboxOf = (boot: BootRef) => fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!;
  return { root, fake, guest, clock, sandbox, environment, start, created, sandboxOf };
}

test('Start creates a Sandbox of the image in its region, with the profile size, the labels and a total limit, and nothing secret; it is active once cloned', async t => {
  const { root, fake, guest, sandbox, environment, start, created, sandboxOf } = await installation(t);
  const result = await start();
  assert.equal(result.status, 'success', JSON.stringify(result));
  const boot = (result as { boot: BootRef }).boot;
  const [request] = created();
  const image = fake.account.images[0]!;
  assert.deepEqual(
    { ...request, env: Object.keys(request!.env) },
    {
      image: image.id,
      region: image.region,
      cpu: 4,
      memoryGiB: 8,
      diskGiB: 20,
      labels: { [installationTagKey]: 'acme', [workTagKey]: workId, 'software-factory-boot': boot },
      env: ['FACTORY_BOOT_PAYLOAD'],
      deleteAfterSeconds: 28200 + 300,
    },
  );
  const payload = JSON.parse(request!.env['FACTORY_BOOT_PAYLOAD']!) as Record<string, string>;
  assert.deepEqual(Object.keys(payload), ['builder', 'boot']);
  assert.equal(payload.boot, boot);
  assert.match(payload.builder!, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
  // The clone ran IN the guest with the credential as process environment; Daytona never saw it, nor did a host record.
  const inside = guest.guestOf(sandboxOf(boot).id)!;
  assert.deepEqual(inside.repository, { remote, commit: startingCommit, branch: 'factory/work-1' });
  assert.deepEqual(
    inside.executions.map(item => item.program),
    ['boot-ready', 'clone', 'evidence'],
  );
  assert.doesNotMatch(JSON.stringify(fake.calls), new RegExp(`${builderToken}|PRIVATE KEY`));
  for (const file of (await readdir(join(root, 'daytona'), { recursive: true })).filter(name => name.endsWith('.json')))
    assert.doesNotMatch(await readFile(join(root, 'daytona', file), 'utf8'), new RegExp(`${builderToken}|${key}`), file);
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual(
    [record.phase, record.sandboxId, record.endpoint, record.region, record.size],
    ['active', sandboxOf(boot).id, `8022-${sandboxOf(boot).id}.preview.daytona.test`, image.region, { cpu: 4, memoryGiB: 8, diskGiB: 20 }],
  );
  assert.equal((await sandbox.observe({ environment, boot })).condition, 'active');
});

test('a failed start deletes its Sandbox and confirms the end before it answers, without the credential in the cause', async t => {
  const { fake, guest, sandbox, environment, start, sandboxOf } = await installation(t);
  guest.world.origins[remote]!.token = 'another-credential';
  const result = await start();
  assert.deepEqual([result.status, 'code' in result && result.code], ['failure', 'CLONE_FAILED']);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(builderToken));
  const boot = (result as { boot: BootRef }).boot;
  assert.equal(sandboxOf(boot).state, 'destroyed');
  assert.ok(fake.calls.some(call => call.operation === 'deleteSandbox'));
  assert.deepEqual([(await sandbox.bootRecord({ environment, boot }))?.phase, (await sandbox.observe({ environment, boot })).condition], ['ended', 'stopped']);
});

test('Stop collects the evidence over the channel, deletes the Sandbox and confirms only when Daytona reports it gone', async t => {
  const { root, fake, guest, clock, sandbox, environment, start, sandboxOf } = await installation(t);
  const boot = ((await start()) as { boot: BootRef }).boot;
  // A delete Daytona accepts but never carries out: the end is not confirmed and the boot stays `ending`.
  const ignoring = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: options => ({ ...fake.service(options), deleteSandbox: async () => ({ ok: true, value: null }) }),
    daytonaTransport: guest.transport,
    daytonaBootClock: clock,
  });
  assert.deepEqual(await ignoring.stop({ environment, boot, reason: 'end' }), {
    status: 'indeterminate',
    code: 'CESSATION_NOT_CONFIRMED',
    cessationConfirmed: false,
  });
  assert.deepEqual([sandboxOf(boot).state, (await sandbox.bootRecord({ environment, boot }))?.phase], ['started', 'ending']);
  assert.deepEqual(await sandbox.stop({ environment, boot, reason: 'end' }), {
    status: 'success',
    cessationConfirmed: true,
    termination: 'unconfirmed',
    guestFinalization: 'unavailable',
  });
  assert.equal(sandboxOf(boot).state, 'destroyed');
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual([record.phase, record.end?.reason, record.evidence.collected.map(item => item.label)], ['ended', 'end', ['start', 'stop']]);
  assert.ok(guest.guestOf(sandboxOf(boot).id)!.executions.some(item => item.program === 'collect-artifacts'));
});

test('a preview token Daytona refuses is renewed for the next connection; the channel uses the bridge port only', async t => {
  const { fake, sandbox, environment, start } = await installation(t);
  fake.account.previewTokenSeconds = 60;
  const boot = ((await start()) as { boot: BootRef }).boot;
  const opened = await sandbox.openChannel({ environment, boot });
  assert.equal(opened.status, 'open');
  if (opened.status !== 'open') return;
  const links = () => fake.calls.filter(call => call.operation === 'previewLink').map(call => (call.input as unknown[])[1]);
  const program = { program: 'boot-ready', script: 'cat /var/log/factory-done' };
  assert.equal((await opened.channel.exec(program)).status, 'exited');
  const before = links().length;
  // The token the channel holds has expired at Daytona long before the host would renew it on its own.
  fake.advance(120);
  const ran = await opened.channel.exec(program);
  opened.channel.close();
  assert.equal(ran.status, 'exited', JSON.stringify(ran));
  assert.equal(links().length, before + 1);
  assert.deepEqual([...new Set(links())], [8022]);
});

test('a Sandbox that stopped on its own is a loss: the observation deletes it and confirms its end before saying so', async t => {
  const { fake, sandbox, environment, start, sandboxOf } = await installation(t);
  const boot = ((await start()) as { boot: BootRef }).boot;
  sandboxOf(boot).state = 'stopped';
  const observed = await sandbox.observe({ environment, boot });
  assert.deepEqual([observed.condition, observed.cessationConfirmed], ['stopped', true]);
  assert.equal(sandboxOf(boot).state, 'destroyed');
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual([record.phase, record.stop?.reason, record.end?.reason], ['ended', 'loss', 'loss']);
  assert.ok(fake.calls.some(call => call.operation === 'deleteSandbox'));
});

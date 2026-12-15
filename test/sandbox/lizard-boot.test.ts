import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createSandbox,
  installationTagKey,
  workTagKey,
  type BootRef,
  type EnvironmentRef,
  type LizardSandboxRequest,
  type LizardService,
  type ReadResult,
  type ToolCall,
  type ToolContext,
} from '../../src/sandbox/index.js';
import { createRecords } from '../../src/records/index.js';
import { lizardAccountFake, lizardPlan, settleLizardBuild } from './lizard-service-fake.js';
import { lizardGuestFake } from './lizard-guest-fake.js';
import { pinnedFactoryDirectory, testGuestAgentSource } from './lambda-guest-fake.js';
import { rootfsPreparation } from '../../src/sandbox/lizard/chroot.js';

// A whole boot under the Lizard adapter, over the in-memory Lizard account and the in-process guest reached by the hostname of the
// published bridge port: the Sandbox restored from the snapshot, the rootfs prepared over the native exec, the agent started in the chroot,
// the clone over the channel, the reviewer's tools and the end of the boot. No Lizard call, no ssh, no socket; time is the account's clock.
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
const builderToken = 'ghs_' + 'builderTokenOfThisExecution';
const checkout = { repository: 'acme/shop', commit: startingCommit, branch: 'factory/work-1', credential: { token: builderToken } };
const met = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
const imageId = `sha256:${'a'.repeat(64)}`;
const builtLog = ['#5 [2/3] RUN apt-get install -y git', '#5 exporting layers', `#5 writing image ${imageId}`].join('\n');
const rootfs = '/img/rootfs';
const agent = '/opt/factory/factory-agent';

/** The seven steps the native exec sends before the agent, in order, and the detached agent boot after them. */
const prepared = [
  ['mount', '--bind', rootfs, rootfs],
  ['mount', '-t', 'proc', 'proc', `${rootfs}/proc`],
  ['mount', '--rbind', '/sys', `${rootfs}/sys`],
  ['mount', '--rbind', '/dev', `${rootfs}/dev`],
  ['mount', '-t', 'cgroup2', 'cgroup2', `${rootfs}/sys/fs/cgroup`],
  ['cp', '/etc/resolv.conf', `${rootfs}/etc/resolv.conf`],
  rootfsPreparation(rootfs).find(step => step.name === 'stop-vm-daemons')!.argv,
];

/** What the account does AFTER Prepare: the native exec of the Work's own boot, never the verification boot of the snapshot. */
type Installation = { afterPrepare?: { commands?: Record<string, { exitCode: number; stdout?: string; stderr?: string }> } };

async function installation(t: TestContext, options: Installation = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-boot-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  // The Pro plan: the build, verification and boot Sandboxes are alive at the same time here, which the trial refuses.
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met } });
  const guests = lizardGuestFake(fake);
  guests.world.origins[remote] = { commits: [startingCommit], token: builderToken };
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      settleLizardBuild(fake, imageId, builtLog);
      // The account's clock is injected, so a wait also yields to the event loop.
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  /** How many deletes of a Sandbox Lizard answers next with a failure (deleting nothing). */
  let failedDeletes = 0;
  const service: typeof fake.service = input => {
    const lizard = fake.service(input);
    return {
      ...lizard,
      deleteSandbox: id =>
        failedDeletes-- > 0 ? Promise.resolve({ ok: false, failure: { kind: 'unreachable', detail: 'connect ECONNRESET' } }) : lizard.deleteSandbox(id),
    };
  };
  const sandbox = createSandbox({
    root,
    adapter: 'lizard',
    lizardService: service,
    lizardAgent: testGuestAgentSource,
    lizardTransport: guests.transport,
    lizardBootClock: clock,
    lizardImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...clock },
  });
  const preparedImage = await sandbox.prepare({
    workId,
    configuration,
    environment: pinnedFactoryDirectory({ Dockerfile: 'FROM docker.io/library/debian:trixie-slim\n' }),
  });
  assert.equal(preparedImage.status, 'success', JSON.stringify(preparedImage));
  fake.calls.length = 0;
  Object.assign(fake.account.commands, options.afterPrepare?.commands ?? {});
  const environment = (preparedImage as { environment: EnvironmentRef }).environment;
  const start = () => sandbox.start({ environment, configuration, checkout });
  /** The Sandboxes Start created (the build and verification Sandboxes of Prepare are not ones). */
  const created = () => fake.calls.filter(call => call.operation === 'createSandbox').map(call => call.input as LizardSandboxRequest);
  const calls = (operation: keyof LizardService) => fake.calls.filter(call => call.operation === operation).map(call => call.input);
  const argvOf = (sandboxId: string) =>
    fake.calls
      .filter(call => call.operation === 'run' && (call.input as { sandboxId: string }).sandboxId === sandboxId)
      .map(call => (call.input as { argv: string[] }).argv);
  const sandboxOf = (boot: BootRef) => fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  const failDeletes = (count: number) => {
    failedDeletes = count;
  };
  return { root, fake, guests, clock, sandbox, environment, start, created, calls, argvOf, sandboxOf, failDeletes };
}

const bootOf = (result: { boot?: BootRef }) => result.boot!;

test('Start restores a Sandbox of the snapshot, prepares its rootfs in order and starts the agent with public material only; it is active once cloned', async t => {
  const { root, fake, guests, sandbox, environment, start, created, calls, argvOf, sandboxOf } = await installation(t);
  const result = await start();
  assert.equal(result.status, 'success', JSON.stringify(result));
  const boot = bootOf(result as { boot: BootRef });
  const image = fake.account.snapshots[0]!;
  const [request] = created();
  assert.deepEqual(request, {
    template: 'base',
    snapshotId: image.id,
    size: 'small',
    region: image.region,
    metadata: { [installationTagKey]: 'acme', [workTagKey]: workId, 'software-factory-boot': boot },
    deleteAfterSeconds: 28200 + 300,
  });
  const sandboxId = sandboxOf(boot).id;
  // The native exec prepared the rootfs in order and detached the agent in the chroot, with the session PUBLIC key and the boot only.
  const argv = argvOf(sandboxId);
  assert.deepEqual(argv.slice(0, prepared.length), prepared);
  const agentBoot = argv[prepared.length]!.join(' ');
  const payload = JSON.parse(/FACTORY_BOOT_PAYLOAD='([^']*)'/.exec(agentBoot)![1]!) as Record<string, string>;
  assert.deepEqual(Object.keys(payload), ['builder', 'boot']);
  assert.equal(payload['boot'], boot);
  assert.match(payload['builder']!, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
  assert.ok(agentBoot.includes(`setsid chroot ${rootfs} ${agent} boot`), agentBoot);
  assert.equal(argv.length, prepared.length + 1);
  // Only the bridge port is published, and the boot's endpoint is its hostname.
  assert.deepEqual([...new Set(calls('exposePort').map(input => (input as { port: number }).port))], [8022]);
  assert.ok(calls('exposePort').length >= 1);
  // The clone ran IN the guest with the credential as process environment; Lizard never saw it, nor did a host record.
  const inside = guests.guestOf(sandboxId)!;
  assert.deepEqual(inside.repository, { remote, commit: startingCommit, branch: 'factory/work-1' });
  assert.deepEqual(
    inside.executions.map(item => item.program),
    ['boot-ready', 'clone', 'evidence'],
  );
  assert.doesNotMatch(JSON.stringify(fake.calls), new RegExp(`${builderToken}|PRIVATE KEY`));
  for (const file of (await readdir(join(root, 'lizard'), { recursive: true })).filter(name => name.endsWith('.json')))
    assert.doesNotMatch(await readFile(join(root, 'lizard', file), 'utf8'), new RegExp(`${builderToken}|${key}`), file);
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual([record.phase, 'sandboxId' in record ? record.sandboxId : null, record.region, record.size], ['active', sandboxId, image.region, 'small']);
  assert.deepEqual(['snapshotId' in record ? record.snapshotId : null, record.endpoint], [image.id, fake.account.exposedPorts[0]!.hostname]);
  assert.equal((await sandbox.observe({ environment, boot })).condition, 'active');
});

test('a chroot step the Sandbox refuses ends the boot with its cause and kills the Sandbox', async t => {
  const { fake, sandbox, environment, start, calls } = await installation(t, {
    afterPrepare: { commands: { mount: { exitCode: 32, stderr: 'mount: /img/rootfs: permission denied\n' } } },
  });
  const result = await start();
  assert.deepEqual([result.status, 'code' in result && result.code], ['failure', 'SANDBOX_ROOTFS_PREPARATION_FAILED']);
  assert.match((result as { detail: string }).detail, /^bind-rootfs: exit 32 mount: \/img\/rootfs: permission denied/);
  const boot = bootOf(result as { boot: BootRef });
  // Nothing of it serves: no port was published, the agent never started and Lizard no longer has the Sandbox.
  assert.deepEqual(calls('exposePort'), []);
  const live = fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  assert.equal(live.state, 'deleted');
  assert.deepEqual(
    calls('run').map(input => (input as { argv: string[] }).argv[0]),
    ['mount'],
  );
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual([record.phase, record.end?.reason, record.end?.code], ['ended', 'end', 'SANDBOX_ROOTFS_PREPARATION_FAILED']);
});

test('a boot whose channel never opens records the ingress answer and the agent boot log, read before the Sandbox is deleted', async t => {
  const { fake, guests, sandbox, environment, start } = await installation(t, {
    afterPrepare: { commands: { head: { exitCode: 0, stdout: '{"boot":"refused","reason":"FACTORY_BOOT_PAYLOAD is absent or invalid"}\n' } } },
  });
  // The bridge never answers on the published port: every contact ends at the ingress, before the guest's banner.
  guests.world.sshReadySeconds = 100_000;
  const result = await start();
  assert.deepEqual([result.status, 'code' in result && result.code], ['failure', 'CHANNEL_UNREACHABLE']);
  const record = (await sandbox.bootRecord({ environment, boot: bootOf(result as { boot: BootRef }) }))!;
  assert.deepEqual(record.diagnosis?.ingress, { status: 502, detail: 'Connection closed by UNKNOWN port 65535' });
  assert.match(record.diagnosis?.bootLog ?? '', /FACTORY_BOOT_PAYLOAD is absent or invalid/);
  // The log was read over the native exec while the Sandbox still existed, before the boot ended it.
  const read = fake.calls.findIndex(call => call.operation === 'run' && (call.input as { argv: string[] }).argv[0] === 'head');
  const killed = fake.calls.findIndex(call => call.operation === 'deleteSandbox');
  assert.ok(read >= 0 && killed > read, `the log read at ${read}, the delete at ${killed}`);
  // Nothing of the diagnosis carries the token of the port or a private key.
  const tokens = fake.account.exposedPorts.map(port => port.token);
  assert.ok(tokens.length > 0);
  assert.doesNotMatch(JSON.stringify(record), new RegExp(tokens.join('|')));
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE KEY|BEGIN OPENSSH/);
});

test('Stop collects the evidence over the channel, kills the Sandbox and confirms only when a direct read says it is gone', async t => {
  const { guests, fake, sandbox, environment, start, sandboxOf } = await installation(t);
  const boot = bootOf((await start()) as { boot: BootRef });
  assert.deepEqual(await sandbox.stop({ environment, boot, reason: 'end' }), {
    status: 'success',
    cessationConfirmed: true,
    termination: 'unconfirmed',
    guestFinalization: 'unavailable',
  });
  assert.equal(sandboxOf(boot).state, 'deleted');
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual([record.phase, record.end?.reason, record.evidence.collected.map(item => item.label)], ['ended', 'end', ['start', 'stop']]);
  assert.ok(guests.guestOf(sandboxOf(boot).id)!.executions.some(item => item.program === 'collect-artifacts'));
  assert.equal((await sandbox.observe({ environment, boot })).condition, 'stopped');
  // A boot without a boot owner here answers the channel reports the way every adapter's does.
  assert.deepEqual(await sandbox.interruptCalls({ environment, boot, invocationId: 'invocation-1' }), {
    status: 'unavailable',
    code: 'BOOT_OWNER_NOT_HERE',
  });
  assert.deepEqual(await sandbox.channelReport({ environment, boot }), { indeterminateEffects: [], unrecoverable: null });
  assert.ok(fake.calls.some(call => call.operation === 'deleteSandbox'));
});

test('a delete Lizard answers with a failure is asked again within the wait of the cessation, which only a read of the Sandbox gone confirms', async t => {
  const { fake, sandbox, environment, start, sandboxOf, failDeletes } = await installation(t);
  const boot = bootOf((await start()) as { boot: BootRef });
  fake.calls.length = 0;
  failDeletes(2);
  assert.deepEqual(await sandbox.stop({ environment, boot, reason: 'planned-swap' }), {
    status: 'success',
    cessationConfirmed: true,
    termination: 'unconfirmed',
    guestFinalization: 'unavailable',
  });
  assert.equal(sandboxOf(boot).state, 'deleted');
  // The two failed deletes never reached the account; the third one deleted it, and a read said it is gone.
  assert.equal(fake.calls.filter(call => call.operation === 'deleteSandbox').length, 1);
  assert.equal(fake.calls.at(-1)?.operation, 'sandbox');
});

test('a delete that keeps failing never confirms the cessation: the Sandbox still runs, the stop says so, and a stop asked again keeps the evidence', async t => {
  const { sandbox, environment, start, sandboxOf, failDeletes } = await installation(t);
  const boot = bootOf((await start()) as { boot: BootRef });
  failDeletes(Number.POSITIVE_INFINITY);
  assert.deepEqual(await sandbox.stop({ environment, boot, reason: 'planned-swap' }), {
    status: 'indeterminate',
    code: 'CESSATION_NOT_CONFIRMED',
    cessationConfirmed: false,
  });
  assert.equal(sandboxOf(boot).state, 'running');
  // The stop asked again once Lizard deletes: confirmed, and the evidence the first stop collected stays as it left it.
  failDeletes(0);
  assert.equal((await sandbox.stop({ environment, boot, reason: 'planned-swap' })).cessationConfirmed, true);
  const record = (await sandbox.bootRecord({ environment, boot }))!;
  assert.deepEqual(
    [record.phase, record.end?.reason, record.evidence.collected.map(item => item.label), record.evidence.lost],
    ['ended', 'planned-swap', ['start', 'stop'], null],
  );
});

test('the access token is read from Lizard for every connection and no host record keeps it', async t => {
  const { root, fake, guests, sandbox, environment, start } = await installation(t);
  const boot = bootOf((await start()) as { boot: BootRef });
  const opened = await sandbox.openChannel({ environment, boot });
  assert.equal(opened.status, 'open');
  if (opened.status !== 'open') return;
  const issued = () => fake.calls.filter(call => call.operation === 'exposePort').length;
  const first = await opened.channel.exec({ program: 'boot-ready', script: 'cat /var/log/factory-done' });
  const before = issued();
  const second = await opened.channel.exec({ program: 'boot-ready', script: 'cat /var/log/factory-done' });
  opened.channel.close();
  assert.deepEqual([first.status, second.status], ['exited', 'exited']);
  assert.equal(issued(), before + 1);
  // Every connection carried the token Lizard issued for it, and no two connections carried the same one.
  const tokens = guests.connections.map(connection => connection.token);
  assert.ok(tokens.length >= 4, String(tokens.length));
  assert.deepEqual([...new Set(tokens)].length, tokens.length);
  for (const token of tokens) assert.doesNotMatch(JSON.stringify(fake.calls.filter(call => call.operation !== 'exposePort')), new RegExp(token));
  const files = await readdir(root, { recursive: true });
  for (const file of files.filter(name => name.endsWith('.json')))
    assert.doesNotMatch(await readFile(join(root, file), 'utf8'), new RegExp(tokens.join('|')), file);
});

test('a reviewer reads a file of the checkout cloned in the Lizard guest, as the read-only guest user', async t => {
  const { root, guests, sandbox, environment, start, sandboxOf } = await installation(t);
  const boot = bootOf((await start()) as { boot: BootRef });
  const guest = guests.guestOf(sandboxOf(boot).id)!;
  guest.files.set('/workspace/checkout/README.md', '# Shop\nA file of the starting commit.\n');
  await mkdir(join(root, 'records'), { mode: 0o700 });
  const records = await createRecords({ root: join(root, 'records') });
  const served = await sandbox.serveTools({ environment, boot });
  assert.equal(served.status, 'serving', JSON.stringify(served));
  if (served.status !== 'serving') return;
  t.after(() => served.tools.close());
  const context: ToolContext = {
    workId,
    executionId: 'execution-1',
    invocationId: 'standards-1',
    role: 'standards',
    environmentRef: environment,
    bootRef: boot,
    phaseId: 'review-1',
  };
  const authority = new AbortController();
  t.after(() => authority.abort());
  const bound = await served.tools.bind({ endpoint: join(root, 'tools'), context, signal: authority.signal, records });
  assert.equal(bound.status, 'bound', JSON.stringify(bound));
  if (bound.status !== 'bound') return;
  const client = createSandbox({ adapter: 'lizard', root, toolEndpoint: bound.endpoint });
  let calls = 0;
  const call = (input: Record<string, unknown>): Promise<ReadResult> => client.executeTool(context, { callId: `call-${(calls += 1)}`, ...input } as ToolCall);
  const capture = await call({ name: 'read', operation: 'capture', path: '/workspace/checkout/README.md' });
  assert.equal(capture.status, 'success', JSON.stringify(capture));
  if (capture.status !== 'success') return;
  const page = await call({ name: 'read', operation: 'page', reference: capture.reference, offset: 0 });
  assert.equal(page.status, 'success', JSON.stringify(page));
  if (page.status !== 'success') return;
  assert.equal(Buffer.from(page.data, 'base64').toString('utf8'), '# Shop\nA file of the starting commit.\n');
  // The reviewer ran in the guest as the read-only user, never as the Builder.
  assert.equal(guest.executions.at(-1)!.user, 'reviewer');
});

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createSandbox, installationTagKey, workTagKey, type LizardSandboxRequest, type LizardService } from '../../src/sandbox/index.js';
import { lizardAccountFake, lizardPlan, type FakeLizardAccount } from './lizard-service-fake.js';
import { pinnedFactoryDirectory, testGuestAgent, testGuestAgentSource } from './lambda-guest-fake.js';
import { rootfsPreparation } from '../../src/sandbox/lizard/chroot.js';

// Prepare under the Lizard adapter, over the in-memory Lizard account: the snapshot of `.factory/` built once per key and verified by the
// Environment contract in a Sandbox restored from it, its reuse, the wait for one being taken, its refusals and the Operator retry.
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
const dockerfile = 'FROM docker.io/library/debian:trixie-slim\nUSER nobody\n';
const pinned = () => pinnedFactoryDirectory({ Dockerfile: dockerfile, 'files/hello.txt': 'hello\n' });
const works = {
  first: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01',
  second: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a02',
  third: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a03',
};
const agent = '/opt/factory/factory-agent';
const rootfs = '/img/rootfs';
const imageId = `sha256:${'a'.repeat(64)}`;
const succeededBuild = [
  '#5 [2/3] RUN apt-get install -y git',
  '#5 exporting layers',
  `#5 writing image sha256:${'b'.repeat(64)}`,
  '#5 naming to docker.io/library/factory-environment',
].join('\n');
const failedBuild = [
  '#7 [2/3] RUN apt-get install -y nonexistent-package',
  '#7 0.512 E: Unable to locate package nonexistent-package',
  '------',
  ' > [2/3] RUN apt-get install -y nonexistent-package:',
  '0.512 E: Unable to locate package nonexistent-package',
  '------',
  'error: failed to solve: process "/bin/sh -c apt-get install -y nonexistent-package" did not complete successfully: exit code: 100',
].join('\n');
const report = (contract: 'met' | 'unmet', items: object[]) => ({
  exitCode: contract === 'met' ? 0 : 1,
  stdout: JSON.stringify({ contract, root: '/', items }),
});
const met = report('met', [
  { id: 'git', status: 'ok', found: '2.47.2' },
  { id: 'dockerd-starts', status: 'ok' },
]);

type Installation = {
  build?: 'failed';
  buildTimeoutSeconds?: number;
  snapshotTimeoutSeconds?: number;
  account?: Partial<FakeLizardAccount>;
  /** Runs once per wait of a Prepare, after the account's clock moved: what the world does while a Prepare waits. */
  onSleep?: () => void;
};
async function installation(t: TestContext, options: Installation = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lizard-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  // The Pro plan: one Small at a time would refuse the verification Sandbox a trial account allows after the build one is gone, and a plan
  // refusal has its own test.
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met }, ...options.account });
  const sandbox = createSandbox({
    root,
    adapter: 'lizard',
    lizardService: fake.service,
    lizardAgent: testGuestAgentSource,
    // Waiting only moves the account's time (never a real sleep); the build Sandbox's own docker is what finishes a build meanwhile.
    lizardImageWait: {
      intervalSeconds: 10,
      buildTimeoutSeconds: options.buildTimeoutSeconds ?? 1800,
      snapshotTimeoutSeconds: options.snapshotTimeoutSeconds ?? 1800,
      now: () => fake.account.clock.now,
      sleep: async milliseconds => {
        fake.advance(milliseconds / 1000);
        finishedBuild(fake, options);
        options.onSleep?.();
        // The account's clock is injected, so a wait also yields to the event loop: the files a Prepare of the same key writes land.
        await new Promise(resolve => setImmediate(resolve));
      },
    },
  });
  const prepare = (workId: string, environment: ReturnType<typeof pinned> | null = pinned(), extra: { retryEnvironmentBase?: boolean } = {}) =>
    sandbox.prepare({ workId, configuration, ...(environment ? { environment } : {}), ...extra });
  const calls = (operation: keyof LizardService) => fake.calls.filter(call => call.operation === operation).map(call => call.input);
  const sandboxes = () => calls('createSandbox') as LizardSandboxRequest[];
  const runs = (sandboxId: string) => fake.calls.filter(call => call.operation === 'run' && (call.input as { sandboxId: string }).sandboxId === sandboxId);
  const argvOf = (sandboxId: string) => runs(sandboxId).map(call => (call.input as { argv: string[] }).argv);
  return { root, fake, prepare, calls, sandboxes, argvOf };
}

/** The build Sandbox's own docker finishes the build it was given, once, leaving what the Prepare polls. */
function finishedBuild(fake: ReturnType<typeof lizardAccountFake>, options: Installation) {
  const id = fake.account.sandboxes.find(
    sandbox => sandbox.state === 'running' && fake.fileOf(sandbox.id, '/build/build.sh') !== null && fake.fileOf(sandbox.id, '/build/state') === null,
  )?.id;
  if (!id) return;
  if (options.build === 'failed') {
    fake.write(id, '/build/log', failedBuild);
    fake.write(id, '/build/state', 'failed');
    return;
  }
  fake.write(id, '/build/image-id', `${imageId}\n`);
  fake.write(id, '/build/log', succeededBuild);
  fake.write(id, '/build/state', 'rootfs');
}

const codeOf = (result: { status: string; code?: string }) => [result.status, 'code' in result ? result.code : null];

/** A file of the build context as the Sandbox received it, unpacked by the system tar. */
async function unpacked(t: TestContext, context: Uint8Array) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-lizard-context-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'context.tar'), context);
  await mkdir(join(directory, 'out'));
  await promisify(execFile)('tar', ['-xf', join(directory, 'context.tar'), '-C', join(directory, 'out')]);
  return (path: string) => join(directory, 'out', path);
}

test('Prepare builds the snapshot of the environment key once; another Work with the same key reuses it without a build', async t => {
  const { fake, prepare, calls, sandboxes } = await installation(t);
  const first = await prepare(works.first);
  assert.ok(first.status === 'success' && first.base, JSON.stringify(first));
  assert.equal(first.base.reused, false);
  assert.equal(first.base.declarationSha256, pinned().sha256);
  assert.deepEqual(first.base.packages, { git: '2.47.2' });
  assert.equal(first.base.imageDigest, imageId, 'the identity records the id of the image the docker build produced');
  assert.match(first.base.manifestSha256, /^[a-f0-9]{64}$/);
  assert.equal(fake.account.snapshots.length, 1);
  assert.equal(fake.account.snapshots[0]!.name, `factory-acme-${first.base.base.slice(0, 32)}`);
  assert.equal(fake.account.snapshots[0]!.region, 'us-east-1');
  assert.equal(calls('takeSnapshot').length, 1);
  // One build Sandbox and one verification Sandbox, both killed; nothing else is left running.
  assert.equal(sandboxes().length, 2);
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['deleted', 'deleted'],
  );

  const second = await prepare(works.second);
  assert.ok(second.status === 'success' && second.base, JSON.stringify(second));
  assert.equal(second.base.reused, true);
  assert.equal(second.base.base, first.base.base);
  assert.equal(calls('takeSnapshot').length, 1, 'no second build');
  assert.equal(sandboxes().length, 2, 'no second build Sandbox');

  const again = await prepare(works.first);
  assert.ok(again.status === 'success' && again.base?.reused);
  assert.equal(again.environment, first.environment);
  assert.ok(fake.calls.every(call => call.apiKey === key));
});

test('the build Sandbox is a `base` of a size of its own, with the Installation metadata and a deadline, and receives the pinned .factory/ directory', async t => {
  const { fake, prepare, sandboxes, argvOf } = await installation(t);
  await prepare(works.first);
  const [build] = sandboxes();
  assert.equal(build!.template, 'base');
  assert.equal(build!.size, 'small', 'a size of its own, whatever the profile says a boot uses');
  assert.equal(build!.region, 'us-east-1');
  assert.equal(build!.snapshotId, undefined, 'a build Sandbox boots from the template, not from a snapshot');
  assert.deepEqual(build!.metadata, { [installationTagKey]: 'acme', [workTagKey]: works.first });
  assert.ok(build!.deleteAfterSeconds > 0, 'a deadline Lizard deletes it at');
  const buildId = fake.account.sandboxes[0]!.id;
  const context = fake.account.files.find(file => file.sandboxId === buildId && file.path === '/build/context.tar')!.content;
  const path = await unpacked(t, context);
  const built = await readFile(path('Dockerfile'), 'utf8');
  assert.ok(built.startsWith(dockerfile), "the repository's Dockerfile comes first, byte for byte");
  assert.match(built, /USER root\nENTRYPOINT \[\]\nCMD \["\/opt\/factory\/factory-agent", "boot"\]\n$/);
  assert.equal(await readFile(path('files/hello.txt'), 'utf8'), 'hello\n');
  assert.deepEqual(await readFile(path('.factory-agent/factory-agent')), testGuestAgent.bytes);
  assert.equal((await stat(path('.factory-agent/factory-agent'))).mode & 0o777, 0o755);

  // The script builds the context, exports it into the rootfs a snapshot saves, deletes the image and the cache, and only then names what it left.
  const script = fake.fileOf(buildId, '/build/build.sh')!;
  assert.match(script, /docker build --tag factory-environment/);
  assert.ok(script.includes(`docker export factory-rootfs | tar -xf - -C ${rootfs}`));
  assert.match(script, /docker rmi --force factory-environment/);
  assert.match(script, /docker builder prune --all --force/);
  assert.ok(script.indexOf('docker export') < script.indexOf('docker rmi'));
  assert.ok(script.lastIndexOf('docker rmi') < script.indexOf('/build/state'));
  // The build runs detached from the native exec, which ends a command at 600 s and has no stdin.
  const commands = argvOf(buildId);
  assert.equal(commands.length, 1);
  assert.match(commands[0]!.join(' '), /^\/bin\/sh -c setsid \/bin\/sh \/build\/build\.sh > \/dev\/null 2>&1 <\/dev\/null &$/);
});

test('the Environment contract is verified once per key in a throwaway Sandbox restored from the snapshot, which boots the rootfs as a Work does and is killed', async t => {
  const { fake, prepare, sandboxes, argvOf, calls } = await installation(t);
  await prepare(works.first);
  await prepare(works.second);
  const [, verification] = sandboxes();
  assert.equal(verification!.template, 'base');
  assert.equal(verification!.snapshotId, fake.account.snapshots[0]!.id);
  assert.deepEqual(verification!.metadata, { [installationTagKey]: 'acme', [workTagKey]: works.first });
  assert.ok(verification!.deleteAfterSeconds > 0);
  assert.equal(calls('createSandbox').length, 2, 'one verification per key');
  const verificationId = fake.account.sandboxes[1]!.id;
  const commands = argvOf(verificationId);
  assert.deepEqual(commands.slice(0, 6), [
    ['mount', '--bind', rootfs, rootfs],
    ['mount', '-t', 'proc', 'proc', `${rootfs}/proc`],
    ['mount', '--rbind', '/sys', `${rootfs}/sys`],
    ['mount', '--rbind', '/dev', `${rootfs}/dev`],
    ['mount', '-t', 'cgroup2', 'cgroup2', `${rootfs}/sys/fs/cgroup`],
    ['cp', '/etc/resolv.conf', `${rootfs}/etc/resolv.conf`],
  ]);
  // The stop-vm-daemons step is the one of the adapter's preparation (`lizard-chroot.test.ts` proves what it stops and checks).
  assert.deepEqual(commands[6], rootfsPreparation(rootfs).find(step => step.name === 'stop-vm-daemons')!.argv);
  const boot = commands[7]!;
  // The value alone is quoted, so the shell reads the payload as an assignment of the agent's environment; the agent starts detached and
  // the step watches that something of it stayed up before it answers.
  assert.deepEqual(boot.slice(0, 2), ['/bin/sh', '-c']);
  assert.match(
    boot[2]!,
    /^FACTORY_BOOT_PAYLOAD='\{"builder":"ssh-ed25519 [A-Za-z0-9+/=]+","boot":"verify-[a-f0-9]{12}"\}' setsid chroot \/img\/rootfs \/opt\/factory\/factory-agent boot >\/var\/log\/factory-boot\.log 2>&1 <\/dev\/null & pid=\$!; sleep \d+; kill -0 "\$pid" 2>\/dev\/null && exit 0; .*; exit 1$/,
  );
  assert.deepEqual(commands[8], ['chroot', rootfs, agent, 'doctor']);
  assert.equal(commands.length, 9);
  // The payload is public material only, and the key of the account reaches neither the Sandbox nor a command.
  const payload = /^FACTORY_BOOT_PAYLOAD='(.*)' setsid /.exec(boot[2]!);
  assert.deepEqual(Object.keys(JSON.parse(payload![1]!)), ['builder', 'boot']);
  assert.doesNotMatch(JSON.stringify(fake.calls.map(call => call.input)), new RegExp(key));
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['deleted', 'deleted'],
  );
});

test('an environment whose agent does not start is not met: the contract verification fails on the step that starts it', async t => {
  const { fake, prepare } = await installation(t);
  // The step that starts the agent is the only `/bin/sh` line that carries the payload; there the shell is left with nothing alive, which
  // is what an agent that never comes up looks like to the native exec.
  fake.account.commands['/bin/sh'] = {
    exitCode: 1,
    line: 'FACTORY_BOOT_PAYLOAD',
    stderr: 'agent-boot: the agent did not stay up\n/bin/sh: FACTORY_BOOT_PAYLOAD=\'{"builder":"ssh-ed25519 …"}\': not found\n',
  };
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_CONTRACT_UNMET']);
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail ?? '', /^The image did not boot the Factory agent: agent-boot: exit 1 agent-boot: the agent did not stay up/);
  assert.equal(fake.account.snapshots.length, 0, 'a snapshot whose agent never starts does not serve as the environment');
});

test('an unmet contract deletes the snapshot and refuses every Work of the key with every item; only the retry builds and verifies again', async t => {
  const { fake, prepare, calls } = await installation(t);
  fake.account.commands.chroot = report('unmet', [
    { id: 'git', status: 'missing' },
    { id: 'gh', status: 'outdated', found: '1.9.0', minimum: '2.0.0' },
    { id: 'sshd', status: 'missing' },
    { id: 'dockerd-starts', status: 'failed', detail: 'dockerd exited (exit status 1):\n  no cgroup mount' },
  ]);
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_CONTRACT_UNMET']);
  assert.ok(refused.status === 'failure');
  assert.equal(
    refused.detail,
    'The image does not meet the Environment contract: missing: git, sshd; outdated: gh 1.9.0 < 2.0.0; failed: dockerd-starts. Why: dockerd-starts: dockerd exited (exit status 1): no cgroup mount',
  );
  assert.equal(fake.account.snapshots.length, 0, 'a snapshot that does not serve as the environment is deleted');
  // Every Work of the key is refused the same way, without building the key again.
  assert.deepEqual(codeOf(await prepare(works.second)), ['failure', 'ENVIRONMENT_CONTRACT_UNMET']);
  assert.equal(calls('takeSnapshot').length, 1);

  // The Operator's retry builds and verifies the key again; this time the environment serves.
  fake.account.commands.chroot = met;
  const retried = await prepare(works.second, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success' && retried.base, JSON.stringify(retried));
  assert.equal(retried.base.reused, false);
  assert.equal(calls('takeSnapshot').length, 2);
  assert.equal(fake.account.snapshots.length, 1);
});

test('a failed build refuses the Work with the cause read from the build log, and takes no snapshot', async t => {
  const { root, fake, prepare, calls } = await installation(t, { build: 'failed' });
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_BUILD_FAILED']);
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail!, /^The docker build of factory-acme-[a-f0-9]{32} failed: /);
  assert.match(refused.detail!, /\[2\/3\] RUN apt-get install -y nonexistent-package: E: Unable to locate package nonexistent-package/);
  assert.equal(calls('takeSnapshot').length, 0);
  assert.deepEqual(calls('createSandbox').length, 1);
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['deleted'],
    'the build Sandbox is killed',
  );
  // The build ledger says how the build this host asked for ended: a failed one is never left as `requested`.
  const ledger = (await readFile(join(root, 'lizard', 'image-builds.jsonl'), 'utf8'))
    .trim()
    .split('\n')
    .map(line => JSON.parse(line) as { event: string });
  assert.deepEqual(
    ledger.map(entry => entry.event),
    ['requested', 'failed'],
  );
});

test('a snapshot whose rootfs does not boot the agent is refused and deleted: it does not serve as the environment', async t => {
  const { fake, prepare } = await installation(t, { account: { commands: { mount: { exitCode: 32, stderr: 'mount: /img/rootfs: permission denied\n' } } } });
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_CONTRACT_UNMET']);
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail!, /^The image did not boot the Factory agent: bind-rootfs: exit 32 mount: \/img\/rootfs: permission denied\.$/);
  assert.equal(fake.account.snapshots.length, 0, 'the snapshot that does not boot is deleted');
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['deleted', 'deleted'],
  );
});

test('two Prepares of the same key started together build it once, and the identity keeps the id of the image that made the snapshot', async t => {
  // A wait this long is never the account's: the second Prepare must see the snapshot the first one takes, whatever the interleaving.
  const { fake, prepare, calls, sandboxes } = await installation(t, { buildTimeoutSeconds: 100_000 });
  const [first, second] = await Promise.all([prepare(works.first), prepare(works.second)]);
  const seen = JSON.stringify({ first, second, snapshots: fake.account.snapshots.map(item => [item.name, item.status]) });
  assert.ok(first.status === 'success' && first.base, seen);
  assert.ok(second.status === 'success' && second.base, seen);
  assert.equal(first.base.base, second.base.base);
  assert.equal(calls('takeSnapshot').length, 1, 'the key is built once, whatever the race of the claim');
  assert.equal(
    sandboxes().filter(request => request.snapshotId === undefined).length,
    1,
    'one build Sandbox: the Prepare that loses the claim waits for the snapshot',
  );
  // A later Work of the key reads the id of the image the build produced, whichever Prepare verified the key first.
  const later = await prepare(works.third);
  assert.ok(later.status === 'success' && later.base, JSON.stringify(later));
  assert.equal(later.base.imageDigest, imageId);
});

test('a Work whose key another Prepare on this host is building waits for that build instead of building the key again', async t => {
  let saving: string | null = null;
  const { root, fake, prepare, calls, sandboxes } = await installation(t, {
    // The other Prepare on this host saves the snapshot of the key while this Work waits for it.
    onSleep: () => {
      if (saving === null) return;
      fake.readySnapshot(fake.service({ apiKey: key, projectId: 'proj_acme' }), saving);
      saving = null;
    },
  });
  const first = await prepare(works.first);
  assert.ok(first.status === 'success' && first.base, JSON.stringify(first));
  const record = JSON.parse(await readFile(join(root, 'lizard', 'works', first.environment, 'image.json'), 'utf8')) as { key: string; snapshotName: string };
  // The snapshot is gone and a build of its key is in progress here: a Work of the same key waits for it, never building the key again.
  fake.account.snapshots.splice(0, 1);
  await mkdir(join(root, 'lizard', 'images', record.key), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'lizard', 'images', record.key, 'build.json'), JSON.stringify({ version: 1, requestedAt: fake.account.clock.now }), {
    mode: 0o600,
  });
  saving = record.snapshotName;
  const second = await prepare(works.second);
  assert.ok(second.status === 'success' && second.base, JSON.stringify(second));
  assert.equal(second.base.reused, true);
  assert.equal(second.base.base, first.base.base);
  assert.equal(calls('takeSnapshot').length, 1, 'the key is built once');
  assert.equal(sandboxes().filter(request => request.snapshotId === undefined).length, 1, 'one build Sandbox, never a second build of the same key');
});

test('the Operator retry reuses a snapshot that is ready and replaces only a refused one', async t => {
  const { fake, prepare, calls, sandboxes } = await installation(t);
  const first = await prepare(works.first);
  assert.ok(first.status === 'success' && first.base, JSON.stringify(first));
  const snapshot = fake.account.snapshots[0]!.id;
  // The retry of a Work of the key that never prepared: the ready snapshot is reused, never deleted and built again.
  const retried = await prepare(works.third, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success' && retried.base, JSON.stringify(retried));
  assert.equal(retried.base.reused, true, 'a ready snapshot is reused, never rebuilt');
  assert.equal(retried.base.base, first.base.base);
  assert.deepEqual(
    fake.account.snapshots.map(item => item.id),
    [snapshot],
    'the ready snapshot another Work started with is left in place',
  );
  assert.equal(calls('takeSnapshot').length, 1);
  assert.equal(sandboxes().filter(request => request.snapshotId === undefined).length, 1);
});

test('a Work that finds the snapshot of its key being taken waits for it instead of building the key again', async t => {
  const { fake, prepare, calls, sandboxes } = await installation(t, { snapshotTimeoutSeconds: 30 });
  // The snapshot stays being taken longer than the first wait: the first Work leaves it to its next Prepare.
  fake.account.snapshotSeconds = 3600;
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE']);
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail!, /still being taken after 30 s; Prepare again recognises it/);
  assert.equal(fake.account.snapshots.length, 1);
  assert.equal(calls('takeSnapshot').length, 1);
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['deleted'],
    'the build Sandbox is killed even when its snapshot is still being taken',
  );

  // A second Work of the key finds the snapshot being taken and waits for it instead of building.
  fake.account.snapshots[0]!.readyAt = fake.account.clock.now + 20_000;
  const second = await prepare(works.second);
  assert.ok(second.status === 'success' && second.base, JSON.stringify(second));
  assert.equal(calls('takeSnapshot').length, 1, 'no second build');
  assert.equal(sandboxes().length, 2, 'the verification Sandbox only, after the build Sandbox of the first Work');
});

test('a refusal of the Lizard account refuses the Work naming its cause: the size and the region of the plan', async t => {
  const { fake, prepare } = await installation(t);
  fake.account.plan = { ...lizardPlan('trial'), sizes: ['nano', 'mini'] };
  const size = await prepare(works.first);
  assert.deepEqual(codeOf(size), ['failure', 'ENVIRONMENT_BASE_PREPARATION_FAILED']);
  assert.ok(size.status === 'failure');
  assert.match(size.detail!, /^The build Sandbox of factory-acme-[a-f0-9]{32} was not created: limit SANDBOX_SIZE_NOT_ALLOWED$/);
  // The region is the Installation's, and the plan of this account does not offer it.
  fake.account.plan = { ...lizardPlan('trial'), regions: ['us-west-2'] };
  const region = await prepare(works.first);
  assert.ok(region.status === 'failure');
  assert.match(region.detail!, /limit TRIAL_SANDBOX_REGION$/);
  assert.equal(fake.account.snapshots.length, 0);
});

test('a Work keeps the snapshot it started with, and one whose snapshot is gone is refused instead of moving to another', async t => {
  const { fake, prepare, calls, sandboxes } = await installation(t);
  const first = await prepare(works.first);
  assert.ok(first.status === 'success');
  fake.account.snapshots.splice(0, 1);
  const again = await prepare(works.first);
  assert.deepEqual(codeOf(again), ['failure', 'ENVIRONMENT_BASE_PREPARATION_FAILED']);
  assert.ok(again.status === 'failure');
  assert.match(
    again.detail!,
    /^The snapshot this Work started with \(factory-acme-[a-f0-9]{32}\) no longer exists; a Work is never moved to another snapshot\.$/,
  );
  // Another Work of the same key builds and verifies the snapshot again.
  const second = await prepare(works.second);
  assert.ok(second.status === 'success' && second.base, JSON.stringify(second));
  assert.equal(second.base.reused, false);
  assert.equal(calls('takeSnapshot').length, 2);
  const verified = sandboxes().filter(request => request.snapshotId !== undefined);
  assert.equal(verified.length, 2, 'a new snapshot of the key is verified, never the record of an earlier one');
  // A snapshot the Work started with that is still being taken is waited for, never built again.
  fake.account.snapshots[0]!.status = 'building';
  fake.account.snapshots[0]!.readyAt = fake.account.clock.now + 20_000;
  const waited = await prepare(works.second);
  assert.ok(waited.status === 'success' && waited.base, JSON.stringify(waited));
  assert.equal(waited.base.reused, true);
  assert.equal(calls('takeSnapshot').length, 2, 'no second build of the same key');
  assert.equal(sandboxes().filter(request => request.snapshotId !== undefined).length, 2, 'the verified record of the key is reused');
});

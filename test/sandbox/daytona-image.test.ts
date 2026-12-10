import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createSandbox, installationTagKey, workTagKey, type DaytonaImageRequest, type DaytonaSandboxRequest } from '../../src/sandbox/index.js';
import { daytonaAccountFake } from './daytona-service-fake.js';
import { pinnedFactoryDirectory, testGuestAgent, testGuestAgentSource } from './lambda-guest-fake.js';

// Prepare under the Daytona adapter, over the in-memory Daytona organization: the image of `.factory/` built once per key and verified by
// the Environment contract, its reuse, the wait for a build in progress, its refusals and the Operator retry.
const key = 'dtn_' + 'test-key';
const configuration = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };
const dockerfile = 'FROM docker.io/library/debian:trixie-slim\nUSER nobody\n';
const pinned = (change: { dockerfile?: string } = {}) => pinnedFactoryDirectory({ Dockerfile: change.dockerfile ?? dockerfile, 'files/hello.txt': 'hello\n' });
const works = { first: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01', second: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a02' };
const agentCommand = '/opt/factory/factory-agent';
/** The doctor's run with every command at its limit, in seconds: `WorstCase` of agent/doctor over the contract, pinned by its Go test. */
const doctorWorstCaseSeconds = 501;
const report = (contract: 'met' | 'unmet', items: object[]) => ({
  exitCode: contract === 'met' ? 0 : 1,
  output: JSON.stringify({ contract, root: '/', items }),
});
const met = report('met', [
  { id: 'git', status: 'ok', found: '2.47.2' },
  { id: 'dockerd-starts', status: 'ok' },
]);
const failedBuildLog = [
  '#7 [2/3] RUN apt-get install -y nonexistent-package',
  '#7 0.512 E: Unable to locate package nonexistent-package',
  '------',
  ' > [2/3] RUN apt-get install -y nonexistent-package:',
  '0.512 E: Unable to locate package nonexistent-package',
  '------',
  'error: failed to solve: process "/bin/sh -c apt-get install -y nonexistent-package" did not complete successfully: exit code: 100',
].join('\n');

async function installation(t: TestContext, options: { keyFile?: boolean; buildTimeoutSeconds?: number; onSleep?: () => void } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-daytona-image-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  if (options.keyFile !== false) await writeFile(join(root, configuration.apiKeyFile), `${key}\n`, { mode: 0o600 });
  const fake = daytonaAccountFake({ commands: { [agentCommand]: met } });
  const sandbox = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: fake.service,
    daytonaAgent: testGuestAgentSource,
    // Waiting only moves the organization's time (never a real sleep).
    daytonaImageWait: {
      intervalSeconds: 10,
      buildTimeoutSeconds: options.buildTimeoutSeconds ?? 1800,
      now: () => fake.account.clock.now,
      sleep: async milliseconds => {
        options.onSleep?.();
        fake.advance(milliseconds / 1000);
      },
    },
  });
  const prepare = (workId: string, environment: ReturnType<typeof pinned> | null = pinned(), extra: { retryEnvironmentBase?: boolean } = {}) =>
    sandbox.prepare({ workId, configuration, ...(environment ? { environment } : {}), ...extra });
  const operations = (pattern = /buildImage|deleteImage/) => fake.calls.map(call => call.operation).filter(operation => pattern.test(operation));
  const sandboxes = () => fake.calls.filter(call => call.operation === 'createSandbox').map(call => call.input as DaytonaSandboxRequest);
  return { root, fake, prepare, operations, sandboxes };
}

const codeOf = (result: { status: string; code?: string }) => [result.status, 'code' in result ? result.code : null];

/** The build context as Daytona receives it, unpacked by the system tar. */
async function unpacked(t: TestContext, request: DaytonaImageRequest) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-daytona-context-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, 'context.tar'), request.context);
  await mkdir(join(directory, 'out'));
  await promisify(execFile)('tar', ['-xf', join(directory, 'context.tar'), '-C', join(directory, 'out')]);
  return (path: string) => join(directory, 'out', path);
}

test('Prepare builds the image of the environment key once, amd64 in the catalog region; another Work with the same key reuses it', async t => {
  const { fake, prepare, operations } = await installation(t);
  const first = await prepare(works.first);
  assert.ok(first.status === 'success' && first.base, JSON.stringify(first));
  assert.equal(first.base.reused, false);
  assert.equal(first.base.declarationSha256, pinned().sha256);
  assert.deepEqual(first.base.packages, { git: '2.47.2' });
  assert.deepEqual(operations(), ['buildImage']);
  assert.deepEqual(
    fake.account.images.map(image => [image.name.startsWith('factory-acme-'), image.region, image.status]),
    [[true, 'us-1', 'ready']],
  );

  const second = await prepare(works.second);
  assert.ok(second.status === 'success' && second.base);
  assert.equal(second.base.reused, true);
  assert.equal(second.base.base, first.base.base);
  assert.deepEqual(operations(), ['buildImage'], 'no second build');

  const again = await prepare(works.first);
  assert.ok(again.status === 'success' && again.base?.reused);
  assert.equal(again.environment, first.environment);
  assert.equal(fake.account.images.length, 1);
  assert.ok(fake.calls.every(call => call.apiKey === key));
});

test('the build context is the pinned .factory/ directory and the Factory tail: the agent, as root, booting by `factory-agent boot`', async t => {
  const { fake, prepare } = await installation(t);
  await prepare(works.first);
  const request = fake.calls.find(call => call.operation === 'buildImage')!.input as DaytonaImageRequest;
  assert.equal(request.name, fake.account.images[0]!.name);
  assert.equal(request.region, 'us-1');
  assert.equal(request.dockerfile, 'Dockerfile');
  const path = await unpacked(t, request);
  const built = await readFile(path('Dockerfile'), 'utf8');
  assert.ok(built.startsWith(dockerfile), "the repository's Dockerfile comes first, byte for byte");
  assert.match(built, /USER root\nENTRYPOINT \[\]\nCMD \["\/opt\/factory\/factory-agent", "boot"\]\n$/);
  assert.equal(await readFile(path('files/hello.txt'), 'utf8'), 'hello\n');
  assert.deepEqual(await readFile(path('.factory-agent/factory-agent')), testGuestAgent.bytes);
  assert.equal((await stat(path('.factory-agent/factory-agent'))).mode & 0o777, 0o755);
});

test('the contract is verified once per key, in a throwaway Sandbox that runs the doctor and is deleted; no secret reaches it', async t => {
  const { fake, prepare, sandboxes } = await installation(t);
  await prepare(works.first);
  await prepare(works.second);
  const [verification, ...others] = sandboxes();
  assert.deepEqual(others, [], 'one verification per key');
  assert.equal(verification!.image, fake.account.images[0]!.id);
  assert.equal(verification!.region, 'us-1');
  assert.deepEqual(verification!.labels, { [installationTagKey]: 'acme', [workTagKey]: works.first });
  const payload = JSON.parse(verification!.env['FACTORY_BOOT_PAYLOAD']!) as { builder: string; boot: string };
  assert.match(payload.builder, /^ssh-ed25519 [A-Za-z0-9+/=]+$/);
  assert.match(payload.boot, /^verify-[a-f0-9]{12}$/);
  assert.deepEqual(Object.keys(verification!.env), ['FACTORY_BOOT_PAYLOAD']);
  assert.doesNotMatch(JSON.stringify(verification), new RegExp(key));
  assert.deepEqual(
    fake.calls.filter(call => call.operation === 'run').map(call => call.input),
    [[fake.account.sandboxes[0]!.id, [agentCommand, 'doctor']]],
  );
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['destroyed'],
  );
});

test('an unmet contract refuses every Work of the key with every unmet item; only the retry builds and verifies again', async t => {
  const { fake, prepare, operations, sandboxes } = await installation(t);
  fake.account.commands[agentCommand] = report('unmet', [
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
  assert.deepEqual(
    fake.account.sandboxes.map(sandbox => sandbox.state),
    ['destroyed'],
  );

  fake.account.commands[agentCommand] = met;
  assert.deepEqual(codeOf(await prepare(works.second)), ['failure', 'ENVIRONMENT_CONTRACT_UNMET'], 'the refusal of the key stands');
  assert.equal(sandboxes().length, 1);

  const retried = await prepare(works.second, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success' && retried.base && !retried.base.reused, JSON.stringify(retried));
  assert.deepEqual(operations(), ['buildImage', 'deleteImage', 'buildImage']);
  assert.equal(sandboxes().length, 2);
});

test('an image whose command never runs the agent is refused as unmet: its verification Sandbox ends on its own', async t => {
  // The Sandbox dies while it starts (the entrypoint exits): Daytona reports it in error.
  const { fake, prepare } = await installation(t, {
    onSleep: () => {
      for (const sandbox of fake.account.sandboxes) if (sandbox.state === 'creating') sandbox.state = 'error';
    },
  });
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_CONTRACT_UNMET']);
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail!, /did not run the Factory agent: the verification Sandbox is error/);
});

test('a doctor that takes its worst case after the longest start is still read: a stuck tool is a refusal with its reason, before Daytona deletes the Sandbox', async t => {
  const { fake, prepare, sandboxes } = await installation(t);
  // The Sandbox starts at the end of its wait, then every command of the contract takes its limit (agent/doctor WorstCase, pinned by its test).
  fake.account.creatingSeconds = 290;
  fake.account.commands[agentCommand] = {
    ...report('unmet', [{ id: 'dockerd', status: 'failed', minimum: '20.10.0', detail: 'no version in (killed after the limit of 1m0s): ' }]),
    seconds: doctorWorstCaseSeconds,
  };
  const refused = await prepare(works.first);
  assert.deepEqual(codeOf(refused), ['failure', 'ENVIRONMENT_CONTRACT_UNMET'], JSON.stringify(refused));
  assert.ok(refused.status === 'failure');
  assert.match(refused.detail!, /failed: dockerd\. Why: dockerd: no version in \(killed after the limit of 1m0s\)/);
  assert.ok(sandboxes()[0]!.deleteAfterSeconds >= 300 + doctorWorstCaseSeconds, 'the Sandbox outlives the start wait and the doctor');
});

test('a failed build refuses with the cause read from its log; repeating Prepare builds nothing, only the retry rebuilds', async t => {
  const { fake, prepare, operations } = await installation(t);
  fake.account.buildFailure = failedBuildLog;
  const result = await prepare(works.first);
  assert.deepEqual(codeOf(result), ['failure', 'ENVIRONMENT_BUILD_FAILED']);
  assert.ok(result.status === 'failure');
  assert.match(result.detail!, /^Daytona image build failed: \[2\/3\] RUN apt-get install -y nonexistent-package: E: Unable to locate package/);
  assert.ok(result.detail!.length <= 400);

  fake.account.buildFailure = null;
  const repeated = await prepare(works.second);
  assert.deepEqual(codeOf(repeated), ['failure', 'ENVIRONMENT_BUILD_FAILED']);
  assert.deepEqual(operations(), ['buildImage']);

  const retried = await prepare(works.first, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success' && retried.base && !retried.base.reused);
  assert.deepEqual(operations(), ['buildImage', 'deleteImage', 'buildImage']);
  assert.deepEqual(
    fake.account.images.map(image => image.status),
    ['ready'],
  );
  // A retry never rebuilds an image that is fine.
  await prepare(works.second, pinned(), { retryEnvironmentBase: true });
  assert.equal(operations(/buildImage/).length, 2);
});

test('a build that is in progress is waited for, never started twice', async t => {
  const { fake, prepare } = await installation(t);
  const [first, second] = await Promise.all([prepare(works.first), prepare(works.second)]);
  assert.ok(first.status === 'success' && second.status === 'success', JSON.stringify([first, second]));
  assert.equal(first.base!.base, second.base!.base);
  assert.equal(fake.account.images.length, 1);
});

test('a build Daytona does not allocate within the build timeout refuses the Work and says so; the retry builds it again', async t => {
  const { fake, prepare, operations } = await installation(t, { buildTimeoutSeconds: 600 });
  fake.account.buildPending = true;
  const started = fake.account.clock.now;
  const result = await prepare(works.first);
  assert.deepEqual(codeOf(result), ['failure', 'ENVIRONMENT_BUILD_FAILED']);
  assert.ok(result.status === 'failure');
  assert.match(result.detail!, /Daytona did not allocate the build of factory-acme-[a-f0-9]{32} within 600 s/);
  assert.equal(fake.account.clock.now - started, 600_000, 'Prepare waited the build timeout');

  // The timeout counts from the build request: a later Prepare refuses at once, with no second build.
  const later = fake.account.clock.now;
  assert.deepEqual(codeOf(await prepare(works.second)), ['failure', 'ENVIRONMENT_BUILD_FAILED']);
  assert.equal(fake.account.clock.now, later);

  fake.account.buildPending = false;
  const retried = await prepare(works.first, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success', JSON.stringify(retried));
  assert.deepEqual(operations(), ['buildImage', 'deleteImage', 'buildImage']);
});

test('a Work keeps the image it started with when its declaration changes later', async t => {
  const { prepare, fake } = await installation(t);
  const first = await prepare(works.first);
  const changed = await prepare(works.first, pinned({ dockerfile: 'FROM docker.io/library/alpine:3\n' }));
  assert.ok(first.status === 'success' && changed.status === 'success');
  assert.equal(changed.base!.base, first.base!.base);
  assert.equal(fake.account.images.length, 1);

  fake.account.images.length = 0;
  const gone = await prepare(works.first);
  assert.deepEqual(codeOf(gone), ['failure', 'ENVIRONMENT_BASE_PREPARATION_FAILED']);
  assert.ok(gone.status === 'failure');
  assert.match(gone.detail!, /no longer exists; a Work is never moved to another image/);
});

test('without the key file or the API, Prepare is incomplete with the cause and records nothing for the Work', async t => {
  const missing = await installation(t, { keyFile: false });
  const unkeyed = await missing.prepare(works.first);
  assert.deepEqual(codeOf(unkeyed), ['failure', 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE']);
  assert.ok(unkeyed.status === 'failure');
  assert.match(unkeyed.detail!, /credentials\/daytona-api-key/);
  assert.deepEqual(missing.fake.calls, []);

  const down = await installation(t);
  down.fake.account.reachable = false;
  const unreachable = await down.prepare(works.first);
  assert.deepEqual(codeOf(unreachable), ['failure', 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE']);
  assert.ok(unreachable.status === 'failure');
  assert.match(unreachable.detail!, /unreachable/);
  down.fake.account.reachable = true;
  const recovered = await down.prepare(works.first);
  assert.ok(recovered.status === 'success' && !recovered.base!.reused);
});

test('Prepare refuses, before touching the organization, a Work without a pinned declaration', async t => {
  const { fake, prepare } = await installation(t);
  assert.deepEqual(codeOf(await prepare(works.first, null)), ['failure', 'ENVIRONMENT_NOT_PINNED']);
  assert.deepEqual(fake.calls, []);
});

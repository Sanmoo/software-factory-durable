import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox } from '../../src/sandbox/index.js';
import { lambdaGuestFake, pinnedFactoryDirectory, testGuestAgent, testGuestAgentSource } from './lambda-guest-fake.js';
import { accountClock, lambdaAccountFake } from './lambda-service-fake.js';

// Prepare under the Lambda adapter from the pinned `.factory/` directory: the image is built by the service from the repository's
// Dockerfile plus the Factory agent, and verified once per key by the agent's doctor in a MicroVM of it. In-memory account and guest.
/** The doctor's run with every command at its limit, in seconds: `WorstCase` of agent/doctor over the contract, pinned by its Go test. */
const doctorWorstCaseSeconds = 501;
const configuration = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const works = { first: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1b01', second: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1b02', third: '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1b03' };
const dockerfile = [
  'FROM docker.io/library/debian:bookworm-slim',
  'RUN apt-get update && apt-get install -y git openssh-server docker.io',
  'COPY setup/install.sh /tmp/install.sh',
  'RUN sh /tmp/install.sh',
  'USER developer',
  'WORKDIR /home/developer',
  'ENTRYPOINT ["/bin/bash"]',
  'CMD ["-l"]',
].join('\n');
const pinned = (files: Record<string, string> = { Dockerfile: dockerfile, 'setup/install.sh': 'echo installing\n' }) => pinnedFactoryDirectory(files);
const baseDigest = `sha256:${'b'.repeat(64)}`;
const imageDigest = `sha256:${'e'.repeat(64)}`;
const successfulBuildLog = [
  '#1 [internal] load build definition from Dockerfile\n',
  `#4 [1/5] FROM docker.io/library/debian:bookworm-slim@${baseDigest}\n`,
  '#9 exporting to image\n',
  `#9 exporting manifest ${imageDigest} done\n`,
];
const failedBuildLog = [
  '#6 [3/5] RUN apt-get update && apt-get install -y git openssh-server docker.io\n',
  '#6 2.104 E: Unable to locate package docker.io\n',
  '------\n',
  ' > [3/5] RUN apt-get update && apt-get install -y git openssh-server docker.io:\n',
  '2.104 E: Unable to locate package docker.io\n',
  '------\n',
  'error: failed to solve: process "/bin/sh -c apt-get update" did not complete successfully: exit code: 100\n',
];

/** The entries of a stored zip from its central directory: name, bytes and Unix mode. */
function zipEntries(zip: Uint8Array) {
  const bytes = Buffer.from(zip);
  const end = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries: { name: string; content: Buffer; mode: number }[] = [];
  for (let offset = bytes.readUInt32LE(end + 16), count = bytes.readUInt16LE(end + 10); count > 0; count--) {
    const size = bytes.readUInt32LE(offset + 20);
    const nameLength = bytes.readUInt16LE(offset + 28);
    const local = bytes.readUInt32LE(offset + 42);
    const name = bytes.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');
    const data = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    entries.push({ name, content: bytes.subarray(data, data + size), mode: (bytes.readUInt32LE(offset + 38) >>> 16) & 0o7777 });
    offset += 46 + nameLength + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  return entries;
}

async function installation(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lambda-dockerfile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fake = lambdaAccountFake();
  fake.account.buildOutput = successfulBuildLog;
  const guests = lambdaGuestFake(fake);
  const clock = accountClock(fake);
  const sandbox = createSandbox({
    adapter: 'lambda',
    root,
    lambdaService: fake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: guests.transport,
    lambdaBootClock: clock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
  });
  const prepare = (workId: string, environment: unknown = pinned(), extra: { retryEnvironmentBase?: boolean } = {}) =>
    sandbox.prepare({ workId, configuration, environment: environment as ReturnType<typeof pinned>, ...extra });
  const operations = () => fake.mutations.map(call => call.operation);
  const artifact = (index = 0) => {
    const image = fake.account.images[index]!;
    return zipEntries(fake.account.objects['factory-acme-build-123456789012-us-east-1']![`${image.name}.zip`]!.body);
  };
  const verifications = () => fake.account.microvms.filter(microvm => JSON.parse(microvm.request.runHookPayload).doctor === true);
  return { root, fake, guests, prepare, operations, artifact, verifications };
}

test('the build context is the pinned .factory/ directory and the Factory agent, and the Dockerfile is the repository one followed by a tail without RUN', async t => {
  const { prepare, artifact } = await installation(t);
  const prepared = await prepare(works.first);
  assert.equal(prepared.status, 'success');
  const entries = artifact();
  assert.deepEqual(entries.map(entry => entry.name).sort(), ['.factory-agent/factory-agent', 'Dockerfile', 'setup/install.sh']);
  assert.equal(entries.find(entry => entry.name === 'setup/install.sh')!.content.toString(), 'echo installing\n');
  const agent = entries.find(entry => entry.name === '.factory-agent/factory-agent')!;
  assert.deepEqual(agent.content, Buffer.from(testGuestAgent.bytes));
  assert.equal(agent.mode, 0o755);

  const sent = entries.find(entry => entry.name === 'Dockerfile')!.content.toString();
  assert.ok(sent.startsWith(`${dockerfile}\n`), 'the repository Dockerfile comes first, unchanged');
  const tail = sent.slice(dockerfile.length);
  assert.doesNotMatch(tail, /^\s*RUN\b/im, 'the Factory adds no RUN');
  // Whatever USER, ENTRYPOINT and CMD the repository set, the agent is the command and runs as root.
  for (const line of ['USER root', 'ENTRYPOINT []', 'CMD ["/opt/factory/factory-agent", "hooks"]']) assert.ok(tail.split('\n').includes(line), line);
  assert.match(tail, /^COPY\b.*\.factory-agent\/factory-agent \/opt\/factory\/factory-agent$/m);
});

test('the identity of a new environment is the declaration hash, the resulting image digest, the resolved bases and what the doctor found', async t => {
  const { prepare, verifications } = await installation(t);
  const prepared = await prepare(works.first);
  assert.ok(prepared.status === 'success' && prepared.base);
  assert.equal(prepared.base.reused, false);
  assert.equal(prepared.base.declarationSha256, pinned().sha256);
  assert.equal(prepared.base.imageDigest, imageDigest);
  assert.deepEqual(prepared.base.images, [{ reference: 'docker.io/library/debian:bookworm-slim', digest: baseDigest }]);
  assert.deepEqual(prepared.base.packages, { git: '2.47.3', sshd: '9.2' });
  // One verification MicroVM, ended once it reported.
  assert.deepEqual(
    verifications().map(microvm => microvm.state),
    ['TERMINATED'],
  );
});

test('Works with the same declaration share the image and its verification; a change to a file other than the Dockerfile is a new key', async t => {
  const { fake, prepare, operations, verifications } = await installation(t);
  const first = await prepare(works.first);
  const second = await prepare(works.second);
  assert.ok(first.status === 'success' && second.status === 'success');
  assert.equal(second.base!.reused, true);
  assert.equal(second.base!.base, first.base!.base);
  assert.deepEqual(second.base!.images, first.base!.images);
  assert.equal(second.base!.imageDigest, imageDigest);
  assert.deepEqual(
    operations().filter(operation => operation === 'createImage' || operation === 'runMicrovm'),
    ['createImage', 'runMicrovm'],
  );

  const changed = await prepare(works.third, pinned({ Dockerfile: dockerfile, 'setup/install.sh': 'echo installing v2\n' }));
  assert.ok(changed.status === 'success');
  assert.notEqual(changed.base!.base, first.base!.base);
  assert.equal(fake.account.images.length, 2);
  assert.equal(verifications().length, 2);
});

test('a refused build names the failing step and its output; it is never built again without the Operator retry', async t => {
  const { fake, prepare, operations } = await installation(t);
  fake.account.buildFailure = failedBuildLog;
  const refused = await prepare(works.first);
  assert.ok(refused.status === 'failure' && refused.code === 'ENVIRONMENT_BUILD_FAILED');
  assert.match(refused.detail!, /\[3\/5\] RUN apt-get update.*Unable to locate package docker\.io/);
  assert.ok(refused.detail!.length <= 400);

  fake.account.buildFailure = null;
  const repeated = await prepare(works.second);
  assert.ok(repeated.status === 'failure' && repeated.code === 'ENVIRONMENT_BUILD_FAILED');
  assert.deepEqual(operations(), ['putBuildArtifact', 'createImage']);

  const retried = await prepare(works.first, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success' && !retried.base!.reused);
  assert.deepEqual(operations().slice(0, 5), ['putBuildArtifact', 'createImage', 'deleteImage', 'putBuildArtifact', 'createImage']);
});

test('an image that does not meet the Environment contract is refused with every item at once, for every Work of its key, until the Operator retry', async t => {
  const { guests, prepare, verifications } = await installation(t);
  guests.world.doctor = {
    contract: 'unmet',
    root: '/',
    items: [
      { id: 'git', status: 'missing' },
      { id: 'gh', status: 'outdated', found: '1.9.2', minimum: '2.0.0' },
      { id: 'sshd', status: 'missing' },
      { id: 'dockerd-starts', status: 'failed' },
      { id: 'dockerd', status: 'failed', minimum: '20.10.0', detail: `no version in (killed after the limit of 10s): ${'x'.repeat(1000)}` },
      { id: 'sh', status: 'ok' },
    ],
  };
  const refused = await prepare(works.first);
  assert.ok(refused.status === 'failure' && refused.code === 'ENVIRONMENT_CONTRACT_UNMET');
  assert.match(refused.detail!, /missing: git, sshd/);
  assert.match(refused.detail!, /outdated: gh 1\.9\.2 < 2\.0\.0/);
  assert.match(refused.detail!, /failed: dockerd-starts, dockerd\. Why: dockerd: no version in \(killed after the limit of 10s\): x{113}$/);
  assert.doesNotMatch(refused.detail!, /\bsh\b(?!d)/);
  assert.deepEqual(
    verifications().map(microvm => microvm.state),
    ['TERMINATED'],
  );

  // Another Work of the same key: the same refusal, reasons included, read back from verification.json without a new verification.
  const repeated = await prepare(works.second);
  assert.deepEqual(repeated, refused);
  assert.equal(verifications().length, 1);

  // The Operator's retry builds the same declaration again and verifies the new image.
  guests.world.doctor = { contract: 'met', root: '/', items: [{ id: 'git', status: 'ok', found: '2.39.5', minimum: '2.31.0' }] };
  const retried = await prepare(works.first, pinned(), { retryEnvironmentBase: true });
  assert.ok(retried.status === 'success');
  assert.deepEqual(retried.base!.packages, { git: '2.39.5' });
  assert.equal(verifications().length, 2);
});

test('a verification MicroVM that never reports leaves Prepare incomplete, never passed, and the MicroVM is ended', async t => {
  const { guests, prepare, verifications } = await installation(t);
  guests.world.doctorSeconds = 10_000;
  const result = await prepare(works.first);
  assert.ok(result.status === 'failure' && result.code === 'ENVIRONMENT_BASE_PREPARATION_INCOMPLETE');
  assert.match(result.detail!, /Environment contract: no report/);
  assert.deepEqual(
    verifications().map(microvm => microvm.state),
    ['TERMINATED'],
  );
  // The next Prepare verifies the image again: nothing was recorded for the key.
  guests.world.doctorSeconds = 5;
  const next = await prepare(works.first);
  assert.ok(next.status === 'success');
  assert.equal(verifications().length, 2);
});

test('a doctor that takes its worst case after a slow boot is still read: a stuck tool is a refusal with its reason, within the MicroVM life', async t => {
  const { fake, guests, prepare, verifications } = await installation(t);
  // Every command of the contract at its limit (agent/doctor WorstCase, pinned by its test), after a boot of two minutes.
  fake.account.pendingSeconds = 120;
  guests.world.doctorSeconds = doctorWorstCaseSeconds;
  guests.world.doctor = {
    contract: 'unmet',
    root: '/',
    items: [{ id: 'dockerd', status: 'failed', minimum: '20.10.0', detail: 'no version in (killed after the limit of 1m0s): ' }],
  };
  const refused = await prepare(works.first);
  assert.ok(refused.status === 'failure' && refused.code === 'ENVIRONMENT_CONTRACT_UNMET', JSON.stringify(refused));
  assert.match(refused.detail!, /failed: dockerd\. Why: dockerd: no version in \(killed after the limit of 1m0s\)/);
  const [microvm] = verifications();
  assert.equal(microvm!.state, 'TERMINATED');
  assert.ok(microvm!.request.maximumDurationSeconds >= 120 + doctorWorstCaseSeconds, 'the MicroVM outlives the doctor');
});

test('a .factory/ pin that does not hold is refused before the account is touched', async t => {
  const { fake, prepare } = await installation(t);
  const tampered = pinned();
  tampered.declaration.files[1]!.content = Buffer.from('echo something else\n').toString('base64');
  const reserved = pinned({ Dockerfile: dockerfile, '.factory-agent/factory-agent': 'mine' });
  const outside = pinned({ Dockerfile: dockerfile, '../secrets': 'x' });
  const noDockerfile = pinned({ 'setup/install.sh': 'echo\n' });
  const otherHash = { ...pinned(), sha256: 'f'.repeat(64) };
  for (const environment of [tampered, reserved, outside, noDockerfile, otherHash]) {
    const result = await prepare(works.first, environment);
    assert.ok(result.status === 'failure' && result.code === 'ENVIRONMENT_DECLARATION_INVALID', JSON.stringify(result));
  }
  // A Work pinned to the former .factory/environment.yaml is told why, never built.
  const former = { ...pinned(), path: '.factory/environment.yaml', declaration: { schemaVersion: 1, apk: [], images: [] } };
  const refused = await prepare(works.first, former);
  assert.ok(refused.status === 'failure' && refused.code === 'ENVIRONMENT_DECLARATION_INVALID');
  assert.match(refused.detail!, /\.factory\/environment\.yaml: no longer read: the environment is \.factory\/Dockerfile/);
  assert.equal(fake.calls.length, 0);
});

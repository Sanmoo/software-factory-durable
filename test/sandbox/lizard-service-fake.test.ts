import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LizardSandboxRequest, LizardService, LizardServiceResult } from '../../src/sandbox/index.js';
import { lizardAccountFake, lizardPlan } from './lizard-service-fake.js';

// The double of the Lizard account models what the adapter must survive: a list of the project's Sandboxes without the metadata a
// direct read carries, states that change with the account's own time, the deadline that deletes a Sandbox, snapshots that take a
// while and are found by their name, a port published with its token, and the refusals of the account's plan.
const key = ['liz', 'test-key'].join('_');
const metadata = { 'factory-installation': 'acme', 'factory-boot': 'boot-1' };

const failure = <T>(result: LizardServiceResult<T>) => (result.ok ? null : result.failure);
const stateOf = async (lizard: LizardService, id: string) => {
  const read = await lizard.sandbox(id);
  return read.ok ? read.value.state : read.failure.kind;
};
const listedStates = async (lizard: LizardService) => {
  const listed = await lizard.listSandboxes();
  return listed.ok ? listed.value.map(item => item.state) : null;
};
const snapshotStates = async (lizard: LizardService, prefix: string) => {
  const listed = await lizard.snapshots(prefix);
  return listed.ok ? listed.value.map(item => item.status) : null;
};

test('a Sandbox is created from a snapshot, listed without metadata, read with it, and deleted by its own deadline', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  const snapshot = await fake.readySnapshot(lizard, 'factory-acme-1a2b3c4d');
  const created = await lizard.createSandbox({
    template: 'base',
    snapshotId: snapshot,
    size: 'small',
    region: 'us-east-1',
    metadata,
    deleteAfterSeconds: 600,
  });
  assert.ok(created.ok);
  if (!created.ok) return;
  assert.equal(created.value.state, 'starting');
  assert.deepEqual(created.value.metadata, metadata);
  assert.deepEqual([await stateOf(lizard, created.value.id), await listedStates(lizard)], ['starting', ['starting']]);
  fake.advance(fake.account.startingSeconds);
  assert.deepEqual([await stateOf(lizard, created.value.id), await listedStates(lizard)], ['running', ['running']]);
  // The list carries no metadata; the direct read does.
  assert.deepEqual(await lizard.listSandboxes(), { ok: true, value: [{ id: created.value.id, state: 'running' }] });
  const read = await lizard.sandbox(created.value.id);
  assert.equal(read.ok && JSON.stringify(read.value.metadata), JSON.stringify(metadata));
  // Past its deadline Lizard deletes it on its own.
  fake.advance(601);
  assert.deepEqual([await stateOf(lizard, created.value.id), await listedStates(lizard)], ['not-found', []]);
});

test('a snapshot takes a while, is found by its name and restores in its own project', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  const sandbox = await fake.sandbox(lizard, { state: 'running' });
  const taking = await lizard.takeSnapshot({ sandboxId: sandbox, name: 'factory-acme-0f1e2d3c' });
  assert.ok(taking.ok);
  assert.deepEqual(await snapshotStates(lizard, 'factory-acme-'), ['building']);
  fake.advance(fake.account.snapshotSeconds);
  assert.deepEqual(await snapshotStates(lizard, 'factory-acme-'), ['ready']);
  // The same name twice in one project is a conflict.
  assert.deepEqual(failure(await lizard.takeSnapshot({ sandboxId: sandbox, name: 'factory-acme-0f1e2d3c' })), {
    kind: 'conflict',
    code: 'SNAPSHOT_NAME_TAKEN',
  });
  // A key that does not reach the project sees neither its snapshots nor its Sandboxes.
  const elsewhere = fake.service({ apiKey: key, projectId: 'proj_other' });
  assert.deepEqual(
    [await elsewhere.snapshots('factory-acme-'), await elsewhere.listSandboxes()],
    [
      { ok: true, value: [] },
      { ok: true, value: [] },
    ],
  );
});

test('a published port answers with its hostname, its url and a token of its own', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  const running = await fake.sandbox(lizard, { state: 'running' });
  const exposed = await lizard.exposePort(running, 8022);
  assert.ok(exposed.ok);
  if (!exposed.ok) return;
  assert.match(exposed.value.hostname, /^8022-[a-z0-9-]+\.sandbox\.[a-z0-9-]+\.onlizard\.com$/);
  assert.equal(exposed.value.port, 8022);
  assert.equal(exposed.value.url, `https://${exposed.value.hostname}?lizard_token=${exposed.value.token}`);
  assert.deepEqual(
    fake.account.exposedPorts.map(item => [item.sandboxId, item.port, item.token]),
    [[running, 8022, exposed.value.token]],
  );
  // A Sandbox that has not started has no port; one of another project is not found.
  const starting = await fake.sandbox(lizard, { state: 'starting' });
  assert.deepEqual(failure(await lizard.exposePort(starting, 8022)), { kind: 'conflict', code: 'SANDBOX_NOT_RUNNING' });
  assert.deepEqual(failure(await fake.service({ apiKey: key, projectId: 'proj_other' }).exposePort(running, 8022)), { kind: 'not-found' });
});

test('the plan refuses a size, a region, a lifetime and the running limit, each with its own code', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  const request: LizardSandboxRequest = { template: 'base', size: 'small', region: 'us-east-1', metadata, deleteAfterSeconds: 600 };
  const refused = async (extra: Partial<LizardSandboxRequest>) => failure(await lizard.createSandbox({ ...request, ...extra }));
  assert.deepEqual(await refused({ size: 'big' }), { kind: 'limit', code: 'SANDBOX_SIZE_NOT_ALLOWED' });
  assert.deepEqual(await refused({ region: 'eu-west-lim-a' }), { kind: 'limit', code: 'TRIAL_SANDBOX_REGION' });
  assert.deepEqual(await refused({ deleteAfterSeconds: 7200 }), { kind: 'limit', code: 'TRIAL_SANDBOX_LIFETIME' });
  // The trial runs one Small at a time: the second one is refused while the first runs.
  assert.ok((await lizard.createSandbox(request)).ok);
  fake.advance(fake.account.startingSeconds);
  assert.deepEqual(await refused({}), { kind: 'limit', code: 'TRIAL_SIZE_RUNNING' });
  // The same call is accepted once the account's plan allows it.
  fake.account.plan = lizardPlan('pro');
  assert.ok((await lizard.createSandbox(request)).ok);
});

test('a revoked key is refused everywhere, and a key that reaches one project sees only that one', async () => {
  const fake = lizardAccountFake();
  const revoked = fake.service({ apiKey: ['liz', 'revoked'].join('_'), projectId: 'proj_acme' });
  assert.deepEqual(
    [failure(await revoked.projects()), failure(await revoked.regions())],
    [
      { kind: 'unauthorized', detail: 'Invalid API key' },
      { kind: 'unauthorized', detail: 'Invalid API key' },
    ],
  );
  fake.account.reachable = false;
  assert.deepEqual(failure(await revoked.projects()), { kind: 'unreachable', detail: 'connect ECONNREFUSED' });
  // A key scoped to one project reaches that one alone: the profile's project is refused as out of its reach.
  const narrow = lizardAccountFake({ keys: { [key]: { name: 'factory', projects: ['proj_other'] } } }).service({ apiKey: key, projectId: 'proj_acme' });
  assert.deepEqual(await narrow.projects(), { ok: true, value: [{ id: 'proj_other', name: 'Other', slug: 'other' }] });
  assert.deepEqual(failure(await narrow.sandbox('sbx_any')), { kind: 'forbidden', code: 'PROJECT_OUT_OF_SCOPE' });
});

test('a command runs in a running Sandbox to its end, and one past the platform ceiling is refused', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  fake.account.commands['factory-agent'] = { exitCode: 7, stdout: 'chroot ready\n', stderr: 'warning\n', seconds: 4 };
  fake.account.commands['sleep'] = { exitCode: 0, seconds: 900 };
  const running = await fake.sandbox(lizard, { state: 'running' });
  const result = await lizard.run(running, ['factory-agent', 'boot']);
  assert.deepEqual(result, { ok: true, value: { exitCode: 7, stdout: 'chroot ready\n', stderr: 'warning\n' } });
  // The command's seconds pass in the account, and the ceiling of one command is the platform's.
  assert.equal(fake.account.clock.now, Date.parse('2026-12-12T00:00:00Z') + 4000);
  assert.deepEqual(failure(await lizard.run(running, ['sleep', '900'])), { kind: 'limit', code: 'COMMAND_ABOVE_LIMIT' });
  const starting = await fake.sandbox(lizard, { state: 'starting' });
  assert.deepEqual(failure(await lizard.run(starting, ['true'])), { kind: 'conflict', code: 'SANDBOX_NOT_RUNNING' });
  // A Sandbox the Operator deletes from outside is gone for the Factory: no read shows it and the list leaves it out.
  fake.deleteFromOutside(running);
  const listed = await lizard.listSandboxes();
  assert.deepEqual([await stateOf(lizard, running), listed.ok ? listed.value.map(item => item.id) : null], ['not-found', [starting]]);
});

test('a Sandbox keeps the files the Factory writes and the files its software writes, and an unwritten one is not found', async () => {
  const fake = lizardAccountFake();
  const lizard = fake.service({ apiKey: key, projectId: 'proj_acme' });
  const running = await fake.sandbox(lizard, { state: 'running' });
  const bytes = new Uint8Array([0, 1, 2, 255]);
  assert.deepEqual(await lizard.writeFile(running, '/build/context.tar', bytes), { ok: true, value: null });
  assert.deepEqual(
    fake.account.files.map(file => [file.path, [...file.content]]),
    [['/build/context.tar', [0, 1, 2, 255]]],
  );
  // What the Sandbox's own software writes is read back as text, and a file nothing wrote does not exist.
  fake.write(running, '/build/state', 'rootfs\n');
  assert.equal(fake.fileOf(running, '/build/state'), 'rootfs\n');
  assert.deepEqual(await lizard.readFile(running, '/build/state'), { ok: true, value: { content: 'rootfs\n' } });
  assert.deepEqual(failure(await lizard.readFile(running, '/build/log')), { kind: 'not-found' });
  // A Sandbox that has not started takes no file, and neither does one of another project.
  const starting = await fake.sandbox(lizard, { state: 'starting' });
  assert.deepEqual(failure(await lizard.writeFile(starting, '/build/context.tar', bytes)), { kind: 'conflict', code: 'SANDBOX_NOT_RUNNING' });
  const elsewhere = fake.service({ apiKey: key, projectId: 'proj_other' });
  assert.deepEqual(failure(await elsewhere.readFile(running, '/build/state')), { kind: 'not-found' });
});

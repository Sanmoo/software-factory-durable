import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRecords } from '../../src/records/index.js';
import { createSandbox, type BootRef, type EnvironmentRef, type ReadResult, type ToolCall, type ToolContext } from '../../src/sandbox/index.js';
import type { BootTools } from '../../src/sandbox/boot/tools.js';
import { accountClock, lambdaAccountFake } from './lambda-service-fake.js';
import { daytonaAccountFake } from './daytona-service-fake.js';
import { daytonaGuestFake } from './daytona-guest-fake.js';
import { lizardAccountFake, lizardPlan } from './lizard-service-fake.js';
import { lizardGuestFake } from './lizard-guest-fake.js';
import { guestFake, lambdaGuestFake, pinnedFactoryDirectory, testGuestAgentSource, type FakeGuest } from './lambda-guest-fake.js';

// A command of the Builder that leaves a process in the background returns at its MAIN process, with the exit status and the output it
// produced until then; the process it left keeps running, keeps writing to the capture it inherited, and is never ended. The two adapters
// pass through the same channel, so the same cases run against the guest fake of each one.
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a33';
const remote = 'https://github.com/acme/shop.git';
const startingCommit = '1'.repeat(40);
const builderToken = 'ghs_' + 'builderTokenOfThisExecution';
const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
const checkout = { repository: 'acme/shop', commit: startingCommit, branch: 'factory/work-1', credential: { token: builderToken } };
const lambdaConfiguration = { adapter: 'lambda' as const, schemaVersion: 1 as const, awsProfile: 'factory', installation: 'acme' };
const daytonaKey = 'dtn_' + 'test-key';
const daytonaConfiguration = {
  adapter: 'daytona' as const,
  schemaVersion: 1 as const,
  installation: 'acme',
  apiKeyFile: 'credentials/daytona-api-key',
  cpu: 4,
  memoryGiB: 8,
  diskGiB: 20,
};
const lizardKey = ['liz', 'test-key'].join('_');
const lizardConfiguration = {
  adapter: 'lizard' as const,
  schemaVersion: 1 as const,
  installation: 'acme',
  apiKeyFile: 'credentials/lizard-api-key',
  projectId: 'proj_acme',
  region: 'us-east-1',
  size: 'small' as const,
};
/** The report the agent's doctor gives inside the snapshot's rootfs, over the native exec of the verification Sandbox. */
const lizardMet = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
type Adapter = 'lambda' | 'daytona' | 'lizard';
type Guests = ReturnType<typeof guestFake>;
type Launched = { guests: Guests; guest: FakeGuest; environment: EnvironmentRef; boot: BootRef; tools: BootTools };

/** An active Lambda boot of the in-memory account, with its in-process guest and the tool owner of the boot served over it. */
async function lambdaBoot(root: string, records: Awaited<ReturnType<typeof createRecords>>, t: TestContext): Promise<Launched> {
  const fake = lambdaAccountFake();
  const guests = lambdaGuestFake(fake);
  guests.world.origins[remote] = { commits: [startingCommit], token: builderToken };
  const clock = accountClock(fake);
  const sandbox = createSandbox({
    root,
    adapter: 'lambda',
    lambdaService: fake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: guests.transport,
    lambdaBootClock: clock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
  });
  const prepared = await sandbox.prepare({ workId, configuration: lambdaConfiguration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const started = await sandbox.start({ environment, configuration: lambdaConfiguration, checkout });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  const served = await sandbox.serveTools({ environment, boot });
  assert.equal(served.status, 'serving', JSON.stringify(served));
  const tools = (served as Extract<typeof served, { status: 'serving' }>).tools;
  t.after(() => tools.close());
  return { guests, guest: guests.guestOf(fake.account.microvms.at(-1)!.microvmId)!, environment, boot, tools };
}

/** The same boot under the Daytona adapter, over the in-memory organization and the guest reached by the preview URL. */
async function daytonaBoot(root: string, records: Awaited<ReturnType<typeof createRecords>>, t: TestContext): Promise<Launched> {
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, daytonaConfiguration.apiKeyFile), `${daytonaKey}\n`, { mode: 0o600 });
  const fake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } });
  const guests = daytonaGuestFake(fake);
  guests.world.origins[remote] = { commits: [startingCommit], token: builderToken };
  const clock = { now: () => fake.account.clock.now, sleep: async (milliseconds: number) => fake.advance(milliseconds / 1000) };
  const sandbox = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: fake.service,
    daytonaAgent: testGuestAgentSource,
    daytonaTransport: guests.transport,
    daytonaBootClock: clock,
    daytonaImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...clock },
  });
  const prepared = await sandbox.prepare({ workId, configuration: daytonaConfiguration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const started = await sandbox.start({ environment, configuration: daytonaConfiguration, checkout });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  const served = await sandbox.serveTools({ environment, boot });
  assert.equal(served.status, 'serving', JSON.stringify(served));
  const tools = (served as Extract<typeof served, { status: 'serving' }>).tools;
  t.after(() => tools.close());
  const sandboxOf = fake.account.sandboxes.find(item => item.labels['software-factory-boot'] === boot)!;
  return { guests, guest: guests.guestOf(sandboxOf.id)!, environment, boot, tools };
}

/** The build Sandbox's own docker finishes the build it was given, once, leaving what the snapshot's Prepare polls. */
function lizardBuildFinished(fake: ReturnType<typeof lizardAccountFake>) {
  const id = fake.account.sandboxes.find(
    sandbox => sandbox.state === 'running' && fake.fileOf(sandbox.id, '/build/build.sh') !== null && fake.fileOf(sandbox.id, '/build/state') === null,
  )?.id;
  if (!id) return;
  fake.write(id, '/build/image-id', `sha256:${'a'.repeat(64)}\n`);
  fake.write(id, '/build/log', '#5 [2/3] RUN x\n');
  fake.write(id, '/build/state', 'rootfs');
}

/** The same boot under the Lizard adapter, over the in-memory account and the guest reached by the published bridge port. */
async function lizardBoot(root: string, records: Awaited<ReturnType<typeof createRecords>>, t: TestContext): Promise<Launched> {
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, lizardConfiguration.apiKeyFile), `${lizardKey}\n`, { mode: 0o600 });
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: lizardMet } });
  const guests = lizardGuestFake(fake);
  guests.world.origins[remote] = { commits: [startingCommit], token: builderToken };
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      lizardBuildFinished(fake);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  const sandbox = createSandbox({
    root,
    adapter: 'lizard',
    lizardService: fake.service,
    lizardAgent: testGuestAgentSource,
    lizardTransport: guests.transport,
    lizardBootClock: clock,
    lizardImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...clock },
  });
  const prepared = await sandbox.prepare({ workId, configuration: lizardConfiguration, environment: pinnedFactoryDirectory() });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const environment = (prepared as { environment: EnvironmentRef }).environment;
  const started = await sandbox.start({ environment, configuration: lizardConfiguration, checkout });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  const served = await sandbox.serveTools({ environment, boot });
  assert.equal(served.status, 'serving', JSON.stringify(served));
  const tools = (served as Extract<typeof served, { status: 'serving' }>).tools;
  t.after(() => tools.close());
  const sandboxOf = fake.account.sandboxes.find(item => item.metadata['software-factory-boot'] === boot)!;
  return { guests, guest: guests.guestOf(sandboxOf.id)!, environment, boot, tools };
}

/** The tool owner of one boot, bound to one Builder invocation as the host does for a worker. */
async function booted(t: TestContext, adapter: Adapter) {
  const root = await mkdtemp(join(tmpdir(), `factory-${adapter}-background-`));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'records'), { mode: 0o700 });
  const records = await createRecords({ root: join(root, 'records') });
  const { guests, guest, environment, boot, tools } =
    adapter === 'lambda'
      ? await lambdaBoot(root, records, t)
      : adapter === 'daytona'
        ? await daytonaBoot(root, records, t)
        : await lizardBoot(root, records, t);
  let sockets = 0;
  const invocation = async ({ role = 'builder', invocationId = 'builder-1' }: { role?: ToolContext['role']; invocationId?: string } = {}) => {
    const context: ToolContext = {
      workId,
      executionId: 'execution-1',
      invocationId,
      role,
      environmentRef: environment,
      bootRef: boot,
      phaseId: 'phase-1',
    };
    const authority = new AbortController();
    const bound = await tools.bind({ endpoint: join(root, `t${(sockets += 1)}`), context, signal: authority.signal, records, copyOutput: true });
    assert.equal(bound.status, 'bound', JSON.stringify(bound));
    const client = createSandbox({ adapter, root, toolEndpoint: (bound as { endpoint: string }).endpoint });
    let calls = 0;
    const call = (input: Record<string, unknown>, onData?: (data: Buffer) => void): Promise<ReadResult> =>
      client.executeTool(context, { callId: `call-${(calls += 1)}`, ...input } as ToolCall, onData);
    return { context, call };
  };
  return { root, guests, guest, tools, invocation, openConnections: () => guests.connections.filter(connection => connection.open).length };
}

const exitOf = (result: ReadResult) => (result.status === 'success' && 'exitCode' in result ? result.exitCode : undefined);

for (const adapter of ['lambda', 'daytona', 'lizard'] as const) {
  test(`${adapter}: a command returns at its main process with the exit status and the output until then, while a process it left holds the capture`, async t => {
    const h = await booted(t, adapter);
    let background: (() => void) | undefined;
    h.guests.world.commands['node server.js &'] = (_guest, run) => {
      run.emit('listening on 3000\n');
      background = run.hold();
      return 0;
    };
    const builder = await h.invocation();
    const progress: string[] = [];
    const ran = await builder.call({ name: 'bash', command: 'node server.js &' }, data => progress.push(data.toString()));
    assert.deepEqual([ran.status, exitOf(ran)], ['success', 0]);
    assert.equal(progress.join(''), 'listening on 3000\n');
    // The process the command left behind holds the capture, so the connection is still open after the call answered.
    assert.equal(h.openConnections(), 1);
    background!();
  });

  test(`${adapter}: the process the command left in the background serves the next command, and what it writes after the result is neither read nor recorded`, async t => {
    const h = await booted(t, adapter);
    let server: { emit(data: string): void; release: () => void } | undefined;
    h.guests.world.commands['node server.js &'] = (_guest, run) => {
      run.emit('listening on 3000\n');
      server = { emit: data => run.emit(data), release: run.hold() };
      return 0;
    };
    h.guests.world.commands['curl -s localhost:3000'] = (_guest, run) => {
      run.emit('ready\n');
      return 0;
    };
    const builder = await h.invocation();
    const ran = await builder.call({ name: 'bash', command: 'node server.js &' }, () => {});
    assert.deepEqual([ran.status, exitOf(ran)], ['success', 0]);
    // The server logs a request after its own command returned: those bytes belong to no call.
    server!.emit('GET / 200\n');
    const captured = (ran as { reference: unknown }).reference;
    const copied = await builder.call({ name: 'bash', operation: 'copy-output', reference: captured }, () => {});
    assert.equal(copied.status, 'success', JSON.stringify(copied));
    const receipt = JSON.parse(Buffer.from(copied.status === 'success' ? copied.data : '', 'base64').toString()) as { path: string };
    assert.equal(h.guest.files.get(receipt.path), 'listening on 3000\n');
    // The server the command left is still there for the next command, whose output is only its own.
    const next: string[] = [];
    const served = await builder.call({ name: 'bash', command: 'curl -s localhost:3000' }, data => next.push(data.toString()));
    assert.deepEqual([served.status, exitOf(served)], ['success', 0]);
    assert.deepEqual(next, ['ready\n']);
    server!.release();
  });

  test(`${adapter}: a declared timeout still ends with the process group of the guest ended and BASH_TIMEOUT_TERMINATED`, async t => {
    const h = await booted(t, adapter);
    const killed: string[] = [];
    h.guests.world.commands['npm test'] = async (_guest, run) => {
      run.emit('partial output\n');
      await run.killed;
      killed.push(run.user);
      return 0;
    };
    const builder = await h.invocation();
    const output: string[] = [];
    assert.deepEqual(await builder.call({ name: 'bash', command: 'npm test', timeout: 0.02 }, data => output.push(data.toString())), {
      status: 'failure',
      code: 'BASH_TIMEOUT_TERMINATED',
    });
    assert.deepEqual(killed, ['builder']);
    assert.equal(output.join(''), 'partial output\n');
  });

  test(`${adapter}: a call that already returned is not interrupted by the rotation, and a timeout longer than the boot is accepted`, async t => {
    const h = await booted(t, adapter);
    let background: (() => void) | undefined;
    h.guests.world.commands['build && node server.js &'] = (_guest, run) => {
      run.emit('built\n');
      background = run.hold();
      return 3;
    };
    h.guests.world.commands['git status'] = () => 0;
    const builder = await h.invocation();
    const ran = await builder.call({ name: 'bash', command: 'build && node server.js &' }, () => {});
    assert.deepEqual([ran.status, exitOf(ran)], ['success', 3]);
    // The call has its result: the rotation has nothing of it in flight, and the connection of the process it left stays open.
    assert.equal(h.tools.interruptCalls(builder.context.invocationId), 0);
    assert.equal(h.openConnections(), 1);
    // A timeout longer than what is left of the environment is neither refused nor shortened: the environment ends the call anyway.
    const accepted = await builder.call({ name: 'bash', command: 'git status', timeout: 2147483.647 }, () => {});
    assert.deepEqual([accepted.status, exitOf(accepted)], ['success', 0]);
    background!();
  });
  test(`${adapter}: a reviewer command that leaves a process in the background returns too, so a long read never leaves it waiting`, async t => {
    const h = await booted(t, adapter);
    let background: (() => void) | undefined;
    h.guests.world.commands['rg -n pattern'] = (_guest, run) => {
      run.emit('src/app.ts:12:pattern\n');
      background = run.hold();
      return 0;
    };
    const reviewer = await h.invocation({ role: 'standards', invocationId: 'reviewer-1' });
    const seen: string[] = [];
    const ran = await reviewer.call({ name: 'bash', command: 'rg -n pattern' }, data => seen.push(data.toString()));
    assert.deepEqual([ran.status, exitOf(ran)], ['success', 0]);
    assert.deepEqual(seen, ['src/app.ts:12:pattern\n']);
    background!();
  });
}

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ended, until } from '../runner/budget.js';
import { openControl, type ControlStatus, type ListView, type WorkView } from '../../src/control/index.js';
import { composeProductionAccess, composeRuntimeInventory } from '../../src/entrypoints/controller/composition.js';
import { installationTagKey, workTagKey } from '../../src/sandbox/index.js';
import { manualClock } from '../control/doubles.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { githubWorldServer, issue } from './github-world-fixture.js';
import { composeDaytonaCrashInstallation, daytonaEffective as effective, tip } from './crash-reconciliation-fixture.js';

// The crash scenario of `lambda-crash-reconciliation.test.ts` with the Daytona adapter: a REAL controller child process is SIGKILLed with a
// boot in progress, and its Sandbox keeps running in the organization with nobody. A NEW owner on the same root, storage and organization
// searches the Sandboxes by the installation label, confirms each with a direct read and reconciles. Substituted: the Daytona organization
// (fake, kept in a file so it outlives the killed process), the guest, the worker process and GitHub (gh world fixture). No Daytona call,
// no ssh/websocat, no model. Dublê não comprova fronteira substituída. The variations are `test/sandbox/daytona-runtime.test.ts`.
const pullRequestRule = { type: 'pull_request', ruleset_id: 1, ruleset_source_type: 'Repository', ruleset_source: 'acme/project' };
const key = 'dtn_' + 'test-key';

test("after a SIGKILL of the controller with a Daytona boot in progress, the next owner finds the installation's Sandboxes by label, Control stops the one left without a living Execution, the one nobody holds is deleted, and another installation's is never touched", async t => {
  const world = await githubWorldServer(t, {
    issues: [issue(3, { title: 'Factory smoke', body: 'Add docs/FACTORY_SMOKE.md.' })],
    pulls: [],
    refs: {},
    rulesets: { 1: { enforcement: 'active', current_user_can_bypass: 'never' } },
    comments: [],
    checks: {
      branches: { main: { sha: tip, protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: 'off', contexts: [] } } } },
      rules: { main: [pullRequestRule] },
      checkRuns: {},
      statuses: {},
      compare: {},
    },
  });
  await mkdir(join(world.root, 'credentials'), { recursive: true, mode: 0o700 });
  await writeFile(join(world.root, 'credentials', 'daytona-api-key'), key, { mode: 0o600 });
  const dir = await mkdtemp(join(tmpdir(), 'factory-daytona-crash-'));
  const accountFile = join(dir, 'daytona-organization.json'),
    storagePath = join(dir, 'control.sqlite');

  // The controller dies with its boot in progress.
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./crash-reconciliation-child.js', import.meta.url)), world.root, world.executable, accountFile, storagePath, 'daytona'],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: true },
  );
  let output = '';
  child.stdout!.on('data', (chunk: Buffer) => {
    output += chunk;
    if (output.includes('CUT')) child.kill('SIGKILL');
  });
  const exit = await ended(child, () => `waiting for the child controller to reach its boot (output so far: ${output || 'none'})`);
  assert.equal(exit.signal, 'SIGKILL', `child exited without crash: ${output}`);

  // What the dead controller left: one started Sandbox with the boot label. Beside it, a Sandbox of this installation no record holds
  // and another installation's.
  const left = daytonaAccountFake({}, { stateFile: accountFile });
  left.settle();
  const booted = left.account.sandboxes.filter(item => item.labels['software-factory-boot']);
  assert.deepEqual(
    booted.map(item => item.state),
    ['started'],
  );
  const survivor = booted[0]!;
  const workId = survivor.labels[workTagKey]!;
  const organization = left.service({ apiKey: key });
  const plant = async (labels: Record<string, string>) => {
    const created = await organization.createSandbox({
      image: survivor.image,
      region: survivor.region!,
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
  const orphan = await plant({ [installationTagKey]: 'acme', [workTagKey]: workId });
  const other = await plant({ [installationTagKey]: 'acme-2', [workTagKey]: 'theirs' });
  left.advance(10);
  left.persist();

  // The next owner: same root, same storage, same organization; nothing in memory survived.
  const next = await composeDaytonaCrashInstallation({ root: world.root, executable: world.executable, accountFile });
  const { runtimeInventory, unavailable } = await composeRuntimeInventory({ root: world.root, effective, daytona: next.daytona });
  assert.equal(unavailable, undefined);
  assert.equal(typeof runtimeInventory, 'object');
  if (typeof runtimeInventory !== 'object') return;
  assert.deepEqual(
    runtimeInventory.environments.map(item => [item.adapter, item.workId]),
    [['daytona', workId]],
  );
  assert.deepEqual(
    runtimeInventory.unknown.filter(item => item.startsWith('daytona/')),
    [],
  );
  const stateOf = (id: string) => next.fake.account.sandboxes.find(item => item.id === id)!.state;
  assert.deepEqual([stateOf(survivor.id), stateOf(orphan)], ['started', 'destroyed'], 'the inventory lists what a record holds; Control decides');

  const time = manualClock();
  const control = await openControl({
    storagePath,
    runtimeInventory,
    execution: next.ports,
    access: composeProductionAccess({ github: next.github, effective }),
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const before = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([before.dispatch, before.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED']);
  const stop = new AbortController();
  const running = control.run(stop.signal);
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const crashedOf = (work: WorkView | undefined) =>
    [...(work?.previousExecutions ?? []), ...(work?.execution ? [work.execution] : [])].find(execution => execution.recovery?.length);
  const work = await until(
    'the interrupted Execution is settled and its loss recorded',
    async () => {
      const value = ((await control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
      if (value && crashedOf(value) && value.losses?.length && value.bootLedger?.length) return value;
      if (time.isSleeping()) time.advance();
      return undefined;
    },
    10,
  );
  assert.equal(work.work_id, workId);

  // The Sandbox without a living Execution is deleted, and the end is Daytona's own answer: a direct read after the delete.
  assert.equal(stateOf(survivor.id), 'destroyed');
  const operations = next.fake.calls.filter(call => call.input === survivor.id).map(call => call.operation);
  assert.ok(operations.lastIndexOf('sandbox') > operations.indexOf('deleteSandbox'), 'cessation was read from Daytona after the request');
  const crashed = crashedOf(work)!;
  const recovery = crashed.recovery![0]!;
  assert.deepEqual(
    [recovery.trigger, recovery.cessation.result, recovery.cessation.basis, recovery.cessation.boot],
    ['boot', 'confirmed', 'sandbox-stop', crashed.dispatch.boot],
  );
  assert.deepEqual(
    [crashed.adapter, crashed.state, crashed.end?.code, crashed.end?.cessation, crashed.slot.held],
    ['daytona', 'ended', 'CONTROLLER_CRASH', 'confirmed', false],
  );
  const boot = JSON.parse(
    await readFile(join(world.root, 'daytona', 'works', crashed.dispatch.environment!, 'boots', crashed.dispatch.boot!, 'boot.json'), 'utf8'),
  ) as { phase: string; sandboxId: string; end: { reason: string } };
  assert.deepEqual([boot.phase, boot.sandboxId, boot.end.reason], ['ended', survivor.id, 'loss']);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end]),
    [[crashed.dispatch.boot, 'loss']],
  );
  const inventories = await readdir(join(world.root, 'daytona', 'reconciliations'));
  assert.equal(inventories.length, 1);
  const inventory = JSON.parse(await readFile(join(world.root, 'daytona', 'reconciliations', inventories[0]!), 'utf8')) as {
    sandboxes: { sandboxId: string; action: string; cessation: string }[];
  };
  assert.deepEqual(
    inventory.sandboxes.map(item => [item.sandboxId, item.action, item.cessation]),
    [
      [survivor.id, 'listed', 'not-requested'],
      [orphan, 'deleted', 'confirmed'],
    ],
  );

  // The composed execution ports expose the adapter reconciliation in probe mode: with nothing of the installation running
  // unaccounted it proves the absence and touches nothing (another installation's Sandbox is never read or named).
  next.fake.calls.length = 0;
  const probed = await next.ports.reconcile?.({ adapter: 'daytona', workIds: [] });
  assert.equal(probed?.status, 'probed');
  if (probed?.status === 'probed') assert.deepEqual([typeof probed.at, probed.proven, probed.closed], ['string', true, []]);
  assert.equal(
    next.fake.calls.some(call => call.operation === 'deleteSandbox'),
    false,
    'the probe never deletes a Sandbox',
  );

  // The other installation's Sandbox was never touched, read or named.
  assert.equal(stateOf(other), 'started');
  assert.equal(
    next.fake.calls.some(call => JSON.stringify(call.input ?? null).includes(other)),
    false,
  );
  assert.equal(JSON.stringify(inventory).includes(other), false);

  stop.abort();
  await running;
});

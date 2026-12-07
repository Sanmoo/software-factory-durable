import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cleanupImages,
  createSandbox,
  reconcileRuntime,
  retiredAdapterActivity,
  sandboxAdapters,
  type BootRef,
  type EnvironmentRef,
} from '../../src/sandbox/index.js';
import { accountClock, lambdaAccountFake } from './lambda-service-fake.js';
import { lambdaGuestFake, pinnedFactoryDirectory, testGuestAgentSource } from './lambda-guest-fake.js';

// Every operation of the Sandbox module goes to the adapter it names: the port of an adapter, the activity of a retired one, its part of
// the controller start and its image cleanup. ADR 0017: only `lambda` exists, over the in-memory account. No AWS call, no VM.
const workId = 'adapter-dispatch-work';
const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
const cleanup = { workId, workDisposition: 'cancelled', confirmed: true, evidencePreserved: true };
const portOperations = [
  'workerOwnerEndpoint',
  'boots',
  'bootRecord',
  'usage',
  'environmentBuilds',
  'openChannel',
  'serveTools',
  'awaitEnvironmentEnd',
  'interruptCalls',
  'channelReport',
  'executeTool',
  'observeProposal',
  'preservationGate',
  'checkpoint',
  'verifyPreservedSource',
  'exportEvidence',
  'remove',
  'stop',
  'start',
  'observe',
  'prepare',
  'validate',
];

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-adapter-dispatch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('each adapter answers every operation of the module through its own implementation', async t => {
  const root = await scratch(t);
  for (const adapter of sandboxAdapters) {
    const sandbox = createSandbox({ root, adapter });
    assert.deepEqual(Object.keys(sandbox).sort(), [...portOperations].sort(), adapter);
    // Nothing of the adapter is in this installation: its storage never held the Work, no boot of it runs, and a configuration that is
    // not its profile is neither reconciled nor cleaned.
    assert.equal((await sandbox.remove({ environment, cleanup })).status, 'success', adapter);
    assert.deepEqual(await retiredAdapterActivity(root, adapter), [], adapter);
    assert.deepEqual(await reconcileRuntime({ adapter, root, configuration: undefined }), { status: 'not-applicable' }, adapter);
    assert.equal(await cleanupImages({ adapter, root, configuration: undefined, confirm: false }), null, adapter);
  }
});

test("a port's operations on an environment reach its adapter's storage, whichever port of the adapter started the boot", async t => {
  const root = await scratch(t);
  const fake = lambdaAccountFake();
  const guest = lambdaGuestFake(fake);
  const commit = '1'.repeat(40);
  guest.world.origins['https://github.com/acme/shop.git'] = { commits: [commit], token: 'ghs_builderTokenOfThisExecution' };
  const clock = accountClock(fake);
  const port = () =>
    createSandbox({
      root,
      adapter: 'lambda',
      lambdaService: fake.service,
      lambdaAgent: testGuestAgentSource,
      lambdaTransport: guest.transport,
      lambdaBootClock: clock,
      lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
    });
  const configuration = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
  const starting = port();
  assert.equal((await starting.prepare({ workId, configuration, environment: pinnedFactoryDirectory() })).status, 'success');
  const started = await starting.start({
    environment,
    configuration,
    checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: 'ghs_builderTokenOfThisExecution' } },
  });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;

  const other = port();
  assert.equal((await other.observe({ environment, boot })).condition, 'active');
  assert.deepEqual(
    (await other.boots({ environment })).map(record => record.boot),
    [boot],
  );
  assert.deepEqual(await retiredAdapterActivity(root, 'lambda'), [environment]);
  assert.equal((await other.stop({ environment, boot, reason: 'end' })).cessationConfirmed, true);
  assert.deepEqual(await retiredAdapterActivity(root, 'lambda'), []);
});

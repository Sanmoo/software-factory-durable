import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSandbox, removeFromEveryAdapter, retiredAdapterActivity, type BootRef, type EnvironmentRef } from '../../src/sandbox/index.js';
import { accountClock, lambdaAccountFake } from './lambda-service-fake.js';
import { lambdaGuestFake, testGuestAgentSource } from './lambda-guest-fake.js';

const workId = 'remove-work';
const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
const cleanup = { workId, workDisposition: 'cancelled', confirmed: true, evidencePreserved: true };
const absent = (path: string) =>
  lstat(path).then(
    () => false,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );

test('Sandbox.remove rejects missing cleanup authorization before any resource effect', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-remove-'));
  try {
    const sandbox = createSandbox({ root });
    assert.ok('remove' in sandbox && typeof sandbox.remove === 'function');
    assert.deepEqual(await sandbox.remove({ environment, cleanup: { confirmed: false } }), {
      status: 'failure',
      code: 'CLEANUP_NOT_AUTHORIZED',
      resources: (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({
        resource,
        status: resource === 'runtime' ? 'refused' : 'absent',
      })),
    });
    assert.deepEqual(await readdir(root), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** The Work's environment in the Lambda adapter's storage (its boot ended or still running). */
async function lambdaEnvironment(root: string) {
  const fake = lambdaAccountFake();
  const guest = lambdaGuestFake(fake);
  const remote = 'https://github.com/acme/shop.git';
  const commit = '1'.repeat(40);
  guest.world.origins[remote] = { commits: [commit], token: 'ghs_builderTokenOfThisExecution' };
  const clock = accountClock(fake);
  const sandbox = createSandbox({
    root,
    adapter: 'lambda',
    lambdaService: fake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: guest.transport,
    lambdaBootClock: clock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
  });
  const configuration = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
  const pinned = {
    path: '.factory/environment.yaml',
    commit: 'c'.repeat(40),
    sha256: 'd'.repeat(64),
    repository: 'acme/shop',
    repositoryId: 42,
    declaration: { schemaVersion: 1 as const, apk: [], images: [] },
  };
  const prepared = await sandbox.prepare({ workId, configuration, environment: pinned });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  assert.equal((prepared as { environment: string }).environment, environment, 'the Work environment ref');
  const started = await sandbox.start({
    environment,
    configuration,
    checkout: { repository: 'acme/shop', commit, branch: 'factory/work-1', credential: { token: 'ghs_builderTokenOfThisExecution' } },
  });
  assert.equal(started.status, 'success', JSON.stringify(started));
  const boot = (started as { boot: BootRef }).boot;
  return { sandbox, stop: () => sandbox.stop({ environment, boot, reason: 'end' }) };
}

test('#464: the Limpeza through every adapter removes the Work environment from the one that held it; the others answer absent', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-remove-'));
  const other = await mkdtemp(join(tmpdir(), 'factory-remove-other-'));
  t.after(() => Promise.all([rm(root, { recursive: true, force: true }), rm(other, { recursive: true, force: true })]));
  const lambda = await lambdaEnvironment(root);
  assert.equal((await lambda.stop()).cessationConfirmed, true);
  assert.equal(await absent(join(root, 'lambda', 'works', environment, 'image.json')), false, 'left behind until the Limpeza');

  const result = await removeFromEveryAdapter([createSandbox({ root: other }), lambda.sandbox], { environment, cleanup });
  assert.equal(result.status, 'success', JSON.stringify(result));
  // No host tree and no boot owner here, so no runtime directory: the removal is the image record.
  assert.ok(
    result.resources.every(item => item.status === 'absent'),
    JSON.stringify(result.resources),
  );
  assert.equal(await absent(join(root, 'lambda', 'works', environment, 'image.json')), true);
});

test('#464: an adapter that never held the Work answers its removal as absent, so the Limpeza through every adapter concludes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-remove-absent-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await createSandbox({ root, adapter: 'lambda' }).remove({ environment, cleanup }), {
    status: 'success',
    resources: (['disk', 'workspace', 'artifacts', 'runtime'] as const).map(resource => ({ resource, status: 'absent' })),
  });
});

test('#464: a retired adapter keeps the start refused while a boot of it may run', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-remove-retired-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const lambda = await lambdaEnvironment(root);
  assert.deepEqual(await retiredAdapterActivity(root, 'lambda'), [environment], 'a Lambda boot record that has not ended');
  await lambda.stop();
  assert.deepEqual(await retiredAdapterActivity(root, 'lambda'), []);
});

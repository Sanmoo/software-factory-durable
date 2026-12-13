import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { main } from '../../src/entrypoints/cli.js';
import { cleanupImages, imageCleanupExitCode, imageCleanupText } from '../../src/entrypoints/image-cleanup.js';
import { createSandbox, type EnvironmentRef } from '../../src/sandbox/index.js';
import { lambdaGuestFake, pinnedFactoryDirectory, testGuestAgentSource } from '../sandbox/lambda-guest-fake.js';
import { accountClock, lambdaAccountFake } from '../sandbox/lambda-service-fake.js';
import { daytonaAccountFake } from '../sandbox/daytona-service-fake.js';
import { lizardAccountFake, lizardPlan, settleLizardBuild } from '../sandbox/lizard-service-fake.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// v2 ticket 15: `factory cleanup-images`, composed in-process over the in-memory accounts (the CLI itself would run `aws` and the Daytona SDK).
const configuration = (sandbox: string) => `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - ${sandbox}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
`;
const lambda = { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory', installation: 'acme' };
const pinned = pinnedFactoryDirectory();
const workId = '0b0f6a52-6f5c-4d0e-9a53-0d6f3f7c1a01';

async function installed(t: { after(fn: () => unknown): void }, sandbox: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-image-cleanup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, configuration(sandbox), { mode: 0o600 });
  return root;
}
async function captured(run: () => Promise<number>) {
  const lines: string[] = [];
  const log = console.log,
    error = console.error;
  console.log = (text: string) => {
    lines.push(text);
  };
  console.error = (text: string) => {
    lines.push(text);
  };
  try {
    return { code: await run(), output: lines.join('\n') };
  } finally {
    console.log = log;
    console.error = error;
  }
}

test("cleanup-images shows the plan, refuses an image a Work still holds, and deletes it only with the confirmation once the Work's environment was removed", async t => {
  const root = await installed(t, '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory, installation: acme}');
  const fake = lambdaAccountFake();
  const clock = accountClock(fake);
  const sandbox = createSandbox({
    root,
    adapter: 'lambda',
    lambdaService: fake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: lambdaGuestFake(fake).transport,
    lambdaBootClock: clock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: clock.sleep },
  });
  const prepared = await sandbox.prepare({ workId, configuration: lambda, environment: pinned });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const name = fake.account.images[0]!.name;
  const run = (options: { image?: string; confirm: boolean }) => cleanupImages(root, { ...options, lambdaService: fake.service });

  const plan = await run({ confirm: false });
  assert.deepEqual(
    [plan.status, imageCleanupExitCode(plan), plan.images.map(image => [image.imageName, image.decision, image.works])],
    ['planned', 0, [[name, 'in-use', [workId]]]],
  );
  assert.match(imageCleanupText(plan), new RegExp(`^Plan \\(nothing was changed.*\\n${name}: in-use \\(lambda, CREATED; Works ${workId}\\)$`));
  const refused = await run({ image: name, confirm: true });
  assert.deepEqual([refused.status, refused.code, imageCleanupExitCode(refused)], ['refused', 'IMAGE_IN_USE', 1]);
  assert.equal(fake.account.images.length, 1);

  assert.equal(
    (
      await sandbox.remove({
        environment: (prepared as { environment: EnvironmentRef }).environment,
        cleanup: { workId, workDisposition: 'delivered', confirmed: true, evidencePreserved: true },
      })
    ).status,
    'success',
  );
  assert.equal(fake.account.images.length, 1, "removing the Work's environment does not delete the image");
  const cleaned = await run({ image: name, confirm: true });
  assert.deepEqual([cleaned.status, imageCleanupExitCode(cleaned), cleaned.images.map(image => image.outcome)], ['cleaned', 0, ['removed']]);
  assert.deepEqual(fake.account.images, []);
});

test("with both adapters configured, cleanup-images joins the Lambda and Daytona answers, each image naming its adapter, and a named image is the one adapter's that has it", async t => {
  const root = await installed(
    t,
    '{adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory, installation: acme}\n  - {adapter: daytona, concurrency: 1, schemaVersion: 1, installation: acme, apiKeyFile: credentials/daytona-api-key}',
  );
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'daytona-api-key'), 'dtn_' + 'test-key', { mode: 0o600 });
  const lambdaFake = lambdaAccountFake();
  const lambdaClock = accountClock(lambdaFake);
  const lambdaSandbox = createSandbox({
    root,
    adapter: 'lambda',
    lambdaService: lambdaFake.service,
    lambdaAgent: testGuestAgentSource,
    lambdaTransport: lambdaGuestFake(lambdaFake).transport,
    lambdaBootClock: lambdaClock,
    lambdaImageWait: { intervalSeconds: 10, maxSeconds: 900, sleep: lambdaClock.sleep },
  });
  assert.equal((await lambdaSandbox.prepare({ workId, configuration: lambda, environment: pinned })).status, 'success');
  const met = { exitCode: 0, output: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
  const daytonaFake = daytonaAccountFake({ commands: { '/opt/factory/factory-agent': met } });
  const daytonaClock = { now: () => daytonaFake.account.clock.now, sleep: async (milliseconds: number) => daytonaFake.advance(milliseconds / 1000) };
  const daytonaSandbox = createSandbox({
    root,
    adapter: 'daytona',
    daytonaService: daytonaFake.service,
    daytonaAgent: testGuestAgentSource,
    daytonaImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, ...daytonaClock },
  });
  const daytonaWork = '7c2f4f0e-3a51-4a8b-9a53-0d6f3f7c1a02';
  const daytona = { adapter: 'daytona', schemaVersion: 1, installation: 'acme', apiKeyFile: 'credentials/daytona-api-key' };
  const prepared = await daytonaSandbox.prepare({ workId: daytonaWork, configuration: daytona, environment: pinned });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const lambdaName = lambdaFake.account.images[0]!.name;
  const daytonaName = daytonaFake.account.images[0]!.name;
  const run = (options: { image?: string; confirm: boolean }) =>
    cleanupImages(root, { ...options, lambdaService: lambdaFake.service, daytonaService: daytonaFake.service });

  const plan = await run({ confirm: false });
  assert.deepEqual(
    [plan.status, plan.images.map(image => [image.adapter, image.imageName, image.decision, image.works])],
    [
      'planned',
      [
        ['lambda', lambdaName, 'in-use', [workId]],
        ['daytona', daytonaName, 'in-use', [daytonaWork]],
      ],
    ],
  );
  assert.match(imageCleanupText(plan), new RegExp(`\\n${daytonaName}: in-use \\(daytona, ready; Works ${daytonaWork}\\)`));
  const refused = await run({ image: daytonaName, confirm: true });
  assert.deepEqual([refused.status, refused.code, refused.images.map(image => image.adapter)], ['refused', 'IMAGE_IN_USE', ['daytona']]);

  const cleanup = { workId: daytonaWork, workDisposition: 'delivered' as const, confirmed: true as const, evidencePreserved: true as const };
  assert.equal((await daytonaSandbox.remove({ environment: (prepared as { environment: EnvironmentRef }).environment, cleanup })).status, 'success');
  const cleaned = await run({ image: daytonaName, confirm: true });
  assert.deepEqual(
    [cleaned.status, imageCleanupExitCode(cleaned), cleaned.images.map(image => [image.adapter, image.outcome])],
    ['cleaned', 0, [['daytona', 'removed']]],
  );
  assert.deepEqual([daytonaFake.account.images, lambdaFake.account.images.length], [[], 1]);
  assert.deepEqual((await run({ image: daytonaName, confirm: true })).code, 'IMAGE_NOT_FOUND');
});

test('cleanup-images is refused where the configuration names the Gondolin adapter, and the CLI validates its arguments before anything runs', async t => {
  const root = await installed(t, '{adapter: gondolin, concurrency: 1, schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}');
  const report = await cleanupImages(root, {
    confirm: true,
    lambdaService: () => {
      throw new Error('no account is reached');
    },
  });
  assert.deepEqual([report.status, report.code, imageCleanupExitCode(report)], ['refused', 'CONFIGURATION_INVALID', 2]);
  const viaCli = await captured(() => main(['cleanup-images', '--yes', '--json', '--root', root]));
  assert.deepEqual([viaCli.code, (JSON.parse(viaCli.output) as { code: string }).code], [2, 'CONFIGURATION_INVALID']);
  for (const args of [
    ['cleanup-images', 'not-an-image-name'],
    ['cleanup-images', '--yes', '--yes'],
    ['cleanup-images', `factory-acme-${'a'.repeat(32)}`, 'extra'],
  ]) {
    const invalid = await captured(() => main([...args, '--root', root]));
    assert.deepEqual([invalid.code, (JSON.parse(invalid.output) as { code: string }).code], [2, 'INVALID_ARGUMENTS'], args.join(' '));
  }
});

test("with the Lizard adapter configured, cleanup-images plans the installation's snapshot, refuses the one a Work holds and deletes it once the Work's environment was removed", async t => {
  const root = await installed(
    t,
    '{adapter: lizard, concurrency: 1, schemaVersion: 1, installation: acme, apiKeyFile: credentials/lizard-api-key, projectId: proj_acme}',
  );
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'lizard-api-key'), ['liz', 'test-key'].join('_'), { mode: 0o600 });
  const met = { exitCode: 0, stdout: JSON.stringify({ contract: 'met', root: '/', items: [{ id: 'git', status: 'ok' }] }) };
  const fake = lizardAccountFake({ plan: lizardPlan('pro'), commands: { chroot: met } });
  const clock = {
    now: () => fake.account.clock.now,
    sleep: async (milliseconds: number) => {
      fake.advance(milliseconds / 1000);
      settleLizardBuild(fake);
      await new Promise(resolve => setImmediate(resolve));
    },
  };
  const sandbox = createSandbox({
    root,
    adapter: 'lizard',
    lizardService: fake.service,
    lizardAgent: testGuestAgentSource,
    lizardImageWait: { intervalSeconds: 10, buildTimeoutSeconds: 1800, snapshotTimeoutSeconds: 1800, ...clock },
  });
  const lizard = {
    adapter: 'lizard',
    schemaVersion: 1,
    installation: 'acme',
    apiKeyFile: 'credentials/lizard-api-key',
    projectId: 'proj_acme',
    region: 'us-east-1',
    size: 'small',
  };
  const prepared = await sandbox.prepare({ workId, configuration: lizard, environment: pinned });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  const name = fake.account.snapshots[0]!.name;
  const run = (options: { image?: string; confirm: boolean }) => cleanupImages(root, { ...options, lizardService: fake.service });

  const plan = await run({ confirm: false });
  assert.deepEqual(
    [plan.status, imageCleanupExitCode(plan), plan.images.map(image => [image.adapter, image.imageName, image.decision, image.works])],
    ['planned', 0, [['lizard', name, 'in-use', [workId]]]],
  );
  assert.ok(imageCleanupText(plan).split('\n').includes(`${name}: in-use (lizard, ready; Works ${workId})`), imageCleanupText(plan));
  const refused = await run({ image: name, confirm: true });
  assert.deepEqual([refused.status, refused.code, imageCleanupExitCode(refused)], ['refused', 'IMAGE_IN_USE', 1]);
  assert.equal(fake.account.snapshots.length, 1);

  assert.equal(
    (
      await sandbox.remove({
        environment: (prepared as { environment: EnvironmentRef }).environment,
        cleanup: { workId, workDisposition: 'delivered', confirmed: true, evidencePreserved: true },
      })
    ).status,
    'success',
  );
  assert.equal(fake.account.snapshots.length, 1, "removing the Work's environment does not delete the snapshot");
  const cleaned = await run({ image: name, confirm: true });
  assert.deepEqual(
    [cleaned.status, imageCleanupExitCode(cleaned), cleaned.images.map(image => [image.adapter, image.outcome])],
    ['cleaned', 0, [['lizard', 'removed']]],
  );
  assert.deepEqual(fake.account.snapshots, []);
});

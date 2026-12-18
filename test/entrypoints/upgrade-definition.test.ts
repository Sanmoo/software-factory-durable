import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { chmod, copyFile, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { upgrade, type UpgradeReport } from '../../src/entrypoints/controller/upgrade.js';
import { readFactoryDefinitionTip } from '../../src/entrypoints/controller/factory-definition-tip.js';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { storageWithPendingQuestion } from '../control/upgrade-fixture.js';
import { configuration, installation } from './upgrade-fixture.js';
import { migrated } from './configuration.fixture.js';
import { githubWorld } from './github-world-fixture.js';

// I-local: the real upgrade logic (as upgrade.test.ts) on an installation whose Factory definition comes from its repository: the applied
// copy in the root and the tip of the branch read through the GitHub double. The target release is this checkout: a definition "in the
// schema the target reads" is a valid factory.yaml here, and the previous schema is one this checkout refuses.

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const definitionRepository = { name: 'acme/factory-definition', id: 9, installation: 7 };
const [applied, tip] = ['1'.repeat(40), '2'.repeat(40)];
const valid = migrated(configuration).definition;
/** The schema the current release kept in its copy, which the target no longer reads. */
const previousSchema = valid.replace('schemaVersion: 1', 'schemaVersion: 0');
/** A schema the target does not read yet. */
const laterSchema = valid.replace('schemaVersion: 1', 'schemaVersion: 2');
const blocked = (result: UpgradeReport) => result.checks.filter(item => item.status === 'blocked').map(item => item.id);
const definitionOf = (result: UpgradeReport) => result.checks.find(item => item.id === 'upgrade:definition')!;

async function definitionInstallation(
  t: Parameters<typeof githubWorld>[0],
  { copy, tipText, ...options }: { copy: string; tipText: string } & Parameters<typeof installation>[0],
) {
  const fixture = await installation(options);
  t.after(() => rm(fixture.root, { recursive: true, force: true }));
  const gh = await githubWorld(
    t,
    { issues: [], pulls: [], repositories: [definitionRepository], refs: { main: tip }, definitionFiles: { [tip]: tipText } },
    'world',
    { inProcess: true },
  );
  await copyFile(join(gh.root, 'credentials/app.pem'), join(fixture.root, 'credentials/app.pem'));
  const config = migrated(configuration).installation.replace('credentials/github-app.pem', 'credentials/app.pem').replace('appId: 123', 'appId: 1');
  await writeFile(join(fixture.root, 'config.yaml'), `${config}definition: {repository: acme/factory-definition, branch: main, installationId: 7}\n`, {
    mode: 0o600,
  });
  // With a repository, the local factory.yaml is not read.
  await rm(join(fixture.root, 'factory.yaml'));
  const copyPath = join(fixture.root, 'factory.applied.json');
  await writeFile(copyPath, JSON.stringify({ repository: 'acme/factory-definition', branch: 'main', commit: applied, text: copy }), { mode: 0o600 });
  const context = {
    ...fixture.context,
    factoryDefinitionTip: ((app, source) =>
      readFactoryDefinitionTip(createGitHubAccess({ root: fixture.root, gh: gh.gh!, ...app }), source)) satisfies NonNullable<
      (typeof fixture.context)['factoryDefinitionTip']
    >,
  };
  /** The copy, the branch and every write the upgrade could make to GitHub. */
  const untouched = async () => ({
    copy: await readFile(copyPath, 'utf8'),
    writes: (await gh.trace()).filter(
      entry => entry.credential === 'installation' && entry.method !== 'GET' && !entry.endpoint.includes('/installation/token'),
    ),
  });
  return { ...fixture, gh, context, copyPath, untouched };
}

test('upgrade check names the applied copy and the branch tip, each with its commit and valid for the target; apply writes neither', async t => {
  const { context, root, target, untouched } = await definitionInstallation(t, { copy: valid, tipText: valid });
  const before = await untouched();
  const checked = await upgrade(context, 'check');
  assert.equal(checked.code, 'UPGRADE_COMPATIBLE', JSON.stringify(checked.checks));
  const ids = checked.checks.map(item => item.id);
  assert.equal(ids.indexOf('upgrade:definition'), ids.indexOf('upgrade:configuration') + 1);
  const definition = definitionOf(checked);
  assert.equal(definition.status, 'ok');
  assert.match(definition.message, new RegExp(`tip ${tip} of acme/factory-definition@main is valid for release mvp-33\\.1`));
  assert.match(definition.message, new RegExp(`applied copy ${applied} is valid for release mvp-33\\.1`));
  assert.equal((await upgrade(context, 'apply')).code, 'UPGRADE_COMPLETED');
  assert.equal(sha(await readFile(join(root, 'factory'))), target.manifest.launcher.sha256);
  assert.deepEqual(await untouched(), { ...before, writes: [] }, 'the copy is byte for byte, and nothing was written to GitHub');
});

test('a tip in the schema the target reads permits the upgrade, while the copy the current release keeps is in the previous one', async t => {
  const { context, untouched } = await definitionInstallation(t, { copy: previousSchema, tipText: valid });
  const before = await untouched();
  const checked = await upgrade(context, 'check');
  assert.deepEqual([checked.code, blocked(checked)], ['UPGRADE_COMPATIBLE', []], JSON.stringify(checked.checks));
  const definition = definitionOf(checked);
  assert.equal(definition.status, 'ok');
  assert.match(definition.message, new RegExp(`applied copy ${applied} is invalid for release mvp-33\\.1: FACTORY_DEFINITION_SCHEMA_VERSION_NOT_1`));
  assert.match(definition.message, new RegExp(`release mvp-33\\.1 will run the tip ${tip}`));
  assert.equal((await upgrade(context, 'apply')).code, 'UPGRADE_COMPLETED');
  assert.deepEqual(await untouched(), { ...before, writes: [] }, 'the target applies the tip when it starts, not the upgrade');
});

test('a tip invalid for the target is named with its commit and errors; the target runs the valid copy, so the upgrade goes on', async t => {
  const { context } = await definitionInstallation(t, { copy: valid, tipText: laterSchema });
  const checked = await upgrade(context, 'check');
  assert.deepEqual([checked.code, blocked(checked)], ['UPGRADE_COMPATIBLE', []]);
  const definition = definitionOf(checked);
  assert.equal(definition.status, 'unverified');
  assert.match(
    definition.message,
    new RegExp(`tip ${tip} of acme/factory-definition@main is invalid for release mvp-33\\.1: FACTORY_DEFINITION_SCHEMA_VERSION_NOT_1`),
  );
  assert.match(definition.message, new RegExp(`release mvp-33\\.1 will run the applied copy ${applied}`));
});

test('when the definition the target would run is invalid for it, the upgrade is refused with the reason and the next step, and nothing changes', async t => {
  const { context, gh, root, previous, untouched } = await definitionInstallation(t, { copy: previousSchema, tipText: laterSchema });
  const before = await untouched();
  for (const command of ['check', 'apply'] as const) {
    const refused = await upgrade(context, command);
    assert.equal(refused.code, 'UPGRADE_INCOMPATIBLE');
    assert.ok(blocked(refused).includes('upgrade:definition'));
    const definition = definitionOf(refused);
    assert.match(definition.message, new RegExp(`tip ${tip} .*invalid.*applied copy ${applied} is invalid`));
    assert.match(definition.nextStep, /merge into acme\/factory-definition@main a factory\.yaml valid for release mvp-33\.1/i);
    assert.match(definition.nextStep, /factory definition validate/);
  }
  await gh.update(world => {
    world.transportFailures = ['/git/matching-refs'];
  });
  const unread = definitionOf(await upgrade(context, 'check'));
  assert.equal(unread.status, 'blocked');
  assert.match(unread.message, /tip of acme\/factory-definition@main was not read \(GITHUB_TRANSPORT_UNAVAILABLE\)/);
  assert.equal(sha(await readFile(join(root, 'factory'))), previous.manifest.launcher.sha256, 'never selected');
  assert.deepEqual(await untouched(), { ...before, writes: [] });
});

test('upgrade rollback pre-checks the applied copy against the schemas the previous release declares, changing nothing when refused', async t => {
  for (const [previousDefinitionSchema, code] of [
    [[0], 'ROLLBACK_DEFINITION_INCOMPATIBLE'],
    [null, 'ROLLBACK_DEFINITION_UNVERIFIABLE'],
    [[0, 1], 'UPGRADE_ROLLED_BACK'],
  ] as const) {
    const { context, root, target, untouched } = await definitionInstallation(t, {
      copy: valid,
      tipText: valid,
      previousStorage: true,
      previousDefinitionSchema: previousDefinitionSchema && [...previousDefinitionSchema],
    });
    await storageWithPendingQuestion(context.storagePath);
    await chmod(context.storagePath, 0o600);
    assert.equal((await upgrade(context, 'apply')).code, 'UPGRADE_COMPLETED');
    const before = await untouched();
    const rolled = await upgrade(context, 'rollback');
    assert.equal(rolled.code, code, JSON.stringify(rolled.checks));
    assert.deepEqual(await untouched(), { ...before, writes: [] });
    if (code === 'UPGRADE_ROLLED_BACK') continue;
    assert.deepEqual(blocked(rolled), ['rollback:definition']);
    assert.match(rolled.checks.find(item => item.id === 'rollback:definition')!.message, new RegExp(`applied copy .*commit ${applied}`));
    assert.equal(sha(await readFile(join(root, 'factory'))), target.manifest.launcher.sha256, 'still the target');
  }
});

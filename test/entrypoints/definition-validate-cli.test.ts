import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runMain } from './cli-main.fixture.js';
import { configuration, migrated, writeCredentialFiles, writeMigratedConfiguration } from './configuration.fixture.js';

// `factory definition validate <file>`: the installation's own validator over a factory.yaml the Operator is about to merge.
const { definition } = migrated(configuration);
const cited = definition.replace('model: builder-model', 'model: builder-model\n    credentialFile: credentials/model.json');

async function installation(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), 'factory-definition-validate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, configuration, { mode: 0o600 });
  const candidate = await mkdtemp(join(tmpdir(), 'factory-definition-candidate-'));
  t.after(() => rm(candidate, { recursive: true, force: true }));
  return { root, file: join(candidate, 'factory.yaml') };
}
/** Every file under `root` with its content, to show a command changed nothing. */
async function tree(root: string) {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
  return Object.fromEntries(await Promise.all(files.sort().map(async file => [file, await readFile(file, 'utf8')])));
}

test('a valid factory.yaml is valid for this Release and this Installation, in text and with --json, and nothing changes', async t => {
  const { root, file } = await installation(t);
  await writeCredentialFiles(root, 'model.json');
  await writeFile(file, cited);
  const before = await tree(root);

  const text = await runMain(['definition', 'validate', file, '--root', root]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /^FACTORY_DEFINITION_VALID: .*valid for this Release and this Installation/);

  const json = await runMain(['definition', 'validate', file, '--root', root, '--json']);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { code: 'FACTORY_DEFINITION_VALID', file, root });
  assert.deepEqual(await tree(root), before, 'the installation is left as it was');
});

test('an invalid factory.yaml exits 2 with the code and path of each error, never a value', async t => {
  const { root, file } = await installation(t);
  await writeFile(file, cited.replace('model: spec-model', 'model: spec-model\n    secret: ghp_' + 'a'.repeat(36)));

  const json = await runMain(['definition', 'validate', file, '--root', root, '--json']);
  assert.equal(json.code, 2);
  assert.deepEqual(JSON.parse(json.stdout), {
    code: 'FACTORY_DEFINITION_INVALID',
    file,
    root,
    errors: [{ file, code: 'CONFIGURATION_INVALID', path: 'modelProfiles.spec' }],
  });

  await writeFile(file, cited);
  const text = await runMain(['definition', 'validate', file, '--root', root]);
  assert.equal(text.code, 2);
  assert.equal(text.stdout, `FACTORY_DEFINITION_INVALID: ${file}\nCREDENTIAL_FILE_MISSING: ${file} modelProfiles.builder.credentialFile`);
  assert.doesNotMatch(json.stdout + text.stdout, /ghp_|credentials\/model\.json/);
});

test('a missing file, one that is not regular or not plain YAML is unreadable', async t => {
  const { root, file } = await installation(t);
  const unreadable = async () => {
    const result = await runMain(['definition', 'validate', file, '--root', root, '--json']);
    assert.equal(result.code, 2);
    assert.deepEqual(JSON.parse(result.stdout).errors, [{ code: 'FACTORY_DEFINITION_UNREADABLE', path: file }]);
  };
  await unreadable();
  await symlink(join(root, 'factory.yaml'), file);
  await unreadable();
  await rm(file);
  await writeFile(file, 'schemaVersion: 1\nmodels: {builder: [\n');
  await unreadable();
});

test('definition takes only `validate <file>` and its --root and --json', async () => {
  for (const args of [['definition'], ['definition', 'validate'], ['definition', 'apply', 'factory.yaml'], ['definition', 'validate', 'f', '--yes']]) {
    const result = await runMain(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.equal(JSON.parse(result.stderr).code, 'INVALID_ARGUMENTS');
  }
});

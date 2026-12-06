import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { controllerPaths } from '../../../src/platform/host/index.js';

// The canonical paths every start derives the controller lock and storage from. The lock as a process (flock, exit codes):
// test/entrypoints/controller-ownership.test.ts.
async function installation(parent: string, name: string): Promise<string> {
  const root = join(parent, name);
  for (const directory of ['data', 'run', 'environments']) await mkdir(join(root, directory), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'data/control.sqlite'), '', { mode: 0o600 });
  return root;
}

test('canonical-root aliases resolve to the same lock and storage', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'factory-paths-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await installation(parent, 'installation');
  await symlink(root, join(parent, 'alias'));
  const expected = {
    root,
    storagePath: join(root, 'data/control.sqlite'),
    lockPath: join(root, 'data/control.lock'),
    endpoint: join(root, 'run/control.sock'),
  };
  for (const path of [root, join(parent, 'alias'), join(root, '..', 'installation')]) assert.deepEqual(await controllerPaths(path), expected, path);
});

test('a symlink or hardlink alias of another installation storage cannot name a second storage', async t => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), 'factory-paths-')));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await installation(parent, 'installation');
  const alternate = await installation(parent, 'alternate');
  const aliased = join(alternate, 'data/control.sqlite');
  for (const alias of [symlink, link]) {
    await rm(aliased);
    await alias(join(root, 'data/control.sqlite'), aliased);
    await assert.rejects(controllerPaths(alternate), { message: 'UNSAFE_CONTROL_PATH', path: 'data/control.sqlite' });
  }
});

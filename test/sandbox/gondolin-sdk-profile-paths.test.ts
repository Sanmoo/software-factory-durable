import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, link, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gondolinSdkProfile, prepareDevelopmentGondolinSdk } from '../../src/sandbox/gondolin-sdk-profile.js';

// The path refusals that come before any distribution byte is read: no copy of the pinned Gondolin package is needed.
async function project(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'gdpp-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('a linked, shared or aliased dependency path is refused before anything is read or created', async () => {
  await project(async root => {
    await mkdir(join(root, 'elsewhere'));
    await symlink(join(root, 'elsewhere'), join(root, 'node_modules'));
    await assert.rejects(prepareDevelopmentGondolinSdk(root), /GONDOLIN_UNSAFE_PATH/);
  });
  await project(async root => {
    await mkdir(join(root, 'node_modules'));
    await chmod(join(root, 'node_modules'), 0o777);
    await assert.rejects(prepareDevelopmentGondolinSdk(root), /GONDOLIN_UNSAFE_PATH/);
  });
  await project(async root => {
    await mkdir(join(root, 'node_modules/@earendil-works'), { recursive: true });
    await symlink(join(root, 'elsewhere'), join(root, 'node_modules/@earendil-works/gondolin'));
    await mkdir(join(root, 'elsewhere'));
    await assert.rejects(prepareDevelopmentGondolinSdk(root), /GONDOLIN_UNSAFE_PATH/);
  });
  await project(async root => {
    await mkdir(join(root, 'node_modules/@earendil-works/gondolin'), { recursive: true });
    await writeFile(join(root, 'lock-original.json'), '{}');
    await link(join(root, 'lock-original.json'), join(root, 'package-lock.json'));
    await assert.rejects(prepareDevelopmentGondolinSdk(root), /GONDOLIN_UNSAFE_PATH/);
    assert.deepEqual(await readdir(root), ['lock-original.json', 'node_modules', 'package-lock.json'], `no ${gondolinSdkProfile.directory} is created`);
  });
});

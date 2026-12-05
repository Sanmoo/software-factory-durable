import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, cp, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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

const runner = '@earendil-works/gondolin-krun-runner-linux-x64';
const linuxX64 = { os: 'linux', cpu: 'x64' };
const linuxArm64 = { os: 'linux', cpu: 'arm64' };

/**
 * The pins and the metadata of the installed dependencies, without the distribution: preparation gets past the dependency checks
 * exactly when they pass, and then stops at the distribution inventory (GONDOLIN_TREE_SHAPE), which needs the full copy.
 */
async function pinned(run: (root: string) => Promise<void>) {
  await project(async root => {
    await mkdir(join(root, 'node_modules/@earendil-works/gondolin'), { recursive: true });
    await cp('node_modules/@earendil-works/gondolin/package.json', join(root, 'node_modules/@earendil-works/gondolin/package.json'));
    for (const name of ['cbor2', 'ssh2', 'undici', runner]) {
      // The native runner is installed only where npm installs it (linux/x64 here): the project mirrors this host.
      if (
        !(await stat(join('node_modules', name)).then(
          () => true,
          () => false,
        ))
      )
        continue;
      await mkdir(dirname(join(root, 'node_modules', name, 'package.json')), { recursive: true });
      await cp(join('node_modules', name, 'package.json'), join(root, 'node_modules', name, 'package.json'));
    }
    await cp('package-lock.json', join(root, 'package-lock.json'));
    await mkdir(join(root, 'docs/evidence'), { recursive: true });
    await cp('docs/evidence/gondolin-sdk-v1', join(root, 'docs/evidence/gondolin-sdk-v1'), { recursive: true });
    await mkdir(join(root, '.scratch'));
    await run(root);
    assert.equal(await stat(join(root, gondolinSdkProfile.directory)).catch(() => 'absent'), 'absent', 'nothing is prepared');
  });
}

test('the native runner is required only where npm installs it: another platform prepares without it, the same platform refuses', async () => {
  await pinned(async root => {
    await rm(join(root, 'node_modules', runner), { recursive: true, force: true });
    await assert.rejects(prepareDevelopmentGondolinSdk(root, { platform: linuxX64 }), /GONDOLIN_DEPENDENCY_MISSING/);
    for (const platform of [linuxArm64, { os: 'darwin', cpu: 'x64' }, { os: 'win32', cpu: 'arm64' }])
      await assert.rejects(
        prepareDevelopmentGondolinSdk(root, { platform }),
        /GONDOLIN_TREE_SHAPE/,
        `${platform.os}/${platform.cpu} passes the dependency checks`,
      );
  });
});

test('nothing but the platform-gated runner may be missing, and what is installed or locked stays pinned', async () => {
  await pinned(async root => {
    await rm(join(root, 'node_modules', runner), { recursive: true, force: true });
    const lock = join(root, 'package-lock.json');
    const original = await readFile(lock, 'utf8');
    const entry = /("node_modules\/@earendil-works\/gondolin-krun-runner-linux-x64": \{[^}]*?)("integrity": ")[^"]+/;
    await writeFile(lock, original.replace(entry, '$1$2sha512-WRONG'));
    await assert.rejects(prepareDevelopmentGondolinSdk(root, { platform: linuxArm64 }), /GONDOLIN_DEPENDENCY_PIN/, 'the lock still pins what is not installed');
    await writeFile(lock, original.replace(/("node_modules\/@earendil-works\/gondolin-krun-runner-linux-x64": \{[^}]*?)"optional": true,\s*/, '$1'));
    await assert.rejects(
      prepareDevelopmentGondolinSdk(root, { platform: linuxArm64 }),
      /GONDOLIN_DEPENDENCY_MISSING/,
      'only an optional package may be missing',
    );
    await writeFile(lock, original);

    await rm(join(root, 'node_modules/cbor2'), { recursive: true });
    await assert.rejects(
      prepareDevelopmentGondolinSdk(root, { platform: linuxArm64 }),
      /GONDOLIN_DEPENDENCY_MISSING/,
      'a dependency without a platform gate is always required',
    );
    await mkdir(join(root, 'node_modules/cbor2'));
    await writeFile(join(root, 'node_modules/cbor2/package.json'), '{"name":"cbor2","version":"2.4.1"}');
    await assert.rejects(
      prepareDevelopmentGondolinSdk(root, { platform: linuxArm64 }),
      /GONDOLIN_DEPENDENCY_PIN/,
      'an installed dependency is checked against its pin',
    );
  });
});

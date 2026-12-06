import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  guestAssetsRequirement,
  inspectRelease,
  nodeSupported,
  productionProfile,
  releaseLauncher,
  releaseManifestName,
  verifyReleaseTree,
} from '../../src/entrypoints/release.js';
import { inventoryTree } from '../../src/entrypoints/release-build.js';

// The release verification a launcher runs before storage, over a small synthetic release tree (no build, no extraction).
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const id = 'r-synthetic';

/**
 * `<root>/releases/<id>` with a manifest, the launcher selecting it and, unless `assetless`, pinned guest assets. `legacy` writes the entry
 * lists an older release still carries.
 */
async function installation(root: string, { assetless = false, legacy = false, minimum = process.versions.node } = {}) {
  const application = join(root, 'releases', id);
  await mkdir(join(application, 'dist'), { recursive: true });
  await writeFile(join(application, 'dist', 'cli.js'), 'export {};\n');
  const guestManifest = '{"guest":"fixture"}\n';
  const guest = join(root, 'assets', 'guest', sha(guestManifest));
  await mkdir(join(root, 'assets'), { mode: 0o700 });
  await chmod(join(root, 'releases'), 0o700);
  if (!assetless) {
    await mkdir(guest, { recursive: true });
    await writeFile(join(guest, 'manifest.json'), guestManifest);
    await writeFile(join(guest, 'rootfs.ext4'), 'rootfs fixture\n');
  }
  const launcher = releaseLauncher(id);
  await writeFile(join(root, 'factory'), launcher, { mode: 0o755 });
  const manifest = {
    schemaVersion: 1,
    kind: 'software-factory-release',
    release: id,
    builtAt: '2026-12-01T00:00:00.000Z',
    node: { version: minimum, major: Number(minimum.split('.')[0]), minimum },
    launcher: { path: 'factory', sha256: sha(launcher) },
    ...(assetless
      ? {}
      : {
          guestAssets: {
            path: `assets/guest/${sha(guestManifest)}`,
            manifestSha256: sha(guestManifest),
            ...(legacy ? { files: await inventoryTree(guest) } : {}),
          },
        }),
    production: { id: productionProfile.id },
    qualification: { status: 'unqualified', statement: 'Synthetic release, never qualified.' },
    metadata: {},
    ...(legacy ? { files: await inventoryTree(application) } : {}),
  };
  await writeFile(join(application, releaseManifestName), JSON.stringify(manifest));
  return { application, guest };
}

async function workspace(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'release-verify-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const statuses = (checks: { id: string; status: string }[]) => Object.fromEntries(checks.map(check => [check.id, check.status]));

test('a release at its own root reports its manifest, location, selection, private directories and guest asset pin', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const inspected = await inspectRelease(root, application);
    assert.deepEqual(statuses(inspected.checks), {
      'release:manifest': 'ok',
      'release:location': 'ok',
      'release:selected': 'ok',
      'release:node': 'ok',
      'permissions:releases': 'ok',
      'permissions:assets': 'ok',
      'release:assets': 'ok',
      'release:qualification': 'unverified',
    });
    assert.equal(inspected.release?.release, id);
    const manifest = inspected.checks.find(check => check.id === 'release:manifest')!.message;
    assert.match(manifest, new RegExp(`^Release ${id}, manifest ${inspected.release!.manifestSha256}\\.`));
    assert.doesNotMatch(manifest, /match|intact|verified/, 'never claims the content was checked');
    assert.deepEqual(guestAssetsRequirement(inspected, true), [], 'a release with guest assets serves the gondolin adapter');
  });
});

test('a changed distributed file or guest asset blocks nothing; a missing or invalid manifest blocks the release before anything else', async () => {
  await workspace(async root => {
    const { application, guest } = await installation(root);
    await writeFile(join(application, 'dist', 'cli.js'), 'export {}; \n');
    await writeFile(join(application, 'dist', 'extra.js'), 'export {};\n');
    await writeFile(join(guest, 'rootfs.ext4'), 'rootfs fixturE\n');
    const changed = statuses((await inspectRelease(root, application)).checks);
    assert.deepEqual([changed['release:manifest'], changed['release:assets']], ['ok', 'ok']);
    await writeFile(join(application, releaseManifestName), '{"schemaVersion":1}');
    assert.deepEqual(await verifyReleaseTree(application), { kind: 'invalid', code: 'RELEASE_MANIFEST_INVALID' });
    const invalid = await inspectRelease(root, application);
    assert.deepEqual(statuses(invalid.checks), { 'release:manifest': 'blocked' });
    assert.match(invalid.checks[0]!.message, /^RELEASE_MANIFEST_INVALID;/);
    assert.equal(invalid.release, null);
    await rm(join(application, releaseManifestName));
    assert.match((await inspectRelease(root, application)).checks[0]!.message, /^RELEASE_MANIFEST_MISSING;/);
  });
});

test('a manifest of an older release, with its entry lists, is recognized and the lists are ignored', async () => {
  await workspace(async root => {
    const { application } = await installation(root, { legacy: true });
    await writeFile(join(application, 'dist', 'cli.js'), 'export {}; \n');
    const inspected = await inspectRelease(root, application);
    assert.equal(statuses(inspected.checks)['release:manifest'], 'ok');
    assert.equal(inspected.release?.release, id);
    assert.equal(inspected.release?.guestAssets?.manifestSha256, inspected.manifest?.guestAssets?.manifestSha256);
  });
});

test('a release serves only its own root: a foreign root, a launcher that selects nothing and shared directories are blocked', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const foreign = join(root, 'other');
    await mkdir(foreign);
    assert.deepEqual(statuses((await inspectRelease(foreign, application)).checks), {
      'release:manifest': 'ok',
      'release:location': 'blocked',
      'release:selected': 'blocked',
      'release:node': 'ok',
      'permissions:releases': 'blocked',
      'permissions:assets': 'blocked',
      'release:assets': 'ok',
      'release:qualification': 'unverified',
    });
    await writeFile(join(root, 'factory'), releaseLauncher('another-release'));
    await chmod(join(root, 'assets'), 0o755);
    const own = statuses((await inspectRelease(root, application)).checks);
    assert.deepEqual([own['release:location'], own['release:selected'], own['permissions:assets']], ['ok', 'blocked', 'blocked']);
  });
});

test('release:assets names the pin of the guest assets a release distributes; a release without them serves only the lambda adapter', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const assets = (await inspectRelease(root, application)).checks.find(check => check.id === 'release:assets');
    assert.match(assets?.message ?? '', /^This release distributes guest assets assets\/guest\/([0-9a-f]{64}) \(manifest \1\)\.$/);
  });
  await workspace(async root => {
    const { application } = await installation(root, { assetless: true });
    const inspected = await inspectRelease(root, application);
    const own = statuses(inspected.checks);
    assert.deepEqual([own['release:assets'], own['permissions:assets']], ['ok', 'ok'], 'an empty private assets directory verifies');
    assert.match(inspected.checks.find(check => check.id === 'release:assets')!.message, /distributes no guest assets/);
    assert.equal(inspected.release?.guestAssets, null);
    assert.equal(inspected.guestAssets, undefined, 'no guest asset pin reaches the composition');
    assert.deepEqual(guestAssetsRequirement(inspected, false), []);
    const required = guestAssetsRequirement(inspected, true);
    assert.deepEqual(statuses(required), { 'release:assets-required': 'blocked' });
    assert.match(required[0]!.message, /^RELEASE_GUEST_ASSETS_ABSENT: release r-synthetic distributes no guest assets/);
  });
});

test('a Node runs a release from the declared minimum up, within the declared major', () => {
  const range = { major: 24, minimum: '24.21.0' };
  assert.deepEqual(
    ['24.21.0', '24.21.1', '24.22.0', '24.20.9', '24.9.0', '25.0.0', '23.99.0'].map(version => nodeSupported(version, range)),
    [true, true, true, false, false, false, false],
  );
});

test('release:node blocks a running Node below the declared minimum and names the version found and the range required', async () => {
  await workspace(async root => {
    const [major] = process.versions.node.split('.');
    const { application } = await installation(root, { minimum: `${major}.999.0` });
    const node = (await inspectRelease(root, application)).checks.find(check => check.id === 'release:node')!;
    assert.equal(node.status, 'blocked');
    assert.equal(
      node.message,
      `RELEASE_NODE_UNSUPPORTED: Node ${process.versions.node} is running; the release requires Node >= ${major}.999.0 < ${Number(major) + 1}.`,
    );
  });
});

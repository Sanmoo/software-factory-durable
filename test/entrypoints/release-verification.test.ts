import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  guestAssetsRequirement,
  inspectRelease,
  inventoryTree,
  productionProfile,
  releaseLauncher,
  releaseManifestName,
  verifyReleaseTree,
} from '../../src/entrypoints/release.js';

// The release verification a launcher runs before storage, over a small synthetic release tree (no build, no extraction, no private Node).
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const id = 'r-synthetic';
const privateNode = 'not a node\n';

/** `<root>/releases/<id>` with a manifest pinning its own bytes, the launcher selecting it and, unless `assetless`, pinned guest assets. */
async function installation(root: string, { assetless = false } = {}) {
  const application = join(root, 'releases', id);
  await mkdir(join(application, 'node', 'bin'), { recursive: true });
  await mkdir(join(application, 'dist'));
  await writeFile(join(application, 'node', 'bin', 'node'), privateNode, { mode: 0o755 });
  await writeFile(join(application, 'node', 'LICENSE'), 'license\n');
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
    node: { version: '24.21.0', path: 'node/bin/node', sha256: sha(privateNode), license: 'node/LICENSE' },
    launcher: { path: 'factory', sha256: sha(launcher) },
    ...(assetless
      ? {}
      : { guestAssets: { path: `assets/guest/${sha(guestManifest)}`, manifestSha256: sha(guestManifest), files: await inventoryTree(guest) } }),
    production: { id: productionProfile.id },
    qualification: { status: 'unqualified', statement: 'Synthetic release, never qualified.' },
    metadata: {},
    files: await inventoryTree(application),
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

test('an intact release at its own root verifies every distributed byte, its location, selection, private directories and guest assets', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const inspected = await inspectRelease(root, application);
    assert.deepEqual(statuses(inspected.checks), {
      'release:integrity': 'ok',
      'release:location': 'ok',
      'release:selected': 'ok',
      // The test runs on the host Node, never the release's private one.
      'release:node': 'blocked',
      'permissions:releases': 'ok',
      'permissions:assets': 'ok',
      'release:assets': 'ok',
      'release:qualification': 'unverified',
    });
    assert.equal(inspected.release?.release, id);
    assert.deepEqual(guestAssetsRequirement(inspected, true), [], 'a release with guest assets serves the gondolin adapter');
  });
});

test('a changed distributed byte or a missing manifest blocks the release before anything else is checked', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    await writeFile(join(application, 'dist', 'cli.js'), 'export {}; \n');
    assert.deepEqual(await verifyReleaseTree(application), { kind: 'invalid', code: 'RELEASE_INTEGRITY_MISMATCH', path: 'dist/cli.js' });
    const changed = await inspectRelease(root, application);
    assert.deepEqual(statuses(changed.checks), { 'release:integrity': 'blocked' });
    assert.match(changed.checks[0]!.message, /^RELEASE_INTEGRITY_MISMATCH at dist\/cli\.js;/);
    assert.equal(changed.release, null);
    await rm(join(application, releaseManifestName));
    assert.match((await inspectRelease(root, application)).checks[0]!.message, /^RELEASE_MANIFEST_MISSING;/);
  });
});

test('a release serves only its own root: a foreign root, a launcher that selects nothing and shared directories are blocked', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const foreign = join(root, 'other');
    await mkdir(foreign);
    assert.deepEqual(statuses((await inspectRelease(foreign, application)).checks), {
      'release:integrity': 'ok',
      'release:location': 'blocked',
      'release:selected': 'blocked',
      'release:node': 'blocked',
      'permissions:releases': 'blocked',
      'permissions:assets': 'blocked',
      'release:assets': 'blocked',
      'release:qualification': 'unverified',
    });
    await writeFile(join(root, 'factory'), releaseLauncher('another-release'));
    await chmod(join(root, 'assets'), 0o755);
    const own = statuses((await inspectRelease(root, application)).checks);
    assert.deepEqual([own['release:location'], own['release:selected'], own['permissions:assets']], ['ok', 'blocked', 'blocked']);
  });
});

test('a changed guest asset blocks the release by its path; a release without guest assets serves only the lambda adapter', async () => {
  await workspace(async root => {
    const { application, guest } = await installation(root);
    await writeFile(join(guest, 'rootfs.ext4'), 'rootfs fixturE\n');
    const assets = (await inspectRelease(root, application)).checks.find(check => check.id === 'release:assets');
    assert.equal(assets?.status, 'blocked');
    assert.match(assets?.message ?? '', /^RELEASE_INTEGRITY_MISMATCH at assets\/guest\/[0-9a-f]{64}\/rootfs\.ext4$/);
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

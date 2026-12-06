import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectRelease, nodeSupported, productionProfile, releaseLauncher, releaseManifestName, verifyReleaseTree } from '../../src/entrypoints/release.js';
import { inventoryTree } from '../../src/entrypoints/release-build.js';

// The release verification a launcher runs before storage, over a small synthetic release tree (no build, no extraction).
const sha = (bytes: string) => createHash('sha256').update(bytes).digest('hex');
const id = 'r-synthetic';

/**
 * `<root>/releases/<id>` with a manifest and the launcher selecting it. `legacy` writes what an older release still carries: the entry
 * lists and the pin of the guest assets it distributed.
 */
async function installation(root: string, { legacy = false, minimum = process.versions.node } = {}) {
  const application = join(root, 'releases', id);
  await mkdir(join(application, 'dist'), { recursive: true });
  await writeFile(join(application, 'dist', 'cli.js'), 'export {};\n');
  await chmod(join(root, 'releases'), 0o700);
  const guestSha256 = sha('{"guest":"fixture"}\n');
  const launcher = releaseLauncher(id);
  await writeFile(join(root, 'factory'), launcher, { mode: 0o755 });
  const manifest = {
    schemaVersion: 1,
    kind: 'software-factory-release',
    release: id,
    builtAt: '2026-12-01T00:00:00.000Z',
    node: { version: minimum, major: Number(minimum.split('.')[0]), minimum },
    launcher: { path: 'factory', sha256: sha(launcher) },
    ...(legacy ? { guestAssets: { path: `assets/guest/${guestSha256}`, manifestSha256: guestSha256, files: [] } } : {}),
    production: { id: productionProfile.id },
    qualification: { status: 'unqualified', statement: 'Synthetic release, never qualified.' },
    metadata: {},
    ...(legacy ? { files: await inventoryTree(application) } : {}),
  };
  await writeFile(join(application, releaseManifestName), JSON.stringify(manifest));
  return { application };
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

test('a release at its own root reports its manifest, location, selection, Node and private releases directory, and no guest assets', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    const inspected = await inspectRelease(root, application);
    assert.deepEqual(statuses(inspected.checks), {
      'release:manifest': 'ok',
      'release:location': 'ok',
      'release:selected': 'ok',
      'release:node': 'ok',
      'permissions:releases': 'ok',
      'release:qualification': 'unverified',
    });
    assert.equal(inspected.release?.release, id);
    const manifest = inspected.checks.find(check => check.id === 'release:manifest')!.message;
    assert.match(manifest, new RegExp(`^Release ${id}, manifest ${inspected.release!.manifestSha256}\\.`));
    assert.doesNotMatch(manifest, /match|intact|verified/, 'never claims the content was checked');
  });
});

test('a changed distributed file blocks nothing; a missing or invalid manifest blocks the release before anything else', async () => {
  await workspace(async root => {
    const { application } = await installation(root);
    await writeFile(join(application, 'dist', 'cli.js'), 'export {}; \n');
    await writeFile(join(application, 'dist', 'extra.js'), 'export {};\n');
    assert.equal(statuses((await inspectRelease(root, application)).checks)['release:manifest'], 'ok');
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

test('a manifest of an older release, with its entry lists and guest asset pin, is recognized and both are ignored', async () => {
  await workspace(async root => {
    const { application } = await installation(root, { legacy: true });
    await writeFile(join(application, 'dist', 'cli.js'), 'export {}; \n');
    const inspected = await inspectRelease(root, application);
    assert.equal(statuses(inspected.checks)['release:manifest'], 'ok');
    assert.equal(inspected.release?.release, id);
    assert.deepEqual(
      Object.keys(statuses(inspected.checks)).filter(check => /assets/.test(check)),
      [],
    );
    assert.equal('guestAssets' in inspected || 'guestAssets' in inspected.release!, false, 'no guest asset pin reaches doctor or the composition');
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
      'release:qualification': 'unverified',
    });
    await writeFile(join(root, 'factory'), releaseLauncher('another-release'));
    await chmod(join(root, 'releases'), 0o755);
    const own = statuses((await inspectRelease(root, application)).checks);
    assert.deepEqual([own['release:location'], own['release:selected'], own['permissions:releases']], ['ok', 'blocked', 'blocked']);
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

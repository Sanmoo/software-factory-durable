import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseReleaseManifest, productionProfile, releaseLauncher } from '../../src/entrypoints/release.js';
import { inventoryTree } from '../../src/entrypoints/release-build.js';
import type { UpgradeContext } from '../../src/entrypoints/controller/upgrade.js';
import { controlStorageCompatibility } from '../../src/contracts/index.js';
import { configurationSchemaVersion } from '../../src/entrypoints/configuration.js';

// I-local fixture (ticket 33): an installation root with SMALL synthetic release trees whose manifests are real (recognized by the real
// verifyReleaseTree) and real launchers pinned by them; synthetic guest assets pinned by hash. The trees carry no
// runnable code: the upgrade logic runs in this process as the target. Not evidence of a built release (see release33-qualification).
export const assetsSha256 = '9bf9e4c0a3af47bc92a350509f4ddfe7de3d319b5b63ca42a2939ad73b6ef80f';
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export const configuration = `schemaVersion: 4
models:
  builder: { provider: openai, model: gpt-6-luna }
  standards: { provider: openai, model: gpt-6-luna }
  spec: { provider: openai, model: gpt-6-luna }
  triager: { provider: openai, model: gpt-6-luna }
githubApp: { appId: 123, privateKeyFile: credentials/github-app.pem }
sandboxes:
  - { adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme }
repositories: []
ticketSources: []
`;

/**
 * Storage declarations of releases: `current` = this checkout's; `formatTwo` = every release before the Jira origin (format 2, migrates 1);
 * `formatThree` = every release that knows the Jira origin and no Triage (format 3, migrates 1 and 2); `formatFour` = every release that
 * knows Triage and a single Sandbox adapter (format 4, migrates 1 to 3).
 */
export const storageDeclarations = {
  current: { format: controlStorageCompatibility.format, migratesFrom: [...controlStorageCompatibility.migratesFrom] },
  formatTwo: { format: 2, migratesFrom: [1] },
  formatThree: { format: 3, migratesFrom: [1, 2] },
  formatFour: { format: 4, migratesFrom: [1, 2, 3] },
};
export type StorageDeclaration = false | { format: number; migratesFrom: number[] };
/**
 * A release tree `releases/<id>` with a valid manifest; `storage` false omits the storage declaration (a release operating format 1 only), by
 * default this checkout's. `configurationSchema` null omits the configuration declaration; by default this checkout's. `legacyFiles` writes the
 * entry lists an older release still carries; `legacyPi`, the patched Pi SDK profile it ran (before ADR 0017) and its fields in the manifest.
 */
/** The patched Pi SDK profile a release before ADR 0017 ran and recorded in its manifest. */
const legacyPiProfile = { id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3', version: '1.5.2', resultSHA256: 'b'.repeat(64) };
export async function fakeRelease(
  root: string,
  id: string,
  options: { storage?: StorageDeclaration; skillPack?: string; configurationSchema?: number | number[] | null; legacyFiles?: boolean; legacyPi?: boolean } = {},
) {
  const directory = join(root, 'releases', id);
  await mkdir(join(directory, 'dist'), { recursive: true, mode: 0o700 });
  await writeFile(join(directory, 'dist', 'marker.txt'), `release ${id}\n`, { mode: 0o644 });
  const assets = join(root, 'assets', 'guest', assetsSha256);
  const launcher = releaseLauncher(id);
  const manifest = {
    schemaVersion: 1,
    kind: 'software-factory-release',
    release: id,
    builtAt: '2026-11-14T00:00:00.000Z',
    node: { version: process.versions.node, major: Number(process.versions.node.split('.')[0]), minimum: process.versions.node },
    launcher: { path: 'factory', sha256: sha(launcher) },
    guestAssets: { path: `assets/guest/${assetsSha256}`, manifestSha256: assetsSha256, ...(options.legacyFiles ? { files: await inventoryTree(assets) } : {}) },
    production: {
      id: productionProfile.id,
      sdkProfileId: options.legacyPi ? legacyPiProfile.id : productionProfile.sdkProfileId,
      builder: { skillPack: options.skillPack ?? 'factory-skills-v5' },
    },
    qualification: { status: 'unqualified', statement: 'synthetic' },
    metadata: {
      protocol: { version: 1 },
      ...(options.configurationSchema === null ? {} : { formats: { configuration: options.configurationSchema ?? [configurationSchemaVersion] } }),
      ...(options.storage === false ? {} : { storage: options.storage ?? storageDeclarations.current }),
      ...(options.legacyPi ? { pi: { codingAgent: { version: '1.5.2', profile: legacyPiProfile, profileSha256: 'a'.repeat(64) } } } : {}),
    },
    ...(options.legacyFiles ? { files: await inventoryTree(directory) } : {}),
  };
  const bytes = JSON.stringify(manifest) + '\n';
  await writeFile(join(directory, 'release-manifest.json'), bytes, { mode: 0o644 });
  const parsed = parseReleaseManifest(bytes);
  if (!parsed) throw new Error('FIXTURE_MANIFEST_INVALID');
  return { directory, launcher, ...parsed };
}

/**
 * Root with `previous` selected by its launcher and `target` extracted next to it (not selected). `previousStorage`: false (default) = a pre-33
 * release; true = a release operating this checkout's format; or an explicit declaration (e.g. `storageDeclarations.formatTwo`).
 */
export async function installation(
  options: { previousStorage?: boolean | StorageDeclaration; previousConfigurationSchema?: number | number[] | null; configuration?: string } = {},
) {
  const root = await mkdtemp(join(tmpdir(), 'factory-upgrade-'));
  for (const name of ['releases', 'assets', 'credentials', 'data', 'environments', 'run']) await mkdir(join(root, name), { mode: 0o700 });
  const assets = join(root, 'assets', 'guest', assetsSha256);
  await mkdir(assets, { recursive: true, mode: 0o700 });
  await writeFile(join(assets, 'manifest.json'), await readFile('test/sandbox/asset-manifest.fixture.json'), { mode: 0o644 });
  for (const [name, text] of [
    ['vmlinuz-virt', 'kernel fixture\n'],
    ['initramfs.cpio.lz4', 'initramfs fixture\n'],
    ['rootfs.ext4', 'rootfs fixture\n'],
  ] as const) {
    await writeFile(join(assets, name), text, { mode: 0o644 });
  }
  await writeFile(join(root, 'config.yaml'), options.configuration ?? configuration, { mode: 0o600 });
  const storage = options.previousStorage === true ? storageDeclarations.current : (options.previousStorage ?? false);
  const previous = await fakeRelease(root, 'mvp-32.1', {
    storage,
    skillPack: 'factory-skills-v4',
    // The selected release of an existing installation is older: its manifest still lists its entries and the patched Pi SDK it ran.
    legacyFiles: true,
    legacyPi: true,
    ...(options.previousConfigurationSchema === undefined ? {} : { configurationSchema: options.previousConfigurationSchema }),
  });
  await writeFile(join(root, 'factory'), previous.launcher, { mode: 0o755 });
  const target = await fakeRelease(root, 'mvp-33.1');
  const context: UpgradeContext = {
    root,
    storagePath: join(root, 'data', 'control.sqlite'),
    target: {
      directory: target.directory,
      manifest: target.manifest,
      manifestSha256: target.manifestSha256,
      checks: [],
      guestAssets: { directory: assets, manifestSha256: assetsSha256 },
    },
  };
  return { root, previous, target, context, assets };
}

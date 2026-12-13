import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildRelease } from '../../src/entrypoints/release-build.js';
import { productionSkillPack } from '../../src/entrypoints/controller/composition.js';
import { factorySkillPackIds } from '../../src/contracts/skill-pack.js';
import { claudeCodeExecutable } from '../../src/workers/index.js';
import { builtRelease, check, id, sha, type Check } from './release-fixture.js';

// I-local: artifact layout/manifest pins, a changed or mis-extracted release that still runs, and a foreign-root or manifestless one that fails.
let work: string, output: string, root: string, report: Awaited<ReturnType<typeof buildRelease>>, factory: Awaited<ReturnType<typeof builtRelease>>['factory'];
before(async () => ({ work, output, root, report, factory } = await builtRelease()));
after(async () => {
  if (work) await rm(work, { recursive: true, force: true });
});

test('build: one exclusive archive with checksum and manifest declaring the Node range and pinning SDK/skill packs/tooling, and no guest assets, Gondolin SDK, Node nor anything of development', async () => {
  assert.deepEqual((await readdir(output)).sort(), [
    'build-report.json',
    'release-manifest.json',
    `software-factory-${id}.tar`,
    `software-factory-${id}.tar.sha256`,
  ]);
  assert.equal(await readFile(join(output, `${report.archive}.sha256`), 'utf8'), `${sha(await readFile(join(output, report.archive)))}  ${report.archive}\n`);
  await assert.rejects(buildRelease({ release: id, output }), /RELEASE_OUTPUT_EXISTS/);
  const listing = spawnSync('tar', ['-tf', join(output, report.archive)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .stdout.trim()
    .split('\n');
  assert.ok(
    listing.every(path => path === 'factory' || path.startsWith(`releases/`)),
    'only launcher and release: no guest assets',
  );
  assert.ok(listing.includes(`releases/${id}/dist/src/entrypoints/cli.js`));
  assert.ok(!listing.some(path => path.startsWith(`releases/${id}/node/`)), 'the release carries no Node');
  for (const pack of factorySkillPackIds) assert.ok(listing.includes(`releases/${id}/assets/skill-pack/${pack}/manifest.json`), pack);
  // v2 ticket 02 (V2-31): the release carries the Lambda account template and the Operator's instructions for it.
  assert.ok(listing.includes(`releases/${id}/assets/lambda/account-template.yaml`) && listing.includes(`releases/${id}/docs/lambda-installation.md`));
  // The Operator's instructions for a Daytona entry and for a Lizard entry travel with the release too.
  assert.ok(listing.includes(`releases/${id}/docs/daytona-installation.md`));
  assert.ok(listing.includes(`releases/${id}/docs/lizard-installation.md`));
  // The MIT notice travels with every copy of the Factory, the release included.
  assert.ok(listing.includes(`releases/${id}/LICENSE`));
  const license = spawnSync('tar', ['-xOf', join(output, report.archive), `releases/${id}/LICENSE`], { encoding: 'utf8' }).stdout;
  assert.match(license, /^MIT License\n\nCopyright \(c\) 2026 Samuel Santos\n/);
  // The third-party notices travel next to it.
  assert.ok(listing.includes(`releases/${id}/THIRD-PARTY-NOTICES`));
  const release = listing.filter(path => path.startsWith(`releases/${id}/`)).map(path => path.slice(`releases/${id}/`.length));
  // Development instruments are absent; type-only packages stay only where an upstream runtime package declares them (lockfile closure).
  for (const forbidden of [
    /^dist\/test\//,
    /^dist\/.*\.(ts|map)$/,
    /^src\//,
    /^node_modules\/(typescript|eslint|dependency-cruiser|@typescript-eslint|@types\/(?!node\/|retry\/|ws\/)[^/]+)/,
    /^test\//,
    /^\.scratch\/factory-development-sdk/,
    // Nothing of Gondolin: its package, its SDK profile and the guest profile its assets were built from.
    /^node_modules\/@earendil-works\/gondolin/,
    /^\.scratch\/factory-development-gondolin/,
    /^provenance\//,
  ]) {
    assert.ok(!release.some(path => forbidden.test(path)), String(forbidden));
  }
  // The Pi ships as installed, with the link its aliases reach it through (ADR 0017).
  assert.ok(release.includes('node_modules/@earendil-works/pi-coding-agent/dist/index.js'));
  assert.ok(release.includes('pi-sdk'));
  // The pinned Claude Code binary ships at the path Workers resolves, and the extracted copy runs as the same version.
  const claudeCode = relative(process.cwd(), claudeCodeExecutable());
  assert.ok(release.includes(claudeCode), claudeCode);
  const version = (directory: string) => spawnSync(join(directory, claudeCode), ['--version'], { encoding: 'utf8' }).stdout;
  assert.match(version(join(root, 'releases', id)), /\(Claude Code\)/);
  assert.equal(version(join(root, 'releases', id)), version(process.cwd()));
  const manifest = JSON.parse(await readFile(join(root, 'releases', id, 'release-manifest.json'), 'utf8'));
  // Every shipped package has its section, and the Claude Agent SDK's says it follows Anthropic's Commercial Terms.
  const sections = (await readFile(join(root, 'releases', id, 'THIRD-PARTY-NOTICES'), 'utf8')).split(`\n${'='.repeat(80)}\n`);
  const section = (item: { name: string; version: string; path: string }) =>
    sections.find(text => text.startsWith(`\n${item.name} ${item.version}\nPath: ${item.path}\n`));
  for (const item of manifest.metadata.runtime.packages) assert.ok(section(item), `${item.name} ${item.version}`);
  const sdk = manifest.metadata.runtime.packages.find((item: { name: string }) => item.name === '@anthropic-ai/claude-agent-sdk');
  assert.match(section(sdk) ?? '', /proprietary software of Anthropic PBC[\s\S]*Anthropic's Commercial Terms of Service/);
  assert.equal(await readFile(join(output, 'release-manifest.json'), 'utf8'), await readFile(join(root, 'releases', id, 'release-manifest.json'), 'utf8'));
  assert.equal(sha(await readFile(join(output, 'release-manifest.json'))), report.manifestSha256);
  // Identity and pins only: no entry lists, no guest asset pin.
  assert.deepEqual([manifest.files, manifest.guestAssets], [undefined, undefined]);
  assert.deepEqual(manifest.node, { version: '24.21.0', major: 24, minimum: '24.21.0' });
  // The Factory's static binary ships for each Sandbox architecture, pinned by its hash.
  for (const platform of ['linux-amd64', 'linux-arm64']) {
    const pin = manifest.agent[platform];
    assert.equal(pin.path, `agent/${platform}/factory-agent`);
    assert.equal(pin.sha256, sha(await readFile(join(root, 'releases', id, pin.path))), platform);
  }
  const { metadata } = manifest;
  // The release manifests the real version of the package, copied from package.json instead of a placeholder, and ships it.
  const project = JSON.parse(await readFile('package.json', 'utf8')) as { name: string; version: string; private: boolean };
  assert.equal(project.version, '0.1.0');
  assert.equal(project.private, true, 'nothing is published to npm');
  assert.deepEqual([metadata.source.project, metadata.source.version], [project.name, project.version]);
  const shippedPackage = JSON.parse(await readFile(join(root, 'releases', id, 'package.json'), 'utf8')) as { version: string; private: boolean };
  assert.deepEqual([shippedPackage.version, shippedPackage.private], [project.version, true]);
  // The SQLite that runs is the host Node's: the release declares none (the running storage records it).
  assert.deepEqual([metadata.sqlite, metadata.node.versions.sqlite], [undefined, undefined]);
  assert.equal(metadata.pi.durable.version, '1.5.0');
  assert.equal(metadata.pi.codingAgent.version, '1.8.0');
  // The Pi ships as installed: the runtime id of its version, no patched SDK profile (ADR 0017).
  assert.equal(manifest.production.sdkProfileId, 'pi-1.8.0');
  assert.deepEqual(Object.keys(metadata.pi.codingAgent).sort(), ['integrity', 'license', 'version']);
  assert.deepEqual(
    [metadata.gondolin, metadata.guestAssets, metadata.guestProfile, metadata.formats.sandboxProfile],
    [undefined, undefined, undefined, undefined],
  );
  assert.deepEqual([manifest.production.sandboxProfile, manifest.production.gondolinSdkProfileId], [undefined, undefined]);
  assert.deepEqual(
    metadata.skillPacks.map((pack: { id: string }) => pack.id),
    [...factorySkillPackIds],
    'every registered pack ships',
  );
  assert.ok(metadata.skillPacks.every((pack: { licenses: unknown[]; credits: string }) => pack.licenses.length > 0 && pack.credits));
  assert.equal(metadata.protocol.version, 1);
  assert.deepEqual(metadata.formats.configuration, [5], 'the only config.yaml schema the release reads');
  assert.deepEqual(metadata.formats.factoryDefinition, [1], 'the only factory.yaml schema the release reads');
  assert.equal(metadata.runtime.lockfileSha256, sha(await readFile('package-lock.json')));
  assert.ok(metadata.runtime.packages.length > 100);
  assert.ok(metadata.runtime.packages.every((item: { integrity: string | null; license: string | null }) => item.integrity && item.license));
  assert.equal(metadata.build.typescript.version, '6.0.3');
  assert.equal(metadata.build.dependencyCruiser.configSha256, sha(await readFile('.dependency-cruiser.cjs')));
  assert.equal(metadata.build.eslint.configSha256, sha(await readFile('eslint.config.mjs')));
  assert.equal(metadata.build.npm.executed, false);
  assert.ok(metadata.build.architectureFixtures.some((item: { path: string }) => item.path === 'test/architecture/architecture-gate.test.ts'));
  assert.equal(manifest.production.builder.skillPack, await productionSkillPack());
  // Ticket 13: the newest registered pack (multi-round reviews, with continuation) ships and is the production pack; the bound is recorded.
  assert.equal(manifest.production.builder.skillPack, factorySkillPackIds.at(-1));
  assert.deepEqual(manifest.production.reviewRounds, { max: 4 });
  assert.equal(manifest.production.limits.modelBudget.builderV1.requests, 150);
  assert.match(manifest.production.limits.deadline, /the per-repository timeoutSeconds applies, 14400 s when the repository declares none/);
  assert.doesNotMatch(JSON.stringify(manifest.production.limits), /deadlineMinutes|deadlineMs/);
  assert.deepEqual(manifest.production.tools.standards, ['read']);
  assert.equal(manifest.qualification.status, 'unqualified');
  assert.match(manifest.qualification.statement, /claims no functional coverage/);
});

test('a release serves only its own canonical root; an extraction without -p and a changed distributed file are not refused', async () => {
  const other = join(work, 'other-root');
  const cli = join(root, 'releases', id, 'dist/src/entrypoints/cli.js');
  const elsewhere = spawnSync(process.execPath, [cli, 'setup', '--root', other, '--json'], { encoding: 'utf8' });
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, /RELEASE_ROOT_MISMATCH/);
  await assert.rejects(stat(other), { code: 'ENOENT' });
  // The content of an installed release is not checked: modes changed by an extraction without -p are not refused.
  const masked = join(work, 'masked');
  await mkdir(masked, { mode: 0o700 });
  assert.equal(spawnSync('sh', ['-c', `umask 077 && tar --no-same-permissions -xkf "$1" -C "$2"`, 'sh', join(output, report.archive), masked]).status, 0);
  const wrong = factory(masked, ['setup', '--json']);
  assert.equal(wrong.status, 0, wrong.stderr);
  const wrongChecks: Check[] = JSON.parse(wrong.stdout).diagnostics.checks;
  assert.equal(check(wrongChecks, 'release:manifest')?.status, 'ok');
  assert.deepEqual(
    wrongChecks.filter(item => /assets/.test(item.id)),
    [],
    'no guest asset check',
  );
  // A changed distributed file: the launcher still runs the release, and the doctor reports the manifest to compare with the build report.
  const target = join(root, 'releases', id, 'assets/skill-pack/factory-skills-v3/manifest.json');
  const original = await readFile(target);
  const changed = Buffer.from(original);
  changed[0] = changed[0]! ^ 1;
  await chmod(target, 0o644);
  await writeFile(target, changed);
  try {
    const edited = factory(root, ['doctor', '--json']);
    const doctor = JSON.parse(edited.stdout);
    assert.notEqual(doctor.code, 'RELEASE_INVALID', edited.stderr);
    const manifest = check(doctor.checks, 'release:manifest');
    assert.equal(manifest?.status, 'ok');
    assert.equal(
      manifest!.message,
      `Release ${id}, manifest ${report.manifestSha256}. Compare it with the build report; the content of the release is not checked.`,
    );
  } finally {
    await writeFile(target, original);
  }
});

test('a release without a manifest fails closed before storage and independent of root', async () => {
  const extract = async (name: string) => {
    const directory = join(work, name);
    await mkdir(directory, { mode: 0o700 });
    const result = spawnSync('tar', ['-xpkf', join(output, report.archive), '-C', directory], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return directory;
  };
  const configuration = (text: string) =>
    text.replaceAll('{ provider: null, model: null }', '{ provider: openai, model: gpt-6-luna }').replace('appId: null', 'appId: 123');
  // A release whose manifest is missing or unreadable never falls back to "development", and its root stays pinned.
  const manifestless = await extract('manifestless');
  await rm(join(manifestless, 'releases', id, 'release-manifest.json'));
  const missing = spawnSync(join(manifestless, 'factory'), ['doctor', '--json'], { encoding: 'utf8' });
  assert.equal(missing.status, 3, missing.stderr);
  assert.equal(JSON.parse(missing.stdout).code, 'RELEASE_INVALID');
  assert.match(check(JSON.parse(missing.stdout).checks, 'release:manifest')!.message, /RELEASE_MANIFEST_MISSING/);
  // Even with private paths prepared and a complete configuration, the controller refuses the release before storage.
  const prepared = spawnSync(join(manifestless, 'factory'), ['setup', '--json'], { encoding: 'utf8' });
  assert.match(prepared.stdout, /RELEASE_MANIFEST_MISSING/);
  for (const name of ['config.yaml', 'factory.yaml'])
    await writeFile(join(manifestless, name), configuration(await readFile(join(manifestless, name), 'utf8')));
  const refused = spawnSync(join(manifestless, 'factory'), ['run'], { encoding: 'utf8' });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /"code":"RELEASE_INVALID".*RELEASE_MANIFEST_MISSING/);
  await assert.rejects(stat(join(manifestless, 'data', 'control.sqlite')), { code: 'ENOENT' });
  const foreign = join(work, 'manifestless-foreign');
  const cli = join(manifestless, 'releases', id, 'dist/src/entrypoints/cli.js');
  const elsewhere = spawnSync(process.execPath, [cli, 'setup', '--root', foreign, '--json'], { encoding: 'utf8' });
  assert.equal(elsewhere.status, 2);
  assert.match(elsewhere.stderr, /RELEASE_ROOT_MISMATCH/);
  await assert.rejects(stat(foreign), { code: 'ENOENT' });
});

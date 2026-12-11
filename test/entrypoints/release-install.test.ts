import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { buildRelease } from '../../src/entrypoints/release-build.js';
import { inventoryTree } from '../../src/entrypoints/release-build.js';
import { builtRelease, canaryPath, check, id, type Check } from './release-fixture.js';
import { remainingMs } from '../runner/budget.js';

// I-local (ticket 32): clean and repeated installation from the extracted release, offline diagnostics, foreground/service lock and the
// production composition refusal and the refusal of a Node outside the declared range, all with the host Node of the PATH.
let work: string, root: string, output: string, report: Awaited<ReturnType<typeof buildRelease>>, factory: Awaited<ReturnType<typeof builtRelease>>['factory'];
before(async () => ({ work, root, output, report, factory } = await builtRelease()));

/** The config.yaml and factory.yaml setup writes, completed with the release's worker profile and a Lambda account that cannot exist (never reached). */
const completed = (text: string) =>
  text
    .replaceAll('{ provider: null, model: null }', '{ provider: openai, model: gpt-6-luna }')
    .replace('appId: null', 'appId: 123')
    .replace('awsProfile: null', 'awsProfile: factory-test-no-such-profile')
    .replace('installation: null', 'installation: acme');

/** A second installation of its own, extracted from the same archive, set up and configured (tests never share installation state). */
async function configuredInstallation(name: string): Promise<string> {
  const installation = join(work, name);
  await mkdir(installation, { mode: 0o700 });
  const extracted = spawnSync('tar', ['-xpkf', join(output, report.archive), '-C', installation], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  const setup = factory(installation, ['setup', '--json'], { XDG_CONFIG_HOME: join(work, `${name}-xdg`) });
  assert.equal(setup.status, 0, setup.stderr);
  for (const name of ['config.yaml', 'factory.yaml']) await writeFile(join(installation, name), completed(await readFile(join(installation, name), 'utf8')));
  await writeFile(join(installation, 'credentials', 'github-app.pem'), 'synthetic-never-read', { mode: 0o600 });
  return installation;
}
after(async () => {
  if (work) await rm(work, { recursive: true, force: true });
});

test('extracted release: repeated setup and offline doctor recognize the release on the host Node, preserve everything and never install or escalate', async () => {
  const canaries = join(work, 'canaries');
  const PATH = await canaryPath(canaries);
  const before = JSON.stringify(await inventoryTree(join(root, 'releases')));
  const first = factory(root, ['setup', '--json'], { PATH, NODE_OPTIONS: '--require /nonexistent-personal-hook.cjs' });
  assert.equal(first.status, 0, first.stderr);
  const prepared = JSON.parse(first.stdout);
  assert.equal(prepared.root, root);
  const checks: Check[] = prepared.diagnostics.checks;
  for (const name of ['release:manifest', 'release:location', 'release:selected', 'release:node', 'permissions:releases'])
    assert.equal(check(checks, name)?.status, 'ok', name);
  assert.equal(check(checks, 'release:qualification')?.status, 'unverified');
  assert.deepEqual(
    checks.filter(item => /assets/.test(item.id)),
    [],
    'the release distributes no guest assets and nothing expects them',
  );
  assert.equal(prepared.diagnostics.release.release, id);
  assert.equal(prepared.diagnostics.release.manifestSha256, report.manifestSha256);
  // The doctor of the installed release shows the real version the manifest carries, never a placeholder.
  assert.equal(prepared.diagnostics.release.metadata.source.version, '0.1.0');
  assert.equal(prepared.diagnostics.versions.node, process.versions.node);
  // Complete configuration with the release's single supported worker profile, then setup again: nothing created or overwritten.
  const configuration = completed(await readFile(join(root, 'config.yaml'), 'utf8'));
  const definition = completed(await readFile(join(root, 'factory.yaml'), 'utf8'));
  await writeFile(join(root, 'config.yaml'), configuration);
  await writeFile(join(root, 'factory.yaml'), definition);
  await writeFile(join(root, 'credentials', 'github-app.pem'), 'synthetic-never-read', { mode: 0o600 });
  await writeFile(join(root, 'data', 'unknown'), 'preserved');
  // Repeated setup: nothing created or overwritten.
  const second = factory(root, ['setup', '--json'], { PATH });
  assert.equal(second.status, 0, second.stderr);
  const repeated = JSON.parse(second.stdout);
  assert.deepEqual(repeated.created, []);
  assert.equal(repeated.diagnostics.configuration.valid, true, JSON.stringify(repeated.diagnostics.configuration));
  for (const role of ['builder', 'standards', 'spec']) assert.equal(check(repeated.diagnostics.checks, `worker-profile:${role}`)?.status, 'ok', role);
  assert.equal(await readFile(join(root, 'config.yaml'), 'utf8'), configuration);
  assert.equal(await readFile(join(root, 'factory.yaml'), 'utf8'), definition);
  assert.equal(await readFile(join(root, 'credentials', 'github-app.pem'), 'utf8'), 'synthetic-never-read');
  assert.equal(await readFile(join(root, 'data', 'unknown'), 'utf8'), 'preserved');
  assert.deepEqual(await readdir(join(root, 'environments')), []);
  assert.deepEqual(await readdir(join(root, 'run')), []);
  assert.doesNotMatch(first.stdout + second.stdout + first.stderr + second.stderr, /synthetic-never-read/);
  await assert.rejects(stat(join(canaries, 'canary')), { code: 'ENOENT' }, 'no installer, package manager or escalation was invoked');
  assert.equal(JSON.stringify(await inventoryTree(join(root, 'releases'))), before);
});

test('the installed release loads, from its own tree, the installed Pi package that only a session loads on demand: the main file and the modules it does not export', async () => {
  const release = await realpath(join(root, 'releases', id));
  // What a Pi session and a worker on Claude Code import by dynamic or static alias, resolved and loaded by the host Node.
  const script =
    "for (const s of ['#factory-pi', '#factory-pi-core/tools/read.js', '#factory-pi-auth-storage']) { await import(s); console.log(import.meta.resolve(s)); }";
  const loaded = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: release,
    encoding: 'utf8',
    timeout: remainingMs(),
    env: { PATH: '', LANG: 'C', LC_ALL: 'C' },
  });
  assert.equal(loaded.status, 0, loaded.stderr);
  const urls = loaded.stdout.trim().split('\n');
  assert.equal(urls.length, 3);
  for (const url of urls) assert.ok(url.startsWith(`file://${release}/node_modules/@earendil-works/pi-coding-agent/dist/`), url);
});

test('foreground run and the explicitly requested user service use the same stable lock; setup registers nothing unless asked', async () => {
  const root = await configuredInstallation('installation-service');
  const lock = join(root, 'data', 'control.lock');
  await writeFile(lock, '', { mode: 0o600, flag: 'a' });
  const holder = spawn('flock', ['--exclusive', '--no-fork', lock, 'sleep', '30'], { stdio: 'ignore' });
  const released = new Promise(resolve => holder.once('exit', resolve));
  try {
    await new Promise(resolve => setTimeout(resolve, 300));
    const second = factory(root, ['run']);
    assert.equal(second.status, 73, second.stderr);
    assert.match(second.stderr, /CONTROLLER_ALREADY_RUNNING/);
  } finally {
    holder.kill('SIGKILL');
    await released;
  }
  // Production composition from the release: a role without the release worker profile refuses the start before storage (no fallback).
  const current = await readFile(join(root, 'factory.yaml'), 'utf8');
  await writeFile(
    join(root, 'factory.yaml'),
    current.replace('spec: { provider: openai, model: gpt-6-luna }', 'spec: { provider: openai, model: other-model }'),
  );
  try {
    const unsupported = factory(root, ['run']);
    assert.equal(unsupported.status, 2, unsupported.stderr);
    assert.match(unsupported.stderr, /"code":"CONFIGURATION_UNSUPPORTED","reason":"WORKER_PROFILE_UNSUPPORTED","roles":\["spec"\]/);
    await assert.rejects(stat(join(root, 'data', 'control.sqlite')), { code: 'ENOENT' });
  } finally {
    await writeFile(join(root, 'factory.yaml'), current);
  }
  // The unit goes to an explicit absolute directory (or, without it, the account's standard path, never an environment-selected one: see
  // the setup unit test). Tests always pass the directory so the real account is never touched; HOME/XDG_CONFIG_HOME are decoys.
  const decoys = { HOME: join(work, 'home-decoy'), XDG_CONFIG_HOME: join(work, 'xdg-decoy') };
  const units = join(work, 'units');
  const service = factory(root, ['setup', '--service', '--service-directory', units, '--json'], decoys);
  assert.equal(service.status, 0, service.stderr);
  const result = JSON.parse(service.stdout);
  const unit = join(units, result.service.unit);
  assert.deepEqual(
    { path: result.service.path, state: result.service.state, registered: result.service.registered },
    { path: unit, state: 'created', registered: false },
  );
  for (const decoy of Object.values(decoys)) await assert.rejects(stat(decoy), { code: 'ENOENT' });
  const text = await readFile(unit, 'utf8');
  assert.match(text, new RegExp(`^ExecStart=${root}/factory run$`, 'm'));
  // The installed controller restarts after a crash, never after a refused start, and its watchdog is derived from the polling interval.
  for (const line of ['Type=notify', 'NotifyAccess=all', 'Restart=on-failure', 'RestartPreventExitStatus=2 3 73', 'WatchdogSec=300'])
    assert.match(text, new RegExp(`^${line}$`, 'm'));
  assert.doesNotMatch(text, /^Restart=no$/m);
  // The service finds the Node that ran the setup, whatever PATH systemd gives it.
  assert.match(text, new RegExp(`^Environment=PATH=${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin$`, 'm'));
  assert.match(text, /^NoNewPrivileges=yes$/m);
  assert.doesNotMatch(text, /^(User|Group|AmbientCapabilities|CapabilityBoundingSet|ExecStartPre)=/m);
  assert.doesNotMatch(text, /sudo|--root/);
  assert.match(await readFile(result.service.dashboard.path, 'utf8'), new RegExp(`^ExecStart=${root}/factory web$`, 'm'));
  // Only absolute canonical directories, and only together with --service.
  assert.equal(factory(root, ['setup', '--service', '--service-directory', 'relative', '--json'], decoys).status, 2);
  assert.equal(factory(root, ['setup', '--service', '--service-directory', `${units}/../units`, '--json'], decoys).status, 2);
  assert.equal(factory(root, ['setup', '--service-directory', units, '--json'], decoys).status, 2);
  // Repeated request with an unsupported model: the definition is preserved and doctor diagnoses the role, never replaces the model.
  const definition = await readFile(join(root, 'factory.yaml'), 'utf8');
  await writeFile(
    join(root, 'factory.yaml'),
    definition.replace('builder: { provider: openai, model: gpt-6-luna }', 'builder: { provider: other, model: other-model }'),
  );
  const again = factory(root, ['setup', '--service', '--service-directory', units, '--json'], decoys);
  await writeFile(join(root, 'factory.yaml'), definition);
  const repeated = JSON.parse(again.stdout);
  assert.equal(repeated.service.state, 'preserved');
  assert.equal(check(repeated.diagnostics.checks, 'worker-profile:builder')?.status, 'blocked');
  assert.equal(check(repeated.diagnostics.checks, 'worker-profile:spec')?.status, 'ok');
  await writeFile(unit, '# operator edited\n');
  const conflict = factory(root, ['setup', '--service', '--service-directory', units, '--json'], decoys);
  assert.equal(conflict.status, 2);
  assert.match(conflict.stderr, /SERVICE_UNIT_CONFLICT/);
  assert.equal(await readFile(unit, 'utf8'), '# operator edited\n');
  assert.equal(resolve(root), root);
});

test('a Node outside the range the release declares: setup, status, run and upgrade refuse with RELEASE_NODE_UNSUPPORTED, and doctor runs and shows release:node blocked', async () => {
  const installation = join(work, 'installation-node-range');
  await mkdir(installation, { mode: 0o700 });
  const extracted = spawnSync('tar', ['-xpkf', join(output, report.archive), '-C', installation], { encoding: 'utf8' });
  assert.equal(extracted.status, 0, extracted.stderr);
  // The copy's manifest asks for a minimum above the running Node.
  const [major] = process.versions.node.split('.');
  const manifestPath = join(installation, 'releases', id, 'release-manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, node: { ...manifest.node, minimum: `${major}.999.0` } }));
  const required = `>= ${major}.999.0 < ${Number(major) + 1}`;
  for (const args of [['setup'], ['status'], ['run'], ['upgrade', 'check']]) {
    const refused = factory(installation, args);
    assert.equal(refused.status, 3, `${args.join(' ')}: ${refused.stderr}`);
    assert.deepEqual(
      [JSON.parse(refused.stderr).code, JSON.parse(refused.stderr).found, JSON.parse(refused.stderr).required],
      ['RELEASE_NODE_UNSUPPORTED', process.versions.node, required],
    );
  }
  await assert.rejects(stat(join(installation, 'config.yaml')), { code: 'ENOENT' }, 'the refused setup prepared nothing');
  const doctor = factory(installation, ['doctor']);
  assert.equal(doctor.status, 3, doctor.stderr);
  assert.match(doctor.stdout, new RegExp(`^Node: ${process.versions.node}$`, 'm'));
  assert.match(
    doctor.stdout,
    new RegExp(`^release:node: blocked — RELEASE_NODE_UNSUPPORTED: Node ${process.versions.node} is running; the release requires Node ${required}\\.`, 'm'),
  );
});

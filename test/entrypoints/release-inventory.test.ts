import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { arch, platform, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
  buildRelease,
  copyTree,
  inventoryTree,
  verifySingleSkillPack,
  runtimeClosure,
  unaccountedShippedPaths,
  verifyShippedPackages,
  type TreeEntry,
} from '../../src/entrypoints/release-build.js';
import { releaseInstallationRoot, verifyReleaseTree } from '../../src/entrypoints/release.js';
import { setupService, standardServiceDirectory } from '../../src/entrypoints/setup.js';

// R-level regression tests of the release build: every shipped package must be accounted for; symlink containment
// is resolved, not lexical; case-colliding entries fail.
async function workspace(run: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'release-units-'));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
async function packageAt(project: string, key: string, manifest: Record<string, unknown>) {
  await mkdir(join(project, key), { recursive: true });
  await writeFile(join(project, key, 'package.json'), JSON.stringify(manifest));
}
async function project(root: string, packages: Record<string, unknown>, dependencies: Record<string, string>) {
  const lock = { name: 'x', version: '0.0.0', lockfileVersion: 3, requires: true, packages: { '': { dependencies }, ...packages } };
  await writeFile(join(root, 'package-lock.json'), JSON.stringify(lock));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '0.0.0', dependencies }));
}

test('inventory: case-colliding tree entries refuse the build', async () => {
  await workspace(async root => {
    await mkdir(join(root, 'tree'));
    await writeFile(join(root, 'tree', 'name'), 'x');
    await writeFile(join(root, 'tree', 'NAME'), 'y');
    await assert.rejects(inventoryTree(join(root, 'tree')), /RELEASE_CASE_COLLISION/);
  });
});

test('inventory: chained and dangling symlinks are resolved, never trusted lexically', async () => {
  await workspace(async root => {
    const tree = join(root, 'tree'),
      outside = join(root, 'outside');
    await mkdir(tree);
    await mkdir(outside);
    await writeFile(join(outside, 'secret'), 'x');
    await writeFile(join(tree, 'real'), 'y');
    await symlink('real', join(tree, 'inside-link')); // relative, resolves inside
    assert.deepEqual(
      (await inventoryTree(tree)).find(entry => entry[0] === 'inside-link'),
      ['inside-link', 'l', 'real'],
    );
    await symlink('../outside/secret', join(tree, 'hop')); // lexically outside already
    await assert.rejects(inventoryTree(tree), /RELEASE_LINK_ESCAPES/);
    await rm(join(tree, 'hop'));
    await symlink('hop2', join(tree, 'hop1')); // hop1 -> hop2 (lexically inside) -> ../../outside/secret
    await symlink('../outside/secret', join(tree, 'hop2'));
    await assert.rejects(inventoryTree(tree), /RELEASE_LINK_ESCAPES/);
    await rm(join(tree, 'hop1'));
    await rm(join(tree, 'hop2'));
    // Every link is lexically inside, yet the kernel resolves `sub/up` first: sub/esc -> up/../outside/secret really escapes.
    await mkdir(join(tree, 'sub'));
    await symlink('..', join(tree, 'sub', 'up'));
    await symlink('up/../outside/secret', join(tree, 'sub', 'esc'));
    await assert.rejects(inventoryTree(tree), /RELEASE_LINK_ESCAPES/);
    await rm(join(tree, 'sub'), { recursive: true });
    await symlink('missing', join(tree, 'dangling'));
    await assert.rejects(inventoryTree(tree), /RELEASE_LINK_ESCAPES/);
  });
});

test('copyTree: a link whose resolved target escapes the source is refused even when its lexical path looks contained', async () => {
  await workspace(async root => {
    const source = join(root, 'source'),
      target = join(root, 'target'),
      outside = join(root, 'outside');
    await mkdir(join(source, 'sub'), { recursive: true });
    await mkdir(outside);
    await writeFile(join(outside, 'secret'), 'x');
    await writeFile(join(source, 'sub', 'file'), 'y');
    await symlink('file', join(source, 'sub', 'good'));
    await copyTree(source, target);
    assert.equal((await lstat(join(target, 'sub', 'good'))).isSymbolicLink(), true); // copied as a link, never followed
    await symlink('../../outside/secret', join(source, 'sub', 'bad')); // sub/bad -> outside (escapes)
    await assert.rejects(copyTree(source, join(root, 'target2')), /RELEASE_SOURCE_LINK_ESCAPES/);
    await rm(join(source, 'sub', 'bad'));
    // Lexically contained links only: sub/up -> .. (the source root) and sub/esc -> up/../outside/secret, which the kernel resolves outside.
    await symlink('..', join(source, 'sub', 'up'));
    await symlink('up/../outside/secret', join(source, 'sub', 'esc'));
    await assert.rejects(copyTree(source, join(root, 'target3')), /RELEASE_SOURCE_LINK_ESCAPES/);
  });
});

test('runtime closure: optional edges are refused when they would need shipping and recorded when genuinely omitted', async () => {
  await workspace(async root => {
    // Platform-excluded optional dependency: recorded, not shipped.
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', optionalDependencies: { darwinOnly: '1.0.0' } },
        'node_modules/darwinOnly': { version: '1.0.0', optional: true, os: ['darwin'], cpu: ['arm64'] },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await packageAt(root, 'node_modules/a', { name: 'a', version: '1.0.0' });
    await packageAt(root, 'node_modules/@earendil-works/pi-coding-agent', { name: '@earendil-works/pi-coding-agent', version: '1.5.2' });
    const closure = await runtimeClosure(root);
    assert.deepEqual(closure.keys, ['node_modules/@earendil-works/pi-coding-agent', 'node_modules/a']);
    assert.deepEqual(closure.omitted, [{ from: 'node_modules/a', dependency: 'darwinOnly', reason: 'platform-excluded' }]);
    // A native package for the other C library of this OS and CPU is excluded too (npm `libc` gate), as for the Claude Code binary.
    const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
    const otherLibc = report.header.glibcVersionRuntime ? 'musl' : 'glibc';
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', optionalDependencies: { otherLibc: '1.0.0' } },
        'node_modules/otherLibc': { version: '1.0.0', optional: true, os: [platform()], cpu: [arch()], libc: [otherLibc] },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    assert.deepEqual((await runtimeClosure(root)).omitted, [{ from: 'node_modules/a', dependency: 'otherLibc', reason: 'platform-excluded' }]);
    // Optional but installable and missing: refuse instead of shipping an incomplete closure.
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', optionalDependencies: { needed: '1.0.0' } },
        'node_modules/needed': { version: '1.0.0', optional: true },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await assert.rejects(runtimeClosure(root), /RELEASE_DEPENDENCY_MISSING/);
    // Platform-gated, but THIS platform satisfies the gate: its absence is an incomplete closure, not an exclusion.
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', optionalDependencies: { native: '1.0.0' } },
        'node_modules/native': { version: '1.0.0', optional: true, os: [platform()], cpu: [arch()] },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await assert.rejects(runtimeClosure(root), /RELEASE_DEPENDENCY_MISSING/);
    // A required dependency without any lock entry is refused (never silently skipped).
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', dependencies: { ghost: '1.0.0' } },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await assert.rejects(runtimeClosure(root), /RELEASE_DEPENDENCY_MISSING/);
    // Optional peer without a lock entry is normally not installed: recorded, not a failure.
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', peerDependencies: { peer: '*' }, peerDependenciesMeta: { peer: { optional: true } } },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await packageAt(root, 'node_modules/a', { name: 'a', version: '1.0.0' });
    const peers = await runtimeClosure(root);
    assert.deepEqual(peers.keys, ['node_modules/@earendil-works/pi-coding-agent', 'node_modules/a']);
    assert.deepEqual(peers.omitted, [{ from: 'node_modules/a', dependency: 'peer', reason: 'optional-peer' }]);
    // An optional peer that exists in the lock but is NOT installed is also genuinely omitted, never a shipping requirement.
    await project(
      root,
      {
        'node_modules/a': { version: '1.0.0', peerDependencies: { peer: '*' }, peerDependenciesMeta: { peer: { optional: true } } },
        'node_modules/peer': { version: '1.0.0' },
        'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' },
      },
      { a: '1.0.0' },
    );
    await packageAt(root, 'node_modules/a', { name: 'a', version: '1.0.0' });
    await packageAt(root, 'node_modules/@earendil-works/pi-coding-agent', { name: '@earendil-works/pi-coding-agent', version: '1.5.2' });
    const absentPeers = await runtimeClosure(root);
    assert.deepEqual(absentPeers.keys, ['node_modules/@earendil-works/pi-coding-agent', 'node_modules/a']);
    assert.deepEqual(absentPeers.omitted, [{ from: 'node_modules/a', dependency: 'peer', reason: 'optional-peer' }]);
  });
});

test('runtime closure: an optional package with an install script that npm dropped is recorded as omitted, shipped when installed and refused when required', async () => {
  await workspace(async root => {
    const sdk = { 'node_modules/@earendil-works/pi-coding-agent': { version: '1.5.2' } };
    await packageAt(root, 'node_modules/a', { name: 'a', version: '1.0.0' });
    await packageAt(root, 'node_modules/@earendil-works/pi-coding-agent', { name: '@earendil-works/pi-coding-agent', version: '1.5.2' });
    // A native addon is built by its install script, and npm leaves it out (with what only it needs) when the build fails: a host
    // without a compiler has no such package, and the release is built without it.
    const addon = { version: '1.0.0', optional: true, hasInstallScript: true, dependencies: { helper: '1.0.0' } };
    const optional = {
      'node_modules/a': { version: '1.0.0', optionalDependencies: { addon: '1.0.0' } },
      'node_modules/addon': addon,
      'node_modules/helper': { version: '1.0.0', optional: true },
      ...sdk,
    };
    await project(root, optional, { a: '1.0.0' });
    const dropped = await runtimeClosure(root);
    assert.deepEqual(dropped.keys, ['node_modules/@earendil-works/pi-coding-agent', 'node_modules/a']);
    assert.deepEqual(dropped.omitted, [{ from: 'node_modules/a', dependency: 'addon', reason: 'optional-install-script' }]);
    // Installed, it is part of the release with what it needs, and nothing is recorded as omitted.
    await packageAt(root, 'node_modules/addon', { name: 'addon', version: '1.0.0' });
    await packageAt(root, 'node_modules/helper', { name: 'helper', version: '1.0.0' });
    const built = await runtimeClosure(root);
    assert.deepEqual(built.keys, ['node_modules/@earendil-works/pi-coding-agent', 'node_modules/a', 'node_modules/addon', 'node_modules/helper']);
    assert.deepEqual(built.omitted, []);
    // The same package that a release cannot do without is an incomplete closure, as is an optional one with no install script.
    await rm(join(root, 'node_modules/addon'), { recursive: true });
    await project(
      root,
      { ...optional, 'node_modules/a': { version: '1.0.0', dependencies: { addon: '1.0.0' } }, 'node_modules/addon': { ...addon, optional: undefined } },
      { a: '1.0.0' },
    );
    await assert.rejects(runtimeClosure(root), /RELEASE_DEPENDENCY_MISSING/);
    await project(root, { ...optional, 'node_modules/addon': { ...addon, hasInstallScript: undefined } }, { a: '1.0.0' });
    await assert.rejects(runtimeClosure(root), /RELEASE_DEPENDENCY_MISSING/);
  });
});

test('shipped packages must be exactly the computed closures: unaccounted, nested or misplaced node_modules entries are refused', async () => {
  const dir = (path: string): TreeEntry => [path, 'd', 0o755];
  const file = (path: string): TreeEntry => [path, 'f', 0o644, 1, 'a'.repeat(64)];
  const sdk = '.scratch/sdk/sdk';
  const closures = [
    { root: '', keys: ['node_modules/a', 'node_modules/@scope/b', 'node_modules/a/node_modules/c'] },
    { root: sdk, keys: ['node_modules/d'] },
  ];
  const good: TreeEntry[] = [
    dir('dist'),
    file('dist/x.js'),
    dir('node_modules'),
    dir('node_modules/@scope'),
    dir('node_modules/@scope/b'),
    file('node_modules/@scope/b/index.js'),
    dir('node_modules/a'),
    file('node_modules/a/index.js'),
    dir('node_modules/a/node_modules'),
    dir('node_modules/a/node_modules/c'),
    file('node_modules/a/node_modules/c/index.js'),
    dir(sdk),
    file(`${sdk}/package.json`),
    dir(`${sdk}/node_modules`),
    dir(`${sdk}/node_modules/d`),
    file(`${sdk}/node_modules/d/index.js`),
    ['.scratch/g/node_modules', 'l', '../../node_modules'],
    dir(`${sdk}/node_modules/.bin`),
    [`${sdk}/node_modules/.bin/d`, 'l', '../d/index.js'],
  ];
  assert.deepEqual(unaccountedShippedPaths(good, closures, ['.scratch/g/node_modules']), []);
  // A package outside the closure, a nested tree under a key, a node_modules anywhere else, a link not explicitly allowed.
  assert.deepEqual(unaccountedShippedPaths([...good, dir('node_modules/rogue'), file('node_modules/rogue/index.js')], closures, ['.scratch/g/node_modules']), [
    'node_modules/rogue',
    'node_modules/rogue/index.js',
  ]);
  assert.deepEqual(unaccountedShippedPaths([...good, file('node_modules/a/node_modules/deep/index.js')], closures, ['.scratch/g/node_modules']), [
    'node_modules/a/node_modules/deep/index.js',
  ]);
  assert.deepEqual(
    unaccountedShippedPaths([...good, file('dist/node_modules/x/index.js'), file(`${sdk}/node_modules/e/index.js`)], closures, ['.scratch/g/node_modules']),
    [`${sdk}/node_modules/e/index.js`, 'dist/node_modules/x/index.js'],
  );
  assert.deepEqual(unaccountedShippedPaths(good, closures), ['.scratch/g/node_modules']);
  // npm bin links are accounted only when they point into a package of the closure.
  assert.deepEqual(
    unaccountedShippedPaths(
      [...good, ['node_modules/.bin', 'd', 0o755], ['node_modules/.bin/x', 'l', '../rogue/x.js'], ['node_modules/.bin/a', 'l', '../a/index.js']],
      closures,
      ['.scratch/g/node_modules'],
    ),
    ['node_modules/.bin/x'],
  );
  const entries: TreeEntry[] = [dir('node_modules'), dir('node_modules/a'), file('node_modules/a/package.json')];
  verifyShippedPackages(entries, [{ root: '', keys: ['node_modules/a'] }]);
  assert.throws(
    () => verifyShippedPackages([...entries, file('node_modules/rogue/x.js')], [{ root: '', keys: ['node_modules/a'] }]),
    /RELEASE_UNACCOUNTED_PACKAGE node_modules\/rogue\/x.js/,
  );
});

test('build refuses an existing output directory explicitly and never adopts it', async () => {
  await workspace(async root => {
    const output = join(root, 'existing');
    await mkdir(output);
    await writeFile(join(output, 'keep'), 'preserved');
    await assert.rejects(buildRelease({ release: 'x', output }), /RELEASE_OUTPUT_EXISTS/);
    assert.equal(await readFile(join(output, 'keep'), 'utf8'), 'preserved');
    assert.deepEqual((await (await import('node:fs/promises')).readdir(output)).sort(), ['keep']);
    assert.equal(resolve(output), output);
  });
});

test('development is only an EXPLICIT marker: a tree without a manifest and without the marker is an invalid release', async () => {
  await workspace(async root => {
    await mkdir(join(root, 'checkout'));
    const unmarked = await verifyReleaseTree(join(root, 'checkout'));
    assert.deepEqual(unmarked, { kind: 'invalid', code: 'RELEASE_MANIFEST_MISSING' });
    await writeFile(join(root, 'checkout', 'development-checkout.json'), JSON.stringify({ kind: 'factory-development-checkout' }) + '\n');
    assert.deepEqual(await verifyReleaseTree(join(root, 'checkout')), { kind: 'development' });
    // Marker content is exact: anything else (a release trying to look like a checkout) is not a development fallback.
    await writeFile(join(root, 'checkout', 'development-checkout.json'), JSON.stringify({ kind: 'other' }));
    assert.deepEqual(await verifyReleaseTree(join(root, 'checkout')), { kind: 'invalid', code: 'RELEASE_MANIFEST_MISSING' });
    // A release location (`<root>/releases/<id>`) is never development, marker or not.
    const located = join(root, 'installation', 'releases', 'mvp-32.1');
    await mkdir(located, { recursive: true });
    await writeFile(join(located, 'development-checkout.json'), JSON.stringify({ kind: 'factory-development-checkout' }) + '\n');
    assert.deepEqual(await verifyReleaseTree(located), { kind: 'invalid', code: 'RELEASE_MANIFEST_MISSING' });
  });
});

test('root pinning is structural: the environment never selects an installation root', () => {
  const saved = process.env.FACTORY_INSTALLATION_ROOT;
  process.env.FACTORY_INSTALLATION_ROOT = '/elsewhere';
  try {
    assert.equal(releaseInstallationRoot(), undefined, 'this development checkout is not releases/<id> of any root');
  } finally {
    if (saved === undefined) delete process.env.FACTORY_INSTALLATION_ROOT;
    else process.env.FACTORY_INSTALLATION_ROOT = saved;
  }
});

test('service unit: default directory comes from the account database, never HOME or XDG_CONFIG_HOME; explicit directories are canonical', async () => {
  const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  process.env.HOME = '/nonexistent-home-decoy';
  process.env.XDG_CONFIG_HOME = '/nonexistent-xdg-decoy';
  try {
    assert.equal(standardServiceDirectory(), join(userInfo().homedir, '.config', 'systemd', 'user'));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  assert.notEqual(userInfo().homedir, '/nonexistent-home-decoy');
  await assert.rejects(setupService('/srv/factory', 'relative/units'), /SERVICE_DIRECTORY_UNSUPPORTED/);
  await assert.rejects(setupService('/srv/factory', '/tmp/a/../units'), /SERVICE_DIRECTORY_UNSUPPORTED/);
});

test('service unit: the controller restarts after a crash, never after a refused start, and its watchdog follows the polling interval', async () => {
  await workspace(async units => {
    const root = join(units, 'installation');
    await mkdir(root, { mode: 0o700 });
    /** The unit `setup --service` writes for an installation whose config.yaml is `config` (absent: no document at all). */
    const unitFor = async (config: string | undefined) => {
      if (config === undefined) await rm(join(root, 'config.yaml'), { force: true });
      else await writeFile(join(root, 'config.yaml'), config, { mode: 0o600 });
      return await readFile((await setupService(root, await mkdtemp(join(units, 'units-')))).path, 'utf8');
    };
    // Without a configuration to read, the schema default of 60 s of polling still gives the safe minimum of 5 min.
    const written = await unitFor(undefined);
    for (const line of [
      'Type=notify',
      'NotifyAccess=all',
      'Restart=on-failure',
      'RestartPreventExitStatus=2 3 73',
      'RestartSec=5',
      'StartLimitIntervalSec=600',
      'StartLimitBurst=5',
      'WatchdogSec=300',
      'TimeoutStartSec=300',
      'TimeoutStopSec=120',
      'UMask=0077',
      'NoNewPrivileges=yes',
    ])
      assert.match(written, new RegExp(`^${line}$`, 'm'));
    assert.match(written, /^ExecStart=\/[^\n]*\/factory run$/m);
    assert.doesNotMatch(written, /^Restart=no$/m);
    // 600 s of polling: three intervals of silence before the watchdog kills a controller that stops completing cycles.
    assert.match(await unitFor('schemaVersion: 5\npollingSeconds: 600\n'), /^WatchdogSec=1800$/m);
    // A short interval keeps the minimum, and so does a document that cannot be read back.
    for (const config of ['schemaVersion: 5\npollingSeconds: 10\n', 'pollingSeconds: 0\n']) {
      const unit = await unitFor(config);
      assert.match(unit, /^WatchdogSec=300$/m);
      assert.match(unit, /^TimeoutStartSec=300$/m);
    }
    // A config.yaml that is not a regular file of the installation is no document at all, exactly as the installation reads it: the
    // interval of the file it points at is never taken. `setup` refuses that path too, so the service never disagrees with it.
    await rm(join(root, 'config.yaml'), { force: true });
    await writeFile(join(units, 'elsewhere.yaml'), 'schemaVersion: 5\npollingSeconds: 600\n');
    await symlink(join(units, 'elsewhere.yaml'), join(root, 'config.yaml'));
    const linked = await readFile((await setupService(root, await mkdtemp(join(units, 'units-')))).path, 'utf8');
    assert.match(linked, /^WatchdogSec=300$/m);
  });
});

test('service unit: the controller starts an alert unit on failure, which runs `factory alert` for its own unit', async () => {
  await workspace(async units => {
    const root = join(units, 'installation');
    await mkdir(root, { mode: 0o700 });
    const written = await setupService(root, units);
    const alert = written.unit.replace('software-factory-', 'software-factory-alert-');
    assert.deepEqual([written.alert.unit, written.alert.state], [alert, 'created']);
    // The controller's own failure starts the alert: a refused start and an exhausted start limit both end in `failed`.
    assert.ok((await readFile(written.path, 'utf8')).split('\n').includes(`OnFailure=${alert}`));
    const lines = (await readFile(written.alert.path, 'utf8')).split('\n');
    for (const line of [
      'Type=oneshot',
      `WorkingDirectory=${root}`,
      `Environment=PATH=${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
      `ExecStart=${root}/factory alert ${written.unit}`,
      'UMask=0077',
      'NoNewPrivileges=yes',
    ])
      assert.ok(lines.includes(line), line);
    // It runs once and reports itself on stderr: nothing restarts it, and nothing watches it.
    assert.ok(!lines.some(line => /^(Restart|WatchdogSec)=/.test(line)), 'the alert unit is not restarted nor watched');
    assert.equal((await setupService(root, units)).alert.state, 'preserved');
    await writeFile(written.alert.path, '# operator edited\n');
    await assert.rejects(setupService(root, units), /SERVICE_UNIT_CONFLICT/);
    assert.equal(await readFile(written.alert.path, 'utf8'), '# operator edited\n');
  });
});

test('service unit: the Painel gets its own unit with the controller hash, restarted on failure and independent of the controller', async () => {
  await workspace(async units => {
    const created = await setupService('/srv/factory', units);
    const hash = created.unit.slice('software-factory-'.length, -'.service'.length);
    assert.deepEqual(created.dashboard, {
      unit: `software-factory-web-${hash}.service`,
      path: join(units, `software-factory-web-${hash}.service`),
      state: 'created',
    });
    const text = await readFile(created.dashboard.path, 'utf8');
    for (const line of [
      'ExecStart=/srv/factory/factory web',
      'Restart=on-failure',
      'RestartSec=5',
      'StartLimitIntervalSec=0',
      'UMask=0077',
      'NoNewPrivileges=yes',
    ])
      assert.match(text, new RegExp(`^${line}$`, 'm'));
    assert.match(text, /^\[Unit\][^[]*^StartLimitIntervalSec=0$/m);
    assert.doesNotMatch(text, /^(Requires|After|Wants|BindsTo)=/m);
    // Both services find the Node that ran the setup first, then the system PATH.
    for (const path of [created.path, created.dashboard.path])
      assert.match(await readFile(path, 'utf8'), new RegExp(`^Environment=PATH=${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin$`, 'm'));
    assert.equal((await setupService('/srv/factory', units)).dashboard.state, 'preserved');
    await writeFile(created.dashboard.path, '# operator edited\n');
    await assert.rejects(setupService('/srv/factory', units), /SERVICE_UNIT_CONFLICT/);
    assert.equal(await readFile(created.dashboard.path, 'utf8'), '# operator edited\n');
  });
});

test('the release ships exactly one skill pack, in the folder of an id by content that its manifest declares', async () => {
  await workspace(async root => {
    const packs = join(root, 'packs');
    const pack = async (folder: string, id: string) => {
      await mkdir(join(packs, folder), { recursive: true });
      await writeFile(join(packs, folder, 'manifest.json'), JSON.stringify({ id }));
    };
    await mkdir(packs);
    await assert.rejects(verifySingleSkillPack(packs), /RELEASE_SKILL_PACKS_DRIFT/, 'no pack');
    await pack('factory-skills-0123456789ab', 'factory-skills-0123456789ab');
    assert.equal(await verifySingleSkillPack(packs), 'factory-skills-0123456789ab');
    await pack('factory-skills-ba9876543210', 'factory-skills-ba9876543210');
    await assert.rejects(verifySingleSkillPack(packs), /RELEASE_SKILL_PACKS_DRIFT/, 'two packs');
    await rm(join(packs, 'factory-skills-ba9876543210'), { recursive: true });
    await pack('factory-skills-0123456789ab', 'factory-skills-ba9876543210');
    await assert.rejects(verifySingleSkillPack(packs), /RELEASE_SKILL_PACKS_DRIFT/, 'a manifest that declares another id');
    await rm(join(packs, 'factory-skills-0123456789ab'), { recursive: true });
    await pack('factory-skills-v38', 'factory-skills-v38');
    await assert.rejects(verifySingleSkillPack(packs), /RELEASE_SKILL_PACKS_DRIFT/, 'a folder out of the id format');
  });
});

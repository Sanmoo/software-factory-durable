import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ended, untilHolds } from './budget.ts';

const nightly = resolve('scripts/test-runner/nightly');
// Run from the pre-commit hook, the inherited environment carries GIT_DIR/GIT_INDEX_FILE of this checkout: never pass them on.
// Nor TMPDIR: without one the nightly picks its own. Nor FACTORY_GO: each test names the go the nightly finds.
const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'TMPDIR' && name !== 'FACTORY_GO'));

// A stand-in for the runner, committed in the fixture: it records which tree it ran on and passes (STUB_NO_REPORT: writes nothing;
// STUB_HANG: creates that file once it handles SIGTERM and runs until it, then reports the interruption as the real runner does).
const stubRunner = `#!/bin/sh
set -eu
[ "$1" = full ] && [ "$2" = --report ] || exit 64
[ -z "\${STUB_NO_REPORT:-}" ] || exit 0
if [ -n "\${STUB_HANG:-}" ]; then
  trap 'printf "FAILURE: INTERRUPTED (stub)\\nRESULT: FAIL\\n" > "$3"; exit 1' TERM
  : > "$STUB_HANG"
  while :; do sleep 1; done
fi
{ printf 'validation base: %s\\n' "\${VALIDATION_BASE:-}"; printf 'RESULT: PASS (stub run of %s, TMPDIR=%s)\\n' "$(git rev-parse HEAD)" "$TMPDIR"; } > "$3"
`;

// The pin of the toolchain the release build compiles agent/ with, as mise.toml carries it.
const miseToml = '# Standalone binaries the quality gates and the release build shell out to, pinned exactly.\n[tools]\ngitleaks = "8.30.1"\ngo = "1.27.4"\n';

// A stand-in for the pinned go, in the fixture's bin: `go env GOVERSION` reports the pinned version unless the test names another
// one (STUB_GO_VERSION), and fails as an absent command does when the test takes it away (STUB_GO_MISSING).
const stubGo = `#!/bin/sh
[ "$1" = env ] && [ "$2" = GOVERSION ] || exit 64
[ -z "\${STUB_GO_MISSING:-}" ] || exit 127
echo "\${STUB_GO_VERSION:-go1.27.4}"
`;

/**
 * An `origin` repository, the operator's main checkout cloned from it, and a second clone that integrates by
 * pushing, as a merged pull request does. Local `main` of the main checkout never moves by itself.
 */
function world() {
  const dir = mkdtempSync(join(tmpdir(), 'sf-nightly-'));
  const origin = join(dir, 'origin.git');
  const checkout = join(dir, 'checkout');
  const upstream = join(dir, 'upstream');
  const bin = join(dir, 'bin');
  const reports = join(dir, 'state/software-factory/nightly-tests');
  const git = (cwd: string, ...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
      cwd,
      encoding: 'utf8',
      stdio: 'pipe',
      env: environment,
    }).trim();
  git(dir, 'init', '-q', '--bare', '-b', 'main', origin);
  git(dir, 'clone', '-q', origin, upstream);
  mkdirSync(join(upstream, 'scripts/test-runner'), { recursive: true });
  writeFileSync(join(upstream, 'scripts/test-runner/run'), stubRunner);
  chmodSync(join(upstream, 'scripts/test-runner/run'), 0o755);
  writeFileSync(join(upstream, 'package-lock.json'), '{"lockfileVersion":3}\n');
  writeFileSync(join(upstream, '.gitignore'), 'node_modules/\n');
  writeFileSync(join(upstream, 'mise.toml'), miseToml);
  const integrate = (file: string, text: string) => {
    writeFileSync(join(upstream, file), text);
    git(upstream, 'add', '-A');
    git(upstream, 'commit', '-q', '-m', `change ${file}`);
    git(upstream, 'push', '-q', 'origin', 'HEAD:main');
    return git(upstream, 'rev-parse', 'HEAD');
  };
  integrate('a.txt', 'one');
  git(dir, 'clone', '-q', origin, checkout);
  // The pinned go stand-in, and the npm stand-in: records each install in the worktree it ran in; NPM_FAIL makes it fail.
  mkdirSync(bin);
  writeFileSync(join(bin, 'go'), stubGo);
  chmodSync(join(bin, 'go'), 0o755);
  writeFileSync(
    join(bin, 'npm'),
    `#!/bin/sh\n[ -z "\${NPM_FAIL:-}" ] || { echo "npm ERR! stub failure" >&2; exit 1; }\nmkdir -p node_modules\necho "$*" >> "${dir}/npm.calls"\n`,
  );
  chmodSync(join(bin, 'npm'), 0o755);
  const run = async (env: Record<string, string> = {}) => {
    const child = spawn(nightly, [], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // No free-space floor unless a test sets one: the host's /var/tmp is not under test.
      env: {
        ...environment,
        SF_NIGHTLY_TMPDIR_MIN_FREE_MB: '0',
        ...env,
        SF_NIGHTLY_REPO: checkout,
        XDG_STATE_HOME: join(dir, 'state'),
        PATH: `${bin}:${process.env.PATH}`,
      },
    });
    let output = '';
    child.stdout.on('data', chunk => (output += chunk));
    child.stderr.on('data', chunk => (output += chunk));
    // STUB_HANG: once the runner runs, SIGTERM the whole group, as systemd stops the unit at its ceiling.
    const stop = env.STUB_HANG
      ? untilHolds('the stub runner started', async () => existsSync(env.STUB_HANG!)).then(() => process.kill(-child.pid!, 'SIGTERM'))
      : undefined;
    const exit = await ended(child, () => output);
    await stop;
    const last = existsSync(reports)
      ? readdirSync(reports)
          .filter(name => name.endsWith('.txt'))
          .sort()
          .at(-1)
      : undefined;
    return { code: exit.code, output, report: last ? readFileSync(join(reports, last), 'utf8') : '' };
  };
  return {
    dir,
    checkout,
    git,
    integrate,
    run,
    worktreeHead: () => git(join(checkout, '.worktrees/nightly-full'), 'rev-parse', 'HEAD'),
    installs: () => (existsSync(join(dir, 'npm.calls')) ? readFileSync(join(dir, 'npm.calls'), 'utf8').split('\n').filter(Boolean) : []),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('with local main behind origin/main, the nightly validates the integrated commit and names it in the report', async t => {
  const w = world();
  t.after(w.cleanup);
  const integrated = w.integrate('b.txt', 'merged by pull request');
  assert.notEqual(w.git(w.checkout, 'rev-parse', 'main'), integrated, 'local main is behind');
  const { code, output, report } = await w.run();
  assert.equal(code, 0, output);
  assert.equal(w.worktreeHead(), integrated);
  assert.match(report, new RegExp(`validated commit: ${integrated} \\(origin/main\\)`));
  assert.match(report, /local main is 1 commit\(s\) behind origin\/main/);
  assert.match(report, new RegExp(`RESULT: PASS \\(stub run of ${integrated}, TMPDIR=/var/tmp\\)`));
  assert.match(report, /^validation base: origin\/main$/m, 'commit-messages reads 0 commits on the integrated commit, never those since local main');
});

test('an explicit TMPDIR is the one the runner gets', async t => {
  const w = world();
  t.after(w.cleanup);
  // On disk: the test's own temporary directory may be a tmpfs.
  const own = mkdtempSync('/var/tmp/sf-nightly-');
  t.after(() => rmSync(own, { recursive: true, force: true }));
  const { code, output, report } = await w.run({ TMPDIR: own });
  assert.equal(code, 0, output);
  assert.match(report, new RegExp(`TMPDIR=${own}\\)`));
});

for (const [name, env, refusal] of [
  ['a tmpfs', { TMPDIR: '/dev/shm' }, /^NIGHTLY_TMPDIR_TMPFS: the temporary directory \/dev\/shm is a tmpfs/],
  [
    'too little free space',
    { SF_NIGHTLY_TMPDIR_MIN_FREE_MB: String(2 ** 40) },
    /^NIGHTLY_TMPDIR_FULL: the temporary directory \/var\/tmp has \d+ MB free, under the \d+ MB/,
  ],
  ['a missing directory', { TMPDIR: '/nonexistent-sf-tmp' }, /^NIGHTLY_TMPDIR_MISSING: the temporary directory \/nonexistent-sf-tmp does not exist/],
] as const)
  test(`a temporary directory with ${name} is a red report, and no tree is fetched or validated`, async t => {
    const w = world();
    t.after(w.cleanup);
    const { code, report } = await w.run(env);
    assert.equal(code, 1);
    assert.match(report, refusal);
    assert.match(report, /RESULT: FAIL/);
    assert.doesNotMatch(report, /stub run/);
    assert.equal(existsSync(join(w.checkout, '.worktrees/nightly-full')), false);
  });

for (const [name, env, refusal] of [
  ['missing from PATH', { STUB_GO_MISSING: '1' }, /^NIGHTLY_GO_MISSING: the pinned go1\.27\.4 is not available: go reports no version/],
  ['of another version', { STUB_GO_VERSION: 'go1.26.0' }, /^NIGHTLY_GO_MISSING: go reports go1\.26\.0, not the go1\.27\.4 mise\.toml pins/],
] as const)
  test(`a pinned go ${name} is a red report naming NIGHTLY_GO_MISSING, and nothing is installed`, async t => {
    const w = world();
    t.after(w.cleanup);
    const { code, report } = await w.run(env);
    assert.equal(code, 1);
    assert.match(report, refusal);
    assert.match(report, /RESULT: FAIL/);
    assert.doesNotMatch(report, /stub run/);
    assert.deepEqual(w.installs(), [], 'nothing is installed');
    assert.equal(existsSync(join(w.checkout, '.worktrees/nightly-full')), false);
  });

test('the go must be the version the validated tree pins, whatever the checkout pins', async t => {
  const w = world();
  t.after(w.cleanup);
  w.integrate('mise.toml', '[tools]\ngo = "1.28.0"\n');
  const { code, report } = await w.run();
  assert.equal(code, 1);
  assert.match(report, /^NIGHTLY_GO_MISSING: go reports go1\.27\.4, not the go1\.28\.0 mise\.toml pins/);
  assert.deepEqual(w.installs(), []);
});

test('a validated tree whose mise.toml pins no go is a red report, and nothing is installed', async t => {
  const w = world();
  t.after(w.cleanup);
  w.integrate('mise.toml', '# no tool is pinned here\n');
  const { code, report } = await w.run();
  assert.equal(code, 1);
  assert.match(report, /^NIGHTLY_GO_MISSING: .*mise\.toml pins no go version/);
  assert.deepEqual(w.installs(), []);
});

test('FACTORY_GO names the go the version is judged on, before any go on PATH', async t => {
  const w = world();
  t.after(w.cleanup);
  const stale = join(w.dir, 'stale-go');
  writeFileSync(stale, '#!/bin/sh\necho go1.25.0\n');
  chmodSync(stale, 0o755);
  const { code, report } = await w.run({ FACTORY_GO: stale });
  assert.equal(code, 1);
  assert.match(report, new RegExp(`^NIGHTLY_GO_MISSING: ${stale} reports go1\\.25\\.0, not the go1\\.27\\.4 mise\\.toml pins`));
  assert.deepEqual(w.installs(), []);
});

test('the pinned go FACTORY_GO names is the one the nightly validates with, as before', async t => {
  const w = world();
  t.after(w.cleanup);
  const { code, report } = await w.run({ FACTORY_GO: join(w.dir, 'bin/go') });
  assert.equal(code, 0);
  assert.match(report, /RESULT: PASS \(stub run of /);
  assert.deepEqual(w.installs(), ['ci']);
});

test('a failed fetch is a red report naming the environment failure, and the old tree is not validated', async t => {
  const w = world();
  t.after(w.cleanup);
  w.git(w.checkout, 'remote', 'set-url', 'origin', join(w.dir, 'missing.git'));
  const { code, report } = await w.run();
  assert.equal(code, 1);
  assert.match(report, /^NIGHTLY_FETCH_FAILED: git fetch origin main failed/);
  assert.match(report, /RESULT: FAIL/);
  assert.doesNotMatch(report, /stub run/);
  assert.equal(existsSync(join(w.checkout, '.worktrees/nightly-full')), false);
});

test('a failed fetch after an earlier run leaves the older worktree where it was, unvalidated', async t => {
  const w = world();
  t.after(w.cleanup);
  assert.equal((await w.run()).code, 0);
  const earlier = w.worktreeHead();
  w.integrate('b.txt', 'merged after the earlier run');
  w.git(w.checkout, 'remote', 'set-url', 'origin', join(w.dir, 'missing.git'));
  const { code, report } = await w.run();
  assert.equal(code, 1);
  assert.match(report, /^NIGHTLY_FETCH_FAILED/);
  assert.doesNotMatch(report, /stub run/);
  assert.equal(w.worktreeHead(), earlier);
});

test('a runner that ends without a report is a red report and a failed run', async t => {
  const w = world();
  t.after(w.cleanup);
  const { code, report } = await w.run({ STUB_NO_REPORT: '1' });
  assert.match(report, /RESULT: FAIL \(the runner wrote no report/);
  assert.equal(code, 1);
});

test('a run stopped by SIGTERM (the unit ceiling) still leaves the report of the interrupted runner and fails', async t => {
  const w = world();
  t.after(w.cleanup);
  const { code, report } = await w.run({ STUB_HANG: join(w.dir, 'stub-running') });
  assert.match(report, /^validated commit: /);
  assert.match(report, /FAILURE: INTERRUPTED \(stub\)\nRESULT: FAIL/);
  assert.equal(code, 1);
});

test('the nightly worktree runs npm ci when package-lock.json changed since the last install, and only then', async t => {
  const w = world();
  t.after(w.cleanup);
  assert.equal((await w.run()).code, 0);
  assert.deepEqual(w.installs(), ['ci'], 'a fresh worktree is installed');
  w.integrate('b.txt', 'no dependency change');
  assert.equal((await w.run()).code, 0);
  assert.deepEqual(w.installs(), ['ci'], 'same lockfile: no install');
  w.integrate('package-lock.json', '{"lockfileVersion":3,"packages":{}}\n');
  assert.equal((await w.run()).code, 0);
  assert.deepEqual(w.installs(), ['ci', 'ci'], 'changed lockfile: installed again');
});

test('a failed npm ci is a red report naming the environment failure, retried on the next run', async t => {
  const w = world();
  t.after(w.cleanup);
  const failed = await w.run({ NPM_FAIL: '1' });
  assert.equal(failed.code, 1);
  assert.match(failed.report, /^NIGHTLY_INSTALL_FAILED: npm ci failed in /);
  assert.doesNotMatch(failed.report, /stub run/);
  assert.equal((await w.run()).code, 0);
  assert.deepEqual(w.installs(), ['ci'], 'the next run installs again');
});

test('a nightly worktree with local changes is a red report and is not moved', async t => {
  const w = world();
  t.after(w.cleanup);
  assert.equal((await w.run()).code, 0);
  const earlier = w.worktreeHead();
  writeFileSync(join(w.checkout, '.worktrees/nightly-full/a.txt'), 'edited by hand');
  w.integrate('b.txt', 'merged');
  const { code, report } = await w.run();
  assert.equal(code, 1);
  assert.match(report, /^NIGHTLY_WORKTREE_DIRTY/);
  assert.equal(w.worktreeHead(), earlier);
});

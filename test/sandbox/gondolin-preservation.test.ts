import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { workerRuntimeDirectory, type WorkerBootHost } from '../../src/platform/host/index.js';
import { checkpointCommitSubject, factoryCommitIdentity } from '../../src/contracts/index.js';
import { createCheckouts } from '../../src/sandbox/checkout.js';
import { validateConfiguration } from '../../src/sandbox/configuration.js';
import { createSandbox } from '../../src/sandbox/index.js';
import type { BootRef } from '../../src/sandbox/lifecycle.js';
import { serveOwnerRegistration } from '../../src/sandbox/owner-registration.js';
import type { EnvironmentRef } from '../../src/sandbox/prepare.js';
import type { GuestOwner } from '../../src/sandbox/read-tools.js';
import type { StartResult } from '../../src/sandbox/start.js';

// The Gondolin adapter preserves the Work on its branch like the Lambda adapter. Real owner endpoint, Protocol, host checkout preparation
// and git; only the systemd-supervised boot and its VM are doubled, through the adapter's boot boundary. The VM double runs each guest
// program with the LOCAL processes, its `/workspace` standing for the environment's workspace directory; `origin` is a file:// upstream.
const startOutcome: { value: StartResult } = { value: { status: 'failure', code: 'UNSET' } };
const stops: unknown[][] = [];
const gondolinBoot = {
  start: async () => startOutcome.value,
  stop: async (...args: unknown[]) => {
    stops.push(args.slice(1));
    return { status: 'success' as const, cessationConfirmed: true as const, termination: 'forced' as const, guestFinalization: 'observed' as const };
  },
};

const boot = 'boot-45845845-2222-4333-8444-555555555555' as BootRef;
const workId = 'work-458';
const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as EnvironmentRef;
const branch = 'factory/458-preservation';
const token = 'ghs_syntheticFetchToken458';
const identity = { GIT_AUTHOR_NAME: 'b', GIT_AUTHOR_EMAIL: 'b@x', GIT_COMMITTER_NAME: 'b', GIT_COMMITTER_EMAIL: 'b@x' };
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: cwd, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', ...identity },
  }).trim();

/** The guest of one boot: every path under `/workspace/` is the environment's workspace directory on this host. */
function localGuest(workspace: string, programs: string[][]): GuestOwner {
  const local = (value: string) => value.replaceAll('/workspace/', `${workspace}/`);
  return {
    exec(argv, options) {
      programs.push(argv);
      const child = spawn(argv[0]!, argv.slice(1).map(local), { cwd: options.cwd ? local(`${options.cwd}/`) : workspace, stdio: 'pipe' });
      const chunks: { stream: 'stdout' | 'stderr'; data: Buffer }[] = [];
      child.stdout.on('data', (data: Buffer) => chunks.push({ stream: 'stdout', data }));
      child.stderr.on('data', (data: Buffer) => chunks.push({ stream: 'stderr', data }));
      child.stdin.end(typeof options.stdin === 'string' ? options.stdin : '');
      const result = new Promise<{ exitCode: number | null }>(resolve => child.once('close', code => resolve({ exitCode: code })));
      return {
        async *output() {
          await result;
          yield* chunks;
        },
        result,
      };
    },
  };
}

async function world(t: TestContext) {
  const dir = await mkdtemp('/tmp/gp-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'r');
  const upstream = join(dir, 'upstream');
  await mkdir(upstream);
  git(upstream, 'init', '-q', '-b', 'main');
  await writeFile(join(upstream, '.gitignore'), 'node_modules/\n');
  await writeFile(join(upstream, 'a.txt'), 'base\n');
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'base');
  git(upstream, 'config', 'receive.denyCurrentBranch', 'ignore');
  const remote = `file://${upstream}`;
  const directory = join(root, 'environments', environment);
  for (const path of [join(directory, 'workspace'), join(directory, 'artifacts')]) await mkdir(path, { recursive: true, mode: 0o700 });
  const configuration = { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' };
  const effective = validateConfiguration(configuration);
  assert.ok(effective.valid);
  const metadata = { version: 1, workId, environment, configuration: effective.effective, guestAssets: { directory: dir, manifestSha256: '0'.repeat(64) } };
  await writeFile(join(directory, 'owner.json'), JSON.stringify(metadata), { mode: 0o600 });
  await writeFile(join(directory, 'ready.json'), JSON.stringify({ environment }), { mode: 0o600 });
  const credentials = { fetched: 0, revoked: 0 };
  const repositoryFetch = {
    async fetch() {
      credentials.fetched += 1;
      return { token, expiresAt: new Date(Date.now() + 3600000).toISOString() };
    },
    async revoke() {
      credentials.revoked += 1;
      return { kind: 'revoked' as const, nextStep: 'synthetic' };
    },
  };
  // The host prepares the checkout as in production: a clone of the base on the Work branch, before any boot.
  const prepared = await createCheckouts({ root, fetch: repositoryFetch, remoteUrl: () => remote }).prepare(directory, {
    repository: 'acme/project',
    repositoryId: 458,
    installationId: 2,
    base: 'main',
    branch,
  });
  assert.equal(prepared.status, 'success', JSON.stringify(prepared));
  credentials.fetched = credentials.revoked = 0;
  const checkout = join(directory, 'workspace', 'checkout');
  const programs: string[][] = [];
  await mkdir(workerRuntimeDirectory(root, boot), { recursive: true, mode: 0o700 });
  const owner = await serveOwnerRegistration(root, { workId, environmentRef: environment, bootRef: boot }, localGuest(join(directory, 'workspace'), programs), {
    workId,
  } as unknown as WorkerBootHost);
  t.after(() => owner.close());
  const sandbox = createSandbox({ root, repositoryFetch, remoteUrl: () => remote, gondolinBoot });
  /** A commit of the Work branch made elsewhere (another boot, another adapter) and published on `origin`. */
  const publishElsewhere = async (content: string) => {
    const other = join(dir, `other-${content}`);
    git(dir, 'clone', '-q', upstream, other);
    git(other, 'checkout', '-q', '-B', branch, git(other, 'branch', '-r').includes(branch) ? `origin/${branch}` : 'main');
    await writeFile(join(other, 'a.txt'), `${content}\n`);
    git(other, 'commit', '-q', '-am', content);
    git(other, 'push', '-q', 'origin', `HEAD:refs/heads/${branch}`);
    return git(other, 'rev-parse', 'HEAD');
  };
  const start = (commit: string) => sandbox.start({ environment, configuration, checkout: { repository: 'acme/project', installationId: 2, commit, branch } });
  const gate = () => sandbox.preservationGate({ environment, boot, repository: 'acme/project', installationId: 2, branch });
  /** The Factory's own checkpoint, published with the Builder grant Control hands over (never the host's fetch credential). */
  const checkpoint = () =>
    sandbox.checkpoint({
      environment,
      boot,
      repository: 'acme/project',
      branch,
      lease: null,
      published: null,
      credential: { token: 'ghs_syntheticBuilderGrant458' },
    });
  const tip = () => git(upstream, 'rev-parse', `refs/heads/${branch}`);
  return {
    remote,
    checkout,
    credentials,
    programs,
    publishElsewhere,
    start,
    gate,
    checkpoint,
    tip,
    startWithout: () => sandbox.start({ environment, configuration }),
  };
}

test('#458: the Gondolin adapter observes the preservation gate in the guest of the boot: a clean, published workspace is told apart from unpreserved work', async t => {
  const w = await world(t);
  // The Builder's WIP, committed and pushed to the Work branch from the guest.
  await writeFile(join(w.checkout, 'a.txt'), 'wip\n');
  git(w.checkout, 'commit', '-q', '-am', 'WIP');
  git(w.checkout, 'push', '-q', w.remote, `HEAD:refs/heads/${branch}`);
  const head = git(w.checkout, 'rev-parse', 'HEAD');
  assert.deepEqual(await w.gate(), { status: 'observed', head, modified: 0, untracked: 0, stashes: 0, remote: { state: 'present', sha: head } });

  await writeFile(join(w.checkout, 'a.txt'), 'not committed\n');
  await writeFile(join(w.checkout, 'new.txt'), 'untracked\n');
  await mkdir(join(w.checkout, 'node_modules'));
  await writeFile(join(w.checkout, 'node_modules', 'cache.js'), 'ignored\n');
  assert.deepEqual(await w.gate(), { status: 'observed', head, modified: 1, untracked: 1, stashes: 0, remote: { state: 'present', sha: head } });

  // The host's reduced credential reaches the guest only on the program's stdin, once per observation, and is revoked each time.
  assert.deepEqual(w.credentials, { fetched: 2, revoked: 2 });
  assert.ok(w.programs.length === 2 && w.programs.every(argv => !argv.join(' ').includes(token)));
});

test('#458: a Gondolin start given a branch commit leaves a NEW checkout at that commit, on the Work branch, keeping the ignored caches', async t => {
  const w = await world(t);
  await mkdir(join(w.checkout, 'node_modules'));
  await writeFile(join(w.checkout, 'node_modules', 'cache.js'), 'dependency\n');
  const commit = await w.publishElsewhere('migrated');
  startOutcome.value = { status: 'success', boot };
  assert.deepEqual(await w.start(commit), { status: 'success', boot });
  assert.equal(git(w.checkout, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(w.checkout, 'symbolic-ref', '--short', 'HEAD'), branch);
  assert.equal(git(w.checkout, 'status', '--porcelain'), '');
  assert.equal(await readFile(join(w.checkout, 'node_modules', 'cache.js'), 'utf8'), 'dependency\n');
  assert.deepEqual(w.credentials, { fetched: 1, revoked: 1 });
  assert.ok(w.programs.every(argv => !argv.join(' ').includes(token)));
});

test('#458: a Gondolin start given a branch commit brings an EXISTING, outdated checkout of the disk to that commit (leftovers dropped, caches kept)', async t => {
  const w = await world(t);
  // An earlier Execution on this disk: its WIP was published, then the Work went on elsewhere.
  await writeFile(join(w.checkout, 'a.txt'), 'first\n');
  git(w.checkout, 'commit', '-q', '-am', 'first');
  git(w.checkout, 'push', '-q', w.remote, `HEAD:refs/heads/${branch}`);
  await writeFile(join(w.checkout, 'leftover.txt'), 'untracked\n');
  await writeFile(join(w.checkout, 'a.txt'), 'dirty\n');
  git(w.checkout, 'stash', '-q');
  await writeFile(join(w.checkout, 'a.txt'), 'dirty again\n');
  await mkdir(join(w.checkout, 'node_modules'));
  await writeFile(join(w.checkout, 'node_modules', 'cache.js'), 'dependency\n');
  const commit = await w.publishElsewhere('later');
  startOutcome.value = { status: 'success', boot };
  assert.deepEqual(await w.start(commit), { status: 'success', boot });
  assert.equal(git(w.checkout, 'rev-parse', 'HEAD'), commit);
  assert.equal(git(w.checkout, 'symbolic-ref', '--short', 'HEAD'), branch);
  assert.equal(git(w.checkout, 'status', '--porcelain'), '');
  assert.equal(git(w.checkout, 'stash', 'list'), '');
  assert.equal(await readFile(join(w.checkout, 'node_modules', 'cache.js'), 'utf8'), 'dependency\n');
  // The next gate sees exactly what was started from.
  assert.deepEqual(await w.gate(), { status: 'observed', head: commit, modified: 0, untracked: 0, stashes: 0, remote: { state: 'present', sha: commit } });
});

test('#458: a Gondolin start whose commit cannot be reached never hands out the boot: it is stopped and the start fails', async t => {
  const w = await world(t);
  stops.length = 0;
  startOutcome.value = { status: 'success', boot };
  const before = git(w.checkout, 'rev-parse', 'HEAD');
  const result = await w.start('0'.repeat(40));
  assert.deepEqual(result, { status: 'failure', code: 'CHECKOUT_SYNC_FAILED', boot });
  assert.deepEqual(stops, [[environment, boot, 'end']]);
  assert.equal(git(w.checkout, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(w.credentials, { fetched: 1, revoked: 1 });
});

test('#458: a Gondolin start without a branch commit is unchanged: the disk checkout is used as it is', async t => {
  const w = await world(t);
  await writeFile(join(w.checkout, 'leftover.txt'), 'kept\n');
  await w.publishElsewhere('elsewhere');
  startOutcome.value = { status: 'success', boot };
  assert.deepEqual(await w.startWithout(), { status: 'success', boot });
  assert.equal(await readFile(join(w.checkout, 'leftover.txt'), 'utf8'), 'kept\n');
  assert.deepEqual(w.programs, []);
  assert.deepEqual(w.credentials, { fetched: 0, revoked: 0 });
});

test('the Factory checkpoints the uncommitted work of a live Gondolin guest through its boot owner: committed as the Factory, published, and then accepted by the gate', async t => {
  const w = await world(t);
  await writeFile(join(w.checkout, 'a.txt'), 'not committed\n');
  await writeFile(join(w.checkout, 'new.txt'), 'untracked\n');
  await mkdir(join(w.checkout, 'node_modules'));
  await writeFile(join(w.checkout, 'node_modules', 'cache.js'), 'ignored\n');

  const outcome = await w.checkpoint();
  const head = git(w.checkout, 'rev-parse', 'HEAD');
  assert.deepEqual(outcome, { status: 'pushed', commit: head });
  assert.equal(w.tip(), head);
  assert.equal(
    git(w.checkout, 'log', '-1', '--format=%an <%ae>|%cn <%ce>|%s'),
    [
      `${factoryCommitIdentity.name} <${factoryCommitIdentity.email}>`,
      `${factoryCommitIdentity.name} <${factoryCommitIdentity.email}>`,
      checkpointCommitSubject,
    ].join('|'),
  );
  assert.deepEqual(git(w.checkout, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['a.txt', 'new.txt']);
  assert.deepEqual(await w.gate(), { status: 'observed', head, modified: 0, untracked: 0, stashes: 0, remote: { state: 'present', sha: head } });
  // The grant reaches the guest program only on its stdin, never on its command line.
  assert.ok(w.programs.every(argv => !argv.join(' ').includes('ghs_syntheticBuilderGrant458')));
});

test('a secret in the workspace of a live Gondolin guest refuses its checkpoint: nothing is committed and nothing reaches origin', async t => {
  const w = await world(t);
  const before = git(w.checkout, 'rev-parse', 'HEAD');
  await writeFile(join(w.checkout, 'config.txt'), `token=${['gh' + 'p', 'B'.repeat(36)].join('_')}\n`);

  const outcome = await w.checkpoint();
  assert.equal(outcome.status, 'refused');
  assert.equal(outcome.status === 'refused' && outcome.code, 'SECRET_FOUND');
  assert.equal(git(w.checkout, 'rev-parse', 'HEAD'), before);
  assert.equal(git(w.checkout, 'status', '--porcelain'), '?? config.txt');
  assert.throws(() => w.tip(), 'the Work branch was never published');
});

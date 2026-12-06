import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdir, mkdtemp, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { armLossMarker, disarmLossMarker, lossMarkerPaths } from '../../src/sandbox/lambda/loss-marker.js';
import { lostMarkerRef } from '../../src/contracts/index.js';
import type { LambdaChannel } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';

// The loss marker's holder, with the LOCAL bash and git. A temporary clone stands for the guest's checkout, a bare repository for `origin`,
// a temporary directory for `/run/factory`; the REAL holder program runs as a local process. The trigger is pulled the way the agent's
// terminate hook pulls it (its own tests fix that): one `terminate` line written to the FIFO without blocking, then a bounded wait for
// `done`. No guest, no channel, no network, no port.
const environment = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'b',
  GIT_AUTHOR_EMAIL: 'b@example.invalid',
  GIT_COMMITTER_NAME: 'b',
  GIT_COMMITTER_EMAIL: 'b@example.invalid',
  PATH: process.env.PATH ?? '',
};
const localChannel = (): LambdaChannel => ({
  async exec(request) {
    const run = spawnSync('/bin/bash', ['-c', request.script], { encoding: 'utf8', timeout: remainingMs(), env: { ...environment, ...request.environment } });
    return { status: 'exited', exitCode: run.status ?? 1, stdout: run.stdout, stderr: run.stderr };
  },
  close() {},
});
const workId = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11',
  boot = 'boot-6f2c1a52-0d6b-4a54-8a35-3d1f0f0c9a10';
const ref = lostMarkerRef(workId, boot)!;

async function guest(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'factory-lambda-marker-'));
  const origin = join(root, 'origin.git'),
    checkout = join(root, 'checkout');
  const paths = { fifo: join(root, 'run', 'terminate'), state: join(root, 'run', 'marker') };
  const git = (cwd: string, ...args: string[]) => {
    const run = spawnSync('git', args, { cwd, encoding: 'utf8', env: environment, timeout: remainingMs() });
    assert.equal(run.status, 0, `git ${args.join(' ')}: ${run.stderr}`);
    return run.stdout.trim();
  };
  // What the agent's boot does in the guest: the trigger only root writes, and the state directory of the `builder` user.
  await mkdir(paths.state, { recursive: true });
  assert.equal(spawnSync('mkfifo', ['-m', '0644', paths.fifo]).status, 0);
  git(root, 'init', '--quiet', '--bare', '--initial-branch=main', origin);
  git(root, 'clone', '--quiet', origin, checkout);
  git(checkout, 'checkout', '--quiet', '-b', 'factory/3-0123abcd');
  await writeFile(join(checkout, 'a.txt'), 'one\n');
  git(checkout, 'add', '.');
  git(checkout, 'commit', '--quiet', '-m', 'published');
  git(checkout, 'push', '--quiet', 'origin', 'HEAD:refs/heads/factory/3-0123abcd');
  const channel = localChannel();
  const arm = (remote = origin) => armLossMarker(channel, { remote, ref, token: 'unused-locally', directory: checkout, paths });
  t.after(async () => {
    await disarmLossMarker(channel, paths);
    await rm(root, { recursive: true, force: true });
  });
  const present = async (name: string) => (await stat(join(paths.state, name)).catch(() => null)) !== null;
  /** Pulls the trigger as the terminate hook does: no reader means no armed holder (one that said `ready` gets two seconds to start
   * reading); otherwise waits for the holder's push. */
  const terminate = async (waitSeconds = 20) => {
    let trigger;
    for (let attempt = 0; !trigger; attempt++) {
      trigger = await open(paths.fifo, constants.O_WRONLY | constants.O_NONBLOCK).catch(() => undefined);
      if (!trigger && (attempt === 10 || !(await present('ready')) || (await present('done')))) return 'unarmed';
      if (!trigger) await new Promise(resolve => setTimeout(resolve, 200));
    }
    await trigger.write('terminate\n');
    await trigger.close();
    for (const deadline = Date.now() + waitSeconds * 1000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 100))) {
      if (await present('done')) return 'done';
    }
    return 'timeout';
  };
  const marker = () => spawnSync('git', ['rev-parse', '--verify', '--quiet', ref], { cwd: origin, encoding: 'utf8', env: environment }).stdout.trim() || null;
  return {
    root,
    origin,
    checkout,
    paths,
    git,
    arm,
    terminate,
    marker,
    channel,
    head: () => git(checkout, 'rev-parse', 'HEAD'),
    branch: () => git(origin, 'rev-parse', 'refs/heads/factory/3-0123abcd'),
  };
}

test('the marker ref names the Work and the boot, and nothing that is not both is ever a marker ref', () => {
  assert.equal(ref, 'refs/factory/lost/0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11/boot-6f2c1a52-0d6b-4a54-8a35-3d1f0f0c9a10');
  assert.equal(lostMarkerRef('../heads/main', boot), null);
  assert.equal(lostMarkerRef(workId, 'main'), null);
});

test('the terminate hook pushes the committed HEAD to the marker ref and leaves the Work branch where it was', async t => {
  const g = await guest(t);
  const published = g.head();
  await writeFile(join(g.checkout, 'a.txt'), 'two\n');
  g.git(g.checkout, 'commit', '--quiet', '-am', 'committed, never pushed');
  // Limit (V2-16): what was not committed is not in the marker.
  await writeFile(join(g.checkout, 'uncommitted.txt'), 'lost\n');
  assert.deepEqual(await g.arm(), { status: 'armed' });
  assert.equal(await g.terminate(), 'done');
  assert.equal(g.marker(), g.head());
  assert.notEqual(g.marker(), published);
  assert.equal(g.branch(), published);
  assert.equal(g.git(g.origin, 'ls-tree', '--name-only', '-r', ref), 'a.txt');
  assert.equal((await readFile(join(g.paths.state, 'done'), 'utf8')).trim(), 'push=0');
});

test('the terminate hook takes nothing from its caller: without an armed holder it does nothing, and an unreachable remote is not an error', async t => {
  const g = await guest(t);
  assert.equal(await g.terminate(), 'unarmed');
  assert.equal(g.marker(), null);
  assert.deepEqual(await g.arm(join(g.root, 'no-such-remote.git')), { status: 'armed' });
  assert.equal(await g.terminate(), 'done');
  assert.equal(g.marker(), null);
  assert.match(await readFile(join(g.paths.state, 'done'), 'utf8'), /^push=[1-9]/);
});

test('a disarmed holder pushes nothing, and arming again replaces the holder instead of adding one', async t => {
  const g = await guest(t);
  assert.deepEqual(await g.arm(), { status: 'armed' });
  assert.deepEqual(await disarmLossMarker(g.channel, g.paths), { status: 'disarmed' });
  assert.equal(await g.terminate(), 'unarmed');
  assert.equal(g.marker(), null);
  assert.deepEqual(await g.arm(join(g.root, 'no-such-remote.git')), { status: 'armed' });
  assert.deepEqual(await g.arm(), { status: 'armed' });
  assert.equal(await g.terminate(), 'done');
  // Only the latest holder answered: the earlier one (unreachable remote) was ended, so the push that ran is the good one.
  assert.equal(g.marker(), g.head());
});

test('the holder program carries the credential in the process environment only and refuses values the host does not place in a script', async () => {
  const seen: { script: string; environment: Record<string, string> }[] = [];
  const channel: LambdaChannel = {
    async exec(request) {
      seen.push({ script: request.script, environment: { ...request.environment } });
      return { status: 'exited', exitCode: 0, stdout: 'MARKER armed\n', stderr: '' };
    },
    close() {},
  };
  assert.deepEqual(await armLossMarker(channel, { remote: 'https://github.com/o/r.git', ref, token: 'ghs_secret-value' }), { status: 'armed' });
  assert.equal(seen[0]!.environment.FACTORY_GIT_TOKEN, 'ghs_secret-value');
  assert.ok(!seen[0]!.script.includes('ghs_secret-value'));
  assert.ok(seen[0]!.script.includes(lossMarkerPaths.fifo) && seen[0]!.script.includes(ref));
  assert.deepEqual(await armLossMarker(channel, { remote: 'https://github.com/o/r.git', ref: 'refs/heads/main', token: 't' }), {
    status: 'unavailable',
    code: 'LOSS_MARKER_REQUEST_INVALID',
  });
  assert.deepEqual(await armLossMarker(channel, { remote: '--upload-pack=x', ref, token: 't' }), {
    status: 'unavailable',
    code: 'LOSS_MARKER_REQUEST_INVALID',
  });
  assert.equal(seen.length, 1);
});

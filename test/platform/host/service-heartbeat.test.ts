import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServiceHeartbeat } from '../../../src/platform/host/index.js';
import { untilHolds } from '../../runner/budget.js';

// The unit's liveness protocol. The Node runtime cannot address a unix datagram socket, so the only sender is `systemd-notify`, found on
// the PATH: `READY=1` ends the start and `WATCHDOG=1` is one completed polling cycle. What the process boundary adds, a real `factory run`
// under NOTIFY_SOCKET, is in test/entrypoints/controller-ownership.test.ts.
async function standIn(dir: string, code: number) {
  const bin = join(dir, 'bin');
  const calls = join(dir, 'calls');
  await mkdir(bin);
  await writeFile(join(bin, 'systemd-notify'), `#!/bin/sh\necho "$*" >> '${calls}'\nexit ${code}\n`);
  await chmod(join(bin, 'systemd-notify'), 0o700);
  return { PATH: bin, signals: async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}
async function workspace(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'service-heartbeat-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
/** Lets an asynchronous spawn of `systemd-notify` reach the file it writes (and its failure reach the controller). */
const settled = () => new Promise(done => setTimeout(done, 200));

test('outside systemd, with no NOTIFY_SOCKET in the environment, no systemd-notify is called at all', async () => {
  await workspace(async dir => {
    const notify = await standIn(dir, 0);
    const heartbeat = createServiceHeartbeat({ PATH: notify.PATH });
    heartbeat.ready();
    heartbeat.watchdog();
    await heartbeat.watchdog();
    await settled();
    assert.deepEqual(await notify.signals(), []);
  });
});

test('READY=1 once when the start ends, then WATCHDOG=1 once per completed cycle, never a cycle signal before the start ended', async () => {
  await workspace(async dir => {
    const notify = await standIn(dir, 0);
    const heartbeat = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: notify.PATH });
    heartbeat.watchdog();
    await settled();
    assert.deepEqual(await notify.signals(), [], 'no cycle before the end of the start');
    heartbeat.ready();
    heartbeat.ready();
    heartbeat.watchdog();
    await heartbeat.watchdog();
    await untilHolds('READY and two cycle signals', async () => (await notify.signals()).length >= 3);
    assert.deepEqual(await notify.signals(), ['READY=1', 'WATCHDOG=1', 'WATCHDOG=1']);
  });
});

test('a systemd-notify that fails or that the PATH does not hold never reaches the controller', async () => {
  await workspace(async dir => {
    const failing = await standIn(dir, 1);
    const broken = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: failing.PATH });
    assert.doesNotThrow(() => broken.ready());
    assert.doesNotThrow(() => broken.watchdog());
    await untilHolds('the failed calls were made', async () => (await failing.signals()).length >= 2);
    const missing = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: join(dir, 'no-such-directory') });
    assert.doesNotThrow(() => missing.ready());
    assert.doesNotThrow(() => missing.watchdog());
    await settled();
  });
});

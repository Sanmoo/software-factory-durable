import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServiceHeartbeat } from '../../../src/platform/host/index.js';
import { untilHolds } from '../../runner/budget.js';
import { systemdNotifyStandIn } from './systemd-notify-fixture.js';

// The unit's liveness protocol. The Node runtime cannot address a unix datagram socket, so the only sender is `systemd-notify`, found on
// the PATH: `READY=1` ends the start and `WATCHDOG=1` is one completed polling cycle. What the process boundary adds, a real `factory run`
// under NOTIFY_SOCKET, is in test/entrypoints/controller-ownership.test.ts.
async function workspace(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'service-heartbeat-'));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
test('outside systemd, with no NOTIFY_SOCKET in the environment, no systemd-notify is called at all', async () => {
  await workspace(async dir => {
    const notify = await systemdNotifyStandIn(dir);
    const heartbeat = createServiceHeartbeat({ PATH: notify.bin });
    heartbeat.ready();
    heartbeat.watchdog();
    await heartbeat.watchdog();
    // Nothing was spawned: with no NOTIFY_SOCKET every signal returns before `systemd-notify` is looked for.
    assert.deepEqual(await notify.signals(), []);
  });
});

test('READY=1 once when the start ends, then WATCHDOG=1 once per completed cycle, never a cycle signal before the start ended', async () => {
  await workspace(async dir => {
    const notify = await systemdNotifyStandIn(dir);
    const heartbeat = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: notify.bin });
    heartbeat.watchdog();
    assert.deepEqual(await notify.signals(), [], 'no cycle before the end of the start');
    heartbeat.ready();
    heartbeat.ready();
    // Each signal is its own `systemd-notify` process, so two sent together may arrive in either order; a cycle ends well after the start.
    await untilHolds('READY', async () => (await notify.signals()).length >= 1);
    heartbeat.watchdog();
    await heartbeat.watchdog();
    await untilHolds('READY and two cycle signals', async () => (await notify.signals()).length >= 3);
    assert.deepEqual(await notify.signals(), ['READY=1', 'WATCHDOG=1', 'WATCHDOG=1']);
  });
});

test('a systemd-notify that fails or that the PATH does not hold never reaches the controller', async () => {
  await workspace(async dir => {
    const failing = await systemdNotifyStandIn(dir, 1);
    const broken = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: failing.bin });
    assert.doesNotThrow(() => broken.ready());
    assert.doesNotThrow(() => broken.watchdog());
    await untilHolds('the failed calls were made', async () => (await failing.signals()).length >= 2);
    const missing = createServiceHeartbeat({ NOTIFY_SOCKET: join(dir, 'notify.sock'), PATH: join(dir, 'no-such-directory') });
    // The binary is not on the PATH: the spawn fails after the calls return, and an uncaught `error` would end the run, not the controller.
    assert.doesNotThrow(() => missing.ready());
    assert.doesNotThrow(() => missing.watchdog());
  });
});

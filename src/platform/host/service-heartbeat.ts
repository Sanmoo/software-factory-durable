import { spawn } from 'node:child_process';

/**
 * The liveness protocol of the controller's service unit. The Node runtime cannot address a unix datagram socket, so the signals go
 * through `systemd-notify`, found on the unit's PATH: `READY=1` ends the start (the unit is `Type=notify`) and `WATCHDOG=1` is one
 * completed polling cycle (the unit kills and restarts a controller that stops completing them). Outside systemd, with no
 * `NOTIFY_SOCKET` in the environment, nothing is called; and a `systemd-notify` that is missing or fails never reaches the controller.
 */
export type ServiceHeartbeat = { ready(): void; watchdog(): void };

export function createServiceHeartbeat(env: NodeJS.ProcessEnv = process.env): ServiceHeartbeat {
  const socket = env.NOTIFY_SOCKET;
  let started = false;
  const call = (assignment: 'READY=1' | 'WATCHDOG=1') => {
    try {
      const child = spawn('systemd-notify', [assignment], { stdio: 'ignore', env });
      child.on('error', () => {
        // A binary the PATH does not hold and a call that ends badly are both the unit's business, never the controller's.
      });
      child.unref();
    } catch {
      // A spawn that cannot even start changes nothing for the controller.
    }
  };
  return {
    /** Sent once, when the start is over and the controller answers; a repeated call after it is not a second start. */
    ready() {
      if (socket === undefined || started) return;
      started = true;
      call('READY=1');
    },
    /** One completed cycle. Never before the start ended: the watchdog only measures a controller that already answered. */
    watchdog() {
      if (socket === undefined || !started) return;
      call('WATCHDOG=1');
    },
  };
}

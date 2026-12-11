import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * A `systemd-notify` ahead of the real one on a PATH: it appends the arguments of every call to a file and exits with `code`, so a test
 * proves the unit's liveness signals (and their absence) without systemd. It executes no root, so the direct test of the signal and the
 * controller's composition test share this one preparation.
 */
export async function systemdNotifyStandIn(directory: string, code = 0) {
  const bin = join(directory, 'systemd-notify-bin');
  const calls = join(directory, 'systemd-notify-calls');
  await mkdir(bin);
  await writeFile(join(bin, 'systemd-notify'), `#!/bin/sh\necho "$*" >> '${calls}'\nexit ${code}\n`);
  await chmod(join(bin, 'systemd-notify'), 0o700);
  return { bin, signals: async () => (await readFile(calls, 'utf8').catch(() => '')).split('\n').filter(Boolean) };
}

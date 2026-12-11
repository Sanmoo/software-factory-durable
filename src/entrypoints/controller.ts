import { spawn, type ChildProcess } from 'node:child_process';
import type { Socket } from 'node:net';
import { fileURLToPath } from 'node:url';
import { controllerPaths, newFactoryDefinitionExitCode, onParentLost, prepareControllerLock, startFailureCause } from '../platform/host/index.js';

/**
 * The owner's environment: PATH and the C locale, plus ONLY the user-manager bus (real run qcand34-v1: without it `systemd-run --user` /
 * `systemctl --user` in the owner cannot reach the user manager, so no environment ever starts) and the unit's notification socket (the
 * owner completes the polling cycles, so it is the process that signals them). Taken from the caller when present, else the account's
 * standard user bus (`/run/user/<uid>`, as the Sandbox adapter's own unit gets). Never credentials, HOME or Node options.
 */
function ownerEnvironment(env: NodeJS.ProcessEnv, uid: number | undefined): Record<string, string> {
  const runtime = env.XDG_RUNTIME_DIR || (uid === undefined ? undefined : `/run/user/${uid}`);
  const bus = env.DBUS_SESSION_BUS_ADDRESS || (runtime ? `unix:path=${runtime}/bus` : undefined);
  return {
    PATH: env.PATH ?? '',
    LANG: 'C',
    LC_ALL: 'C',
    ...(runtime ? { XDG_RUNTIME_DIR: runtime } : {}),
    ...(bus ? { DBUS_SESSION_BUS_ADDRESS: bus } : {}),
    ...(env.NOTIFY_SOCKET === undefined ? {} : { NOTIFY_SOCKET: env.NOTIFY_SOCKET }),
  };
}

/** `upgrade <command> [...]` (ticket 33) runs the upgrade owner under the SAME canonical-storage lock instead of the controller owner. */
async function launch(root: string, upgrade: string[] | undefined): Promise<number> {
  const paths = await controllerPaths(root);
  if (Buffer.byteLength(paths.endpoint) > 103) throw new Error('SOCKET_PATH_TOO_LONG');
  await prepareControllerLock(paths.lockPath);
  const script = fileURLToPath(new URL(upgrade ? './controller/upgrade.js' : './controller/owner.js', import.meta.url));
  let owner: ChildProcess | undefined;
  let stopping = false;
  const interrupt = () => ((stopping = true), owner?.kill('SIGINT'));
  const terminate = () => ((stopping = true), owner?.kill('SIGTERM'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  onParentLost(terminate);
  try {
    for (;;) {
      owner = spawn(
        'flock',
        ['--exclusive', '--nonblock', '--no-fork', '--conflict-exit-code', '73', paths.lockPath, process.execPath, script, paths.root, ...(upgrade ?? [])],
        // fd 3: the owner's parent pipe (onParentLost); it crosses flock's no-fork exec.
        { stdio: ['inherit', 'inherit', 'inherit', 'pipe'], env: ownerEnvironment(process.env, process.getuid?.()) },
      );
      (owner.stdio[3] as Socket).unref();
      const running = owner;
      const code = await new Promise<number>((resolve, reject) => {
        running.once('error', reject);
        running.once('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      });
      // Recreated under the same lock file, not the same lock: the owner must itself be flock's locker (verifyControllerLock), so the lock is
      // free for an instant; a start that takes it then makes this flock exit 73, passed on below. Never two owners.
      if (code === newFactoryDefinitionExitCode && !stopping && !upgrade) continue;
      if (code === 73)
        console.error(JSON.stringify({ code: 'CONTROLLER_ALREADY_RUNNING', message: 'Canonical storage already has an owner; do not remove the lock file.' }));
      return code;
    }
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}
try {
  process.exitCode = await launch(process.argv[2] ?? '.', process.argv[3] === 'upgrade' ? process.argv.slice(4) : undefined);
} catch (error) {
  console.error(
    JSON.stringify({
      code: 'CONTROLLER_START_FAILED',
      ...startFailureCause(error),
      message:
        'Check the named private installation path (owner, no group/other access, regular file/directory) and flock prerequisites; no takeover or repair.',
    }),
  );
  process.exitCode = 3;
}

import { spawn, spawnSync } from 'node:child_process';
import { accessSync, closeSync, constants, mkdirSync, openSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface MachineLock {
  waitedMs: number;
  release(): void;
}

/** What the lock's place depends on about the machine: the account, its home and whether it has a runtime directory of its own. */
export interface LockHost {
  uid: number | undefined;
  home: string;
  /** Whether `path` is a directory this account owns and can write. */
  usable(path: string): boolean;
}

export function realLockHost(): LockHost {
  const uid = process.getuid?.();
  return {
    uid,
    home: homedir(),
    usable: path => {
      try {
        const info = statSync(path);
        if (!info.isDirectory() || info.uid !== uid) return false;
        accessSync(path, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/**
 * One heavy tier (ci/full) at a time on this machine, across worktrees and sessions. The lock is a file of the account's runtime
 * directory: XDG_RUNTIME_DIR, else the standard /run/user/<uid> when the account has it, so a session that exports the variable and one
 * that does not share one lock. A machine with no runtime directory (a guest without a login session) keeps it in the account's state
 * directory, which does not change with TMPDIR.
 */
export function machineLockPath(env: NodeJS.ProcessEnv = process.env, host: LockHost = realLockHost()): string {
  if (env.FACTORY_TEST_RUNNER_LOCK) return env.FACTORY_TEST_RUNNER_LOCK;
  const runtime = env.XDG_RUNTIME_DIR || (host.uid !== undefined && host.usable(`/run/user/${host.uid}`) ? `/run/user/${host.uid}` : undefined);
  if (runtime) return join(runtime, 'software-factory-test-runner.lock');
  return join(env.XDG_STATE_HOME || join(host.home, '.local/state'), 'software-factory/test-runner.lock');
}

/**
 * flock(1) on a descriptor this process keeps open: the lock belongs to the open file description, so it
 * outlives the short flock child and is released when this process closes it or dies (never left behind).
 * Node opens files close-on-exec, so test processes never inherit it.
 */
export async function acquireMachineLock(path: string, holder: Record<string, unknown>, log: (line: string) => void, now = Date.now): Promise<MachineLock> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  const started = now();
  const stdio = ['ignore', 'ignore', 'pipe', fd] as const;
  try {
    const attempt = spawnSync('flock', ['--nonblock', '--exclusive', '3'], { stdio: [...stdio] });
    if (attempt.error) throw attempt.error;
    if (attempt.status !== 0) {
      let current = 'unknown holder';
      try {
        current = readFileSync(`${path}.holder`, 'utf8').trim();
      } catch {
        /* holder note is advisory */
      }
      log(`machine lock busy (${current}); queued, waiting time is reported apart and not counted in the budget`);
      const status = await new Promise<number | null>((resolve, reject) => {
        const child = spawn('flock', ['--exclusive', '3'], { stdio: [...stdio] });
        child.once('error', reject);
        child.once('exit', code => resolve(code));
      });
      if (status !== 0) throw new Error(`TEST_RUNNER_LOCK_FAILED: flock exited ${status}`);
    }
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  try {
    writeFileSync(`${path}.holder`, JSON.stringify({ ...holder, since: new Date().toISOString() }) + '\n', { mode: 0o600 });
  } catch {
    /* advisory */
  }
  let released = false;
  return {
    waitedMs: now() - started,
    release: () => {
      if (!released) {
        released = true;
        closeSync(fd);
      }
    },
  };
}

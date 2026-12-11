export { workerBootstrapSchema, workerLaunchSchema, type WorkerLaunch } from './worker-bootstrap.js';
// The controller unit's liveness signals (READY=1, WATCHDOG=1) through `systemd-notify`, and none outside systemd.
export { createServiceHeartbeat, type ServiceHeartbeat } from './service-heartbeat.js';
// The MCP sources of an agent's bootstrap (Triager attempt, Builder Execution).
export { mcpSourcesSchema, type McpSources } from './mcp-sources.js';
// Private composition on an existing fixed child channel; no public tool/reader.
export {
  createSecretPublisher,
  createOwnerSecretReceiver,
  deliverSchema,
  interruptionCauseField,
  mcpCallsSchema,
  overageSchema,
  reviewContextRequestSchema,
  reviewContextResultSchema,
  reviewContextWriteSchema,
  reviewContextWriteTimeoutMs,
  secretChannelFailures,
  secretSyncLimit,
  secretSyncSetupMargin,
  type SecretChannelFailure,
} from './worker-secret-ipc.js';
// Ticket 59: the launch's session request budget and the Execution end of an owner-closed secret channel.
export { secretChannelEndCode, sessionRequestBudget } from './worker-launch.js';
// Confined Host reads of preserved Builder sessions (runtime tree, never guest paths).
export {
  copyPreservedSession,
  launchToolNames,
  observePreservedSession,
  observePreservedSessionOutcome,
  readConfinedFile,
  readPreservedSession,
  readSessionFile,
  sessionNeverWritten,
  sessionRefSchema,
  sessionRefusalSchema,
  sessionFileLimits,
  type HostSessionRef,
} from './worker-session-file.js';
// The one owner of the layout of a boot's runtime tree: its sessions, an invocation's session or usage record, a session read to preserve.
export {
  agentProfileDirectory,
  bootSessions,
  invocationSession,
  invocationUsageRecord,
  profileSessionsDirectory,
  profileUsageRecord,
  readSessionToPreserve,
  readSessionUsageRecord,
  recordWorkerLaunch,
  workerRuntimeDirectory,
  type WorkerLaunchRecord,
} from './boot-runtime-tree.js';
// Same fixed child channel: one ask_user notification per Builder activation and its Control ACK.
export { createQuestionSender, serveQuestionRelay, workerQuestionSchema, type WorkerQuestionRequest, type QuestionRelayAck } from './worker-question-ipc.js';
import { constants, statfs, stat, lstat, realpath, open, readdir, readFile } from 'node:fs/promises';
import type { BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { Socket } from 'node:net';
export { launchWorker, prepareReviewerContinuation, workerOwnerEndpoint, unitState, type HostedWorkerBoot } from './worker-launch.js';

/** A refused installation path, with the relative path that caused it (diagnosable; never repaired). */
export class InstallationPathError extends Error {
  constructor(
    readonly code: 'PRIVATE_INSTALLATION_REQUIRED' | 'UNSAFE_CONTROL_PATH',
    readonly path: string,
  ) {
    super(code);
  }
}
/** The diagnostic a start refusal carries besides its code (e.g. the adapter and Execution that refused it). */
const detailOf = (error: unknown) => (error instanceof Error && 'detail' in error && typeof error.detail === 'string' ? { detail: error.detail } : {});
/** Stable cause of a start refusal for operator diagnostics: an upper-case code from this codebase, and the relative path or the
 * diagnostic detail when known. */
export function startFailureCause(error: unknown): { cause: string; path?: string; detail?: string } {
  const message =
    error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message)
      ? error.message
      : error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code)
        ? `FS_${error.code}`
        : 'UNEXPECTED';
  return { cause: message, ...(error instanceof InstallationPathError ? { path: error.path } : {}), ...detailOf(error) };
}
export async function controllerPaths(root: string) {
  const canonicalRoot = await realpath(root);
  for (const directory of ['data', 'run', 'environments']) {
    const info = await lstat(join(canonicalRoot, directory));
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
      throw new InstallationPathError('PRIVATE_INSTALLATION_REQUIRED', directory);
    }
  }
  const storagePath = join(canonicalRoot, 'data', 'control.sqlite');
  const lockPath = join(canonicalRoot, 'data', 'control.lock');
  for (const path of [storagePath, lockPath]) {
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) {
        throw new InstallationPathError('UNSAFE_CONTROL_PATH', path === lockPath ? 'data/control.lock' : 'data/control.sqlite');
      }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }
  return { root: canonicalRoot, storagePath, lockPath, endpoint: join(canonicalRoot, 'run', 'control.sock') };
}

/** The owner's exit code for "a new Factory definition" (75 is the Painel's replaced release): the controller launcher recreates the owner. */
export const newFactoryDefinitionExitCode = 76;

export async function prepareControllerLock(lockPath: string): Promise<void> {
  const file = await open(lockPath, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW, 0o600);
  await file.close();
}

/**
 * The launcher chain (`factory run` → intermediate → owner under flock) passes each child the read end of a pipe on fd 3. Its end of file
 * means the parent died, even by SIGKILL, and is handled like SIGTERM. A process started without that pipe has no parent to watch.
 */
export function onParentLost(lost: () => void): void {
  let pipe: Socket;
  try {
    pipe = new Socket({ fd: 3, readable: true, writable: false });
  } catch {
    return; // fd 3 closed, or not a pipe (a file such as flock's lock when started outside the chain).
  }
  pipe
    .on('error', () => {})
    .once('close', lost)
    .resume()
    .unref();
}

/** Linux proof that this very process, after flock's no-fork exec, owns the stable lock. */
export async function verifyControllerLock(lockPath: string): Promise<void> {
  const lock = await lstat(lockPath, { bigint: true });
  const sameFile = (s: BigIntStats) =>
    s.isFile() && s.dev === lock.dev && s.ino === lock.ino && s.nlink === 1n && s.uid === BigInt(process.getuid?.() ?? -1) && !(s.mode & 0o077n);
  if (!sameFile(lock)) throw new Error('CONTROLLER_LOCK_REQUIRED');
  // Btrfs st_dev is per-subvolume and may differ from the superblock device in
  // /proc/locks. Correlate the lock-bearing inherited FD with the canonical file
  // via stat in the SAME namespace, not by dropping the device/identity check.
  // stat(fdpath) does not open/close/duplicate the inherited lock descriptor.
  for (const fd of await readdir('/proc/self/fd')) {
    if (!/^[0-9]+$/.test(fd)) continue;
    const path = `/proc/self/fd/${fd}`;
    try {
      if (!sameFile(await stat(path, { bigint: true }))) continue;
      const info = await readFile(`/proc/self/fdinfo/${fd}`, 'utf8');
      if (info.match(/^ino:\s+([0-9]+)$/m)?.[1] !== String(lock.ino)) continue;
      const owns = info.split('\n').some(line => {
        if (!line.startsWith('lock:')) return false;
        const fields = line.slice(5).trim().split(/\s+/);
        return (
          fields[1] === 'FLOCK' &&
          fields[2] === 'ADVISORY' &&
          fields[3] === 'WRITE' &&
          fields[4] === String(process.pid) &&
          fields[5]?.split(':')[2] === String(lock.ino) &&
          fields[6] === '0' &&
          fields[7] === 'EOF'
        );
      });
      if (owns && sameFile(await stat(path, { bigint: true })) && sameFile(await lstat(lockPath, { bigint: true }))) return;
    } catch {
      /* Closed/reused/inaccessible FD is not ownership evidence. */
    }
  }
  throw new Error('CONTROLLER_LOCK_REQUIRED');
}

export async function inspectStorage(path: string) {
  try {
    const fs = await statfs(path, { bigint: true });
    return {
      type: `0x${fs.type.toString(16)}`,
      availableBytes: (fs.bavail * fs.bsize).toString(),
      // Known remote/ephemeral filesystems cannot satisfy the persistent local storage contract.
      unsuitable: [0x6969n, 0xff534d42n, 0x01021994n, 0x858458f6n].includes(fs.type),
    };
  } catch {
    return undefined;
  }
}

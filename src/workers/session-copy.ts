// Confined reads of the copies the Records area keeps under `<root>/<workId>/sessions/`: the private canonical root, the private
// directories, the no-follow regular single-link file of this uid, not group/world-writable, bounded, and verified against the hash the
// Work recorded. The usage of a session and the sessions a Retro hands over read those copies by these same rules; nothing is followed
// or repaired.
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { sessionFormats, type SessionFormat } from '../contracts/index.js';
import { sessionFileLimits } from '../platform/host/index.js';

export type CopyFailure = { state: 'lost' | 'unavailable' | 'altered'; code: string };
const copyCodes = {
  session: { missing: 'SESSION_COPY_MISSING', mismatch: 'SESSION_COPY_HASH_MISMATCH' },
  usage: { missing: 'USAGE_RECORD_COPY_MISSING', mismatch: 'USAGE_RECORD_COPY_HASH_MISMATCH' },
} as const;

const privateCopyDirectory = async (path: string) => {
  const info = await lstat(path);
  return info.isDirectory() && info.uid === process.getuid?.() && !(info.mode & 0o077);
};
/** A regular single-link file of this uid, not writable by others, bounded; empty only for a usage record. */
const safeCopy = (info: Stats, kind: keyof typeof copyCodes) =>
  info.isFile() &&
  info.nlink === 1 &&
  info.uid === process.getuid?.() &&
  !(info.mode & 0o022) &&
  (info.size > 0 || kind === 'usage') &&
  info.size <= sessionFileLimits.maxBytes;
/** Opens `<root>/<workId>/sessions/<file>` confined: canonical root, private directories, no-follow. */
async function openCopy(root: string, workId: string, file: string, kind: keyof typeof copyCodes): Promise<FileHandle | CopyFailure> {
  try {
    if ((await realpath(root)) !== root) return { state: 'unavailable', code: 'SESSION_ROOT_NOT_CANONICAL' };
    for (const directory of [join(root, workId), join(root, workId, 'sessions')])
      if (!(await privateCopyDirectory(directory))) return { state: 'unavailable', code: 'SESSION_COPY_PATH_UNSAFE' };
    return await open(join(root, workId, 'sessions', file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { state: 'lost', code: copyCodes[kind].missing }
      : { state: 'unavailable', code: 'SESSION_COPY_PATH_UNSAFE' };
  }
}
/** One file of a Records copy, read confined and checked against `sha256`; or why it cannot be read. */
export async function readCopy(root: string, workId: string, file: string, sha256: string, kind: keyof typeof copyCodes): Promise<Buffer | CopyFailure> {
  const handle = await openCopy(root, workId, file, kind);
  if ('state' in handle) return handle;
  try {
    const info = await handle.stat();
    if (!safeCopy(info, kind)) return { state: 'unavailable', code: 'SESSION_COPY_UNSAFE' };
    const data = await handle.readFile();
    if (data.length !== info.size || createHash('sha256').update(data).digest('hex') !== sha256) return { state: 'altered', code: copyCodes[kind].mismatch };
    return data;
  } catch {
    return { state: 'unavailable', code: 'SESSION_COPY_UNREADABLE' };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The JSONL v3 header id of a session's first line, or null. */
export function sessionHeader(data: Buffer): { id: string } | null {
  const end = data.indexOf(0x0a);
  try {
    const value = JSON.parse(data.subarray(0, end < 0 ? data.length : end).toString('utf8')) as Record<string, unknown>;
    return value.type === 'session' && value.version === 3 && typeof value.id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value.id) ? { id: value.id } : null;
  } catch {
    return null;
  }
}

const workName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const copyName = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(--rv-[0-9a-f]{16})?$/;
const sha256Hex = /^[0-9a-f]{64}$/;

/**
 * Reads one preserved session copy of a Work confined and verified against its recorded hash: the same rules the usage of a session
 * obeys. A session in the Pi format must carry its header; a Claude Code session is opaque, as its Harness wrote it. Nothing is followed
 * or repaired: an unsafe, altered or missing copy comes back with its code.
 */
export async function readPreservedSessionCopy(
  root: string,
  copy: { workId: string; name: string; sha256: string; format: SessionFormat },
): Promise<{ state: 'read'; data: Buffer; sha256: string } | { state: 'unavailable'; code: string }> {
  if (!workName.test(copy.workId) || !copyName.test(copy.name) || !sha256Hex.test(copy.sha256))
    return { state: 'unavailable', code: 'SESSION_COPY_NAME_INVALID' };
  if (!(Object.values(sessionFormats) as string[]).includes(copy.format)) return { state: 'unavailable', code: 'SESSION_FORMAT_INVALID' };
  const read = await readCopy(root, copy.workId, `${copy.name}.jsonl`, copy.sha256, 'session');
  if (!Buffer.isBuffer(read)) return { state: 'unavailable', code: read.code };
  if (copy.format === sessionFormats.pi && !sessionHeader(read)) return { state: 'unavailable', code: 'SESSION_HEADER_INVALID' };
  return { state: 'read', data: read, sha256: createHash('sha256').update(read).digest('hex') };
}

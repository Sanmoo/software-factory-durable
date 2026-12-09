// Ticket 29 (spec §12.1): model usage of ONE preserved session, found and read confined here and measured by the adapter of its Harness
// (`harness/`). Read-only; the Harness's cost is its catalog-price estimate, never an invoice; no price is computed here.
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import type { Harness } from '../contracts/index.js';
import {
  invocationSession,
  invocationUsageRecord,
  readConfinedFile,
  readSessionFile,
  readSessionUsageRecord,
  sessionFileLimits,
  workerRuntimeDirectory,
} from '../platform/host/index.js';
import { sessionUsage, type SessionUsage } from './harness/index.js';

export type { SessionTokens, SessionUsage, SessionUsageEntry } from './harness/index.js';

/** The usage the adapter of `harness` measures, with the integrity the caller established. */
function measured(harness: Harness, data: Buffer, sessionId: string, integrity: 'verified' | 'unverified'): SessionUsage {
  const usage = sessionUsage(harness, data, sessionId);
  return usage.state === 'read' ? { ...usage, integrity } : usage;
}

/** The usage record of a Claude Code worker, read confined, with the integrity the caller established. */
function claudeCodeRecordUsage(read: Awaited<ReturnType<typeof readConfinedFile>>, integrity: 'verified' | 'unverified'): SessionUsage {
  if (read.state === 'lost') return { state: 'lost', code: 'USAGE_RECORD_MISSING' };
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  // The record names its session itself.
  return measured('claude-code', read.data, '', integrity);
}

/**
 * The usage of a preserved Claude Code session `ref`, from the record its worker kept beside it: the session itself is only checked against
 * its recorded hash, never interpreted; a Reviewer's has none, so its record is read unverified. Undefined when its worker kept no record:
 * a Pi session.
 */
async function claudeCodeSessionUsage(root: string, ref: string, sha256: string | undefined): Promise<SessionUsage | undefined> {
  const usage = claudeCodeRecordUsage(await readSessionUsageRecord(root, ref), sha256 === undefined ? 'unverified' : 'verified');
  if (usage.state === 'lost') return undefined;
  if (sha256 === undefined) return usage;
  const session = await readConfinedFile(root, ref);
  if (session.state === 'lost') return { state: 'lost', code: session.code };
  if (session.state !== 'read') return { state: 'unavailable', code: session.code };
  if (session.sha256 !== sha256) return { state: 'altered', code: 'SESSION_HASH_MISMATCH' };
  return usage;
}

/**
 * Reads a session by its recorded Builder `ref` (hash-checked) or a reviewer's recorded absolute `file`, bound to ONE boot of the Work: the
 * session must lie in that boot's runtime tree (`boot`, from the Execution record). A path outside it, with `..`, or not normalized is foreign:
 * `unavailable`, never measured. A reviewer session has no recorded hash: it is read but `unverified` (never complete).
 */
/** The JSONL v3 header id of a session's first line, or null. */
function sessionHeader(data: Buffer): { id: string } | null {
  const end = data.indexOf(0x0a);
  try {
    const value = JSON.parse(data.subarray(0, end < 0 ? data.length : end).toString('utf8')) as Record<string, unknown>;
    return value.type === 'session' && value.version === 3 && typeof value.id === 'string' && /^[A-Za-z0-9-]{1,128}$/.test(value.id) ? { id: value.id } : null;
  } catch {
    return null;
  }
}

type CopyFailure = Exclude<SessionUsage, { state: 'read' }>;
const copyCodes = {
  session: { missing: 'SESSION_COPY_MISSING', mismatch: 'SESSION_COPY_HASH_MISMATCH' },
  usage: { missing: 'USAGE_RECORD_COPY_MISSING', mismatch: 'USAGE_RECORD_COPY_HASH_MISMATCH' },
};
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
/** One file of a Records copy, read confined and checked against `sha256`; or why it cannot be measured. */
async function readCopy(root: string, workId: string, file: string, sha256: string, kind: keyof typeof copyCodes): Promise<Buffer | CopyFailure> {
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

/**
 * Usage of a Records session copy `<root>/<workId>/sessions/<name>.jsonl` (preserved before its environment was removed), read
 * confined (private directories, no-follow, regular single-link file of this uid, bounded) and verified against the hash retention recorded.
 * A copy preserved with the usage record of its Claude Code worker (`usage`, its recorded hash) is measured by that record, with the
 * integrity its runtime gave: a Reviewer's (`--rv-` copy) has no recorded session hash, so it stays `unverified`.
 */
export async function observeSessionCopyUsage(
  root: string,
  copy: { workId: string; name: string; sha256: string; usage?: { sha256: string } },
): Promise<SessionUsage> {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(copy.workId) || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}(--rv-[0-9a-f]{16})?$/.test(copy.name)) {
    return { state: 'unavailable', code: 'SESSION_COPY_NAME_INVALID' };
  }
  const data = await readCopy(root, copy.workId, `${copy.name}.jsonl`, copy.sha256, 'session');
  if (!Buffer.isBuffer(data)) return data;
  if (copy.usage) {
    const record = await readCopy(root, copy.workId, `${copy.name}.usage.jsonl`, copy.usage.sha256, 'usage');
    if (!Buffer.isBuffer(record)) return record;
    return measured('claude-code', record, '', copy.name.includes('--rv-') ? 'unverified' : 'verified');
  }
  const header = sessionHeader(data);
  if (!header) return { state: 'unavailable', code: 'SESSION_HEADER_INVALID' };
  return measured('pi', data, header.id, 'verified');
}

/** Cache of hash-verified observations keyed by the file identity (ref, recorded hash, inode, size, mtime): a changed file is read again. */
export type SessionUsageCache = Map<string, SessionUsage>;
/** The confined `ref` of a session in the runtime tree of `boot`, or why it is not one of that boot's. */
function executionRef(root: string, session: { ref: string } | { file: string }, boot: string | null): { ref: string } | SessionUsage {
  let ref: string;
  if ('ref' in session) ref = session.ref;
  else {
    if (!isAbsolute(session.file) || normalize(session.file) !== session.file) return { state: 'unavailable', code: 'SESSION_FILE_NOT_NORMALIZED' };
    ref = relative(root, session.file).split(sep).join('/');
  }
  if (ref.split('/').some(part => part === '..' || part === '.' || part === '')) return { state: 'unavailable', code: 'SESSION_NOT_OF_EXECUTION' };
  let runtime: string;
  try {
    if (!boot) throw new Error('NO_BOOT');
    runtime = relative(root, workerRuntimeDirectory(root, boot)).split(sep).join('/');
  } catch {
    return { state: 'unavailable', code: 'SESSION_BOOT_UNKNOWN' };
  }
  return ref.startsWith(`${runtime}/`) ? { ref } : { state: 'unavailable', code: 'SESSION_NOT_OF_EXECUTION' };
}

export async function observeSessionUsage(
  root: string,
  session: { ref: string; sha256: string } | { file: string },
  boot: string | null,
  cache?: SessionUsageCache,
): Promise<SessionUsage> {
  const located = executionRef(root, session, boot);
  if (!('ref' in located)) return located;
  const { ref } = located;
  const claudeCode = await claudeCodeSessionUsage(root, ref, 'sha256' in session ? session.sha256 : undefined);
  if (claudeCode) return claudeCode;
  const info = 'sha256' in session && cache ? await lstat(join(root, ref)).catch(() => null) : null;
  const key = info && 'sha256' in session ? `${ref}:${session.sha256}:${info.ino}:${info.size}:${info.mtimeMs}` : null;
  const cached = key ? cache!.get(key) : undefined;
  if (cached) return cached;
  const read = await readSessionFile(root, ref);
  if (read.state === 'lost') return { state: 'lost', code: read.code };
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  if ('sha256' in session && read.sha256 !== session.sha256) return { state: 'altered', code: 'SESSION_HASH_MISMATCH' };
  const result = measured('pi', read.data, read.sessionId, 'sha256' in session ? 'verified' : 'unverified');
  if (key && cache) {
    if (cache.size >= 1024) cache.delete(cache.keys().next().value!);
    cache.set(key, result);
  }
  return result;
}

/**
 * Usage of the session a Builder invocation left in the runtime tree of `boot` although it never returned it (its
 * boot was lost), found by the launch record of its worker directory. No hash was ever recorded for it: read `unverified`, never complete.
 * A Reviewer's invocation is measured only from the usage record of a worker on Claude Code.
 */
export async function observeInvocationSessionUsage(
  root: string,
  invocation: { workId: string; executionId: string; invocationId: string },
  boot: string | null,
): Promise<SessionUsage> {
  try {
    // An unknown or malformed boot names no runtime tree.
    if (!boot) throw new Error('NO_BOOT');
    workerRuntimeDirectory(root, boot);
  } catch {
    return { state: 'unavailable', code: 'SESSION_BOOT_UNKNOWN' };
  }
  const record = await invocationUsageRecord(root, boot, invocation);
  if (record) return claudeCodeRecordUsage(await readConfinedFile(root, record, { allowEmpty: true }), 'unverified');
  const found = await invocationSession(root, boot, invocation);
  if (found.state !== 'found') return found;
  const read = await readSessionFile(root, found.ref);
  if (read.state === 'lost') return { state: 'lost', code: read.code };
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  return measured('pi', read.data, read.sessionId, 'unverified');
}

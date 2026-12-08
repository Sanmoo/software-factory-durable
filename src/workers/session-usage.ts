// Ticket 29 (spec §12.1): model usage of ONE preserved Pi session (JSONL v3), as the SDK itself recorded it per assistant message, usage
// entry, compaction or branch summary. Read-only; the SDK's cost is its catalog-price estimate, never an invoice; no price is computed here.
import { createHash } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises';
import { isAbsolute, join, normalize, relative, sep } from 'node:path';
import { z } from 'zod';
import {
  readConfinedFile,
  readSessionFile,
  sessionFileLimits,
  sessionRefOfInvocation,
  usageRefOfInvocation,
  usageRefOfSession,
  workerRuntimeDirectory,
} from '../platform/host/index.js';

export type SessionTokens = { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
export type SessionUsageEntry = {
  id: string;
  provider: string | null;
  model: string | null;
  outcome: 'ok' | 'error' | 'aborted' | 'other';
  tokens: SessionTokens;
  cost: number | null;
};
/** `integrity`: `verified` = the bytes match the hash recorded for this session; `unverified` = no hash was recorded (reviewer sessions). */
export type SessionUsage =
  | { state: 'read'; sessionId: string; entries: SessionUsageEntry[]; malformed: number; integrity?: 'verified' | 'unverified' }
  | { state: 'lost' | 'unavailable' | 'altered'; code: string };

const count = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);
const text = (value: unknown) => (typeof value === 'string' && value.length <= 256 ? value : null);

/** Usage entries of a session file's content. An entry that carries a usage object we cannot read is counted as `malformed` (a gap). */
export function sessionUsage(data: Buffer, sessionId: string): Extract<SessionUsage, { state: 'read' }> {
  const entries: SessionUsageEntry[] = [];
  let malformed = 0;
  const lines = data.toString('utf8').split('\n');
  for (let index = 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim()) continue;
    let value: Record<string, unknown>;
    try {
      value = JSON.parse(line) as Record<string, unknown>;
    } catch {
      malformed++;
      continue;
    }
    if (!value || typeof value !== 'object') {
      malformed++;
      continue;
    }
    const message = value.type === 'message' && value.message && typeof value.message === 'object' ? (value.message as Record<string, unknown>) : null;
    const usage = (
      message?.role === 'assistant'
        ? message.usage
        : value.type === 'usage' || value.type === 'compaction' || value.type === 'branch_summary'
          ? value.usage
          : undefined
    ) as Record<string, unknown> | undefined;
    if (usage === undefined) continue;
    const id = text(value.id);
    const input = count(usage?.input),
      output = count(usage?.output),
      cacheRead = count(usage?.cacheRead),
      cacheWrite = count(usage?.cacheWrite);
    if (!id || input === null || output === null || cacheRead === null || cacheWrite === null) {
      malformed++;
      continue;
    }
    const total = count(usage.totalTokens) ?? input + output + cacheRead + cacheWrite;
    const cost = usage.cost && typeof usage.cost === 'object' ? count((usage.cost as Record<string, unknown>).total) : null;
    const stop = message ? message.stopReason : undefined;
    entries.push({
      id,
      provider: text(message?.provider ?? value.provider),
      model: text(message?.model ?? value.model),
      outcome: stop === 'error' ? 'error' : stop === 'aborted' ? 'aborted' : message ? 'ok' : 'other',
      tokens: { input, output, cacheRead, cacheWrite, total },
      cost,
    });
  }
  return { state: 'read', sessionId, entries, malformed };
}

const tokenCount = z.number().int().nonnegative();
const usageLine = z.discriminatedUnion('type', [
  z.object({ type: z.literal('session'), id: z.string().regex(/^[A-Za-z0-9-]{1,128}$/) }),
  z.object({
    type: z.literal('response'),
    id: z.string().min(1).max(256),
    model: z.string().max(256),
    tokens: z.object({ input: tokenCount, output: tokenCount, cacheRead: tokenCount, cacheWrite: tokenCount }),
  }),
  z.object({ type: z.literal('turn'), id: z.string().min(1).max(256), cost: z.number().nonnegative() }),
]);
export type ClaudeCodeUsageLine = z.infer<typeof usageLine>;

const usageLineOf = (text: string) => {
  try {
    return usageLine.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
};
const responseEntry = (line: Extract<ClaudeCodeUsageLine, { type: 'response' }>): SessionUsageEntry => ({
  id: line.id,
  provider: 'anthropic',
  model: line.model,
  outcome: 'ok',
  tokens: { ...line.tokens, total: line.tokens.input + line.tokens.output + line.tokens.cacheRead + line.tokens.cacheWrite },
  cost: null,
});

/**
 * Usage of the record a worker on Claude Code keeps (`claude-code-session.ts`), never of its native session. Each response carries its
 * tokens. The Harness prices a turn as a whole: its estimate goes to the turn's last response and 0 to the others, and the responses of a
 * turn that never ended (its worker died) have no cost. A record with no session line names no session: unavailable.
 */
export function claudeCodeUsage(data: Buffer): SessionUsage {
  const entries: SessionUsageEntry[] = [];
  let sessionId: string | undefined;
  let malformed = 0;
  let turn: SessionUsageEntry[] = [];
  for (const text of data
    .toString('utf8')
    .split('\n')
    .filter(item => item.trim())) {
    const line = usageLineOf(text);
    if (!line) malformed++;
    else if (line.type === 'session') sessionId ??= line.id;
    else if (line.type === 'response') {
      turn.push(responseEntry(line));
      entries.push(turn.at(-1)!);
    } else {
      for (const entry of turn) entry.cost = 0;
      if (turn.length) turn.at(-1)!.cost = line.cost;
      else if (line.cost > 0)
        entries.push({
          id: line.id,
          provider: 'anthropic',
          model: null,
          outcome: 'other',
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          cost: line.cost,
        });
      turn = [];
    }
  }
  return sessionId ? { state: 'read', sessionId, entries, malformed } : { state: 'unavailable', code: 'USAGE_RECORD_INVALID' };
}

/** The usage record of a Claude Code worker, by its confined `ref`, with the integrity the caller established. */
async function claudeCodeRecordUsage(root: string, ref: string, integrity: 'verified' | 'unverified'): Promise<SessionUsage> {
  const read = await readConfinedFile(root, ref, { allowEmpty: true });
  if (read.state === 'lost') return { state: 'lost', code: 'USAGE_RECORD_MISSING' };
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  const usage = claudeCodeUsage(read.data);
  return usage.state === 'read' ? { ...usage, integrity } : usage;
}

/**
 * The usage of a preserved Claude Code session `ref`, from the record its worker kept beside it: the session itself is only checked against
 * its recorded hash, never interpreted; a Reviewer's has none, so its record is read unverified. Undefined when its worker kept no record:
 * a Pi session.
 */
async function claudeCodeSessionUsage(root: string, ref: string, sha256: string | undefined): Promise<SessionUsage | undefined> {
  const usage = await claudeCodeRecordUsage(root, usageRefOfSession(ref), sha256 === undefined ? 'unverified' : 'verified');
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
 * Ticket 30: usage of a Records session copy `<root>/<workId>/sessions/<name>.jsonl` (preserved before its environment was removed), read
 * confined (private directories, no-follow, regular single-link file of this uid, bounded) and verified against the hash retention recorded.
 * #584: a copy preserved with the usage record of its Claude Code worker (`usage`, its recorded hash) is measured by that record, with the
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
    const usage = claudeCodeUsage(record);
    return usage.state === 'read' ? { ...usage, integrity: copy.name.includes('--rv-') ? 'unverified' : 'verified' } : usage;
  }
  const header = sessionHeader(data);
  if (!header) return { state: 'unavailable', code: 'SESSION_HEADER_INVALID' };
  return { ...sessionUsage(data, header.id), integrity: 'verified' };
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
  const result: SessionUsage = { ...sessionUsage(read.data, read.sessionId), integrity: 'sha256' in session ? 'verified' : 'unverified' };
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
  let runtime: string;
  try {
    if (!boot) throw new Error('NO_BOOT');
    runtime = workerRuntimeDirectory(root, boot);
  } catch {
    return { state: 'unavailable', code: 'SESSION_BOOT_UNKNOWN' };
  }
  const record = await usageRefOfInvocation(root, runtime, invocation);
  if (record) return claudeCodeRecordUsage(root, record, 'unverified');
  const found = await sessionRefOfInvocation(root, runtime, invocation);
  if (found.state !== 'found') return found;
  const read = await readSessionFile(root, found.ref);
  if (read.state === 'lost') return { state: 'lost', code: read.code };
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  return { ...sessionUsage(read.data, read.sessionId), integrity: 'unverified' };
}

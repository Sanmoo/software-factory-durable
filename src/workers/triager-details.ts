// The local details a Triager attempt leaves under `<root>/triage/a/<attempt>`: its bootstrap (which holds the activation prompt, so the
// Ticket text), its session file and, on Claude Code, its usage record. Read only for the explicit transcript command and for usage; removed
// whole by the retention or an explicit cleanup. An attempt is named by its reference, never by a path: a session an attempt left without
// reporting it (the agent was killed) is found all the same.
import { constants } from 'node:fs';
import { lstat, open, readdir, rm } from 'node:fs/promises';
import { triageAttemptPattern } from '../contracts/index.js';
import { join } from 'node:path';
import { agentProfileDirectory, profileSessionsDirectory, profileUsageRecord } from '../platform/host/index.js';
import { claudeCodeUsage, sessionUsage, type SessionUsage } from './session-usage.js';
import { triagerAttemptDirectory } from './triager.js';

const maxUsageBytes = 64 * 1024 * 1024;
type Found = { state: 'found'; files: { path: string; bytes: number }[] } | { state: 'absent' } | { state: 'unavailable'; code: string };

const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
/** The session files of an attempt, oldest first (the SDK names them by their start instant). Only regular files directly there. */
async function sessionsOf(root: string, attempt: string): Promise<Found> {
  if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'unavailable', code: 'TRIAGE_ATTEMPT_INVALID' };
  const directory = profileSessionsDirectory(agentProfileDirectory(triagerAttemptDirectory(root, attempt)));
  try {
    const files: { path: string; bytes: number }[] = [];
    for (const name of (await readdir(directory)).filter(item => item.endsWith('.jsonl')).sort()) {
      const info = await lstat(join(directory, name));
      if (info.isFile()) files.push({ path: join(directory, name), bytes: info.size });
    }
    return files.length ? { state: 'found', files } : { state: 'absent' };
  } catch (error) {
    return missing(error) ? { state: 'absent' } : { state: 'unavailable', code: 'TRIAGE_SESSION_UNREADABLE' };
  }
}
/**
 * The file an attempt's usage is read from: the usage record an attempt on Claude Code keeps beside its session, never that native session;
 * otherwise its latest Pi session, which carries its own usage.
 */
async function usageSource(root: string, attempt: string): Promise<{ path: string; bytes: number; claudeCode: boolean } | SessionUsage> {
  const found = await sessionsOf(root, attempt);
  if (found.state === 'unavailable') return found;
  const record = profileUsageRecord(agentProfileDirectory(triagerAttemptDirectory(root, attempt)));
  try {
    const info = await lstat(record);
    return info.isFile() ? { path: record, bytes: info.size, claudeCode: true } : { state: 'unavailable', code: 'TRIAGE_SESSION_UNREADABLE' };
  } catch (error) {
    if (!missing(error)) return { state: 'unavailable', code: 'TRIAGE_SESSION_UNREADABLE' };
  }
  return found.state === 'found' ? { ...found.files.at(-1)!, claudeCode: false } : { state: 'lost', code: 'TRIAGE_SESSION_ABSENT' };
}
/** `length` bytes of `path` from `offset`, without following a link. */
async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close().catch(() => {});
  }
}
/** The end of the last whole UTF-8 character of a page that does not reach the end of the file. */
function characterBoundary(data: Buffer): number {
  let end = data.length;
  while (end > 0 && (data[end - 1]! & 0xc0) === 0x80) end--;
  if (end === 0) return data.length;
  const lead = data[end - 1]!;
  const width = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
  return end - 1 + width <= data.length ? data.length : end - 1;
}

/** The detail store of the Triager attempts of one installation root. */
export function createTriagerDetails(root: string) {
  return {
    async inventory(attempt: string) {
      const found = await sessionsOf(root, attempt);
      if (found.state !== 'found') return found;
      return { state: 'listed' as const, sessions: found.files.length, bytes: found.files.reduce((sum, file) => sum + file.bytes, 0) };
    },
    /** One page of the attempt's latest session file. */
    async read(input: { attempt: string; offset: number; limit: number }) {
      const found = await sessionsOf(root, input.attempt);
      if (found.state !== 'found') return found;
      const file = found.files.at(-1)!;
      try {
        const data = await readRange(file.path, input.offset, Math.max(0, Math.min(input.limit, file.bytes - input.offset)));
        const end = input.offset + data.length >= file.bytes ? data.length : characterBoundary(data);
        return { state: 'read' as const, text: data.subarray(0, end).toString('utf8'), nextOffset: input.offset + end, bytes: file.bytes };
      } catch {
        return { state: 'unavailable' as const, code: 'TRIAGE_SESSION_UNREADABLE' };
      }
    },
    async usage(attempt: string): Promise<SessionUsage> {
      const file = await usageSource(root, attempt);
      if ('state' in file) return file;
      if (file.bytes > maxUsageBytes) return { state: 'unavailable', code: 'TRIAGE_SESSION_TOO_LARGE' };
      try {
        const data = await readRange(file.path, 0, file.bytes);
        const usage = file.claudeCode ? claudeCodeUsage(data) : sessionUsage(data, attempt);
        // No hash was ever recorded for a Triager session or record: it is read as it is, never as verified.
        return usage.state === 'read' ? { ...usage, integrity: 'unverified' } : usage;
      } catch {
        return { state: 'unavailable', code: 'TRIAGE_SESSION_UNREADABLE' };
      }
    },
    async remove(attempt: string) {
      if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'failed' as const, code: 'TRIAGE_ATTEMPT_INVALID' };
      const directory = triagerAttemptDirectory(root, attempt);
      try {
        await lstat(directory);
      } catch (error) {
        return missing(error) ? { state: 'absent' as const } : { state: 'failed' as const, code: 'TRIAGE_DETAILS_UNREADABLE' };
      }
      try {
        await rm(directory, { recursive: true, force: true });
        return { state: 'removed' as const };
      } catch {
        return { state: 'failed' as const, code: 'TRIAGE_DETAILS_REMOVAL_FAILED' };
      }
    },
  };
}

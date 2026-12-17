// The files an investigation attempt (a Triager's or a Retrospector's) leaves for usage and transcripts, under its own attempt directory:
// its preserved session and, on Claude Code, its usage record. Shared by both roles so locating them and their error codes never drift.
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { triageAttemptPattern, type Harness } from '../contracts/index.js';
import { agentProfileDirectory, profileSessionsDirectory, profileUsageRecord } from '../platform/host/index.js';
import { sessionUsage, type SessionUsage } from './harness/index.js';

const maxUsageBytes = 64 * 1024 * 1024;
export type AttemptFiles = { state: 'found'; files: { path: string; bytes: number }[] } | { state: 'absent' } | { state: 'unavailable'; code: string };
/** Where one investigation role keeps its attempts, and the prefix of its error codes (`TRIAGE`, `RETROSPECTOR`). */
export type AttemptDetails = { directory: (root: string, attempt: string) => string; codePrefix: string };
export const attemptCode = (layout: AttemptDetails, suffix: string) => `${layout.codePrefix}_${suffix}`;
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** The session files of an attempt, oldest first (the SDK names them by their start instant). Only regular files directly there. */
export async function attemptSessions(root: string, attempt: string, layout: AttemptDetails): Promise<AttemptFiles> {
  if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'unavailable', code: attemptCode(layout, 'ATTEMPT_INVALID') };
  const directory = profileSessionsDirectory(agentProfileDirectory(layout.directory(root, attempt)));
  try {
    const files: { path: string; bytes: number }[] = [];
    for (const name of (await readdir(directory)).filter(item => item.endsWith('.jsonl')).sort()) {
      const info = await lstat(join(directory, name));
      if (info.isFile()) files.push({ path: join(directory, name), bytes: info.size });
    }
    return files.length ? { state: 'found', files } : { state: 'absent' };
  } catch (error) {
    return missing(error) ? { state: 'absent' } : { state: 'unavailable', code: attemptCode(layout, 'SESSION_UNREADABLE') };
  }
}

/**
 * The file an attempt's usage is read from: the usage record an attempt on Claude Code keeps beside its session, never that native session;
 * otherwise its latest Pi session, which carries its own usage.
 */
async function usageSource(root: string, attempt: string, layout: AttemptDetails): Promise<{ path: string; bytes: number; harness: Harness } | SessionUsage> {
  const found = await attemptSessions(root, attempt, layout);
  if (found.state === 'unavailable') return found;
  const record = profileUsageRecord(agentProfileDirectory(layout.directory(root, attempt)));
  try {
    const info = await lstat(record);
    return info.isFile()
      ? { path: record, bytes: info.size, harness: 'claude-code' }
      : { state: 'unavailable', code: attemptCode(layout, 'SESSION_UNREADABLE') };
  } catch (error) {
    if (!missing(error)) return { state: 'unavailable', code: attemptCode(layout, 'SESSION_UNREADABLE') };
  }
  return found.state === 'found' ? { ...found.files.at(-1)!, harness: 'pi' } : { state: 'lost', code: attemptCode(layout, 'SESSION_ABSENT') };
}

/** `length` bytes of `path` from `offset`, without following a link. */
export async function readRange(path: string, offset: number, length: number): Promise<Buffer> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const buffer = Buffer.alloc(length);
    const { bytesRead } = await file.read(buffer, 0, length, offset);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close().catch(() => {
      // The read is already answered; a handle that fails to close only ends with the process.
    });
  }
}

/** The model usage of an attempt's session or record, as the Harness wrote it (no hash is recorded: read as it is, unverified). */
export async function attemptUsage(root: string, attempt: string, layout: AttemptDetails): Promise<SessionUsage> {
  const file = await usageSource(root, attempt, layout);
  if ('state' in file) return file;
  if (file.bytes > maxUsageBytes) return { state: 'unavailable', code: attemptCode(layout, 'SESSION_TOO_LARGE') };
  try {
    const usage = sessionUsage(file.harness, await readRange(file.path, 0, file.bytes), attempt);
    return usage.state === 'read' ? { ...usage, integrity: 'unverified' } : usage;
  } catch {
    return { state: 'unavailable', code: attemptCode(layout, 'SESSION_UNREADABLE') };
  }
}

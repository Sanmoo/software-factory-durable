// What one Retrospector attempt leaves under `<root>/retro/a/<attempt>`: its bootstrap (which holds the activation prompt), its session
// file and, on Claude Code, its usage record, where the cost of the Retro is read. Read only for `usage` and the removal the tests do; an
// attempt is named by its reference, never by a path.
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { triageAttemptPattern, type Harness } from '../contracts/index.js';
import { agentProfileDirectory, profileSessionsDirectory, profileUsageRecord } from '../platform/host/index.js';
import { sessionUsage, type SessionUsage } from './harness/index.js';
import { retrospectorAttemptDirectory } from './retrospector.js';

const maxUsageBytes = 64 * 1024 * 1024;
type Found = { state: 'found'; files: { path: string; bytes: number }[] } | { state: 'absent' } | { state: 'unavailable'; code: string };
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** The session files of an attempt, oldest first (the SDK names them by their start instant). Only regular files directly there. */
async function sessionsOf(root: string, attempt: string): Promise<Found> {
  if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'unavailable', code: 'RETROSPECTOR_ATTEMPT_INVALID' };
  const directory = profileSessionsDirectory(agentProfileDirectory(retrospectorAttemptDirectory(root, attempt)));
  try {
    const files: { path: string; bytes: number }[] = [];
    for (const name of (await readdir(directory)).filter(item => item.endsWith('.jsonl')).sort()) {
      const info = await lstat(join(directory, name));
      if (info.isFile()) files.push({ path: join(directory, name), bytes: info.size });
    }
    return files.length ? { state: 'found', files } : { state: 'absent' };
  } catch (error) {
    return missing(error) ? { state: 'absent' } : { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
  }
}

/**
 * The file an attempt's usage is read from: the usage record an attempt on Claude Code keeps beside its session, never that native session;
 * otherwise its latest Pi session, which carries its own usage.
 */
async function usageSource(root: string, attempt: string): Promise<{ path: string; bytes: number; harness: Harness } | SessionUsage> {
  const found = await sessionsOf(root, attempt);
  if (found.state === 'unavailable') return found;
  const record = profileUsageRecord(agentProfileDirectory(retrospectorAttemptDirectory(root, attempt)));
  try {
    const info = await lstat(record);
    return info.isFile() ? { path: record, bytes: info.size, harness: 'claude-code' } : { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
  } catch (error) {
    if (!missing(error)) return { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
  }
  return found.state === 'found' ? { ...found.files.at(-1)!, harness: 'pi' } : { state: 'lost', code: 'RETROSPECTOR_SESSION_ABSENT' };
}

/** The sessions the Retrospector attempts of one installation root leave, read for the cost of a Retro. */
export function createRetrospectorDetails(root: string) {
  return {
    /** Model usage of the attempt's session as the Harness recorded it (no hash was ever recorded: read as it is, unverified). */
    async usage(attempt: string): Promise<SessionUsage> {
      const file = await usageSource(root, attempt);
      if ('state' in file) return file;
      if (file.bytes > maxUsageBytes) return { state: 'unavailable', code: 'RETROSPECTOR_SESSION_TOO_LARGE' };
      try {
        const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const buffer = Buffer.alloc(file.bytes);
        const { bytesRead } = await handle.read(buffer, 0, file.bytes, 0).finally(() => handle.close().catch(() => {}));
        const usage = sessionUsage(file.harness, buffer.subarray(0, bytesRead), attempt);
        return usage.state === 'read' ? { ...usage, integrity: 'unverified' } : usage;
      } catch {
        return { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
      }
    },
  };
}

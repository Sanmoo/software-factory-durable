// What one Retrospector attempt leaves under `<root>/retro/a/<attempt>`: its bootstrap (which holds the activation prompt) and its session
// file, where the cost of the Retro is read. Read only for `usage` and the removal the tests do; an attempt is named by its reference, never
// by a path.
import { constants } from 'node:fs';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { triageAttemptPattern } from '../contracts/index.js';
import { agentProfileDirectory, profileSessionsDirectory } from '../platform/host/index.js';
import { sessionUsage, type SessionUsage } from './harness/index.js';
import { retrospectorAttemptDirectory } from './retrospector.js';

const maxUsageBytes = 64 * 1024 * 1024;
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** The latest session file of an attempt, or why there is none. */
async function latestSession(root: string, attempt: string): Promise<{ path: string; bytes: number } | { state: 'lost' | 'unavailable'; code: string }> {
  if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'unavailable', code: 'RETROSPECTOR_ATTEMPT_INVALID' };
  const directory = profileSessionsDirectory(agentProfileDirectory(retrospectorAttemptDirectory(root, attempt)));
  try {
    const files: { path: string; bytes: number }[] = [];
    for (const name of (await readdir(directory)).filter(item => item.endsWith('.jsonl')).sort()) {
      const info = await lstat(join(directory, name));
      if (info.isFile()) files.push({ path: join(directory, name), bytes: info.size });
    }
    return files.at(-1) ?? { state: 'lost', code: 'RETROSPECTOR_SESSION_ABSENT' };
  } catch (error) {
    return missing(error) ? { state: 'lost', code: 'RETROSPECTOR_SESSION_ABSENT' } : { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
  }
}

/** The sessions the Retrospector attempts of one installation root leave, read for the cost of a Retro. */
export function createRetrospectorDetails(root: string) {
  return {
    /** Model usage of the attempt's session as the SDK recorded it (no hash was ever recorded: read as it is, unverified). */
    async usage(attempt: string): Promise<SessionUsage> {
      const found = await latestSession(root, attempt);
      if ('state' in found) return found;
      if (found.bytes > maxUsageBytes) return { state: 'unavailable', code: 'RETROSPECTOR_SESSION_TOO_LARGE' };
      try {
        const file = await open(found.path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const buffer = Buffer.alloc(found.bytes);
        const { bytesRead } = await file.read(buffer, 0, found.bytes, 0).finally(() => file.close().catch(() => {}));
        const usage = sessionUsage('pi', buffer.subarray(0, bytesRead), attempt);
        return usage.state === 'read' ? { ...usage, integrity: 'unverified' } : usage;
      } catch {
        return { state: 'unavailable', code: 'RETROSPECTOR_SESSION_UNREADABLE' };
      }
    },
  };
}

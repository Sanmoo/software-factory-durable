// The local details a Triager attempt leaves under `<root>/triage/a/<attempt>`: its bootstrap (which holds the activation prompt, so the
// Ticket text), its session file and, on Claude Code, its usage record. Read only for the explicit transcript command and for usage; removed
// whole by the retention or an explicit cleanup. An attempt is named by its reference, never by a path: a session an attempt left without
// reporting it (the agent was killed) is found all the same.
import { lstat, rm } from 'node:fs/promises';
import { triageAttemptPattern } from '../contracts/index.js';
import { attemptCode, attemptSessions, attemptUsage, readRange, type AttemptDetails } from './attempt-details.js';
import type { SessionUsage } from './harness/index.js';
import { triagerAttemptDirectory } from './triager.js';

const layout: AttemptDetails = { directory: triagerAttemptDirectory, codePrefix: 'TRIAGE' };
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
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
      const found = await attemptSessions(root, attempt, layout);
      if (found.state !== 'found') return found;
      return { state: 'listed' as const, sessions: found.files.length, bytes: found.files.reduce((sum, file) => sum + file.bytes, 0) };
    },
    /** One page of the attempt's latest session file. */
    async read(input: { attempt: string; offset: number; limit: number }) {
      const found = await attemptSessions(root, input.attempt, layout);
      if (found.state !== 'found') return found;
      const file = found.files.at(-1)!;
      try {
        const data = await readRange(file.path, input.offset, Math.max(0, Math.min(input.limit, file.bytes - input.offset)));
        const end = input.offset + data.length >= file.bytes ? data.length : characterBoundary(data);
        return { state: 'read' as const, text: data.subarray(0, end).toString('utf8'), nextOffset: input.offset + end, bytes: file.bytes };
      } catch {
        return { state: 'unavailable' as const, code: attemptCode(layout, 'SESSION_UNREADABLE') };
      }
    },
    async usage(attempt: string): Promise<SessionUsage> {
      return attemptUsage(root, attempt, layout);
    },
    async remove(attempt: string) {
      if (!triageAttemptPattern.test(attempt) || attempt.length > 64) return { state: 'failed' as const, code: attemptCode(layout, 'ATTEMPT_INVALID') };
      const directory = triagerAttemptDirectory(root, attempt);
      try {
        await lstat(directory);
      } catch (error) {
        return missing(error) ? { state: 'absent' as const } : { state: 'failed' as const, code: attemptCode(layout, 'DETAILS_UNREADABLE') };
      }
      try {
        await rm(directory, { recursive: true, force: true });
        return { state: 'removed' as const };
      } catch {
        return { state: 'failed' as const, code: attemptCode(layout, 'DETAILS_REMOVAL_FAILED') };
      }
    },
  };
}

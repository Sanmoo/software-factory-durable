// The Builder session an Execution of a substitute's window left, read confined from the Host for its lost commits: the copy the Records
// area keeps of it, else the session the Execution recorded, else the one the launch record of its invocation names in its boot's runtime
// tree. Each read obeys the rules of the read it reuses (confined, no-follow, bounded, verified against the hash the Work recorded); a
// session that is absent, altered, of no certain owner or unreadable comes back with its code, never as an empty session.
import type { LostSessionRead, LostSessionRequest } from '../contracts/index.js';
import { invocationSession, readConfinedFile, readPreservedSession } from '../platform/host/index.js';
import { readPreservedSessionCopy, sessionFormatOfFile } from './session-copy.js';

const text = (data: Uint8Array) => Buffer.from(data).toString('utf8');

export async function readLostSession(root: string, request: LostSessionRequest): Promise<LostSessionRead> {
  if (request.copy) {
    const read = await readPreservedSessionCopy(root, {
      workId: request.workId,
      name: request.executionId,
      sha256: request.copy.sha256,
      format: request.recorded?.format ?? null,
    });
    return read.state === 'read' ? { state: 'read', format: read.format, data: text(read.data) } : { state: 'unread', code: read.code };
  }
  if (request.recorded) {
    const read = await readPreservedSession(root, request.recorded.ref, request.recorded.format);
    if (read.state !== 'read') return { state: 'unread', code: read.code };
    return read.sha256 === request.recorded.sha256
      ? { state: 'read', format: request.recorded.format, data: text(read.data) }
      : { state: 'unread', code: 'SESSION_ALTERED' };
  }
  if (request.boot === null || request.invocationId === null) return { state: 'unread', code: 'SESSION_NOT_RECORDED' };
  const found = await invocationSession(root, request.boot, { workId: request.workId, executionId: request.executionId, invocationId: request.invocationId });
  if (found.state !== 'found') return { state: 'unread', code: found.code };
  const read = await readConfinedFile(root, found.ref);
  return read.state === 'read' ? { state: 'read', format: sessionFormatOfFile(read.data), data: text(read.data) } : { state: 'unread', code: read.code };
}

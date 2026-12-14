// The preserved sessions a Retro hands over to its Retrospector: the sessions of each handed Work's Executions, read confined from the
// Host. An Execution with copies in the Work's Records area is read from them, verified against the hash the Work recorded; an Execution
// with no copy yet (a cancelled Work, or one whose environment still stands) reads the sessions its runtime tree still holds: the
// Builder's recorded session and every other session of its boot, the Reviewers'. Only those session files are read: never a profile,
// never a credential, and never a Work the Retro did not hand over.
import type { RetroSessionExecution, RetroSessionRead, RetroSessionsRequest, SessionFormat } from '../contracts/index.js';
import { bootSessions, invocationSession, readConfinedFile, readPreservedSession } from '../platform/host/index.js';
import { readPreservedSessionCopy, recordedCopyFormat, reviewerSessionCopyName, sessionFormatOfFile } from './session-copy.js';

type RuntimeRead = { state: 'read'; format: SessionFormat; data: Buffer } | { state: 'unavailable'; code: string };

/** The session copies one Retrospector attempt may read: those of the handed Works' Executions. */
export function createRetroSessions(root: string) {
  return {
    async list(request: RetroSessionsRequest): Promise<RetroSessionRead[]> {
      const listed: RetroSessionRead[] = [];
      for (const execution of request.executions) listed.push(...(await executionSessions(root, request.workId, execution)));
      return listed;
    },
  };
}

/** The sessions of one Execution: its retained copies, or, with none, the sessions its runtime tree still holds. */
async function executionSessions(root: string, workId: string, execution: RetroSessionExecution): Promise<RetroSessionRead[]> {
  return execution.copies.length ? copySessions(root, workId, execution) : runtimeSessions(root, workId, execution);
}

/** One copy of the Work's Records area: a preserved copy is read confined and verified; the rest keep the code the record gave them. */
async function copySessions(root: string, workId: string, execution: RetroSessionExecution): Promise<RetroSessionRead[]> {
  const listed: RetroSessionRead[] = [];
  for (const copy of execution.copies) {
    const format = recordedCopyFormat(copy, execution.builder?.format ?? null);
    const base = { role: copy.role, executionId: execution.executionId, name: copy.name };
    if (copy.state !== 'preserved') {
      listed.push({ state: 'unavailable', ...base, format, code: copy.code ?? 'SESSION_UNAVAILABLE' });
      continue;
    }
    const read = await readPreservedSessionCopy(root, { workId, name: copy.name, sha256: copy.sha256, format });
    listed.push(
      read.state === 'read' ? { state: 'read', ...base, format: read.format, data: read.data } : { state: 'unavailable', ...base, format, code: read.code },
    );
  }
  return listed;
}

/** How one session of an Execution the runtime tree held comes back: its bytes in its format, or the code that kept it out. */
const outcome = (role: 'builder' | 'reviewer', executionId: string, name: string, format: SessionFormat | null, read: RuntimeRead): RetroSessionRead =>
  read.state === 'read'
    ? { state: 'read', role, executionId, format: read.format, name, data: read.data }
    : { state: 'unavailable', role, executionId, format, name, code: read.code };

/** Reads one runtime-tree session confined; a recorded hash must match, and a format the record does not name comes from the file. */
async function runtimeSession(root: string, input: { ref: string; format: SessionFormat | null; sha256: string | null }): Promise<RuntimeRead> {
  const read = input.format === null ? await readConfinedFile(root, input.ref) : await readPreservedSession(root, input.ref, input.format);
  if (read.state !== 'read') return { state: 'unavailable', code: read.code };
  if (input.sha256 !== null && read.sha256 !== input.sha256) return { state: 'unavailable', code: 'SESSION_ALTERED' };
  return { state: 'read', format: input.format ?? sessionFormatOfFile(read.data), data: read.data };
}

/** The Builder session a boot holds for an Execution that returned none: the launch record of the boot names it, and it is no Reviewer's. */
async function launchedBuilder(root: string, workId: string, execution: RetroSessionExecution): Promise<string | null> {
  if (execution.boot === null || execution.invocationId === null) return null;
  const found = await invocationSession(root, execution.boot, {
    workId,
    executionId: execution.executionId,
    invocationId: execution.invocationId,
  }).catch(() => null);
  return found?.state === 'found' ? found.ref : null;
}

/** The sessions the runtime tree of the Execution's boot still holds: its Builder's and every other session of the boot, the Reviewers'. */
async function runtimeSessions(root: string, workId: string, execution: RetroSessionExecution): Promise<RetroSessionRead[]> {
  const listed: RetroSessionRead[] = [];
  const builder = execution.builder;
  if (builder) {
    const read = await runtimeSession(root, { ref: builder.ref, format: builder.format, sha256: builder.sha256 });
    listed.push(outcome('builder', execution.executionId, execution.executionId, builder.format, read));
  }
  if (execution.boot === null) return listed;
  const launched = builder === null ? await launchedBuilder(root, workId, execution) : null;
  if (launched !== null) {
    const read = await runtimeSession(root, { ref: launched, format: null, sha256: null });
    listed.push(outcome('builder', execution.executionId, execution.executionId, null, read));
  }
  for (const session of await bootSessions(root, execution.boot).catch(() => [])) {
    if (session.ref === builder?.ref || session.ref === launched) continue;
    const name = reviewerSessionCopyName(execution.executionId, session.ref);
    if ('code' in session) {
      listed.push({ state: 'unavailable', role: 'reviewer', executionId: execution.executionId, format: null, name, code: session.code });
      continue;
    }
    const read = await runtimeSession(root, { ref: session.ref, format: null, sha256: null });
    listed.push(outcome('reviewer', execution.executionId, name, null, read));
  }
  return listed;
}

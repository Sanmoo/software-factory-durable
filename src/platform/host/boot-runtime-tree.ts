import { constants, type Stats } from 'node:fs';
import { lstat, mkdtemp, open, readdir } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { z } from 'zod';
import { sessionFormats, type SessionFormat } from '../../contracts/index.js';
import { privateDirectory, readConfinedFile, readPreservedSession } from './worker-session-file.js';
import { agentDirectoryName, fileName, sessionRefParts } from './worker-session-ref.js';

/**
 * The runtime tree of a boot, host-only and never mounted into a guest: `<root>/r/<boot>/w-<id>/` per agent, each with its launch record and
 * its `profile/` (`sessions/<file>.jsonl`, and on Claude Code `usage/claude-code.jsonl`). The only place that knows this layout; everyone
 * else holds opaque `ref`s (relative to the installation root) and asks the questions below. Every read is confined (private real
 * directories of this uid, no-follow, regular single-link files): nothing is repaired, followed or written here, except the launch record.
 * The pure part of the layout (the agent directory rule and the parts of a session `ref`) is in `worker-session-ref.ts`, for the schema.
 */
export const bootRef = z.string().regex(/^boot-[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/);
export function workerRuntimeDirectory(root: string, boot: string) {
  bootRef.parse(boot);
  return join(root, 'r', Buffer.from(boot.slice(5).replaceAll('-', ''), 'hex').toString('base64url'));
}

/** A new private agent directory of a boot's runtime tree (`w-` and 6 random characters). */
export const createAgentDirectory = (runtimeDirectory: string) => mkdtemp(join(runtimeDirectory, 'w-'));
/** The profile directory of one agent directory (`w-<id>`, or a Triager attempt's). */
export const agentProfileDirectory = (agentDirectory: string) => join(agentDirectory, 'profile');
/** Where an agent keeps its session files, under its profile directory. */
export const profileSessionsDirectory = (profileDirectory: string) => join(profileDirectory, 'sessions');
/** Where an agent on Claude Code keeps its own usage record, under its profile directory. */
export const profileUsageRecord = (profileDirectory: string) => join(profileDirectory, 'usage', 'claude-code.jsonl');

const refOf = (root: string, path: string) => relative(root, path).split(sep).join('/');
const missing = (error: unknown) => error instanceof Error && 'code' in error && error.code === 'ENOENT';
/** The agent directories of a boot's runtime tree, in name order; throws when the tree cannot be listed (ENOENT included). */
const agentDirectories = async (runtime: string) => (await readdir(runtime)).filter(name => agentDirectoryName.test(name)).sort();

/**
 * Which invocation an agent directory was created for. Only a worker that RETURNS reports its session file; one whose boot was lost never
 * does, and its session would be attributable to nobody. The owner writes this record in the private agent directory before the worker
 * process exists; it is written once and never replaced.
 */
const launchRecordName = 'launch.json';
const launchRecordSchema = z.strictObject({
  version: z.literal(1),
  workId: z.string().min(1).max(128),
  executionId: z.string().min(1).max(128),
  invocationId: z.string().min(1).max(128),
  role: z.enum(['builder', 'standards', 'spec']),
});
export type WorkerLaunchRecord = Omit<z.infer<typeof launchRecordSchema>, 'version'>;
type Invocation = { workId: string; executionId: string; invocationId: string };
export async function recordWorkerLaunch(directory: string, launch: WorkerLaunchRecord) {
  const data = JSON.stringify(
    launchRecordSchema.parse({ version: 1, workId: launch.workId, executionId: launch.executionId, invocationId: launch.invocationId, role: launch.role }),
  );
  const handle = await open(join(directory, launchRecordName), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(data);
    await handle.sync();
  } finally {
    await handle.close();
  }
}
/** Not a regular single-link file of this uid, not group/world-writable, of 1 to 4096 bytes. */
const unsafeLaunchRecord = (info: Stats) =>
  !info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || Boolean(info.mode & 0o022) || info.size === 0 || info.size > 4096;
/** The launch record of one agent directory, read no-follow (a private regular single-link file of this uid, bounded), or null. */
async function readWorkerLaunch(directory: string): Promise<WorkerLaunchRecord | null> {
  let file;
  try {
    await privateDirectory(directory);
    file = await open(join(directory, launchRecordName), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    if (unsafeLaunchRecord(await file.stat())) return null;
    const parsed = launchRecordSchema.safeParse(JSON.parse((await file.readFile()).toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  } finally {
    await file.close().catch(() => {
      // The read is already answered; a handle that fails to close only ends with the process.
    });
  }
}
const launchOf = (launch: WorkerLaunchRecord | null, invocation: Invocation) =>
  launch !== null && launch.workId === invocation.workId && launch.executionId === invocation.executionId && launch.invocationId === invocation.invocationId;

/**
 * Every agent session of one boot (Builder and Reviewers): each `*.jsonl` of each agent's sessions directory, read confined for its current
 * hash. An empty or non-session file is an opaque hashed copy, never interpreted; an unsafe one (symlink, foreign, writable by others) or one
 * whose name is outside the session file pattern comes back with its code, never skipped. A boot without a tree has none.
 */
export async function bootSessions(root: string, boot: string): Promise<({ ref: string; sha256: string; bytes: number } | { ref: string; code: string })[]> {
  const runtime = workerRuntimeDirectory(root, boot);
  const agents = await agentDirectories(runtime).catch((error: unknown) => {
    if (missing(error)) return [] as string[];
    throw error;
  });
  const found: ({ ref: string; sha256: string; bytes: number } | { ref: string; code: string })[] = [];
  for (const agent of agents) {
    const directory = profileSessionsDirectory(agentProfileDirectory(join(runtime, agent)));
    if (
      !(await lstat(directory).then(
        () => true,
        () => false,
      ))
    )
      continue;
    for (const name of (await readdir(directory)).filter(file => file.endsWith('.jsonl')).sort()) {
      const ref = refOf(root, join(directory, name));
      if (!fileName.test(name)) {
        found.push({ ref, code: 'SESSION_FILE_NAME_INVALID' });
        continue;
      }
      const read = await readConfinedFile(root, ref, { allowEmpty: true });
      found.push(read.state === 'read' ? { ref, sha256: read.sha256, bytes: read.data.length } : { ref, code: read.code });
    }
  }
  return found;
}

/**
 * The `ref` of the ONE session file the Builder of an invocation wrote in the runtime tree of `boot`, found by the launch record of its agent
 * directory. Never a guess: no record of that invocation, no session file or more than one names nothing. `lost` = the tree no longer exists.
 */
export async function invocationSession(
  root: string,
  boot: string,
  invocation: Invocation,
): Promise<{ state: 'found'; ref: string } | { state: 'lost' | 'unavailable'; code: string }> {
  const runtime = workerRuntimeDirectory(root, boot);
  let agents: string[];
  try {
    agents = await agentDirectories(runtime);
  } catch (error) {
    return missing(error) ? { state: 'lost', code: 'SESSION_FILE_MISSING' } : { state: 'unavailable', code: 'SESSION_PATH_UNSAFE' };
  }
  const refs: string[] = [];
  for (const agent of agents) {
    const launch = await readWorkerLaunch(join(runtime, agent));
    if (launch?.role !== 'builder' || !launchOf(launch, invocation)) continue;
    const sessions = profileSessionsDirectory(agentProfileDirectory(join(runtime, agent)));
    const names = await readdir(sessions).catch(() => [] as string[]);
    refs.push(
      ...names
        .filter(name => fileName.test(name))
        .sort()
        .map(name => refOf(root, join(sessions, name))),
    );
  }
  if (refs.length > 1) return { state: 'unavailable', code: 'SESSION_AMBIGUOUS' };
  return refs.length ? { state: 'found', ref: refs[0]! } : { state: 'unavailable', code: 'SESSION_NOT_RECORDED' };
}

/** The `ref` of the usage record the Claude Code worker of an invocation (any role) kept in the runtime tree of `boot`; null without one. */
export async function invocationUsageRecord(root: string, boot: string, invocation: Invocation): Promise<string | null> {
  const runtime = workerRuntimeDirectory(root, boot);
  for (const agent of await agentDirectories(runtime).catch(() => [] as string[])) {
    if (!launchOf(await readWorkerLaunch(join(runtime, agent)), invocation)) continue;
    const record = profileUsageRecord(agentProfileDirectory(join(runtime, agent)));
    if (
      await lstat(record).then(
        () => true,
        () => false,
      )
    )
      return refOf(root, record);
  }
  return null;
}

/** The usage record a Claude Code worker kept beside the session `ref`, in the same profile, read confined; `lost` when it kept none. */
export async function readSessionUsageRecord(root: string, ref: string) {
  const parts = sessionRefParts(ref);
  if (!parts) return { state: 'unsafe' as const, code: 'SESSION_REF_INVALID' };
  return readConfinedFile(root, refOf(root, profileUsageRecord(agentProfileDirectory(join(root, 'r', parts.runtime, parts.agent)))), { allowEmpty: true });
}

type Bytes = { data: Buffer; sha256: string };
/**
 * Reads a session to preserve it, with the usage record beside it. The recorded Builder session is read in its format (a Pi session keeps
 * its header); an `opaque` one (a Reviewer's) as bytes. Its hash must be the recorded one. A missing usage record is no failure; an unreadable
 * one fails the read, so the usage of a Claude Code worker goes with its session or nothing goes.
 */
export async function readSessionToPreserve(
  root: string,
  session: { ref: string; sha256: string; format?: SessionFormat | undefined; opaque: boolean },
): Promise<{ state: 'read'; session: Bytes; usage?: Bytes } | { state: 'lost' | 'failed'; code: string }> {
  const read = session.opaque
    ? await readConfinedFile(root, session.ref, { allowEmpty: true })
    : await readPreservedSession(root, session.ref, session.format ?? sessionFormats.pi);
  if (read.state === 'lost') return { state: 'lost', code: read.code };
  if (read.state !== 'read') return { state: 'failed', code: read.code };
  if (read.sha256 !== session.sha256) return { state: 'failed', code: 'SESSION_ALTERED' };
  const usage = await readSessionUsageRecord(root, session.ref);
  if (usage.state !== 'read' && usage.state !== 'lost') return { state: 'failed', code: `USAGE_RECORD_${usage.code}` };
  return { state: 'read', session: read, ...(usage.state === 'read' ? { usage } : {}) };
}

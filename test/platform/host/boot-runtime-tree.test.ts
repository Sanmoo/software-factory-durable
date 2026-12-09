import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, chown, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  agentProfileDirectory,
  bootSessions,
  invocationSession,
  invocationUsageRecord,
  profileSessionsDirectory,
  profileUsageRecord,
  readSessionToPreserve,
  recordWorkerLaunch,
  workerRuntimeDirectory,
  type WorkerLaunchRecord,
} from '../../../src/platform/host/index.js';

// The runtime tree of a boot as the owner leaves it on disk, observed only through the module's questions.
const sha256 = (data: string) => createHash('sha256').update(data).digest('hex');
const invocation = { workId: 'work-1', executionId: 'e-1', invocationId: 'i-1' };
const header = `${JSON.stringify({ type: 'session', version: 3, id: 'sess-1', cwd: '/workspace' })}\n`;

async function tree(t: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-tree-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const boot = `boot-${randomUUID()}`;
  const runtime = workerRuntimeDirectory(root, boot);
  /** An agent directory with its (empty) sessions directory and, when given, its launch record. */
  const agent = async (name: string, launch?: WorkerLaunchRecord) => {
    const directory = join(runtime, name);
    const sessions = profileSessionsDirectory(agentProfileDirectory(directory));
    const usage = profileUsageRecord(agentProfileDirectory(directory));
    await mkdir(sessions, { recursive: true, mode: 0o700 });
    if (launch) await recordWorkerLaunch(directory, launch);
    return {
      directory,
      sessions,
      usageRef: relative(root, usage),
      session: async (file: string, data: string) => {
        await writeFile(join(sessions, file), data, { mode: 0o600 });
        return relative(root, join(sessions, file));
      },
      usage: async (data: string) => {
        await mkdir(dirname(usage), { recursive: true, mode: 0o700 });
        await writeFile(usage, data, { mode: 0o600 });
      },
    };
  };
  return { root, boot, runtime, agent };
}

test('the sessions of a boot: hashed when read confined, with a code when not, and none without a tree', async t => {
  const { root, boot, agent } = await tree(t);
  assert.deepEqual(await bootSessions(root, boot), []);
  // An agent directory of any length from 1 to 64 is one, as every recorded session ref was written under.
  const reviewer = await agent('w-abc');
  const session = await reviewer.session('s.jsonl', 'opaque bytes');
  const empty = await reviewer.session('e.jsonl', '');
  const writable = await reviewer.session('w.jsonl', 'x');
  await chmod(join(root, writable), 0o666);
  const named = await reviewer.session('a b.jsonl', 'x');
  await reviewer.session('notes.txt', 'not a session');
  await symlink(join(root, session), join(reviewer.sessions, 'l.jsonl'));
  const foreign = process.getuid?.() === 0 ? await reviewer.session('f.jsonl', 'x') : undefined;
  if (foreign) {
    await chown(join(root, foreign), 1, 1);
    // Readable, so the refusal is its owner, not the open.
    await chmod(join(root, foreign), 0o644);
  }
  const linked = relative(root, join(reviewer.sessions, 'l.jsonl'));
  const found = await bootSessions(root, boot);
  assert.deepEqual(found, [
    { ref: named, code: 'SESSION_FILE_NAME_INVALID' },
    { ref: empty, sha256: sha256(''), bytes: 0 },
    ...(foreign ? [{ ref: foreign, code: 'SESSION_FILE_UNSAFE' }] : []),
    { ref: linked, code: 'SESSION_PATH_UNSAFE' },
    { ref: session, sha256: sha256('opaque bytes'), bytes: 12 },
    { ref: writable, code: 'SESSION_FILE_UNSAFE' },
  ]);
});

test("an invocation's Builder session is found by its launch record, never guessed", async t => {
  const { root, boot, runtime, agent } = await tree(t);
  assert.deepEqual(await invocationSession(root, boot, invocation), { state: 'lost', code: 'SESSION_FILE_MISSING' });
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  assert.deepEqual(await invocationSession(root, boot, invocation), { state: 'unavailable', code: 'SESSION_NOT_RECORDED' });
  // A Reviewer's launch of the same invocation is not its Builder session.
  await (await agent('w-rev', { ...invocation, role: 'spec' })).session('r.jsonl', header);
  const builder = await agent('w-bld', { ...invocation, role: 'builder' });
  assert.deepEqual(await invocationSession(root, boot, invocation), { state: 'unavailable', code: 'SESSION_NOT_RECORDED' });
  const ref = await builder.session('s.jsonl', header);
  assert.deepEqual(await invocationSession(root, boot, invocation), { state: 'found', ref });
  await builder.session('t.jsonl', header);
  assert.deepEqual(await invocationSession(root, boot, invocation), { state: 'unavailable', code: 'SESSION_AMBIGUOUS' });
});

test("an invocation's usage record is its own worker's, and none without one", async t => {
  const { root, boot, agent } = await tree(t);
  assert.equal(await invocationUsageRecord(root, boot, invocation), null);
  const other = await agent('w-other', { ...invocation, invocationId: 'i-2', role: 'spec' });
  await other.usage('{}\n');
  const reviewer = await agent('w-rev', { ...invocation, role: 'spec' });
  assert.equal(await invocationUsageRecord(root, boot, invocation), null);
  await reviewer.usage('{}\n');
  assert.equal(await invocationUsageRecord(root, boot, invocation), reviewer.usageRef);
});

test('a session read to preserve: at its recorded hash, in its format, with its usage record when there is one', async t => {
  const { root, agent } = await tree(t);
  const builder = await agent('w-b');
  const ref = await builder.session('s.jsonl', header);
  const pi = await readSessionToPreserve(root, { ref, sha256: sha256(header), opaque: false });
  assert.equal(pi.state, 'read');
  assert.ok(pi.state === 'read' && pi.session.data.equals(Buffer.from(header)) && !pi.usage);
  // A Reviewer's is opaque bytes, an empty file included; a Pi read requires its header.
  const empty = await builder.session('e.jsonl', '');
  assert.deepEqual(await readSessionToPreserve(root, { ref: empty, sha256: sha256(''), opaque: false }), { state: 'failed', code: 'SESSION_FILE_SIZE' });
  const opaque = await readSessionToPreserve(root, { ref: empty, sha256: sha256(''), opaque: true });
  assert.ok(opaque.state === 'read' && opaque.session.data.length === 0);
  assert.deepEqual(await readSessionToPreserve(root, { ref, sha256: sha256('other'), opaque: true }), { state: 'failed', code: 'SESSION_ALTERED' });
  assert.deepEqual(await readSessionToPreserve(root, { ref: ref.replace('s.jsonl', 'gone.jsonl'), sha256: sha256(header), opaque: true }), {
    state: 'lost',
    code: 'SESSION_FILE_MISSING',
  });
  await builder.usage('usage\n');
  const withUsage = await readSessionToPreserve(root, { ref, sha256: sha256(header), opaque: true });
  assert.ok(withUsage.state === 'read' && withUsage.usage?.sha256 === sha256('usage\n'));
  // An unreadable usage record fails the read: the usage goes with its session, or nothing goes.
  await chmod(join(root, builder.usageRef), 0o666);
  assert.deepEqual(await readSessionToPreserve(root, { ref, sha256: sha256(header), opaque: true }), {
    state: 'failed',
    code: 'USAGE_RECORD_SESSION_FILE_UNSAFE',
  });
});

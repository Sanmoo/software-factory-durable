import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { composeProductionExecution } from '../../src/entrypoints/controller/composition.js';
import { recordWorkerLaunch } from '../../src/platform/host/index.js';
import type { GitHubAccess } from '../../src/platform/github/index.js';

// Ticket 17: the production composition hands Control the REAL Sandbox removal and the Sandbox export -> Records preservation chain
// (records area = the installation root, never mounted). Exercised on a synthetic environment tree; no VM, GitHub or model.
const effective = {
  models: {
    builder: { provider: 'openai', model: 'gpt-6-luna' },
    standards: { provider: 'openai', model: 'gpt-6-luna' },
    spec: { provider: 'openai', model: 'gpt-6-luna' },
  },
  repositories: [{ repository: 'acme/project', installationId: 2, workflows: false }],
  sandboxes: [
    {
      adapter: 'lambda',
      concurrency: 1,
      configuration: { adapter: 'lambda', schemaVersion: 1, awsProfile: 'factory-test-no-such-profile', installation: 'acme' },
    },
  ],
};
const github = { appId: 1 } as unknown as GitHubAccess;

test('production composition preserves no evidence the Lambda adapter does not keep and composes the Sandbox removal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-delivery-composition-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const cleanup = composed.ports.cleanup!;
  assert.equal(typeof cleanup.remove, 'function');
  assert.equal(cleanup.retrySeconds, 86400, 'pending cleanup retried daily (plus each controller boot)');
  const workId = 'work-composition';
  const environment = `env-${createHash('sha256').update(workId).digest('hex')}` as never;
  assert.deepEqual(
    await cleanup.preserve({ workId, environment }),
    { status: 'absent' },
    'no artifacts tree: nothing to preserve, never a fabricated reference',
  );
  // ADR 0017: the Lambda adapter keeps no evidence on the host, so a host tree under the environment's name is never exported.
  await mkdir(join(root, 'environments', environment, 'artifacts', 'review', 'r1'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'environments', environment, 'artifacts', 'review', 'r1', 'index.json'), '{"round":1}', { mode: 0o600 });
  assert.deepEqual(await cleanup.preserve({ workId, environment }), { status: 'absent' });
  const removal = await cleanup.remove({
    environment,
    cleanup: { workId: 'other-work', workDisposition: 'delivered', confirmed: true, evidencePreserved: true },
  });
  assert.deepEqual(
    removal.resources.map(item => item.status),
    ['absent', 'absent', 'absent', 'absent'],
    'the Lambda adapter never held it: nothing is removed',
  );
  assert.equal(await readFile(join(root, 'environments', environment, 'artifacts', 'review', 'r1', 'index.json'), 'utf8'), '{"round":1}');
});

test('ticket 30: production composition copies a recorded Builder session out of its runtime tree (hash-verified) and composes retention from `retentionDays`', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-retention-composition-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective: { ...effective, retentionDays: 9 }, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const cleanup = composed.ports.cleanup!;
  assert.deepEqual([cleanup.retentionDays, cleanup.sweepSeconds], [9, 86400], 'configured days; boot sweep + daily');
  const details = cleanup.details!;
  const sessions = join(root, 'r', 'seg', 'w-abc', 'profile', 'sessions');
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  const data = Buffer.from(`${JSON.stringify({ type: 'session', version: 3, id: 's-1', cwd: '/workspace' })}\n`);
  await writeFile(join(sessions, 'one.jsonl'), data, { mode: 0o600 });
  const sha256 = createHash('sha256').update(data).digest('hex');
  const session = {
    ref: 'r/seg/w-abc/profile/sessions/one.jsonl',
    sessionId: 's-1',
    sha256,
    bytes: data.length,
    format: 'pi-session-jsonl-v3' as const,
    profile: { sdkProfile: 'p', providerId: 'x', modelId: 'y', skillPack: null, tools: [] },
  };
  assert.deepEqual(await details.preserveSession({ workId: 'work-r', executionId: 'e-1', session: { ...session, sha256: 'f'.repeat(64) } }), {
    status: 'failed',
    code: 'SESSION_ALTERED',
  });
  // Every agent session of the boot (a reviewer's too), each read confined with its hash; an absent runtime lists nothing.
  const boot = 'boot-11111111-2222-4333-8444-555555555555';
  const runtime = join(root, 'r', Buffer.from(boot.slice(5).replaceAll('-', ''), 'hex').toString('base64url'));
  await mkdir(join(runtime, 'w-rev', 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  await writeFile(join(runtime, 'w-rev', 'profile', 'sessions', 'r.jsonl'), data, { mode: 0o600 });
  assert.deepEqual(await details.runtimeSessions!({ boot }), [
    { ref: relative(root, join(runtime, 'w-rev', 'profile', 'sessions', 'r.jsonl')), sha256, bytes: data.length },
  ]);
  assert.deepEqual(await details.runtimeSessions!({ boot: 'boot-99999999-2222-4333-8444-555555555555' }), []);
  // Finding A7: the session of an invocation that never returned is attributed by the launch record of its worker directory, never guessed.
  const invocation = { workId: 'work-r', boot, executionId: 'e-lost', invocationId: 'builder-lost' };
  assert.equal(await details.lostSession!(invocation), null, 'no launch record names that invocation');
  await recordWorkerLaunch(join(runtime, 'w-rev'), { workId: 'work-r', executionId: 'e-lost', invocationId: 'builder-lost', role: 'builder' });
  assert.deepEqual(await details.lostSession!(invocation), {
    ref: relative(root, join(runtime, 'w-rev', 'profile', 'sessions', 'r.jsonl')),
    sha256,
    bytes: data.length,
  });
  assert.equal(await details.lostSession!({ ...invocation, workId: 'other-work' }), null);
  assert.equal(await details.lostSession!({ ...invocation, boot: 'boot-99999999-2222-4333-8444-555555555555' }), null);
  assert.deepEqual(
    await details.preserveSession({
      workId: 'work-r',
      executionId: 'e-1',
      name: 'e-1--rv-0123456789abcdef',
      session: { ref: relative(root, join(runtime, 'w-rev', 'profile', 'sessions', 'r.jsonl')), sha256, bytes: data.length },
    }),
    { status: 'preserved', sha256, bytes: data.length },
  );
  // Review LOW: an empty or non-session file is an opaque hashed copy (never blocking); only an unsafe file is reported with its code.
  await writeFile(join(runtime, 'w-rev', 'profile', 'sessions', 'bad.jsonl'), 'not a session header', { mode: 0o600 });
  await writeFile(join(runtime, 'w-rev', 'profile', 'sessions', 'empty.jsonl'), '', { mode: 0o600 });
  await symlink('/etc/hostname', join(runtime, 'w-rev', 'profile', 'sessions', 'link.jsonl'));
  const listed = await details.runtimeSessions!({ boot });
  const refOf = (name: string) => relative(root, join(runtime, 'w-rev', 'profile', 'sessions', name));
  assert.deepEqual(
    listed.find(item => item.ref === refOf('bad.jsonl')),
    { ref: refOf('bad.jsonl'), sha256: createHash('sha256').update('not a session header').digest('hex'), bytes: 20 },
  );
  assert.deepEqual(
    listed.find(item => item.ref === refOf('empty.jsonl')),
    { ref: refOf('empty.jsonl'), sha256: createHash('sha256').update('').digest('hex'), bytes: 0 },
  );
  assert.deepEqual(
    listed.find(item => item.ref === refOf('link.jsonl')),
    { ref: refOf('link.jsonl'), code: 'SESSION_PATH_UNSAFE' },
  );
  assert.deepEqual(
    await details.preserveSession({
      workId: 'work-r',
      executionId: 'e-1',
      name: 'e-1--rv-00000000000000ee',
      session: { ref: refOf('empty.jsonl'), sha256: createHash('sha256').update('').digest('hex'), bytes: 0 },
    }),
    { status: 'preserved', sha256: createHash('sha256').update('').digest('hex'), bytes: 0 },
  );
  assert.deepEqual(await details.preserveSession({ workId: 'work-r', executionId: 'e-1', session }), { status: 'preserved', sha256, bytes: data.length });
  assert.equal(await readFile(join(root, 'work-r', 'sessions', 'e-1.jsonl'), 'utf8'), data.toString());
  assert.deepEqual(
    await details.preserveSession({ workId: 'work-r', executionId: 'e-2', session: { ...session, ref: 'r/seg/w-abc/profile/sessions/gone.jsonl' } }),
    { status: 'lost', code: 'SESSION_FILE_MISSING' },
  );
  assert.deepEqual((await details.list({ workId: 'work-r' })).items.map(item => item.id).sort(), [
    'session:e-1',
    'session:e-1--rv-00000000000000ee',
    'session:e-1--rv-0123456789abcdef',
  ]);
  assert.deepEqual(await details.remove({ workId: 'work-r', item: { id: 'session:e-1', kind: 'session', executionId: 'e-1' }, expectedSha256: sha256 }), {
    outcome: 'removed',
    code: null,
  });
});

test('a recorded Builder session on the Claude Code Harness is preserved as its opaque native file, never read as a Pi session', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-retention-claude-code-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const details = composed.ports.cleanup!.details!;
  const sessions = join(root, 'r', 'seg', 'w-cc', 'profile', 'sessions');
  await mkdir(sessions, { recursive: true, mode: 0o700 });
  const sessionId = '4a0a2bcc-5fe5-4374-9096-2f73a841c752';
  const data = Buffer.from(`${JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: 'go' } })}\n`);
  await writeFile(join(sessions, `${sessionId}.jsonl`), data, { mode: 0o600 });
  const sha256 = createHash('sha256').update(data).digest('hex');
  const session = {
    ref: `r/seg/w-cc/profile/sessions/${sessionId}.jsonl`,
    sessionId,
    sha256,
    bytes: data.length,
    format: 'claude-code-native' as const,
    profile: { sdkProfile: 'claude-code-2.1.335', providerId: 'anthropic', modelId: 'claude-sonnet-5-5', skillPack: null, tools: [] },
  };
  assert.deepEqual(await details.preserveSession({ workId: 'work-cc', executionId: 'e-1', session }), { status: 'preserved', sha256, bytes: data.length });
  assert.deepEqual(await readFile(join(root, 'work-cc', 'sessions', 'e-1.jsonl')), data);
});

test('the usage record of a Claude Code worker is preserved with its session and measures the copy once the environment is removed', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-retention-claude-code-usage-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const details = composed.ports.cleanup!.details!;
  const observeUsage = composed.ports.workers.observeUsage!;
  const profile = join(root, 'r', 'seg', 'w-cc', 'profile');
  await mkdir(join(profile, 'sessions'), { recursive: true, mode: 0o700 });
  await mkdir(join(profile, 'usage'), { recursive: true, mode: 0o700 });
  const sessionId = '4a0a2bcc-5fe5-4374-9096-2f73a841c752';
  const data = Buffer.from(`${JSON.stringify({ type: 'user', sessionId, message: { role: 'user', content: 'go' } })}\n`);
  await writeFile(join(profile, 'sessions', `${sessionId}.jsonl`), data, { mode: 0o600 });
  const tokens = { input: 100, output: 20, cacheRead: 5, cacheWrite: 1 };
  const record = Buffer.from(
    [
      { type: 'session', id: sessionId },
      { type: 'response', id: 'msg_1', model: 'claude-sonnet-5-5', tokens },
      { type: 'turn', id: 't-1', cost: 0.5 },
    ]
      .map(line => JSON.stringify(line))
      .join('\n'),
  );
  await writeFile(join(profile, 'usage', 'claude-code.jsonl'), record, { mode: 0o600 });
  const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const ref = `r/seg/w-cc/profile/sessions/${sessionId}.jsonl`;
  const session = { ref, sha256: sha(data), bytes: data.length, format: 'claude-code-native' as const };
  const preserved = { status: 'preserved', sha256: sha(data), bytes: data.length, usage: { sha256: sha(record), bytes: record.length } };
  assert.deepEqual(await details.preserveSession({ workId: 'work-cc', executionId: 'e-1', session }), preserved);
  assert.deepEqual(await details.preserveSession({ workId: 'work-cc', executionId: 'e-1', name: 'e-1--rv-0123456789abcdef', session }), preserved);
  const live = await observeUsage({ workId: 'work-cc', boot: null, session: { copy: { workId: 'work-cc', name: 'e-1', sha256: sha(data) } } });
  assert.equal(live.state, 'unavailable', 'a copy read without its usage record is not a Pi session');
  await rm(join(root, 'r'), { recursive: true });
  const copy = (name: string) => ({ copy: { workId: 'work-cc', name, sha256: sha(data), usage: { sha256: sha(record) } } });
  const builder = await observeUsage({ workId: 'work-cc', boot: null, session: copy('e-1') });
  assert.ok(builder.state === 'read');
  assert.deepEqual(
    [builder.sessionId, builder.integrity, builder.entries.map(entry => [entry.tokens.total, entry.cost])],
    [sessionId, 'verified', [[126, 0.5]]],
  );
  const reviewer = await observeUsage({ workId: 'work-cc', boot: null, session: copy('e-1--rv-0123456789abcdef') });
  assert.ok(reviewer.state === 'read');
  assert.equal(reviewer.integrity, 'unverified');
  const inventory = await details.list({ workId: 'work-cc' });
  assert.deepEqual([inventory.completeness, inventory.unknown, inventory.items.length], ['complete', [], 2]);
  assert.deepEqual(await details.remove({ workId: 'work-cc', item: { id: 'session:e-1', kind: 'session', executionId: 'e-1' }, expectedSha256: sha(data) }), {
    outcome: 'removed',
    code: null,
  });
  assert.deepEqual(await observeUsage({ workId: 'work-cc', boot: null, session: copy('e-1') }), { state: 'lost', code: 'SESSION_COPY_MISSING' });
  assert.equal((await details.inspectTree!({ workId: 'work-cc' })).files, 2, 'the Reviewer copy and its record');
  assert.equal((await details.forget!({ workId: 'work-cc' })).files, 2);
});

test('a usage record that cannot be read confined fails the preservation of its session (the environment is kept)', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-retention-claude-code-usage-link-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const details = composed.ports.cleanup!.details!;
  const profile = join(root, 'r', 'seg', 'w-cc', 'profile');
  await mkdir(join(profile, 'sessions'), { recursive: true, mode: 0o700 });
  await mkdir(join(profile, 'usage'), { recursive: true, mode: 0o700 });
  const data = Buffer.from('{"type":"user"}\n');
  await writeFile(join(profile, 'sessions', 's.jsonl'), data, { mode: 0o600 });
  await symlink('/etc/hostname', join(profile, 'usage', 'claude-code.jsonl'));
  const session = { ref: 'r/seg/w-cc/profile/sessions/s.jsonl', sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  assert.deepEqual(await details.preserveSession({ workId: 'work-cc', executionId: 'e-1', name: 'e-1--rv-0123456789abcdef', session }), {
    status: 'failed',
    code: 'USAGE_RECORD_SESSION_PATH_UNSAFE',
  });
});

test('the lost session of a substitute is read by the trusted details port: the Records copy, else the recorded session, else the one its launch record names, each confined and verified', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-lost-session-composition-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const composed = await composeProductionExecution({ root, effective, github });
  assert.equal(composed.status, 'composed');
  if (composed.status !== 'composed') return;
  const read = composed.ports.cleanup!.details!.lostSessionContent!;
  const pi = `${JSON.stringify({ type: 'session', version: 3, id: 's-1', cwd: '/workspace' })}\n`;
  const claude = `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'x' } })}\n`;
  const sha = (text: string) => createHash('sha256').update(text).digest('hex');
  const boot = 'boot-11111111-2222-4333-8444-555555555555';
  const runtime = join(root, 'r', Buffer.from(boot.slice(5).replaceAll('-', ''), 'hex').toString('base64url'));
  const request = { workId: 'work-l', executionId: 'e-lost', invocationId: 'builder-lost', boot, recorded: null, copy: null };
  // Without a tree, or without a launch record of that invocation, the session has no certain owner: a code, never an empty session.
  assert.deepEqual(await read(request), { state: 'unread', code: 'SESSION_FILE_MISSING' });
  await mkdir(join(runtime, 'w-bld', 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  await writeFile(join(runtime, 'w-bld', 'profile', 'sessions', 'c.jsonl'), claude, { mode: 0o600 });
  assert.deepEqual(await read(request), { state: 'unread', code: 'SESSION_NOT_RECORDED' });
  await recordWorkerLaunch(join(runtime, 'w-bld'), { workId: 'work-l', executionId: 'e-lost', invocationId: 'builder-lost', role: 'builder' });
  assert.deepEqual(await read(request), { state: 'read', format: 'claude-code-native', data: claude });
  assert.deepEqual(await read({ ...request, boot: null }), { state: 'unread', code: 'SESSION_NOT_RECORDED' });
  // The session the Execution recorded is read in its format and must keep its recorded hash.
  const ref = relative(root, join(runtime, 'w-bld', 'profile', 'sessions', 'c.jsonl'));
  const recorded = { ref, sha256: sha(claude), format: 'claude-code-native' as const };
  assert.deepEqual(await read({ ...request, recorded }), { state: 'read', format: 'claude-code-native', data: claude });
  assert.deepEqual(await read({ ...request, recorded: { ...recorded, sha256: 'f'.repeat(64) } }), { state: 'unread', code: 'SESSION_ALTERED' });
  // The copy the retention preserved in the Records area comes first, verified against its recorded hash.
  await mkdir(join(root, 'work-l', 'sessions'), { recursive: true, mode: 0o700 });
  await writeFile(join(root, 'work-l', 'sessions', 'e-lost.jsonl'), pi, { mode: 0o600 });
  assert.deepEqual(await read({ ...request, copy: { sha256: sha(pi) } }), { state: 'read', format: 'pi-session-jsonl-v3', data: pi });
  assert.deepEqual(await read({ ...request, copy: { sha256: sha(claude) } }), { state: 'unread', code: 'SESSION_COPY_HASH_MISMATCH' });
});

import assert from 'node:assert/strict';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createWorkers } from '../../src/workers/index.js';
import {
  copyPreservedSession,
  launchToolNames,
  observePreservedSession,
  observePreservedSessionOutcome,
  readSessionFile,
} from '../../src/platform/host/index.js';
import { remainingMs } from '../runner/budget.js';
import { createRecords } from '../../src/records/index.js';
import { createSandbox } from '../../src/sandbox/index.js';
import { createWorkerSession } from './pi-session.fixture.js';
import { offlineProvider } from './offline-session.fixture.js';
import { askBuilder, context, installation, provider } from './session-continuation.fixture.js';

// What a continued session refuses and offers, by import: the continuation across worker processes is in session-continuation.test.ts.
test(
  'AC2: altered, lost, unsafe or foreign sessions are never continued; a tampered copy stops the worker before any model request',
  { timeout: remainingMs() },
  async t => {
    const { root, worker } = await installation(t);
    const first = await worker('bootA', 'aaaa');
    const asked = await askBuilder(t, first, context(1));
    const launch = {
      context: { role: 'builder' },
      profile: { id: piProfileId, providerId: 'offline-fixture', modelId: 'reader' },
      skillPack: 'factory-skills-v4',
    };
    const ref = (await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, launch))!;
    const workers = createWorkers({ root, knownSecrets: [], profile: { id: piProfileId, systemPrompt: 's', ...provider } });
    const observe = (session: typeof ref) =>
      workers
        .observe({ workId: 'w', executionId: 'e', invocationId: 'i', session, next: { skillPack: 'factory-skills-v4', handoff: false } })
        .then(result => result.session);
    // A reviewer never reports a session; a file outside the worker's own sessions directory is never one.
    assert.equal(
      await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, { ...launch, context: { role: 'spec' } }),
      undefined,
    );
    assert.equal(
      await observePreservedSession(root, first.sessions, join(first.directory, 'records', 'x.jsonl'), asked.result.sessionTools, launch),
      undefined,
    );
    // #789: each refusal names its concrete reason.
    const outcome = (file: unknown, tools: unknown, launched: Parameters<typeof observePreservedSessionOutcome>[4] = launch) =>
      observePreservedSessionOutcome(root, first.sessions, file, tools, launched);
    assert.deepEqual(await outcome(asked.result.sessionFile, asked.result.sessionTools, { ...launch, context: { role: 'spec' } }), {
      refused: 'SESSION_OBSERVATION_NOT_BUILDER',
    });
    assert.deepEqual(await outcome(undefined, asked.result.sessionTools), { refused: 'SESSION_FILE_NOT_NAMED' });
    assert.deepEqual(await outcome(asked.result.sessionFile, ['Bash!']), { refused: 'SESSION_TOOLS_INVALID' });
    assert.deepEqual(await outcome(join(first.directory, 'records', 'x.jsonl'), asked.result.sessionTools), { refused: 'SESSION_FILE_OUTSIDE_SESSIONS' });
    assert.deepEqual(await outcome(join(first.sessions, 'never-written.jsonl'), asked.result.sessionTools), { refused: 'SESSION_FILE_MISSING' });
    assert.deepEqual(await outcome(asked.result.sessionFile, asked.result.sessionTools, { ...launch, editSourceMaxBytes: 8192 }), {
      refused: 'SESSION_TOOLS_CONTRADICT_LAUNCH',
    });
    assert.equal((await outcome(asked.result.sessionFile, asked.result.sessionTools)).session?.sessionId, ref.sessionId);
    assert.deepEqual((await observe({ ...ref, ref: '../etc/passwd' })).state, 'unavailable');
    assert.deepEqual(await observe({ ...ref, profile: { ...ref.profile, modelId: 'other' } }), {
      state: 'incompatible',
      code: 'SESSION_PROFILE_CHANGED',
      differences: ['modelId'],
    });
    assert.deepEqual(
      await workers
        .observe({ workId: 'w', executionId: 'e', invocationId: 'i', session: ref, next: { skillPack: 'factory-skills-v1', handoff: false } })
        .then(result => result.session),
      { state: 'incompatible', code: 'SESSION_CONTINUATION_UNSUPPORTED', differences: ['continuation'] },
      'an older planned pack cannot continue any session, whatever the recorded profile says',
    );
    // Tampered copy: the worker refuses before creating any model request.
    const second = await worker('bootB', 'bbbb');
    const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
    await writeFile(copied.file, Buffer.concat([await readFile(copied.file), Buffer.from('{"type":"message"}\n')]));
    const refusing = await nativeOwner(context(2), {
      exec() {
        assert.fail('a tampered session reached the guest');
      },
    });
    t.after(() => refusing.close());
    const tampered = offlineProvider(t, () => assert.fail('a tampered session reached the provider'));
    const records = await createRecords({ root: join(second.directory, 'records') });
    const continuing = createWorkerSession({
      profile: { id: piProfileId, directory: second.profile, systemPrompt: 'Builder continuation fixture.', ...provider },
      records,
      sandbox: createSandbox({ adapter: 'lambda', root: refusing.root, toolEndpoint: refusing.owner.endpoint }),
    });
    await assert.rejects(
      continuing.activate({
        context: context(2),
        prompt: 'continue\nx',
        signal: refusing.authority.signal,
        skillPack: 'factory-skills-v4',
        continuedSession: copied,
      }),
      /WORKER_SESSION_INVALID/,
    );
    assert.equal(tampered.requests(), 0);
    // Altered and lost originals.
    const path = join(root, ref.ref);
    await writeFile(path, Buffer.concat([await readFile(path), Buffer.from('{"type":"message"}\n')]));
    assert.deepEqual(await observe(ref), { state: 'altered', code: 'SESSION_HASH_MISMATCH', differences: [] });
    await assert.rejects(copyPreservedSession(root, (await worker('bootC', 'cccc')).sessions, ref, ref.format), /WORKER_SESSION_UNAVAILABLE/);
    await unlink(path);
    assert.deepEqual(await observe(ref), { state: 'lost', code: 'SESSION_FILE_MISSING', differences: [] });
    assert.deepEqual((await readSessionFile(root, ref.ref)).state, 'lost');
    // A group/world-readable runtime directory is not private: unavailable, never followed.
    await chmod(join(root, 'r', 'bootA'), 0o755);
    assert.equal((await readSessionFile(root, ref.ref)).state, 'unsafe');
  },
);

test('finding 5: the Host tool set derived from the launch policy is exactly the set the SDK session is offered for every policy combination', async () => {
  const { builderToolNames } = await import('../../src/workers/session-ref.js');
  const policies = [
    { handoff: false },
    { handoff: false, copyOutput: true },
    { handoff: false, skillPack: 'factory-skills-v4' as const },
    { handoff: false, editSourceMaxBytes: 8192 },
    { handoff: true, copyOutput: true, editSourceMaxBytes: 8192, skillPack: 'factory-skills-v4' as const },
  ];
  for (const policy of policies) {
    assert.deepEqual(launchToolNames({ context: { role: 'builder' }, ...policy }), builderToolNames(policy), JSON.stringify(policy));
  }
  // #789: a launch that serves the Ticket (its Records capture) gives the session `read_ticket`, and the Host derives it too.
  const ticket = { reference: { workId: 'w', id: '00000000-0000-4000-8000-000000000789' }, bytes: 10 };
  for (const policy of policies)
    assert.deepEqual(
      launchToolNames({ context: { role: 'builder' }, ...policy, ticket }),
      builderToolNames({ ...policy, ticket: true }),
      `${JSON.stringify(policy)} with the Ticket`,
    );
  assert.deepEqual(launchToolNames({ context: { role: 'builder' }, handoff: true, skillPack: 'factory-skills-v4', ticket }), [
    'ask_user',
    'bash',
    'handoff',
    'read',
    'read_ticket',
    'ticket_note',
    'write',
  ]);
  assert.deepEqual(launchToolNames({ context: { role: 'builder' }, handoff: false, copyOutput: true, editSourceMaxBytes: 0, skillPack: 'factory-skills-v4' }), [
    'ask_user',
    'bash',
    'edit',
    'read',
    'ticket_note',
    'write',
  ]);
});

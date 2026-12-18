import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createWorkers, productionSkillPack } from '../../src/workers/index.js';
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
import { containsSecret } from '../../src/workers/secret-scan.js';
import { builderToolNames } from '../../src/workers/session-ref.js';
import { skillPackContinues } from '../../src/workers/skill-pack.js';
import { offlineProvider } from './offline-session.fixture.js';
import { askBuilder, context, installation, provider } from './session-continuation.fixture.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// A Builder's preserved session, by import: REAL Pi SDK SessionManager/AgentSession + real Records/Protocol owner transport + real Host
// confined session reads/copies and the real Workers facade `observe`. Substituted: the provider HTTP boundary (offline), the VM (double)
// and the Control (this test). Not evidence of a real model consuming the continuation. That the copied session reaches the session through
// the bootstrap of a worker process: session-continuation.test.ts.
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');

test(
  'a preserved Builder session is observed by its owner, found compatible, copied and CONTINUED by a new worker session with `continue` (no restart)',
  { timeout: remainingMs() },
  async t => {
    const { root, worker } = await installation(t);
    const first = await worker('bootA', 'aaaa');
    const asked = await askBuilder(t, first, context(1));
    assert.equal(asked.result.status, 'question');
    assert.deepEqual(asked.result.sessionTools, ['ask_user', 'bash', 'read', 'ticket_note', 'write'], 'the worker reports its exact tool set');
    // Owner observation of the preserved session (Host path, not guest; identity/hash from the file itself).
    const launch = {
      context: { role: 'builder' },
      profile: { id: piProfileId, providerId: 'offline-fixture', modelId: 'reader' },
      skillPack: productionPack,
    };
    const planned = { skillPack: productionPack, handoff: false };
    const ref = (await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, launch))!;
    assert.ok(ref, 'observed');
    assert.match(ref.ref, /^r\/bootA\/w-aaaa\/profile\/sessions\/[^/]+\.jsonl$/);
    const original = await readFile(join(root, ref.ref));
    assert.deepEqual(
      [ref.sha256, ref.bytes, ref.format, ref.profile],
      [
        sha(original),
        original.length,
        'pi-session-jsonl-v3',
        {
          harness: 'pi',
          sdkProfile: piProfileId,
          providerId: 'offline-fixture',
          modelId: 'reader',
          skillPack: productionPack,
          tools: ['ask_user', 'bash', 'read', 'ticket_note', 'write'],
        },
      ],
    );
    assert.deepEqual(builderToolNames(planned), ref.profile.tools, 'the facade predicts the very tool set the SDK session had');
    // Workers.observe: compatible for the same policies; incompatible when the planned tools differ; never a guest read.
    const workers = createWorkers({ root, knownSecrets: [], profile: { id: piProfileId, systemPrompt: 's', ...provider } });
    const observed = await workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: planned });
    assert.deepEqual(observed.session, { state: 'compatible', session: ref });
    assert.ok(observed.limitations[0]!.includes('not proof of consumption'));
    const other = await workers.observe({
      workId: 'continue-work',
      executionId: 'exec-1',
      invocationId: 'builder-1',
      session: ref,
      next: { ...planned, editSourceMaxBytes: 8192 },
    });
    assert.deepEqual(other.session, { state: 'incompatible', code: 'SESSION_PROFILE_CHANGED', differences: ['tools'] });
    // The preserved session says its Harness; a reference recorded before the Harness existed, without the field, is read as the Pi's.
    assert.equal(ref.profile.harness, 'pi');
    const { harness: _harness, ...oldProfile } = ref.profile;
    const old = { ...ref, profile: oldProfile };
    const observeSession = (session: typeof ref) =>
      workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session, next: planned }).then(result => result.session);
    assert.deepEqual(await observeSession(old), { state: 'compatible', session: old });
    assert.deepEqual(await observeSession({ ...ref, profile: { ...ref.profile, harness: 'claude-code' } }), {
      state: 'incompatible',
      code: 'SESSION_PROFILE_CHANGED',
      differences: ['harness'],
    });
    // A session recorded on the patched Pi SDK of a release before ADR 0017 goes on in a substitute session: no equivalence between the ids.
    assert.deepEqual(await observeSession({ ...ref, profile: { ...ref.profile, sdkProfile: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3' } }), {
      state: 'incompatible',
      code: 'SESSION_PROFILE_CHANGED',
      differences: ['sdkProfile'],
    });
    // A Work that crosses to Claude Code goes on in a substitute session: the Pi's is not converted, and stays as a record.
    const claudeCode = createWorkers({
      root,
      knownSecrets: [],
      profile: { harness: 'claude-code', systemPrompt: 's', providerId: 'anthropic', modelId: 'claude-x' } as never,
    });
    assert.deepEqual(
      (await claudeCode.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: planned })).session,
      { state: 'incompatible', code: 'SESSION_PROFILE_CHANGED', differences: ['harness', 'sdkProfile', 'providerId', 'modelId'] },
    );
    // The PACK decides whether it defines the continue protocol; an explicit pack is required.
    assert.equal(await skillPackContinues(productionPack), true);
    // A session recorded with a pack the release no longer carries goes on in a substitute session on the pack of the release.
    const olderPackSession = { ...ref, profile: { ...ref.profile, skillPack: 'factory-skills-v38' } };
    const olderObserved = await workers.observe({
      workId: 'continue-work',
      executionId: 'exec-1',
      invocationId: 'builder-1',
      session: olderPackSession,
      next: planned,
    });
    assert.deepEqual(olderObserved.session, { state: 'incompatible', code: 'SESSION_PROFILE_CHANGED', differences: ['skillPack'] });
    assert.deepEqual(
      (await workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: planned })).session.state,
      'compatible',
    );
    assert.deepEqual(
      (await workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: { handoff: false } })).session,
      { state: 'incompatible', code: 'SESSION_CONTINUATION_UNSUPPORTED', differences: ['continuation'] },
      'a plan without a pack cannot continue',
    );
    // The Host derives the tool set from the LAUNCH policy, not from the worker's claim; a contradicting claim withholds the session.
    assert.deepEqual(ref.profile.tools, launchToolNames({ context: { role: 'builder' }, skillPack: productionPack, handoff: false }));
    assert.equal(
      await observePreservedSession(root, first.sessions, asked.result.sessionFile, ['bash', 'write'], launch),
      undefined,
      'a claim contradicting the launch policy is not adopted',
    );
    // The refusal says why, and a tool outside the policy is still a contradiction.
    assert.deepEqual(await observePreservedSessionOutcome(root, first.sessions, asked.result.sessionFile, ['bash', 'write'], launch), {
      refused: 'SESSION_TOOLS_CONTRADICT_LAUNCH',
    });
    assert.deepEqual(await observePreservedSessionOutcome(root, first.sessions, asked.result.sessionFile, [...asked.result.sessionTools, 'handoff'], launch), {
      refused: 'SESSION_TOOLS_CONTRADICT_LAUNCH',
    });
    assert.equal(
      await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, { ...launch, editSourceMaxBytes: 8192 }),
      undefined,
      'the policy, not the claim, decides the expected tool set',
    );
    // Owner copy for the new worker, then the continuation in the SAME session.
    const second = await worker('bootB', 'bbbb');
    const copied = await copyPreservedSession(root, second.sessions, ref, ref.format);
    const prompt =
      'continue\nFactory continuation of the SAME session: Execution exec-2 continues after Execution exec-1 ended.\n\nAccepted answer:\n```\nUse docs/factory-question.md\n```';
    const continuing = await nativeOwner(context(2), {
      exec() {
        return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
      },
    });
    t.after(() => continuing.close());
    const bodies: string[] = [];
    offlineProvider(t, body => {
      bodies.push(body);
      return { text: 'Continued with docs/factory-question.md.' };
    });
    const recordsRoot = join(second.directory, 'records');
    const records = await createRecords({ root: recordsRoot });
    for (const secret of ['synthetic-secret', 'synthetic-key']) records.registerSecret(secret);
    const continued = await createWorkerSession({
      profile: { id: piProfileId, directory: second.profile, systemPrompt: 'Builder continuation fixture.', ...provider },
      records,
      sandbox: createSandbox({ adapter: 'lambda', root: continuing.root, toolEndpoint: continuing.owner.endpoint }),
      questions: { send: async () => ({ status: 'recorded' }), containsSecret: text => containsSecret(text, ['synthetic-secret', 'synthetic-key']) },
    }).activate({ context: context(2), prompt, signal: continuing.authority.signal, skillPack: productionPack, continuedSession: copied });
    assert.equal(continued.status, 'completed');
    assert.equal(bodies.length, 1);
    assert.deepEqual(
      [
        'Which file name should the smoke doc use?',
        'recorded durably by the Factory',
        'continue\\nFactory continuation of the SAME session',
        'Use docs/factory-question.md',
        '/implement ',
      ].map(text => bodies[0]!.includes(text)),
      [true, true, true, true, false],
      'the model request carries the earlier conversation and the continue message, and does not restart the implementation',
    );
    const reopened = SessionManager.open(String(continued.sessionFile), second.sessions).buildSessionContext();
    assert.ok(
      reopened.messages.some(message => JSON.stringify(message).includes('Which file name should the smoke doc use?')),
      'history kept',
    );
    assert.ok(reopened.messages.some(message => message.role === 'assistant' && JSON.stringify(message).includes('Continued with docs/factory-question.md.')));
    assert.equal(sha(await readFile(join(root, ref.ref))), ref.sha256, 'the original preserved session is never appended to');
    const next = (await observePreservedSession(root, second.sessions, continued.sessionFile, continued.sessionTools, launch))!;
    assert.equal(next.sessionId, ref.sessionId, 'same session identity, new content hash');
    assert.notEqual(next.sha256, ref.sha256);
    // The start receipt records the session format and the continuation identity.
    const receipt = JSON.parse(await readFile(join(recordsRoot, 'continue-work', 'evidence', continued.receipt.id, 'output'), 'utf8')).event;
    assert.deepEqual(receipt.session, { format: 'pi-session-jsonl-v3', mode: 'continue', sessionId: ref.sessionId, sha256: ref.sha256 });
    const fresh = JSON.parse(await readFile(join(asked.recordsRoot, 'continue-work', 'evidence', asked.result.receipt.id, 'output'), 'utf8')).event;
    assert.deepEqual(fresh.session, { format: 'pi-session-jsonl-v3', mode: 'new' });
  },
);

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
      skillPack: productionPack,
    };
    const ref = (await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, launch))!;
    const workers = createWorkers({ root, knownSecrets: [], profile: { id: piProfileId, systemPrompt: 's', ...provider } });
    const observe = (session: typeof ref) =>
      workers
        .observe({ workId: 'w', executionId: 'e', invocationId: 'i', session, next: { skillPack: productionPack, handoff: false } })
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
        skillPack: productionPack,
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
  const policies = [
    { handoff: false },
    { handoff: false, copyOutput: true },
    { handoff: false, skillPack: productionPack },
    { handoff: false, editSourceMaxBytes: 8192 },
    { handoff: true, copyOutput: true, editSourceMaxBytes: 8192, skillPack: productionPack },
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
  assert.deepEqual(launchToolNames({ context: { role: 'builder' }, handoff: true, skillPack: productionPack, ticket }), [
    'ask_user',
    'bash',
    'handoff',
    'read',
    'read_ticket',
    'ticket_note',
    'write',
  ]);
  assert.deepEqual(launchToolNames({ context: { role: 'builder' }, handoff: false, copyOutput: true, editSourceMaxBytes: 0, skillPack: productionPack }), [
    'ask_user',
    'bash',
    'edit',
    'read',
    'ticket_note',
    'write',
  ]);
});

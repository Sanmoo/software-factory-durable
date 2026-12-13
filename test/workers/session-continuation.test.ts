import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { createWorkers, type WorkerQuestion } from '../../src/workers/index.js';
import { builderToolNames } from '../../src/workers/session-ref.js';
import { copyPreservedSession, launchToolNames, observePreservedSession, observePreservedSessionOutcome } from '../../src/platform/host/index.js';
import { skillPackContinues } from '../../src/workers/skill-pack.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';
import { askBuilder, context, installation, provider } from './session-continuation.fixture.js';

// I-local: new Node24 worker entrypoint + REAL Pi SDK SessionManager/AgentSession + real Records/Protocol owner transport + real Host
// confined session reads/copies and the real Workers facade `observe`. Substituted: the provider HTTP boundary (offline fixtures), the
// VM (double), systemd spawn (forked directly) and the Control (this test). Not evidence of a real model consuming the continuation.
const sha = (data: Buffer) => createHash('sha256').update(data).digest('hex');
/** A worker IPC message as this test reads it (fields present only on some kinds). */
type WorkerMessage = Record<string, unknown> & { question?: WorkerQuestion; receipt?: { id: string } };

async function runWorker(
  t: { after(fn: () => Promise<void>): void },
  paths: { directory: string; profile: string },
  context: ToolContext,
  preload: string,
  prompt: string,
  extra: Record<string, unknown> = {},
) {
  const f = await nativeOwner(context, {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  const recordsRoot = join(paths.directory, 'records');
  const bootstrap = {
    version: 1,
    context,
    endpoint: f.owner.endpoint,
    recordsRoot,
    knownSecrets: ['synthetic-secret'],
    prompt,
    skillPack: 'factory-skills-v4' as const,
    profile: { id: piProfileId, directory: paths.profile, systemPrompt: 'Builder continuation fixture.', ...provider },
    ...extra,
  };
  const child = fork(fileURLToPath(new URL('../../src/entrypoints/worker.js', import.meta.url)), [], {
    execPath: process.execPath,
    execArgv: ['--import', fileURLToPath(new URL(`./fixtures/${preload}`, import.meta.url))],
    env: { PATH: '', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: join(paths.directory, 't'), XDG_CACHE_HOME: join(paths.directory, 'c') },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  t.after(async () => {
    if (child.exitCode === null) child.kill();
  });
  const messages: WorkerMessage[] = [];
  child.on('message', (message: WorkerMessage) => {
    messages.push(message);
    if (message.kind === 'worker-question')
      child.send({ kind: 'worker-question-ack', version: 1, context, questionId: message.question!.questionId, status: 'recorded' });
  });
  const exited = once(child, 'exit');
  child.send(bootstrap);
  await exited;
  return {
    messages,
    recordsRoot,
    result: messages.find(message => message.kind === 'worker-result') ?? null,
    error: messages.find(message => message.kind === 'worker-error') ?? null,
  };
}

test(
  'AC1: a preserved Builder session is observed by its owner, found compatible, copied and CONTINUED by a new worker with `continue` (no restart)',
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
      skillPack: 'factory-skills-v4',
    };
    const planned = { skillPack: 'factory-skills-v4' as const, handoff: false };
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
          skillPack: 'factory-skills-v4',
          tools: ['ask_user', 'bash', 'read', 'ticket_note', 'write'],
        },
      ],
    );
    assert.deepEqual(builderToolNames(planned), ref.profile.tools, 'the facade predicts the very tool set the SDK session had');
    // Workers.observe (Q6): compatible for the same policies; incompatible when the planned tools differ; never a guest read.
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
    // finding 2: the PACK decides whether it defines the continue protocol (v1-v3 do not); an explicit pack is required.
    assert.equal(await skillPackContinues('factory-skills-v4'), true);
    for (const older of ['factory-skills-v1', 'factory-skills-v2', 'factory-skills-v3'] as const) assert.equal(await skillPackContinues(older), false, older);
    const v3Session = { ...ref, profile: { ...ref.profile, skillPack: 'factory-skills-v3', tools: ['ask_user', 'bash', 'read', 'ticket_note', 'write'] } };
    const v3Observed = await workers.observe({
      workId: 'continue-work',
      executionId: 'exec-1',
      invocationId: 'builder-1',
      session: v3Session,
      next: { skillPack: 'factory-skills-v3', handoff: false },
    });
    assert.deepEqual(v3Observed.session, { state: 'incompatible', code: 'SESSION_CONTINUATION_UNSUPPORTED', differences: ['continuation'] });
    assert.deepEqual(
      (await workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: planned })).session.state,
      'compatible',
    );
    assert.deepEqual(
      (await workers.observe({ workId: 'continue-work', executionId: 'exec-1', invocationId: 'builder-1', session: ref, next: { handoff: false } })).session,
      { state: 'incompatible', code: 'SESSION_CONTINUATION_UNSUPPORTED', differences: ['continuation'] },
      'a plan without a pack cannot continue',
    );
    // finding 5: the Host derives the tool set from the LAUNCH policy, not from the worker's claim; a contradicting claim withholds the session.
    assert.deepEqual(ref.profile.tools, launchToolNames({ context: { role: 'builder' }, skillPack: 'factory-skills-v4', handoff: false }));
    assert.equal(
      await observePreservedSession(root, first.sessions, asked.result.sessionFile, ['bash', 'write'], launch),
      undefined,
      'a claim contradicting the launch policy is not adopted',
    );
    // #789: the refusal says why, and a tool outside the policy is still a contradiction.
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
    const continued = await runWorker(t, second, context(2), 'continue-provider-preload.js', prompt, { continuedSession: copied });
    assert.equal(continued.result?.status, 'completed', JSON.stringify(continued.error));
    const requests = continued.messages.filter(message => message.kind === 'provider-request');
    assert.equal(requests.length, 1);
    assert.deepEqual(
      { ...requests[0], kind: undefined, count: undefined },
      { kind: undefined, count: undefined, earlierQuestion: true, earlierAck: true, continueMessage: true, answer: true, implementRestarted: false },
      'the model request carries the earlier conversation and the continue message',
    );
    const reopened = SessionManager.open(String(continued.result!.sessionFile), second.sessions).buildSessionContext();
    assert.ok(
      reopened.messages.some(message => JSON.stringify(message).includes('Which file name should the smoke doc use?')),
      'history kept',
    );
    assert.ok(reopened.messages.some(message => message.role === 'assistant' && JSON.stringify(message).includes('Continued with docs/factory-question.md.')));
    assert.equal(sha(await readFile(join(root, ref.ref))), ref.sha256, 'the original preserved session is never appended to');
    const next = (await observePreservedSession(root, second.sessions, continued.result!.sessionFile, continued.result!.sessionTools, launch))!;
    assert.equal(next.sessionId, ref.sessionId, 'same session identity, new content hash');
    assert.notEqual(next.sha256, ref.sha256);
    // The start receipt records the session format and the continuation identity (spec §6.1: "formato de sessão por Execução").
    const receipt = JSON.parse(await readFile(join(continued.recordsRoot, 'continue-work', 'evidence', continued.result!.receipt!.id, 'output'), 'utf8')).event;
    assert.deepEqual(receipt.session, { format: 'pi-session-jsonl-v3', mode: 'continue', sessionId: ref.sessionId, sha256: ref.sha256 });
    const fresh = JSON.parse(await readFile(join(asked.recordsRoot, 'continue-work', 'evidence', asked.result.receipt!.id, 'output'), 'utf8')).event;
    assert.deepEqual(fresh.session, { format: 'pi-session-jsonl-v3', mode: 'new' });
  },
);

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkers, type WorkerSessionRef } from '../../src/workers/index.js';
import { scriptedOwner } from './scripted-owner.fixture.js';

// Real Workers facade + Protocol against a scripted owner endpoint (the owner's copy/observation is covered by session-continuation).
const boot = 'boot-77777777-2222-4333-8444-555555555551';
const environmentRef = `env-${'d'.repeat(64)}`;
const workId = 'work-11';
const profile = {
  id: 'pi-1.8.0' as const,
  systemPrompt: 'p',
  auth: 'factory-oauth' as const,
  providerId: 'openai' as const,
  modelId: 'gpt-6-luna' as const,
  api: 'openai-responses' as const,
};
const context = {
  workId,
  executionId: 'execution-2',
  invocationId: 'builder-2',
  role: 'builder' as const,
  environmentRef,
  bootRef: boot,
  phaseId: 'builder-continuation',
};
const receipt = { workId, id: '99999999-2222-4333-8444-555555555551' };
const session: WorkerSessionRef = {
  ref: 'r/bootA/w-aaaa/profile/sessions/s.jsonl',
  sessionId: '5e55a0b0-0000-4000-8000-000000000001',
  sha256: 'a'.repeat(64),
  bytes: 10,
  format: 'pi-session-jsonl-v3',
  profile: {
    sdkProfile: profile.id,
    providerId: 'openai',
    modelId: 'gpt-6-luna',
    skillPack: 'factory-skills-v4',
    tools: ['ask_user', 'bash', 'read', 'ticket_note', 'write'],
  },
};

const owner = (t: { after(fn: () => Promise<void>): void }, completion: Record<string, unknown>) =>
  scriptedOwner(t, { workId, environmentRef, bootRef: boot }, receipt, completion);

test('AC1: a Builder continuation reaches the owner as the exact observed session reference; the completion carries the new preserved session', async t => {
  const next = { ...session, ref: 'r/bootB/w-bbbb/profile/sessions/s.jsonl', sha256: 'b'.repeat(64), bytes: 20 };
  const o = await owner(t, { status: 'success', receipt, session: next });
  const handle = await createWorkers({ root: o.root, profile, knownSecrets: [] }).activate({
    context,
    prompt: 'continue\nanswer',
    signal: new AbortController().signal,
    skillPack: 'factory-skills-v4',
    modelBudget: 'builder-v1',
    continuation: { session },
  });
  await handle.started;
  assert.deepEqual(await handle.completed, { status: 'success', receipt, session: next });
  const launch = o.received.find(item => item.kind === 'launch-worker')!;
  assert.deepEqual(launch.payload.continueSession, { ref: session.ref, sha256: session.sha256, sessionId: session.sessionId, bytes: session.bytes });
  assert.equal(launch.payload.prompt, 'continue\nanswer');
  handle.close();
});

test('AC1/AC2: a reviewer never continues a session nor reports one; a malformed session reference is refused before any launch', async t => {
  const o = await owner(t, { status: 'success', receipt });
  const workers = createWorkers({ root: o.root, profile, knownSecrets: [], profiles: { builder: profile, standards: profile, spec: profile } });
  await assert.rejects(
    workers.activate({
      context: { ...context, role: 'spec', invocationId: 'spec-2' },
      prompt: 'review',
      signal: new AbortController().signal,
      continuation: { session },
    }),
    /WORKER_LAUNCH_INVALID/,
  );
  await assert.rejects(
    workers.activate({
      context: { ...context, invocationId: 'builder-3' },
      prompt: 'continue',
      signal: new AbortController().signal,
      continuation: { session: { ...session, ref: 'r/../../etc/passwd' } },
    }),
    /WORKER_LAUNCH_INVALID/,
  );
  assert.equal(o.received.filter(item => item.kind === 'launch-worker').length, 0, 'nothing reached the owner');
  const reporting = await owner(t, { status: 'success', receipt, session });
  const reviewer = await createWorkers({
    root: reporting.root,
    profile,
    knownSecrets: [],
    profiles: { builder: profile, standards: profile, spec: profile },
  }).activate({ context: { ...context, role: 'spec', invocationId: 'spec-4' }, prompt: 'review', signal: new AbortController().signal });
  await reviewer.started;
  await assert.rejects(reviewer.completed, /WORKER_EXECUTION_UNCERTAIN/, 'a reviewer completion carrying a session is uncertain, never adopted');
  reviewer.close();
});

test('a Builder completion the Harness rate limit ended carries its code and SDK error class through the facade; a reviewer cannot carry one', async t => {
  const failure = { status: 'failure', code: 'WORKER_HARNESS_RATE_LIMIT', sdkError: 'overloaded' };
  const o = await owner(t, failure);
  const handle = await createWorkers({ root: o.root, profile, knownSecrets: [] }).activate({
    context,
    prompt: 'x',
    signal: new AbortController().signal,
  });
  await handle.started;
  assert.deepEqual(await handle.completed, failure);
  handle.close();
  const reported = await owner(t, failure);
  const reviewer = await createWorkers({
    root: reported.root,
    profile,
    knownSecrets: [],
    profiles: { builder: profile, standards: profile, spec: profile },
  }).activate({ context: { ...context, role: 'spec', invocationId: 'spec-5' }, prompt: 'review', signal: new AbortController().signal });
  await reviewer.started;
  await assert.rejects(reviewer.completed, /WORKER_EXECUTION_UNCERTAIN/, 'only a Builder completion carries a Builder fact');
  reviewer.close();
});

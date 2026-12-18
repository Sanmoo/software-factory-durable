import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { productionSkillPack, type WorkerQuestion } from '../../src/workers/index.js';
import { copyPreservedSession, observePreservedSession } from '../../src/platform/host/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { remainingMs } from '../runner/budget.js';
import { askBuilder, context, installation, provider } from './session-continuation.fixture.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// The worker process boundary only: the copied session its bootstrap names reaches the session the worker entrypoint starts. What the
// owner observes of a preserved session, which ones are never continued and what the continued session keeps run by import in
// session-continuation-session.test.ts. Substituted: the provider HTTP boundary (offline fixtures), the VM (double), systemd spawn (forked
// directly) and the Control (this test).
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
    skillPack: productionPack,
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

test('a worker process whose bootstrap names a copied preserved session CONTINUES it, and its start receipt says so', { timeout: remainingMs() }, async t => {
  const { root, worker } = await installation(t);
  const first = await worker('bootA', 'aaaa');
  const asked = await askBuilder(t, first, context(1));
  const launch = {
    context: { role: 'builder' },
    profile: { id: piProfileId, providerId: 'offline-fixture', modelId: 'reader' },
    skillPack: productionPack,
  };
  const ref = (await observePreservedSession(root, first.sessions, asked.result.sessionFile, asked.result.sessionTools, launch))!;
  assert.ok(ref, 'observed');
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
  const receipt = JSON.parse(await readFile(join(continued.recordsRoot, 'continue-work', 'evidence', continued.result!.receipt!.id, 'output'), 'utf8')).event;
  assert.deepEqual(receipt.session, { format: 'pi-session-jsonl-v3', mode: 'continue', sessionId: ref.sessionId, sha256: ref.sha256 });
});

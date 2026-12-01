import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkers } from '../../src/workers/index.js';
import { oauthDeadlineMs } from '../sandbox/fixtures/oauth-deadline.js';

/** `invocationId` differs per activation when several modes share one boot (ticket 37); the mode is the one the adapter selected. */
export async function normalOAuth(root: string, identity: { workId: string; environmentRef: string; bootRef: string }, invocationId = 'oauth-review') {
  const profile = {
    id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3' as const,
    systemPrompt: 'Read only the synthetic source.',
    auth: 'factory-oauth' as const,
    providerId: 'openai' as const,
    modelId: 'gpt-6-luna' as const,
    api: 'openai-responses' as const,
  };
  const mode = JSON.parse(await readFile(join(root, 'oauth-mode'), 'utf8')) as string;
  const workers = createWorkers({ root, knownSecrets: [], profile });
  const context = { ...identity, executionId: 'execution', invocationId, role: 'standards' as const, phaseId: 'review' };
  // A launch the schema refuses fails before owner discovery or spawn (every refused form is a Unit rule of the launch schema).
  if (mode === 'success')
    await assert.rejects(
      createWorkers({ root, knownSecrets: [], profile: { ...profile, modelId: 'other' } as never }).activate({
        context,
        prompt: 'Read.',
        signal: new AbortController().signal,
      }),
      /WORKER_LAUNCH_INVALID/,
    );
  // No implicit clock cut. The Host deadline is an explicit policy; only the `deadline` mode sets one. What it proves is
  // that the explicit value cuts a held provider request, not its length: the preload elapses that deadline once the request is held.
  const handle = await workers.activate({
    context,
    prompt: 'Read source.txt then report.',
    signal: new AbortController().signal,
    ...(mode === 'deadline' ? { deadlineMs: oauthDeadlineMs } : {}),
  });
  try {
    const started = await handle.started;
    const completed = await handle.completed;
    if (mode === 'success') assert.deepEqual(completed, { status: 'success', receipt: started.receipt });
    else assert.equal(completed.status, 'failure');
    const counts = JSON.parse(await readFile(join(root, 'oauth-counts'), 'utf8'));
    const models = mode === 'success' ? 2 : 1;
    assert.deepEqual(counts, { auth: models, http: models, model: models, token: 0 });
    const events = await Promise.all(
      (await readdir(join(root, identity.workId, 'evidence'))).map(async id => {
        try {
          return JSON.parse(await readFile(join(root, identity.workId, 'evidence', id, 'output'), 'utf8'));
        } catch {
          return null;
        }
      }),
    );
    const start = events.find(e => e?.event?.kind === 'worker-start' && e.event.suppliedContext?.invocationId === invocationId).event;
    const directory = join(start.profileDirectory, 'sessions');
    const files = (await readdir(directory)).filter(f => f.endsWith('.jsonl'));
    const text = (await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')))).join('\n');
    if (mode === 'success') {
      assert.match(text, /oauth vertical complete/);
      assert.match(text, /toolResult/);
      assert.match(text, /█ █/);
    }
    if (mode === 'http500') assert.match(text, /WORKER_PROVIDER_UNAVAILABLE/);
    assert.doesNotMatch(text, /oauth-access-canary|oauth-refresh-canary|unknown-http-secret-body|unknown-abort-secret/);
    return { pid: start.observedProcess.pid, receipt: started.receipt, counts, mode };
  } finally {
    handle.close();
  }
}

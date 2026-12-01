import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createWorkers } from '../../src/workers/index.js';
import { SessionManager } from '#factory-pi';

/** One Builder activation with the native Edit: `complete` edits and commits, `eof` loses the worker's IPC during the capture. */
export async function normalEdit(root: string, context: { workId: string; environmentRef: string; bootRef: string }, mode = process.env.TASK114_EDIT!) {
  const workers = createWorkers({
    root,
    knownSecrets: ['synthetic-secret'],
    profile: {
      id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3',
      systemPrompt: 'Private Edit fixture.',
      providerId: 'offline-fixture',
      modelId: 'reader',
      apiKey: 'synthetic-key',
      provider: {
        api: 'openai-completions',
        baseUrl: 'https://offline.invalid',
        models: [
          {
            id: 'reader',
            name: 'Reader',
            reasoning: false,
            input: ['text'],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 100000,
            maxTokens: 1000,
          },
        ],
      },
    },
  });
  const abort = new AbortController();
  const invocation = {
    context: {
      ...context,
      executionId: 'edit-exec',
      invocationId: 'edit-worker',
      role: 'builder' as const,
      phaseId: 'edit-phase',
    },
    prompt: mode,
    signal: abort.signal,
    editSourceMaxBytes: 8192,
  };
  const activating = workers.activate(invocation);
  // Public Host must copy/validate before its first await; callers cannot change
  // the trusted policy while endpoint discovery and owner launch are pending.
  invocation.editSourceMaxBytes = 0;
  const worker = await activating;
  try {
    const started = await worker.started;
    const completed = await worker.completed;
    assert.equal(completed.status, mode === 'eof' ? 'failure' : 'success');
    if (completed.status === 'failure') assert.equal(completed.code, 'WORKER_EXECUTION_UNCERTAIN');
    const receipt = JSON.parse(await readFile(join(root, context.workId, 'evidence', started.receipt.id, 'output'), 'utf8')).event;
    assert.notEqual(receipt.observedProcess.pid, process.pid);
    // This activation's own worker directory (its receipt names it), not the first w-* of the boot.
    const sessions = join(receipt.profileDirectory, 'sessions');
    const file = (await readdir(sessions, { recursive: true })).find(name => name.endsWith('.jsonl'))!;
    const transcript = await readFile(join(sessions, file), 'utf8');
    assert.doesNotMatch(transcript, /synthetic-secret|synthetic-key/);
    const messages = SessionManager.open(join(sessions, file)).buildSessionContext().messages;
    if (mode === 'eof') {
      assert.doesNotMatch(transcript, /Successfully replaced|Successfully wrote/);
      return { pid: receipt.observedProcess.pid, status: completed.status };
    }
    assert.ok(messages.some(m => m.role === 'toolResult'));
    assert.match(transcript, /Successfully replaced/);
    assert.match(transcript, /diff/);
    assert.match(transcript, /█/);
    return { pid: receipt.observedProcess.pid, status: completed.status };
  } finally {
    worker.close();
  }
}

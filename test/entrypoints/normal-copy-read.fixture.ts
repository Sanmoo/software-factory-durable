import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { SessionManager } from '#factory-pi';
import { createWorkers } from '../../src/workers/index.js';

export async function normalCopyRead(root: string, context: { workId: string; environmentRef: string; bootRef: string }) {
  const workers = createWorkers({
    root,
    knownSecrets: ['synthetic-secret', 'segredo-🔒-ação'],
    profile: {
      id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3',
      systemPrompt: 'Private copy Read fixture.',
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
  const runtime = join(root, 'r', Buffer.from(context.bootRef.slice(5).replaceAll('-', ''), 'hex').toString('base64url'));
  let path = '';
  const previous = new Set<string>();
  for (const mode of ['publish', 'selected'] as const) {
    const invocation = {
      context: {
        ...context,
        executionId: 'exec',
        invocationId: mode,
        role: mode === 'publish' ? ('builder' as const) : ('spec' as const),
        phaseId: 'phase-' + mode,
      },
      prompt: `Task149 ${mode} ${path}`,
      signal: new AbortController().signal,
      ...(mode === 'publish' ? { copyOutput: true } : { selectedOutputCopies: [path] }),
    };
    const worker = await workers.activate(invocation);
    try {
      const started = await worker.started;
      const completed = await worker.completed;
      assert.equal(completed.status, 'success');
      const receipt = JSON.parse(await readFile(join(root, context.workId, 'evidence', started.receipt.id, 'output'), 'utf8')).event;
      assert.notEqual(receipt.observedProcess.pid, process.pid);
      const launch = (await readdir(runtime)).find(name => name.startsWith('w-') && !previous.has(name))!;
      previous.add(launch);
      const sessions = join(runtime, launch, 'profile', 'sessions');
      const file = (await readdir(sessions, { recursive: true })).find(name => name.endsWith('.jsonl'))!;
      const full = join(sessions, file);
      const transcript = await readFile(full, 'utf8');
      assert.doesNotMatch(transcript, /synthetic-secret|synthetic-key|segredo-🔒-ação/);
      // Reopen is evidence/context ONLY; the next Builder starts with no grants.
      const results = SessionManager.open(full)
        .buildSessionContext()
        .messages.filter(m => m.role === 'toolResult');
      const reads = results.filter(m => m.toolName === 'read');
      assert.equal(reads.length, mode === 'publish' ? 2 : 1);
      if (mode === 'publish') {
        const bash = results.find(m => m.toolName === 'bash')!;
        path = (bash.details as { fullOutputPath: string }).fullOutputPath;
        assert.match(path, /^\/artifacts\/factory-output-[0-9a-f-]{36}\.txt$/);
        assert.equal(reads[0]!.isError, false);
        assert.match(JSON.stringify(reads[0]), /head π █ █ █/);
      }
      const last = reads.at(-1)!;
      assert.equal(last.isError, false);
      assert.match(JSON.stringify(last), /tail π/);
    } finally {
      worker.close();
    }
  }
  return { path, workers: previous.size };
}

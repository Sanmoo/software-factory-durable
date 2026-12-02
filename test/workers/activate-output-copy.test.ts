import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkers } from '../../src/workers/index.js';
import { scriptedOwner } from './scripted-owner.fixture.js';

// The output copy policies of an activation, by import: the real Workers facade and Protocol against a scripted owner endpoint. What a
// policy lets the session copy or read is proven against the real owner (native-bash-copy, native-copy-read) and, once each across the
// worker process, by public-bash-copy and public-copy-read.
const boot = 'boot-66666666-2222-4333-8444-555555555556';
const environmentRef = `env-${'c'.repeat(64)}`;
const workId = 'copy-work';
const receipt = { workId, id: '99999999-2222-4333-8444-555555555556' };
const profile = {
  id: 'factory-development-pi-1.5.2-read-async-bash-lexical-v3' as const,
  systemPrompt: 'p',
  providerId: 'offline-fixture',
  modelId: 'reader',
  apiKey: 'synthetic-key',
  provider: {
    api: 'openai-completions' as const,
    baseUrl: 'https://offline.invalid',
    models: [
      {
        id: 'reader',
        name: 'Reader',
        reasoning: false,
        input: ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100000,
        maxTokens: 1000,
      },
    ],
  },
};
const context = { workId, executionId: 'exec', invocationId: 'copy', role: 'builder' as const, environmentRef, bootRef: boot, phaseId: 'phase' };
const copy = '/artifacts/factory-output-00000000-0000-4000-8000-000000000001.txt';
const launches = (received: { kind: string; payload: Record<string, unknown> }[]) => received.filter(item => item.kind === 'launch-worker');

test('a Builder output copy policy that is not a boolean is refused before any launch reaches the owner', async t => {
  const o = await scriptedOwner(t, { workId, environmentRef, bootRef: boot }, receipt, { status: 'success', receipt });
  const workers = createWorkers({ root: o.root, profile, knownSecrets: [] });
  for (const copyOutput of [1, 'true', null, {}, []])
    await assert.rejects(
      workers.activate({ context, prompt: 'copy', signal: new AbortController().signal, copyOutput } as never),
      /WORKER_LAUNCH_INVALID/,
      JSON.stringify(copyOutput),
    );
  assert.equal(launches(o.received).length, 0);
});

for (const copyOutput of [undefined, false, true])
  test(`a Builder output copy policy ${String(copyOutput)} and its edit source bound reach the owner as the caller gave them at activation, never as changed afterwards`, async t => {
    const o = await scriptedOwner(t, { workId, environmentRef, bootRef: boot }, receipt, { status: 'success', receipt });
    const invocation = {
      context,
      prompt: 'copy',
      signal: new AbortController().signal,
      editSourceMaxBytes: 8192,
      ...(copyOutput === undefined ? {} : { copyOutput }),
    };
    const activating = createWorkers({ root: o.root, profile, knownSecrets: [] }).activate(invocation);
    invocation.copyOutput = copyOutput !== true;
    invocation.editSourceMaxBytes = 0;
    const worker = await activating;
    await worker.started;
    assert.deepEqual(await worker.completed, { status: 'success', receipt });
    worker.close();
    const [launch] = launches(o.received);
    assert.equal(launch!.payload.copyOutput, copyOutput);
    assert.equal('copyOutput' in launch!.payload, copyOutput !== undefined);
    assert.equal(launch!.payload.editSourceMaxBytes, 8192);
  });

test('a reviewer output copy selection that is not canonical, and any selection for a Builder, are refused before any launch', async t => {
  const o = await scriptedOwner(t, { workId, environmentRef, bootRef: boot }, receipt, { status: 'success', receipt });
  const workers = createWorkers({ root: o.root, profile, knownSecrets: [] });
  const reviewer = { ...context, role: 'spec' as const };
  for (const selectedOutputCopies of [null, true, ['/workspace/not-a-copy'], Array(33).fill(copy)])
    await assert.rejects(
      workers.activate({ context: reviewer, prompt: 'invalid', signal: new AbortController().signal, selectedOutputCopies } as never),
      /WORKER_LAUNCH_INVALID/,
      JSON.stringify(selectedOutputCopies),
    );
  await assert.rejects(
    workers.activate({ context, prompt: 'invalid', signal: new AbortController().signal, selectedOutputCopies: [] }),
    /WORKER_LAUNCH_INVALID/,
  );
  assert.equal(launches(o.received).length, 0);
});

for (const selected of [[], [copy]])
  test(`a reviewer selection of ${selected.length} output copies reaches the owner as given at activation, whatever the caller changes afterwards`, async t => {
    const o = await scriptedOwner(t, { workId, environmentRef, bootRef: boot }, receipt, { status: 'success', receipt });
    const selectedOutputCopies = [...selected];
    const activating = createWorkers({ root: o.root, profile, knownSecrets: [] }).activate({
      context: { ...context, role: 'spec' },
      prompt: 'review',
      signal: new AbortController().signal,
      selectedOutputCopies,
    });
    if (selectedOutputCopies.length) selectedOutputCopies.length = 0;
    else selectedOutputCopies.push(copy);
    const worker = await activating;
    await worker.started;
    assert.deepEqual(await worker.completed, { status: 'success', receipt });
    worker.close();
    assert.deepEqual(launches(o.received)[0]!.payload.selectedOutputCopies, selected);
  });

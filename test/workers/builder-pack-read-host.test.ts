import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ToolContext } from '../../src/sandbox/index.js';
import { createWorkers, productionSkillPack } from '../../src/workers/index.js';
import { listen, protocolVersion, type Envelope } from '../../src/protocol/index.js';
import { workerRuntimeDirectory } from '../../src/platform/host/index.js';
import { piProfileId } from '../../src/contracts/index.js';

// The Host facade sends the verified pack file list only to a Builder with the pack of its own Execution; the Builder read path is
// exercised in builder-pack-read.test.ts.
const context: ToolContext = {
  workId: 'work-12',
  executionId: 'execution-12',
  invocationId: 'builder-12',
  role: 'builder',
  environmentRef: 'environment-12',
  bootRef: 'boot-12',
  phaseId: 'builder-initial',
};
const production = productionSkillPack();
const own = `${production.guestDirectory}/skills/implement/SKILL.md`;

test('the Host facade sends the verified pack file list only for a Builder with that pack', async t => {
  const root = await mkdtemp('/tmp/bpack-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const boot = 'boot-77777777-2222-4333-8444-555555555555',
    environmentRef = `env-${'b'.repeat(64)}`;
  const environment = join(root, 'environments', environmentRef);
  await mkdir(environment, { recursive: true, mode: 0o700 });
  await writeFile(join(environment, 'owner.json'), JSON.stringify({ workId: 'work-12', environment: environmentRef }), { mode: 0o600 });
  await writeFile(join(environment, 'current.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const runtime = workerRuntimeDirectory(root, boot);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  await writeFile(join(runtime, 'owner.json'), JSON.stringify({ environment: environmentRef, boot }), { mode: 0o600 });
  const received: Envelope[] = [];
  const server = await listen(
    join(runtime, 'owner'),
    {
      async message(request, channel) {
        received.push(request);
        await channel.send({
          protocol_version: protocolVersion,
          controller_run_id: null,
          message_id: request.message_id,
          reply_to: request.message_id,
          kind: 'worker-launch-result',
          payload: { status: 'failure', code: 'WORKER_LAUNCH_INVALID' },
        });
      },
    },
    { kind: 'host-boot', binding: { workId: 'work-12', environmentRef, bootRef: boot } },
  );
  t.after(() => server.close());
  const oauth = {
    id: piProfileId,
    systemPrompt: 'b',
    auth: 'factory-oauth' as const,
    providerId: 'openai' as const,
    modelId: 'gpt-6-luna' as const,
    api: 'openai-responses' as const,
  };
  await assert.rejects(
    createWorkers({ root, profile: oauth, knownSecrets: [] }).activate({
      context: { ...context, environmentRef, bootRef: boot },
      prompt: 'x',
      signal: new AbortController().signal,
      skillPack: production.id,
    }),
    /WORKER_LAUNCH_INVALID/,
  );
  const files = received[0]!.payload.skillPackFiles as string[];
  assert.ok(files.includes(own) && files.includes(`${production.guestDirectory}/manifest.json`));
  assert.ok(files.every(path => path.startsWith(`${production.guestDirectory}/`)));
});

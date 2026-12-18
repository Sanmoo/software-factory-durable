import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { piProfileId } from '../../src/contracts/index.js';
import { recordWorkerLaunch, workerRuntimeDirectory } from '../../src/platform/host/index.js';
import { createWorkers, productionSkillPack } from '../../src/workers/index.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

// The session a Builder left in its boot when an administrative stop ended it before its completion, found by its launch record and
// described with the profile this facade launches Builders with: the same `observe` then judges it compatible for the next activation.
test('the left session of a stopped Builder is found by its launch record, with a profile `observe` accepts; never a guess', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'factory-left-session-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  const boot = 'boot-11111111-2222-4333-8444-555555555555';
  const worker = join(workerRuntimeDirectory(root, boot), 'w-builder');
  await mkdir(join(worker, 'profile', 'sessions'), { recursive: true, mode: 0o700 });
  const invocation = { workId: 'work-1', executionId: 'e-1', invocationId: 'builder-e-1' };
  await recordWorkerLaunch(worker, { ...invocation, role: 'builder' });
  const header = `${JSON.stringify({ type: 'session', version: 3, id: 's-1', cwd: '/workspace' })}\n`;
  const launch = { skillPack: productionPack, handoff: false };
  const workers = createWorkers({
    root,
    knownSecrets: [],
    profile: { id: piProfileId, systemPrompt: 's', providerId: 'offline-fixture', modelId: 'reader' } as never,
  });
  const left = (input: Partial<typeof invocation> & { boot?: string } = {}) => workers.observeLeftSession({ ...invocation, boot, launch, ...input });

  assert.equal(await left(), null, 'a launch record with no session file names nothing');
  await writeFile(join(worker, 'profile', 'sessions', 'one.jsonl'), header, { mode: 0o600 });
  const session = await left();
  assert.deepEqual([session?.sessionId, session?.bytes, session?.format], ['s-1', header.length, 'pi-session-jsonl-v3']);
  const observed = await workers.observe({ ...invocation, session: session!, next: launch });
  assert.equal(observed.session.state, 'compatible');
  assert.equal(await left({ invocationId: 'builder-other' }), null, 'another invocation');
  assert.equal(await left({ boot: 'boot-99999999-2222-4333-8444-555555555555' }), null, 'another boot');
  await writeFile(join(worker, 'profile', 'sessions', 'two.jsonl'), header, { mode: 0o600 });
  assert.equal(await left(), null, 'two session files name nothing');
});

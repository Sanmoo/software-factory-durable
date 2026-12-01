import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '#factory-pi';
import { sessionModel } from '../../src/workers/worker-session.js';
import type { ReviewerProfile } from '../../src/workers/worker-start.js';

test('an OAuth session gets the provider input maximum as its context window; a key session keeps the catalog window', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oauth-window-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(directory, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const profile = { providerId: 'openai', modelId: 'gpt-6-luna' } as ReviewerProfile;
  const catalog = runtime.getModel('openai', 'gpt-6-luna');
  assert.ok(catalog);
  assert.notEqual(catalog.contextWindow, 922_000, 'the catalog value is not the source of the window');
  const model = sessionModel(runtime, profile, true);
  assert.equal(model.contextWindow, 922_000);
  assert.deepEqual({ ...model, contextWindow: catalog.contextWindow }, catalog, 'only the window changes');
  assert.equal(sessionModel(runtime, profile, false), catalog);
});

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

test('#687: a model outside the catalog is not found; a catalog model whose API OAuth does not speak is refused only for an OAuth profile', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oauth-window-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(directory, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const missing = { providerId: 'openai', modelId: 'no-such-model' } as ReviewerProfile;
  for (const oauth of [true, false]) assert.throws(() => sessionModel(runtime, missing, oauth), { message: 'WORKER_MODEL_NOT_FOUND' });
  const other = runtime.getModels().find(model => model.api !== 'openai-responses');
  assert.ok(other, 'the catalog has a model OAuth does not speak');
  const profile = { providerId: other.provider, modelId: other.id } as ReviewerProfile;
  assert.throws(() => sessionModel(runtime, profile, true), { message: 'WORKER_MODEL_OAUTH_UNSUPPORTED' });
  assert.equal(sessionModel(runtime, profile, false), runtime.getModel(other.provider, other.id));
});

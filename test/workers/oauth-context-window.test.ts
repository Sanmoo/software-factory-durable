import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime } from '#factory-pi';
import { oauthSessionModel } from '../../src/workers/oauth-qualification.js';

test('the OAuth session model compacts against the provider input maximum, not the catalog window', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'oauth-window-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const runtime = await ModelRuntime.create({
    authPath: join(directory, 'auth.json'),
    modelsPath: null,
    modelsStorePath: join(directory, 'models-store.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  const catalog = runtime.getModel('openai', 'gpt-6-luna');
  assert.ok(catalog);
  assert.equal(catalog.api, 'openai-responses');
  const model = oauthSessionModel(catalog);
  assert.equal(model.contextWindow, 922_000);
  assert.deepEqual({ ...model, contextWindow: catalog.contextWindow }, catalog, 'only the window changes');
  assert.notEqual(catalog.contextWindow, 922_000, 'the catalog value is not the source of the window');
});

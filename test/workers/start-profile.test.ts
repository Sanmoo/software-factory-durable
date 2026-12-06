import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startProfileOf } from '../../src/workers/index.js';
import { piProfileId } from '../../src/contracts/index.js';

// What `show` says of the profile each Execution ran, as the host knows it when the worker starts: runtime, model and kind of credential.
test('the profile of a launch: the Claude Code binary with the kind of credential its file holds, or the Pi with its own', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'start-profile-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const credentialFile = join(directory, 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ type: 'api-key', value: `sk-ant-api03-${'a'.repeat(40)}`, createdAt: new Date().toISOString() }));
  await chmod(credentialFile, 0o600);
  const claudeCode = { harness: 'claude-code' as const, systemPrompt: 's', providerId: 'anthropic' as const, modelId: 'claude-any-id', credentialFile };
  assert.deepEqual(await startProfileOf(claudeCode), { runtime: 'claude-code-2.1.335', model: 'claude-any-id', credential: 'api-key' });
  assert.deepEqual(await startProfileOf({ ...claudeCode, credentialFile: join(directory, 'absent.json') }), {
    runtime: 'claude-code-2.1.335',
    model: 'claude-any-id',
    credential: null,
  });
  const pi = {
    id: piProfileId,
    systemPrompt: 's',
    auth: 'factory-oauth' as const,
    providerId: 'openai' as const,
    modelId: 'gpt-6-luna' as const,
    api: 'openai-responses' as const,
  };
  assert.deepEqual(await startProfileOf(pi), { runtime: piProfileId, model: 'gpt-6-luna', credential: 'factory-oauth' });
});

test('the runtime of a Pi session is the version of the installed Pi package, as the Claude Code one is its binary version', async () => {
  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.resolve('#factory-pi')), 'utf8')) as { version: string };
  assert.equal(piProfileId, `pi-${manifest.version}`);
});

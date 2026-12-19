import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { piProfileId } from '../../src/contracts/index.js';
import { run } from '../../src/workers/worker-process.js';
import { workerBootstrapSchema } from '../../src/platform/host/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';

// The worker's bootstrap admission, run by import: the fixed entrypoint only forwards the refusal code (worker-process.test.ts).
const baseContext: ToolContext = {
  workId: 'work-05',
  executionId: 'execution-05',
  invocationId: 'standards-05',
  role: 'standards',
  environmentRef: 'environment-05',
  bootRef: 'boot-05',
  phaseId: 'review-1',
};

// The process's own environment, taken before any case swaps it: a case that builds several worlds restores this one, not a projection.
const inherited = process.env;

async function world(t: TestContext, role: ToolContext['role'] = 'standards') {
  const context = { ...baseContext, role };
  let guestCalls = 0;
  const f = await nativeOwner(context, {
    exec() {
      guestCalls++;
      assert.fail('a refused bootstrap reached the guest');
    },
  });
  t.after(() => f.close());
  const directory = join(f.root, 'profile');
  const recordsRoot = join(f.root, 'worker-records');
  for (const path of [directory, join(directory, 'sessions'), recordsRoot, join(f.root, 't'), join(f.root, 'c')]) await mkdir(path, { mode: 0o700 });
  // An earlier session the refusal must leave byte for byte.
  await writeFile(join(directory, 'sessions', 'earlier.jsonl'), '{"type":"session"}\n', { mode: 0o600 });
  let providerRequests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    providerRequests++;
    throw new Error('a refused bootstrap reached the provider');
  });
  // The worker accepts only the Host's minimal environment projection; the refusals below come after that check.
  process.env = { PATH: '', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1', TMPDIR: join(f.root, 't'), XDG_CACHE_HOME: join(f.root, 'c') };
  t.after(() => {
    process.env = inherited;
  });
  const bootstrap = {
    version: 1,
    context,
    endpoint: f.owner.endpoint,
    recordsRoot,
    knownSecrets: ['synthetic-secret', 'synthetic-key'],
    prompt: 'Read source.txt at offset 5001, limit 2.',
    profile: {
      id: piProfileId,
      directory,
      systemPrompt: 'Private read-only fixture. No personal resources.',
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
  };
  const persisted = async () => {
    const sessions = await readdir(join(directory, 'sessions'));
    return {
      sessions: await Promise.all(sessions.map(async name => [name, await readFile(join(directory, 'sessions', name), 'utf8')])),
      records: await readdir(recordsRoot, { recursive: true }),
    };
  };
  return { bootstrap, persisted, effects: () => ({ guestCalls, providerRequests }) };
}

test('an invalid bootstrap is refused before any start, provider request or guest call', async t => {
  const { bootstrap, persisted, effects } = await world(t);
  const before = await persisted();
  for (const invalid of [
    { ...bootstrap, unexpected: 'not allowed' },
    { ...bootstrap, version: 2 },
    { ...bootstrap, prompt: 'x'.repeat(65537) },
    { ...bootstrap, context: { ...baseContext, role: 'administrator' as const } },
    { ...bootstrap, profile: { ...bootstrap.profile, systemPrompt: 'Never persist synthetic-key' } },
  ])
    await assert.rejects(run(invalid, new AbortController().signal), { message: 'WORKER_BOOTSTRAP_INVALID' });
  assert.deepEqual(effects(), { guestCalls: 0, providerRequests: 0 });
  assert.deepEqual(await persisted(), before);
});

test('a prompt of any length within the bootstrap file bound is accepted; a bootstrap over 65536 bytes is still refused', async t => {
  const { bootstrap, effects } = await world(t);
  assert.equal(workerBootstrapSchema.safeParse({ ...bootstrap, prompt: 'x'.repeat(16385) }).success, true);
  assert.equal(workerBootstrapSchema.safeParse({ ...bootstrap, prompt: 'x'.repeat(65537) }).success, true, 'only the file bound refuses it');
  await assert.rejects(run({ ...bootstrap, prompt: 'x'.repeat(65537) }, new AbortController().signal), { message: 'WORKER_BOOTSTRAP_INVALID' });
  assert.deepEqual(effects(), { guestCalls: 0, providerRequests: 0 });
});

for (const [escape, secret] of [
  ['newline', 'line\nsecret'],
  ['quote', 'quoted"secret'],
  ['backslash', 'back\\secret'],
] as const)
  test(`a ${escape} secret in the original public prompt, system prompt or model name refuses the bootstrap before any effect`, async t => {
    const { bootstrap, persisted, effects } = await world(t);
    const before = await persisted();
    for (const source of ['knownSecrets', 'apiKey'])
      for (const field of ['prompt', 'systemPrompt', 'modelName']) {
        const input = structuredClone(bootstrap);
        if (source === 'knownSecrets') input.knownSecrets.push(secret);
        else input.profile.apiKey = secret; // Not duplicated in knownSecrets.
        const publicText = `Public prefix ${secret} suffix`;
        if (field === 'prompt') input.prompt = publicText;
        else if (field === 'systemPrompt') input.profile.systemPrompt = publicText;
        else input.profile.provider.models[0]!.name = publicText;
        await assert.rejects(run(input, new AbortController().signal), { message: 'WORKER_BOOTSTRAP_INVALID' }, `${source} in ${field}`);
      }
    assert.deepEqual(effects(), { guestCalls: 0, providerRequests: 0 });
    assert.deepEqual(await persisted(), before, 'no start publication or session append');
  });

test('a base outside the branch-name rule, or given to a Reviewer, is refused at the worker bootstrap before any start or effect', async t => {
  for (const [role, factoryBase] of [
    ['builder', 'bad name'],
    ['builder', '../x'],
    ['standards', 'factory/3-abcdef12'],
  ] as const) {
    const { bootstrap, persisted, effects } = await world(t, role);
    const before = await persisted();
    await assert.rejects(run({ ...bootstrap, factoryBase }, new AbortController().signal), { message: 'WORKER_BOOTSTRAP_INVALID' });
    assert.deepEqual(effects(), { guestCalls: 0, providerRequests: 0 });
    assert.deepEqual(await persisted(), before);
  }
});

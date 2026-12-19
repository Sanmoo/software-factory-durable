import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workerBootstrapSchema, workerLaunchSchema } from '../../../src/platform/host/worker-bootstrap.js';

const context = {
  workId: 'work',
  executionId: 'execution',
  invocationId: 'invocation',
  role: 'standards',
  environmentRef: 'env',
  bootRef: 'boot',
  phaseId: 'review',
};
const oauth = {
  id: 'pi-1.8.0',
  systemPrompt: 'Read only the synthetic source.',
  auth: 'factory-oauth',
  providerId: 'openai',
  modelId: 'gpt-6-luna',
  api: 'openai-responses',
};
const legacy = {
  id: 'pi-1.8.0',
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
};
const claudeCode = {
  harness: 'claude-code',
  systemPrompt: 'Build.',
  providerId: 'anthropic',
  modelId: 'claude-any-id',
  credentialFile: '/installation/credentials/claude-code.json',
};
const launch = (profile: object, extra: object = {}) => workerLaunchSchema.safeParse({ context, knownSecrets: [], prompt: 'Read.', profile, ...extra }).success;

test('an OAuth launch takes the fixed provider, model and API, and no credential, endpoint, environment or fallback of its own', () => {
  assert.equal(launch(oauth), true);
  for (const override of [
    { modelId: 'other' },
    { providerId: 'other' },
    { api: 'openai-completions' },
    { apiKey: 'forbidden' },
    { provider: {} },
    { baseUrl: 'https://invalid.example' },
    { authFile: '/forbidden' },
    { env: {} },
    { fallback: true },
  ])
    assert.equal(launch({ ...oauth, ...override }), false, JSON.stringify(override));
});

test('the edit source bound is a whole number of bytes from 0 to 8192, or absent', () => {
  const builder = { context: { ...context, role: 'builder' } };
  for (const value of [0, 1, 8192]) assert.equal(launch(legacy, { ...builder, editSourceMaxBytes: value }), true, String(value));
  assert.equal(launch(legacy, builder), true);
  assert.equal(launch(legacy, { editSourceMaxBytes: 8192 }), true, 'a reviewer launch may carry a bound; its session is not offered Edit');
  for (const value of [-1, 8193, 0.5, NaN, Infinity, '8192', null])
    assert.equal(launch(legacy, { ...builder, editSourceMaxBytes: value }), false, String(value));
});

test('a push policy names the Work branch of a GitHub issue or of a Jira Card, and nothing else', () => {
  const builder = { context: { ...context, role: 'builder' } };
  const push = (branch: string) =>
    launch(legacy, { ...builder, pushPolicy: { branch, expected: null, head: 'd'.repeat(40), remote: 'https://github.com/acme/project.git' } });
  for (const branch of ['factory/3-0b9c6a52', 'factory/jira-81042-0b9c6a52']) assert.equal(push(branch), true, branch);
  for (const branch of [
    'main',
    'factory/jira-PAG-42-0b9c6a52',
    'factory/jira-0-0b9c6a52',
    'factory/jira-1234567890123456789-0b9c6a52',
    'factory/3-0b9c6a5',
    'factory/3-0B9C6A52',
    'factory/x3-0b9c6a52',
  ])
    assert.equal(push(branch), false, branch);
});

test('a push policy names the Work whose Visual evidence ref the publication may write by its id, never with a work-in-progress push', () => {
  const builder = { context: { ...context, role: 'builder' } };
  const policy = { branch: 'factory/3-0b9c6a52', expected: null, head: 'd'.repeat(40), remote: 'https://github.com/acme/project.git' };
  const work = '0b0f6c0e-5d0e-4c53-9d53-0a4f6f1f3c11';
  assert.equal(launch(legacy, { ...builder, pushPolicy: { ...policy, visualEvidenceWork: work } }), true);
  for (const evidence of ['refs/heads/main', '0B0F6C0E-5D0E-4C53-9D53-0A4F6F1F3C11', '', 'x'])
    assert.equal(launch(legacy, { ...builder, pushPolicy: { ...policy, visualEvidenceWork: evidence } }), false, evidence);
  assert.equal(launch(legacy, { ...builder, pushPolicy: { ...policy, wip: true, visualEvidenceWork: work } }), false, 'work in progress');
});

test('a launch takes a Claude Code profile for the Builder and the Reviewers, with an absolute credential file and no credential value', () => {
  const builder = { context: { ...context, role: 'builder', phaseId: 'implementation' } };
  assert.equal(launch(claudeCode, builder), true);
  assert.equal(launch(claudeCode), true, 'a Reviewer runs on it too');
  for (const override of [{ credentialFile: 'credentials/claude-code.json' }, { providerId: 'openai' }, { apiKey: 'forbidden' }])
    assert.equal(launch({ ...claudeCode, ...override }, builder), false, JSON.stringify(override));
});

const opencodeGo = {
  id: 'pi-1.8.0',
  systemPrompt: 'Review.',
  auth: 'api-key',
  providerId: 'opencode-go',
  modelId: 'deepseek-v4.1-flash',
  api: 'openai-completions',
  thinkingLevel: 'high',
  credentialFile: '/installation/credentials/opencode-go.json',
};
const roles = ['builder', 'standards', 'spec'] as const;
/** The worker's bootstrap of a launch of `profile` by `role`, in its worker's profile directory. */
const bootstrapped = (profile: object, role: string, extra: object = {}) =>
  workerBootstrapSchema.safeParse({
    version: 1,
    context: { ...context, role },
    endpoint: '/runtime/owner',
    recordsRoot: '/installation',
    knownSecrets: [],
    prompt: 'Read.',
    profile: { ...profile, directory: '/runtime/w-aaaaaa/profile' },
    ...extra,
  }).success;

test('every profile a launch request accepts is accepted by the bootstrap of its worker, for the Builder and both Reviewers', () => {
  const profiles = { legacy, oauth, opencodeGo, claudeCode };
  // Each kind of profile the launch request knows, found by the example it accepts: a new kind without an example fails here.
  for (const [index, variant] of workerLaunchSchema.shape.profile.options.entries()) {
    const accepted = Object.entries(profiles).filter(([, profile]) => variant.safeParse(profile).success);
    assert.equal(accepted.length, 1, `launch profile variant ${index} has one example`);
    const [name, profile] = accepted[0]!;
    for (const role of roles) {
      assert.equal(launch(profile, { context: { ...context, role } }), true, `${name} launch by ${role}`);
      assert.equal(bootstrapped(profile, role), true, `${name} bootstrap of ${role}`);
    }
  }
});

test('an opencode-go profile with another model, API, provider or a relative credential file is refused by the launch and by the bootstrap', () => {
  for (const override of [
    { modelId: 'deepseek-v4-pro' },
    { api: 'openai-responses' },
    { providerId: 'opencode' },
    { credentialFile: 'credentials/opencode-go.json' },
    { auth: 'factory-oauth' },
    { apiKey: 'oc_sk_inline' },
  ]) {
    const profile = { ...opencodeGo, ...override };
    assert.equal(launch(profile), false, `launch ${JSON.stringify(override)}`);
    for (const role of roles) assert.equal(bootstrapped(profile, role), false, `bootstrap of ${role} ${JSON.stringify(override)}`);
  }
  const { credentialFile: _credentialFile, ...withoutCredential } = opencodeGo;
  assert.equal(launch(withoutCredential), false);
  assert.equal(bootstrapped(withoutCredential, 'builder'), false);
  const withoutDirectory = { version: 1, context, endpoint: '/o', recordsRoot: '/r', knownSecrets: [], prompt: 'Read.', profile: opencodeGo };
  assert.equal(workerBootstrapSchema.safeParse(withoutDirectory).success, false, 'the bootstrap names the worker profile directory');
});

test('the Execution base a Builder launch and bootstrap deliver is a branch name, builder-only', () => {
  const builder = { context: { ...context, role: 'builder' } };
  for (const factoryBase of ['factory/3-abcdef12', 'main', 'factory/jira-81042-0b9c6a52'])
    assert.equal(launch(legacy, { ...builder, factoryBase }), true, factoryBase);
  for (const factoryBase of ['', '-main', 'a..b', 'a//b', 'a@{b', 'x/', 'x.', 'bad name', 'a'.repeat(201)])
    assert.equal(launch(legacy, { ...builder, factoryBase }), false, JSON.stringify(factoryBase));
  for (const role of ['standards', 'spec'])
    assert.equal(launch(oauth, { context: { ...context, role }, factoryBase: 'factory/3-abcdef12' }), false, `reviewer ${role} launch`);
  assert.equal(bootstrapped(legacy, 'builder', { factoryBase: 'factory/3-abcdef12' }), true);
  for (const factoryBase of ['', '-main', 'a..b', 'a//b', 'a@{b', 'x/', 'x.', 'bad name', 'a'.repeat(201)])
    assert.equal(bootstrapped(legacy, 'builder', { factoryBase }), false, JSON.stringify(factoryBase));
  for (const role of ['standards', 'spec'])
    assert.equal(bootstrapped(legacy, role, { factoryBase: 'factory/3-abcdef12' }), false, `reviewer ${role} bootstrap`);
});

test('a profile of any kind may carry the name of the Model profile it was configured from, and only a name', () => {
  const profiles = { legacy, oauth, opencodeGo, claudeCode };
  for (const [name, profile] of Object.entries(profiles)) {
    assert.equal(launch({ ...profile, modelProfile: 'shared' }), true, `${name} launch with a name`);
    for (const role of roles) assert.equal(bootstrapped({ ...profile, modelProfile: 'shared' }, role), true, `${name} bootstrap of ${role}`);
    for (const invalid of ['', 'has space', 'ghp_' + 'SYNTHETIC0123456789', 7, { name: 'x' }])
      assert.equal(launch({ ...profile, modelProfile: invalid }), false, `${name}: ${JSON.stringify(invalid)}`);
  }
});

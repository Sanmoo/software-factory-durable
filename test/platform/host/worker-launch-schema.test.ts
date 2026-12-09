import assert from 'node:assert/strict';
import { test } from 'node:test';
import { workerLaunchSchema } from '../../../src/platform/host/worker-bootstrap.js';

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
  const claudeCode = {
    harness: 'claude-code',
    systemPrompt: 'Build.',
    providerId: 'anthropic',
    modelId: 'claude-any-id',
    credentialFile: '/installation/credentials/claude-code.json',
  };
  const builder = { context: { ...context, role: 'builder', phaseId: 'implementation' } };
  assert.equal(launch(claudeCode, builder), true);
  assert.equal(launch(claudeCode), true, 'a Reviewer runs on it too');
  for (const override of [{ credentialFile: 'credentials/claude-code.json' }, { providerId: 'openai' }, { apiKey: 'forbidden' }])
    assert.equal(launch({ ...claudeCode, ...override }, builder), false, JSON.stringify(override));
});

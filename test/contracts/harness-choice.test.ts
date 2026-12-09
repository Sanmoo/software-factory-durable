import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chooseHarness, harnessConfigurationRefusal } from '../../src/contracts/index.js';

// The rule a role's models entry goes through: the Harness, provider and model it may run on, with the Pi's values pinned by the release.
const pi = {
  sdkProfileId: 'pi-under-test',
  model: { auth: 'oauth-under-test', providerId: 'openai', modelId: 'pinned-model', api: 'responses-under-test', thinkingLevel: { default: 'max' as const } },
};
const claudeCode = { provider: 'anthropic', model: 'claude-any-id', harness: 'claude-code' as const, credentialFile: 'credentials/claude-code.json' };

test('a role on the Pi with the pinned provider and model runs the Pi profile the release pins, at its configured reasoning level or the default', () => {
  const piProfile = {
    harness: 'pi',
    id: 'pi-under-test',
    auth: 'oauth-under-test',
    providerId: 'openai',
    modelId: 'pinned-model',
    api: 'responses-under-test',
  };
  assert.deepEqual(chooseHarness({ provider: 'openai', model: 'pinned-model' }, pi), { status: 'chosen', profile: { ...piProfile, thinkingLevel: 'max' } });
  assert.deepEqual(chooseHarness({ provider: 'openai', model: 'pinned-model', harness: 'pi', thinkingLevel: 'low' }, pi), {
    status: 'chosen',
    profile: { ...piProfile, thinkingLevel: 'low' },
  });
});

test('a role on the Pi with any other provider or model is refused, never put on another Harness', () => {
  for (const configured of [
    { provider: 'openai', model: 'other-model' },
    { provider: 'example', model: 'pinned-model' },
  ])
    assert.deepEqual(chooseHarness(configured, pi), { status: 'refused', code: 'WORKER_PROFILE_UNSUPPORTED', field: 'model' }, JSON.stringify(configured));
});

test('a role on Claude Code runs its configured Anthropic model with its credential file, at its reasoning level or the default', () => {
  assert.deepEqual(chooseHarness(claudeCode, pi), {
    status: 'chosen',
    profile: {
      harness: 'claude-code',
      providerId: 'anthropic',
      modelId: 'claude-any-id',
      thinkingLevel: 'max',
      credentialFile: 'credentials/claude-code.json',
    },
  });
  const chosen = chooseHarness({ ...claudeCode, thinkingLevel: 'high' }, pi);
  assert.equal(chosen.status === 'chosen' && chosen.profile.thinkingLevel, 'high');
});

test('the provider anthropic goes with Claude Code and only with it', () => {
  const mismatch = { status: 'refused', code: 'HARNESS_PROVIDER_MISMATCH', field: 'provider' };
  assert.deepEqual(chooseHarness({ provider: 'anthropic', model: 'claude-any-id' }, pi), mismatch);
  assert.deepEqual(chooseHarness({ provider: 'anthropic', model: 'claude-any-id', harness: 'pi' }, pi), mismatch);
  assert.deepEqual(chooseHarness({ ...claudeCode, provider: 'openai' }, pi), mismatch);
});

test('a Claude Code model id is letters, digits, dots, underscores and dashes', () => {
  for (const model of ['claude/../x', '-claude', 'claude model', 'c'.repeat(129)])
    assert.deepEqual(chooseHarness({ ...claudeCode, model }, pi), { status: 'refused', code: 'CONFIGURATION_INVALID', field: 'model' }, model);
  assert.equal(chooseHarness({ ...claudeCode, model: 'claude-sonnet-4.5_x' }, pi).status, 'chosen');
});

test('a role on Claude Code without the credential file factory login writes is refused, never put back on the Pi', () => {
  for (const credentialFile of [undefined, 'credentials/other.json'])
    assert.deepEqual(
      chooseHarness({ ...claudeCode, credentialFile }, pi),
      { status: 'refused', code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' },
      String(credentialFile),
    );
});

test('the configuration refuses what does not depend on the release: an unsupported Pi model is left to the composition', () => {
  assert.equal(harnessConfigurationRefusal({ provider: 'openai', model: 'other-model' }), null);
  assert.equal(harnessConfigurationRefusal(claudeCode), null);
  assert.deepEqual(harnessConfigurationRefusal({ provider: 'anthropic', model: 'claude-any-id' }), { code: 'HARNESS_PROVIDER_MISMATCH', field: 'provider' });
  assert.deepEqual(harnessConfigurationRefusal({ ...claudeCode, credentialFile: undefined }), { code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' });
});

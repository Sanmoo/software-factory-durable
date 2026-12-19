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
  // Every role, the Retrospector included, runs on Claude Code under the same rules.
  for (const role of ['builder', 'standards', 'spec', 'triager', 'retro'] as const) assert.equal(chooseHarness(claudeCode, pi, role).status, 'chosen', role);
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

const opencodeGo = {
  provider: 'opencode-go',
  model: 'deepseek-v4.1-flash',
  harness: 'pi' as const,
  credentialFile: 'credentials/opencode-go.json',
};

test('a Builder or Reviewer on the Pi with opencode-go runs deepseek-v4.1-flash with the API key of its credential file, at max by default', () => {
  const profile = {
    harness: 'pi',
    id: 'pi-under-test',
    auth: 'api-key',
    providerId: 'opencode-go',
    modelId: 'deepseek-v4.1-flash',
    api: 'openai-completions',
    credentialFile: 'credentials/opencode-go.json',
  };
  for (const role of ['builder', 'standards', 'spec'] as const)
    assert.deepEqual(chooseHarness(opencodeGo, pi, role), { status: 'chosen', profile: { ...profile, thinkingLevel: 'max' } }, role);
  const { harness: _harness, ...absent } = opencodeGo;
  assert.deepEqual(chooseHarness({ ...absent, thinkingLevel: 'low' }, pi, 'builder'), { status: 'chosen', profile: { ...profile, thinkingLevel: 'low' } });
  // The pinned model with OAuth keeps its profile beside it.
  assert.equal(chooseHarness({ provider: 'openai', model: 'pinned-model' }, pi, 'spec').status, 'chosen');
});

test('opencode-go runs only deepseek-v4.1-flash, at low, high or max, from credentials/opencode-go.json, never for the Triager or the Retrospector', () => {
  assert.deepEqual(harnessConfigurationRefusal({ ...opencodeGo, model: 'other-model' }, 'builder'), { code: 'HARNESS_MODEL_UNSUPPORTED', field: 'model' });
  assert.deepEqual(harnessConfigurationRefusal(opencodeGo, 'triager'), { code: 'HARNESS_MODEL_UNSUPPORTED', field: 'model' });
  assert.deepEqual(harnessConfigurationRefusal(opencodeGo, 'retro'), { code: 'HARNESS_MODEL_UNSUPPORTED', field: 'model' });
  for (const thinkingLevel of ['medium', 'xhigh'] as const)
    assert.deepEqual(
      harnessConfigurationRefusal({ ...opencodeGo, thinkingLevel }, 'spec'),
      { code: 'HARNESS_THINKING_LEVEL_UNSUPPORTED', field: 'thinkingLevel' },
      thinkingLevel,
    );
  for (const thinkingLevel of ['low', 'high', 'max'] as const) assert.equal(harnessConfigurationRefusal({ ...opencodeGo, thinkingLevel }, 'spec'), null);
  for (const credentialFile of [undefined, 'credentials/other.json', 'credentials/claude-code.json'])
    assert.deepEqual(
      harnessConfigurationRefusal({ ...opencodeGo, credentialFile }, 'builder'),
      { code: 'HARNESS_CREDENTIAL_FILE', field: 'credentialFile' },
      String(credentialFile),
    );
  assert.deepEqual(chooseHarness({ ...opencodeGo, thinkingLevel: 'medium' }, pi, 'builder'), {
    status: 'refused',
    code: 'HARNESS_THINKING_LEVEL_UNSUPPORTED',
    field: 'thinkingLevel',
  });
  assert.deepEqual(chooseHarness({ ...opencodeGo, harness: 'claude-code' }, pi, 'builder'), {
    status: 'refused',
    code: 'HARNESS_PROVIDER_MISMATCH',
    field: 'provider',
  });
});

test('the Model profile a role was configured from is carried to the profile it launches with, on every Harness; absent, nothing is invented', () => {
  const named = (configured: Parameters<typeof chooseHarness>[0]) => {
    const chosen = chooseHarness({ ...configured, modelProfile: 'shared' }, pi);
    assert.equal(chosen.status, 'chosen');
    return chosen.status === 'chosen' ? chosen.profile : undefined;
  };
  assert.equal(named({ provider: 'openai', model: 'pinned-model' })?.modelProfile, 'shared');
  assert.equal(named(claudeCode)?.modelProfile, 'shared');
  const goProfile = { provider: 'opencode-go', model: 'deepseek-v4.1-flash', credentialFile: 'credentials/opencode-go.json' };
  assert.equal(named(goProfile)?.modelProfile, 'shared');
  for (const configured of [{ provider: 'openai', model: 'pinned-model' }, claudeCode, goProfile]) {
    const chosen = chooseHarness(configured, pi);
    assert.equal(chosen.status === 'chosen' && 'modelProfile' in chosen.profile, false, 'a role configured without a name launches without one');
  }
});

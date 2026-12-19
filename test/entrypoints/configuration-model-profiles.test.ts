import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurationDocument, parseFactoryDefinition } from '../../src/entrypoints/configuration-schema.js';

// The Model profiles of the Factory definition (schemaVersion 2), decided on the text alone: `modelProfiles` declares each combination
// once, and `models` names the one each role runs. The refusals carry the role and the path, never what was written.
const repositories = `repositories:
  - {repository: owner/project, base: main, installationId: 456, workflows: false}
ticketSources: []
`;
const profiles = `modelProfiles:
  gpt: {provider: openai, model: gpt-6-luna, thinkingLevel: high}
  sonnet: {provider: anthropic, model: claude-sonnet-5-5, harness: claude-code, credentialFile: credentials/claude-code.json}
  deepseek: {provider: opencode-go, model: deepseek-v4.1-flash, thinkingLevel: max, credentialFile: credentials/opencode-go.json}
`;
const models = (roles: Record<string, string> = {}) => {
  const all: Record<string, string> = { builder: 'gpt', standards: 'gpt', spec: 'gpt', triager: 'gpt', ...roles };
  return `models:\n${Object.entries(all)
    .map(([role, value]) => `  ${role}: ${value}\n`)
    .join('')}`;
};
const definition = (blocks: { profiles?: string; models?: string; rest?: string } = {}) =>
  `schemaVersion: 2\n${blocks.profiles ?? profiles}${blocks.models ?? models()}${repositories}${blocks.rest ?? ''}`;
const parse = (yaml: string) => parseFactoryDefinition(configurationDocument(yaml));
function effectiveOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) throw new Error('unreachable');
  return result.effective;
}
function errorsOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, false);
  if (result.valid) throw new Error('unreachable');
  return result.errors;
}
const codesAndPaths = (yaml: string) => errorsOf(yaml).map(({ code, path }) => ({ code, path }));

test('a Profile shared by several roles is each role’s own model, with the name it came from', () => {
  const { models: effective } = effectiveOf(definition());
  for (const role of ['builder', 'standards', 'spec', 'triager'] as const)
    assert.deepEqual(effective[role], { provider: 'openai', model: 'gpt-6-luna', thinkingLevel: 'high', modelProfile: 'gpt' }, role);
  assert.equal('retro' in effective, false, 'the Retro is configured only when the installation turns it on');
});

test('a list of one name behaves as the name alone', () => {
  const named = effectiveOf(definition()).models;
  const listed = effectiveOf(definition({ models: models({ builder: '[gpt]', standards: '[gpt]', spec: '[gpt]', triager: '[gpt]' }) })).models;
  assert.deepEqual(listed, named);
});

test('the reasoning default of each role stays: the Triager and the Retrospector run at max, the other roles at the release default', () => {
  const plain = 'modelProfiles:\n  plain: {provider: openai, model: gpt-6-luna}\n';
  const every = models({ builder: 'plain', standards: 'plain', spec: 'plain', triager: 'plain', retro: 'plain' });
  const { models: effective } = effectiveOf(definition({ profiles: plain, models: every, rest: 'retro: {}\n' }));
  assert.equal('thinkingLevel' in effective.builder, false, 'absent: the release default applies');
  assert.equal('thinkingLevel' in effective.spec, false);
  assert.equal(effective.triager.thinkingLevel, 'max');
  assert.equal(effective.retro?.thinkingLevel, 'max');
});

test('each role carries the fields of its own Profile, Harness and credential included', () => {
  const { models: effective } = effectiveOf(definition({ models: models({ standards: 'sonnet', spec: 'sonnet', builder: 'deepseek' }) }));
  assert.deepEqual(effective.standards, {
    provider: 'anthropic',
    model: 'claude-sonnet-5-5',
    harness: 'claude-code',
    credentialFile: 'credentials/claude-code.json',
    modelProfile: 'sonnet',
  });
  assert.deepEqual(effective.builder, {
    provider: 'opencode-go',
    model: 'deepseek-v4.1-flash',
    thinkingLevel: 'max',
    credentialFile: 'credentials/opencode-go.json',
    modelProfile: 'deepseek',
  });
});

test('version 2 requires the modelProfiles map, and a role cites a Profile it declares', () => {
  assert.deepEqual(codesAndPaths(definition({ profiles: '' })), [{ code: 'CONFIGURATION_INVALID', path: 'modelProfiles' }]);
  assert.deepEqual(codesAndPaths(definition({ models: models({ spec: 'missing' }) })), [{ code: 'MODEL_PROFILE_UNKNOWN', path: 'models.spec' }]);
  assert.deepEqual(codesAndPaths(definition({ models: models({ spec: '[gpt, missing]' }) })), [{ code: 'MODEL_PROFILE_UNKNOWN', path: 'models.spec.1' }]);
});

test('the Profile names are unique whatever the case, and a name is letters, digits, underscores and dashes', () => {
  const twice = 'modelProfiles:\n  gpt: {provider: openai, model: gpt-6-luna}\n  GPT: {provider: openai, model: gpt-6-luna}\n';
  assert.deepEqual(codesAndPaths(definition({ profiles: twice })), [{ code: 'MODEL_PROFILE_DUPLICATE', path: 'modelProfiles' }]);
  const spaced = 'modelProfiles:\n  "with space": {provider: openai, model: gpt-6-luna}\n';
  assert.deepEqual(codesAndPaths(definition({ profiles: spaced })), [{ code: 'MODEL_PROFILE_NAME_INVALID', path: 'modelProfiles' }]);
});

test('a role refuses what is not the name of a Profile: a direct model, an override, an empty list, a number or alternatives not yet supported', () => {
  const refused = (value: string) => codesAndPaths(definition({ models: models({ builder: value }) }));
  assert.deepEqual(refused('{provider: openai, model: gpt-6-luna}'), [{ code: 'MODEL_REFERENCE_INVALID', path: 'models.builder' }]);
  assert.deepEqual(refused('{profile: gpt, thinkingLevel: low}'), [{ code: 'MODEL_REFERENCE_INVALID', path: 'models.builder' }]);
  assert.deepEqual(refused('[]'), [{ code: 'MODEL_QUEUE_EMPTY', path: 'models.builder' }]);
  assert.deepEqual(refused('7'), [{ code: 'MODEL_REFERENCE_INVALID', path: 'models.builder' }]);
  assert.deepEqual(refused('[7]'), [{ code: 'MODEL_REFERENCE_INVALID', path: 'models.builder.0' }]);
  assert.deepEqual(refused('[gpt, sonnet]'), [{ code: 'MODEL_QUEUE_UNSUPPORTED', path: 'models.builder' }]);
  assert.deepEqual(refused('[gpt, gpt]'), [{ code: 'MODEL_QUEUE_DUPLICATE', path: 'models.builder' }]);
  const [alternatives] = errorsOf(definition({ models: models({ builder: '[gpt, sonnet]' }) }));
  assert.match(alternatives?.message ?? '', /models\.builder.*alternatives are not supported yet/);
});

test('a role of models is required, and models.retro with the retro block', () => {
  const without = definition({ models: 'models:\n  builder: gpt\n  standards: gpt\n  spec: gpt\n' });
  assert.deepEqual(codesAndPaths(without), [{ code: 'CONFIGURATION_INVALID', path: 'models.triager' }]);
  assert.deepEqual(codesAndPaths(definition({ rest: 'retro: {}\n' })), [{ code: 'CONFIGURATION_INVALID', path: 'models.retro' }]);
  assert.equal(effectiveOf(definition({ models: models({ retro: 'gpt' }), rest: 'retro: {}\n' })).models.retro?.modelProfile, 'gpt');
});

test('an unknown role and an unknown field of a Profile are refused', () => {
  assert.deepEqual(codesAndPaths(definition({ models: models({ reviewer: 'gpt' }) })), [{ code: 'CONFIGURATION_INVALID', path: 'models' }]);
  const field = 'modelProfiles:\n  gpt: {provider: openai, model: gpt-6-luna, temperature: 0}\n';
  assert.deepEqual(codesAndPaths(definition({ profiles: field })), [{ code: 'CONFIGURATION_INVALID', path: 'modelProfiles.gpt' }]);
});

test('the Harness rules of each role apply to the Profile it names: a Profile valid on the Builder is not valid on the Triager', () => {
  const reviewers = effectiveOf(definition({ models: models({ builder: 'deepseek', standards: 'deepseek', spec: 'deepseek' }) }));
  assert.equal(reviewers.models.builder.modelProfile, 'deepseek');
  const triager = errorsOf(definition({ models: models({ triager: 'deepseek' }) }));
  assert.deepEqual(
    triager.map(({ code, path }) => ({ code, path })),
    [{ code: 'HARNESS_MODEL_UNSUPPORTED', path: 'models.triager' }],
  );
  assert.match(triager[0]?.message ?? '', /models\.triager, the Profile deepseek, field model: .*for builder, standards, spec/);
  assert.deepEqual(codesAndPaths(definition({ models: models({ triager: '[deepseek]' }) })), [{ code: 'HARNESS_MODEL_UNSUPPORTED', path: 'models.triager' }]);
});

test('a Profile no role names is still refused by the rules that do not depend on a role, at its own field', () => {
  const idle = `${profiles}  broken: {provider: anthropic, model: claude-sonnet-5-5}\n`;
  assert.deepEqual(codesAndPaths(definition({ profiles: idle })), [{ code: 'HARNESS_PROVIDER_MISMATCH', path: 'modelProfiles.broken.provider' }]);
});

test('no refusal echoes what was written, whatever the secret is written in', () => {
  const secret = 'ghp_' + 'SYNTHETIC0123456789';
  const documents = [
    definition({ models: models({ builder: secret }) }),
    definition({ models: models({ builder: `[${secret}]` }) }),
    definition({ models: models({ builder: `{provider: ${secret}, model: x}` }) }),
    definition({ profiles: `modelProfiles:\n  ${secret}: {provider: openai, model: gpt-6-luna}\n` }),
    definition({ profiles: `modelProfiles:\n  gpt: {provider: openai, model: ${secret}}\n` }),
    definition({ profiles: `modelProfiles:\n  gpt: {provider: openai, model: gpt-6-luna, credentialFile: ${secret}}\n` }),
  ];
  for (const yaml of documents) {
    const errors = errorsOf(yaml);
    assert.ok(errors.length > 0);
    assert.doesNotMatch(JSON.stringify(errors), /SYNTHETIC/, yaml);
  }
});

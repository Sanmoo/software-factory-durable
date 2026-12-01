import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurationDocument, parseConfiguration } from '../../src/entrypoints/configuration-schema.js';

// The config.yaml schema decided on the text alone: reading the file, the Sandbox block and the exit code are in configuration.test.ts.
const configuration = `schemaVersion: 3
operators: [operator-one]
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandbox: {schemaVersion: 1, profile: gondolin-qemu-alpine-dev-v1}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;

const parse = (yaml: string) => parseConfiguration(configurationDocument(yaml));
function effectiveOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) throw new Error('unreachable');
  return result.effective;
}
function errorsOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, false);
  assert.equal('effective' in result, false, 'no partial effective settings');
  if (result.valid) throw new Error('unreachable');
  return result.errors;
}

test('a complete document takes only the approved defaults and the explicit role models', () => {
  const effective = effectiveOf(configuration);
  assert.equal(effective.concurrency, 1);
  assert.equal(effective.pollingSeconds, 60);
  assert.equal(effective.retentionDays, 30);
  assert.deepEqual(effective.models, {
    builder: { provider: 'example', model: 'builder-model' },
    standards: { provider: 'example', model: 'standards-model' },
    spec: { provider: 'example', model: 'spec-model' },
    triager: { provider: 'example', model: 'triager-model', thinkingLevel: 'max' },
  });
  assert.deepEqual(effective.repositories, [
    { repository: 'owner/project', base: 'main', installationId: 456, workflows: false, label: 'ready-for-agent', correctionLimit: 3, recoveryLimit: 3 },
  ]);
  assert.deepEqual(effective.sandbox, { schemaVersion: 1, profile: 'gondolin-qemu-alpine-dev-v1' }, 'the Sandbox block is left to the Sandbox');
  assert.deepEqual(effective.dependencyRepositories, [], 'none by default: no repository is discovered or inherited');
});

test('an invalid document is refused as a whole, with no secret in what is reported', () => {
  const invalid = [
    ['operator omitted', configuration.replace('operators: [operator-one]\n', '')],
    ['model omitted', configuration.replace('  spec: {provider: example, model: spec-model}\n', '')],
    ['workflow choice omitted', configuration.replace('    workflows: false\n', '')],
    ['base omitted', configuration.replace('    base: main\n', '')],
    ['invalid ref', configuration.replace('base: main', 'base: topic/.hidden')],
    ['installation omitted', configuration.replace('    installationId: 456\n', '')],
    ['implicit model fallback', configuration.replace('provider: example', 'provider: null')],
    ['unknown overrides', configuration + 'overrides: {work: arbitrary}\n'],
    ['secret key value', configuration.replace('privateKeyFile: credentials/app.pem', 'privateKeyFile: ghp_SYNTHETIC_SECRET')],
    ['inline secret', configuration + 'token: ghp_SYNTHETIC_SECRET\n'],
    ['string instead of integer', configuration + 'concurrency: "2"\n'],
    ['duplicate repository', configuration + '  - {repository: OWNER/PROJECT, base: main, installationId: 456, workflows: true}\n'],
    // One adapter for the whole installation, chosen statically.
    ['sandbox chosen per repository', configuration.replace('    workflows: false\n', '    workflows: false\n    sandbox: {adapter: gondolin}\n')],
  ];
  for (const [name, yaml] of invalid) {
    const result = parse(yaml!);
    assert.equal(result.valid, false, name);
    assert.equal('effective' in result, false, name);
    assert.ok(!result.valid && result.errors.length > 0, name);
    assert.ok(!result.valid && result.errors.every(error => error.code === 'CONFIGURATION_INVALID'), name);
    assert.doesNotMatch(JSON.stringify(result), /ghp_SYNTHETIC_SECRET/, name);
  }
});

test('any schema version but 3 is refused as such, in place of the other issues', () => {
  assert.deepEqual(errorsOf(configuration.replace('schemaVersion: 3', 'schemaVersion: 4') + 'concurrency: 0\n'), [
    { code: 'CONFIGURATION_SCHEMA_VERSION_NOT_3', path: 'schemaVersion' },
  ]);
});

test('a document that is not plain YAML is unreadable, and the refusal never carries the offending text', () => {
  for (const [name, yaml] of [
    ['invalid YAML containing secret', configuration + 'bad: [ghp_SYNTHETIC_SECRET\n'],
    ['duplicate YAML key', configuration + 'operators: [other]\n'],
    ['alias', configuration + 'anchor: &a [ghp_SYNTHETIC_SECRET]\nalias: *a\n'],
  ]) {
    assert.throws(
      () => configurationDocument(yaml!),
      (error: Error) => !/ghp_SYNTHETIC_SECRET/.test(String(error.message)),
      name,
    );
  }
});

test('explicit overrides include the Workflows permission, the limits and the timeout', () => {
  const effective = effectiveOf(
    configuration.replace(
      'workflows: false',
      `workflows: true
    label: implement-approved
    correctionLimit: 0
    recoveryLimit: 4
    timeoutSeconds: 300`,
    ) + 'concurrency: 3\npollingSeconds: 90\nretentionDays: 10\n',
  );
  assert.equal(effective.concurrency, 3);
  assert.equal(effective.pollingSeconds, 90);
  assert.equal(effective.retentionDays, 10);
  assert.deepEqual(effective.repositories[0], {
    repository: 'owner/project',
    base: 'main',
    installationId: 456,
    workflows: true,
    label: 'implement-approved',
    correctionLimit: 0,
    recoveryLimit: 4,
    timeoutSeconds: 300,
  });
});

test('model credentials are installation file references, never inline values or personal paths', () => {
  const referenced = configuration.replace(
    'provider: example, model: builder-model',
    'provider: example, model: builder-model, credentialFile: credentials/model.json',
  );
  assert.equal(effectiveOf(referenced).models.builder.credentialFile, 'credentials/model.json');
  for (const path of ['/home/operator/.pi/auth.json', '../personal.json', 'ghp_SYNTHETIC_SECRET']) {
    const errors = errorsOf(referenced.replace('credentials/model.json', path));
    assert.deepEqual(new Set(errors.map(error => `${error.code}:${error.path}`)), new Set(['CONFIGURATION_INVALID:models.builder.credentialFile']), path);
  }
});

test('explicitly empty operators authorizes no remote operator rather than inheriting an identity', () => {
  assert.deepEqual(effectiveOf(configuration.replace('operators: [operator-one]', 'operators: []')).operators, []);
});

test('dependency-only repositories are explicit, read-only and distinct from executable repositories', () => {
  const withDependencies =
    configuration +
    'dependencyRepositories:\n  - {repository: owner/library, installationId: 456}\n  - {repository: other-owner/shared, installationId: 789}\n';
  assert.deepEqual(effectiveOf(withDependencies).dependencyRepositories, [
    { repository: 'owner/library', installationId: 456 },
    { repository: 'other-owner/shared', installationId: 789 },
  ]);
  for (const [name, yaml] of [
    ['executable repository repeated as dependency-only', configuration + 'dependencyRepositories: [{repository: Owner/Project, installationId: 456}]\n'],
    [
      'duplicate dependency-only repository',
      configuration + 'dependencyRepositories: [{repository: a/b, installationId: 1}, {repository: A/B, installationId: 1}]\n',
    ],
    ['executable fields on a dependency-only repository', configuration + 'dependencyRepositories: [{repository: a/b, installationId: 1, base: main}]\n'],
    ['installation omitted', configuration + 'dependencyRepositories: [{repository: a/b}]\n'],
  ])
    assert.equal(parse(yaml!).valid, false, name);
});

test('an operator can be pinned by immutable GitHub user id next to the login; duplicate ids/logins and invalid ids are refused', () => {
  assert.deepEqual(effectiveOf(configuration.replace('operators: [operator-one]', 'operators: [operator-one, {login: Sanmoo, id: 4242}]')).operators, [
    'operator-one',
    { login: 'Sanmoo', id: 4242 },
  ]);
  for (const bad of [
    'operators: [{login: Sanmoo, id: 0}]',
    'operators: [{login: Sanmoo, id: 1}, {login: other, id: 1}]',
    'operators: [sanmoo, {login: Sanmoo, id: 3}]',
    'operators: [{login: Sanmoo, id: 3, extra: 1}]',
  ])
    assert.equal(parse(configuration.replace('operators: [operator-one]', bad)).valid, false, bad);
});

test('a repository adjusts the Builder budget up to 2x of 150 requests / 300 tool calls / 60 minutes; above it the configuration is refused', () => {
  const adjusted = configuration.replace(
    'workflows: false',
    'workflows: false\n    builderBudget: {requests: 300, toolCalls: 450, requestTimeoutMinutes: 120}',
  );
  assert.deepEqual(effectiveOf(adjusted).repositories[0]!.builderBudget, { requests: 300, toolCalls: 450, requestTimeoutMinutes: 120 });
  assert.deepEqual(
    effectiveOf(configuration.replace('workflows: false', 'workflows: false\n    builderBudget: {requests: 200}')).repositories[0]!.builderBudget,
    { requests: 200 },
    'absent values keep the release values',
  );
  for (const [field, value] of [
    ['requests', 301],
    ['toolCalls', 601],
    ['requestTimeoutMinutes', 121],
  ] as const) {
    assert.deepEqual(
      errorsOf(configuration.replace('workflows: false', `workflows: false\n    builderBudget: {${field}: ${value}}`)),
      [{ code: 'BUILDER_BUDGET_ABOVE_MAXIMUM', path: `repositories.0.builderBudget.${field}` }],
      'no silent fallback to the release value',
    );
  }
  for (const yaml of ['builderBudget: {requests: 0}', 'builderBudget: {requests: 1.5}', 'builderBudget: {deadlineMs: 1000}']) {
    assert.equal(errorsOf(configuration.replace('workflows: false', `workflows: false\n    ${yaml}`))[0]!.code, 'CONFIGURATION_INVALID', yaml);
  }
});

test('a role may configure its reasoning level; absent keeps the release default, and off or an unknown level is refused', () => {
  const effective = effectiveOf(configuration.replace('model: standards-model}', 'model: standards-model, thinkingLevel: high}'));
  assert.equal(effective.models.standards.thinkingLevel, 'high');
  assert.equal('thinkingLevel' in effective.models.builder, false, 'absent: the release default applies');
  for (const level of ['off', 'minimal', 'extreme'])
    errorsOf(configuration.replace('model: standards-model}', `model: standards-model, thinkingLevel: ${level}}`));
});

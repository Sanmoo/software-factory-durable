import { test } from 'node:test';
import assert from 'node:assert/strict';
import { configurationDocument, parseFactoryDefinition, parseInstallationConfiguration } from '../../src/entrypoints/configuration-schema.js';
import { migrated } from './configuration-migration.fixture.js';

// The config.yaml and factory.yaml schemas decided on the text alone: reading the files, the Sandbox block, the cited credential files and
// the exit code are in configuration.test.ts. The cases are written as one schema 4 document, migrated into the two files.
const configuration = `schemaVersion: 4
models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - repository: owner/project
    base: main
    installationId: 456
    workflows: false
`;

function parse(yaml: string) {
  const { installation, definition } = migrated(yaml);
  const files = [parseInstallationConfiguration(configurationDocument(installation)), parseFactoryDefinition(configurationDocument(definition))] as const;
  if (files[0].valid && files[1].valid) return { valid: true as const, effective: { ...files[0].effective, ...files[1].effective } };
  return { valid: false as const, errors: files.flatMap(file => (file.valid ? [] : file.errors)) };
}
function effectiveOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) throw new Error('unreachable');
  return result.effective;
}
function refusal(result: ReturnType<typeof parseInstallationConfiguration> | ReturnType<typeof parseFactoryDefinition>) {
  assert.equal(result.valid, false);
  if (result.valid) throw new Error('unreachable');
  return result.errors;
}
const errorsOfInstallation = (yaml: string) => refusal(parseInstallationConfiguration(configurationDocument(yaml)));
const errorsOfDefinition = (yaml: string) => refusal(parseFactoryDefinition(configurationDocument(yaml)));
function errorsOf(yaml: string) {
  const result = parse(yaml);
  assert.equal(result.valid, false);
  assert.equal('effective' in result, false, 'no partial effective settings');
  if (result.valid) throw new Error('unreachable');
  return result.errors;
}

test('a complete document takes only the approved defaults and the explicit role models', () => {
  const effective = effectiveOf(configuration);
  assert.equal(effective.pollingSeconds, 60);
  assert.equal(effective.retentionDays, 30);
  assert.deepEqual(effective.models, {
    builder: { provider: 'example', model: 'builder-model', modelProfile: 'builder' },
    standards: { provider: 'example', model: 'standards-model', modelProfile: 'standards' },
    spec: { provider: 'example', model: 'spec-model', modelProfile: 'spec' },
    triager: { provider: 'example', model: 'triager-model', thinkingLevel: 'max', modelProfile: 'triager' },
  });
  assert.deepEqual(effective.repositories, [
    {
      repository: 'owner/project',
      base: 'main',
      installationId: 456,
      workflows: false,
      label: 'ready-for-agent',
      correctionLimit: 3,
      recoveryLimit: 3,
      costLimitUsd: 10,
      timeoutSeconds: 14400,
      mcpProfiles: [],
      stackedPullRequests: false,
      repairUpdate: 'rebase',
      requireBaseProtection: true,
      visualEvidence: true,
    },
  ]);
  assert.deepEqual(
    effective.sandboxes,
    [{ adapter: 'lambda', concurrency: 1, schemaVersion: 1, awsProfile: 'factory-test-no-such-profile', installation: 'acme' }],
    'the Sandbox list is left to the Sandbox',
  );
  assert.deepEqual(effective.dependencyRepositories, [], 'none by default: no repository is discovered or inherited');
});

test('a repository that declares no timeoutSeconds gets the Execution timeout of 4 h, and a declared one still wins', () => {
  assert.equal(effectiveOf(configuration).repositories[0]?.timeoutSeconds, 14400);
  const declared = configuration.replace('    workflows: false\n', '    workflows: false\n    timeoutSeconds: 300\n');
  assert.equal(effectiveOf(declared).repositories[0]?.timeoutSeconds, 300);
});

test('an invalid document is refused as a whole, with no secret in what is reported', () => {
  const invalid = [
    ['model omitted', configuration.replace('  spec: {provider: example, model: spec-model}\n', '')],
    ['workflow choice omitted', configuration.replace('    workflows: false\n', '')],
    ['base omitted', configuration.replace('    base: main\n', '')],
    ['invalid ref', configuration.replace('base: main', 'base: topic/.hidden')],
    ['installation omitted', configuration.replace('    installationId: 456\n', '')],
    ['implicit model fallback', configuration.replace('provider: example', 'provider: null')],
    ['unknown overrides', configuration + 'overrides: {work: arbitrary}\n'],
    ['secret key value', configuration.replace('privateKeyFile: credentials/app.pem', 'privateKeyFile: ghp_SYNTHETIC_SECRET')],
    ['inline secret', configuration + 'token: ghp_SYNTHETIC_SECRET\n'],
    ['string instead of integer', configuration + 'pollingSeconds: "2"\n'],
    ['duplicate repository', configuration + '  - {repository: OWNER/PROJECT, base: main, installationId: 456, workflows: true}\n'],
    // One adapter for the whole installation, chosen statically.
    ['sandbox chosen per repository', configuration.replace('    workflows: false\n', '    workflows: false\n    sandbox: {adapter: lambda}\n')],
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

test('any config.yaml schema version but 5 is refused as such, in place of the other issues', () => {
  for (const version of [5.5, '"5"', 6])
    assert.deepEqual(errorsOfInstallation(`schemaVersion: ${version}\npollingSeconds: 0\n`), [
      { code: 'CONFIGURATION_SCHEMA_VERSION_NOT_5', path: 'schemaVersion' },
    ]);
  assert.deepEqual(errorsOfInstallation('pollingSeconds: 0\n'), [{ code: 'CONFIGURATION_SCHEMA_VERSION_NOT_5', path: 'schemaVersion' }]);
});

test('a version 3 config.yaml is refused with the instruction to remove operators, move the Factory definition blocks and declare version 5', () => {
  assert.deepEqual(errorsOfInstallation(configuration.replace('schemaVersion: 4', 'schemaVersion: 3\noperators: [operator-one]')), [
    {
      code: 'CONFIGURATION_SCHEMA_VERSION_NOT_5',
      path: 'schemaVersion',
      message:
        "Remove operators. Move models, repositories, dependencyRepositories, ticketSources, mcpServers, mcpProfiles, triager and retro to factory.yaml, with schemaVersion: 2, declare each role's model as a Profile of modelProfiles that models names (see the installation guide), and declare schemaVersion: 5 in config.yaml. On GitHub, developers are recognized by their association with the repository (OWNER, MEMBER or COLLABORATOR).",
    },
  ]);
  assert.deepEqual(errorsOf(configuration + 'operators: [operator-one]\n'), [{ code: 'CONFIGURATION_INVALID', path: '' }]);
});

test('any factory.yaml schema version but 2 is refused as such, in place of the other issues', () => {
  for (const yaml of ['schemaVersion: 3\nmodels: {}\n', 'schemaVersion: 0\nmodels: {}\n', 'models: {}\n', 'schemaVersion: 5\ntriager: {capacity: 0}\n'])
    assert.deepEqual(errorsOfDefinition(yaml), [{ code: 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2', path: 'schemaVersion' }], yaml);
});

test('a version 1 factory.yaml is refused with the migration to Model profiles, in place of the other issues', () => {
  const errors = errorsOfDefinition('schemaVersion: 1\nmodels:\n  builder: {provider: example, model: builder-model}\n');
  assert.deepEqual(
    errors.map(({ code, path }) => ({ code, path })),
    [{ code: 'FACTORY_DEFINITION_SCHEMA_VERSION_NOT_2', path: 'schemaVersion' }],
  );
  assert.match(errors[0]?.message ?? '', /declare each combination once in modelProfiles.*every role of models name one of them.*schemaVersion: 2/i);
  assert.doesNotMatch(JSON.stringify(errors), /builder-model/);
});

test('a document that is not plain YAML is unreadable, and the refusal never carries the offending text', () => {
  for (const [name, yaml] of [
    ['invalid YAML containing secret', configuration + 'bad: [ghp_SYNTHETIC_SECRET\n'],
    ['duplicate YAML key', configuration + 'githubApp: {appId: 1, privateKeyFile: credentials/other.pem}\n'],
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
    costLimitUsd: 25
    timeoutSeconds: 300`,
    ) + 'pollingSeconds: 90\nretentionDays: 10\n',
  );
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
    costLimitUsd: 25,
    timeoutSeconds: 300,
    mcpProfiles: [],
    stackedPullRequests: false,
    repairUpdate: 'rebase',
    requireBaseProtection: true,
    visualEvidence: true,
  });
});

test('a repository turns stackedPullRequests on with a boolean; absent is false and any other value is refused', () => {
  assert.equal(
    effectiveOf(configuration.replace('workflows: false', 'workflows: false\n    stackedPullRequests: true')).repositories[0]?.stackedPullRequests,
    true,
  );
  for (const value of ['"true"', '1', 'yes-please', '{}'])
    assert.ok(
      errorsOf(configuration.replace('workflows: false', `workflows: false\n    stackedPullRequests: ${value}`)).some(error =>
        JSON.stringify(error).includes('stackedPullRequests'),
      ),
      value,
    );
});

test('a repository requires base protection unless it sets requireBaseProtection to false; any other value is refused', () => {
  const set = (value: string) => configuration.replace('workflows: false', `workflows: false\n    requireBaseProtection: ${value}`);
  assert.equal(effectiveOf(configuration).repositories[0]?.requireBaseProtection, true);
  assert.equal(effectiveOf(set('true')).repositories[0]?.requireBaseProtection, true);
  assert.equal(effectiveOf(set('false')).repositories[0]?.requireBaseProtection, false);
  for (const value of ['"false"', '0', 'no-thanks', '{}', 'null'])
    assert.ok(
      errorsOf(set(value)).some(error => JSON.stringify(error).includes('requireBaseProtection')),
      value,
    );
});

test('Visual evidence is on unless a repository sets visualEvidence to false; any other value is refused', () => {
  const set = (value: string) => configuration.replace('workflows: false', `workflows: false\n    visualEvidence: ${value}`);
  assert.equal(effectiveOf(configuration).repositories[0]?.visualEvidence, true);
  assert.equal(effectiveOf(set('false')).repositories[0]?.visualEvidence, false);
  for (const value of ['"false"', '0', 'null'])
    assert.ok(
      errorsOf(set(value)).some(error => JSON.stringify(error).includes('visualEvidence')),
      value,
    );
});

test('a repository chooses how a repair updates its branch: rebase when absent, merge when set, any other value refused', () => {
  assert.equal(effectiveOf(configuration).repositories[0]?.repairUpdate, 'rebase');
  const set = (value: string) => configuration.replace('workflows: false', `workflows: false\n    repairUpdate: ${value}`);
  assert.equal(effectiveOf(set('merge')).repositories[0]?.repairUpdate, 'merge');
  assert.equal(effectiveOf(set('rebase')).repositories[0]?.repairUpdate, 'rebase');
  for (const value of ['squash', 'Rebase', '""', 'true'])
    assert.ok(
      errorsOf(set(value)).some(error => JSON.stringify(error).includes('repairUpdate')),
      value,
    );
});

test('model credentials are installation file references, never inline values or personal paths', () => {
  const referenced = configuration.replace(
    'provider: example, model: builder-model',
    'provider: example, model: builder-model, credentialFile: credentials/model.json',
  );
  assert.equal(effectiveOf(referenced).models.builder.credentialFile, 'credentials/model.json');
  for (const path of ['/home/operator/.pi/auth.json', '../personal.json', 'ghp_SYNTHETIC_SECRET']) {
    const errors = errorsOf(referenced.replace('credentials/model.json', path));
    assert.deepEqual(
      new Set(errors.map(error => `${error.code}:${error.path}`)),
      new Set(['CONFIGURATION_INVALID:modelProfiles.builder.credentialFile']),
      path,
    );
  }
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

test('a repository adjusts the Builder budget up to 8x of 150 requests / 300 tool calls / 60 minutes; above it the configuration is refused', () => {
  const adjusted = configuration.replace(
    'workflows: false',
    'workflows: false\n    builderBudget: {requests: 1200, toolCalls: 2400, requestTimeoutMinutes: 480}',
  );
  assert.deepEqual(effectiveOf(adjusted).repositories[0]!.builderBudget, { requests: 1200, toolCalls: 2400, requestTimeoutMinutes: 480 });
  assert.deepEqual(
    effectiveOf(configuration.replace('workflows: false', 'workflows: false\n    builderBudget: {requests: 200}')).repositories[0]!.builderBudget,
    { requests: 200 },
    'absent values keep the release values',
  );
  for (const [field, value] of [
    ['requests', 1201],
    ['toolCalls', 2401],
    ['requestTimeoutMinutes', 481],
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

test('a repository adjusts the Reviewers budget up to 8x of 48 requests / 160 tool calls / 30 minutes; above it the configuration is refused', () => {
  const adjusted = configuration.replace(
    'workflows: false',
    'workflows: false\n    reviewerBudget: {requests: 384, toolCalls: 1280, requestTimeoutMinutes: 240}',
  );
  assert.deepEqual(effectiveOf(adjusted).repositories[0]!.reviewerBudget, { requests: 384, toolCalls: 1280, requestTimeoutMinutes: 240 });
  assert.equal(effectiveOf(configuration).repositories[0]!.reviewerBudget, undefined, 'absent: the release budget');
  for (const [field, value] of [
    ['requests', 385],
    ['toolCalls', 1281],
    ['requestTimeoutMinutes', 241],
  ] as const) {
    assert.deepEqual(errorsOf(configuration.replace('workflows: false', `workflows: false\n    reviewerBudget: {${field}: ${value}}`)), [
      { code: 'REVIEWER_BUDGET_ABOVE_MAXIMUM', path: `repositories.0.reviewerBudget.${field}` },
    ]);
  }
  for (const yaml of ['reviewerBudget: {requests: 0}', 'reviewerBudget: {toolCalls: 1.5}', 'reviewerBudget: {deadlineMs: 1000}']) {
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

// The Triage configuration: Ticket sources with their triage labels, the installation `triager` block, `models.triager` and MCP.
const triageBase = `githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}
  - {repository: equipe/payments-api, base: main, installationId: 456, workflows: false, label: implement-me}
`;
const roles = `  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
`;
const jiraSource = (extra = '') => `  - tracker: jira
    discover: true
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10021', repository: equipe/checkout-web}
${extra}`;
/** A schema 4 document: `triager` is the `models.triager` line, `sources` the `ticketSources` items, `rest` further top-level blocks. */
const v4 = ({
  triager = '  triager: {provider: example, model: triager-model}\n',
  sources = '  - {tracker: github, repository: equipe/payments-api, discover: true}\n',
  rest = '',
} = {}) => `schemaVersion: 4\n${triageBase}models:\n${roles}${triager}ticketSources:\n${sources}${rest}`;
const refusedPaths = (yaml: string) => errorsOf(yaml).map(error => `${error.code}:${error.path}`);
const mcp = `mcpServers:
  - {id: observabilidade, url: https://mcp.example.org/observabilidade, tokenFile: credentials/observabilidade-token}
  - {id: interno, url: http://mcp.internal:8080/mcp}
mcpProfiles:
  - {id: investigar-erros, server: observabilidade, tools: [buscar_erros, consultar_trace]}
  - {id: tudo, server: interno, tools: all}
`;

test('`triage: {}` on a source takes the four default label names, and a source without it carries no triage block', () => {
  const effective = effectiveOf(
    v4({
      sources: `  - {tracker: github, repository: equipe/payments-api, discover: true, triage: {}}
${jiraSource().replace("projectId: '10010'", "projectId: '10011'")}${jiraSource('    triage: {needsTriage: triar, wontfix: recusado}\n')}`,
    }),
  );
  assert.deepEqual(
    effective.ticketSources.map(source => source.triage ?? null),
    [
      { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix' },
      null,
      { needsTriage: 'triar', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'recusado' },
    ],
  );
  assert.deepEqual(effectiveOf(v4()).ticketSources, [{ tracker: 'github', repository: 'equipe/payments-api', discover: true }]);
});

test('a repository takes Tickets from one tracker: a GitHub source that is also a Jira route destination is refused at both sources', () => {
  const github = (discover: boolean, repository = 'equipe/checkout-web') => `  - {tracker: github, repository: ${repository}, discover: ${discover}}\n`;
  const both = ['CONFIGURATION_INVALID:ticketSources.0.repository', 'CONFIGURATION_INVALID:ticketSources.1.routes.0.repository'];
  assert.deepEqual(refusedPaths(v4({ sources: github(true) + jiraSource() })), both);
  assert.deepEqual(refusedPaths(v4({ sources: github(false) + jiraSource() })), both);
  assert.deepEqual(refusedPaths(v4({ sources: github(true) + jiraSource().replace('discover: true', 'discover: false') })), both);
  assert.deepEqual(refusedPaths(v4({ sources: jiraSource() + github(true, 'Equipe/Checkout-Web') })), [
    'CONFIGURATION_INVALID:ticketSources.1.repository',
    'CONFIGURATION_INVALID:ticketSources.0.routes.0.repository',
  ]);
});

test('GitHub and Jira share an installation on different repositories, and Jira projects share and split destinations freely', () => {
  const several = jiraSource("      - {componentId: '10022', repository: equipe/payments-api}\n");
  const another = jiraSource().replace("projectId: '10010'", "projectId: '10011'");
  assert.equal(effectiveOf(v4({ sources: several + another })).ticketSources.length, 2);
  assert.equal(effectiveOf(v4({ sources: `  - {tracker: github, repository: equipe/payments-api, discover: true}\n${jiraSource()}` })).ticketSources.length, 2);
});

test('the ready-for-agent role is never configured apart and no triage label repeats another role of the source', () => {
  const source = (triage: string) => v4({ sources: `  - {tracker: github, repository: equipe/payments-api, discover: true, triage: ${triage}}\n` });
  assert.deepEqual(refusedPaths(source('{readyForAgent: ready-for-agent}')), ['CONFIGURATION_INVALID:ticketSources.0.triage']);
  assert.deepEqual(refusedPaths(source('{needsInfo: Needs-Triage}')), ['CONFIGURATION_INVALID:ticketSources.0.triage']);
  // The admission label of the destination (`repositories[].label`, here `implement-me`) is the ready-for-agent role of this source.
  assert.deepEqual(refusedPaths(source('{wontfix: implement-me}')), ['CONFIGURATION_INVALID:ticketSources.0.triage']);
  assert.deepEqual(refusedPaths(v4({ sources: jiraSource('    triage: {readyForHuman: factory-ready}\n') })), ['CONFIGURATION_INVALID:ticketSources.0.triage']);
  assert.deepEqual(refusedPaths(v4({ sources: jiraSource('    triage: {needsInfo: "two words"}\n') })), [
    'CONFIGURATION_INVALID:ticketSources.0.triage.needsInfo',
  ]);
});

test('the installation `triager` block has the spec defaults and accepts each limit', () => {
  assert.deepEqual(effectiveOf(v4()).triager, {
    capacity: 1,
    investigationMinutes: 15,
    attempts: 2,
    environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
    mcpProfiles: [],
  });
  assert.deepEqual(
    effectiveOf(v4({ rest: 'triager: {capacity: 3, investigationMinutes: 20, attempts: 1, environment: {memoryGiB: 4, commandSeconds: 60}}\n' })).triager,
    { capacity: 3, investigationMinutes: 20, attempts: 1, environment: { memoryGiB: 4, processes: 512, commandSeconds: 60 }, mcpProfiles: [] },
  );
  for (const block of ['{capacity: 0}', '{attempts: 0}', '{investigationMinutes: 1.5}', '{environment: {processes: 0}}', '{slots: 2}'])
    assert.equal(parse(v4({ rest: `triager: ${block}\n` })).valid, false, block);
});

test('models.triager defaults thinkingLevel to max; `off` and an absent models.triager are refused', () => {
  assert.deepEqual(effectiveOf(v4()).models.triager, { provider: 'example', model: 'triager-model', thinkingLevel: 'max', modelProfile: 'triager' });
  assert.equal(
    effectiveOf(v4({ triager: '  triager: {provider: example, model: triager-model, thinkingLevel: high}\n' })).models.triager?.thinkingLevel,
    'high',
  );
  assert.deepEqual(refusedPaths(v4({ triager: '  triager: {provider: example, model: triager-model, thinkingLevel: off}\n' })), [
    'CONFIGURATION_INVALID:modelProfiles.triager.thinkingLevel',
  ]);
  assert.deepEqual(refusedPaths(v4({ triager: '' })), ['CONFIGURATION_INVALID:models.triager']);
});

test('MCP servers and MCP Profiles are registered by id; only the profiles `triager.mcpProfiles` names are active', () => {
  const registered = effectiveOf(v4({ rest: mcp }));
  assert.deepEqual(registered.mcpServers, [
    { id: 'observabilidade', url: 'https://mcp.example.org/observabilidade', tokenFile: 'credentials/observabilidade-token' },
    { id: 'interno', url: 'http://mcp.internal:8080/mcp' },
  ]);
  assert.deepEqual(registered.mcpProfiles, [
    { id: 'investigar-erros', server: 'observabilidade', tools: ['buscar_erros', 'consultar_trace'] },
    { id: 'tudo', server: 'interno', tools: 'all' },
  ]);
  assert.deepEqual(registered.triager.mcpProfiles, [], 'registering activates nothing');
  assert.deepEqual(effectiveOf(v4({ rest: `${mcp}triager: {mcpProfiles: [investigar-erros]}\n` })).triager.mcpProfiles, ['investigar-erros']);
});

const checkoutWeb = '{repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}';
/** A schema 4 document with MCP registered where `equipe/checkout-web` carries `fields` (`, mcpProfiles: [...]`). */
const withRepository = (fields: string, rest = '') => v4({ rest: `${mcp}${rest}` }).replace(checkoutWeb, `${checkoutWeb.slice(0, -1)}${fields}}`);

test('a repository activates registered MCP Profiles for its Builder, none by default, independently of the Triager', () => {
  const [checkout, payments] = effectiveOf(withRepository(', mcpProfiles: [investigar-erros, tudo]')).repositories;
  assert.deepEqual(checkout!.mcpProfiles, ['investigar-erros', 'tudo']);
  assert.deepEqual(payments!.mcpProfiles, [], 'a repository without the field activates nothing');
  const triager = effectiveOf(withRepository(', mcpProfiles: [tudo]', 'triager: {mcpProfiles: [investigar-erros]}\n'));
  assert.deepEqual(
    [triager.triager.mcpProfiles, triager.repositories[0]!.mcpProfiles, triager.repositories[1]!.mcpProfiles],
    [['investigar-erros'], ['tudo'], []],
    'neither activation is inherited by the other',
  );
});

test('a repository that activates an unknown or a repeated MCP Profile is a configuration error', () => {
  assert.deepEqual(refusedPaths(withRepository(', mcpProfiles: [ausente]')), ['CONFIGURATION_INVALID:repositories.0.mcpProfiles.0']);
  assert.deepEqual(refusedPaths(withRepository(', mcpProfiles: [tudo, tudo]')), ['CONFIGURATION_INVALID:repositories.0.mcpProfiles']);
});

test('a profile of an unknown server, an unknown active profile, stdio and legacy SSE are configuration errors', () => {
  const valid = (rest: string) => parse(v4({ rest })).valid;
  assert.deepEqual(refusedPaths(v4({ rest: 'mcpProfiles:\n  - {id: p, server: ausente, tools: all}\n' })), ['CONFIGURATION_INVALID:mcpProfiles.0.server']);
  assert.deepEqual(refusedPaths(v4({ rest: `${mcp}triager: {mcpProfiles: [ausente]}\n` })), ['CONFIGURATION_INVALID:triager.mcpProfiles.0']);
  for (const server of [
    '{id: s, command: npx, args: [server]}',
    '{id: s, url: https://mcp.example.org/x, command: npx}',
    '{id: s, url: https://mcp.example.org/sse, transport: sse}',
    '{id: s, url: https://mcp.example.org/x, type: stdio}',
    '{id: s, url: "stdio://server"}',
    '{id: s, url: "https://user:secret@mcp.example.org/x"}',
  ])
    assert.equal(valid(`mcpServers:\n  - ${server}\n`), false, server);
  assert.equal(valid(`${mcp}  - {id: tudo, server: interno, tools: all}\n`), false, 'profile ids are unique');
  assert.equal(valid('mcpServers:\n  - {id: s, url: https://a.example/x}\n  - {id: s, url: https://b.example/x}\n'), false, 'server ids are unique');
  assert.equal(valid('mcpServers:\n  - {id: s, url: https://a.example/x}\nmcpProfiles:\n  - {id: p, server: s, tools: []}\n'), false, 'no empty selection');
});

const claudeCodeBuilder = '{provider: anthropic, model: claude-any-id, harness: claude-code, credentialFile: credentials/claude-code.json}';
test('each models entry takes `harness`: absent or `pi` is the Pi; `claude-code` is accepted on every role, with any Anthropic model id', () => {
  assert.equal('harness' in effectiveOf(configuration).models.builder, false, 'absent: the Pi, and an existing document needs no edit');
  assert.equal(effectiveOf(configuration.replace('model: builder-model}', 'model: builder-model, harness: pi}')).models.builder.harness, 'pi');
  assert.deepEqual(effectiveOf(configuration.replace('{provider: example, model: builder-model}', claudeCodeBuilder)).models.builder, {
    provider: 'anthropic',
    model: 'claude-any-id',
    harness: 'claude-code',
    credentialFile: 'credentials/claude-code.json',
    modelProfile: 'builder',
  });
  const onClaudeCode = (roles: string[]) =>
    roles.reduce(
      (yaml, role) => yaml.replace(`{provider: example, model: ${role}-model}`, claudeCodeBuilder.replace('claude-any-id', `claude-${role}`)),
      configuration,
    );
  // Each role is independent of the others: every mixed arrangement is a valid configuration.
  for (const roles of [['standards', 'spec'], ['builder'], ['standards'], ['spec'], ['triager'], ['builder', 'standards', 'spec', 'triager']]) {
    const models = effectiveOf(onClaudeCode(roles)).models as Record<string, { harness?: string; model: string }>;
    for (const role of ['builder', 'standards', 'spec', 'triager'])
      assert.equal(models[role]!.harness === 'claude-code', roles.includes(role), `${roles.join('+')}: ${role}`);
    for (const role of roles) assert.equal(models[role]!.model, `claude-${role}`, 'each role its own model id');
  }
  assert.deepEqual(errorsOf(configuration.replace('model: spec-model}', 'model: spec-model, harness: codex}')), [
    { code: 'CONFIGURATION_INVALID', path: 'modelProfiles.spec.harness' },
  ]);
});

// The cases of the rule are its own tests (test/contracts/harness-choice.test.ts); this proves every role's entry goes through it.
test("each role's models entry is refused by the Harness rule, at the field the rule names, with its reason", () => {
  for (const role of ['builder', 'standards', 'spec', 'triager'])
    assert.deepEqual(
      errorsOf(configuration.replace(`{provider: example, model: ${role}-model}`, '{provider: anthropic, model: claude-any-id}')).map(({ code, path }) => ({
        code,
        path,
      })),
      [{ code: 'HARNESS_PROVIDER_MISMATCH', path: `models.${role}` }],
    );
  const [refused] = errorsOf(configuration.replace('{provider: example, model: builder-model}', '{provider: anthropic, model: claude-any-id}'));
  assert.match(refused?.message ?? '', /anthropic goes with the Harness claude-code/);
});

const opencodeGo = '{provider: opencode-go, model: deepseek-v4.1-flash, harness: pi, credentialFile: credentials/opencode-go.json, thinkingLevel: high}';
test('the Builder and the Reviewers take opencode-go with deepseek-v4.1-flash on the Pi, each role with its own provider', () => {
  for (const role of ['builder', 'standards', 'spec'])
    assert.deepEqual(effectiveOf(configuration.replace(`{provider: example, model: ${role}-model}`, opencodeGo)).models[role as 'builder'], {
      provider: 'opencode-go',
      model: 'deepseek-v4.1-flash',
      harness: 'pi',
      credentialFile: 'credentials/opencode-go.json',
      thinkingLevel: 'high',
      modelProfile: role,
    });
  const mixed = effectiveOf(
    configuration
      .replace('{provider: example, model: builder-model}', opencodeGo)
      .replace('{provider: example, model: spec-model}', claudeCodeBuilder.replace('claude-any-id', 'claude-spec')),
  ).models;
  assert.deepEqual([mixed.builder.provider, mixed.standards.provider, mixed.spec.provider], ['opencode-go', 'example', 'anthropic']);
});

test('an opencode-go entry with another model, level or credential file, or on the Triager, is refused at its field with the reason', () => {
  const on = (role: string, entry: string) => errorsOf(configuration.replace(`{provider: example, model: ${role}-model}`, entry));
  const cases: [string, string, string, string, RegExp][] = [
    [
      'builder',
      opencodeGo.replace('deepseek-v4.1-flash', 'kimi-k3'),
      'HARNESS_MODEL_UNSUPPORTED',
      'models.builder',
      /runs only the model deepseek-v4\.1-flash/,
    ],
    ['triager', opencodeGo, 'HARNESS_MODEL_UNSUPPORTED', 'models.triager', /for builder, standards, spec/],
    ['spec', opencodeGo.replace('high', 'medium'), 'HARNESS_THINKING_LEVEL_UNSUPPORTED', 'models.spec', /only the thinkingLevel low, high, max/],
    ['standards', opencodeGo.replace('high', 'xhigh'), 'HARNESS_THINKING_LEVEL_UNSUPPORTED', 'models.standards', /low, high, max/],
    [
      'builder',
      opencodeGo.replace('opencode-go.json', 'go-key.json'),
      'HARNESS_CREDENTIAL_FILE',
      'models.builder',
      /reads credentials\/opencode-go\.json, the file factory login --provider opencode-go writes/,
    ],
    [
      'builder',
      opencodeGo.replace('harness: pi', 'harness: claude-code'),
      'HARNESS_PROVIDER_MISMATCH',
      'models.builder',
      /opencode-go goes with the Harness pi/,
    ],
  ];
  for (const [role, entry, code, path, reason] of cases) {
    const errors = on(role, entry);
    assert.deepEqual(
      errors.map(error => ({ code: error.code, path: error.path })),
      [{ code, path }],
      entry,
    );
    assert.match(errors[0]?.message ?? '', reason, entry);
  }
});

test('an OpenCode API key written in the configuration is refused as a secret, never echoed', () => {
  const key = 'oc_' + 'sk_' + 'SYNTHETIC0123456789';
  const errors = errorsOf(configuration.replace('{provider: example, model: builder-model}', `{provider: example, model: ${key}}`));
  assert.deepEqual(errors, [{ code: 'CONFIGURATION_INVALID', path: 'modelProfiles.builder.model' }]);
  assert.doesNotMatch(JSON.stringify(errors), /SYNTHETIC/);
});

test('config.yaml may name the repository of the Factory definition: its branch and the App installation that reads it', () => {
  const block = 'definition: {repository: acme/factory-definition, branch: main, installationId: 789}\n';
  assert.deepEqual(effectiveOf(configuration + block).definition, { repository: 'acme/factory-definition', branch: 'main', installationId: 789 });
  assert.equal(effectiveOf(configuration).definition, undefined, 'absent: the local factory.yaml');
  for (const [name, yaml] of [
    ['invalid repository', block.replace('acme/factory-definition', 'factory-definition')],
    ['invalid branch', block.replace('branch: main', 'branch: topic/.hidden')],
    ['installation omitted', block.replace(', installationId: 789', '')],
    ['unknown key', block.replace('}', ', path: factory.yaml}')],
  ])
    assert.ok(
      errorsOf(configuration + yaml).some(error => error.path.startsWith('definition')),
      name,
    );
  assert.deepEqual(errorsOfDefinition(`schemaVersion: 2\n${block}`)[0], {
    code: 'CONFIGURATION_BLOCK_MISPLACED',
    path: 'definition',
    message: 'definition belongs in config.yaml.',
  });
});

test('config.yaml may declare the alert webhook as a credential file, and only under credentials/', () => {
  const block = 'alerts: {webhookFile: credentials/webhook}\n';
  assert.deepEqual(effectiveOf(configuration + block).alerts, { webhookFile: 'credentials/webhook' });
  assert.equal(effectiveOf(configuration).alerts, undefined, 'absent: the installation alerts nowhere');
  for (const [name, yaml] of [
    ['the URL itself', block.replace('credentials/webhook', 'https://hooks.example.com/services/T000/B000/x')],
    ['a path outside credentials', block.replace('credentials/webhook', 'data/webhook')],
    ['a traversal out of credentials', block.replace('credentials/webhook', 'credentials/../webhook')],
    ['unknown key', block.replace('}', ', url: credentials/webhook}')],
  ])
    assert.ok(
      errorsOf(configuration + yaml).some(error => error.path.startsWith('alerts')),
      name,
    );
  assert.deepEqual(errorsOfDefinition(`schemaVersion: 2\n${block}`)[0], {
    code: 'CONFIGURATION_BLOCK_MISPLACED',
    path: 'alerts',
    message: 'alerts belongs in config.yaml.',
  });
});

test('a repository sets the cost ceiling of a Work in whole dollars, ten by default; a fraction or a value that is not positive is refused', () => {
  const set = (value: string) => configuration.replace('workflows: false', `workflows: false\n    costLimitUsd: ${value}`);
  assert.equal(effectiveOf(configuration).repositories[0]?.costLimitUsd, 10);
  assert.equal(effectiveOf(set('25')).repositories[0]?.costLimitUsd, 25);
  for (const value of ['0', '-1', '1.5', '"10"', 'null', '{}'])
    assert.ok(
      errorsOf(set(value)).some(error => JSON.stringify(error).includes('costLimitUsd')),
      value,
    );
});

import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  definitionComposer,
  readConfiguration,
  retroControlOptions,
  retroIssueSources,
  retroJiraOutputSources,
  retroRepositoryOutputs,
} from '../../src/entrypoints/configuration.js';
import { configurationDocument, parseFactoryDefinition, parseInstallationConfiguration } from '../../src/entrypoints/configuration-schema.js';
import { doctor } from '../../src/entrypoints/doctor.js';
import type { InvestigationHostProbe } from '../../src/sandbox/index.js';
import { migrated, writeCredentialFiles, writeMigratedConfiguration } from './configuration.fixture.js';
import { runMain } from './cli-main.fixture.js';

// The `retro` block and `models.retro`: the fields, their defaults and the refusals of the Factory definition over the text alone, and the
// period against the retention of the Work details, which only config.yaml declares and only the composed read decides.
const roles = (
  retroModel: boolean,
  retroModelEntry: string = '{provider: example, model: retro-model}',
) => `  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
${retroModel ? `  retro: ${retroModelEntry}\n` : ''}`;
function definitionText({
  retroModel = false,
  retroModelEntry = '{provider: example, model: retro-model}',
  retro,
  sources = '  - {tracker: github, repository: owner/project, discover: true}\n',
  repositories = '  - {repository: owner/project, base: main, installationId: 456, workflows: false}\n',
}: {
  retroModel?: boolean;
  retroModelEntry?: string;
  retro?: string;
  sources?: string;
  repositories?: string;
} = {}): string {
  // Written as the schema 4 document it migrates from: each role's model becomes the Profile of the same name.
  return migrated(`schemaVersion: 4
models:
${roles(retroModel, retroModelEntry ?? '{provider: example, model: retro-model}')}ticketSources:
${sources}repositories:
${repositories}${retro === undefined ? '' : `retro: ${retro}\n`}`).definition;
}
const definitionOf = (options: Parameters<typeof definitionText>[0] = {}) => parseFactoryDefinition(configurationDocument(definitionText(options)));
function errorsOf(options: Parameters<typeof definitionText>[0]) {
  const result = definitionOf(options);
  assert.equal(result.valid, false, 'the definition is refused');
  if (result.valid) throw new Error('unreachable');
  return result.errors.map(error => [error.code, error.path]);
}

test('a Factory definition without the `retro` block stays valid and no Retro field takes effect', () => {
  const result = definitionOf();
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) return;
  assert.equal(result.effective.retro, undefined);
  assert.equal(result.effective.models.retro, undefined, 'models.retro is not required without the block');
  assert.equal(definitionOf({ retroModel: true }).valid, true, 'a models.retro without the block is accepted');
});

test('the block alone takes every default, with the reasoning level of the Retrospector made explicit', () => {
  const result = definitionOf({ retroModel: true, retro: '{}' });
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) return;
  assert.deepEqual(result.effective.retro, {
    everyDays: 7,
    // The block carries the Investigation Environment limits, with the form and the defaults of `triager.environment`.
    environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
    repository: true,
    factory: true,
    investigatedWorks: 5,
    tickets: 3,
    investigationMinutes: 60,
    attempts: 2,
  });
  assert.deepEqual(result.effective.models.retro, { provider: 'example', model: 'retro-model', thinkingLevel: 'max', modelProfile: 'retro' });
});

test('the block accepts its fields with their types and refuses a field it does not know', () => {
  const declared = definitionOf({
    retroModel: true,
    retro: '{everyDays: 3, repository: false, factory: false, investigatedWorks: 9, tickets: 1, investigationMinutes: 20, attempts: 4}',
  });
  assert.equal(declared.valid, true, JSON.stringify(declared));
  if (!declared.valid) return;
  assert.deepEqual(declared.effective.retro, {
    everyDays: 3,
    environment: { memoryGiB: 2, processes: 512, commandSeconds: 120 },
    repository: false,
    factory: false,
    investigatedWorks: 9,
    tickets: 1,
    investigationMinutes: 20,
    attempts: 4,
  });
  assert.deepEqual(errorsOf({ retroModel: true, retro: '{everyDay: 3}' }), [['CONFIGURATION_INVALID', 'retro']], 'an unknown field is refused');
  for (const field of ['repository', 'factory'])
    assert.deepEqual(errorsOf({ retroModel: true, retro: `{${field}: 3}` }), [['CONFIGURATION_INVALID', `retro.${field}`]], `${field} is a boolean`);
  for (const field of ['everyDays', 'investigatedWorks', 'tickets', 'investigationMinutes', 'attempts'])
    assert.deepEqual(errorsOf({ retroModel: true, retro: `{${field}: 1.5}` }), [['CONFIGURATION_INVALID', `retro.${field}`]], `${field} is a whole number`);
  // The environment block takes the same fields and the same refusals as `triager.environment`.
  const declaredEnvironment = definitionOf({ retroModel: true, retro: '{environment: {memoryGiB: 4, processes: 256, commandSeconds: 30}}' });
  assert.equal(declaredEnvironment.valid, true, JSON.stringify(declaredEnvironment));
  if (declaredEnvironment.valid) assert.deepEqual(declaredEnvironment.effective.retro?.environment, { memoryGiB: 4, processes: 256, commandSeconds: 30 });
  for (const field of ['memoryGiB', 'processes', 'commandSeconds'])
    assert.deepEqual(
      errorsOf({ retroModel: true, retro: `{environment: {${field}: 0}}` }),
      [['CONFIGURATION_INVALID', `retro.environment.${field}`]],
      `retro.environment.${field} is positive`,
    );
});

test('`models.retro` accepts Claude Code under the same rules of provider, model and credential as the other roles', () => {
  const entry = '{provider: anthropic, model: claude-sonnet-5-5, harness: claude-code, credentialFile: credentials/claude-code.json}';
  const claudeCode = definitionOf({ retroModel: true, retro: '{}', retroModelEntry: entry });
  assert.equal(claudeCode.valid, true, JSON.stringify(claudeCode));
  if (claudeCode.valid)
    assert.deepEqual(claudeCode.effective.models.retro, {
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      harness: 'claude-code',
      credentialFile: 'credentials/claude-code.json',
      thinkingLevel: 'max',
      modelProfile: 'retro',
    });
  const refusals: [string, string, string][] = [
    [
      '{provider: openai, model: claude-sonnet-5-5, harness: claude-code, credentialFile: credentials/claude-code.json}',
      'HARNESS_PROVIDER_MISMATCH',
      'models.retro',
    ],
    ['{provider: anthropic, model: claude-sonnet-5-5, credentialFile: credentials/claude-code.json}', 'HARNESS_PROVIDER_MISMATCH', 'models.retro'],
    [
      '{provider: anthropic, model: claude/../x, harness: claude-code, credentialFile: credentials/claude-code.json}',
      'CONFIGURATION_INVALID',
      'models.retro',
    ],
    [
      '{provider: anthropic, model: claude-sonnet-5-5, harness: claude-code, credentialFile: credentials/other.json}',
      'HARNESS_CREDENTIAL_FILE',
      'models.retro',
    ],
    ['{provider: anthropic, model: claude-sonnet-5-5, harness: claude-code}', 'HARNESS_CREDENTIAL_FILE', 'models.retro'],
  ];
  for (const [retroModelEntry, code, path] of refusals) {
    const refused = definitionOf({ retroModel: true, retro: '{}', retroModelEntry });
    assert.equal(refused.valid, false, retroModelEntry);
    if (!refused.valid) {
      const error = refused.errors.find(item => item.path === path);
      assert.ok(error, JSON.stringify(refused.errors));
      assert.equal(error.code, code, retroModelEntry);
    }
  }
});

test('each Ticket source takes its own `retro` block, with the label default and, on Jira, the Card type it creates', () => {
  const github = definitionOf({ sources: '  - {tracker: github, repository: owner/project, discover: true, retro: {}}\n' });
  assert.equal(github.valid, true, JSON.stringify(github));
  if (github.valid) assert.deepEqual(github.effective.ticketSources[0]?.retro, { label: 'factory:retro' });

  const jira = `  - tracker: jira
    discover: false
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes: [{componentId: '10021', repository: owner/project}]
    retro: {issueTypeId: '10101'}
`;
  const typed = parseFactoryDefinition(configurationDocument(definitionText({ sources: jira })));
  assert.equal(typed.valid, true, JSON.stringify(typed));
  if (typed.valid) assert.deepEqual(typed.effective.ticketSources[0]?.retro, { label: 'factory:retro', issueTypeId: '10101' });
  // Jira has no default Card type, and no unknown field is ever accepted in either source.
  const missing = definitionOf({ sources: jira.replace("    retro: {issueTypeId: '10101'}\n", '    retro: {}\n') });
  assert.equal(missing.valid, false);
  if (!missing.valid)
    assert.deepEqual(
      missing.errors.map(error => [error.code, error.path]),
      [['CONFIGURATION_INVALID', 'ticketSources.0.retro.issueTypeId']],
    );
  const unknown = definitionOf({ sources: '  - {tracker: github, repository: owner/project, discover: true, retro: {type: card}}\n' });
  assert.equal(unknown.valid, false);
});

test('a period below 1 is refused at its own field', () => {
  for (const everyDays of [0, -3])
    assert.deepEqual(errorsOf({ retroModel: true, retro: `{everyDays: ${everyDays}}` }), [['CONFIGURATION_INVALID', 'retro.everyDays']]);
});

test('the block is refused without `models.retro`, and `models.retro` is not required without the block', () => {
  assert.deepEqual(errorsOf({ retro: '{}' }), [['CONFIGURATION_INVALID', 'models.retro']]);
  assert.equal(definitionOf({ retroModel: true }).valid, true, 'a models.retro without the block is not a refusal');
});

/** The composed read of one schema 4 document, migrated into config.yaml and factory.yaml under a private root. */
async function read(v4: string, triageHost: InvestigationHostProbe = async () => []) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-retro-'));
  try {
    await writeMigratedConfiguration(root, v4);
    return await readConfiguration(root, { triageHost });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const installation = (retentionDays: number, retro: string) => `schemaVersion: 4
models:
${roles(true)}githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
retentionDays: ${retentionDays}
ticketSources:
  - {tracker: github, repository: owner/project, discover: true}
repositories:
  - {repository: owner/project, base: main, installationId: 456, workflows: false}
${retro}
`;

test('a period equal to or above the retention of the Work details invalidates the configuration at the field', async () => {
  for (const [days, retention] of [
    [30, 30],
    [45, 30],
  ] as const) {
    const result = await read(installation(retention, `retro: {everyDays: ${days}}`));
    assert.equal(result.configuration.valid, false, `everyDays ${days} against retentionDays ${retention}`);
    if (result.configuration.valid) continue;
    assert.deepEqual(result.configuration.errors, [
      {
        code: 'RETRO_EVERY_DAYS_ABOVE_RETENTION',
        path: 'retro.everyDays',
        message: `everyDays must be smaller than retentionDays (${retention}), the retention of the Work details.`,
      },
    ]);
  }
  const accepted = await read(installation(30, 'retro: {everyDays: 29}'));
  assert.equal(accepted.configuration.valid, true, JSON.stringify(accepted.configuration));
  if (!accepted.configuration.valid) return;
  assert.equal(accepted.configuration.effective.retro?.everyDays, 29);
  assert.equal(accepted.configuration.effective.retentionDays, 30);
});

test('a definition a repository gives is refused where its period reaches the retention, so no tip applies one', async () => {
  const installation = parseInstallationConfiguration(
    configurationDocument(`schemaVersion: 5
githubApp: {appId: 1, privateKeyFile: credentials/app.pem}
retentionDays: 30
`),
  );
  assert.equal(installation.valid, true, JSON.stringify(installation));
  if (!installation.valid) return;
  // The composer every definition a repository gives passes: the tip at the start and each tip of a running controller.
  const compose = definitionComposer<{ composed: true }>(
    { ...installation.effective, sandboxes: [] },
    async () => [],
    async () => ({ status: 'composed', composed: { composed: true } }),
  );
  const definition = (everyDays: number) => {
    const parsed = definitionOf({ retroModel: true, retro: `{everyDays: ${everyDays}}` });
    assert.equal(parsed.valid, true, JSON.stringify(parsed));
    if (!parsed.valid) throw new Error('unreachable');
    return parsed.effective;
  };
  assert.deepEqual(await compose(definition(30)), {
    status: 'refused',
    errors: [
      {
        code: 'RETRO_EVERY_DAYS_ABOVE_RETENTION',
        path: 'retro.everyDays',
        message: 'everyDays must be smaller than retentionDays (30), the retention of the Work details.',
      },
    ],
  });
  assert.deepEqual(await compose(definition(29)), { status: 'composed', composed: { composed: true } }, 'a period below the retention composes');
});

test('the repository output needs a Ticket source with Triage on: GitHub gives its labels and Jira its Card type and route component', () => {
  const sources = [
    '  - {tracker: github, repository: owner/project, discover: true, triage: {}, retro: {label: "factory:propostas"}}\n',
    '  - {tracker: github, repository: owner/other, discover: true, retro: {label: "outra"}}\n',
    '  - {tracker: github, repository: owner/third, discover: true, triage: {needsTriage: triagem}}\n',
    '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "10010"\n    label: factory-ready\n    routes: [{componentId: "10021", repository: owner/jira}, {componentId: "10022", repository: owner/jira-second}]\n    triage: {needsTriage: triagem-jira}\n    retro: {label: "factory:propostas-jira", issueTypeId: "10101"}\n',
    '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "10011"\n    label: factory-ready\n    routes: [{componentId: "10031", repository: owner/shared}]\n    triage: {needsTriage: outro}\n    retro: {issueTypeId: "10102"}\n',
    '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "10012"\n    label: factory-ready\n    routes: [{componentId: "10041", repository: owner/shared}]\n    triage: {needsTriage: ultimo}\n    retro: {issueTypeId: "10103"}\n',
    '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "10013"\n    label: factory-ready\n    routes: [{componentId: "10051", repository: owner/notype}]\n    triage: {}\n',
    '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "10014"\n    label: factory-ready\n    routes: [{componentId: "10061", repository: owner/notriage}]\n    retro: {issueTypeId: "10105"}\n',
  ].join('');
  const repositories = ['owner/project', 'owner/other', 'owner/third', 'owner/jira', 'owner/jira-second', 'owner/shared', 'owner/notype', 'owner/notriage']
    .map(repository => `  - {repository: ${repository}, base: main, installationId: 456, workflows: false}\n`)
    .join('');
  const definition = definitionOf({ retroModel: true, retro: '{}', sources, repositories });
  assert.equal(definition.valid, true, JSON.stringify(definition));
  if (!definition.valid) return;
  const jira = (projectId: string, componentId: string, repository: string, patch: Record<string, string>) => ({
    tracker: 'jira',
    repository,
    siteId: 'site-A',
    url: 'https://equipe.atlassian.net',
    projectId,
    retroLabel: 'factory:retro',
    triageRequestLabel: 'needs-triage',
    issueTypeId: '',
    componentId,
    ...patch,
  });
  assert.deepEqual(retroRepositoryOutputs({ triage: { status: 'on' }, ticketSources: definition.effective.ticketSources }), [
    { tracker: 'github', repository: 'owner/project', retroLabel: 'factory:propostas', triageRequestLabel: 'needs-triage' },
    { tracker: 'github', repository: 'owner/third', retroLabel: 'factory:retro', triageRequestLabel: 'triagem' },
    { ...jira('10010', '10021', 'owner/jira', { retroLabel: 'factory:propostas-jira', triageRequestLabel: 'triagem-jira', issueTypeId: '10101' }) },
    { ...jira('10010', '10022', 'owner/jira-second', { retroLabel: 'factory:propostas-jira', triageRequestLabel: 'triagem-jira', issueTypeId: '10101' }) },
    { ...jira('10011', '10031', 'owner/shared', { triageRequestLabel: 'outro', issueTypeId: '10102' }) },
  ]);
  const shared = retroRepositoryOutputs({ triage: { status: 'on' }, ticketSources: definition.effective.ticketSources }).find(
    output => output.repository === 'owner/shared',
  );
  assert.deepEqual(
    shared,
    jira('10011', '10031', 'owner/shared', { triageRequestLabel: 'outro', issueTypeId: '10102' }),
    'two sources available for the same repository: the first in `ticketSources` order wins',
  );
  const onOutputs = retroRepositoryOutputs({ triage: { status: 'on' }, ticketSources: definition.effective.ticketSources });
  assert.equal(
    onOutputs.some(output => output.repository === 'owner/notype' || output.repository === 'owner/notriage'),
    false,
    'a Jira source without `issueTypeId` or without Triage leaves the repository output unavailable',
  );
  assert.deepEqual(
    retroRepositoryOutputs({ triage: { status: 'off' }, ticketSources: definition.effective.ticketSources }),
    [],
    'without Triage on no repository has an output',
  );
  assert.deepEqual(
    retroRepositoryOutputs({ triage: { status: 'unavailable', missing: ['bwrap'] }, ticketSources: definition.effective.ticketSources }),
    [],
    'a Host without the Triage prerequisites leaves every output unavailable',
  );
});

test('only the Jira source the repository output picks is asked for Create issues: the winner, or the Triage one still missing its Card type', () => {
  const jira = (projectId: string, component: string, repository: string, extra: string) =>
    `  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n    tokenFile: credentials/jira-token\n    projectId: "${projectId}"\n    label: factory-ready\n    routes: [{componentId: "${component}", repository: ${repository}}]\n${extra}`;
  const sources = [
    '  - {tracker: github, repository: owner/project, discover: true, triage: {}}\n',
    jira('10010', '10021', 'owner/shared', '    triage: {}\n    retro: {issueTypeId: "10101"}\n'),
    jira('10011', '10031', 'owner/shared', '    triage: {}\n    retro: {issueTypeId: "10102"}\n'),
    jira('10012', '10041', 'owner/notype', '    triage: {}\n'),
    jira('10013', '10051', 'owner/notriage', '    retro: {issueTypeId: "10105"}\n'),
    jira('10014', '10061', 'owner/solo', '    triage: {}\n    retro: {issueTypeId: "10106"}\n'),
  ].join('');
  const repositories = ['owner/project', 'owner/shared', 'owner/notype', 'owner/notriage', 'owner/solo']
    .map(repository => `  - {repository: ${repository}, base: main, installationId: 456, workflows: false}\n`)
    .join('');
  const definition = definitionOf({ retroModel: true, retro: '{}', sources, repositories });
  assert.equal(definition.valid, true, JSON.stringify(definition));
  if (!definition.valid) return;
  const projects = (retro: { repository: boolean }, triage: Parameters<typeof retroJiraOutputSources>[0]['triage'] = { status: 'on' }) =>
    [...retroJiraOutputSources({ retro, triage, ticketSources: definition.effective.ticketSources })].map(source =>
      source.tracker === 'jira' ? source.projectId : source.repository,
    );
  assert.deepEqual(
    projects({ repository: true }),
    ['10010', '10012', '10014'],
    'the first Triage source that wins a repository, or lacks only its Card type; never one without Triage or one that lost',
  );
  assert.deepEqual(projects({ repository: false }), [], 'retro.repository off: no source publishes, none is asked');
  assert.deepEqual(projects({ repository: true }, { status: 'off' }), [], 'Triage off: no source is a repository output');
});

test('the memory reads the Ticket source of each repository with its Retro label, whatever the output is on', () => {
  const definition = definitionOf({
    retroModel: true,
    retro: '{}',
    sources:
      '  - {tracker: github, repository: owner/project, discover: true, retro: {label: "factory:propostas"}}\n' +
      '  - {tracker: github, repository: owner/other, discover: true}\n' +
      '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n' +
      '    tokenFile: credentials/jira-token\n    projectId: "10010"\n    label: factory-ready\n    routes: [{componentId: "10021", repository: owner/jira}]\n' +
      '    retro: {label: "factory:propostas-jira", issueTypeId: "10101"}\n' +
      '  - tracker: jira\n    discover: false\n    siteId: site-A\n    url: https://equipe.atlassian.net\n    email: fabrica@example.org\n' +
      '    tokenFile: credentials/jira-token\n    projectId: "10011"\n    label: factory-ready\n    routes: [{componentId: "10031", repository: owner/jira}]\n',
    repositories:
      '  - {repository: owner/project, base: main, installationId: 456, workflows: false}\n' +
      '  - {repository: owner/other, base: main, installationId: 456, workflows: false}\n' +
      '  - {repository: owner/jira, base: main, installationId: 456, workflows: false}\n',
  });
  assert.equal(definition.valid, true, JSON.stringify(definition));
  if (!definition.valid) return;
  assert.deepEqual(retroIssueSources({ ticketSources: definition.effective.ticketSources }), [
    { tracker: 'github', repository: 'owner/project', retroLabel: 'factory:propostas' },
    { tracker: 'github', repository: 'owner/other', retroLabel: 'factory:retro' },
    {
      tracker: 'jira',
      repository: 'owner/jira',
      siteId: 'site-A',
      url: 'https://equipe.atlassian.net',
      projectId: '10010',
      retroLabel: 'factory:propostas-jira',
    },
  ]);
});

test('without the block nothing changes and no period is checked against the retention', async () => {
  const result = await read(installation(1, ''));
  assert.equal(result.configuration.valid, true, JSON.stringify(result.configuration));
  if (!result.configuration.valid) return;
  assert.equal(result.configuration.effective.retro, undefined);
});

/** A schema 4 installation with the Retro model, one repository per entry and the given Ticket sources and `retro` block. */
const retroInstallation = ({
  retro = 'retro: {}',
  sources = '  - {tracker: github, repository: owner/project, discover: true, triage: {}}\n',
  repositories = '  - {repository: owner/project, base: main, installationId: 456, workflows: false}\n',
}: { retro?: string; sources?: string; repositories?: string } = {}) => `schemaVersion: 4
models:
${roles(true)}githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
retentionDays: 30
ticketSources:
${sources}repositories:
${repositories}${retro}
`;
/** The doctor over one installation in a private root, with the Host probe the test injects and its credential files. */
async function diagnose(yaml: string, triageHost: InvestigationHostProbe = async () => [], credentials: string[] = []) {
  const root = await mkdtemp(join(tmpdir(), 'factory-retro-doctor-'));
  try {
    await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
    if (credentials.length) await writeCredentialFiles(root, ...credentials);
    return await doctor(root, { triageHost });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
const retroChecks = (report: Awaited<ReturnType<typeof doctor>>) => report.checks.filter(check => check.id.startsWith('retro:'));
const repositoryCheck = (report: Awaited<ReturnType<typeof doctor>>, repository: string) =>
  report.checks.find(check => check.id === `retro:repository:${repository}`);

test('without the retro block the doctor brings no Retro check and never probes the Host for it', async () => {
  let probed = false;
  const report = await diagnose(retroInstallation({ retro: '', sources: '  - {tracker: github, repository: owner/project, discover: true}\n' }), async () => {
    probed = true;
    return [];
  });
  assert.equal(report.configuration.valid, true, JSON.stringify(report.configuration));
  assert.deepEqual(retroChecks(report), []);
  assert.equal(probed, false, 'neither Triage nor the Retro asks the Host without a block');
  if (report.configuration.valid) assert.deepEqual(report.configuration.effective.retroHost, { status: 'off' });
});

test('with the Retro on and every Host prerequisite present the Retro check passes and the configuration stays valid', async () => {
  const report = await diagnose(retroInstallation());
  assert.equal(report.configuration.valid, true, JSON.stringify(report.configuration));
  if (report.configuration.valid) assert.deepEqual(report.configuration.effective.retroHost, { status: 'on' });
  const check = report.checks.find(item => item.id === 'retro:prerequisites');
  assert.deepEqual([check?.status, check?.nextStep], ['ok', 'None.']);
  assert.match(check!.message, /Host has what the Retro's Investigation Environment needs/);
  const output = repositoryCheck(report, 'owner/project');
  assert.equal(output?.status, 'ok');
  assert.match(output!.message, /Repository output is available: GitHub issue in owner\/project, with the labels factory:retro and needs-triage\./);
  assert.deepEqual(output?.nextStep, 'None.');
});

test('with the Retro on and a Host prerequisite missing the check is blocked naming what is missing, and the configuration stays valid', async () => {
  const report = await diagnose(retroInstallation(), async () => ['bwrap', 'rg']);
  assert.equal(report.configuration.valid, true, JSON.stringify(report.configuration));
  if (report.configuration.valid) {
    assert.deepEqual(report.configuration.effective.retroHost, { status: 'unavailable', missing: ['bwrap', 'rg'] });
    assert.deepEqual(report.configuration.effective.triage, { status: 'unavailable', missing: ['bwrap', 'rg'] }, 'Triage stays as before');
  }
  const check = report.checks.find(item => item.id === 'retro:prerequisites');
  assert.equal(check?.status, 'blocked');
  assert.match(check!.message, /No Retro runs: the Host lacks bwrap, rg\./);
  assert.equal(report.code, 'PREREQUISITES_MISSING');
  const repository = repositoryCheck(report, 'owner/project');
  assert.equal(repository?.status, 'blocked', JSON.stringify(repository));
  assert.equal(repository?.message, 'No Retro: the Host lacks bwrap, rg; no Retro is launched.');
  assert.doesNotMatch(repository!.nextStep, /triage/, 'the Operator is not told to add a block that already exists');
  assert.match(repository!.nextStep, /Host prerequisite/);
  const bothOff = await diagnose(retroInstallation({ retro: 'retro: {repository: false, factory: false}' }), async () => ['bwrap', 'rg']);
  const off = repositoryCheck(bothOff, 'owner/project');
  assert.deepEqual([off?.status, off?.message], ['ok', 'No Retro: retro.repository and retro.factory are both off.']);
});

test('a repository without a Ticket source with Triage on appears with the repository output unavailable and the reason', async () => {
  const report = await diagnose(
    retroInstallation({
      sources:
        '  - {tracker: github, repository: owner/with, discover: true, triage: {}}\n' + '  - {tracker: github, repository: owner/without, discover: true}\n',
      repositories:
        '  - {repository: owner/with, base: main, installationId: 456, workflows: false}\n' +
        '  - {repository: owner/without, base: main, installationId: 456, workflows: false}\n' +
        '  - {repository: owner/unserved, base: main, installationId: 456, workflows: false}\n',
    }),
  );
  assert.equal(report.configuration.valid, true, JSON.stringify(report.configuration));
  assert.equal(repositoryCheck(report, 'owner/with')?.status, 'ok');
  for (const repository of ['owner/without', 'owner/unserved']) {
    const check = repositoryCheck(report, repository);
    assert.equal(check?.status, 'unverified', JSON.stringify(check));
    assert.match(check!.message, new RegExp(`Repository output is unavailable: no Ticket source of ${repository} with Triage on\\. The factory output is on`));
  }
});

test('a repository whose Jira source has no issueTypeId appears with the repository output unavailable, and one with issueTypeId is available', async () => {
  const jira = (projectId: string, repository: string, retro: string) => `  - tracker: jira
    discover: false
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '${projectId}'
    label: factory-ready
    routes: [{componentId: '10021', repository: ${repository}}]
    triage: {}
${retro}`;
  const report = await diagnose(
    retroInstallation({
      sources: jira('10010', 'owner/untyped', '') + jira('10011', 'owner/typed', "    retro: {issueTypeId: '10101'}\n"),
      repositories:
        '  - {repository: owner/untyped, base: main, installationId: 456, workflows: false}\n' +
        '  - {repository: owner/typed, base: main, installationId: 456, workflows: false}\n',
    }),
    async () => [],
    ['jira-token'],
  );
  assert.equal(report.configuration.valid, true, JSON.stringify(report.configuration));
  const untyped = repositoryCheck(report, 'owner/untyped');
  assert.equal(untyped?.status, 'unverified');
  assert.match(untyped!.message, /Repository output is unavailable: the Jira source of owner\/untyped has no retro\.issueTypeId\./);
  assert.match(untyped!.nextStep, /project 10010/);
  const typed = repositoryCheck(report, 'owner/typed');
  assert.equal(typed?.status, 'ok');
  assert.match(
    typed!.message,
    /Repository output is available: Jira Card in project 10011 \(site-A\), type 10101, component 10021, labels factory:retro and needs-triage\./,
  );
});

test('a repository with both outputs off or unavailable appears as without Retro', async () => {
  const bothOff = await diagnose(retroInstallation({ retro: 'retro: {repository: false, factory: false}' }));
  assert.equal(repositoryCheck(bothOff, 'owner/project')?.status, 'ok');
  assert.match(repositoryCheck(bothOff, 'owner/project')!.message, /^No Retro: retro\.repository and retro\.factory are both off\./);

  const factoryOff = await diagnose(
    retroInstallation({
      retro: 'retro: {factory: false}',
      sources: '  - {tracker: github, repository: owner/project, discover: true}\n',
    }),
  );
  const unavailable = repositoryCheck(factoryOff, 'owner/project');
  assert.equal(unavailable?.status, 'unverified');
  assert.match(
    unavailable!.message,
    /^No Retro: the repository output is unavailable \(no Ticket source of owner\/project with Triage on\) and retro\.factory is off\./,
  );

  const repositoryOff = await diagnose(retroInstallation({ retro: 'retro: {repository: false}' }));
  const off = repositoryCheck(repositoryOff, 'owner/project');
  assert.deepEqual([off?.status, off?.message], ['ok', 'Repository output is off (retro.repository is false); the factory output is on.']);
});

test('`factory doctor --json` carries the Retro checks and never the token value', async () => {
  const root = await mkdtemp(join(tmpdir(), 'factory-retro-doctor-json-'));
  try {
    const yaml = retroInstallation({
      retro: 'retro: {repository: false, factory: false}',
      sources: `  - tracker: jira
    discover: false
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes: [{componentId: '10021', repository: owner/project}]
    retro: {issueTypeId: '10101'}
`,
    });
    await writeMigratedConfiguration(root, yaml, { mode: 0o600 });
    await writeCredentialFiles(root, 'app.pem', 'jira-token');
    await writeFile(join(root, 'credentials', 'jira-token'), 'synthetic-token-SENTINEL-965\n', { mode: 0o600 });
    const result = await runMain(['doctor', '--root', root, '--json']);
    assert.ok(result.stdout, result.stderr);
    const report = JSON.parse(result.stdout) as { checks: { id: string; status: string; message: string }[] };
    const checks = report.checks.filter(check => check.id.startsWith('retro:'));
    assert.ok(
      checks.some(check => check.id === 'retro:prerequisites'),
      JSON.stringify(checks),
    );
    const repository = checks.find(check => check.id === 'retro:repository:owner/project');
    assert.deepEqual([repository?.status, repository?.message], ['ok', 'No Retro: retro.repository and retro.factory are both off.']);
    assert.doesNotMatch(result.stdout + result.stderr, /SENTINEL|synthetic-token/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the configuration hands Control the Retro options with the Host availability: a missing prerequisite turns the Host off', async () => {
  const capable = await read(retroInstallation());
  assert.equal(capable.configuration.valid, true, JSON.stringify(capable.configuration));
  if (capable.configuration.valid) {
    const options = retroControlOptions(capable.configuration.effective);
    assert.equal(options?.hostAvailable, true);
    assert.deepEqual(options?.repositories, ['owner/project']);
    assert.deepEqual(options?.repositoryOutputs, [
      { tracker: 'github', repository: 'owner/project', retroLabel: 'factory:retro', triageRequestLabel: 'needs-triage' },
    ]);
  }
  const lacking = await read(retroInstallation(), async () => ['bwrap']);
  assert.equal(lacking.configuration.valid, true, JSON.stringify(lacking.configuration));
  if (lacking.configuration.valid) assert.equal(retroControlOptions(lacking.configuration.effective)?.hostAvailable, false);
  const off = await read(retroInstallation({ retro: '' }));
  assert.equal(off.configuration.valid, true, JSON.stringify(off.configuration));
  if (off.configuration.valid) assert.equal(retroControlOptions(off.configuration.effective), undefined, 'without the block no Retro is registered');
});

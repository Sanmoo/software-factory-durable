import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { writeCredentialFiles, writeMigratedConfiguration } from './configuration.fixture.js';

// `ticketSources` separates Ticket sources from executable destinations.
const common = `models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}
  - {repository: equipe/payments-api, base: main, installationId: 456, workflows: false, label: implement-me}
dependencyRepositories:
  - {repository: equipe/shared-docs, installationId: 456}
`;
const jira = `  - tracker: jira
    discover: true
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10021', repository: equipe/checkout-web}
      - {componentId: '10022', repository: equipe/ledger}
`;
// One tracker per repository: GitHub feeds equipe/payments-api, the Jira project routes to the other two.
const v4 = `schemaVersion: 4\n${common
  .replace(
    '  spec: {provider: example, model: spec-model}\n',
    '  spec: {provider: example, model: spec-model}\n  triager: {provider: example, model: triager-model}\n',
  )
  .replace(
    'dependencyRepositories:',
    '  - {repository: equipe/ledger, base: main, installationId: 456, workflows: false}\ndependencyRepositories:',
  )}ticketSources:\n  - {tracker: github, repository: equipe/payments-api, discover: true}\n${jira}`;

async function read(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-sources-'));
  try {
    await writeMigratedConfiguration(root, yaml);
    await writeCredentialFiles(root, 'jira-token');
    return (await readConfiguration(root)).configuration;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('sources and destinations are independent', async () => {
  const configuration = await read(v4);
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) return;
  assert.equal(configuration.effective.schemaVersion, 5);
  assert.deepEqual(
    configuration.effective.repositories.map(item => [item.repository, item.label]),
    [
      ['equipe/checkout-web', 'ready-for-agent'],
      ['equipe/payments-api', 'implement-me'],
      ['equipe/ledger', 'ready-for-agent'],
    ],
  );
  assert.deepEqual(configuration.effective.ticketSources, [
    { tracker: 'github', repository: 'equipe/payments-api', discover: true },
    {
      tracker: 'jira',
      discover: true,
      siteId: 'site-A',
      url: 'https://equipe.atlassian.net',
      email: 'fabrica@example.org',
      tokenFile: 'credentials/jira-token',
      projectId: '10010',
      label: 'factory-ready',
      routes: [
        { componentId: '10021', repository: 'equipe/checkout-web' },
        { componentId: '10022', repository: 'equipe/ledger' },
      ],
      linkTypes: [],
    },
  ]);
});

test('a source refuses routes, IDs, origins and secrets it cannot trust, naming the path and echoing nothing', async () => {
  const cases: [string, string, string][] = [
    ['route to an unknown repository', v4.replace('repository: equipe/checkout-web}', 'repository: equipe/unknown}'), 'ticketSources.1.routes.0.repository'],
    [
      'route to a dependency-only repository',
      v4.replace('repository: equipe/checkout-web}', 'repository: equipe/shared-docs}'),
      'ticketSources.1.routes.0.repository',
    ],
    [
      'GitHub source on an unknown repository',
      v4.replace('{tracker: github, repository: equipe/payments-api', '{tracker: github, repository: equipe/unknown'),
      'ticketSources.0.repository',
    ],
    [
      'GitHub source on a dependency-only repository',
      v4.replace('{tracker: github, repository: equipe/payments-api', '{tracker: github, repository: equipe/shared-docs'),
      'ticketSources.0.repository',
    ],
    [
      'duplicate GitHub source',
      v4.replace('ticketSources:\n', 'ticketSources:\n  - {tracker: github, repository: EQUIPE/PAYMENTS-API, discover: false}\n'),
      'ticketSources',
    ],
    ['plain HTTP origin', v4.replace('https://equipe.atlassian.net', 'http://equipe.atlassian.net'), 'ticketSources.1.url'],
    ['origin with a path', v4.replace('https://equipe.atlassian.net', 'https://equipe.atlassian.net/jira'), 'ticketSources.1.url'],
    ['origin with a query', v4.replace('https://equipe.atlassian.net', 'https://equipe.atlassian.net?x=1'), 'ticketSources.1.url'],
    ['origin with credentials', v4.replace('https://equipe.atlassian.net', 'https://user:pw@equipe.atlassian.net'), 'ticketSources.1.url'],
    ['non-numeric project ID', v4.replace("projectId: '10010'", 'projectId: PAG'), 'ticketSources.1.projectId'],
    ['numeric (not string) project ID', v4.replace("projectId: '10010'", 'projectId: 10010'), 'ticketSources.1.projectId'],
    ['non-numeric component ID', v4.replace("componentId: '10021'", 'componentId: Checkout'), 'ticketSources.1.routes.0.componentId'],
    ['duplicate component', v4.replace("componentId: '10022'", "componentId: '10021'"), 'ticketSources.1.routes'],
    ['token file outside credentials/', v4.replace('tokenFile: credentials/jira-token', 'tokenFile: /etc/jira-token'), 'ticketSources.1.tokenFile'],
    ['token value instead of file', v4.replace('tokenFile: credentials/jira-token', 'tokenFile: ATATT3xFfGF0SYNTHETIC_SECRET'), 'ticketSources.1.tokenFile'],
    ['inline token', v4.replace('    label: factory-ready\n', '    label: factory-ready\n    token: ATATT3' + 'xFfGF0SYNTHETIC_SECRET\n'), 'ticketSources.1'],
    ['invalid e-mail', v4.replace('email: fabrica@example.org', 'email: fabrica'), 'ticketSources.1.email'],
    [
      'site with two origins',
      v4.replace(jira, jira + jira.replace("projectId: '10010'", "projectId: '10011'").replace('https://equipe.atlassian.net', 'https://other.atlassian.net')),
      'ticketSources',
    ],
    ['same project twice', v4.replace(jira, jira + jira), 'ticketSources'],
    [
      'site with two accounts',
      v4.replace(jira, jira + jira.replace("projectId: '10010'", "projectId: '10011'").replace('email: fabrica@example.org', 'email: other@example.org')),
      'ticketSources',
    ],
    ['Jira source without routes', v4.replace(/ {4}routes:\n(?: {6}- .*\n)+/, '    routes: []\n'), 'ticketSources.1.routes'],
    [
      'label on a GitHub source (the repository keeps its label)',
      v4.replace(
        '{tracker: github, repository: equipe/payments-api, discover: true}',
        '{tracker: github, repository: equipe/payments-api, discover: true, label: other}',
      ),
      'ticketSources.0',
    ],
    ['ticketSources missing', v4.slice(0, v4.indexOf('ticketSources:')), 'ticketSources'],
  ];
  for (const [name, yaml, path] of cases) {
    assert.notEqual(yaml, v4, name);
    const configuration = await read(yaml);
    assert.equal(configuration.valid, false, name);
    if (configuration.valid) continue;
    assert.ok(
      configuration.errors.some(error => error.code === 'CONFIGURATION_INVALID' && error.path === path),
      `${name}: expected ${path} in ${JSON.stringify(configuration.errors)}`,
    );
    assert.doesNotMatch(JSON.stringify(configuration), /SYNTHETIC_SECRET/, name);
  }
});

test('sources with discovery off are accepted', async () => {
  const configuration = await read(
    v4
      .replace('    discover: true\n', '    discover: false\n')
      .replace('{tracker: github, repository: equipe/payments-api, discover: true}', '{tracker: github, repository: equipe/payments-api, discover: false}'),
  );
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) return;
  assert.deepEqual(
    configuration.effective.ticketSources.map(source => [source.tracker, source.discover]),
    [
      ['github', false],
      ['jira', false],
    ],
  );
});

test("a Jira source takes the operator's indication of custom link types by ID; a bad, repeated or site-inconsistent indication is refused", async () => {
  const indicated = v4.replace('    routes:\n', "    linkTypes:\n      - {id: '10500', blocks: inward}\n      - {id: '10501', blocks: none}\n    routes:\n");
  const configuration = await read(indicated);
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) return;
  const source = configuration.effective.ticketSources.find(item => item.tracker === 'jira');
  assert.deepEqual(source?.tracker === 'jira' && source.linkTypes, [
    { id: '10500', blocks: 'inward' },
    { id: '10501', blocks: 'none' },
  ]);
  const refused = async (yaml: string) => {
    const result = await read(yaml);
    return result.valid ? [] : result.errors.map(error => error.path);
  };
  assert.ok((await refused(indicated.replace('blocks: inward', 'blocks: both'))).includes('ticketSources.1.linkTypes.0.blocks'));
  assert.ok((await refused(indicated.replace("id: '10500'", "id: 'Depends'"))).includes('ticketSources.1.linkTypes.0.id'));
  assert.ok((await refused(indicated.replace("id: '10501'", "id: '10500'"))).includes('ticketSources.1.linkTypes'));
  const second = jira
    .replace("projectId: '10010'", "projectId: '10011'")
    .replace(/routes:\n.*\n.*\n/, "routes:\n      - {componentId: '10031', repository: equipe/checkout-web}\n");
  assert.ok((await refused(`${indicated}${second}`)).includes('ticketSources.2.linkTypes'), 'two sources of one site disagree on the catalogue meaning');
});

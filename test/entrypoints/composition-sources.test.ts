import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration } from '../../src/entrypoints/configuration.js';
import { composeProductionAccess, type JiraSiteAccess } from '../../src/entrypoints/controller/composition.js';
import type { GitHubAccess } from '../../src/platform/github/index.js';
import type { JiraRequest } from '../../src/issue-tracker/index.js';
import { writeMigratedConfiguration } from './configuration.fixture.js';

// GitHub sources alone compose GitHub only, never opening a Jira credential nor creating
// a Jira client; a Jira source composes the Jira adapter beside it, selected by the Ticket's origin, with discovery of new Jira Tickets as configured.
const sentinel = 'SYNTHETIC-JIRA-TOKEN-0f6c';
const header = `models:
  builder: {provider: example, model: builder-model}
  standards: {provider: example, model: standards-model}
  spec: {provider: example, model: spec-model}
  triager: {provider: example, model: triager-model}
githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
sandboxes:
  - {adapter: lambda, concurrency: 1, schemaVersion: 1, awsProfile: factory-test-no-such-profile, installation: acme}
repositories:
  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}
  - {repository: equipe/payments-api, base: main, installationId: 456, workflows: false}
`;
const githubOnly = `schemaVersion: 4\n${header}ticketSources:
  - {tracker: github, repository: equipe/checkout-web, discover: true}
  - {tracker: github, repository: equipe/payments-api, discover: true}
`;
// One tracker per repository: GitHub feeds equipe/payments-api, the Jira project routes to equipe/checkout-web.
const withJira = `schemaVersion: 4\n${header}ticketSources:
  - {tracker: github, repository: equipe/payments-api, discover: true}
  - tracker: jira
    discover: true
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10022', repository: equipe/checkout-web}
`;

/** GitHub boundary that records every call and answers each read as unavailable (nothing reaches the network). */
function recordingGitHub() {
  const calls: string[] = [];
  const github = new Proxy({ appId: 123 } as unknown as GitHubAccess, {
    get(target, property) {
      if (property === 'appId') return 123;
      if (property === 'then') return undefined;
      return async (...args: unknown[]) => {
        calls.push(`${String(property)}:${JSON.stringify((args[0] as { repository?: string } | undefined)?.repository ?? null)}`);
        return { ok: false, observedAt: new Date().toISOString(), code: 'GITHUB_TRANSPORT_UNAVAILABLE', nextStep: 'synthetic' };
      };
    },
  });
  return { github, calls };
}

async function installation(yaml: string) {
  const root = await mkdtemp(join(tmpdir(), 'factory-composition-sources-'));
  await chmod(root, 0o700);
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'jira-token'), `${sentinel}\n`, { mode: 0o600 });
  await writeFile(join(root, 'credentials', 'observabilidade-token'), `${sentinel}\n`, { mode: 0o600 });
  await writeMigratedConfiguration(root, yaml);
  const configuration = (await readConfiguration(root)).configuration;
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) throw new Error('unreachable');
  return { root, effective: configuration.effective };
}

function recordingJira() {
  const sites: JiraSiteAccess[] = [];
  const requests: { siteId: string; request: JiraRequest; credential: string }[] = [];
  return {
    sites,
    requests,
    transport: (site: JiraSiteAccess) => {
      sites.push(site);
      return {
        request: async (request: JiraRequest) => {
          requests.push({ siteId: site.siteId, request, credential: await site.credential() });
          return { ok: false as const, code: 'SYNTHETIC_UNAVAILABLE', observedAt: new Date().toISOString(), nextStep: 'synthetic' };
        },
      };
    },
  };
}

const githubTicket = {
  tracker: 'github' as const,
  repository: 'equipe/payments-api',
  repositoryId: 73,
  issueId: 9001,
  nodeId: 'I_1',
  number: 1,
  url: 'https://github.com/equipe/payments-api/issues/1',
};
const jiraTicket = { tracker: 'jira' as const, siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };

test('GitHub sources alone compose GitHub only: GitHub calls are recorded, no Jira client is created and no Jira credential is read', async () => {
  const { root, effective } = await installation(githubOnly);
  try {
    const { github, calls } = recordingGitHub();
    const jira = recordingJira();
    const access = composeProductionAccess({ root, github, effective, jira: { transport: jira.transport } });
    assert.equal(access.trackers?.jira, undefined);
    assert.deepEqual(access.sources, [
      { tracker: 'github', repository: 'equipe/checkout-web', discover: true },
      { tracker: 'github', repository: 'equipe/payments-api', discover: true },
    ]);
    const observation = await access.tracker.readTicket(githubTicket);
    assert.equal(observation.kind, 'unavailable');
    assert.deepEqual(calls, ['read:"equipe/payments-api"'], 'the GitHub read went through the GitHub boundary');
    assert.deepEqual(jira.sites, []);
    assert.deepEqual(jira.requests, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a Jira source composes the Jira adapter beside GitHub, reads the token only on a Jira request and composes Jira discovery as configured', async () => {
  const { root, effective } = await installation(withJira);
  try {
    const { github, calls } = recordingGitHub();
    const jira = recordingJira();
    const access = composeProductionAccess({ root, github, effective, jira: { transport: jira.transport } });
    assert.deepEqual(
      access.sources,
      [
        { tracker: 'github', repository: 'equipe/payments-api', discover: true },
        {
          tracker: 'jira',
          siteId: 'site-A',
          url: 'https://equipe.atlassian.net',
          projectId: '10010',
          label: 'factory-ready',
          discover: true,
          routes: [{ componentId: '10022', repository: 'equipe/checkout-web' }],
          linkTypes: [],
        },
      ],
      'Jira discovery is composed as configured (ticket 10)',
    );
    assert.deepEqual(
      access.repositories.map(item => item.repository),
      ['equipe/checkout-web', 'equipe/payments-api'],
      'destinations are unchanged',
    );
    assert.ok(access.trackers?.jira);
    assert.equal(jira.sites.length, 0, 'no Jira client before a Jira request');

    // The origin selects the adapter: a Jira Ticket goes to the Jira transport only; a GitHub Ticket to GitHub only.
    await access.trackers.jira.readTicket(jiraTicket);
    assert.deepEqual(
      jira.sites.map(site => [site.siteId, site.url, site.email]),
      [['site-A', 'https://equipe.atlassian.net', 'fabrica@example.org']],
    );
    assert.deepEqual(
      jira.requests.map(item => [item.siteId, item.request.method, item.request.path]),
      [['site-A', 'GET', '/rest/api/3/issue/81017']],
    );
    assert.equal(jira.requests[0]?.credential, sentinel, 'positive control: the host reads the configured token file on a Jira request');
    assert.deepEqual(calls, []);
    await access.tracker.readTicket(githubTicket);
    assert.equal(jira.requests.length, 1);
    assert.deepEqual(calls, ['read:"equipe/payments-api"']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the Jira token file is refused when it is not a private regular file of this user', async () => {
  const { root, effective } = await installation(withJira);
  try {
    await chmod(join(root, 'credentials', 'jira-token'), 0o644);
    const jira = recordingJira();
    const access = composeProductionAccess({ root, github: recordingGitHub().github, effective, jira: { transport: jira.transport } });
    await assert.rejects(access.trackers!.jira!.readTicket(jiraTicket), /UNSAFE_CREDENTIAL_FILE/);
    assert.deepEqual(jira.requests, []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// The `triage` block reaches the Control only through `triageSources(effective)`.
const v4 = `schemaVersion: 4\n${header}ticketSources:
  - {tracker: github, repository: equipe/payments-api, discover: true, triage: {}}
  - tracker: jira
    discover: true
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10011'
    label: factory-ready
    routes:
      - {componentId: '10021', repository: equipe/checkout-web}
  - tracker: jira
    discover: true
    siteId: site-A
    url: https://equipe.atlassian.net
    email: fabrica@example.org
    tokenFile: credentials/jira-token
    projectId: '10010'
    label: factory-ready
    routes:
      - {componentId: '10022', repository: equipe/checkout-web}
    triage: {needsTriage: triar}
`;
async function triageInstallation(missing: ('rg' | 'bwrap')[]) {
  const root = await mkdtemp(join(tmpdir(), 'factory-composition-triage-'));
  await chmod(root, 0o700);
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'jira-token'), `${sentinel}\n`, { mode: 0o600 });
  await writeMigratedConfiguration(root, v4);
  const configuration = (await readConfiguration(root, { triageHost: async () => missing })).configuration;
  assert.equal(configuration.valid, true, JSON.stringify(configuration));
  if (!configuration.valid) throw new Error('unreachable');
  return { root, effective: configuration.effective };
}

test('a source with the triage block carries its labels to the Control; one without it carries none', async () => {
  const { root, effective } = await triageInstallation([]);
  try {
    const jira = recordingJira();
    const access = composeProductionAccess({ root, github: recordingGitHub().github, effective, jira: { transport: jira.transport } });
    assert.deepEqual(
      access.sources!.map(source => source.triage ?? null),
      [
        { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true },
        null,
        { needsTriage: 'triar', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true },
      ],
    );
    // The Jira adapter lists the source's needs-triage label as a configured listing of the same site and project.
    const listing = await access.trackers!.jira!.listCandidates({
      tracker: 'jira',
      siteId: 'site-A',
      url: 'https://equipe.atlassian.net',
      projectId: '10010',
      label: 'triar',
    });
    assert.equal(listing.kind === 'unavailable' && listing.code, 'SYNTHETIC_UNAVAILABLE', 'the request reached the site');
    assert.match(JSON.stringify(jira.requests[0]!.request.body), /labels = \\"triar\\"/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a Host lacking a Triage prerequisite keeps the block on the source, marked not available', async () => {
  const { root, effective } = await triageInstallation(['rg']);
  try {
    const access = composeProductionAccess({ root, github: recordingGitHub().github, effective, jira: { transport: recordingJira().transport } });
    assert.deepEqual(
      access.sources!.map(source => source.triage?.available ?? null),
      [false, null, false],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a repository carries the sources of its active MCP Profiles to the Control, resolved under the installation, and their ids; one without carries none', async () => {
  const yaml = githubOnly.replace(
    '  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false}',
    '  - {repository: equipe/checkout-web, base: main, installationId: 456, workflows: false, mcpProfiles: [erros, tudo]}',
  ).concat(`mcpServers:
  - {id: observabilidade, url: https://mcp.example.org/observabilidade, tokenFile: credentials/observabilidade-token}
mcpProfiles:
  - {id: erros, server: observabilidade, tools: [buscar_erros]}
  - {id: traces, server: observabilidade, tools: [consultar_trace]}
  - {id: tudo, server: observabilidade, tools: all}
`);
  const { root, effective } = await installation(yaml);
  try {
    const access = composeProductionAccess({ root, github: recordingGitHub().github, effective });
    const [checkout, payments] = access.repositories;
    assert.deepEqual(checkout!.mcp, {
      requestTimeoutMs: 60_000,
      startupTimeoutMs: 10_000,
      sources: [
        { server: 'observabilidade', url: 'https://mcp.example.org/observabilidade', tokenFile: join(root, 'credentials/observabilidade-token'), tools: 'all' },
      ],
    });
    assert.equal('mcp' in payments!, false, 'a repository without active Profiles reaches the Control as before');
    assert.deepEqual(checkout!.mcpProfiles, ['erros', 'tudo'], 'with the ids of the Profiles, for the record of each Execution');
    assert.equal('mcpProfiles' in payments!, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

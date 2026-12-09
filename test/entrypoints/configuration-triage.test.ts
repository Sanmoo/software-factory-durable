import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfiguration, triageSources } from '../../src/entrypoints/configuration.js';
import { doctor } from '../../src/entrypoints/doctor.js';
import { createInvestigationHostProbe, type InvestigationHostProbe } from '../../src/sandbox/index.js';
import { productionModelChecks, productionProfile } from '../../src/entrypoints/release.js';
import { writeCredentialFiles, writeMigratedConfiguration } from './configuration.fixture.js';

// Reading the Triage configuration with the Host probe: the schema refinements are in configuration-schema.test.ts and what the
// Host lacks, from the outcomes of its probes, in test/sandbox/investigation-prerequisite-rules.test.ts.
const base = `githubApp: {appId: 123, privateKeyFile: credentials/app.pem}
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
const v3 = ({
  triager = '  triager: {provider: example, model: triager-model}\n',
  sources = '  - {tracker: github, repository: equipe/payments-api, discover: true}\n',
  rest = '',
} = {}) => `schemaVersion: 4\n${base}models:\n${roles}${triager}ticketSources:\n${sources}${rest}`;
const capable: InvestigationHostProbe = async () => [];

async function read(yaml: string, triageHost: InvestigationHostProbe = capable) {
  const root = await mkdtemp(join(tmpdir(), 'factory-config-triage-'));
  try {
    await writeMigratedConfiguration(root, yaml);
    await writeCredentialFiles(root, 'jira-token');
    return await readConfiguration(root, { triageHost });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test('schema 4 without a triage block is valid and changes no source: Triage is off', async () => {
  let probed = false;
  const result = await read(v3(), async () => {
    probed = true;
    return ['bwrap'];
  });
  assert.equal(result.configuration.valid, true, JSON.stringify(result.configuration));
  if (!result.configuration.valid) return;
  const configuration = result.configuration.effective;
  assert.equal(configuration.schemaVersion, 5);
  assert.deepEqual(configuration.ticketSources, [{ tracker: 'github', repository: 'equipe/payments-api', discover: true }]);
  assert.deepEqual(configuration.triage, { status: 'off' });
  assert.deepEqual(triageSources(configuration), []);
  assert.equal(probed, false, 'a host that cannot triage is not even diagnosed when no source asks for Triage');
  assert.equal(
    result.checks.some(check => check.id.startsWith('triage')),
    false,
  );
});

test('models.triager is the release profile like every other role', () => {
  const supported = { provider: productionProfile.model.providerId, model: productionProfile.model.modelId };
  const models = { builder: supported, standards: supported, spec: supported };
  assert.deepEqual(
    productionModelChecks({ ...models, triager: { provider: 'example', model: 'other' } }).map(check => [check.id, check.status]),
    [
      ['worker-profile:builder', 'ok'],
      ['worker-profile:standards', 'ok'],
      ['worker-profile:spec', 'ok'],
      ['worker-profile:triager', 'blocked'],
    ],
  );
});

const mcp = `mcpServers:
  - {id: observabilidade, url: https://mcp.example.org/observabilidade, tokenFile: credentials/observabilidade-token}
  - {id: interno, url: http://mcp.internal:8080/mcp}
mcpProfiles:
  - {id: investigar-erros, server: observabilidade, tools: [buscar_erros, consultar_trace]}
  - {id: tudo, server: interno, tools: all}
`;

test('`factory doctor` checks the token file of a registered MCP server as a credential reference, without reading it', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-triage-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await chmod(root, 0o700);
  await writeMigratedConfiguration(root, v3({ rest: mcp }), { mode: 0o600 });
  const check = async () => (await doctor(root, { triageHost: capable })).checks.filter(item => item.id.startsWith('credential-file:mcpServers.'));
  // A token file the Factory definition cites and the installation lacks leaves the configuration invalid.
  assert.deepEqual((await doctor(root, { triageHost: capable })).configuration, {
    valid: false,
    errors: [{ file: 'factory.yaml', code: 'CREDENTIAL_FILE_MISSING', path: 'mcpServers.0.tokenFile' }],
  });
  await mkdir(join(root, 'credentials'), { mode: 0o700 });
  await writeFile(join(root, 'credentials', 'observabilidade-token'), 'x', { mode: 0o644 });
  // Only the server that names a token file is checked.
  assert.deepEqual(
    (await check()).map(item => [item.id, item.status]),
    [['credential-file:mcpServers.observabilidade', 'blocked']],
    'a token file others can read is refused',
  );
  await chmod(join(root, 'credentials', 'observabilidade-token'), 0o600);
  assert.equal((await check())[0]?.status, 'ok');
});

const triaged = v3({ sources: '  - {tracker: github, repository: equipe/payments-api, discover: true, triage: {}}\n' });

/** A private PATH holding only the named executables, each a script that answers any invocation with `exit`. */
async function privatePath(t: { after(fn: () => Promise<void>): void }, tools: Record<string, number>) {
  const directory = await mkdtemp(join(tmpdir(), 'factory-triage-path-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const [name, exit] of Object.entries(tools)) {
    await writeFile(join(directory, name), `#!/bin/sh\nexit ${exit}\n`);
    await chmod(join(directory, name), 0o700);
  }
  return createInvestigationHostProbe({ environment: { PATH: directory } });
}
const everyTool = { bwrap: 0, systemctl: 0, git: 0, rg: 0 };

test('with every prerequisite on the private PATH the triage block turns on, only in the sources that carry it', async t => {
  const result = await read(`${triaged}${jiraSource()}`, await privatePath(t, everyTool));
  assert.equal(result.configuration.valid, true, JSON.stringify(result.configuration));
  if (!result.configuration.valid) return;
  assert.deepEqual(result.configuration.effective.triage, { status: 'on' });
  assert.deepEqual(
    triageSources(result.configuration.effective).map(source => source.tracker),
    ['github'],
  );
  assert.equal(result.checks.find(check => check.id === 'triage:prerequisites')?.status, 'ok');
});

test('a Host lacking prerequisites keeps the installation valid with Triage off, and the diagnostic names what is missing', async t => {
  const result = await read(triaged, createInvestigationHostProbe({ environment: { PATH: join(tmpdir(), 'factory-triage-absent-path') } }));
  // The installation stays valid: Works are admitted as before; only Triage stays off.
  assert.equal(result.configuration.valid, true, JSON.stringify(result.configuration));
  if (!result.configuration.valid) return;
  const missing = ['bwrap', 'systemd-user', 'git', 'rg'];
  assert.deepEqual(result.configuration.effective.triage, { status: 'unavailable', missing });
  assert.deepEqual(triageSources(result.configuration.effective), [], 'no source starts a Triage');
  assert.notEqual(result.configuration.effective.ticketSources[0]!.triage, undefined, 'the configured block stays readable');
  const check = result.checks.find(item => item.id === 'triage:prerequisites');
  assert.equal(check?.status, 'blocked');
  assert.match(check!.message, /^Triage is off.*lacks bwrap, systemd-user, git, rg\./);
  // A bwrap that runs but cannot confine lacks only the namespaces: a failed tool is present, an absent one is not.
  const directory = await mkdtemp(join(tmpdir(), 'factory-triage-path-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const name of ['systemctl', 'git', 'rg']) await writeFile(join(directory, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await writeFile(join(directory, 'bwrap'), '#!/bin/sh\n[ "$1" = --version ] && exit 0\nexit 1\n', { mode: 0o700 });
  const noNamespaces = await read(triaged, createInvestigationHostProbe({ environment: { PATH: directory } }));
  assert.deepEqual(noNamespaces.configuration.valid && noNamespaces.configuration.effective.triage, {
    status: 'unavailable',
    missing: ['unprivileged-namespaces'],
  });
});

test('`factory doctor` reports the missing prerequisite and writes nothing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-triage-doctor-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeMigratedConfiguration(root, triaged, { mode: 0o600 });
  const report = await doctor(root, { triageHost: async () => ['systemd-user', 'rg'] });
  assert.equal(report.configuration.valid, true);
  assert.deepEqual(report.configuration.valid && report.configuration.effective.triage, { status: 'unavailable', missing: ['systemd-user', 'rg'] });
  const check = report.checks.find(item => item.id === 'triage:prerequisites');
  assert.deepEqual([check?.status, report.code], ['blocked', 'PREREQUISITES_MISSING']);
  assert.match(check!.message, /lacks systemd-user, rg\b/);
  assert.deepEqual(await readdir(root), ['config.yaml', 'factory.yaml']);
});

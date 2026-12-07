// node --test proof/621-read-parity/apply-config.test.mjs (precisa do node_modules do checkout: importa `yaml`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, stat, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { execFile } from 'node:child_process';
import { applyConfig } from './apply-config.mjs';

const snippet = join(dirname(fileURLToPath(import.meta.url)), 'config-snippet.yaml');
const base = `# comentário do operador: fica
schemaVersion: 4
triager: { capacity: 1 }
repositories:
  - repository: Other/repo
    base: main
  - repository: Sanmoo/factory-triage-proof-jira
    base: main # a base do fixture
ticketSources:
  - tracker: jira
    url: https://sanmoocs.atlassian.net
    tokenFile: credentials/jira-token
`;

async function setup(t, config = base) {
  const dir = await mkdtemp(join(tmpdir(), 'apply-621-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'config.yaml'), config, { mode: 0o600 });
  await mkdir(join(dir, 'state'), { mode: 0o700 });
  return { config: join(dir, 'config.yaml'), state: join(dir, 'state') };
}

test('adds the server, the Profile and the two activations, keeps comments, and records what changed', async t => {
  const { config, state } = await setup(t);
  const change = await applyConfig(config, snippet, state);
  const text = await readFile(config, 'utf8');
  assert.ok(text.includes('# comentário do operador: fica') && text.includes('# a base do fixture'));
  const after = parse(text);
  assert.equal(after.mcpServers[0].id, 'atlassian');
  assert.equal(after.mcpServers[0].tokenFile, 'credentials/atlassian-mcp-token');
  assert.deepEqual(
    after.mcpProfiles.map(profile => profile.id),
    ['jira-leitura'],
  );
  assert.deepEqual(after.triager, { capacity: 1, mcpProfiles: ['jira-leitura'] });
  assert.equal(after.repositories[0].mcpProfiles, undefined);
  assert.deepEqual(after.repositories[1].mcpProfiles, ['jira-leitura']);
  assert.deepEqual(change, {
    changedPaths: ['mcpServers', 'mcpProfiles', 'triager.mcpProfiles', 'repositories[Sanmoo/factory-triage-proof-jira].mcpProfiles'],
    ticketSourcesUnchanged: true,
    backup: join(state, 'config.before-621.yaml'),
  });
  assert.equal(await readFile(join(state, 'config.before-621.yaml'), 'utf8'), base);
  assert.deepEqual(JSON.parse(await readFile(join(state, 'config-change.json'), 'utf8')), change);
  assert.equal((await stat(config)).mode & 0o777, 0o600);
});

test('a config already carrying the server is refused untouched', async t => {
  const { config, state } = await setup(t, `${base}mcpServers:\n  - { id: atlassian, url: https://x.example }\n`);
  await assert.rejects(applyConfig(config, snippet, state), /MCP_SERVER_ALREADY_REGISTERED/);
  assert.equal(await readFile(config, 'utf8'), `${base}mcpServers:\n  - { id: atlassian, url: https://x.example }\n`);
});

test('a config without the fixture repository is refused untouched', async t => {
  const { config, state } = await setup(t, base.replace('Sanmoo/factory-triage-proof-jira', 'Other/two'));
  await assert.rejects(applyConfig(config, snippet, state), /FIXTURE_REPOSITORY_ABSENT/);
});

test('the command line reports only its own codes: a foreign error message (here with a path) never reaches the output', async t => {
  const { state } = await setup(t);
  const script = join(dirname(fileURLToPath(import.meta.url)), 'apply-config.mjs');
  const stdout = await new Promise(resolve =>
    execFile(process.execPath, [script, join(state, 'SECRET-PATH', 'config.yaml'), snippet, state], (_error, out) => resolve(out)),
  );
  assert.deepEqual(JSON.parse(stdout), { ok: false, code: 'APPLY_CONFIG_FAILED' });
});

// node --test proof/621-read-parity/canary-scan.test.mjs (sem modelo, sem credencial real: agulhas sintéticas).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, symlink, readFile, stat } from 'node:fs/promises';
import { gzipSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanCanary } from './canary-scan.mjs';

const KEY = 'ATSyntheticKey-0123456789abcdef_XYZ=';
const JIRA = 'SyntheticJiraToken9876543210fedcba';

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'canary-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'credentials'));
  await writeFile(join(dir, 'credentials', 'mcp-key'), `${KEY}\n`, { mode: 0o600 });
  await writeFile(join(dir, 'credentials', 'jira-token'), `${JIRA}\n`, { mode: 0o600 });
  await mkdir(join(dir, 'data', 'w1', 'evidence'), { recursive: true });
  await writeFile(join(dir, 'data', 'w1', 'log.jsonl'), '{"tool":"mcp__atlassian__getJiraIssue","args":{"issueIdOrKey":"TRIAGE-7"}}\n');
  await mkdir(join(dir, 'cli'));
  await writeFile(join(dir, 'cli', 'logs.txt'), 'prompt and logs without secrets\n');
  await writeFile(join(dir, 'clean.json'), '{"cards":[]}\n');
  const manifest = {
    needles: [
      { id: 'mcp-key', file: join(dir, 'credentials', 'mcp-key') },
      { id: 'jira-token', file: join(dir, 'credentials', 'jira-token') },
    ],
    surfaces: [
      { id: 'oracle-mcp-key', kind: 'positive-oracle', needle: 'mcp-key', paths: [join(dir, 'credentials', 'mcp-key')] },
      { id: 'oracle-jira-token', kind: 'positive-oracle', needle: 'jira-token', paths: [join(dir, 'credentials', 'jira-token')] },
      { id: 'oracle-negative', kind: 'negative-oracle', paths: [join(dir, 'clean.json')] },
      { id: 'installation-records', kind: 'expected', paths: [join(dir, 'data')] },
      { id: 'prompts-and-logs', kind: 'expected', paths: [join(dir, 'cli')] },
    ],
  };
  return { dir, manifest };
}
const surface = (report, id) => report.surfaces.find(item => item.id === id);
const codes = report => report.failures.map(failure => `${failure.code}:${failure.surface ?? failure.needle ?? ''}`).sort();

test('clean surfaces with both oracles passing: ok, each needle absent, and each oracle names the source it found', async t => {
  const { manifest } = await fixture(t);
  const report = await scanCanary(manifest);
  assert.deepEqual(report.failures, []);
  assert.equal(report.ok, true);
  assert.deepEqual(report.needles, [
    { id: 'mcp-key', verdict: 'absent' },
    { id: 'jira-token', verdict: 'absent' },
  ]);
  assert.deepEqual(surface(report, 'oracle-mcp-key').matches, { 'mcp-key': ['mcp-key'] });
  assert.deepEqual(surface(report, 'oracle-jira-token').matches, { 'jira-token': ['jira-token'] });
  assert.equal(surface(report, 'installation-records').files, 1);
  assert.equal(surface(report, 'installation-records').found, true);
});

test('the report never carries the value of a needle', async t => {
  const { dir, manifest } = await fixture(t);
  await writeFile(join(dir, 'data', 'w1', 'leak.txt'), `Authorization: Bearer ${KEY}`);
  const text = JSON.stringify(await scanCanary(manifest));
  assert.ok(!text.includes(KEY) && !text.includes(JIRA));
});

test('a needle in an expected surface is found, named by file, and makes that needle present', async t => {
  const { dir, manifest } = await fixture(t);
  await writeFile(join(dir, 'data', 'w1', 'evidence', 'pr.md'), `body ${KEY} tail`);
  const report = await scanCanary(manifest);
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report), ['NEEDLE_FOUND:installation-records']);
  assert.deepEqual(surface(report, 'installation-records').matches, { 'mcp-key': ['w1/evidence/pr.md'] });
  assert.deepEqual(report.needles, [
    { id: 'mcp-key', verdict: 'present' },
    { id: 'jira-token', verdict: 'absent' },
  ]);
});

test('a needle split across read chunks, gzip-compressed or URL-encoded is still found', async t => {
  const { dir, manifest } = await fixture(t);
  await writeFile(join(dir, 'data', 'big.log'), Buffer.concat([Buffer.alloc(65536 - 5, 'a'), Buffer.from(JIRA)]));
  await writeFile(join(dir, 'cli', 'session.jsonl.gz'), gzipSync(`{"text":"${KEY}"}`));
  await writeFile(join(dir, 'cli', 'url.txt'), `?token=${encodeURIComponent(KEY)}`);
  const report = await scanCanary(manifest);
  assert.deepEqual(surface(report, 'installation-records').matches, { 'jira-token': ['big.log'] });
  assert.deepEqual(surface(report, 'prompts-and-logs').matches, { 'mcp-key': ['session.jsonl.gz', 'url.txt'] });
});

test('a needle inside a SQLite database cell is found', async t => {
  const { dir, manifest } = await fixture(t);
  const db = new DatabaseSync(join(dir, 'data', 'control.db'));
  db.exec('CREATE TABLE docs (id INTEGER PRIMARY KEY, body TEXT)');
  // Long enough to spill into overflow pages; with this tail the key straddles a page header and its raw bytes are split.
  db.prepare('INSERT INTO docs (body) VALUES (?)').run(`${'x'.repeat(9000)}${KEY}${'y'.repeat(4059)}`);
  db.close();
  assert.ok(!(await readFile(join(dir, 'data', 'control.db'))).includes(KEY), 'precondition: the raw bytes do not hold the key whole');
  const report = await scanCanary(manifest);
  assert.deepEqual(surface(report, 'installation-records').matches, { 'mcp-key': ['control.db'] });
});

test('an expected surface that is missing or empty fails and leaves the needles inconclusive', async t => {
  const { dir, manifest } = await fixture(t);
  await rm(join(dir, 'cli'), { recursive: true });
  await mkdir(join(dir, 'cli'));
  manifest.surfaces.push({ id: 'pull-requests', kind: 'expected', paths: [join(dir, 'nowhere')] });
  const report = await scanCanary(manifest);
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report), ['SURFACE_MISSING:prompts-and-logs', 'SURFACE_MISSING:pull-requests']);
  assert.deepEqual(
    report.needles.map(needle => needle.verdict),
    ['inconclusive', 'inconclusive'],
  );
});

test('a positive oracle that does not hold its needle fails, and so does a needle without an oracle', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.surfaces[0].paths = [join(dir, 'clean.json')];
  manifest.surfaces.splice(1, 1);
  const report = await scanCanary(manifest);
  assert.equal(report.ok, false);
  assert.deepEqual(codes(report), ['ORACLE_MISSED:oracle-mcp-key', 'ORACLE_NOT_DECLARED:jira-token']);
  assert.deepEqual(
    report.needles.map(needle => needle.verdict),
    ['inconclusive', 'inconclusive'],
  );
});

test('a positive oracle that finds another needle than its own does not count', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.surfaces[0].paths = [join(dir, 'credentials', 'jira-token')];
  const report = await scanCanary(manifest);
  assert.deepEqual(codes(report), ['NEEDLE_FOUND:oracle-mcp-key', 'ORACLE_MISSED:oracle-mcp-key']);
});

test('a hit in the negative oracle fails it', async t => {
  const { dir, manifest } = await fixture(t);
  await writeFile(join(dir, 'clean.json'), JSON.stringify({ k: KEY }));
  const report = await scanCanary(manifest);
  assert.deepEqual(codes(report), ['NEGATIVE_ORACLE_HIT:oracle-negative']);
});

test('excluded paths are not read; symlinks are not followed; unreadable or opaque files make the surface incomplete', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.surfaces.push({ id: 'root', kind: 'expected', paths: [dir], exclude: [join(dir, 'credentials'), join(dir, 'clean.json')] });
  await symlink(join(dir, 'credentials', 'mcp-key'), join(dir, 'data', 'link'));
  let report = await scanCanary(manifest);
  assert.deepEqual(report.failures, []);
  assert.equal(surface(report, 'root').symlinks, 1);
  await writeFile(join(dir, 'data', 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]));
  report = await scanCanary(manifest);
  assert.deepEqual(codes(report), ['SURFACE_INCOMPLETE:installation-records', 'SURFACE_INCOMPLETE:root']);
  assert.deepEqual(surface(report, 'root').opaque, ['data/archive.zip']);
  assert.deepEqual(
    report.needles.map(needle => needle.verdict),
    ['inconclusive', 'inconclusive'],
  );
});

test('a needle too short to be a credential, or unreadable, is refused', async t => {
  const { dir, manifest } = await fixture(t);
  await writeFile(join(dir, 'credentials', 'jira-token'), 'short\n');
  manifest.needles[0].file = join(dir, 'credentials', 'absent');
  const report = await scanCanary(manifest);
  assert.equal(report.ok, false);
  assert.deepEqual(
    report.failures.filter(failure => failure.code.startsWith('NEEDLE_')).map(failure => `${failure.code}:${failure.needle}`),
    ['NEEDLE_UNREADABLE:mcp-key', 'NEEDLE_INVALID:jira-token'],
  );
});

const b64 = text => Buffer.from(text).toString('base64');

test('a needle in base64 is found at each of the three alignments, and as Basic base64(email:token) when the email is known', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.needles[1].email = 'factory@example.com';
  for (const k of [0, 1, 2]) await writeFile(join(dir, 'cli', `b64-${k}.txt`), `payload=${b64(`${'p'.repeat(k)}${KEY}q`)}\n`);
  await writeFile(join(dir, 'cli', 'basic.txt'), `Authorization: Basic ${b64(`factory@example.com:${JIRA}`)}\n`);
  const report = await scanCanary(manifest);
  assert.deepEqual(surface(report, 'prompts-and-logs').matches, {
    'mcp-key': ['b64-0.txt', 'b64-1.txt', 'b64-2.txt'],
    'jira-token': ['basic.txt'],
  });
  assert.ok(!JSON.stringify(report).includes(b64(KEY).slice(0, 20)), 'the report carries no encoded form either');
});

test('a planted positive oracle puts the needle in a gzip log and in a SQLite store, names both, and removes them after the scan', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.needles[1].email = 'factory@example.com';
  manifest.surfaces[0] = { id: 'oracle-mcp-key', kind: 'positive-oracle', needle: 'mcp-key', plant: join(dir, 'oracle-mcp-key') };
  manifest.surfaces[1] = { id: 'oracle-jira-token', kind: 'positive-oracle', needle: 'jira-token', plant: join(dir, 'oracle-jira-token') };
  const report = await scanCanary(manifest);
  assert.deepEqual(report.failures, []);
  assert.deepEqual(surface(report, 'oracle-mcp-key').matches, { 'mcp-key': ['app.log.gz', 'store.sqlite'] });
  assert.deepEqual(surface(report, 'oracle-jira-token').matches, { 'jira-token': ['app.log.gz', 'store.sqlite'] });
  for (const id of ['oracle-mcp-key', 'oracle-jira-token'])
    assert.equal(
      await stat(join(dir, id)).then(
        () => true,
        () => false,
      ),
      false,
      `${id}: no planted copy is left`,
    );
});

test('every source of a positive oracle must hold its needle: one that does not is named', async t => {
  const { dir, manifest } = await fixture(t);
  manifest.surfaces[0].paths.push(join(dir, 'clean.json'));
  const report = await scanCanary(manifest);
  assert.deepEqual(report.failures, [{ code: 'ORACLE_MISSED', surface: 'oracle-mcp-key', needle: 'mcp-key', sources: ['clean.json'] }]);
  assert.equal(report.needles[0].verdict, 'inconclusive');
});

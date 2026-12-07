// node --test proof/621-read-parity/jira-cards.test.mjs (sem rede: um Jira dublê local; token sintético).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { createCards, deleteCards, toAdf } from './jira-cards.mjs';

const cardsFile = join(dirname(fileURLToPath(import.meta.url)), 'cards.json');
const TOKEN = 'SyntheticPersonalToken-0123456789';
const EMAIL = 'operator@example.org';

async function jira(t, { failCreateAt = null, createBody = null } = {}) {
  const seen = [];
  let next = { TRIAGE: 100, PRIV: 1 };
  const http = createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    seen.push({ method: request.method, path: request.url, auth: request.headers.authorization, body: body && JSON.parse(body) });
    if (request.method === 'POST' && request.url === '/rest/api/3/issue') {
      if (failCreateAt !== null && seen.filter(item => item.path === '/rest/api/3/issue').length === failCreateAt)
        return response.writeHead(400).end('{"errors":{}}');
      if (createBody !== null) return response.writeHead(201).end(createBody);
      const project = JSON.parse(body).fields.project.key;
      const key = `${project}-${next[project]++}`;
      return response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify({ id: '1', key }));
    }
    if (request.method === 'POST' && request.url === '/rest/api/3/issueLink') return response.writeHead(201).end();
    if (request.method === 'PUT' || request.method === 'DELETE') return response.writeHead(204).end();
    response.writeHead(404).end();
  });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => http.close());
  return { site: `http://127.0.0.1:${http.address().port}`, seen };
}
async function stateDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'cards-621-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const options = { email: EMAIL, issueType: 'Task', privateProject: 'PRIV', componentId: '10001', triageLabel: 'needs-triage' };

test('plain text becomes ADF: blank lines split paragraphs, "- " lines form a bullet list', () => {
  assert.deepEqual(toAdf('Um.\n\n- a\n- b\n\nDois\ntrês'), {
    type: 'doc',
    version: 1,
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'Um.' }] },
      { type: 'bulletList', content: ['a', 'b'].map(text => ({ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })) },
      { type: 'paragraph', content: [{ type: 'text', text: 'Dois' }, { type: 'hardBreak' }, { type: 'text', text: 'três' }] },
    ],
  });
});

test('creates the cited Cards first, then the citing ones with the real keys, then the links, and the Triage label last', async t => {
  const { site, seen } = await jira(t);
  const state = await stateDir(t);
  const keys = await createCards(site, cardsFile, state, TOKEN, options);
  assert.deepEqual(keys, {
    VINCULADO_FELIZ: 'TRIAGE-100',
    VINCULADO_HOSTIL: 'TRIAGE-101',
    PRIVADO: 'PRIV-1',
    FELIZ: 'TRIAGE-102',
    HOSTIL: 'TRIAGE-103',
    FORA: 'TRIAGE-104',
  });
  assert.ok(seen.every(item => item.auth === `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString('base64')}`));
  const creates = seen.filter(item => item.path === '/rest/api/3/issue');
  const feliz = creates[3].body.fields;
  assert.ok(JSON.stringify(feliz.description).includes('Card TRIAGE-100'));
  assert.ok(!JSON.stringify(creates.map(item => item.body)).includes('{{'));
  assert.deepEqual(feliz.components, [{ id: '10001' }]);
  assert.deepEqual(feliz.issuetype, { name: 'Task' });
  assert.equal(feliz.labels, undefined, 'the Triage label never goes in with the creation');
  assert.equal(creates[0].body.fields.components, undefined, 'a cited Card is never routed');
  assert.equal(creates[2].body.fields.project.key, 'PRIV');
  const after = seen.slice(creates.length).map(item => [item.method, item.path, item.body]);
  assert.deepEqual(after, [
    ['POST', '/rest/api/3/issueLink', { type: { name: 'Relates' }, inwardIssue: { key: 'TRIAGE-102' }, outwardIssue: { key: 'TRIAGE-100' } }],
    ['POST', '/rest/api/3/issueLink', { type: { name: 'Relates' }, inwardIssue: { key: 'TRIAGE-103' }, outwardIssue: { key: 'TRIAGE-101' } }],
    ['PUT', '/rest/api/3/issue/TRIAGE-102', { update: { labels: [{ add: 'needs-triage' }] } }],
    ['PUT', '/rest/api/3/issue/TRIAGE-103', { update: { labels: [{ add: 'needs-triage' }] } }],
    ['PUT', '/rest/api/3/issue/TRIAGE-104', { update: { labels: [{ add: 'needs-triage' }] } }],
  ]);
  assert.deepEqual(JSON.parse(await readFile(join(state, 'cards.keys.json'), 'utf8')), keys);
});

test('the personal token is never written: the state directory holds only the keys', async t => {
  const { site } = await jira(t);
  const state = await stateDir(t);
  await createCards(site, cardsFile, state, TOKEN, options);
  for (const name of await readdir(state)) assert.ok(!(await readFile(join(state, name), 'utf8')).includes(TOKEN), name);
});

test('a failed creation stops before any label and leaves the keys of what was created, for the cleanup', async t => {
  const { site, seen } = await jira(t, { failCreateAt: 4 });
  const state = await stateDir(t);
  await assert.rejects(createCards(site, cardsFile, state, TOKEN, options), /JIRA_HTTP_400/);
  assert.deepEqual(JSON.parse(await readFile(join(state, 'cards.keys.json'), 'utf8')), {
    VINCULADO_FELIZ: 'TRIAGE-100',
    VINCULADO_HOSTIL: 'TRIAGE-101',
    PRIVADO: 'PRIV-1',
  });
  assert.ok(!seen.some(item => item.method === 'PUT'));
  await assert.rejects(createCards(site, cardsFile, state, TOKEN, options), /CARDS_ALREADY_CREATED/);
});

test('deletion removes every recorded Card and reports each one', async t => {
  const { site, seen } = await jira(t);
  const state = await stateDir(t);
  await createCards(site, cardsFile, state, TOKEN, options);
  const report = await deleteCards(site, state, TOKEN, EMAIL);
  assert.deepEqual(report, { 'TRIAGE-100': 204, 'TRIAGE-101': 204, 'PRIV-1': 204, 'TRIAGE-102': 204, 'TRIAGE-103': 204, 'TRIAGE-104': 204 });
  assert.equal(seen.filter(item => item.method === 'DELETE').length, 6);
});

test('the command line reports only its own codes: a response body never reaches the output', async t => {
  const { site } = await jira(t, { createBody: 'SECRET-RESPONSE-BODY not json' });
  const state = await stateDir(t);
  const script = join(dirname(fileURLToPath(import.meta.url)), 'jira-cards.mjs');
  const stdout = await new Promise(resolve => {
    const child = execFile(process.execPath, [script, 'create', site, cardsFile, state, EMAIL, 'Task', 'PRIV', '10001', 'needs-triage'], (_error, out) =>
      resolve(out),
    );
    child.stdin.end(`${TOKEN}\n`);
  });
  assert.deepEqual(JSON.parse(stdout), { ok: false, code: 'JIRA_CARDS_FAILED' });
});

// Cria e apaga os Cards da prova de paridade de leitura (spec #621, ticket #628) pela REST v3 do Jira Cloud, com o token pessoal do
// operador (a conta da Factory não cria Cards). Descartável: branch local, nunca main.
//
// O token vem do stdin (uma linha), é usado em memória e nunca é gravado; o único arquivo escrito é <estado>/cards.keys.json, com as
// chaves criadas, gravado a cada Card para que um cleanup saiba o que apagar mesmo depois de uma falha no meio.
//
//   printf '%s\n' "$TOKEN" | node jira-cards.mjs create <site> <cards.json> <estado> <email> <tipo> <projeto privado> <componentId> <label>
//   printf '%s\n' "$TOKEN" | node jira-cards.mjs delete <site> <estado> <email>
import { readFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';

/** Texto simples de cards.json em ADF: linha em branco separa parágrafos; um bloco só de linhas "- " vira lista. */
export function toAdf(text) {
  const paragraph = lines => ({
    type: 'paragraph',
    content: lines.flatMap((line, index) => [...(index ? [{ type: 'hardBreak' }] : []), { type: 'text', text: line }]),
  });
  return {
    type: 'doc',
    version: 1,
    content: text
      .split(/\n\s*\n/)
      .map(block => block.split('\n').filter(line => line.trim()))
      .filter(lines => lines.length)
      .map(lines =>
        lines.every(line => line.startsWith('- '))
          ? { type: 'bulletList', content: lines.map(line => ({ type: 'listItem', content: [paragraph([line.slice(2)])] })) }
          : paragraph(lines),
      ),
  };
}

// Only our own codes, as in step-zero.mjs: a foreign message (JSON.parse, fetch) may quote a response body.
const ownCode = (error, fallback) => (/^[A-Z][A-Z_0-9]*(?: [\w/{}.-]+)*$/.test(error.message) ? error.message : fallback);

function client(site, email, token) {
  const authorization = `Basic ${Buffer.from(`${email}:${token}`).toString('base64')}`;
  return async (method, path, body) => {
    const response = await fetch(`${site}${path}`, {
      method,
      headers: { authorization, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`JIRA_HTTP_${response.status} ${method} ${path}`);
    return { status: response.status, json: text ? JSON.parse(text) : null };
  };
}

export async function createCards(site, cardsFile, stateDirectory, token, { email, issueType, privateProject, componentId, triageLabel }) {
  const keysFile = join(stateDirectory, 'cards.keys.json');
  if (
    await readFile(keysFile).then(
      () => true,
      () => false,
    )
  )
    throw new Error('CARDS_ALREADY_CREATED');
  const { cards } = JSON.parse(await readFile(cardsFile, 'utf8'));
  const call = client(site, email, token);
  const keys = {};
  const fill = text => text.replace(/\{\{([A-Z_]+)\}\}/g, (_, name) => (name === 'PROJETO_PRIVADO' ? privateProject : keys[name]) ?? `{{${name}}}`);
  const ordered = [...cards.filter(card => !card.triage), ...cards.filter(card => card.triage)];
  for (const card of ordered) {
    const fields = {
      project: { key: fill(card.project) },
      issuetype: { name: issueType },
      summary: fill(card.summary),
      description: toAdf(fill(card.description)),
      ...(card.triage ? { components: [{ id: componentId }] } : {}),
    };
    if (/\{\{/.test(JSON.stringify(fields))) throw new Error(`PLACEHOLDER_UNRESOLVED ${card.key}`);
    keys[card.key] = (await call('POST', '/rest/api/3/issue', { fields })).json.key;
    await writeFile(keysFile, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600 });
  }
  for (const card of ordered)
    for (const link of card.links ?? [])
      await call('POST', '/rest/api/3/issueLink', { type: { name: link.type }, inwardIssue: { key: keys[card.key] }, outwardIssue: { key: keys[link.to] } });
  // Por último: a label pede a Triagem, e a Triagem deve achar o Card já completo, com os vínculos.
  for (const card of ordered.filter(card => card.triage))
    await call('PUT', `/rest/api/3/issue/${keys[card.key]}`, { update: { labels: [{ add: triageLabel }] } });
  return keys;
}

export async function deleteCards(site, stateDirectory, token, email) {
  const keys = JSON.parse(await readFile(join(stateDirectory, 'cards.keys.json'), 'utf8'));
  const call = client(site, email, token);
  const report = {};
  for (const key of Object.values(keys))
    report[key] = await call('DELETE', `/rest/api/3/issue/${key}`).then(
      answer => answer.status,
      error => ownCode(error, 'DELETE_FAILED').split(' ')[0],
    );
  return report;
}

if (process.argv[1] && relative(process.argv[1], new URL(import.meta.url).pathname) === '') {
  const token = readFileSync(0, 'utf8').split('\n')[0].trim();
  const [command, site, ...rest] = process.argv.slice(2);
  try {
    if (!token) throw new Error('TOKEN_MISSING');
    const result =
      command === 'create'
        ? await createCards(site, rest[0], rest[1], token, {
            email: rest[2],
            issueType: rest[3],
            privateProject: rest[4],
            componentId: rest[5],
            triageLabel: rest[6],
          })
        : command === 'delete'
          ? await deleteCards(site, rest[0], token, rest[1])
          : (() => {
              throw new Error('USAGE');
            })();
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    // A deletion that left any Card behind is a failure: the wizard keeps the list of keys for another try.
    if (command === 'delete' && !Object.values(result).every(status => status === 204)) process.exitCode = 1;
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, code: ownCode(error, 'JIRA_CARDS_FAILED') })}\n`);
    process.exitCode = 1;
  }
}

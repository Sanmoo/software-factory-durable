// Aplica o trecho da #627 (config-snippet.yaml) ao config.yaml da Instalação de prova (spec #621, ticket #628). Descartável.
// Edita o documento YAML (mantém os comentários do operador), guarda a cópia de antes e registra o que mudou, para o critério
// access-unchanged. Recusa sem tocar em nada se o servidor já está cadastrado ou se o repositório de fixture não está no config.
//
//   node apply-config.mjs <config.yaml> <config-snippet.yaml> <diretório de estado da prova>   (importa `yaml` do checkout)
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { parseDocument, YAMLSeq } from 'yaml';

const load = text => parseDocument(text, { uniqueKeys: true });

export async function applyConfig(configFile, snippetFile, stateDirectory) {
  const original = await readFile(configFile, 'utf8');
  const doc = load(original);
  if (doc.errors.length) throw new Error('CONFIG_UNREADABLE');
  const before = doc.toJS();
  const snippet = load(await readFile(snippetFile, 'utf8')).toJS();
  const ids = key => (before[key] ?? []).map(item => item.id);
  for (const server of snippet.mcpServers) if (ids('mcpServers').includes(server.id)) throw new Error('MCP_SERVER_ALREADY_REGISTERED');
  for (const profile of snippet.mcpProfiles) if (ids('mcpProfiles').includes(profile.id)) throw new Error('MCP_PROFILE_ALREADY_REGISTERED');
  const indexes = snippet.repositories.map(wanted =>
    (before.repositories ?? []).findIndex(entry => entry.repository.toLowerCase() === wanted.repository.toLowerCase()),
  );
  if (indexes.includes(-1)) throw new Error('FIXTURE_REPOSITORY_ABSENT');

  for (const key of ['mcpServers', 'mcpProfiles']) {
    if (!doc.has(key)) doc.set(key, new YAMLSeq());
    for (const item of snippet[key]) doc.addIn([key], doc.createNode(item));
  }
  if (!doc.has('triager')) doc.set('triager', doc.createNode({}));
  doc.setIn(['triager', 'mcpProfiles'], doc.createNode([...new Set([...(before.triager?.mcpProfiles ?? []), ...snippet.triager.mcpProfiles])], { flow: true }));
  snippet.repositories.forEach((wanted, index) => {
    const current = before.repositories[indexes[index]].mcpProfiles ?? [];
    doc.setIn(['repositories', indexes[index], 'mcpProfiles'], doc.createNode([...new Set([...current, ...wanted.mcpProfiles])], { flow: true }));
  });

  const after = doc.toJS();
  const changedPaths = [
    ...['mcpServers', 'mcpProfiles'].filter(key => !isDeepStrictEqual(before[key], after[key])),
    ...(isDeepStrictEqual(before.triager?.mcpProfiles, after.triager.mcpProfiles) ? [] : ['triager.mcpProfiles']),
    ...after.repositories.flatMap((entry, index) =>
      isDeepStrictEqual(before.repositories[index].mcpProfiles, entry.mcpProfiles) ? [] : [`repositories[${entry.repository}].mcpProfiles`],
    ),
  ];
  const backup = join(stateDirectory, 'config.before-621.yaml');
  const change = { changedPaths, ticketSourcesUnchanged: isDeepStrictEqual(before.ticketSources, after.ticketSources), backup };
  await writeFile(backup, original, { mode: 0o600, flag: 'wx' });
  await writeFile(join(stateDirectory, 'config-change.json'), `${JSON.stringify(change, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  const temporary = `${configFile}.proof-621-${process.pid}`;
  await writeFile(temporary, String(doc), { mode: 0o600, flag: 'wx' });
  await rename(temporary, configFile);
  return change;
}

const ownCode = (error, fallback) => (/^[A-Z][A-Z_0-9]*(?: [\w/{}.-]+)*$/.test(error.message) ? error.message : fallback);

if (process.argv[1] && relative(process.argv[1], new URL(import.meta.url).pathname) === '') {
  try {
    process.stdout.write(`${JSON.stringify(await applyConfig(process.argv[2], process.argv[3], process.argv[4]), null, 2)}\n`);
  } catch (error) {
    // Only our own codes, as in step-zero.mjs: a foreign message may quote a response body or a path.
    process.stdout.write(`${JSON.stringify({ ok: false, code: ownCode(error, 'APPLY_CONFIG_FAILED') })}\n`);
    process.exitCode = 1;
  }
}

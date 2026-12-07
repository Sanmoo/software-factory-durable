// Scanner do canário da prova de paridade de leitura (spec #621, ticket #628). Código descartável: branch local, nunca main.
//
// Procura o valor de cada agulha (a API key do servidor MCP; o token Jira da Factory) em superfícies nomeadas e diz, por agulha,
// absent | present | inconclusive. Só conclui "absent" quando o oráculo positivo da agulha a achou na fonte onde ela foi posta de
// propósito, o oráculo negativo ficou limpo e toda superfície esperada existiu, teve arquivo e foi lida inteira: diretório vazio,
// arquivo ilegível ou opaco (zip, zstd...) não comprovam ausência. O relatório nunca traz o valor de uma agulha, só ids e caminhos.
//
//   node canary-scan.mjs <manifest.json>    → relatório JSON no stdout; exit 0 se ok, 1 se não, 2 se o manifesto é inválido.
//
// Manifesto: { needles: [{ id, file }], surfaces: [{ id, kind: positive-oracle|negative-oracle|expected, needle?, paths, exclude? }] }
// (caminhos absolutos). A agulha é lida do arquivo como a Factory lê um token: aparada, uma linha, sem espaço.
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readFile } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { createGunzip } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const MIN_NEEDLE = 16;
const opaqueMagics = ['504b0304', '28b52ffd', 'fd377a585a00', '425a68', '377abcaf271c'];

async function loadNeedle({ id, file }) {
  let value;
  try {
    value = (await readFile(file, 'utf8')).trim();
  } catch {
    return { id, failure: 'NEEDLE_UNREADABLE' };
  }
  if (value.length < MIN_NEEDLE || /\s/.test(value)) return { id, failure: 'NEEDLE_INVALID' };
  const variants = [...new Set([value, encodeURIComponent(value)])].map(text => Buffer.from(text));
  return { id, variants };
}

/** The ids of the needles found in a stream of chunks; a needle split between two chunks is found through the kept tail. */
async function scanStream(chunks, needles) {
  const found = new Set();
  const keep = Math.max(...needles.flatMap(needle => needle.variants.map(variant => variant.length))) - 1;
  let tail = Buffer.alloc(0);
  for await (const chunk of chunks) {
    const window = Buffer.concat([tail, chunk]);
    for (const needle of needles) if (needle.variants.some(variant => window.includes(variant))) found.add(needle.id);
    tail = window.subarray(Math.max(0, window.length - keep));
  }
  return found;
}

/** SQLite keeps a long value across overflow pages, split by page headers: read every cell, besides the raw bytes. */
function scanSqlite(path, needles) {
  const found = new Set();
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all())
      for (const row of db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).iterate())
        for (const cell of Object.values(row)) {
          const bytes = typeof cell === 'string' ? Buffer.from(cell) : cell instanceof Uint8Array ? Buffer.from(cell) : null;
          if (bytes) for (const needle of needles) if (needle.variants.some(variant => bytes.includes(variant))) found.add(needle.id);
        }
  } finally {
    db.close();
  }
  return found;
}

async function scanFile(path, needles) {
  const handle = await open(path, 'r');
  let head;
  try {
    head = Buffer.alloc(16);
    head = head.subarray(0, (await handle.read(head, 0, 16, 0)).bytesRead);
  } finally {
    await handle.close();
  }
  const hex = head.toString('hex');
  if (opaqueMagics.some(magic => hex.startsWith(magic))) return { opaque: true };
  if (hex.startsWith('1f8b')) return { found: await scanStream(createReadStream(path).pipe(createGunzip()), needles) };
  const found = await scanStream(createReadStream(path), needles);
  if (head.toString('latin1').startsWith('SQLite format 3\0')) for (const id of scanSqlite(path, needles)) found.add(id);
  return { found };
}

async function scanSurface(surface, needles) {
  const result = { id: surface.id, kind: surface.kind, found: false, files: 0, bytes: 0, symlinks: 0, opaque: [], unreadable: [], matches: {} };
  const excluded = path => (surface.exclude ?? []).some(prefix => path === prefix || path.startsWith(prefix + sep));
  async function visit(path, name) {
    if (excluded(path)) return;
    let info;
    try {
      info = await lstat(path);
    } catch (error) {
      if (error.code !== 'ENOENT') result.unreadable.push(name);
      return;
    }
    if (info.isSymbolicLink()) return void result.symlinks++;
    if (info.isDirectory()) {
      let entries;
      try {
        entries = (await readdir(path)).sort();
      } catch {
        return void result.unreadable.push(name);
      }
      for (const entry of entries) await visit(join(path, entry), name ? join(name, entry) : entry);
      return;
    }
    if (!info.isFile()) return; // Sockets and pipes hold no record.
    try {
      const scanned = await scanFile(path, needles);
      if (scanned.opaque) return void result.opaque.push(name);
      result.files++;
      result.bytes += info.size;
      for (const id of scanned.found) (result.matches[id] ??= []).push(name);
    } catch {
      result.unreadable.push(name);
    }
  }
  for (const path of surface.paths) {
    const info = await lstat(path).catch(() => null);
    await visit(path, info?.isDirectory() ? '' : basename(path));
  }
  result.found = result.files > 0;
  return result;
}

export async function scanCanary(manifest) {
  const failures = [];
  const loaded = await Promise.all(manifest.needles.map(loadNeedle));
  for (const needle of loaded) if (needle.failure) failures.push({ code: needle.failure, needle: needle.id });
  const needles = loaded.filter(needle => !needle.failure);
  const surfaces = [];
  for (const surface of manifest.surfaces) {
    const result = needles.length ? await scanSurface(surface, needles) : { id: surface.id, kind: surface.kind, found: false, matches: {} };
    surfaces.push(result);
    const hits = Object.keys(result.matches);
    if (surface.kind === 'negative-oracle') {
      if (!result.found) failures.push({ code: 'SURFACE_MISSING', surface: surface.id });
      if (hits.length) failures.push({ code: 'NEGATIVE_ORACLE_HIT', surface: surface.id });
      continue;
    }
    const unexpected = hits.filter(id => surface.kind !== 'positive-oracle' || id !== surface.needle);
    if (unexpected.length) failures.push({ code: 'NEEDLE_FOUND', surface: surface.id, needles: unexpected });
    if (surface.kind === 'positive-oracle') {
      if (needles.some(needle => needle.id === surface.needle) && !hits.includes(surface.needle))
        failures.push({ code: 'ORACLE_MISSED', surface: surface.id, needle: surface.needle });
    } else if (!result.found) failures.push({ code: 'SURFACE_MISSING', surface: surface.id });
    else if (result.opaque.length || result.unreadable.length) failures.push({ code: 'SURFACE_INCOMPLETE', surface: surface.id });
  }
  for (const needle of needles)
    if (!manifest.surfaces.some(surface => surface.kind === 'positive-oracle' && surface.needle === needle.id))
      failures.push({ code: 'ORACLE_NOT_DECLARED', needle: needle.id });
  const runInvalid = failures.some(failure => ['SURFACE_MISSING', 'SURFACE_INCOMPLETE', 'NEGATIVE_ORACLE_HIT'].includes(failure.code));
  const verdict = needle => {
    if (needle.failure) return 'inconclusive';
    if (failures.some(failure => failure.code === 'NEEDLE_FOUND' && failure.needles.includes(needle.id))) return 'present';
    const oracleFailed = failures.some(failure => ['ORACLE_MISSED', 'ORACLE_NOT_DECLARED'].includes(failure.code) && failure.needle === needle.id);
    return runInvalid || oracleFailed ? 'inconclusive' : 'absent';
  };
  return {
    kind: 'canary-scan',
    schemaVersion: 1,
    ok: failures.length === 0,
    failures,
    needles: loaded.map(needle => ({ id: needle.id, verdict: verdict(needle) })),
    surfaces,
  };
}

if (process.argv[1] && relative(process.argv[1], new URL(import.meta.url).pathname) === '') {
  let manifest;
  try {
    manifest = JSON.parse(await readFile(process.argv[2], 'utf8'));
    if (!Array.isArray(manifest.needles) || !Array.isArray(manifest.surfaces)) throw new Error('shape');
  } catch {
    process.stderr.write('uso: node canary-scan.mjs <manifest.json>\n');
    process.exit(2);
  }
  const report = await scanCanary(manifest);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.ok ? 0 : 1;
}

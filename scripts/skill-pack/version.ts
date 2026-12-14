// Writes a new version of the skill pack: it registers the version main published and gives the source the next id, so a change to the
// pack, and the Repair after parallel Works chose the same number, take one command instead of the manual steps
// (docs/adr/0005-skill-packs-built-from-git.md). It runs by hand alone: the build, the Entry Points' prepare step and the pre-commit hook
// never call it, because it rewrites versioned files without anyone asking for it.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { publishedVersions, skillPackSource, skillPackVersions, type Published } from './materialize.ts';

export const skillPackIdList = 'src/contracts/skill-pack.ts';

type ManifestFile = { path: string; sha256: string };
type Manifest = { id: string; version: string; guestDirectory: string; prompts: { name: string; path: string }[]; files: ManifestFile[] };
export type SkillPackVersion = { id: string; changed: string[] };

const manifestPath = `${skillPackSource}/manifest.json`;
const conflictMarkers = /^(?:<{7}|={7}|>{7})(?: |$)/m;
const idsList = /export const factorySkillPackIds = \[[\s\S]*?\] as const;/;

// Git always reads and writes the repository it is given: the variables an enclosing hook or shell exports (GIT_DIR, GIT_INDEX_FILE,
// GIT_WORK_TREE, ...) would point it at another one, so only the variables a call sets on purpose survive. The rest of the environment
// is the one the caller passes, the command's own when nobody passes another.
const redirected = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_CEILING_DIRECTORIES',
];

/** Runs git on the repository at `root`, with the given environment less the variables that would point it at another repository. */
const gitIn =
  (root: string, base: NodeJS.ProcessEnv) =>
  (args: string[], extra: NodeJS.ProcessEnv = {}): string => {
    const env = { ...base, ...extra };
    for (const name of redirected) if (!(name in extra)) delete env[name];
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', env, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  };

const versionNumber = (id: string): number => {
  const found = /^factory-skills-v(\d+)$/.exec(id);
  if (!found) throw new Error(`SKILL_PACK_ID_INVALID: ${id} is not factory-skills-vN`);
  return Number(found[1]);
};

const manifestOf = (root: string): Manifest => JSON.parse(readFileSync(join(root, manifestPath), 'utf8')) as Manifest;

// The version the upstream branch published, read through git like the versions test does: origin/main first, main when the clone has
// no remote.
const upstreamOf = (root: string, git: ReturnType<typeof gitIn>): Published => {
  const ref = ['origin/main', 'main'].find(candidate => {
    try {
      git(['rev-parse', '--verify', '-q', `${candidate}:${skillPackSource}`]);
      return true;
    } catch {
      return false;
    }
  });
  if (!ref) throw new Error(`SKILL_PACK_UPSTREAM_MISSING: neither origin/main nor main carries ${skillPackSource}`);
  const manifest = JSON.parse(git(['show', `${ref}:${manifestPath}`])) as { id: string };
  return { id: manifest.id, tree: git(['rev-parse', `${ref}:${skillPackSource}`]) };
};

// The tree of the source as the working tree holds it, hashed by git through an index of its own: the repository's index is never touched.
const sourceTree = (root: string, git: ReturnType<typeof gitIn>): string => {
  const directory = mkdtempSync(join(tmpdir(), 'skill-pack-tree-'));
  const index = { GIT_INDEX_FILE: join(directory, 'index') };
  try {
    git(['add', '--all', '--', skillPackSource], index);
    return git(['rev-parse', `${git(['write-tree'], index)}:${skillPackSource}`], index);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

const filesUnder = (directory: string): string[] =>
  readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name));

// Every file the command would rewrite: the whole source of the pack, the registry of the published versions and the list of the ids.
const conflicting = (root: string): string[] =>
  [join(root, skillPackSource), join(root, skillPackVersions), join(root, skillPackIdList)]
    .flatMap(path => (statSync(path).isDirectory() ? filesUnder(path) : [path]))
    .filter(path => conflictMarkers.test(readFileSync(path, 'utf8')))
    .map(path => relative(root, path));

const writeIfChanged = (root: string, path: string, text: string): string | undefined => {
  if (readFileSync(join(root, path), 'utf8') === text) return undefined;
  writeFileSync(join(root, path), text);
  return path;
};

const renderManifest = (manifest: Manifest): string => `${JSON.stringify(manifest, null, 2)}\n`;
const renderVersions = (published: readonly Published[]): string =>
  `{\n  "published": [\n${published.map(entry => `    { "id": "${entry.id}", "tree": "${entry.tree}" }`).join(',\n')}\n  ]\n}\n`;
const renderIds = (ids: readonly string[]): string => `export const factorySkillPackIds = [\n${ids.map(id => `  '${id}',`).join('\n')}\n] as const;`;

const idsText = (current: string, ids: readonly string[]): string => {
  if (!idsList.test(current)) throw new Error(`SKILL_PACK_IDS_INVALID: ${skillPackIdList} declares no factorySkillPackIds list`);
  return current.replace(idsList, renderIds(ids));
};

// The manifest with the hash of every file it names, read from the text the run will leave behind for the files it rewrites.
const withHashes = (root: string, manifest: Manifest, rewritten: ReadonlyMap<string, string>): Manifest => ({
  ...manifest,
  files: manifest.files.map(file => ({
    ...file,
    sha256: createHash('sha256')
      .update(rewritten.get(file.path) ?? readFileSync(join(root, skillPackSource, file.path)))
      .digest('hex'),
  })),
});

// The source takes the next number after the highest one registered, with the upstream among them: a Work that chose an id main already
// published gets the one after it, and the numbering never repeats.
const renew = (root: string, manifest: Manifest, upstream: Published): SkillPackVersion => {
  const published = publishedVersions(root);
  const registered = published.some(version => version.id === upstream.id) ? published : [...published, upstream];
  const id = `factory-skills-v${Math.max(...registered.map(version => versionNumber(version.id))) + 1}`;
  const guestDirectory = manifest.guestDirectory.replaceAll(manifest.id, id);
  const prompts = new Map(
    manifest.prompts.map(prompt => [
      prompt.path,
      readFileSync(join(root, skillPackSource, prompt.path), 'utf8').replaceAll(manifest.guestDirectory, guestDirectory),
    ]),
  );
  const renewed = withHashes(root, { ...manifest, id, version: `${versionNumber(id)}.0.0`, guestDirectory }, prompts);
  const ids = [...registered.map(version => version.id), id];
  const changed = [
    writeIfChanged(root, manifestPath, renderManifest(renewed)),
    ...[...prompts].map(([path, body]) => writeIfChanged(root, `${skillPackSource}/${path}`, body)),
    writeIfChanged(root, skillPackVersions, renderVersions(registered)),
    writeIfChanged(root, skillPackIdList, idsText(readFileSync(join(root, skillPackIdList), 'utf8'), ids)),
  ].filter(path => path !== undefined);
  return { id, changed: changed.sort() };
};

// An id main does not know is the Work's own new version already: only the hashes can be behind the text it left.
const refreshHashes = (root: string, manifest: Manifest): SkillPackVersion => {
  const path = writeIfChanged(root, manifestPath, renderManifest(withHashes(root, manifest, new Map())));
  return { id: manifest.id, changed: path ? [path] : [] };
};

export function writeSkillPackVersion(root: string, env: NodeJS.ProcessEnv = process.env): SkillPackVersion {
  const conflicts = conflicting(root);
  if (conflicts.length) throw new Error(`SKILL_PACK_CONFLICT: conflict markers in ${conflicts.join(', ')}`);
  const git = gitIn(root, env);
  const upstream = upstreamOf(root, git);
  const manifest = manifestOf(root);
  if (sourceTree(root, git) === upstream.tree) return { id: manifest.id, changed: [] };
  return versionNumber(manifest.id) <= versionNumber(upstream.id) ? renew(root, manifest, upstream) : refreshHashes(root, manifest);
}

if (import.meta.main) {
  const written = writeSkillPackVersion(process.cwd());
  console.log(written.changed.length ? `skill pack: ${written.id} written (${written.changed.join(', ')})` : `skill pack: ${written.id}: nothing to change`);
}

// Builds assets/skill-pack/<id>/, the one pack the Workers, the release build and the tests read, from its source (assets/skill-pack-source).
// The id comes from the content of the source, never from a number a change chooses: different contents never share an id, so no
// published pack is ever edited (docs/adr/0030-skill-pack-id-from-content.md). The build needs no git history.
// The output is ignored by git and rebuilt whole on every run (npm run build, the test runner's prepare step).
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

export const skillPackSource = 'assets/skill-pack-source';
export const skillPackOutput = 'assets/skill-pack';
/** What a prompt of the source writes in place of the guest directory of the pack, which only the build knows. */
export const skillPackDirectoryMarker = '{{skill-pack-directory}}';

type SourceManifest = Record<string, unknown> & { prompts: { path: string }[]; files: ({ path: string } & Record<string, unknown>)[] };

/** Every file of the source, by its relative path with `/` separators, in a stable order. */
const sourceFiles = (source: string): string[] =>
  readdirSync(source, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => relative(source, join(entry.parentPath, entry.name)).split(sep).join('/'))
    .sort();

/** `factory-skills-<12 hex>`: the sha256 of the path and the bytes of every file of the source, each framed by its length. */
function contentId(source: string, files: readonly string[]): string {
  const hash = createHash('sha256');
  for (const path of files) {
    const bytes = readFileSync(join(source, path));
    hash.update(`${path}\0${bytes.length}\0`).update(bytes);
  }
  return `factory-skills-${hash.digest('hex').slice(0, 12)}`;
}

/** Writes the pack of `source` as `<output>/<id>/`, the only pack of `output`, and returns its id. */
export function buildSkillPack(source: string, output: string): string {
  const files = sourceFiles(source);
  const manifest = JSON.parse(readFileSync(join(source, 'manifest.json'), 'utf8')) as SourceManifest;
  const declared = ['id', 'version', 'guestDirectory'].filter(field => field in manifest);
  if (declared.length) throw new Error(`SKILL_PACK_SOURCE_DECLARES_ID: the source manifest declares ${declared.join(', ')}; the build derives them`);
  const id = contentId(source, files);
  const guestDirectory = `/artifacts/factory/skill-pack/${id}`;
  const prompts = new Set(manifest.prompts.map(prompt => prompt.path));
  const built = new Map(
    files
      .filter(path => path !== 'manifest.json')
      .map(path => {
        const bytes = readFileSync(join(source, path));
        return [path, prompts.has(path) ? Buffer.from(bytes.toString('utf8').replaceAll(skillPackDirectoryMarker, guestDirectory)) : bytes];
      }),
  );
  const left = [...built].filter(([, bytes]) => bytes.includes(skillPackDirectoryMarker)).map(([path]) => path);
  if (left.length) throw new Error(`SKILL_PACK_MARKER_LEFT: ${left.join(', ')} still carry ${skillPackDirectoryMarker}`);
  const listed = manifest.files.map(({ path, ...rest }) => {
    const bytes = built.get(path);
    if (!bytes) throw new Error(`SKILL_PACK_SOURCE_FILE_MISSING: the manifest lists ${path}, which the source does not have`);
    return { path, sha256: createHash('sha256').update(bytes).digest('hex'), ...rest };
  });
  const complete = { id, version: id.slice('factory-skills-'.length), guestDirectory, ...manifest, files: listed };

  mkdirSync(dirname(output), { recursive: true });
  const staging = mkdtempSync(join(dirname(output), '.skill-pack-'));
  try {
    for (const [path, bytes] of built) {
      mkdirSync(dirname(join(staging, id, path)), { recursive: true });
      writeFileSync(join(staging, id, path), bytes);
    }
    writeFileSync(join(staging, id, 'manifest.json'), `${JSON.stringify(complete, null, 2)}\n`);
    rmSync(output, { recursive: true, force: true });
    renameSync(staging, output);
    return id;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) console.log(`skill pack: ${buildSkillPack(skillPackSource, skillPackOutput)}`);

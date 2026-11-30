// Builds assets/skill-pack/<id>/, the layout the Workers, the release build and the tests read, from the single source of the current
// version (assets/skill-pack-source) and the git trees of the published ones (assets/skill-pack-versions.json). A published version is a
// tree id: content addressed, so it survives the rebase-merge that recreates commits, and it can never be edited, only superseded.
// The output is ignored by git and rebuilt whole on every run (npm run build, the test runner's prepare step).
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const skillPackSource = 'assets/skill-pack-source';
export const skillPackVersions = 'assets/skill-pack-versions.json';
export const skillPackOutput = 'assets/skill-pack';

export type Published = { id: string; tree: string };

export function publishedVersions(root: string): Published[] {
  const parsed = JSON.parse(readFileSync(join(root, skillPackVersions), 'utf8')) as { published?: unknown };
  const list = parsed.published;
  if (!Array.isArray(list) || !list.every(item => typeof item?.id === 'string' && /^[0-9a-f]{40}$/.test(String(item?.tree))))
    throw new Error(`SKILL_PACK_VERSIONS_INVALID: ${skillPackVersions} needs published: [{ id, tree }] with 40-hex tree ids`);
  return list as Published[];
}

const manifestId = (directory: string) => (JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8')) as { id?: unknown }).id;

export function materializeSkillPacks(root: string): string[] {
  const staging = mkdtempSync(join(root, 'assets', '.skill-pack-'));
  try {
    const ids: string[] = [];
    for (const { id, tree } of publishedVersions(root)) {
      let archive: Buffer;
      try {
        archive = execFileSync('git', ['archive', '--format=tar', tree], { cwd: root, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        throw new Error(`SKILL_PACK_TREE_MISSING: ${id} is tree ${tree}, not in this clone (a shallow clone lacks it; fetch the full history)`);
      }
      mkdirSync(join(staging, id));
      execFileSync('tar', ['-x', '-C', join(staging, id)], { input: archive });
      ids.push(id);
    }
    const current = manifestId(join(root, skillPackSource));
    if (typeof current !== 'string' || ids.includes(current))
      throw new Error(`SKILL_PACK_SOURCE_ID_PUBLISHED: ${String(current)} is already a published version`);
    cpSync(join(root, skillPackSource), join(staging, current), { recursive: true });
    ids.push(current);
    for (const id of ids) if (manifestId(join(staging, id)) !== id) throw new Error(`SKILL_PACK_ID_MISMATCH: the manifest of ${id} declares another id`);
    rmSync(join(root, skillPackOutput), { recursive: true, force: true });
    renameSync(staging, join(root, skillPackOutput));
    return ids;
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) console.log(`skill packs: ${materializeSkillPacks(process.cwd()).join(', ')}`);

import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { skillPackGuestDirectory, skillPackIdPattern, skillPackSeedPrefix } from '../contracts/index.js';

/** The Factory's own skill pack: distributed with the Factory, never a personal profile or registry. Its id comes from the
 * content of its source (`factory-skills-<12 hex>`, scripts/skill-pack/materialize.ts): a change of content is another pack, so a pack
 * is never edited in place. A release carries one pack, the production pack of every role (docs/adr/0030-skill-pack-id-from-content.md). */
const packsDirectory = fileURLToPath(new URL('../../../assets/skill-pack', import.meta.url));
export type SkillPackId = string;
export type SkillPackLocation = Readonly<{ id: SkillPackId; seedName: string; guestDirectory: string; directory: string }>;

const located = (id: SkillPackId, directory: string): SkillPackLocation =>
  Object.freeze({ id, seedName: `${skillPackSeedPrefix}${id}`, guestDirectory: skillPackGuestDirectory(id), directory });

/** Where the pack of `id` lives, on the Host and in the guest; an id out of the format is refused. */
export function skillPack(id: SkillPackId): SkillPackLocation {
  if (!skillPackIdPattern.test(id)) throw new Error('WORKER_SKILL_PACK_ID_INVALID');
  return located(id, join(packsDirectory, id));
}

/** The production pack: the one pack of the pack directory. No pack, more than one, or a folder out of the id format has none. */
export function productionSkillPack(directory: string = packsDirectory): SkillPackLocation {
  let entries: string[];
  try {
    entries = readdirSync(directory);
  } catch {
    throw new Error('PRODUCTION_SKILL_PACK_UNAVAILABLE');
  }
  const [id, ...others] = entries;
  if (id === undefined || others.length || !skillPackIdPattern.test(id)) throw new Error('PRODUCTION_SKILL_PACK_UNAVAILABLE');
  return located(id, join(directory, id));
}

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const relative = z
  .string()
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/)
  .refine(path => !path.split('/').some(part => part === '..' || part === '.'));
/** Roles a pack entry can belong to. An entry that declares none is the Builder's. */
export const skillPackRoles = ['builder', 'triager', 'retro'] as const;
export type SkillPackRole = (typeof skillPackRoles)[number];
const entryRole = z.enum(skillPackRoles).default('builder');
const entryName = z.string().regex(/^[a-z][a-z0-9-]*$/);
const entryDescription = z.string().min(1).max(1024);
const manifestSchema = z.object({
  id: z.string().regex(skillPackIdPattern),
  version: z.string(),
  guestDirectory: z.string(),
  skills: z.array(z.strictObject({ name: entryName, path: relative, description: entryDescription, modelInvocation: z.boolean(), role: entryRole })).min(1),
  prompts: z.array(z.strictObject({ name: entryName, path: relative, description: entryDescription, role: entryRole })).min(1),
  credits: relative,
  licenses: z.array(z.object({ license: z.string() })).min(1),
  /** Session protocols the pack's texts define (a pack without `continuation` cannot continue a preserved session). `continuation` is the
   * Builder protocol only: no other role continues a session. */
  capabilities: z.strictObject({ continuation: z.boolean().optional() }).optional(),
  files: z
    .array(
      z.object({
        path: relative,
        sha256,
        change: z.enum(['verbatim', 'adapted', 'factory-own']),
        origin: z.object({ package: z.string(), license: z.string() }).passthrough(),
      }),
    )
    .min(1),
});
export type SkillPackManifest = z.infer<typeof manifestSchema>;
export type LoadedSkillPack = {
  id: SkillPackId;
  version: string;
  manifestSha256: string;
  /** Host directory of the verified copy this pack was loaded from. */
  directory: string;
  manifest: SkillPackManifest;
  prompts: { name: string; description: string; content: string; path: string; role: SkillPackRole }[];
};

const strip = (text: string) => text.replace(/^---\n[\s\S]*?\n---\n+/, '');
async function listFiles(directory: string, prefix = ''): Promise<string[]> {
  const result: string[] = [];
  for (const name of (await readdir(join(directory, prefix))).sort()) {
    const path = prefix ? `${prefix}/${name}` : name;
    const info = await lstat(join(directory, path));
    if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) throw new Error('WORKER_SKILL_PACK_DRIFT');
    if (info.isDirectory()) result.push(...(await listFiles(directory, path)));
    else result.push(path);
  }
  return result;
}

/** Pack paths an entry owns: a skill owns its whole directory (support documents included), a prompt owns its file. */
const owns = (entry: { path: string }, path: string) =>
  path === entry.path || (entry.path.endsWith('/SKILL.md') && path.startsWith(entry.path.slice(0, -'SKILL.md'.length)));

/**
 * What a session of `role` loads from a verified pack: the skills and prompts the manifest gives that role and the pack files they own.
 * A role the manifest never names (a Reviewer) gets nothing; an entry of another role is never offered to the session.
 */
export function skillPackForRole(pack: LoadedSkillPack, role: string) {
  const skills = pack.manifest.skills.filter(skill => skill.role === role);
  const prompts = pack.prompts.filter(prompt => prompt.role === role);
  const entries = [...skills, ...prompts];
  const files = pack.manifest.files.map(file => file.path).filter(path => entries.some(entry => owns(entry, path)));
  return { skills, prompts, files: files.sort() };
}

/**
 * Exact guest paths of the files of a pack version a session of `role` may read, as seeded (`<guestDirectory>/<manifest path>`), from the
 * verified Host copy: the manifest and every file no entry of another role owns (the role's own files plus the shared credits and licenses).
 */
export async function skillPackGuestFiles(id: SkillPackId, role: SkillPackRole = 'builder'): Promise<string[]> {
  const location = skillPack(id);
  const pack = await loadSkillPack(location.directory, id);
  const foreign = [...pack.manifest.skills, ...pack.manifest.prompts].filter(entry => entry.role !== role);
  const readable = pack.manifest.files.map(file => file.path).filter(path => !foreign.some(entry => owns(entry, path)));
  return ['manifest.json', ...readable].map(path => `${location.guestDirectory}/${path}`);
}

/** Verifies the exact file set and every hash against the manifest before anything is offered to the SDK; drift refuses the start. */
export async function loadSkillPack(directory: string = productionSkillPack().directory, expected?: SkillPackId): Promise<LoadedSkillPack> {
  try {
    const bytes = await readFile(join(directory, 'manifest.json'));
    const manifest = manifestSchema.parse(JSON.parse(bytes.toString('utf8')));
    // Identity and guest location must be exactly those of the declared version (and of the expected one, when given).
    if ((expected !== undefined && manifest.id !== expected) || manifest.guestDirectory !== skillPackGuestDirectory(manifest.id))
      throw new Error('WORKER_SKILL_PACK_DRIFT');
    const listed = manifest.files.map(file => file.path).sort();
    if (JSON.stringify(listed) !== JSON.stringify((await listFiles(directory)).filter(path => path !== 'manifest.json').sort()))
      throw new Error('WORKER_SKILL_PACK_DRIFT');
    for (const file of manifest.files) {
      if (
        createHash('sha256')
          .update(await readFile(join(directory, file.path)))
          .digest('hex') !== file.sha256
      )
        throw new Error('WORKER_SKILL_PACK_DRIFT');
    }
    for (const entry of [...manifest.skills, ...manifest.prompts]) if (!listed.includes(entry.path)) throw new Error('WORKER_SKILL_PACK_DRIFT');
    const prompts = await Promise.all(
      manifest.prompts.map(async prompt => ({
        name: prompt.name,
        description: prompt.description,
        path: prompt.path,
        role: prompt.role,
        content: strip(await readFile(join(directory, prompt.path), 'utf8')),
      })),
    );
    return { id: manifest.id, version: manifest.version, manifestSha256: createHash('sha256').update(bytes).digest('hex'), directory, manifest, prompts };
  } catch {
    throw new Error('WORKER_SKILL_PACK_DRIFT');
  }
}

/** Whether this pack version's texts define the `continue` protocol (spec §5.5: continue a preserved compatible session). */
export async function skillPackContinues(id: SkillPackId): Promise<boolean> {
  const loaded = await loadSkillPack(skillPack(id).directory, id);
  return loaded.manifest.capabilities?.continuation === true;
}

/** What the Control injects into the first prompt of a Triager; everything else in that prompt is text of the pack. */
export const triagerActivationFields = ['ticket', 'origin', 'candidateRepositories', 'openBlockers', 'builderReach', 'remainingInvestigationTime'] as const;
export type TriagerActivation = Readonly<Record<(typeof triagerActivationFields)[number], string>>;

/** What the Control injects into the first prompt of a Retrospector; everything else in that prompt is text of the pack. */
export const retrospectorActivationFields = ['index', 'repository', 'outputs', 'investigatedWorks', 'remainingInvestigationTime'] as const;
export type RetrospectorActivation = Readonly<Record<(typeof retrospectorActivationFields)[number], string>>;

/** The investigation roles whose first prompt carries their skill inline, and the pack entry (skill and template) each one reads. */
const investigationActivationEntries = { triager: 'triage', retro: 'retro' } as const;

/**
 * First prompt of one investigation role from the pack's template of that role: the injected values, plus its skill and, when the template
 * asks for them, its support documents inline, because the shell of the session reaches no pack file. One pass over the template: an
 * injected value is data and is never expanded again.
 */
async function investigationActivationPrompt(
  pack: LoadedSkillPack,
  role: keyof typeof investigationActivationEntries,
  activation: Readonly<Record<string, string>>,
): Promise<string> {
  const entry = investigationActivationEntries[role];
  const { skills, prompts, files } = skillPackForRole(pack, role);
  const [skill, template] = [skills.find(item => item.name === entry), prompts.find(item => item.name === entry)];
  if (!skill || !template) throw new Error('WORKER_SKILL_PACK_ROLE_UNAVAILABLE');
  const text = async (path: string) => strip(await readFile(join(pack.directory, path), 'utf8')).trim();
  const values: Record<string, string> = { ...activation, skill: await text(skill.path) };
  // A template that never asks for the support documents pays no read for them.
  if (template.content.includes('{{support}}'))
    values.support = (await Promise.all(files.filter(path => path !== skill.path && owns(skill, path)).map(text))).join('\n\n');
  return template.content.replace(/\{\{([a-zA-Z]+)\}\}/g, (placeholder, name: string) => {
    const value = values[name];
    if (typeof value !== 'string') throw new Error(`WORKER_SKILL_PACK_PROMPT_INCOMPLETE: ${placeholder}`);
    return value;
  });
}

/** First prompt of a Retrospector: the pack's `retro` skill and the values the Control prepared for this Retro. */
export const retrospectorActivationPrompt = (pack: LoadedSkillPack, activation: RetrospectorActivation): Promise<string> =>
  investigationActivationPrompt(pack, 'retro', activation);

/** First prompt of a Triager: the pack's `triage` skill, its support document and the values the Control prepared for this request. */
export const triagerActivationPrompt = (pack: LoadedSkillPack, activation: TriagerActivation): Promise<string> =>
  investigationActivationPrompt(pack, 'triager', activation);

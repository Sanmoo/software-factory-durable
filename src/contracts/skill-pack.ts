/**
 * Versioned Factory skill packs shipped with this release (from v13 on one pack serves every role: its manifest names the role of each skill and prompt). A published pack is never edited: a change appends a new id (the pack
 * decides its own guest paths and, in its manifest, which session protocols it supports). The registry consumers derive their enum/registry from this
 * list. The repository holds only the current pack (assets/skill-pack-source); the published ones are git trees listed in
 * assets/skill-pack-versions.json, built into assets/skill-pack/<id>/ (docs/adr/0005-skill-packs-built-from-git.md).
 *
 * Its own module, not the contracts barrel: publishing a new version of the pack reaches the registry's consumers alone, never every
 * module that reads `src/contracts/index.ts`.
 */
export const factorySkillPackIds = [
  'factory-skills-v1',
  'factory-skills-v2',
  'factory-skills-v3',
  'factory-skills-v4',
  'factory-skills-v5',
  'factory-skills-v6',
  'factory-skills-v7',
  'factory-skills-v8',
  'factory-skills-v9',
  'factory-skills-v10',
  'factory-skills-v11',
  'factory-skills-v12',
  'factory-skills-v13',
  'factory-skills-v14',
  'factory-skills-v15',
  'factory-skills-v16',
  'factory-skills-v17',
  'factory-skills-v18',
  'factory-skills-v19',
  'factory-skills-v20',
  'factory-skills-v21',
  'factory-skills-v22',
  'factory-skills-v23',
  'factory-skills-v24',
  'factory-skills-v25',
  'factory-skills-v26',
] as const;
export type FactorySkillPackId = (typeof factorySkillPackIds)[number];

/**
 * Versioned Factory skill packs shipped with this release (from v13 on one pack serves every role: its manifest names the role of each skill and prompt). A published pack is never edited: a change appends a new id (the pack
 * decides its own guest paths and, in its manifest, which session protocols it supports). The registry consumers derive their enum/registry from this
 * list. The repository holds only the current pack (assets/skill-pack-source); the published ones are git trees listed in
 * assets/skill-pack-versions.json, built into assets/skill-pack/<id>/ (docs/adr/0005-skill-packs-built-from-git.md).
 *
 * Its own module, not the contracts barrel, and a file of the `skill pack` configuration scope of validation by change
 * (scripts/test-runner/policy.json): appending an id runs Secrets, Format and test/workers/skill-pack-versions.test.ts, which compares every
 * published version with its git tree and the source with `main`, and selects nothing through the import graph, not even the registry that
 * reads this list. Accepted: on a pack-only change the other static checks that apply to src/ (Types, Lint, Context boundaries, Static
 * metrics, Avoided terms) do not run over this list, since a file of a declared scope is input to no other check, and the registry's own
 * loading and the text rules of the source run only in integral validation (docs/guides/testing-strategy.md).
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
  'factory-skills-v27',
  'factory-skills-v28',
  'factory-skills-v29',
  'factory-skills-v30',
  'factory-skills-v31',
  'factory-skills-v32',
  'factory-skills-v33',
  'factory-skills-v34',
  'factory-skills-v35',
  'factory-skills-v36',
  'factory-skills-v37',
  'factory-skills-v38',
  'factory-skills-v39',
  'factory-skills-v40',
  'factory-skills-v41',
] as const;
export type FactorySkillPackId = (typeof factorySkillPackIds)[number];

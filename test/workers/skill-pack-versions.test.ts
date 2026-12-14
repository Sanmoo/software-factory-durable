import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { factorySkillPackIds } from '../../src/contracts/skill-pack.js';
import { loadSkillPack, skillPacks } from '../../src/workers/skill-pack.js';
import { publishedVersions, skillPackSource } from '../../scripts/skill-pack/materialize.ts';

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const sourceId = async () => (JSON.parse(await readFile(join(skillPackSource, 'manifest.json'), 'utf8')) as { id: string }).id;

test('the registered pack ids are the published versions, in order, then the source', async () => {
  assert.deepEqual([...factorySkillPackIds], [...publishedVersions('.').map(version => version.id), await sourceId()]);
});

test('every registered pack is built, and each published one is exactly its git tree', async () => {
  for (const { id, tree } of publishedVersions('.')) {
    assert.equal(git('cat-file', '-t', tree), 'tree', id);
    await loadSkillPack(skillPacks[id as keyof typeof skillPacks].directory, id as never);
  }
  await loadSkillPack(skillPacks[(await sourceId()) as keyof typeof skillPacks].directory, (await sourceId()) as never);
});

test('the source changes only under a new id, and the id it replaces is published as its tree on main', async t => {
  // The remote main first: the local main ref of a shared clone is nobody's to update.
  const base = ['origin/main', 'main'].find(ref => {
    try {
      return Boolean(git('rev-parse', '--verify', '-q', `${ref}:${skillPackSource}`));
    } catch {
      return false;
    }
  });
  let main: { id: string; tree: string };
  try {
    main = {
      id: (JSON.parse(git('show', `${base}:${skillPackSource}/manifest.json`)) as { id: string }).id,
      tree: git('rev-parse', `${base}:${skillPackSource}`),
    };
  } catch {
    return t.skip('no main with the single source in this clone');
  }
  const current = git('rev-parse', `HEAD:${skillPackSource}`);
  if ((await sourceId()) === main.id)
    assert.equal(current, main.tree, `${main.id} was edited: a change to the source needs a new id, which npm run skill-pack:version gives it`);
  else
    assert.ok(
      publishedVersions('.').some(version => version.id === main.id && version.tree === main.tree),
      `${main.id} must be published as ${main.tree}: npm run skill-pack:version registers it`,
    );
});

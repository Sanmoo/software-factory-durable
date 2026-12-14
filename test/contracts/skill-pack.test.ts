import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as contracts from '../../src/contracts/index.js';
import { factorySkillPackIds, type FactorySkillPackId } from '../../src/contracts/skill-pack.js';

// The versioned Factory skill packs, in their own contract module: the registry's consumers import the list here, so publishing a new
// version of the pack reaches them alone and not every module that reads the contracts barrel. The list is compared with the manifest of
// the source, so a new version of the pack never edits this test.
const sourceId = () => (JSON.parse(readFileSync(join('assets/skill-pack-source', 'manifest.json'), 'utf8')) as { id: string }).id;

test('the version list runs one version per number, oldest first, and ends with the source pack', () => {
  assert.deepEqual(
    factorySkillPackIds.map(id => /^factory-skills-v(\d+)$/.exec(id)?.[1]),
    factorySkillPackIds.map((_, index) => String(index + 1)),
    'the list holds v1 to vN in order, with no gap',
  );
  const last: FactorySkillPackId = factorySkillPackIds.at(-1)!;
  assert.equal(last, sourceId(), 'the list ends with the id the source manifest declares');
});

test('the list is not re-exported by the contracts barrel, so the modules that read it are the registry consumers alone', () => {
  assert.equal('factorySkillPackIds' in contracts, false, 'the barrel does not carry the version list');
});

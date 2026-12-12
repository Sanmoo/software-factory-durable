import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as contracts from '../../src/contracts/index.js';
import { factorySkillPackIds, type FactorySkillPackId } from '../../src/contracts/skill-pack.js';

// The versioned Factory skill packs, in their own contract module: the registry's consumers import the list here, so publishing a new
// version of the pack reaches them alone and not every module that reads the contracts barrel.
const ids = Array.from({ length: 26 }, (_, index) => `factory-skills-v${index + 1}`);

test('the version list keeps its identity and order: v1 to v26, oldest first, the source pack last', () => {
  assert.deepEqual([...factorySkillPackIds], ids);
  const last: FactorySkillPackId = factorySkillPackIds.at(-1)!;
  assert.equal(last, 'factory-skills-v26');
});

test('the list is not re-exported by the contracts barrel, so the modules that read it are the registry consumers alone', () => {
  assert.equal('factorySkillPackIds' in contracts, false, 'the barrel does not carry the version list');
});

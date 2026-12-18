import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionSkillDirectory } from '../../src/control/rules/skill-directory.js';
import type { ExecutionView } from '../../src/control/types.js';

const execution = (policyPack: string | undefined, seeded: string | null) =>
  ({
    request: {
      policies: policyPack === undefined ? {} : { skillPack: policyPack },
      skillPack: seeded === null ? null : { name: `factory/skill-pack/${seeded}`, manifestSha256: 'f'.repeat(64) },
    },
  }) as unknown as Pick<ExecutionView, 'request'>;

test('the pack directory of an Execution is the pack its policies name, else the pack seeded into its boot', () => {
  assert.equal(
    executionSkillDirectory(execution('factory-skills-0123456789ab', 'factory-skills-ba9876543210')),
    '/artifacts/factory/skill-pack/factory-skills-0123456789ab',
  );
  assert.equal(executionSkillDirectory(execution(undefined, 'factory-skills-ba9876543210')), '/artifacts/factory/skill-pack/factory-skills-ba9876543210');
  const booted = { name: 'factory/skill-pack/factory-skills-c0ffee000000', manifestSha256: 'e'.repeat(64) };
  assert.equal(
    executionSkillDirectory(execution(undefined, null), booted),
    '/artifacts/factory/skill-pack/factory-skills-c0ffee000000',
    'the pack of this boot',
  );
  assert.equal(executionSkillDirectory(execution(undefined, null)), '/artifacts/factory/skill-pack', 'no pack names no pack directory');
});

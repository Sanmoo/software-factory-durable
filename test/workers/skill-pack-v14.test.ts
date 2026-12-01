import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builderSkillPacks, loadSkillPack, skillPackForRole, skillPackGuestFiles, triagerActivationPrompt } from '../../src/workers/skill-pack.js';

// factory-skills-v14 = v13 plus the tie between a defect and the report in `triage`: a vague symptom whose investigation finds only
// defects compatible with it concludes `needs-info`. Earlier versions are never edited.
const v13 = builderSkillPacks['factory-skills-v13'];
const v14 = builderSkillPacks['factory-skills-v14'];
const flat = (text: string) => text.replace(/\s+/g, ' ');
const tieRules = [
  'The located cause must be the cause of what the Ticket reports, not only a defect that could produce it',
  'what you find is one or more defects merely compatible with that symptom',
  'the outcome is `needs-info`, not `ready-for-agent` for the defect that looks most likely',
  'list each defect you found that is compatible with it as evidence',
  'a concrete occurrence (an example record, request or run) with the expected and the obtained values',
  'a defect you found whose link to what the Ticket reports you cannot establish',
];

test('the factory-skills-v14 manifest names v14 and hashes every file', async () => {
  const pack = await loadSkillPack(v14.directory, 'factory-skills-v14');
  assert.deepEqual([pack.id, pack.version, pack.manifest.guestDirectory], ['factory-skills-v14', '14.0.0', '/artifacts/factory/skill-pack/factory-skills-v14']);
  for (const file of pack.manifest.files)
    assert.equal(
      createHash('sha256')
        .update(await readFile(join(v14.directory, file.path)))
        .digest('hex'),
      file.sha256,
      file.path,
    );
});

test('a vague symptom with only compatible defects concludes needs-info, and the rule reaches the Triager prompt', async () => {
  const skill = flat(await readFile(join(v14.directory, 'skills/triage/SKILL.md'), 'utf8'));
  for (const rule of tieRules) assert.ok(skill.includes(rule), rule);
  const prompt = flat(
    await triagerActivationPrompt(await loadSkillPack(v14.directory, 'factory-skills-v14'), {
      ticket: 'T',
      origin: 'O',
      candidateRepositories: 'C',
      openBlockers: 'B',
      builderReach: 'R',
      remainingInvestigationTime: 'M',
    }),
  );
  assert.ok(prompt.includes(tieRules[0]!), 'the skill text travels in the activation prompt');
  const before = flat(await readFile(join(v13.directory, 'skills/triage/SKILL.md'), 'utf8'));
  assert.ok(!tieRules.some(rule => before.includes(rule)), 'v13 stays unchanged');
});

test('factory-skills-v14 keeps every other file of v13, with guest paths pointing at v14', async () => {
  const pack = await loadSkillPack(v14.directory, 'factory-skills-v14');
  const previous = await loadSkillPack(v13.directory, 'factory-skills-v13');
  const hash = (files: readonly { path: string; sha256: string }[]) => Object.fromEntries(files.map(file => [file.path, file.sha256]));
  const changed = Object.entries(hash(pack.manifest.files))
    .filter(([path, sha]) => hash(previous.manifest.files)[path] !== sha)
    .map(([path]) => path)
    .sort();
  assert.deepEqual(changed, ['CREDITS.md', 'prompts/implement.md', 'prompts/pr.md', 'skills/triage/SKILL.md']);
  const files = await skillPackGuestFiles('factory-skills-v14', 'builder');
  for (const prompt of skillPackForRole(pack, 'builder').prompts) {
    assert.doesNotMatch(prompt.content, /factory-skills-v13\//, prompt.name);
    for (const cited of prompt.content.match(/\/artifacts\/factory\/skill-pack\/[A-Za-z0-9._/-]+\.md/g) ?? []) assert.ok(files.includes(cited), cited);
  }
});

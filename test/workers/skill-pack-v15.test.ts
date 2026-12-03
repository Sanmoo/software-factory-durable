import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { builderSkillPacks, loadSkillPack, skillPackForRole, skillPackGuestFiles, triagerActivationPrompt } from '../../src/workers/skill-pack.js';

// factory-skills-v15 = v14 plus public pages in the Builder's reach: `implement` preserves a public page the Ticket cites, and `triage`
// takes the Builder's reach to be exactly what the activation lists. Earlier versions are never edited.
const v14 = builderSkillPacks['factory-skills-v14'];
const v15 = builderSkillPacks['factory-skills-v15'];
const flat = (text: string) => text.replace(/\s+/g, ' ');
const builderRules = [
  'A public HTTP(S) page that opens without authentication is within your reach',
  'download it to a file in the Sandbox',
  'copy that file into `/artifacts/spec/vN/`',
  'its URL as `"origin"` and `"revision": null`',
  'A page that does not open, asks for authentication or comes incomplete is an inaccessible required source (step 6)',
  'never a reason to seek broader access',
];
const triagerRules = [
  'That reach is exactly what the activation prompt lists',
  'The results of your own tools (your clones and your MCP tools) never reach the Builder',
];

test('the factory-skills-v15 manifest names v15 and hashes every file', async () => {
  const pack = await loadSkillPack(v15.directory, 'factory-skills-v15');
  assert.deepEqual([pack.id, pack.version, pack.manifest.guestDirectory], ['factory-skills-v15', '15.0.0', '/artifacts/factory/skill-pack/factory-skills-v15']);
  for (const file of pack.manifest.files)
    assert.equal(
      createHash('sha256')
        .update(await readFile(join(v15.directory, file.path)))
        .digest('hex'),
      file.sha256,
      file.path,
    );
});

test('the Builder preserves a cited public page as a required source and treats it as inaccessible when it does not open', async () => {
  const skill = flat(await readFile(join(v15.directory, 'skills/implement/SKILL.md'), 'utf8'));
  for (const rule of builderRules) assert.ok(skill.includes(rule), rule);
  const before = flat(await readFile(join(v14.directory, 'skills/implement/SKILL.md'), 'utf8'));
  assert.ok(!builderRules.some(rule => before.includes(rule)), 'v14 stays unchanged');
});

test('the Triager takes the Builder reach from the activation alone, without fixed examples of what lies outside', async () => {
  const skill = flat(await readFile(join(v15.directory, 'skills/triage/SKILL.md'), 'utf8'));
  for (const rule of triagerRules) assert.ok(skill.includes(rule), rule);
  assert.ok(!skill.includes('a document elsewhere, the result of an MCP tool, another repository'), 'no fixed list of what lies outside');
  const prompt = flat(
    await triagerActivationPrompt(await loadSkillPack(v15.directory, 'factory-skills-v15'), {
      ticket: 'T',
      origin: 'O',
      candidateRepositories: 'C',
      openBlockers: 'B',
      builderReach: 'R',
      remainingInvestigationTime: 'M',
    }),
  );
  assert.ok(prompt.includes(triagerRules[0]!), 'the skill text travels in the activation prompt');
});

test('factory-skills-v15 keeps every other file of v14, with guest paths pointing at v15', async () => {
  const pack = await loadSkillPack(v15.directory, 'factory-skills-v15');
  const previous = await loadSkillPack(v14.directory, 'factory-skills-v14');
  const hash = (files: readonly { path: string; sha256: string }[]) => Object.fromEntries(files.map(file => [file.path, file.sha256]));
  const changed = Object.entries(hash(pack.manifest.files))
    .filter(([path, sha]) => hash(previous.manifest.files)[path] !== sha)
    .map(([path]) => path)
    .sort();
  assert.deepEqual(changed, ['CREDITS.md', 'prompts/implement.md', 'prompts/pr.md', 'skills/implement/SKILL.md', 'skills/triage/SKILL.md']);
  const files = await skillPackGuestFiles('factory-skills-v15', 'builder');
  for (const prompt of skillPackForRole(pack, 'builder').prompts) {
    assert.doesNotMatch(prompt.content, /factory-skills-v14\//, prompt.name);
    for (const cited of prompt.content.match(/\/artifacts\/factory\/skill-pack\/[A-Za-z0-9._/-]+\.md/g) ?? []) assert.ok(files.includes(cited), cited);
  }
});

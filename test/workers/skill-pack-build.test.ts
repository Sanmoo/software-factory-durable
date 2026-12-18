import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { buildSkillPack, skillPackDirectoryMarker } from '../../scripts/skill-pack/materialize.ts';

// The build of the pack, driven against a source and an output of the test's own: the id comes from the content of the source, and the
// pack it writes carries that id in its folder, its manifest and the guest paths of its prompts (docs/adr/0030-skill-pack-id-from-content.md).
const promptText = `Read \`${skillPackDirectoryMarker}/skills/implement/SKILL.md\` and follow it.\n`;
const skillText = '---\nname: implement\n---\nImplement the Ticket.\n';
const manifest = {
  skills: [{ name: 'implement', path: 'skills/implement/SKILL.md', description: 'Implement.', modelInvocation: false, role: 'builder' }],
  prompts: [{ name: 'implement', path: 'prompts/implement.md', description: 'Start.', role: 'builder' }],
  files: [
    { path: 'prompts/implement.md', origin: { package: 'software-factory', license: 'factory-own' }, change: 'factory-own' },
    { path: 'skills/implement/SKILL.md', origin: { package: 'software-factory', license: 'factory-own' }, change: 'factory-own' },
  ],
};
const sha256 = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'skill-pack-build-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(root, 'source', path)), { recursive: true });
    writeFileSync(join(root, 'source', path), text);
  };
  const source = (files: Record<string, string> = {}) => {
    rmSync(join(root, 'source'), { recursive: true, force: true });
    const all = {
      'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`,
      'prompts/implement.md': promptText,
      'skills/implement/SKILL.md': skillText,
      ...files,
    };
    for (const [path, text] of Object.entries(all)) write(path, text);
  };
  const output = join(root, 'packs');
  const build = () => buildSkillPack(join(root, 'source'), output);
  const read = (id: string, path: string) => readFileSync(join(output, id, path), 'utf8');
  return { source, build, read, output };
}

test('the pack takes an id derived from the content of the source, and the same content always gives the same id', t => {
  const { source, build, read, output } = workspace(t);
  source();
  const id = build();
  assert.match(id, /^factory-skills-[0-9a-f]{12}$/);
  assert.deepEqual(readdirSync(output), [id], 'the output holds this one pack, in the folder of its id');
  const written = JSON.parse(read(id, 'manifest.json')) as { id: string; version: string; guestDirectory: string };
  assert.deepEqual([written.id, written.guestDirectory], [id, `/artifacts/factory/skill-pack/${id}`]);
  assert.equal(typeof written.version, 'string');
  assert.equal(build(), id, 'building the same source again gives the same id');
  source({ 'skills/implement/SKILL.md': `${skillText} ` });
  const changed = build();
  assert.notEqual(changed, id, 'one byte more in a file gives another id');
  assert.deepEqual(readdirSync(output), [changed], 'the output is rebuilt whole: the pack of the earlier content is gone');
  source({ 'skills/implement/OTHER.md': skillText });
  assert.notEqual(build(), id, 'a file more gives another id');
});

test('the built prompts carry the guest path of the id, and the manifest the hash of every file it lists', t => {
  const { source, build, read } = workspace(t);
  source();
  const id = build();
  assert.equal(read(id, 'prompts/implement.md'), `Read \`/artifacts/factory/skill-pack/${id}/skills/implement/SKILL.md\` and follow it.\n`);
  const written = JSON.parse(read(id, 'manifest.json')) as { files: { path: string; sha256: string }[] };
  assert.deepEqual(
    written.files.map(file => [file.path, file.sha256]),
    [
      ['prompts/implement.md', sha256(`Read \`/artifacts/factory/skill-pack/${id}/skills/implement/SKILL.md\` and follow it.\n`)],
      ['skills/implement/SKILL.md', sha256(skillText)],
    ],
  );
});

test('a source that declares its id, version or guest directory is refused, and nothing is written', t => {
  const { source, build, output } = workspace(t);
  for (const field of ['id', 'version', 'guestDirectory']) {
    source({ 'manifest.json': JSON.stringify({ [field]: 'factory-skills-v39', ...manifest }) });
    assert.throws(build, new RegExp(`SKILL_PACK_SOURCE_DECLARES_ID: .*${field}`), field);
    assert.throws(() => readdirSync(output), /ENOENT/, `${field}: no pack is written`);
  }
});

test('a marker left in a built file is refused', t => {
  const { source, build, output } = workspace(t);
  source({
    'skills/implement/SKILL.md': `${skillText}See ${skillPackDirectoryMarker}/skills/tdd/SKILL.md.\n`,
  });
  assert.throws(build, /SKILL_PACK_MARKER_LEFT: skills\/implement\/SKILL\.md/);
  assert.throws(() => readdirSync(output), /ENOENT/, 'no pack is written');
});

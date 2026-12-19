import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { configurationDocument, parseFactoryDefinition } from '../../src/entrypoints/configuration-schema.js';

// The copyable factory.yaml of the installation guide, read from the guide itself: what an Operator pastes is what the schema accepts.
const guide = new URL('../../../docs/local-installation.md', import.meta.url);

async function exampleAfter(marker: string): Promise<string> {
  const text = await readFile(guide, 'utf8');
  const start = text.indexOf(marker);
  assert.notEqual(start, -1, `the guide says: ${marker}`);
  const open = text.indexOf('```yaml\n', start);
  const close = text.indexOf('```', open + 8);
  return text.slice(open + 8, close);
}

test('the guide’s copyable example gives each of the five roles a Profile of its own, and the schema accepts it', async () => {
  const result = parseFactoryDefinition(configurationDocument(await exampleAfter('Um exemplo copiável dos cinco papéis')));
  assert.equal(result.valid, true, JSON.stringify(result));
  if (!result.valid) return;
  const roles = ['builder', 'standards', 'spec', 'triager', 'retro'] as const;
  assert.deepEqual(Object.keys(result.effective.modelProfiles).sort(), [...roles].sort());
  for (const role of roles) assert.equal(result.effective.models[role]?.modelProfile, role, `${role} runs the Profile of its own`);
});

test('the guide’s first example of the Factory definition is a version 2 document whose roles name their Profiles', async () => {
  const example = await exampleAfter('O `factory.yaml`:');
  const document = configurationDocument(example) as { schemaVersion: number; modelProfiles: object; models: Record<string, string> };
  assert.equal(document.schemaVersion, 2);
  assert.deepEqual(Object.keys(document.models), ['builder', 'standards', 'spec', 'triager']);
  assert.deepEqual(Object.keys(document.modelProfiles), ['builder', 'standards', 'spec', 'triager']);
});

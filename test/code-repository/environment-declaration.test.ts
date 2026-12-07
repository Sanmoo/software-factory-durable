import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseEnvironmentDeclaration } from '../../src/code-repository/index.js';

test('the YAML parse is data only (no anchors/aliases/tags, unique keys) and a JDK 25 declaration like the one of the pilot repository is valid', () => {
  const proposed = parseEnvironmentDeclaration(Buffer.from('schemaVersion: 1\napk:\n  - name: openjdk25-jdk\n    version: 25.0.5.1_p2-r0\n'));
  assert.deepEqual(proposed, { valid: true, declaration: { schemaVersion: 1, apk: [{ name: 'openjdk25-jdk', version: '25.0.5.1_p2-r0' }], images: [] } });
  const invalid = (text: string) => {
    const result = parseEnvironmentDeclaration(Buffer.from(text));
    return result.valid ? null : result.errors[0]!.message;
  };
  assert.match(invalid('schemaVersion: 1\napk: &a []\nimages: *a\n')!, /anchors, aliases and explicit tags/);
  assert.match(invalid('schemaVersion: !!int 1\napk: []\n')!, /anchors, aliases and explicit tags/);
  assert.match(invalid('schemaVersion: 1\nschemaVersion: 1\napk: []\n')!, /YAML syntax/);
  assert.match(invalid('schemaVersion: 1\napk: [\n')!, /YAML syntax/);
  assert.match(invalid('---\nschemaVersion: 1\napk: []\n---\nx: 1\n')!, /YAML syntax/, 'one document only');
  assert.match(invalid(`schemaVersion: 1\napk: []\n#${'x'.repeat(70000)}\n`)!, /larger than 65536 bytes/);
  assert.equal(parseEnvironmentDeclaration(Buffer.from([0xff, 0xfe])).valid, false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decideFormat, knownFormats, migrationPath, migrationPathId, supportedMigrations } from '../../src/control/durable/format.js';

// Pure rules of the storage format decision and the migration path (Jira ticket 02). The real storages are in storage-format*.test.ts.
const v1 = { 'factory.request': { 1: 3 }, 'factory.ticket-index': { 1: 1 }, 'factory.work': { 1: 2 }, 'factory.slots': { 1: 1 }, 'factory.question': { 1: 1 } };

test('the installation version names the format; every other kind must belong to it at its exact version', () => {
  assert.deepEqual(decideFormat(2, { 'factory.installation': { 2: 1 }, ...v1 }), { format: 2, problems: [] });
  assert.deepEqual(decideFormat(3, { 'factory.installation': { 3: 1 }, ...v1 }), { format: 3, problems: [] });
  assert.deepEqual(decideFormat(1, { 'factory.installation': { 1: 1 }, ...v1 }), { format: 1, problems: [] });
  assert.deepEqual(decideFormat(null, {}), { format: null, problems: [] });
  assert.deepEqual(
    decideFormat(11, { 'factory.installation': { 11: 1 } }),
    { format: null, problems: [] },
    'an unknown version is reported per document, not as a format',
  );
  // Unknown kinds are not this rule's business (STORAGE_DOCUMENT_UNKNOWN is reported per document).
  assert.deepEqual(decideFormat(3, { 'factory.installation': { 3: 1 }, 'factory.future': { 1: 1 } }), { format: 3, problems: [] });
});

test('mixed: a kind only a newer format defines, or a version of another format, inside an older format', () => {
  const table = { 2: { 'factory.installation': 2, 'factory.work': 1 }, 3: { 'factory.installation': 3, 'factory.work': 2, 'factory.jira-effect': 1 } };
  assert.deepEqual(decideFormat(2, { 'factory.installation': { 2: 1 }, 'factory.work': { 1: 2 }, 'factory.jira-effect': { 1: 1 } }, table).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.jira-effect is not part of format 2.' },
  ]);
  assert.deepEqual(
    decideFormat(3, { 'factory.installation': { 3: 1 }, 'factory.work': { 1: 1, 2: 1 } }, table).problems,
    [{ code: 'STORAGE_FORMAT_MIXED', detail: 'factory.work version 1 does not belong to format 3.' }],
    'a family partly converted is mixed',
  );
});

test('the migration path is the explicit chain of supported steps: 2→3, and 1→2 then 2→3; nothing is skipped or reversed', () => {
  assert.deepEqual(
    supportedMigrations.map(item => [item.id, item.from, item.to]),
    [
      ['factory-storage-1-to-2', 1, 2],
      ['factory-storage-2-to-3', 2, 3],
      ['factory-storage-3-to-4', 3, 4],
      ['factory-storage-4-to-5', 4, 5],
      ['factory-storage-5-to-6', 5, 6],
      ['factory-storage-6-to-7', 6, 7],
      ['factory-storage-7-to-8', 7, 8],
      ['factory-storage-8-to-9', 8, 9],
      ['factory-storage-9-to-10', 9, 10],
    ],
  );
  assert.deepEqual(
    migrationPath(7, 9)?.map(item => item.id),
    ['factory-storage-7-to-8', 'factory-storage-8-to-9'],
  );
  assert.equal(migrationPath(9, 8), null, 'no way back from format 9');
  assert.deepEqual(
    migrationPath(8, 10)?.map(item => item.id),
    ['factory-storage-8-to-9', 'factory-storage-9-to-10'],
  );
  assert.equal(migrationPath(10, 9), null, 'no way back from format 10');
  assert.deepEqual(
    migrationPath(6, 8)?.map(item => item.id),
    ['factory-storage-6-to-7', 'factory-storage-7-to-8'],
  );
  assert.equal(migrationPath(8, 7), null, 'no way back from format 8');
  assert.deepEqual(
    migrationPath(5, 7)?.map(item => item.id),
    ['factory-storage-5-to-6', 'factory-storage-6-to-7'],
  );
  assert.equal(migrationPath(7, 6), null, 'no way back from format 7');
  assert.deepEqual(
    migrationPath(4, 6)?.map(item => item.id),
    ['factory-storage-4-to-5', 'factory-storage-5-to-6'],
  );
  assert.equal(migrationPath(6, 5), null, 'no way back from format 6');
  assert.deepEqual(
    migrationPath(4, 5)?.map(item => item.id),
    ['factory-storage-4-to-5'],
  );
  assert.equal(migrationPath(5, 4), null, 'no way back from format 5');
  assert.deepEqual(
    migrationPath(3, 4)?.map(item => item.id),
    ['factory-storage-3-to-4'],
  );
  assert.equal(migrationPathId(migrationPath(1, 4)!), 'factory-storage-1-to-2,factory-storage-2-to-3,factory-storage-3-to-4');
  assert.equal(migrationPath(4, 3), null, 'no way back from format 4');
  assert.deepEqual(
    migrationPath(2, 3)?.map(item => item.id),
    ['factory-storage-2-to-3'],
  );
  assert.deepEqual(
    migrationPath(1, 3)?.map(item => item.id),
    ['factory-storage-1-to-2', 'factory-storage-2-to-3'],
  );
  assert.deepEqual(
    migrationPath(1, 2)?.map(item => item.id),
    ['factory-storage-1-to-2'],
  );
  assert.equal(migrationPath(3, 3), null);
  assert.equal(migrationPath(3, 2), null, 'no reverse migration');
  assert.equal(migrationPath(0, 3), null);
  assert.equal(migrationPath(1, 3, [{ id: 'only-2-to-3', from: 2, to: 3 }]), null, 'a missing step is never skipped');
  assert.equal(migrationPathId(migrationPath(1, 3)!), 'factory-storage-1-to-2,factory-storage-2-to-3');
});

test('the release manifest declares exactly the migrations and the document matrix Control enforces', async () => {
  const { controlStorageCompatibility } = await import('../../src/contracts/index.js');
  assert.deepEqual([controlStorageCompatibility.format, [...controlStorageCompatibility.migratesFrom]], [10, [1, 2, 3, 4, 5, 6, 7, 8, 9]]);
  assert.deepEqual(
    [...controlStorageCompatibility.migrations],
    supportedMigrations.map(item => item.id),
  );
  const current = Object.fromEntries(Object.entries(controlStorageCompatibility.documents).map(([kind, version]) => [kind, { [version]: 1 }]));
  assert.deepEqual(decideFormat(10, current), { format: 10, problems: [] });
  assert.equal(controlStorageCompatibility.documents['factory.installation'], 10);
});

test('rules: format 6 is format 5 with another identity and the Works in version 2; a Work of version 1 in it is mixed', () => {
  assert.deepEqual(knownFormats[6], { ...knownFormats[5], 'factory.installation': 6, 'factory.work': 2 });
  const questions = { 'factory.question': { 1: 1 } };
  assert.deepEqual(decideFormat(6, { 'factory.installation': { 6: 1 }, 'factory.work': { 2: 2 }, ...questions }), { format: 6, problems: [] });
  assert.deepEqual(decideFormat(6, { 'factory.installation': { 6: 1 }, 'factory.work': { 1: 1, 2: 1 }, ...questions }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.work version 1 does not belong to format 6.' },
  ]);
});

test('rules: format 5 is format 4 with another identity and the Slots as one record per Sandbox adapter; a format-4 Slots record in it is mixed', () => {
  assert.deepEqual(knownFormats[5], { ...knownFormats[4], 'factory.installation': 5, 'factory.slots': 2 });
  const works = { 'factory.work': { 1: 2 }, 'factory.question': { 1: 1 } };
  assert.deepEqual(decideFormat(5, { 'factory.installation': { 5: 1 }, 'factory.slots': { 2: 2 }, ...works }), { format: 5, problems: [] });
  assert.deepEqual(decideFormat(5, { 'factory.installation': { 5: 1 }, 'factory.slots': { 1: 1 }, ...works }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.slots version 1 does not belong to format 5.' },
  ]);
});

test('rules: format 4 is format 3 with another identity plus the Triage request kinds and the admission refusal; a release that knows no Triage finds no format in it', () => {
  const { 4: four, 5: _five, 6: _six, ...beforeTriage } = knownFormats;
  assert.deepEqual(four, {
    ...knownFormats[3],
    'factory.installation': 4,
    'factory.triage-request': 1,
    'factory.triage-index': 1,
    'factory.triage-verdict': 1,
    'factory.admission-refusal': 1,
  });
  const works = { 'factory.work': { 1: 2 }, 'factory.slots': { 1: 1 }, 'factory.question': { 1: 1 }, 'factory.jira-comment': { 1: 1 } };
  // The same Works, Slots and Questions belong to both formats unchanged: only the installation version tells them apart.
  assert.deepEqual(decideFormat(3, { 'factory.installation': { 3: 1 }, ...works }), { format: 3, problems: [] });
  assert.deepEqual(decideFormat(4, { 'factory.installation': { 4: 1 }, ...works }), { format: 4, problems: [] });
  // A release whose table ends at format 3 (it knows no Triage) establishes no format for an installation of version 4.
  assert.deepEqual(decideFormat(4, { 'factory.installation': { 4: 1 }, ...works }, beforeTriage), { format: null, problems: [] });
  // A Triage request inside a storage still identified as format 3 is mixed: the migration is what opens the room for it.
  assert.deepEqual(decideFormat(3, { 'factory.installation': { 3: 1 }, 'factory.triage-request': { 1: 1 } }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.triage-request is not part of format 3.' },
  ]);
});

test('rules: format 7 is format 6 with another identity and the Works in version 3; a Work of version 2 in it is mixed', () => {
  assert.deepEqual(knownFormats[7], { ...knownFormats[6], 'factory.installation': 7, 'factory.work': 3 });
  const questions = { 'factory.question': { 1: 1 } };
  assert.deepEqual(decideFormat(7, { 'factory.installation': { 7: 1 }, 'factory.work': { 3: 2 }, ...questions }), { format: 7, problems: [] });
  assert.deepEqual(decideFormat(7, { 'factory.installation': { 7: 1 }, 'factory.work': { 2: 1, 3: 1 }, ...questions }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.work version 2 does not belong to format 7.' },
  ]);
});

test('rules: format 8 is format 7 with another identity, the Works in version 4 and the Questions in version 2; an older Question in it is mixed', () => {
  assert.deepEqual(knownFormats[8], { ...knownFormats[7], 'factory.installation': 8, 'factory.work': 4, 'factory.question': 2 });
  assert.deepEqual(decideFormat(8, { 'factory.installation': { 8: 1 }, 'factory.work': { 4: 2 }, 'factory.question': { 2: 3 } }), { format: 8, problems: [] });
  assert.deepEqual(decideFormat(8, { 'factory.installation': { 8: 1 }, 'factory.work': { 4: 2 }, 'factory.question': { 1: 1, 2: 2 } }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.question version 1 does not belong to format 8.' },
  ]);
  assert.deepEqual(decideFormat(7, { 'factory.installation': { 7: 1 }, 'factory.work': { 3: 2 }, 'factory.question': { 2: 1 } }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.question version 2 does not belong to format 7.' },
  ]);
});

test('rules: format 9 is format 8 with another identity, the Works in version 5, the Questions in version 3, the refusals in version 2 and no Jira comment document; an older one in it is mixed, and a release that knows no format 9 finds none', () => {
  const { 'factory.jira-comment': _retired, ...eight } = knownFormats[8]!;
  assert.deepEqual(knownFormats[9], {
    ...eight,
    'factory.installation': 9,
    'factory.work': 5,
    'factory.question': 3,
    'factory.admission-refusal': 2,
  });
  for (const format of [3, 4, 5, 6, 7, 8]) assert.equal(knownFormats[format]!['factory.jira-comment'], 1, `format ${format}`);
  const questions = { 'factory.question': { 3: 1 } };
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.work': { 5: 2 }, ...questions }), { format: 9, problems: [] });
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.work': { 4: 1, 5: 1 }, ...questions }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.work version 4 does not belong to format 9.' },
  ]);
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.work': { 5: 2 }, 'factory.question': { 2: 1, 3: 1 } }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.question version 2 does not belong to format 9.' },
  ]);
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.admission-refusal': { 1: 1 }, ...questions }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.admission-refusal version 1 does not belong to format 9.' },
  ]);
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.jira-comment': { 1: 1 }, ...questions }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.jira-comment is not part of format 9.' },
  ]);
  const { 9: _nine, 10: _ten, ...beforeConversation } = knownFormats;
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.work': { 5: 2 }, ...questions }, beforeConversation), {
    format: null,
    problems: [],
  });
});

test('rules: format 10 is format 9 with another identity plus the Retro documents; a Retro inside an older format is mixed', () => {
  const retro = { 'factory.retro': 1, 'factory.retro-index': 1 };
  assert.deepEqual(knownFormats[10], { ...knownFormats[9], 'factory.installation': 10, ...retro });
  // Formats 4 to 9 know no Retro at all: only the current one declares its kinds.
  for (const format of [4, 5, 6, 7, 8, 9]) assert.equal(knownFormats[format]!['factory.retro'], undefined, `format ${format}`);
  assert.deepEqual(decideFormat(10, { 'factory.installation': { 10: 1 }, 'factory.retro': { 1: 1 } }), { format: 10, problems: [] });
  assert.deepEqual(decideFormat(9, { 'factory.installation': { 9: 1 }, 'factory.retro': { 1: 1 } }).problems, [
    { code: 'STORAGE_FORMAT_MIXED', detail: 'factory.retro is not part of format 9.' },
  ]);
});

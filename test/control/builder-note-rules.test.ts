import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builderNoteTextCode } from '../../src/contracts/index.js';
import { builderNoteCommentBody, builderNoteOwed, builderNoteRecordable } from '../../src/control/rules/builder-notes.js';

test('the comment of a Nota do Builder opens with the fixed header, names the Work and the Execution, and then shows the note', () => {
  const body = builderNoteCommentBody({ workId: 'work-1', executionId: 'execution-1', text: 'Causa: o cache.\n\nMedições: 1,2 s → 0,3 s.' });
  const [header, ...rest] = body.split('\n');
  assert.equal(header, '**Nota do Builder, gerada por IA** — Work `work-1`, Execution `execution-1`,');
  assert.ok(rest.join('\n').endsWith('\nCausa: o cache.\n\nMedições: 1,2 s → 0,3 s.'), 'the note is the last part, as the Builder wrote it');
});

test('a note is owed while its Work is not cancelled; a cancelled Work publishes none of them', () => {
  assert.equal(builderNoteOwed({ result: 'open' }), true);
  assert.equal(builderNoteOwed({ result: 'delivered' }), true);
  assert.equal(builderNoteOwed({ result: 'closed-unmerged' }), true);
  assert.equal(builderNoteOwed({ result: 'cancelled' }), false);
});

test('only a text the Builder could have written is recorded from the Records: not empty, not oversized, no control characters', () => {
  assert.equal(builderNoteTextCode('Causa medida.'), null);
  assert.equal(builderNoteRecordable({ text: 'Causa medida.' }), true);
  assert.equal(builderNoteTextCode(''), 'BUILDER_NOTE_EMPTY');
  assert.equal(builderNoteRecordable({ text: '' }), false);
  assert.equal(builderNoteTextCode('a'.repeat(10000)), null, 'the bound itself is accepted');
  assert.equal(builderNoteTextCode('a'.repeat(10001)), 'BUILDER_NOTE_TOO_LONG');
  assert.equal(builderNoteRecordable({ text: 'a'.repeat(10001) }), false);
  assert.equal(builderNoteTextCode('Causa\u0007medida'), 'BUILDER_NOTE_CONTROL_CHARACTERS');
  assert.equal(builderNoteTextCode('Duas linhas\ncom tab\taceito'), null, 'a line break and a tab are readable text');
});

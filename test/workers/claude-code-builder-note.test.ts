import assert from 'node:assert/strict';
import { test } from 'node:test';
import { observeBuilderNoteRecords } from '../../src/workers/note-observation.js';
import { remainingMs } from '../runner/budget.js';
import { context } from './claude-code-guest.fixture.js';
import { buildInProcess, reviewInProcess } from './claude-code-harness.fixture.js';

// A Builder's ticket_note on the Claude Code Harness, by import, with the Harness doubled: the note is validated and preserved with the
// Work's Records, nothing is sent anywhere, and the activation goes on after a refusal and after an accepted note. A Reviewer's session is
// never offered the tool. What only the binary or the worker process does is proved in claude-code-builder-process.test.ts; the Pi's own
// session is proved in builder-note-session.test.ts.
const builder = { workId: context.workId, executionId: context.executionId };
const longNote = 'a'.repeat(10001);

/** What one refusal mode sends before the valid note, and the code the Builder must read back. */
const refusals = [
  { mode: 'empty', text: '   ', code: 'BUILDER_NOTE_EMPTY' },
  { mode: 'long', text: longNote, code: 'BUILDER_NOTE_TOO_LONG' },
  { mode: 'control', text: 'Causa\u0007medida', code: 'BUILDER_NOTE_CONTROL_CHARACTERS' },
  { mode: 'secret', text: 'A chave é synthetic-secret', code: 'BUILDER_NOTE_CONTAINS_SECRET' },
] as const;

const noteText = 'Causa: o cache não era invalidado. Medições: 1,2 s antes, 0,3 s depois.';
const note = (text: string) => ({ toolUse: { name: 'mcp__factory__ticket_note', input: { text } } });
const preserved = 'was preserved with the records of this Work';

for (const refusal of refusals)
  test(
    `a Builder's ticket_note on Claude Code refuses ${refusal.mode} at once, says what to correct, and goes on: the next note is preserved`,
    { timeout: remainingMs() },
    async t => {
      const run = await buildInProcess(t, [note(refusal.text), note(noteText), { text: 'Continuei depois das notas.' }]);
      assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
      assert.equal(run.harness.requests, 3, 'the activation continues after the refusal and after the accepted note');
      const [rejected, accepted] = run.harness.calls;
      assert.deepEqual([rejected!.name, rejected!.result.isError], ['mcp__factory__ticket_note', true]);
      assert.match(JSON.stringify(rejected!.result.content), new RegExp(`${refusal.code}:`), 'the Builder reads the code and what to correct');
      assert.doesNotMatch(JSON.stringify(rejected!.result.content), new RegExp(preserved), 'the refused note is not preserved');
      assert.match(JSON.stringify(accepted!.result.content), new RegExp(preserved));
      const observed = await observeBuilderNoteRecords(run.records, builder);
      assert.equal(observed.kind, 'notes');
      assert.deepEqual(observed.kind === 'notes' ? observed.notes.map(item => item.text) : [], [noteText], 'only the accepted note is preserved');
      assert.deepEqual(run.disk.calls, [], 'the note has no effect on the guest');
    },
  );

test(
  'a Builder on Claude Code records three notes in an Execution; the fourth is refused with the limit, and the Tool preserves the three',
  { timeout: remainingMs() },
  async t => {
    const notes = ['Causa: a fila cresceu.', 'Medição antes: 1,2 s.', 'Medição depois: 0,3 s.'];
    const run = await buildInProcess(t, [...notes.map(note), note('A quarta nota.'), { text: 'Continuei depois das notas.' }]);
    assert.equal(run.result.status, 'completed', JSON.stringify(run.result));
    assert.equal(run.harness.requests, 5);
    const results = run.harness.calls.map(call => JSON.stringify(call.result.content));
    assert.ok(
      results.some(text => text.includes('BUILDER_NOTE_LIMIT_REACHED:')),
      results.join('\n'),
    );
    assert.equal(results.filter(text => text.includes(preserved)).length, 3);
    const observed = await observeBuilderNoteRecords(run.records, builder);
    assert.deepEqual(observed.kind === 'notes' ? observed.notes.map(item => item.text) : [], notes, 'the fourth note was never preserved');
  },
);

test('a Reviewer on Claude Code is never offered ticket_note, and the Builder always is', { timeout: remainingMs() }, async t => {
  const verdict =
    '```json\n' +
    JSON.stringify({
      role: 'spec',
      conclusion: 'clean',
      coverage: { scope: 'broad', justification: 'Whole proposal and its preserved sources.', examined: [] },
      findings: [],
      limitations: [],
    }) +
    '\n```\n';
  const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] };
  const reviewed = await reviewInProcess(t, [{ text: verdict }], { review });
  assert.equal(reviewed.result.opinion.conclusion, 'clean', JSON.stringify(reviewed.result.opinion));
  const announced = reviewed.harness.options[0]!.allowedTools ?? [];
  assert.ok(announced.length > 0, 'the reviewer session announces its own tools');
  for (const name of announced) assert.notEqual(name, 'mcp__factory__ticket_note', 'a reviewer was offered ticket_note');
  const built = await buildInProcess(t, [{ text: 'Done.' }]);
  assert.ok((built.harness.options[0]!.allowedTools ?? []).includes('mcp__factory__ticket_note'), 'the Builder is offered ticket_note');
});

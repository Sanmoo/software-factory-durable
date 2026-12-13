import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '#factory-pi';
import { nativeOwner } from '../sandbox/native-owner.fixture.js';
import { createRecords } from '../../src/records/index.js';
import type { ToolContext } from '../../src/sandbox/index.js';
import { observeBuilderNoteRecords } from '../../src/workers/note-observation.js';
import { offlineProvider, offlineSession, type Turn } from './offline-session.fixture.js';

// A Builder's ticket_note, by import: the note is validated and preserved with the Work's Records, nothing is sent anywhere, and the
// activation goes on after a refusal and after an accepted note. A reviewer's session is never offered the tool.
const builder: ToolContext = {
  workId: 'note-work',
  executionId: 'note-exec',
  invocationId: 'note-invocation',
  role: 'builder',
  environmentRef: 'note-env',
  bootRef: 'note-boot',
  phaseId: 'note-phase',
};
const secrets = ['synthetic-secret'];
const longNote = 'a'.repeat(10001);

/** What one refusal mode sends before the valid note, and the code the Builder must read back. */
const refusals = [
  { mode: 'empty', text: '   ', code: 'BUILDER_NOTE_EMPTY' },
  { mode: 'long', text: longNote, code: 'BUILDER_NOTE_TOO_LONG' },
  { mode: 'control', text: 'Causa\u0007medida', code: 'BUILDER_NOTE_CONTROL_CHARACTERS' },
  { mode: 'secret', text: 'A chave é synthetic-secret', code: 'BUILDER_NOTE_CONTAINS_SECRET' },
] as const;

const noteText = 'Causa: o cache não era invalidado. Medições: 1,2 s antes, 0,3 s depois.';

/** One ticket_note call per model turn, in order; once the script is spent, the model's closing message ends the activation. */
const turns =
  (texts: readonly string[]): ((body: string, request: number) => Turn) =>
  (_body, request) => {
    const text = texts[request - 1];
    return text === undefined ? { text: 'Continuei depois das notas.' } : { toolCalls: [{ id: `note-${request}`, name: 'ticket_note', arguments: { text } }] };
  };

const toolResults = async (sessionFile: string | null | undefined, directory: string) =>
  SessionManager.open(String(sessionFile), join(directory, 'sessions'))
    .buildSessionContext()
    .messages.filter(message => message.role === 'toolResult')
    .map(message => JSON.stringify(message));

for (const refusal of refusals)
  test(`a Builder's ticket_note refuses ${refusal.mode} at once, says what to correct, and goes on: the next note is preserved`, async t => {
    let guestCalls = 0;
    const f = await nativeOwner(builder, {
      exec() {
        guestCalls++;
        return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
      },
    });
    t.after(() => f.close());
    const provider = offlineProvider(t, turns([refusal.text, noteText]));
    const session = await offlineSession(f, builder, secrets);
    const result = await session.activate('Implement the Ticket.');
    assert.equal(result.status, 'completed');
    assert.equal(provider.requests(), 3, 'the activation continues after the refusal and after the accepted note');
    const results = await toolResults(result.sessionFile, session.directory);
    assert.ok(
      results.some(text => text.includes(`${refusal.code}:`)),
      `the Builder did not read ${refusal.code}: ${results.join('\n')}`,
    );
    assert.ok(results.some(text => text.includes('was preserved with the records of this Work')));
    const records = await createRecords({ root: session.recordsRoot });
    const observed = await observeBuilderNoteRecords(records, builder);
    assert.equal(observed.kind, 'notes');
    assert.deepEqual(observed.kind === 'notes' ? observed.notes.map(note => note.text) : [], [noteText], 'only the accepted note is preserved');
    assert.equal(guestCalls, 0, 'the note has no effect on the guest');
  });

test('a Builder records three notes per Execution; the fourth is refused with the limit, and the Tool preserves the three', async t => {
  const f = await nativeOwner(builder, {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  const notes = ['Causa: a fila cresceu.', 'Medição antes: 1,2 s.', 'Medição depois: 0,3 s.'];
  const provider = offlineProvider(t, turns([...notes, 'A quarta nota.']));
  const session = await offlineSession(f, builder, secrets);
  const result = await session.activate('Implement the Ticket.');
  assert.equal(result.status, 'completed');
  assert.equal(provider.requests(), 5);
  const results = await toolResults(result.sessionFile, session.directory);
  assert.ok(results.some(text => text.includes('BUILDER_NOTE_LIMIT_REACHED:')));
  assert.equal(results.filter(text => text.includes('was preserved with the records')).length, 3);
  const records = await createRecords({ root: session.recordsRoot });
  const observed = await observeBuilderNoteRecords(records, builder);
  assert.deepEqual(observed.kind === 'notes' ? observed.notes.map(note => note.text) : [], notes);
});

test('the fourth note of the SAME Execution is refused even when another Builder invocation of it recorded the first three', async t => {
  const f = await nativeOwner(builder, {
    exec() {
      return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
    },
  });
  t.after(() => f.close());
  const first = ['Causa: a fila cresceu.', 'Medição antes: 1,2 s.', 'Medição depois: 0,3 s.'];
  offlineProvider(t, turns([...first, 'Continuei.']));
  const one = await offlineSession(f, builder, secrets);
  assert.equal((await one.activate('Implement the Ticket.')).status, 'completed');
  // Another invocation of the same Execution (a swap or a correction opens one): the bound of three is the Execution's.
  const later = { ...builder, invocationId: 'note-invocation-2', phaseId: 'builder-preservation' };
  offlineProvider(t, turns(['A quarta nota da mesma Execution.']));
  const two = await offlineSession(f, later, secrets);
  const result = await two.activate('Record the note.');
  assert.equal(result.status, 'completed');
  const results = await toolResults(result.sessionFile, two.directory);
  assert.ok(
    results.some(text => text.includes('BUILDER_NOTE_LIMIT_REACHED:')),
    results.join('\n'),
  );
  const records = await createRecords({ root: two.recordsRoot });
  const observed = await observeBuilderNoteRecords(records, builder);
  assert.deepEqual(observed.kind === 'notes' ? observed.notes.map(note => note.text) : [], first, 'the fourth note was never preserved');
});

test('a reviewer session is never offered ticket_note, and the Builder always is', async t => {
  const offered: string[][] = [];
  const f = await nativeOwner(
    { ...builder, role: 'spec', invocationId: 'review-invocation', phaseId: 'review-r1' },
    {
      exec() {
        return { async *output() {}, result: Promise.resolve({ exitCode: 0 }) };
      },
    },
  );
  t.after(() => f.close());
  offlineProvider(t, body => {
    offered.push(((JSON.parse(body) as { tools?: { function: { name: string } }[] }).tools ?? []).map(tool => tool.function.name));
    return { text: 'Nenhum achado.' };
  });
  const review = { round: 1, attempt: 1, handoffIndexSha256: 'e'.repeat(64), required: [], missing: [] };
  const session = await offlineSession(f, { ...builder, role: 'spec', invocationId: 'review-invocation', phaseId: 'review-r1' }, secrets);
  await session.activate('Review round 1.', { review });
  assert.ok(offered.length > 0);
  assert.ok(offered[0]!.length > 0, 'the reviewer session offers its own tools');
  for (const tools of offered) assert.ok(!tools.includes('ticket_note'), `a reviewer was offered ticket_note: ${tools.join(', ')}`);
});

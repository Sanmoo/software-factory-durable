import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createRecords } from '../../src/records/index.js';
import { builderNoteSha256 } from '../../src/workers/builder-note.js';
import { observeBuilderNoteRecords } from '../../src/workers/note-observation.js';

// Integration (I) with the REAL protected Records (temporary private root): the notes facet the Control reads when an Execution ends. The
// record is written here with the tool's own shape (callId `ticket-note-<id>`); not evidence of a real Builder or of a model.
const nid = (n: number) => `4b9c6a52-3d3e-4c8f-9a51-${String(n).padStart(12, '0')}`;
const context = (invocationId: string, noteId: string) => ({
  workId: 'w1',
  executionId: 'e1',
  invocationId,
  role: 'builder' as const,
  environmentRef: 'env1',
  bootRef: 'boot1',
  callId: `ticket-note-${noteId}`,
});
const noted = (noteId: string, text: string, recordedAt: string) => ({
  version: 1,
  kind: 'builder-note',
  noteId,
  text,
  sha256: builderNoteSha256(text),
  recordedAt,
  phaseId: 'builder-initial',
  toolCallId: 'call-1',
});
const observed = (noteId: string, invocationId: string, text: string, recordedAt: string, reference: { workId: string; id: string }) => ({
  noteId,
  invocationId,
  text,
  sha256: builderNoteSha256(text),
  recordedAt,
  reference,
});

test('the notes an Execution preserved come whole, oldest first, whichever of its Builder invocations wrote them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-builder-note-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = await createRecords({ root });
  const observe = () => observeBuilderNoteRecords(records, { workId: 'w1', executionId: 'e1' });
  assert.deepEqual(await observe(), { kind: 'absent' }, 'no record under an intact root: the Builder noted nothing');
  // Another Execution's note and another kind of record of this one are not the notes of this Execution.
  await records.record({ ...context('builder-a', nid(9)), executionId: 'e9' }, noted(nid(9), 'De outra Execution.', '2026-12-13T10:00:00.000Z'));
  await records.record({ ...context('builder-a', nid(8)), callId: 'worker-start' }, { version: 1, kind: 'worker-start' });
  const second = await records.record(context('builder-b', nid(2)), noted(nid(2), 'Medição depois: 0,3 s.', '2026-12-13T10:00:01.000Z'));
  const first = await records.record(context('builder-a', nid(1)), noted(nid(1), 'Medição antes: 1,2 s.', '2026-12-13T10:00:02.000Z'));
  assert.deepEqual(await observe(), {
    kind: 'notes',
    notes: [
      observed(nid(2), 'builder-b', 'Medição depois: 0,3 s.', '2026-12-13T10:00:01.000Z', second),
      observed(nid(1), 'builder-a', 'Medição antes: 1,2 s.', '2026-12-13T10:00:02.000Z', first),
    ],
  });
});

test('a text whose hash does not match, and a fourth note of ONE invocation, are never notes to publish', async t => {
  const root = await mkdtemp(join(tmpdir(), 'factory-builder-note-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const records = await createRecords({ root });
  const observe = () => observeBuilderNoteRecords(records, { workId: 'w1', executionId: 'e1' });
  await records.record(context('builder-a', nid(1)), { ...noted(nid(1), 'Causa real.', '2026-12-13T10:00:00.000Z'), sha256: builderNoteSha256('Outra.') });
  assert.deepEqual(await observe(), { kind: 'uncertain', code: 'BUILDER_NOTE_RECORD_INVALID' });
  const clean = await mkdtemp(join(tmpdir(), 'factory-builder-note-'));
  t.after(() => rm(clean, { recursive: true, force: true }));
  const other = await createRecords({ root: clean });
  for (const n of [1, 2, 3]) await other.record(context('builder-c', nid(n)), noted(nid(n), `Nota ${n}.`, `2026-12-13T10:00:0${n}.000Z`));
  assert.equal((await observeBuilderNoteRecords(other, { workId: 'w1', executionId: 'e1' })).kind, 'notes', 'the three a single invocation may write');
  await other.record(context('builder-c', nid(4)), noted(nid(4), 'Nota 4.', '2026-12-13T10:00:04.000Z'));
  assert.deepEqual(await observeBuilderNoteRecords(other, { workId: 'w1', executionId: 'e1' }), {
    kind: 'uncertain',
    code: 'BUILDER_NOTE_RECORD_MULTIPLE',
  });
});

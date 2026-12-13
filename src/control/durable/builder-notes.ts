import { randomUUID } from 'node:crypto';
import type { BuilderNotesObservation, ObservedBuilderNote } from '../../workers/index.js';
import { builderNoteRecordable } from '../rules/builder-notes.js';
import { currentExecution, guardedChange, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

/** How many Notas do Builder one Work keeps (the most recent): a Repair never grows the record without a bound. */
const notesKept = 50;

/** Whether the Work does not hold this note yet: the same note read again is never recorded twice, and so never published twice. */
function notRecorded(work: Pick<WorkRecord, 'builderNotes'>, note: ObservedBuilderNote) {
  return !(work.builderNotes ?? []).some(item => item.noteId === note.noteId);
}

/**
 * Records the notes one ended Execution preserved INTO the Work of the caller's commit, each as a comment to publish on its Ticket: the live
 * end records them in its own commit, and the reconciliation of an interrupted Execution in the commit that records its end. The same note is
 * never recorded twice, and a text the Builder could not have written is not recorded at all: nothing is invented from it. An unreadable set
 * is recorded as such, never as "nothing was noted".
 */
export function recordNotesOf(
  work: Pick<WorkRecord, 'builderNotes' | 'history'>,
  input: { executionId: string; observation: BuilderNotesObservation | null; at: string },
) {
  const { observation, at, executionId } = input;
  if (!observation || observation.kind === 'absent') return;
  if (observation.kind === 'uncertain') {
    work.history.push({ at, event: 'builder-note-unrecorded', origin: 'controller-dispatch', executionId, detail: observation.code });
    return;
  }
  const valid = observation.notes.filter(note => builderNoteRecordable(note));
  for (const note of valid.filter(note => notRecorded(work, note))) {
    work.builderNotes = [
      ...(work.builderNotes ?? []),
      {
        noteId: note.noteId,
        executionId,
        invocationId: note.invocationId,
        text: note.text,
        recordedAt: note.recordedAt,
        publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
      },
    ].slice(-notesKept);
    work.history.push({ at, event: 'builder-note-recorded', origin: 'controller-dispatch', executionId, detail: note.noteId });
  }
  if (valid.length !== observation.notes.length)
    work.history.push({ at, event: 'builder-note-unrecorded', origin: 'controller-dispatch', executionId, detail: 'BUILDER_NOTE_NOT_RECORDABLE' });
}

/** Records the notes one ended Execution preserved, in ONE commit of the Work; a Work that is no longer this Execution's records none. */
export async function recordBuilderNotes(
  session: Session,
  input: { work_id: string; executionId: string; observation: BuilderNotesObservation | null },
): Promise<void> {
  await guardedChange(session, input.work_id, currentExecution(input.executionId), work =>
    recordNotesOf(work, { executionId: input.executionId, observation: input.observation, at: new Date().toISOString() }),
  );
}

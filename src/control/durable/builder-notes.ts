import { randomUUID } from 'node:crypto';
import type { BuilderNotesObservation, ObservedBuilderNote } from '../../workers/index.js';
import { builderNoteRecordable } from '../rules/builder-notes.js';
import { currentExecution, guardedChange } from './work-record.js';
import type { Session } from './store.js';

/** How many Notas do Builder one Work keeps (the most recent): a Repair never grows the record without a bound. */
const notesKept = 50;

/** What recording the notes of an ended Execution left on the Work. */
export type NotesRecording = 'recorded' | 'none' | 'stale' | 'unreadable';

/**
 * One Nota do Builder as the Work keeps it: its identity, the text, and the comment to publish on the Ticket. A note read again is never
 * recorded twice, and the same note is thus never published twice, whatever happened to the tracker or the controller.
 */
function noted(work: { builderNotes?: { noteId: string }[] }, note: ObservedBuilderNote) {
  return !(work.builderNotes ?? []).some(item => item.noteId === note.noteId);
}

/**
 * Records the notes one ended Execution preserved, each as a comment to publish on the Work's Ticket, in ONE commit of the Work. The notes
 * are informative: a text that could not have been written by the Builder is not recorded and nothing is invented from it, and an unreadable
 * set is recorded as such, never as "nothing was noted".
 */
export async function recordBuilderNotes(
  session: Session,
  input: { work_id: string; executionId: string; invocationId: string; observation: BuilderNotesObservation | null },
): Promise<NotesRecording> {
  const { observation } = input;
  if (!observation || observation.kind === 'absent') return 'none';
  return guardedChange(session, input.work_id, currentExecution(input.executionId), work => {
    const at = new Date().toISOString();
    if (observation.kind === 'uncertain') {
      work.history.push({ at, event: 'builder-note-unrecorded', origin: 'controller-dispatch', executionId: input.executionId, detail: observation.code });
      return 'unreadable' as const;
    }
    const valid = observation.notes.filter(note => builderNoteRecordable(note));
    const recorded = valid.filter(note => noted(work, note));
    for (const note of recorded) {
      work.builderNotes = [
        ...(work.builderNotes ?? []),
        {
          noteId: note.noteId,
          executionId: input.executionId,
          invocationId: input.invocationId,
          text: note.text,
          recordedAt: note.recordedAt,
          publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
        },
      ].slice(-notesKept);
      work.history.push({ at, event: 'builder-note-recorded', origin: 'controller-dispatch', executionId: input.executionId, detail: note.noteId });
    }
    if (valid.length !== observation.notes.length)
      work.history.push({
        at,
        event: 'builder-note-unrecorded',
        origin: 'controller-dispatch',
        executionId: input.executionId,
        detail: 'BUILDER_NOTE_NOT_RECORDABLE',
      });
    return recorded.length > 0 ? ('recorded' as const) : ('none' as const);
  });
}

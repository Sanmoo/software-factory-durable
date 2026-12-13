import { builderNoteHeader, builderNoteTextCode } from '../../contracts/index.js';
import type { BuilderNoteView, WorkView } from '../types.js';

// Pure rules of the Nota do Builder (Builder note) the factory publishes: the text of its comment, whether the Work still owes it, and
// whether a note preserved in the Records may be recorded as it arrived. No I/O, clock or randomness.

/**
 * The comment of a Nota do Builder on a GitHub Ticket: the fixed header that says no person wrote it, with the Work and the Execution it
 * comes from, and then the note as the Builder recorded it. A GitHub comment is headed by the note's own marker, added by the adapter.
 */
export function builderNoteCommentBody(input: { workId: string; executionId: string; text: string }): string {
  return [
    `**${builderNoteHeader}** — Work \`${input.workId}\`, Execution \`${input.executionId}\`,`,
    'recorded by the Builder of this Work and published here by the Software Factory when the Execution ended.',
    '',
    input.text,
  ].join('\n');
}

/**
 * The note is still owed while its Work is not cancelled: a cancelled Work leaves no Nota do Builder on the Ticket, and the notes of earlier
 * Executions stay where they were published.
 */
export const builderNoteOwed = (work: Pick<WorkView, 'result'>) => work.result !== 'cancelled';

/** Whether a note read from the Records may be recorded on the Work as it arrived: a valid text the Builder could have written. */
export const builderNoteRecordable = (note: Pick<BuilderNoteView, 'text'>) => builderNoteTextCode(note.text) === null;

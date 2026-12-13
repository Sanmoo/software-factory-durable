/**
 * The Nota do Builder (Builder note): the text a Builder records during an Execution with `ticket_note`. The tool only validates and
 * preserves it in the Work's Records; the factory publishes it on the Ticket when the Execution ends. The marker makes the publication
 * idempotent and the fixed header says that no person wrote the comment.
 */

/** Stable correlation marker of a published Nota do Builder: the comment's first line is `<!-- software-factory:builder-note:<note-id> -->`. */
export const builderNoteMarkerPrefix = 'software-factory:builder-note:';

/** Characters of one note: a longer text is refused, so the Ticket does not become a log. */
export const builderNoteMaxChars = 10000;

/** Notes one Execution may record: the fourth is refused. */
export const builderNotesPerExecution = 3;

const controlCharacter = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Why a note's text cannot be accepted, in the code the tool refuses it under, or null. */
export function builderNoteTextCode(text: string): 'BUILDER_NOTE_EMPTY' | 'BUILDER_NOTE_TOO_LONG' | 'BUILDER_NOTE_CONTROL_CHARACTERS' | null {
  if (!text) return 'BUILDER_NOTE_EMPTY';
  if (text.length > builderNoteMaxChars) return 'BUILDER_NOTE_TOO_LONG';
  return controlCharacter.test(text) ? 'BUILDER_NOTE_CONTROL_CHARACTERS' : null;
}

/** The header every published note opens with: it names the Factory as its author and the Work and Execution it comes from. */
export const builderNoteHeader = 'Nota do Builder, gerada por IA';

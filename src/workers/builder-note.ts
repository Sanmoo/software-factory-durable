import { createHash, randomUUID } from 'node:crypto';
import type { ToolDefinition } from '#factory-pi';
import type { createRecords } from '../records/index.js';
import type { ToolContext } from '../sandbox/index.js';
import { builderNoteMaxChars, builderNotesPerExecution, builderNoteTextCode } from '../contracts/index.js';

/** One Nota do Builder as the worker preserved it: its stable identity, the text, its hash and the instant it was recorded. */
export type RecordedBuilderNote = { noteId: string; text: string; sha256: string; recordedAt: string };

/** The canonical content hash of a note (the worker and the Control compute the same value). */
export const builderNoteSha256 = (text: string) => createHash('sha256').update(JSON.stringify({ text })).digest('hex');

/** Why the tool refuses the note, as the Builder reads it: the code and what to correct. */
const refusals = {
  BUILDER_NOTE_EMPTY: 'the note is empty: write the text the Ticket, a human review or the repository instructions asked you to record.',
  BUILDER_NOTE_TOO_LONG: `the note has more than ${builderNoteMaxChars} characters: summarize it instead of pasting a transcript.`,
  BUILDER_NOTE_CONTROL_CHARACTERS: 'the note carries control characters: write it as plain, readable text.',
  BUILDER_NOTE_CONTAINS_SECRET: 'the note carries a known secret: never record a credential or a token on the Ticket.',
  BUILDER_NOTE_LIMIT_REACHED: `this Execution already holds ${builderNotesPerExecution} notes: one note per recorded result, never a running report.`,
} as const;

/**
 * Builder `ticket_note`: the note is validated and preserved in the Work's Records, and nothing is sent anywhere. The activation goes on, as
 * it does after a refusal, whose error says what to correct. The factory publishes the preserved notes on the Ticket when the Execution ends.
 */
export function builderTicketNote(
  context: ToolContext,
  hooks: {
    preserve(note: RecordedBuilderNote, toolCallId: string): Promise<{ workId: string; id: string }>;
    containsSecret(text: string): boolean;
    /** The notes this Execution already holds, from every invocation of it: its bound is the Execution's, not an activation's. */
    alreadyRecorded(): Promise<number>;
    onCritical(): void;
  },
): ToolDefinition {
  return {
    name: 'ticket_note',
    label: 'ticket_note',
    executionMode: 'sequential',
    description:
      'Record a Nota do Builder on the Ticket of this Work: use it when the Ticket, a human review or the repository instructions ask you to ' +
      'register a result (a cause, a measurement, an evidence) on the Ticket, never to announce progress. The note is validated and preserved ' +
      'now and the factory publishes it as a comment on the Ticket when this Execution ends; nothing goes to another issue or to the pull ' +
      'request. One note per recorded result, at most ' +
      `${builderNotesPerExecution} per Execution, ${builderNoteMaxChars} characters each. Never include secrets.`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        // No schema bound: this tool refuses an empty or oversized note itself, with the error that says what to correct.
        text: {
          type: 'string',
          description: `The note itself, as the Ticket must show it (at most ${builderNoteMaxChars} characters).`,
        },
      },
    } as unknown as ToolDefinition['parameters'],
    async execute(toolCallId, args) {
      if (context.role !== 'builder') throw new Error('TICKET_NOTE_ROLE_DENIED');
      const input = args as { text?: unknown };
      const text = typeof input.text === 'string' ? input.text.trim() : '';
      const invalid = builderNoteTextCode(text);
      if (invalid) throw new Error(`${invalid}: ${refusals[invalid]}`);
      if (hooks.containsSecret(text)) throw new Error(`BUILDER_NOTE_CONTAINS_SECRET: ${refusals.BUILDER_NOTE_CONTAINS_SECRET}`);
      const recorded = await hooks.alreadyRecorded().catch(() => null);
      if (recorded === null)
        throw new Error('BUILDER_NOTE_RECORDS_UNREADABLE: the notes this Execution already holds could not be read; go on without this note.');
      if (recorded >= builderNotesPerExecution) throw new Error(`BUILDER_NOTE_LIMIT_REACHED: ${refusals.BUILDER_NOTE_LIMIT_REACHED}`);
      const note: RecordedBuilderNote = {
        noteId: randomUUID(),
        text,
        sha256: builderNoteSha256(text),
        recordedAt: new Date().toISOString(),
      };
      try {
        await hooks.preserve(note, toolCallId);
      } catch {
        hooks.onCritical();
        throw new Error('BUILDER_NOTE_NOT_PRESERVED: the note could not be preserved with the records of this Work; record it again.');
      }
      const left = Math.max(0, builderNotesPerExecution - recorded - 1);
      return {
        content: [
          {
            type: 'text',
            text:
              `Note ${note.noteId} was preserved with the records of this Work. The factory publishes it as a comment on the Ticket when this ` +
              `Execution ends; you may continue. ${left > 0 ? `${left} more ${left === 1 ? 'note' : 'notes'} may be recorded in this Execution.` : 'No further note may be recorded in this Execution.'}`,
          },
        ],
        details: { noteId: note.noteId, remaining: left },
      };
    },
  };
}

/**
 * The Builder's `ticket_note` over its worker's Records, whatever the Harness. The known-secret check is the Records' own: every secret of
 * the activation is registered there before the session starts, so a note carrying one leaves the filter changed.
 */
export function recordedTicketNote(
  context: ToolContext,
  records: Pick<Awaited<ReturnType<typeof createRecords>>, 'record' | 'filterText' | 'find'>,
  onCritical: () => void,
): ToolDefinition {
  const { phaseId, ...recordContext } = context;
  return builderTicketNote(context, {
    preserve: async (note, toolCallId) => {
      const reference = await records.record(
        { ...recordContext, callId: `ticket-note-${note.noteId}` },
        { version: 1, kind: 'builder-note', noteId: note.noteId, text: note.text, sha256: note.sha256, recordedAt: note.recordedAt, phaseId, toolCallId },
      );
      return { workId: reference.workId, id: reference.id };
    },
    containsSecret: text => records.filterText(text) !== text,
    alreadyRecorded: async () => {
      const found = await records.find({ workId: context.workId, executionId: context.executionId });
      if (found.completeness !== 'complete') throw new Error('BUILDER_NOTE_LISTING_INCOMPLETE');
      return found.captures.filter(capture => capture.context.callId?.startsWith('ticket-note-')).length;
    },
    onCritical,
  });
}

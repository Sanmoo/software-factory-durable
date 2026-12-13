import type { createRecords } from '../records/index.js';
import { builderNoteMaxChars, builderNotesPerExecution, builderNoteTextCode } from '../contracts/index.js';
import { builderNoteSha256 } from './builder-note.js';

/** Bound of one builder-note record read (a note of at most 10,000 characters plus the record envelope). */
const noteRecordMaxBytes = 64 * 1024;
type Records = Pick<Awaited<ReturnType<typeof createRecords>>, 'find' | 'read'>;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;

/** One Nota do Builder a Builder invocation preserved, with its stable identity, that invocation and the reference of its protected record. */
export type ObservedBuilderNote = {
  noteId: string;
  invocationId: string;
  text: string;
  sha256: string;
  recordedAt: string | null;
  reference: { workId: string; id: string };
};
/**
 * What the notes facet of `observe` established about ONE Execution: every note its Builder invocations preserved (a swap or a correction
 * opens a new invocation), `absent` when a complete listing holds none, and `uncertain` for anything partial, corrupt or unreadable — never
 * "nothing was noted". The content is returned as recorded; the Control re-checks its hash.
 */
export type BuilderNotesObservation = { kind: 'notes'; notes: ObservedBuilderNote[] } | { kind: 'absent' } | { kind: 'uncertain'; code: string };

/** The bytes of one note record, bounded; `code` says why they are not a complete record of this Execution. */
async function readRecord(records: Records, reference: { workId: string; id: string }) {
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const page = await records.read({ reference, offset, limit: 65536 });
    if (page.state !== 'complete') return { code: 'BUILDER_NOTE_RECORD_INCOMPLETE' } as const;
    chunks.push(page.data);
    if (page.bytes > noteRecordMaxBytes) return { code: 'BUILDER_NOTE_RECORD_INVALID' } as const;
    if (page.nextOffset >= page.bytes) break;
    if (page.nextOffset <= offset) return { code: 'BUILDER_NOTE_RECORD_INVALID' } as const;
    offset = page.nextOffset;
  }
  return { text: Buffer.concat(chunks).toString('utf8') } as const;
}

type Stored = { context?: Record<string, unknown>; event?: Record<string, unknown> };
/** The record is this Execution's, of the invocation that wrote it, of the note it names, with the identity the tool assigned. */
const ownRecord = (context: Record<string, unknown>, event: Record<string, unknown>, input: { workId: string; executionId: string }) =>
  context.workId === input.workId &&
  context.executionId === input.executionId &&
  typeof context.invocationId === 'string' &&
  event.kind === 'builder-note' &&
  typeof event.noteId === 'string' &&
  uuid.test(event.noteId) &&
  context.callId === `ticket-note-${event.noteId}`;
/** The text is one the tool could have preserved: valid, within the bound, and its own hash. */
const intactText = (event: Record<string, unknown>) =>
  typeof event.text === 'string' &&
  typeof event.sha256 === 'string' &&
  sha.test(event.sha256) &&
  event.text.length <= builderNoteMaxChars &&
  builderNoteTextCode(event.text) === null &&
  builderNoteSha256(event.text) === event.sha256;

/** One note as its record stored it, with its invocation and the reference of that record, or the code that makes the observation uncertain. */
async function readNote(records: Records, capture: { reference: { workId: string; id: string } }, input: { workId: string; executionId: string }) {
  const read = await readRecord(records, capture.reference);
  if ('code' in read) return read;
  const stored = JSON.parse(read.text) as Stored;
  const context = stored.context ?? {};
  const event = stored.event ?? {};
  if (!ownRecord(context, event, input)) return { code: 'BUILDER_NOTE_RECORD_MISMATCH' } as const;
  if (!intactText(event)) return { code: 'BUILDER_NOTE_RECORD_INVALID' } as const;
  return {
    note: {
      noteId: event.noteId as string,
      invocationId: context.invocationId as string,
      text: event.text as string,
      sha256: event.sha256 as string,
      recordedAt: typeof event.recordedAt === 'string' ? event.recordedAt : null,
      reference: { workId: capture.reference.workId, id: capture.reference.id },
    },
  } as const;
}

/**
 * Whether every Builder invocation of the Execution kept to the bound of notes it may write: more than that is not a note to read, so
 * nothing is published from an unexplained set.
 */
function withinBound(captures: readonly { context: { invocationId: string } }[]) {
  const perInvocation = new Map<string, number>();
  for (const capture of captures) {
    const count = (perInvocation.get(capture.context.invocationId) ?? 0) + 1;
    if (count > builderNotesPerExecution) return false;
    perInvocation.set(capture.context.invocationId, count);
  }
  return true;
}

/** The notes a Builder's invocations preserved in the Work's Records, located without its completion and without rerunning anything. */
export async function observeBuilderNoteRecords(records: Records, input: { workId: string; executionId: string }): Promise<BuilderNotesObservation> {
  const found = await records.find({ workId: input.workId, executionId: input.executionId }).catch(() => null);
  if (!found || found.completeness !== 'complete') return { kind: 'uncertain', code: 'BUILDER_NOTE_LISTING_INCOMPLETE' };
  const noted = found.captures.filter(capture => capture.context.callId?.startsWith('ticket-note-'));
  if (noted.length === 0) return { kind: 'absent' };
  if (!withinBound(noted)) return { kind: 'uncertain', code: 'BUILDER_NOTE_RECORD_MULTIPLE' };
  const notes: ObservedBuilderNote[] = [];
  for (const capture of noted) {
    if (capture.state !== 'complete') return { kind: 'uncertain', code: 'BUILDER_NOTE_RECORD_INCOMPLETE' };
    const read = await readNote(records, capture, input).catch(() => ({ code: 'BUILDER_NOTE_RECORD_INVALID' }) as const);
    if ('note' in read) notes.push(read.note);
    else return { kind: 'uncertain', code: read.code ?? 'BUILDER_NOTE_RECORD_INVALID' };
  }
  // Oldest first, as the Builder recorded them: the Ticket shows the notes in the order they were written.
  notes.sort((a, b) => (a.recordedAt ?? '').localeCompare(b.recordedAt ?? '') || a.noteId.localeCompare(b.noteId));
  return { kind: 'notes', notes };
}

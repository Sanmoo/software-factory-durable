import type { createRecords } from '../records/index.js';

/** Bytes of one page of a capture read. */
const pageBytes = 65536;

type Records = Pick<Awaited<ReturnType<typeof createRecords>>, 'read'>;

/** What a bounded read of one capture established: its whole text, or why it is not that capture. */
export type CaptureRead = { kind: 'text'; text: string } | { kind: 'incomplete' } | { kind: 'invalid' };

/**
 * The text of ONE protected capture, page by page and bounded: `incomplete` when a page could not be read as one, `invalid` when the capture is
 * larger than `maxBytes` or a page does not advance. The facets of `observe` share this reading and decide what each answer means for what
 * they observe; none of them trusts a partial record.
 */
export async function readCapture(records: Records, reference: { workId: string; id: string }, maxBytes: number): Promise<CaptureRead> {
  const chunks: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const page = await records.read({ reference, offset, limit: pageBytes });
    if (page.state !== 'complete') return { kind: 'incomplete' };
    chunks.push(page.data);
    if (page.bytes > maxBytes) return { kind: 'invalid' };
    if (page.nextOffset >= page.bytes) break;
    if (page.nextOffset <= offset) return { kind: 'invalid' };
    offset = page.nextOffset;
  }
  return { kind: 'text', text: Buffer.concat(chunks).toString('utf8') };
}

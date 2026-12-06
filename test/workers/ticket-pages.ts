/** One page of the Ticket text as the Control serves it to a session: its text and where the next page starts (null at the end of the Ticket). */
export type TicketPageOf = { text: string; next: number | null };

/** The page of `reading` that starts at character `offset`, in the size the Control serves (24 000 bytes: the text of these tests is ASCII). */
export function pageOf(reading: string, offset: number, size = 24000): TicketPageOf {
  const text = reading.slice(offset, offset + size);
  const next = offset + text.length;
  return { text, next: next < reading.length ? next : null };
}

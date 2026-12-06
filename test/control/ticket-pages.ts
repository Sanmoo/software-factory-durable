import assert from 'node:assert/strict';
import type { ActivationEvents } from '../../src/workers/index.js';

/** What a session reads with `read_ticket`: every page, from the beginning to the end of the Ticket, and how many pages it took. */
export async function readWholeTicket(ticket: NonNullable<ActivationEvents['ticket']>): Promise<{ text: string; pages: number }> {
  let text = '';
  let pages = 0;
  for (let offset: number | null = 0; offset !== null;) {
    const page = await ticket({ offset });
    assert.equal(page.status, 'page');
    if (page.status !== 'page') break;
    text += page.text;
    pages += 1;
    offset = page.next;
  }
  return { text, pages };
}

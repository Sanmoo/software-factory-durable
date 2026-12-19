/**
 * Largest Ticket document a capture holds, in UTF-8 bytes. The Control derives the bound of the comments from it, so that the document it
 * records never passes it, and the Workers refuse a document above it.
 */
export const ticketCaptureMaxBytes = 1_048_576;

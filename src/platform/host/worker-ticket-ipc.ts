import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { z } from 'zod';
import { sameContext, workerContextSchema, type WorkerContext } from './worker-context.js';

// Private technical host/worker seam over the already inherited child channel for `read_ticket`: the worker asks for the page of the text of its
// Ticket that starts at an offset, and the owner has the Control answer it. Read-only, for every role, as often as the session asks; the worker
// holds no tracker credential and the owner none either: what answers is the text the Control kept with the Execution's request.
type Wire = Pick<EventEmitter, 'on' | 'removeListener'> & {
  readonly connected?: boolean;
  send?: (message: Record<string, unknown>, callback: (error: Error | null) => void) => boolean;
};
const code = z.string().regex(/^[A-Z_]{1,64}$/);
const offset = z.number().int().min(0).max(1048576);
/** What the Control answers: the page and where the next starts (null: the end), or why it delivers none. */
export const ticketPageAnswerSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('page'), text: z.string().max(65536), next: z.number().int().min(1).max(1048576).nullable() }),
  z.strictObject({ status: z.literal('refused'), code }),
]);
export type TicketPageAnswer = z.infer<typeof ticketPageAnswerSchema>;
/** What the owner asks the Control for: the page of the Ticket text that starts at this character. */
export const ticketPageRequestSchema = z.strictObject({ context: workerContextSchema, offset });
export type TicketPageRequest = z.infer<typeof ticketPageRequestSchema>;
const readSchema = z.strictObject({ kind: z.literal('worker-ticket-read'), version: z.literal(1), id: z.uuid(), context: workerContextSchema, offset });
const textSchema = z.strictObject({
  kind: z.literal('worker-ticket-text'),
  version: z.literal(1),
  id: z.uuid(),
  context: workerContextSchema,
  answer: ticketPageAnswerSchema,
});
/** Messages of this seam, so the other demultiplexers on the same channel ignore them instead of failing closed. */
export const isTicketMessage = (value: unknown) => readSchema.safeParse(value).success || textSchema.safeParse(value).success;

/** Worker half: `read` asks for one page and resolves with the Control's answer, or `unavailable` on silence/loss: never an empty text. */
export function createTicketReader(wire: Wire, input: WorkerContext, signal: AbortSignal, timeoutMs = 60000) {
  const context = Object.freeze(workerContextSchema.parse(input));
  return {
    read(from: number): Promise<TicketPageAnswer | { status: 'unavailable' }> {
      const asked = readSchema.safeParse({ kind: 'worker-ticket-read', version: 1, id: randomUUID(), context, offset: from });
      if (!asked.success || signal.aborted || wire.connected !== true || !wire.send) return Promise.resolve({ status: 'unavailable' });
      return new Promise(resolve => {
        const finish = (value: TicketPageAnswer | { status: 'unavailable' }) => {
          clearTimeout(timer);
          wire.removeListener('message', message);
          signal.removeEventListener('abort', lost);
          for (const event of ['disconnect', 'exit', 'error', 'close']) wire.removeListener(event, lost);
          resolve(value);
        };
        const lost = () => finish({ status: 'unavailable' });
        const message = (value: unknown) => {
          const parsed = textSchema.safeParse(value);
          if (parsed.success && parsed.data.id === asked.data.id && sameContext(parsed.data.context, context)) finish(parsed.data.answer);
        };
        const timer = setTimeout(lost, timeoutMs);
        wire.on('message', message);
        for (const event of ['disconnect', 'exit', 'error', 'close']) wire.on(event, lost);
        signal.addEventListener('abort', lost, { once: true });
        try {
          wire.send!(asked.data, error => {
            if (error) lost();
          });
        } catch {
          lost();
        }
      });
    },
  };
}

/**
 * Owner half, bound to one expected child by listener installation: a read of THIS context (only after the durable start) is answered with
 * the page `page` fetches from the Control.
 */
export function serveTicketRelay(
  wire: Wire,
  input: WorkerContext,
  signal: AbortSignal,
  started: () => boolean,
  page: (from: number) => Promise<TicketPageAnswer>,
) {
  const context = Object.freeze(workerContextSchema.parse(input));
  const reply = (id: string, answer: TicketPageAnswer) => {
    if (wire.connected !== true || !wire.send) return;
    try {
      wire.send({ kind: 'worker-ticket-text', version: 1, id, context, answer }, () => {});
    } catch {
      /* lost answer: the worker reports the Ticket unavailable */
    }
  };
  const message = (value: unknown) => {
    const parsed = readSchema.safeParse(value);
    if (!parsed.success) return;
    const { id } = parsed.data;
    if (!sameContext(parsed.data.context, context) || !started() || signal.aborted) {
      reply(id, { status: 'refused', code: 'TICKET_CONTEXT_INVALID' });
      return;
    }
    void page(parsed.data.offset).then(
      answer => reply(id, answer),
      () => reply(id, { status: 'refused', code: 'TICKET_UNAVAILABLE' }),
    );
  };
  wire.on('message', message);
  return {
    close() {
      wire.removeListener('message', message);
    },
  };
}

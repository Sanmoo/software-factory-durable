import type { EventEmitter } from 'node:events';

// The child channel of a worker process that every private host/worker seam rides on (the IPC channel of Node, seen from the worker or from
// the owner). A seam keeps its schemas and what it answers; sending a message, waiting for its answer and the ends of the channel are done here.
export type Wire = Pick<EventEmitter, 'on' | 'removeListener'> & {
  readonly connected?: boolean;
  send?: (message: Record<string, unknown>, callback: (error: Error | null) => void) => boolean;
};
const channelEnds = ['disconnect', 'exit', 'error', 'close'] as const;

/** Sends `message` when the channel is up. A message lost on the way is never reported: whoever waits for it ends its own wait. */
export function notify(wire: Wire, message: Record<string, unknown>): void {
  if (wire.connected !== true || !wire.send) return;
  try {
    wire.send(message, () => {});
  } catch {
    /* lost message */
  }
}

/**
 * Sends `message` and resolves with the first message `answerTo` takes as its answer (it returns `undefined` for any other), or with `lost` when
 * the channel is down, ends or cannot send, the invocation aborts or `timeoutMs` pass without an answer: a silent peer is never an answer.
 */
export function exchange<Answer, Lost>(
  wire: Wire,
  signal: AbortSignal,
  message: Record<string, unknown>,
  answerTo: (received: unknown) => Answer | undefined,
  lost: Lost,
  timeoutMs: number,
): Promise<Answer | Lost> {
  if (signal.aborted || wire.connected !== true || !wire.send) return Promise.resolve(lost);
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: Answer | Lost) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      wire.removeListener('message', received);
      signal.removeEventListener('abort', gone);
      for (const event of channelEnds) wire.removeListener(event, gone);
      resolve(value);
    };
    const gone = () => finish(lost);
    const received = (value: unknown) => {
      const answer = answerTo(value);
      if (answer !== undefined) finish(answer);
    };
    const timer = setTimeout(gone, timeoutMs);
    wire.on('message', received);
    for (const event of channelEnds) wire.on(event, gone);
    signal.addEventListener('abort', gone, { once: true });
    try {
      wire.send!(message, error => {
        if (error) gone();
      });
    } catch {
      gone();
    }
  });
}

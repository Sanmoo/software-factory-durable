/** The owner stop: the controller stopped by the operator, shared by the dispatcher and the conductors of its Executions. */
export type OwnerStop = ReturnType<typeof createOwnerStop>;

/**
 * No NEW effect starts after the stop (`check` before every call), and pending waits (`until`) end at once, even if already stopped.
 * `countUncertain` counts an administrative stop whose cessation could not be confirmed (the stop is then uncertain, never clean).
 */
export function createOwnerStop() {
  const stopping = new AbortController();
  const { signal } = stopping;
  let uncertain = 0;
  const stopped = () => new Error('OWNER_STOPPING');
  return {
    signal,
    check(): void {
      if (signal.aborted) throw stopped();
    },
    until<T>(promise: Promise<T>): Promise<T> {
      if (signal.aborted) {
        // Nothing waits for it any more: its own failure is not left unhandled.
        void promise.catch(() => {
          // Nothing waits for this promise any more: the stop is what the caller receives.
        });
        return Promise.reject(stopped());
      }
      return new Promise<T>((resolve, reject) => {
        const abort = () => reject(stopped());
        signal.addEventListener('abort', abort, { once: true });
        promise.then(
          value => {
            signal.removeEventListener('abort', abort);
            resolve(value);
          },
          error => {
            signal.removeEventListener('abort', abort);
            reject(error);
          },
        );
      });
    },
    countUncertain(): void {
      uncertain++;
    },
    /** Aborts the signal; the count is the one up to this call (idempotent: a later call reads the count again). */
    stop(): { uncertain: number } {
      stopping.abort();
      return { uncertain };
    },
  };
}

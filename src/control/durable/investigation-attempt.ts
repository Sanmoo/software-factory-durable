// The clocks every investigation shares, whoever runs it: the deadline that stops the environment when the time left runs out, and the
// observation of an agent that ended without reporting. The caller passes its own sleep, stop and observe; nothing here reads a clock.
import type { InvestigationRecord, InvestigationStop } from '../../sandbox/index.js';

/** The answer an environment that cannot be reached gives: the cessation of the attempt is not confirmed. */
export const unconfirmedStop: InvestigationStop = { cessationConfirmed: false, code: 'INVESTIGATION_MANAGER_UNAVAILABLE' };
/** How often a running attempt's environment is observed for an agent that ended without reporting (default). */
export const agentWatchMs = 2000;

/**
 * The time left of one investigation: when it runs out the environment is stopped, which ends the session, and `due` then tells why the
 * attempt ended.
 */
export function investigationDeadline(remainingMs: number, sleep: (ms: number, signal: AbortSignal) => Promise<void>, stop: () => Promise<unknown>) {
  const over = new AbortController();
  let due = false;
  const done = sleep(remainingMs, over.signal)
    .then(async () => {
      if (over.signal.aborted) return;
      due = true;
      await stop();
    })
    .catch(() => {
      // A cancelled wait means the attempt ended first; a stop that fails leaves the session to the reconciliation of its
      // attempt.
    });
  return {
    due: () => due,
    async cancel() {
      over.abort();
      await done;
    },
  };
}

/**
 * An agent that ended without reporting (it never reached its channel, or died with it): the environment confirms the attempt ceased while
 * the completion never came. Observed until it does, or until `running()` says the caller already dropped the attempt; `code` is how the
 * attempt fails. Without this such an attempt would never end.
 */
export async function watchAgentGone(options: {
  record: InvestigationRecord | null;
  /** How long one observation waits before asking the environment again. */
  watchMs: number;
  sleep: (ms: number) => Promise<void>;
  observe: (record: InvestigationRecord) => Promise<InvestigationStop>;
  /** Whether the attempt is still running in this process (default: it is). */
  running?: () => boolean;
  code: string;
}): Promise<{ status: 'failure'; code: string }> {
  for (;;) {
    await options.sleep(options.watchMs);
    if (!options.record) return { status: 'failure', code: options.code };
    const observed = await options.observe(options.record).catch(() => unconfirmedStop);
    if (observed.cessationConfirmed || options.running?.() === false) return { status: 'failure', code: options.code };
  }
}

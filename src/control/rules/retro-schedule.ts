// The schedule of the Retros: when a repository's Retro is due and when the next one becomes due. Pure: the caller passes the clock and
// the facts of the repository, and nothing here reads the time or the storage.

/** One day in milliseconds: the unit of the Retro period (`retro.everyDays`). */
export const retroDayMs = 86_400_000;

/**
 * What the schedule knows of one repository: the start of its last Retro (null when none started), the instant, whether an eligible Work
 * exists now and whether a Retro of the repository is already queued or investigating.
 */
export type RetroScheduleFacts = {
  everyDays: number;
  /** Instant (ms) at which the repository's last Retro started; null when it never had a Retro. */
  lastStartedAt: number | null;
  /** The current instant (ms). */
  now: number;
  /** Whether at least one eligible Work of the repository exists now. */
  hasEligibleWork: boolean;
  /** Whether a Retro of the repository is already queued or investigating: the next one waits for its turn. */
  pending: boolean;
};

/**
 * Whether the repository's Retro is due now: the period passed since the start of its last Retro (or it never had one), at least one
 * eligible Work exists, and no Retro of the repository is already queued or investigating.
 */
export function retroDue(facts: RetroScheduleFacts): boolean {
  if (facts.pending || !facts.hasEligibleWork) return false;
  if (facts.lastStartedAt === null) return true;
  return facts.now - facts.lastStartedAt >= facts.everyDays * retroDayMs;
}

/**
 * The instant (ms) at which the next Retro of the repository becomes due, counting the period from the start of its last Retro; null
 * when no Retro of it started yet (it is due as soon as an eligible Work exists).
 */
export function retroNextDueAt(everyDays: number, lastStartedAt: number | null): number | null {
  return lastStartedAt === null ? null : lastStartedAt + everyDays * retroDayMs;
}

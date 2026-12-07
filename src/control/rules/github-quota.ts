import type { GitHubQuota } from '../../contracts/index.js';

// What the controller spends of the GitHub App's rate limit: reads of Works waiting for a person or an external event are spaced out,
// and with little left the polling of repositories without an open Work waits, so the rest goes to what unblocks Works.

/** The longest spacing, in polling cycles, between two reads of a Work whose reads keep ending the same. */
const longestSpacing = 16;

/**
 * Polling cycles skipped before the next read of a Work, given how many of its latest reads repeated the outcome of the one before
 * (`unchanged`). The first repetition is read again at once; then the spacing doubles, up to `longestSpacing` cycles.
 */
export function idleCycles(unchanged: number): number {
  return unchanged < 1 ? 0 : Math.min(2 ** (unchanged - 1), longestSpacing) - 1;
}

/** The share of the limit kept, once the remaining falls below it, for the Works: publication, Reviewers, Questions and tracking. */
const reservedShare = 0.2;

/** Whether a repository's polling waits for the window to end: only with a known window below the reserve, and never with an open Work. */
export function pollingReserve(input: {
  quota: GitHubQuota | undefined;
  openWorks: boolean;
}): { waitSeconds: number; remaining: number; limit: number } | null {
  const { quota, openWorks } = input;
  if (!quota || openWorks || quota.remaining >= quota.limit * reservedShare) return null;
  return { waitSeconds: quota.resetInSeconds, remaining: quota.remaining, limit: quota.limit };
}

/**
 * The spacing of a read repeated for each key (a Work, a pull request): what its latest read saw, how many reads in a row saw the same
 * and the cycles still skipped before the next one. In memory only: a restart reads everything at once.
 */
export function readSpacing() {
  const spacing = new Map<string, { seen: string; unchanged: number; skip: number }>();
  return {
    /** Whether the key is read in this cycle; a skipped cycle is used up. `force`: read now, keeping the skipped cycles for later. */
    due(key: string, force = false): boolean {
      const current = spacing.get(key);
      if (!current || current.skip <= 0 || force) return true;
      current.skip--;
      return false;
    },
    /** What a read of the key saw: the same as before spaces the next read further, anything else reads at the next cycle. */
    read(key: string, seen: string) {
      const previous = spacing.get(key);
      const unchanged = previous?.seen === seen ? previous.unchanged + 1 : 0;
      spacing.set(key, { seen, unchanged, skip: idleCycles(unchanged) });
    },
    forget(key: string) {
      spacing.delete(key);
    },
    /** Forgets every key not in `keys`. */
    keepOnly(keys: ReadonlySet<string>) {
      for (const key of spacing.keys()) if (!keys.has(key)) spacing.delete(key);
    },
  };
}

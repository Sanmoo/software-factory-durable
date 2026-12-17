// What the failure of an injected effect leaves to the rule that called it.

/** The code a failed effect threw (its message, when it is one), else `fallback`. */
export const codeOf = (error: unknown, fallback: string) => (error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : fallback);
/** A best-effort record: its failure changes nothing for the caller. */
export const quietly = (recorded: Promise<unknown>) =>
  recorded.catch(() => {
    // Best effort by contract: the caller's outcome never depends on this record.
  });

// What every bounded investigation shares: the budget of attempts and investigation time, the capacity of an attempt until its stop is
// confirmed, and the time charged to an attempt a dead Control left open. Pure: the caller passes the attempt records and the clock facts.

/** The code an investigation or an attempt cancelled by the operator ends with. */
export const cancelledByOperator = 'CANCELLED_BY_OPERATOR';
/** The two installation limits of one investigation: the investigation clock and the number of attempts. */
export type InvestigationBudget = { investigationMs: number; attempts: number };

/** What the rules read of an attempt record: the investigation time it spent and how its stop was answered (`end: null` = still open). */
export type InvestigationAttemptFacts = {
  end: { at: string; code: string; spentMs?: number; cessation: { cessationConfirmed: boolean; code?: string }; attestation?: unknown } | null;
};

/**
 * An attempt holds its unit of capacity from its start until the environment CONFIRMED its cessation, whatever became of its owner
 * (an owner abandoned while investigating ends at once; its attempt is not over).
 */
export const holdsInvestigationCapacity = (attempt: { end: { cessation: { cessationConfirmed: boolean }; attestation?: unknown } | null }) =>
  !attempt.end || !(attempt.end.cessation.cessationConfirmed || attempt.end.attestation);

/** A session the release profile itself refuses: another attempt would be refused alike, so it is not a transient failure. */
export const permanentAttemptCodes: readonly string[] = [
  'WORKER_MODEL_MISMATCH',
  'WORKER_THINKING_LEVEL_UNSUPPORTED',
  'WORKER_MODEL_NOT_FOUND',
  'WORKER_MODEL_OAUTH_UNSUPPORTED',
];

/**
 * What an investigation has left. Only the time of its attempts is spent (`end.spentMs` of each ended one, `openMs` for the one still
 * open): waiting in a queue costs nothing, and the balance is read from the durable attempts, so a restart of the Control gives nothing back.
 */
export function investigationBalance(
  budget: InvestigationBudget,
  attempts: readonly InvestigationAttemptFacts[],
  openMs = 0,
): { attemptsLeft: number; remainingMs: number } {
  const spent = attempts.reduce((sum, attempt) => sum + Math.max(0, attempt.end ? (attempt.end.spentMs ?? 0) : openMs), 0);
  return { attemptsLeft: Math.max(0, budget.attempts - attempts.length), remainingMs: Math.max(0, budget.investigationMs - spent) };
}

/**
 * The investigation time charged to an attempt a dead Control left open (it is never reattached: the new Control ends it at `endedAt`).
 * `recorded`: the instants its durable record gained while it ran (each clone delivered to its session, the activation of the session).
 * With one after the start, the attempt is charged up to the latest: what the records show it consumed, never the span no Control was
 * running. With none the records bound nothing, and the whole span up to `endedAt` is charged, that downtime included.
 */
export function interruptedAttemptSpentMs(input: { startedAt: number; recorded: readonly number[]; endedAt: number }): number {
  const latest = Math.max(input.startedAt, ...input.recorded);
  const until = latest > input.startedAt ? Math.min(latest, input.endedAt) : input.endedAt;
  return Math.max(0, until - input.startedAt);
}

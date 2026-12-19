// What every bounded investigation shares: the limits fixed when it starts, the balance of attempts and investigation time kept apart from
// the attempts it made, the capacity of an attempt until its stop is confirmed, the cause that exempts an attempt from the limit and the
// time charged to an attempt a dead Control left open. Pure: the caller passes the attempt records and the clock facts.
import { harnessFailureCodes } from '../../contracts/index.js';

/** The code an investigation or an attempt cancelled by the operator ends with. */
export const cancelledByOperator = 'CANCELLED_BY_OPERATOR';
/** The two installation limits of one investigation: the investigation clock and the number of attempts. */
export type InvestigationBudget = { investigationMs: number; attempts: number };

/**
 * Whether an ended attempt spends the attempts limit: `charged` (the default, and the meaning of a record that never said) or `exempt`
 * (a temporary failure of the provider the Factory diagnosed, which asks for a wait, not for another attempt). The time it took is spent
 * either way.
 */
export type AttemptCharge = 'charged' | 'exempt';
/** The cause of a failed attempt, diagnosed from what its session reported and recorded BEFORE its environment is asked to stop. */
export type AttemptDiagnosis = { code: string; at: string; credential: string | null };

/** What the rules read of an attempt record: the investigation time it spent and how its stop was answered (`end: null` = still open). */
export type InvestigationAttemptFacts = {
  attempt?: string | undefined;
  diagnosis?: AttemptDiagnosis | undefined;
  end: {
    at: string;
    code: string;
    spentMs?: number;
    charge?: AttemptCharge | undefined;
    cessation: { cessationConfirmed: boolean; code?: string };
    attestation?: unknown;
  } | null;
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
 * The failures of the provider that ask for a wait and never for another attempt: the quota of the credential, its credit balance and the
 * provider's rate or availability. Any other end keeps the charge it always had.
 */
export const exemptAttemptCodes: readonly string[] = [
  harnessFailureCodes['quota-limit'],
  harnessFailureCodes['credits-exhausted'],
  harnessFailureCodes['rate-limit'],
];
export const exemptsAttempt = (code: string) => exemptAttemptCodes.includes(code);

/**
 * The failures that only the Operator fixes: the credential the provider refused and the model it does not know. No wait ends them and
 * another session would be refused alike, so the investigation is blocked until the Operator asks for it to resume.
 */
export const blockingAttemptCodes: readonly string[] = [harnessFailureCodes['credential-refused'], harnessFailureCodes['model-not-found']];
export const blocksInvestigation = (code: string) => blockingAttemptCodes.includes(code);

/** The diagnosis of an attempt that ended with `code` (null: the end is no recognized failure of the provider, so it has no evidence to exempt). */
export const attemptDiagnosis = (code: string, at: string, credential: string | null): AttemptDiagnosis | null =>
  exemptsAttempt(code) || blocksInvestigation(code) ? { code, at, credential } : null;

/** How an attempt that ended with `code` is charged: exempt only when its own diagnosis recorded that very cause. */
export const chargeOfEnd = (code: string, diagnosis: AttemptDiagnosis | undefined): AttemptCharge =>
  diagnosis !== undefined && diagnosis.code === code && (exemptsAttempt(code) || blocksInvestigation(code)) ? 'exempt' : 'charged';

/**
 * Why an investigation is blocked: the cause its latest attempt diagnosed before its environment was asked to stop, when it ended, which
 * attempt it was and the credential it used. It stays on the record of the investigation until the Operator resumes it.
 */
export type InvestigationBlock = { code: string; since: string; attempt: string; credential: string | null };

/** The block the latest attempt leaves: only an attempt that ended with a blocking cause its own diagnosis recorded (exempt) blocks. */
export function blockAfter(attempts: readonly InvestigationAttemptFacts[]): InvestigationBlock | null {
  const last = attempts.at(-1);
  if (last?.end?.charge !== 'exempt' || !blocksInvestigation(last.end.code)) return null;
  return { code: last.end.code, since: last.end.at, attempt: last.attempt ?? '', credential: last.diagnosis?.credential ?? null };
}

/** The axis an investigation has run out of, its time before its attempts (null: it still has balance). */
export const exhaustedAxis = (account: Pick<InvestigationAccount, 'attemptsLeft' | 'remainingMs'>): 'time' | 'attempts' | null => {
  if (account.remainingMs <= 0) return 'time';
  return account.attemptsLeft <= 0 ? 'attempts' : null;
};

/**
 * The code an attempt another process left open ends with: what its recorded diagnosis says, so the cause, its deadline and its exemption
 * survive the interruption; without a diagnosis the end has no evidence and keeps `interrupted`.
 */
export const interruptedEndCode = (attempt: Pick<InvestigationAttemptFacts, 'diagnosis'>, interrupted: string) => attempt.diagnosis?.code ?? interrupted;

/** The limits an investigation runs under: the ones its record fixed when it started, else the ones in force at the first reading. */
export const limitsInForce = (recorded: InvestigationBudget | undefined, inForce: InvestigationBudget): InvestigationBudget => recorded ?? inForce;

/** What an investigation has left, and what it made: the attempts it made and the ones that spent the limit, kept apart. */
export type InvestigationAccount = {
  attemptsMade: number;
  attemptsCharged: number;
  attemptsLeft: number;
  spentMs: number;
  remainingMs: number;
};

/**
 * What an investigation has left. Every attempt is made, but only the charged ones spend the attempts limit; the time of every attempt is
 * spent (`end.spentMs` of each ended one, `openMs` for the one still open) and waiting in a queue or for a provider costs nothing. The
 * balance is read from the durable attempts, so a restart of the Control gives nothing back.
 */
export function investigationBalance(budget: InvestigationBudget, attempts: readonly InvestigationAttemptFacts[], openMs = 0): InvestigationAccount {
  const spentMs = attempts.reduce((sum, attempt) => sum + Math.max(0, attempt.end ? (attempt.end.spentMs ?? 0) : openMs), 0);
  const attemptsCharged = attempts.filter(attempt => attempt.end?.charge !== 'exempt').length;
  return {
    attemptsMade: attempts.length,
    attemptsCharged,
    attemptsLeft: Math.max(0, budget.attempts - attemptsCharged),
    spentMs,
    remainingMs: Math.max(0, budget.investigationMs - spentMs),
  };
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

/** The state an investigation is in, as far as its next action goes. */
export type InvestigationPhase = 'blocked' | 'waiting' | 'running' | 'queued' | 'over';

/** Why the next session of an investigation does not start now: the wait of its credential, from the registry the Works share. */
export type InvestigationWait = {
  credential: string | null;
  reason: 'quota' | 'credits' | 'rate' | 'unavailable';
  code: string;
  until: string;
  exhausted: boolean;
};

/** What the Operator reads of an investigation: its limits, what it made and what is charged, the time, why it waits and what happens next. */
export type InvestigationView = {
  limits: { attempts: number; investigationMinutes: number };
  attempts: { made: number; charged: number; left: number };
  time: { spentMs: number; remainingMs: number };
  waiting: InvestigationWait | null;
  /** Why the investigation is blocked until the Operator resumes it (null: it is not). */
  blocked: InvestigationBlock | null;
  nextAction: string;
};

/** The wait that holds the credential of an investigation, as the registry the Works share reports it (`CredentialHold`). */
export type InvestigationHold = {
  credential: string | null;
  code: string;
  reason: InvestigationWait['reason'];
  notBefore: string;
  exhausted: boolean;
};

/** One investigation as the Panel shows it: its subject and state, with the account of its attempts and its time. */
export type InvestigationRow = InvestigationView & { id: string; subject: string; state: string };

/** The wait of a credential as an investigation shows it. */
export const investigationWait = (hold: InvestigationHold): InvestigationWait => ({
  credential: hold.credential,
  reason: hold.reason,
  code: hold.code,
  until: hold.notBefore,
  exhausted: hold.exhausted,
});
/** What the Operator does (or does not) while a credential wait holds the next session. */
export const investigationWaitStep = (hold: InvestigationHold) =>
  `The next session starts after ${hold.notBefore}, with no test call: the wait costs no attempt and no investigation time, and the request keeps its place.` +
  (hold.code === harnessFailureCodes['credits-exhausted']
    ? ` Restore the credit balance of ${hold.credential ?? 'the credential'} with its provider first.`
    : '');
/** What the Operator does about a block: renew the credential or fix the model, then ask for the same request to resume. */
export function investigationBlockStep(block: InvestigationBlock, resume: string): string {
  const cause =
    block.code === harnessFailureCodes['model-not-found']
      ? 'the provider does not know the model of the role'
      : `the provider refused the credential ${block.credential ?? 'of the role'}`;
  return (
    `Blocked since ${block.since}: ${cause} (${block.code}, attempt ${block.attempt}). Nothing starts again by itself: the attempt was not charged, ` +
    'the balance of time is kept and no capacity is held once its stop is confirmed. Renew the credential or fix the model in the Factory definition, ' +
    `then run \`${resume}\`; applying the definition alone does not release it.`
  );
}
const idleNextAction = (account: InvestigationAccount, phase: InvestigationPhase) => {
  if (phase === 'over') return 'Nothing: the investigation is over.';
  if (phase === 'running') return 'A session is running; its end decides whether another one starts.';
  if (account.remainingMs <= 0) return 'No investigation time is left: no further session starts.';
  if (account.attemptsLeft <= 0) return 'No attempt is left: no further session starts.';
  return 'The next session starts as soon as the investigation capacity is free.';
};

/** The investigation as the CLI and the Panel show it. */
export function investigationView(input: {
  limits: InvestigationBudget;
  attempts: readonly InvestigationAttemptFacts[];
  phase: InvestigationPhase;
  hold: InvestigationHold | null;
  /** The block of the investigation and the command that resumes it; read only in the phase `blocked`. */
  block?: { block: InvestigationBlock; resume: string } | null;
  openMs?: number;
}): InvestigationView {
  const account = investigationBalance(input.limits, input.attempts, input.openMs ?? 0);
  const blocked = input.phase === 'blocked' ? (input.block ?? null) : null;
  const waiting = input.phase === 'waiting' ? input.hold : null;
  return {
    limits: { attempts: input.limits.attempts, investigationMinutes: Math.round(input.limits.investigationMs / 60_000) },
    attempts: { made: account.attemptsMade, charged: account.attemptsCharged, left: account.attemptsLeft },
    time: { spentMs: account.spentMs, remainingMs: account.remainingMs },
    waiting: waiting ? investigationWait(waiting) : null,
    blocked: blocked ? blocked.block : null,
    nextAction: blocked
      ? investigationBlockStep(blocked.block, blocked.resume)
      : waiting
        ? investigationWaitStep(waiting)
        : idleNextAction(account, input.phase),
  };
}

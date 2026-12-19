// Pure rules of the waits of each Harness credential of the Installation. No I/O, clock or randomness: callers supply every fact.
import { harnessCreditsCode, harnessQuotaCode, harnessRateCode, isHarnessWait } from './recovery.js';
import { loginCredentialPrefix, type SdkError } from '../../contracts/index.js';
import type { WorkView } from '../types.js';

/**
 * Why a credential waits. `quota` and `credits` leave the credential WITHOUT quota or credits (the reasons the queue of models uses to
 * switch); `rate` and `unavailable` only make who depends on the credential wait, and never authorize a switch.
 */
export const credentialWaitReasons = ['quota', 'credits', 'rate', 'unavailable'] as const;
export type CredentialWaitReason = (typeof credentialWaitReasons)[number];
/** The reasons that leave a credential without quota or credits. */
export const exhaustingReasons: readonly CredentialWaitReason[] = ['quota', 'credits'];
/** The reasons that share one sequence of failures in a row of their credential: 60, 120, 240, 480 and 960 s, then the fixed hour. */
const paceReasons: readonly CredentialWaitReason[] = ['rate', 'unavailable'];
export const isExhausting = (reason: CredentialWaitReason) => exhaustingReasons.includes(reason);

/** The key of the credential no role names (a role with no credential at all, or a wait recorded before the OAuth login had an identity). */
export const unnamedCredential = '(unnamed)';
/** The key of a credential identity in the registry (null: no identity). */
export const credentialKey = (credential: string | null | undefined) => credential ?? unnamedCredential;

/** The reason a Harness wait code gives; `overloaded` (the provider with no capacity) is an unavailability, any other rate limit a rate wait. */
export function waitReasonOf(code: string, sdkError?: SdkError): CredentialWaitReason | null {
  if (code === harnessQuotaCode) return 'quota';
  if (code === harnessCreditsCode) return 'credits';
  if (code !== harnessRateCode) return null;
  return sdkError === 'overloaded' ? 'unavailable' : 'rate';
}
/** The code the Work-level views name for a reason (a rate wait and an unavailability are both the provider's rate wait). */
export const codeOfWaitReason = (reason: CredentialWaitReason) =>
  reason === 'quota' ? harnessQuotaCode : reason === 'credits' ? harnessCreditsCode : harnessRateCode;

/** One wait of a credential: why, since when, until when, and the Execution whose failure it records. */
export type CredentialWait = {
  reason: CredentialWaitReason;
  observedAt: string;
  notBefore: string;
  waitSeconds: number;
  /** Where the deadline came from: `retry-after`, `usage-reset`, `rate-backoff`, `fixed-interval`, or `legacy` (a wait a Work recorded before the registry). */
  source: string;
  executionId: string | null;
};
/** What the Installation keeps of a credential: one wait per reason, and the failures of pace in a row. */
export type CredentialRecord = {
  waits: Partial<Record<CredentialWaitReason, CredentialWait>>;
  /** The rate limits and unavailabilities in a row of the credential: the next one waits the step of this index. */
  streak: number;
  /** The latest instant a session of the credential went through without a limit of the provider (absent: none observed). */
  successAt?: string;
};
export type CredentialWaits = Record<string, CredentialRecord>;

/** One failure of a credential, with its deadline: a reset ahead, the fixed hour, or a step of pace (`streak`: the failures of pace in a row right before it). */
export type CredentialWaitObservation = {
  credential: string | null;
  reason: CredentialWaitReason;
  at: string;
  notBefore: string;
  waitSeconds: number;
  source: string;
  executionId: string | null;
  streak: number;
};

const freshRecord = (): CredentialRecord => ({ waits: {}, streak: 0 });

/**
 * The registry after a failure of a credential. It never shortens or erases a wait: the wait of this reason keeps the later deadline, and
 * the waits of the other reasons stay as they are, whatever the order the failures arrive in. A failure of pace that a wait of pace of the
 * same Execution already records (two Reviewers reporting at once, the hold of a round and its end) is the same event: it advances nothing,
 * and a failure told with the same place in the sequence lands on the same step. Only a new failure of pace advances the sequence.
 */
export function observeCredentialWait(waits: CredentialWaits | undefined, observation: CredentialWaitObservation): CredentialWaits {
  const key = credentialKey(observation.credential);
  const record = waits?.[key] ?? freshRecord();
  const known = record.waits[observation.reason];
  const sameEvent = observation.executionId !== null && paceReasons.some(reason => record.waits[reason]?.executionId === observation.executionId);
  const wait: CredentialWait =
    known && known.notBefore >= observation.notBefore
      ? known
      : {
          reason: observation.reason,
          observedAt: observation.at,
          notBefore: observation.notBefore,
          waitSeconds: observation.waitSeconds,
          source: observation.source,
          executionId: observation.executionId,
        };
  const advances = !sameEvent && paceReasons.includes(observation.reason);
  return {
    ...waits,
    [key]: {
      ...record,
      waits: { ...record.waits, [observation.reason]: wait },
      streak: advances ? Math.max(record.streak, Math.floor(observation.streak) + 1) : record.streak,
    },
  };
}

/**
 * The registry after a session of `credential` went through without a limit of the provider: the sequence of failures in a row starts
 * over, and every wait still running stays (the failure of another session is not undone by this success). A credential never seen stays unseen.
 */
export function recordCredentialSuccess(waits: CredentialWaits | undefined, credential: string | null, at: string): CredentialWaits | undefined {
  const key = credentialKey(credential);
  const record = waits?.[key];
  if (!record) return waits;
  return { ...waits, [key]: { ...record, streak: 0, successAt: at > (record.successAt ?? '') ? at : record.successAt! } };
}

/** The failures of pace in a row of a credential, to count the next one with. */
export const credentialStreak = (waits: CredentialWaits | undefined, credential: string | null) => waits?.[credentialKey(credential)]?.streak ?? 0;

/** The Harness waits the Works carry in their own records (written before the registry), as a registry with no sequence. */
export function legacyCredentialWaits(works: readonly Pick<WorkView, 'bootDeferral'>[]): CredentialWaits {
  return works.reduce<CredentialWaits>((waits, { bootDeferral: wait }) => {
    const reason = wait && isHarnessWait(wait.code) ? waitReasonOf(wait.code) : null;
    if (!wait || !reason) return waits;
    const key = credentialKey(wait.credential);
    const record = waits[key] ?? freshRecord();
    const known = record.waits[reason];
    if (known && known.notBefore >= wait.notBefore) return waits;
    const found: CredentialWait = {
      reason,
      observedAt: wait.requestedAt,
      notBefore: wait.notBefore,
      waitSeconds: wait.waitSeconds,
      source: 'legacy',
      executionId: wait.executionId,
    };
    return { ...waits, [key]: { ...record, waits: { ...record.waits, [reason]: found } } };
  }, {});
}

/** The waits of the registry and the legacy ones together: per credential and reason, the later deadline. */
export function mergeCredentialWaits(registry: CredentialWaits | undefined, legacy: CredentialWaits): CredentialWaits {
  return Object.entries(legacy).reduce<CredentialWaits>(
    (merged, [key, record]) =>
      Object.values(record.waits).reduce<CredentialWaits>((into, wait) => {
        const current = into[key] ?? freshRecord();
        const known = wait ? current.waits[wait.reason] : undefined;
        if (!wait || (known && known.notBefore >= wait.notBefore)) return into;
        return { ...into, [key]: { ...current, waits: { ...current.waits, [wait.reason]: wait } } };
      }, merged),
    { ...registry },
  );
}

/** The waits of the credential still running at `now`, the earliest deadline first. */
const running = (record: CredentialRecord | undefined, now: string): CredentialWait[] =>
  Object.values(record?.waits ?? {})
    .filter((wait): wait is CredentialWait => wait !== undefined && wait.notBefore > now)
    .sort((a, b) => a.notBefore.localeCompare(b.notBefore) || a.reason.localeCompare(b.reason));

/**
 * What a credential is at `now`: free (no status), without quota or credits (`exhausted`, while a wait of quota or credits runs) or only
 * waiting for its pace or its provider (`pace`). It stays waiting until the latest deadline of the waits it has.
 */
export type CredentialStatus = {
  credential: string;
  state: 'exhausted' | 'pace';
  /** The instant the credential is free again: the latest deadline of the waits still running. */
  until: string;
  /** The deadline of its quota or credits, while it runs (null when the credential only waits for its pace). */
  exhaustedUntil: string | null;
  /** Every wait still running, one per reason, the earliest deadline first. */
  waits: CredentialWait[];
};
export function credentialStatus(waits: CredentialWaits | undefined, key: string, now: string): CredentialStatus | null {
  const current = running(waits?.[key], now);
  const last = current.at(-1);
  if (!last) return null;
  const exhausted = current.filter(wait => isExhausting(wait.reason));
  return {
    credential: key,
    state: exhausted.length ? 'exhausted' : 'pace',
    until: last.notBefore,
    exhaustedUntil: exhausted.at(-1)?.notBefore ?? null,
    waits: current,
  };
}
/** Every credential waiting at `now`, by key. */
export const credentialStatuses = (waits: CredentialWaits | undefined, now: string): CredentialStatus[] =>
  Object.keys(waits ?? {})
    .sort()
    .flatMap(key => credentialStatus(waits, key, now) ?? []);

/** Whether the registry key `key` is the credential `identity` (a wait recorded with no credential, before the OAuth login had one, is the login's). */
const holds = (key: string, identity: string | null) =>
  key === credentialKey(identity) || (key === unnamedCredential && Boolean(identity?.startsWith(loginCredentialPrefix)));

/** The wait that holds a role: its credential, until when, why, and whether that credential is without quota or credits meanwhile. */
export type CredentialHold = {
  credential: string | null;
  code: string;
  reason: CredentialWaitReason;
  notBefore: string;
  waitSeconds: number;
  /** The failures of pace in a row of the credential. */
  attempt: number;
  exhausted: boolean;
};
/**
 * The wait that holds every role using one of `identities` at `now`: the one that ends last among their credentials. Looking at a wait
 * is a reading: it advances no sequence. Null: none.
 */
export function credentialHold(waits: CredentialWaits | undefined, identities: readonly (string | null)[], now: string): CredentialHold | null {
  const held = Object.keys(waits ?? {})
    .filter(key => identities.some(identity => holds(key, identity)))
    .flatMap(key => credentialStatus(waits, key, now) ?? [])
    // The latest end, and the first credential met among equal ends.
    .reduce<CredentialStatus | null>((latest, status) => (!latest || status.until > latest.until ? status : latest), null);
  const last = held?.waits.at(-1);
  if (!held || !last) return null;
  return {
    credential: held.credential === unnamedCredential ? null : held.credential,
    code: codeOfWaitReason(last.reason),
    reason: last.reason,
    notBefore: last.notBefore,
    waitSeconds: last.waitSeconds,
    attempt: waits?.[held.credential]?.streak ?? 0,
    exhausted: held.state === 'exhausted',
  };
}

/** What the Operator does about a waiting credential: nothing but wait, or restoring the credits first. */
export function credentialNextAction(status: CredentialStatus): string {
  const credit = status.waits.find(wait => wait.reason === 'credits');
  if (credit?.notBefore === status.until)
    return `Restore the credit balance of ${status.credential} with its provider; the Factory tries it again after ${status.until}, with no test call.`;
  const reasons = status.waits.map(wait => wait.reason).join(', ');
  return `Nothing to do: the wait of ${status.credential} (${reasons}) ends by itself at ${status.until}, and the next start that uses it is the normal dispatch.`;
}

/** The dispatch reason of a wait that holds a role: a used-up quota or credit balance, or a rate limit or unavailability of the provider. */
export const credentialHoldReason = (hold: Pick<CredentialHold, 'code'>) => (hold.code === harnessRateCode ? 'HARNESS_RATE_WAIT' : 'HARNESS_QUOTA_WAIT');

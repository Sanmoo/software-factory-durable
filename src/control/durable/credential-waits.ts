import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import {
  credentialStreak,
  legacyCredentialWaits,
  mergeCredentialWaits,
  observeCredentialWait,
  recordCredentialSuccess,
  waitReasonOf,
  type CredentialWaits,
} from '../rules/credential-waits.js';
import { harnessRateStreak, harnessWaitOf } from '../rules/recovery.js';
import type { HarnessWait, WorkView } from '../types.js';
import { installationIn, readInstallation, type Installation } from './documents.js';
import type { Session } from './store.js';

/** A Harness failure to register in the registry of the Installation: the Execution that met it, its code, the facts it carried and when. */
export type HarnessFailure = { executionId: string; code: string; quota: HarnessWait | undefined; at: string };

/** The wait of a Harness limit observed at the ISO instant `at`, with the reset the Harness gave read from its instant. */
export const harnessWaitAt = (code: string, quota: HarnessWait | undefined, at: string) =>
  harnessWaitOf(code, quota, Date.parse(at), quota?.resetsAt ? Date.parse(quota.resetsAt) : Number.NaN);

/**
 * Inside a commit: the failure of a credential registered in the Installation, with its deadline: the provider's `Retry-After`, the
 * reset it gave while ahead, the fixed hour, or the step of the sequence of pace of its credential. Registered once per Execution and
 * credential, whatever the number of times it is told; a wait already registered is never shortened.
 */
export function registerHarnessFailure(installation: Installation, failure: HarnessFailure): void {
  const { quota } = failure;
  const reason = waitReasonOf(failure.code, quota?.sdkError);
  // A stop that only reads the wait of a credential already waiting is no failure of it.
  if (!reason || quota?.existing) return;
  const credential = quota?.credential ?? null;
  const { notBeforeMs, waitSeconds, source } = harnessWaitAt(failure.code, quota, failure.at);
  installation.credentialWaits = observeCredentialWait(installation.credentialWaits, {
    credential,
    reason,
    at: failure.at,
    notBefore: new Date(notBeforeMs).toISOString(),
    waitSeconds,
    source,
    executionId: failure.executionId,
    streak: quota?.streak ?? credentialStreak(installation.credentialWaits, credential),
  });
}

/** Inside a commit: sessions of these credentials went through without a limit of the provider; their sequences start over, their waits stay. */
export function registerHarnessSuccess(installation: Installation, credentials: readonly (string | null)[], at: string): void {
  for (const credential of new Set(credentials)) {
    const waits = recordCredentialSuccess(installation.credentialWaits, credential, at);
    if (waits) installation.credentialWaits = waits;
  }
}

/**
 * Inside a commit: the wait a failed investigation attempt diagnosed, registered for its credential under the identity of the attempt, so a
 * diagnosis told again (a reconciliation after a crash) lands on the same deadline and advances nothing twice.
 */
export function registerAttemptDiagnosis(
  installation: Installation,
  diagnosis: { attempt: string; code: string; credential: string | null; at: string },
): void {
  registerHarnessFailure(installation, {
    executionId: diagnosis.attempt,
    code: diagnosis.code,
    quota: { resetsAt: null, credential: diagnosis.credential },
    at: diagnosis.at,
  });
}

/** A session of an investigation went through without a limit of the provider: the sequence of failures in a row of its credential starts over. */
export async function registerInvestigationSuccess(session: Session, credential: string | null, at: string): Promise<void> {
  await session.commit(async tx => {
    registerHarnessSuccess(await installationIn(tx), [credential], at);
  }, BACKGROUND_CONTEXT);
}

/** The failures of a review round that the Harness limited, registered in ONE commit before the round decides its reaction. */
export async function registerHarnessFailures(session: Session, failures: readonly HarnessFailure[]): Promise<void> {
  if (!failures.length) return;
  await session.commit(async tx => {
    const installation = await installationIn(tx);
    for (const failure of failures) registerHarnessFailure(installation, failure);
  }, BACKGROUND_CONTEXT);
}

/** The waits of every credential at this instant: the Installation's registry with the waits the Works recorded before it. */
export async function readCredentialWaits(session: Session, works: readonly Pick<WorkView, 'bootDeferral'>[]): Promise<CredentialWaits> {
  return mergeCredentialWaits((await readInstallation(session)).credentialWaits, legacyCredentialWaits(works));
}

/**
 * The rate limits and unavailabilities in a row of a credential right before a new one: what the registry counts, or what the Executions
 * the Works kept still count (a storage written before the registry), whichever is the longer.
 */
export async function pacedStreak(session: Session, works: Parameters<typeof harnessRateStreak>[0], credential: string | null): Promise<number> {
  return Math.max(credentialStreak((await readInstallation(session)).credentialWaits, credential), harnessRateStreak(works, credential));
}

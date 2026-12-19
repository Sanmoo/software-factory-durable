import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDoc, defineDocFamily, type DocFamilyToken } from '@earendil-works/pi-durable';
import type { Session } from './store.js';
import type { ControlInput, ControlReceipt } from '../types.js';
import type { CredentialWaits } from '../rules/credential-waits.js';

type History = { request_id: string; operation: 'pause' | 'unpause'; before: boolean; after: boolean; origin: 'local-cli' };
/** Ticket 33: one controller run of this storage (spec §11.4: only a confirmed cessation/persistence is a clean stop; a crash leaves `current`). */
export type ControllerRun = {
  runId: string;
  startedAt: string;
  /** An earlier interruption (crash, uncertain or failed end) not yet settled by a reconciling boot (ticket 26) when this run started. */
  pendingReconciliation?: boolean;
};
export type ControllerRunEnd = ControllerRun & {
  endedAt: string;
  end: 'clean' | 'uncertain' | 'failed';
  /** This run performed ticket 26's boot reconciliation. */
  reconciled?: boolean;
  /** An interruption is still not settled after this run (it had one pending and did not reconcile, or it ended interrupted itself). */
  reconciliationPending?: boolean;
};
/** Ticket 33: explicitly requested, supported storage migrations applied to this storage, oldest first. */
export type StorageMigration = { upgradeId: string; migration: string; from: number; to: number; at: string; release: string; previousRelease: string | null };
export type Installation = {
  paused: boolean;
  history: History[];
  /** Storage format identity (3 since the Jira origin, 4 since Triage, 5 since the Slots per Sandbox adapter, 6 since every Dependency
   * evaluation is in the current record, 7 since its access evidence is neutral text, 8 since no divergence waits for a Question, 9 since
   * the conversation seam's publication states, 10 since the Retro) and the record of every migration applied. */
  storage: { format: 10; migrations: StorageMigration[] };
  /** Storage format 2 (ticket 33): `current` is the run that has not recorded its end (alive, or crashed); `last` the latest recorded end. */
  lifecycle: { current: ControllerRun | null; last: ControllerRunEnd | null };
  /** Per prefix, the last short reference the installation handed out (`Q-17`); never handed out again (format 9; absent: none yet). */
  references?: Record<string, number>;
  /**
   * The wait of each Harness credential of the Installation, by its identity (never its value, never a Profile's name): one deadline per
   * reason and the failures of pace in a row. It outlives the Work that met the failure, and every Execution of the Installation reads it.
   * Absent: no credential has waited yet, which is also how every storage written before it reads (no migration: the format stays 10).
   */
  credentialWaits?: CredentialWaits;
};
/** factory-storage-1-to-2 (ticket 33): format 1 recorded no controller lifecycle, so nothing proves how its last run ended and nothing is invented. */
const installationOneToTwo = (value: Record<string, unknown>) => ({
  ...value,
  storage: { format: 2, migrations: [] },
  lifecycle: { current: null, last: null },
});
/** factory-storage-2-to-3 (Jira ticket 02): only the format identity changes; pause, history, migration records and lifecycle are kept. */
const installationTwoToThree = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 3 } });
/** factory-storage-3-to-4: only the format identity changes; no Triage request is created. */
const installationThreeToFour = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 4 } });
/** factory-storage-4-to-5: only the format identity changes in the installation (the Slots record is replaced by the migration itself). */
const installationFourToFive = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 5 } });
/** factory-storage-5-to-6: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationFiveToSix = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 6 } });
/** factory-storage-6-to-7: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationSixToSeven = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 7 } });
/** factory-storage-7-to-8: only the format identity changes in the installation (the migration itself rewrites every Work and Question). */
const installationSevenToEight = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 8 } });
/** factory-storage-8-to-9: only the format identity changes in the installation (the migration itself rewrites every Work). */
const installationEightToNine = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 9 } });
/** factory-storage-9-to-10: only the format identity changes in the installation (the Retro documents are added by the format itself). */
const installationNineToTen = (value: Record<string, unknown>) => ({ ...value, storage: { ...(value.storage as Record<string, unknown>), format: 10 } });
/**
 * Version 10 = storage format 10 (the Retro; version 9 = format 9, the conversation seam's publication states; version 8 = format 8, no divergence waits for a Question; version 7 = format 7, access evidence as neutral text; version 6 = format 6, Dependency evaluations in the current record; version 5 = format 5, Slots per Sandbox adapter; version 4 = format 4, Triage; version 3 = format 3, Jira; version 2 =
 * format 2). Older storages are
 * NEVER migrated lazily: the operational open refuses them (STORAGE_MIGRATION_REQUIRED) and only the explicitly requested upgrade migration
 * commits this conversion, all at once. An older installation passes through exactly the conversions of its path, in order.
 */
export const installation = defineDoc<Installation>({
  kind: 'factory.installation',
  version: 10,
  scope: 'session',
  initial: () => ({ paused: false, history: [], storage: { format: 10, migrations: [] }, lifecycle: { current: null, last: null } }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (![1, 2, 3, 4, 5, 6, 7, 8, 9].includes(fromVersion)) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    const two = fromVersion === 1 ? installationOneToTwo(value as Record<string, unknown>) : (value as Record<string, unknown>);
    const three = fromVersion >= 3 ? two : installationTwoToThree(two);
    const four = fromVersion >= 4 ? three : installationThreeToFour(three);
    const five = fromVersion >= 5 ? four : installationFourToFive(four);
    const six = fromVersion >= 6 ? five : installationFiveToSix(five);
    const seven = fromVersion >= 7 ? six : installationSixToSeven(six);
    const eight = fromVersion >= 8 ? seven : installationSevenToEight(seven);
    const nine = fromVersion >= 9 ? eight : installationEightToNine(eight);
    return installationNineToTen(nine) as unknown as Installation;
  },
});
/** Identified ingresses (CLI request ids, `github-comment-<id>` for comments, `jira-comment-<site>-<issue>-<comment>` for Jira Card comments) with
 * their single durable result. */
export const requests = defineDocFamily<
  {
    input:
      | ControlInput
      | { request_id: string; operation: 'answer'; origin: 'github-comment' | 'jira-comment' }
      | { request_id: string; operation: 'repair'; work_id: string; reason: string; origin: 'github-comment' }
      /** Jira ticket 06: a `/factory` comment of a Jira Card that did not apply (its guidance/ignored receipt). */
      /** `accountId: null`: Jira gave no author (the comment was ignored, never applied). */
      | {
          request_id: string;
          operation: 'jira-comment';
          work_id: string;
          origin: 'jira-comment';
          comment: { siteId: string; issueId: string; commentId: string; accountId: string | null };
        }
      /** Jira ticket 07: `/factory cancel` on the Work's origin Card (its cancel receipt, the same cancellation as the local `cancel`). */
      | {
          request_id: string;
          operation: 'cancel';
          work_id: string;
          origin: 'jira-comment';
          comment: { siteId: string; issueId: string; commentId: string; accountId: string };
        }
      | null;
    receipt: ControlReceipt | null;
  },
  null
>({
  kind: 'factory.request',
  version: 1,
  scope: 'session',
  family: true,
  initial: () => ({ input: null, receipt: null }),
  checkpointWhen: () => true,
});

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
/** One identified request: its input and its single durable receipt. */
export type IdentifiedRequest = typeof requests extends DocFamilyToken<infer T, infer _I, infer _D> ? T : never;

/** The installation, as the commit will write it. */
export const installationIn = (tx: Tx) => tx.doc(installation);
/** The identified request `request_id`, as the commit will write it (empty when new). */
export const requestIn = (tx: Tx, request_id: string) => tx.doc(requests, request_id, null);
export async function readInstallation(session: Session): Promise<Installation> {
  const current = await session.snapshot(installation, BACKGROUND_CONTEXT);
  if (!current) throw new Error('INSTALLATION_STATE_MISSING');
  return current;
}
/** The identified request `request_id` as recorded, read outside a commit so that none is created by looking. */
export const readRequestRecord = (session: Session, request_id: string) => session.snapshot(requests, request_id, BACKGROUND_CONTEXT);
export async function readRequest(session: Session, request_id: string): Promise<ControlReceipt | null> {
  return (await readRequestRecord(session, request_id))?.receipt ?? null;
}

const copyReceipt = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
/** The recorded result of a request identity: its receipt for the same content, a conflict for another, undefined when it is new. */
export function recordedReceipt<R>(
  accepted: { input?: unknown; receipt?: unknown },
  input: ControlInput,
): R | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' } | undefined {
  if (!accepted.input) return undefined;
  if (JSON.stringify(accepted.input) !== JSON.stringify(input)) return { kind: 'refused', code: 'REQUEST_ID_CONFLICT' };
  return copyReceipt(accepted.receipt) as R;
}
/**
 * Deduplicated acceptance of an operator command, in ONE commit: the same identity and content returns the recorded receipt, other
 * content is `REQUEST_ID_CONFLICT`, and a new identity is decided on what the commit reads and recorded with its receipt.
 */
export async function acceptOnce<I extends ControlInput, R extends ControlReceipt>(
  session: Session,
  input: I,
  decide: (tx: Tx) => Promise<R>,
): Promise<R | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(async tx => {
    const accepted = await requestIn(tx, input.request_id);
    const known = recordedReceipt<R>(accepted, input);
    if (known) return known;
    const receipt = await decide(tx);
    accepted.input = input;
    accepted.receipt = receipt;
    return copyReceipt(receipt);
  }, BACKGROUND_CONTEXT);
}

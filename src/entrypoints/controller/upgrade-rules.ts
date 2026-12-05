import type { Diagnostic } from '../../contracts/index.js';
import type { ReleaseManifest } from '../release.js';

// The upgrade pre-checks decided on what was already read (installation, journal, storage), without I/O.

export const check = (id: string, ok: boolean, message: string, nextStep: string, unverified = false): Diagnostic => ({
  id,
  status: ok ? (unverified ? 'unverified' : 'ok') : 'blocked',
  message,
  nextStep,
});

type Lifecycle = { current: { runId: string } | null; last: { end: string; runId: string; reconciliationPending?: boolean } | null } | null | undefined;

/** With no unclean or unreconciled run, the activity decides: a recorded clean end, or (none recorded) settled activity alone. */
function settledEvidence(endRecorded: boolean, activity: { unsettled: readonly unknown[]; heldSlots: number }): { ok: boolean; message: string } {
  if (activity.unsettled.length > 0 || activity.heldSlots > 0)
    return {
      ok: false,
      message: `No clean stop is recorded and ${activity.unsettled.length} Execution(s) are unsettled / ${activity.heldSlots} Slot(s) held.`,
    };
  return endRecorded
    ? { ok: true, message: 'The last controller run recorded a clean stop (confirmed cessation and persistence).' }
    : {
        ok: true,
        message: 'No run end is recorded (format 1, or no run since a migration); the durable state proves no unsettled Execution and no held Slot.',
      };
}

/**
 * Clean-stop evidence: the recorded clean end of the last run, or (no end recorded: format 1, or no run since a migration) durably settled
 * activity. A run that never recorded its end (crash/forced stop) or an unsettled activity blocks until a reconciling boot settles it.
 */
export function stopEvidence(lifecycle: Lifecycle, activity: { unsettled: readonly unknown[]; heldSlots: number }): { ok: boolean; message: string } {
  const current = lifecycle?.current;
  const last = lifecycle?.last;
  if (current) return { ok: false, message: `Controller run ${current.runId} never recorded its end (crash or forced stop).` };
  if (last && last.end !== 'clean') return { ok: false, message: `The last run ended ${last.end}, not clean: a reconciling boot (ticket 26) must settle it.` };
  if (last?.reconciliationPending)
    return {
      ok: false,
      message: `An earlier interruption was never settled: run ${last.runId} stopped cleanly but did not perform the boot reconciliation (ticket 26).`,
    };
  return settledEvidence(last != null, activity);
}

/**
 * Format 5 records the Sandbox adapter of every held Slot, and an older format names none (ADR 0011): a path into format 5 is blocked
 * while any Slot is held, so no Execution is given an adapter by guess. No check when the required path does not reach format 5.
 */
export function slotsCheck(required: string | null, heldSlots: number): Diagnostic[] {
  if (!required?.split(',').includes('factory-storage-4-to-5')) return [];
  const diagnostic = check(
    'upgrade:slots',
    heldSlots === 0,
    heldSlots === 0
      ? 'No Slot is held: the migration to Slots per Sandbox adapter gives no Execution an adapter by guess.'
      : `${heldSlots} Slot(s) held: the migration to Slots per Sandbox adapter would have to guess the adapter of each one.`,
    'With the current release: let every Execution end and its Slot be released (a Work waiting on a Question holds none), keep it paused and stop it cleanly; then check again.',
  );
  return [diagnostic];
}

/**
 * The answer to the migration request of a compatible `check` or `apply`; null: apply goes on. Only the exact required path is accepted,
 * and a required migration is never implicit.
 */
export function migrationRequestDecision(
  command: 'check' | 'apply',
  required: string | null,
  requested: string | undefined,
): { code: string; nextStep: string } | null {
  if (requested !== undefined && requested !== required)
    return {
      code: 'UPGRADE_MIGRATION_NOT_APPLICABLE',
      nextStep: required ? `Request exactly --migrate ${required}.` : 'No migration is needed; apply without --migrate.',
    };
  if (command === 'check')
    return required
      ? {
          code: 'UPGRADE_MIGRATION_REQUIRED',
          nextStep: `Apply with the explicit request: upgrade apply --migrate ${required} (the previous release cannot operate the migrated storage).`,
        }
      : { code: 'UPGRADE_COMPATIBLE', nextStep: 'upgrade apply' };
  if (required && requested !== required)
    return { code: 'UPGRADE_MIGRATION_NOT_REQUESTED', nextStep: `Nothing was changed. Request the migration explicitly: upgrade apply --migrate ${required}.` };
  return null;
}

/**
 * Environments: disks/bases are never migrated; a disk prepared with other guest assets or another profile cannot be booted by the target.
 * A target without guest assets boots no persistent environment, so every one that exists is incompatible with it. Asset directories
 * arrive resolved (real paths).
 */
export function environmentsCheck(
  environments: readonly { environment: string; guestAssets: { directory: string; manifestSha256: string } | null; profile: string | null }[],
  targetAssets: { directory: string; manifestSha256: string } | undefined,
  sandboxProfile: string,
): Diagnostic {
  const incompatible = environments
    .filter(
      item =>
        !targetAssets ||
        !item.guestAssets ||
        item.guestAssets.directory !== targetAssets.directory ||
        item.guestAssets.manifestSha256 !== targetAssets.manifestSha256 ||
        item.profile !== sandboxProfile,
    )
    .map(item => item.environment);
  const unchanged = targetAssets
    ? `${environments.length} persistent environment(s) depend on guest assets ${targetAssets.manifestSha256}, which the target uses unchanged.`
    : 'The target distributes no guest assets and no persistent environment depends on them.';
  return check(
    'upgrade:environments',
    incompatible.length === 0,
    incompatible.length === 0
      ? unchanged
      : `Environment(s) ${incompatible.join(', ')} depend on other guest assets/profile or are unreadable; disks are never migrated.`,
    'Keep the previous release, or finish and explicitly clean up the dependent Works first; assets are never removed while disks depend on them.',
  );
}

/**
 * The config.yaml schema versions a release validates, from its manifest `metadata.formats.configuration`: a list since the
 * Jira origin (`[1, 2]`), a single number before it (`1`). null: not declared or not readable, so no configuration can be verified for it.
 */
export function releaseConfigurationSupport(manifest: ReleaseManifest): number[] | null {
  const declared = (manifest.metadata.formats as { configuration?: unknown } | undefined)?.configuration;
  if (Number.isSafeInteger(declared)) return [declared as number];
  if (Array.isArray(declared) && declared.length > 0 && declared.every(Number.isSafeInteger)) return [...(declared as number[])];
  return null;
}

export type RollbackRefusal = { code: string; message: string; nextStep: string };
type RollbackJournal = { from: { release: string; storageFormat: number }; to: { release: string } };

/** A rollback needs a storage in the one format the previous release operates (an unknown format proves nothing). */
export function rollbackStorageRefusal(format: number | null, journal: RollbackJournal, forward: string): RollbackRefusal | null {
  if (format === null)
    return {
      code: 'ROLLBACK_FORMAT_UNKNOWN',
      message: 'No storage format is established: nothing proves the previous release operates it.',
      nextStep: `Keep ${journal.to.release} (\`upgrade resume\` if incomplete). A rollback needs a storage in a format the previous release operates.`,
    };
  if (format !== journal.from.storageFormat)
    return {
      code: 'ROLLBACK_FORMAT_UNSUPPORTED',
      message: `Release ${journal.from.release} operates storage format ${journal.from.storageFormat} only; this storage is format ${format}.`,
      nextStep: forward,
    };
  return null;
}

/**
 * config.yaml is pre-checked against the previous release by its ACTUAL schema version (never this release's
 * newest): the previous manifest must declare that version. `actual` null: config.yaml is invalid, which is left to the normal pre-checks
 * (`upgrade:configuration`); a YAML version is not a storage format.
 */
export function rollbackConfigurationRefusal(
  declared: number[] | null,
  actual: number | null,
  journal: RollbackJournal,
  forward: string,
): RollbackRefusal | null {
  if (declared === null)
    return {
      code: 'ROLLBACK_CONFIGURATION_UNVERIFIABLE',
      message: `Release ${journal.from.release} declares no readable configuration schema: config.yaml cannot be verified for it.`,
      nextStep: `${forward} The rollback changed nothing.`,
    };
  if (actual === null || declared.includes(actual)) return null;
  return {
    code: 'ROLLBACK_CONFIGURATION_INCOMPATIBLE',
    message: `config.yaml is schema version ${actual}; release ${journal.from.release} validates only ${declared.join(', ')}.`,
    nextStep: `${forward} The rollback changed nothing and never rewrites config.yaml.`,
  };
}

/** Both rollback verdicts, data and configuration, reported whatever the outcome. */
export function rollbackPrechecks(
  dataRefusal: RollbackRefusal | null,
  configurationRefusal: RollbackRefusal | null,
  format: number | null,
  journal: RollbackJournal,
): Diagnostic[] {
  return [
    check(
      'rollback:storage',
      dataRefusal === null,
      dataRefusal?.message ?? `Storage format ${format} is operated by release ${journal.from.release}.`,
      dataRefusal?.nextStep ?? 'Nothing to do.',
    ),
    check(
      'rollback:configuration',
      configurationRefusal === null,
      configurationRefusal?.message ?? `config.yaml declares a schema version release ${journal.from.release} validates.`,
      configurationRefusal?.nextStep ?? 'Nothing to do.',
    ),
  ];
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ReleaseManifest } from '../../src/entrypoints/release.js';
import {
  jiraCommentsCheck,
  migrationRequestDecision,
  releaseConfigurationSupport,
  rollbackConfigurationRefusal,
  rollbackFactoryDefinitionRefusal,
  rollbackPrechecks,
  rollbackStorageRefusal,
  slotsCheck,
  stopEvidence,
} from '../../src/entrypoints/controller/upgrade-rules.js';

// The upgrade pre-checks decided on what was read: reading the installation, the journal and the storage is in upgrade.test.ts.
const settled = { unsettled: [], heldSlots: 0 };
const clean = { runId: 'r1', end: 'clean' };

test('clean-stop evidence: a recorded clean end of a reconciled run with settled activity, or settled activity when no end is recorded', () => {
  assert.deepEqual(stopEvidence({ current: null, last: clean }, settled), {
    ok: true,
    message: 'The last controller run recorded a clean stop (confirmed cessation and persistence).',
  });
  for (const lifecycle of [null, undefined, { current: null, last: null }]) {
    const evidence = stopEvidence(lifecycle, settled);
    assert.equal(evidence.ok, true);
    assert.match(evidence.message, /No run end is recorded .* no unsettled Execution and no held Slot/);
  }
});

test('clean-stop evidence is refused for a live or crashed run, an unclean end, an unreconciled interruption or unsettled activity', () => {
  assert.deepEqual(stopEvidence({ current: { runId: 'r2' }, last: clean }, settled), {
    ok: false,
    message: 'Controller run r2 never recorded its end (crash or forced stop).',
  });
  assert.deepEqual(stopEvidence({ current: null, last: { runId: 'r1', end: 'uncertain' } }, settled), {
    ok: false,
    message: 'The last run ended uncertain, not clean: a reconciling boot (ticket 26) must settle it.',
  });
  const pending = stopEvidence({ current: null, last: { ...clean, reconciliationPending: true } }, settled);
  assert.equal(pending.ok, false);
  assert.match(pending.message, /run r1 stopped cleanly but did not perform the boot reconciliation/);
  assert.deepEqual(stopEvidence(null, { unsettled: ['e1', 'e2'], heldSlots: 1 }), {
    ok: false,
    message: 'No clean stop is recorded and 2 Execution(s) are unsettled / 1 Slot(s) held.',
  });
  assert.equal(stopEvidence(null, { unsettled: [], heldSlots: 1 }).ok, false, 'a held Slot alone is unsettled activity');
  // A recorded clean end does not settle an activity still unsettled.
  assert.match(stopEvidence({ current: null, last: clean }, { unsettled: ['e1'], heldSlots: 0 }).message, /1 Execution\(s\) are unsettled/);
});

test('the migration request: exactly the required path is accepted, anything else is not applicable, none when required is not requested', () => {
  const path = 'factory-storage-1-to-2,factory-storage-2-to-3,factory-storage-3-to-4';
  assert.equal(migrationRequestDecision('apply', path, path), null);
  assert.equal(migrationRequestDecision('apply', null, undefined), null);
  for (const requested of ['something-else', 'factory-storage-2-to-3,factory-storage-3-to-4', ''])
    assert.deepEqual(migrationRequestDecision('apply', path, requested), {
      code: 'UPGRADE_MIGRATION_NOT_APPLICABLE',
      nextStep: `Request exactly --migrate ${path}.`,
    });
  assert.deepEqual(migrationRequestDecision('check', null, 'factory-storage-3-to-4'), {
    code: 'UPGRADE_MIGRATION_NOT_APPLICABLE',
    nextStep: 'No migration is needed; apply without --migrate.',
  });
  assert.deepEqual(migrationRequestDecision('apply', path, undefined), {
    code: 'UPGRADE_MIGRATION_NOT_REQUESTED',
    nextStep: `Nothing was changed. Request the migration explicitly: upgrade apply --migrate ${path}.`,
  });
  assert.deepEqual(migrationRequestDecision('check', path, undefined), {
    code: 'UPGRADE_MIGRATION_REQUIRED',
    nextStep: `Apply with the explicit request: upgrade apply --migrate ${path} (the previous release cannot operate the migrated storage).`,
  });
  assert.deepEqual(migrationRequestDecision('check', path, path)?.code, 'UPGRADE_MIGRATION_REQUIRED');
  assert.deepEqual(migrationRequestDecision('check', null, undefined), { code: 'UPGRADE_COMPATIBLE', nextStep: 'upgrade apply' });
});

const journal = { from: { release: 'mvp-32.1', storageFormat: 2 }, to: { release: 'mvp-33.1' } };
const forward = 'Keep mvp-33.1 selected and correct forward with it.';

test('a rollback needs the storage in the one format the previous release operates; an unknown format proves nothing', () => {
  assert.equal(rollbackStorageRefusal(2, journal, forward), null);
  assert.deepEqual(rollbackStorageRefusal(4, journal, forward), {
    code: 'ROLLBACK_FORMAT_UNSUPPORTED',
    message: 'Release mvp-32.1 operates storage format 2 only; this storage is format 4.',
    nextStep: forward,
  });
  assert.deepEqual(rollbackStorageRefusal(null, journal, forward), {
    code: 'ROLLBACK_FORMAT_UNKNOWN',
    message: 'No storage format is established: nothing proves the previous release operates it.',
    nextStep: 'Keep mvp-33.1 (`upgrade resume` if incomplete). A rollback needs a storage in a format the previous release operates.',
  });
});

const manifest = (formats: unknown) => ({ metadata: formats === undefined ? {} : { formats } }) as unknown as ReleaseManifest;

test("a release's configuration schema declaration: a number or a non-empty list of integers; anything else is not declared", () => {
  assert.deepEqual(releaseConfigurationSupport(manifest({ configuration: 3 })), [3]);
  assert.deepEqual(releaseConfigurationSupport(manifest({ configuration: [2, 3] })), [2, 3]);
  for (const formats of [undefined, {}, { configuration: [] }, { configuration: [2, 'x'] }, { configuration: 2.5 }, { configuration: '3' }])
    assert.equal(releaseConfigurationSupport(manifest(formats)), null, JSON.stringify(formats));
  assert.deepEqual(releaseConfigurationSupport(manifest({ configuration: [5], factoryDefinition: [1, 2] }), 'factoryDefinition'), [1, 2]);
  assert.equal(releaseConfigurationSupport(manifest({ configuration: [5] }), 'factoryDefinition'), null, 'a release before the Factory definition');
});

test('rollback refuses an applied copy whose schema version the previous release does not declare, or a release that declares none', () => {
  const copy = { commit: 'c0ffee', schemaVersion: 2 };
  assert.equal(rollbackFactoryDefinitionRefusal([1, 2], copy, journal, forward), null);
  assert.equal(rollbackFactoryDefinitionRefusal([1], { ...copy, schemaVersion: null }, journal, forward), null, 'an unreadable copy is left to the pre-checks');
  assert.deepEqual(rollbackFactoryDefinitionRefusal([1], copy, journal, forward), {
    code: 'ROLLBACK_DEFINITION_INCOMPATIBLE',
    message: 'The applied copy of the Factory definition (commit c0ffee) is schema version 2; release mvp-32.1 validates only 1.',
    nextStep: `${forward} The rollback changed nothing and never rewrites the Factory definition, its applied copy or its branch.`,
  });
  assert.deepEqual(rollbackFactoryDefinitionRefusal(null, copy, journal, forward), {
    code: 'ROLLBACK_DEFINITION_UNVERIFIABLE',
    message: 'Release mvp-32.1 declares no readable Factory definition schema: the applied copy (commit c0ffee) cannot be verified for it.',
    nextStep: `${forward} The rollback changed nothing.`,
  });
});

test('rollback refuses a config.yaml whose schema version the previous release does not declare, or a release that declares none', () => {
  assert.equal(rollbackConfigurationRefusal([2, 3], 3, journal, forward), null);
  assert.equal(rollbackConfigurationRefusal([1], null, journal, forward), null, 'an invalid config.yaml is left to the configuration pre-check');
  assert.deepEqual(rollbackConfigurationRefusal([1, 2], 3, journal, forward), {
    code: 'ROLLBACK_CONFIGURATION_INCOMPATIBLE',
    message: 'config.yaml is schema version 3; release mvp-32.1 validates only 1, 2.',
    nextStep: `${forward} The rollback changed nothing and never rewrites config.yaml.`,
  });
  for (const actual of [3, null])
    assert.deepEqual(rollbackConfigurationRefusal(null, actual, journal, forward), {
      code: 'ROLLBACK_CONFIGURATION_UNVERIFIABLE',
      message: 'Release mvp-32.1 declares no readable configuration schema: config.yaml cannot be verified for it.',
      nextStep: `${forward} The rollback changed nothing.`,
    });
});

test('both rollback verdicts, data and configuration, are reported whatever the outcome', () => {
  const data = rollbackStorageRefusal(4, journal, forward);
  const configuration = rollbackConfigurationRefusal([1], 3, journal, forward);
  assert.deepEqual(rollbackPrechecks(data, configuration, 4, journal), [
    { id: 'rollback:storage', status: 'blocked', message: data!.message, nextStep: forward },
    {
      id: 'rollback:configuration',
      status: 'blocked',
      message: 'config.yaml is schema version 3; release mvp-32.1 validates only 1.',
      nextStep: configuration!.nextStep,
    },
  ]);
  assert.deepEqual(rollbackPrechecks(null, null, 2, journal), [
    { id: 'rollback:storage', status: 'ok', message: 'Storage format 2 is operated by release mvp-32.1.', nextStep: 'Nothing to do.' },
    {
      id: 'rollback:configuration',
      status: 'ok',
      message: 'config.yaml declares a schema version release mvp-32.1 validates.',
      nextStep: 'Nothing to do.',
    },
  ]);
  const definition = rollbackFactoryDefinitionRefusal([1], { commit: 'c0ffee', schemaVersion: 2 }, journal, forward);
  assert.deepEqual(rollbackPrechecks(null, null, 2, journal, { commit: 'c0ffee', refusal: definition }).at(-1), {
    id: 'rollback:definition',
    status: 'blocked',
    message: definition!.message,
    nextStep: definition!.nextStep,
  });
  assert.deepEqual(rollbackPrechecks(null, null, 2, journal, { commit: 'c0ffee', refusal: null }).at(-1), {
    id: 'rollback:definition',
    status: 'ok',
    message: 'The applied copy of the Factory definition (commit c0ffee) declares a schema version release mvp-32.1 validates.',
    nextStep: 'Nothing to do.',
  });
});

test('#459: a migration into format 5 is blocked while a Slot is held, with its diagnostic; any other upgrade is not concerned', () => {
  const [held] = slotsCheck('factory-storage-3-to-4,factory-storage-4-to-5', 2);
  assert.deepEqual([held?.id, held?.status], ['upgrade:slots', 'blocked']);
  assert.match(held!.message, /2 Slot\(s\) held/);
  assert.equal(slotsCheck('factory-storage-4-to-5', 0)[0]?.status, 'ok');
  assert.deepEqual(slotsCheck(null, 2), [], 'no migration');
  assert.deepEqual(slotsCheck('factory-storage-2-to-3,factory-storage-3-to-4', 2), [], 'a path that does not reach format 5');
});

test('#724: a migration into format 9 is blocked while a Jira comment that moves onto no artifact is unresolved; any other upgrade is not concerned', () => {
  const [stranded] = jiraCommentsCheck('factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10', 2);
  assert.deepEqual([stranded?.id, stranded?.status], ['upgrade:jira-comments', 'blocked']);
  assert.match(stranded!.message, /2 Jira comment\(s\)/);
  assert.equal(jiraCommentsCheck('factory-storage-8-to-9', 0)[0]?.status, 'ok');
  assert.deepEqual(jiraCommentsCheck(null, 2), [], 'no migration');
  assert.deepEqual(jiraCommentsCheck('factory-storage-6-to-7,factory-storage-7-to-8', 2), [], 'a path that does not reach format 9');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import { inspectStorage, migrateStorage, type StorageInspection } from '../../src/control/index.js';
import type { WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments, writeFormatSix } from './upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 6, its Works carrying a Dependency evaluation whose access
// evidence is GitHub's principals; the explicit factory-storage-6-to-7 migration runs on it, followed by factory-storage-7-to-8, 8-to-9 and 9-to-10
// into the current format.
const directory = () => mkdtemp(join(tmpdir(), 'factory-format7-'));
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};
const read = { purpose: 'dependency-read', permissions: { metadata: 'read', issues: 'read' } };
/** The evaluation a format-6 release recorded: one executable repository read whole, one dependency-only repository whose id was not read. */
const principalsEvaluation = {
  evaluationId: 'e-6',
  attemptId: 'a-6',
  source: 'github-rest',
  observedAt: '2026-12-06T00:00:00.000Z',
  evaluatedAt: '2026-12-06T00:00:00.000Z',
  principals: [
    { installationId: 2, repository: 'acme/project', repositoryId: 3, role: 'executable', ...read },
    { installationId: 7, repository: 'acme/deps', repositoryId: null, role: 'dependency-only', ...read },
  ],
  completeness: 'complete',
  conclusion: 'satisfied',
  blockers: [],
  reasons: [],
  limitations: [],
};
const recordedBefore = (value: JsonObject): JsonObject => {
  const work = value.work as JsonObject | null;
  return work ? { ...value, work: { ...work, dependencies: { latest: principalsEvaluation, lastComplete: null } } } : value;
};

test('factory-storage-6-to-7 rewrites the access evidence of every Work as neutral text and keeps every other document byte for byte', async t => {
  const dir = await directory();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'),
    path = join(dir, 'control.sqlite');
  await storageWithPendingQuestion(source);
  await writeFormatSix(source, path, { patch: { 'factory.work': recordedBefore } });
  const before = storage(await inspectStorage(path));
  assert.deepEqual([before.format, before.operational, before.documents['factory.work']], [6, 'migration-required', { count: 2, versions: { 2: 2 } }]);
  // The path ends with factory-storage-9-to-10, which adds the Retro documents; factory-storage-8-to-9 moves the short references out of the Jira comment document (kept by the digest).
  const bytes = storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']);

  const options = { upgradeId: 'up-7', release: 'access-1', previousRelease: 'dependencies-1', expectedDigest: before.preserved!.digest };
  const migrated = await migrateStorage(path, options);
  assert.deepEqual(
    [migrated.kind, migrated.kind === 'migrated' && migrated.migration],
    ['migrated', 'factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10'],
  );
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.operational, after.problems, after.documents['factory.work']], [10, 'ready', [], { count: 2, versions: { 5: 2 } }]);
  assert.deepEqual(after.preserved, before.preserved, 'the Works compared in their current record, and everything else, are kept');
  assert.deepEqual(
    storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']),
    bytes,
    'receipts and the Ticket index as stored',
  );

  const { principals: _principals, ...kept } = principalsEvaluation;
  const works = (await storedDocuments(path)).filter(item => item.kind === 'factory.work').map(item => item.value.work as WorkView);
  for (const work of works)
    assert.deepEqual(work.dependencies!.latest, {
      ...kept,
      access: [
        {
          label: 'acme/project',
          description: 'GitHub App installation 2, executable repository (id 3); token-free dependency-read grant: metadata read, issues read.',
        },
        {
          label: 'acme/deps',
          description: 'GitHub App installation 7, dependency-only repository (id not read); token-free dependency-read grant: metadata read, issues read.',
        },
      ],
    } as never);

  assert.equal((await migrateStorage(path, options)).kind, 'already-applied', 'an interrupted upgrade completes it without writing again');
});

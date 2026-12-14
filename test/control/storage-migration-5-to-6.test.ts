import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import { inspectStorage, migrateStorage, type StorageInspection } from '../../src/control/index.js';
import type { WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments, writeFormatFive } from './upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 5, its Works carrying a Dependency evaluation recorded
// before the neutral observation (the whole GitHub graph, the Base by issue number); the explicit factory-storage-5-to-6 migration runs on it,
// followed by factory-storage-6-to-7, factory-storage-7-to-8, factory-storage-8-to-9 and factory-storage-9-to-10 into the current format.
const directory = () => mkdtemp(join(tmpdir(), 'factory-format6-'));
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};
const url = 'https://github.com/acme/project/issues/1';
/** The evaluation a release before the neutral observation recorded: Dependency #1 (own, Work w-base), the Base it stacks over. */
const graphEvaluation = {
  evaluationId: 'e-old',
  attemptId: 'a-old',
  source: 'github-rest',
  observedAt: '2026-12-01T00:00:00.000Z',
  evaluatedAt: '2026-12-01T00:00:00.000Z',
  principals: [],
  completeness: 'complete',
  conclusion: 'pending',
  blockers: [
    {
      issueId: 7001,
      nodeId: 'I_1',
      repository: 'acme/project',
      repositoryId: 3,
      number: 1,
      url,
      state: 'open',
      stateReason: null,
      access: 'read',
      repositoryRole: 'executable',
      classification: 'own',
      work_id: 'w-base',
      direct: true,
      satisfied: false,
      reason: 'OWN_TICKET_NOT_DONE',
    },
  ],
  cycles: [],
  shared: [],
  reasons: [{ code: 'OWN_TICKET_NOT_DONE', issueId: 7001, repository: 'acme/project', url, nextStep: 'Finish #1.' }],
  limitations: [],
  stackedOn: { work_id: 'w-base', issueId: 7001, number: 1, url, pullRequest: 11, branch: 'factory/1' },
};
const recordedBefore = (value: JsonObject): JsonObject => {
  const work = value.work as JsonObject | null;
  return work ? { ...value, work: { ...work, dependencies: { latest: graphEvaluation, lastComplete: null } } } : value;
};

test('factory-storage-5-to-6 rewrites every Work with its Dependency evaluation in the current record and keeps every other document byte for byte', async t => {
  const dir = await directory();
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, 'source.sqlite'),
    path = join(dir, 'control.sqlite');
  await storageWithPendingQuestion(source);
  await writeFormatFive(source, path, { patch: { 'factory.work': recordedBefore } });
  const before = storage(await inspectStorage(path));
  assert.deepEqual([before.format, before.operational, before.documents['factory.work']], [5, 'migration-required', { count: 2, versions: { 1: 2 } }]);
  // The path ends with factory-storage-9-to-10, which adds the Retro documents; factory-storage-8-to-9 moves the short references out of the Jira comment document (kept by the digest).
  const bytes = storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']);

  const migrated = await migrateStorage(path, {
    upgradeId: 'up-6',
    release: 'dependencies-1',
    previousRelease: 'adapters-1',
    expectedDigest: before.preserved!.digest,
  });
  assert.deepEqual(
    [migrated.kind, migrated.kind === 'migrated' && migrated.migration],
    ['migrated', 'factory-storage-5-to-6,factory-storage-6-to-7,factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10'],
  );
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.operational, after.problems, after.documents['factory.work']], [10, 'ready', [], { count: 2, versions: { 5: 2 } }]);
  assert.deepEqual(after.preserved, before.preserved, 'the Works compared in their current record, and everything else, are kept');
  assert.deepEqual(
    storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']),
    bytes,
    'receipts and the Ticket index as stored',
  );

  const { cycles: _cycles, shared: _shared, principals: _principals, ...kept } = graphEvaluation;
  const works = (await storedDocuments(path)).filter(item => item.kind === 'factory.work').map(item => item.value.work as WorkView);
  for (const work of works)
    assert.deepEqual(work.dependencies!.latest, {
      ...kept,
      access: [],
      blockers: [
        {
          ticket: 'github:repository:3:issue:7001',
          url,
          label: '#1',
          done: false,
          classification: 'own',
          work_id: 'w-base',
          satisfied: false,
          code: 'OWN_TICKET_NOT_DONE',
        },
      ],
      reasons: [{ code: 'OWN_TICKET_NOT_DONE', ticket: 'github:repository:3:issue:7001', url, nextStep: 'Finish #1.' }],
      stackedOn: { work_id: 'w-base', label: '#1', url, pullRequest: 11, branch: 'factory/1' },
    } as never);

  const again = await migrateStorage(path, {
    upgradeId: 'up-6',
    release: 'dependencies-1',
    previousRelease: 'adapters-1',
    expectedDigest: before.preserved!.digest,
  });
  assert.equal(again.kind, 'already-applied', 'an interrupted upgrade completes it without writing again');
});

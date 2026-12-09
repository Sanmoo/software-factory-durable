import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import { controlStorageFormats, inspectStorage, migrateStorage, openControl, type StorageInspection } from '../../src/control/index.js';
import type { ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments, writeFormatEight } from './upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 8, its waiting Work's Claim in one of the publication
// states of before the conversation seam; the explicit factory-storage-8-to-9 migration runs on it, and the current Control reads the result.
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};
const root = mkdtemp(join(tmpdir(), 'factory-format9-'));
test.after(async () => rm(await root, { recursive: true, force: true }));
let source: Promise<{ path: string; waiting: WorkView }> | undefined;
const sourceStorage = (dir: string) => {
  source ??= (async () => {
    const path = join(dir, 'source.sqlite');
    return { path, waiting: (await storageWithPendingQuestion(path)).waiting };
  })();
  return source;
};

const oldStates = ['intended', 'attempting', 'ambiguous', 'failed', 'published', 'withdrawn'] as const;
type OldState = (typeof oldStates)[number];
/** The Claim publication a format-8 release recorded in `state`, with what every state may carry. */
const recorded = (state: OldState) => ({
  effectId: '0b8f5c1e-0000-4000-8000-000000000009',
  state,
  failures: 3,
  comment: state === 'published' ? { commentId: 77, url: 'https://github.com/acme/project/issues/3#issuecomment-77' } : null,
  code: state === 'published' || state === 'intended' ? null : 'GITHUB_TRANSPORT_UNAVAILABLE',
  updatedAt: '2026-12-08T10:00:00.000Z',
  notBefore: state === 'failed' ? '2026-12-08T10:02:00.000Z' : null,
});

let storages = 0;
async function migrated(state: OldState) {
  const dir = await root;
  const { path: from, waiting } = await sourceStorage(dir);
  const path = join(dir, `${state}-${++storages}.sqlite`);
  const patch = (value: JsonObject): JsonObject => {
    const work = value.work as (JsonObject & { work_id: string; claim: JsonObject }) | null;
    if (work?.work_id !== waiting.work_id) return value;
    return { ...value, work: { ...work, claim: { ...work.claim, publication: recorded(state) } } } as JsonObject;
  };
  await writeFormatEight(from, path, { patch: { 'factory.work': patch } });
  const before = storage(await inspectStorage(path));
  assert.deepEqual([before.format, before.operational, before.documents['factory.work']], [8, 'migration-required', { count: 2, versions: { 4: 2 } }]);
  const bytes = storedBytesExceptInstallation(path, ['factory.work']);
  const options = { upgradeId: `up-9-${state}`, release: 'conversation-1', previousRelease: 'incorporation-1', expectedDigest: before.preserved!.digest };
  const result = await migrateStorage(path, options);
  assert.deepEqual([result.kind, result.kind === 'migrated' && result.migration], ['migrated', 'factory-storage-8-to-9']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual(
    [after.format, after.operational, after.problems, after.documents['factory.work']],
    [9, 'ready', [], { count: 2, versions: { 5: 2 } }],
  );
  assert.deepEqual(after.preserved, before.preserved, 'the Works compared in their current record, and everything else, are kept');
  assert.deepEqual(storedBytesExceptInstallation(path, ['factory.work']), bytes, 'every other document as stored');
  assert.equal((await migrateStorage(path, options)).kind, 'already-applied', 'an interrupted upgrade completes it without writing again');
  const work = (await storedDocuments(path)).map(item => item.value.work as WorkView | undefined).find(item => item?.work_id === waiting.work_id)!;
  return { path, work };
}

test('factory-storage-8-to-9 keeps the Claim in each state of before the seam, without loss: a Claim in doubt is uncertain', async () => {
  for (const state of oldStates) {
    const { work } = await migrated(state);
    assert.deepEqual(work.claim!.publication, { ...recorded(state), state: state === 'ambiguous' ? 'uncertain' : state }, state);
  }
});

test('after factory-storage-8-to-9 the current Control shows the Claim in doubt as uncertain, and a release before format 9 refuses the storage', async () => {
  const { path, work } = await migrated('ambiguous');
  const { 9: _nine, ...beforeConversation } = controlStorageFormats;
  const refused = storage(await inspectStorage(path, beforeConversation));
  assert.deepEqual([refused.format, refused.operational], [null, 'incompatible']);
  assert.deepEqual(refused.problems[0], {
    code: 'STORAGE_DOCUMENT_VERSION_UNSUPPORTED',
    detail: 'factory.installation version 9 is not part of any known format.',
  });

  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    assert.deepEqual([status.storage.format, status.claims.uncertain], [9, 1]);
    const listed = ((await control.inspect({ kind: 'list' })) as ListView).works.find(item => item.work_id === work.work_id)!;
    assert.deepEqual([listed.unpublishedClaim?.state, listed.unpublishedClaim?.code], ['uncertain', 'GITHUB_TRANSPORT_UNAVAILABLE']);
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
});

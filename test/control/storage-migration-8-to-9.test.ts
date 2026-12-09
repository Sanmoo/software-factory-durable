import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import { controlStorageFormats, inspectStorage, migrateStorage, openControl, type StorageInspection } from '../../src/control/index.js';
import type { ControlStatus, ListView, QuestionView, WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments, writeFormatEight } from './upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 8, its waiting Work's Claim, Notice, reply and report and a
// refusal Notice in one of the publication states of before the conversation seam; the explicit factory-storage-8-to-9 migration runs on it, and the current Control reads the result.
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

/** The other comments of the Work in `state`, as a format-8 release recorded them: a Notice, a reply and an Incorporation report. */
const comments = (state: OldState) => {
  const publication = recorded(state);
  return {
    notices: [
      {
        noticeId: 'n-1',
        key: 'ENVIRONMENT_NOT_DECLARED:b',
        code: 'ENVIRONMENT_NOT_DECLARED',
        owner: 'developer',
        body: 'notice',
        recordedAt: publication.updatedAt,
        publication,
      },
    ],
    replies: [
      {
        replyId: 'r-1',
        request_id: 'q-1',
        source: { commentId: 5, url: 'https://github.com/acme/project/issues/3#issuecomment-5' },
        body: 'reply',
        recordedAt: publication.updatedAt,
        publication,
      },
    ],
    incorporationReports: [
      {
        reportId: 'i-1',
        divergenceId: 'd-1',
        executionId: null,
        destination: { kind: 'ticket' },
        publishedTip: 'f'.repeat(40),
        body: 'report',
        recordedAt: publication.updatedAt,
        publication,
      },
    ],
  };
};
/** A format-8 refusal record whose Notice is in `state`. */
const refusals = (state: OldState) => ({
  tickets: {
    'github:acme/project#1': {
      ticketKey: 'github:acme/project#1',
      ticket: {
        tracker: 'github',
        repository: 'acme/project',
        repositoryId: 1,
        issueId: 1001,
        nodeId: 'I_1',
        number: 1,
        url: 'https://github.com/acme/project/issues/1',
      },
      current: null,
      notices: comments(state).notices,
      updatedAt: '2026-12-08T10:00:00.000Z',
    },
  },
});

let storages = 0;
/** The source as format 8, with `patch` on its documents, migrated by factory-storage-8-to-9; the waiting Work and its Question as stored after it. */
async function migratedWith(name: string, patch: Record<string, (value: JsonObject) => JsonObject>, refusalState: OldState = 'intended') {
  const dir = await root;
  const { path: from, waiting } = await sourceStorage(dir);
  const path = join(dir, `${name}-${++storages}.sqlite`);
  const refusal = { kind: 'factory.admission-refusal', version: 1, value: refusals(refusalState) as unknown as JsonObject };
  await writeFormatEight(from, path, { patch, extra: [refusal] });
  const kinds = ['factory.work', 'factory.question', 'factory.admission-refusal'];
  const before = storage(await inspectStorage(path));
  assert.deepEqual(
    [before.format, before.operational, ...kinds.map(kind => before.documents[kind])],
    [8, 'migration-required', { count: 2, versions: { 4: 2 } }, { count: 1, versions: { 2: 1 } }, { count: 1, versions: { 1: 1 } }],
  );
  const bytes = storedBytesExceptInstallation(path, kinds);
  const options = { upgradeId: `up-9-${name}`, release: 'conversation-1', previousRelease: 'incorporation-1', expectedDigest: before.preserved!.digest };
  const result = await migrateStorage(path, options);
  assert.deepEqual([result.kind, result.kind === 'migrated' && result.migration], ['migrated', 'factory-storage-8-to-9']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual(
    [after.format, after.operational, after.problems, ...kinds.map(kind => after.documents[kind])],
    [9, 'ready', [], { count: 2, versions: { 5: 2 } }, { count: 1, versions: { 3: 1 } }, { count: 1, versions: { 2: 1 } }],
  );
  assert.deepEqual(after.preserved, before.preserved, 'the Works, Questions and refusals compared in their current record, and everything else, are kept');
  assert.deepEqual(storedBytesExceptInstallation(path, kinds), bytes, 'every other document as stored');
  assert.equal((await migrateStorage(path, options)).kind, 'already-applied', 'an interrupted upgrade completes it without writing again');
  const stored = await storedDocuments(path);
  const work = stored.map(item => item.value.work as WorkView | undefined).find(item => item?.work_id === waiting.work_id)!;
  const question = stored.map(item => item.value.question as QuestionView | undefined).find(Boolean)!;
  const refused = stored.find(item => item.kind === 'factory.admission-refusal')!.value as unknown as ReturnType<typeof refusals>;
  return { path, work, question, refused };
}
const migrated = async (state: OldState) => {
  const { waiting } = await sourceStorage(await root);
  const patch = (value: JsonObject): JsonObject => {
    const work = value.work as (JsonObject & { work_id: string; claim: JsonObject; feedback: JsonObject | null }) | null;
    if (work?.work_id !== waiting.work_id) return value;
    const { notices, replies, incorporationReports } = comments(state);
    const feedback = { requests: [], pullRequestCursor: null, observedAt: null, ignored: [], ...(work.feedback ?? {}), replies };
    return { ...value, work: { ...work, claim: { ...work.claim, publication: recorded(state) }, notices, feedback, incorporationReports } } as JsonObject;
  };
  return migratedWith(state, { 'factory.work': patch }, state);
};

const questionStates = ['intended', 'attempting', 'published', 'ambiguous', 'unconfirmed', 'failed', 'conflict'] as const;
type QuestionState = (typeof questionStates)[number];
const failed = (code: string) => ({ at: '2026-12-08T10:00:00.000Z', outcome: 'failed', code });
/** The Question publication a format-8 release recorded in `state`: a failed one gave up after five known failures (rate limits aside). */
const recordedQuestion = (state: QuestionState) => ({
  effectId: '0b8f5c1e-0000-4000-8000-000000000010',
  state,
  updatedAt: '2026-12-08T10:00:00.000Z',
  attempts:
    state === 'failed'
      ? [failed('GITHUB_RATE_LIMITED'), ...Array.from({ length: 5 }, () => failed('GITHUB_ACCESS_DENIED'))]
      : state === 'ambiguous' || state === 'unconfirmed'
        ? [{ at: '2026-12-08T10:00:00.000Z', outcome: 'unknown', code: 'GITHUB_TRANSPORT_UNAVAILABLE' }]
        : [],
  comment: state === 'published' ? { commentId: 78, url: 'https://github.com/acme/project/issues/3#issuecomment-78' } : null,
  nextStep: state === 'intended' || state === 'published' ? null : 'synthetic',
  notBefore: null,
});
/** The same publication in the seam's states. */
const expectedQuestion = (state: QuestionState) => ({
  effectId: '0b8f5c1e-0000-4000-8000-000000000010',
  state: state === 'ambiguous' || state === 'unconfirmed' ? 'uncertain' : state,
  failures: state === 'failed' ? 5 : 0,
  comment: state === 'published' ? { commentId: 78, url: 'https://github.com/acme/project/issues/3#issuecomment-78' } : null,
  code: {
    intended: null,
    attempting: null,
    published: null,
    ambiguous: 'GITHUB_TRANSPORT_UNAVAILABLE',
    unconfirmed: 'GITHUB_TRANSPORT_UNAVAILABLE',
    failed: 'GITHUB_ACCESS_DENIED',
    conflict: 'COMMENT_MULTIPLE_COPIES',
  }[state],
  updatedAt: '2026-12-08T10:00:00.000Z',
  notBefore: null,
});
const migratedQuestion = (state: QuestionState) =>
  migratedWith(`question-${state}`, {
    'factory.question': value => ({ ...value, question: { ...(value.question as JsonObject), publication: recordedQuestion(state) } }) as JsonObject,
  });

test('factory-storage-8-to-9 keeps every comment of the seam in each state of before it, without loss: a comment in doubt is uncertain', async () => {
  for (const state of oldStates) {
    const { work, refused } = await migrated(state);
    const expected = { ...recorded(state), state: state === 'ambiguous' ? 'uncertain' : state };
    assert.deepEqual(work.claim!.publication, expected, `${state}: Claim`);
    assert.deepEqual(
      work.notices!.map(item => item.publication),
      [expected],
      `${state}: Notice`,
    );
    assert.deepEqual(
      work.feedback!.replies!.map(item => item.publication),
      [expected],
      `${state}: reply`,
    );
    assert.deepEqual(
      work.incorporationReports!.map(item => item.publication),
      [expected],
      `${state}: report`,
    );
    const { notices } = refused.tickets['github:acme/project#1'];
    assert.deepEqual(
      notices.map(item => item.publication),
      [expected],
      `${state}: refusal Notice`,
    );
    assert.deepEqual({ ...notices[0], publication: null }, { ...comments(state).notices[0], publication: null }, `${state}: the rest of the refusal kept`);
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
    assert.deepEqual(
      [status.storage.format, status.claims.uncertain, status.notices.uncertain, status.replies.uncertain, status.reports.uncertain],
      [9, 1, 2, 1, 1],
      'the Notices count the refusal Notice too',
    );
    const listed = ((await control.inspect({ kind: 'list' })) as ListView).works.find(item => item.work_id === work.work_id)!;
    assert.deepEqual([listed.unpublishedClaim?.state, listed.unpublishedClaim?.code], ['uncertain', 'GITHUB_TRANSPORT_UNAVAILABLE']);
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
});

test('factory-storage-8-to-9 keeps the Question in each state of before the seam, without loss: one in doubt or unconfirmed is uncertain, one given up is failed again', async () => {
  for (const state of questionStates) {
    const { question } = await migratedQuestion(state);
    assert.deepEqual(question.publication, expectedQuestion(state), state);
  }
});

test('after factory-storage-8-to-9 the status counts the Question given up after five failures as failed, so it is sent again', async () => {
  const { path } = await migratedQuestion('failed');
  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    assert.deepEqual(status.questions.publications, { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 1 });
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
});

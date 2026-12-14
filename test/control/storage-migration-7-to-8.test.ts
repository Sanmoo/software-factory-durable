import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectStorage, migrateStorage, openControl, type StorageInspection } from '../../src/control/index.js';
import type { ControlReceipt, ControlStatus, HistoryView, QuestionView, ShowView, WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments } from './upgrade-fixture.js';
import {
  answer,
  answeredAt,
  detectedAt,
  divergenceOf,
  divergenceQuestion,
  factory,
  human,
  publicationOf,
  writeDivergenceFormatSeven,
  type Case,
} from './divergence-upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 7, its waiting Work carrying a divergence of the
// publication in one of the states the divergence Question left it in; the explicit factory-storage-7-to-8 migration runs on it, and the
// current Control reads the result (the Painel reads the same views: test/entrypoints/dashboard-server.test.ts).
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};

/** One source storage (a Work waiting on a Builder Question, a second Work queued), shared by every case of this file. */
let source: Promise<{ path: string; waiting: WorkView }> | undefined;
const sourceStorage = (dir: string) => {
  source ??= (async () => {
    const path = join(dir, 'source.sqlite');
    const { waiting } = await storageWithPendingQuestion(path);
    return { path, waiting };
  })();
  return source;
};
const root = mkdtemp(join(tmpdir(), 'factory-format8-'));
test.after(async () => rm(await root, { recursive: true, force: true }));

/** The case re-expressed as format 7 and migrated; the inspections before and after, and the migrated Work and divergence Question. */
let storages = 0;
async function migrated(kind: Case) {
  const dir = await root;
  const { path: from, waiting } = await sourceStorage(dir);
  const path = join(dir, `${kind}-${++storages}.sqlite`);
  await writeDivergenceFormatSeven(kind, from, path, waiting);
  const before = storage(await inspectStorage(path));
  assert.deepEqual(
    [before.format, before.operational, before.documents['factory.work'], before.documents['factory.question']],
    [7, 'migration-required', { count: 2, versions: { 3: 2 } }, { count: 2, versions: { 1: 2 } }],
  );
  // The path ends with factory-storage-9-to-10, which adds the Retro documents; factory-storage-8-to-9 moves the short references out of the Jira comment document (kept by the digest).
  const bytes = storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']);
  const options = { upgradeId: `up-8-${kind}`, release: 'incorporation-1', previousRelease: 'access-1', expectedDigest: before.preserved!.digest };
  const result = await migrateStorage(path, options);
  assert.deepEqual(
    [result.kind, result.kind === 'migrated' && result.migration],
    ['migrated', 'factory-storage-7-to-8,factory-storage-8-to-9,factory-storage-9-to-10'],
  );
  const after = storage(await inspectStorage(path));
  assert.deepEqual(
    [after.format, after.operational, after.problems, after.documents['factory.work'], after.documents['factory.question']],
    [10, 'ready', [], { count: 2, versions: { 5: 2 } }, { count: 2, versions: { 3: 2 } }],
  );
  assert.deepEqual(after.preserved, before.preserved, 'the Works and Questions compared in their current record, and everything else, are kept');
  assert.deepEqual(
    storedBytesExceptInstallation(path, ['factory.work', 'factory.question', 'factory.jira-comment']),
    bytes,
    'receipts and the Ticket index as stored',
  );
  assert.equal((await migrateStorage(path, options)).kind, 'already-applied', 'an interrupted upgrade completes it without writing again');
  const documents = await storedDocuments(path);
  const work = documents.map(item => item.value.work as WorkView | undefined).find(item => item?.work_id === waiting.work_id)!;
  const question = documents.find(item => item.kind === 'factory.question' && item.key === divergenceQuestion)!.value.question as QuestionView;
  const builder = documents.find(item => item.kind === 'factory.question' && item.key !== divergenceQuestion)!.value.question as QuestionView;
  return { path, waiting, work, question, builder };
}
const withdrawn = {
  at: detectedAt,
  event: 'question-withdrawn',
  origin: 'storage-migration',
  questionId: divergenceQuestion,
  detail: 'factory-storage-7-to-8',
};

test('factory-storage-7-to-8 withdraws the open Question of a human change, which goes on to its reconciliation without an answer', async () => {
  const { work, question, builder, waiting } = await migrated('change');
  assert.deepEqual([question.state, question.answer], ['withdrawn', null]);
  assert.equal(builder.state, 'open', "the Builder's own Question is kept");
  assert.deepEqual(work.publication!.divergences, [{ ...divergenceOf('change'), state: 'incorporating' }]);
  assert.deepEqual(
    [work.publication!.state, work.publication!.reconciliation, work.queue.pending],
    [
      'reconciling',
      {
        divergenceId: 'v-78',
        mode: 'incorporate',
        authorizedRemote: human,
        expected: { state: 'present', sha: factory },
        authorizedAt: detectedAt,
        state: 'queued',
        executionId: null,
      },
      true,
    ],
  );
  assert.deepEqual(
    work.impediments,
    waiting.impediments.filter(item => item.scope === 'work'),
    'only the Builder Question still waits',
  );
  assert.deepEqual(work.history.slice(-2), [
    withdrawn,
    { at: detectedAt, event: 'reconciliation-queued', origin: 'controller-publication', executionId: null, detail: `v-78:${human}` },
  ]);
});

test('factory-storage-7-to-8 withdraws the open Question of a lost commit, which blocks the Work until someone pushes the commit back', async () => {
  const { work, question } = await migrated('lost');
  assert.equal(question.state, 'withdrawn');
  assert.deepEqual(work.publication!.divergences, [{ ...divergenceOf('lost'), state: 'blocked' }]);
  assert.deepEqual([work.publication!.state, work.publication!.reconciliation, work.queue.pending], ['diverged', null, false], 'nothing is queued');
  const block = work.impediments.filter(item => item.code === 'HUMAN_CHANGE_RECONCILIATION' || item.questionId === divergenceQuestion);
  assert.deepEqual(
    block.map(item => [item.code, item.questionId, item.since, item.owner]),
    [['HUMAN_CHANGE_RECONCILIATION', undefined, detectedAt, 'developer']],
  );
  assert.match(block[0]!.nextStep, new RegExp(`does not preserve ${human}.*push it back onto the branch`));
  assert.deepEqual(work.history.slice(-2), [
    withdrawn,
    { at: detectedAt, event: 'publication-commit-lost', origin: 'controller-publication', executionId: null, detail: `v-78:${human}` },
  ]);
});

test('factory-storage-7-to-8 keeps a discard an answer already authorized, which is honoured until it ends', async () => {
  const { work, question } = await migrated('discard');
  assert.deepEqual([question.state, question.answer?.text], ['answered', `discard ${human}`]);
  assert.deepEqual(
    JSON.parse(JSON.stringify(work.publication)),
    publicationOf('discard', work.execution!.executionId),
    'the authorization in force, as recorded',
  );
  assert.ok(!work.history.some(item => item.event === 'question-withdrawn'));
});

test('factory-storage-7-to-8 honours a discard answered before the upgrade and not applied yet, dated at its answer', async () => {
  const { work, question, waiting } = await migrated('answered');
  assert.deepEqual([question.state, question.answer?.text], ['answered', `discard ${human}`], 'the answer is kept');
  const author = 'local administrator';
  assert.deepEqual(work.publication!.divergences, [
    { ...divergenceOf('answered'), state: 'discard-authorized', resolvedAt: answeredAt, answer: { ...answer, author } },
  ]);
  assert.deepEqual(
    [work.publication!.state, work.publication!.reconciliation, work.publication!.waived, work.queue.pending],
    [
      'awaiting-discovery',
      {
        divergenceId: 'v-78',
        questionId: divergenceQuestion,
        answerSha256: answer.sha256,
        mode: 'discard',
        authorizedRemote: human,
        expected: { state: 'present', sha: factory },
        authorizedAt: answeredAt,
        author,
        state: 'authorized',
        executionId: null,
      },
      [human],
      false,
    ],
    'the discard is in force: the verified result is published with a lease on exactly that tip, nothing is incorporated',
  );
  assert.deepEqual(
    work.impediments,
    waiting.impediments.filter(item => item.scope === 'work'),
    'the divergence no longer blocks the Work',
  );
  assert.deepEqual(work.history.at(-1), {
    at: answeredAt,
    event: 'reconciliation-authorized',
    origin: 'controller-publication',
    executionId: null,
    detail: `discard:${human}`,
  });
  assert.ok(!work.history.some(item => item.event === 'question-withdrawn'), 'an answered Question is not withdrawn');
});

/** The current Control (paused, as the fixture left it) reads the migrated records of the Work, and is answered `discard <tip>`. */
async function readBack(path: string, work_id: string) {
  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    const shown = (await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
    const history = (await control.inspect({ kind: 'history', work_id })) as HistoryView;
    const discard = (await control.accept({
      request_id: 'discard-after-upgrade',
      operation: 'answer',
      question_id: divergenceQuestion,
      text: `discard ${human}`,
      origin: 'local-cli',
    })) as ControlReceipt;
    return { status, shown, history, discard };
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
}

test('after factory-storage-7-to-8, status, the Work and its history show the old divergence records; discard answers nothing', async () => {
  for (const kind of ['change', 'discard'] as const) {
    const { path, waiting } = await migrated(kind);
    const { status, shown, history, discard } = await readBack(path, waiting.work_id);
    assert.deepEqual([status.storage.format, status.works.total], [10, 2], kind);
    const divergence = shown.work.publication!.divergences!.at(-1)!;
    assert.deepEqual([divergence.questionId, divergence.answer], [divergenceQuestion, kind === 'discard' ? answer : null], kind);
    assert.deepEqual(
      shown.questions.filter(item => item.questionId === divergenceQuestion).map(item => item.state),
      [kind === 'discard' ? 'answered' : 'withdrawn'],
      kind,
    );
    const events = history.entries.map(item => item.entry as { event: string; origin: string; questionId?: string });
    assert.equal(
      events.some(item => item.event === 'question-withdrawn' && item.origin === 'storage-migration' && item.questionId === divergenceQuestion),
      kind === 'change',
      `${kind}: the withdrawal is in the history`,
    );
    assert.deepEqual(
      [discard.kind, (discard as { outcome?: string }).outcome],
      ['durable', 'not-applied'],
      `${kind}: no divergence Question is answered any more`,
    );
  }
});

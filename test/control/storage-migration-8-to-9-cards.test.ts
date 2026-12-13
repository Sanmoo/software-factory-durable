import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonObject } from '@earendil-works/pi-durable';
import { inspectStorage, migrateStorage, openControl, type StorageInspection } from '../../src/control/index.js';
import type { ControlStatus, WorkView } from '../../src/control/types.js';
import { storageWithPendingQuestion, storedBytesExceptInstallation, storedDocuments, writeFormatEight } from './upgrade-fixture.js';

// Flow level: a REAL Control + Pi Durable + SQLite storage re-expressed as format 8 with its waiting Work moved to a Jira Card, whose Notice,
// Incorporation report, replies to the Card's `/factory` comments and delivery notice, and a refused Card's impediment notice, are comments of
// the Jira comment document in one of its states; the explicit factory-storage-8-to-9 migration moves each onto its artifact.
const storage = (inspection: StorageInspection) => {
  assert.equal(inspection.kind, 'storage');
  return inspection as Extract<StorageInspection, { kind: 'storage' }>;
};
const root = mkdtemp(join(tmpdir(), 'factory-format9-cards-'));
test.after(async () => rm(await root, { recursive: true, force: true }));
let source: Promise<{ path: string; waiting: WorkView }> | undefined;
const sourceStorage = (dir: string) => {
  source ??= (async () => {
    const path = join(dir, 'source.sqlite');
    return { path, waiting: (await storageWithPendingQuestion(path)).waiting };
  })();
  return source;
};

const card = { tracker: 'jira', siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
const refused = { ...card, issueId: '81018', key: 'PAG-43', url: 'https://equipe.atlassian.net/browse/PAG-43' };
const refusedKey = 'jira:site-A:81018';
const at = '2026-12-08T10:00:00.000Z';
const header = (kind: string, ref: string) => `[Software Factory · ${kind} ${ref}]`;
/** One Jira comment as a format-8 release stored it, in `state` with `code`. */
function comment(id: number, ref: string, purpose: JsonObject, lines: string[], state: string, code: string | null, target = card) {
  return {
    effectId: `5d1c0a2b-0000-4000-8000-00000000001${id}`,
    logicalRef: ref,
    destination: target,
    purpose,
    // The delivery notice's header leads its single line.
    content: { header: lines[0]!.startsWith(header('Entrega', 'T-1')) ? header('Entrega', 'T-1') : lines[0]!, lines },
    state,
    recordedAt: `2026-12-08T09:00:0${id}.000Z`,
    updatedAt: at,
    attempts: [
      { at, outcome: 'failed', code: 'JIRA_CREDENTIAL_UNAVAILABLE' },
      { at, outcome: 'unknown', code: 'JIRA_TIMEOUT' },
    ],
    reconciliations: [],
    comment: state === 'published' ? { commentId: `1007${id}`, url: `${target.url}?focusedCommentId=1007${id}`, createdAt: at } : null,
    ...(state === 'failed' ? { notBefore: '2026-12-08T10:07:00.000Z' } : {}),
    diagnostic: code ? { code, nextStep: 'synthetic', at } : null,
  };
}
/** Every comment the migration moves, of the Work `workId` and of the refused Card, and one whose Work is gone (`orphan`: its state). */
function comments(workId: string, state: string, code: string | null, orphan = 'published') {
  const of = (id: number, ref: string, purpose: JsonObject, lines: string[], target = card) => comment(id, ref, purpose, lines, state, code, target);
  return [
    of(1, 'A-2', { kind: 'notice', workId, noticeId: 'n-1' }, [header('Aviso', 'A-2'), 'notice', 'second line']),
    of(2, 'I-4', { kind: 'incorporation-report', workId, reportId: 'i-1' }, [header('Relato de incorporação', 'I-4'), 'report']),
    of(3, 'R-1a2b3c4d', { kind: 'reply', workId, request_id: 'jira:site-A:81017:10070' }, [
      header('Orientação', 'R-1a2b3c4d'),
      'Comment 10070 was not applied: this Card has no open question it could answer.',
      'Open questions of this Card: none.',
      'Nothing changed in the Work.',
    ]),
    of(4, 'R-5e6f7a8b', { kind: 'reply', workId, request_id: 'jira:site-A:81017:10071' }, [
      header('Cancelamento', 'R-5e6f7a8b'),
      'Comment 10071:',
      'The Work of this Card was already cancelled; nothing changed.',
    ]),
    of(5, `delivery:${workId}`, { kind: 'delivery', workId }, [
      `${header('Entrega', 'T-1')} O PR foi integrado a main: https://github.com/acme/project/pull/4`,
    ]),
    of(
      6,
      'I-9c8d7e6f',
      { kind: 'impediment', ticketKey: refusedKey, reasonKey: 'JIRA_ROUTE_NONE' },
      [header('Impedimento', 'I-9c8d7e6f'), 'The Software Factory did not start a Work for this Card:', '- Set one routed component.'],
      refused,
    ),
    comment(7, 'A-3', { kind: 'notice', workId: 'forgotten-work', noticeId: 'n-9' }, [header('Aviso', 'A-3'), 'gone'], orphan, null),
  ];
}
const publication = (id: number, expected: string, code: string | null, target = card) => ({
  effectId: `5d1c0a2b-0000-4000-8000-00000000001${id}`,
  state: expected,
  // The attempt without the token sent nothing, and never counted.
  failures: 1,
  comment: expected === 'published' ? { commentId: `1007${id}`, url: `${target.url}?focusedCommentId=1007${id}` } : null,
  code,
  updatedAt: at,
  ...(expected === 'failed' ? { notBefore: '2026-12-08T10:07:00.000Z' } : {}),
});
const mirrored = { effectId: 'mirror', state: 'intended', failures: 0, comment: null, code: null, updatedAt: at };
const impediment = {
  ticketKey: refusedKey,
  ticket: refused,
  latest: { at, observedAt: at, decision: 'blocked', reasonKey: 'JIRA_ROUTE_NONE', notice: 'already-notified', localCode: null, reasons: [] },
  notified: 'JIRA_ROUTE_NONE',
  effects: ['5d1c0a2b-0000-4000-8000-000000000016'],
  history: [],
};

let storages = 0;
/** The source storage in format 8 with the comments of `comments`, and what an upgrade records before it migrates. */
async function formatEight(state: string, code: string | null, orphan?: string) {
  const dir = await root;
  const { path: from, waiting } = await sourceStorage(dir);
  const path = join(dir, `cards-${state}-${++storages}.sqlite`);
  const patch = (value: JsonObject): JsonObject => {
    const work = value.work as (JsonObject & { work_id: string }) | null;
    if (work?.work_id !== waiting.work_id) return value;
    const notices = [
      { noticeId: 'n-1', key: 'k', code: 'ENVIRONMENT_NOT_DECLARED', owner: 'developer', body: 'notice\nsecond line', recordedAt: at, publication: mirrored },
    ];
    const incorporationReports = [
      {
        reportId: 'i-1',
        divergenceId: 'd-1',
        executionId: null,
        destination: { kind: 'ticket' },
        publishedTip: 'f'.repeat(40),
        body: 'report',
        recordedAt: at,
        publication: mirrored,
      },
    ];
    return { ...value, work: { ...work, ticket: card, notices, incorporationReports } } as JsonObject;
  };
  const effects = Object.fromEntries(comments(waiting.work_id, state, code, orphan).map(item => [item.effectId, item]));
  await writeFormatEight(from, path, {
    patch: { 'factory.work': patch },
    extra: [
      { kind: 'factory.jira-comment', version: 1, value: { effects, sequences: { A: 3, I: 4 } } as unknown as JsonObject },
      { kind: 'factory.jira-impediment', version: 1, value: { tickets: { [refusedKey]: impediment } } as unknown as JsonObject },
    ],
  });
  const before = storage(await inspectStorage(path));
  const rewritten = ['factory.work', 'factory.question', 'factory.jira-comment', 'factory.admission-refusal'];
  const bytes = storedBytesExceptInstallation(path, rewritten);
  const options = {
    upgradeId: `up-9-cards-${storages}`,
    release: 'conversation-1',
    previousRelease: 'incorporation-1',
    expectedDigest: before.preserved!.digest,
  };
  return { path, waiting, before, rewritten, bytes, options };
}
async function migrated(state: string, code: string | null) {
  const { path, waiting, before, rewritten, bytes, options } = await formatEight(state, code);
  const result = await migrateStorage(path, options);
  assert.deepEqual([result.kind, result.kind === 'migrated' && result.migration], ['migrated', 'factory-storage-8-to-9,factory-storage-9-to-10']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.operational, after.problems], [10, 'ready', []]);
  assert.deepEqual(after.preserved, before.preserved, 'every comment moved onto its artifact, and everything else, is kept');
  assert.deepEqual(storedBytesExceptInstallation(path, rewritten), bytes, 'every other document as stored, the Card evaluations too');
  assert.equal((await migrateStorage(path, options)).kind, 'already-applied');
  const documents = await storedDocuments(path);
  const work = documents.map(item => item.value.work as WorkView | undefined).find(item => item?.work_id === waiting.work_id)!;
  const of = (kind: string) => documents.find(item => item.kind === kind)?.value;
  return { path, work, jiraComments: of('factory.jira-comment'), refusals: of('factory.admission-refusal')! };
}

const cases = [
  ['intended', null, 'intended', null],
  ['unknown', 'JIRA_TIMEOUT', 'uncertain', 'JIRA_TIMEOUT'],
  ['pending', 'JIRA_COMMENT_MULTIPLE', 'conflict', 'COMMENT_MULTIPLE_COPIES'],
  ['failed', 'JIRA_RATE_LIMITED', 'failed', 'JIRA_RATE_LIMITED'],
  ['published', null, 'published', null],
  ['withdrawn', null, 'withdrawn', null],
] as const;

test('factory-storage-8-to-9 moves the Jira comments of a Work and of a refused Card onto their artifacts, in every state, without loss', async () => {
  for (const [state, code, expected, expectedCode] of cases) {
    const label = `${state} ${code}`;
    const { work, jiraComments, refusals } = await migrated(state, code);
    assert.deepEqual(
      work.notices!.map(item => [item.ref, item.body, item.publication]),
      [['A-2', 'notice\nsecond line', publication(1, expected, expectedCode)]],
      `${label}: Notice`,
    );
    assert.deepEqual(
      work.incorporationReports!.map(item => [item.ref, item.publication]),
      [['I-4', publication(2, expected, expectedCode)]],
      `${label}: report`,
    );
    assert.deepEqual(
      work.cardReplies,
      [
        {
          replyId: '5d1c0a2b-0000-4000-8000-000000000013',
          request_id: 'jira:site-A:81017:10070',
          ref: 'R-1a2b3c4d',
          body: 'Comment 10070 was not applied: this Card has no open question it could answer.\nOpen questions of this Card: none.\nNothing changed in the Work.',
          recordedAt: '2026-12-08T09:00:03.000Z',
          publication: publication(3, expected, expectedCode),
        },
        {
          replyId: '5d1c0a2b-0000-4000-8000-000000000014',
          request_id: 'jira:site-A:81017:10071',
          cancel: true,
          ref: 'R-5e6f7a8b',
          body: 'Comment 10071:\nThe Work of this Card was already cancelled; nothing changed.',
          recordedAt: '2026-12-08T09:00:04.000Z',
          publication: publication(4, expected, expectedCode),
        },
      ],
      `${label}: replies`,
    );
    assert.deepEqual(
      work.deliveryReport,
      {
        ref: 'T-1',
        body: 'O PR foi integrado a main: https://github.com/acme/project/pull/4',
        recordedAt: '2026-12-08T09:00:05.000Z',
        publication: publication(5, expected, expectedCode),
      },
      `${label}: Delivery report`,
    );
    assert.deepEqual(
      (refusals.cards as JsonObject)[refusedKey],
      {
        ticketKey: refusedKey,
        ticket: refused,
        current: { reasonKey: 'JIRA_ROUTE_NONE' },
        notices: [
          {
            noticeId: '5d1c0a2b-0000-4000-8000-000000000016',
            key: 'JIRA_ROUTE_NONE',
            code: 'JIRA_ADMISSION_IMPEDIMENT',
            owner: 'developer',
            body: 'The Software Factory did not start a Work for this Card:\n- Set one routed component.',
            ref: 'I-9c8d7e6f',
            recordedAt: '2026-12-08T09:00:06.000Z',
            publication: publication(6, expected, expectedCode, refused),
          },
        ],
        updatedAt: at,
      },
      `${label}: refused Card`,
    );
    assert.equal(jiraComments, undefined, `${label}: the Jira comment document is retired, with the published comment of a Work that is gone`);
  }
});

test('factory-storage-8-to-9 is refused, storage untouched, while a Jira comment of a Work that is gone is unresolved; a resolved one leaves', async () => {
  for (const orphan of ['intended', 'attempting', 'unknown', 'pending', 'failed']) {
    const { path, before, options } = await formatEight('published', null, orphan);
    assert.equal(before.activity.jiraComments, 1, `${orphan}: the inspection counts it`);
    const result = await migrateStorage(path, options);
    assert.deepEqual([result.kind, result.kind === 'refused' && result.code], ['refused', 'MIGRATION_JIRA_COMMENTS_UNSETTLED'], orphan);
    assert.deepEqual(storage(await inspectStorage(path)).stateDigest, before.stateDigest, `${orphan}: nothing written`);
  }
  const { before } = await formatEight('published', null, 'withdrawn');
  assert.equal(before.activity.jiraComments, 0);
});

test('after factory-storage-8-to-9 the status counts the moved Jira comments in doubt as uncertain, the refused Card with the Notices', async () => {
  const { path } = await migrated('unknown', 'JIRA_TIMEOUT');
  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    assert.deepEqual(
      [status.notices.uncertain, status.replies.uncertain, status.reports.uncertain],
      [2, 2, 2],
      "the Notices count the refused Card's, the reports the Delivery report",
    );
    assert.deepEqual(
      status.jiraNotices?.impediments.map(item => [item.ticket.key, item.notified, item.told]),
      [['PAG-43', 'JIRA_ROUTE_NONE', { ref: 'I-9c8d7e6f', state: 'uncertain', url: null }]],
    );
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
});

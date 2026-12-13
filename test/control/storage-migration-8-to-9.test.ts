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
  // The short references leave the Jira comment document for the installation.
  const bytes = storedBytesExceptInstallation(path, [...kinds, 'factory.jira-comment']);
  const options = { upgradeId: `up-9-${name}`, release: 'conversation-1', previousRelease: 'incorporation-1', expectedDigest: before.preserved!.digest };
  const result = await migrateStorage(path, options);
  assert.deepEqual([result.kind, result.kind === 'migrated' && result.migration], ['migrated', 'factory-storage-8-to-9,factory-storage-9-to-10']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual(
    [after.format, after.operational, after.problems, ...kinds.map(kind => after.documents[kind])],
    [10, 'ready', [], { count: 2, versions: { 5: 2 } }, { count: 1, versions: { 3: 1 } }, { count: 1, versions: { 2: 1 } }],
  );
  assert.deepEqual(after.preserved, before.preserved, 'the Works, Questions and refusals compared in their current record, and everything else, are kept');
  assert.deepEqual(storedBytesExceptInstallation(path, [...kinds, 'factory.jira-comment']), bytes, 'every other document as stored');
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
  const { 9: _nine, 10: _ten, ...beforeConversation } = controlStorageFormats;
  const refused = storage(await inspectStorage(path, beforeConversation));
  assert.deepEqual([refused.format, refused.operational], [null, 'incompatible']);
  assert.deepEqual(refused.problems[0], {
    code: 'STORAGE_DOCUMENT_VERSION_UNSUPPORTED',
    detail: 'factory.installation version 10 is not part of any known format.',
  });

  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    assert.deepEqual(
      [status.storage.format, status.claims.uncertain, status.notices.uncertain, status.replies.uncertain, status.reports.uncertain],
      [10, 1, 2, 1, 1],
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

// A Jira Work's Claim before the seam: its state mirrored from the Jira comment desk, which held the comment itself (state, attempts,
// wait, diagnosis) in `factory.jira-comment`, next to the installation's short references.
const jiraTicket = { tracker: 'jira', siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
const at = '2026-12-08T10:00:00.000Z';
const jiraClaimComment = (workId: string, state: string, code: string | null) => ({
  effectId: '5d1c0a2b-0000-4000-8000-000000000007',
  logicalRef: 'R-7',
  destination: jiraTicket,
  purpose: { kind: 'claim', workId },
  content: { header: '[Software Factory · Reivindicação R-7]', lines: ['[Software Factory · Reivindicação R-7]', 'claim'] },
  state,
  recordedAt: '2026-12-08T09:00:00.000Z',
  updatedAt: at,
  attempts: [
    { at, outcome: 'failed', code: 'JIRA_RATE_LIMITED' },
    { at, outcome: 'failed', code: 'JIRA_CREDENTIAL_UNAVAILABLE' },
    { at, outcome: 'unknown', code: 'JIRA_TIMEOUT' },
  ],
  reconciliations: [],
  comment: state === 'published' ? { commentId: '10077', url: `${jiraTicket.url}?focusedCommentId=10077`, createdAt: at } : null,
  ...(state === 'failed' ? { notBefore: '2026-12-08T10:07:00.000Z' } : {}),
  diagnostic: code ? { code, nextStep: 'synthetic', at } : null,
});
/** A published comment of a Question the storage no longer holds: it leaves with the Jira comment document. */
const questionComment = {
  ...jiraClaimComment('another-work', 'published', null),
  effectId: '5d1c0a2b-0000-4000-8000-000000000008',
  logicalRef: 'Q-3',
  purpose: { kind: 'question', questionId: 'q-1', workId: 'another-work' },
};
const jiraCases = [
  ['intended', null, 'intended', null],
  ['attempting', null, 'attempting', null],
  ['unknown', 'JIRA_TIMEOUT', 'uncertain', 'JIRA_TIMEOUT'],
  ['pending', 'JIRA_COMMENTS_INCOMPLETE', 'uncertain', 'JIRA_COMMENTS_INCOMPLETE'],
  ['pending', 'JIRA_COMMENT_MULTIPLE', 'conflict', 'COMMENT_MULTIPLE_COPIES'],
  ['pending', 'JIRA_COMMENT_SIMILAR', 'conflict', 'COMMENT_EDITED'],
  ['failed', 'JIRA_RATE_LIMITED', 'failed', 'JIRA_RATE_LIMITED'],
  ['published', null, 'published', null],
  ['withdrawn', null, 'withdrawn', null],
] as const;

/** The Jira comment of the stored Question in `state`, which the Question names as a release before the seam stored it. */
const ownQuestionComment = (state: string, code: string | null) => ({
  ...jiraClaimComment('', state, code),
  effectId: questionComment.effectId,
  logicalRef: 'Q-3',
  purpose: questionComment.purpose,
});
/** The Question of the Jira Work as a release before the seam stored it: its reference, its Jira comment and the state mirrored from it. */
const jiraQuestion = (value: JsonObject, state: string): JsonObject =>
  ({
    ...value,
    question: {
      ...(value.question as JsonObject),
      destination: { kind: 'issue', ticket: jiraTicket },
      jira: { ref: 'Q-3', effectId: questionComment.effectId, publishedAt: state === 'published' ? at : null },
      publication: recordedQuestion(state === 'published' ? 'published' : 'ambiguous'),
    },
  }) as JsonObject;

/** The source with a Jira Work whose Claim (and, `questioned`, whose Question) has its Jira comment in `state`, migrated by factory-storage-8-to-9. */
async function migratedJira(state: string, code: string | null, questioned = false) {
  const dir = await root;
  const { path: from, waiting } = await sourceStorage(dir);
  const path = join(dir, `jira-${state}-${++storages}.sqlite`);
  const patch = (value: JsonObject): JsonObject => {
    const work = value.work as (JsonObject & { work_id: string; claim: JsonObject }) | null;
    if (work?.work_id !== waiting.work_id) return value;
    return { ...value, work: { ...work, ticket: jiraTicket, claim: { ...work.claim, publication: recorded('intended') } } } as JsonObject;
  };
  const asked = questioned ? ownQuestionComment(state, code) : questionComment;
  const jiraComments = {
    effects: { [jiraClaimComment('', '', null).effectId]: jiraClaimComment(waiting.work_id, state, code), [asked.effectId]: asked },
    sequences: { Q: 3, R: 7, A: 2 },
  };
  await writeFormatEight(from, path, {
    patch: { 'factory.work': patch, ...(questioned ? { 'factory.question': (value: JsonObject) => jiraQuestion(value, state) } : {}) },
    extra: [{ kind: 'factory.jira-comment', version: 1, value: jiraComments as unknown as JsonObject }],
  });
  const before = storage(await inspectStorage(path));
  // Format 9 also rewrites the Question in the seam's states.
  const rewritten = ['factory.work', 'factory.question', 'factory.jira-comment'];
  const bytes = storedBytesExceptInstallation(path, rewritten);
  const options = {
    upgradeId: `up-9-jira-${state}-${code}`,
    release: 'conversation-1',
    previousRelease: 'incorporation-1',
    expectedDigest: before.preserved!.digest,
  };
  const result = await migrateStorage(path, options);
  assert.deepEqual([result.kind, result.kind === 'migrated' && result.migration], ['migrated', 'factory-storage-8-to-9,factory-storage-9-to-10']);
  const after = storage(await inspectStorage(path));
  assert.deepEqual([after.format, after.operational, after.problems], [10, 'ready', []]);
  assert.deepEqual(after.preserved, before.preserved, 'the Claim moved onto its Work, and everything else, are kept');
  assert.deepEqual(storedBytesExceptInstallation(path, rewritten), bytes, 'every other document as stored');
  assert.equal((await migrateStorage(path, options)).kind, 'already-applied');
  const documents = await storedDocuments(path);
  const work = documents.map(item => item.value.work as WorkView | undefined).find(item => item?.work_id === waiting.work_id)!;
  const of = (kind: string) => documents.find(item => item.kind === kind)?.value;
  const question = of('factory.question')!.question as QuestionView;
  return { path, work, question, jiraComments: of('factory.jira-comment'), installation: of('factory.installation')! };
}

test('factory-storage-8-to-9 moves the Jira comment of each Claim onto its Claim, in every state, without loss: state, attempts, wait and diagnosis', async () => {
  for (const [state, code, expected, expectedCode] of jiraCases) {
    const { work, jiraComments, installation } = await migratedJira(state, code);
    assert.equal(work.claim!.ref, 'R-7', `${state} ${code}: the reference the Claim was told under`);
    assert.deepEqual(
      work.claim!.publication,
      {
        effectId: '5d1c0a2b-0000-4000-8000-000000000007',
        state: expected,
        // The attempt without the token sent nothing, and never counted.
        failures: 2,
        comment: state === 'published' ? { commentId: '10077', url: `${jiraTicket.url}?focusedCommentId=10077` } : null,
        code: expectedCode,
        updatedAt: at,
        ...(state === 'failed' ? { notBefore: '2026-12-08T10:07:00.000Z' } : {}),
      },
      `${state} ${code}`,
    );
    assert.equal(jiraComments, undefined, 'the Claim moved, and the Jira comment document is retired with the published comment of a Question gone');
    assert.deepEqual(installation.references, { Q: 3, R: 7, A: 2 }, 'the short references continue from where they were');
  }
});

test('factory-storage-8-to-9 moves the Jira comment of each Jira Question onto its Question, in every state, without loss, keeping its reference', async () => {
  for (const [state, code, expected, expectedCode] of jiraCases) {
    const { question, jiraComments, installation } = await migratedJira(state, code, true);
    assert.deepEqual(question.jira, { ref: 'Q-3', publishedAt: state === 'published' ? at : null }, `${state} ${code}: the reference it was asked under`);
    assert.deepEqual(
      question.publication,
      {
        effectId: questionComment.effectId,
        state: expected,
        failures: 2,
        comment: state === 'published' ? { commentId: '10077', url: `${jiraTicket.url}?focusedCommentId=10077` } : null,
        code: expectedCode,
        updatedAt: at,
        ...(state === 'failed' ? { notBefore: '2026-12-08T10:07:00.000Z' } : {}),
      },
      `${state} ${code}`,
    );
    assert.equal(jiraComments, undefined, 'the Claim and the Question moved, and the Jira comment document is retired');
    assert.deepEqual(installation.references, { Q: 3, R: 7, A: 2 });
  }
});

test('after factory-storage-8-to-9 the status counts a Jira Question in doubt as uncertain, so the next read on its Card decides it', async () => {
  const { path } = await migratedJira('unknown', 'JIRA_TIMEOUT', true);
  const control = await openControl({ storagePath: path, runtimeInventory: 'unknown' });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  try {
    const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
    assert.deepEqual(status.questions.publications, { intended: 0, attempting: 0, uncertain: 1, conflict: 0, failed: 0 });
  } finally {
    stop.abort();
    assert.deepEqual(await running, { kind: 'clean' });
  }
});

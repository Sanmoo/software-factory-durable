import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conversationMigration,
  jiraPublication,
  movedClaimComments,
  movedQuestionComments,
  questionTwoToThree,
  refusalsOneToTwo,
  strandedJiraComments,
  workFourToFive,
  type StoredJiraComment,
} from '../../src/control/rules/conversation-records.js';

// Rule level: what factory-storage-8-to-9 converts of a document of before the seam — the publication states of a Work's Claim,
// Notices, replies and Incorporation reports, of a Question and of a refused Ticket's Notices — and the Jira comments it moves out of
// the Jira comment document onto them; no storage.

const at = '2026-12-08T09:00:00.000Z';
const comment = (effectId: string, purpose: StoredJiraComment['purpose'], recordedAt: string): StoredJiraComment => ({
  effectId,
  logicalRef: 'R-1',
  purpose,
  state: 'failed',
  recordedAt,
  updatedAt: recordedAt,
  attempts: [],
  comment: null,
  diagnostic: null,
});

/** A publication as a document of before the seam stores it. */
type Before = { effectId: string; state: string; failures: number; comment: null; code: null; updatedAt: string };
const before = (state: string): Before => ({ effectId: 'e0', state, failures: 0, comment: null, code: null, updatedAt: at });

/** A Work as a `factory.work` document of before the seam stores it. */
type WorkBefore = {
  claim?: { publication: Before; ref?: string } | null;
  notices?: { publication: Before }[];
  feedback?: { replies: { publication: Before }[] } | null;
  incorporationReports?: { publication: Before }[];
};
const workDocument = (work: WorkBefore) => ({ format: 'factory.work', version: 4, work: { work_id: 'w1', ...work } });

test('the conversion names the storage format it belongs to', () => {
  assert.equal(conversationMigration, 'factory-storage-8-to-9');
});

test('a record with no Work, and a Work with nothing to convert, are handed back untouched', () => {
  const empty: { format: string; version: number; work?: unknown } = { format: 'factory.work', version: 4 };
  assert.equal(workFourToFive(empty), empty);
  const nullWork = { format: 'factory.work', version: 4, work: null };
  assert.equal(workFourToFive(nullWork), nullWork);
  const settled = workDocument({
    claim: { publication: before('published') },
    notices: [{ publication: before('intended') }],
    feedback: { replies: [{ publication: before('withdrawn') }] },
    incorporationReports: [{ publication: before('failed') }],
  });
  assert.equal(workFourToFive(settled), settled);
  const bare = workDocument({});
  const noClaimComment = () => {
    throw new Error('no Jira Claim comment is looked for without a Claim');
  };
  assert.equal(workFourToFive(bare, noClaimComment), bare);
});

test("a send in doubt in a Work's Claim, Notice, reply and Incorporation report becomes uncertain, and the rest is kept", () => {
  const stored = workDocument({
    claim: { publication: before('ambiguous') },
    notices: [{ publication: before('ambiguous') }, { publication: before('published') }],
    feedback: { replies: [{ publication: before('ambiguous') }] },
    incorporationReports: [{ publication: before('ambiguous') }],
  });
  const converted = workFourToFive(stored);
  assert.notEqual(converted, stored);
  assert.equal(converted.format, 'factory.work');
  assert.deepEqual(
    [
      converted.work.claim?.publication.state,
      ...(converted.work.notices ?? []).map(item => item.publication.state),
      ...(converted.work.feedback?.replies ?? []).map(item => item.publication.state),
      ...(converted.work.incorporationReports ?? []).map(item => item.publication.state),
    ],
    ['uncertain', 'uncertain', 'published', 'uncertain', 'uncertain'],
  );
  assert.equal(stored.work.claim?.publication.state, 'ambiguous', 'the document is copied, never changed in place');
});

test('a Work whose comments are already in the seam states is converted as soon as one of them is in doubt', () => {
  const mixed = workDocument({ notices: [{ publication: before('published') }, { publication: before('ambiguous') }] });
  const converted = workFourToFive(mixed);
  assert.notEqual(converted, mixed);
  assert.deepEqual(
    converted.work.notices?.map(item => item.publication.state),
    ['published', 'uncertain'],
  );
});

test("a Claim of a Jira Work takes its Jira comment's state, failures, comment, code and wait, and its reference", () => {
  const effect: StoredJiraComment = {
    ...comment('e7', { kind: 'claim', workId: 'w1' }, at),
    logicalRef: 'C-9',
    state: 'pending',
    updatedAt: '2026-12-08T09:05:00.000Z',
    attempts: [{ outcome: 'failed', code: 'JIRA_RATE_LIMITED' }, { outcome: 'published' }],
    comment: { commentId: '42', url: 'https://jira.example/comment/42' },
    notBefore: '2026-12-08T09:10:00.000Z',
    diagnostic: { code: 'JIRA_COMMENT_SIMILAR' },
  };
  const looked: string[] = [];
  const stored = workDocument({ claim: { publication: before('published') }, notices: [{ publication: before('ambiguous') }] });
  const converted = workFourToFive(stored, workId => {
    looked[0] = workId;
    return effect;
  });
  assert.deepEqual(looked, ['w1']);
  assert.deepEqual(converted.work.claim, {
    ref: 'C-9',
    publication: {
      effectId: 'e7',
      state: 'conflict',
      failures: 1,
      comment: { commentId: '42', url: 'https://jira.example/comment/42' },
      code: 'COMMENT_EDITED',
      updatedAt: '2026-12-08T09:05:00.000Z',
      notBefore: '2026-12-08T09:10:00.000Z',
    },
  });
  assert.deepEqual(
    converted.work.notices?.map(item => item.publication.state),
    ['uncertain'],
  );
  assert.equal(stored.work.claim?.publication.state, 'published', 'the record is copied, never changed in place');
});

test("a Claim of a Jira Work takes its comment even when every other comment is in the seam's states", () => {
  const stored = workDocument({ claim: { publication: before('published') }, notices: [{ publication: before('intended') }] });
  const effect: StoredJiraComment = { ...comment('e7', { kind: 'claim', workId: 'w1' }, at), logicalRef: 'C-9' };
  const converted = workFourToFive(stored, () => effect);
  assert.equal(converted.work.claim?.ref, 'C-9');
  assert.deepEqual(
    converted.work.notices?.map(item => item.publication.state),
    ['intended'],
  );
});

test("a refused Ticket's Notices in doubt become uncertain, and a document with nothing to convert is handed back untouched", () => {
  const stored = {
    version: 2,
    tickets: { '7': { notices: [{ publication: before('ambiguous') }, { publication: before('published') }] } },
  };
  const converted = refusalsOneToTwo(stored);
  assert.notEqual(converted, stored);
  assert.deepEqual(
    converted.tickets['7']?.notices.map(item => item.publication.state),
    ['uncertain', 'published'],
  );
  assert.deepEqual(
    stored.tickets['7']?.notices.map(item => item.publication.state),
    ['ambiguous', 'published'],
  );
  const settled = { version: 2, tickets: { '7': { notices: [{ publication: before('published') }] } } };
  assert.equal(refusalsOneToTwo(settled), settled);
  const noTickets = { version: 2 };
  assert.equal(refusalsOneToTwo(noTickets), noTickets);
});

test("each Claimed Work's latest Claim comment moves; another Work's, another purpose's and an older one stay where they are", () => {
  const older = comment('e1', { kind: 'claim', workId: 'w1' }, '2026-12-08T09:00:00.000Z');
  const latest = comment('e2', { kind: 'claim', workId: 'w1' }, '2026-12-08T10:00:00.000Z');
  const unclaimed = comment('e3', { kind: 'claim', workId: 'gone' }, '2026-12-08T10:00:00.000Z');
  const question = comment('e4', { kind: 'question', workId: 'w1' }, '2026-12-08T11:00:00.000Z');
  const moved = movedClaimComments([latest, older, unclaimed, question], new Set(['w1']));
  assert.deepEqual(
    [...moved.entries()].map(([work, effect]) => [work, effect.effectId]),
    [['w1', 'e2']],
  );
  assert.deepEqual(movedClaimComments([older, latest], new Set(['w1'])).get('w1'), latest);
});

test('two Claim comments recorded at the same instant: the one the document lists last moves', () => {
  const first = { ...comment('e1', { kind: 'claim', workId: 'w1' }, at), logicalRef: 'C-1' };
  const second = { ...comment('e2', { kind: 'claim', workId: 'w1' }, at), logicalRef: 'C-2' };
  assert.deepEqual(movedClaimComments([first, second], new Set(['w1'])).get('w1'), second);
});

test('a Jira comment that did not move is stranded while unresolved; a published or withdrawn one is resolved and leaves with the document', () => {
  const states = ['intended', 'attempting', 'unknown', 'pending', 'failed', 'published', 'withdrawn'];
  const effects = Object.fromEntries(states.map(state => [state, { ...comment(state, { kind: 'notice', workId: 'gone' }, at), state }]));
  const moved = { ...comment('moved', { kind: 'claim', workId: 'w1' }, at), state: 'unknown' };
  const stranded = strandedJiraComments({ effects: { ...effects, moved } }, new Set(['moved']));
  assert.deepEqual(Object.keys(stranded), ['intended', 'attempting', 'unknown', 'pending', 'failed']);
  assert.deepEqual(stranded.unknown, effects.unknown, 'kept as stored');
  assert.deepEqual(strandedJiraComments(null, new Set()), {});
});

test("a Question's own Jira comment moves, the one its Question names; another purpose's and one no stored Question names stay", () => {
  const own = comment('e1', { kind: 'question', workId: 'w1' }, '2026-12-08T09:00:00.000Z');
  const unnamed = comment('e2', { kind: 'question', workId: 'w1' }, '2026-12-08T10:00:00.000Z');
  const claim = comment('e3', { kind: 'claim', workId: 'w1' }, '2026-12-08T10:00:00.000Z');
  const moved = movedQuestionComments([own, unnamed, claim], new Set(['e1', 'e3']));
  assert.deepEqual([...moved.keys()], ['e1']);
});

/** A Question's publication as a document of before the seam stores it. */
type QuestionPublicationBefore = {
  effectId: string;
  state: string;
  updatedAt: string;
  attempts?: { outcome: string; code?: string }[];
  comment: null;
  nextStep?: string | null;
  notBefore?: string | null;
};
/** A Question as a `factory.question` document of before the seam stores it; a Jira one also names its Jira comment. */
const questionDocument = (publication: QuestionPublicationBefore, jira?: { ref: string; effectId?: string; publishedAt: string | null }) => ({
  work_id: 'w1',
  question: { questionId: 'q1', ...(jira ? { jira } : {}), publication },
});

/** What the desk mirrored into the next step of a Question whose Jira comment it withdrew. */
const deskWithdrew = 'The Question was no longer open when its Jira comment was due';
const jiraQuestion = { ref: 'Q-4', publishedAt: null };

test('a record with no Question, and a Question with no publication, are handed back untouched', () => {
  const empty: { work_id: string; question?: unknown } = { work_id: 'w1' };
  assert.equal(questionTwoToThree(empty), empty);
  const bare = { work_id: 'w1', question: { questionId: 'q1' } };
  assert.equal(questionTwoToThree(bare), bare);
});

test("a Question's send in doubt or unconfirmed is uncertain, and every other state keeps its name", () => {
  const states = ['ambiguous', 'unconfirmed', 'attempting', 'conflict', 'failed', 'published', 'withdrawn', 'intended'];
  const converted = states.map(
    state => questionTwoToThree(questionDocument({ effectId: 'p1', state, updatedAt: at, comment: null })).question.publication.state,
  );
  assert.deepEqual(converted, ['uncertain', 'uncertain', 'attempting', 'conflict', 'failed', 'published', 'withdrawn', 'intended']);
});

test("a Question's failures count the sends that failed, GitHub's own wait aside, and its code is the latest its attempts recorded", () => {
  const attempts = [
    { outcome: 'published' },
    { outcome: 'failed', code: 'GITHUB_RATE_LIMITED' },
    { outcome: 'failed', code: 'JIRA_TIMEOUT' },
    { outcome: 'failed', code: 'JIRA_FORBIDDEN' },
  ];
  const publication = questionTwoToThree(questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, attempts })).question.publication;
  assert.deepEqual(publication, { effectId: 'p1', state: 'failed', failures: 2, comment: null, code: 'JIRA_FORBIDDEN', updatedAt: at });
});

test('a Question whose failed sends recorded no code shows no code', () => {
  const publication = questionTwoToThree(questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, attempts: [{ outcome: 'failed' }] }))
    .question.publication;
  assert.deepEqual(publication, { effectId: 'p1', state: 'failed', failures: 1, comment: null, code: null, updatedAt: at });
});

test('a Question in conflict names its several copies, and one published, intended or withdrawn names no code', () => {
  const attempts = [{ outcome: 'failed', code: 'JIRA_TIMEOUT' }];
  const codeOf = (state: string) => {
    const converted = questionTwoToThree(questionDocument({ effectId: 'p1', state, updatedAt: at, comment: null, attempts }));
    return (converted.question.publication as unknown as { code: string | null }).code;
  };
  assert.equal(codeOf('conflict'), 'COMMENT_MULTIPLE_COPIES');
  assert.deepEqual([codeOf('published'), codeOf('intended'), codeOf('withdrawn')], [null, null, null]);
});

test('a Question keeps its wait when the document has one, and names none when it has none', () => {
  const withWait = questionTwoToThree(
    questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, notBefore: '2026-12-08T09:10:00.000Z' }),
  ).question.publication;
  assert.deepEqual(withWait, {
    effectId: 'p1',
    state: 'failed',
    failures: 0,
    comment: null,
    code: null,
    updatedAt: at,
    notBefore: '2026-12-08T09:10:00.000Z',
  });
  const withoutWait = questionTwoToThree(questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null })).question.publication;
  assert.deepEqual(withoutWait, { effectId: 'p1', state: 'failed', failures: 0, comment: null, code: null, updatedAt: at });
});

test('a Jira Question whose failed send carries the reason of the withdrawal is withdrawn; any other reason keeps it failed', () => {
  const withdrawn = questionTwoToThree(
    questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, nextStep: `${deskWithdrew} (second attempt)` }, jiraQuestion),
  ).question.publication;
  assert.equal(withdrawn.state, 'withdrawn');
  const otherReason = questionTwoToThree(
    questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, nextStep: 'outro motivo' }, jiraQuestion),
  ).question.publication;
  assert.equal(otherReason.state, 'failed');
  const noReason = questionTwoToThree(questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null }, jiraQuestion)).question.publication;
  assert.equal(noReason.state, 'failed');
});

test('only a Jira Question whose state is failed is withdrawn that way: a published one and a GitHub one keep their state', () => {
  const published = questionTwoToThree(
    questionDocument({ effectId: 'p1', state: 'published', updatedAt: at, comment: null, nextStep: deskWithdrew }, jiraQuestion),
  ).question.publication;
  assert.equal(published.state, 'published');
  const github = questionTwoToThree(questionDocument({ effectId: 'p1', state: 'failed', updatedAt: at, comment: null, nextStep: deskWithdrew })).question
    .publication;
  assert.equal(github.state, 'failed');
});

test('a Jira comment in doubt keeps its wait under `uncertain`, and a state the seam knows keeps its name', () => {
  const plain: StoredJiraComment = { ...comment('e1', { kind: 'notice', workId: 'w1' }, at), state: 'unknown' };
  assert.equal(jiraPublication(plain).state, 'uncertain');
  assert.equal(jiraPublication({ ...plain, state: 'pending' }).state, 'uncertain');
  assert.equal(jiraPublication({ ...plain, state: 'published' }).state, 'published');
});

test('a pending Jira comment whose own copy is several times, edited or forbidden is a conflict; past pending it keeps its own state', () => {
  const pending: StoredJiraComment = { ...comment('e1', { kind: 'notice', workId: 'w1' }, at), state: 'pending' };
  for (const code of ['JIRA_COMMENT_MULTIPLE', 'JIRA_COMMENT_SIMILAR', 'JIRA_FORBIDDEN'])
    assert.equal(jiraPublication({ ...pending, diagnostic: { code } }).state, 'conflict', code);
  assert.equal(jiraPublication({ ...pending, state: 'published', diagnostic: { code: 'JIRA_COMMENT_MULTIPLE' } }).state, 'published');
});

test("a Jira comment's publication keeps its unsuccessful attempts, its comment, its mapped code, its instant and its wait", () => {
  const effect: StoredJiraComment = {
    ...comment('e9', { kind: 'claim', workId: 'w1' }, at),
    state: 'published',
    updatedAt: '2026-12-08T09:05:00.000Z',
    attempts: [{ outcome: 'published' }, { outcome: 'failed', code: 'JIRA_CREDENTIAL_UNAVAILABLE' }, { outcome: 'unknown', code: 'JIRA_TIMEOUT' }],
    comment: { commentId: '7', url: 'https://jira.example/comment/7' },
    notBefore: '2026-12-08T09:10:00.000Z',
    diagnostic: { code: 'JIRA_COMMENT_ABSENT_AFTER_UNCERTAIN_POST' },
  };
  assert.deepEqual(jiraPublication(effect), {
    effectId: 'e9',
    state: 'published',
    failures: 1,
    comment: { commentId: '7', url: 'https://jira.example/comment/7' },
    code: 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND',
    updatedAt: '2026-12-08T09:05:00.000Z',
    notBefore: '2026-12-08T09:10:00.000Z',
  });
  assert.equal(jiraPublication({ ...effect, diagnostic: { code: 'JIRA_COMMENT_MULTIPLE' } }).code, 'COMMENT_MULTIPLE_COPIES');
});

test("a Jira Question takes its comment's state, unsuccessful attempts, wait and diagnosis, and keeps its reference and publication instant", () => {
  const effect: StoredJiraComment = {
    ...comment('e1', { kind: 'question', workId: 'w1' }, '2026-12-08T09:00:00.000Z'),
    logicalRef: 'Q-4',
    state: 'pending',
    updatedAt: '2026-12-08T09:05:00.000Z',
    attempts: [
      { outcome: 'failed', code: 'JIRA_RATE_LIMITED' },
      { outcome: 'failed', code: 'JIRA_CREDENTIAL_UNAVAILABLE' },
      { outcome: 'unknown', code: 'JIRA_TIMEOUT' },
    ],
    notBefore: '2026-12-08T09:12:00.000Z',
    diagnostic: { code: 'JIRA_COMMENT_SIMILAR' },
  };
  const stored = questionDocument(
    { effectId: 'p1', state: 'ambiguous', updatedAt: '2026-12-08T09:05:00.000Z', comment: null, nextStep: null },
    { ref: 'Q-4', effectId: 'e1', publishedAt: null },
  );
  const converted = questionTwoToThree(stored, effectId => (effectId === 'e1' ? effect : undefined)).question;
  assert.deepEqual(converted.jira, { ref: 'Q-4', publishedAt: null });
  assert.deepEqual(converted.publication, {
    effectId: 'e1',
    state: 'conflict',
    failures: 2,
    comment: null,
    code: 'COMMENT_EDITED',
    updatedAt: '2026-12-08T09:05:00.000Z',
    notBefore: '2026-12-08T09:12:00.000Z',
  });
});

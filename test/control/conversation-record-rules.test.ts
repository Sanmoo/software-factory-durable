import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  movedClaimComments,
  movedQuestionComments,
  questionTwoToThree,
  strandedJiraComments,
  type StoredJiraComment,
} from '../../src/control/rules/conversation-records.js';

// Rule level: what factory-storage-8-to-9 moves out of the Jira comment document onto the Claims and the Questions; no storage.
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
});

test('a Jira comment that did not move is stranded while unresolved; a published or withdrawn one is resolved and leaves with the document', () => {
  const at = '2026-12-08T09:00:00.000Z';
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
  const stored = {
    question: {
      questionId: 'q1',
      jira: { ref: 'Q-4', effectId: 'e1', publishedAt: null },
      publication: { effectId: 'p1', state: 'ambiguous', updatedAt: '2026-12-08T09:05:00.000Z', comment: null, nextStep: null },
    },
  };
  const converted = questionTwoToThree(stored, effectId => (effectId === 'e1' ? effect : undefined)).question as unknown as Record<string, unknown>;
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

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { jiraCommentsAfterMove, movedClaimComments, type StoredJiraComment } from '../../src/control/rules/conversation-records.js';

// Rule level: what factory-storage-8-to-9 moves out of the Jira comment document onto the Claims; no storage.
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

test('the Jira comment document keeps every comment that did not move, and no short reference', () => {
  const value = { effects: { e1: { a: 1 }, e2: { b: 2 } }, sequences: { Q: 3 } };
  assert.deepEqual(jiraCommentsAfterMove(value, new Set(['e2'])), { effects: { e1: { a: 1 } } });
});

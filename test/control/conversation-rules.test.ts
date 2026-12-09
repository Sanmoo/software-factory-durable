import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  awaitsRead,
  conversationBackoffSeconds,
  conversationTransition,
  conversationUnsettled,
  mayBegin,
  type ConversationPublication,
  type ConversationState,
} from '../../src/control/rules/conversation.js';

const at = '2026-12-09T10:00:00.000Z';
const minutesLater = (minutes: number) => new Date(Date.parse(at) + minutes * 60_000).toISOString();
const now = { at, after: (seconds: number) => minutesLater(seconds / 60) };
const publication = (state: ConversationState, extra: Partial<ConversationPublication> = {}): ConversationPublication => ({
  effectId: 'e-1',
  state,
  failures: 0,
  comment: null,
  code: null,
  updatedAt: '2026-12-09T09:00:00.000Z',
  ...extra,
});
const copy = (exact = true) => ({ comment: { commentId: 7, url: 'https://github.com/acme/project/issues/3#issuecomment-7' }, exact });
const read = (state: ConversationState, outcome: Parameters<typeof conversationTransition>[1] & { kind: 'read' }) =>
  conversationTransition(publication(state), outcome, now);

test('the wait between sends grows 0, 1, 3, 7 and then 15 minutes, never more', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 50].map(conversationBackoffSeconds), [0, 0, 60, 180, 420, 900, 900, 900]);
});

test('a send begins from intended or failed; a comment no longer owed is withdrawn, one larger than the destination holds is refused', () => {
  const begin = (state: ConversationState, owed = true, fits = true) => conversationTransition(publication(state), { kind: 'begin', owed, fits }, now);
  assert.equal(begin('intended')?.state, 'attempting');
  assert.equal(begin('failed')?.state, 'attempting');
  assert.deepEqual(begin('intended', false), { ...publication('withdrawn'), updatedAt: at });
  assert.deepEqual(begin('failed', true, false), {
    ...publication('failed'),
    failures: 1,
    code: 'COMMENT_TOO_LARGE',
    notBefore: at,
    updatedAt: at,
  });
  for (const state of ['attempting', 'uncertain', 'conflict', 'published', 'withdrawn'] as const)
    assert.equal(begin(state), null, `${state} never begins a send`);
});

test('an accepted send proves nothing: the comment stays attempting until a read shows it', () => {
  const sent = conversationTransition(publication('attempting'), { kind: 'sent', sent: { kind: 'accepted' } }, now);
  assert.equal(sent?.state, 'attempting');
  assert.equal(conversationTransition(publication('intended'), { kind: 'sent', sent: { kind: 'accepted' } }, now), null);
});

test('an unknown send is uncertain; a refusal is failed and waits by the count of failures', () => {
  assert.deepEqual(conversationTransition(publication('attempting'), { kind: 'sent', sent: { kind: 'unknown', code: 'T' } }, now), {
    ...publication('uncertain'),
    code: 'T',
    updatedAt: at,
  });
  const refused = conversationTransition(publication('attempting', { failures: 2 }), { kind: 'sent', sent: { kind: 'failed', code: 'DENIED' } }, now);
  assert.deepEqual(refused, { ...publication('failed'), failures: 3, code: 'DENIED', notBefore: minutesLater(3), updatedAt: at });
});

test("the tracker's wait comes first and is not a failure, on a send and on a read", () => {
  const limited = conversationTransition(
    publication('attempting', { failures: 2 }),
    { kind: 'sent', sent: { kind: 'failed', code: 'RATE', waitSeconds: 120 } },
    now,
  );
  assert.deepEqual([limited?.state, limited?.failures, limited?.notBefore], ['failed', 2, minutesLater(2)]);
  const held = read('uncertain', { kind: 'read', read: { kind: 'incomplete', code: 'RATE', waitSeconds: 60 } });
  assert.deepEqual([held?.state, held?.failures, held?.notBefore], ['uncertain', 0, minutesLater(1)]);
});

test('one exact own copy publishes the comment, from any state a read decides', () => {
  for (const state of ['attempting', 'uncertain', 'conflict'] as const)
    assert.deepEqual(read(state, { kind: 'read', read: { kind: 'complete', copies: [copy()] } }), {
      ...publication('published'),
      comment: copy().comment,
      notBefore: null,
      updatedAt: at,
    });
});

test('an incomplete read decides nothing: an attempt becomes uncertain, an uncertain or conflicting comment stays as it was', () => {
  const incomplete = { kind: 'read' as const, read: { kind: 'incomplete' as const, code: 'GITHUB_QUERY_FAILED' } };
  assert.deepEqual(read('attempting', incomplete), { ...publication('uncertain'), code: 'GITHUB_QUERY_FAILED', notBefore: null, updatedAt: at });
  assert.equal(read('uncertain', incomplete)?.state, 'uncertain');
  assert.equal(read('conflict', incomplete)?.state, 'conflict');
});

test("an incomplete read keeps a conflict's diagnosis", () => {
  const conflict = publication('conflict', { code: 'COMMENT_EDITED' });
  const held = conversationTransition(conflict, { kind: 'read', read: { kind: 'incomplete', code: 'GITHUB_QUERY_FAILED', waitSeconds: 60 } }, now);
  assert.deepEqual(held, { ...conflict, notBefore: minutesLater(1), updatedAt: at });
});

test('a complete read without a copy after an uncertain send sends the same reference again, after the wait', () => {
  const absent = conversationTransition(publication('uncertain', { failures: 1 }), { kind: 'read', read: { kind: 'complete', copies: [] } }, now);
  assert.deepEqual(absent, {
    ...publication('intended'),
    failures: 2,
    code: 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND',
    notBefore: minutesLater(1),
    updatedAt: at,
  });
});

test('a send accepted and then not found by the read is sent again only after a minute, with the same reference', () => {
  const accepted = conversationTransition(publication('attempting'), { kind: 'sent', sent: { kind: 'accepted' } }, now)!;
  const absent = conversationTransition(accepted, { kind: 'read', read: { kind: 'complete', copies: [] } }, now);
  assert.deepEqual([absent?.state, absent?.failures, absent?.notBefore], ['intended', 1, minutesLater(1)]);
  assert.equal(mayBegin(absent!, at, true), false);
});

test('several own copies, an edited own copy or a denied read is a conflict: nothing is sent, the code says why', () => {
  assert.deepEqual(
    [
      read('uncertain', { kind: 'read', read: { kind: 'complete', copies: [copy(), copy()] } }),
      read('attempting', { kind: 'read', read: { kind: 'complete', copies: [copy(false)] } }),
      read('uncertain', { kind: 'read', read: { kind: 'denied', code: 'GITHUB_ACCESS_DENIED' } }),
    ].map(item => [item?.state, item?.code]),
    [
      ['conflict', 'COMMENT_MULTIPLE_COPIES'],
      ['conflict', 'COMMENT_EDITED'],
      ['conflict', 'GITHUB_ACCESS_DENIED'],
    ],
  );
  assert.equal(mayBegin(publication('conflict'), at, true), false);
});

test('a read only decides a comment whose send may have gone out', () => {
  for (const state of ['intended', 'failed', 'published', 'withdrawn'] as const)
    assert.equal(read(state, { kind: 'read', read: { kind: 'complete', copies: [] } }), null, state);
});

test('the wait holds a read and a send, but a comment no longer owed is withdrawn at once', () => {
  const waiting = { notBefore: minutesLater(5) };
  assert.equal(awaitsRead(publication('uncertain', waiting), at), false);
  assert.equal(awaitsRead(publication('uncertain', waiting), minutesLater(5)), true);
  assert.equal(awaitsRead(publication('intended'), at), false);
  assert.equal(mayBegin(publication('failed', waiting), at, true), false);
  assert.equal(mayBegin(publication('failed', waiting), at, false), true);
  assert.equal(mayBegin(publication('intended'), at, true), true);
  assert.equal(mayBegin(publication('published'), at, false), false);
});

test('a comment attempting, uncertain, conflicting or failed is unsettled; intended, published or withdrawn is not', () => {
  assert.deepEqual(
    (['intended', 'attempting', 'uncertain', 'conflict', 'failed', 'published', 'withdrawn'] as const).filter(state =>
      conversationUnsettled(publication(state)),
    ),
    ['attempting', 'uncertain', 'conflict', 'failed'],
  );
});

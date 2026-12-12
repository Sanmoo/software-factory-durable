import assert from 'node:assert/strict';
import { test } from 'node:test';
import { movedCardComments, movedCardRefusals, workCardComments, type StoredCardComment } from '../../src/control/rules/card-comment-records.js';
import { jiraPublication } from '../../src/control/rules/conversation-records.js';

// Unit: what factory-storage-8-to-9 moves out of the Jira comment document onto a Jira Work's Notices, reports, replies and Delivery report,
// and onto the refused Cards of the admission refusal record. Pure: no storage.
const card = { tracker: 'jira' as const, siteId: 's', issueId: '1', key: 'PAG-1', url: 'https://x/browse/PAG-1' };
let sequence = 0;
function effect(purpose: StoredCardComment['purpose'], lines: string[], overrides: Partial<StoredCardComment> = {}): StoredCardComment {
  sequence += 1;
  return {
    effectId: `e-${sequence}`,
    logicalRef: `X-${sequence}`,
    purpose,
    destination: card,
    content: { header: lines[0]!, lines },
    state: 'failed',
    recordedAt: `2026-12-08T09:00:${String(sequence).padStart(2, '0')}.000Z`,
    updatedAt: '2026-12-08T10:00:00.000Z',
    attempts: [{ outcome: 'failed', code: 'JIRA_RATE_LIMITED' }],
    comment: null,
    diagnostic: { code: 'JIRA_RATE_LIMITED' },
    ...overrides,
  };
}
const work = { work_id: 'w', notices: [{ noticeId: 'n', publication: {} }], incorporationReports: [{ reportId: 'r', publication: {} }] };

test("only a comment whose artifact the Work still holds moves onto it; a reply and the latest Delivery report always do, a gone Work's none", () => {
  const notice = effect({ kind: 'notice', workId: 'w', noticeId: 'n' }, ['[Software Factory · Aviso A-1]', 'text']);
  const prunedNotice = effect({ kind: 'notice', workId: 'w', noticeId: 'pruned' }, ['[Software Factory · Aviso A-2]', 'text']);
  const report = effect({ kind: 'incorporation-report', workId: 'w', reportId: 'r' }, ['[Software Factory · Relato de incorporação I-1]', 'r']);
  const reply = effect({ kind: 'reply', workId: 'w', request_id: 'q' }, ['[Software Factory · Orientação R-1]', 'guided']);
  const firstDelivery = effect({ kind: 'delivery', workId: 'w' }, ['[Software Factory · Entrega T-1] first']);
  const delivery = effect({ kind: 'delivery', workId: 'w' }, ['[Software Factory · Entrega T-1] latest']);
  const claim = effect({ kind: 'claim', workId: 'w' }, ['[Software Factory · Reivindicação R-2]', 'claim']);
  const gone = effect({ kind: 'reply', workId: 'gone', request_id: 'q' }, ['[Software Factory · Orientação R-3]', 'guided']);
  const moved = movedCardComments([delivery, firstDelivery, notice, prunedNotice, report, reply, claim, gone], new Map([['w', work]]));
  assert.deepEqual([...moved.keys()], ['w']);
  assert.deepEqual(
    moved.get('w')!.map(item => item.effectId),
    [notice, report, reply, delivery].map(item => item.effectId),
    'oldest first, the earlier Delivery report and the Claim left where they are',
  );
});

test('a moved comment becomes its artifact’s publication and reference; a reply tells a cancellation by its header, the report its Work by its own', () => {
  const cancel = effect({ kind: 'reply', workId: 'w', request_id: 'q' }, ['[Software Factory · Cancelamento R-c]', 'Comment 1:', 'done'], {
    logicalRef: 'R-c',
  });
  const delivery = effect({ kind: 'delivery', workId: 'w' }, ['[Software Factory · Entrega T-17] O PR foi integrado a main: u'], {
    logicalRef: 'delivery:w',
    content: { header: '[Software Factory · Entrega T-17]', lines: ['[Software Factory · Entrega T-17] O PR foi integrado a main: u'] },
  });
  const notice = effect({ kind: 'notice', workId: 'w', noticeId: 'n' }, ['[Software Factory · Aviso A-1]', 'text'], { logicalRef: 'A-1' });
  const value = { work };
  const converted = workCardComments(value, () => [notice, cancel, delivery]);
  const publication = (effectId: string) => ({
    effectId,
    state: 'failed',
    failures: 1,
    comment: null,
    code: 'JIRA_RATE_LIMITED',
    updatedAt: '2026-12-08T10:00:00.000Z',
  });
  const moved = converted.work as unknown as {
    notices: { ref: string; publication: unknown }[];
    cardReplies: { cancel?: true; ref: string; body: string }[];
    deliveryReport: { ref: string; body: string };
  };
  assert.deepEqual([moved.notices[0]!.ref, moved.notices[0]!.publication], ['A-1', publication(notice.effectId)]);
  assert.deepEqual(
    moved.cardReplies.map(item => [item.cancel, item.ref, item.body]),
    [[true, 'R-c', 'Comment 1:\ndone']],
  );
  assert.deepEqual([moved.deliveryReport.ref, moved.deliveryReport.body], ['T-17', 'O PR foi integrado a main: u']);
  assert.deepEqual(value.work.notices[0]!.publication, {}, 'the stored record is never changed in place');
  assert.equal(
    workCardComments(value, () => []),
    value,
    'nothing moved: the same record',
  );
});

test('a refused Card takes every impediment comment as its Notices, with the impediment its latest evaluation still tells', () => {
  const told = (ticketKey: string, reasonKey: string) =>
    effect({ kind: 'impediment', ticketKey, reasonKey }, ['[Software Factory · Impedimento I-1]', 'step'], { logicalRef: 'I-1' });
  const [first, second] = [told('blocked', 'A'), told('blocked', 'B')];
  const cards = movedCardRefusals([second, first, told('left', 'A'), told('unverifiable', 'C'), told('unknown', 'D')], {
    blocked: { ticket: card, latest: { decision: 'blocked', reasonKey: 'B' } },
    left: { ticket: card, latest: { decision: 'not-candidate', reasonKey: null }, notified: 'A' },
    unverifiable: { ticket: card, latest: { decision: 'unverifiable', reasonKey: null }, notified: 'C' },
  });
  assert.deepEqual(
    cards.blocked!.notices.map(item => [item.noticeId, item.key, item.ref, item.body]),
    [
      [first.effectId, 'A', 'I-1', 'step'],
      [second.effectId, 'B', 'I-1', 'step'],
    ],
  );
  assert.deepEqual(
    Object.entries(cards).map(([key, item]) => [key, item.current]),
    [
      ['blocked', { reasonKey: 'B' }],
      ['left', null],
      ['unverifiable', { reasonKey: 'C' }],
      ['unknown', null],
    ],
  );
});

test('a comment moves when its Work holds its artifact among others, and stays when the artifact it names is gone', () => {
  const holding = {
    work_id: 'w',
    notices: [
      { noticeId: 'n1', publication: {} },
      { noticeId: 'n2', publication: {} },
    ],
    incorporationReports: [
      { reportId: 'r1', publication: {} },
      { reportId: 'r2', publication: {} },
    ],
  };
  const notice = effect({ kind: 'notice', workId: 'w', noticeId: 'n2' }, ['[Software Factory · Aviso A-2]', 'text']);
  const report = effect({ kind: 'incorporation-report', workId: 'w', reportId: 'r2' }, ['[Software Factory · Relato de incorporação I-2]', 'text']);
  const prunedNotice = effect({ kind: 'notice', workId: 'w', noticeId: 'gone' }, ['[Software Factory · Aviso A-9]', 'text']);
  const prunedReport = effect({ kind: 'incorporation-report', workId: 'w', reportId: 'gone' }, ['[Software Factory · Relato de incorporação I-9]', 'text']);
  const moved = movedCardComments([notice, report, prunedNotice, prunedReport], new Map([['w', holding]]));
  assert.deepEqual(
    moved.get('w')!.map(item => item.effectId),
    [notice.effectId, report.effectId],
    'the notice and the report the Work holds; the two it no longer holds stay where they are',
  );
});

test('a comment recorded after the Delivery report does not drop it: only an older Delivery report gives way to the latest', () => {
  const delivery = effect({ kind: 'delivery', workId: 'w' }, ['[Software Factory · Entrega T-1] first']);
  const reply = effect({ kind: 'reply', workId: 'w', request_id: 'q' }, ['[Software Factory · Orientação R-1]', 'guided']);
  const moved = movedCardComments([delivery, reply], new Map([['w', work]]));
  assert.deepEqual(
    moved.get('w')!.map(item => item.effectId),
    [delivery.effectId, reply.effectId],
  );
});

test('a refused Card keeps the ticket of the impediment record it still has, and the comment’s own when the record is gone', () => {
  const elsewhere = { tracker: 'jira' as const, siteId: 'other', issueId: '9', key: 'PAG-9', url: 'https://x/browse/PAG-9' };
  const kept = effect({ kind: 'impediment', ticketKey: 'kept', reasonKey: 'A' }, ['[Software Factory · Impedimento I-1]', 'step']);
  const alone = effect({ kind: 'impediment', ticketKey: 'alone', reasonKey: 'A' }, ['[Software Factory · Impedimento I-2]', 'step']);
  const cards = movedCardRefusals([kept, alone], { kept: { ticket: elsewhere, latest: { decision: 'blocked', reasonKey: 'A' } } });
  assert.deepEqual(
    Object.entries(cards).map(([key, item]) => [key, item.ticket]),
    [
      ['kept', elsewhere],
      ['alone', card],
    ],
  );
});

test('a refused Card keeps the newest instant of its impediment comments, whichever comment carries it', () => {
  const told = (reasonKey: string, updatedAt: string) =>
    effect({ kind: 'impediment', ticketKey: 'card', reasonKey }, ['[Software Factory · Impedimento I-1]', 'step'], { logicalRef: 'I-1', updatedAt });
  const instant = (effects: StoredCardComment[]) =>
    movedCardRefusals(effects, { card: { ticket: card, latest: { decision: 'blocked', reasonKey: 'B' } } }).card!.updatedAt;
  assert.equal(
    instant([told('A', '2026-12-08T09:30:00.000Z'), told('B', '2026-12-08T11:30:00.000Z')]),
    '2026-12-08T11:30:00.000Z',
    'the last comment is the one updated last',
  );
  assert.equal(
    instant([told('A', '2026-12-08T12:00:00.000Z'), told('B', '2026-12-08T11:00:00.000Z')]),
    '2026-12-08T12:00:00.000Z',
    'the first comment is the one updated last',
  );
});

test('an eligible Card is refused with nothing to tell, even when its evaluation had told an impediment before', () => {
  const told = effect({ kind: 'impediment', ticketKey: 'card', reasonKey: 'A' }, ['[Software Factory · Impedimento I-1]', 'step']);
  const cards = movedCardRefusals([told], { card: { ticket: card, latest: { decision: 'eligible', reasonKey: null }, notified: 'A' } });
  assert.equal(cards.card!.current, null);
});

test('a comment of another purpose, or an impediment comment without its ticket key, makes no refused Card', () => {
  const reply = effect({ kind: 'reply', workId: 'w', request_id: 'q' }, ['[Software Factory · Orientação R-1]', 'guided']);
  const bare = effect({ kind: 'impediment', reasonKey: 'A' }, ['[Software Factory · Impedimento I-1]', 'step']);
  assert.deepEqual(Object.keys(movedCardRefusals([reply, bare], {})), []);
});

test('a moved impediment comment becomes a Notice of the refused Card, with the impediment key it tells and its whole text', () => {
  const bare = effect({ kind: 'impediment', ticketKey: 'card' }, ['[Software Factory · Impedimento I-1]', 'First line.', 'Second line.'], {
    logicalRef: 'I-1',
  });
  assert.deepEqual(movedCardRefusals([bare], {}).card!.notices, [
    {
      noticeId: bare.effectId,
      key: '',
      code: 'JIRA_ADMISSION_IMPEDIMENT',
      owner: 'developer',
      body: 'First line.\nSecond line.',
      ref: 'I-1',
      recordedAt: bare.recordedAt,
      publication: jiraPublication(bare),
    },
  ]);
});

test('a reply without a request of its own records the empty one, and only the cancellation header marks a cancellation', () => {
  const guided = effect({ kind: 'reply', workId: 'w' }, ['[Software Factory · Orientação R-1]', 'guided'], { logicalRef: 'R-1' });
  const moved = workCardComments({ work }, () => [guided]).work as unknown as { cardReplies: { request_id?: string; ref: string }[] };
  assert.deepEqual(
    moved.cardReplies.map(item => [item.request_id, 'cancel' in item, item.ref]),
    [['', false, 'R-1']],
  );
});

test('a moved comment lands on the artifact it names, never on the first one of its kind', () => {
  const holding = {
    work_id: 'w',
    notices: [
      { noticeId: 'n1', publication: {} },
      { noticeId: 'n2', publication: {} },
    ],
    incorporationReports: [
      { reportId: 'r1', publication: {} },
      { reportId: 'r2', publication: {} },
    ],
  };
  const notice = effect({ kind: 'notice', workId: 'w', noticeId: 'n2' }, ['[Software Factory · Aviso A-2]', 'text'], { logicalRef: 'A-2' });
  const report = effect({ kind: 'incorporation-report', workId: 'w', reportId: 'r2' }, ['[Software Factory · Relato de incorporação I-2]', 'text'], {
    logicalRef: 'I-2',
  });
  const moved = workCardComments({ work: holding }, () => [notice, report]).work as unknown as {
    notices: { ref?: string; publication?: unknown }[];
    incorporationReports: { ref?: string; publication?: unknown }[];
    deliveryReport?: unknown;
  };
  assert.deepEqual(
    moved.notices.map(item => item.ref),
    [undefined, 'A-2'],
    'the second notice takes the reference',
  );
  assert.deepEqual(
    moved.incorporationReports.map(item => item.ref),
    [undefined, 'I-2'],
    'the second report takes it',
  );
  assert.deepEqual(moved.notices[1]!.publication, jiraPublication(notice));
  assert.deepEqual(moved.incorporationReports[1]!.publication, jiraPublication(report));
  assert.equal(moved.deliveryReport, undefined, 'a report is not the Delivery report');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { movedCardComments, movedCardRefusals, workCardComments, type StoredCardComment } from '../../src/control/rules/card-comment-records.js';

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

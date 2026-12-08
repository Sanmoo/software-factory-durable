import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  claimComment,
  commentReconciliation,
  deliveryComment,
  impedimentComment,
  impedimentNotice,
  incorporationReportComment,
  workNoticeComment,
} from '../../src/control/rules/jira-notices.js';
import type { JiraEvaluation } from '../../src/control/rules/jira-admission.js';

// Jira ticket 05 (spec §3 step 4, §4 last paragraph): when a refused Card is told why, and how an uncertain comment POST is reconciled.
const none: JiraEvaluation = { decision: 'blocked', reasons: [{ code: 'JIRA_ROUTE_NONE', nextStep: 'No component routes; set one.' }] };
const divergent = (repositories: string[]): JiraEvaluation => ({
  decision: 'blocked',
  reasons: [{ code: 'JIRA_ROUTE_DIVERGENT', repositories, nextStep: `Different repositories (${repositories.join(', ')}).` }],
});
test('a blocked Card with confirmed intent and audience is told once per impediment; a new reason is told again', () => {
  const first = impedimentNotice({ evaluation: divergent(['equipe/a', 'equipe/b']), cardReread: true, notified: null });
  assert.equal(first.kind, 'notify');
  const again = impedimentNotice({ evaluation: divergent(['equipe/a', 'equipe/b']), cardReread: true, notified: first.reasonKey });
  assert.equal(again.kind, 'already-notified');
  const changed = impedimentNotice({ evaluation: none, cardReread: true, notified: first.reasonKey });
  assert.equal(changed.kind, 'notify');
  assert.notEqual(changed.reasonKey, first.reasonKey);
  // Another divergent repository set is another impediment.
  assert.equal(impedimentNotice({ evaluation: divergent(['equipe/a', 'equipe/c']), cardReread: true, notified: first.reasonKey }).kind, 'notify');
});

test('label removed, unverifiable facts, eligibility or an uncertain audience never post: local diagnosis only', () => {
  assert.deepEqual(impedimentNotice({ evaluation: { decision: 'not-candidate', reasons: [] }, cardReread: true, notified: null }), {
    kind: 'local',
    code: 'JIRA_NOTICE_NOT_CANDIDATE',
    reasonKey: null,
  });
  const unverifiable: JiraEvaluation = { decision: 'unverifiable', reasons: [{ code: 'JIRA_COMPONENTS_UNVERIFIABLE', nextStep: 'Read again.' }] };
  assert.equal(impedimentNotice({ evaluation: unverifiable, cardReread: true, notified: null }).kind, 'local');
  assert.equal(impedimentNotice({ evaluation: { decision: 'eligible', repository: 'equipe/a', reasons: [] }, cardReread: true, notified: null }).kind, 'local');
  const uncertain = impedimentNotice({ evaluation: none, cardReread: false, notified: null });
  assert.equal(uncertain.kind, 'local');
  assert.equal(uncertain.kind === 'local' && uncertain.code, 'JIRA_NOTICE_AUDIENCE_UNCERTAIN');
});

test('a Dependency is never told on the Card: its codes are no longer communicable', () => {
  for (const code of ['JIRA_BLOCKER_NOT_DONE', 'JIRA_LINK_TYPE_CUSTOM', 'JIRA_LINK_DIRECTION_AMBIGUOUS'])
    assert.deepEqual(
      impedimentNotice({ evaluation: { decision: 'blocked', reasons: [{ code: code as never, nextStep: 'x' }] }, cardReread: true, notified: null }),
      { kind: 'local', code: 'JIRA_NOTICE_UNVERIFIABLE', reasonKey: null },
      code,
    );
});

test('a blocked Card with an unverifiable side tells only the known impediments', () => {
  const mixed: JiraEvaluation = {
    decision: 'blocked',
    reasons: [none.reasons[0]!, { code: 'JIRA_COMPONENTS_UNVERIFIABLE', observedCode: 'JIRA_FORBIDDEN', nextStep: 'Could not verify.' }],
  };
  const decision = impedimentNotice({ evaluation: mixed, cardReread: true, notified: null });
  assert.equal(decision.kind, 'notify');
  assert.equal(decision.kind === 'notify' && decision.reasonKey, impedimentNotice({ evaluation: none, cardReread: true, notified: null }).reasonKey);
  assert.deepEqual(decision.kind === 'notify' && decision.steps, ['No component routes; set one.']);
});

test('the notice starts with the reserved header and carries only the Card-safe reason and corrective action', () => {
  const content = impedimentComment({ ref: 'I-1a2b3c4d', steps: ['No component routes; set one.'] });
  assert.equal(content.header, '[Software Factory · Impedimento I-1a2b3c4d]');
  assert.equal(content.lines[0], content.header);
  assert.ok(content.lines.includes('- No component routes; set one.'));
  assert.deepEqual(impedimentComment({ ref: 'I-1', steps: ['First.', 'Second.'] }).lines, [
    '[Software Factory · Impedimento I-1]',
    'The Software Factory did not start a Work for this Card:',
    '- First.',
    '- Second.',
    'This notice is not repeated while the same impediment persists; the next poll reads the Card again.',
  ]);
});

test("a Work's notice on the Card is its reserved header followed by each line of the Notice's text", () => {
  assert.deepEqual(workNoticeComment({ ref: 'N-9', body: 'What happened.\n\nWhat to do.' }), {
    header: '[Software Factory · Aviso N-9]',
    lines: ['[Software Factory · Aviso N-9]', 'What happened.', '', 'What to do.'],
  });
});

test("a Work's Claim on the Card is its reserved header followed by the Claim's text", () => {
  assert.deepEqual(claimComment({ ref: 'R-3', body: 'The Software Factory took this Ticket.' }), {
    header: '[Software Factory · Reivindicação R-3]',
    lines: ['[Software Factory · Reivindicação R-3]', 'The Software Factory took this Ticket.'],
  });
});

test("a Work's Incorporation report on the Card is its reserved header followed by each line of the report's text", () => {
  assert.deepEqual(incorporationReportComment({ ref: 'P-5', body: 'What was incorporated.\n\nWhat remains.' }), {
    header: '[Software Factory · Relato de incorporação P-5]',
    lines: ['[Software Factory · Relato de incorporação P-5]', 'What was incorporated.', '', 'What remains.'],
  });
});

const expected = impedimentComment({ ref: 'I-1a2b3c4d', steps: ['Fix it.'] });
const own = (commentId: string, lines = expected.lines, extra: { accountId?: string; restricted?: boolean } = {}) => ({
  commentId,
  accountId: extra.accountId ?? 'acc-factory',
  text: lines.join('\n'),
  restricted: extra.restricted ?? false,
});

test('reconciliation: one exact own comment confirms; zero in a complete read is absent', () => {
  assert.deepEqual(commentReconciliation({ listing: { kind: 'complete', comments: [own('100', ['hello']), own('101')] }, account: 'acc-factory', expected }), {
    kind: 'confirmed',
    commentId: '101',
  });
  assert.deepEqual(commentReconciliation({ listing: { kind: 'complete', comments: [own('100', ['hello'])] }, account: 'acc-factory', expected }), {
    kind: 'absent',
  });
  // The header copied by another account (or the same text by a human) proves nothing.
  assert.deepEqual(
    commentReconciliation({
      listing: { kind: 'complete', comments: [own('102', expected.lines, { accountId: 'acc-human' })] },
      account: 'acc-factory',
      expected,
    }),
    { kind: 'absent' },
  );
});

test('reconciliation: two copies, an edited or restricted own copy, an incomplete read or an unknown account stay pending', () => {
  const pending = (input: Parameters<typeof commentReconciliation>[0]) => {
    const result = commentReconciliation(input);
    return result.kind === 'pending' ? result.code : result.kind;
  };
  assert.equal(pending({ listing: { kind: 'complete', comments: [own('101'), own('102')] }, account: 'acc-factory', expected }), 'JIRA_COMMENT_MULTIPLE');
  assert.equal(
    pending({ listing: { kind: 'complete', comments: [own('101', [expected.header, 'edited'])] }, account: 'acc-factory', expected }),
    'JIRA_COMMENT_SIMILAR',
  );
  assert.equal(
    pending({ listing: { kind: 'complete', comments: [own('101', expected.lines, { restricted: true })] }, account: 'acc-factory', expected }),
    'JIRA_COMMENT_SIMILAR',
  );
  assert.equal(pending({ listing: { kind: 'incomplete', code: 'JIRA_COMMENTS_INCOMPLETE' }, account: 'acc-factory', expected }), 'JIRA_COMMENTS_INCOMPLETE');
  assert.equal(pending({ listing: { kind: 'complete', comments: [] }, account: null, expected }), 'JIRA_ACCOUNT_UNKNOWN');
});

test('Jira ticket 09: the delivery notice is ONE line led by its reserved header; reconciliation recognises it and a same-header variant stays ambiguous', () => {
  const expected = deliveryComment({ workRef: 'T-17', base: 'main', url: 'https://github.com/acme/payments-api/pull/9' });
  assert.deepEqual(expected, {
    header: '[Software Factory · Entrega T-17]',
    lines: ['[Software Factory · Entrega T-17] O PR foi integrado a main: https://github.com/acme/payments-api/pull/9'],
  });
  const comment = (commentId: string, text: string) => ({ commentId, accountId: 'acc-factory', text, restricted: false });
  const listing = (...comments: ReturnType<typeof comment>[]) => ({ listing: { kind: 'complete' as const, comments }, account: 'acc-factory', expected });
  assert.deepEqual(commentReconciliation(listing(comment('1', expected.lines[0]!))), { kind: 'confirmed', commentId: '1' });
  assert.deepEqual(commentReconciliation(listing(comment('1', expected.lines[0]!), comment('2', expected.lines[0]!))), {
    kind: 'pending',
    code: 'JIRA_COMMENT_MULTIPLE',
    candidates: ['1', '2'],
  });
  assert.deepEqual(commentReconciliation(listing(comment('3', '[Software Factory · Entrega T-17] O PR foi integrado a release: x'))), {
    kind: 'pending',
    code: 'JIRA_COMMENT_SIMILAR',
    candidates: ['3'],
  });
  assert.deepEqual(
    commentReconciliation(listing(comment('4', '[Software Factory · Entrega T-170] O PR foi integrado a main: x'))),
    { kind: 'absent' },
    "another Work's header is not a prefix match",
  );
});

test('the reason key lists each communicable code once, in code order, with divergent repositories in name order', () => {
  const evaluation: JiraEvaluation = {
    decision: 'blocked',
    reasons: [
      { code: 'JIRA_ROUTE_DIVERGENT', repositories: ['equipe/b', 'equipe/a'], nextStep: 'Keep one repository.' },
      { code: 'PREDECESSOR_PULL_REQUEST_OPEN', nextStep: 'Close the pull request.' },
      { code: 'PREDECESSOR_PULL_REQUEST_OPEN', nextStep: 'Close the pull request.' },
    ],
  };
  assert.deepEqual(impedimentNotice({ evaluation, cardReread: true, notified: null }), {
    kind: 'notify',
    reasonKey: 'JIRA_ROUTE_DIVERGENT(equipe/a,equipe/b)+PREDECESSOR_PULL_REQUEST_OPEN',
    steps: ['Keep one repository.', 'Close the pull request.'],
  });
});

test('eligible and unverifiable Cards stay local without a reason key, even when a known code is among the reasons', () => {
  assert.deepEqual(impedimentNotice({ evaluation: { decision: 'eligible', repository: 'equipe/a', reasons: [] }, cardReread: true, notified: null }), {
    kind: 'local',
    code: 'JIRA_NOTICE_ELIGIBLE',
    reasonKey: null,
  });
  assert.deepEqual(impedimentNotice({ evaluation: { decision: 'unverifiable', reasons: none.reasons }, cardReread: true, notified: null }), {
    kind: 'local',
    code: 'JIRA_NOTICE_UNVERIFIABLE',
    reasonKey: null,
  });
});

test('reconciliation reads the header past leading blanks and ignores own comments whose body was not observed', () => {
  const indented = { commentId: '105', accountId: 'acc-factory', text: `  ${expected.lines.join('\n')}`, restricted: false };
  assert.deepEqual(commentReconciliation({ listing: { kind: 'complete', comments: [indented] }, account: 'acc-factory', expected }), {
    kind: 'pending',
    code: 'JIRA_COMMENT_SIMILAR',
    candidates: ['105'],
  });
  const unread = { commentId: '106', accountId: 'acc-factory', text: null, restricted: false };
  assert.deepEqual(commentReconciliation({ listing: { kind: 'complete', comments: [unread] }, account: 'acc-factory', expected }), { kind: 'absent' });
});

test('a divergent route without the repositories it diverges on keys the impediment by its code alone', () => {
  const bare: JiraEvaluation = { decision: 'blocked', reasons: [{ code: 'JIRA_ROUTE_DIVERGENT', nextStep: 'Different repositories.' }] };
  assert.deepEqual(impedimentNotice({ evaluation: bare, cardReread: true, notified: null }), {
    kind: 'notify',
    reasonKey: 'JIRA_ROUTE_DIVERGENT()',
    steps: ['Different repositories.'],
  });
});

test('the entry label back on a Card whose ended cycle keeps it from another is told every reason, once per set of reasons', () => {
  const refused = (codes: ('PREDECESSOR_CESSATION_UNCONFIRMED' | 'PREDECESSOR_PULL_REQUEST_OPEN')[]): JiraEvaluation => ({
    decision: 'blocked',
    reasons: codes.map(code => ({ code, nextStep: `${code} step` })),
  });
  const both = impedimentNotice({
    evaluation: refused(['PREDECESSOR_PULL_REQUEST_OPEN', 'PREDECESSOR_CESSATION_UNCONFIRMED']),
    cardReread: true,
    notified: null,
  });
  assert.deepEqual(both, {
    kind: 'notify',
    reasonKey: 'PREDECESSOR_CESSATION_UNCONFIRMED+PREDECESSOR_PULL_REQUEST_OPEN',
    steps: ['PREDECESSOR_PULL_REQUEST_OPEN step', 'PREDECESSOR_CESSATION_UNCONFIRMED step'],
  });
  const again = refused(['PREDECESSOR_CESSATION_UNCONFIRMED', 'PREDECESSOR_PULL_REQUEST_OPEN']);
  assert.equal(impedimentNotice({ evaluation: again, cardReread: true, notified: both.reasonKey }).kind, 'already-notified');
  assert.equal(impedimentNotice({ evaluation: refused(['PREDECESSOR_PULL_REQUEST_OPEN']), cardReread: true, notified: both.reasonKey }).kind, 'notify');
});

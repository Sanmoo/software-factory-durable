import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Module-internal seams (Q14): the real durable store and the Jira impediment entry point the poller calls (tickets 04/10).
import { openStore } from '../../src/control/durable/store.js';
import { initialize } from '../../src/control/durable/admission.js';
import { jiraNoticeStatus, noticeJiraImpediments, readJiraNotices } from '../../src/control/durable/jira-impediments.js';
import { createConversation } from '../../src/control/durable/conversation.js';
import { jiraConversation } from '../../src/control/durable/conversation-jira.js';
import type { Session } from '../../src/control/durable/store.js';
import type { JiraCandidateEvaluation, JiraSourceEvaluation } from '../../src/control/durable/jira-evaluation.js';
import type { JiraEvaluation } from '../../src/control/rules/jira-admission.js';
import type { JiraOriginTracker, TicketSource } from '../../src/control/types.js';
import { jiraCommentText, type JiraCommentPost, type JiraFactoryComment, type JiraTicketRef, type JiraVisibleComment } from '../../src/issue-tracker/index.js';
import { untilHolds } from '../runner/budget.js';

// Jira ticket 05 (spec §3 step 4, §4 last paragraph) on real SQLite storage: the refused Card is told once per impediment by a Notice the
// admission refusal record holds, which the conversation seam publishes with the Jira adapter: persisted before its POST and, after a lost
// answer or a crash, reconciled against every visible comment before any new POST.
const source: Extract<TicketSource, { tracker: 'jira' }> = {
  tracker: 'jira',
  siteId: 'site-A',
  url: 'https://equipe.atlassian.net',
  projectId: '10010',
  label: 'factory-ready',
  discover: true,
  routes: [{ componentId: '10021', repository: 'equipe/checkout-web' }],
};
const card = (issueId: string, key: string): JiraTicketRef => ({
  tracker: 'jira',
  siteId: 'site-A',
  issueId,
  key,
  url: `https://equipe.atlassian.net/browse/${key}`,
});
const pag42 = card('81017', 'PAG-42');
const routeNone: JiraEvaluation = { decision: 'blocked', reasons: [{ code: 'JIRA_ROUTE_NONE', nextStep: 'No component routes; set one routed component.' }] };
const divergent: JiraEvaluation = {
  decision: 'blocked',
  reasons: [{ code: 'JIRA_ROUTE_DIVERGENT', repositories: ['equipe/a', 'equipe/b'], nextStep: 'Keep components that route to one repository.' }],
};
const candidate = (ticket: JiraTicketRef, evaluation: JiraEvaluation): JiraCandidateEvaluation => ({
  ticket,
  evaluation,
  observedAt: '2026-11-21T10:00:00.000Z',
  route: evaluation.decision === 'not-candidate' ? null : { kind: 'none' },
});
const round = (...candidates: JiraCandidateEvaluation[]): JiraSourceEvaluation => ({
  kind: 'evaluated',
  siteId: 'site-A',
  projectId: '10010',
  observedAt: '2026-11-21T10:00:00.000Z',
  limitations: [],
  candidates,
  deferred: [],
});

type Post = 'ok' | 'lost-created' | 'lost-not-created' | 'twice' | 'refused' | 'hang';
/** In-memory Jira site: comments per issue, every POST recorded (positive control), knobs for lost answers and partial listings. */
function jiraSite() {
  const comments: Record<string, JiraVisibleComment[]> = {};
  const posts: { issueId: string; lines: string[] }[] = [];
  const outcomes: Post[] = [];
  const knobs = { listing: 'complete' as 'complete' | 'incomplete' | 'forbidden', account: 'acc-factory' };
  let next = 10040;
  const at = '2026-11-21T10:00:00.000Z';
  const create = (issueId: string, comment: JiraFactoryComment, accountId = 'acc-factory') => {
    const commentId = String((next += 1));
    (comments[issueId] ??= []).push({ commentId, authorAccountId: accountId, text: jiraCommentText(comment), createdAt: at, updatedAt: at, restricted: false });
    return commentId;
  };
  const unexpected = (name: string) => async () => {
    throw new Error(`unexpected Jira call ${name}`);
  };
  const tracker = {
    commentText: (comment: JiraFactoryComment) => jiraCommentText(comment),
    async publishComment(ticket: JiraTicketRef, comment: JiraFactoryComment): Promise<JiraCommentPost> {
      posts.push({ issueId: ticket.issueId, lines: comment.lines });
      const outcome = outcomes.shift() ?? 'ok';
      if (outcome === 'hang') return new Promise(() => {});
      if (outcome === 'refused') return { kind: 'failed', observedAt: at, code: 'JIRA_FORBIDDEN', nextStep: 'Grant Add comments.' };
      if (outcome === 'lost-not-created') return { kind: 'unknown', observedAt: at, code: 'JIRA_TIMEOUT', nextStep: 'reconcile' };
      const commentId = create(ticket.issueId, comment);
      if (outcome === 'twice') create(ticket.issueId, comment);
      if (outcome === 'lost-created' || outcome === 'twice') return { kind: 'unknown', observedAt: at, code: 'JIRA_TIMEOUT', nextStep: 'reconcile' };
      return {
        kind: 'published',
        observedAt: at,
        commentId,
        createdAt: at,
        authorAccountId: 'acc-factory',
        url: `${ticket.url}?focusedCommentId=${commentId}`,
      };
    },
    async listComments(ticket: JiraTicketRef) {
      if (knobs.listing === 'incomplete')
        return {
          kind: 'unavailable' as const,
          source: 'jira-rest' as const,
          observedAt: at,
          siteId: 'site-A',
          completeness: 'incomplete' as const,
          code: 'JIRA_UNAVAILABLE',
          nextStep: 'second page failed',
        };
      if (knobs.listing === 'forbidden')
        return {
          kind: 'unavailable' as const,
          source: 'jira-rest' as const,
          observedAt: at,
          siteId: 'site-A',
          completeness: 'incomplete' as const,
          code: 'JIRA_FORBIDDEN',
          nextStep: 'forbidden',
        };
      return {
        kind: 'observed' as const,
        source: 'jira-rest' as const,
        observedAt: at,
        siteId: 'site-A',
        issueId: ticket.issueId,
        completeness: 'complete' as const,
        comments: [...(comments[ticket.issueId] ?? [])],
        limitations: [],
      };
    },
    async readAccount(siteId: string) {
      return { kind: 'observed' as const, source: 'jira-rest' as const, observedAt: at, siteId, accountId: knobs.account };
    },
    checkAccess: unexpected('checkAccess'),
    listCandidates: unexpected('listCandidates'),
    readTicket: unexpected('readTicket'),
    readDependencyGraph: unexpected('readDependencyGraph'),
    readInputs: unexpected('readInputs'),
    findQuestion: unexpected('findQuestion'),
    postComment: unexpected('postComment'),
    upsertRemoteLink: unexpected('upsertRemoteLink'),
    readLinkTypes: unexpected('readLinkTypes'),
    readIssueStatus: unexpected('readIssueStatus'),
  } as unknown as JiraOriginTracker;
  return { tracker, comments, posts, outcomes, knobs, create };
}

async function storage(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-notice-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'control.sqlite');
  const open = async () => {
    const store = await openStore(path);
    await initialize(store.session);
    return store;
  };
  return { open };
}
/** One poll round of the source, then one pass of the conversation seam over the refused Cards' Notices; `jump` moves its calendar. */
function rounds(session: Session, tracker: JiraOriginTracker) {
  let offsetMs = 0;
  const conversation = createConversation({
    session,
    adapters: { jira: jiraConversation(tracker) },
    readWorks: async () => [],
    stopped: () => false,
    now: () => Date.now() + offsetMs,
  });
  const round = async (evaluation: JiraSourceEvaluation) => {
    await noticeJiraImpediments({ session, source, evaluation });
    await conversation.pass();
  };
  return Object.assign(round, { jump: (ms: number) => void (offsetMs += ms) });
}
/** The Notice that tells each recorded Card now, as `status` shows it. */
const told = async (session: Session) => (await readJiraNotices(session)).impediments.map(item => item.told?.state ?? null);

test('a refused Card is told once per impediment, again for a new reason, never after its label is gone; the diagnosis stays visible', async t => {
  const site = jiraSite();
  const { open } = await storage(t);
  const store = await open();
  try {
    const notice = rounds(store.session, site.tracker);
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 1, 'positive control: the first notice is POSTed');
    const [header, ...body] = site.posts[0]!.lines;
    assert.match(header!, /^\[Software Factory · Impedimento I-[0-9a-f]{8}\]$/);
    assert.deepEqual(body, [
      'The Software Factory did not start a Work for this Card:',
      '- No component routes; set one routed component.',
      'This notice is not repeated while the same impediment persists; the next poll reads the Card again.',
    ]);
    assert.deepEqual(await told(store.session), ['published']);
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 1, 'the same impediment is not told twice');
    await notice(round(candidate(pag42, divergent)));
    assert.equal(site.posts.length, 2, 'a new reason is told');
    assert.notEqual(site.posts[1]!.lines[0], header, 'with another logical reference');
    await notice(round(candidate(pag42, { decision: 'not-candidate', reasons: [] })));
    await notice(
      round(candidate(card('81018', 'PAG-43'), { decision: 'unverifiable', reasons: [{ code: 'JIRA_COMPONENTS_UNVERIFIABLE', nextStep: 'Read again.' }] })),
    );
    assert.equal(site.posts.length, 2, 'label gone or unverifiable: nothing is POSTed');
    const view = await readJiraNotices(store.session);
    assert.deepEqual(
      view.impediments.map(item => [item.ticket.key, item.decision, item.notice, item.localCode, item.told]),
      [
        ['PAG-42', 'not-candidate', 'local', 'JIRA_NOTICE_NOT_CANDIDATE', null],
        ['PAG-43', 'unverifiable', 'local', 'JIRA_NOTICE_UNVERIFIABLE', null],
      ],
    );
    const status = await jiraNoticeStatus(store.session);
    assert.deepEqual(
      status.jiraNotices?.impediments.map(item => item.reasons),
      [[], ['JIRA_COMPONENTS_UNVERIFIABLE']],
    );
  } finally {
    await store.close();
  }
});

test('a POST accepted with its answer lost is confirmed after a restart by the one matching comment, with zero extra POSTs', async t => {
  const site = jiraSite();
  site.outcomes.push('lost-created');
  site.knobs.listing = 'incomplete';
  const { open } = await storage(t);
  let store = await open();
  try {
    await rounds(store.session, site.tracker)(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 1);
    assert.deepEqual(await told(store.session), ['uncertain']);
  } finally {
    await store.close();
  }
  store = await open();
  try {
    // A human copied the header: another account's comment proves nothing.
    site.create('81017', { lines: site.posts[0]!.lines }, 'acc-human');
    site.knobs.listing = 'complete';
    const unavailable: JiraSourceEvaluation = {
      kind: 'unavailable',
      siteId: 'site-A',
      projectId: '10010',
      listing: {
        kind: 'unavailable',
        source: 'jira-rest',
        observedAt: '2026-11-21T10:00:00.000Z',
        siteId: 'site-A',
        completeness: 'incomplete',
        code: 'JIRA_UNAVAILABLE',
        nextStep: 'x',
      },
    };
    await rounds(store.session, site.tracker)(unavailable);
    assert.equal(site.posts.length, 1, 'zero extra POSTs');
    const [notice] = (await readJiraNotices(store.session)).impediments;
    assert.equal(notice!.told?.state, 'published');
    assert.equal(notice!.told?.url, `${pag42.url}?focusedCommentId=${site.comments['81017']![0]!.commentId}`);
  } finally {
    await store.close();
  }
});

test('zero matches in a complete read re-POSTs exactly once with the same reference', async t => {
  const site = jiraSite();
  site.outcomes.push('lost-not-created');
  const { open } = await storage(t);
  const store = await open();
  try {
    const notice = rounds(store.session, site.tracker);
    await notice(round(candidate(pag42, routeNone)));
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 1, 'not sent again at once');
    notice.jump(60_000);
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 2, 'exactly one re-POST, after a minute');
    assert.deepEqual(site.posts[1]!.lines, site.posts[0]!.lines, 'same logical reference and content');
    assert.deepEqual(await told(store.session), ['published']);
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 2);
  } finally {
    await store.close();
  }
});

test('two copies, a partial listing or denied access hold the Notice with no blind POST: a conflict, or uncertain until a complete read', async t => {
  for (const variant of ['two', 'incomplete', 'forbidden'] as const) {
    const site = jiraSite();
    site.outcomes.push(variant === 'two' ? 'twice' : 'lost-not-created');
    const { open } = await storage(t);
    const store = await open();
    try {
      const notice = rounds(store.session, site.tracker);
      if (variant !== 'two') site.knobs.listing = variant;
      await notice(round(candidate(pag42, routeNone)));
      await notice(round(candidate(pag42, routeNone)));
      assert.equal(site.posts.length, 1, `${variant}: no blind POST`);
      assert.deepEqual(await told(store.session), [{ two: 'conflict', incomplete: 'uncertain', forbidden: 'conflict' }[variant]], variant);
    } finally {
      await store.close();
    }
  }
});

test('a crash between the attempt and the answer is reconciled at the next start; a known refusal is retried, never after the label is gone', async t => {
  const site = jiraSite();
  site.outcomes.push('hang');
  const { open } = await storage(t);
  let store = await open();
  const hung = rounds(store.session, site.tracker)(round(candidate(pag42, routeNone)));
  void hung.catch(() => {});
  await untilHolds('the POST was sent', () => site.posts.length === 1);
  assert.deepEqual(await told(store.session), ['attempting'], 'persisted before the POST');
  await store.close();
  store = await open();
  try {
    const notice = rounds(store.session, site.tracker);
    await notice(round(candidate(pag42, routeNone)));
    notice.jump(60_000);
    await notice(round(candidate(pag42, routeNone)));
    assert.equal(site.posts.length, 2, 'complete empty read after the interrupted attempt: one re-POST, after a minute');
    assert.deepEqual(await told(store.session), ['published']);

    site.outcomes.push('refused');
    await notice(round(candidate(card('81018', 'PAG-43'), divergent)));
    assert.equal(site.posts.length, 3);
    await notice(round(candidate(card('81018', 'PAG-43'), { decision: 'not-candidate', reasons: [] })));
    assert.equal(site.posts.length, 3, 'label gone: the refused notice is withdrawn, not retried');
    assert.deepEqual(await told(store.session), ['published', null]);
    await notice(round(candidate(card('81018', 'PAG-43'), divergent)));
    assert.equal(site.posts.length, 4, 'label back with the same reason: told, since the withdrawn notice never reached the Card');
  } finally {
    await store.close();
  }
});

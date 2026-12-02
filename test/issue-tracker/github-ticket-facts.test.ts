// Pure reading of a GitHub Ticket's comments and timeline into facts (no request).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentFact, commentSchema, commentsAfter, ownMarked, timelineEvents } from '../../src/issue-tracker/github-ticket-facts.js';

const at = '2026-11-20T10:00:00Z';
const comment = (id: number, body: string | null, user: { id: number; login: string; type: string }, extra: Record<string, unknown> = {}) =>
  commentFact(
    commentSchema.parse({
      id,
      node_id: `IC_${id}`,
      html_url: `https://github.com/acme/project/issues/3#issuecomment-${id}`,
      user,
      body,
      created_at: at,
      updated_at: at,
      ...extra,
    }),
    1,
  );
const owner = { id: 1, login: 'Sanmoo', type: 'User' };
const visitor = { id: 9, login: 'visitor', type: 'User' };
const bot = { id: 7, login: 'factory-app[bot]', type: 'Bot' };
const otherBot = { id: 8, login: 'other[bot]', type: 'Bot' };

test('a comment is a fact with its author, association and whether this App’s bot performed it', () => {
  assert.deepEqual(comment(40, 'owner text', owner, { author_association: 'OWNER' }), {
    commentId: 40,
    nodeId: 'IC_40',
    url: 'https://github.com/acme/project/issues/3#issuecomment-40',
    author: owner,
    body: 'owner text',
    createdAt: at,
    updatedAt: at,
    viaApp: null,
    authorAssociation: 'OWNER',
    ownApp: false,
  });
  assert.deepEqual(
    [
      comment(41, null, visitor),
      comment(42, 'verdict', bot, { performed_via_github_app: { id: 1 } }),
      comment(43, 'other app', otherBot, { performed_via_github_app: { id: 99 } }),
      comment(44, 'via app as user', visitor, { performed_via_github_app: { id: 1 } }),
    ].map(fact => [fact.commentId, fact.body, fact.authorAssociation, fact.viaApp, fact.ownApp]),
    [
      [41, '', 'NONE', null, false],
      [42, 'verdict', 'NONE', 1, true],
      [43, 'other app', 'NONE', 99, false],
      [44, 'via app as user', 'NONE', 1, false],
    ],
    'a person acting through this App’s id is not the Factory’s bot',
  );
});

test('only this App’s bot comments whose first line is the marker are its own marked comments', () => {
  const marker = '<!-- software-factory:question:0b9c6a52-3d3e-4c8f-9a51-2f7d1e0c4a11 -->';
  const list = [
    comment(10, `${marker}\nfake`, visitor),
    comment(11, `${marker}\nother app`, otherBot, { performed_via_github_app: { id: 99 } }),
    comment(12, `${marker}\nWhich file?`, bot, { performed_via_github_app: { id: 1 } }),
    comment(13, `quote ${marker}\n`, bot, { performed_via_github_app: { id: 1 } }),
    comment(14, marker, bot, { performed_via_github_app: { id: 1 } }),
    comment(15, `${marker}\nperson`, visitor, { performed_via_github_app: { id: 1 } }),
  ];
  assert.deepEqual(
    ownMarked(list, marker, 1).map(item => item.commentId),
    [12],
  );
  assert.deepEqual(
    ownMarked(list, marker, 99).map(item => item.commentId),
    [11],
    'each App only owns what it performed',
  );
});

test('the comments after a cursor, and the cursor that follows them', () => {
  const list = [{ commentId: 30 }, { commentId: 31 }];
  assert.deepEqual(commentsAfter(list, null), { comments: list, cursor: 31 });
  assert.deepEqual(commentsAfter(list, 30), { comments: [{ commentId: 31 }], cursor: 31 });
  assert.deepEqual(commentsAfter(list, 31), { comments: [], cursor: 31 });
  assert.deepEqual(commentsAfter(list, 40), { comments: [], cursor: 40 }, 'the cursor never goes back');
  assert.deepEqual(commentsAfter([], null), { comments: [], cursor: null });
  assert.deepEqual(commentsAfter([], 12), { comments: [], cursor: 12 });
});

const human = { id: 9, login: 'human', type: 'User' };
const own = { appId: 1, botId: 41898282 };
const appBot = { id: 41898282, login: 'factory-app[bot]', type: 'Bot' };

test('a timeline change is the App’s own only when its bot made it, through this App or unnamed', () => {
  const read = timelineEvents(
    [
      { id: 11, event: 'labeled', label: { name: 'wontfix' }, created_at: at, actor: null, performed_via_github_app: null },
      { id: 12, event: 'closed', created_at: at, actor: human, performed_via_github_app: null },
      { id: 13, event: 'reopened', created_at: at, actor: human, performed_via_github_app: { id: 1 } },
      { id: 14, event: 'unlabeled', label: { name: 'needs-triage' }, created_at: at, actor: appBot, performed_via_github_app: null },
      { id: 15, event: 'labeled', label: { name: 'bug' }, created_at: at, actor: appBot, performed_via_github_app: { id: 1 } },
      { id: 16, event: 'closed', created_at: at, actor: { ...appBot, id: 5 }, performed_via_github_app: { id: 99 } },
      { event: 'commented', body: 'skipped unread' },
    ],
    own,
  );
  assert.ok(read);
  assert.deepEqual(
    read.events.map(event => [event.eventId, event.action, event.label, event.actor?.login ?? null, event.viaApp, event.ownApp]),
    [
      ['11', 'added', 'wontfix', null, null, false],
      ['14', 'removed', 'needs-triage', 'factory-app[bot]', null, true],
      ['15', 'added', 'bug', 'factory-app[bot]', 1, true],
    ],
  );
  assert.deepEqual(
    read.closures.map(event => [event.eventId, event.action, event.at, event.actor?.login, event.ownApp]),
    [
      ['12', 'closed', at, 'human', false],
      ['13', 'reopened', at, 'human', false],
      ['16', 'closed', at, 'factory-app[bot]', false],
    ],
  );
  assert.equal(
    timelineEvents([{ id: 14, event: 'unlabeled', label: { name: 'x' }, created_at: at, actor: appBot }], { appId: 1, botId: null })?.events[0]!.ownApp,
    false,
    'unknown bot id',
  );
});

test('one label or closing entry that cannot be verified fails the whole history, never a shorter one', () => {
  assert.equal(timelineEvents([{ id: 11, event: 'labeled', created_at: at }], own), null);
  assert.equal(timelineEvents([{ id: 12, event: 'closed', created_at: 'yesterday' }], own), null);
  assert.equal(timelineEvents([{ id: 13 }], own), null);
});

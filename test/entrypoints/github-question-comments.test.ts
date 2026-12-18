import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { createIssueTracker, type TicketRef } from '../../src/issue-tracker/index.js';
import { githubWorld, issue, pull, worldScope, type World } from './github-world-fixture.js';

// I-local: real IssueTracker adapter, issuer and gh transport; only gh/GitHub (and the App HTTPS endpoints) are substituted by the
// local world fixture. NOT evidence of the real GitHub boundary (that is the ticket 10 real-run recipe).
async function compose(t: Parameters<typeof githubWorld>[0], world: World) {
  const fixture = await githubWorld(t, world, 'world', { inProcess: true });
  const github = createGitHubAccess({ root: fixture.root, gh: fixture.gh!, appId: 1, privateKeyFile: 'credentials/app.pem' });
  return { ...fixture, tracker: createIssueTracker({ github, scopes: [worldScope] }) };
}
const ticket: TicketRef = {
  tracker: 'github',
  repository: 'acme/project',
  repositoryId: 3,
  issueId: 7003,
  nodeId: 'I_node3',
  number: 3,
  url: 'https://github.com/acme/project/issues/3',
};
const qid = '0b9c6a52-3d3e-4c8f-9a51-2f7d1e0c4a11';
const effect = { effectId: '5f0c0e2e-0000-4000-8000-000000000001', questionId: qid };

test('AC2: postComment publishes ONE issue comment with the stable marker under a reduced issues:write grant; findQuestion discovers only it', async t => {
  const world = await compose(t, {
    issues: [issue(3)],
    pulls: [],
    comments: [
      // A human quoting the marker and a comment of another App are never candidates.
      { id: 10, issue: 3, body: `<!-- software-factory:question:${qid} -->\nfake`, user: { id: 9, login: 'human', type: 'User' } },
      {
        id: 11,
        issue: 3,
        body: `<!-- software-factory:question:${qid} -->\nother app`,
        user: { id: 8, login: 'other[bot]', type: 'Bot' },
        performed_via_github_app: { id: 99 },
      },
    ],
  });
  const before = await world.tracker.findQuestion(ticket, qid);
  assert.deepEqual(before.kind === 'observed' ? [before.completeness, before.candidates] : before, ['complete', []]);
  const result = await world.tracker.postComment(ticket, { kind: 'question', questionId: qid, body: 'Which file?' }, effect);
  assert.equal(result.kind, 'published');
  if (result.kind !== 'published') return;
  assert.match(result.url, /^https:\/\/github\.com\/acme\/project\/issues\/3#issuecomment-\d+$/);
  const trace = await world.trace();
  const posts = trace.filter(entry => entry.method === 'POST' && entry.endpoint.includes('/comments'));
  assert.equal(posts.length, 1);
  assert.equal(posts[0]!.body, `<!-- software-factory:question:${qid} -->\nWhich file?`);
  assert.deepEqual(trace.find(entry => entry.endpoint.includes('access_tokens') && entry.permissions?.issues === 'write')?.permissions, {
    metadata: 'read',
    issues: 'write',
  });
  assert.ok(
    trace.every(entry => entry.method !== 'POST' || entry.endpoint.includes('access_tokens') || entry.endpoint === '/repos/acme/project/issues/3/comments'),
    'no other write: no label, assignee or state change',
  );
  // Review 8: the single-use question-publish token is revoked right after its POST, and the outcome is reported.
  assert.equal(result.revocation, 'revoked');
  const deletes = trace.filter(entry => entry.method === 'DELETE');
  assert.deepEqual(
    deletes.map(entry => entry.endpoint),
    ['/installation/token'],
  );
  assert.ok(trace.indexOf(deletes[0]!) > trace.indexOf(posts[0]!), 'revoked after the POST');
  const after = await world.tracker.findQuestion(ticket, qid);
  assert.deepEqual(after.kind === 'observed' ? after.candidates.map(item => item.commentId) : after, [result.commentId]);
  assert.doesNotMatch(JSON.stringify(result), /synthetic-installation-secret/);
  // The same comments as facts, and as inputs after a cursor; a repository that is not configured is never read.
  const facts = await world.tracker.readTicketComments!(ticket);
  assert.deepEqual(facts.kind === 'observed' && facts.comments.map(comment => [comment.commentId, comment.ownApp]), [
    [10, false],
    [11, false],
    [result.commentId, true],
  ]);
  const inputs = await world.tracker.readInputs(ticket, 10);
  assert.deepEqual(inputs.kind === 'observed' && [inputs.comments.map(comment => comment.commentId), inputs.cursor], [
    [11, result.commentId],
    result.commentId,
  ]);
  const foreign = { ...ticket, repository: 'other/repo' };
  for (const read of [await world.tracker.readInputs(foreign, null), await world.tracker.readTicketComments!(foreign)])
    assert.equal(read.kind === 'unavailable' ? read.code : '', 'REPOSITORY_NOT_CONFIGURED');
  const reads = (await world.trace()).slice(trace.length);
  assert.ok(
    reads.every(entry => entry.method === 'GET' || entry.endpoint.includes('access_tokens') || entry.endpoint === '/installation/token'),
    'the reads never write',
  );
});

test('AC2: a 5xx after the write is UNKNOWN (the comment may exist), a 4xx is a known failure; neither is retried by the adapter', async t => {
  const ambiguous = await compose(t, { issues: [issue(3)], pulls: [], postFault: { status: 502, created: true } });
  const unknown = await ambiguous.tracker.postComment(ticket, { kind: 'question', questionId: qid, body: 'Q' }, effect);
  assert.equal(unknown.kind, 'unknown');
  assert.equal((await ambiguous.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/comments')).length, 1, 'no automatic retry');
  const found = await ambiguous.tracker.findQuestion(ticket, qid);
  assert.equal(found.kind === 'observed' ? found.candidates.length : -1, 1, 'discovery shows the comment did get created');
  assert.equal(unknown.kind === 'unknown' ? unknown.revocation : undefined, 'revoked', 'revocation is attempted whatever the POST outcome');
  await ambiguous.update(value => {
    value.postFault = { status: 422, created: false };
    value.revokeFault = 403;
  });
  const failed = await ambiguous.tracker.postComment(ticket, { kind: 'question', questionId: qid, body: 'Q' }, effect);
  assert.equal(failed.kind, 'failed');
  assert.equal(failed.kind === 'failed' ? failed.revocation : undefined, 'failed', 'a rejected revocation is reported, never claimed');
  assert.doesNotMatch(JSON.stringify(failed), /synthetic-installation-secret/);
});

test('the comments read as inputs carry the association of their author with the repository as GitHub sends it, NONE when absent', async t => {
  const comments = [
    { id: 20, issue: 3, body: '/factory answer', user: { id: 9, login: 'human', type: 'User' }, author_association: 'COLLABORATOR' },
    { id: 21, issue: 3, body: '/factory answer', user: { id: 10, login: 'someone', type: 'User' } },
  ];
  const world = await compose(t, { issues: [issue(3)], pulls: [], comments });
  const inputs = await world.tracker.readInputs(ticket, null);
  assert.deepEqual(inputs.kind === 'observed' && inputs.comments.map(comment => [comment.commentId, comment.authorAssociation]), [
    [20, 'COLLABORATOR'],
    [21, 'NONE'],
  ]);
});

test('a comment listing beyond the page cap is incomplete (unavailable), never a partial result, an empty search or absence', async t => {
  const comments = Array.from({ length: 12 }, (_, i) => ({ id: 100 + i, issue: 3, body: `c${i}`, user: { id: 9, login: 'human', type: 'User' } }));
  const world = await compose(t, { pageSize: 1, issues: [issue(3)], pulls: [], comments });
  const inputs = await world.tracker.readInputs(ticket, null);
  assert.deepEqual([inputs.kind, inputs.completeness, 'code' in inputs && inputs.code], ['unavailable', 'incomplete', 'INCOMPLETE_GITHUB_QUERY']);
  const pages = (await world.trace()).filter(entry => entry.endpoint.includes('/issues/3/comments')).length;
  assert.ok(pages <= 10, `at most 10 pages per read (${pages})`);
  for (const read of [await world.tracker.findQuestion(ticket, qid), await world.tracker.readTicketComments!(ticket)]) {
    assert.deepEqual([read.kind, read.kind === 'unavailable' && read.completeness], ['unavailable', 'incomplete']);
    assert.equal('candidates' in read || 'comments' in read, false, 'never an empty search or proven absence');
  }
});

test('a Notice is ONE issue comment led by its own marker under a single-use issues:write grant; findNotice discovers only the App’s', async t => {
  const nid = '7d3f2a10-1b2c-4d5e-8f90-a1b2c3d4e5f6';
  const world = await compose(t, {
    issues: [issue(3)],
    pulls: [],
    comments: [{ id: 10, issue: 3, body: `<!-- software-factory:notice:${nid} -->\nquoted`, user: { id: 9, login: 'human', type: 'User' } }],
  });
  const notice = { kind: 'notice' as const, noticeId: nid, body: 'This Work cannot start.' };
  const rejected = [
    await world.tracker.postComment(ticket, notice, { effectId: effect.effectId, noticeId: qid }),
    await world.tracker.postComment(ticket, notice, effect),
    await world.tracker.postComment(ticket, { ...notice, body: `<!-- software-factory:reply:${qid} -->` }, { effectId: effect.effectId, noticeId: nid }),
  ];
  assert.deepEqual(
    rejected.map(item => item.kind === 'failed' && item.code),
    ['INVALID_QUESTION_COMMENT', 'INVALID_QUESTION_COMMENT', 'INVALID_QUESTION_COMMENT'],
    'an uncorrelated effect or a body carrying a marker is rejected locally',
  );

  const result = await world.tracker.postComment(ticket, notice, { effectId: effect.effectId, noticeId: nid });
  assert.equal(result.kind, 'published');
  const trace = await world.trace();
  const posts = trace.filter(entry => entry.method === 'POST' && entry.endpoint.includes('/comments'));
  assert.deepEqual(
    posts.map(entry => [entry.endpoint, entry.body]),
    [['/repos/acme/project/issues/3/comments', `<!-- software-factory:notice:${nid} -->\nThis Work cannot start.`]],
  );
  assert.deepEqual(trace.find(entry => entry.endpoint.includes('access_tokens'))?.permissions, { metadata: 'read', issues: 'write' });
  assert.equal(trace.filter(entry => entry.endpoint === '/installation/token' && entry.method === 'DELETE').length, 1, 'the grant is revoked');
  const found = await world.tracker.findNotice!(ticket, nid);
  assert.deepEqual(found.kind === 'observed' && found.candidates.map(item => item.commentId), [result.kind === 'published' && result.commentId]);
  await assert.rejects(world.tracker.findNotice!(ticket, 'not-an-id'), /INVALID_NOTICE_ID/);
});

test("an Incorporation report is ONE comment led by its marker on the own pull request, or on the Ticket, under the Notice's grant; findReport discovers only the App's", async t => {
  const rid = '3c1e9f0a-4b5d-4e6f-8a7b-9c0d1e2f3a4b';
  const world = await compose(t, {
    issues: [issue(3)],
    pulls: [pull(12)],
    comments: [{ id: 10, issue: 12, body: `<!-- software-factory:report:${rid} -->\nquoted`, user: { id: 9, login: 'human', type: 'User' } }],
  });
  const own = { kind: 'pull-request' as const, repository: 'acme/project', repositoryId: 3, number: 12 };
  const report = { reportId: rid, body: '**Incorporation report**: done.' };
  const rejected = [
    await world.tracker.postReport!(own, report, { effectId: effect.effectId, reportId: qid }),
    await world.tracker.postReport!(own, { ...report, body: `<!-- software-factory:notice:${qid} -->` }, { effectId: effect.effectId, reportId: rid }),
    await world.tracker.postReport!({ ...own, repository: 'acme/other' }, report, { effectId: effect.effectId, reportId: rid }),
  ];
  assert.deepEqual(
    rejected.map(item => item.kind === 'failed' && item.code),
    ['INVALID_REPORT_COMMENT', 'INVALID_REPORT_COMMENT', 'REPOSITORY_NOT_CONFIGURED'],
    'an uncorrelated effect, a body carrying a marker or a repository that is not configured is rejected locally',
  );
  const before = await world.tracker.findReport!(own, rid);
  assert.deepEqual(before.kind === 'observed' ? [before.completeness, before.candidates] : before, ['complete', []], "a human's quote is never a candidate");

  const result = await world.tracker.postReport!(own, report, { effectId: effect.effectId, reportId: rid });
  assert.ok(result.kind === 'published', JSON.stringify(result));
  assert.match(result.url, /^https:\/\/github\.com\/acme\/project\/pull\/12#issuecomment-\d+$/);
  const onTicket = await world.tracker.postReport!({ kind: 'ticket', ticket }, report, { effectId: effect.effectId, reportId: rid });
  assert.ok(onTicket.kind === 'published' && /\/issues\/3#issuecomment-/.test(onTicket.url), JSON.stringify(onTicket));
  const trace = await world.trace();
  assert.deepEqual(
    trace.filter(entry => entry.method === 'POST' && entry.endpoint.includes('/comments')).map(entry => [entry.endpoint, entry.body]),
    [
      ['/repos/acme/project/issues/12/comments', `<!-- software-factory:report:${rid} -->\n**Incorporation report**: done.`],
      ['/repos/acme/project/issues/3/comments', `<!-- software-factory:report:${rid} -->\n**Incorporation report**: done.`],
    ],
  );
  assert.ok(
    trace
      .filter(entry => entry.endpoint.includes('access_tokens') && entry.permissions?.issues === 'write')
      .every(entry => entry.permissions?.pull_requests === undefined),
    'the issues:write grant of a Notice, nothing on pull requests',
  );
  const found = await world.tracker.findReport!(own, rid);
  assert.deepEqual(found.kind === 'observed' && found.candidates.map(item => item.commentId), [result.commentId]);
  await assert.rejects(world.tracker.findReport!(own, 'not-an-id'), /INVALID_REPORT_ID/);
});

test("a Notice on a pull request's conversation is ONE issue comment there, verified by the pull request's URL; findNotice reads that conversation", async t => {
  const nid = '7d3f2a10-1b2c-4d5e-8f90-a1b2c3d4e5f7';
  const world = await compose(t, { issues: [issue(3)], pulls: [pull(4)] });
  const conversation: TicketRef = { ...ticket, issueId: 9004, nodeId: 'PR_node4', number: 4, url: 'https://github.com/acme/project/pull/4' };
  const result = await world.tracker.postComment(
    conversation,
    { kind: 'notice', noticeId: nid, body: 'Push the commit again.' },
    { effectId: effect.effectId, noticeId: nid },
  );
  assert.equal(result.kind, 'published');
  assert.match(result.kind === 'published' ? result.url : '', /^https:\/\/github\.com\/acme\/project\/pull\/4#issuecomment-\d+$/);
  const posts = (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('/comments'));
  assert.deepEqual(
    posts.map(entry => entry.endpoint),
    ['/repos/acme/project/issues/4/comments'],
  );
  const found = await world.tracker.findNotice!(conversation, nid);
  assert.deepEqual(found.kind === 'observed' && found.candidates.map(item => item.commentId), [result.kind === 'published' && result.commentId]);
  // The Ticket's conversation is an issue's: a comment there with a pull request's URL is not its own.
  const onTicket = await world.tracker.findNotice!({ ...conversation, url: 'https://github.com/acme/project/issues/4' }, nid);
  assert.equal(onTicket.kind, 'unavailable');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unavailableTicketAccess, type TicketAccess } from '../../src/control/durable/ticket-access.js';
import { githubTicketAccess } from '../../src/control/durable/ticket-access-github.js';
import { jiraTicketAccess } from '../../src/control/durable/ticket-access-jira.js';
import { comment, githubDoubles, remoteIssue, ticket, type Remote } from './doubles.js';
import { blockedBy, card, jiraDoubles, refOf, type JiraRemote } from './jira-doubles.js';

// The contract of the access to an admitted Ticket: one scenario, run against each implementation over its tracker double, proves that they
// report the same facts the same way. A new implementation adds its world below and runs the same `contract`.

/**
 * One implementation over its tracker double, for a Ticket titled `Fix the login`, with one comment of a developer (`Use the v2 endpoint.`)
 * and blocked by one other Ticket.
 */
type TicketAccessWorld = {
  access: TicketAccess;
  /** The code every read answers when the implementation reads nothing (its client is not composed); absent: it reads the tracker. */
  unread?: string;
  /** The next read of the text, of the comments and of the Dependencies is incomplete. */
  readsFail(): void;
  /** The same Ticket where the client's read is not composed, and the codes of the text and the comments then. */
  withoutClient(): { access: TicketAccess; text: string; comments: string };
};

const textOf = (read: Awaited<ReturnType<TicketAccess['readText']>>) => {
  if (read.kind !== 'observed') return read;
  return read.text.kind === 'issue' ? read.text.issue.title : read.text.content.summary;
};

function contract(name: string, world: () => TicketAccessWorld) {
  test(`${name}: a complete read reports the Ticket's text, its selected comments and its Dependencies`, async () => {
    const w = world();
    if (w.unread) {
      assert.deepEqual(await w.access.readText(), { kind: 'unavailable', code: w.unread });
      assert.deepEqual(await w.access.readComments(), { kind: 'unavailable', code: w.unread });
      const dependencies = await w.access.readDependencies();
      assert.deepEqual([dependencies.completeness, dependencies.problems.map(problem => problem.observedCode)], ['incomplete', [w.unread]]);
      return;
    }
    assert.equal(textOf(await w.access.readText()), 'Fix the login');
    const comments = await w.access.readComments();
    assert.deepEqual(comments.kind === 'observed' && comments.selected.map(item => item.body), ['Use the v2 endpoint.']);
    const dependencies = await w.access.readDependencies();
    assert.deepEqual([dependencies.completeness, dependencies.dependencies.length], ['complete', 1]);
  });

  test(`${name}: an incomplete read is unavailable with the tracker's code, never an empty read`, async () => {
    const w = world();
    w.readsFail();
    const text = await w.access.readText();
    const comments = await w.access.readComments();
    assert.equal(text.kind === 'unavailable' && text.code.length > 0, true);
    assert.equal(comments.kind === 'unavailable' && comments.code.length > 0, true);
    const dependencies = await w.access.readDependencies();
    assert.equal(dependencies.completeness, 'incomplete');
    assert.equal(dependencies.problems.length > 0, true, 'an incomplete observation says why');
  });

  test(`${name}: without the client's read, nothing is read and the read says which client is missing`, async () => {
    const { access, text, comments } = world().withoutClient();
    assert.deepEqual(await access.readText(), { kind: 'unavailable', code: text });
    assert.deepEqual(await access.readComments(), { kind: 'unavailable', code: comments });
  });
}

const githubWorld = (): TicketAccessWorld & { remote: Remote } => {
  const developer = { id: 2, login: 'operator-one', type: 'User' };
  const remote: Remote = {
    issues: [remoteIssue(3, { title: 'Fix the login', body: 'The login fails.', blockedBy: [5] }), remoteIssue(5)],
    pulls: {},
    comments: { 3: [comment('Use the v2 endpoint.', developer), comment('Me too.', { id: 77, login: 'stranger', type: 'User' })] },
  };
  const { tracker } = githubDoubles(remote);
  const { readTicketText: _text, readTicketComments: _comments, ...withoutReads } = tracker;
  return {
    remote,
    access: githubTicketAccess(tracker)(ticket(3)),
    readsFail: () => {
      remote.readFailure = { code: 'GITHUB_QUERY_FAILED' };
      remote.incompleteTicketComments = 1;
      remote.dependencyProblems = { 3: [{ code: 'DEPENDENCY_READ_UNAVAILABLE', observedCode: 'GITHUB_QUERY_FAILED', issueId: 7003, nextStep: 'retry' }] };
    },
    withoutClient: () => ({
      access: githubTicketAccess(withoutReads)(ticket(3)),
      text: 'TICKET_TEXT_NOT_COMPOSED',
      comments: 'TICKET_COMMENTS_NOT_COMPOSED',
    }),
  };
};
contract('GitHub', githubWorld);

const pag = () => card('81017', 'PAG-42', { summary: 'Fix the login', description: 'The login fails.', links: [blockedBy('911', '81018', 'PAG-43')] });
const notComposed = () => ({ access: unavailableTicketAccess(refOf(pag())), text: 'JIRA_TRACKER_NOT_COMPOSED', comments: 'JIRA_TRACKER_NOT_COMPOSED' });

contract('Jira', () => {
  const remote: JiraRemote = { cards: [pag(), card('81018', 'PAG-43')] };
  const doubles = jiraDoubles(remote);
  doubles.write('81017', 'Use the v2 endpoint.', { accountId: 'acc-developer' });
  return {
    access: jiraTicketAccess(doubles.tracker)(refOf(pag())),
    readsFail: () => {
      // The Card is gone from the site: its text and its links cannot be read; the listing of its comments fails.
      remote.cards = remote.cards.filter(item => item.issueId !== '81017');
      (remote.listingFailures ??= []).push({ code: 'JIRA_COMMENTS_INCOMPLETE' });
    },
    withoutClient: notComposed,
  };
});

contract('Jira without its client', () => ({
  access: unavailableTicketAccess(refOf(pag())),
  unread: 'JIRA_TRACKER_NOT_COMPOSED',
  readsFail: () => {},
  withoutClient: notComposed,
}));

test('GitHub: the issue text is bounded and fingerprinted, and only the comments of developers and of the factory are selected', async () => {
  const w = githubWorld();
  const text = await w.access.readText();
  assert.equal(text.kind === 'observed' && text.text.kind, 'issue');
  const issue = text.kind === 'observed' && text.text.kind === 'issue' ? text.text.issue : undefined;
  assert.deepEqual([issue?.title, issue?.body, issue?.truncated, issue?.sha256.length], ['Fix the login', 'The login fails.', false, 64]);
  const comments = await w.access.readComments();
  assert.deepEqual(comments.kind === 'observed' && comments.selected.map(item => [item.author, item.association]), [['operator-one', 'COLLABORATOR']]);
});

test("Jira: the Card's text names the Card as Jira does now, and every comment of the Card is selected", async () => {
  const remote: JiraRemote = { cards: [pag()] };
  const doubles = jiraDoubles(remote);
  doubles.write('81017', 'Use the v2 endpoint.', { accountId: 'acc-developer' });
  doubles.write('81017', 'Me too.', { accountId: 'acc-stranger' });
  remote.cards[0]!.key = 'OPS-7';
  const text = await jiraTicketAccess(doubles.tracker)(refOf(pag())).readText();
  const content = text.kind === 'observed' && text.text.kind === 'card' ? text.text.content : undefined;
  assert.deepEqual([content?.key, content?.summary, content?.description, content?.sha256.length], ['OPS-7', 'Fix the login', 'The login fails.', 64]);
  const comments = await jiraTicketAccess(doubles.tracker)(refOf(pag())).readComments();
  assert.deepEqual(comments.kind === 'observed' && comments.selected.map(item => [item.author, item.body]), [
    ['account acc-developer', 'Use the v2 endpoint.'],
    ['account acc-stranger', 'Me too.'],
  ]);
});

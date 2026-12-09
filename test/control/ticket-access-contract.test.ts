import assert from 'node:assert/strict';
import { test } from 'node:test';
import { unavailableTicketAccess, type AdmittedWork, type AuthorizationConfiguration, type TicketAccess } from '../../src/control/durable/ticket-access.js';
import { githubTicketAccess } from '../../src/control/durable/ticket-access-github.js';
import { jiraTicketAccess } from '../../src/control/durable/ticket-access-jira.js';
import { ticketOf } from '../../src/control/durable/ticket-comments.js';
import { comment, githubDoubles, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { blockedBy, card, jiraDoubles, jiraSource, refOf, relabel, site, type JiraRemote } from './jira-doubles.js';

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
  /** The Work admitted from the Ticket and the configuration in force, where the Ticket carries its admission label. */
  admitted: AdmittedWork;
  configuration: AuthorizationConfiguration;
  /** The admission label leaves the Ticket. */
  withdrawLabel(): void;
  /** The configuration without the Ticket's source, and the code that says so. */
  unconfigured: { configuration: AuthorizationConfiguration; code: string };
  /** The Ticket moves away from its source (a Card to another project), and the code that says so; absent: a tracker without the move. */
  moveAway?(): string;
};

const textOf = (read: Awaited<ReturnType<TicketAccess['readText']>>) => {
  if (read.kind !== 'observed') return read;
  return read.text.kind === 'issue' ? read.text.issue.title : read.text.content.summary;
};

/** What a confirmation concludes, apart from how the tracker names the Ticket now. */
const concluded = async (confirmation: ReturnType<TicketAccess['confirmAuthorization']>) => {
  const { presentation: _presentation, ...rest } = await confirmation;
  return rest;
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

  test(`${name}: the authorization of a Ticket with its admission label is confirmed, and its withdrawal says why`, async () => {
    const w = world();
    const confirmed = await concluded(w.access.confirmAuthorization(w.admitted, w.configuration));
    if (w.unread) {
      assert.deepEqual(confirmed, { kind: 'unknown', code: w.unread, reasons: [w.unread] });
      return;
    }
    assert.equal(confirmed.kind, 'authorized');
    w.withdrawLabel();
    assert.deepEqual(await concluded(w.access.confirmAuthorization(w.admitted, w.configuration)), {
      kind: 'withdrawn',
      codes: ['LABEL_NOT_PRESENT'],
      reasons: ['LABEL_NOT_PRESENT'],
    });
  });

  test(`${name}: a source no longer configured, a Ticket moved away or a read that fails concludes nothing`, async () => {
    const w = world();
    const unknown = w.unread ?? w.unconfigured.code;
    assert.deepEqual(await concluded(w.access.confirmAuthorization(w.admitted, w.unconfigured.configuration)), {
      kind: 'unknown',
      code: unknown,
      reasons: [unknown],
    });
    if (w.moveAway) {
      const code = w.moveAway();
      assert.deepEqual(await concluded(w.access.confirmAuthorization(w.admitted, w.configuration)), {
        kind: 'unknown',
        code: w.unread ?? code,
        reasons: [w.unread ?? code],
      });
    }
    w.readsFail();
    const failed = await w.access.confirmAuthorization(w.admitted, w.configuration);
    assert.equal(failed.kind === 'unknown' && failed.code.length > 0, true);
  });

  test(`${name}: the admission label is read on the Ticket and taken off it; an incomplete read sees nothing`, async () => {
    const w = world();
    const label = w.admitted.authorization.basis.label.name;
    if (w.unread) {
      assert.deepEqual(await w.access.readAdmissionLabel(label), { kind: 'unavailable', code: w.unread });
      assert.deepEqual(await w.access.removeAdmissionLabel(label, 'w-7'), { kind: 'unavailable', code: w.unread }, 'nothing is written');
      return;
    }
    assert.deepEqual(await w.access.readAdmissionLabel(label), { kind: 'observed', present: true });
    assert.equal((await w.access.removeAdmissionLabel(label, 'w-7')).kind, 'accepted');
    assert.deepEqual(await w.access.readAdmissionLabel(label), { kind: 'observed', present: false });
    w.readsFail();
    assert.equal((await w.access.readAdmissionLabel(label)).kind, 'unavailable');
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
    admitted: githubWork,
    configuration: { repositories: [scope], sources: [] },
    withdrawLabel: () => {
      remote.issues[0]!.labels = [];
    },
    unconfigured: { configuration: { repositories: [], sources: [] }, code: 'REPOSITORY_NOT_CONFIGURED' },
  };
};
contract('GitHub', githubWorld);

const evidence = { state: 'authorized', observedAt: '2026-12-01T00:00:00.000Z', tracking: 'label' } as const;
const githubWork: AdmittedWork = {
  repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
  authorization: {
    ...evidence,
    source: 'github-rest',
    basis: { repositoryConfigured: true, issueState: 'open', label: { id: 55, name: 'ready-for-agent' } },
    publication: { observedAt: evidence.observedAt, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
  },
};
const jiraWork: AdmittedWork = {
  repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
  authorization: {
    ...evidence,
    source: 'jira-rest',
    basis: {
      sourceConfigured: true,
      siteId: site.siteId,
      projectId: '10010',
      label: { name: 'factory-ready' },
      route: { componentIds: ['10022'], repository: 'acme/project' },
    },
  },
};
const jiraConfiguration: AuthorizationConfiguration = { repositories: [scope], sources: [jiraSource()] };
const jiraUnconfigured = { configuration: { repositories: [scope], sources: [] }, code: 'JIRA_SOURCE_NOT_CONFIGURED' };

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
    admitted: jiraWork,
    configuration: jiraConfiguration,
    withdrawLabel: () => relabel(remote.cards[0]!, { remove: ['factory-ready'] }),
    unconfigured: jiraUnconfigured,
    moveAway: () => {
      remote.cards[0]!.projectId = '20020';
      return 'JIRA_PROJECT_CHANGED';
    },
  };
});

contract('Jira without its client', () => ({
  access: unavailableTicketAccess(refOf(pag())),
  unread: 'JIRA_TRACKER_NOT_COMPOSED',
  readsFail: () => {},
  withoutClient: notComposed,
  admitted: jiraWork,
  configuration: jiraConfiguration,
  withdrawLabel: () => {},
  unconfigured: jiraUnconfigured,
  moveAway: () => 'JIRA_TRACKER_NOT_COMPOSED',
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

test('Jira: the confirmation of the authorization names the Card as Jira does now; a GitHub issue names nothing', async () => {
  const remote: JiraRemote = { cards: [pag()] };
  const doubles = jiraDoubles(remote);
  remote.cards[0]!.key = 'OPS-7';
  const card = await jiraTicketAccess(doubles.tracker)(refOf(pag())).confirmAuthorization(jiraWork, jiraConfiguration);
  assert.deepEqual(card.presentation && [card.presentation.key, card.presentation.url], ['OPS-7', `${site.url}/browse/OPS-7`]);
  const issue = await githubWorld().access.confirmAuthorization(githubWork, { repositories: [scope], sources: [] });
  assert.equal(issue.presentation, undefined);
});

test('GitHub: a refusal keeps every reason the read produced, while only the confirmed ones withdraw', async () => {
  const w = githubWorld();
  Object.assign(w.remote.issues[0]!, { pullRequest: true, labels: [] });
  assert.deepEqual(await concluded(w.access.confirmAuthorization(githubWork, { repositories: [scope], sources: [] })), {
    kind: 'withdrawn',
    codes: ['LABEL_NOT_PRESENT'],
    reasons: ['TICKET_IS_PULL_REQUEST', 'LABEL_NOT_PRESENT'],
  });
});

test('GitHub: the admission label is read whatever its case', async () => {
  const w = githubWorld();
  assert.deepEqual(await w.access.readAdmissionLabel('Ready-For-Agent'), { kind: 'observed', present: true });
});

test("Jira: the admission label leaves the Card by the Jira client's removal, marked by the Work", async () => {
  const remote: JiraRemote = { cards: [pag()] };
  const doubles = jiraDoubles(remote);
  await jiraTicketAccess(doubles.tracker)(refOf(pag())).removeAdmissionLabel('factory-ready', 'w-7');
  assert.deepEqual(
    doubles.calls.filter(call => call.method === 'writeTriage').map(call => (call.args as { write: unknown }).write),
    [{ kind: 'edit', mark: 'software-factory:label-exit:w-7', addLabels: [], removeLabels: ['factory-ready'], addComponents: [] }],
  );
});

test("a Card whose text does not read as a Card's never starts an Execution", async () => {
  const github = githubWorld().access;
  const card = jiraTicketAccess(jiraDoubles({ cards: [pag()] }).tracker)(refOf(pag()));
  const access = { ...card, readText: github.readText };
  assert.deepEqual(await ticketOf(() => access, { ticket: refOf(pag()), execution: null, previousExecutions: [] }), {
    kind: 'unavailable',
    reasons: ['TICKET_CONTENT_UNAVAILABLE'],
  });
});

test("a Dependency read that throws is an observation that read nothing, from the Ticket's tracker", async () => {
  const thrown = () => {
    throw new Error('boom');
  };
  const github = githubDoubles({ issues: [remoteIssue(3)], pulls: {} }).tracker;
  const jira = jiraDoubles({ cards: [pag()] }).tracker;
  for (const [access, source] of [
    [githubTicketAccess({ ...github, readDependencies: thrown })(ticket(3)), 'github-rest'],
    [jiraTicketAccess({ ...jira, readDependencies: thrown })(refOf(pag())), 'jira-rest'],
  ] as const) {
    const observation = await access.readDependencies();
    assert.deepEqual(
      [observation.source, observation.completeness, observation.problems.map(problem => problem.observedCode)],
      [source, 'incomplete', ['POLLING_QUERY_FAILED']],
    );
  }
});

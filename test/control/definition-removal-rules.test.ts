import assert from 'node:assert/strict';
import { test } from 'node:test';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';
import {
  definitionRemovalChange,
  definitionRemovalImpeded,
  repositoryRemovedImpediment,
  ticketSourceRemovedImpediment,
  type ServedByDefinition,
} from '../../src/control/rules/definition-removal.js';
import type { TicketSource, WorkView } from '../../src/control/types.js';

// Pure rule of a Work the Factory definition in force no longer serves — by its repository, or by the Ticket source it was admitted from: the
// Impediment the Operator resolves, its lift, and the next step that names the two exits (the flows cover the Control's decisions on it).
const at = '2026-12-14T10:00:00.000Z';
const githubTicket = { tracker: 'github' as const, repository: 'acme/project', repositoryId: 3, issueId: 11, nodeId: 'n-11', number: 11, url: '' };
const jiraTicket = { tracker: 'jira' as const, siteId: 'site-A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
const githubAuthorization = {
  source: 'github-rest' as const,
  basis: { repositoryConfigured: true as const, issueState: 'open' as const, label: { id: 1, name: 'ready-for-agent' } },
  publication: { observedAt: at, completeness: 'complete' as const, associatedPullRequests: 0 as const, limitations: [] },
  state: 'authorized' as const,
  observedAt: at,
  tracking: 'acme/project#11',
};
const jiraAuthorization = {
  source: 'jira-rest' as const,
  basis: {
    sourceConfigured: true as const,
    siteId: 'site-A',
    projectId: '10010',
    label: { name: 'factory-ready' },
    route: { componentIds: ['10022'], repository: 'acme/project' },
  },
  state: 'authorized' as const,
  observedAt: at,
  tracking: 'PAG-42',
};
const work = (overrides: Partial<WorkView> = {}) =>
  ({
    work_id: 'w-1',
    result: 'open',
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    ticket: githubTicket,
    authorization: githubAuthorization,
    impediments: [],
    ...overrides,
  }) as unknown as WorkView;
const jiraWork = (overrides: Partial<WorkView> = {}) => work({ ticket: jiraTicket, authorization: jiraAuthorization, ...overrides });
const otherImpediment = (code: string) => ({ code, scope: 'work' as const, owner: impedimentOwner(code), nextStep: '' });
const githubSource = (repository = 'acme/project'): TicketSource => ({ tracker: 'github', repository, discover: true });
const jiraSource = (projectId = '10010'): TicketSource => ({
  tracker: 'jira',
  siteId: 'site-A',
  url: 'https://equipe.atlassian.net',
  projectId,
  label: 'factory-ready',
  discover: true,
  routes: [{ componentId: '10022', repository: 'acme/project' }],
});
const definition = (ticketSources: TicketSource[], repositories = ['acme/project']): ServedByDefinition & { at: string } => ({
  repositories,
  ticketSources,
  at,
});
const nothing = { add: [], remove: [], events: [] };
const changeOf = (work: Parameters<typeof definitionRemovalChange>[0], servedBy: ServedByDefinition & { at: string }) => {
  const change = definitionRemovalChange(work, servedBy);
  return change ?? { add: [], remove: [], events: [] };
};

test('the Impediment of a removed Ticket source has a stable code, belongs to the Operator and names the two exits', () => {
  const change = changeOf(work(), definition([githubSource('acme/other')]));
  assert.equal(ticketSourceRemovedImpediment, 'TICKET_SOURCE_REMOVED_FROM_DEFINITION');
  const added = change.add[0]!;
  assert.deepEqual([added.code, added.owner, added.scope, added.since], [ticketSourceRemovedImpediment, 'operator', 'work', at]);
  assert.match(added.nextStep, /acme\/project/, 'the next step names the source the Work lost');
  assert.match(added.nextStep, /`ticketSources`/, 'the exit is the definition that lists the sources');
  assert.match(added.nextStep, /`factory cancel w-1`/, 'the other exit is the installation');
  assert.deepEqual(change.remove, []);
  assert.deepEqual(change.events, [{ event: 'ticket-source-removed', detail: 'acme/project' }]);
  assert.notEqual(changeOf(work(), definition([githubSource('acme/other')])), null, 'a change is due');
});

test('a Jira Work loses its own source: the site and the project recorded at admission are what the definition must still serve', () => {
  const gone = changeOf(jiraWork(), definition([jiraSource('10099')]));
  assert.deepEqual([gone.add.map(item => item.code), gone.events.map(item => item.event)], [[ticketSourceRemovedImpediment], ['ticket-source-removed']]);
  assert.match(gone.add[0]!.nextStep, /10010/, 'the next step names the Jira project');
  assert.match(gone.add[0]!.nextStep, /site-A/, 'the next step names the Jira site');
  assert.doesNotMatch(
    gone.add[0]!.nextStep,
    /still one of its `repositories`/,
    'the Impediment of the source never claims the repository is served: a Jira source leaves with the repository it routes to',
  );
  assert.deepEqual(changeOf(jiraWork(), definition([jiraSource()])), nothing, 'the project it recorded is still served');
  const githubOnly = changeOf(jiraWork(), definition([githubSource()]));
  assert.deepEqual(
    githubOnly.add.map(item => item.code),
    [ticketSourceRemovedImpediment],
    'a GitHub source never serves a Jira Card',
  );
});

test('a Jira Work admitted before its project was recorded is given no Impediment: nothing to compare, nothing invented', () => {
  assert.deepEqual(changeOf(jiraWork({ authorization: githubAuthorization }), definition([])), nothing);
});

test('the Impediment stays while the removal lasts, and a source that comes back lifts it', () => {
  const holds = work({ impediments: [otherImpediment(ticketSourceRemovedImpediment)] });
  assert.deepEqual(changeOf(holds, definition([githubSource('acme/other')])), nothing);
  assert.deepEqual(changeOf(holds, definition([githubSource()])), {
    add: [],
    remove: [ticketSourceRemovedImpediment],
    events: [{ event: 'ticket-source-restored', detail: 'acme/project' }],
  });
});

test('every Ticket source and every executable repository is matched whatever its case, as the definition names it', () => {
  assert.deepEqual(changeOf(work(), definition([githubSource('ACME/Project')])), nothing, 'a source, whatever its case');
  const kept = changeOf(work(), definition([githubSource('acme/other')], ['ACME/Project']));
  assert.deepEqual([kept.remove, kept.events.map(item => item.event)], [[], ['ticket-source-removed']], 'the repository is still served, whatever its case');
});

test('a repository the definition still serves carries the source removal alone; a repository it took away carries its own', () => {
  const both = changeOf(work(), definition([], ['acme/other']));
  assert.deepEqual(
    both.add.map(item => item.code),
    [repositoryRemovedImpediment],
    'with the repository out the source has no cause of its own',
  );
  assert.deepEqual(
    both.events.map(item => item.event),
    ['repository-removed'],
  );
});

test('the Impediment of a removed repository keeps its own code and next step, under `repositories`', () => {
  const added = changeOf(work(), definition([githubSource()], ['acme/other'])).add[0]!;
  assert.equal(repositoryRemovedImpediment, 'REPOSITORY_REMOVED_FROM_DEFINITION');
  assert.deepEqual([added.code, added.owner, added.scope, added.since], [repositoryRemovedImpediment, 'operator', 'work', at]);
  assert.match(added.nextStep, /acme\/project/);
  assert.match(added.nextStep, /`repositories`/);
  assert.match(added.nextStep, /`factory cancel w-1`/);
  assert.match(added.nextStep, /`dependencyRepositories`/, 'moving the repository there counts as removed');
});

test('lifting one cause leaves the other and every other Impediment of the Work in place', () => {
  const waiting = work({
    impediments: [otherImpediment('QUESTION_PENDING'), otherImpediment(ticketSourceRemovedImpediment), otherImpediment(repositoryRemovedImpediment)],
  });
  assert.deepEqual(changeOf(waiting, definition([githubSource('acme/other')], ['acme/project'])), {
    add: [],
    remove: [repositoryRemovedImpediment],
    events: [{ event: 'repository-restored', detail: 'acme/project' }],
  });
  const both = changeOf(waiting, definition([githubSource('acme/other')], ['acme/other']));
  assert.deepEqual([both.add.map(item => item.code), both.remove], [[], []], 'a Work stopped by the Operator for another reason is not disturbed');
});

test('the Impediment of a removal is the one condition the reads of that Work ask about', () => {
  assert.equal(definitionRemovalImpeded(work({ impediments: [otherImpediment(ticketSourceRemovedImpediment)] })), true);
  assert.equal(definitionRemovalImpeded(work({ impediments: [otherImpediment(repositoryRemovedImpediment)] })), true);
  assert.equal(definitionRemovalImpeded(work()), false);
  assert.equal(definitionRemovalImpeded(work({ impediments: [otherImpediment('QUESTION_PENDING')] })), false, 'another Impediment is not that one');
});

test('a Work that is no longer open neither receives nor keeps the Impediment', () => {
  for (const result of ['cancelled', 'delivered', 'closed-unmerged'] as const) {
    assert.deepEqual(changeOf(work({ result }), definition([])), nothing, result);
    assert.deepEqual(
      changeOf(work({ result, impediments: [otherImpediment(ticketSourceRemovedImpediment)] }), definition([])),
      { add: [], remove: [ticketSourceRemovedImpediment], events: [{ event: 'ticket-source-restored', detail: 'acme/project' }] },
      result,
    );
  }
});

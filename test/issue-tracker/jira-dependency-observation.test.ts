// Pure mapping of a Card's visible links and its blockers' status categories to the neutral observation of its direct Dependencies, and the
// link direction rule behind it (catalogue, direction, the operator's indications). No request.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockerDirection, jiraDependencyObservation, unreadCardObservation, type LinkDirection } from '../../src/issue-tracker/jira-dependencies.js';
import type { JiraBlocker, JiraBlockersObservation, JiraTicketRef } from '../../src/issue-tracker/jira-types.js';

const root: JiraTicketRef = { tracker: 'jira', siteId: 'site A', issueId: '81017', key: 'PAG-42', url: 'https://equipe.atlassian.net/browse/PAG-42' };
const at = '2026-12-05T00:00:00.000Z';
const observed = (blockers: JiraBlocker[]): JiraBlockersObservation => ({
  kind: 'observed',
  source: 'jira-rest',
  observedAt: at,
  root,
  coverage: 'visible',
  blockers,
  limitations: [],
});
const unavailable = (code: string, waitSeconds?: number): JiraBlockersObservation => ({
  kind: 'unavailable',
  source: 'jira-rest',
  observedAt: at,
  siteId: root.siteId,
  completeness: 'incomplete',
  code,
  ...(waitSeconds === undefined ? {} : { waitSeconds }),
  nextStep: 'Read again.',
});
const blocker = (issueId: string, key: string): LinkDirection => ({ kind: 'blocker', issueId, key });
const ops9 = { ticket: 'jira:site:site%20A:issue:70202', url: 'https://equipe.atlassian.net/browse/OPS-9', label: 'OPS-9' };
const summary = (input: Parameters<typeof jiraDependencyObservation>[0]) => {
  const observation = jiraDependencyObservation(input);
  return {
    completeness: observation.completeness,
    dependencies: observation.dependencies,
    problems: observation.problems.map(item => [item.code, item.cause]),
  };
};

test('a blocker in the Done category is Done; any other category is not; each is named by its index key, key and browse URL', () => {
  assert.deepEqual(
    summary({
      root,
      links: [blocker('70202', 'OPS-9'), blocker('70203', 'OPS-10'), blocker('70204', 'OPS-11'), { kind: 'not-blocker' }],
      blockers: observed([
        { issueId: '70202', key: 'OPS-9', statusCategory: 'done' },
        { issueId: '70203', key: 'OPS-10', statusCategory: 'indeterminate' },
        { issueId: '70204', key: 'OPS-11', statusCategory: 'undefined' },
      ]),
    }),
    {
      completeness: 'complete',
      dependencies: [
        { ...ops9, done: true },
        { ticket: 'jira:site:site%20A:issue:70203', url: 'https://equipe.atlassian.net/browse/OPS-10', label: 'OPS-10', done: false },
        { ticket: 'jira:site:site%20A:issue:70204', url: 'https://equipe.atlassian.net/browse/OPS-11', label: 'OPS-11', done: false },
      ],
      problems: [],
    },
  );
});

test('an unreadable status leaves each linked blocker unknown, never Done, and the read problem carries the wait Jira asked for', () => {
  const observation = jiraDependencyObservation({
    root,
    links: [blocker('70202', 'OPS-9'), blocker('70202', 'OPS-9')],
    blockers: unavailable('JIRA_RATE_LIMITED', 60),
  });
  assert.deepEqual(observation.dependencies, [{ ...ops9, done: null }], 'one Dependency per neighbour');
  assert.deepEqual(
    observation.problems.map(({ nextStep: _nextStep, ...problem }) => problem),
    [{ code: 'JIRA_BLOCKERS_UNVERIFIABLE', cause: 'read', observedCode: 'JIRA_RATE_LIMITED', waitSeconds: 60 }],
  );
  assert.equal(observation.completeness, 'incomplete');
});

test("a custom link type without indication is the operator's; an ambiguous direction is the developer's; an inconsistent link is a read", () => {
  const needs = (code: 'JIRA_LINK_TYPE_CUSTOM' | 'JIRA_LINK_DIRECTION_AMBIGUOUS', typeId: string): LinkDirection => ({
    kind: 'needs-operator',
    code,
    linkId: '811',
    typeId,
  });
  const observation = jiraDependencyObservation({
    root,
    links: [needs('JIRA_LINK_TYPE_CUSTOM', '10500'), needs('JIRA_LINK_DIRECTION_AMBIGUOUS', '10000')],
    blockers: observed([]),
  });
  assert.deepEqual(
    observation.problems.map(item => [item.code, item.cause]),
    [
      ['JIRA_LINK_TYPE_CUSTOM', 'link-type'],
      ['JIRA_LINK_DIRECTION_AMBIGUOUS', 'link-direction'],
    ],
  );
  assert.match(observation.problems[0]!.nextStep, /linkTypes.*10500/);
  assert.match(observation.problems[1]!.nextStep, /10000/);
  assert.equal(observation.completeness, 'complete', 'the links were read: only a person can resolve them');
  assert.deepEqual(summary({ root, links: [{ kind: 'unverifiable', code: 'JIRA_LINK_TYPE_INCONSISTENT', linkId: '811' }], blockers: observed([]) }), {
    completeness: 'incomplete',
    dependencies: [],
    problems: [['JIRA_LINK_TYPE_INCONSISTENT', 'read']],
  });
});

test('an unread Card concludes nothing: one read problem with the code and wait of the failed read', () => {
  const observation = unreadCardObservation(root, { ...(unavailable('JIRA_TIMEOUT', 30) as Extract<JiraBlockersObservation, { kind: 'unavailable' }>) });
  assert.deepEqual([observation.source, observation.completeness, observation.dependencies, observation.root], ['jira-rest', 'incomplete', [], undefined]);
  assert.deepEqual(
    observation.problems.map(({ nextStep: _nextStep, ...problem }) => problem),
    [{ code: 'JIRA_TICKET_UNVERIFIABLE', cause: 'read', url: root.url, observedCode: 'JIRA_TIMEOUT', waitSeconds: 30 }],
  );
});

test('the observation names the Card as Jira does now, for its presentation', () => {
  const renamed = { ...root, key: 'FIN-18', url: 'https://equipe.atlassian.net/browse/FIN-18' };
  assert.deepEqual(jiraDependencyObservation({ root: renamed, links: [], blockers: observed([]) }).root, { label: 'FIN-18', url: renamed.url });
});

const blocks = { id: '10000', name: 'Blocks', inward: 'is blocked by', outward: 'blocks' };
const relates = { id: '10003', name: 'Relates', inward: 'relates to', outward: 'relates to' };
const catalogue = [blocks, relates, { id: '10001', name: 'Cloners', inward: 'is cloned by', outward: 'clones' }];
const link = (type: typeof blocks, end: 'inward' | 'outward') => ({ linkId: '811', type, end, issue: { issueId: '70202', key: 'OPS-9' } });

test('the Blocks type and its direction come from the site catalogue: only the inward "is blocked by" neighbour blocks the root', () => {
  assert.deepEqual(blockerDirection({ catalogue, link: link(blocks, 'inward') }), { kind: 'blocker', issueId: '70202', key: 'OPS-9' });
  assert.deepEqual(blockerDirection({ catalogue, link: link(blocks, 'outward') }), { kind: 'not-blocker' }, 'the root blocks the neighbour: not a blocker');
  assert.deepEqual(blockerDirection({ catalogue, link: link(relates, 'inward') }), { kind: 'not-blocker' });
});

test('a custom type or an ambiguous direction needs the operator; a link that disagrees with the catalogue is unverifiable', () => {
  const custom = { id: '10200', name: 'Depends', inward: 'depends on', outward: 'is depended on by' };
  assert.equal(blockerDirection({ catalogue: [...catalogue, custom], link: link(custom, 'inward') }).kind, 'needs-operator');
  const swapped = { ...blocks, inward: 'blocks', outward: 'is blocked by' };
  const edited = blockerDirection({ catalogue: [swapped, relates], link: link(swapped, 'inward') });
  assert.equal(edited.kind === 'needs-operator' && edited.code, 'JIRA_LINK_DIRECTION_AMBIGUOUS', 'edited Blocks labels: direction is not assumed');
  const twice = { ...blocks, id: '10300' };
  assert.equal(blockerDirection({ catalogue: [...catalogue, twice], link: link(blocks, 'inward') }).kind, 'needs-operator', 'two Blocks types');
  assert.equal(blockerDirection({ catalogue: [relates], link: link(blocks, 'inward') }).kind, 'unverifiable', 'type absent from the catalogue');
  assert.equal(blockerDirection({ catalogue: [{ ...blocks, inward: 'x' }], link: link(blocks, 'inward') }).kind, 'unverifiable', 'embedded type differs');
});

test('the operator indication by link type ID resolves a custom or ambiguous type; an unindicated one still needs the operator', () => {
  const custom = { id: '10500', name: 'Depends', inward: 'depends on', outward: 'is depended on by' };
  const all = [...catalogue, custom];
  const inward = [{ id: '10500', blocks: 'inward' as const }];
  assert.deepEqual(blockerDirection({ catalogue: all, link: link(custom, 'inward'), linkTypes: inward }), { kind: 'blocker', issueId: '70202', key: 'OPS-9' });
  assert.deepEqual(blockerDirection({ catalogue: all, link: link(custom, 'outward'), linkTypes: inward }), { kind: 'not-blocker' });
  assert.deepEqual(
    blockerDirection({ catalogue: all, link: link(custom, 'outward'), linkTypes: [{ id: '10500', blocks: 'outward' }] }),
    { kind: 'blocker', issueId: '70202', key: 'OPS-9' },
    'the outward neighbour blocks the root',
  );
  assert.deepEqual(blockerDirection({ catalogue: all, link: link(custom, 'inward'), linkTypes: [{ id: '10500', blocks: 'none' }] }), { kind: 'not-blocker' });
  const swapped = { ...blocks, inward: 'blocks', outward: 'is blocked by' };
  assert.deepEqual(
    blockerDirection({ catalogue: [swapped, relates], link: link(swapped, 'outward'), linkTypes: [{ id: '10000', blocks: 'outward' }] }),
    { kind: 'blocker', issueId: '70202', key: 'OPS-9' },
    'an edited Blocks type follows the indication',
  );
  assert.deepEqual(
    blockerDirection({ catalogue, link: link(blocks, 'inward'), linkTypes: [{ id: '10000', blocks: 'none' }] }),
    { kind: 'blocker', issueId: '70202', key: 'OPS-9' },
    'the unambiguous Blocks type is never overridden',
  );
  assert.equal(
    blockerDirection({ catalogue: [relates], link: link(custom, 'inward'), linkTypes: inward }).kind,
    'unverifiable',
    'an indication never vouches for an inconsistent link',
  );
  assert.deepEqual(blockerDirection({ catalogue: all, link: link(custom, 'inward'), linkTypes: [{ id: '10999', blocks: 'none' }] }), {
    kind: 'needs-operator',
    code: 'JIRA_LINK_TYPE_CUSTOM',
    linkId: '811',
    typeId: '10500',
  });
});

test("Jira's built-in non-blocking types never block; one with an edited name or label is custom", () => {
  const builtIn = [
    { id: '20001', name: 'Duplicate', inward: 'is duplicated by', outward: 'duplicates' },
    { id: '20002', name: 'Cloners', inward: 'is cloned by', outward: 'clones' },
    { id: '20003', name: 'Issue split', inward: 'split from', outward: 'split to' },
    { id: '20004', name: 'Polaris work item link', inward: 'is implemented by', outward: 'implements' },
  ];
  for (const type of builtIn) assert.deepEqual(blockerDirection({ catalogue: [type], link: link(type, 'inward') }), { kind: 'not-blocker' }, type.name);
  for (const edited of [
    { ...relates, name: 'Relates (team)' },
    { ...relates, inward: 'related to' },
    { ...relates, outward: 'related to' },
  ])
    assert.deepEqual(
      blockerDirection({ catalogue: [edited], link: link(edited, 'inward') }),
      { kind: 'needs-operator', code: 'JIRA_LINK_TYPE_CUSTOM', linkId: '811', typeId: '10003' },
      JSON.stringify(edited),
    );
});

test('any label that speaks of blocking, in English or Portuguese, makes a non-standard type ambiguous', () => {
  for (const type of [
    { id: '10600', name: 'Gate', inward: 'is blocked by', outward: 'gates' },
    { id: '10601', name: 'Bloqueio', inward: 'depende de', outward: 'libera' },
  ])
    assert.deepEqual(
      blockerDirection({ catalogue: [blocks, type], link: link(type, 'inward') }),
      { kind: 'needs-operator', code: 'JIRA_LINK_DIRECTION_AMBIGUOUS', linkId: '811', typeId: type.id },
      type.name,
    );
  assert.deepEqual(blockerDirection({ catalogue: [relates], link: link(blocks, 'inward') }), {
    kind: 'unverifiable',
    code: 'JIRA_LINK_TYPE_INCONSISTENT',
    linkId: '811',
  });
});

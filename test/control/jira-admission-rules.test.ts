import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blockerDirection,
  evaluateJiraCandidate,
  jiraBlockersConclusion,
  routeTicket,
  ticketUnverifiable,
  type JiraBlockerFacts,
} from '../../src/control/rules/jira-admission.js';

// Jira ticket 03 (spec §3 steps 1-3): pure rules deciding whether a Jira candidate may start. No I/O, no clock: callers pass facts.
const routes = [
  { componentId: '10021', repository: 'equipe/checkout-web' },
  { componentId: '10022', repository: 'equipe/payments-api' },
  { componentId: '10023', repository: 'equipe/checkout-web' },
];
const authorized = ['equipe/checkout-web', 'equipe/payments-api'];

test('complete components route to the distinct authorized destinations; an unrouted component is ignored beside a routed one', () => {
  assert.deepEqual(routeTicket({ components: ['10021'], routes, authorizedRepositories: authorized }), { kind: 'single', repository: 'equipe/checkout-web' });
  assert.deepEqual(
    routeTicket({ components: ['10021', '10023'], routes, authorizedRepositories: authorized }),
    { kind: 'single', repository: 'equipe/checkout-web' },
    'two routes to the same repository are one destination',
  );
  assert.deepEqual(
    routeTicket({ components: ['10021', '10099'], routes, authorizedRepositories: authorized }),
    { kind: 'single', repository: 'equipe/checkout-web' },
    'Checkout plus an unrouted component (UX) still points to checkout-web',
  );
});

test('zero destinations, divergent destinations and a partial component list are kept apart', () => {
  assert.deepEqual(routeTicket({ components: [], routes, authorizedRepositories: authorized }), { kind: 'none' });
  assert.deepEqual(routeTicket({ components: ['10099'], routes, authorizedRepositories: authorized }), { kind: 'none' }, 'only UX: no route');
  assert.deepEqual(routeTicket({ components: ['10021', '10022'], routes, authorizedRepositories: authorized }), {
    kind: 'divergent',
    repositories: ['equipe/checkout-web', 'equipe/payments-api'],
  });
  assert.deepEqual(
    routeTicket({ components: null, routes, authorizedRepositories: authorized }),
    { kind: 'unverifiable' },
    'a partial list is never zero routes',
  );
});

test('a route to a repository that is no longer an authorized destination does not count', () => {
  assert.deepEqual(routeTicket({ components: ['10022'], routes, authorizedRepositories: ['equipe/checkout-web'] }), { kind: 'none' });
  assert.deepEqual(routeTicket({ components: ['10021', '10022'], routes, authorizedRepositories: ['equipe/checkout-web'] }), {
    kind: 'single',
    repository: 'equipe/checkout-web',
  });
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

const single = { kind: 'single' as const, repository: 'equipe/payments-api' };
const visible = (blockers: { issueId: string; key: string; statusCategory: string }[]): JiraBlockerFacts => ({ kind: 'observed', blockers });
const codes = (evaluation: ReturnType<typeof evaluateJiraCandidate>) => evaluation.reasons.map(reason => reason.code);

test('a valid empty visible list or only Done blockers releases the candidate; Done is the category, never the status name', () => {
  assert.deepEqual(evaluateJiraCandidate({ labelPresent: true, route: single, links: [], blockers: visible([]) }), {
    decision: 'eligible',
    repository: 'equipe/payments-api',
    reasons: [],
  });
  const done = evaluateJiraCandidate({
    labelPresent: true,
    route: single,
    links: [{ kind: 'blocker', issueId: '70202', key: 'OPS-9' }],
    blockers: visible([{ issueId: '70202', key: 'OPS-9', statusCategory: 'done' }]),
  });
  assert.equal(done.decision, 'eligible', 'an external neighbour in Done, outside the project and without the label');
  const open = evaluateJiraCandidate({
    labelPresent: true,
    route: single,
    links: [{ kind: 'blocker', issueId: '70202', key: 'OPS-9' }],
    blockers: visible([{ issueId: '70202', key: 'OPS-9', statusCategory: 'indeterminate' }]),
  });
  assert.equal(open.decision, 'blocked');
  assert.deepEqual(codes(open), ['JIRA_BLOCKER_NOT_DONE']);
  assert.doesNotMatch(open.reasons[0]!.nextStep, /OPS-9|70202/, 'the operator-facing step never names a possibly restricted neighbour');
});

test('zero or divergent destinations and links needing the operator block; partial facts are unverifiable, never released', () => {
  assert.deepEqual(codes(evaluateJiraCandidate({ labelPresent: true, route: { kind: 'none' }, links: [], blockers: visible([]) })), ['JIRA_ROUTE_NONE']);
  const divergent = evaluateJiraCandidate({
    labelPresent: true,
    route: { kind: 'divergent', repositories: ['equipe/checkout-web', 'equipe/payments-api'] },
    links: [],
    blockers: visible([]),
  });
  assert.equal(divergent.decision, 'blocked');
  assert.deepEqual(codes(divergent), ['JIRA_ROUTE_DIVERGENT']);
  const custom = evaluateJiraCandidate({
    labelPresent: true,
    route: single,
    links: [{ kind: 'needs-operator', code: 'JIRA_LINK_TYPE_CUSTOM', linkId: '811', typeId: '10200' }],
    blockers: visible([]),
  });
  assert.equal(custom.decision, 'blocked');
  assert.deepEqual(codes(custom), ['JIRA_LINK_TYPE_CUSTOM']);

  const partial = evaluateJiraCandidate({ labelPresent: true, route: { kind: 'unverifiable' }, links: [], blockers: visible([]) });
  assert.equal(partial.decision, 'unverifiable');
  assert.deepEqual(codes(partial), ['JIRA_COMPONENTS_UNVERIFIABLE']);
  for (const observedCode of ['JIRA_FORBIDDEN', 'JIRA_NOT_FOUND', 'JIRA_TIMEOUT', 'JIRA_OBSERVATION_INVALID']) {
    const unknown = evaluateJiraCandidate({
      labelPresent: true,
      route: single,
      links: [],
      blockers: { kind: 'unavailable', code: observedCode, nextStep: 'Retry later.' },
    });
    assert.equal(unknown.decision, 'unverifiable', observedCode);
    assert.deepEqual(
      unknown.reasons.map(reason => [reason.code, reason.observedCode]),
      [['JIRA_BLOCKERS_UNVERIFIABLE', observedCode]],
    );
  }
  const inconsistent = evaluateJiraCandidate({
    labelPresent: true,
    route: single,
    links: [{ kind: 'unverifiable', code: 'JIRA_LINK_TYPE_INCONSISTENT', linkId: '811' }],
    blockers: visible([]),
  });
  assert.equal(inconsistent.decision, 'unverifiable');
});

test('a removed label is not a candidate: no reason to communicate, whatever else was observed', () => {
  assert.deepEqual(
    evaluateJiraCandidate({ labelPresent: false, route: { kind: 'none' }, links: [], blockers: { kind: 'unavailable', code: 'JIRA_TIMEOUT', nextStep: 'x' } }),
    { decision: 'not-candidate', reasons: [] },
  );
});

test('the operator indication by link type ID resolves a custom or ambiguous type; an unindicated one keeps blocking and names the key', () => {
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
  const unindicated = blockerDirection({ catalogue: all, link: link(custom, 'inward'), linkTypes: [{ id: '10999', blocks: 'none' }] });
  assert.deepEqual(unindicated, { kind: 'needs-operator', code: 'JIRA_LINK_TYPE_CUSTOM', linkId: '811', typeId: '10500' });
  const evaluation = evaluateJiraCandidate({
    labelPresent: true,
    route: { kind: 'single', repository: 'equipe/payments-api' },
    links: [unindicated],
    blockers: { kind: 'observed', blockers: [] },
  });
  assert.equal(evaluation.decision, 'blocked');
  assert.match(evaluation.reasons[0]!.nextStep, /linkTypes/);
  assert.match(evaluation.reasons[0]!.nextStep, /10500/);
});

test('divergent destinations are listed in name order, whatever the order of the routes', () => {
  assert.deepEqual(routeTicket({ components: ['10021', '10022'], routes: [...routes].reverse(), authorizedRepositories: authorized }), {
    kind: 'divergent',
    repositories: ['equipe/checkout-web', 'equipe/payments-api'],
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

test('each link reason tells the operator what to declare, by link type ID', () => {
  const reasons = evaluateJiraCandidate({
    labelPresent: true,
    route: single,
    links: [
      { kind: 'needs-operator', code: 'JIRA_LINK_TYPE_CUSTOM', linkId: '811', typeId: '10200' },
      { kind: 'needs-operator', code: 'JIRA_LINK_DIRECTION_AMBIGUOUS', linkId: '812', typeId: '10000' },
      { kind: 'unverifiable', code: 'JIRA_LINK_TYPE_INCONSISTENT', linkId: '813' },
      { kind: 'not-blocker' },
    ],
    blockers: visible([]),
  }).reasons;
  assert.deepEqual(reasons, [
    {
      code: 'JIRA_LINK_TYPE_CUSTOM',
      linkId: '811',
      nextStep:
        "The Card has a custom link type (ID 10200) whose blocking meaning is unknown; the operator must declare it in the Jira source's linkTypes ({ id: '10200', blocks: inward | outward | none }) or remove the link.",
    },
    {
      code: 'JIRA_LINK_DIRECTION_AMBIGUOUS',
      linkId: '812',
      nextStep:
        "The site's Blocks link type (ID 10000) is edited or duplicated, so its direction is ambiguous; the operator must declare it in the Jira source's linkTypes ({ id: '10000', blocks: inward | outward | none }) or remove the link.",
    },
    {
      code: 'JIRA_LINK_TYPE_INCONSISTENT',
      linkId: '813',
      nextStep: "A link of the Card disagrees with the site's link type catalogue; nothing is concluded, the next poll reads it again.",
    },
  ]);
});

test('route and blocker reasons carry their safe next step; an unavailable read keeps its wait only when one was observed', () => {
  const route = (kind: 'none' | 'unverifiable') => evaluateJiraCandidate({ labelPresent: true, route: { kind }, links: [], blockers: visible([]) }).reasons;
  assert.deepEqual(route('none'), [
    { code: 'JIRA_ROUTE_NONE', nextStep: 'No component of the Card routes to an authorized repository; set one routed component or adjust the routes.' },
  ]);
  assert.deepEqual(route('unverifiable'), [
    { code: 'JIRA_COMPONENTS_UNVERIFIABLE', nextStep: 'The component list could not be read completely; nothing is concluded, the next poll reads it again.' },
  ]);
  assert.deepEqual(
    evaluateJiraCandidate({ labelPresent: true, route: { kind: 'divergent', repositories: ['equipe/a', 'equipe/b'] }, links: [], blockers: visible([]) })
      .reasons,
    [
      {
        code: 'JIRA_ROUTE_DIVERGENT',
        repositories: ['equipe/a', 'equipe/b'],
        nextStep: "The Card's components route to different repositories (equipe/a, equipe/b); keep components that route to one repository.",
      },
    ],
  );
  const blocker = (facts: JiraBlockerFacts) => evaluateJiraCandidate({ labelPresent: true, route: single, links: [], blockers: facts }).reasons;
  assert.deepEqual(blocker(visible([{ issueId: '70202', key: 'OPS-9', statusCategory: 'new' }])), [
    {
      code: 'JIRA_BLOCKER_NOT_DONE',
      blocker: { issueId: '70202', key: 'OPS-9' },
      nextStep: 'A visible blocker of the Card is not in a Done status category; finish it or remove the "is blocked by" link.',
    },
  ]);
  assert.deepEqual(blocker({ kind: 'unavailable', code: 'JIRA_RATE_LIMITED', waitSeconds: 30, nextStep: 'Retry after 30 s.' }), [
    {
      code: 'JIRA_BLOCKERS_UNVERIFIABLE',
      observedCode: 'JIRA_RATE_LIMITED',
      waitSeconds: 30,
      nextStep: 'The visible blockers could not be verified (JIRA_RATE_LIMITED); this never releases the Card. Retry after 30 s.',
    },
  ]);
  assert.equal('waitSeconds' in blocker({ kind: 'unavailable', code: 'JIRA_TIMEOUT', nextStep: 'x' })[0]!, false);
});

test('a known impediment beside an unverifiable fact blocks the candidate', () => {
  const mixed = evaluateJiraCandidate({
    labelPresent: true,
    route: { kind: 'none' },
    links: [],
    blockers: { kind: 'unavailable', code: 'JIRA_TIMEOUT', nextStep: 'x' },
  });
  assert.equal(mixed.decision, 'blocked');
  assert.deepEqual(codes(mixed), ['JIRA_ROUTE_NONE', 'JIRA_BLOCKERS_UNVERIFIABLE']);
});

test('a Ticket that could not be re-read concludes nothing, keeping its observed code and any wait', () => {
  assert.deepEqual(ticketUnverifiable({ code: 'JIRA_RATE_LIMITED', waitSeconds: 0, nextStep: 'Retry now.' }), {
    decision: 'unverifiable',
    reasons: [
      {
        code: 'JIRA_TICKET_UNVERIFIABLE',
        observedCode: 'JIRA_RATE_LIMITED',
        waitSeconds: 0,
        nextStep: 'The Card could not be re-read (JIRA_RATE_LIMITED); nothing is concluded. Retry now.',
      },
    ],
  });
  assert.deepEqual(ticketUnverifiable({ code: 'JIRA_NOT_FOUND', nextStep: 'Check the Card.' }).reasons, [
    {
      code: 'JIRA_TICKET_UNVERIFIABLE',
      observedCode: 'JIRA_NOT_FOUND',
      nextStep: 'The Card could not be re-read (JIRA_NOT_FOUND); nothing is concluded. Check the Card.',
    },
  ]);
});

test('for an admitted Work, the blockers alone are satisfied, pending on known blockers, or inconclusive and possibly incomplete', () => {
  const notDone = visible([{ issueId: '70202', key: 'OPS-9', statusCategory: 'indeterminate' }]);
  const custom = { kind: 'needs-operator' as const, code: 'JIRA_LINK_TYPE_CUSTOM' as const, linkId: '811', typeId: '10200' };
  const unavailable: JiraBlockerFacts = { kind: 'unavailable', code: 'JIRA_TIMEOUT', nextStep: 'x' };
  const summary = (input: Parameters<typeof jiraBlockersConclusion>[0]) => {
    const { conclusion, completeness, reasons } = jiraBlockersConclusion(input);
    return [conclusion, completeness, reasons.map(reason => reason.code)];
  };
  assert.deepEqual(jiraBlockersConclusion({ links: [], blockers: visible([{ issueId: '70202', key: 'OPS-9', statusCategory: 'done' }]) }), {
    conclusion: 'satisfied',
    completeness: 'complete',
    reasons: [],
  });
  assert.deepEqual(summary({ links: [], blockers: notDone }), ['pending', 'complete', ['JIRA_BLOCKER_NOT_DONE']]);
  assert.deepEqual(summary({ links: [custom], blockers: notDone }), ['inconclusive', 'complete', ['JIRA_LINK_TYPE_CUSTOM', 'JIRA_BLOCKER_NOT_DONE']]);
  assert.deepEqual(summary({ links: [], blockers: unavailable }), ['inconclusive', 'incomplete', ['JIRA_BLOCKERS_UNVERIFIABLE']]);
  assert.deepEqual(summary({ links: [custom], blockers: unavailable }), [
    'inconclusive',
    'incomplete',
    ['JIRA_LINK_TYPE_CUSTOM', 'JIRA_BLOCKERS_UNVERIFIABLE'],
  ]);
});

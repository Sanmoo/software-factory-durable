import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateJiraCandidate, routeTicket, ticketUnverifiable } from '../../src/control/rules/jira-admission.js';

// Jira ticket 03 (spec §3 steps 1-2): pure rules deciding whether a Jira candidate may be admitted. No I/O, no clock: callers pass facts.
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

const single = { kind: 'single' as const, repository: 'equipe/payments-api' };
const codes = (evaluation: ReturnType<typeof evaluateJiraCandidate>) => evaluation.reasons.map(reason => reason.code);

test('a single destination admits the candidate: its Dependencies are no criterion of admission', () => {
  assert.deepEqual(evaluateJiraCandidate({ labelPresent: true, route: single }), { decision: 'eligible', repository: 'equipe/payments-api', reasons: [] });
});

test('zero or divergent destinations block; a partial component list is unverifiable, never admitted', () => {
  assert.deepEqual(codes(evaluateJiraCandidate({ labelPresent: true, route: { kind: 'none' } })), ['JIRA_ROUTE_NONE']);
  const divergent = evaluateJiraCandidate({ labelPresent: true, route: { kind: 'divergent', repositories: ['equipe/checkout-web', 'equipe/payments-api'] } });
  assert.equal(divergent.decision, 'blocked');
  assert.deepEqual(codes(divergent), ['JIRA_ROUTE_DIVERGENT']);
  const partial = evaluateJiraCandidate({ labelPresent: true, route: { kind: 'unverifiable' } });
  assert.equal(partial.decision, 'unverifiable');
  assert.deepEqual(codes(partial), ['JIRA_COMPONENTS_UNVERIFIABLE']);
});

test('a removed label is not a candidate: no reason to communicate, whatever else was observed', () => {
  assert.deepEqual(evaluateJiraCandidate({ labelPresent: false, route: { kind: 'none' } }), { decision: 'not-candidate', reasons: [] });
});
test('divergent destinations are listed in name order, whatever the order of the routes', () => {
  assert.deepEqual(routeTicket({ components: ['10021', '10022'], routes: [...routes].reverse(), authorizedRepositories: authorized }), {
    kind: 'divergent',
    repositories: ['equipe/checkout-web', 'equipe/payments-api'],
  });
});

test('route reasons carry their safe next step', () => {
  const route = (kind: 'none' | 'unverifiable') => evaluateJiraCandidate({ labelPresent: true, route: { kind } }).reasons;
  assert.deepEqual(route('none'), [
    { code: 'JIRA_ROUTE_NONE', nextStep: 'No component of the Card routes to an authorized repository; set one routed component or adjust the routes.' },
  ]);
  assert.deepEqual(route('unverifiable'), [
    { code: 'JIRA_COMPONENTS_UNVERIFIABLE', nextStep: 'The component list could not be read completely; nothing is concluded, the next poll reads it again.' },
  ]);
  assert.deepEqual(evaluateJiraCandidate({ labelPresent: true, route: { kind: 'divergent', repositories: ['equipe/a', 'equipe/b'] } }).reasons, [
    {
      code: 'JIRA_ROUTE_DIVERGENT',
      repositories: ['equipe/a', 'equipe/b'],
      nextStep: "The Card's components route to different repositories (equipe/a, equipe/b); keep components that route to one repository.",
    },
  ]);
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

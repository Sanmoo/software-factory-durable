import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJiraTracker, type JiraRequest, type JiraResponse } from '../../src/issue-tracker/index.js';

// Jira ticket 10 (spec §1): `factory doctor` diagnoses the configured Jira account with ONE read of its own project permissions. Each needed
// capability is a fact (granted / missing / unverified); comment audience and blocker visibility are never provable and stay unverified.
// A missing permission is a diagnostic, never an attempt to widen access (the only request is the read).
const scope = { tracker: 'jira' as const, siteId: 'site-A', url: 'https://equipe.atlassian.net', projectId: '10010', label: 'factory-ready' };
const at = '2026-11-22T10:00:00.000Z';
const permissions = (have: Record<string, boolean>) => ({
  permissions: Object.fromEntries(Object.entries(have).map(([key, value]) => [key, { key, havePermission: value }])),
});

function recording(respond: (request: JiraRequest) => JiraResponse) {
  const calls: JiraRequest[] = [];
  return {
    calls,
    tracker: createJiraTracker({
      scopes: [scope],
      transport: () => ({
        request: async (request: JiraRequest) => {
          calls.push(request);
          return respond(request);
        },
      }),
    }),
  };
}

test('every needed permission granted: ok, from one read of the project permissions; audience and visibility stay unverified', async () => {
  const { calls, tracker } = recording(() => ({
    ok: true,
    status: 200,
    observedAt: at,
    body: permissions({ BROWSE_PROJECTS: true, ADD_COMMENTS: true, LINK_ISSUES: true }),
  }));
  const result = await tracker.checkAccess(scope);
  assert.deepEqual(calls, [
    { method: 'GET', path: '/rest/api/3/mypermissions', query: { projectId: '10010', permissions: 'BROWSE_PROJECTS,ADD_COMMENTS,LINK_ISSUES' } },
  ]);
  assert.equal(result.status, 'ok');
  assert.equal(result.code, 'JIRA_ACCESS_OK');
  assert.deepEqual(result.facts, {
    projectRead: 'granted',
    commentCreate: 'granted',
    remoteLinks: 'granted',
    commentAudience: 'unverified',
    blockerVisibility: 'unverified',
  });
  assert.deepEqual([result.siteId, result.projectId, result.observedAt], ['site-A', '10010', at]);
});

test('a missing permission is named and blocks; an absent answer for one is unverified, never granted', async () => {
  const { calls, tracker } = recording(() => ({ ok: true, status: 200, observedAt: at, body: permissions({ BROWSE_PROJECTS: true, ADD_COMMENTS: false }) }));
  const result = await tracker.checkAccess(scope);
  assert.equal(calls.length, 1, 'diagnosis only: nothing is requested or changed');
  assert.deepEqual([result.status, result.code], ['blocked', 'JIRA_PERMISSION_MISSING']);
  assert.deepEqual([result.facts?.commentCreate, result.facts?.remoteLinks], ['missing', 'unverified']);
  assert.match(result.nextStep, /Add comments/);
  assert.doesNotMatch(result.nextStep, /Link issues/, 'an unverified permission is not reported as missing');
});

test('an unreadable token or an unavailable site concludes nothing: blocked with the transport code, every capability unverified', async () => {
  for (const code of ['JIRA_CREDENTIAL_UNAVAILABLE', 'JIRA_UNAUTHENTICATED', 'JIRA_TIMEOUT']) {
    const { tracker } = recording(() => ({ ok: false, code, observedAt: at, nextStep: `synthetic ${code}` }));
    const result = await tracker.checkAccess(scope);
    assert.deepEqual([result.status, result.code, result.completeness], ['blocked', code, 'incomplete']);
    assert.deepEqual(result.facts, {
      projectRead: 'unverified',
      commentCreate: 'unverified',
      remoteLinks: 'unverified',
      commentAudience: 'unverified',
      blockerVisibility: 'unverified',
    });
  }
  const { tracker } = recording(() => ({ ok: true, status: 200, observedAt: at, body: { unexpected: true } }));
  assert.equal((await tracker.checkAccess(scope)).code, 'JIRA_OBSERVATION_INVALID');
});

// With the installation's Retro on, the same account diagnosis also checks creating issues in the project and lists the project's Card
// types with their IDs, so the operator fills `retro.issueTypeId` without calling the API by hand.
const retroScope = { ...scope, retro: { issueTypeId: '10101' } };
const cardTypes = (
  list: { id: string; name: string }[] = [
    { id: '10101', name: 'Task' },
    { id: '10102', name: 'Bug' },
  ],
) => ({
  issueTypes: list,
  startAt: 0,
  maxResults: 50,
  total: list.length,
});
const grantedAll = permissions({ BROWSE_PROJECTS: true, ADD_COMMENTS: true, LINK_ISSUES: true, CREATE_ISSUES: true });

test('with the Retro on the diagnosis checks creating issues and lists the project Card types and their IDs', async () => {
  const { calls, tracker } = recording(request =>
    request.path === '/rest/api/3/mypermissions'
      ? { ok: true, status: 200, observedAt: at, body: grantedAll }
      : { ok: true, status: 200, observedAt: at, body: cardTypes() },
  );
  const result = await tracker.checkAccess(retroScope);
  assert.deepEqual(calls, [
    { method: 'GET', path: '/rest/api/3/mypermissions', query: { projectId: '10010', permissions: 'BROWSE_PROJECTS,ADD_COMMENTS,LINK_ISSUES,CREATE_ISSUES' } },
    { method: 'GET', path: '/rest/api/3/issue/createmeta/10010/issuetypes', query: { startAt: '0', maxResults: '200' } },
  ]);
  assert.deepEqual([result.status, result.code, result.completeness], ['ok', 'JIRA_ACCESS_OK', 'complete']);
  assert.deepEqual(result.facts, {
    projectRead: 'granted',
    commentCreate: 'granted',
    remoteLinks: 'granted',
    issueCreate: 'granted',
    commentAudience: 'unverified',
    blockerVisibility: 'unverified',
  });
  assert.deepEqual(result.issueTypes, [
    { id: '10101', name: 'Task' },
    { id: '10102', name: 'Bug' },
  ]);
  assert.deepEqual(result.retro, { issueTypeId: '10101', known: true });
});

test('with the Retro on, a missing Create issues permission blocks naming the permission to ask the administrator, and no Card type is read', async () => {
  const denied = permissions({ BROWSE_PROJECTS: true, ADD_COMMENTS: true, LINK_ISSUES: true, CREATE_ISSUES: false });
  const { calls, tracker } = recording(() => ({ ok: true, status: 200, observedAt: at, body: denied }));
  const result = await tracker.checkAccess(retroScope);
  assert.equal(calls.length, 1, 'no Card type read while the account cannot create issues');
  assert.deepEqual([result.status, result.code], ['blocked', 'JIRA_PERMISSION_MISSING']);
  assert.equal(result.facts?.issueCreate, 'missing');
  assert.match(result.nextStep, /"Create issues"/);
  assert.equal(result.issueTypes, undefined);
  assert.deepEqual(result.retro, { issueTypeId: '10101', known: null });
});

test('with the Retro on, an issueTypeId that is not a Card type of the project is accused, with the project types and IDs', async () => {
  const { tracker } = recording(request =>
    request.path === '/rest/api/3/mypermissions'
      ? { ok: true, status: 200, observedAt: at, body: grantedAll }
      : { ok: true, status: 200, observedAt: at, body: cardTypes() },
  );
  const result = await tracker.checkAccess({ ...scope, retro: { issueTypeId: '99999' } });
  assert.deepEqual([result.status, result.code], ['blocked', 'JIRA_ISSUE_TYPE_UNKNOWN']);
  assert.deepEqual(result.issueTypes, [
    { id: '10101', name: 'Task' },
    { id: '10102', name: 'Bug' },
  ]);
  assert.deepEqual(result.retro, { issueTypeId: '99999', known: false });
  assert.match(result.nextStep, /99999/);
  assert.match(result.nextStep, /10101 \(Task\), 10102 \(Bug\)/);
});

test('with the Retro on and no issueTypeId configured yet, the project Card types are listed with their IDs for the operator to fill it', async () => {
  const { tracker } = recording(request =>
    request.path === '/rest/api/3/mypermissions'
      ? { ok: true, status: 200, observedAt: at, body: grantedAll }
      : { ok: true, status: 200, observedAt: at, body: cardTypes() },
  );
  const result = await tracker.checkAccess({ ...scope, retro: { issueTypeId: null } });
  assert.deepEqual([result.status, result.code], ['ok', 'JIRA_ACCESS_OK']);
  assert.deepEqual(result.issueTypes, [
    { id: '10101', name: 'Task' },
    { id: '10102', name: 'Bug' },
  ]);
  assert.deepEqual(result.retro, { issueTypeId: null, known: null });
  assert.match(result.nextStep, /set retro\.issueTypeId/);
});

test('with the Retro on the Card type listing walks its pages, and an invalid or incomplete answer gets a blocked diagnosis', async () => {
  const pages: { id: string; name: string }[][] = [
    [
      { id: '10101', name: 'Task' },
      { id: '10102', name: 'Bug' },
    ],
    [{ id: '10103', name: 'Story' }],
  ];
  const { calls, tracker } = recording(request => {
    if (request.path === '/rest/api/3/mypermissions') return { ok: true, status: 200, observedAt: at, body: grantedAll };
    const startAt = Number(request.query?.['startAt'] ?? 0);
    const issueTypes = pages[startAt === 0 ? 0 : 1] ?? [];
    return { ok: true, status: 200, observedAt: at, body: { issueTypes, startAt, maxResults: 50, total: 3 } };
  });
  const walked = await tracker.checkAccess({ ...scope, retro: { issueTypeId: '10103' } });
  assert.deepEqual(
    walked.issueTypes?.map(item => item.id),
    ['10101', '10102', '10103'],
  );
  assert.deepEqual([walked.status, walked.code], ['ok', 'JIRA_ACCESS_OK']);
  assert.deepEqual(
    calls.map(call => [call.path, call.query?.['startAt'] ?? null]),
    [
      ['/rest/api/3/mypermissions', null],
      ['/rest/api/3/issue/createmeta/10010/issuetypes', '0'],
      ['/rest/api/3/issue/createmeta/10010/issuetypes', '2'],
    ],
  );

  const invalid = recording(request =>
    request.path === '/rest/api/3/mypermissions'
      ? { ok: true, status: 200, observedAt: at, body: grantedAll }
      : { ok: true, status: 200, observedAt: at, body: { types: [] } },
  );
  const invalidAnswer = await invalid.tracker.checkAccess(retroScope);
  assert.deepEqual([invalidAnswer.status, invalidAnswer.code, invalidAnswer.completeness], ['blocked', 'JIRA_OBSERVATION_INVALID', 'incomplete']);

  const incomplete = recording(request =>
    request.path === '/rest/api/3/mypermissions'
      ? { ok: true, status: 200, observedAt: at, body: grantedAll }
      : { ok: true, status: 200, observedAt: at, body: { issueTypes: [], startAt: 0, maxResults: 50, total: 3 } },
  );
  const incompleteAnswer = await incomplete.tracker.checkAccess(retroScope);
  assert.deepEqual([incompleteAnswer.status, incompleteAnswer.code], ['blocked', 'JIRA_ISSUE_TYPES_INCOMPLETE']);
  assert.equal(incompleteAnswer.issueTypes, undefined);
});

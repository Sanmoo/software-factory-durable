// Pure reading of GitHub's answers: response status, rate limit, payload, pagination and issued grants (no request; the clock is a parameter).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  AccessFailure,
  grantOf,
  httpResponse,
  knownWriteFailure,
  mutationOutcome,
  nextPage,
  planUnavailable,
  responseBody,
  responseDeferral,
  revocationOf,
  validPullMutation,
} from '../../../src/platform/github/responses.js';

const now = Date.parse('2026-11-14T10:00:00Z');
const response = (status: number, headers: Record<string, string> = {}, body = '{}') =>
  httpResponse(
    `HTTP/2.0 ${status} Test\r\n${Object.entries({ 'x-github-api-version-selected': '2026-03-10', ...headers })
      .map(([name, value]) => `${name}: ${value}`)
      .join('\r\n')}\r\n\r\n${body}`,
  );
const failure = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof AccessFailure);
    return { code: error.code, waitSeconds: error.waitSeconds };
  }
  assert.fail('expected an access failure');
};
const deferral = (status: number, headers: Record<string, string> = {}, failed = status >= 300) =>
  failure(() => responseDeferral(response(status, headers), failed, false, now));

test('Retry-After is honoured as delta-seconds or as an HTTP-date; without it, the reset or 60 s, always within [1 s, 1 day]', () => {
  assert.deepEqual(deferral(403, { 'retry-after': '120', 'x-ratelimit-remaining': '0' }), { code: 'GITHUB_RATE_LIMITED', waitSeconds: 120 });
  assert.deepEqual(deferral(429, { 'retry-after': new Date(now + 120000).toUTCString() }), { code: 'GITHUB_RATE_LIMITED', waitSeconds: 120 });
  assert.deepEqual(deferral(429, { 'retry-after': new Date(now - 5000).toUTCString() }).waitSeconds, 1, 'a past date waits the minimum');
  assert.deepEqual(deferral(429, { 'x-ratelimit-reset': String(now / 1000 + 300) }).waitSeconds, 300);
  assert.deepEqual(deferral(429).waitSeconds, 60);
  assert.deepEqual(deferral(429, { 'retry-after': '999999' }).waitSeconds, 86400);
  assert.deepEqual(deferral(403, { 'x-ratelimit-remaining': '0' }).code, 'GITHUB_RATE_LIMITED', 'an exhausted 403 is a rate limit');
});

test('a denied, hidden or failed response is never a result; a different API version is refused', () => {
  assert.deepEqual(
    [401, 403, 404, 502, 503].map(status => deferral(status).code),
    ['GITHUB_ACCESS_DENIED', 'GITHUB_ACCESS_DENIED', 'GITHUB_NOT_FOUND_OR_HIDDEN', 'GITHUB_QUERY_FAILED', 'GITHUB_QUERY_FAILED'],
  );
  assert.equal(deferral(200, {}, true).code, 'GITHUB_QUERY_FAILED', 'gh exiting non-zero on a REST 200');
  assert.equal(deferral(200, { 'x-github-api-version-selected': '2022-11-28' }).code, 'GITHUB_API_VERSION_MISMATCH');
  const graphql = httpResponse('HTTP/2.0 200 OK\r\ncontent-type: application/json\r\n\r\n{"errors":[]}');
  assert.equal(responseDeferral(graphql, true, true, now), undefined, 'GraphQL reports its errors in a 200 body, without a REST version');
});

test("a 403 keeps GitHub's message, bounded; only a 403 whose message asks for GitHub Pro is a feature the plan does not offer", () => {
  const denied = (status: number, body: string) => {
    try {
      responseDeferral(response(status, {}, body), true, false, now);
    } catch (error) {
      return error;
    }
    assert.fail('expected an access failure');
  };
  const plan = JSON.stringify({ message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.', status: '403' });
  const refused = denied(403, plan);
  assert.ok(refused instanceof AccessFailure);
  assert.deepEqual([refused.code, refused.status, refused.githubMessage], ['GITHUB_ACCESS_DENIED', 403, JSON.parse(plan).message]);
  assert.equal(planUnavailable(refused), true);
  assert.equal(planUnavailable(denied(403, JSON.stringify({ message: 'Resource not accessible by integration' }))), false);
  assert.equal(planUnavailable(denied(403, 'Upgrade to GitHub Pro')), false, 'a body that is not GitHub JSON');
  assert.equal(planUnavailable(denied(401, plan)), false, 'a 401 is never the plan');
  assert.equal(planUnavailable(denied(404, plan)), false);
  assert.equal(planUnavailable(new Error('Upgrade to GitHub Pro')), false);
  assert.equal((denied(401, plan) as AccessFailure).githubMessage, undefined, 'only a 403 keeps it');
  const long = denied(403, JSON.stringify({ message: 'x'.repeat(2000) + ' Upgrade to GitHub Pro' })) as AccessFailure;
  assert.equal(long.githubMessage?.length, 512);
  assert.equal(planUnavailable(long), false, 'beyond the bound the message is not read');
  assert.equal(long.message, 'GITHUB_ACCESS_DENIED', "the error's own message stays its code");
});

test('a successful response that exhausts the quota is valid and defers the next request until the reset', () => {
  assert.equal(responseDeferral(response(200), false, false, now), undefined);
  assert.equal(responseDeferral(response(200, { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(now / 1000 + 42) }), false, false, now), 42);
  assert.equal(responseDeferral(response(200, { 'x-ratelimit-remaining': '0' }), false, false, now), 60);
});

test('a malformed response, duplicate header or payload is refused; an empty 204 is null', () => {
  assert.equal(failure(() => httpResponse('garbage')).code, 'INVALID_GITHUB_RESPONSE');
  assert.equal(failure(() => httpResponse('HTTP/2.0 200 OK\r\nlink: a\r\nLink: b\r\n\r\n[]')).code, 'INVALID_GITHUB_HEADERS');
  assert.equal(failure(() => responseBody(response(200, {}, '[{"id":1}'))).code, 'INVALID_GITHUB_PAYLOAD');
  assert.equal(responseBody(response(204, {}, '')), null);
  assert.deepEqual(responseBody(response(200, {}, '[{"id":1}]')), [{ id: 1 }]);
});

test('pagination follows only a next page of the same repository listing on api.github.com', () => {
  const endpoint = '/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=1';
  const link = (url: string, rel = 'next') => `<${url}>; rel="${rel}"`;
  assert.equal(nextPage(undefined, endpoint, 'acme/project'), undefined);
  assert.equal(
    nextPage(link('https://api.github.com/repositories/3/issues?state=open&labels=ready&per_page=100&page=2'), endpoint, 'acme/project', 3),
    '/repositories/3/issues?state=open&labels=ready&per_page=100&page=2',
    'GitHub may address the same repository by id',
  );
  assert.equal(
    nextPage(
      `${link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=1', 'prev')}, ${link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=3')}`,
      endpoint,
      'acme/project',
    ),
    '/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=3',
  );
  for (const refused of [
    link('https://attacker.invalid/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=2'),
    link('https://api.github.com/repos/acme/other/issues?state=open&labels=ready&per_page=100&page=2'),
    link('https://api.github.com/repos/acme/project/pulls?state=open&labels=ready&per_page=100&page=2'),
    link('https://api.github.com/repositories/4/issues?state=open&labels=ready&per_page=100&page=2'),
    link('https://api.github.com/repos/acme/project/issues?state=closed&labels=ready&per_page=100&page=2'),
    link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=2&extra=1'),
    link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=50&page=2'),
    link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=x'),
    link('https://user:pw@api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=2'),
    `${link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=2')}, ${link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=3')}`,
    '<https://api.github.com/repos/acme/project/issues?page=2>; rel=next',
  ])
    assert.equal(failure(() => nextPage(refused, endpoint, 'acme/project', 3)).code, 'INVALID_PAGINATION', refused);
  assert.equal(
    failure(() =>
      nextPage(link('https://api.github.com/repos/acme/project/issues?state=open&labels=ready&per_page=100&page=1&after=Y3Vy'), endpoint, 'acme/project', 3),
    ).code,
    'INVALID_PAGINATION',
    'a cursor is refused on a page-numbered listing',
  );
});

test('a next page keeps the page size of the request it continues, so a single GET of another size is not refused', () => {
  const link = (url: string, rel = 'next') => `<${url}>; rel="${rel}"`;
  const probe = '/repos/acme/project/stacks?per_page=1';
  assert.equal(
    nextPage(
      `${link('https://api.github.com/repositories/3/stacks?per_page=1&page=2')}, ${link('https://api.github.com/repositories/3/stacks?per_page=1&page=2', 'last')}`,
      probe,
      'acme/project',
      3,
    ),
    '/repositories/3/stacks?per_page=1&page=2',
    'the stacks probe asks one per page and GitHub links the next page as one per page',
  );
  for (const refused of [
    link('https://api.github.com/repositories/3/stacks?per_page=2&page=2'),
    link('https://api.github.com/repositories/3/stacks?per_page=100&page=2'),
    link('https://api.github.com/repositories/3/stacks?page=2'),
  ])
    assert.equal(failure(() => nextPage(refused, probe, 'acme/project', 3)).code, 'INVALID_PAGINATION', refused);
  const unasked = '/repos/acme/project/stacks?pull_request=6';
  for (const continued of [
    'https://api.github.com/repositories/3/stacks?pull_request=6&per_page=30&page=2',
    'https://api.github.com/repositories/3/stacks?pull_request=6&page=2',
  ])
    assert.equal(
      nextPage(link(continued), unasked, 'acme/project', 3),
      continued.slice('https://api.github.com'.length),
      'a request that asks no page size is continued at the API default',
    );
});

test('the push activity listing pages by cursor: its next page keeps the fixed query and adds only the cursor', () => {
  const endpoint = '/repos/acme/project/activity?ref=refs%2Fheads%2Fmain&per_page=100&page=1';
  const link = (query: string) => `<https://api.github.com/repositories/3/activity?${query}>; rel="next"`;
  assert.equal(
    nextPage(link('ref=refs%2Fheads%2Fmain&per_page=100&page=1&after=Y3Vy'), endpoint, 'acme/project', 3),
    '/repositories/3/activity?ref=refs%2Fheads%2Fmain&per_page=100&page=1&after=Y3Vy',
  );
  for (const refused of [
    'ref=refs%2Fheads%2Fother&per_page=100&page=1&after=Y3Vy',
    'ref=refs%2Fheads%2Fmain&per_page=100&page=1&after=a&after=b',
    'ref=refs%2Fheads%2Fmain&per_page=100&page=1&before=Y3Vy',
  ])
    assert.equal(failure(() => nextPage(link(refused), endpoint, 'acme/project', 3)).code, 'INVALID_PAGINATION', refused);
});

const required = { metadata: 'read', issues: 'write' } as const;
const grant = (overrides: Record<string, unknown> = {}) => ({
  token: 'synthetic-installation-secret',
  expires_at: new Date(now + 3600000).toISOString(),
  permissions: { ...required },
  repositories: [{ id: 3, full_name: 'acme/project', owner: { login: 'acme' } }],
  ...overrides,
});
const refusal = (body: unknown) => failure(() => grantOf(body, required, 'acme/project', now)).code;

test('an issued grant is accepted only with exactly the requested permissions, for exactly the repository, expiring within the hour', () => {
  assert.deepEqual(grantOf(grant(), required, 'Acme/Project', now), {
    token: 'synthetic-installation-secret',
    expiresAt: new Date(now + 3600000).toISOString(),
    expiry: now + 3600000,
    repositoryId: 3,
  });
  assert.equal(refusal(grant({ permissions: { ...required, contents: 'write' } })), 'CREDENTIAL_SCOPE_MISMATCH', 'a wider grant');
  assert.equal(refusal(grant({ permissions: { metadata: 'read' } })), 'CREDENTIAL_SCOPE_MISMATCH', 'a narrower grant');
  assert.equal(refusal(grant({ repositories: [{ id: 88, full_name: 'acme/other', owner: { login: 'acme' } }] })), 'CREDENTIAL_SCOPE_MISMATCH');
  assert.equal(refusal(grant({ repositories: [{ id: 3, full_name: 'acme/project', owner: { login: 'evil' } }] })), 'CREDENTIAL_SCOPE_MISMATCH');
  assert.equal(
    refusal(
      grant({
        repositories: [
          { id: 3, full_name: 'acme/project', owner: { login: 'acme' } },
          { id: 4, full_name: 'acme/other', owner: { login: 'acme' } },
        ],
      }),
    ),
    'CREDENTIAL_SCOPE_MISMATCH',
    'several repositories',
  );
  assert.equal(refusal(grant({ repositories: [] })), 'CREDENTIAL_SCOPE_MISMATCH');
  assert.equal(refusal(grant({ repositories: undefined })), 'INVALID_CREDENTIAL_GRANT', 'missing repositories');
  assert.equal(refusal(grant({ expires_at: new Date(now + 30000).toISOString() })), 'CREDENTIAL_SCOPE_MISMATCH', 'already expiring');
  assert.equal(refusal(grant({ expires_at: new Date(now + 3660001).toISOString() })), 'CREDENTIAL_SCOPE_MISMATCH', 'longer than an hour');
  assert.equal(refusal(grant({ expires_at: 'tomorrow' })), 'INVALID_CREDENTIAL_GRANT');
});

test('an installation token is opaque RFC 6750 token68: punctuation and padding pass, a control character or inner padding never does', () => {
  assert.equal(grantOf(grant({ token: 'synthetic-installation-secret._~+/==' }), required, 'acme/project', now).token, 'synthetic-installation-secret._~+/==');
  for (const suffix of ['\n', '\r', '\r\n', '\t', '\0', '\u007f', ' ', '=x'])
    assert.equal(refusal(grant({ token: `synthetic-installation-secret${suffix}` })), 'INVALID_CREDENTIAL_GRANT', JSON.stringify(suffix));
  assert.equal(refusal(grant({ token: 'synthetic-secret\nheader' })), 'INVALID_CREDENTIAL_GRANT', 'a token carrying a header');
  assert.equal(refusal(grant({ token: '' })), 'INVALID_CREDENTIAL_GRANT');
  assert.equal(refusal(grant({ token: 'a'.repeat(1025) })), 'INVALID_CREDENTIAL_GRANT');
});

test('a write that failed after being sent changed nothing only when GitHub rate-limited it or answered 4xx', () => {
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_RATE_LIMITED', 30)), true);
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_QUERY_FAILED', undefined, undefined, 422)), true);
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_ACCESS_DENIED', undefined, undefined, 403)), true);
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_QUERY_FAILED', undefined, undefined, 502)), false, 'a 5xx may have applied it');
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_QUERY_FAILED', undefined, undefined, 399)), false);
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_QUERY_FAILED', undefined, undefined, 500)), false);
  assert.equal(knownWriteFailure(new AccessFailure('GITHUB_TRANSPORT_UNAVAILABLE')), false, 'a lost transport has no status');
  assert.equal(knownWriteFailure(new Error('INVALID_GITHUB_PAYLOAD')), false, 'an unparseable success may have applied it');
});

test('a self-revocation is revoked only on a 204; 401 is already invalid, another 4xx a rejection, anything else unknown', () => {
  assert.deepEqual([revocationOf(204, false).kind, revocationOf(204, false).code], ['revoked', 'GITHUB_TOKEN_REVOKED']);
  assert.equal(revocationOf(204, true).kind, 'unknown', 'gh failing on a 204 is not a confirmation');
  assert.deepEqual([revocationOf(401, true).kind, revocationOf(401, true).code], ['already-invalid', 'GITHUB_TOKEN_NOT_ACCEPTED']);
  assert.match(revocationOf(401, true).nextStep, /not proof of cessation/i);
  assert.deepEqual([revocationOf(403, true).kind, revocationOf(403, true).code], ['failed', 'GITHUB_REVOCATION_REJECTED']);
  assert.equal(revocationOf(499, true).kind, 'failed');
  for (const status of [429, 400 - 1, 500, 502, 200, NaN])
    assert.deepEqual([revocationOf(status, true).kind, revocationOf(status, true).code], ['unknown', 'GITHUB_REVOCATION_OUTCOME_UNKNOWN'], String(status));
  assert.equal(revocationOf(400, true).kind, 'failed');
});

const node = { number: 7, nodeId: 'PR_node7' };
const cid = '5f0c0e2e-0000-4000-8000-000000000016';
const head = 'd'.repeat(40);
const answer = (field: string, pullRequest: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  data: { [field]: { clientMutationId: cid, pullRequest: { id: 'PR_node7', number: 7, isDraft: false, headRefOid: head, ...pullRequest } } },
  ...extra,
});

test('only a draft/ready or reopen mutation of one pull request node, correlated by a UUID, is sent', () => {
  assert.equal(validPullMutation(node, 'markPullRequestReadyForReview', cid), true);
  assert.equal(validPullMutation({ ...node, nodeId: 'PR"){ mergePullRequest' }, 'markPullRequestReadyForReview', cid), false);
  assert.equal(validPullMutation({ ...node, nodeId: '' }, 'markPullRequestReadyForReview', cid), false);
  assert.equal(validPullMutation({ ...node, nodeId: 'P'.repeat(257) }, 'markPullRequestReadyForReview', cid), false);
  assert.equal(validPullMutation({ ...node, number: 0 }, 'markPullRequestReadyForReview', cid), false);
  assert.equal(validPullMutation({ ...node, number: 1.5 }, 'markPullRequestReadyForReview', cid), false);
  assert.equal(validPullMutation(node, null, cid), false);
  assert.equal(validPullMutation(node, 'convertPullRequestToDraft', 'not a uuid'), false);
  assert.equal(validPullMutation(node, 'convertPullRequestToDraft', `${cid}0`), false);
});

test('a mutation answer is applied only for the same node, number, correlation and requested state; GitHub errors without a result changed nothing', () => {
  assert.deepEqual(mutationOutcome(answer('markPullRequestReadyForReview', {}), 'markPullRequestReadyForReview', node, cid), {
    kind: 'applied',
    draft: false,
    headSha: head,
  });
  assert.deepEqual(mutationOutcome(answer('convertPullRequestToDraft', { isDraft: true }), 'convertPullRequestToDraft', node, cid), {
    kind: 'applied',
    draft: true,
    headSha: head,
  });
  assert.equal(mutationOutcome(answer('reopenPullRequest', { state: 'OPEN' }), 'reopenPullRequest', node, cid).kind, 'applied');
  assert.deepEqual(
    mutationOutcome({ data: { markPullRequestReadyForReview: null }, errors: [{ type: 'FORBIDDEN' }] }, 'markPullRequestReadyForReview', node, cid),
    { kind: 'refused', code: 'GITHUB_GRAPHQL_FORBIDDEN' },
  );
  assert.deepEqual(mutationOutcome({ errors: [{}] }, 'markPullRequestReadyForReview', node, cid), { kind: 'refused', code: 'GITHUB_GRAPHQL_ERROR' });
  assert.deepEqual(mutationOutcome({ errors: [{ type: 'not-found!' }] }, 'markPullRequestReadyForReview', node, cid), {
    kind: 'refused',
    code: 'GITHUB_GRAPHQL_',
  });
  for (const [why, body, field] of [
    ['another node', answer('markPullRequestReadyForReview', { id: 'PR_other' }), 'markPullRequestReadyForReview'],
    ['another number', answer('markPullRequestReadyForReview', { number: 8 }), 'markPullRequestReadyForReview'],
    ['still a draft', answer('markPullRequestReadyForReview', { isDraft: true }), 'markPullRequestReadyForReview'],
    ['not a draft', answer('convertPullRequestToDraft', {}), 'convertPullRequestToDraft'],
    ['not reopened', answer('reopenPullRequest', { state: 'CLOSED' }), 'reopenPullRequest'],
    [
      'another correlation',
      {
        data: { markPullRequestReadyForReview: { ...answer('markPullRequestReadyForReview', {}).data.markPullRequestReadyForReview, clientMutationId: null } },
      },
      'markPullRequestReadyForReview',
    ],
    ['a result with errors', answer('markPullRequestReadyForReview', {}, { errors: [{ type: 'X' }] }), 'markPullRequestReadyForReview'],
    ['no result', { data: { markPullRequestReadyForReview: null } }, 'markPullRequestReadyForReview'],
    ['the result of another mutation', answer('convertPullRequestToDraft', {}), 'markPullRequestReadyForReview'],
    ['an unparseable payload', { data: 'x' }, 'markPullRequestReadyForReview'],
    ['a malformed head', answer('markPullRequestReadyForReview', { headRefOid: 'x' }), 'markPullRequestReadyForReview'],
  ] as const)
    assert.deepEqual(mutationOutcome(body, field, node, cid), { kind: 'unexpected' }, why);
});

test("a refused mutation keeps GitHub's message of the first GraphQL error, bounded; an error without a text message keeps only its code", () => {
  const refused = (errors: unknown[]) => mutationOutcome({ data: { convertPullRequestToDraft: null }, errors }, 'convertPullRequestToDraft', node, cid);
  assert.deepEqual(refused([{ message: 'Something went wrong while executing your query.' }, { message: 'second' }]), {
    kind: 'refused',
    code: 'GITHUB_GRAPHQL_ERROR',
    message: 'Something went wrong while executing your query.',
  });
  assert.deepEqual(refused([{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }]), {
    kind: 'refused',
    code: 'GITHUB_GRAPHQL_FORBIDDEN',
    message: 'Resource not accessible by integration',
  });
  assert.equal((refused([{ message: 'x'.repeat(2000) }]) as { message: string }).message.length, 512, 'bounded');
  assert.deepEqual(refused([{ message: 42 }]), { kind: 'refused', code: 'GITHUB_GRAPHQL_ERROR' }, 'a message that is not text is left out');
  assert.deepEqual(refused([{ type: 'FORBIDDEN' }, { message: 'of another error' }]), { kind: 'refused', code: 'GITHUB_GRAPHQL_FORBIDDEN' }, 'only the first');
});

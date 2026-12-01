// Pure reading of GitHub's answers: response status, rate limit, payload, pagination and issued grants (no request; the clock is a parameter).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessFailure, grantOf, httpResponse, nextPage, responseBody, responseDeferral } from '../../../src/platform/github/responses.js';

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

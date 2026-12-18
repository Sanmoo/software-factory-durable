import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sign } from 'node:crypto';
import { readFile, rm, chmod, symlink } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { createGitHubAccess } from '../../src/platform/github/index.js';
import { CredentialIssuanceError } from '../../src/contracts/index.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { createCodeRepository } from '../../src/code-repository/index.js';
import { remainingMs } from '../runner/budget.js';
import { fixture } from './github-access.fixture.js';

const scope = { repository: 'acme/project', installationId: 2, workflows: false, label: 'ready-for-agent' };

test('local GitHub fixture requires explicit REST selectors and grants only selected repositories from a multi-repository installation', async t => {
  const { root, executable } = await fixture(t);
  const unsigned = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(JSON.stringify({ iss: '1', iat: 1, exp: 601 })).toString('base64url')}`;
  const jwt = `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), await readFile(join(root, 'credentials/app.pem'))).toString('base64url')}`;
  const request = (selector: object) =>
    spawnSync(
      executable,
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        'POST',
        '--include',
        '-H',
        'X-GitHub-Api-Version: 2026-03-10',
        '--input',
        '-',
        '--',
        '/app/installations/2/access_tokens',
      ],
      {
        input: JSON.stringify({ ...selector, permissions: { metadata: 'read', issues: 'write' } }),
        encoding: 'utf8',
        env: { GH_TOKEN: jwt, NATIVE_FIXTURE: '1' },
        timeout: remainingMs(),
      },
    );
  for (const selector of [{}, { repository_names: ['project'] }, { repositories: [] }]) {
    const rejected = request(selector);
    assert.equal(rejected.status, 10, `must reject ${JSON.stringify(selector)}`);
    assert.equal(rejected.stdout, '', 'rejected selection must not issue a grant');
  }
  for (const [selector, expected] of [
    [{ repositories: ['project'] }, 'acme/project'],
    [{ repository_ids: [4] }, 'acme/other'],
  ] as const) {
    const granted = request(selector);
    assert.equal(granted.status, 0, granted.stderr);
    const body = JSON.parse(granted.stdout.split('\r\n\r\n')[1]!);
    assert.deepEqual(
      body.repositories.map((repo: { full_name: string }) => repo.full_name),
      [expected],
    );
  }
});

test('IssueTracker.checkAccess explicitly narrows a multi-repository installation and reports read access without certifying merge barriers', async t => {
  const options = await fixture(t);
  const tracker = createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) });
  const report = await tracker.checkAccess(scope);
  assert.equal(report.status, 'ok');
  assert.equal(report.identity?.appId, 1);
  assert.equal(report.identity?.installationId, 2);
  assert.equal(report.identity?.repositoryId, 3);
  assert.equal(report.certifiesMergeSafety, false);
  assert.equal(report.completeness, 'complete');
  assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret|PRIVATE KEY/);
});

test('CodeRepository.checkAccess validates the configured base under its own purpose, independently of tracker reads', async t => {
  const options = await fixture(t, 'repository');
  const repository = createCodeRepository({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) });
  const report = await repository.checkAccess(scope, 'main');
  assert.equal(report.status, 'ok');
  assert.equal(report.grant?.purpose, 'repository');
  assert.equal(report.grant?.permissions.contents, 'read');
  assert.equal(report.grant?.permissions.issues, undefined);
});

export { fixture, scope };

test('IssueTracker.checkAccess fails closed on denied reads without exposing response secrets', async t => {
  const options = await fixture(t, 'denied');
  const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
  assert.equal(report.status, 'blocked');
  assert.equal(report.code, 'GITHUB_ACCESS_DENIED');
  assert.equal(report.completeness, 'incomplete');
  assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret/);
});

test('IssueTracker.checkAccess does not claim native dependency support after a denied probe', async t => {
  const options = await fixture(t, 'dependency-denied');
  const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
  assert.equal(report.status, 'blocked');
  assert.equal(report.code, 'GITHUB_ACCESS_DENIED');
});

for (const [scenario, code] of [
  ['bad-payload', 'INVALID_GITHUB_PAYLOAD'],
  ['rate-limit', 'GITHUB_RATE_LIMITED'],
])
  test(`IssueTracker.checkAccess rejects ${scenario} without partial success or secret leakage`, async t => {
    const options = await fixture(t, scenario);
    const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
    assert.equal(report.status, 'blocked');
    assert.equal(report.code, code);
    assert.equal(report.completeness, 'incomplete');
    assert.ok(report.nextStep);
    if (scenario === 'rate-limit') {
      assert.equal(report.waitSeconds, 37);
      assert.equal(report.purpose, 'tracker');
      assert.equal(report.repository, 'acme/project');
    }
    assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret|synthetic-secret|PRIVATE KEY/);
  });

for (const unsafe of ['permissions', 'symlink'])
  test(`IssueTracker.checkAccess refuses ${unsafe} key without trying another identity`, async t => {
    const options = await fixture(t);
    const key = join(options.root, 'credentials/app.pem');
    if (unsafe === 'permissions') await chmod(key, 0o644);
    else {
      await rm(key);
      await symlink('absent.pem', key);
    }
    const report = await createIssueTracker({
      github: createGitHubAccess({ ...options, executable: '/does-not-exist', appId: 1, privateKeyFile: 'credentials/app.pem' }),
    }).checkAccess(scope);
    assert.equal(report.status, 'blocked');
    assert.notEqual(report.code, 'GITHUB_TRANSPORT_UNAVAILABLE');
    assert.doesNotMatch(JSON.stringify(report), /PRIVATE KEY/);
  });

for (const scenario of ['post-rate-limit-429', 'post-rate-limit-403']) {
  test(`IssueTracker.checkAccess preserves the wait on known rejected issuance: ${scenario}`, async t => {
    const options = await fixture(t, scenario);
    const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
    assert.equal(report.status, 'blocked');
    assert.equal(report.code, 'GITHUB_RATE_LIMITED');
    assert.equal(report.waitSeconds, 37);
    assert.equal(report.repository, 'acme/project');
    assert.equal(report.purpose, 'tracker');
    assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret|PRIVATE KEY|eyJ/);
    assert.doesNotMatch(report.nextStep ?? '', /unknown|reconcile/);
    assert.equal(options.native.tokenPosts, 1);
    assert.deepEqual(options.native.trace, ['GET /app', 'GET /app/installations/2', 'POST /app/installations/2/access_tokens']);
    assert.equal(await options.ghTrace(), '', 'known rejection must not reach operational gh');
    t.diagnostic(JSON.stringify({ ...options.native, operationalGhCalls: 0 }));
  });
}

for (const [scenario, refusal] of [
  ['post-refused-422', { code: 'GITHUB_QUERY_FAILED', status: 422, githubMessage: 'synthetic refusal 422\n  of the issuance' }],
  ['post-refused-429', { code: 'GITHUB_RATE_LIMITED', status: 429, githubMessage: 'synthetic refusal 429\n  of the issuance' }],
] as const)
  test(`a refused issuance keeps GitHub's HTTP status and message, never the token: ${scenario}`, async t => {
    const options = await fixture(t, scenario);
    const github = createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' });
    const error = await github.transient(scope, 'repository-fetch').then(
      () => null,
      (failure: unknown) => failure,
    );
    assert.ok(error instanceof CredentialIssuanceError);
    assert.deepEqual(
      { code: error.code, outcome: error.outcome, status: error.status, githubMessage: error.githubMessage },
      { ...refusal, outcome: 'known-rejected' },
    );
    assert.doesNotMatch(JSON.stringify({ ...error, message: error.message }), /synthetic-installation-secret|PRIVATE KEY|eyJ/);
  });

test('an issuance without an answer keeps neither a status nor a message', async t => {
  const options = await fixture(t, 'uncertain-post');
  const error = await createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' })
    .transient(scope, 'repository-fetch')
    .then(
      () => null,
      (failure: unknown) => failure,
    );
  assert.ok(error instanceof CredentialIssuanceError);
  assert.deepEqual([error.code, error.status, error.githubMessage], ['GITHUB_TOKEN_ISSUANCE_UNKNOWN', undefined, undefined]);
});

for (const [scenario, code] of [
  ['uncertain-post', 'GITHUB_TOKEN_ISSUANCE_UNKNOWN'],
  ['known-post-rejected', 'GITHUB_ACCESS_DENIED'],
  ['native-redirect', 'GITHUB_QUERY_FAILED'],
  ['native-version', 'GITHUB_API_VERSION_MISMATCH'],
  ['native-incomplete', 'GITHUB_TRANSPORT_UNAVAILABLE'],
  ['native-status', 'GITHUB_QUERY_FAILED'],
  ['native-duplicate', 'GITHUB_TRANSPORT_UNAVAILABLE'],
  ['native-oversize', 'GITHUB_TRANSPORT_UNAVAILABLE'],
])
  test(`IssueTracker.checkAccess native contract rejects ${scenario} with sanitized failure`, async t => {
    const options = await fixture(t, scenario);
    const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
    assert.equal(report.status, 'blocked');
    assert.equal(report.code, code);
    if (scenario === 'uncertain-post') {
      assert.match(report.nextStep, /outcome is unknown.*Do not repeat POST automatically/);
      assert.equal(report.waitSeconds, undefined);
    }
    if (scenario === 'uncertain-post' || scenario === 'known-post-rejected') {
      assert.equal(options.native.tokenPosts, 1);
      assert.deepEqual(options.native.trace, ['GET /app', 'GET /app/installations/2', 'POST /app/installations/2/access_tokens']);
      assert.equal(await options.ghTrace(), '');
      t.diagnostic(JSON.stringify({ ...options.native, operationalGhCalls: 0 }));
    }
    assert.doesNotMatch(JSON.stringify(report), /synthetic-secret|synthetic-installation-secret|PRIVATE KEY/);
  });

test('IssueTracker.checkAccess rejects an invalid token68 before operational gh use', async t => {
  const options = await fixture(t, 'token-trailing-lf');
  const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
  assert.equal(report.status, 'blocked');
  assert.equal(report.code, 'INVALID_CREDENTIAL_GRANT');
  assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret|PRIVATE KEY|eyJ/);
  assert.equal(options.native.tokenPosts, 1);
  assert.deepEqual(options.native.trace, ['GET /app', 'GET /app/installations/2', 'POST /app/installations/2/access_tokens']);
  assert.equal(await options.ghTrace(), '', 'invalid token must never reach operational gh');
  t.diagnostic(JSON.stringify({ ...options.native, operationalGhCalls: 0 }));
});

test('IssueTracker.checkAccess accepts an opaque RFC 6750 token without leaking it to argv or reports', async t => {
  const options = await fixture(t, 'opaque-token');
  const report = await createIssueTracker({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(scope);
  assert.equal(report.status, 'ok');
  assert.doesNotMatch(JSON.stringify(report), /synthetic-installation-secret/);
  assert.equal(await options.ghTrace(), 'gh api\ngh api\ngh api\n', 'valid punctuation and padding must reach operational gh');
});

test('CodeRepository.checkAccess reports only the exact missing minimum rights before issuance', async t => {
  const options = await fixture(t, 'missing-rights');
  const report = await createCodeRepository({ github: createGitHubAccess({ ...options, appId: 1, privateKeyFile: 'credentials/app.pem' }) }).checkAccess(
    scope,
    'main',
  );
  assert.equal(report.code, 'INSUFFICIENT_APP_PERMISSIONS');
  assert.equal(
    report.nextStep,
    'Operator must provide only the missing minimum installation permissions for repository: checks:read, statuses:read, actions:read, administration:read. Do not widen Workflows or retry issuance before correction.',
  );
});

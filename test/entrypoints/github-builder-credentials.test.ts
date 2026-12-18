import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { createBuilderCredentials, createGitHubAccess, createRepositoryFetchCredentials } from '../../src/platform/github/index.js';
import { githubWorld } from './github-world-fixture.js';

// Real issuer + App HTTPS contract; gh/GitHub and App HTTPS substituted by the local world fixture. NOT real GitHub evidence.
const repositories = [
  { name: 'acme/project', id: 3, installation: 2 },
  { name: 'acme/other', id: 4, installation: 2 },
];
// The credential context names the repository only (name and installation); `workflows` comes from the configured repository.
const identity = { repository: 'acme/project', installationId: 2 };
const project = { ...identity, workflows: false };
const branch = 'factory/3-0b9c6a52';
const head = 'd'.repeat(40);

/**
 * What the Builder's own `gh api` call does in the guest, with ITS delivered token (never the controller's): a POST of `body`, or a GET
 * without one. The HTTP status and the body of the answer.
 */
function builderGh(executable: string, token: string, endpoint: string, body?: object): Promise<{ status: number; body: unknown }> {
  return new Promise(resolve => {
    const child = execFile(
      executable,
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        body === undefined ? 'GET' : 'POST',
        '--include',
        '-H',
        'Accept: application/vnd.github+json',
        '-H',
        'X-GitHub-Api-Version: 2026-03-10',
        ...(body === undefined ? [] : ['--input', '-']),
        '--',
        endpoint,
      ],
      { env: { PATH: process.env.PATH ?? '', GH_TOKEN: token }, encoding: 'utf8' },
      (_error, stdout) => {
        const match = /^HTTP\/[\d.]+ (\d{3})[^\n]*\n[\s\S]*?\r?\n\r?\n([\s\S]*)$/.exec(stdout);
        resolve({ status: Number(match?.[1] ?? 0), body: match ? JSON.parse(match[2]!) : null });
      },
    );
    if (body === undefined) child.stdin?.end();
    else child.stdin?.end(JSON.stringify(body));
  });
}

test('the Builder start grant is reduced to its own repository and a read purpose; only the publication grant can publish; only metadata is serializable', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [] });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const credentials = createBuilderCredentials({ github, repositories: [project] });
  const grant = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity });
  assert.match(grant.delivery.token, /^synthetic-installation-secret-\d+-r3$/);
  assert.deepEqual(
    { ...grant.metadata, issuedAt: 'x', expiresAt: 'y' },
    {
      role: 'builder',
      purpose: 'builder-start',
      repository: 'acme/project',
      repositoryId: 3,
      installationId: 2,
      permissions: { metadata: 'read', contents: 'read', issues: 'read' },
      issuedAt: 'x',
      expiresAt: 'y',
    },
  );
  assert.doesNotMatch(JSON.stringify(grant.metadata), /synthetic-installation-secret/);
  assert.ok(Object.isFrozen(grant.delivery));
  const posts = (await world.trace()).filter(entry => entry.method === 'POST');
  assert.deepEqual(
    posts.map(entry => [entry.permissions, (entry as { repository?: string }).repository]),
    [[{ metadata: 'read', contents: 'read', issues: 'read' }, 'acme/project']],
    'one POST, one repository, no write/Workflows',
  );
  await assert.rejects(
    credentials.issue({ workId: 'w', executionId: 'e', repository: { repository: 'acme/other', installationId: 2 } }),
    /BUILDER_REPOSITORY_NOT_CONFIGURED/,
    'another repository is never widened into, even on the same installation',
  );
  assert.equal((await world.trace()).filter(entry => entry.method === 'POST').length, 1);
  // The publication grant is Contents W + Pull requests W for the own repository; the read-only start grant is refused by GitHub (the
  // token, not the Factory, enforces it).
  const publish = await credentials.issue({ workId: 'w', executionId: 'e2', repository: identity, purpose: 'builder-publish' });
  assert.deepEqual(
    [publish.metadata.purpose, publish.metadata.permissions],
    ['builder-publish', { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' }],
  );
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('access_tokens')).map(entry => entry.permissions),
    [
      { metadata: 'read', contents: 'read', issues: 'read' },
      { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' },
    ],
    'never Workflows, never another repository',
  );
  const ref = { ref: `refs/heads/${branch}`, sha: head };
  assert.equal((await builderGh(world.executable, grant.delivery.token, '/repos/acme/project/git/refs', ref)).status, 403);
  assert.equal((await builderGh(world.executable, publish.delivery.token, '/repos/acme/project/git/refs', ref)).status, 201);
  const draft = { title: 'T', head: branch, base: 'main', body: 'own', draft: true };
  assert.equal((await builderGh(world.executable, publish.delivery.token, '/repos/acme/project/pulls', draft)).status, 201);
  await assert.rejects(credentials.issue({ workId: 'w', executionId: 'e', repository: identity, purpose: 'admin' as never }), /BUILDER_PURPOSE_INVALID/);
});

test('revoke sends one DELETE /installation/token with the grant itself; revoked, already-invalid and unknown are distinct', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [] });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const credentials = createBuilderCredentials({ github, repositories: [project] });
  const first = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity });
  const revoked = await credentials.revoke(first);
  assert.deepEqual([revoked.kind, revoked.code], ['revoked', 'GITHUB_TOKEN_REVOKED']);
  assert.deepEqual(await world.revoked(), [first.delivery.token]);
  const deletes = (await world.trace()).filter(entry => entry.method === 'DELETE');
  assert.deepEqual(
    deletes.map(entry => [entry.endpoint, entry.credential]),
    [['/installation/token', 'installation']],
    'self-revocation with the installation token, never the App JWT',
  );
  // A second attempt finds the token no longer accepted: distinct from a revocation, and never a proof of cessation.
  const again = await credentials.revoke(first);
  assert.deepEqual([again.kind, again.code], ['already-invalid', 'GITHUB_TOKEN_NOT_ACCEPTED']);
  assert.match(again.nextStep, /not proof of cessation/i);
  // No response at all is unknown, never repeated (the other answers are the pure revocation outcome).
  const second = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity });
  await world.update(value => {
    value.transportFailures = ['/installation/token'];
  });
  const unknown = await credentials.revoke(second);
  assert.deepEqual([unknown.kind, unknown.code], ['unknown', 'GITHUB_REVOCATION_OUTCOME_UNKNOWN']);
  assert.equal(
    (await world.trace()).filter(entry => entry.method === 'DELETE').length,
    2,
    'one DELETE per answered revoke call, the transport failure leaves no response',
  );
  // A grant whose value is gone cannot be revoked: impossibility is reported without any request.
  const impossible = await credentials.revoke({ metadata: second.metadata, delivery: { token: '' } });
  assert.deepEqual([impossible.kind, impossible.code], ['impossible', 'GRANT_VALUE_UNAVAILABLE']);
  assert.doesNotMatch(JSON.stringify([revoked, again, unknown, impossible]), /synthetic-installation-secret/);
});

test('AC2: the host cache fetch credential is Contents read for a configured repository; an unknown issuance is never retried', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [] });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const fetch = createRepositoryFetchCredentials({ github, repositories: [project] });
  const grant = await fetch.fetch(project);
  assert.match(grant.token, /-r3$/);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.method === 'POST').map(entry => entry.permissions),
    [{ metadata: 'read', contents: 'read' }],
  );
  await assert.rejects(fetch.fetch({ repository: 'acme/other', installationId: 2, workflows: false }), /FETCH_REPOSITORY_NOT_CONFIGURED/);
  // Ticket 20 review: the host fetch credential is self-revoked after use.
  assert.equal((await fetch.revoke(grant)).kind, 'revoked');
  assert.deepEqual(await world.revoked(), [grant.token]);
});

test('an uncertain token POST throws GITHUB_TOKEN_ISSUANCE_UNKNOWN without a second POST', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [] }, 'uncertain-post');
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const credentials = createBuilderCredentials({ github, repositories: [project] });
  await assert.rejects(
    credentials.issue({ workId: 'w', executionId: 'e', repository: identity }),
    (error: Error & { outcome?: string }) => error.message === 'GITHUB_TOKEN_ISSUANCE_UNKNOWN' && error.outcome === 'unknown',
  );
  assert.equal(world.native.tokenPosts, 1);
});

test('in a private repository, the Builder grants read the Ticket and its comments with gh; a grant without the Issues permission cannot', async t => {
  const spec = `## Spec\n${'- O retry respeita o timeout configurado.\n'.repeat(300)}`;
  const world = await githubWorld(t, {
    repositories: [{ name: 'acme/project', id: 3, installation: 2, private: true }],
    issues: [
      {
        id: 7007,
        node_id: 'I_node7',
        number: 7,
        title: 'Retry the upload',
        body: 'The spec is in the comment.',
        state: 'open',
        state_reason: null,
        labels: [],
        user: { id: 9, login: 'dona', type: 'User' },
      },
    ],
    pulls: [],
    comments: [{ id: 61001, issue: 7, body: spec, user: { id: 9, login: 'dona', type: 'User' }, author_association: 'OWNER' }],
  });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const credentials = createBuilderCredentials({ github, repositories: [project] });
  const start = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity });
  const publish = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity, purpose: 'builder-publish' });
  for (const grant of [start, publish]) {
    const token = grant.delivery.token as string;
    const repository = await builderGh(world.executable, token, '/repos/acme/project');
    assert.deepEqual([repository.status, (repository.body as { private: boolean }).private], [200, true], grant.metadata.purpose);
    const issue = await builderGh(world.executable, token, '/repos/acme/project/issues/7');
    assert.deepEqual([issue.status, (issue.body as { title: string }).title], [200, 'Retry the upload'], grant.metadata.purpose);
    const comments = await builderGh(world.executable, token, '/repos/acme/project/issues/7/comments?per_page=100');
    assert.equal(comments.status, 200, grant.metadata.purpose);
    assert.deepEqual(
      (comments.body as { body: string; user: { login: string } }[]).map(item => [item.user.login, item.body]),
      [['dona', spec]],
    );
  }
  // A grant of the same repository without the Issues permission (the Host's fetch of the repository) reads neither the issue nor its comments.
  const fetch = await createRepositoryFetchCredentials({ github, repositories: [project] }).fetch(project);
  for (const endpoint of ['/repos/acme/project/issues/7', '/repos/acme/project/issues/7/comments?per_page=100'])
    assert.equal((await builderGh(world.executable, fetch.token, endpoint)).status, 403, endpoint);
});

test('with workflows: true, only the publication grant (the one the Checkpoint pushes with) asks for and receives Workflows W', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [], workflows: 'write' });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const declared = { ...project, workflows: true };
  const credentials = createBuilderCredentials({ github, repositories: [declared] });
  const publish = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity, purpose: 'builder-publish' });
  assert.deepEqual(publish.metadata.permissions, { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read', workflows: 'write' });
  const start = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity });
  assert.deepEqual(start.metadata.permissions, { metadata: 'read', contents: 'read', issues: 'read' });
  await createRepositoryFetchCredentials({ github, repositories: [declared] }).fetch(declared);
  const read = await github.read(declared, 'publication-read', async () => 'read');
  assert.equal(read.ok, true);
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('access_tokens')).map(entry => entry.permissions),
    [
      { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read', workflows: 'write' },
      { metadata: 'read', contents: 'read', issues: 'read' },
      { metadata: 'read', contents: 'read' },
      { metadata: 'read', contents: 'read', pull_requests: 'read', administration: 'read' },
    ],
    'Workflows W is asked for the publication grant only',
  );
});

test('with workflows: false, the publication grant has no Workflows even when the App holds it', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [], workflows: 'write' });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const credentials = createBuilderCredentials({ github, repositories: [project] });
  const publish = await credentials.issue({ workId: 'w', executionId: 'e', repository: identity, purpose: 'builder-publish' });
  assert.deepEqual(publish.metadata.permissions, { metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' });
  assert.deepEqual(
    (await world.trace()).filter(entry => entry.method === 'POST' && entry.endpoint.includes('access_tokens')).map(entry => entry.permissions),
    [{ metadata: 'read', contents: 'write', pull_requests: 'write', issues: 'read' }],
  );
});

test('with workflows: true and an App without the Workflows permission, the publication grant is refused with WORKFLOWS_PERMISSION_MISSING', async t => {
  const world = await githubWorld(t, { repositories, issues: [], pulls: [] });
  const github = createGitHubAccess({ root: world.root, executable: world.executable, appId: 1, privateKeyFile: 'credentials/app.pem' });
  const declared = { ...project, workflows: true };
  const credentials = createBuilderCredentials({ github, repositories: [declared] });
  await assert.rejects(
    credentials.issue({ workId: 'w', executionId: 'e', repository: identity, purpose: 'builder-publish' }),
    (error: Error & { outcome?: string }) => error.message === 'WORKFLOWS_PERMISSION_MISSING' && error.outcome === 'known-rejected',
  );
  assert.equal((await world.trace()).filter(entry => entry.method === 'POST').length, 0, 'nothing is issued');
});

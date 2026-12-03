import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { test, type TestContext } from 'node:test';
import { remainingMs } from '../runner/budget.js';
import { createIssueTracker } from '../../src/issue-tracker/index.js';
import { createGitHubAccess, type GhOutcome, type GhPort } from '../../src/platform/github/index.js';
import { githubWorld, issue, pull, worldScope, type World } from './github-world-fixture.js';

// The world answers the same through its executable (a gh process per request) and through its in-process port.
const initial: World = { issues: [issue(3), issue(4)], pulls: [pull(5)], comments: [], pageSize: 1 };
const appJwt = 'synthetic.app.jwt';
const token = 'synthetic-installation-secret-1-r3';
const requests: { method: string; endpoint: string; token: string; input?: object; native?: boolean }[] = [
  { method: 'GET', endpoint: '/app', token: appJwt, native: true },
  { method: 'GET', endpoint: '/app/installations/2', token: appJwt, native: true },
  {
    method: 'POST',
    endpoint: '/app/installations/2/access_tokens',
    token: appJwt,
    native: true,
    input: { permissions: { issues: 'write', metadata: 'read' }, repositories: ['project'] },
  },
  { method: 'GET', endpoint: '/repos/acme/project', token },
  { method: 'GET', endpoint: '/repos/acme/project/issues?state=open&per_page=100', token },
  { method: 'GET', endpoint: '/repos/acme/project/issues/4', token },
  { method: 'GET', endpoint: '/repos/acme/project/issues/9', token },
  { method: 'POST', endpoint: '/repos/acme/project/issues/3/comments', token, input: { body: 'A question' } },
  { method: 'GET', endpoint: '/repos/acme/project/issues/3/comments?per_page=100', token },
  { method: 'GET', endpoint: '/repos/acme/project/unknown', token },
  { method: 'GET', endpoint: '/repos/acme/project', token: 'not-an-installation-token' },
  { method: 'DELETE', endpoint: '/installation/token', token },
  { method: 'GET', endpoint: '/repos/acme/project', token },
];

const throughExecutable =
  (executable: string): GhPort =>
  ({ argv, env, input }) =>
    new Promise<GhOutcome>(resolve => {
      const child = execFile(executable, argv as string[], { env, encoding: 'utf8', timeout: remainingMs() }, (error, stdout) =>
        resolve({ stdout, code: error ? Number((error as { code?: unknown }).code) : 0 }),
      );
      child.stdin?.end(input);
    });

async function answers(t: TestContext, inProcess: boolean): Promise<GhOutcome[]> {
  const world = await githubWorld(t, initial, 'world', { inProcess });
  const gh = inProcess ? world.gh! : throughExecutable(world.executable);
  const outcomes: GhOutcome[] = [];
  for (const request of requests) {
    const argv = ['api', '--hostname', 'github.com', '--method', request.method, '--include', '-H', 'Accept: application/vnd.github+json'];
    argv.push('-H', 'X-GitHub-Api-Version: 2026-03-10', ...(request.input ? ['--input', '-'] : []), '--', request.endpoint);
    const env = { PATH: process.env.PATH ?? '', GH_TOKEN: request.token, ...(request.native ? { NATIVE_FIXTURE: '1' } : {}) };
    const outcome = await gh({ argv, env, cwd: world.root, ...(request.input ? { input: JSON.stringify(request.input) } : {}) });
    // Instants are the world's clock at the request; everything else must be byte for byte the same.
    outcomes.push({ ...outcome, stdout: outcome.stdout.replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<instant>') });
  }
  return outcomes;
}

test('the GitHub world answers the same requests the same through its gh executable and through its in-process port', async t => {
  let executable: GhOutcome[] = [];
  let port: GhOutcome[] = [];
  await t.test('through the executable', async t => {
    executable = await answers(t, false);
  });
  await t.test('through the port', async t => {
    port = await answers(t, true);
  });
  assert.equal(port.length, requests.length);
  assert.deepEqual(port, executable);
  // The set reaches success, pagination, refusals and failures, not only one kind of answer.
  assert.deepEqual(
    port.map(outcome => outcome.code),
    [0, 0, 0, 0, 0, 0, 1, 0, 0, 11, 13, 0, 1],
  );
  assert.match(port[4]!.stdout, /^link: <https:\/\/api\.github\.com\/repositories\/3\/issues\?state=open&per_page=100&page=2>; rel="next"\r$/m);
  assert.match(port[12]!.stdout, /^HTTP\/2\.0 401 /);
});

test('GitHub access sends its gh invocations to the port it is given, and a port that cannot answer is a transport failure, as a gh process that could not run', async t => {
  const world = await githubWorld(t, initial, 'world', { inProcess: true });
  const access = (gh: GhPort) => createIssueTracker({ github: createGitHubAccess({ root: world.root, gh, appId: 1, privateKeyFile: 'credentials/app.pem' }) });
  const answered: string[] = [];
  const reached = await access(invocation => {
    answered.push(invocation.argv.at(-1)!);
    return world.gh!(invocation);
  }).checkAccess(worldScope);
  assert.deepEqual(answered.slice(0, 2), ['/repos/acme/project', '/repos/acme/project/issues?per_page=100&page=1'], JSON.stringify(reached));
  for (const gh of [() => Promise.reject(new Error('unreachable')), () => Promise.resolve({ stdout: '', code: 2 })]) {
    const report = await access(gh).checkAccess(worldScope);
    assert.deepEqual([report.status, report.status === 'blocked' ? report.code : null], ['blocked', 'GITHUB_TRANSPORT_UNAVAILABLE']);
  }
});

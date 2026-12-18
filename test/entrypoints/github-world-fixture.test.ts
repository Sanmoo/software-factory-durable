import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { remainingMs } from '../runner/budget.js';
import { closeWorld, githubWorld, issue, pull } from './github-world-fixture.js';

const token = 'synthetic-installation-secret-1-r3';

type WorldUnderTest = Awaited<ReturnType<typeof githubWorld>>;

/** One request to the world: through its in-process port when it has one, otherwise through a process of its executable. */
function gh(world: WorldUnderTest, method: string, endpoint: string, body?: object, credential = token): Promise<{ code: number; stdout: string }> {
  const argv = ['api', '--hostname', 'github.com', '--method', method, '--include', '-H', 'X-GitHub-Api-Version: 2026-03-10'];
  argv.push(...(body === undefined ? [] : ['--input', '-']), '--', endpoint);
  const env = { PATH: process.env.PATH ?? '', GH_TOKEN: credential };
  const input = body === undefined ? undefined : JSON.stringify(body);
  if (world.gh) return world.gh({ argv, env, cwd: world.root, ...(input === undefined ? {} : { input }) });
  return new Promise(resolve => {
    const child = execFile(world.executable, argv, { env, encoding: 'utf8', timeout: remainingMs() }, (error, stdout) =>
      resolve({ code: error ? Number(error.code) : 0, stdout }),
    );
    child.stdin?.end(input);
  });
}

const payload = (stdout: string) => JSON.parse(stdout.split('\r\n\r\n')[1]!) as { number?: number; body?: string }[];

// Processes of the world's executable race the test's updates for the turn of the server's queue: the one case here that needs them.
test('gh writes racing the test updates of the world lose neither write', { timeout: remainingMs() }, async t => {
  const world = await githubWorld(t, { issues: [issue(1)], pulls: [] });
  const rounds = 12;
  const results = await Promise.all(
    Array.from({ length: rounds }, (_, i) => [
      gh(world, 'POST', '/repos/acme/project/issues/1/comments', { body: `answer ${i}` }),
      world.update(w => {
        w.issues.push(issue(100 + i));
      }),
    ]).flat(),
  );
  for (const result of results) if (result) assert.equal(result.code, 0, result.stdout);

  const issues = await gh(world, 'GET', '/repos/acme/project/issues?state=all&per_page=100');
  const comments = await gh(world, 'GET', '/repos/acme/project/issues/1/comments?per_page=100');
  assert.deepEqual(
    payload(issues.stdout)
      .map(i => i.number)
      .sort((a, b) => a! - b!),
    [1, ...Array.from({ length: rounds }, (_, i) => 100 + i)],
  );
  assert.deepEqual(
    payload(comments.stdout)
      .map(c => c.body)
      .sort(),
    Array.from({ length: rounds }, (_, i) => `answer ${i}`).sort(),
  );
});

test(
  'a world goes in the order it must: its processes stop before its directory, and the directory goes even when they do not stop cleanly',
  { timeout: remainingMs() },
  async () => {
    const order: string[] = [];
    await closeWorld(
      async () => void order.push('processes stopped'),
      async () => void order.push('directory removed'),
    );
    assert.deepEqual(order, ['processes stopped', 'directory removed'], 'the directory never goes under a process that still serves the world');
    const failed: string[] = [];
    await assert.rejects(
      closeWorld(
        async () => {
          failed.push('processes stopped');
          throw new Error('the processes of the world refused to stop');
        },
        async () => void failed.push('directory removed'),
      ),
      /refused to stop/,
    );
    assert.deepEqual(
      failed,
      ['processes stopped', 'directory removed'],
      'the directory goes even when its processes did not stop, and the failure reaches the test',
    );
  },
);

test('a request reads its input from stdin and answers with the status and the exit code of gh', { timeout: remainingMs() }, async t => {
  const world = await githubWorld(t, { issues: [issue(1)], pulls: [] }, 'world', { inProcess: true });
  const created = await gh(world, 'POST', '/repos/acme/project/issues/1/comments', { body: 'two words\nand a line' });
  assert.equal(created.code, 0);
  assert.match(created.stdout, /^HTTP\/2\.0 201 Test\r\n/);
  const missing = await gh(world, 'GET', '/repos/acme/project/issues/2');
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /^HTTP\/2\.0 404 Test\r\n[\s\S]*\{"message":"Not Found"\}$/);
  const refused = await gh(world, 'DELETE', '/repos/acme/project/issues/1');
  assert.deepEqual(refused, { code: 16, stdout: '' });
  assert.deepEqual(
    (await world.trace()).map(e => [e.method, e.endpoint, e.body]),
    [
      ['POST', '/repos/acme/project/issues/1/comments', 'two words\nand a line'],
      ['GET', '/repos/acme/project/issues/2', undefined],
    ],
  );
});

test(
  'the stacks listing pages like GitHub: past its page size it answers a Link with the next and last pages, by repository id',
  { timeout: remainingMs() },
  async t => {
    const stacks = [1, 2].map(number => ({ id: 100 + number, number, open: true, base: { ref: 'main' }, pull_requests: [] }));
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': stacks } }, 'world', { inProcess: true });
    const listed = await gh(world, 'GET', '/repos/acme/project/stacks?per_page=1');
    assert.equal(listed.code, 0, listed.stdout);
    assert.match(
      listed.stdout,
      /^link: <https:\/\/api\.github\.com\/repositories\/3\/stacks\?per_page=1&page=2>; rel="next", <https:\/\/api\.github\.com\/repositories\/3\/stacks\?per_page=1&page=2>; rel="last"\r$/m,
    );
    assert.deepEqual(
      payload(listed.stdout).map(stack => stack.number),
      [1],
    );
  },
);

test('GET /pulls filters by state and head as GitHub does, and a pull request is read by number', { timeout: remainingMs() }, async t => {
  const own = { ref: 'factory/1-x', repo: { id: 3 } };
  const world = await githubWorld(
    t,
    {
      issues: [],
      pulls: [pull(4, { head: own }), pull(5, { head: own, state: 'closed' }), pull(6), pull(7, { state: 'closed' })],
    },
    'world',
    { inProcess: true },
  );
  const numbers = async (query: string) => payload((await gh(world, 'GET', `/repos/acme/project/pulls?per_page=100&${query}`)).stdout).map(item => item.number);
  assert.deepEqual(await numbers('state=all&head=acme%3Afactory%2F1-x'), [4, 5]);
  assert.deepEqual(await numbers('state=closed&head=acme%3Afactory%2F1-x'), [5]);
  assert.deepEqual(await numbers('state=open&head=acme%3Afactory%2F1-x'), [4]);
  assert.deepEqual(await numbers('state=all&head=acme%3Afactory%2Fnone'), []);
  assert.deepEqual(await numbers('state=all'), [4, 5, 6, 7]);
  const read = await gh(world, 'GET', '/repos/acme/project/pulls/7');
  assert.equal(read.code, 0, read.stdout);
  assert.deepEqual(JSON.parse(read.stdout.split('\r\n\r\n')[1]!).html_url, 'https://github.com/acme/project/pull/7');
  assert.equal((await gh(world, 'GET', '/repos/acme/project/pulls/8')).code, 1, 'an unknown pull request is a 404');
});

const readyMutation =
  'mutation($id: ID!, $cid: String) { markPullRequestReadyForReview(input: {pullRequestId: $id, clientMutationId: $cid}) { clientMutationId pullRequest { id number isDraft headRefOid } } }';
const toDraftMutation =
  'mutation($id: ID!, $cid: String) { convertPullRequestToDraft(input: {pullRequestId: $id, clientMutationId: $cid}) { clientMutationId pullRequest { id number isDraft headRefOid } } }';
const answer = (stdout: string) =>
  JSON.parse(stdout.split('\r\n\r\n')[1]!) as {
    data?: Record<string, { pullRequest: { isDraft: boolean } } | null>;
    errors?: { type: string; message: string }[];
    draft?: boolean;
  };
const FORBIDDEN = [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }];
const publicWorld = { issues: [], pulls: [pull(7, { draft: true }), pull(8, { draft: false })], checks: {} };

// A private repository applies the two draft/ready mutations only to a grant that carries Contents W: Pull requests W alone, and with
// Contents R, are refused. The double answers the same, so a grant too narrow for a private repository fails a test.
test(
  'in a private repository both draft/ready mutations need contents W: without it they answer FORBIDDEN and the pull request does not change',
  { timeout: remainingMs() },
  async t => {
    const world = await githubWorld(t, { ...publicWorld, repositories: [{ name: 'acme/project', id: 3, installation: 2, private: true }] }, 'world', {
      inProcess: true,
    });
    const narrow = await world.mint({ metadata: 'read', pull_requests: 'write' });
    const reading = await world.mint({ metadata: 'read', contents: 'read', pull_requests: 'write' });
    const attempts = [
      await gh(world, 'POST', 'graphql', { query: readyMutation, variables: { id: 'PR_node7', cid: 'c-980-1' } }, narrow),
      await gh(world, 'POST', 'graphql', { query: toDraftMutation, variables: { id: 'PR_node8', cid: 'c-980-2' } }, narrow),
      await gh(world, 'POST', 'graphql', { query: readyMutation, variables: { id: 'PR_node7', cid: 'c-980-3' } }, reading),
    ];
    for (const attempt of attempts) {
      assert.equal(attempt.code, 1, 'the answer carries GraphQL errors, as the real service answers them');
      assert.match(attempt.stdout, /^HTTP\/2\.0 200 Test\r\n/);
      assert.deepEqual(answer(attempt.stdout).errors, FORBIDDEN);
    }
    const readPull = async (number: number) => answer((await gh(world, 'GET', `/repos/acme/project/pulls/${number}`, undefined, narrow)).stdout);
    assert.deepEqual([(await readPull(7)).draft, (await readPull(8)).draft], [true, false], 'refused: both pull requests stay as they were');
    const gaining = await world.mint({ metadata: 'read', contents: 'write', pull_requests: 'write' });
    const ready = await gh(world, 'POST', 'graphql', { query: readyMutation, variables: { id: 'PR_node7', cid: 'c-980-4' } }, gaining);
    assert.deepEqual([ready.code, answer(ready.stdout).data!.markPullRequestReadyForReview!.pullRequest.isDraft], [0, false]);
  },
);

test('in a public repository a token with only pull requests W still applies both draft/ready mutations', { timeout: remainingMs() }, async t => {
  const world = await githubWorld(t, publicWorld, 'world', { inProcess: true });
  const narrow = await world.mint({ metadata: 'read', pull_requests: 'write' });
  const ready = await gh(world, 'POST', 'graphql', { query: readyMutation, variables: { id: 'PR_node7', cid: 'c-980-5' } }, narrow);
  const toDraft = await gh(world, 'POST', 'graphql', { query: toDraftMutation, variables: { id: 'PR_node8', cid: 'c-980-6' } }, narrow);
  assert.deepEqual(
    [
      ready.code,
      answer(ready.stdout).data!.markPullRequestReadyForReview!.pullRequest.isDraft,
      toDraft.code,
      answer(toDraft.stdout).data!.convertPullRequestToDraft!.pullRequest.isDraft,
    ],
    [0, false, 0, true],
  );
});

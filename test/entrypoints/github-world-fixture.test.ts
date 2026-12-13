import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { remainingMs } from '../runner/budget.js';
import { githubWorld, issue } from './github-world-fixture.js';

const token = 'synthetic-installation-secret-1-r3';

function gh(executable: string, method: string, endpoint: string, body?: object): Promise<{ code: number; stdout: string }> {
  return new Promise(resolve => {
    const child = execFile(
      executable,
      [
        'api',
        '--hostname',
        'github.com',
        '--method',
        method,
        '--include',
        '-H',
        'X-GitHub-Api-Version: 2026-03-10',
        ...(body === undefined ? [] : ['--input', '-']),
        '--',
        endpoint,
      ],
      { env: { PATH: process.env.PATH ?? '', GH_TOKEN: token }, encoding: 'utf8', timeout: remainingMs() },
      (error, stdout) => resolve({ code: error ? Number(error.code) : 0, stdout }),
    );
    child.stdin?.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

const payload = (stdout: string) => JSON.parse(stdout.split('\r\n\r\n')[1]!) as { number?: number; body?: string }[];

test('gh writes racing the test updates of the world lose neither write', { timeout: remainingMs() }, async t => {
  const world = await githubWorld(t, { issues: [issue(1)], pulls: [] });
  const rounds = 12;
  const results = await Promise.all(
    Array.from({ length: rounds }, (_, i) => [
      gh(world.executable, 'POST', '/repos/acme/project/issues/1/comments', { body: `answer ${i}` }),
      world.update(w => {
        w.issues.push(issue(100 + i));
      }),
    ]).flat(),
  );
  for (const result of results) if (result) assert.equal(result.code, 0, result.stdout);

  const issues = await gh(world.executable, 'GET', '/repos/acme/project/issues?state=all&per_page=100');
  const comments = await gh(world.executable, 'GET', '/repos/acme/project/issues/1/comments?per_page=100');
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

test('a request reads its input from stdin and answers with the status and the exit code of gh', { timeout: remainingMs() }, async t => {
  const world = await githubWorld(t, { issues: [issue(1)], pulls: [] });
  const created = await gh(world.executable, 'POST', '/repos/acme/project/issues/1/comments', { body: 'two words\nand a line' });
  assert.equal(created.code, 0);
  assert.match(created.stdout, /^HTTP\/2\.0 201 Test\r\n/);
  const missing = await gh(world.executable, 'GET', '/repos/acme/project/issues/2');
  assert.equal(missing.code, 1);
  assert.match(missing.stdout, /^HTTP\/2\.0 404 Test\r\n[\s\S]*\{"message":"Not Found"\}$/);
  const refused = await gh(world.executable, 'DELETE', '/repos/acme/project/issues/1');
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
    const world = await githubWorld(t, { issues: [], pulls: [], stacks: { 'acme/project': stacks } });
    const listed = await gh(world.executable, 'GET', '/repos/acme/project/stacks?per_page=1');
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

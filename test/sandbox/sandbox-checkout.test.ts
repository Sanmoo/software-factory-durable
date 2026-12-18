import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile, access } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createCheckouts, gitEnvironment } from '../../src/sandbox/checkout.js';
import { CredentialIssuanceError } from '../../src/contracts/index.js';

// Real git on temporary local fixture repositories; GitHub is substituted by a file:// upstream and a credential double.
// Proves the host bare cache and its copies, NOT the real GitHub fetch or guest use.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      PATH: '/usr/bin:/bin',
      HOME: cwd,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_AUTHOR_NAME: 'f',
      GIT_AUTHOR_EMAIL: 'f@x',
      GIT_COMMITTER_NAME: 'f',
      GIT_COMMITTER_EMAIL: 'f@x',
    },
  }).trim();

async function upstream(dir: string, name: string) {
  const path = join(dir, name);
  await mkdir(path);
  git(path, 'init', '-q', '-b', 'main');
  await writeFile(join(path, 'README.md'), `# ${name}\n`);
  await writeFile(join(path, '.gitattributes'), '* filter=canary\n');
  await mkdir(join(path, '.githooks'));
  await writeFile(join(path, '.githooks', 'post-checkout'), `#!/bin/sh\ntouch ${join(dir, 'HOOK_RAN')}\n`, { mode: 0o755 });
  git(path, 'add', '.');
  git(path, 'commit', '-q', '-m', 'initial');
  return { path, head: git(path, 'rev-parse', 'HEAD') };
}

async function world(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-checkout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // A hostile personal profile of the host account: global config with hooks/templates/filters. Must never apply.
  const home = join(dir, 'home');
  await mkdir(join(home, 'hooks'), { recursive: true });
  await writeFile(join(home, 'hooks', 'post-checkout'), `#!/bin/sh\ntouch ${join(dir, 'PERSONAL_HOOK_RAN')}\n`, { mode: 0o755 });
  await writeFile(
    join(home, '.gitconfig'),
    `[core]\n\thooksPath = ${join(home, 'hooks')}\n[init]\n\ttemplateDir = ${home}\n[filter "canary"]\n\tsmudge = touch ${join(dir, 'FILTER_RAN')}; cat\n`,
  );
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(async () => {
    process.env.HOME = previousHome;
  });
  /** A fresh directory the copies of one attempt are created in. */
  const directory = async (name: string) => {
    const path = join(dir, 'copies', name);
    await mkdir(path, { recursive: true, mode: 0o700 });
    return path;
  };
  return { dir, root, directory };
}

const request = (directory: string, repository: string, repositoryId: number) => ({
  directory,
  name: 'copy',
  repository,
  repositoryId,
  installationId: 2,
  base: 'main',
});

test('the gh credential helper runs with its configuration in the private home and telemetry off; without a token there is no gh', () => {
  const env = gitEnvironment('/private/home', 'secret');
  assert.equal(env.GH_CONFIG_DIR, '/private/home');
  assert.equal(env.GH_TELEMETRY, '0');
  assert.deepEqual(
    Object.keys(gitEnvironment('/private/home')).filter(key => key.startsWith('GH_')),
    [],
  );
});

test('AC2/AC3: Factory-exclusive bare cache, then an independent no-hardlinks copy; no repo or personal hooks/filters run on the host', async t => {
  const w = await world(t);
  const project = await upstream(w.dir, 'project');
  const fetches: string[] = [];
  const checkouts = createCheckouts({
    root: w.root,
    remoteUrl: () => `file://${project.path}`,
    fetch: {
      revoke: async () => ({ kind: 'revoked' as const, nextStep: 'synthetic' }),
      async fetch(scope) {
        fetches.push(scope.repository);
        return { token: 'synthetic-fetch-token', expiresAt: new Date(Date.now() + 3600000).toISOString() };
      },
    },
  });
  const directory = await w.directory('a');
  const result = await checkouts.investigationClone(request(directory, 'acme/project', 3));
  assert.deepEqual(result, { status: 'success', path: join(directory, 'copy'), commit: project.head });
  const copy = join(directory, 'copy');
  assert.equal(git(copy, 'rev-parse', 'HEAD'), project.head);
  await assert.rejects(access(join(copy, '.git', 'objects', 'info', 'alternates')), 'no alternates/shared/reference');
  for (const name of await readdir(join(copy, '.git', 'objects'), { recursive: true })) {
    const info = await lstat(join(copy, '.git', 'objects', name));
    if (info.isFile()) assert.equal(info.nlink, 1, `object ${name} is an independent copy (no hardlink)`);
  }
  assert.deepEqual(await readdir(join(copy, '.git', 'hooks')).catch(() => []), [], 'no hooks installed from any template');
  for (const canary of ['HOOK_RAN', 'PERSONAL_HOOK_RAN', 'FILTER_RAN'])
    await assert.rejects(access(join(w.dir, canary)), `${canary}: nothing executed on the host`);
  // Cache: per repository, outside every copy, bare and private.
  const cache = join(w.root, 'cache', 'git', '3.git');
  assert.equal(git(cache, 'rev-parse', '--is-bare-repository'), 'true');
  assert.equal((await lstat(join(w.root, 'cache'))).mode & 0o777, 0o700);
  assert.deepEqual(fetches, ['acme/project']);
  assert.doesNotMatch(git(copy, 'config', '--list') + git(cache, 'config', '--list'), /synthetic-fetch-token/);
});

test('AC2/AC3: same repository is sequenced fetch -> completed clone; distinct repositories proceed in parallel; copies share no writable metadata', async t => {
  const w = await world(t);
  const repos = { 'acme/project': await upstream(w.dir, 'project'), 'acme/lib': await upstream(w.dir, 'lib') };
  const events: string[] = [];
  let releaseLib!: () => void;
  const libGate = new Promise<void>(resolve => {
    releaseLib = resolve;
  });
  const envs = { a: await w.directory('a'), b: await w.directory('b'), c: await w.directory('c') };
  const checkouts = createCheckouts({
    root: w.root,
    remoteUrl: scope => `file://${repos[scope.repository as keyof typeof repos].path}`,
    fetch: {
      revoke: async () => ({ kind: 'revoked' as const, nextStep: 'synthetic' }),
      async fetch(scope) {
        const cloned = (
          await Promise.all(
            [envs.a, envs.b].map(env =>
              access(join(env, 'copy', '.git')).then(
                () => 1,
                () => 0,
              ),
            ),
          )
        ).reduce((x, y) => x + y, 0);
        events.push(`fetch:${scope.repository}:${cloned ? 'project-cloned' : 'none-cloned'}`);
        if (scope.repository === 'acme/lib') await libGate;
        return { token: 't', expiresAt: new Date(Date.now() + 3600000).toISOString() };
      },
    },
  });
  const lib = checkouts.investigationClone(request(envs.c, 'acme/lib', 4));
  while (!events.length) await new Promise(resolve => setTimeout(resolve, 2)); // lib is now inside its fetch, holding its own repository
  const [a, b] = await Promise.all([
    checkouts.investigationClone(request(envs.a, 'acme/project', 3)),
    checkouts.investigationClone(request(envs.b, 'acme/project', 3)),
  ]);
  assert.equal(a.status, 'success');
  assert.equal(b.status, 'success');
  assert.deepEqual(
    events,
    ['fetch:acme/lib:none-cloned', 'fetch:acme/project:none-cloned', 'fetch:acme/project:project-cloned'],
    'project proceeded while lib was still fetching (no global mutex); the second project fetch waited for the first clone',
  );
  releaseLib();
  assert.equal((await lib).status, 'success');
  const [checkoutA, checkoutB] = [join(envs.a, 'copy'), join(envs.b, 'copy')];
  const inodes = async (path: string) =>
    new Set(
      (
        await Promise.all(
          (await readdir(join(path, '.git'), { recursive: true })).map(async name => {
            const info = await lstat(join(path, '.git', name));
            return info.isFile() ? `${info.dev}:${info.ino}` : '';
          }),
        )
      ).filter(Boolean),
    );
  const [first, second] = [await inodes(checkoutA), await inodes(checkoutB)];
  assert.equal([...first].filter(inode => second.has(inode)).length, 0, 'no shared writable Git metadata between copies');
});

test('review 9: cache mutation is serialised across processes by a per-repository flock; an interrupted mutation is refused, not repaired', async t => {
  const { spawn } = await import('node:child_process');
  const w = await world(t);
  const project = await upstream(w.dir, 'project');
  let fetches = 0;
  const options = {
    root: w.root,
    lockWaitSeconds: 1,
    remoteUrl: () => `file://${project.path}`,
    fetch: {
      revoke: async () => ({ kind: 'revoked' as const, nextStep: 'synthetic' }),
      async fetch() {
        fetches++;
        return { token: 't', expiresAt: new Date(Date.now() + 3600000).toISOString() };
      },
    },
  };
  // First preparation creates the cache and leaves an idle state.
  assert.equal((await createCheckouts(options).investigationClone(request(await w.directory('1'), 'acme/project', 3))).status, 'success');
  assert.deepEqual(JSON.parse(await readFile(join(w.root, 'cache', 'git', '3.state.json'), 'utf8')).state, 'idle');
  // Ticket 26: the mutation declares the git-lock discipline its reconciliation relies on (each git ran under `<id>.git.lock`).
  assert.equal(JSON.parse(await readFile(join(w.root, 'cache', 'git', '3.state.json'), 'utf8')).lock, 'git-flock-v1');
  // Another process (another owner) holds the repository lock: this one never mutates the cache.
  const holder = spawn('/usr/bin/flock', ['--exclusive', join(w.root, 'cache', 'git', '3.lock'), '/bin/sh', '-c', 'echo held; exec cat'], {
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  await new Promise(resolve => holder.stdout!.once('data', resolve));
  t.after(async () => {
    holder.stdin!.end();
  });
  const before = await readFile(join(w.root, 'cache', 'git', '3.state.json'), 'utf8');
  const env2 = await w.directory('2');
  assert.deepEqual(await createCheckouts(options).investigationClone(request(env2, 'acme/project', 3)), {
    status: 'failure',
    code: 'CACHE_LOCK_UNAVAILABLE',
  });
  assert.equal(await readFile(join(w.root, 'cache', 'git', '3.state.json'), 'utf8'), before, 'cache state untouched while another process holds the lock');
  await assert.rejects(access(join(env2, 'copy')));
  holder.stdin!.end();
  await new Promise(resolve => holder.once('exit', resolve));
  // A crash mid-mutation leaves 'mutating': the next owner refuses to touch the cache until reconciled.
  await writeFile(join(w.root, 'cache', 'git', '3.state.json'), JSON.stringify({ version: 1, state: 'mutating', pid: 1, at: new Date().toISOString() }));
  const env3 = await w.directory('3');
  assert.deepEqual(await createCheckouts(options).investigationClone(request(env3, 'acme/project', 3)), {
    status: 'failure',
    code: 'CACHE_RECONCILIATION_REQUIRED',
  });
  await assert.rejects(access(join(env3, 'copy')));
  assert.equal(JSON.parse(await readFile(join(w.root, 'cache', 'git', '3.state.json'), 'utf8')).state, 'mutating', 'never repaired automatically');
  assert.ok(fetches >= 1);
});

test('ticket 20 review: the host fetch credential is self-revoked right after the fetch, also when the fetch fails', async t => {
  const w = await world(t);
  const project = await upstream(w.dir, 'project');
  const revoked: string[] = [];
  const fetch = {
    async fetch() {
      return { token: `synthetic-fetch-token-${revoked.length}`, expiresAt: new Date(Date.now() + 3600000).toISOString() };
    },
    async revoke(grant: { token: string }) {
      revoked.push(grant.token);
      return { kind: 'revoked' as const, code: 'GITHUB_TOKEN_REVOKED', nextStep: 'synthetic' };
    },
  };
  const checkouts = createCheckouts({ root: w.root, remoteUrl: () => `file://${project.path}`, fetch });
  const env = await w.directory('r');
  assert.equal((await checkouts.investigationClone(request(env, 'acme/project', 3))).status, 'success');
  assert.deepEqual(revoked, ['synthetic-fetch-token-0']);
  const broken = createCheckouts({ root: w.root, remoteUrl: () => `file://${join(w.dir, 'missing')}`, fetch });
  const other = await w.directory('s');
  assert.notEqual((await broken.investigationClone(request(other, 'acme/missing', 9))).status, 'success');
  assert.deepEqual(revoked, ['synthetic-fetch-token-0', 'synthetic-fetch-token-1'], 'a failed fetch still revokes its credential');
});

test('a fetch credential that does not come leaves the cause of the issuance in the detail, from its fields only and never the token', async t => {
  const w = await world(t);
  const token = 'ghs_' + 'syntheticFetchTokenInAMessage';
  const failing = (error: unknown) =>
    createCheckouts({
      root: w.root,
      remoteUrl: () => `file://${join(w.dir, 'never-fetched')}`,
      fetch: {
        revoke: async () => ({ kind: 'revoked' as const, nextStep: 'synthetic' }),
        fetch: async () => {
          throw error;
        },
      },
    });
  const refused = new CredentialIssuanceError('GITHUB_RATE_LIMITED', 'known-rejected', `retry ${token}`, 429, 'API rate limit\n exceeded\u0007');
  assert.deepEqual(await failing(refused).investigationClone(request(await w.directory('g'), 'acme/project', 3)), {
    status: 'failure',
    code: 'CHECKOUT_FETCH_CREDENTIAL_UNAVAILABLE',
    detail: 'GITHUB_RATE_LIMITED HTTP 429: API rate limit exceeded',
  });
  // An error that is not GitHub's issuance keeps only its class: its free message may carry anything, the token included.
  assert.deepEqual(await failing(new TypeError(`bad ${token}`)).investigationClone(request(await w.directory('o'), 'acme/project', 3)), {
    status: 'failure',
    code: 'CHECKOUT_FETCH_CREDENTIAL_UNAVAILABLE',
    detail: 'TypeError',
  });
  const long = new CredentialIssuanceError('GITHUB_QUERY_FAILED', 'known-rejected', 'x', 422, 'm'.repeat(600));
  const bounded = await failing(long).investigationClone(request(await w.directory('l'), 'acme/project', 3));
  assert.deepEqual(
    [bounded.status === 'success' ? null : bounded.detail?.length, JSON.stringify(bounded).includes('GITHUB_QUERY_FAILED HTTP 422: mmm')],
    [256, true],
  );
  await assert.rejects(access(join(w.root, 'cache', 'git', '3.state.json')), 'a credential that did not come leaves the cache untouched');
});

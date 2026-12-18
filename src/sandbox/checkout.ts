import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { branchNamePattern, credentialFailureDetail, type RepositoryFetchCredentials } from '../contracts/index.js';

/** Work-owned checkout request: one repository, its configured base and the Work's own branch. */
export type CheckoutRequest = { repository: string; repositoryId: number; installationId: number; base: string; branch: string };
export type CheckoutView = {
  path: '/workspace/checkout';
  repository: string;
  repositoryId: number;
  base: string;
  branch: string;
  baseCommit: string;
  origin: string;
  reused: boolean;
  preparedAt: string;
};

const repositoryName = /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/;
const cloneName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const validCacheRequest = (request: CacheRequest) =>
  repositoryName.test(request.repository) &&
  !request.repository.split('/').some(part => part === '.' || part === '..') &&
  Number.isSafeInteger(request.repositoryId) &&
  request.repositoryId > 0 &&
  branchNamePattern.test(request.base);
/** What a mutation of the bare cache needs to know of a repository: its identity, its fetch grant and the branch fetched. */
type CacheRequest = Pick<CheckoutRequest, 'repository' | 'repositoryId' | 'installationId' | 'base'>;
type FetchedBase = { cache: string; home: string; gitLock: string; baseCommit: string; fetchCredentialRevocation: string };
/** A per-attempt copy of one candidate repository for a Triager, created under the attempt's clones directory. */
export type InvestigationCloneRequest = CacheRequest & { directory: string; name: string };
/** `detail`: the cause, one line of at most 256 characters, when the code alone does not tell it (the fetch credential that did not come). */
export type InvestigationCloneResult =
  { status: 'success'; path: string; commit: string } | { status: 'failure' | 'indeterminate'; code: string; detail?: string };
/** The commit identities one investigation clone holds (its history), read on the Host for the Factory to check a reference. */
export type InvestigationCloneCommits = { status: 'success'; commits: string[] } | { status: 'failure'; code: string };

class CheckoutFailure extends Error {
  constructor(
    readonly status: 'failure' | 'indeterminate',
    readonly code: string,
    readonly detail?: string,
  ) {
    super(code);
  }
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.mode & 0o077)
    throw new CheckoutFailure('failure', 'CHECKOUT_PATH_UNSAFE');
}
const exists = (path: string) =>
  lstat(path).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    },
  );

/**
 * Cross-process exclusive lock on <cache>/<id>.lock held by a `flock` child for the whole fetch -> clone sequence (released on exit or if
 * this process dies: the child sees EOF). Bounded wait; never a takeover.
 */
async function acquireLock(path: string, waitSeconds: number): Promise<() => Promise<void>> {
  const file = await open(path, 'a', 0o600);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid?.() || info.mode & 0o077)
      throw new CheckoutFailure('failure', 'CHECKOUT_PATH_UNSAFE');
  } finally {
    await file.close();
  }
  if ((await lstat(path)).isSymbolicLink()) throw new CheckoutFailure('failure', 'CHECKOUT_PATH_UNSAFE');
  const child = spawn('/usr/bin/flock', ['--exclusive', '--wait', String(waitSeconds), path, '/bin/sh', '-c', 'echo locked; exec /usr/bin/cat'], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C' },
    shell: false,
  });
  const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
  const acquired = await new Promise<boolean>(resolve => {
    child.stdout!.once('data', (data: Buffer) => resolve(data.toString().startsWith('locked')));
    child.once('exit', () => resolve(false));
    child.once('error', () => resolve(false));
  });
  if (!acquired) {
    child.kill();
    throw new CheckoutFailure('failure', 'CACHE_LOCK_UNAVAILABLE');
  }
  return async () => {
    child.stdin!.end();
    await exited;
  };
}

/** Fixed environment of every host git; with a token, the `gh` credential helper keeps its configuration in the private home, telemetry off. */
export function gitEnvironment(home: string, token?: string): Record<string, string> {
  return {
    PATH: '/usr/bin:/bin',
    LANG: 'C',
    LC_ALL: 'C',
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_LFS_SKIP_SMUDGE: '1',
    GIT_ATTR_NOSYSTEM: '1',
    ...(token ? { GH_TOKEN: token, GH_HOST: 'github.com', GH_CONFIG_DIR: home, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_TELEMETRY: '0' } : {}),
  };
}

/**
 * Fixed git configuration of every host git: no repository or personal hook/script/plugin executes, no credential is read from a user
 * helper, and only the transports the host fetch needs are allowed.
 */
const fixedGitConfig = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'credential.helper=',
  '-c',
  'credential.helper=!gh auth git-credential',
  '-c',
  'protocol.allow=never',
  '-c',
  'protocol.https.allow=always',
  '-c',
  'protocol.file.allow=always',
  '-c',
  'submodule.recurse=false',
  '-c',
  'core.attributesFile=/dev/null',
  '-c',
  'init.templateDir=',
];

/**
 * Host copies of a repository from the Factory-exclusive bare cache per repository at <root>/cache/git/<id>.git (never mounted into a
 * guest). Per repository, fetch -> completed local clone -> next copy are sequenced in THIS owner (an in-memory chain, not a lock service);
 * distinct repositories proceed in parallel. Git runs with an empty template, no hooks path, no system/global/personal config and
 * filters/LFS disabled, so no repository or personal hook/script/plugin executes on the host.
 */
export function createCheckouts(options: {
  root: string;
  fetch: RepositoryFetchCredentials;
  lockWaitSeconds?: number;
  /** Upstream fetch URL; GitHub by default. Tests substitute a local file:// fixture. */
  remoteUrl?: (scope: { repository: string }) => string;
}) {
  const chains = new Map<number, Promise<unknown>>();
  const github = (repository: string) => `https://github.com/${repository}.git`;

  /**
   * `lock`: the repository's git lock, held by `flock` for the lifetime of THIS git process (it survives a controller crash with it).
   */
  async function run(args: string[], cwd: string, home: string, token?: string, timeout = 600000, lock?: string) {
    // Fixed argv/env; output never recorded (it could echo remote text). Exit code is the observation.
    const env = gitEnvironment(home, token);
    return new Promise<string>((resolve, reject) => {
      execFile(
        lock ? '/usr/bin/flock' : '/usr/bin/git',
        [...(lock ? ['--exclusive', lock, '/usr/bin/git'] : []), ...fixedGitConfig, ...args],
        { cwd, env, timeout, maxBuffer: 1024 * 1024, shell: false, encoding: 'utf8' },
        (error, stdout) => (error ? reject(new CheckoutFailure('indeterminate', 'CHECKOUT_GIT_FAILED')) : resolve(stdout.trim())),
      );
    });
  }

  /** The commit ids git prints, line by line: collected as they arrive, so a history longer than a short buffer never overflows it. */
  function commitIds(directory: string, home: string, timeout = 600000): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/git', [...fixedGitConfig, '-C', directory, 'rev-list', 'HEAD'], {
        cwd: directory,
        env: gitEnvironment(home),
        shell: false,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const commits: string[] = [];
      let buffer = '';
      let settled = false;
      const finish = (error?: CheckoutFailure) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(commits);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        finish(new CheckoutFailure('indeterminate', 'CHECKOUT_GIT_FAILED'));
      }, timeout);
      child.stdout!.setEncoding('utf8');
      child.stdout!.on('data', (chunk: string) => {
        buffer += chunk;
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) if (/^[0-9a-f]{40}$/.test(line)) commits[commits.length] = line;
      });
      child.once('error', () => finish(new CheckoutFailure('failure', 'CHECKOUT_GIT_FAILED')));
      child.once('close', code => {
        if (code !== 0) return finish(new CheckoutFailure('failure', 'CHECKOUT_GIT_FAILED'));
        if (/^[0-9a-f]{40}$/.test(buffer)) commits[commits.length] = buffer;
        finish();
      });
    });
  }

  /**
   * One guarded mutation of a repository's bare cache: single-use fetch credential, cross-process lock, `mutating` state, fetch of the
   * base, then `materialize` (the local clone made from the cache) before the cache is idle again.
   */
  async function first<T>(request: CacheRequest, home: string, materialize: (fetched: FetchedBase) => Promise<T>): Promise<T> {
    const cacheRoot = join(options.root, 'cache', 'git');
    const cache = join(cacheRoot, `${request.repositoryId}.git`);
    // Credential first: a known issuance failure leaves the cache untouched (no 'mutating' state).
    let token: string;
    try {
      token = (await options.fetch.fetch({ repository: request.repository, installationId: request.installationId, workflows: false })).token;
    } catch (error) {
      throw new CheckoutFailure('failure', 'CHECKOUT_FETCH_CREDENTIAL_UNAVAILABLE', credentialFailureDetail(error));
    }
    // Used by ONE fetch only: self-revoked right after it (success or failure), once; only the outcome kind is kept (ticket 20 review).
    let revocation: Promise<string> | undefined;
    const revokeFetch = () =>
      (revocation ??= options.fetch.revoke({ token }).then(
        result => result.kind,
        () => 'unknown',
      ));
    let release: () => Promise<void>;
    try {
      release = await acquireLock(join(cacheRoot, `${request.repositoryId}.lock`), options.lockWaitSeconds ?? 600);
    } catch (error) {
      await revokeFetch();
      throw error;
    }
    try {
      // An interrupted earlier mutation (crash between fetch and clone) is refused until the operator reconciles it (spec §7.3).
      const statePath = join(cacheRoot, `${request.repositoryId}.state.json`);
      const previous = await readFile(statePath, 'utf8').then(
        text => JSON.parse(text) as { state?: string },
        () => undefined,
      );
      if (previous && previous.state !== 'idle') throw new CheckoutFailure('failure', 'CACHE_RECONCILIATION_REQUIRED');
      const state = async (value: 'mutating' | 'idle') => {
        const temporary = `${statePath}.${process.pid}.tmp`;
        // `lock: git-flock-v1`: every git command of this mutation holds the repository git lock (ticket 26 reconciliation proof).
        await writeFile(temporary, JSON.stringify({ version: 1, state: value, pid: process.pid, at: new Date().toISOString(), lock: 'git-flock-v1' }), {
          mode: 0o600,
        });
        await rename(temporary, statePath);
      };
      await state('mutating');
      const view = await materialize(await fetchBase(request, home, cache, cacheRoot, token, revokeFetch));
      await state('idle');
      return view;
    } finally {
      await revokeFetch();
      await release();
    }
  }

  async function fetchBase(
    request: CacheRequest,
    home: string,
    cache: string,
    cacheRoot: string,
    token: string,
    revokeFetch: () => Promise<string>,
  ): Promise<FetchedBase> {
    if (!(await exists(cache)))
      await run(['init', '--quiet', '--bare', '--template=', cache], cacheRoot, home, undefined, 600000, join(cacheRoot, `${request.repositoryId}.git.lock`));
    const gitLock = join(cacheRoot, `${request.repositoryId}.git.lock`);
    const upstream = options.remoteUrl?.({ repository: request.repository }) ?? github(request.repository);
    // A failed fetch never proves an updated base; nothing below runs without it.
    try {
      await run(
        ['fetch', '--quiet', '--no-tags', '--no-recurse-submodules', upstream, `+refs/heads/${request.base}:refs/heads/${request.base}`],
        cache,
        home,
        token,
        600000,
        gitLock,
      );
    } finally {
      await revokeFetch();
    }
    const fetchCredentialRevocation = await revokeFetch();
    const baseCommit = await run(['rev-parse', '--verify', `refs/heads/${request.base}^{commit}`], cache, home, undefined, 600000, gitLock);
    return { cache, home, gitLock, baseCommit, fetchCredentialRevocation };
  }

  /** Per repository, one cache mutation at a time in this owner; each gets its own throwaway git home. */
  function sequenced<T>(repositoryId: number, mutation: (home: string) => Promise<T>): Promise<T> {
    const previous = chains.get(repositoryId) ?? Promise.resolve();
    const current = previous
      .catch(() => {
        // The previous mutation answered its own failure to its caller; the chain only keeps the order.
      })
      .then(async () => {
        await privateDirectory(join(options.root, 'cache'));
        await privateDirectory(join(options.root, 'cache', 'git'));
        const home = await mkdtemp(join(options.root, 'cache', 'git-home-'));
        try {
          return await mutation(home);
        } finally {
          await rm(home, { recursive: true, force: true });
        }
      });
    chains.set(repositoryId, current);
    return current;
  }

  /** The Triager's copy: the fetched branch checked out with its history, no hardlink or alternate into the cache, and NO remote at all. */
  async function investigationClone(request: InvestigationCloneRequest, fetched: FetchedBase) {
    const { cache, home, gitLock, baseCommit } = fetched;
    const target = join(request.directory, request.name);
    const git = (args: string[]) => run(args, home, home, undefined, 600000, gitLock);
    await git(['clone', '--quiet', '--no-hardlinks', '--template=', '--single-branch', '--branch', request.base, '--', cache, target]);
    await git(['-C', target, 'remote', 'remove', 'origin']);
    if (
      (await exists(join(target, '.git', 'objects', 'info', 'alternates'))) ||
      (await git(['-C', target, 'remote'])) !== '' ||
      (await git(['-C', target, 'rev-parse', 'HEAD'])) !== baseCommit ||
      (await readdir(join(target, '.git', 'hooks')).catch(() => [])).length
    )
      throw new CheckoutFailure('indeterminate', 'CHECKOUT_VERIFICATION_FAILED');
    return { status: 'success' as const, path: target, commit: baseCommit };
  }

  /** The commit identities a clone holds (its history), read with the same fixed git and no credential. */
  async function investigationCloneCommits(directory: string): Promise<InvestigationCloneCommits> {
    if (!directory.startsWith('/') || directory.includes('\0')) return { status: 'failure', code: 'CHECKOUT_REQUEST_INVALID' };
    const info = await lstat(directory).catch(() => null);
    if (!info?.isDirectory() || info.isSymbolicLink()) return { status: 'failure', code: 'CHECKOUT_REQUEST_INVALID' };
    try {
      await privateDirectory(join(options.root, 'cache'));
      const home = await mkdtemp(join(options.root, 'cache', 'git-home-'));
      try {
        return { status: 'success', commits: await commitIds(directory, home) };
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    } catch {
      return { status: 'failure', code: 'CHECKOUT_COMMITS_UNAVAILABLE' };
    }
  }

  return {
    /**
     * Fetches the repository's base into the Factory-exclusive bare cache with the Host's read credential and creates
     * `<directory>/<name>` from it. The credential is used by the one fetch and never reaches the copy, which keeps no remote.
     */
    async investigationClone(request: InvestigationCloneRequest): Promise<InvestigationCloneResult> {
      if (!validCacheRequest(request) || !cloneName.test(request.name)) return { status: 'failure', code: 'CHECKOUT_REQUEST_INVALID' };
      try {
        // Refused before the cache is touched: a name is one copy of one attempt, never refreshed in place.
        if (await exists(join(request.directory, request.name))) return { status: 'failure', code: 'INVESTIGATION_CLONE_EXISTS' };
        return await sequenced(request.repositoryId, home => first(request, home, fetched => investigationClone(request, fetched)));
      } catch (error) {
        return error instanceof CheckoutFailure
          ? { status: error.status, code: error.code, ...(error.detail === undefined ? {} : { detail: error.detail }) }
          : { status: 'indeterminate', code: 'CHECKOUT_PREPARATION_UNAVAILABLE' };
      }
    },
    commits: investigationCloneCommits,
  };
}

export type CacheReconciliation = { repositoryId: number; outcome: 'reconciled' | 'kept'; code: string | null; nextStep: string | null };
/**
 * Ticket 26 (spec §5.2/§7.3): reconciliation of host Git caches left in preparation by a dead owner, run by the exclusive controller owner
 * BEFORE its storage opens. Repair-free: nothing is fetched, rewritten or deleted. A cache is marked idle again only when (1) its mutation
 * used the git-lock discipline, (2) the repository git lock can be taken at once — no git command of the interrupted mutation can still run —
 * and (3) a read-only connectivity check of the bare cache (Factory-only, never guest-writable) succeeds. Otherwise it stays blocked with an
 * explicit operator action.
 */
export async function reconcileInterruptedCaches(root: string): Promise<CacheReconciliation[]> {
  const cacheRoot = join(root, 'cache', 'git');
  const names = await readdir(cacheRoot).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const results: CacheReconciliation[] = [];
  for (const name of names.sort()) {
    const match = /^([0-9]{1,20})\.state\.json$/.exec(name);
    if (!match) continue;
    const repositoryId = Number(match[1]);
    const statePath = join(cacheRoot, name);
    const keep = (code: string): CacheReconciliation => ({
      repositoryId,
      outcome: 'kept',
      code,
      nextStep:
        `Host Git cache of repository ${repositoryId} was left in ` +
        `preparation (${code}). Verify that no git process uses ${join(cacheRoot, `${repositoryId}.git`)}, then remove that bare cache and ${statePath} (the next ` +
        'preparation fetches again) and restart the controller. The Factory never repairs or deletes it by itself.',
    });
    let state: { state?: unknown; lock?: unknown };
    try {
      const info = await lstat(statePath);
      if (!info.isFile() || info.isSymbolicLink() || info.uid !== process.getuid?.() || info.size > 4096) {
        results.push(keep('CACHE_STATE_UNSAFE'));
        continue;
      }
      state = JSON.parse(await readFile(statePath, 'utf8')) as typeof state;
    } catch {
      results.push(keep('CACHE_STATE_UNREADABLE'));
      continue;
    }
    if (state.state === 'idle') continue;
    if (state.lock !== 'git-flock-v1') {
      results.push(keep('CACHE_PREPARATION_WITHOUT_GIT_LOCK'));
      continue;
    }
    const gitLock = join(cacheRoot, `${repositoryId}.git.lock`);
    const cache = join(cacheRoot, `${repositoryId}.git`);
    const env = {
      PATH: '/usr/bin:/bin',
      LANG: 'C',
      LC_ALL: 'C',
      HOME: cacheRoot,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_TERMINAL_PROMPT: '0',
    };
    const exists = await lstat(cache).then(
      info => info.isDirectory() && !info.isSymbolicLink(),
      () => false,
    );
    // Under the git lock taken WITHOUT waiting: busy means a git command of the dead owner still runs.
    const checked = await new Promise<number | null>(resolve => {
      execFile(
        '/usr/bin/flock',
        [
          '--exclusive',
          '--nonblock',
          '--conflict-exit-code',
          '75',
          gitLock,
          ...(exists
            ? [
                '/usr/bin/git',
                '-c',
                'core.hooksPath=/dev/null',
                '-c',
                'core.fsmonitor=false',
                '--git-dir',
                cache,
                'fsck',
                '--connectivity-only',
                '--no-dangling',
                '--no-progress',
              ]
            : ['/usr/bin/true']),
        ],
        { cwd: cacheRoot, env, timeout: 600000, maxBuffer: 1024 * 1024, shell: false },
        error => resolve(error ? (typeof error.code === 'number' ? error.code : null) : 0),
      );
    });
    if (checked === 75) {
      results.push(keep('CACHE_GIT_STILL_RUNNING'));
      continue;
    }
    if (checked !== 0) {
      results.push(keep('CACHE_INTEGRITY_UNVERIFIED'));
      continue;
    }
    const temporary = `${statePath}.${process.pid}.reconcile.tmp`;
    await writeFile(
      temporary,
      JSON.stringify({
        version: 1,
        state: 'idle',
        at: new Date().toISOString(),
        reconciled: { previous: state.state, cache: exists ? 'connectivity-verified' : 'absent' },
        lock: 'git-flock-v1',
      }),
      { mode: 0o600 },
    );
    await rename(temporary, statePath);
    results.push({ repositoryId, outcome: 'reconciled', code: null, nextStep: null });
  }
  return results;
}

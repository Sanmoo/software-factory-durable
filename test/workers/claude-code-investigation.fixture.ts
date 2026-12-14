import { execFile, execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { InvestigationAgent, InvestigationShell } from '../../src/sandbox/index.js';
import { modelId } from './claude-code-guest.fixture.js';

// Shared plumbing of one investigation attempt on the Claude Code Harness (a Triager's or a Retrospector's) for its fixtures: the attempt's
// unconfined shell, the git helper of the test repository, the agent start of the child process, the private workspace and credential file,
// and the Claude Code profile. The role's fixture adds only its Host, activation and result.

export const cartSource = 'export const total = items => items.reduce((sum, item) => sum + item.price, 0);\n';
export type AttemptCredential = { type: 'api-key' | 'subscription-token'; value: string };

export const git = (cwd: string, ...args: string[]) =>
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

/** The shell of an attempt, in its temporary directory, with the closed environment the confinement gives. */
export function attemptShell(temporary: string): InvestigationShell {
  return {
    temporary,
    exec: ({ command, cwd = temporary }) =>
      new Promise(resolve =>
        execFile(
          '/bin/sh',
          ['-c', command],
          { cwd, encoding: 'utf8', env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: temporary, TMPDIR: temporary, LANG: 'C.UTF-8', GIT_PAGER: 'cat' } },
          (error, stdout, stderr) =>
            resolve({
              status: 'completed',
              exitCode: typeof error?.code === 'number' ? error.code : 0,
              signal: error?.signal ?? null,
              output: stdout + stderr,
            }),
        ),
      ),
  };
}

/** The agent start of the tests: this attempt's agent process under the closed environment of the production start, without the pi SDK. */
export const investigationAgentStart =
  (child: string, temporary: string) =>
  (bootstrap: string): InvestigationAgent => ({
    executable: process.execPath,
    argv: [
      '--import',
      fileURLToPath(new URL('./pi-sdk-index-absent.js', import.meta.url)),
      fileURLToPath(new URL(`./${child}`, import.meta.url)),
      bootstrap,
      temporary,
    ],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' },
  });

/** The private workspace of an attempt: its root, temporary directory, a repository with one commit and the credential file. */
export async function attemptWorkspace(t: TestContext, options: { prefix: string; credential: AttemptCredential; repositoryName?: string }) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), options.prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  const temporary = join(dir, 'tmp');
  const repository = join(dir, options.repositoryName ?? 'clone');
  for (const path of [root, join(root, 'credentials'), temporary, repository]) await mkdir(path, { mode: 0o700 });
  git(repository, 'init', '-q', '-b', 'main');
  await writeFile(join(repository, 'cart.js'), cartSource);
  git(repository, 'add', '.');
  git(repository, 'commit', '-q', '-m', 'cart: sum the prices');
  const credentialFile = join(root, 'credentials', 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ ...options.credential, createdAt: new Date().toISOString() }), { mode: 0o600 });
  return { dir, root, temporary, repository, credentialFile };
}

/** The Claude Code profile of one investigation attempt in the tests. */
export const attemptProfile = (systemPrompt: string, credentialFile: string, baseUrl?: string) => ({
  harness: 'claude-code' as const,
  systemPrompt,
  providerId: 'anthropic' as const,
  modelId,
  credentialFile,
  baseUrl: baseUrl ?? 'http://127.0.0.1:9',
});

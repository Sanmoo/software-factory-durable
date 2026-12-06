import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import type { InvestigationAgent, InvestigationShell } from '../../src/sandbox/index.js';
import { createTriager, triagerAttemptDirectory, type McpRegistration, type TriagerHost } from '../../src/workers/index.js';
import { modelId } from './claude-code-guest.fixture.js';

// One Triager attempt on the Claude Code Harness, as its Host runs it: the real Triager facade (bootstrap, channel, completion), a Host that
// clones its one candidate repository, and the attempt's shell. The shell is an ordinary `/bin/sh -c` in the attempt's temporary directory
// that confines nothing: the confinement is the Investigation Environment's, proved by its own tests. Shared by the process test (the agent
// as a child process, the pinned binary, the Anthropic API scripted on loopback) and the Harness doubled in process.

export const candidate = 'acme/project';
export const cartSource = 'export const total = items => items.reduce((sum, item) => sum + item.price, 0);\n';
export const validVerdict = { outcome: 'needs-info', category: 'bug', text: 'Falta a versão em que o total ficou errado.' };
const outcomes = ['ready-for-agent', 'needs-info', 'ready-for-human', 'wontfix'];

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
const agentStart =
  (temporary: string) =>
  (bootstrap: string): InvestigationAgent => ({
    executable: process.execPath,
    argv: [
      '--import',
      fileURLToPath(new URL('./pi-sdk-index-absent.js', import.meta.url)),
      fileURLToPath(new URL('./claude-code-triager-child.js', import.meta.url)),
      bootstrap,
      temporary,
    ],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' },
  });

export type TriagerAttemptOptions = {
  /** The Anthropic API the profile points at; absent, an address nothing answers. */
  baseUrl?: string;
  /** The credential the `triager` entry's file holds. */
  credential: { type: 'api-key' | 'subscription-token'; value: string };
  /** The Ticket as the activation shows it. */
  ticket?: string;
  /** The registered MCP servers and Profiles and the active ones; a server's token file is relative to the root. */
  mcp?: McpRegistration;
};

/** A new attempt of a Triager on Claude Code, activated: its bootstrap is written and its Host listens. */
export async function triagerAttempt(t: TestContext, options: TriagerAttemptOptions) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fcc-tr-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  const temporary = join(dir, 'tmp');
  const upstream = join(dir, 'upstream');
  for (const path of [root, join(root, 'credentials'), temporary, upstream]) await mkdir(path, { mode: 0o700 });
  git(upstream, 'init', '-q', '-b', 'main');
  await writeFile(join(upstream, 'cart.js'), cartSource);
  git(upstream, 'add', '.');
  git(upstream, 'commit', '-q', '-m', 'cart: sum the prices');
  const credentialFile = join(root, 'credentials', 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ ...options.credential, createdAt: new Date().toISOString() }), { mode: 0o600 });

  const verdicts: Record<string, unknown>[] = [];
  const cloneRequests: string[] = [];
  const clone = join(dir, 'clones', 'acme__project');
  const host: TriagerHost = {
    async requestClone(repository) {
      cloneRequests.push(repository);
      if (repository !== candidate) return { status: 'refused', code: 'CLONE_NOT_A_CANDIDATE', message: `${repository} is not a candidate of this Triage.` };
      git(dir, 'clone', '-q', upstream, clone);
      return { status: 'cloned', repository, path: clone, commit: git(clone, 'rev-parse', 'HEAD') };
    },
    async conclude(verdict) {
      verdicts.push(verdict);
      if (!outcomes.includes(String(verdict.outcome)))
        return { status: 'refused', errors: [{ code: 'VERDICT_OUTCOME_INVALID', message: `outcome must be one of: ${outcomes.join(', ')}.` }] };
      return { status: 'recorded' };
    },
  };
  const triager = createTriager({
    root,
    skillPack: 'factory-skills-v13',
    profile: {
      harness: 'claude-code',
      systemPrompt: 'You are the Factory Triager of this test.',
      providerId: 'anthropic',
      modelId,
      credentialFile,
      baseUrl: options.baseUrl ?? 'http://127.0.0.1:9',
    },
    ...(options.mcp && { mcp: options.mcp }),
    agent: agentStart(temporary),
  });
  const attempt = `t${randomBytes(4).toString('hex')}-1`;
  const activation = await triager.activate({
    attempt,
    activation: {
      ticket: options.ticket ?? `${candidate}#7\nTitle: Total errado`,
      origin: `GitHub issue ${candidate}#7`,
      candidateRepositories: `- ${candidate} (default branch \`main\`)`,
      openBlockers: 'None observed.',
      builderReach: 'The repository and its issues.',
      remainingInvestigationTime: '15 minutes',
    },
    host,
  });
  t.after(() => activation.close());
  const directory = triagerAttemptDirectory(root, attempt);
  return {
    root,
    directory,
    profileDirectory: join(directory, 'profile'),
    bootstrap: activation.agent.argv.at(-2)!,
    temporary,
    clone,
    activation,
    verdicts,
    cloneRequests,
  };
}

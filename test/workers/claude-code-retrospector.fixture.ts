import { execFile, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { factorySkillPackIds } from '../../src/contracts/skill-pack.js';
import type { InvestigationAgent, InvestigationShell } from '../../src/sandbox/index.js';
import { createRetrospector, retrospectorAttemptDirectory, type RetrospectorHost } from '../../src/workers/index.js';
import { modelId } from './claude-code-guest.fixture.js';

// One Retrospector attempt on the Claude Code Harness, as its Host runs it: the real Retrospector facade (start, bootstrap, channel,
// completion), a Host that validates the result, and the attempt's shell. The shell is an ordinary `/bin/sh -c` in the attempt's temporary
// directory that confines nothing: the confinement is the Investigation Environment's, proved by its own tests. Shared by the process test
// (the agent as a child process, the pinned binary, the Anthropic API scripted on loopback) and the Harness doubled in process.

export const cartSource = 'export const total = items => items.reduce((sum, item) => sum + item.price, 0);\n';
export const validResult = { works: [{ work_id: 'w-1', state: 'investigated' }], candidates: [] };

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
      fileURLToPath(new URL('./claude-code-retrospector-child.js', import.meta.url)),
      bootstrap,
      temporary,
    ],
    env: { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', NODE_DISABLE_COMPILE_CACHE: '1' },
  });

export type RetrospectorAttemptOptions = {
  /** The Anthropic API the profile points at; absent, an address nothing answers. */
  baseUrl?: string;
  /** The credential the `retro` entry's file holds. */
  credential: { type: 'api-key' | 'subscription-token'; value: string };
  /** The result validator of the Host; recorded unless absent. */
  conclude?: RetrospectorHost['conclude'];
  /** The index section of the activation; the default when absent. */
  index?: string;
};

/** A new attempt of a Retrospector on Claude Code, activated: its bootstrap is written and its Host listens. */
export async function retrospectorAttempt(t: TestContext, options: RetrospectorAttemptOptions) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fcc-retro-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'root');
  const temporary = join(dir, 'tmp');
  const clone = join(dir, 'clone');
  for (const path of [root, join(root, 'credentials'), temporary, clone]) await mkdir(path, { mode: 0o700 });
  git(clone, 'init', '-q', '-b', 'main');
  await writeFile(join(clone, 'cart.js'), cartSource);
  git(clone, 'add', '.');
  git(clone, 'commit', '-q', '-m', 'cart: sum the prices');
  const credentialFile = join(root, 'credentials', 'claude-code.json');
  await writeFile(credentialFile, JSON.stringify({ ...options.credential, createdAt: new Date().toISOString() }), { mode: 0o600 });

  const conclusions: Record<string, unknown>[] = [];
  const conclude =
    options.conclude ??
    (async (result: Record<string, unknown>) => {
      if (!Array.isArray(result.works) || result.works.length === 0)
        return {
          status: 'refused' as const,
          errors: [{ code: 'RETRO_RESULT_WORKS_INVALID', message: 'The result must list the works.' }],
          terminal: true as const,
        };
      return { status: 'recorded' as const };
    });
  const host: RetrospectorHost = {
    async conclude(result) {
      conclusions.push(result);
      return conclude(result);
    },
  };
  const retrospector = createRetrospector({
    root,
    skillPack: factorySkillPackIds.at(-1)!,
    profile: {
      harness: 'claude-code',
      systemPrompt: 'You are the Factory Retrospector of this test.',
      providerId: 'anthropic',
      modelId,
      credentialFile,
      baseUrl: options.baseUrl ?? 'http://127.0.0.1:9',
    },
    agent: agentStart(temporary),
  });
  const attempt = `r${randomBytes(4).toString('hex')}-1`;
  const started = await retrospector.start({ attempt });
  const activation = await retrospector.activate({
    attempt,
    activation: {
      index: options.index ?? 'One index per handed Work: w-1.md (acme/project#7).',
      repository: `acme/project is cloned at ${clone} (read-only, with its history), on the branch \`main\`, at commit ${'a'.repeat(40)}.`,
      outputs: 'On: `repository` and `factory`.',
      investigatedWorks: 'Up to 5 Works may be investigated; a result that states more is refused.',
      remainingInvestigationTime: '60 minutes',
    },
    host,
  });
  t.after(() => activation.close());
  const directory = retrospectorAttemptDirectory(root, attempt);
  return {
    root,
    directory,
    profileDirectory: join(directory, 'profile'),
    bootstrap: started.agent.argv.at(-2)!,
    temporary,
    clone,
    agent: started.agent,
    activation,
    conclusions,
  };
}

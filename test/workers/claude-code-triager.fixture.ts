import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createTriager, productionSkillPack, triagerAttemptDirectory, type McpRegistration, type TriagerHost } from '../../src/workers/index.js';
import {
  attemptProfile,
  attemptShell,
  attemptWorkspace,
  cartSource,
  git,
  investigationAgentStart,
  type AttemptCredential,
} from './claude-code-investigation.fixture.js';

// The pack the Workers load: the one pack of the release.
const productionPack = productionSkillPack().id;

export { attemptShell, cartSource };
// One Triager attempt on the Claude Code Harness, as its Host runs it: the real Triager facade (bootstrap, channel, completion), a Host that
// clones its one candidate repository, and the attempt's shell. The shell is an ordinary `/bin/sh -c` in the attempt's temporary directory
// that confines nothing: the confinement is the Investigation Environment's, proved by its own tests. Shared by the process test (the agent
// as a child process, the pinned binary, the Anthropic API scripted on loopback) and the Harness doubled in process.

export const candidate = 'acme/project';
export const validVerdict = { outcome: 'needs-info', category: 'bug', text: 'Falta a versão em que o total ficou errado.' };
/** The token of the MCP source of an attempt, and the registration that makes its one Profile active; the token file goes under the attempt's root. */
export const sourceToken = 'mcp_' + 'TRIAGERccSOURCEcanary';
export const sourceRegistration = (url: string): McpRegistration => ({
  servers: [{ id: 'fonte', url, tokenFile: 'credentials/fonte-token' }],
  profiles: [{ id: 'investigar-erros', server: 'fonte', tools: ['buscar_erros', 'consultar_trace'] }],
  active: ['investigar-erros'],
});
const outcomes = ['ready-for-agent', 'needs-info', 'ready-for-human', 'wontfix'];

export type TriagerAttemptOptions = {
  /** The Anthropic API the profile points at; absent, an address nothing answers. */
  baseUrl?: string;
  /** The credential the `triager` entry's file holds. */
  credential: AttemptCredential;
  /** The Ticket as the activation shows it. */
  ticket?: string;
  /** The registered MCP servers and Profiles and the active ones; a server's token file is relative to the root. */
  mcp?: McpRegistration;
};

/** A new attempt of a Triager on Claude Code, activated: its bootstrap is written and its Host listens. */
export async function triagerAttempt(t: TestContext, options: TriagerAttemptOptions) {
  const {
    dir,
    root,
    temporary,
    repository: upstream,
    credentialFile,
  } = await attemptWorkspace(t, {
    prefix: 'fcc-tr-',
    credential: options.credential,
    repositoryName: 'upstream',
  });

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
    skillPack: productionPack,
    profile: attemptProfile('You are the Factory Triager of this test.', credentialFile, options.baseUrl),
    ...(options.mcp && { mcp: options.mcp }),
    agent: investigationAgentStart('claude-code-triager-child.js', temporary),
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

import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { createRetrospector, productionSkillPack, retrospectorAttemptDirectory, type RetrospectorHost } from '../../src/workers/index.js';
import {
  attemptProfile,
  attemptShell,
  attemptWorkspace,
  cartSource,
  investigationAgentStart,
  type AttemptCredential,
} from './claude-code-investigation.fixture.js';

export { attemptShell, cartSource };
// One Retrospector attempt on the Claude Code Harness, as its Host runs it: the real Retrospector facade (start, bootstrap, channel,
// completion), a Host that validates the result, and the attempt's shell. The shell is an ordinary `/bin/sh -c` in the attempt's temporary
// directory that confines nothing: the confinement is the Investigation Environment's, proved by its own tests. Shared by the process test
// (the agent as a child process, the pinned binary, the Anthropic API scripted on loopback) and the Harness doubled in process.

export const validResult = { works: [{ work_id: 'w-1', state: 'investigated' }], candidates: [] };
type RetrospectorConclusion = Parameters<RetrospectorHost['conclude']>[0];

export type RetrospectorAttemptOptions = {
  /** The Anthropic API the profile points at; absent, an address nothing answers. */
  baseUrl?: string;
  /** The credential the `retro` entry's file holds. */
  credential: AttemptCredential;
  /** The result validator of the Host; recorded unless absent. */
  conclude?: RetrospectorHost['conclude'];
  /** The index section of the activation; the default when absent. */
  index?: string;
};

/** A new attempt of a Retrospector on Claude Code, activated: its bootstrap is written and its Host listens. */
export async function retrospectorAttempt(t: TestContext, options: RetrospectorAttemptOptions) {
  const {
    root,
    temporary,
    repository: clone,
    credentialFile,
  } = await attemptWorkspace(t, {
    prefix: 'fcc-retro-',
    credential: options.credential,
  });
  const conclusions: RetrospectorConclusion[] = [];
  const conclude =
    options.conclude ??
    (async conclusion => {
      if (!Array.isArray(conclusion.result.works) || conclusion.result.works.length === 0)
        return {
          status: 'refused' as const,
          errors: [{ code: 'RETRO_RESULT_WORKS_INVALID', message: 'The result must list the works.' }],
          terminal: false,
        };
      return { status: 'recorded' as const };
    });
  const host: RetrospectorHost = {
    async conclude(conclusion) {
      conclusions.push(conclusion);
      return conclude(conclusion);
    },
  };
  const retrospector = createRetrospector({
    root,
    skillPack: productionSkillPack().id,
    profile: attemptProfile('You are the Factory Retrospector of this test.', credentialFile, options.baseUrl),
    agent: investigationAgentStart('claude-code-retrospector-child.js', temporary),
  });
  const attempt = `r${randomBytes(4).toString('hex')}-1`;
  const started = await retrospector.start({ attempt });
  const activation = await retrospector.activate({
    attempt,
    activation: {
      index: options.index ?? 'One index per handed Work: w-1.md (acme/project#7).',
      memory: 'The read-only memory of the earlier Retros of acme/project is under /mounts/memory.',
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

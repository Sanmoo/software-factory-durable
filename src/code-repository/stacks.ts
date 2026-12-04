import { z } from 'zod';
import type { GitHubScope } from '../contracts/index.js';
import { InvalidGitHubObservation, type GitHubAccess } from '../platform/github/index.js';

/** The outcome of putting a Stacked Work's pull request on its Base's native stack; `unknown` means the stack may have changed. */
export type StackJoin =
  | { kind: 'joined'; observedAt: string; stack: number }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
type Failure = Extract<StackJoin, { kind: 'known-failure' | 'unknown' }>;

const stackSchema = z.object({
  number: z.number().int().positive().safe(),
  pull_requests: z.array(z.object({ number: z.number().int().positive().safe() })).max(100),
});
type Stack = z.infer<typeof stackSchema>;
type Join = { basePullRequest: number; pullRequest: number };
const failed = (kind: Failure['kind'], from: { observedAt: string; code: string; waitSeconds?: number; nextStep: string }): Failure => ({
  kind,
  observedAt: from.observedAt,
  code: from.code,
  ...(from.waitSeconds !== undefined ? { waitSeconds: from.waitSeconds } : {}),
  nextStep: from.nextStep,
});

/**
 * What the stacks read decides: already joined (the stack number), refused (a code; nothing is written), or the one write to send: a new
 * stack [Base, pull request], or the pull request added on top of the stack whose top is the Base.
 */
function stackStep(input: Join, current: { own: Stack | null; base: Stack | null }) {
  const order = (stack: Stack) => stack.pull_requests.map(item => item.number);
  if (current.own) {
    const own = order(current.own);
    return own[own.indexOf(input.pullRequest) - 1] === input.basePullRequest
      ? { kind: 'joined' as const, stack: current.own.number }
      : { kind: 'refused' as const, code: 'PULL_REQUEST_IN_ANOTHER_STACK', stack: current.own.number };
  }
  if (!current.base) return { kind: 'write' as const, write: { kind: 'create' as const, pullRequests: [input.basePullRequest, input.pullRequest] } };
  if (order(current.base).at(-1) !== input.basePullRequest) return { kind: 'refused' as const, code: 'BASE_NOT_STACK_TOP', stack: current.base.number };
  return { kind: 'write' as const, write: { kind: 'add' as const, stack: current.base.number, pullRequests: [input.pullRequest] } };
}

export function stackOperations(options: { github: GitHubAccess }) {
  return {
    /** Puts the pull request on a native stack right above its Base's: two GETs of the stacks API, then at most one POST. */
    async joinStack(repo: GitHubScope, input: Join): Promise<StackJoin> {
      const read = await options.github.read(repo, 'repository-read', async session => {
        const of = async (number: number) => {
          const parsed = z.array(stackSchema).safeParse(await session.get(`/repos/${repo.repository}/stacks?pull_request=${number}`));
          if (!parsed.success) throw new InvalidGitHubObservation();
          return parsed.data[0] ?? null;
        };
        return { own: await of(input.pullRequest), base: await of(input.basePullRequest) };
      });
      if (!read.ok) return failed('known-failure', read);
      const step = stackStep(input, read.value);
      if (step.kind === 'joined') return { kind: 'joined', observedAt: read.observedAt, stack: step.stack };
      if (step.kind === 'refused')
        return failed('known-failure', {
          observedAt: read.observedAt,
          code: step.code,
          nextStep: `Pull request #${input.pullRequest} cannot go right above #${input.basePullRequest} in stack ${step.stack}; nothing was written.`,
        });
      const written = await options.github.stackWrite(repo, step.write);
      if (!written.ok) return failed(written.outcome, written);
      const parsed = stackSchema.safeParse(written.value);
      if (!parsed.success)
        return failed('unknown', { observedAt: written.observedAt, code: 'INVALID_GITHUB_PAYLOAD', nextStep: 'The stack may have changed: read it again.' });
      return { kind: 'joined', observedAt: written.observedAt, stack: parsed.data.number };
    },
  };
}

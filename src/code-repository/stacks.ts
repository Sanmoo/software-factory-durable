import { z } from 'zod';
import type { GitHubScope } from '../contracts/index.js';
import { InvalidGitHubObservation, type GitHubAccess } from '../platform/github/index.js';

/** The outcome of putting a Stacked Work's pull request on its Base's native stack; `unknown` means the stack may have changed. */
export type StackJoin =
  | { kind: 'joined'; observedAt: string; stack: number }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };

const stackSchema = z.object({
  number: z.number().int().positive().safe(),
  pull_requests: z.array(z.object({ number: z.number().int().positive().safe() })).max(100),
});

export function stackOperations(options: { github: GitHubAccess }) {
  return {
    /**
     * Puts `top` on a native stack right above `base`: nothing to write when it already is there; added on top of the stack whose top is
     * `base`; otherwise a new stack [base, top]. Two GETs of the stacks API, then at most one POST.
     */
    async joinStack(repo: GitHubScope, input: { base: number; top: number }): Promise<StackJoin> {
      const read = await options.github.read(repo, 'repository-read', async session => {
        const of = async (number: number) => {
          const parsed = z.array(stackSchema).safeParse(await session.get(`/repos/${repo.repository}/stacks?pull_request=${number}`));
          if (!parsed.success) throw new InvalidGitHubObservation();
          return parsed.data[0] ?? null;
        };
        return { top: await of(input.top), base: await of(input.base) };
      });
      if (!read.ok)
        return {
          kind: 'known-failure',
          observedAt: read.observedAt,
          code: read.code,
          ...(read.waitSeconds !== undefined ? { waitSeconds: read.waitSeconds } : {}),
          nextStep: read.nextStep,
        };
      const numbers = (stack: z.infer<typeof stackSchema>) => stack.pull_requests.map(item => item.number);
      const { top, base } = read.value;
      if (top) {
        const order = numbers(top);
        if (order[order.indexOf(input.top) - 1] === input.base) return { kind: 'joined', observedAt: read.observedAt, stack: top.number };
        return {
          kind: 'known-failure',
          observedAt: read.observedAt,
          code: 'PULL_REQUEST_IN_ANOTHER_STACK',
          nextStep: `Pull request #${input.top} is in stack ${top.number}, not right above #${input.base}; nothing was written.`,
        };
      }
      if (base && numbers(base).at(-1) !== input.base)
        return {
          kind: 'known-failure',
          observedAt: read.observedAt,
          code: 'BASE_NOT_STACK_TOP',
          nextStep: `Pull request #${input.base} is not the top of its stack ${base.number}; nothing was written.`,
        };
      const written = await options.github.stackWrite(
        repo,
        base ? { kind: 'add', stack: base.number, pullRequests: [input.top] } : { kind: 'create', pullRequests: [input.base, input.top] },
      );
      if (!written.ok)
        return {
          kind: written.outcome,
          observedAt: written.observedAt,
          code: written.code,
          ...(written.waitSeconds !== undefined ? { waitSeconds: written.waitSeconds } : {}),
          nextStep: written.nextStep,
        };
      const parsed = stackSchema.safeParse(written.value);
      if (!parsed.success)
        return { kind: 'unknown', observedAt: written.observedAt, code: 'INVALID_GITHUB_PAYLOAD', nextStep: 'The stack may have changed: read it again.' };
      return { kind: 'joined', observedAt: written.observedAt, stack: parsed.data.number };
    },
  };
}

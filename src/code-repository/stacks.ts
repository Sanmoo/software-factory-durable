import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { GitHubScope } from '../contracts/index.js';
import { InvalidGitHubObservation, type GitHubAccess, type GitHubWrite } from '../platform/github/index.js';

/** The outcome of putting a Stacked Work's pull request on its Base's native stack; `unknown` means the stack may have changed. */
export type StackJoin =
  | { kind: 'joined'; observedAt: string; stack: number }
  | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string; top?: number };
/** The native stack a pull request is on, bottom to top (null: on none, as after a person's unstack). */
export type StackRead =
  | { kind: 'observed'; observedAt: string; stack: { number: number; pullRequests: number[] } | null }
  | { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
/** The own pull request's base moved to another branch (the top of the stack it joins next); `unknown` means it may have changed. */
export type PullBaseChange =
  { kind: 'changed'; observedAt: string } | { kind: 'known-failure' | 'unknown'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
/**
 * A pile of pull requests moved onto the top of another stack, or where the move stopped: `step`, the write that did not conclude (nothing
 * after it was sent); `left`, the pull requests GitHub kept on the pile's stack when the move stopped at its unstack.
 */
export type StackMove =
  | { kind: 'moved'; observedAt: string; stack: number }
  | {
      kind: 'known-failure' | 'unknown';
      observedAt: string;
      code: string;
      waitSeconds?: number;
      nextStep: string;
      step: 'unstack' | 'base' | 'add';
      left?: number[];
    };
/** The pile on native stack `stack`, bottom to top, goes right above `ontoPullRequest`, whose branch `base` its bottom pull request targets. */
export type StackMoveInput = { stack: number; pullRequests: number[]; base: string; ontoPullRequest: number };
/**
 * One `from...to` comparison as the base merge adoption needs it: where the compared commits sit (`mergeBase`, `behindBy`) and the
 * identity of their patch (sha256 of every file's name, status and diff, without the hunks' line numbers). A file without a diff (binary or too large) or a capped file
 * list leaves the patch unknown.
 */
export type PatchRead =
  | { state: 'complete'; from: string; to: string; mergeBase: string; behindBy: number; patch: string }
  | { state: 'unknown'; from: string; to: string; code: string };
/** What GitHub shows about the rebase it made of a stacked pull request: its timeline events (oldest first) and two comparisons. */
export type BaseMergeObservation =
  | { kind: 'observed'; observedAt: string; events: string[]; before: PatchRead; after: PatchRead }
  | { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
export type BaseMergeQuery = { number: number; before: { from: string; to: string }; after: { from: string; to: string } };
type Failure = Extract<PullBaseChange, { kind: 'known-failure' | 'unknown' }>;

const stackSchema = z.object({
  number: z.number().int().positive().safe(),
  pull_requests: z.array(z.object({ number: z.number().int().positive().safe() })).max(100),
});
type Stack = z.infer<typeof stackSchema>;
/** `baseOnStack`: the Base is itself on a stack (a Stacked Work that joined); off any stack, a person took it off and nothing is written. */
type Join = { basePullRequest: number; pullRequest: number; baseOnStack?: boolean };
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
  if (!current.base && input.baseOnStack) return { kind: 'refused' as const, code: 'BASE_NOT_IN_STACK', stack: null };
  if (!current.base) return { kind: 'write' as const, write: { kind: 'create' as const, pullRequests: [input.basePullRequest, input.pullRequest] } };
  const top = order(current.base).at(-1)!;
  if (top !== input.basePullRequest) return { kind: 'refused' as const, code: 'BASE_NOT_STACK_TOP', stack: current.base.number, top };
  return { kind: 'write' as const, write: { kind: 'add' as const, stack: current.base.number, pullRequests: [input.pullRequest] } };
}

const compareSchema = z.object({
  merge_base_commit: z.object({ sha: z.string().regex(/^[0-9a-f]{40}$/) }),
  behind_by: z.number().int().nonnegative().safe(),
  files: z
    .array(
      z.object({
        filename: z.string().max(4096),
        status: z.string().max(32),
        previous_filename: z.string().max(4096).optional(),
        patch: z.string().optional(),
      }),
    )
    .optional(),
});
/** The line numbers of a hunk header: a clean rebase over a trunk that changed lines above the hunk shifts them, never the patch. */
const hunkLines = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/gm;
/** GitHub lists at most 300 files in a comparison: that many may be a capped list. */
const compareFileCap = 300;
function patchOf(from: string, to: string, body: unknown): PatchRead {
  const parsed = compareSchema.safeParse(body);
  if (!parsed.success) throw new InvalidGitHubObservation();
  const files = parsed.data.files ?? [];
  if (files.length >= compareFileCap) return { state: 'unknown', from, to, code: 'COMPARISON_FILES_CAPPED' };
  if (files.some(file => file.patch === undefined)) return { state: 'unknown', from, to, code: 'FILE_PATCH_ABSENT' };
  const identity = files
    .map(file => [file.filename, file.status, file.previous_filename ?? '', file.patch!.replace(hunkLines, '@@')])
    .sort((a, b) => a[0]!.localeCompare(b[0]!));
  return {
    state: 'complete',
    from,
    to,
    mergeBase: parsed.data.merge_base_commit.sha,
    behindBy: parsed.data.behind_by,
    patch: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
  };
}
const invalidPayload = (observedAt: string) =>
  failed('unknown', { observedAt, code: 'INVALID_GITHUB_PAYLOAD', nextStep: 'The stack may have changed: read it again.' });
/** An unstack that left pull requests on the stack: GitHub keeps there the ones queued for merge. */
const lockedOn = (stack: number, left: number[], observedAt: string) => ({
  code: 'STACK_LOCKED',
  left,
  observedAt,
  nextStep: `GitHub kept pull requests ${left.map(number => `#${number}`).join(', ')} on stack ${stack}, as it does with those queued for merge.`,
});
/** Where the unstack of a pile's stack leaves its move: null once the stack is dissolved (204), else the failure that ends it. */
function unstackOutcome(input: StackMoveInput, unstacked: GitHubWrite): Extract<StackMove, { kind: 'known-failure' | 'unknown' }> | null {
  if (!unstacked.ok) {
    // shortcut: GitHub's REST API does not show a pull request queued for merge, so the unstack's 422 (none can leave) and its 200 with pull
    // requests left are read as the queue, and on that 200 the others were already taken off the stack; read the queue once the API shows it.
    const locked = unstacked.outcome === 'known-failure' && unstacked.status === 422;
    return { ...failed(unstacked.outcome, unstacked), step: 'unstack', ...(locked ? lockedOn(input.stack, input.pullRequests, unstacked.observedAt) : {}) };
  }
  if (unstacked.value === null) return null;
  const kept = stackSchema.safeParse(unstacked.value);
  if (!kept.success) return { ...invalidPayload(unstacked.observedAt), step: 'unstack' };
  const left = kept.data.pull_requests.map(item => item.number);
  return { ...failed('known-failure', lockedOn(input.stack, left, unstacked.observedAt)), step: 'unstack', left };
}
const unavailable = (read: { observedAt: string; code: string; waitSeconds?: number; nextStep: string }): BaseMergeObservation => ({
  ...failed('known-failure', read),
  kind: 'unavailable',
});
const timelineEvents = z.array(z.object({ event: z.string().max(100).optional() }));
/** The stack a pull request is on (GET of the stacks API filtered by the pull request), or null. */
async function stackOf(session: { get(path: string): Promise<unknown> }, repo: GitHubScope, number: number): Promise<Stack | null> {
  const parsed = z.array(stackSchema).safeParse(await session.get(`/repos/${repo.repository}/stacks?pull_request=${number}`));
  if (!parsed.success) throw new InvalidGitHubObservation();
  return parsed.data[0] ?? null;
}

export function stackOperations(options: { github: GitHubAccess }) {
  return {
    /**
     * The facts that tell GitHub's rebase of a stacked pull request (after its Base's merge) from a person's push: the pull request's timeline
     * events (issues read) and the `before` and `after` comparisons (contents read). Any failed read is unavailable; nothing is decided here.
     */
    async readBaseMerge(repo: GitHubScope, query: BaseMergeQuery): Promise<BaseMergeObservation> {
      const timeline = await options.github.read(repo, 'association-read', async session => {
        const parsed = timelineEvents.safeParse(await session.list(`/repos/${repo.repository}/issues/${query.number}/timeline`));
        if (!parsed.success) throw new InvalidGitHubObservation();
        return parsed.data.map(item => item.event ?? '');
      });
      if (!timeline.ok) return unavailable(timeline);
      const compared = await options.github.read(repo, 'publication-read', async session => {
        const of = async (pair: { from: string; to: string }) =>
          patchOf(pair.from, pair.to, await session.get(`/repos/${repo.repository}/compare/${pair.from}...${pair.to}`));
        return { before: await of(query.before), after: await of(query.after) };
      });
      if (!compared.ok) return unavailable(compared);
      return { kind: 'observed', observedAt: compared.observedAt, events: timeline.value.slice(-100), ...compared.value };
    },
    /** The native stack the pull request is on: ONE GET of the stacks API. */
    async readStack(repo: GitHubScope, pullRequest: number): Promise<StackRead> {
      const read = await options.github.read(repo, 'repository-read', session => stackOf(session, repo, pullRequest));
      if (!read.ok) return { ...failed('known-failure', read), kind: 'unavailable' };
      const stack = read.value;
      return {
        kind: 'observed',
        observedAt: read.observedAt,
        stack: stack && { number: stack.number, pullRequests: stack.pull_requests.map(item => item.number) },
      };
    },
    /** Retargets the own pull request to `base`, the branch of the stack's top it joins next: ONE PATCH of the pull request. */
    async changePullBase(repo: GitHubScope, input: { pullRequest: number; base: string }): Promise<PullBaseChange> {
      const written = await options.github.pullBaseWrite(repo, input.pullRequest, input.base);
      return written.ok ? { kind: 'changed', observedAt: written.observedAt } : failed(written.outcome, written);
    },
    /**
     * Moves a pile onto the top of another stack, as GitHub allows it (#870): the unstack of the pile's stack (a pull request on a stack keeps
     * its base), the PATCH of its bottom pull request's base, one GET of the top's stack and the pile added on it in one batch (or a new stack
     * over the top). The first write that does not conclude ends it.
     */
    async moveStack(repo: GitHubScope, input: StackMoveInput): Promise<StackMove> {
      const unstacked = unstackOutcome(input, await options.github.stackWrite(repo, { kind: 'unstack', stack: input.stack }));
      if (unstacked) return unstacked;
      const retargeted = await options.github.pullBaseWrite(repo, input.pullRequests[0]!, input.base);
      if (!retargeted.ok) return { ...failed(retargeted.outcome, retargeted), step: 'base' };
      const read = await options.github.read(repo, 'repository-read', session => stackOf(session, repo, input.ontoPullRequest));
      if (!read.ok) return { ...failed('known-failure', read), step: 'add' };
      const top = read.value;
      const write = top
        ? { kind: 'add' as const, stack: top.number, pullRequests: input.pullRequests }
        : { kind: 'create' as const, pullRequests: [input.ontoPullRequest, ...input.pullRequests] };
      const written = await options.github.stackWrite(repo, write);
      if (!written.ok) return { ...failed(written.outcome, written), step: 'add' };
      const parsed = stackSchema.safeParse(written.value);
      if (!parsed.success) return { ...invalidPayload(written.observedAt), step: 'add' };
      return { kind: 'moved', observedAt: written.observedAt, stack: parsed.data.number };
    },
    /** Puts the pull request on a native stack right above its Base's: two GETs of the stacks API, then at most one POST. */
    async joinStack(repo: GitHubScope, input: Join): Promise<StackJoin> {
      const read = await options.github.read(repo, 'repository-read', async session => ({
        own: await stackOf(session, repo, input.pullRequest),
        base: await stackOf(session, repo, input.basePullRequest),
      }));
      if (!read.ok) return failed('known-failure', read);
      const step = stackStep(input, read.value);
      if (step.kind === 'joined') return { kind: 'joined', observedAt: read.observedAt, stack: step.stack };
      if (step.kind === 'refused')
        return {
          ...failed('known-failure', {
            observedAt: read.observedAt,
            code: step.code,
            nextStep: `Pull request #${input.pullRequest} cannot go right above #${input.basePullRequest}${step.stack === null ? '' : ` in stack ${step.stack}`}; nothing was written.`,
          }),
          ...('top' in step ? { top: step.top } : {}),
        };
      const written = await options.github.stackWrite(repo, step.write);
      if (!written.ok) return failed(written.outcome, written);
      const parsed = stackSchema.safeParse(written.value);
      if (!parsed.success)
        return failed('unknown', { observedAt: written.observedAt, code: 'INVALID_GITHUB_PAYLOAD', nextStep: 'The stack may have changed: read it again.' });
      return { kind: 'joined', observedAt: written.observedAt, stack: parsed.data.number };
    },
  };
}

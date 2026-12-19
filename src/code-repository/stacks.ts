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
 * A pile of pull requests taken off its stack with its bottom one retargeted, or where that stopped: `step`, the write that did not conclude
 * (nothing after it was sent); `left`, the pull requests GitHub kept on the pile's stack when it stopped at the unstack.
 */
export type StackMove =
  | { kind: 'moved'; observedAt: string }
  | {
      kind: 'known-failure' | 'unknown';
      observedAt: string;
      code: string;
      waitSeconds?: number;
      nextStep: string;
      step: 'unstack' | 'base';
      left?: number[];
    };
/** The pile on native stack `stack`, bottom to top, whose bottom pull request goes to target `base`, the branch of another stack's top. */
export type StackMoveInput = { stack: number; pullRequests: number[]; base: string };
/**
 * One `from...to` comparison as the base merge adoption needs it: where the compared commits sit (`mergeBase`, `behindBy`) and the
 * identity of their patch (sha256 of every file's name, status, previous name and added and removed lines, without the context). A file without a diff (binary or too large) or a capped file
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
/** The two comparisons of the merged-content proof: the same pairs a base merge read takes, without the pull request's timeline. */
export type PatchProofQuery = { before: { from: string; to: string }; after: { from: string; to: string } };
export type PatchProofObservation =
  | { kind: 'observed'; observedAt: string; before: PatchRead; after: PatchRead }
  | { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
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
/**
 * What a file's patch changes: its added and removed lines, in order. The context lines, the hunk headers (their line numbers and the
 * function text after them) and the boundaries between hunks are left out: a clean rebase over a trunk that changed a line next to a hunk,
 * or that removed the lines between two hunks, changes all of those and never the patch. Accepted limits: an added or removed line identical
 * to another one that moved elsewhere in the same file keeps the identity, and so does a change only of the end-of-file newline marker.
 */
const changedLines = (patch: string) => patch.split('\n').filter(line => line.startsWith('+') || line.startsWith('-'));
/** GitHub lists at most 300 files in a comparison: that many may be a capped list. */
const compareFileCap = 300;
function patchOf(from: string, to: string, body: unknown): PatchRead {
  const parsed = compareSchema.safeParse(body);
  if (!parsed.success) throw new InvalidGitHubObservation();
  const files = parsed.data.files ?? [];
  if (files.length >= compareFileCap) return { state: 'unknown', from, to, code: 'COMPARISON_FILES_CAPPED' };
  if (files.some(file => file.patch === undefined)) return { state: 'unknown', from, to, code: 'FILE_PATCH_ABSENT' };
  const identity = files
    .map((file): [string, string, string, string[]] => [file.filename, file.status, file.previous_filename ?? '', changedLines(file.patch!)])
    .sort((a, b) => a[0].localeCompare(b[0]));
  return {
    state: 'complete',
    from,
    to,
    mergeBase: parsed.data.merge_base_commit.sha,
    behindBy: parsed.data.behind_by,
    patch: createHash('sha256').update(JSON.stringify(identity)).digest('hex'),
  };
}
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
  if (!kept.success)
    return {
      ...failed('unknown', { observedAt: unstacked.observedAt, code: 'INVALID_GITHUB_PAYLOAD', nextStep: 'The stack may have changed: read it again.' }),
      step: 'unstack',
    };
  const left = kept.data.pull_requests.map(item => item.number);
  return { ...failed('known-failure', lockedOn(input.stack, left, unstacked.observedAt)), step: 'unstack', left };
}
type UnavailableRead = { kind: 'unavailable'; observedAt: string; code: string; waitSeconds?: number; nextStep: string };
const unavailable = (read: { observedAt: string; code: string; waitSeconds?: number; nextStep: string }): UnavailableRead => ({
  ...failed('known-failure', read),
  kind: 'unavailable',
});
/** The two `from...to` comparisons of a read, each with where its commits sit and the identity of its patch (Contents read). */
async function comparePatchPairs(options: { github: GitHubAccess }, repo: GitHubScope, query: PatchProofQuery): Promise<PatchProofObservation> {
  const compared = await options.github.read(repo, 'publication-read', async session => {
    const of = async (pair: { from: string; to: string }) =>
      patchOf(pair.from, pair.to, await session.get(`/repos/${repo.repository}/compare/${pair.from}...${pair.to}`));
    return { before: await of(query.before), after: await of(query.after) };
  });
  return compared.ok
    ? { kind: 'observed', observedAt: compared.observedAt, before: compared.value.before, after: compared.value.after }
    : unavailable(compared);
}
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
      const compared = await comparePatchPairs(options, repo, query);
      if (compared.kind !== 'observed') return compared;
      return { ...compared, events: timeline.value.slice(-100) };
    },
    /** The two comparisons of the merged-content proof, without the pull request's timeline events. */
    async readPatchProof(repo: GitHubScope, query: PatchProofQuery): Promise<PatchProofObservation> {
      return comparePatchPairs(options, repo, query);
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
     * Starts the move of a pile onto the top of another stack, as GitHub allows it: the unstack of the pile's stack (a pull request on a
     * stack keeps its base), then the PATCH of its bottom pull request's base. Each pull request joins the top's stack once it contains the
     * head below it. The first write that does not conclude ends it.
     */
    async moveStack(repo: GitHubScope, input: StackMoveInput): Promise<StackMove> {
      const unstacked = unstackOutcome(input, await options.github.stackWrite(repo, { kind: 'unstack', stack: input.stack }));
      if (unstacked) return unstacked;
      const retargeted = await options.github.pullBaseWrite(repo, input.pullRequests[0]!, input.base);
      if (!retargeted.ok) return { ...failed(retargeted.outcome, retargeted), step: 'base' };
      return { kind: 'moved', observedAt: retargeted.observedAt };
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

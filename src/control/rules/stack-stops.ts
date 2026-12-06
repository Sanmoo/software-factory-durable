import type { StackStop } from '../types.js';
import { ticketKey } from './admission.js';

// Pure rules of the stops of a Stacked Work: a Work below it in its pile closed without merge or cancelled stops every Work above it, also
// one that sits above it only because independent Works line up on one stack. Nothing is discarded or taken off the stack: the Work waits
// for the reopen of that pull request or for the removal of its label. No I/O, clock or randomness.

export const stackStopImpediment = 'STACK_STOPPED';
type JoinRefusal = Extract<StackStop, { cause: 'join-refused' }>['code'];
const joinRefusals: readonly string[] = ['BASE_NOT_STACK_TOP', 'BASE_NOT_IN_STACK', 'PULL_REQUEST_IN_ANOTHER_STACK'] satisfies JoinRefusal[];
/** A join refused by a stack a person arranged: the Factory neither stacks over a person's pull request nor rewrites the stack. */
export const arrangedByPerson = (code: string): code is JoinRefusal => joinRefusals.includes(code);

/** What the walk down a pile needs of each Work record. */
export type PileWork = {
  work_id: string;
  result: string;
  ticket: { tracker: 'github'; repositoryId: number; issueId: number; number: number } | { tracker: 'jira'; siteId: string; issueId: string; key: string };
  repository: { base: string };
  branch?: string | null | undefined;
  stack?: { base: string } | null | undefined;
  closure?: { pullRequest: number } | null | undefined;
  publication?: { pullRequest?: { number: number } | null | undefined } | null | undefined;
  execution?: { request: { base: string } } | null | undefined;
  previousExecutions?: readonly { request: { base: string } }[] | undefined;
};
export type PileStop = Omit<Extract<StackStop, { cause: 'base-closed' | 'base-cancelled' }>, 'since'>;

const stops: Readonly<Record<string, PileStop['cause']>> = { 'closed-unmerged': 'base-closed', cancelled: 'base-cancelled' };

/**
 * The Work right below this one: the Base recorded once it went on a stack, else the Work whose branch its last Execution started over (the
 * evaluation of its Dependencies drops a Base that is no longer open, and a new cycle of that Base has another branch).
 */
function below(work: PileWork, records: readonly PileWork[]): PileWork | null {
  if (work.stack) return records.find(item => item.work_id === work.stack!.base) ?? null;
  const started = [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].at(-1)?.request.base;
  if (!started || started === work.repository.base) return null;
  return records.find(item => item.work_id !== work.work_id && item.branch === started) ?? null;
}

const ticketOf = (work: PileWork) => (work.ticket.tracker === 'github' ? `#${work.ticket.number}` : work.ticket.key);

/**
 * A Dependency as the Work's evaluation names it: by its index key; a Jira Card's reason by its URL, and a GitHub blocker recorded before
 * the key by its issue.
 * shortcut: `issueId` and `url` (and the fallback of `names`) only match evaluations recorded before the index key; remove once a storage migration
 * rewrites them or no Work recorded before the neutral observation remains.
 */
export type NamedDependency = { ticket?: string | null | undefined; issueId?: number | undefined; url?: string | undefined };
/**
 * The stop of a Work by its pile: the first Work below it closed without merge or cancelled, before a delivered one ends the pile.
 * `dependencies`: the Work's Dependencies, to tell whether the stopped Work is one of them.
 */
export function pileStop(work: PileWork, records: readonly PileWork[], dependencies: readonly NamedDependency[]): PileStop | null {
  const seen = new Set([work.work_id]);
  for (let at = below(work, records); at && !seen.has(at.work_id); at = below(at, records)) {
    seen.add(at.work_id);
    if (at.result === 'delivered') return null;
    const cause = stops[at.result];
    if (cause) return { cause, stopped: stoppedOf(at), dependency: dependencies.some(item => names(item, at)) };
  }
  return null;
}
const stoppedOf = (work: PileWork) => ({
  work_id: work.work_id,
  ticket: ticketOf(work),
  pullRequest: work.closure?.pullRequest ?? work.publication?.pullRequest?.number ?? null,
});
const names = (dependency: NamedDependency, work: PileWork) =>
  dependency.ticket === ticketKey(work.ticket) ||
  (work.ticket.tracker === 'github' ? dependency.issueId === work.ticket.issueId : Boolean(dependency.url?.endsWith(`/browse/${work.ticket.key}`)));

/**
 * Whether `pullRequest` is right above `basePullRequest` in a stack's pull requests, bottom to top. A pull request missing from the order
 * or at its bottom reads index -2 or -1, which hold no pull request.
 */
export const rightAbove = (order: readonly number[], pullRequest: number, basePullRequest: number) => order[order.indexOf(pullRequest) - 1] === basePullRequest;

/** What tells one stop from another: a stop that persists keeps its `since`, and so its Notice. */
function identity(stop: StackStop | null | undefined): string | null {
  if (!stop) return null;
  if ('stopped' in stop) return [stop.cause, stop.stopped.work_id, stop.stopped.pullRequest].join(':');
  return [stop.cause, stop.pullRequest, stop.basePullRequest, ...(stop.cause === 'join-refused' ? [stop.code, stop.top] : [])].join(':');
}
/** Whether two stops are the same one, the instant each began aside. */
export const sameStop = (a: Parameters<typeof identity>[0], b: Parameters<typeof identity>[0]) => identity(a) !== null && identity(a) === identity(b);

/** The next step of a `STACK_STOPPED` Impediment: the act on GitHub that resumes the Work, or the removal of its label that cancels it. */
export function stackStopStep(stop: StackStop): string {
  const cancel = 'removing the admission label cancels it.';
  if (stop.cause === 'base-closed')
    return `Pull request #${stop.stopped.pullRequest ?? '?'} of ${stop.stopped.ticket}, below it in its stack, was closed without merge: reopening it resumes this Work; ${cancel}`;
  if (stop.cause === 'base-cancelled') return `The Work of ${stop.stopped.ticket}, below it in its stack, was cancelled: ${cancel}`;
  if (stop.cause === 'unstacked')
    return `Pull request #${stop.pullRequest} was taken off its stack: stacking it right above #${stop.basePullRequest} on GitHub resumes this Work; ${cancel}`;
  return `Pull request #${stop.pullRequest} cannot join right above #${stop.basePullRequest} (${stop.code}): arranging the stack on GitHub resumes this Work; ${cancel}`;
}

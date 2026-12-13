// Pure cycle rules: the authorization reads of an open Work, cancellation, PR closed without merge, reopen, resume and explicit new
// cycles. No I/O, clock or storage: callers pass the facts and the instant.
import type { CancellationView, ExecutionView, WorkView } from '../types.js';
import type { TicketFacts } from './admission.js';
import { evaluateEntry } from './admission.js';
import type { MergeDecision } from './delivery.js';
import type { NewCycleRefusalCode } from './new-cycle.js';

export const cycleImpediments = {
  cancelled: 'WORK_CANCELLED',
  closedUnmerged: 'PULL_REQUEST_CLOSED_UNMERGED',
} as const;
/** No longer created: a Work an earlier version suspended after its own PR was reopened keeps it until the next pass lifts it. */
export const retiredResumeRequired = 'RESUME_REQUIRED';

type Work = Pick<
  WorkView,
  'result' | 'impediments' | 'execution' | 'previousExecutions' | 'cancellation' | 'closure' | 'delivery' | 'publication' | 'authorization'
> &
  Pick<Partial<WorkView>, 'labelExit'>;
const executions = (work: Pick<Work, 'execution' | 'previousExecutions'>) => [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])];
/** An Execution that may still act or still holds capacity: reserved/started/held, or ended with its Slot held (cessation not confirmed). */
export const occupying = (execution: ExecutionView) => execution.slot.held || execution.state === 'reserved' || execution.state === 'started';
export const hasImpediment = (work: Pick<Work, 'impediments'>, code: string) => work.impediments.some(item => item.code === code);

/**
 * The label a Work recorded in its admission basis, when its record carries one: a record that carries none has no admission label, and its
 * reads fall back to what the configuration says, as they did before the Factory kept this one.
 */
export function recordedAdmissionLabel(work: Pick<WorkView, 'authorization'>): string | null {
  const basis: { label?: { name?: string } } | null | undefined = work.authorization?.basis;
  return basis?.label?.name ?? null;
}
/**
 * The label an open Work follows, for its authorization and for its withdrawal: the one recorded at its admission, so a `label` the
 * definition gives the repository afterwards authorizes new admissions only.
 */
export function admissionLabel(work: Pick<WorkView, 'authorization'>, configuredLabel: string | undefined): string | undefined {
  return recordedAdmissionLabel(work) ?? configuredLabel;
}
/**
 * What one complete re-read of a Ticket concludes about its authorization, for a GitHub issue and for a Jira Card: `authorized` names the
 * label the read matched (`L`: a GitHub label carries its id, a Jira label only its name), `withdrawn` the codes that withdraw it, and
 * `unknown` that the read concluded nothing.
 */
type AuthorizationConclusion<L extends { name: string } = { name: string }> =
  { kind: 'authorized'; label: L } | { kind: 'withdrawn'; codes: string[] } | { kind: 'unknown'; code: string };
/**
 * One complete re-read of the issue against the label its Work follows (`admissionLabel`). `withdrawn`: the issue is closed or the label is
 * absent (never inferred from an absence in a listing); `authorized`: open + label, with the label the issue carries as the read matched it;
 * `unknown` (unavailable, identity drift, pull request...): nothing concluded.
 */
export function authorizationFacts(input: {
  label: string | undefined;
  ticket: Parameters<typeof evaluateEntry>[0]['listed'];
  facts: TicketFacts;
}): AuthorizationConclusion<{ id: number; name: string }> {
  if (input.facts.kind !== 'observed') return { kind: 'unknown', code: input.facts.code };
  if (input.label === undefined) return { kind: 'unknown', code: 'REPOSITORY_NOT_CONFIGURED' };
  const decision = evaluateEntry({ configuredLabel: input.label, listed: input.ticket, facts: input.facts });
  if (decision.authorized) return { kind: 'authorized', label: decision.label };
  return confirmedWithdrawal(decision.holds.map(hold => hold.code));
}
/**
 * A Jira Work's Card re-read by ID against its ORIGIN source (site + project recorded at admission) and the label the Work follows
 * (`admissionLabel`). Label absent in a complete read = withdrawn (`LABEL_NOT_PRESENT`, same rule as GitHub); the Card moved to another
 * project, a source no longer configured or an unavailable read conclude nothing. The destination is never re-routed here.
 */
export function jiraAuthorizationFacts(input: {
  source: { projectId: string } | undefined;
  label: string | undefined;
  observation: { kind: 'observed'; projectId: string; labels: string[] } | { kind: 'unavailable'; code: string };
}): AuthorizationConclusion {
  if (input.observation.kind !== 'observed') return { kind: 'unknown', code: input.observation.code };
  // Without an origin source, or without any label to look for, nothing is concluded about the Card.
  if (!input.source || input.label === undefined) return { kind: 'unknown', code: 'JIRA_SOURCE_NOT_CONFIGURED' };
  if (input.observation.projectId !== input.source.projectId) return { kind: 'unknown', code: 'JIRA_PROJECT_CHANGED' };
  return input.observation.labels.includes(input.label)
    ? { kind: 'authorized', label: { name: input.label } }
    : { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] };
}
/** Only a CONFIRMED observation withdraws (issue closed, label absent, sub-issues counted in a complete read); any other code is transient. */
export function confirmedWithdrawal(codes: string[]): { kind: 'withdrawn'; codes: string[] } | { kind: 'unknown'; code: string } {
  const confirmed = codes.filter(code => code === 'TICKET_NOT_OPEN' || code === 'LABEL_NOT_PRESENT' || code === 'TICKET_HAS_SUB_ISSUES');
  return confirmed.length ? { kind: 'withdrawn', codes: confirmed } : { kind: 'unknown', code: codes[0] ?? 'AUTHORIZATION_UNKNOWN' };
}

/** The request by which the Ticket reads cancel a Work: `<prefix><work_id>`. */
export const ticketWithdrawnRequest = 'ticket-withdrawn-';

/** Complete reads in a row without authorization that cancel an open Work: one alone may be a mistaken click, undone by the next read. */
const readsToCancel = 2;
/** The suspension recorded before the label decided the Work: the next complete read lifts it, and the label decides from then on. */
const retiredSuspension = ['AUTHORIZATION_WITHDRAWN', 'AUTHORIZATION_RESUME_PENDING', 'AUTHORIZATION_NOT_CONFIRMED'];

export type AuthorizationChange = {
  remove: string[];
  events: { event: 'authorization-withdrawn' | 'authorization-restored'; detail: string }[];
  withdrawal: NonNullable<Work['authorization']['withdrawal']> | null;
  state: 'authorized' | 'withdrawn';
  /** This read is the last of the reads in a row without authorization: the Work is cancelled, as `factory cancel` does. */
  cancel: boolean;
};

/**
 * What one complete read of the Ticket changes on a CURRENT Work in its cycle: a read without authorization counts, a read with it starts the
 * count over. Only the reads that conclude reach here: an unavailable one neither counts nor resets.
 */
export function authorizationChange(
  work: Pick<Work, 'impediments' | 'authorization'>,
  observed: { kind: 'authorized' } | { kind: 'withdrawn'; codes: string[] },
  at: string,
): AuthorizationChange {
  const remove = retiredSuspension.filter(code => hasImpediment(work, code));
  const previous = work.authorization.withdrawal ?? null;
  if (observed.kind === 'authorized') {
    const events = remove.length || previous ? [{ event: 'authorization-restored' as const, detail: 'label present and issue open' }] : [];
    return { remove, events, withdrawal: null, state: 'authorized', cancel: false };
  }
  // A withdrawal recorded by the earlier suspension carries no count: its reads start over.
  const counted = previous?.reads ?? 0;
  const reads = counted + 1;
  return {
    remove,
    events: [{ event: 'authorization-withdrawn', detail: `${observed.codes.join(',')}:read ${reads}` }],
    withdrawal: { observedAt: counted ? previous!.observedAt : at, codes: [...observed.codes], reads },
    state: 'withdrawn',
    cancel: reads >= readsToCancel,
  };
}

/**
 * A closed issue may be the merge of the Work's own pull request (`Closes #n`), which is its delivery: the closure withdraws only when the own
 * pull request, read in the same pass, cannot be merged, or when there is none.
 */
export function closureWithdrawal(
  observed: { kind: 'withdrawn'; codes: string[] },
  ownPullRequest: 'none' | 'unread' | MergeDecision['outcome'],
): { kind: 'withdrawn'; codes: string[] } | { kind: 'unknown'; code: string } {
  const notDelivered = ['none', 'open', 'closed-unmerged', 'identity-mismatch'].includes(ownPullRequest);
  return notDelivered ? observed : { kind: 'unknown', code: 'DELIVERY_NOT_EXCLUDED' };
}

/** `cancel`: allowed for an open or closed-unmerged current cycle; a cancelled one is already satisfied; a delivered one is never cancelled. */
export function cancelDecision(
  work: Pick<Work, 'result'> | null,
  current: boolean,
): { kind: 'accept' } | { kind: 'already' } | { kind: 'refuse'; code: string } {
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result === 'delivered') return { kind: 'refuse', code: 'WORK_DELIVERED' };
  if (work.result === 'cancelled') return { kind: 'already' };
  return { kind: 'accept' };
}

/**
 * Inside a commit: a cancellation is `ceased` once no own Execution can still act or holds capacity. Its queue work is dropped and no
 * operational recovery is pending (a cancelled cycle never resumes). Returns whether it changed.
 */
export function settleCancellation(
  work: Pick<WorkView, 'cancellation' | 'execution' | 'previousExecutions' | 'queue' | 'pendingRecovery'>,
  at: string,
): boolean {
  const cancellation: CancellationView | null | undefined = work.cancellation;
  if (!cancellation) return false;
  work.queue = { ...work.queue, pending: false };
  work.pendingRecovery = null;
  if (cancellation.state === 'ceased' || executions(work).some(occupying)) return false;
  Object.assign(cancellation, {
    state: 'ceased',
    ceasedAt: at,
    nextStep:
      'Cancelled and every own activity ceased (artifacts, branch and pull request preserved). The admission label put back on the Ticket, ' +
      'or `factory new <owner/repo#number>`, may start another cycle; a confirmed merge of the own PR would still be recorded as delivery.',
  });
  return true;
}

/**
 * What a read of the own pull request decides about the cycle: a cycle closed without merge whose PR is open again, reopened by a person or by
 * `factory reopen`, resumes with nothing else granted. A Work an earlier version suspended after a reopen resumes on the next pass, read or not.
 */
export function reopenResume(
  work: Pick<Work, 'result' | 'impediments'>,
  ownPullRequest: MergeDecision['outcome'] | 'unavailable' | null,
): { kind: 'resume'; remove: string[] } | { kind: 'none' } {
  const retired = hasImpediment(work, retiredResumeRequired) ? [retiredResumeRequired] : [];
  if (work.result === 'closed-unmerged' && ownPullRequest === 'open') return { kind: 'resume', remove: [cycleImpediments.closedUnmerged, ...retired] };
  if (work.result === 'open' && retired.length) return { kind: 'resume', remove: retired };
  return { kind: 'none' };
}

/** `resume`: never revives cancelled/delivered; a reopened PR resumes its cycle by itself. */
export function resumeDecision(work: Work | null, current: boolean): { kind: 'already'; code: string } | { kind: 'refuse'; code: string } {
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result === 'cancelled') return { kind: 'refuse', code: 'WORK_CANCELLED' };
  if (work.result === 'delivered') return { kind: 'refuse', code: 'WORK_DELIVERED' };
  if (work.result === 'closed-unmerged') return { kind: 'refuse', code: 'PULL_REQUEST_CLOSED_REOPEN_REQUIRED' };
  // Spec §11.3: resume during an activity informs it is active, never launches a second Builder.
  if (work.execution && occupying(work.execution)) return { kind: 'already', code: 'EXECUTION_ACTIVE' };
  return { kind: 'refuse', code: 'NOTHING_TO_RESUME' };
}

/** `reopen`: only the Work's OWN pull request closed without merge, once per closure (an unsettled effect is never repeated). */
export function reopenDecision(
  work: Work | null,
  current: boolean,
  ownPullRequest: boolean,
): { kind: 'accept' } | { kind: 'already'; code: string } | { kind: 'refuse'; code: string } {
  if (!work) return { kind: 'refuse', code: 'WORK_NOT_FOUND' };
  if (!current) return { kind: 'refuse', code: 'WORK_NOT_CURRENT' };
  if (work.result !== 'closed-unmerged')
    return {
      kind: 'refuse',
      code: work.result === 'delivered' ? 'WORK_DELIVERED' : work.result === 'cancelled' ? 'WORK_CANCELLED' : 'PULL_REQUEST_NOT_CLOSED_UNMERGED',
    };
  if (!ownPullRequest || !work.closure) return { kind: 'refuse', code: 'OWN_PULL_REQUEST_UNKNOWN' };
  const reopen = work.closure.reopen;
  if (reopen && (reopen.state === 'intended' || reopen.state === 'attempted')) return { kind: 'already', code: 'REOPEN_PENDING' };
  return { kind: 'accept' };
}

/**
 * `new <ticket>` (spec §4.1): only after delivery or a cancellation whose cessation is confirmed (no Slot held, no own activity), never while
 * the cycle is open/closed-unmerged (cancel first). A cancelled cycle's own PR that may still be open, or a publication not yet reconciled,
 * requires the operator's explicit decision; nothing is adopted, closed or replaced. The Ticket must authorize work NOW (fresh read: label
 * present + issue open); an unavailable read never authorizes.
 */
export function newCycleDecision(
  predecessor: Work | null,
  input: {
    keepPredecessorPullRequest: boolean;
    ownPullRequest: boolean;
    /** The fresh complete Ticket read taken when the command is accepted (supervisor decision): only a current authorization admits a cycle. */
    authorization: ReturnType<typeof authorizationFacts>;
  },
): { kind: 'accept' } | { kind: 'refuse'; code: string } {
  if (!predecessor) return { kind: 'refuse', code: 'TICKET_NOT_KNOWN' };
  if (predecessor.result === 'open' || predecessor.result === 'closed-unmerged') return { kind: 'refuse', code: 'CYCLE_STILL_CURRENT' };
  const [blocker] = predecessorBlockers(predecessor, input);
  if (blocker) return { kind: 'refuse', code: blocker };
  if (input.authorization.kind === 'withdrawn') return { kind: 'refuse', code: 'TICKET_NOT_AUTHORIZED' };
  if (input.authorization.kind === 'unknown') return { kind: 'refuse', code: 'AUTHORIZATION_READ_UNAVAILABLE' };
  return { kind: 'accept' };
}

/** Every reason the ended cycle still keeps the Ticket from another: activity not ceased, publication not reconciled, own PR maybe open. */
function predecessorBlockers(predecessor: Work, input: { keepPredecessorPullRequest: boolean; ownPullRequest: boolean }): NewCycleRefusalCode[] {
  const ceased = !executions(predecessor).some(occupying) && (predecessor.result !== 'cancelled' || predecessor.cancellation?.state === 'ceased');
  return [
    ...(ceased ? [] : ['PREDECESSOR_CESSATION_UNCONFIRMED' as const]),
    ...(predecessor.result === 'cancelled' ? cancelledBlockers(predecessor, input) : []),
  ];
}
/** A cancelled cycle may also have left its publication unreconciled or its own PR open. */
function cancelledBlockers(predecessor: Work, input: { keepPredecessorPullRequest: boolean; ownPullRequest: boolean }): NewCycleRefusalCode[] {
  const codes: NewCycleRefusalCode[] = [];
  const publication = predecessor.publication?.state;
  if (publication === 'awaiting-discovery' || publication === 'requested') codes.push('PREDECESSOR_PUBLICATION_NOT_RECONCILED');
  const lastOutcome = predecessor.delivery?.observations.at(-1)?.outcome;
  if (input.ownPullRequest && lastOutcome !== 'closed-unmerged' && !input.keepPredecessorPullRequest) codes.push('PREDECESSOR_PULL_REQUEST_OPEN');
  return codes;
}

/**
 * The admission label on a Ticket whose current cycle ended asks for another cycle, under the conditions of `new` (the PR of the ended
 * cycle is never kept open this way). It counts only once the Factory confirmed the label left the Ticket at the end of that cycle: until
 * then it is still that cycle's (`current`). A refusal carries every reason left, so the developer is told them together.
 */
export function relabelCycleDecision(
  current: Work,
  ownPullRequest: boolean,
): { kind: 'current' } | { kind: 'accept' } | { kind: 'refuse'; codes: NewCycleRefusalCode[] } {
  if (current.result === 'open' || current.result === 'closed-unmerged' || current.labelExit?.state !== 'confirmed') return { kind: 'current' };
  const codes = predecessorBlockers(current, { keepPredecessorPullRequest: false, ownPullRequest });
  return codes.length ? { kind: 'refuse', codes } : { kind: 'accept' };
}

// Pure Dependency rules over the neutral observation of any tracker, so one rule judges every origin. No I/O, clock, storage or tracker
// types: callers pass data and time.
import type { DependencyObservation, DependencyProblemCause, DependencySummary, ImpedimentOwner, ObservedDependency } from '../../contracts/index.js';

/** Minimal per-cycle memory (spec §12.4): identity/order, result and confirmed merge; no request content. */
export type OwnCycle = { work_id: string; cycle: number; result: 'open' | 'cancelled' | 'closed-unmerged' | 'delivered'; mergeConfirmed: boolean };
type Cycle = OwnCycle;
/** Local facts of a blocker that is a Factory Ticket: its applicable (current, else last) cycle from the Work or the preserved minimal memory. */
export type OwnCycleFacts = { source: 'work' | 'minimal-memory'; applicable: Cycle; previousCycles: Cycle[] } | { source: 'missing'; work_id: string };

/**
 * Own classification of one Ticket from the index entry (current/previous cycles), the preserved minimal memory and the Work records.
 * Indexed OR remembered = own, never external; the applicable cycle is the indexed current one, else the last remembered one.
 */
export function ownCycleFor(input: {
  indexed?: { current: string; previous: string[] };
  memory?: Cycle[];
  records: Record<string, Cycle | undefined>;
}): OwnCycleFacts | undefined {
  const memory = input.memory ?? [];
  if (!input.indexed && !memory.length) return undefined;
  const applicableId = input.indexed?.current ?? memory.at(-1)!.work_id;
  const others = [...new Set([...(input.indexed?.previous ?? []), ...memory.map(item => item.work_id)])].filter(id => id !== applicableId);
  const lookup = (id: string) => input.records[id] ?? memory.find(item => item.work_id === id);
  const previousCycles = others.map(lookup).filter((item): item is Cycle => item !== undefined);
  const record = input.records[applicableId];
  if (record) return { source: 'work', applicable: record, previousCycles };
  const remembered = memory.find(item => item.work_id === applicableId);
  return remembered ? { source: 'minimal-memory', applicable: remembered, previousCycles } : { source: 'missing', work_id: applicableId };
}

export type DependencyReason = {
  code: string;
  /** What a problem asks for, and so who owns the inconclusive evaluation; absent on a pending Dependency and on one recorded before it. */
  cause?: DependencyProblemCause;
  ticket?: string | null;
  url?: string;
  observedCode?: string;
  waitSeconds?: number;
  nextStep: string;
};
/** One direct Dependency as the evaluation judged it: own when the Factory's index knows its Ticket, else external. */
export type BlockerView = {
  ticket: string | null;
  url: string;
  label: string;
  done: boolean | null;
  classification: 'own' | 'external';
  work_id: string | null;
  satisfied: boolean;
  /** Why it is not satisfied (its reason's code, `DEPENDENCY_STATUS_UNKNOWN` when its status was not read); null when satisfied. */
  code: string | null;
};
export type DependencyConclusion = {
  conclusion: 'satisfied' | 'pending' | 'inconclusive';
  completeness: 'complete' | 'incomplete';
  blockers: BlockerView[];
  reasons: DependencyReason[];
  /** Set when the Work may start stacked over this Base's open pull request: the Dependency itself stays pending. */
  stackedOn?: StackBase;
  /** Set when the delivery of the Base the Work started stacked over released it: the Dependencies of its pile stay pending. */
  released?: StackRelease;
  /** Why a pending Work of a repository with `stackedPullRequests` on did not stack (a diagnostic, never an Impediment). */
  notStacked?: NotStacked;
};
/** The Base a Stacked Work starts over: how its Ticket is named (`#12`, `PAG-1`), its URL and the branch of its open pull request. */
export type StackBase = { work_id: string; label: string; url: string; pullRequest: number; branch: string };
/**
 * The Delivered Base a Work started stacked over, how its Ticket is named and its URL, and the pending Dependencies of its pile (by index key)
 * that hold the Work no longer: they stay pending, without satisfying anything.
 */
export type StackRelease = { work_id: string; label: string; url: string; tickets: string[] };
/**
 * Why a pending Work did not stack, the first condition that failed in the order the rule decides; `STACKS_UNSUPPORTED` and
 * `STACKS_UNOBSERVED` come from the read of GitHub's native stacks, the latter with the code of that read (`readCode`) when it has one;
 * `PILE_NOT_MOVED`, from a move of the Work's own pile that was refused or stopped (its `STACK_STOPPED` says why);
 * `STACK_BASE_MISSING_DEPENDENCY`, from a Base that lacks the delivery on the trunk of a Dependency already satisfied (the one case that holds
 * the Work, as an Impediment).
 */
export type NotStacked = {
  code:
    | 'DEPENDENCY_NOT_LINKED'
    | 'NOT_ONE_PILE'
    | 'BASE_NOT_OPEN'
    | 'BASE_NOT_PUBLISHED'
    | 'BASE_OTHER_REPOSITORY'
    | 'BASE_NOT_READY'
    | 'STACKS_UNSUPPORTED'
    | 'STACKS_UNOBSERVED'
    | 'PILE_NOT_MOVED'
    | 'STACK_BASE_MISSING_DEPENDENCY';
  readCode?: string;
  /** With `STACK_BASE_MISSING_DEPENDENCY`: the satisfied Dependency whose delivery the Base lacks (or whose containment was not read), by its label and URL. */
  dependency?: { label: string; url: string };
  /** With `STACK_BASE_MISSING_DEPENDENCY`: the read of whether the Base holds the delivery was not conclusive: the wait goes on, and a read that fails never releases the Work. */
  unread?: true;
};
/**
 * Where the stack rule places a pending Work: stacked over an open Base, released by the delivery of the Base it started over, or neither,
 * and why.
 */
export type StackPlace = { stackedOn: StackBase } | { released: StackRelease } | { notStacked: NotStacked };
/** What the stack rule reads of one Dependency, whatever its tracker; an own one not linked to its Work yet is found by its index key. */
export type StackBlocker = Pick<BlockerView, 'ticket' | 'url' | 'label' | 'classification' | 'work_id' | 'satisfied'>;
/** The Dependencies the stack rule judges: an evaluation's conclusion and its blockers. */
export type StackDependencies = { conclusion: DependencyConclusion['conclusion']; blockers: readonly StackBlocker[] };
/**
 * What the Factory knows of a Base candidate's Work: its destination, whether it is open or Delivered (merge confirmed), its branch, its own
 * pull request, its readiness and the Work right below it in its pile (null: at the bottom, over the trunk).
 */
export type BaseFacts = {
  repositoryId: number;
  open: boolean;
  delivered: boolean;
  branch: string | null;
  pullRequest: { number: number; branch: string } | null;
  ready: boolean;
  below: string | null;
};

type StackInput = {
  result: StackDependencies;
  repositoryId: number;
  bases: Record<string, BaseFacts | undefined>;
  /** Whether the Work's last Execution started over another branch than the trunk. */
  started: boolean;
  /** Whether the Work's own pull request is published over the trunk, off any stack: it joins the pile from there, as one that started. */
  published?: boolean;
  /** Whether the Work's own pull request went on a native stack: it contains every Base below it, as one that started over them does. */
  joined?: boolean;
  /** The branches, other than the trunk, any Execution of the Work started over. */
  startedOver: readonly string[];
  /** Whether the move of the Work's own pile onto its Dependency was refused or stopped: it waits for the Done instead. */
  pileNotMoved?: boolean;
  /**
   * Whether the Base the Work would stack over holds the delivery on the trunk of each satisfied own Dependency it owes (by `work_id`):
   * `unread` when that could not be concluded. A Dependency absent here has no merge commit known, so nothing is checked for it.
   */
  delivered?: Record<string, DeliveryInBase>;
};
/** Whether a Base holds the merge commit of a Dependency's delivery: it does, it does not, or the comparison could not be read. */
export type DeliveryInBase = 'contained' | 'missing' | 'unread';
/**
 * The satisfied own Dependencies whose delivery the Base of a Work must hold before it stacks over it. Not owed once the Work joined a native
 * stack (GitHub keeps its pile on its Base) nor published over the trunk (it already holds the trunk).
 */
export const deliveriesOwed = (input: { result: StackDependencies; joined?: boolean; published?: boolean }): StackBlocker[] =>
  input.joined || input.published ? [] : input.result.blockers.filter(item => item.satisfied && item.classification === 'own' && item.work_id);
/** The first satisfied Dependency the Base lacks, else the first one whose delivery in it was not read; null when it holds every one it owes. */
function missingDelivery(input: StackInput): NotStacked | null {
  const owed = deliveriesOwed(input).filter(item => input.delivered?.[item.work_id!] && input.delivered[item.work_id!] !== 'contained');
  const lacking = owed.find(item => input.delivered![item.work_id!] === 'missing');
  const found = lacking ?? owed[0];
  if (!found) return null;
  const dependency = { label: found.label, url: found.url };
  return { code: 'STACK_BASE_MISSING_DEPENDENCY', dependency, ...(lacking ? {} : { unread: true as const }) };
}
/** Whether the Work goes on a pile whose Base is not ready: it started stacked, or it is published over the trunk. */
const joinsUnready = (input: StackInput) => input.started || Boolean(input.published);
/** The Works of a pile from this one down, each once. */
const pileOf = (bases: StackInput['bases'], work_id: string) => {
  const ids: string[] = [];
  for (let at: string | null = work_id; at && !ids.includes(at); at = bases[at]?.below ?? null) ids.push(at);
  return ids;
};

/**
 * Where a Work (in a repository with `stackedPullRequests` on) stands on a stack. It may start over the open pull request of its Dependency:
 * every pending direct Dependency an own Work, all in the same pile, and the highest of them (which contains the others) of the same
 * destination with its own pull request open and ready for human review. Ready decides only the start: once the Work started stacked
 * (`started`), it stays stacked, and a Work published over the trunk (`published`) joins the pile without it. A Work that started stacked
 * over a Base now Delivered is released instead (`release`). A Base that lacks the delivery on the trunk of a Dependency already satisfied
 * (`delivered`) is no Base to go onto, whether or not the Work started over it: the Work waits until the Base holds it. Otherwise the
 * pending Work is not stacked, with the first condition that failed; any other conclusion has no place (null).
 */
export function stackBase(input: StackInput): StackPlace | null {
  if (input.result.conclusion !== 'pending') return null;
  const pending = input.result.blockers.filter(item => !item.satisfied);
  // The delivery of a Base the Work started over releases it before any reason not to stack.
  const refused = (code: NotStacked['code']): StackPlace => release(input) ?? { notStacked: { code } };
  if (!pending.every(item => item.work_id && item.classification === 'own')) return refused('DEPENDENCY_NOT_LINKED');
  const blocker = pending.find(item => pending.every(other => pileOf(input.bases, item.work_id!).includes(other.work_id!)));
  if (!blocker) return refused('NOT_ONE_PILE');
  const base = input.bases[blocker.work_id!];
  const unfit = baseRefusal(base, input.repositoryId);
  if (unfit) return refused(unfit);
  const held = !base!.ready && !joinsUnready(input) ? 'BASE_NOT_READY' : input.pileNotMoved ? 'PILE_NOT_MOVED' : null;
  if (held) return { notStacked: { code: held } };
  const lacking = missingDelivery(input);
  if (lacking) return { notStacked: lacking };
  return {
    stackedOn: {
      work_id: blocker.work_id!,
      label: blocker.label,
      url: blocker.url,
      pullRequest: base!.pullRequest!.number,
      branch: base!.pullRequest!.branch,
    },
  };
}
/** Why the Work of the highest Dependency is no Base to go onto, in the order the rule decides; null when it is one. */
function baseRefusal(base: BaseFacts | undefined, repositoryId: number): NotStacked['code'] | null {
  if (!base?.open) return 'BASE_NOT_OPEN';
  if (!base.pullRequest) return 'BASE_NOT_PUBLISHED';
  return base.repositoryId === repositoryId ? null : 'BASE_OTHER_REPOSITORY';
}
/**
 * The delivery of the Base frees the Work that started stacked over it, without satisfying the Dependency: a pending own Dependency of the
 * same destination, Delivered, whose branch an Execution of the Work started over (or any, once the Work joined a stack), releases the
 * pending Dependencies of its pile. Those stay pending (their Tickets still not Done) but hold the Work no longer; a pending Dependency out
 * of that pile still holds it, and a Work that never started over it nor joined a stack waits for the Done (ADR 0020).
 */
function release(input: StackInput): StackPlace | null {
  const pending = input.result.blockers.filter(item => !item.satisfied && item.classification === 'own');
  const delivered = pending.find(item => {
    const base = input.bases[item.work_id!];
    return base?.delivered && base.repositoryId === input.repositoryId && (input.joined || input.startedOver.some(branch => branch === base.branch));
  });
  if (!delivered) return null;
  const pile = pileOf(input.bases, delivered.work_id!);
  const tickets = pending.flatMap(item => (item.ticket && pile.includes(item.work_id!) ? [item.ticket] : []));
  return { released: { work_id: delivered.work_id!, label: delivered.label, url: delivered.url, tickets } };
}
/** The Work right below this one in its pile: the recorded Base once it went on a stack, else the Base it started over; null otherwise. */
export const stackedBase = (work: {
  stack?: { base: string } | null | undefined;
  dependencies?: { latest: { stackedOn?: StackBase | undefined } | null } | null | undefined;
}) => work.stack?.base ?? work.dependencies?.latest?.stackedOn?.work_id ?? null;
/** Whether an open Work stands on this one in a pile: it goes onto another pile only with them. */
export const baseOfOthers = (work_id: string, works: readonly (Parameters<typeof stackedBase>[0] & { result: string })[]) =>
  works.some(item => item.result === 'open' && stackedBase(item) === work_id);
/**
 * Where a Work published over the trunk goes on the top of its Dependency's pile: alone when it stands below no other Work on a native
 * stack (`pile` null); with its whole pile when that pile is the Factory's, the Work's pull request at its bottom and only own ones above
 * it; not at all when a person's pull request is in it, since the Factory does not rewrite a stack a person arranged.
 */
export function trunkPlace(input: {
  pullRequest: number;
  pile: readonly number[] | null;
  own: (pullRequest: number) => boolean;
}): { place: 'enter' } | { place: 'move'; pile: number[] } | { place: 'not-stacked'; code: 'PILE_HAS_PERSON_PULL_REQUEST' } {
  if (!input.pile) return { place: 'enter' };
  if (input.pile[0] === input.pullRequest && input.pile.every(input.own)) return { place: 'move', pile: [...input.pile] };
  return { place: 'not-stacked', code: 'PILE_HAS_PERSON_PULL_REQUEST' };
}
/**
 * What stops the Work whose pile did not move: GitHub kept pull requests on its stack (queued for merge), or the move stopped at `step`
 * after it may have changed the stack. Null for a refusal before the unstack applied: nothing changed, and the move is tried again.
 */
export function pileMoveStop(moved: {
  kind: 'known-failure' | 'unknown';
  code: string;
  step: 'unstack' | 'base';
  left?: number[];
}): { code: 'PILE_LOCKED'; left?: number[] } | { code: 'PILE_MOVE_FAILED'; step: 'unstack' | 'base' } | null {
  if (moved.code === 'STACK_LOCKED') return { code: 'PILE_LOCKED', ...(moved.left ? { left: moved.left } : {}) };
  if (moved.step === 'unstack' && moved.kind === 'known-failure') return null;
  return { code: 'PILE_MOVE_FAILED', step: moved.step };
}
/**
 * The branch an Execution of the Work starts over: the trunk once the delivery of its Base released it (that Base's branch may be gone);
 * else, once on a stack (or retargeted to its top), the branch its own pull request targets; else the trunk while its pull request is
 * published over it (the Work joins the pile between Executions); else, while it is stacked, its Base's branch; else the trunk.
 */
export function startBranch(work: {
  repository: { base: string };
  stack?: unknown;
  publication?: { base: string; state?: string } | null;
  dependencies?: { latest: { stackedOn?: StackBase | undefined; released?: StackRelease | undefined } | null } | null | undefined;
}): string {
  const latest = work.dependencies?.latest;
  if (latest?.released || publishedOverTrunk(work)) return work.repository.base;
  return work.stack && work.publication ? work.publication.base : (latest?.stackedOn?.branch ?? work.repository.base);
}
/** Whether the Work's own pull request is published over the trunk, off any stack: the pile it may join is joined from there. */
export const publishedOverTrunk = (work: { repository: { base: string }; stack?: unknown; publication?: { base: string; state?: string } | null }) =>
  !work.stack && work.publication?.state === 'published' && work.publication.base === work.repository.base;
/** Whether an evaluation lets the Work start: its Dependencies satisfied, or pending with a Base to stack on or with none left holding it. */
export const startable = (evaluation: Holding & { conclusion: DependencyConclusion['conclusion'] }) =>
  evaluation.conclusion === 'satisfied' ||
  (evaluation.conclusion === 'pending' && (Boolean(evaluation.stackedOn) || (Boolean(evaluation.released) && !holding(evaluation).length)));

const doneStep = 'Done on its tracker (on GitHub, closed as completed; on Jira, in the Done category)';
/**
 * An own Dependency is satisfied when its Ticket is Done, as an external one; the double check holds it while its applicable cycle is still
 * open, so the dependent never starts without the Base's code (it may stack on the Base instead). A merge without Done never satisfies.
 */
function own(
  facts: OwnCycleFacts,
  item: { url: string; label: string },
  done: boolean,
): { satisfied: boolean; code: string | null; work_id: string; nextStep: string } {
  if (facts.source === 'missing')
    return {
      satisfied: false,
      code: 'OWN_CYCLE_MEMORY_MISSING',
      work_id: facts.work_id,
      nextStep:
        'The blocker is a Factory Ticket but its cycle record/memory is unavailable; it is never reclassified as external. Operator must inspect the controller state.',
    };
  const cycle = facts.applicable;
  const work = `Work ${cycle.work_id} (cycle ${cycle.cycle})`;
  if (!done)
    return {
      satisfied: false,
      code: 'OWN_TICKET_NOT_DONE',
      work_id: cycle.work_id,
      nextStep:
        cycle.result === 'delivered' && cycle.mergeConfirmed
          ? `The pull request of own blocker ${work} is merged, but its Ticket ${item.label} (${item.url}) is not Done: mark it ${doneStep} to release its dependents.`
          : `Own blocker Ticket ${item.label} (${item.url}, Work ${cycle.work_id}, cycle ${cycle.cycle}) must be ${doneStep}.`,
    };
  if (cycle.result === 'open')
    return {
      satisfied: false,
      code: 'OWN_CYCLE_OPEN',
      work_id: cycle.work_id,
      nextStep:
        `Own blocker ${work} is still open although its Ticket is Done; the Dependency is satisfied once that cycle ends ` +
        '(merged, closed or cancelled), and meanwhile its dependent may stack on its pull request once it is ready for human review.',
    };
  return { satisfied: true, code: null, work_id: cycle.work_id, nextStep: '' };
}

/** How one Dependency was judged; `code` says why it is not satisfied (null: satisfied), `cause` when that is a problem of its read. */
type Judgement = { satisfied: boolean; code: string | null; cause?: DependencyProblemCause; work_id: string | null; nextStep: string };
const statusUnknown = 'DEPENDENCY_STATUS_UNKNOWN';
/** One Dependency: own when the index knows its Ticket, else external. Its status unknown, it is never satisfied (a known own one stays held). */
function judge(item: ObservedDependency, facts: OwnCycleFacts | undefined): Judgement {
  if (facts?.source !== 'missing' && item.done === null)
    return {
      satisfied: false,
      code: statusUnknown,
      cause: 'read',
      work_id: null,
      nextStep: `The status of Dependency ${item.label} (${item.url}) could not be read; nothing is concluded.`,
    };
  if (facts) return own(facts, item, item.done === true);
  return item.done
    ? { satisfied: true, code: null, work_id: null, nextStep: '' }
    : {
        satisfied: false,
        code: 'EXTERNAL_BLOCKER_NOT_DONE',
        work_id: null,
        nextStep: `Blocker ${item.label} (${item.url}) must be ${doneStep}; nothing else proves completion.`,
      };
}

/**
 * The single Dependency rule of every tracker: each direct Dependency is own when the Factory's index knows its Ticket (`own`, by index key),
 * else external, and is satisfied when Done (an own one also once its cycle is no longer open). Any problem of the observation or a
 * Dependency of unknown status makes the evaluation inconclusive, even when every Dependency is Done.
 */
export function evaluateDependencies(input: { observation: DependencyObservation; own: Record<string, OwnCycleFacts | undefined> }): DependencyConclusion {
  const { observation } = input;
  const reasons: DependencyReason[] = observation.problems.map(problem => ({ ...problem }));
  const blockers: BlockerView[] = [];
  for (const item of observation.dependencies) {
    const facts = item.ticket === null ? undefined : input.own[item.ticket];
    const { code, cause, work_id, satisfied, nextStep } = judge(item, facts);
    if (code) reasons.push({ code, ...(cause ? { cause } : {}), ticket: item.ticket, url: item.url, nextStep });
    blockers.push({ ...item, classification: facts ? 'own' : 'external', work_id, satisfied, code });
  }
  const unknown = blockers.some(item => item.code === statusUnknown);
  const pending = blockers.some(item => item.code !== null);
  return {
    conclusion: observation.problems.length || unknown ? 'inconclusive' : pending ? 'pending' : 'satisfied',
    completeness: observation.completeness,
    blockers,
    reasons,
  };
}

/**
 * Whether the Dependencies of a published Work must be read again: the listing's summary differs from the one its last evaluation saw, one
 * of them is unreadable, or none was seen. Absent twice is equal: GitHub omits it for a Ticket that never had a Dependency. A summary
 * only asks for the full read; it never releases or stacks anything on its own.
 */
export const dependenciesMayHaveChanged = (listed: DependencySummary, seen: DependencySummary | undefined) =>
  !seen || listed.kind === 'unreadable' || listed.kind !== seen.kind || (listed as { value?: string }).value !== (seen as { value?: string }).value;

export const dependencyImpedimentCodes = [
  'DEPENDENCIES_NOT_EVALUATED',
  'DEPENDENCY_PENDING',
  'DEPENDENCY_EVALUATION_INCONCLUSIVE',
  'STACK_BASE_MISSING_DEPENDENCY',
] as const;
const satisfactionCodes = new Set(['EXTERNAL_BLOCKER_NOT_DONE', 'OWN_TICKET_NOT_DONE', 'OWN_CYCLE_OPEN', 'OWN_CYCLE_MEMORY_MISSING']);
type Holding<T = Pick<DependencyReason, 'code' | 'ticket'>> = {
  reasons: readonly T[];
  stackedOn?: StackBase | undefined;
  released?: StackRelease | undefined;
};
/**
 * The pending reasons that hold the Work: none while it is stacked (it starts over its Base), and none of the Dependencies the delivery of
 * its Base released.
 */
function holding<T extends Pick<DependencyReason, 'code' | 'ticket'>>(result: Holding<T>): T[] {
  if (result.stackedOn) return [];
  return result.reasons.filter(reason => satisfactionCodes.has(reason.code) && !(reason.ticket && result.released?.tickets.includes(reason.ticket)));
}
/** A pending reason only the operator can clear: an own blocker without cycle memory still holds, and the controller state must be inspected. */
const operatorPendingCodes = new Set(['OWN_CYCLE_MEMORY_MISSING']);

const causeOwners: Record<DependencyProblemCause, ImpedimentOwner> = {
  'dependency-cycle': 'developer',
  'link-direction': 'developer',
  'link-type': 'operator',
  read: 'none',
};
/**
 * Who removes an inconclusive evaluation, by the causes of its problems: the operator when any needs the configuration (in doubt between
 * developer and operator, the operator), else the developer when any is in the relations, else none (another read).
 */
export function inconclusiveOwner(causes: readonly (DependencyProblemCause | undefined)[]): ImpedimentOwner {
  const owners = new Set(causes.map(cause => causeOwners[cause ?? 'read']));
  return owners.has('operator') ? 'operator' : owners.has('developer') ? 'developer' : 'none';
}

/**
 * The wait of a Work whose Base lacks the delivery of a Dependency already satisfied on the trunk: it never starts, nor asks anything, and ends
 * on its own once polling finds the delivery in the Base (the pile rebased onto the trunk, or any other way). Nobody owns it.
 */
function baseMissingDependency(
  notStacked: NotStacked | undefined,
  since: string,
): { code: 'STACK_BASE_MISSING_DEPENDENCY'; scope: 'work'; since: string; nextStep: string; owner: ImpedimentOwner }[] {
  if (notStacked?.code !== 'STACK_BASE_MISSING_DEPENDENCY' || !notStacked.dependency) return [];
  const { label, url } = notStacked.dependency;
  const waits = 'The Work waits, with no Execution and no Question; the Factory neither moves the pile nor starts over the trunk.';
  const nextStep = notStacked.unread
    ? `Whether the Base this Work would stack over contains the delivery of its Dependency ${label} (${url}), already satisfied on the trunk, could not be read: nothing is concluded and the Work never starts over an unread Base. ${waits} Polling reads it again.`
    : `The Base this Work would stack over does not contain the delivery of its Dependency ${label} (${url}), already satisfied on the trunk. ${waits} It starts once the Base contains it (the pile rebased onto the trunk, or any other way): polling re-evaluates every cycle.`;
  return [{ code: 'STACK_BASE_MISSING_DEPENDENCY', scope: 'work', since, nextStep, owner: 'none' }];
}

/**
 * Work-scoped impediments derived from one evaluation; pending blockers and an inconclusive read coexist, neither hides the other. A pending
 * Dependency waits for nobody, unless one of its reasons is an own blocker without cycle memory: then it belongs to the operator.
 */
export function dependencyImpediments(
  result: Pick<DependencyConclusion, 'reasons' | 'stackedOn' | 'released' | 'notStacked'>,
  since: string,
): { code: (typeof dependencyImpedimentCodes)[number]; scope: 'work'; since: string; nextStep: string; owner: ImpedimentOwner }[] {
  const pending = holding(result);
  const structural = result.reasons.filter(reason => !satisfactionCodes.has(reason.code));
  return [
    ...baseMissingDependency(result.notStacked, since),
    ...(pending.length
      ? [
          {
            code: 'DEPENDENCY_PENDING' as const,
            scope: 'work' as const,
            since,
            owner: pending.some(reason => operatorPendingCodes.has(reason.code)) ? ('operator' as const) : ('none' as const),
            nextStep: `Waiting for native blockers: ${pending.map(reason => `${reason.url ?? 'blocker'} (${reason.code})`).join(', ')}. Polling re-evaluates; no second approval is needed.`,
          },
        ]
      : []),
    ...(structural.length
      ? [
          {
            code: 'DEPENDENCY_EVALUATION_INCONCLUSIVE' as const,
            scope: 'work' as const,
            since,
            owner: inconclusiveOwner(structural.map(reason => reason.cause)),
            nextStep:
              `Dependency evaluation inconclusive (${[...new Set(structural.map(reason => reason.code))].join(', ')}); an earlier evaluation never releases. ` +
              structural.map(reason => reason.nextStep).join(' '),
          },
        ]
      : []),
  ];
}

/**
 * A refused publication — a Work without its own PR, or a correction that closed without anything publishable: it shows the operator's next
 * step (`--new-review-round`, `repair`, `update-scope` or `cancel`) but never prevents a dispatch, so a correction or scope update that
 * re-queues the Work is admitted; the admission of the next Execution lifts it.
 */
export const notPublishableImpediment = 'PUBLICATION_NOT_PUBLISHABLE';
/**
 * The Block of a Work whose Workflow patch the branch has not received yet (`rules/workflow-patch.ts`): it keeps the pull request a draft
 * and never prevents a dispatch, so the Execution that incorporates the developer's push of the patch, or the Repair that applies it, starts.
 */
export const workflowPatchImpediment = 'WORKFLOWS_PATCH_NOT_APPLIED';

/**
 * Work-level reasons that prevent a start/resume/repair now. Only an evaluation produced in the CURRENT attempt counts: an evaluation
 * from an earlier polling round, an earlier owner run or another attempt never grants a new dispatch.
 */
export function dispatchBlockers(input: {
  impediments: { code: string }[];
  evaluation: { attemptId: string; conclusion: string } | null;
  currentAttempt: string | null;
}): string[] {
  const reasons = input.impediments.map(item => item.code).filter(code => code !== notPublishableImpediment && code !== workflowPatchImpediment);
  if (!input.evaluation && !reasons.includes('DEPENDENCIES_NOT_EVALUATED')) reasons.push('DEPENDENCIES_NOT_EVALUATED');
  if (input.evaluation && (input.currentAttempt === null || input.evaluation.attemptId !== input.currentAttempt)) reasons.push('DEPENDENCIES_NOT_CURRENT');
  return reasons;
}

/** FIFO selection: impeded Works are skipped without losing their position and never block the independents behind them. */
export function selectNext(queue: { work_id: string; blockers: string[] }[]): { next: string | null; skipped: { work_id: string; reasons: string[] }[] } {
  const skipped: { work_id: string; reasons: string[] }[] = [];
  for (const item of queue) {
    if (!item.blockers.length) return { next: item.work_id, skipped };
    skipped.push({ work_id: item.work_id, reasons: item.blockers });
  }
  return { next: null, skipped };
}

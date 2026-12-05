// Pure Dependency rules over the neutral observation of any tracker (spec §4.2). No I/O, clock, storage or tracker types: callers pass data
// and time.
import type { DependencyObservation, DependencyProblemCause, ObservedDependency } from '../../contracts/index.js';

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
  reason: string | null;
};
export type DependencyConclusion = {
  conclusion: 'satisfied' | 'pending' | 'inconclusive';
  completeness: 'complete' | 'incomplete';
  blockers: BlockerView[];
  reasons: DependencyReason[];
  /** Set when the Work may start stacked over this Base's open pull request: the Dependency itself stays pending. */
  stackedOn?: StackBase;
};
/** The Base a Stacked Work starts over: how its Ticket is named (`#12`, `PAG-1`), its URL and the branch of its open pull request. */
export type StackBase = { work_id: string; label: string; url: string; pullRequest: number; branch: string };
/** What the stack rule reads of one Dependency, whatever its tracker; an own one not linked to its Work yet is found by its index key. */
export type StackBlocker = Pick<BlockerView, 'ticket' | 'url' | 'label' | 'classification' | 'work_id' | 'satisfied'>;
/** The Dependencies the stack rule judges: an evaluation's conclusion and its blockers. */
export type StackDependencies = { conclusion: DependencyConclusion['conclusion']; blockers: readonly StackBlocker[] };
/** How the Painel and the stack name a Base; one recorded before its label is named by its Card key, else `#<issue number>`. */
export const stackBaseLabel = (base: Pick<StackBase, 'label'> & { key?: string; number?: number }) => base.label ?? base.key ?? `#${base.number}`;
/**
 * What the Factory knows of a Base candidate's Work: its destination, whether it is open, its own pull request, its readiness and the
 * Work right below it in its pile (null: at the bottom, over the trunk).
 */
export type BaseFacts = {
  repositoryId: number;
  open: boolean;
  pullRequest: { number: number; branch: string } | null;
  ready: boolean;
  below: string | null;
};

/**
 * Whether a Work (in a repository with `stackedPullRequests` on) may start over the open pull request of its Dependency: every pending direct
 * Dependency an own Work, all in the same pile, and the highest of them (which contains the others) of the same destination with its own
 * pull request open and ready for human review. Ready decides only the start: once the Work started stacked (`started`), it stays stacked.
 */
export function stackBase(input: {
  result: StackDependencies;
  repositoryId: number;
  bases: Record<string, BaseFacts | undefined>;
  started: boolean;
}): StackBase | null {
  const pending = pendingOwn(input.result);
  const pile = (work_id: string) => {
    const ids: string[] = [];
    for (let at: string | null = work_id; at && !ids.includes(at); at = input.bases[at]?.below ?? null) ids.push(at);
    return ids;
  };
  const blocker = pending.find(item => pending.every(other => pile(item.work_id!).includes(other.work_id!)));
  const base = blocker ? input.bases[blocker.work_id!] : undefined;
  if (!blocker || !base?.open || !base.pullRequest || base.repositoryId !== input.repositoryId) return null;
  if (!base.ready && !input.started) return null;
  return {
    work_id: blocker.work_id!,
    label: blocker.label,
    url: blocker.url,
    pullRequest: base.pullRequest.number,
    branch: base.pullRequest.branch,
  };
}
/** The pending Dependencies of a pending evaluation when every one is an own Work; otherwise none. */
function pendingOwn(result: StackDependencies): StackBlocker[] {
  const pending = result.conclusion === 'pending' ? result.blockers.filter(item => !item.satisfied) : [];
  return pending.every(item => item.work_id && item.classification === 'own') ? pending : [];
}
/** The Work right below this one in its pile: the recorded Base once it went on a stack, else the Base it started over; null otherwise. */
export const stackedBase = (work: {
  stack?: { base: string } | null | undefined;
  dependencies?: { latest: { stackedOn?: StackBase | undefined } | null } | null | undefined;
}) => work.stack?.base ?? work.dependencies?.latest?.stackedOn?.work_id ?? null;
/**
 * The branch an Execution of the Work starts over: once on a stack (or retargeted to its top), the branch its own pull request targets;
 * else, while it is stacked, its Base's branch; else the trunk.
 */
export const startBranch = (work: {
  repository: { base: string };
  stack?: unknown;
  publication?: { base: string } | null;
  dependencies?: { latest: { stackedOn?: StackBase | undefined } | null } | null | undefined;
}) => (work.stack && work.publication ? work.publication.base : (work.dependencies?.latest?.stackedOn?.branch ?? work.repository.base));
/** Whether an evaluation lets the Work start: its Dependencies satisfied, or pending with a Base to stack on. */
export const startable = (evaluation: { conclusion: DependencyConclusion['conclusion']; stackedOn?: StackBase | undefined }) =>
  evaluation.conclusion === 'satisfied' || (evaluation.conclusion === 'pending' && Boolean(evaluation.stackedOn));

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

type Judgement = { satisfied: boolean; code: string | null; work_id: string | null; nextStep: string };
/** One Dependency: own when the index knows its Ticket, else external. Its status unknown, it is never satisfied (a known own one stays held). */
function judge(item: ObservedDependency, facts: OwnCycleFacts | undefined): Judgement & { reason: DependencyReason | null } {
  const at = { ticket: item.ticket, url: item.url };
  if (facts?.source !== 'missing' && item.done === null)
    return {
      satisfied: false,
      code: null,
      work_id: null,
      nextStep: '',
      reason: {
        code: 'DEPENDENCY_STATUS_UNKNOWN',
        cause: 'read',
        ...at,
        nextStep: `The status of Dependency ${item.label} (${item.url}) could not be read; nothing is concluded.`,
      },
    };
  const judged: Judgement = facts
    ? own(facts, item, item.done === true)
    : item.done
      ? { satisfied: true, code: null, work_id: null, nextStep: '' }
      : {
          satisfied: false,
          code: 'EXTERNAL_BLOCKER_NOT_DONE',
          work_id: null,
          nextStep: `Blocker ${item.label} (${item.url}) must be ${doneStep}; nothing else proves completion.`,
        };
  return { ...judged, reason: judged.code ? { code: judged.code, ...at, nextStep: judged.nextStep } : null };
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
    const judged = judge(item, facts);
    if (judged.reason) reasons.push(judged.reason);
    blockers.push({ ...item, classification: facts ? 'own' : 'external', work_id: judged.work_id, satisfied: judged.satisfied, reason: judged.code });
  }
  // Neither satisfied nor held by a reason: its status is unknown.
  const unknown = blockers.some(item => !item.satisfied && item.reason === null);
  const pending = blockers.some(item => item.reason !== null);
  return {
    conclusion: observation.problems.length || unknown ? 'inconclusive' : pending ? 'pending' : 'satisfied',
    completeness: observation.completeness,
    blockers,
    reasons,
  };
}

export const dependencyImpedimentCodes = ['DEPENDENCIES_NOT_EVALUATED', 'DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE'] as const;
const satisfactionCodes = new Set([
  'EXTERNAL_BLOCKER_NOT_DONE',
  'OWN_TICKET_NOT_DONE',
  'OWN_CYCLE_OPEN',
  'OWN_CYCLE_MEMORY_MISSING',
  /** Jira ticket 04: a visible "is blocked by" neighbour of a Jira Work's Card not in the Done category. */ 'JIRA_BLOCKER_NOT_DONE',
]);

/** Who removes an Impediment, as control/types names it; repeated here because control/types imports this module. */
type ImpedimentOwner = 'developer' | 'operator' | 'none';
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

/** Work-scoped impediments derived from one evaluation; pending blockers and an inconclusive read coexist, neither hides the other. */
export function dependencyImpediments(
  result: Pick<DependencyConclusion, 'reasons' | 'stackedOn'>,
  since: string,
): { code: (typeof dependencyImpedimentCodes)[number]; scope: 'work'; since: string; nextStep: string; owner: ImpedimentOwner }[] {
  // A stacked Work is not held by its pending Dependency: it starts over its Base.
  const pending = result.stackedOn ? [] : result.reasons.filter(reason => satisfactionCodes.has(reason.code));
  const structural = result.reasons.filter(reason => !satisfactionCodes.has(reason.code));
  return [
    ...(pending.length
      ? [
          {
            code: 'DEPENDENCY_PENDING' as const,
            scope: 'work' as const,
            since,
            owner: 'none' as const,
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
 * A refused publication without the Work's own PR: it shows the operator's next step (`update-scope` or `cancel`) but never prevents a
 * dispatch, so a correction or scope update that re-queues the Work is admitted; the admission of the next Execution lifts it.
 */
export const notPublishableImpediment = 'PUBLICATION_NOT_PUBLISHABLE';

/**
 * Work-level reasons that prevent a start/resume/repair now. Only an evaluation produced in the CURRENT attempt counts: an evaluation
 * from an earlier polling round, an earlier owner run or another attempt never grants a new dispatch.
 */
export function dispatchBlockers(input: {
  impediments: { code: string }[];
  evaluation: { attemptId: string; conclusion: string } | null;
  currentAttempt: string | null;
}): string[] {
  const reasons = input.impediments.map(item => item.code).filter(code => code !== notPublishableImpediment);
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

// Pure native-dependency rules over observed facts (spec §4.2). No I/O, clock, storage or GitHub types: callers pass data and time.

/** One issue reached through native blocked_by. `access: 'edge-only'` = known only from an edge; its own blockers were not read. */
export type GraphNodeFacts = {
  issueId: number;
  nodeId: string;
  repository: string;
  repositoryId: number | null;
  number: number;
  url: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  access: 'read' | 'edge-only';
  repositoryRole: 'executable' | 'dependency-only' | 'not-configured';
  /** Issue ids of its native blockers; null when not read. */
  blockedBy: number[] | null;
};
export type GraphProblem = { code: string; issueId?: number; repository?: string; observedCode?: string; waitSeconds?: number; nextStep: string };
export type GraphFacts = { rootIssueId: number; nodes: GraphNodeFacts[]; problems: GraphProblem[] };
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
  issueId?: number;
  repository?: string;
  url?: string;
  observedCode?: string;
  waitSeconds?: number;
  stateReason?: string | null;
  path?: number[];
  nextStep: string;
};
export type BlockerView = {
  issueId: number;
  nodeId: string;
  repository: string;
  repositoryId: number | null;
  number: number;
  url: string;
  state: 'open' | 'closed';
  stateReason: string | null;
  access: 'read' | 'edge-only';
  repositoryRole: GraphNodeFacts['repositoryRole'];
  classification: 'own' | 'external';
  work_id: string | null;
  direct: boolean;
  satisfied: boolean;
  reason: string | null;
};
export type DependencyConclusion = {
  conclusion: 'satisfied' | 'pending' | 'inconclusive';
  completeness: 'complete' | 'incomplete';
  blockers: BlockerView[];
  cycles: number[][];
  shared: number[];
  reasons: DependencyReason[];
  /** Set when the Work may start stacked over this Base's open pull request: the Dependency itself stays pending. */
  stackedOn?: StackBase;
};
/** The Base a Stacked Work starts over: its Ticket (`key`: a Jira Card's) and the branch of its open pull request. */
export type StackBase = { work_id: string; issueId: number; number: number; key?: string; url: string; pullRequest: number; branch: string };
/**
 * What the stack rule reads of one Dependency, whatever its tracker. `ticket`: its index key, when its Work of the Factory is still to be
 * found in the index (an unfound one stays external).
 */
export type StackBlocker = Pick<BlockerView, 'issueId' | 'number' | 'url' | 'classification' | 'work_id' | 'direct' | 'satisfied'> & {
  key?: string;
  ticket?: string;
};
/** The Dependencies the stack rule judges: an evaluation's conclusion and its blockers. */
export type StackDependencies = { conclusion: DependencyConclusion['conclusion']; blockers: readonly StackBlocker[] };
/** How the Painel and the stack name a Base: its Card key, else `#<issue number>`. */
export const stackBaseLabel = (base: Pick<StackBase, 'number' | 'key'>) => base.key ?? `#${base.number}`;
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
    issueId: blocker.issueId,
    number: blocker.number,
    ...(blocker.key ? { key: blocker.key } : {}),
    url: blocker.url,
    pullRequest: base.pullRequest.number,
    branch: base.pullRequest.branch,
  };
}
/** The pending direct Dependencies of a pending evaluation when every one is an own Work; otherwise none. */
function pendingOwn(result: StackDependencies): StackBlocker[] {
  const pending = result.conclusion === 'pending' ? result.blockers.filter(item => item.direct && !item.satisfied) : [];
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

/** Depth-first walk from the root over read edges: an edge to a node on the current path is a cycle; to a finished node, sharing. */
export function analyseGraph(graph: GraphFacts): { cycles: number[][]; shared: number[] } {
  const nodes = new Map(graph.nodes.map(item => [item.issueId, item]));
  const state = new Map<number, 'path' | 'done'>();
  const cycles: number[][] = [];
  const shared = new Set<number>();
  const path: number[] = [];
  const visit = (id: number) => {
    state.set(id, 'path');
    path.push(id);
    for (const next of nodes.get(id)?.blockedBy ?? []) {
      const seen = state.get(next);
      if (seen === 'path') cycles.push([...path.slice(path.indexOf(next)), next]);
      else if (seen === 'done') shared.add(next);
      else if (nodes.has(next)) visit(next);
    }
    path.pop();
    state.set(id, 'done');
  };
  if (nodes.has(graph.rootIssueId)) visit(graph.rootIssueId);
  return { cycles, shared: [...shared] };
}

const externalStep = (url: string) =>
  `Blocker ${url} must be closed as completed on GitHub; open, reopened, not planned, duplicate or unknown close reasons do not prove completion and duplicates are not followed.`;
/**
 * An own blocker is satisfied when its Ticket is Done on the tracker, as an external one; the double check holds it while its applicable cycle
 * is still open, so the dependent never starts without the Base's code (it may stack on the Base instead). A merge without Done never satisfies.
 */
function own(facts: OwnCycleFacts, item: GraphNodeFacts, done: boolean): { satisfied: boolean; code: string | null; work_id: string; nextStep: string } {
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
          ? `The pull request of own blocker ${work} is merged, but its Ticket ${item.url} is not Done: close it as completed on GitHub to release its dependents.`
          : `Own blocker Ticket ${item.url} (Work ${cycle.work_id}, cycle ${cycle.cycle}) must be Done: closed as completed on GitHub. ` +
            'Open, reopened, not planned, duplicate or unknown close reasons do not prove completion.',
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

/**
 * Satisfaction of the direct blockers of the root plus structural validity of the WHOLE reachable graph: any adapter problem, unread
 * edge target or cycle makes the evaluation inconclusive, even when every direct blocker is closed/delivered.
 */
export function evaluateDependencies(input: { graph: GraphFacts; own: Record<number, OwnCycleFacts | undefined> }): DependencyConclusion {
  const { graph } = input;
  const nodes = new Map(graph.nodes.map(item => [item.issueId, item]));
  const reasons: DependencyReason[] = graph.problems.map(problem => ({ ...problem }));
  const root = nodes.get(graph.rootIssueId);
  let structural = graph.problems.length > 0;
  if (!root || root.access !== 'read' || root.blockedBy === null) {
    if (!structural) reasons.push({ code: 'DEPENDENCY_ROOT_UNREAD', nextStep: 'The Ticket native blockers were not read; nothing is concluded.' });
    structural = true;
  }
  for (const item of graph.nodes)
    for (const target of item.blockedBy ?? []) {
      if (!nodes.has(target)) {
        reasons.push({
          code: 'DEPENDENCY_TARGET_UNREAD',
          issueId: target,
          nextStep: 'A native blocker edge points to an issue that was not read; the graph is incomplete.',
        });
        structural = true;
      }
    }
  const { cycles, shared } = analyseGraph(graph);
  for (const path of cycles) {
    reasons.push({
      code: 'DEPENDENCY_CYCLE',
      path: path.map(id => nodes.get(id)?.number ?? id),
      nextStep: `Native blocked_by relations form a cycle (${path.map(id => nodes.get(id)?.url ?? id).join(' -> ')}); remove one relation on GitHub.`,
    });
  }
  const direct = new Set(root?.blockedBy);
  const blockers: BlockerView[] = [];
  let pending = false;
  for (const item of graph.nodes) {
    if (item.issueId === graph.rootIssueId) continue;
    const facts = input.own[item.issueId];
    let satisfied: boolean,
      code: string | null,
      step: string,
      work_id: string | null = null;
    const done = item.state === 'closed' && item.stateReason === 'completed';
    if (facts) ({ satisfied, code, nextStep: step, work_id } = own(facts, item, done));
    else {
      satisfied = done;
      code = satisfied ? null : item.state === 'open' ? 'EXTERNAL_BLOCKER_OPEN' : 'EXTERNAL_BLOCKER_NOT_COMPLETED';
      step = externalStep(item.url);
    }
    const isDirect = direct.has(item.issueId);
    blockers.push({
      issueId: item.issueId,
      nodeId: item.nodeId,
      repository: item.repository,
      repositoryId: item.repositoryId,
      number: item.number,
      url: item.url,
      state: item.state,
      stateReason: item.stateReason,
      access: item.access,
      repositoryRole: item.repositoryRole,
      classification: facts ? 'own' : 'external',
      work_id,
      direct: isDirect,
      satisfied,
      reason: code,
    });
    if (isDirect && !satisfied && code) {
      pending = true;
      reasons.push({ code, issueId: item.issueId, repository: item.repository, url: item.url, stateReason: item.stateReason, nextStep: step });
    }
  }
  const incomplete =
    graph.problems.length > 0 || reasons.some(reason => reason.code === 'DEPENDENCY_TARGET_UNREAD' || reason.code === 'DEPENDENCY_ROOT_UNREAD');
  return {
    conclusion: structural || cycles.length ? 'inconclusive' : pending ? 'pending' : 'satisfied',
    completeness: incomplete ? 'incomplete' : 'complete',
    blockers,
    cycles,
    shared,
    reasons,
  };
}

export const dependencyImpedimentCodes = ['DEPENDENCIES_NOT_EVALUATED', 'DEPENDENCY_PENDING', 'DEPENDENCY_EVALUATION_INCONCLUSIVE'] as const;
const satisfactionCodes = new Set([
  'EXTERNAL_BLOCKER_OPEN',
  'EXTERNAL_BLOCKER_NOT_COMPLETED',
  'OWN_TICKET_NOT_DONE',
  'OWN_CYCLE_OPEN',
  'OWN_CYCLE_MEMORY_MISSING',
  /** Jira ticket 04: a visible "is blocked by" neighbour of a Jira Work's Card not in the Done category. */ 'JIRA_BLOCKER_NOT_DONE',
]);

/** Work-scoped impediments derived from one evaluation; pending blockers and an inconclusive read coexist, neither hides the other. */
export function dependencyImpediments(
  result: DependencyConclusion,
  since: string,
): { code: (typeof dependencyImpedimentCodes)[number]; scope: 'work'; since: string; nextStep: string }[] {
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

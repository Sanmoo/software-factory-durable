import {
  ticketKey,
  type DependencyAccess,
  type DependencyObservation,
  type DependencyObservationProblem,
  type ObservedDependency,
} from '../contracts/index.js';
import type { DependencyGraphObservation, DependencyNode, DependencyPrincipal } from './tracker-types.js';

// The pure mapping of GitHub's reachable blocked_by graph to the neutral observation of a Ticket's direct Dependencies: the graph, its
// cycles and its unread edges stay here, as problems. No request.

/** Depth-first walk from the root over read edges: an edge to a node on the current path closes a cycle. */
function cyclesOf(nodes: ReadonlyMap<number, DependencyNode>, rootIssueId: number): number[][] {
  const state = new Map<number, 'path' | 'done'>();
  const cycles: number[][] = [];
  const path: number[] = [];
  const visit = (id: number) => {
    state.set(id, 'path');
    path.push(id);
    for (const next of nodes.get(id)?.blockedBy ?? []) {
      const seen = state.get(next);
      if (seen === 'path') cycles.push([...path.slice(path.indexOf(next)), next]);
      else if (!seen && nodes.has(next)) visit(next);
    }
    path.pop();
    state.set(id, 'done');
  };
  if (nodes.has(rootIssueId)) visit(rootIssueId);
  return cycles;
}

/**
 * A GitHub issue as a direct Dependency: Done only when closed as completed. Its index key needs its repository's id; without it the issue
 * may still be a Factory Ticket whose cycle is open, so its status is unknown rather than an external Done.
 */
const dependencyOf = ({ repositoryId, issueId, ...node }: DependencyNode): ObservedDependency => ({
  ticket: repositoryId === null ? null : ticketKey({ repositoryId, issueId }),
  url: node.url,
  label: `#${node.number}`,
  done: repositoryId === null ? null : node.state === 'closed' && node.stateReason === 'completed',
});

/** An edge to an issue that was not read: the graph is incomplete. */
const unreadTargets = (all: readonly DependencyNode[], nodes: ReadonlyMap<number, DependencyNode>): DependencyObservationProblem[] =>
  all.flatMap(node =>
    (node.blockedBy ?? [])
      .filter(target => !nodes.has(target))
      .map(() => ({
        code: 'DEPENDENCY_TARGET_UNREAD',
        cause: 'read' as const,
        nextStep: 'A native blocker edge points to an issue that was not read; the graph is incomplete.',
      })),
  );

/** A read's GitHub App installation and repository scope as the text the operator reads; no GitHub field crosses the observation. */
const accessOf = (principal: DependencyPrincipal): DependencyAccess => ({
  label: principal.repository,
  description:
    `GitHub App installation ${principal.installationId}, ${principal.role} repository (id ${principal.repositoryId ?? 'not read'}); ` +
    `token-free ${principal.purpose} grant: ${Object.entries(principal.permissions)
      .map(([name, level]) => `${name} ${level}`)
      .join(', ')}.`,
});

/**
 * The direct Dependencies of the graph's root, valid only with the WHOLE reachable graph: any read problem, an unread root or edge target
 * makes it incomplete, and a cycle anywhere is the developer's to remove; each is a problem of the observation.
 */
export function githubDependencyObservation(graph: DependencyGraphObservation): DependencyObservation {
  const nodes = new Map(graph.nodes.map(node => [node.issueId, node]));
  const problems: DependencyObservationProblem[] = graph.problems.map(({ issueId: _issueId, repository: _repository, ...problem }) => ({
    ...problem,
    cause: 'read',
  }));
  const root = nodes.get(graph.root.issueId);
  const rootRead = root?.access === 'read' && root.blockedBy !== null;
  if (!rootRead && !problems.length)
    problems.push({ code: 'DEPENDENCY_ROOT_UNREAD', cause: 'read', nextStep: 'The Ticket native blockers were not read; nothing is concluded.' });
  problems.push(...unreadTargets(graph.nodes, nodes));
  const incomplete = problems.length > 0;
  for (const path of cyclesOf(nodes, graph.root.issueId))
    problems.push({
      code: 'DEPENDENCY_CYCLE',
      cause: 'dependency-cycle',
      nextStep: `Native blocked_by relations form a cycle (${path.map(id => nodes.get(id)!.url).join(' -> ')}); remove one relation on GitHub.`,
    });
  const direct = rootRead ? root.blockedBy!.flatMap(id => (nodes.has(id) ? [dependencyOf(nodes.get(id)!)] : [])) : [];
  return {
    source: 'github-rest',
    observedAt: graph.observedAt,
    completeness: incomplete ? 'incomplete' : 'complete',
    dependencies: direct,
    problems,
    access: graph.principals.map(accessOf),
    limitations: graph.limitations,
  };
}

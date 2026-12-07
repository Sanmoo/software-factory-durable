// Pure rewrites of a recorded Dependency evaluation into its current record, for the storage migrations factory-storage-5-to-6 and
// factory-storage-6-to-7. No I/O.
import { ticketKey } from '../../contracts/index.js';
import type { DependencyAccess } from '../../contracts/index.js';
import type { DependencyEvaluation } from '../types.js';
import type { BlockerView, DependencyReason, StackBase } from './dependencies.js';

type Recorded = Record<string, unknown>;
/** The Work's own Ticket: a Jira Card's blockers were recorded by issue ID and key, on the Card's site. */
type WorkTicket = { tracker?: 'github' } | { tracker: 'jira'; siteId: string; url: string };
type GraphNode = { issueId: number; repositoryId: number | null; number: number; url: string; state: string; stateReason: string | null; direct: boolean };
type JiraBlocker = { issueId: string; key: string; statusCategory: string };

const statusUnknown = 'DEPENDENCY_STATUS_UNKNOWN';
const codeOf = (item: Recorded) => (item.reason as string | null) ?? (item.satisfied ? null : statusUnknown);
const judged = (item: Recorded) => ({
  classification: item.classification as BlockerView['classification'],
  work_id: item.work_id as string | null,
  satisfied: item.satisfied as boolean,
});

/** A GitHub node of the whole graph (no `label` yet), its reason not yet its code (`reason`), or a current Dependency. */
function blockerOf(item: Recorded): BlockerView {
  if ('label' in item) {
    if (!('reason' in item)) return item as BlockerView;
    const { reason: _reason, ...rest } = item;
    return { ...(rest as Omit<BlockerView, 'code'>), code: codeOf(item) };
  }
  const node = item as unknown as GraphNode;
  const known = node.repositoryId !== null;
  return {
    ticket: known ? ticketKey({ repositoryId: node.repositoryId!, issueId: node.issueId }) : null,
    url: node.url,
    label: `#${node.number}`,
    done: known ? node.state === 'closed' && node.stateReason === 'completed' : null,
    ...judged(item),
    code: codeOf(item),
  };
}

/** A Jira visible blocker, recorded with the Card's evaluation before it had Dependencies: only the Base it stacked over is own. */
function jiraBlockerOf(card: Extract<WorkTicket, { tracker: 'jira' }>, base: Recorded | undefined, blocker: JiraBlocker): BlockerView {
  const done = blocker.statusCategory === 'done';
  const own = base?.key === blocker.key;
  return {
    ticket: ticketKey({ tracker: 'jira', siteId: card.siteId, issueId: blocker.issueId }),
    url: `${new URL(card.url).origin}/browse/${blocker.key}`,
    label: blocker.key,
    done,
    classification: own ? 'own' : 'external',
    work_id: own ? (base.work_id as string) : null,
    satisfied: done,
    code: done ? null : 'JIRA_BLOCKER_NOT_DONE',
  };
}

/** A reason named its GitHub issue by ID and its Jira Card by URL; it names its Dependency by index key. */
function reasonOf(reason: Recorded, ticketOf: (reason: Recorded) => string | null | undefined): DependencyReason {
  const { issueId: _issueId, repository: _repository, stateReason: _stateReason, path: _path, ...rest } = reason;
  const ticket = 'ticket' in reason ? undefined : ticketOf(reason);
  return { ...(rest as DependencyReason), ...(ticket !== undefined ? { ticket } : {}) };
}

/** The Base by its label; one recorded before it, by its Card key or issue number. */
function baseOf(base: Recorded): StackBase {
  if ('label' in base) return base as StackBase;
  const { issueId: _issueId, number, key, ...rest } = base;
  return { ...(rest as Omit<StackBase, 'label'>), label: (key as string | undefined) ?? `#${number as number}` };
}

/**
 * A Dependency evaluation as the current release records it (idempotent). One recorded before the neutral observation carried the whole
 * GitHub graph (`cycles`, `shared`, indirect nodes) or a Jira Card's visible blockers apart (`jira`); its direct Dependencies, reasons and
 * Base become the current ones, named by index key and label, and what the current record no longer carries is dropped.
 */
export function currentDependencyEvaluation(recorded: Recorded, ticket: WorkTicket): DependencyEvaluation {
  const { cycles: _cycles, shared: _shared, jira, ...evaluation } = recorded;
  const base = evaluation.stackedOn as Recorded | undefined;
  const nodes = (evaluation.blockers as Recorded[]).filter(item => !('label' in item)) as unknown as GraphNode[];
  const visible = ((jira as { blockers?: JiraBlocker[] } | undefined)?.blockers ?? []).map(item =>
    jiraBlockerOf(ticket as Extract<WorkTicket, { tracker: 'jira' }>, base, item),
  );
  const blockers = [...(evaluation.blockers as Recorded[]).filter(item => item.direct !== false).map(blockerOf), ...visible];
  const ticketOf = (reason: Recorded) => {
    if (typeof reason.issueId === 'number') {
      const node = nodes.find(item => item.issueId === reason.issueId);
      return node && node.repositoryId !== null ? ticketKey({ repositoryId: node.repositoryId, issueId: node.issueId }) : undefined;
    }
    return visible.find(item => item.url === reason.url)?.ticket;
  };
  return {
    ...(evaluation as unknown as DependencyEvaluation),
    blockers,
    reasons: (evaluation.reasons as Recorded[]).map(reason => reasonOf(reason, ticketOf)),
    ...(base ? { stackedOn: baseOf(base) } : {}),
  };
}

/** `factory.work` v1 → v2 (factory-storage-5-to-6): its latest Dependency evaluation in the current record; nothing else changes. */
export function workOneToTwo<T extends { work?: unknown }>(value: T): T {
  const work = value.work as { ticket: WorkTicket; dependencies?: { latest: Recorded | null } | null } | null | undefined;
  const latest = work?.dependencies?.latest;
  if (!work || !latest) return value;
  return { ...value, work: { ...work, dependencies: { ...work.dependencies, latest: currentDependencyEvaluation(latest, work.ticket) } } };
}

/** A GitHub App installation/repository scope as a release before format 7 recorded it with the evaluation. */
type RecordedPrincipal = {
  installationId: number;
  repository: string;
  repositoryId: number | null;
  role: string;
  purpose: string;
  permissions: Record<string, string>;
};
/**
 * The text the GitHub adapter wrote for the same read when format 7 began, so a rewritten record reads like one written then. Frozen with
 * this migration on purpose: Control imports no adapter, and the adapter's wording may change later without rewriting stored records.
 */
const accessOf = (principal: RecordedPrincipal): DependencyAccess => ({
  label: principal.repository,
  description:
    `GitHub App installation ${principal.installationId}, ${principal.role} repository (id ${principal.repositoryId ?? 'not read'}); ` +
    `token-free ${principal.purpose} grant: ${Object.entries(principal.permissions)
      .map(([name, level]) => `${name} ${level}`)
      .join(', ')}.`,
});

/** `factory.work` v2 → v3 (factory-storage-6-to-7): GitHub's principals of its latest Dependency evaluation become neutral access text. */
export function workTwoToThree<T extends { work?: unknown }>(value: T): T {
  const work = value.work as { dependencies?: { latest: Recorded | null } | null } | null | undefined;
  const latest = work?.dependencies?.latest;
  if (!work || !latest || !('principals' in latest)) return value;
  const { principals, ...rest } = latest;
  const access = (principals as RecordedPrincipal[]).map(accessOf);
  return { ...value, work: { ...work, dependencies: { ...work.dependencies, latest: { ...rest, access } } } };
}

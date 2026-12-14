// Pure rule of an open Work the Factory definition in force no longer serves, by its repository or by the Ticket source it was admitted from:
// the Impediment the Operator resolves, its lift, and the next step that names the two exits. No I/O, clock or storage: the caller passes what
// the definition in force serves and the instant.
import type { Impediment, TicketSource, WorkView } from '../types.js';
import { hasImpediment } from './cycles.js';
import { impediment } from './impediment-owner.js';

/** The stable code of that Impediment when the Work's repository left: whoever reads it knows why the Work is stopped, whatever its next step. */
export const repositoryRemovedImpediment = 'REPOSITORY_REMOVED_FROM_DEFINITION';
/** The same, when the Ticket source the Work was admitted from left while its repository stayed. */
export const ticketSourceRemovedImpediment = 'TICKET_SOURCE_REMOVED_FROM_DEFINITION';

/**
 * What the Factory definition in force serves the Works through: the repositories it makes executable and the Ticket sources it lists. An open
 * Work whose own two are not here carries the Operator's Impediment, and none of it is read or written while it lasts.
 */
export type ServedByDefinition = { repositories: readonly string[]; ticketSources: readonly TicketSource[] };

/** What both removals share: what the Impediment means meanwhile, the exit that lifts it and the installation's exit. */
const removalNextStep = (cause: string, restore: string, workId: string) =>
  `${cause}: nothing is dispatched for this Work and nothing of it is read or written while it lasts. ` +
  `${restore} and the next polling cycle lifts this Impediment; the Discovery that follows recovers the Work. ` +
  `Or end the Work on this installation with \`factory cancel ${workId}\`.`;

/** The two exits of the repository Impediment, and what it means meanwhile: no dispatch, and no read or write of the Work anywhere. */
export function removedRepositoryNextStep(repository: string, workId: string) {
  return removalNextStep(
    `\`${repository}\` is not an executable repository of the Factory definition in force (a repository moved to \`dependencyRepositories\` ` +
      'counts as removed)',
    'Put the repository back under `repositories` of the definition',
    workId,
  );
}

/** The two exits of the Ticket source Impediment, and what it means meanwhile. */
export function removedTicketSourceNextStep(source: string, workId: string) {
  return removalNextStep(
    `\`${source}\` is not one of the \`ticketSources\` of the Factory definition in force`,
    'Put the source back under `ticketSources` of the definition',
    workId,
  );
}

/** What one pass of the definition in force changes on one Work: the Impediments it records, the ones it lifts, and both as history. */
export type DefinitionRemovalChange = {
  add: Impediment[];
  remove: string[];
  events: { event: 'repository-removed' | 'repository-restored' | 'ticket-source-removed' | 'ticket-source-restored'; detail: string }[];
};

/** One way the definition in force can stop serving a Work: its code, whether it is gone now, its next step and its name in the message. */
type Cause = {
  code: typeof repositoryRemovedImpediment | typeof ticketSourceRemovedImpediment;
  removed: boolean;
  nextStep: string;
  detail: string;
  removedEvent: 'repository-removed' | 'ticket-source-removed';
  restoredEvent: 'repository-restored' | 'ticket-source-restored';
};

/** Whether the Work carries either Impediment: what no read and no write of it is done while it lasts. */
export const definitionRemovalImpeded = (work: Pick<WorkView, 'impediments'>): boolean =>
  hasImpediment(work, repositoryRemovedImpediment) || hasImpediment(work, ticketSourceRemovedImpediment);

/** A Work as this rule reads it: what it was admitted from — its destination repository and its Ticket source — and the cycle it is in. */
type Work = Pick<WorkView, 'work_id' | 'result' | 'repository' | 'ticket' | 'authorization'>;

/** The Jira project the Work recorded at admission; null for a GitHub Work, and for a Card admitted before the project was recorded. */
const jiraProjectOf = (work: Pick<WorkView, 'ticket' | 'authorization'>): string | null =>
  work.ticket.tracker === 'jira' && work.authorization.source === 'jira-rest' ? work.authorization.basis.projectId : null;

/** The Work's Ticket source as the definition in force must still list it; null when the Work records too little to compare (never invented). */
const ticketSourceName = (work: Pick<WorkView, 'ticket' | 'authorization'>): string | null => {
  const ticket = work.ticket;
  if (ticket.tracker !== 'jira') return ticket.repository;
  const projectId = jiraProjectOf(work);
  return projectId === null ? null : `project ${projectId} of the site ${ticket.siteId}`;
};

/** A repository name and a source's repository are compared ignoring their case, as every other read of the definition does. */
const named = (repository: string, names: readonly string[]) => names.some(item => item.toLowerCase() === repository.toLowerCase());

/** Whether the definition in force still lists the Work's Ticket source: the repository of a GitHub Ticket, or the project of a Jira Card. */
const ticketSourceListed = (work: Pick<WorkView, 'ticket' | 'authorization'>, ticketSources: readonly TicketSource[]): boolean => {
  const ticket = work.ticket;
  if (ticket.tracker !== 'jira') return ticketSources.some(source => source.tracker === 'github' && named(ticket.repository, [source.repository]));
  const projectId = jiraProjectOf(work);
  return projectId === null || ticketSources.some(source => source.tracker === 'jira' && source.siteId === ticket.siteId && source.projectId === projectId);
};

/**
 * The ways one pass of the definition in force stops serving a Work: its repository, and the Ticket source it was admitted from. A GitHub Work
 * whose repository left lost its source with it, and one Impediment says so; a Jira Work loses the two independently.
 */
function causes(work: Work, servedBy: ServedByDefinition): Cause[] {
  const open = work.result === 'open';
  const repository = work.repository.repository;
  const executable = named(repository, servedBy.repositories);
  const list: Cause[] = [
    {
      code: repositoryRemovedImpediment,
      removed: open && !executable,
      nextStep: removedRepositoryNextStep(repository, work.work_id),
      detail: repository,
      removedEvent: 'repository-removed',
      restoredEvent: 'repository-restored',
    },
  ];
  const source = ticketSourceName(work);
  const lostWithTheRepository = work.ticket.tracker !== 'jira' && !executable;
  if (source === null || lostWithTheRepository) return list;
  return [
    ...list,
    {
      code: ticketSourceRemovedImpediment,
      removed: open && !ticketSourceListed(work, servedBy.ticketSources),
      nextStep: removedTicketSourceNextStep(source, work.work_id),
      detail: source,
      removedEvent: 'ticket-source-removed',
      restoredEvent: 'ticket-source-restored',
    },
  ];
}

/**
 * What one pass of the definition in force changes on one Work, or null when it leaves the Work as it is: an open Work the definition no longer
 * serves gets the Impediment of that cause, and a Work holding it gets it lifted once the place is served again or its cycle is no longer open.
 * Nothing else of the Work changes: no cancellation and no command reaches it.
 */
export function definitionRemovalChange(
  work: Work & Pick<WorkView, 'impediments'>,
  servedBy: ServedByDefinition & { at: string },
): DefinitionRemovalChange | null {
  const add: Impediment[] = [];
  const remove: string[] = [];
  const events: DefinitionRemovalChange['events'] = [];
  for (const cause of causes(work, servedBy)) {
    const holds = hasImpediment(work, cause.code);
    if (cause.removed && !holds) {
      add.push(impediment({ code: cause.code, scope: 'work', since: servedBy.at, nextStep: cause.nextStep }));
      events.push({ event: cause.removedEvent, detail: cause.detail });
    }
    if (!cause.removed && holds) {
      remove.push(cause.code);
      events.push({ event: cause.restoredEvent, detail: cause.detail });
    }
  }
  return add.length || remove.length ? { add, remove, events } : null;
}

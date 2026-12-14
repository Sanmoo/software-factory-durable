// Pure rule of a Work whose repository left the Factory definition in force: the Impediment the Operator resolves, its lift, and the next
// step that names the two exits. No I/O, clock or storage: the caller passes the repositories the definition in force makes executable and
// the instant.
import type { Impediment, WorkView } from '../types.js';
import { hasImpediment } from './cycles.js';
import { impediment } from './impediment-owner.js';

/** The stable code of that Impediment: whoever reads it knows why the Work is stopped, whatever the text of its next step. */
export const repositoryRemovedImpediment = 'REPOSITORY_REMOVED_FROM_DEFINITION';

/** The two exits of the Impediment, and what it means meanwhile: no dispatch, no read and no write of that repository. */
export function removedRepositoryNextStep(repository: string, workId: string) {
  return (
    `\`${repository}\` is not an executable repository of the Factory definition in force (a repository moved to \`dependencyRepositories\` ` +
    'counts as removed): nothing is dispatched for this Work and the Factory neither reads nor writes in that repository while it lasts. ' +
    'Put the repository back under `repositories` of the definition and the next polling cycle lifts this Impediment; the Discovery that ' +
    `follows recovers the Work. Or end the Work on this installation with \`factory cancel ${workId}\`.`
  );
}

/**
 * Whether the Work carries that Impediment: nothing of its Ticket and nothing of its own pull request — both in that repository — is read or
 * written for it while it lasts.
 */
export const repositoryRemovalImpeded = (work: Pick<WorkView, 'impediments'>): boolean => hasImpediment(work, repositoryRemovedImpediment);

/** What one pass of the definition in force changes on one Work. */
export type RepositoryRemovalChange = { kind: 'added'; impediment: Impediment } | { kind: 'lifted'; remove: string[] } | { kind: 'none' };

/** A repository name is the one the configuration gives; the comparison ignores its case, as every other read of the definition does. */
const executable = (repository: string, repositories: readonly string[]) => repositories.some(item => item.toLowerCase() === repository.toLowerCase());

/**
 * An open Work of a repository the definition in force no longer makes executable gets the Impediment; a Work holding it gets it lifted once
 * the repository is executable again, or its cycle is no longer open (its exit was taken meanwhile). Nothing else of the Work changes.
 */
export function repositoryRemovalChange(
  work: Pick<WorkView, 'work_id' | 'result' | 'repository' | 'impediments'>,
  input: { executableRepositories: readonly string[]; at: string },
): RepositoryRemovalChange {
  const holds = hasImpediment(work, repositoryRemovedImpediment);
  const removed = work.result === 'open' && !executable(work.repository.repository, input.executableRepositories);
  if (!removed) return holds ? { kind: 'lifted', remove: [repositoryRemovedImpediment] } : { kind: 'none' };
  if (holds) return { kind: 'none' };
  return {
    kind: 'added',
    impediment: impediment({
      code: repositoryRemovedImpediment,
      scope: 'work',
      since: input.at,
      nextStep: removedRepositoryNextStep(work.repository.repository, work.work_id),
    }),
  };
}

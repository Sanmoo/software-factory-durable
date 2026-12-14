// The delivery read of a Work's KNOWN own pull request, shared by every pass that needs its merge facts: which repository configuration reads
// it, the ref the read takes, and one read whose failure or non-conclusion concludes nothing (never a merge, a closure or their absence).
import type { CodeRepository, OwnPullRequestObservation } from '../../code-repository/index.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import type { ConfiguredRepository } from '../types.js';
import type { WorkRecord } from './work-record.js';

/** The Work's own pull request, the repository configuration its delivery read takes and the trunk Control recorded for it. */
export type OwnMergeTarget = {
  repositoryId: number;
  scope: ConfiguredRepository;
  /** Control's record of the Work's trunk: the same branch its delivery is judged against, never the configuration read now. */
  trunk: string;
  pullRequest: { number: number; pullRequestId: number; nodeId: string };
};

/** The repository configuration of a Work, by the configured name: a Work of a repository nobody configured is read nowhere. */
export const configuredRepositoryOf = (work: Pick<WorkRecord, 'repository'>, repositories: readonly ConfiguredRepository[]): ConfiguredRepository | undefined =>
  repositories.find(item => item.repository.toLowerCase() === work.repository.repository.toLowerCase());

/** The ref of the Work's own pull request in the repository configured for it; null when it has no own pull request or no configuration. */
export function ownMergeTarget(work: Pick<WorkRecord, 'publication' | 'repository'>, repositories: readonly ConfiguredRepository[]): OwnMergeTarget | null {
  const own = ownPullRequestOf(work);
  const scope = configuredRepositoryOf(work, repositories);
  if (!own || !scope) return null;
  return {
    repositoryId: work.repository.repositoryId,
    scope,
    trunk: work.repository.base,
    pullRequest: { number: own.number, pullRequestId: own.pullRequestId, nodeId: own.nodeId },
  };
}

/** One read of that own pull request: null when the delivery read is not composed or the read did not conclude. */
export async function readOwnMergeOf(repository: CodeRepository, target: OwnMergeTarget): Promise<OwnPullRequestObservation | null> {
  const read = repository.readOwnMerge;
  if (!read) return null;
  return read({ repo: target.scope, repositoryId: target.repositoryId, ...target.pullRequest, trunk: target.trunk }).catch(() => null);
}

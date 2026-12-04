import type { GitHubScope } from '../../contracts/index.js';
import type { AccessDependencies } from '../types.js';
import { baseMergeCandidate, baseMergeQuery, baseMergeReasons, type BaseMergeFacts } from '../rules/base-merge.js';
import { adoptBaseMerge } from './publication.js';
import type { WorkRecord } from './admission.js';
import type { Session } from './store.js';

/**
 * #391: when the observed own pull request of a Stacked Work looks like GitHub's rebase after its Base's merge, reads the signals and adopts
 * it if every one holds. Null: not such a case (nothing read); `refused`: a signal is missing, and today's rule applies to the change.
 */
export async function observeBaseMerge(input: {
  session: Session;
  repository: AccessDependencies['repository'];
  repo: GitHubScope;
  work: WorkRecord;
  works: readonly WorkRecord[];
  pull: Parameters<typeof baseMergeCandidate>[2];
}): Promise<{ outcome: 'adopted' } | { outcome: 'refused'; reasons: string[] } | null> {
  const adoption = baseMergeCandidate(input.work, input.works, input.pull);
  if (!adoption || !input.repository.readBaseMerge) return null;
  const baseHead = input.works.find(item => item.work_id === adoption.base)!.delivery!.merge!.headSha;
  const facts: BaseMergeFacts = await input.repository
    .readBaseMerge(input.repo, baseMergeQuery(adoption, input.work.publication!.pullRequest!.number, baseHead))
    .catch(() => ({ kind: 'unavailable' as const, code: 'BASE_MERGE_READ_FAILED' }));
  const reasons = baseMergeReasons(adoption, facts);
  if (reasons.length) return { outcome: 'refused', reasons };
  return (await adoptBaseMerge(input.session, input.work.work_id, adoption)) === 'adopted'
    ? { outcome: 'adopted' }
    : { outcome: 'refused', reasons: ['STALE'] };
}

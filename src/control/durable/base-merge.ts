import type { GitHubScope } from '../../contracts/index.js';
import type { MergeCommitOrigin } from '../../code-repository/index.js';
import type { AccessDependencies, ConfiguredRepository } from '../types.js';
import {
  baseMergeCandidate,
  baseMergeCommitUnreadStep,
  baseMergeQuery,
  baseMergeReasons,
  sameBaseMergeCommitUnread,
  unreadBaseMerges,
  type BaseMergeFacts,
  type DeliveredBaseUnread,
} from '../rules/base-merge.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { adoptBaseMerge } from './publication.js';
import { recordMergeCommitCompleted } from './delivery.js';
import { guardedChange, openCurrentWork, workExists, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

export type BaseMergeInput = {
  session: Session;
  repository: AccessDependencies['repository'];
  repo: GitHubScope;
  work: WorkRecord;
  works: readonly WorkRecord[];
  pull: Parameters<typeof baseMergeCandidate>[2];
};

/**
 * When the observed own pull request of a Stacked Work looks like GitHub's rebase after its Base's merge, reads the signals and adopts it
 * if every one holds. Null: not such a case (nothing read); `refused`: a signal is missing, and the rule for a person's change applies.
 */
export async function observeBaseMerge(input: BaseMergeInput): Promise<{ outcome: 'adopted' } | { outcome: 'refused'; reasons: string[] } | null> {
  const adoption = baseMergeCandidate(input.work, input.works, input.pull);
  if (!adoption || !input.repository.readBaseMerge) return null;
  const facts: BaseMergeFacts = await input.repository
    .readBaseMerge(input.repo, baseMergeQuery(adoption, input.work.publication!.pullRequest!.number))
    .catch(() => ({ kind: 'unavailable' as const, code: 'BASE_MERGE_READ_FAILED' }));
  const reasons = baseMergeReasons(adoption, facts);
  if (reasons.length) return { outcome: 'refused', reasons };
  const adopted = await adoptBaseMerge(input.session, input.work.work_id, adoption);
  return adopted === 'adopted' ? { outcome: 'adopted' } : { outcome: 'refused', reasons: ['STALE'] };
}

export type BaseCompletion = {
  session: Session;
  access: Pick<AccessDependencies, 'repository' | 'repositories'>;
  works: readonly WorkRecord[];
  /** How many deliveries this pass reads (each one GitHub request); the rest wait for a later pass. */
  limit: number;
};

/**
 * The merge commit of a Base whose merge was recorded without it (the API version in use no longer sends it on the pull request), completed
 * on demand: the deliveries an open Stacked Work of `works` depends on are read again on their own pull request and the commit a read brings
 * is recorded on the Base, with its origin and an event in the Base's history. A delivery no open Stacked Work depends on is never read; the
 * CodeRepository contract gains no operation (it is the delivery read it already has). Returns how many commits were completed.
 */
export async function completeBaseMerges(input: BaseCompletion): Promise<number> {
  const read = input.access.repository.readOwnMerge;
  if (!read) return 0;
  let completed = 0;
  for (const base of unreadBaseMerges(input.works).slice(0, input.limit)) if (await completeBase(input, read, base)) completed++;
  return completed;
}

/**
 * The merge commit a read of `base`'s own pull request reports, with its origin and what GitHub sent: null when the read did not conclude or
 * did not bring the commit (the delivery stays as it is and the next pass reads it again).
 */
async function readMergeCommit(
  input: BaseCompletion,
  read: NonNullable<AccessDependencies['repository']['readOwnMerge']>,
  base: WorkRecord,
  scope: ConfiguredRepository,
): Promise<{ number: number; commit: string; origin: MergeCommitOrigin | null; reported: 'value' | 'null' | 'absent' } | null> {
  const own = ownPullRequestOf(base);
  if (!own) return null;
  const observation = await read
    .call(input.access.repository, {
      repo: scope,
      repositoryId: base.repository.repositoryId,
      number: own.number,
      pullRequestId: own.pullRequestId,
      nodeId: own.nodeId,
    })
    .catch(() => null);
  const pull = observation?.kind === 'observed' ? observation.pullRequest : null;
  if (!pull?.merged || !pull.mergeCommitSha) return null;
  return { number: pull.number, commit: pull.mergeCommitSha, origin: pull.mergeCommitOrigin, reported: pull.reported.mergeCommitSha };
}

/** One read of the Delivered Base's own pull request, recording the merge commit it brings: whether it completed the delivery. */
async function completeBase(input: BaseCompletion, read: NonNullable<AccessDependencies['repository']['readOwnMerge']>, base: WorkRecord): Promise<boolean> {
  const scope = input.access.repositories.find(item => item.repository.toLowerCase() === base.repository.repository.toLowerCase());
  if (!scope) return false;
  const found = await readMergeCommit(input, read, base, scope);
  if (!found) return false;
  const recorded = await recordMergeCommitCompleted(input.session, base.work_id, found);
  return recorded === 'completed';
}

/**
 * Records (or lifts) the wait of a Work whose publication targets the branch of a Delivered Base without a known merge commit: `status` shows
 * `BASE_MERGE_COMMIT_UNREAD` with the next step, and nothing is published nor activated against that branch meanwhile. `since` is kept while
 * the same wait lasts, so a repeated pass writes nothing.
 */
export async function recordBaseMergeWait(
  session: Session,
  work_id: string,
  unread: DeliveredBaseUnread | null,
): Promise<'waiting' | 'lifted' | 'unchanged' | 'stale'> {
  // A wait is only recorded on an open Work of its Ticket's current cycle; lifting one is safe on any Work that still exists (an ended
  // Work with a wait left behind would otherwise say it waits for something no rule of it waits for).
  return guardedChange(session, work_id, unread ? openCurrentWork : workExists, (work): 'waiting' | 'lifted' | 'unchanged' => {
    const current = work.baseMergeCommitUnread ?? null;
    if (!unread) {
      if (!current) return 'unchanged';
      work.baseMergeCommitUnread = null;
      return 'lifted';
    }
    if (sameBaseMergeCommitUnread(unread, current)) return 'unchanged';
    // The same Base and branch keep the instant the wait began; a next step that changed is rewritten.
    const continues = current !== null && current.base === unread.work_id && current.branch === unread.branch;
    work.baseMergeCommitUnread = {
      code: 'BASE_MERGE_COMMIT_UNREAD',
      base: unread.work_id,
      branch: unread.branch,
      since: continues ? current.since : new Date().toISOString(),
      nextStep: baseMergeCommitUnreadStep(unread.work_id, unread.branch),
    };
    return 'waiting';
  });
}

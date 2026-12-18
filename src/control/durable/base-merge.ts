import type { GitHubScope } from '../../contracts/index.js';
import type { AccessDependencies, MergeCommitCompletion, PublicationView } from '../types.js';
import {
  baseMergeCandidate,
  baseMergeCommitUnreadStep,
  baseMergeQuery,
  baseMergeReasons,
  publishedHead,
  retargetedOnly,
  sameBaseMergeCommitUnread,
  unreadBaseMerges,
  type BaseMergeAdoption,
  type BaseMergeFacts,
  type DeliveredBaseUnread,
} from '../rules/base-merge.js';
import { configuredRepositoryOf, ownMergeTarget, readOwnMergeOf } from './own-merge.js';
import { baseChangeImpediment, publicationHistory } from './publication.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { recordMergeCommitCompleted } from './delivery.js';
import { guardedChange, openCurrentWork, workExists, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

export type BaseMergeInput = {
  session: Session;
  repository: AccessDependencies['repository'];
  repo: GitHubScope;
  work: WorkRecord;
  works: readonly WorkRecord[];
  pull: Parameters<typeof baseMergeCandidate>[2] & { number: number };
  /** The Discovery recognized the pull request's head as the Factory's own (its rule of own heads); the checks never say it. */
  ownHead?: boolean;
};

/**
 * When the observed own pull request of a Stacked Work looks like GitHub's rebase or retarget after its Base's merge (or that retarget around
 * the Factory's own push), reads the signals and adopts it if every one holds. Null: not such a case (nothing read); `refused`: a signal is
 * missing, the reasons are in the Work's history (once per change of reasons), and the rule for a person's change applies.
 */
export async function observeBaseMerge(input: BaseMergeInput): Promise<{ outcome: 'adopted' } | { outcome: 'refused'; reasons: string[] } | null> {
  const adoption = baseMergeCandidate(input.work, input.works, input.pull, input.ownHead === true);
  if (!adoption || !input.repository.readBaseMerge) return null;
  const facts: BaseMergeFacts = await input.repository
    .readBaseMerge(input.repo, baseMergeQuery(adoption, input.pull.number))
    .catch(() => ({ kind: 'unavailable' as const, code: 'BASE_MERGE_READ_FAILED' }));
  const reasons = baseMergeReasons(adoption, facts);
  const adopted = reasons.length ? null : await adoptBaseMerge(input.session, input.work.work_id, adoption, input.pull.number);
  if (adopted === 'adopted') return { outcome: 'adopted' };
  const refused = adopted ? ['STALE'] : reasons;
  await recordRefusal(input.session, input.work.work_id, refused);
  return { outcome: 'refused', reasons: refused };
}

/** The reasons of the latest refusal the Work's history holds, as its detail; null when none was recorded. */
const lastRefusal = (work: WorkRecord) => {
  const last = work.history.findLast(item => item.event === refusedEvent);
  return last && 'detail' in last ? last.detail : null;
};
const refusedEvent = 'publication-base-merge-refused';
/** A refused adoption leaves its reasons in the Work's history, only when they changed since the latest refusal recorded there. */
async function recordRefusal(session: Session, work_id: string, reasons: readonly string[]): Promise<void> {
  const detail = reasons.join(',');
  await guardedChange(session, work_id, openCurrentWork, work => {
    if (lastRefusal(work) === detail.slice(0, 512)) return 'unchanged' as const;
    publicationHistory(work, refusedEvent, null, detail);
    return 'recorded' as const;
  });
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
  const completable = unreadBaseMerges(input.works)
    .slice(0, input.limit)
    .filter(base => configuredRepositoryOf(base, input.access.repositories) !== undefined);
  let completed = 0;
  for (const base of completable) if (await completeBase(input, base)) completed++;
  return completed;
}

/**
 * The merge commit a delivery read of `base`'s own pull request reports, with its origin and what GitHub sent: null when the read did not
 * conclude or did not bring the commit (the delivery stays as it is and the next pass reads it again).
 */
async function mergeCommitOf(input: BaseCompletion, base: WorkRecord): Promise<MergeCommitCompletion | null> {
  const target = ownMergeTarget(base, input.access.repositories);
  const observation = target ? await readOwnMergeOf(input.access.repository, target) : null;
  const pull = observation?.kind === 'observed' ? observation.pullRequest : null;
  if (!pull?.merged || !pull.mergeCommitSha) return null;
  return { number: pull.number, commit: pull.mergeCommitSha, origin: pull.mergeCommitOrigin, reported: pull.reported.mergeCommitSha };
}

/** One read of the Delivered Base's own pull request, recording the merge commit it brings: whether it completed the delivery. */
async function completeBase(input: BaseCompletion, base: WorkRecord): Promise<boolean> {
  const found = await mergeCommitOf(input, base);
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

/** The verified content moves to GitHub's rebased head; the head the Reviewers verified is kept. The Factory's own push moves nothing. */
function moveVerified(publication: PublicationView, adoption: BaseMergeAdoption) {
  const verified = publication.verified;
  if (verified?.head === adoption.from.head && !retargetedOnly(adoption) && !adoption.ownPush)
    publication.verified = { ...verified, head: adoption.to.head, basisHead: verified.basisHead ?? adoption.from.head };
}
/** A base change the discovery recorded is lifted: the next discovery re-reads with the trunk as the base. */
function liftBaseChange(work: WorkRecord, publication: PublicationView) {
  if (publication.state !== 'base-changed') return;
  publication.state = 'awaiting-discovery';
  publication.baseChange = null;
  work.impediments = work.impediments.filter(item => item.code !== baseChangeImpediment);
}
/** The delivery shows the own pull request it watches: on the adopted base, with the adopted head among its own heads. */
function followAdoption(work: WorkRecord) {
  const own = ownPullRequestOf(work);
  if (work.delivery && own) work.delivery.pullRequest = own;
}
/**
 * GitHub's rebase after the merge of the Base, verified by its signals, becomes the own pull request's branch and head, while that pull
 * request is still at the head and branch it replaces. The verified content moves with it (same patch, no new review round). Only
 * retargeted, or at the Factory's own push, the pull request keeps its head on the trunk, and the Repair onto the trunk follows.
 */
async function adoptBaseMerge(session: Session, work_id: string, adoption: BaseMergeAdoption, pullNumber: number): Promise<'adopted' | 'stale'> {
  return guardedChange(session, work_id, openCurrentWork, work => {
    const publication = work.publication;
    const pull = publication?.pullRequest;
    if (!publication || publishedHead(publication) !== adoption.from.head || publication.base !== adoption.from.branch) return 'stale' as const;
    if (pull && pull.number !== pullNumber) return 'stale' as const;
    const at = new Date().toISOString();
    publication.base = adoption.to.branch;
    // An own pull request without a link (the read after its creation failed) is linked by the next discovery, on the trunk, as any own pull request.
    if (pull) publication.pullRequest = { ...pull, base: adoption.to.branch, headSha: adoption.to.head };
    publication.linkedHeads = [...new Set([...(publication.linkedHeads ?? []), adoption.to.head])].slice(-20);
    moveVerified(publication, adoption);
    const own = adoption.ownPush ? { ownPush: true as const } : {};
    publication.baseMerge = { baseWork: adoption.baseWork, mergeCommit: adoption.mergeCommit, from: adoption.from, to: adoption.to, at, ...own };
    liftBaseChange(work, publication);
    publication.updatedAt = at;
    followAdoption(work);
    const { from, to } = adoption;
    publicationHistory(work, 'publication-base-merge-adopted', null, `#${pullNumber}:${from.branch}->${to.branch}:${from.head}->${to.head}`);
    return 'adopted' as const;
  });
}

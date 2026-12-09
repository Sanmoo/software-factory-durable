import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { workNoticeComment } from '../rules/jira-notices.js';
import { cancelledForSubIssues, noticesDue } from '../rules/notices.js';
import type { WorkNotice } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import { intendJiraComment, type JiraCommentEffect, type JiraCommentOwner, type JiraCommentState } from './jira-comments.js';
import type { Session } from './store.js';

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

/** Notices kept per Work: an Impediment told longer ago than the kept ones may be told again. */
const kept = 50;

/** What the Work owes now, before what it already told: a withdrawn Notice told nothing. */
const due = (work: WorkRecord, told = (work.notices ?? []).filter(item => item.publication.state !== 'withdrawn').map(item => item.key)) =>
  noticesDue({ ...work, told });
/** Whether the Work still owes a recorded Notice now, whatever it already told: one that is not withdraws before being sent. */
const owed = (work: WorkRecord, notice: WorkNotice) => due(work, []).some(item => item.key === notice.key);

/** A Work that may owe a Notice (one in its cycle, or an ended one its label did not restart); the rule decides which. */
export const mayOweNotices = (work: WorkRecord) =>
  work.result === 'open' || work.result === 'closed-unmerged' || Boolean(work.newCycleRefusal) || cancelledForSubIssues(work);

/**
 * Records, in ONE commit and before any effect, the intent of every Notice the Work owes as committed. Returns how many were recorded; a
 * polling cycle or a restart derives the same identities and records nothing new.
 */
export async function recordNotices(
  session: Session,
  work_id: string,
  /** In the same commit, what the recorded Notices also intend (a Jira Card's comment). */
  intend?: (tx: Tx, work: WorkRecord, recorded: readonly WorkNotice[]) => Promise<void>,
): Promise<number> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    if (!work) return 0;
    const at = new Date().toISOString();
    const recorded: WorkNotice[] = due(work).map(notice => ({
      noticeId: randomUUID(),
      ...notice,
      recordedAt: at,
      publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
    }));
    if (recorded.length) {
      work.notices = [...(work.notices ?? []), ...recorded].slice(-kept);
      await intend?.(tx, work, recorded);
    }
    return recorded.length;
  }, BACKGROUND_CONTEXT);
}

/**
 * The Notices of Jira Works, by the same rule as GitHub's: each one owed is recorded on the Work and, in the same commit, intended as a
 * recoverable comment on its origin Card, published by the Jira comment desk pass that follows.
 */
export async function prepareJiraNotices(session: Session, readWorks: () => Promise<WorkRecord[]>) {
  for (const work of await readWorks()) {
    if (!mayOweNotices(work) || work.ticket.tracker !== 'jira') continue;
    await recordNotices(session, work.work_id, async (tx, current, recorded) => {
      if (current.ticket.tracker !== 'jira') return;
      // A Notice told on the pull request is a GitHub comment, published with the GitHub Notices.
      for (const notice of recorded.filter(item => !item.onPullRequest))
        await intendJiraComment(tx, {
          destination: current.ticket,
          purpose: { kind: 'notice', workId: current.work_id, noticeId: notice.noticeId },
          refPrefix: 'A',
          sequenced: true,
          content: ref => workNoticeComment({ ref, body: notice.body }),
        });
    });
  }
}

/** The Jira comment's state as the Work's Notice (or Claim) shows it. */
export const mirrored: Record<JiraCommentState, WorkNotice['publication']['state']> = {
  intended: 'intended',
  attempting: 'attempting',
  unknown: 'ambiguous',
  pending: 'ambiguous',
  failed: 'failed',
  published: 'published',
  withdrawn: 'withdrawn',
};

/**
 * A Jira comment owner that mirrors its effect on one publication of a Work: `target` finds it (null when it is gone), posted while it is
 * still owed, withdrawn otherwise, and the comment's state copied onto it.
 */
export function mirroringOwner<P extends { state: string; code: string | null; updatedAt: string }>(
  target: (tx: Tx, effect: JiraCommentEffect) => Promise<{ publication: P; owed: () => boolean } | null>,
  stateOf: (effect: JiraCommentEffect) => P['state'] = effect => mirrored[effect.state],
): JiraCommentOwner {
  return {
    async wanted(tx, effect) {
      return (await target(tx, effect))?.owed() ? 'post' : 'withdraw';
    },
    async withdrawn(tx, effect) {
      const found = await target(tx, effect);
      if (found) Object.assign(found.publication, { state: 'withdrawn', updatedAt: effect.updatedAt });
    },
    async observed(tx, effect) {
      const found = await target(tx, effect);
      if (found) Object.assign(found.publication, { state: stateOf(effect), code: effect.diagnostic?.code ?? null, updatedAt: effect.updatedAt });
    },
  };
}

/**
 * Owner of the Notices on Jira Cards: posted while the Work still owes it (as GitHub's, re-read before the attempt), withdrawn otherwise; its
 * state is mirrored on the Work's Notice, and a withdrawn one told nothing.
 */
export const jiraNoticeOwner = (): JiraCommentOwner =>
  mirroringOwner(async (tx, effect) => {
    if (effect.purpose.kind !== 'notice') return null;
    const { noticeId } = effect.purpose;
    const work: WorkRecord | null = (await tx.doc(works, effect.purpose.workId, null)).work;
    const notice = work?.notices?.find(item => item.noticeId === noticeId);
    return work && notice ? { publication: notice.publication, owed: () => owed(work, notice) } : null;
  });

/**
 * The publication transitions of a Notice, as the replies'. Before the attempt the Work is read again: a Notice whose Impediment left, or
 * whose Work ended, is `withdrawn` and never sent.
 */
export async function recordNoticePublication(session: Session, work_id: string, noticeId: string, update: ReplyUpdate): Promise<string> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    const notice = work?.notices?.find(item => item.noticeId === noticeId);
    if (!work || !notice) return 'stale';
    const at = new Date().toISOString();
    const sendable = notice.publication.state === 'intended' || notice.publication.state === 'failed';
    if (update.kind === 'begin' && sendable && !owed(work, notice)) {
      Object.assign(notice.publication, { state: 'withdrawn', updatedAt: at });
      return 'withdrawn';
    }
    return commentTransition(notice.publication, update, at);
  }, BACKGROUND_CONTEXT);
}

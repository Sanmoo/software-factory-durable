import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { noticesDue } from '../rules/notices.js';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import type { Session } from './store.js';

/** Notices kept per Work: an Impediment told longer ago than the kept ones may be told again. */
const kept = 50;

/** What the Work owes now, before what it already told: a withdrawn Notice told nothing. */
const due = (
  work: WorkRecord,
  missingCapabilities: readonly string[],
  told = (work.notices ?? []).filter(item => item.publication.state !== 'withdrawn').map(item => item.key),
) => noticesDue({ ...work, missingCapabilities, told });

/**
 * Records, in ONE commit and before any effect, the intent of every Notice the Work owes as committed. Returns how many were recorded; a
 * polling cycle or a restart derives the same identities and records nothing new.
 */
export async function recordNotices(session: Session, work_id: string, missingCapabilities: readonly string[]): Promise<number> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    if (!work) return 0;
    const at = new Date().toISOString();
    const recorded = due(work, missingCapabilities).map(notice => ({
      noticeId: randomUUID(),
      ...notice,
      recordedAt: at,
      publication: { effectId: randomUUID(), state: 'intended' as const, failures: 0, comment: null, code: null, updatedAt: at },
    }));
    if (recorded.length) work.notices = [...(work.notices ?? []), ...recorded].slice(-kept);
    return recorded.length;
  }, BACKGROUND_CONTEXT);
}

/**
 * The publication transitions of a Notice, as the replies'. Before the attempt the Work is read again: a Notice whose Impediment left, or
 * whose Work ended, is `withdrawn` and never sent.
 */
export async function recordNoticePublication(
  session: Session,
  work_id: string,
  noticeId: string,
  update: ReplyUpdate,
  missingCapabilities: readonly string[],
): Promise<string> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    const notice = work?.notices?.find(item => item.noticeId === noticeId);
    if (!work || !notice) return 'stale';
    const at = new Date().toISOString();
    const sendable = notice.publication.state === 'intended' || notice.publication.state === 'failed';
    if (update.kind === 'begin' && sendable && !due(work, missingCapabilities, []).some(item => item.key === notice.key)) {
      Object.assign(notice.publication, { state: 'withdrawn', updatedAt: at });
      return 'withdrawn';
    }
    return commentTransition(notice.publication, update, at);
  }, BACKGROUND_CONTEXT);
}

import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { cancelledForSubIssues, noticesDue } from '../rules/notices.js';
import type { WorkNotice } from '../types.js';
import { works, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

/** Notices kept per Work: an Impediment told longer ago than the kept ones may be told again. */
const kept = 50;

/** What the Work owes now, before what it already told: a withdrawn Notice told nothing. */
const due = (work: WorkRecord, told = (work.notices ?? []).filter(item => item.publication.state !== 'withdrawn').map(item => item.key)) =>
  noticesDue({ ...work, told });
/** Whether the Work still owes a recorded Notice now, whatever it already told: one that is not withdraws before being sent. */
export const noticeOwed = (work: WorkRecord, notice: WorkNotice) => due(work, []).some(item => item.key === notice.key);

/** A Work that may owe a Notice (one in its cycle, or an ended one its label did not restart); the rule decides which. */
export const mayOweNotices = (work: WorkRecord) =>
  work.result === 'open' || work.result === 'closed-unmerged' || Boolean(work.newCycleRefusal) || cancelledForSubIssues(work);

/**
 * Records, in ONE commit and before any effect, the intent of every Notice the Work owes as committed. Returns how many were recorded; a
 * polling cycle or a restart derives the same identities and records nothing new.
 */
export async function recordNotices(session: Session, work_id: string): Promise<number> {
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
    if (recorded.length) work.notices = [...(work.notices ?? []), ...recorded].slice(-kept);
    return recorded.length;
  }, BACKGROUND_CONTEXT);
}

import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { WorkNotice } from '../types.js';
import { impedimentOwner, noticeBody, noticesDue } from '../rules/notices.js';
import { works } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import type { Session } from './store.js';

/** Notices kept per Work: an Impediment occurrence older than the kept ones is never noticed again only while it stays among them. */
const kept = 50;

/**
 * Records, in ONE commit and before any effect, the intent of every Notice the Work owes as committed (`noticesDue`). Returns how many were
 * recorded; a polling cycle or a restart re-derives the same occurrences and records nothing new.
 */
export async function recordNotices(session: Session, work_id: string): Promise<number> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    if (!work) return 0;
    const at = new Date().toISOString();
    const executions = work.previousExecutions.length + (work.execution ? 1 : 0);
    const recorded: WorkNotice[] = [];
    for (const impediment of noticesDue(work)) {
      const owner = impedimentOwner(impediment);
      if (owner === 'none') continue;
      recorded.push({
        noticeId: randomUUID(),
        code: impediment.code,
        since: impediment.since ?? '',
        owner,
        body: noticeBody({ workId: work.work_id, impediment, owner, executions, pullRequest: work.pullRequest }),
        recordedAt: at,
        publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
      });
    }
    if (recorded.length) work.notices = [...(work.notices ?? []), ...recorded].slice(-kept);
    return recorded.length;
  }, BACKGROUND_CONTEXT);
}

/**
 * Notice publication transitions, as the replies' (`commentTransition`). The attempt re-checks the Work: a Notice whose Impediment left, or
 * whose Work is no longer open, is `withdrawn` and never sent.
 */
export async function recordNoticePublication(session: Session, work_id: string, noticeId: string, update: ReplyUpdate): Promise<string> {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    const notice = work?.notices?.find(item => item.noticeId === noticeId);
    if (!work || !notice) return 'stale';
    const at = new Date().toISOString();
    const present = work.impediments.some(item => item.code === notice.code && (item.since ?? '') === notice.since);
    if (update.kind === 'begin' && (notice.publication.state === 'intended' || notice.publication.state === 'failed') && (work.result !== 'open' || !present)) {
      Object.assign(notice.publication, { state: 'withdrawn', updatedAt: at });
      return 'withdrawn';
    }
    return commentTransition(notice.publication, update, at);
  }, BACKGROUND_CONTEXT);
}

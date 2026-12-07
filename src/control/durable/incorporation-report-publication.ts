import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import { reportHistory } from './incorporation-reports.js';
import type { JiraCommentEffect, JiraCommentOwner } from './jira-comments.js';
import { mirrored } from './notices.js';
import type { Session } from './store.js';

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

// The publication of the Incorporation reports the linking commit recorded: on GitHub by the comment desk, on a Card by the Jira desk.

/** The publication transitions of an Incorporation report, as a Notice's; its publication enters the Work history. */
export async function recordReportPublication(session: Session, work_id: string, reportId: string, update: ReplyUpdate): Promise<string> {
  return session.commit(async tx => {
    const work: WorkRecord | null = (await tx.doc(works, work_id, null)).work;
    const report = work?.incorporationReports?.find(item => item.reportId === reportId);
    if (!work || !report) return 'stale';
    const before = report.publication.state;
    const state = commentTransition(report.publication, update, new Date().toISOString());
    if (state === 'published' && before !== 'published')
      reportHistory(work, 'incorporation-report-published', report, report.publication.comment?.url ?? reportId);
    return state;
  }, BACKGROUND_CONTEXT);
}

/** The report a Jira comment effect publishes, with its Work; null for another purpose or a report no longer kept. */
async function reportOf(tx: Tx, effect: JiraCommentEffect) {
  if (effect.purpose.kind !== 'incorporation-report') return null;
  const { reportId } = effect.purpose;
  const work: WorkRecord | null = (await tx.doc(works, effect.purpose.workId, null)).work;
  const report = work?.incorporationReports?.find(item => item.reportId === reportId);
  return work && report ? { work, report } : null;
}
/** Owner of the Incorporation reports on Jira Cards: always posted (a report is never withdrawn), its state mirrored on the Work's report. */
export const jiraReportOwner: JiraCommentOwner = {
  wanted: async () => 'post',
  async observed(tx, effect) {
    const found = await reportOf(tx, effect);
    if (!found) return;
    const { work, report } = found;
    const before = report.publication.state;
    Object.assign(report.publication, { state: mirrored[effect.state], code: effect.diagnostic?.code ?? null, updatedAt: effect.updatedAt });
    if (report.publication.state === 'published' && before !== 'published')
      reportHistory(work, 'incorporation-report-published', report, effect.comment?.url ?? report.reportId);
  },
};

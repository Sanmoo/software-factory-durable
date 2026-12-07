import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { IncorporationReport } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import { commentTransition, type ReplyUpdate } from './feedback.js';
import { reportHistory } from './incorporation-reports.js';
import type { JiraCommentEffect, JiraCommentOwner } from './jira-comments.js';
import { mirrored } from './notices.js';
import type { Session } from './store.js';

// The publication of the Incorporation reports the linking commit recorded: on GitHub by the comment desk, on a Card by the Jira desk.

/** The Work's report `reportId`, with its Work; null when either is gone. */
function reportOf(work: WorkRecord | null, reportId: string) {
  const report = work?.incorporationReports?.find(item => item.reportId === reportId);
  return work && report ? { work, report } : null;
}
/** Inside a commit: one change of the report's publication; the first time it is published, the Work history records it with its URL. */
function changePublication(
  found: { work: WorkRecord; report: IncorporationReport },
  change: (publication: IncorporationReport['publication']) => void,
  /** Where the comment is, when the publication does not hold it (a Card's comment). */
  url?: string,
) {
  const { work, report } = found;
  const before = report.publication.state;
  change(report.publication);
  if (report.publication.state === 'published' && before !== 'published')
    reportHistory(work, 'incorporation-report-published', report, report.publication.comment?.url ?? url ?? report.reportId);
}

/** The publication transitions of an Incorporation report, as a Notice's; its publication enters the Work history. */
export async function recordReportPublication(session: Session, work_id: string, reportId: string, update: ReplyUpdate): Promise<string> {
  return session.commit(async tx => {
    const found = reportOf((await tx.doc(works, work_id, null)).work, reportId);
    if (!found) return 'stale';
    let state = 'stale';
    changePublication(found, publication => {
      state = commentTransition(publication, update, new Date().toISOString());
    });
    return state;
  }, BACKGROUND_CONTEXT);
}

/** Owner of the Incorporation reports on Jira Cards: always posted (a report is never withdrawn), its state mirrored on the Work's report. */
export const jiraReportOwner: JiraCommentOwner = {
  wanted: async () => 'post',
  async observed(tx, effect: JiraCommentEffect) {
    if (effect.purpose.kind !== 'incorporation-report') return;
    const found = reportOf((await tx.doc(works, effect.purpose.workId, null)).work, effect.purpose.reportId);
    if (!found) return;
    changePublication(
      found,
      publication =>
        Object.assign(publication, {
          state: mirrored[effect.state],
          code: effect.diagnostic?.code ?? null,
          updatedAt: effect.updatedAt,
        }),
      effect.comment?.url,
    );
  },
};

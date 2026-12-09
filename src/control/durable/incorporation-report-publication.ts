import type { IncorporationReport } from '../types.js';
import { works, type WorkRecord } from './admission.js';
import { reportHistory } from './incorporation-reports.js';
import type { JiraCommentEffect, JiraCommentOwner } from './jira-comments.js';
import { mirrored } from './notices.js';

// The publication of the Incorporation reports the linking commit recorded on a Card, by the Jira desk (on GitHub: the conversation seam).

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
          state: mirrored(effect),
          code: effect.diagnostic?.code ?? null,
          updatedAt: effect.updatedAt,
        }),
      effect.comment?.url,
    );
  },
};

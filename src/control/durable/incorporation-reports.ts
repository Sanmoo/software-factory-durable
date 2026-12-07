import { randomUUID } from 'node:crypto';
import type { IncorporationSummary } from '../../contracts/index.js';
import type { ReportTarget } from '../../issue-tracker/index.js';
import { incorporationReportBody, incorporationReportDestination } from '../rules/incorporation-report.js';
import { incorporationReportComment } from '../rules/jira-notices.js';
import type { ExecutionView, IncorporationReport, ReconciliationView } from '../types.js';
import type { WorkRecord } from './admission.js';
import { intendJiraComment } from './jira-comments.js';
import type { Session } from './store.js';

type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

/** Reports kept per Work, most recent last. */
const kept = 20;

export const reportHistory = (
  work: WorkRecord,
  event: 'incorporation-report-recorded' | 'incorporation-report-published',
  report: IncorporationReport,
  detail: string,
) => work.history.push({ at: new Date().toISOString(), event, origin: 'controller-publication', executionId: report.executionId, detail });

/** The summary the reconciliation's Builder declared with its latest handoff that carried one; null when it declared none. */
function declaredSummary(work: WorkRecord, executionId: string | null): IncorporationSummary | null {
  const executions: ExecutionView[] = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
  const rounds = executions.find(item => item.executionId === executionId)?.review?.rounds ?? [];
  return [...rounds].reverse().find(round => round.declarations?.incorporation)?.declarations?.incorporation ?? null;
}

/** The report of the human change `inForce` incorporated, as published at `publishedTip`: its commits, strategy and the Builder's summary. */
function newReport(work: WorkRecord, inForce: ReconciliationView, publishedTip: string): IncorporationReport {
  const divergence = work.publication?.divergences?.find(item => item.divergenceId === inForce.divergenceId);
  const comparison = divergence?.comparison.state === 'complete' ? divergence.comparison : null;
  const at = new Date().toISOString();
  return {
    reportId: randomUUID(),
    divergenceId: inForce.divergenceId,
    executionId: inForce.executionId,
    destination: incorporationReportDestination({ pullRequest: work.pullRequest ?? null }),
    publishedTip,
    body: incorporationReportBody({
      humanTip: inForce.authorizedRemote,
      publishedTip,
      commits: comparison?.commits ?? null,
      summary: declaredSummary(work, inForce.executionId),
    }),
    recordedAt: at,
    publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
  };
}

/**
 * Inside the commit that links the tip a reconciliation published (its reconciliation consumed): records ONCE the Incorporation report of
 * that human change, before any effect. A Jira Work without an own pull request also intends, in this commit, the comment on its Card.
 * A discard incorporated nothing and tells nothing.
 */
export async function intendIncorporationReport(tx: Tx, work: WorkRecord, inForce: ReconciliationView, publishedTip: string): Promise<void> {
  if (inForce.mode !== 'incorporate' || (work.incorporationReports ?? []).some(item => item.divergenceId === inForce.divergenceId)) return;
  const report = newReport(work, inForce, publishedTip);
  work.incorporationReports = [...(work.incorporationReports ?? []), report].slice(-kept);
  reportHistory(work, 'incorporation-report-recorded', report, `${report.reportId}:${report.destination.kind}`);
  if (report.destination.kind === 'ticket' && work.ticket.tracker === 'jira')
    await intendJiraComment(tx, {
      destination: work.ticket,
      purpose: { kind: 'incorporation-report', workId: work.work_id, reportId: report.reportId },
      refPrefix: 'I',
      sequenced: true,
      content: ref => incorporationReportComment({ ref, body: report.body }),
    });
}

/** Where the GitHub desk publishes the report: the own pull request, or a GitHub Ticket; null for a Card's (the Jira desk publishes it). */
export function githubReportTarget(work: WorkRecord, report: IncorporationReport): ReportTarget | null {
  const { destination } = report;
  if (destination.kind === 'pull-request')
    return { kind: 'pull-request', repository: work.repository.repository, repositoryId: work.repository.repositoryId, number: destination.number };
  return work.ticket.tracker === 'github' ? { kind: 'ticket', ticket: work.ticket } : null;
}

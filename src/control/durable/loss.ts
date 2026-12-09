import type { Session } from './store.js';
import { guardedChange, readWork, type WorkPredicate, type WorkRecord } from './work-record.js';
import { confirmedAt, lossDetail, markerOf, recordLossOn } from '../rules/loss.js';
import { readOriginTip } from './origin-read.js';
import type { AccessDependencies, ExecutionView, LossRecord } from '../types.js';

/**
 * The boot is one the Execution lost: its environment ended by itself, or the Execution ended on that boot (a failure, a timeout, a stop)
 * and Control ended the boot with work the preservation check did not find on `origin`. The caller decides that it is a loss.
 */
const lostBoot =
  (loss: LossRecord): WorkPredicate =>
  work => {
    const known = [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].find(item => item.executionId === loss.executionId);
    return known !== undefined && (known.environmentEnd?.boot === loss.boot || (Boolean(known.end) && known.dispatch.boot === loss.boot));
  };

/**
 * V2-16/V2-17: builds and records the loss of the environment of `execution`. Both facts about `origin` are Control's own reads: the Work
 * branch tip (the last commit that survived) and the listing of the Work's loss marker refs. A marker ref is recorded for the substitute
 * to reuse; it never becomes the confirmed commit and never satisfies the preservation gate. Used by the dispatch (a boot it saw end or
 * ended itself) and by the boot reconciliation (a boot that ended with the controller down, which nobody could inspect).
 */
export async function recordLossFrom(
  deps: { session: Session; access: Pick<AccessDependencies, 'repositories' | 'repository'> },
  work: WorkRecord,
  execution: Pick<ExecutionView, 'executionId' | 'invocationId' | 'request'>,
  { environment, boot }: { environment: string | null; boot: string },
  observed: { reason: string | null; terminatedAt: string | null },
  executionMs: number | null,
  cause?: LossRecord['cause'],
): Promise<{ outcome: 'recorded' | 'stale'; marker: LossRecord['marker']['state'] }> {
  const branch = execution.request.branch;
  const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
  const origin = await readOriginTip(deps.access, work, branch);
  const read = !configured
    ? { state: 'unknown' as const, code: 'REPOSITORY_NOT_CONFIGURED' }
    : !deps.access.repository.readLostMarkers
      ? { state: 'unknown' as const, code: 'LOST_MARKER_READ_NOT_COMPOSED' }
      : await deps.access.repository
          .readLostMarkers({ repo: configured, repositoryId: work.repository.repositoryId, workId: work.work_id })
          .catch(() => ({ state: 'unknown' as const, code: 'LOST_MARKER_READ_FAILED' }));
  const current = (await readWork(deps.session, work.work_id)) ?? work;
  const loss: LossRecord = {
    at: new Date().toISOString(),
    executionId: execution.executionId,
    boot,
    environment,
    ...(cause ? { cause } : {}),
    reason: observed.reason?.slice(0, 512) ?? null,
    terminatedAt: observed.terminatedAt,
    confirmed: confirmedAt({ branch, origin, preservation: current.preservation ?? null }),
    consumption: { executionMs },
    session: { invocationId: execution.invocationId, disposition: 'conserved-as-evidence' as const },
    marker: markerOf({ workId: work.work_id, boot, read }),
  };
  // v2 ticket 12 (V2-17): the durable, visible record of the loss on the Work, written once per Execution and boot, with its history event,
  // after the end of the Execution was recorded.
  const outcome = await guardedChange(deps.session, work.work_id, lostBoot(loss), recorded => {
    if (recorded.losses?.some(item => item.executionId === loss.executionId && item.boot === loss.boot)) return 'recorded' as const;
    recorded.losses = recordLossOn(recorded.losses, loss);
    recorded.history.push({ at: loss.at, event: 'loss-recorded', origin: 'controller-dispatch', executionId: loss.executionId, detail: lossDetail(loss) });
    return 'recorded' as const;
  });
  return { outcome, marker: loss.marker.state };
}

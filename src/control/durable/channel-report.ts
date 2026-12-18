import type { Session } from './store.js';
import type { ChannelReport } from '../../contracts/index.js';
import { mergeEffects } from '../rules/channel-report.js';
import { guardedChange, workExists, type WorkRecord } from './work-record.js';

/**
 * v2 ticket 11 (V2-21): Control's durable record of what the sandbox reported about the tool channel of an Execution's boot. The
 * indeterminate effects go on the Execution they happened in (the package of a substitute session reads them from there). A channel that
 * could not be recovered leaves no impediment (Operator decision 6): the dispatch ends the Execution under that code, which is transient.
 * Idempotent: reading the same report again adds nothing.
 */
export async function recordChannelReport(session: Session, work_id: string, executionId: string, boot: string, report: ChannelReport) {
  if (report.indeterminateEffects.length === 0) return 'empty' as const;
  // The report may be of a previous Execution of the Work: its effects go on the Execution they happened in.
  const ofExecution = (work: WorkRecord) =>
    work.execution?.executionId === executionId ? work.execution : work.previousExecutions?.find(item => item.executionId === executionId);
  return guardedChange(
    session,
    work_id,
    work => Boolean(ofExecution(work)),
    work => {
      const execution = ofExecution(work)!;
      const recordedAt = new Date().toISOString();
      execution.indeterminateEffects = mergeEffects(execution.indeterminateEffects ?? [], report, { executionId, boot, recordedAt });
      return 'recorded' as const;
    },
  );
}

/**
 * Final review, standards 4: the sandbox's channel record of a boot could not be read (or its content not recorded). Never silent and
 * never "nothing happened": the fact is on the Work's history, once per Execution, boot and code, and the substitute's package says it.
 */
export async function recordChannelReportUnread(session: Session, work_id: string, executionId: string, boot: string, code: string) {
  return guardedChange(session, work_id, workExists, work => {
    const detail = `${boot}:${code}`.slice(0, 256);
    if (!work.history.some(item => item.event === 'channel-report-unread' && item.executionId === executionId && item.detail === detail)) {
      work.history.push({ at: new Date().toISOString(), event: 'channel-report-unread', origin: 'controller-dispatch', executionId, detail });
    }
    return 'recorded' as const;
  });
}

/**
 * The Builder session of an Execution a substitute inherits could not be read for its lost commits: the fact is on the Work's history,
 * once per Execution and code, and the substitute's package says the list is unknown.
 */
export async function recordLostSessionUnread(session: Session, work_id: string, executionId: string, detail: string) {
  return guardedChange(session, work_id, workExists, work => {
    const bounded = detail.slice(0, 256);
    if (!work.history.some(item => item.event === 'lost-session-unread' && item.executionId === executionId && item.detail === bounded)) {
      work.history.push({ at: new Date().toISOString(), event: 'lost-session-unread', origin: 'controller-dispatch', executionId, detail: bounded });
    }
    return 'recorded' as const;
  });
}

import { advance, durableChangeOf, type DurablePair, type ExecutionPhase, type PhaseStep, type RecordingEvent } from '../rules/execution-phases.js';
import type { ExecutionView } from '../types.js';
import { currentExecution, guardedChange, type WorkRecord } from './work-record.js';
import type { Session } from './store.js';

// The durable writer of the Execution phase machine. The caller delivers an event; the table of `control/rules` says which pair of the
// record (state, recorded phase) it writes, and nothing here chooses a transition. A caller never passes the pair: it passes the phase its
// machine is in and the event.

/** One event delivered to the writer, with the facts it records. */
export type PhaseEventWrite = {
  /** The phase the machine in memory delivers `event` from. */
  phase: ExecutionPhase;
  event: RecordingEvent;
  /** The Execution fields the event records, in the commit of the pair. */
  execution?: (execution: ExecutionView) => void;
  /** The Work facts the event settles, in the commit of the pair. */
  work?: (work: WorkRecord) => void;
};

export type PhaseEventRecord = { kind: 'recorded'; step: PhaseStep } | { kind: 'stale' };

/** The Work history entry each recording event leaves. */
const historyEvent: Record<RecordingEvent['kind'], Extract<WorkRecord['history'][number], { origin: 'controller-dispatch' }>['event']> = {
  prepared: 'execution-prepared',
  booted: 'execution-booted',
};

const pairOf = (execution: ExecutionView): DurablePair => ({ state: execution.state, phase: execution.dispatch.phase });

/**
 * The transition applied to the record inside a commit the caller already holds: the pair the table expects must be the record's own, which
 * then takes the destination pair at `at`. `stale` writes nothing: another process changed the record.
 */
export function applyPhaseTransition(execution: ExecutionView, transition: Pick<PhaseEventWrite, 'phase' | 'event'>, at: string): 'applied' | 'stale' {
  const change = durableChangeOf(transition.phase, transition.event);
  const pair = pairOf(execution);
  if (pair.state !== change.from.state || pair.phase !== change.from.phase) return 'stale';
  execution.state = change.to.state;
  execution.dispatch.phase = change.to.phase;
  execution.dispatch.updatedAt = at;
  return 'applied';
}

/**
 * The guarded commit of one event, for a caller outside Control's own commit: the Execution must still be the Work's current one and the
 * record must be in the pair the table expects. The pair, the event's fields, the Work facts and the history entry are one commit; a record
 * another process changed leaves `stale` and nothing written.
 */
export async function recordPhaseEvent(session: Session, work_id: string, executionId: string, write: PhaseEventWrite): Promise<PhaseEventRecord> {
  // An event the phase does not accept is a program error, refused before any commit.
  const step = advance(write.phase, write.event);
  const at = new Date().toISOString();
  const recorded = await guardedChange<PhaseEventRecord>(session, work_id, currentExecution(executionId), work => {
    const execution = work.execution!;
    if (applyPhaseTransition(execution, write, at) === 'stale') return { kind: 'stale' as const };
    write.execution?.(execution);
    write.work?.(work);
    work.history.push({ at, event: historyEvent[write.event.kind], origin: 'controller-dispatch', executionId });
    return { kind: 'recorded' as const, step };
  });
  return recorded === 'stale' ? { kind: 'stale' } : recorded;
}

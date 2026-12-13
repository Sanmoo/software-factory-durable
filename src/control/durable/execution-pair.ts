// The pair (state, recorded phase) the phase table declares, applied to the Execution record a commit the caller already holds: the
// transition of a phase event and every write that does not step the machine in memory, as the pure table of `control/rules` names them.
// It reads the pure table and nothing else, so the writer of the phase events and the Execution's own writers share it without either
// depending on the other.

import {
  durableChangeOf,
  durablePairAccepted,
  durablePairAfter,
  durableWriteOf,
  durableWriteRequired,
  type DurableChange,
  type DurableOnlyWrite,
  type DurablePair,
  type DurableWrite,
  type ExecutionPhase,
  type RecordingEvent,
} from '../rules/execution-phases.js';
import type { ExecutionView } from '../types.js';

/** The pair the record holds. */
const pairOf = (execution: ExecutionView): DurablePair => ({ state: execution.state, phase: execution.dispatch.phase });

/**
 * The pair change `event` applies to the record, or null when the record holds another pair: another process changed it, and nothing of it
 * is written.
 */
export function pairChangeOf(execution: ExecutionView, transition: { phase: ExecutionPhase; event: RecordingEvent }): DurableChange | null {
  const change = durableChangeOf(transition.phase, transition.event);
  return durablePairAccepted(change.from, pairOf(execution)) ? change : null;
}

/** The record leaves `change`, from the pair it holds, at `at`: the state, the recorded phase and the write stamp of the record. */
function takePair(execution: ExecutionView, change: DurableChange, pair: DurablePair, at: string) {
  const to = durablePairAfter(change, pair);
  execution.state = to.state;
  execution.dispatch.phase = to.phase;
  execution.dispatch.updatedAt = at;
}

/**
 * The transition applied to the record inside a commit the caller already holds: the pair the table expects must be the record's own, which
 * then takes the destination pair at `at`. `stale` writes nothing: another process changed the record.
 */
export function applyPhaseTransition(execution: ExecutionView, transition: { phase: ExecutionPhase; event: RecordingEvent }, at: string): 'applied' | 'stale' {
  const change = pairChangeOf(execution, transition);
  if (!change) return 'stale';
  takePair(execution, change, pairOf(execution), at);
  return 'applied';
}

/**
 * The write applied to the record inside a commit the caller already holds, from wherever the machine in memory is: the pair the table
 * declares must be the record's own, which then takes the destination pair at `at` — the hold and the release keep the phase the record
 * carries, which the caller copies to its own record afterwards. `stale` writes nothing: the table does not hold this record, which is what
 * another process changing it leaves.
 */
export function applyDurableWrite(execution: ExecutionView, write: DurableWrite, at: string): 'applied' | 'stale' {
  const pair = pairOf(execution);
  const change = durableWriteOf(write, pair);
  if (!change) return 'stale';
  takePair(execution, change, pair, at);
  return 'applied';
}

/**
 * The write of the cessation, the boot reconciliation or the Recovery applied to the record inside a commit the caller already holds: the pair
 * its row accepts must be the record's own, which then takes the destination pair — the recorded phase stays as it is where the row keeps it,
 * and the write stamp is not touched, since no phase in memory steps. A record outside every row of the write is a broken invariant, thrown
 * before the commit writes anything.
 */
export function applyDurableOnlyWrite(execution: ExecutionView, write: DurableOnlyWrite): void {
  const pair = pairOf(execution);
  const to = durablePairAfter(durableWriteRequired(write, pair), pair);
  execution.state = to.state;
  execution.dispatch.phase = to.phase;
}

/**
 * Whether the record is one the row of `write` accepts, read without writing it: a settlement that row already made leaves the record as it
 * is, and a write that only guards the phase in which it is valid asks the table for its guard here, without writing a pair.
 */
export const acceptsDurableWrite = (execution: ExecutionView, write: DurableWrite): boolean => durableWriteOf(write, pairOf(execution)) !== null;

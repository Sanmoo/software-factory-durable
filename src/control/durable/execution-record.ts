// The Execution record module owns the record a commit of the Execution already holds — its state, its recorded phase and its write
// stamp — and decides, from the pure table of `control/rules` and nothing else, whether a named write takes it. A write is a phase event,
// a durable write or a durable-only write. The phase writer, the Execution's own writers and the Recovery share this module without any of
// them depending on the other.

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

/** A phase write: the phase in memory its machine delivers the event from, and the recording event itself. */
export type PhaseWrite = { phase: ExecutionPhase; event: RecordingEvent };

/**
 * A named write to the Execution record: the phase events (a phase with its recording event), the durable writes and the durable-only
 * writes, as the pure table of `control/rules` names them.
 */
export type ExecutionRecordWrite = PhaseWrite | DurableWrite;

/** The durable-only writes, whose row a record is in: the kinds of the table's own `DurableOnlyWrite` union, exhaustively. */
const durableOnlyKinds: Record<DurableOnlyWrite['kind'], true> = {
  'cessation-release': true,
  'cessation-confirmed': true,
  'recovery-held': true,
  'recovery-released': true,
  'recovery-ended': true,
  'recovery-stopped': true,
};

const isDurableOnly = (write: DurableWrite): write is DurableOnlyWrite => write.kind in durableOnlyKinds;

/**
 * The row `named` takes in a record holding `pair`, and whether the write stamps the record: a phase event or a durable write whose row
 * the pair is not accepts nothing (null), while a durable-only write outside every row of the table is a broken invariant, thrown before
 * the commit writes anything.
 */
function tableRowOf(named: ExecutionRecordWrite, pair: DurablePair): { change: DurableChange; stamped: boolean } | null {
  if ('event' in named) {
    const change = durableChangeOf(named.phase, named.event);
    return durablePairAccepted(change.from, pair) ? { change, stamped: true } : null;
  }
  if (isDurableOnly(named)) return { change: durableWriteRequired(named, pair), stamped: false };
  const change = durableWriteOf(named, pair);
  return change ? { change, stamped: true } : null;
}

/**
 * Whether the record is one the row of `named` accepts, read without writing anything: a durable-only write outside every row answers
 * false here, where `write` throws.
 */
export function accepts(execution: ExecutionView, named: ExecutionRecordWrite): boolean {
  const pair = pairOf(execution);
  if ('event' in named) return durablePairAccepted(durableChangeOf(named.phase, named.event).from, pair);
  return durableWriteOf(named, pair) !== null;
}

/**
 * The write applied to the record inside a commit the caller already holds. `stale` writes nothing: the record is not in the pair the
 * row of a phase event or of a durable write accepts, which is what another process changing the record leaves. The table decides
 * whether the write stamp of the record changes: a phase event and a durable write stamp it at `at`, and a durable-only write leaves it
 * as it is, since no phase in memory steps.
 */
export function write(execution: ExecutionView, named: ExecutionRecordWrite, at: string): 'applied' | 'stale' {
  const pair = pairOf(execution);
  const row = tableRowOf(named, pair);
  if (!row) return 'stale';
  const to = durablePairAfter(row.change, pair);
  execution.state = to.state;
  execution.dispatch.phase = to.phase;
  if (row.stamped) execution.dispatch.updatedAt = at;
  return 'applied';
}

// The phase machine of ONE Execution: from the current phase and an event, the named transition, the next phase and the next
// action. Every phase change of the Execution goes through it; it holds no state, does no I/O and reads no clock.

import type { ExecutionView } from '../types.js';

/** The phases of an Execution. Their names are recorded: a failure in a phase is held as `<PHASE>_<code>` and an owner stop observes it. */
export type ExecutionPhase = 'prepare' | 'start' | 'revalidate' | 'credential' | 'activate' | 'started' | 'review' | 'swap' | 'publish' | 'completed' | 'stop';

/** Why the activity scope of the Execution was interrupted (the timeout unless something else is known). */
export type ExecutionInterruption = 'timeout' | 'delivered' | 'cancelled' | 'environment-ended';

export type PhaseEvent =
  | { kind: 'prepared' | 'booted' | 'revalidated' | 'session-refused' | 'activated' | 'reviewed' | 'boot-swap' | 'publishing' | 'published' | 'ended' }
  /** The working Builder returned control and nothing is published in its boot: the end of its work is recorded next. */
  | { kind: 'returned' }
  /** The credential was issued and confirmed: `resume` when the activation continues the session a previous Execution preserved. */
  | { kind: 'credential-confirmed'; resume: boolean }
  /** The Builder activation that does the work begins (again, after a swap): `review` when its proposals go through review rounds. */
  | { kind: 'working'; review: boolean }
  /** The owner stopped the controller: `activated` once the Host activated the Builder. */
  | { kind: 'owner-stop'; activated: boolean }
  | { kind: 'interrupted'; by: ExecutionInterruption }
  /** The record changed under the Execution: it ends with nothing recorded but the observation, `observed` when the preparation names it. */
  | { kind: 'stale'; observed?: EndObservation }
  /** Refused before the start: for `reasons` at the revalidation of the activation, or by the Sandbox at the preparation or the boot. */
  | { kind: 'refused'; reasons: string[] }
  | { kind: 'refused'; sandbox: SandboxRefusal }
  /** The recovery context is insufficient for the activation: `reasons` say what is missing. */
  | { kind: 'blocked'; reasons: string[] }
  /** What the preparation read on `origin` blocks the Work before any boot. */
  | { kind: 'blocked'; origin: OriginBlock }
  /** The credentials were withdrawn before the Builder was activated. */
  | { kind: 'withdrawn' }
  /** The start receipt of the Builder activation was not consumable: `receipt` says why. */
  | { kind: 'held'; receipt: 'already-confirmed' | 'conflict' | 'stale' }
  /**
   * The preservation gate, the boot swap or the preparation (a rewritten history followed through the queue, a Question about an absent
   * branch) already recorded the end: the conductor only ends, with the observation `observed` when the preparation names it.
   */
  | { kind: 'settled'; observed?: EndObservation }
  /** An unexpected error: held under the code of the phase, a proven non-start when no worker request can exist. */
  | { kind: 'failed'; code: string; provenNonStart: boolean };

/** The observation an end makes when its cause names it. */
export type EndObservation = { outcome: string; reasons: string[] };

/** What `origin` showed the preparation: the Base's branch is gone and the Base not merged, or the Work branch does not continue the confirmed commit. */
export type OriginBlock =
  { cause: 'base-absent'; branch: string; base: string } | { cause: 'divergent'; code: string; current: string | null; confirmed: string };

/** The Sandbox's refusal of a preparation or a boot, as it returned it. */
export type SandboxRefusal = { status: 'failure' | 'indeterminate'; code: string; detail?: string; boot?: string };

export type PhaseAction =
  | 'start-boot'
  | 'revalidate-activation'
  | 'issue-credential'
  | 'launch-new-session'
  | 'launch-preserved-session'
  | 'confirm-start'
  | 'review-handoffs'
  | 'await-completion'
  | 'swap-boot'
  | 'publish-in-boot'
  | 'end-execution'
  | 'stop-boot'
  /** The Factory's check of the workspace (and its Checkpoint) first, then the administrative stop of a requested activity. */
  | 'administrative-stop'
  /** No worker request exists: the stop releases the reservation without consumption. */
  | 'stop-before-activation'
  | 'end-cancelled'
  | 'end-delivered'
  | 'end-environment-ended'
  | 'end-by-timeout'
  | 'end-stale'
  /** Released before the start, or held while the cessation of the boot is not confirmed. */
  | 'end-refused'
  | 'end-blocked'
  | 'end-withdrawn'
  | 'end-held'
  | 'end-settled'
  /** The generic hold of an unexpected error. */
  | 'hold';

export type PhaseStep = { transition: string; phase: ExecutionPhase; action: PhaseAction };

/** The state of the Execution record, one of the five values it has always had. */
export type DurableState = ExecutionView['state'];
/** The phase the Execution record carries, one of the seven values it has always had. */
export type DurablePhase = ExecutionView['dispatch']['phase'];
/** The pair the record holds: its state and its recorded phase. */
export type DurablePair = { state: DurableState; phase: DurablePhase };
/**
 * One side of a durable change: the state, and the phase. `kept` is the phase the record already holds, which the hold and the release before
 * the start never change: in an origin it accepts whatever phase the record carries, and in a destination it leaves that same phase.
 */
export type DurableSide = { state: DurableState; phase: DurablePhase | 'kept' };
/** What a write does to the record: the pair it accepts there and the pair it leaves. */
export type DurableChange = { from: DurableSide; to: DurableSide };

/**
 * The events whose transition declares, for the record, the durable pair it expects and the one it leaves; the rest of the machine only
 * changes the phase in memory. A transition that keeps the pair (a refusal a preserved session falls back from) only guards it.
 */
export type RecordingEvent =
  | { kind: 'prepared' }
  | { kind: 'booted' }
  /** The credential was issued and confirmed: `resume` for a resumption of the session a previous Execution preserved. */
  | { kind: 'credential-confirmed'; resume: boolean }
  /** The start receipt of the working Builder was consumed: the Execution is started. */
  | { kind: 'activated' }
  /** The Workers refused the preserved session: the same activation opens a new one, in the pair it already holds. */
  | { kind: 'session-refused' };

/**
 * The writes of the cessation, the boot reconciliation and the Recovery: the same kind of write the table already declares, but one made
 * against the record being settled, so a record outside the pair its row accepts is a broken invariant rather than a record another process
 * changed: it is refused with `DURABLE_PAIR_UNEXPECTED`, never answered `stale`.
 */
export type DurableOnlyWrite =
  /** The release after the cessation of the live Execution: its ended record is stopped, whatever phase it carries. */
  | { kind: 'cessation-release' }
  /** The confirmed cessation the boot reconciliation shares with that release: the ended record is stopped and the Slot released. */
  | { kind: 'cessation-confirmed' }
  /** An unconfirmed cessation holds what may still act, in the phase the record carries. */
  | { kind: 'recovery-held' }
  /** The start was not proven: the reservation is released, in the phase the record carries. */
  | { kind: 'recovery-released' }
  /** The Recovery decides the end of an Execution it can no longer settle, in the phase the record carries. */
  | { kind: 'recovery-ended' }
  /** The end whose cessation the host confirmed is stopped: the phase records that nothing of it may still act. */
  | { kind: 'recovery-stopped' };

/**
 * The writes that record other data of the Execution and only verify the phase in which they are valid: they leave the pair they take, and the
 * row is the guard a caller asks the table for instead of comparing state and phase by hand. A record in another pair is the record another
 * process changed, and the data is not written.
 */
export type DurableGuardWrite =
  /** The grant of the activation, recorded in the pair the credential phase in memory stands for. */
  | { kind: 'credential-issuance' }
  /** A renewal of that grant: only while the record is the started pair the activity stands for. */
  | { kind: 'credential-renewal' }
  /**
   * What a grant already issued carries — the outcome and the delivery of a renewal, its stop, its revocation and the withdrawal of the
   * credentials: from the boot on, in the phase the record carries.
   */
  | { kind: 'credential-grant' };

/**
 * The writes that change the record without stepping the phase machine in memory: the end of the Execution, the hold and the release before
 * the start, the writes of the cessation, the boot reconciliation and the Recovery, and the ones that only guard the phase in which they are
 * valid. The machine in memory is wherever the caller is; what the record must hold is the pair the write accepts.
 */
export type DurableWrite =
  /** The end of the activity: only an Execution that started, and is still recorded as started, ends. */
  | { kind: 'end' }
  /** An explicit hold: the state becomes `held` — an Execution that already ended keeps it — in the phase the record carries. */
  | { kind: 'hold' }
  /**
   * The release before the start: only the reservation is released, in the phase the record carries — a confirmed start records `started`
   * in the same commit, so nothing that started is ever released this way.
   */
  | { kind: 'release-before-start' }
  | DurableOnlyWrite
  | DurableGuardWrite;

type Transition = {
  name: string;
  on: string;
  /** null: from any phase. */
  from: readonly ExecutionPhase[] | null;
  /** null: a stop or an interruption leaves the phase as it was, which is what the end records. */
  to: ExecutionPhase | null;
  action: PhaseAction;
  /** The pair the record holds on entry and the one it leaves, the same one when the transition only guards it; absent: no pair. */
  durable?: DurableChange;
};

/**
 * The durable pair each phase in memory stands for; the rows that write it declare their own pair below:
 *
 * | phase in memory | pair (state / recorded phase) |
 * |---|---|
 * | prepare | reserved / reserved |
 * | start | reserved / prepared |
 * | revalidate, credential | reserved / booted |
 * | activate | reserved / activation-requested |
 * | started, review, swap, publish, completed | started / started |
 * | stop | ended / completed |
 *
 * The names that coincide are not the same pair: `activate` in memory reads as `activation-requested` recorded, and `completed` in memory as
 * `started` recorded. A hold and the release before the start change the state and keep the recorded phase.
 *
 * It is data too (`durablePairOfPhase`), for the writers that record other data and only ask which pair a phase in memory stands for.
 */
const phasePairs: Readonly<Record<ExecutionPhase, DurablePair>> = {
  prepare: { state: 'reserved', phase: 'reserved' },
  start: { state: 'reserved', phase: 'prepared' },
  revalidate: { state: 'reserved', phase: 'booted' },
  credential: { state: 'reserved', phase: 'booted' },
  activate: { state: 'reserved', phase: 'activation-requested' },
  started: { state: 'started', phase: 'started' },
  review: { state: 'started', phase: 'started' },
  swap: { state: 'started', phase: 'started' },
  publish: { state: 'started', phase: 'started' },
  completed: { state: 'started', phase: 'started' },
  stop: { state: 'ended', phase: 'completed' },
};

/** The pair the record holds while the machine in memory is in `phase`. */
export const durablePairOfPhase = (phase: ExecutionPhase): DurablePair => phasePairs[phase];
const transitions: readonly Transition[] = [
  {
    name: 'boot',
    on: 'prepared',
    from: ['prepare'],
    to: 'start',
    action: 'start-boot',
    durable: { from: { state: 'reserved', phase: 'reserved' }, to: { state: 'reserved', phase: 'prepared' } },
  },
  {
    name: 'revalidate',
    on: 'booted',
    from: ['start'],
    to: 'revalidate',
    action: 'revalidate-activation',
    durable: { from: { state: 'reserved', phase: 'prepared' }, to: { state: 'reserved', phase: 'booted' } },
  },
  { name: 'issue-credential', on: 'revalidated', from: ['revalidate'], to: 'credential', action: 'issue-credential' },
  {
    name: 'open-session',
    on: 'credential-confirmed:new',
    from: ['credential'],
    to: 'activate',
    action: 'launch-new-session',
    durable: { from: { state: 'reserved', phase: 'booted' }, to: { state: 'reserved', phase: 'activation-requested' } },
  },
  // ADR-0016: a Recovery on a preserved environment continues the session the previous Execution recorded.
  {
    name: 'resume-preserved-session',
    on: 'credential-confirmed:resume',
    from: ['credential'],
    to: 'activate',
    action: 'launch-preserved-session',
    durable: { from: { state: 'reserved', phase: 'booted' }, to: { state: 'reserved', phase: 'activation-requested' } },
  },
  // ADR-0016: the Workers refused the preserved session; the same activation opens a new one and the record keeps its pair.
  {
    name: 'fall-back-to-new-session',
    on: 'session-refused',
    from: ['activate'],
    to: 'activate',
    action: 'launch-new-session',
    durable: { from: { state: 'reserved', phase: 'activation-requested' }, to: { state: 'reserved', phase: 'activation-requested' } },
  },
  {
    name: 'await-start',
    on: 'activated',
    from: ['activate'],
    to: 'started',
    action: 'confirm-start',
    durable: { from: { state: 'reserved', phase: 'activation-requested' }, to: { state: 'started', phase: 'started' } },
  },
  { name: 'open-review', on: 'working:review', from: ['started'], to: 'review', action: 'review-handoffs' },
  { name: 'await-completion', on: 'working:alone', from: ['started'], to: 'completed', action: 'await-completion' },
  // The planned swap of the boot continues the same session in a new boot: the loop goes round to a new activation.
  { name: 'reactivate-after-swap', on: 'working:review', from: ['swap'], to: 'review', action: 'review-handoffs' },
  { name: 'reactivate-after-swap', on: 'working:alone', from: ['swap'], to: 'completed', action: 'await-completion' },
  { name: 'end-review', on: 'reviewed', from: ['review'], to: 'completed', action: 'await-completion' },
  { name: 'swap-boot', on: 'boot-swap', from: ['completed'], to: 'swap', action: 'swap-boot' },
  { name: 'publish-in-boot', on: 'publishing', from: ['completed'], to: 'publish', action: 'publish-in-boot' },
  { name: 'end-publication', on: 'published', from: ['publish'], to: 'completed', action: 'end-execution' },
  { name: 'end-work', on: 'returned', from: ['completed'], to: 'completed', action: 'end-execution' },
  { name: 'stop', on: 'ended', from: ['completed'], to: 'stop', action: 'stop-boot' },
  { name: 'administrative-stop', on: 'owner-stop:activated', from: null, to: null, action: 'administrative-stop' },
  // At the activation phase itself a request may have reached the worker even before the Host confirmed it.
  { name: 'administrative-stop', on: 'owner-stop:not-activated', from: ['activate'], to: null, action: 'administrative-stop' },
  { name: 'stop-before-activation', on: 'owner-stop:not-activated', from: null, to: null, action: 'stop-before-activation' },
  { name: 'cancel', on: 'interrupted:cancelled', from: null, to: null, action: 'end-cancelled' },
  { name: 'deliver', on: 'interrupted:delivered', from: null, to: null, action: 'end-delivered' },
  { name: 'environment-end', on: 'interrupted:environment-ended', from: null, to: null, action: 'end-environment-ended' },
  { name: 'timeout', on: 'interrupted:timeout', from: null, to: null, action: 'end-by-timeout' },
  { name: 'stale', on: 'stale', from: ['prepare', 'start', 'credential'], to: null, action: 'end-stale' },
  { name: 'refuse', on: 'refused', from: ['prepare', 'start', 'revalidate', 'credential'], to: null, action: 'end-refused' },
  { name: 'block', on: 'blocked', from: ['prepare', 'revalidate'], to: null, action: 'end-blocked' },
  { name: 'withdraw', on: 'withdrawn', from: ['credential', 'activate'], to: null, action: 'end-withdrawn' },
  { name: 'hold', on: 'held', from: ['started'], to: null, action: 'end-held' },
  { name: 'settle', on: 'settled', from: ['prepare', 'review', 'completed', 'swap'], to: null, action: 'end-settled' },
  { name: 'fail', on: 'failed', from: null, to: null, action: 'hold' },
];

/**
 * The pair each write that does not step the machine in memory accepts and leaves:
 *
 * | write | accepts | leaves |
 * |---|---|---|
 * | end | started / started | ended / completed |
 * | hold | reserved, started or held, in the phase the record carries | held, in that same phase |
 * | hold | ended, in the phase the record carries | ended, in that same phase |
 * | release-before-start | reserved, in the phase the record carries | released, in that same phase |
 * | cessation-release, cessation-confirmed | ended, in the phase the record carries | ended / stopped |
 * | recovery-held | reserved or started, in the phase the record carries | held, in that same phase |
 * | recovery-released | reserved, held or ended, in the phase the record carries | released, in that same phase |
 * | recovery-ended | reserved, held or started, in the phase the record carries | ended, in that same phase |
 * | recovery-stopped | ended, in the phase the record carries | ended / stopped |
 * | credential-issuance | reserved / booted | the same pair |
 * | credential-renewal | started / started | the same pair |
 * | credential-grant | from the booted pair on: the reservation in the phase the boot wrote, every other state in the phase the record carries | that same pair |
 *
 * The hold and the release keep the recorded phase, which the hold copies to its own record. A record in any other pair is never written:
 * the write is `stale`, the same answer the table gives a record another process changed — except for the writes of the cessation, the boot
 * reconciliation and the Recovery, whose row a record must be in: no row of them accepting it is a broken invariant.
 */
const durableWrites: Record<DurableWrite['kind'], readonly DurableChange[]> = {
  end: [{ from: { state: 'started', phase: 'started' }, to: { state: 'ended', phase: 'completed' } }],
  hold: [
    { from: { state: 'reserved', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
    { from: { state: 'started', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
    { from: { state: 'held', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
    // An Execution that ended keeps its end: the phase it carries is the one the hold copies.
    { from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'kept' } },
  ],
  'release-before-start': [{ from: { state: 'reserved', phase: 'kept' }, to: { state: 'released', phase: 'kept' } }],
  // The cessation leaves an ended record stopped: the release after the cessation of the live Execution, and the confirmed cessation the boot
  // reconciliation shares with it — the same pair, and the Slot release is the caller's.
  'cessation-release': [{ from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'stopped' } }],
  'cessation-confirmed': [{ from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'stopped' } }],
  // The Recovery settles an interrupted Execution: it holds what may still act, releases what proved it never started and decides the end of
  // what it can no longer settle, always in the phase the record carries; the end whose cessation the host confirmed is stopped.
  'recovery-held': [
    { from: { state: 'reserved', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
    { from: { state: 'started', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
  ],
  'recovery-released': [
    { from: { state: 'reserved', phase: 'kept' }, to: { state: 'released', phase: 'kept' } },
    { from: { state: 'held', phase: 'kept' }, to: { state: 'released', phase: 'kept' } },
    { from: { state: 'ended', phase: 'kept' }, to: { state: 'released', phase: 'kept' } },
  ],
  'recovery-ended': [
    { from: { state: 'reserved', phase: 'kept' }, to: { state: 'ended', phase: 'kept' } },
    { from: { state: 'held', phase: 'kept' }, to: { state: 'ended', phase: 'kept' } },
    { from: { state: 'started', phase: 'kept' }, to: { state: 'ended', phase: 'kept' } },
  ],
  'recovery-stopped': [{ from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'stopped' } }],
  // The writes that only verify the phase in which they are valid leave the pair they take.
  'credential-issuance': [{ from: { state: 'reserved', phase: 'booted' }, to: { state: 'reserved', phase: 'booted' } }],
  'credential-renewal': [{ from: { state: 'started', phase: 'started' }, to: { state: 'started', phase: 'started' } }],
  // A grant exists from the boot on: its outcome, its stop, its revocation and the withdrawal of the credentials are recorded in any phase
  // the record carries from then, which the reservation does not write.
  'credential-grant': [
    { from: { state: 'reserved', phase: 'booted' }, to: { state: 'reserved', phase: 'booted' } },
    { from: { state: 'reserved', phase: 'activation-requested' }, to: { state: 'reserved', phase: 'activation-requested' } },
    { from: { state: 'started', phase: 'kept' }, to: { state: 'started', phase: 'kept' } },
    { from: { state: 'held', phase: 'kept' }, to: { state: 'held', phase: 'kept' } },
    { from: { state: 'ended', phase: 'kept' }, to: { state: 'ended', phase: 'kept' } },
    { from: { state: 'released', phase: 'kept' }, to: { state: 'released', phase: 'kept' } },
  ],
};

const keyOf = (event: PhaseEvent): string => {
  if (event.kind === 'credential-confirmed') return `${event.kind}:${event.resume ? 'resume' : 'new'}`;
  if (event.kind === 'working') return `${event.kind}:${event.review ? 'review' : 'alone'}`;
  if (event.kind === 'owner-stop') return `${event.kind}:${event.activated ? 'activated' : 'not-activated'}`;
  if (event.kind === 'interrupted') return `${event.kind}:${event.by}`;
  return event.kind;
};

/** The row `event` takes from `phase`; an event the phase does not accept is refused with `PHASE_TRANSITION_REFUSED`. */
function take(phase: ExecutionPhase, event: PhaseEvent): Transition {
  const key = keyOf(event);
  const found = transitions.find(item => item.on === key && (item.from === null || item.from.includes(phase)));
  if (!found) throw new Error('PHASE_TRANSITION_REFUSED');
  return found;
}

/** The step `event` takes from `phase`: the named transition, the phase it leaves in memory and the action it names. */
export function advance(phase: ExecutionPhase, event: PhaseEvent): PhaseStep {
  const found = take(phase, event);
  return { transition: found.name, phase: found.to ?? phase, action: found.action };
}

/**
 * The durable pair `event` writes from `phase`: the pair the record must hold and the one it leaves, the same one for a transition that only
 * guards it. An event the phase does not accept is refused with `PHASE_TRANSITION_REFUSED`; a recording event whose row declares no pair is
 * a broken table, refused the same way.
 */
export function durableChangeOf(phase: ExecutionPhase, event: RecordingEvent): DurableChange {
  const found = take(phase, event);
  if (!found.durable) throw new Error('PHASE_TRANSITION_REFUSED');
  return found.durable;
}

/** Whether `pair` is the origin `side` accepts: its state, and its phase unless the side keeps the record's own. */
export const durablePairAccepted = (side: DurableSide, pair: DurablePair): boolean =>
  side.state === pair.state && (side.phase === 'kept' || side.phase === pair.phase);

/** The pair a record holding `pair` leaves under `change`: the destination's state and its phase, `kept` meaning the record's own. */
export const durablePairAfter = (change: DurableChange, pair: DurablePair): DurablePair => ({
  state: change.to.state,
  phase: change.to.phase === 'kept' ? pair.phase : change.to.phase,
});

/**
 * The change `write` makes to a record holding `pair`: the first row whose origin the pair is. `null` when no row accepts it — the record is
 * never written, exactly as for one another process changed.
 */
export function durableWriteOf(write: DurableWrite, pair: DurablePair): DurableChange | null {
  return durableWrites[write.kind].find(({ from }) => durablePairAccepted(from, pair)) ?? null;
}

/**
 * The change a write of the cessation, the boot reconciliation or the Recovery makes to a record holding `pair`: the same rows the table
 * declares, but a record no row of the write accepts is a broken invariant and is refused with `DURABLE_PAIR_UNEXPECTED` — not the `stale` a
 * record another process changed gets, and before anything of the commit is written.
 */
export function durableWriteRequired(write: DurableOnlyWrite, pair: DurablePair): DurableChange {
  const change = durableWriteOf(write, pair);
  if (!change) throw new Error('DURABLE_PAIR_UNEXPECTED');
  return change;
}

/** The code a failure in `phase` is held under. */
export const phaseCode = (phase: ExecutionPhase, code: string) => `${phase.toUpperCase()}_${code}`;

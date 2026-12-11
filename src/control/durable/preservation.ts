import { checkpointCommitLimit, type CheckpointOutcome } from '../../contracts/index.js';
import type { Session } from './store.js';
import { allOf, currentExecution, guardedChange, type WorkRecord } from './work-record.js';
import { liftLiveBlock } from './publication.js';
import { discardDetail, gateAttempt, recordPreserved, type GateDecision, type GateLease } from '../rules/preservation.js';
import type { ExecutionView, PreservationOccasion } from '../types.js';

// v2 ticket 07 (V2-05..V2-08): the durable trace of a preservation gate. Every check Control made is recorded with the Execution it
// preceded; an acceptance also records the confirmed commit on the WORK, where the next boot (ticket 08), a loss (ticket 12) and a
// substitute session (ticket 13) read it.

type Correction = NonNullable<NonNullable<ExecutionView['preservationGate']>['attempts'][number]['correction']>;

/** An acceptance that does not contain HEADs refused before it: the lost commits are visible in the history, never silent. */
function noteDiscarded(
  work: WorkRecord,
  input: { at: string; executionId: string; occasion: PreservationOccasion; commit: string; discarded: readonly string[] },
) {
  if (!input.discarded.length) return;
  work.history.push({
    at: input.at,
    event: 'preservation-discarded',
    origin: 'controller-dispatch',
    executionId: input.executionId,
    detail: discardDetail(input.occasion, input.commit, input.discarded),
  });
}

/** What marks the confirmed commit of an acceptance as the Factory's own checkpoint. */
const checkpointMark = (made: boolean | undefined) => (made ? { checkpoint: true as const } : {});
/** The commits a checkpoint published that no review round approved: kept within the bound of the guest's answer, the oldest ones it names. */
const unreviewedMark = (commits: readonly string[] | undefined) =>
  commits?.length ? { unreviewed: [...new Set(commits)].slice(0, checkpointCommitLimit) } : {};

/** One check of the gate. An acceptance is the Work's new confirmed commit, in the same commit. */
export async function recordGateCheck(
  session: Session,
  work_id: string,
  executionId: string,
  input: {
    occasion: PreservationOccasion;
    boot: string;
    branch: string;
    decision: GateDecision;
    /** See the attempt's `lease` and `discarded`. */ lease?: GateLease | null;
    discarded?: string[];
    /** An acceptance of the commit the Factory's own checkpoint published: the Work records it as such. */
    checkpoint?: boolean;
    /** The commits of the Builder that checkpoint published, which no review round approved (bounded, oldest first). */
    unreviewed?: readonly string[];
  },
) {
  return guardedChange(
    session,
    work_id,
    allOf(currentExecution(executionId), work => !work.execution!.end),
    work => {
      const execution = work.execution!;
      const at = new Date().toISOString();
      const { decision } = input;
      execution.preservationGate = {
        occasion: input.occasion,
        attempts: [...(execution.preservationGate?.attempts ?? []), gateAttempt(at, decision, input)],
      };
      if (decision.outcome === 'accepted') {
        work.preservation = recordPreserved(work.preservation, {
          commit: decision.commit,
          branch: input.branch,
          confirmedAt: at,
          executionId,
          boot: input.boot,
          occasion: input.occasion,
          ...checkpointMark(input.checkpoint),
          ...unreviewedMark(input.unreviewed),
        });
        // Acceptance finding A6: a publication blocked because its live basis was not seen on `origin` is no dead end once the gate confirms it there.
        liftLiveBlock(work, at, 'preservation-gate');
        noteDiscarded(work, { at, executionId, occasion: input.occasion, commit: decision.commit, discarded: input.discarded ?? [] });
      }
      work.history.push({
        at,
        event: decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused',
        origin: 'controller-dispatch',
        executionId,
        detail: (decision.outcome === 'accepted' ? `${input.occasion}:${decision.commit}` : `${input.occasion}:${decision.code}:${decision.detail}`).slice(
          0,
          512,
        ),
      });
      return 'recorded' as const;
    },
  );
}

/** The Builder activation the last refusal was returned to: its invocation BEFORE the launch, then how it ended. */
export async function recordGateCorrection(session: Session, work_id: string, executionId: string, correction: Correction) {
  const sameCorrection = (work: WorkRecord) => {
    const found = lastRefusal(work, executionId);
    return Boolean(found) && (!found!.last.correction || found!.last.correction.invocationId === correction.invocationId);
  };
  return guardedChange(session, work_id, sameCorrection, work => {
    const { execution, gate, last } = lastRefusal(work, executionId)!;
    execution.preservationGate = {
      occasion: gate.occasion,
      attempts: [...gate.attempts.slice(0, -1), { ...last, correction: { ...last.correction, ...correction } }],
    };
    return 'recorded' as const;
  });
}

/** The last check of the gate of the Execution when it is a refusal, with what holds it; null when the Work moved on from it. */
function lastRefusal(work: WorkRecord | null | undefined, executionId: string) {
  const execution = work?.execution;
  const gate = execution?.executionId === executionId ? execution.preservationGate : undefined;
  const last = gate?.attempts.at(-1);
  return work && execution && gate && last?.outcome === 'refused' ? { work, execution, gate, last } : null;
}

/** What the refusal records of the Factory's checkpoint: the commit it published (and whether the Factory made it), the commits of the Builder it published, or why it was refused. */
function checkpointRecord(outcome: CheckpointOutcome) {
  if (outcome.status === 'pushed')
    return {
      status: outcome.status,
      commit: outcome.commit,
      ...(outcome.automatic ? { automatic: outcome.automatic } : {}),
      ...(outcome.commits?.length ? { commits: outcome.commits } : {}),
      ...(outcome.unkept ? { detail: outcome.unkept.slice(0, 300) } : {}),
    };
  if (outcome.status === 'refused') return { status: outcome.status, code: outcome.code, detail: outcome.detail.slice(0, 300) };
  return { status: outcome.status, code: outcome.code };
}

/** The Factory's own checkpoint of what the last refusal found: the commit it published, or why the work was not saved. */
export async function recordGateCheckpoint(session: Session, work_id: string, executionId: string, outcome: CheckpointOutcome) {
  const unchecked = (work: WorkRecord) => {
    const found = lastRefusal(work, executionId);
    return Boolean(found) && !found!.last.checkpoint;
  };
  return guardedChange(session, work_id, unchecked, work => {
    const { execution, gate, last } = lastRefusal(work, executionId)!;
    execution.preservationGate = { occasion: gate.occasion, attempts: [...gate.attempts.slice(0, -1), { ...last, checkpoint: checkpointRecord(outcome) }] };
    work.history.push({
      at: new Date().toISOString(),
      event: 'preservation-checkpoint',
      origin: 'controller-dispatch',
      executionId,
      detail: `${gate.occasion}:${outcome.status}:${outcome.status === 'pushed' ? outcome.commit : outcome.code}`.slice(0, 512),
    });
    return 'recorded' as const;
  });
}

/** Final review, must-fix 1: the outcome of the single check Control made before ending a boot itself (`ExecutionView.bootEndCheck`). */
export async function recordBootEndCheck(
  session: Session,
  work_id: string,
  executionId: string,
  check: Omit<NonNullable<ExecutionView['bootEndCheck']>, 'at'>,
) {
  return guardedChange(session, work_id, currentExecution(executionId), work => {
    const execution = work.execution!;
    execution.bootEndCheck = { at: new Date().toISOString(), ...check, reason: check.reason?.slice(0, 512) ?? null };
    return 'recorded' as const;
  });
}

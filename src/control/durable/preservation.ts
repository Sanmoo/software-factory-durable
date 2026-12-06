import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { CheckpointOutcome } from '../../contracts/index.js';
import type { Session } from './store.js';
import { works, type WorkRecord } from './admission.js';
import { liftLiveBlock } from './publication.js';
import { discardDetail, gateAttempt, recordPreserved, type GateDecision } from '../rules/preservation.js';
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
    /** See the attempt's `lease` and `discarded`. */ lease?: string | null;
    discarded?: string[];
    /** An acceptance of the commit the Factory's own checkpoint published: the Work records it as such. */
    checkpoint?: boolean;
  },
) {
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const work = document.work;
    const execution = work?.execution ?? null;
    if (!work || !execution || execution.executionId !== executionId || execution.end) return 'stale' as const;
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
        ...(input.checkpoint ? { checkpoint: true as const } : {}),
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
  }, BACKGROUND_CONTEXT);
}

/** The Builder activation the last refusal was returned to: its invocation BEFORE the launch, then how it ended. */
export async function recordGateCorrection(session: Session, work_id: string, executionId: string, correction: Correction) {
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const execution = document.work?.execution ?? null;
    const gate = execution?.executionId === executionId ? execution.preservationGate : undefined;
    const last = gate?.attempts.at(-1);
    if (!execution || !gate || !last || last.outcome !== 'refused' || (last.correction && last.correction.invocationId !== correction.invocationId))
      return 'stale' as const;
    execution.preservationGate = {
      occasion: gate.occasion,
      attempts: [...gate.attempts.slice(0, -1), { ...last, correction: { ...last.correction, ...correction } }],
    };
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

/** The Factory's own checkpoint of what the last refusal found: the commit it published, or why the work was not saved. */
export async function recordGateCheckpoint(session: Session, work_id: string, executionId: string, outcome: CheckpointOutcome) {
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const work = document.work;
    const execution = work?.execution ?? null;
    const gate = execution?.executionId === executionId ? execution.preservationGate : undefined;
    const last = gate?.attempts.at(-1);
    if (!work || !execution || !gate || !last || last.outcome !== 'refused' || last.checkpoint) return 'stale' as const;
    const checkpoint =
      outcome.status === 'pushed'
        ? { status: outcome.status, commit: outcome.commit }
        : outcome.status === 'refused'
          ? { status: outcome.status, code: outcome.code, detail: outcome.detail.slice(0, 300) }
          : { status: outcome.status, code: outcome.code };
    execution.preservationGate = { occasion: gate.occasion, attempts: [...gate.attempts.slice(0, -1), { ...last, checkpoint }] };
    work.history.push({
      at: new Date().toISOString(),
      event: 'preservation-checkpoint',
      origin: 'controller-dispatch',
      executionId,
      detail: `${gate.occasion}:${outcome.status}:${outcome.status === 'pushed' ? outcome.commit : outcome.code}`.slice(0, 512),
    });
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

/** Final review, must-fix 1: the outcome of the single check Control made before ending a boot itself (`ExecutionView.bootEndCheck`). */
export async function recordBootEndCheck(
  session: Session,
  work_id: string,
  executionId: string,
  check: Omit<NonNullable<ExecutionView['bootEndCheck']>, 'at'>,
) {
  return session.commit(async tx => {
    const execution = (await tx.doc(works, work_id, null)).work?.execution ?? null;
    if (!execution || execution.executionId !== executionId) return 'stale' as const;
    execution.bootEndCheck = { at: new Date().toISOString(), ...check, reason: check.reason?.slice(0, 512) ?? null };
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

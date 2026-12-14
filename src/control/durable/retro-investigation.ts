import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InvestigationIntent, InvestigationRecord, InvestigationStop } from '../../sandbox/index.js';
import type { ExecutionView, RetroOptions, RetroPorts, RetrospectorPorts, RetroSummaryView } from '../types.js';
import type { RetroWorkResult } from '../rules/retro-result.js';
import { difficultWorkSignals } from '../rules/retro.js';
import { retroWorkIndexText, type RetroWorkIndex } from '../rules/retro-index.js';
import { retrospectorActivation } from '../rules/retro-prompt.js';
import { validateRetroResult } from '../rules/retro-result.js';
import { readWorks, type WorkRecord } from './work-record.js';
import {
  failRetro,
  readRetroDocument,
  readRetros,
  recordRetroInvocation,
  recordRetroPack,
  recordRetroResult,
  recordRetroUsage,
  startRetroAttempt,
  type RetroUsageRecord,
} from './retro.js';
import type { Session } from './store.js';

// The ONE attempt of a Retro: the Retrospector is launched in its Investigation Environment with the index of each handed Work and the
// clone of the repository at the tip of its base, both read-only, and its result is recorded through the completion tool of its session.
// An attempt that ends without a result, or whose result is refused until the session ends, fails the Retro and leaves every Work of it
// eligible. Nothing is retried.

type Activation = Awaited<ReturnType<RetroPorts['retrospector']['activate']>>;
type Opened = Extract<Awaited<ReturnType<RetroPorts['environment']['open']>>, { status: 'success' }>;
const unconfirmed: InvestigationStop = { cessationConfirmed: false, code: 'INVESTIGATION_MANAGER_UNAVAILABLE' };
/** How often a running attempt's environment is observed for an agent that ended without reporting (default). */
const agentWatchMs = 2000;
/** The names of the two read-only mounts of an attempt: the environment shows them as `/repos/<name>`. */
export const retroMountNames = { index: 'index', clone: 'clone' } as const;

/** Why a Retro ends without a result. */
export const retroFailures = {
  noResult: 'RETRO_RESULT_NOT_RECORDED',
  timeExhausted: 'RETRO_TIME_EXHAUSTED',
  interrupted: 'RETRO_ATTEMPT_INTERRUPTED',
  environment: 'RETRO_ENVIRONMENT_UNAVAILABLE',
  clone: 'RETRO_CLONE_UNAVAILABLE',
  session: 'RETRO_SESSION_FAILED',
  stopped: 'CONTROLLER_STOPPED',
} as const;

/** What the clone of the Retro's repository is made from: the repository, the branch of its base and the identities of the fetch. */
type CloneFacts = { repository: string; base: string; repositoryId: number; installationId: number };

/** The executions of the Work, oldest first (the current one last). */
const executionsOfWork = (work: WorkRecord) => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
/** The moments one Execution gives the timeline: its reservation, its start and how it ended. */
function executionMoments(execution: ExecutionView, current: boolean): { at: string; what: string }[] {
  const which = current ? 'current Execution' : 'earlier Execution';
  const end = execution.end && {
    at: execution.end.at,
    what: `${which} ended: ${execution.end.outcome}${execution.end.code ? ` (${execution.end.code})` : ''}`,
  };
  return [
    { at: execution.slot.reservedAt, what: `${which} (${execution.mode}) reserved` },
    ...(execution.start ? [{ at: execution.start.confirmedAt, what: `${which} started` }] : []),
    ...(end ? [end] : []),
  ];
}
/** The moments a Correction gives the timeline. */
const correctionMoments = (work: WorkRecord) => [
  ...(work.corrections ?? []).flatMap(correction => [
    { at: correction.openedAt, what: `Correction ${correction.correctionId} opened` },
    ...(correction.closedAt ? [{ at: correction.closedAt, what: `Correction ${correction.correctionId} closed: ${correction.outcome}` }] : []),
  ]),
  ...(work.correction ? [{ at: work.correction.openedAt, what: `Correction ${work.correction.correctionId} under way` }] : []),
];
/** The other moments of the Work: its admission, its cancellation, its publication and the human changes it incorporated. */
const otherMoments = (work: WorkRecord) => [
  { at: work.authorization.observedAt, what: 'admitted' },
  ...(work.cancellation ? [{ at: work.cancellation.requestedAt, what: 'cancelled by the operator' }] : []),
  ...(work.publication?.requestedAt ? [{ at: work.publication.requestedAt, what: `publication requested (${work.publication.state})` }] : []),
  ...(work.incorporationReports ?? []).map(report => ({ at: report.recordedAt, what: 'human change incorporated' })),
];

/** The moments of the Work's record, oldest first: what happened to it and when. */
function timelineOf(work: WorkRecord): { at: string; what: string }[] {
  const executions = executionsOfWork(work);
  const current = work.execution;
  // A moment the record does not date (an older record, a partial one) is left out: the timeline never invents an instant.
  return [...otherMoments(work), ...executions.flatMap(execution => executionMoments(execution, execution === current)), ...correctionMoments(work)]
    .filter(moment => typeof moment.at === 'string' && moment.at.length > 0)
    .sort((left, right) => left.at.localeCompare(right.at));
}

/** The signals of the Work, as the Retro's own rule reads them from its record. */
function signalFacts(work: WorkRecord, executions: readonly ExecutionView[], costUsd: number | null) {
  const refusals = (gate: 'preservation' | 'description') =>
    executions.reduce(
      (total, execution) =>
        total +
        (gate === 'preservation'
          ? (execution.preservationGate?.attempts.filter(attempt => attempt.outcome === 'refused').length ?? 0)
          : (execution.publicationDescriptionGate?.attempts.length ?? 0) + (execution.inBootPublication?.descriptionGate?.attempts.length ?? 0)),
      0,
    );
  return difficultWorkSignals({
    work_id: work.work_id,
    ticket: `${work.ticket.repository}#${work.ticket.number}`,
    result: work.result,
    details: true,
    passed: false,
    corrections: (work.corrections?.length ?? 0) + (work.correction ? 1 : 0),
    losses: work.losses?.length ?? 0,
    recoveries: executions.filter(execution => execution.interruption?.reason === 'OPERATIONAL_RECOVERY').length,
    questions: work.questions.length,
    budgetExhausted: work.costMeasurement != null,
    preservationGateRefusals: refusals('preservation'),
    descriptionGateRefusals: refusals('description'),
    humanCommits: work.incorporationReports?.length ?? 0,
    costUsd: costUsd ?? 0,
  });
}

/** The review rounds of every Execution of the Work, oldest first. */
const roundsOfWork = (executions: readonly ExecutionView[]) => executions.flatMap(execution => execution.review?.rounds ?? []);

/** The Opinions, Findings and Treatments the review rounds of the Work recorded. */
function reviewFacts(rounds: ReturnType<typeof roundsOfWork>) {
  const reviewers = rounds.flatMap(round => Object.entries(round.reviewers).map(([role, reviewer]) => ({ round: round.round, role, reviewer })));
  return {
    opinions: reviewers.flatMap(({ round, role, reviewer }) =>
      reviewer.opinion ? [{ round, role, conclusion: reviewer.opinion.conclusion, code: reviewer.opinion.code }] : [],
    ),
    findings: reviewers.flatMap(({ round, role, reviewer }) => (reviewer.opinion?.findings ?? []).map(finding => ({ round, role, summary: finding.summary }))),
    treatments: rounds.flatMap(round =>
      (round.declarations?.treatments ?? []).map(treatment => ({
        round: round.round,
        role: treatment.role,
        finding: treatment.findingId,
        outcome: treatment.outcome,
        justification: treatment.justification ?? null,
      })),
    ),
  };
}

/** The gate checks of the Work: every refusal and acceptance of its Preservation gate, and where its readiness stands. */
function validationFacts(work: WorkRecord, executions: readonly ExecutionView[]) {
  const gates = executions.flatMap(execution =>
    (execution.preservationGate?.attempts ?? []).map(attempt => ({
      at: attempt.at,
      gate: 'preservation',
      outcome: attempt.outcome,
      code: attempt.code ?? null,
    })),
  );
  return [...gates, ...(work.readiness ? [{ at: work.readiness.since, gate: 'readiness', outcome: work.readiness.internal, code: null }] : [])];
}

/**
 * The index of one handed Work as the Factory writes it: the timeline, the signals, the reasons of the Corrections, the human repair
 * requests, the human commits incorporated, the Opinions, the Findings, the Treatments, the Validations and the cost. Nothing of the Host.
 */
export function retroIndexFacts(work: WorkRecord, costUsd: number | null): RetroWorkIndex {
  const executions = executionsOfWork(work);
  const rounds = roundsOfWork(executions);
  const review = reviewFacts(rounds);
  return {
    ticket: `${work.ticket.repository}#${work.ticket.number}`,
    repository: work.repository.repository,
    result: work.result,
    costUsd,
    signals: signalFacts(work, executions, costUsd),
    timeline: timelineOf(work),
    corrections: (work.corrections ?? []).flatMap(correction =>
      (correction.reasons ?? []).map(reason => ({ at: correction.openedAt, code: reason.code, subject: reason.subject ?? null })),
    ),
    humanRepairs: (work.feedback?.requests ?? []).map(request => ({ at: request.recordedAt, what: `human repair request: ${request.code}` })),
    humanCommits: (work.incorporationReports ?? []).map(report => ({ at: report.recordedAt, commit: report.publishedTip, summary: report.body })),
    ...review,
    validations: validationFacts(work, executions),
  };
}

/** The time left of one investigation, and the stop it asks when it runs out. */
function deadlineOf(remainingMs: number, sleep: (ms: number, signal: AbortSignal) => Promise<void>, stop: () => Promise<unknown>) {
  const over = new AbortController();
  let due = false;
  const done = sleep(remainingMs, over.signal)
    .then(async () => {
      if (over.signal.aborted) return;
      due = true;
      await stop();
    })
    .catch(() => {});
  return {
    due: () => due,
    async cancel() {
      over.abort();
      await done;
    },
  };
}

/** The code an exception carries when it is one of the Retro's own (never an exception text, a provider output or a path). */
const ownCode = (error: unknown) => (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : retroFailures.session);

/** One hand of the investigation: the Retro's attempts of this installation, one at a time, never reattached. */
export function createRetrospections(deps: {
  session: Session;
  options: RetroOptions | undefined;
  ports: RetroPorts | undefined;
  paused(): Promise<boolean>;
  stopped(): boolean;
  /** What one Work spent, in dollars of the SDK's estimate: the tie-break of the Retro's order, never its charge. */
  cost: (work: WorkRecord) => Promise<number>;
}) {
  const { session, ports } = deps;
  /** Attempts whose session this process runs (memory only): an attempt of another process is never reattached. */
  const running = new Map<string, Promise<void>>();
  // A sleep that never ends early has a signal of its own, so the two clocks take the same argument.
  const forever = new AbortController();
  const sleep = (ms: number, signal: AbortSignal = forever.signal) =>
    ports?.clock ? ports.clock.sleep(ms, signal) : delay(ms, undefined, { ref: false, signal }).catch(() => {});
  const nowMs = () => (ports?.clock ? ports.clock.now() : Date.now());
  const stamp = (at: number) => new Date(at).toISOString();
  const settings = deps.options?.settings;
  const investigatedWorks = settings?.investigatedWorks ?? 5;
  const outputs = () => ({ repository: settings?.repository ?? true, factory: settings?.factory ?? true });
  const minutes = () => (settings?.investigationMinutes ?? 60) * 60_000;

  /** An agent that ended without reporting: observed until the environment confirms the attempt ceased. */
  async function agentGone(record: InvestigationRecord | null): Promise<{ status: 'failure'; code: string }> {
    for (;;) {
      await sleep(ports?.agentWatchMs ?? agentWatchMs);
      if (!record) return { status: 'failure', code: retroFailures.session };
      const observed = await ports!.environment.observe(record).catch(() => unconfirmed);
      if (observed.cessationConfirmed) return { status: 'failure', code: retroFailures.session };
    }
  }

  /** The refusal every completion after the Retro stopped being investigated answers with. */
  const notInvestigating = {
    status: 'refused' as const,
    errors: [{ code: 'RETRO_NOT_INVESTIGATING', message: 'This Retro is no longer being investigated; nothing was recorded. Stop here.' }],
  };

  /**
   * The result as the Control accepts it: refused with its errors, or taken as this attempt's result. Nothing is committed here, inside the
   * session's own call: the completion commit of the Retro is the attempt's, once its session ended.
   */
  async function accept(retro_id: string, result: Record<string, unknown>) {
    const open = (await readRetroDocument(session, retro_id))?.retro;
    if (open?.state !== 'investigating') return { status: 'refused' as const, errors: notInvestigating.errors };
    const checked = validateRetroResult(result, {
      handed: open.works.map(work => ({ work_id: work.work_id, ticket: work.ticket })),
      investigatedWorks,
      outputs: outputs(),
    });
    return checked.valid
      ? { status: 'recorded' as const, result: { works: checked.works, candidates: checked.candidates } }
      : { status: 'refused' as const, errors: checked.errors };
  }

  /** The activation of the attempt: the prompt from the Works and the two paths the environment gave the mounts. */
  async function activateAttempt(
    retro_id: string,
    taken: { result?: { works: readonly RetroWorkResult[]; candidates: RetroSummaryView['candidates'] } },
    attempt: string,
    works: readonly WorkRecord[],
    facts: readonly RetroWorkIndex[],
    clone: { repository: string; base: string },
    mounted: { index: string; clone: string; commit: string },
  ) {
    return ports!.retrospector.activate({
      attempt,
      activation: retrospectorActivation({
        works: works.map((work, position) => ({
          ticket: `${work.ticket.repository}#${work.ticket.number}`,
          signals: facts[position]!.signals,
          file: `${work.work_id}.md`,
        })),
        clone: { repository: clone.repository, base: clone.base, path: mounted.clone, commit: mounted.commit },
        indexDirectory: mounted.index,
        outputs: outputs(),
        remainingMs: minutes(),
      }),
      host: {
        conclude: async (result: Record<string, unknown>) => {
          const answer = await accept(retro_id, result);
          if (answer.status === 'refused') return { status: 'refused' as const, errors: answer.errors };
          taken.result = answer.result;
          return { status: 'recorded' as const };
        },
      },
    });
  }

  /** The index of each handed Work and the clone of the repository, written in the attempt's own host directory and mounted read-only. */
  async function mountInputs(attempt: string, opened: Opened, works: readonly WorkRecord[], facts: readonly RetroWorkIndex[], clone: CloneFacts) {
    const index = join(opened.mounts, retroMountNames.index);
    await mkdir(index, { recursive: true, mode: 0o700 });
    for (const [position, work] of works.entries()) await writeFile(join(index, `${work.work_id}.md`), retroWorkIndexText(facts[position]!), { mode: 0o600 });
    const mountedIndex = await ports!.environment.mountReadOnly(attempt, { name: retroMountNames.index, source: index });
    const cloned = await ports!.clones.create({
      directory: opened.mounts,
      name: retroMountNames.clone,
      repository: clone.repository,
      repositoryId: clone.repositoryId,
      installationId: clone.installationId,
      base: clone.base,
    });
    if (cloned.status !== 'success') throw new Error(retroFailures.clone);
    const mountedClone = await ports!.environment.mountReadOnly(attempt, { name: retroMountNames.clone, source: cloned.path });
    return { index: mountedIndex.path, clone: mountedClone.path, commit: cloned.commit };
  }

  /** The environment of the attempt, opened with the agent its activation starts and given its two read-only inputs. */
  async function openAttempt(attempt: string, works: readonly WorkRecord[], facts: readonly RetroWorkIndex[], clone: CloneFacts) {
    const started = await ports!.retrospector.start({ attempt });
    const intent: InvestigationIntent = await ports!.environment.plan(attempt);
    const opened = await ports!.environment.open(intent, { limits: ports!.limits, agent: started.agent });
    if (opened.status === 'failure') throw new Error(retroFailures.environment);
    const mounted = await mountInputs(attempt, opened, works, facts, clone);
    return { started, opened, mounted };
  }

  /** The session itself: the environment with its inputs, the activation, and how the attempt ended. */
  async function investigate(retro_id: string, attempt: string, works: readonly WorkRecord[], facts: readonly RetroWorkIndex[]) {
    const portsNow = ports!;
    const record = (await readRetroDocument(session, retro_id))!.retro!;
    const configured = portsNow.repositories.find(item => item.repository.toLowerCase() === record.repository.toLowerCase());
    const repositoryId = works[0]?.repository.repositoryId;
    if (!configured || repositoryId === undefined) throw new Error(retroFailures.clone);
    const clone = { repository: configured.repository, base: configured.base, repositoryId, installationId: configured.installationId };
    const taken: { result?: { works: readonly RetroWorkResult[]; candidates: RetroSummaryView['candidates'] } } = {};
    let activation: Awaited<ReturnType<RetrospectorPorts['activate']>> | undefined;
    let opened: Opened | undefined;
    const stop = () => (opened ? portsNow.environment.stop(opened.record).catch(() => unconfirmed) : Promise.resolve(unconfirmed));
    const deadline = deadlineOf(minutes(), sleep, stop);
    try {
      const attemptEnvironment = await openAttempt(attempt, works, facts, clone);
      opened = attemptEnvironment.opened;
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      if (deadline.due()) throw new Error(retroFailures.timeExhausted);
      activation = await activateAttempt(retro_id, taken, attempt, works, facts, clone, attemptEnvironment.mounted);
      await recordRetroPack(session, retro_id, attemptEnvironment.started.skillPack);
      await recordRetroInvocation(session, retro_id, opened.record.invocation);
      const completion = await Promise.race([activation.completed, agentGone(opened.record)]);
      return { code: activationDone(completion, deadline.due()), result: taken.result };
    } finally {
      await deadline.cancel();
      await activation?.close().catch(() => {});
      if (opened) {
        const cessation = await portsNow.environment.stop(opened.record).catch(() => unconfirmed);
        if (cessation.cessationConfirmed) await portsNow.environment.close(opened.record).catch(() => {});
      }
    }
  }

  /** How a finished session leaves the Retro: recorded (the result already is), or the code the Retro fails with. */
  const activationDone = (completion: Awaited<Activation['completed']>, due: boolean) => {
    if (completion.status === 'failure') return completion.code;
    if (completion.concluded) return null;
    return due ? retroFailures.timeExhausted : retroFailures.noResult;
  };

  /** What the session of the attempt cost, read from the file the Harness left once the attempt ceased. */
  async function usageOf(attempt: string): Promise<RetroUsageRecord> {
    const usage = await ports!.usage(attempt).catch(() => ({ state: 'unavailable' as const, code: 'RETRO_SESSION_UNREADABLE' }));
    if (usage.state !== 'read') return { state: 'unavailable', usd: null, code: usage.code ?? null };
    return { state: 'measured', usd: usage.entries.reduce((total, entry) => total + (entry.cost ?? 0), 0), code: null };
  }

  /** The whole attempt: settled with its code (or none) and its cost, whatever threw. */
  async function attemptOf(retro_id: string, attempt: string) {
    let code: string | null = null;
    try {
      const record = (await readRetroDocument(session, retro_id))!.retro!;
      const works = (await readWorks(session)).filter(work => record.works.some(chosen => chosen.work_id === work.work_id));
      const costs = new Map(record.works.map(chosen => [chosen.work_id, chosen.costUsd] as const));
      const facts = works.map(work => retroIndexFacts(work, costs.get(work.work_id) ?? null));
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      const outcome = await investigate(retro_id, attempt, works, facts);
      // The completion commit of the attempt: the result it took, or the code it fails with. One commit, after its session ended.
      if (outcome.result) {
        await recordRetroResult(session, retro_id, outcome.result, stamp(nowMs()));
        code = null;
      } else code = outcome.code ?? retroFailures.noResult;
    } catch (error) {
      code = ownCode(error);
    }
    const stillOpen = (await readRetroDocument(session, retro_id))?.retro?.state === 'investigating';
    if (stillOpen) await failRetro(session, retro_id, code ?? retroFailures.session, stamp(nowMs()));
    await recordRetroUsage(session, retro_id, await usageOf(attempt));
  }

  /** An attempt of an earlier process: its unit is asked to stop, and the Retro fails spent (there is one attempt only). */
  async function reconcileInterrupted(retro: { retro_id: string; state: string }) {
    if (retro.state !== 'investigating' || running.has(retro.retro_id)) return;
    const document = await readRetroDocument(session, retro.retro_id);
    if (!document?.attempt) return;
    if (document.attempt.environment.invocation) await ports?.environment.stop(document.attempt.environment as InvestigationRecord).catch(() => unconfirmed);
    await failRetro(session, retro.retro_id, retroFailures.interrupted, stamp(nowMs()));
  }

  /** The first Retro waiting for its one attempt starts it now; a paused installation starts none. */
  async function launchNext() {
    if (!ports || deps.stopped() || (await deps.paused())) return;
    const next = (await readRetros(session)).find(retro => retro.state === 'investigating' && !running.has(retro.retro_id));
    if (!next || (await readRetroDocument(session, next.retro_id))?.attempt) return;
    const attempt = `r${next.sequence}-${randomBytes(4).toString('hex')}`;
    const intent = await ports.environment.plan(attempt);
    const started = await startRetroAttempt(session, next.retro_id, { attempt, startedAt: stamp(nowMs()), environment: intent, skillPack: null });
    if (!started) return;
    // The attempt starts on its own turn of the event loop: the pass runs inside the polling cycle's commit, and the attempt's own commits
    // (its pack, its invocation, its result) wait for that commit to close, never for the attempt to end.
    let finish!: () => void;
    const done = new Promise<void>(resolve => (finish = resolve));
    running.set(next.retro_id, done);
    setImmediate(() => {
      void attemptOf(next.retro_id, attempt)
        .catch(() => {})
        .finally(() => {
          running.delete(next.retro_id);
          finish();
        });
    });
  }

  return {
    /** One pass: an attempt left open by another process is stopped and spent, then the next Retro is launched. */
    async pass() {
      // A Factory definition without the `retro` block registers no Retro and investigates none: the pass reads nothing at all.
      if (deps.stopped() || !deps.options) return;
      const retros = await readRetros(session);
      // No Retro was ever registered: nothing to reconcile and nothing to launch, and this pass reads nothing else of the installation.
      if (!retros.length) return;
      for (const retro of retros) await reconcileInterrupted(retro);
      await launchNext();
    },
    /** Controller stop: every attempt running here has its environment stopped, so its session ends and the Retro is settled. */
    async stop() {
      await Promise.allSettled([...running.values()]);
    },
    /** Resolves when no attempt of this process is running (tests and the stop wait on it). */
    idle: () => Promise.allSettled([...running.values()]).then(() => undefined),
    /** The Retros whose attempt this process runs (the tests observe what one pass started). */
    active: () => [...running.keys()],
  };
}
export type Retrospections = ReturnType<typeof createRetrospections>;

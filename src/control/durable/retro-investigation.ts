import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { InvestigationIntent, InvestigationRecord, InvestigationStop } from '../../sandbox/index.js';
import type { RetroOptions, RetroPorts } from '../types.js';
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
} from './retro.js';
import type { Session } from './store.js';

// The ONE attempt of a Retro: the Retrospector is launched in its Investigation Environment with the index of each handed Work and the
// clone of the repository at the tip of its base, both read-only, and its result is recorded through the completion tool of its session.
// An attempt that ends without a result, or whose result is refused until the session ends, fails the Retro and leaves every Work of it
// eligible. Nothing is retried.

type Activation = Awaited<ReturnType<RetroPorts['retrospector']['activate']>>;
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
export type RetroFailureCode = (typeof retroFailures)[keyof typeof retroFailures];

/** The reason of a Correction, as the index lists it. */
const reasonOf = (reason: { code: string; subject?: string | null }) => ({ code: reason.code, subject: reason.subject ?? null });

/** The moments of the Work's record, oldest first: what happened to it and when. */
function timelineOf(work: WorkRecord): { at: string; what: string }[] {
  const moments: { at: string; what: string }[] = [{ at: work.authorization.observedAt, what: 'admitted' }];
  for (const execution of [...work.previousExecutions, ...(work.execution ? [work.execution] : [])]) {
    const which = execution === work.execution ? 'current Execution' : 'earlier Execution';
    moments.push({ at: execution.slot.reservedAt, what: `${which} (${execution.mode}) reserved` });
    if (execution.start) moments.push({ at: execution.start.confirmedAt, what: `${which} started` });
    if (execution.end)
      moments.push({ at: execution.end.at, what: `${which} ended: ${execution.end.outcome}${execution.end.code ? ` (${execution.end.code})` : ''}` });
  }
  for (const correction of work.corrections ?? []) moments.push({ at: correction.openedAt, what: `Correction ${correction.correctionId} opened` });
  for (const correction of work.corrections ?? []) moments.push({ at: correction.closedAt, what: `Correction ${correction.correctionId} closed: ${correction.outcome}` });
  if (work.correction) moments.push({ at: work.correction.openedAt, what: `Correction ${work.correction.correctionId} under way` });
  if (work.cancellation) moments.push({ at: work.cancellation.requestedAt, what: 'cancelled by the operator' });
  if (work.publication?.requestedAt) moments.push({ at: work.publication.requestedAt, what: `publication requested (${work.publication.state})` });
  for (const report of work.incorporationReports ?? []) moments.push({ at: report.recordedAt, what: 'human change incorporated' });
  return moments.sort((left, right) => left.at.localeCompare(right.at));
}

/** The executions of the Work, oldest first (the current one last). */
const executionsOfWork = (work: WorkRecord) => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];

/**
 * The index of one handed Work as the Factory writes it: the timeline, the signals, the reasons of the Corrections, the human repair
 * requests, the human commits incorporated, the Opinions, the Findings, the Treatments, the Validations and the cost. Nothing of the Host.
 */
export function retroIndexFacts(work: WorkRecord, costUsd: number | null): RetroWorkIndex {
  const executions = executionsOfWork(work);
  const reviews = executions.flatMap(execution => execution.review?.rounds ?? []);
  const refusals = (gate: 'preservation' | 'description') =>
    executions.reduce(
      (total, execution) =>
        total +
        (gate === 'preservation'
          ? (execution.preservationGate?.attempts.filter(attempt => attempt.outcome === 'refused').length ?? 0)
          : (execution.publicationDescriptionGate?.attempts.length ?? 0) + (execution.inBootPublication?.descriptionGate?.attempts.length ?? 0)),
      0,
    );
  return {
    ticket: `${work.ticket.repository}#${work.ticket.number}`,
    repository: work.repository.repository,
    result: work.result,
    costUsd,
    signals: difficultWorkSignals({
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
    }),
    timeline: timelineOf(work),
    corrections: (work.corrections ?? []).flatMap(correction => correction.reasons.map(reason => ({ at: correction.openedAt, ...reasonOf(reason) }))),
    humanRepairs: (work.feedback?.requests ?? []).map(request => ({ at: request.recordedAt, what: `human repair request: ${request.code}` })),
    humanCommits: (work.incorporationReports ?? []).map(report => ({ at: report.recordedAt, commit: report.publishedTip, summary: report.body })),
    opinions: reviews.flatMap(round =>
      Object.entries(round.reviewers).flatMap(([role, reviewer]) =>
        reviewer.opinion ? [{ round: round.round, role, conclusion: reviewer.opinion.conclusion, code: reviewer.opinion.code }] : [],
      ),
    ),
    findings: reviews.flatMap(round =>
      Object.entries(round.reviewers).flatMap(([role, reviewer]) => (reviewer.opinion?.findings ?? []).map(finding => ({ round: round.round, role, summary: finding.summary }))),
    ),
    treatments: reviews.flatMap(round =>
      (round.declarations?.treatments ?? []).map(treatment => ({
        round: round.round,
        role: treatment.role,
        finding: treatment.findingId,
        outcome: treatment.outcome,
        justification: treatment.justification ?? null,
      })),
    ),
    validations: [
      ...executions.flatMap(execution =>
        (execution.preservationGate?.attempts ?? []).map(attempt => ({ at: attempt.at, gate: 'preservation', outcome: attempt.outcome, code: attempt.code ?? null })),
      ),
      ...(work.readiness ? [{ at: work.readiness.since, gate: 'readiness', outcome: work.readiness.internal, code: null }] : []),
    ],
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

/**
 * The Retros of an installation: an attempt left open by another process is stopped and spent, and the first Retro `investigating` without
 * an attempt of this process starts its Retrospector. A paused installation starts none; an attempt already running goes on.
 */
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

  /** An agent that ended without reporting: observed until the environment confirms the attempt ceased. */
  async function agentGone(record: InvestigationRecord | null): Promise<{ status: 'failure'; code: string }> {
    for (;;) {
      await sleep(ports?.agentWatchMs ?? agentWatchMs);
      if (!record) return { status: 'failure', code: retroFailures.session };
      const observed = await ports!.environment.observe(record).catch(() => unconfirmed);
      if (observed.cessationConfirmed) return { status: 'failure', code: retroFailures.session };
    }
  }

  /**
   * The attempt itself: activate the Retrospector, open the environment with its agent, give it the index and the clone read-only, wait for
   * its session and settle the Retro. The investigation clock runs from the start commit.
   */
  async function attemptOf(retro_id: string, attempt: string, startedAt: number) {
    const portsNow = ports!;
    const record = (await readRetroDocument(session, retro_id))?.retro;
    if (!record || record.state !== 'investigating') return;
    const works = (await readWorks(session)).filter(work => record.works.some(chosen => chosen.work_id === work.work_id));
    const configured = portsNow.repositories.find(item => item.repository.toLowerCase() === record.repository.toLowerCase());
    const repositoryId = works[0]?.repository.repositoryId;
    let end: string = retroFailures.session;
    let activation: Activation | undefined;
    let opened: Extract<Awaited<ReturnType<RetroPorts['environment']['open']>>, { status: 'success' }> | undefined;
    const stop = () => (opened ? portsNow.environment.stop(opened.record).catch(() => unconfirmed) : Promise.resolve(unconfirmed));
    const deadline = deadlineOf((settings?.investigationMinutes ?? 60) * 60_000, sleep, stop);
    try {
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      if (!configured || repositoryId === undefined) throw new Error(retroFailures.clone);
      const intent: InvestigationIntent = await portsNow.environment.plan(attempt);
      const facts = works.map((work, position) => retroIndexFacts(work, record.works[position]?.costUsd ?? null));
      activation = await portsNow.retrospector.activate({
        attempt,
        activation: retrospectorActivation({
          works: works.map((work, position) => ({
            ticket: `${work.ticket.repository}#${work.ticket.number}`,
            signals: facts[position]!.signals,
            file: `${work.work_id}.md`,
          })),
          clone: { path: `/repos/${retroMountNames.clone}`, repository: configured.repository, base: configured.base, commit: '' },
          outputs: { repository: settings?.repository ?? true, factory: settings?.factory ?? true },
          remainingMs: Math.max(0, (settings?.investigationMinutes ?? 60) * 60_000),
        }),
        host: {
          async conclude(result) {
            const open = (await readRetroDocument(session, retro_id))?.retro;
            if (open?.state !== 'investigating')
              return { status: 'refused' as const, errors: [{ code: 'RETRO_NOT_INVESTIGATING', message: 'This Retro is no longer being investigated; nothing was recorded. Stop here.' }] };
            const checked = validateRetroResult(result, {
              handed: open.works.map(work => ({ work_id: work.work_id, ticket: work.ticket })),
              investigatedWorks: settings?.investigatedWorks ?? 5,
              outputs: { repository: settings?.repository ?? true, factory: settings?.factory ?? true },
            });
            if (!checked.valid) return { status: 'refused' as const, errors: checked.errors };
            const recorded = await recordRetroResult(session, retro_id, { works: checked.works, candidates: checked.candidates }, stamp(nowMs()));
            return recorded === 'recorded'
              ? { status: 'recorded' as const }
              : { status: 'refused' as const, errors: [{ code: 'RETRO_NOT_INVESTIGATING', message: 'This Retro is no longer being investigated; nothing was recorded. Stop here.' }] };
          },
        },
      });
      await recordRetroPack(session, retro_id, activation.skillPack);
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      if (deadline.due()) throw new Error(retroFailures.timeExhausted);
      const environment = await portsNow.environment.open(intent, { limits: portsNow.limits, agent: activation.agent });
      if (environment.status === 'failure') throw new Error(retroFailures.environment);
      opened = environment;
      await recordRetroInvocation(session, retro_id, environment.record.invocation);
      // The two inputs of the Retrospector, written in the attempt's own host directory and mounted read-only: a work per file, so one
      // index is read as data and no path of the Host travels in the prompt.
      const index = join(environment.mounts, retroMountNames.index);
      await mkdir(index, { recursive: true, mode: 0o700 });
      for (const [position, work] of works.entries())
        await writeFile(join(index, `${work.work_id}.md`), retroWorkIndexText(facts[position]!), { mode: 0o600 });
      await portsNow.environment.mountReadOnly(attempt, { name: retroMountNames.index, source: index });
      const cloned = await portsNow.clones.create({
        directory: environment.mounts,
        name: retroMountNames.clone,
        repository: configured.repository,
        repositoryId,
        installationId: configured.installationId,
        base: configured.base,
      });
      if (cloned.status !== 'success') throw new Error(retroFailures.clone);
      await portsNow.environment.mountReadOnly(attempt, { name: retroMountNames.clone, source: cloned.path });
      const completion = await Promise.race([activation.completed, agentGone(opened.record)]);
      if (completion.status === 'failure') end = completion.code;
      else if (completion.concluded) end = 'RECORDED';
      else end = deadline.due() ? retroFailures.timeExhausted : retroFailures.noResult;
    } catch (error) {
      // Allowlisted codes only: never an exception text, a provider output or a path.
      const named = error instanceof Error ? error.message : '';
      end = /^[A-Z][A-Z0-9_]{2,63}$/.test(named) ? named : retroFailures.session;
    }
    await deadline.cancel();
    await activation?.close().catch(() => {});
    if (opened) {
      const cessation = await portsNow.environment.stop(opened.record).catch(() => unconfirmed);
      if (cessation.cessationConfirmed) await portsNow.environment.close(opened.record).catch(() => {});
    }
    // The session file is written while the agent runs: what the session cost is read once the attempt ceased, never from its report.
    const usage = await portsNow.usage(attempt).catch(() => ({ state: 'unavailable' as const, code: 'RETRO_SESSION_UNREADABLE' }));
    const stillOpen = (await readRetroDocument(session, retro_id))?.retro?.state === 'investigating';
    if (stillOpen) await failRetro(session, retro_id, end, stamp(nowMs()));
    await recordRetroUsage(
      session,
      retro_id,
      usage.state === 'read'
        ? { state: 'measured', usd: usage.entries.reduce((total, entry) => total + (entry.cost ?? 0), 0), code: null }
        : { state: 'unavailable', usd: null, code: usage.code ?? null },
    );
  }

  /** One pass: an attempt of an earlier process is stopped and spent; the first Retro waiting starts its one attempt. */
  async function pass(): Promise<void> {
    if (deps.stopped()) return;
    const retros = await readRetros(session);
    for (const retro of retros) {
      if (retro.state !== 'investigating' || running.has(retro.retro_id)) continue;
      const document = await readRetroDocument(session, retro.retro_id);
      if (!document?.attempt) continue;
      if (document.attempt.environment.invocation)
        await ports?.environment.stop(document.attempt.environment as InvestigationRecord).catch(() => unconfirmed);
      await failRetro(session, retro.retro_id, retroFailures.interrupted, stamp(nowMs()));
    }
    if (!ports || deps.stopped() || (await deps.paused())) return;
    const next = (await readRetros(session)).find(retro => retro.state === 'investigating' && !running.has(retro.retro_id));
    if (!next || (await readRetroDocument(session, next.retro_id))?.attempt) return;
    const attempt = `r${next.sequence}-${randomBytes(4).toString('hex')}`;
    const startedAt = nowMs();
    const intent = await ports.environment.plan(attempt);
    const started = await startRetroAttempt(session, next.retro_id, { attempt, startedAt: stamp(startedAt), environment: intent, skillPack: null });
    if (!started) return;
    running.set(
      next.retro_id,
      attemptOf(next.retro_id, attempt, startedAt)
        .catch(() => {})
        .finally(() => void running.delete(next.retro_id)),
    );
  }

  return {
    pass,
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

import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reviewerResubmissionsPerAttempt } from '../../contracts/index.js';
import type { InvestigationIntent, InvestigationRecord } from '../../sandbox/index.js';
import { agentWatchMs, investigationDeadline, unconfirmedStop, watchAgentGone } from './investigation-attempt.js';
import type { ExecutionView, RetroOptions, RetroPorts, RetrospectorConclusion, RetrospectorPorts, RetroSummaryView } from '../types.js';
import { ticketLabel } from '../rules/admission.js';
import { executionsOf } from '../rules/executions.js';
import type { RetroCandidateRejection, RetroCandidateView as RetroResultCandidate, RetroWorkResult } from '../rules/retro-result.js';
import { difficultWorkSignals } from '../rules/retro.js';
import { retroDue } from '../rules/retro-schedule.js';
import { retroWorkIndexText, type RetroWorkIndex } from '../rules/retro-index.js';
import { retrospectorActivation } from '../rules/retro-prompt.js';
import { validateRetroResult } from '../rules/retro-result.js';
import { readWorks, type WorkRecord } from './work-record.js';
import {
  enqueueRetro,
  failRetro,
  passedWorks,
  readRetroDocument,
  readRetros,
  retroActiveFor,
  retroAvailableOutputs,
  scheduleFactsOf,
  startQueuedRetro,
  recordRetroInvocation,
  recordRetroPack,
  recordRetroResult,
  recordRetroUsage,
  startRetroAttempt,
  workFactsOf,
  type RetroUsageRecord,
} from './retro.js';
import type { Session } from './store.js';

// The schedule, the installation's queue and the ONE attempt of a Retro: a due repository enters the queue and the queue starts one Retro
// at a time. The Retrospector is launched in its Investigation Environment with the index of each handed Work and the clone of the
// repository at the tip of its base, both read-only, and its result is recorded through the completion tool of its session. A result
// outside the format is refused with a resend request in the same session, within the Reviewers' limit; once the limit is spent the
// attempt fails with the code. An attempt that ends without a result fails the Retro and leaves every Work of it eligible. Nothing is
// retried.

type Activation = Awaited<ReturnType<RetroPorts['retrospector']['activate']>>;
type Opened = Extract<Awaited<ReturnType<RetroPorts['environment']['open']>>, { status: 'success' }>;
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
  invalidResult: 'RETRO_RESULT_INVALID',
} as const;

/** What the session of the attempt hands over before its session ends: the result it registered, or why it did not. */
type Taken = {
  result?: {
    works: readonly RetroWorkResult[];
    candidates: readonly RetroResultCandidate[];
    rejected: readonly RetroCandidateRejection[];
  };
  /** The code of the validation that refused the result outside the format: the attempt fails with it, and nothing is recorded. */
  invalid?: string;
  /** How many results the session registered and the Factory refused: the resend requests it already carried. */
  resubmissions: number;
};

/** What the clone of the Retro's repository is made from: the repository, the branch of its base and the identities of the fetch. */
type CloneFacts = { repository: string; base: string; repositoryId: number; installationId: number };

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
  const executions = executionsOf(work);
  const current = work.execution;
  // A moment the record does not date (an older record, a partial one) is left out: the timeline never invents an instant.
  return [...otherMoments(work), ...executions.flatMap(execution => executionMoments(execution, execution === current)), ...correctionMoments(work)]
    .filter(moment => typeof moment.at === 'string' && moment.at.length > 0)
    .sort((left, right) => left.at.localeCompare(right.at));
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

/**
 * The declared gates of the Work: the gate of the repository its Builder declared on delivery, with the result it declared of each and the
 * reason it gave for a failure or a gate not run.
 */
function gateFacts(executions: readonly ExecutionView[]) {
  return executions.flatMap(execution => {
    const verification = execution.review?.verification;
    if (verification) return verification.gates.map(gate => ({ at: verification.at, gate: gate.id, outcome: gate.outcome, reason: gate.reason }));
    // A Work recorded before the end-of-Execution verification: the last capture of its Builder declared the same gates.
    const captured = [...(execution.review?.rounds ?? [])].reverse().find(round => (round.declarations?.gates.length ?? 0) > 0);
    const at = captured?.handoff.at;
    if (at === undefined) return [];
    return (captured?.declarations?.gates ?? []).map(gate => ({ at, gate: gate.id, outcome: gate.outcome, reason: gate.reason }));
  });
}

/** The reasons of the Work's Corrections, the closed ones and the one under way, each at the moment its Correction opened. */
function correctionReasons(work: WorkRecord) {
  return [...(work.corrections ?? []), ...(work.correction ? [work.correction] : [])].flatMap(correction =>
    (correction.reasons ?? []).map(reason => ({ at: correction.openedAt, code: reason.code, subject: reason.subject ?? null })),
  );
}

/**
 * The index of one handed Work as the Factory writes it: the timeline, the signals, the reasons of the Corrections, the human repair
 * requests, the human commits incorporated, the Opinions, the Findings, the Treatments, the declared gates and the cost. Nothing of the Host.
 */
export function retroIndexFacts(work: WorkRecord, costUsd: number | null): RetroWorkIndex {
  const executions = executionsOf(work);
  const rounds = roundsOfWork(executions);
  const review = reviewFacts(rounds);
  // The signals say what made the Work difficult, read exactly as the rule that chose it reads them.
  const facts = workFactsOf(work, { details: true, passed: false, costUsd: costUsd ?? 0 });
  return {
    ticket: facts.ticket,
    repository: work.repository.repository,
    result: work.result,
    costUsd,
    signals: difficultWorkSignals(facts),
    timeline: timelineOf(work),
    corrections: correctionReasons(work),
    humanRepairs: (work.feedback?.requests ?? []).map(request => ({ at: request.recordedAt, what: `human repair request: ${request.code}` })),
    humanCommits: (work.incorporationReports ?? []).map(report => ({ at: report.recordedAt, commit: report.publishedTip, summary: report.body })),
    ...review,
    gates: gateFacts(executions),
  };
}

/** The code an exception carries when it is one of the Retro's own (never an exception text, a provider output or a path). */
const ownCode = (error: unknown) => (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : retroFailures.session);

/** One hand of the investigation: the Retro's attempts of this installation, one at a time, never reattached. */
export function createRetroInvestigations(deps: {
  session: Session;
  options: RetroOptions | undefined;
  ports: RetroPorts | undefined;
  paused(): Promise<boolean>;
  stopped(): boolean;
  /** The installation's calendar instant, in ISO: the Retro period and the start of each Retro run on it. */
  now(): string;
  /** What one Work spent, in dollars of the SDK's estimate: the tie-break between Works with the same number of signals. */
  cost(work: WorkRecord): Promise<number>;
}) {
  const { session, ports } = deps;
  /** Attempts whose session this process runs (memory only): an attempt of another process is never reattached. */
  const running = new Map<string, Promise<void>>();
  /** The environment each attempt running here opened, so a controller stop ends their sessions instead of waiting them out. */
  const openAttempts = new Map<string, InvestigationRecord>();
  // A sleep that never ends early has a signal of its own, so the two clocks take the same argument.
  const forever = new AbortController();
  const sleep = (ms: number, signal: AbortSignal = forever.signal) =>
    ports?.clock ? ports.clock.sleep(ms, signal) : delay(ms, undefined, { ref: false, signal }).catch(() => {});
  const nowMs = () => (ports?.clock ? ports.clock.now() : Date.now());
  const stamp = (at: number) => new Date(at).toISOString();
  const settings = deps.options?.settings;
  const investigatedWorks = settings?.investigatedWorks ?? 5;
  const outputs = (repository: string) => retroAvailableOutputs(deps.options, repository);
  const minutes = () => (settings?.investigationMinutes ?? 60) * 60_000;

  /** An agent that ended without reporting: observed until the environment confirms the attempt ceased or its attempt left this process. */
  async function agentGone(record: InvestigationRecord | null, retro_id: string): Promise<{ status: 'failure'; code: string }> {
    return watchAgentGone({
      record,
      watchMs: ports?.agentWatchMs ?? agentWatchMs,
      sleep: ms => sleep(ms),
      observe: observed => ports!.environment.observe(observed),
      running: () => running.has(retro_id),
      code: retroFailures.session,
    });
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
  async function accept(retro_id: string, conclusion: RetrospectorConclusion, commits: readonly string[]) {
    const open = (await readRetroDocument(session, retro_id))?.retro;
    if (open?.state !== 'investigating') return { status: 'refused' as const, errors: notInvestigating.errors };
    const checked = validateRetroResult(conclusion.result, {
      handed: open.works.map(work => ({ work_id: work.work_id, ticket: work.ticket })),
      investigatedWorks,
      outputs: outputs(open.repository),
      commits,
      secretCandidates: conclusion.withheldSecrets,
    });
    return checked.valid
      ? { status: 'recorded' as const, result: { works: checked.works, candidates: checked.candidates, rejected: checked.rejected } }
      : { status: 'refused' as const, errors: checked.errors };
  }

  /**
   * The answer of one registration: recorded; or refused with its errors, going back to the session as a resend request while the limit of
   * the Reviewers' resend requests lasts; or terminal once the limit is spent, with the code that fails the attempt.
   */
  function concludeRefused(taken: Taken, errors: { code: string; message: string }[]) {
    if (errors.every(error => error.code === 'RETRO_NOT_INVESTIGATING')) return { status: 'refused' as const, errors, terminal: true };
    taken.resubmissions += 1;
    const terminal = taken.resubmissions > reviewerResubmissionsPerAttempt;
    if (terminal) taken.invalid = errors[0]?.code ?? retroFailures.invalidResult;
    return { status: 'refused' as const, errors, terminal };
  }

  /** The activation of the attempt: the prompt from the Works and the two paths the environment gave the mounts. */
  async function activateAttempt(
    retro_id: string,
    taken: Taken,
    attempt: string,
    works: readonly WorkRecord[],
    facts: readonly RetroWorkIndex[],
    clone: { repository: string; base: string },
    mounted: { index: string; clone: string; commit: string; commits: readonly string[] },
  ) {
    return ports!.retrospector.activate({
      attempt,
      activation: retrospectorActivation({
        works: works.map((work, position) => ({
          ticket: ticketLabel(work.ticket),
          signals: facts[position]!.signals,
          file: `${work.work_id}.md`,
        })),
        clone: { repository: clone.repository, base: clone.base, path: mounted.clone, commit: mounted.commit },
        indexDirectory: mounted.index,
        outputs: outputs(clone.repository),
        investigatedWorks,
        remainingMs: minutes(),
      }),
      host: {
        conclude: async conclusion => {
          if (taken.invalid !== undefined) return { status: 'refused' as const, errors: notInvestigating.errors, terminal: true };
          const answer = await accept(retro_id, conclusion, mounted.commits);
          if (answer.status === 'refused') return concludeRefused(taken, answer.errors);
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
    const listed = await ports!.clones.commits(cloned.path);
    if (listed.status !== 'success') throw new Error(retroFailures.clone);
    const mountedClone = await ports!.environment.mountReadOnly(attempt, { name: retroMountNames.clone, source: cloned.path });
    return { index: mountedIndex.path, clone: mountedClone.path, commit: cloned.commit, commits: listed.commits };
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
    const taken: Taken = { resubmissions: 0 };
    let activation: Awaited<ReturnType<RetrospectorPorts['activate']>> | undefined;
    let opened: Opened | undefined;
    const stop = () => (opened ? portsNow.environment.stop(opened.record).catch(() => unconfirmedStop) : Promise.resolve(unconfirmedStop));
    const deadline = investigationDeadline(minutes(), sleep, stop);
    try {
      const attemptEnvironment = await openAttempt(attempt, works, facts, clone);
      opened = attemptEnvironment.opened;
      openAttempts.set(retro_id, opened.record);
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      if (deadline.due()) throw new Error(retroFailures.timeExhausted);
      activation = await activateAttempt(retro_id, taken, attempt, works, facts, clone, attemptEnvironment.mounted);
      await recordRetroPack(session, retro_id, attemptEnvironment.started.skillPack);
      await recordRetroInvocation(session, retro_id, opened.record.invocation);
      const completion = await Promise.race([activation.completed, agentGone(opened.record, retro_id)]);
      return { code: activationDone(completion, deadline.due()), result: taken.result, invalid: taken.invalid };
    } finally {
      await deadline.cancel();
      await activation?.close().catch(() => {});
      if (opened) {
        const cessation = await portsNow.environment.stop(opened.record).catch(() => unconfirmedStop);
        if (cessation.cessationConfirmed) await portsNow.environment.close(opened.record).catch(() => {});
        openAttempts.delete(retro_id);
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

  /** The Works the Retro handed over and their index facts, with what each cost when the Retro started. */
  async function attemptInputs(retro_id: string) {
    const record = (await readRetroDocument(session, retro_id))!.retro!;
    const works = (await readWorks(session)).filter(work => record.works.some(chosen => chosen.work_id === work.work_id));
    const costs = new Map(record.works.map(chosen => [chosen.work_id, chosen.costUsd] as const));
    const facts = works.map(work => retroIndexFacts(work, costs.get(work.work_id) ?? null));
    return { works, facts };
  }

  /** The completion commit of the attempt: the result it took, or the failure with its code while the Retro is investigating. */
  async function settleAttempt(retro_id: string, taken: Taken['result'], code: string | null, tickets: number) {
    if (taken) {
      await recordRetroResult(session, retro_id, taken, stamp(nowMs()), tickets);
      return;
    }
    if ((await readRetroDocument(session, retro_id))?.retro?.state === 'investigating')
      await failRetro(session, retro_id, code ?? retroFailures.session, stamp(nowMs()));
  }

  /** The whole attempt: settled with its code (or none) and its cost, whatever threw. */
  async function attemptOf(retro_id: string, attempt: string, tickets: number) {
    let code: string | null = null;
    let taken: Taken['result'];
    try {
      const { works, facts } = await attemptInputs(retro_id);
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      const outcome = await investigate(retro_id, attempt, works, facts);
      taken = outcome.result;
      if (!taken) code = outcome.invalid ?? outcome.code ?? retroFailures.noResult;
    } catch (error) {
      code = ownCode(error);
    }
    // The cost is recorded before the Retro settles: once the Operator sees it completed or failed, its cost is already there.
    await recordRetroUsage(session, retro_id, await usageOf(attempt));
    await settleAttempt(retro_id, taken, code, tickets);
  }

  /** An attempt of an earlier process: its unit is asked to stop, and the Retro fails spent (there is one attempt only). */
  async function reconcileInterrupted(retro: { retro_id: string; state: string }) {
    if (retro.state !== 'investigating' || running.has(retro.retro_id)) return;
    const document = await readRetroDocument(session, retro.retro_id);
    if (!document?.attempt) return;
    if (document.attempt.environment.invocation)
      await ports?.environment.stop(document.attempt.environment as InvestigationRecord).catch(() => unconfirmedStop);
    await failRetro(session, retro.retro_id, retroFailures.interrupted, stamp(nowMs()));
  }

  /** The schedule of one pass: every served repository whose Retro is due enters the queue, once. */
  async function scheduleDue() {
    const options = deps.options;
    if (!options) return;
    const enabled = options.repositories.filter(repository => retroActiveFor(options, repository));
    if (!enabled.length) return;
    const [records, works, passed] = await Promise.all([readRetros(session), readWorks(session), passedWorks(session)]);
    const at = deps.now();
    const now = Date.parse(at);
    for (const repository of enabled) {
      const facts = scheduleFactsOf(records, repository, works, passed);
      if (retroDue({ everyDays: options.settings.everyDays, now, ...facts })) await enqueueRetro(session, repository, at);
    }
  }

  /** Runs the attempt of one Retro on its own turn of the event loop and keeps it active until it settles. */
  function run(retro_id: string, attempt: string, tickets: number) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => (finish = resolve));
    running.set(retro_id, done);
    setImmediate(() => {
      void attemptOf(retro_id, attempt, tickets)
        .catch(() => {})
        .finally(() => {
          running.delete(retro_id);
          finish();
        });
    });
  }

  /** Launches the attempt of the Retro that is already investigating when it has none; one attempt of this process at a time. */
  async function launchPending(retros: readonly RetroSummaryView[]) {
    const options = deps.options;
    if (!options || !ports || deps.stopped() || (await deps.paused()) || running.size) return;
    const next = retros.find(retro => retro.state === 'investigating');
    if (!next || (await readRetroDocument(session, next.retro_id))?.attempt) return;
    const attempt = `r${next.sequence}-${randomBytes(4).toString('hex')}`;
    const intent = await ports.environment.plan(attempt);
    const started = await startRetroAttempt(session, next.retro_id, { attempt, startedAt: stamp(nowMs()), environment: intent, skillPack: null });
    if (!started) return;
    // The attempt starts on its own turn of the event loop: the pass runs inside the polling cycle, and the attempt's own commits (its
    // pack, its invocation, its result) wait for that pass to close, never for the attempt to end.
    run(next.retro_id, attempt, options.settings.tickets);
  }

  /**
   * The queue's turn: one Retro of the installation runs at a time. A Retro still publishing holds the queue until it concludes; with
   * none investigating or publishing, the first queued Retro starts. A paused installation starts none.
   */
  async function startNext(retros: readonly RetroSummaryView[]) {
    if (await deps.paused()) return;
    if (retros.some(retro => retro.state === 'investigating')) return launchPending(retros);
    if (retros.some(retro => retro.state === 'publishing')) return;
    const next = retros.find(retro => retro.state === 'queued');
    if (!next) return;
    const started = await startQueuedRetro(session, next.retro_id, { now: deps.now, cost: deps.cost });
    if (started?.state === 'investigating') await launchPending(await readRetros(session));
  }

  return {
    /** One pass: interrupted attempts are stopped and spent, due repositories enter the queue, and one Retro starts at a time. */
    async pass() {
      // A Factory definition without the `retro` block registers no Retro and investigates none: the pass reads nothing at all.
      if (deps.stopped() || !deps.options) return;
      const retros = await readRetros(session);
      for (const retro of retros) await reconcileInterrupted(retro);
      await scheduleDue();
      if (deps.stopped()) return;
      await startNext(await readRetros(session));
    },
    /** Controller stop: every attempt running here has its environment stopped, so its session ends and the Retro is settled. */
    async stop() {
      if (ports) for (const record of openAttempts.values()) await ports.environment.stop(record).catch(() => unconfirmedStop);
      await Promise.allSettled([...running.values()]);
    },
    /** Resolves when no attempt of this process is running (tests and the stop wait on it). */
    idle: () => Promise.allSettled([...running.values()]).then(() => undefined),
    /** The Retros whose attempt this process runs (the tests observe what one pass started). */
    active: () => [...running.keys()],
  };
}

import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { preservedSessionCopyName, reviewerResubmissionsPerAttempt, type RetroSessionRead } from '../../contracts/index.js';
import type { InvestigationEnvironmentPort, InvestigationIntent, InvestigationRecord, InvestigationStop } from '../../sandbox/index.js';
import { agentWatchMs, investigationDeadline, unconfirmedStop, watchAgentGone } from './investigation-attempt.js';
import { investigationHold } from '../rules/investigation-wait.js';
import { readCredentialWaits, registerInvestigationSuccess } from './credential-waits.js';
import type { ExecutionView, RetroOptions, RetroPorts, RetrospectorConclusion, RetroSummaryView, TriageClock } from '../types.js';
import { ticketLabel } from '../rules/admission.js';
import { executionsOf } from '../rules/executions.js';
import { attemptDiagnosis, chargeOfEnd, interruptedAttemptSpentMs, interruptedEndCode, limitsInForce, type AttemptDiagnosis } from '../rules/investigation.js';
import type { RetroCandidateRejection, RetroCandidateView as RetroResultCandidate, RetroWorkResult } from '../rules/retro-result.js';
import { retroDue } from '../rules/retro-schedule.js';
import {
  afterRetroAttempt,
  difficultWorkSignals,
  holdsRetroCapacity,
  retroAttemptsExhausted,
  retroBalance,
  retroCancelledByOperator,
  retroTimeExhausted,
  type RetroBudget,
} from '../rules/retro.js';
import { retroSessionRequest, retroWorkIndexText, type RetroIndexSession, type RetroWorkIndex } from '../rules/retro-index.js';
import { retrospectorActivation } from '../rules/retro-prompt.js';
import { retroResultNotRecorded, validateRetroResult } from '../rules/retro-result.js';
import { readWorks, type WorkRecord } from './work-record.js';
import {
  enqueueRetro,
  endRetroAttempt,
  failRetro,
  cancelRetroByDefinition,
  fixRetroLimits,
  recordRetroDiagnosis,
  passedWorks,
  readRetroDocument,
  readRetroDocuments,
  readRetros,
  retroResultRecorded,
  recordRetroAttemptUsage,
  recordRetroCessation,
  retroActiveFor,
  retroWithdrawal,
  retroAvailableOutputs,
  scheduleFactsOf,
  startQueuedRetro,
  recordRetroInvocation,
  recordRetroPack,
  recordRetroResult,
  startRetroAttempt,
  workFactsOf,
  type RetroAttempt,
  type RetroAttemptEnd,
  type RetroDocument,
  type RetroUsageRecord,
} from './retro.js';
import type { Session } from './store.js';

// The schedule, the installation's queue and each attempt of a Retro: a due repository enters the queue and the queue starts one Retro
// at a time. The Retrospector is launched in its Investigation Environment with the index of each handed Work, the sessions of its
// Executions and the clone of the repository at the tip of its base, all read-only, and its result is recorded through the completion
// tool of its session. A result outside the format is refused with a resend request in the same session, within the Reviewers' limit;
// once the limit is spent the attempt fails with the code. An attempt that fails for a transient reason gives way to the next until the
// attempts or the investigation time run out; a failed or cancelled Retro leaves every Work of it eligible. One attempt runs at a time,
// and the next one starts only after the environment confirms the stop of the previous one.

type Activation = Awaited<ReturnType<RetroPorts['retrospector']['activate']>>;
type Opened = Extract<Awaited<ReturnType<RetroPorts['environment']['open']>>, { status: 'success' }>;
/** The names of the read-only mounts of an attempt: the environment shows them as `/repos/<name>`. */
export const retroMountNames = { index: 'index', sessions: 'sessions', clone: 'clone' } as const;

/** Why an attempt or a Retro ends without a result. */
export const retroFailures = {
  noResult: retroResultNotRecorded,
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
  const which = `${current ? 'current Execution' : 'earlier Execution'} ${execution.executionId}`;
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
 * requests, the human commits incorporated, the Opinions, the Findings, the Treatments, the declared gates and the cost. The sessions the
 * attempt mounts are added by the caller that handed them over. Nothing of the Host.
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

/**
 * Writes the preserved sessions of the handed Works into the attempt's own directory and mounts it read-only: every session is read
 * confined, so an unsafe, altered or missing one is left out and its Work's index names its code. Nothing else of the runtime tree or of
 * the Records area is copied, no Work the Retro did not hand over is read, and the attempt's close removes the copies. Returns what each
 * Work's index lists.
 */
export async function mountRetroSessions(input: {
  attempt: string;
  mounts: string;
  works: readonly WorkRecord[];
  environment: Pick<InvestigationEnvironmentPort, 'mountReadOnly'>;
  sessions: RetroPorts['sessions'];
}): Promise<Map<string, RetroIndexSession[]>> {
  const directory = join(input.mounts, retroMountNames.sessions);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const mounted = await input.environment.mountReadOnly(input.attempt, { name: retroMountNames.sessions, source: directory });
  const listed = new Map<string, RetroIndexSession[]>();
  for (const work of input.works)
    listed.set(work.work_id, await writeSessions(work.work_id, await input.sessions.list(retroSessionRequest(work)), directory, mounted.path));
  return listed;
}

/** One Work's sessions in the attempt: each session read is written under the Work's directory; the rest is named by its code. */
async function writeSessions(workId: string, sessions: readonly RetroSessionRead[], directory: string, mountedPath: string): Promise<RetroIndexSession[]> {
  const listed: RetroIndexSession[] = [];
  for (const session of sessions) {
    const identity = { role: session.role, executionId: session.executionId, format: session.format };
    if (session.state !== 'read') {
      listed.push({ ...identity, path: null, code: session.code });
      continue;
    }
    if (!preservedSessionCopyName.test(session.name)) {
      listed.push({ ...identity, path: null, code: 'SESSION_COPY_NAME_INVALID' });
      continue;
    }
    const own = join(directory, workId);
    await mkdir(own, { recursive: true, mode: 0o700 });
    await writeFile(join(own, `${session.name}.jsonl`), session.data, { mode: 0o600, flag: 'wx' });
    listed.push({ ...identity, path: `${mountedPath}/${workId}/${session.name}.jsonl`, code: null });
  }
  return listed;
}

/** The code an exception carries when it is one of the Retro's own (never an exception text, a provider output or a path). */
const ownCode = (error: unknown) => (error instanceof Error && /^[A-Z][A-Z0-9_]{2,63}$/.test(error.message) ? error.message : retroFailures.session);
const systemClock: TriageClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    delay(ms, undefined, { ref: false, signal }).catch(() => {
      // An aborted sleep is the wake-up the caller asked for.
    }),
};
const confirmedIdle: InvestigationStop = { cessationConfirmed: true, evidence: 'unit-inactive' };

/** What one attempt left: its result when the session registered one, its code and what the environment answered to the stop. */
type Investigated = {
  result: Taken['result'] | undefined;
  invalid: string | undefined;
  code: string;
  cessation: InvestigationStop;
  /** The failure of the provider the attempt recorded before its environment was asked to stop (absent: none). */
  diagnosis?: AttemptDiagnosis | undefined;
};
/** The outside stops of one running attempt: the clock of the Retro, and the operator's cancellation. */
type Halt = { due(): boolean; code(): string };

/** The investigation of the Retros of this installation: one attempt at a time, each bounded by `retro.investigationMinutes` and tries. */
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
  const { session } = deps;
  /** The ports of the definition in force now: an application of a definition replaces them in place. */
  const livePorts = () => deps.ports;
  /** The ports each running attempt fixed when it started: its model, its Harness and its environment, until its end. */
  const fixedPorts = new Map<string, RetroPorts>();
  const portsOf = (attempt: string) => fixedPorts.get(attempt) ?? livePorts()!;
  /** Attempts whose session this process runs (memory only): an attempt of another process is never reattached. */
  const running = new Map<string, Promise<void>>();
  /** How the operator's cancellation interrupts each of them. */
  const halts = new Map<string, () => Promise<void>>();
  /** The environment each attempt running here opened, so a controller stop ends their sessions instead of waiting them out. */
  const openAttempts = new Map<string, InvestigationRecord>();
  const clock = livePorts()?.clock ?? systemClock;
  const stamp = (at = clock.now()) => new Date(at).toISOString();
  /** The limits the definition in force gives a Retro that begins now (read when needed: a definition applied meanwhile changes them). */
  const limitsNow = (): RetroBudget => {
    const settings = deps.options?.settings;
    return { investigationMs: (settings?.investigationMinutes ?? 60) * 60_000, attempts: settings?.attempts ?? 2 };
  };
  /** The limits of one Retro: the ones fixed when its investigation began, never the ones in force now. */
  const budgetOf = (retro: Pick<RetroSummaryView, 'limits'>): RetroBudget => limitsInForce(retro.limits, limitsNow());
  const investigatedWorks = () => deps.options?.settings?.investigatedWorks ?? 5;
  const outputs = (repository: string) => retroAvailableOutputs(deps.options, repository);

  /** The stop observation of an environment record: a Control without the port confirms nothing. */
  const stopRecord = async (record: InvestigationRecord): Promise<InvestigationStop> => {
    const ports = livePorts();
    return ports ? ports.environment.stop(record).catch(() => unconfirmedStop) : unconfirmedStop;
  };
  const closeRecord = async (record: InvestigationRecord) => {
    const ports = livePorts();
    if (ports)
      await ports.environment.close(record).catch(() => {
        // Closing only frees the directories of a stopped attempt; the next reconciliation closes them again.
      });
  };

  /** An agent that ended without reporting: observed until the environment confirms the attempt ceased or its attempt left this process. */
  async function agentGone(record: InvestigationRecord | null, attempt: string): Promise<{ status: 'failure'; code: string }> {
    return watchAgentGone({
      record,
      watchMs: livePorts()?.agentWatchMs ?? agentWatchMs,
      sleep: ms => delay(ms, undefined, { ref: false }),
      observe: observed => portsOf(attempt).environment.observe(observed),
      running: () => running.has(attempt),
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
      investigatedWorks: investigatedWorks(),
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
    remainingMs: number,
  ) {
    return portsOf(attempt).retrospector.activate({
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
        investigatedWorks: investigatedWorks(),
        remainingMs,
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

  /** The facts of the clone: the served repository of the Retro, the branch of its base and the identities of the fetch. */
  async function cloneOf(retro_id: string, attempt: string, works: readonly WorkRecord[]): Promise<CloneFacts> {
    const record = (await readRetroDocument(session, retro_id))!.retro!;
    const configured = portsOf(attempt).repositories.find(item => item.repository.toLowerCase() === record.repository.toLowerCase());
    const repositoryId = works[0]?.repository.repositoryId;
    if (!configured || repositoryId === undefined) throw new Error(retroFailures.clone);
    return { repository: configured.repository, base: configured.base, repositoryId, installationId: configured.installationId };
  }

  /** Opens the environment with the agent its activation starts and gives it its read-only inputs; `track` sees it as soon as it opens. */
  async function openAttempt(
    attempt: string,
    intent: InvestigationIntent,
    works: readonly WorkRecord[],
    facts: readonly RetroWorkIndex[],
    clone: CloneFacts,
    track: (opened: Opened) => void,
  ) {
    const fixed = portsOf(attempt);
    const started = await fixed.retrospector.start({ attempt });
    const opened = await fixed.environment.open(intent, { limits: fixed.limits, agent: started.agent });
    if (opened.status === 'failure') throw new Error(retroFailures.environment);
    track(opened);
    const mounted = await mountInputs(attempt, opened, works, facts, clone);
    return { started, opened, mounted };
  }

  /** The conditions before the activation: a stopping controller, a cancelled Retro and a due clock start no session. */
  async function beforeActivation(retro_id: string, halt: Halt): Promise<void> {
    if (deps.stopped()) throw new Error(retroFailures.stopped);
    const current = (await readRetroDocument(session, retro_id))?.retro;
    if (current?.state !== 'investigating') throw new Error(retroCancelledByOperator);
    if (halt.due()) throw new Error(halt.code());
  }

  /** The sessions, the index of each handed Work and the clone of the repository, written in the attempt's own host directory and mounted read-only. */
  async function mountInputs(attempt: string, opened: Opened, works: readonly WorkRecord[], facts: readonly RetroWorkIndex[], clone: CloneFacts) {
    const sessions = await mountRetroSessions({
      attempt,
      mounts: opened.mounts,
      works,
      environment: portsOf(attempt).environment,
      sessions: portsOf(attempt).sessions,
    });
    const index = join(opened.mounts, retroMountNames.index);
    await mkdir(index, { recursive: true, mode: 0o700 });
    for (const [position, work] of works.entries())
      await writeFile(join(index, `${work.work_id}.md`), retroWorkIndexText({ ...facts[position]!, sessions: sessions.get(work.work_id) ?? [] }), {
        mode: 0o600,
      });
    const mountedIndex = await portsOf(attempt).environment.mountReadOnly(attempt, { name: retroMountNames.index, source: index });
    const cloned = await portsOf(attempt).clones.create({
      directory: opened.mounts,
      name: retroMountNames.clone,
      repository: clone.repository,
      repositoryId: clone.repositoryId,
      installationId: clone.installationId,
      base: clone.base,
    });
    if (cloned.status !== 'success') throw new Error(retroFailures.clone);
    const listed = await portsOf(attempt).clones.commits(cloned.path);
    if (listed.status !== 'success') throw new Error(retroFailures.clone);
    const mountedClone = await portsOf(attempt).environment.mountReadOnly(attempt, { name: retroMountNames.clone, source: cloned.path });
    return { index: mountedIndex.path, clone: mountedClone.path, commit: cloned.commit, commits: listed.commits };
  }

  /** The two outside stops of one running attempt: its clock, and the operator's cancellation, which stops the environment the same way. */
  function attemptHalt(attempt: string, deadline: { due(): boolean }, stop: () => Promise<unknown>): Halt {
    let cancelled = false;
    halts.set(attempt, async () => {
      cancelled = true;
      await stop();
    });
    return { due: () => cancelled || deadline.due(), code: () => (cancelled ? retroCancelledByOperator : retroTimeExhausted) };
  }

  /** How a finished session ended: its result recorded, or the code of the attempt. */
  function completionCode(completion: Awaited<Activation['completed']>, halt: Halt | undefined, taken: Taken): string {
    if (taken.result) return retroResultRecorded;
    if (taken.invalid !== undefined) return taken.invalid;
    if (halt?.due()) return halt.code();
    if (completion.status === 'failure') return completion.code;
    return completion.status === 'interrupted' ? retroFailures.interrupted : retroFailures.noResult;
  }

  /** The session itself: the environment with its inputs, the activation, and how the attempt ended. */
  async function investigate(
    retro_id: string,
    attempt: string,
    intent: InvestigationIntent,
    works: readonly WorkRecord[],
    facts: readonly RetroWorkIndex[],
    remainingMs: number,
  ): Promise<Investigated> {
    const clone = await cloneOf(retro_id, attempt, works);
    const taken: Taken = { resubmissions: 0 };
    let activation: Activation | undefined;
    let opened: Opened | undefined;
    let deadline: ReturnType<typeof investigationDeadline> | undefined;
    let halt: Halt | undefined;
    let code: string = retroFailures.session;
    let cessation: InvestigationStop = confirmedIdle;
    let diagnosis: AttemptDiagnosis | undefined;
    const stop = () => (opened ? stopRecord(opened.record) : Promise.resolve(unconfirmedStop));
    try {
      deadline = investigationDeadline(remainingMs, (ms, signal) => clock.sleep(ms, signal), stop);
      halt = attemptHalt(attempt, deadline, stop);
      const environment = await openAttempt(attempt, intent, works, facts, clone, now => {
        opened = now;
        openAttempts.set(attempt, now.record);
      });
      await beforeActivation(retro_id, halt);
      activation = await activateAttempt(retro_id, taken, attempt, works, facts, clone, environment.mounted, remainingMs);
      await recordRetroPack(session, retro_id, attempt, environment.started.skillPack);
      await recordRetroInvocation(session, retro_id, attempt, environment.opened.record.invocation, stamp());
      const completion = await Promise.race([activation.completed, agentGone(environment.opened.record, attempt)]);
      code = completionCode(completion, halt, taken);
    } catch (error) {
      code = halt?.due() ? halt.code() : ownCode(error);
    } finally {
      diagnosis = await diagnose(retro_id, attempt, code);
      await deadline?.cancel();
      await activation?.close().catch(() => {
        // The environment is stopped next, which ends the activation whatever its close answered.
      });
      cessation = await stopRecord(opened?.record ?? intent);
      if (cessation.cessationConfirmed && opened) await closeRecord(opened.record);
      openAttempts.delete(attempt);
      halts.delete(attempt);
    }
    return { result: taken.result, invalid: taken.invalid, code, cessation, diagnosis };
  }

  /**
   * The cause of an attempt that ended with a failure of the provider, recorded with the wait of its credential BEFORE its environment is
   * asked to stop, so a Control that dies in between finds the cause, the deadline and the exemption, and the unit is freed only by the
   * confirmed stop. A code that is no recognized failure has no diagnosis, and one that could not be recorded leaves the attempt charged.
   */
  async function diagnose(retro_id: string, attempt: string, code: string): Promise<AttemptDiagnosis | undefined> {
    const diagnosis = attemptDiagnosis(code, stamp(), portsOf(attempt).credential ?? null);
    if (!diagnosis) return undefined;
    return recordRetroDiagnosis(session, retro_id, attempt, diagnosis).then(
      () => diagnosis,
      () => undefined,
    );
  }

  /** What the session of the attempt cost, read from the file the Harness left once the attempt ceased; without the port nothing is read. */
  async function usageOf(attempt: string): Promise<RetroUsageRecord> {
    const ports = livePorts();
    if (!ports) return { state: 'unavailable', usd: null, code: 'RETRO_USAGE_UNAVAILABLE' };
    const usage = await ports.usage(attempt).catch(() => ({ state: 'unavailable' as const, code: 'RETRO_SESSION_UNREADABLE' }));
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

  /** The session of the attempt and what it left: its result or its code, and the diagnosis recorded before its stop. Never throws. */
  async function sessionOf(retro_id: string, attempt: string, intent: InvestigationIntent, remainingMs: number) {
    try {
      const { works, facts } = await attemptInputs(retro_id);
      if (deps.stopped()) throw new Error(retroFailures.stopped);
      const outcome = await investigate(retro_id, attempt, intent, works, facts, remainingMs);
      return {
        result: outcome.result,
        cessation: outcome.cessation,
        diagnosis: outcome.diagnosis,
        code: outcome.result ? retroResultRecorded : (outcome.invalid ?? outcome.code),
      };
    } catch (error) {
      return { result: undefined, cessation: confirmedIdle, diagnosis: undefined, code: ownCode(error) };
    }
  }

  /** The whole attempt: settled with its code (or its result), after its cost is recorded, whatever threw. */
  async function attemptOf(retro_id: string, attempt: string, intent: InvestigationIntent, remainingMs: number, startedAt: string) {
    const { result, code, cessation, diagnosis } = await sessionOf(retro_id, attempt, intent, remainingMs);
    const endedAt = clock.now();
    const end: RetroAttemptEnd = {
      at: stamp(endedAt),
      code,
      cessation,
      spentMs: Math.max(0, endedAt - Date.parse(startedAt)),
      charge: chargeOfEnd(code, diagnosis),
    };
    // The cost is recorded before the Retro settles: once the Operator sees it completed or failed, its cost is already there.
    await recordRetroAttemptUsage(session, retro_id, attempt, await usageOf(attempt));
    if (result) {
      await recordRetroResult(session, retro_id, attempt, result, end, deps.options?.settings.tickets ?? 0);
      // A session that went through ends the sequence of failures in a row of its credential; the next failure counts it.
      await registerInvestigationSuccess(session, portsOf(attempt).credential ?? null, end.at).catch(() => {
        // Nothing else depends on it.
      });
    } else await endRetroAttempt(session, retro_id, attempt, end, (attempts, retro) => afterRetroAttempt(budgetOf(retro), attempts));
  }

  /**
   * An attempt another process left open (never reattached): its unit is stopped, its investigation time is what its record shows it
   * consumed, its session usage is read from the file it left and recorded as any other attempt's, and the Retro goes on to its next
   * attempt or fails with the code of the axis that ran out.
   */
  async function endInterrupted(retro_id: string, attempt: RetroAttempt) {
    const cessation = await stopRecord(attempt.environment);
    if (cessation.cessationConfirmed) await closeRecord(attempt.environment);
    const endedAt = clock.now();
    const end: RetroAttemptEnd = {
      at: stamp(endedAt),
      code: interruptedEndCode(attempt, retroFailures.interrupted),
      cessation,
      charge: chargeOfEnd(interruptedEndCode(attempt, retroFailures.interrupted), attempt.diagnosis),
      spentMs: interruptedAttemptSpentMs({
        startedAt: Date.parse(attempt.startedAt),
        recorded: attempt.activatedAt ? [Date.parse(attempt.activatedAt)] : [],
        endedAt,
      }),
    };
    // The cost the session left is recorded with the end, as the attempt of this process records it, so `usage` sums every attempt.
    await recordRetroAttemptUsage(session, retro_id, attempt.attempt, await usageOf(attempt.attempt));
    await endRetroAttempt(session, retro_id, attempt.attempt, end, (attempts, retro) => afterRetroAttempt(budgetOf(retro), attempts));
  }

  /**
   * A Retro investigating that was recorded before its limits: the limits in force at this first reading become its own, so a definition
   * applied later changes nothing of it.
   */
  async function fixLimits() {
    for (const retro of await readRetros(session))
      if (retro.state === 'investigating' && !retro.limits) await fixRetroLimits(session, retro.retro_id, limitsNow());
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

  /** The stop of an ended attempt that was not confirmed is asked again; once confirmed its environment is removed and its unit is free. */
  async function confirmStop(retro_id: string, attempt: RetroAttempt) {
    const current = attempt.end;
    if (!current || current.cessation.cessationConfirmed) return;
    const cessation = await stopRecord(attempt.environment);
    if (cessation.cessationConfirmed) await closeRecord(attempt.environment);
    const prior = current.cessation.cessationConfirmed ? null : current.cessation.code;
    if (!cessation.cessationConfirmed && cessation.code === prior) return;
    await recordRetroCessation(session, retro_id, attempt.attempt, cessation);
  }

  /** What other processes left behind, at every pass: an open attempt is stopped and ended; an unconfirmed stop is asked again. */
  async function reconcile() {
    for (const document of await readRetroDocuments(session)) {
      const retro = document.retro;
      if (!retro) continue;
      for (const attempt of document.attempts ?? []) {
        if (running.has(attempt.attempt) || attempt.end?.cessation.cessationConfirmed) continue;
        if (attempt.end) await confirmStop(retro.retro_id, attempt);
        else await endInterrupted(retro.retro_id, attempt);
      }
    }
  }

  /** Whether some attempt of the installation still holds its unit of Retro capacity: an open one or a stop not yet confirmed. */
  const capacityHeld = (documents: readonly RetroDocument[]) => documents.some(document => (document.attempts ?? []).some(holdsRetroCapacity));

  /**
   * The Retro that is investigating and not blocked, and its attempts, once no attempt of the installation holds its unit of capacity. A
   * blocked Retro (the provider refused its credential or its model) starts nothing until the Operator resumes it, and holds neither capacity
   * once its stop is confirmed nor the turn of the queue.
   */
  async function pendingRetro(retros: readonly RetroSummaryView[]) {
    const next = retros.find(retro => retro.state === 'investigating' && !retro.block);
    if (!next) return null;
    const documents = await readRetroDocuments(session);
    if (capacityHeld(documents)) return null;
    const target = documents.find(document => document.retro?.retro_id === next.retro_id);
    return target ? { retro: next, attempts: target.attempts ?? [] } : null;
  }

  /**
   * Runs one started attempt on its own turn of the event loop: the pass runs inside the polling cycle's commit, and the attempt's own
   * commits (its pack, its invocation, its result) wait for that commit to close, never for the attempt to end.
   */
  function runAttempt(retro_id: string, attempt: string, intent: InvestigationIntent, remainingMs: number, startedAt: string) {
    let finish!: () => void;
    const done = new Promise<void>(resolve => (finish = resolve));
    running.set(attempt, done);
    setImmediate(() => {
      void attemptOf(retro_id, attempt, intent, remainingMs, startedAt)
        .catch(() => {
          // An attempt that threw stays open in its record; the next pass ends it as interrupted, as any attempt left open.
        })
        .finally(() => {
          running.delete(attempt);
          fixedPorts.delete(attempt);
          finish();
        });
    });
  }

  /**
   * Launches the next attempt of the Retro that is investigating, once no attempt of the installation holds its unit of capacity (the
   * stop of the previous one confirmed); a paused installation starts none, and a Retro without attempts or time left fails with the
   * code of the axis.
   */
  async function launchPending(retros: readonly RetroSummaryView[]) {
    const ports = livePorts();
    if (!ports || deps.stopped() || (await deps.paused())) return;
    const pending = await pendingRetro(retros);
    if (!pending) return;
    const { retro, attempts } = pending;
    const balance = retroBalance(budgetOf(retro), attempts);
    if (await mayStart(retro, balance, ports)) await launch(retro, attempts.length, balance.remainingMs, ports);
  }

  /**
   * Whether the next session of the Retro starts now. Without balance it fails with the code of the axis that ran out. The second barrier
   * (the first is the application of a definition): the definition in force still asks for it, or it is cancelled with the reason. A wait of
   * the credential, shared with the Works and the Triage, holds the session: the Retro keeps its place and spends nothing.
   */
  async function mayStart(retro: RetroSummaryView, balance: ReturnType<typeof retroBalance>, ports: RetroPorts): Promise<boolean> {
    if (balance.attemptsLeft <= 0 || balance.remainingMs <= 0) {
      await failRetro(session, retro.retro_id, balance.remainingMs <= 0 ? retroTimeExhausted : retroAttemptsExhausted, stamp());
      return false;
    }
    const withdrawn = retroWithdrawal(deps.options, retro.repository);
    if (withdrawn) {
      await cancelRetroByDefinition(session, retro.retro_id, withdrawn, stamp());
      return false;
    }
    return !investigationHold(await readCredentialWaits(session, await readWorks(session)), ports.credential ?? null, stamp());
  }

  /** Records the intent of the next attempt and runs it, with the ports it fixes at its start. */
  async function launch(retro: RetroSummaryView, made: number, remainingMs: number, ports: RetroPorts) {
    const attempt = `r${retro.sequence}-${made + 1}-${randomBytes(4).toString('hex')}`;
    const intent = await ports.environment.plan(attempt);
    const startedAt = stamp();
    // The attempt fixes the ports of its start (its model, its Harness, its credential) and uses them to its end.
    fixedPorts.set(attempt, { ...ports });
    if (await startRetroAttempt(session, retro.retro_id, { attempt, startedAt, environment: intent }))
      runAttempt(retro.retro_id, attempt, intent, remainingMs, startedAt);
    else fixedPorts.delete(attempt);
  }

  /**
   * The queue's turn: one Retro of the installation runs at a time. A Retro still publishing holds the queue until it concludes; with
   * none investigating or publishing and no attempt holding capacity, the first queued Retro starts. A blocked Retro waits for the Operator
   * and does not count as investigating here: the queue goes on. A paused installation starts none.
   */
  async function startNext(retros: readonly RetroSummaryView[]) {
    if (await deps.paused()) return;
    if (retros.some(retro => retro.state === 'investigating' && !retro.block)) return launchPending(retros);
    if (retros.some(retro => retro.state === 'publishing')) return;
    if (capacityHeld(await readRetroDocuments(session))) return;
    const next = retros.find(retro => retro.state === 'queued');
    if (!next) return;
    const withdrawn = retroWithdrawal(deps.options, next.repository);
    if (withdrawn) {
      await cancelRetroByDefinition(session, next.retro_id, withdrawn, stamp());
      return;
    }
    const started = await startQueuedRetro(session, next.retro_id, { now: deps.now, cost: deps.cost, limits: limitsNow() });
    if (started?.state === 'investigating') await launchPending(await readRetros(session));
  }

  return {
    /** One pass: what another process left open is reconciled, due repositories enter the queue, and one Retro starts at a time. */
    async pass() {
      // A Factory definition without the `retro` block registers no Retro and investigates none: the pass reads nothing at all.
      if (deps.stopped() || !deps.options) return;
      await fixLimits();
      await reconcile();
      await scheduleDue();
      if (deps.stopped()) return;
      await startNext(await readRetros(session));
    },
    /**
     * The application of a Factory definition: a Retro that waits or is blocked, which the definition no longer asks for (its block off, or
     * its repository no longer served), is cancelled here, with the reason, and publishes nothing. A session in progress goes on as it is.
     */
    async definitionApplied() {
      for (const retro of await readRetros(session)) {
        const withdrawn = retro.state === 'investigating' || retro.state === 'queued' ? retroWithdrawal(deps.options, retro.repository) : null;
        if (withdrawn) await cancelRetroByDefinition(session, retro.retro_id, withdrawn, stamp());
      }
    },
    /** Controller stop: every attempt running here has its environment stopped, so its session ends and the Retro is settled. */
    async stop() {
      const ports = livePorts();
      if (ports) for (const record of openAttempts.values()) await ports.environment.stop(record).catch(() => unconfirmedStop);
      await Promise.allSettled([...running.values()]);
    },
    /**
     * The operator cancelled the Retro: its attempt running here is stopped, and ends as any other. Resolves once that attempt ended; an
     * attempt of another process is left to the next pass.
     */
    async interrupt(retro_id: string) {
      const document = await readRetroDocument(session, retro_id);
      for (const attempt of document?.attempts ?? []) {
        await halts.get(attempt.attempt)?.();
        await running.get(attempt.attempt);
      }
    },
    /** Resolves when no attempt of this process is running (tests and the stop wait on it). */
    idle: () => Promise.allSettled([...running.values()]).then(() => undefined),
    /** The attempts whose session this process runs (the tests observe what one pass started). */
    active: () => [...running.keys()],
  };
}

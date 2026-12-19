import { createHash, randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { InvestigationRecord } from '../../sandbox/index.js';
import { agentWatchMs, investigationDeadline, unconfirmedStop, watchAgentGone } from './investigation-attempt.js';
import { readCredentialWaits, registerInvestigationSuccess } from './credential-waits.js';
import { createTriageDiscovery } from './triage-discovery.js';
import { readWorks } from './work-record.js';
import type { AccessDependencies, TriageAttempt, TriageClock, TriagePorts, TriageRequest } from '../types.js';
import {
  afterAttemptWithoutVerdict,
  attemptEndCode,
  holdsTriageCapacity,
  interruptedAttemptSpentMs,
  isTerminalTriageState,
  triageBalance,
  triageAttemptsExhausted,
  triageStarts,
  triageTimeExhausted,
} from '../rules/triage.js';
import { attemptDiagnosis, chargeOfEnd, interruptedEndCode, limitsInForce, type InvestigationBudget } from '../rules/investigation.js';
import { investigationHold } from '../rules/investigation-wait.js';
import { cancelledByOperator } from '../rules/triage-intervention.js';
import { triageActivation } from '../rules/triage-prompt.js';
import { intendedChanges, validateVerdict } from '../rules/triage-verdict.js';
import type { Session } from './store.js';
import {
  endTriageAttempt,
  fixTriageLimits,
  holdTriageStart,
  readTriageRequest,
  readTriageRequests,
  recordTriageCessation,
  recordTriageDiagnosis,
  transitionTriageRequest,
  triageQueue,
  triageVerdicts,
  updateTriageAttempt,
} from './triage-requests.js';
import { readTriageSubject, type TriageSubject } from './triage-ticket.js';

// One request from `queued` to a recorded Verdict (`publishing`). An attempt STARTS at the commit that moves
// the request to `investigating` with the environment's intent, and ENDS at the commit that sets `attempt.end` after the environment
// answered the stop. In between, the Triager session of that attempt asks for clones and records the Verdict through this desk, which
// validates both. Nothing here writes to a tracker: the intended changes are recorded with the Verdict for the publication.
//
// What bounds it. At most `capacity` attempts hold a unit of Triage capacity (never a Slot), taken by the queue
// in arrival order. A request spends investigation time only while an attempt of it runs, and its attempts; both are read from the durable
// attempt records, so a restart gives nothing back. An attempt without a Verdict sends the request back to the queue for a NEW session
// while it has balance, and to `failed` otherwise. An attempt another process left open is never reattached: it is stopped and spent. A
// stop the environment does not confirm keeps its unit (an Impediment, derived from the record) and is asked again at every pass.

type Activation = Awaited<ReturnType<TriagePorts['triager']['activate']>>;
type Host = Parameters<TriagePorts['triager']['activate']>[0]['host'];
type Running = {
  request: TriageRequest;
  attempt: string;
  subject: TriageSubject;
  clones: string | null;
  cloned: Map<string, { path: string; commit: string }>;
};
/** What the session of an attempt left: its transcript and its calls per tool (absent when it never reported). */
type AttemptEnd = { code: string; transcript: string | null; toolCalls?: Record<string, number> | null };
const reportedBy = (completion: Awaited<Activation['completed']>): Omit<AttemptEnd, 'code'> =>
  'transcript' in completion ? { transcript: completion.transcript, toolCalls: completion.toolCalls ?? null } : { transcript: null };
const cloneName = (repository: string) => repository.replace('/', '__');
const notInvestigating = {
  status: 'refused' as const,
  errors: [{ code: 'TRIAGE_REQUEST_NOT_INVESTIGATING', message: 'This Triage request is no longer being investigated; nothing was recorded. Stop here.' }],
};
const systemClock: TriageClock = {
  now: () => Date.now(),
  sleep: (ms, signal) =>
    delay(ms, undefined, { ref: false, signal }).catch(() => {
      // An aborted sleep is the wake-up the caller asked for.
    }),
};

export function createTriageInvestigations(deps: {
  session: Session;
  access: AccessDependencies;
  ports: TriagePorts;
  paused(): Promise<boolean>;
  stopped(): boolean;
  /** GitHub identity of an executable repository, as the polling of this run observed it (it keys the bare cache). */
  repositoryId(repository: string): number | undefined;
}) {
  const { session, ports } = deps;
  /** Attempts whose session this process is running (memory only); every other open attempt belongs to an earlier process. */
  const running = new Map<string, Promise<void>>();
  /** How the operator's cancellation interrupts each of them. */
  const halts = new Map<string, () => Promise<void>>();
  const clock = ports.clock ?? systemClock;
  /** The limits the definition in force gives an investigation that begins now (read when needed: an application replaces the ports in place). */
  const limitsNow = (): InvestigationBudget => ({ investigationMs: ports.investigationMinutes * 60_000, attempts: ports.attempts });
  /** The limits of one request: the ones fixed when its investigation began, never the ones in force now. */
  const budgetOf = (request: Pick<TriageRequest, 'limits'>) => limitsInForce(request.limits, limitsNow());
  const discovery = createTriageDiscovery({ session, access: deps.access });
  const stamp = () => new Date(clock.now()).toISOString();

  /**
   * Stops the attempt's environment, removes it once the stop is confirmed and records how the attempt ended. `spent`: the investigation
   * time it is charged, from its record and the instant of this end (default: from its start to this end, the attempt of this process).
   */
  async function endAttempt(
    triage_request_id: string,
    record: InvestigationRecord,
    end: AttemptEnd,
    spent: (started: TriageAttempt, endedAt: number) => number = (started, endedAt) => Math.max(0, endedAt - Date.parse(started.startedAt)),
  ) {
    const cessation = await ports.environment.stop(record).catch(() => unconfirmedStop);
    if (cessation.cessationConfirmed)
      await ports.environment.close(record).catch(() => {
        // Closing only frees the directories of a stopped attempt; the next reconciliation closes them again.
      });
    // Without a Verdict the request leaves `investigating` in the same commit: back to the queue with balance, else `failed`.
    const at = clock.now();
    await endTriageAttempt(
      session,
      triage_request_id,
      record.attempt,
      started => ({
        at: new Date(at).toISOString(),
        code: end.code,
        cessation,
        transcript: end.transcript,
        toolCalls: end.toolCalls ?? null,
        spentMs: spent(started, at),
        charge: chargeOfEnd(end.code, started.diagnosis),
      }),
      request => afterAttemptWithoutVerdict(budgetOf(request), request.attempts ?? []),
    );
  }
  /**
   * An attempt another process left open (never reattached). It is charged what its record shows it consumed, not the span no
   * Control was running; a record with no instant after the start bounds nothing and is charged up to this end (`interruptedAttemptSpentMs`).
   */
  const endInterrupted = (triage_request_id: string, attempt: TriageAttempt) =>
    endAttempt(
      triage_request_id,
      attempt.environment,
      { code: interruptedEndCode(attempt, 'INVESTIGATION_INTERRUPTED'), transcript: null },
      (started, endedAt) =>
        interruptedAttemptSpentMs({
          startedAt: Date.parse(started.startedAt),
          recorded: started.clones.map(clone => Date.parse(clone.at)),
          endedAt,
        }),
    );

  /** The stop of an ended attempt that was not confirmed is asked again; once confirmed its environment is removed and its unit is free. */
  async function confirmStop(triage_request_id: string, attempt: TriageAttempt) {
    const cessation = await ports.environment.stop(attempt.environment).catch(() => unconfirmedStop);
    if (cessation.cessationConfirmed)
      await ports.environment.close(attempt.environment).catch(() => {
        // Closing only frees the directories of a stopped attempt; the next reconciliation closes them again.
      });
    else if (!attempt.end || attempt.end.cessation.cessationConfirmed || cessation.code === attempt.end.cessation.code) return;
    await recordTriageCessation(session, triage_request_id, attempt.attempt, cessation, stamp());
  }

  /** The clone request of a session: a candidate is copied from the bare cache and mounted read-only; anything else is refused. */
  async function requestClone(state: Running, repository: string, fixed: TriagePorts): ReturnType<Host['requestClone']> {
    const candidate = state.subject.candidates.find(item => item.repository.toLowerCase() === repository.toLowerCase());
    if (!candidate) {
      const names = state.subject.candidates.map(item => item.repository).join(', ') || 'none';
      return { status: 'refused', code: 'CLONE_NOT_A_CANDIDATE', message: `${repository} is not a candidate repository of this Triage. Candidates: ${names}.` };
    }
    const known = state.cloned.get(candidate.repository);
    if (known) return { status: 'cloned', repository: candidate.repository, ...known };
    if (!state.clones) return { status: 'refused', code: 'CLONE_UNAVAILABLE', message: 'The Investigation Environment is not open yet.' };
    const { ticket } = state.request;
    const own = ticket.tracker === 'github' && ticket.repository.toLowerCase() === candidate.repository.toLowerCase();
    const repositoryId = own ? ticket.repositoryId : deps.repositoryId(candidate.repository);
    if (repositoryId === undefined)
      return { status: 'refused', code: 'CLONE_UNAVAILABLE', message: `The Factory has not observed ${candidate.repository} yet. Go on without it.` };
    const name = cloneName(candidate.repository);
    const { installationId, base } = candidate;
    const created = await fixed.clones.create({ directory: state.clones, name, repository: candidate.repository, repositoryId, installationId, base });
    if (created.status !== 'success')
      return {
        status: 'refused',
        code: 'CLONE_UNAVAILABLE',
        message: `The Factory could not clone ${candidate.repository} (${created.code}). Go on without it.`,
      };
    // The copy is mounted through the attempt's own snapshot of the Triage ports, with the read-only name of this release.
    const mounted = await fixed.environment.mountReadOnly(state.attempt, { name, source: created.path });
    const clone = { path: mounted.path, commit: created.commit };
    state.cloned.set(candidate.repository, clone);
    await updateTriageAttempt(session, state.request.triage_request_id, state.attempt, attempt => {
      attempt.clones.push({ repository: candidate.repository, commit: created.commit, at: stamp() });
    });
    return { status: 'cloned', repository: candidate.repository, ...clone };
  }

  /**
   * `concluir_triagem`: an invalid Verdict goes back to the session with its errors; a valid one is recorded with its intended changes in
   * the ONE commit that moves the request to `publishing`. Accepted means recorded, never published.
   */
  async function conclude(state: Running, input: Record<string, unknown>): ReturnType<Host['conclude']> {
    const checked = validateVerdict(input, state.subject.verdictContext);
    if (!checked.valid) return { status: 'refused', errors: checked.errors };
    const { text, ...verdict } = checked.verdict;
    const id = state.request.triage_request_id;
    // Only the session of the request's open attempt records: an earlier attempt of a request investigated again never does (its
    // channel is closed before its attempt ends, so this is a second barrier, not the only one).
    const open = (await readTriageRequest(session, id))?.attempts?.at(-1);
    if (open?.attempt !== state.attempt || open.end) return notInvestigating;
    const moved = await transitionTriageRequest(session, id, { from: ['investigating'], to: 'publishing', event: 'verdict-recorded' }, async (request, tx) => {
      request.verdict = {
        ...verdict,
        attempt: state.attempt,
        recordedAt: stamp(),
        textSha256: createHash('sha256').update(text).digest('hex'),
        textBytes: Buffer.byteLength(text),
      };
      request.intended = intendedChanges(checked.verdict, state.subject.roles, state.request.ticket.tracker);
      (await tx.doc(triageVerdicts, id, null)).verdict = { triage_request_id: id, text };
    });
    return moved.kind === 'applied' ? { status: 'recorded' } : notInvestigating;
  }

  /**
   * An agent that ended without reporting (it never reached its channel, or died with it): the environment confirms the attempt ceased
   * while its completion never came. Observed until the attempt is no longer running here; without it such an attempt would never end.
   */
  async function agentGone(record: InvestigationRecord, fixed: TriagePorts): Promise<{ status: 'failure'; code: string }> {
    return watchAgentGone({
      record,
      watchMs: fixed.agentWatchMs ?? agentWatchMs,
      sleep: ms => delay(ms, undefined, { ref: false }),
      observe: observed => fixed.environment.observe(observed),
      running: () => running.has(record.attempt),
      code: 'TRIAGER_AGENT_EXITED',
    });
  }

  /** A success that could not be recorded only leaves the sequence of failures of its credential where it was: the next failure counts it. */
  const unrecordedSuccess = () => {
    // Nothing else depends on it.
  };
  /**
   * The cause of an attempt that ended with a failure of the provider, recorded with the wait of its credential BEFORE its environment is
   * asked to stop: a Control that dies in between finds the cause, the deadline and the exemption, and the unit is freed only by the
   * confirmed stop. An end with no recognized failure has no diagnosis, and a diagnosis that could not be recorded leaves the attempt charged.
   */
  async function diagnose(state: Running, code: string, credential: string | null) {
    const diagnosis = attemptDiagnosis(code, stamp(), credential);
    if (!diagnosis) return;
    await recordTriageDiagnosis(session, state.request.triage_request_id, state.attempt, diagnosis).catch(() => {
      // Without the record the attempt keeps the charge it always had: an unrecorded diagnosis is no evidence.
    });
  }

  type Deadline = ReturnType<typeof investigationDeadline>;
  /** Why a running attempt is being stopped from outside its session, if it is: the clock ran out, or the operator cancelled the request. */
  type Halt = { due(): boolean; code(): string };
  /**
   * The two outside stops of one running attempt: its clock, and the operator's cancellation of its request, which stops
   * the environment the same way. A stop asked while the environment was starting named no invocation and is asked again once it is open.
   */
  function attemptHalt(attempt: string, deadline: Deadline, stop: () => Promise<unknown>): Halt {
    let cancelled = false;
    halts.set(attempt, async () => {
      cancelled = true;
      await stop();
    });
    return { due: () => cancelled || deadline.due(), code: () => (cancelled ? cancelledByOperator : triageTimeExhausted) };
  }

  /** Opens the environment with the attempt's agent and records its invocation. A stopping controller or a spent clock opens none. */
  async function open(state: Running, intent: InvestigationRecord, activation: Activation, deadline: Halt, fixed: TriagePorts) {
    const { skillPack, mcpProfiles = [] } = activation;
    const id = state.request.triage_request_id;
    await updateTriageAttempt(session, id, state.attempt, attempt => void Object.assign(attempt, { skillPack, mcpProfiles }));
    // A controller that is stopping starts no environment: the attempt ends here, spent, with nothing to stop.
    if (deps.stopped()) return { status: 'failure', code: 'CONTROLLER_STOPPED' } as const;
    if (deadline.due()) return { status: 'failure', code: deadline.code() } as const;
    const opened = await fixed.environment.open(intent, { limits: fixed.limits, agent: activation.agent });
    if (opened.status === 'failure') return opened;
    state.clones = opened.mounts;
    await updateTriageAttempt(session, id, state.attempt, attempt => void (attempt.environment = opened.record));
    return opened;
  }

  /** Waits for the session of an open environment and tells how the attempt ended: the Verdict, the clock, or what the session reported. */
  async function sessionEnd(state: Running, record: InvestigationRecord, activation: Activation, deadline: Halt, fixed: TriagePorts) {
    // The clock ran out while the environment was starting: the stop asked then named no invocation, so it is asked again.
    if (deadline.due()) await fixed.environment.stop(record).catch(() => unconfirmedStop);
    const completion = await Promise.race([activation.completed, agentGone(record, fixed)]);
    const recorded = (await readTriageRequest(session, state.request.triage_request_id))?.verdict?.attempt === state.attempt;
    const timedOut = deadline.due() ? deadline.code() : attemptEndCode(completion);
    return { code: recorded ? 'VERDICT_RECORDED' : timedOut, ...reportedBy(completion) };
  }

  /**
   * One attempt, after its start commit: activate the Triager, open the environment with its agent, wait for the session, end. The
   * investigation clock of the request runs from the start commit, and the attempt it ends carries the clock's own code.
   */
  async function investigate(state: Running, intent: InvestigationRecord, remainingMs: number) {
    let record = intent;
    let activation: Activation | undefined;
    let end: AttemptEnd = { code: 'TRIAGE_ATTEMPT_FAILED', transcript: null };
    // The attempt FIXES the Triager's profile (its model, its Harness and its MCP Profiles) of its start, and uses it to its
    // end; the Triage that follows uses the definition in force then. The snapshot never reaches the storage.
    const fixed: TriagePorts = { ...ports };
    const stop = () => fixed.environment.stop(record).catch(() => unconfirmedStop);
    const deadline = investigationDeadline(remainingMs, (ms, signal) => clock.sleep(ms, signal), stop);
    const halt = attemptHalt(state.attempt, deadline, stop);
    try {
      activation = await fixed.triager.activate({
        attempt: state.attempt,
        activation: triageActivation({ ...state.subject, remainingMs }),
        host: { requestClone: repository => requestClone(state, repository, fixed), conclude: verdict => conclude(state, verdict) },
      });
      const opened = await open(state, intent, activation, halt, fixed);
      if (opened.status === 'success') record = opened.record;
      end = opened.status === 'failure' ? { code: opened.code, transcript: null } : await sessionEnd(state, record, activation, halt, fixed);
    } catch {
      /* `end` keeps the generic failure: the attempt is ended below whatever threw. */
    }
    await diagnose(state, end.code, fixed.credential ?? null);
    await deadline.cancel();
    await activation?.close().catch(() => {
      // The environment is stopped next, which ends the activation whatever its close answered.
    });
    await endAttempt(state.request.triage_request_id, record, end);
    if (end.code === 'VERDICT_RECORDED') await registerInvestigationSuccess(session, fixed.credential ?? null, stamp()).catch(unrecordedSuccess);
  }

  /** A request that already had a session is authorized again by its Ticket before the next one; one that cannot be read concludes nothing. */
  async function stillAuthorized(request: TriageRequest): Promise<boolean> {
    if (!request.attempts?.length) return true;
    const authorized = await discovery.revalidate(request);
    if (authorized.kind === 'unread') await holdTriageStart(session, request.triage_request_id, authorized.code, stamp());
    return authorized.kind === 'authorized';
  }

  /** A queued request whose limits ran out (they were reached by its attempts, or its time) ends here instead of starting. */
  async function failWithoutBalance(request: TriageRequest, balance: ReturnType<typeof triageBalance>): Promise<boolean> {
    if (balance.attemptsLeft > 0 && balance.remainingMs > 0) return false;
    const code = balance.remainingMs <= 0 ? triageTimeExhausted : triageAttemptsExhausted;
    await transitionTriageRequest(session, request.triage_request_id, { from: ['queued'], to: 'failed', event: 'failed', code });
    return true;
  }

  /**
   * What the next session of the request reads once nothing holds it: its credential is free (while it waits, no session starts on it and
   * the request keeps its place, so the ones behind it that are able advance), its Ticket is read and, after an earlier session, still
   * authorizes it. A Ticket that cannot be read spends nothing and keeps its place with the read's code. Null: it does not start now.
   */
  async function readyToStart(request: TriageRequest, waiting: ReturnType<typeof investigationHold>): Promise<TriageSubject | null> {
    if (waiting) return null;
    const read = await readTriageSubject(deps.access, request);
    if (read.kind !== 'observed') {
      await holdTriageStart(session, request.triage_request_id, read.code, stamp());
      return null;
    }
    return (await stillAuthorized(request)) ? read.subject : null;
  }

  /**
   * Reads the Ticket, then starts the attempt: the intent is committed with the move to `investigating` BEFORE the environment exists.
   * `true`: an attempt started and holds a unit of Triage capacity.
   */
  async function start(request: TriageRequest, waiting: ReturnType<typeof investigationHold>): Promise<boolean> {
    const limits = budgetOf(request);
    const balance = triageBalance(limits, request.attempts ?? []);
    if (await failWithoutBalance(request, balance)) return false;
    const subject = await readyToStart(request, waiting);
    if (!subject) return false;
    const ordinal = (request.attempts?.length ?? 0) + 1;
    const attempt = `t${request.sequence}-${ordinal}-${randomBytes(4).toString('hex')}`;
    const intent = await ports.environment.plan(attempt);
    const { release } = ports;
    const record: TriageAttempt = { attempt, ordinal, startedAt: stamp(), environment: intent, release, skillPack: null, clones: [], end: null };
    const moved = await transitionTriageRequest(
      session,
      request.triage_request_id,
      { from: ['queued'], to: 'investigating', event: 'attempt-started', code: attempt },
      current => {
        current.attempts = [...(current.attempts ?? []), record];
        current.startHold = null;
        current.limits ??= { attempts: limits.attempts, investigationMs: limits.investigationMs };
      },
    );
    if (moved.kind !== 'applied') return false;
    const state: Running = { request: moved.request, attempt, subject, clones: null, cloned: new Map() };
    running.set(
      attempt,
      investigate(state, intent, balance.remainingMs)
        .catch(() => {
          // An attempt that threw stays open in its record; the next pass ends it as interrupted, as any attempt left open.
        })
        .finally(() => {
          running.delete(attempt);
          halts.delete(attempt);
        }),
    );
    return true;
  }
  /**
   * The free units of Triage capacity go to the queue in arrival order. A request that did not start (its Ticket cannot be read now, or
   * it has no balance left) is passed over in this pass only, so the requests behind it are not held by it.
   */
  async function startQueued(held: number) {
    const queue = await triageQueue(session);
    const passedOver = new Set<string>();
    // One reading of the waits for the whole pass: the registry the Works and the Retro share.
    const waits = await readCredentialWaits(session, await readWorks(session));
    for (let started = 0; !deps.stopped();) {
      const waiting = queue.filter(request => !passedOver.has(request.triage_request_id));
      const [next] = triageStarts({ capacity: ports.capacity, held: held + started, queue: waiting });
      if (next === undefined) return;
      if (
        await start(
          waiting.find(request => request.triage_request_id === next)!,
          investigationHold(waits, ports.credential, stamp()),
        )
      )
        started++;
      else passedOver.add(next);
    }
  }

  /**
   * A live investigation recorded before the limits were (it has attempts and none): the limits in force at this first reading become its
   * own, so a definition applied later changes nothing of it. `true`: some record changed.
   */
  async function fixLimits(requests: readonly TriageRequest[]) {
    const unfixed = requests.filter(request => !request.limits && request.attempts?.length && !isTerminalTriageState(request.state));
    for (const request of unfixed) await fixTriageLimits(session, request.triage_request_id, limitsNow());
    return unfixed.length > 0;
  }

  /**
   * What other processes left behind, at every pass (so at every start and every reconciliation). An attempt left open is never
   * reattached: it is stopped, confirmed when possible, and spent, and its request retries only with balance. An ended attempt
   * whose stop was not confirmed is asked again until it is.
   */
  async function reconcile(requests: readonly TriageRequest[]) {
    let changed = false;
    for (const request of requests)
      for (const attempt of request.attempts ?? []) {
        // An attempt the operator attested as over holds no unit, and its stop is still asked until the Host confirms it.
        if (running.has(attempt.attempt) || attempt.end?.cessation.cessationConfirmed) continue;
        changed = true;
        if (attempt.end) await confirmStop(request.triage_request_id, attempt);
        else await endInterrupted(request.triage_request_id, attempt);
      }
    return changed;
  }

  return {
    /**
     * One pass, after each polling cycle. The free units of Triage capacity go to the queue in arrival order; a paused installation
     * starts none, and an attempt already running goes on.
     */
    async pass() {
      if (deps.stopped()) return;
      let requests = await readTriageRequests(session);
      if (await fixLimits(requests)) requests = await readTriageRequests(session);
      if (await reconcile(requests)) requests = await readTriageRequests(session);
      if (deps.stopped() || (await deps.paused())) return;
      const held = requests.reduce((sum, request) => sum + (request.attempts?.filter(holdsTriageCapacity).length ?? 0), 0);
      await startQueued(held);
    },
    /** Controller stop: every running attempt is ended with its cessation observed, and counts as spent. */
    async stop() {
      const requests = await readTriageRequests(session);
      for (const request of requests)
        for (const attempt of request.attempts ?? [])
          if (!attempt.end && running.has(attempt.attempt)) await ports.environment.stop(attempt.environment).catch(() => unconfirmedStop);
      await Promise.allSettled([...running.values()]);
    },
    /**
     * The operator cancelled the request: its attempt running here is stopped, and ends as any other, with what the
     * environment answers to the stop. Resolves once that attempt has ended; an attempt of another process is left to the next pass.
     */
    async interrupt(triage_request_id: string) {
      const request = await readTriageRequest(session, triage_request_id);
      for (const attempt of request?.attempts ?? []) {
        await halts.get(attempt.attempt)?.();
        await running.get(attempt.attempt);
      }
    },
    /** Resolves when no attempt of this process is running (tests and the stop wait on it). */
    idle: () => Promise.allSettled([...running.values()]).then(() => undefined),
  };
}
export type TriageInvestigations = ReturnType<typeof createTriageInvestigations>;

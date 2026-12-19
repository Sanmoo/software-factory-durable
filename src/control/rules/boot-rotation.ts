import { bootDeleteSlackSeconds, pushCommand, type BuilderGrant, type PushPolicy } from '../../contracts/index.js';
import { impediment } from './impediment-owner.js';
import { bootNoticeDue, newBootNotice, originContinuity, type OriginComparison } from './boot-notice.js';
import { gateObservationUnavailableCode, gateRefusedCode, publicationPreservationLines, type GateRefusal } from './preservation.js';
import { channelUnrecoverableCode } from './channel-report.js';
import type { BuilderPrompt } from './builder-activation.js';
import { bootCapacityWait, environmentEndedCode, isBootCapacityRefusal } from './recovery.js';
import { codeOf, quietly } from './effect-failures.js';
import type { inheritedFindings } from './review.js';
import type {
  BootDuration,
  BootLedgerEntry,
  BootNoticeRecord,
  BranchObservation,
  ExecutionPorts,
  Impediment,
  OriginObservation,
  PreservationOccasion,
  PreservationView,
  SessionRef,
} from '../types.js';
export type { BootLedgerEntry } from '../types.js';

// Pure rules of the clock of one boot, bounded by the sandbox's maximum boot duration, the
// notice that asks the working session for its work in progress before the boot is swapped, and the limit against loops of boots that
// publish nothing. No I/O, clock or randomness: callers supply every fact.

/**
 * Offsets from the start of a boot, in milliseconds of the caller's monotonic clock. Reading the history: `boot-swap-requested` is the
 * crossing of the margin (the working Builder is asked to yield); `boot-swap-due` is later, when it yielded and the swap itself began.
 */
export type BootSchedule = {
  /** The rotation margin is crossed: the swap is due at the next return of the call in flight (V2-13). */ marginAtMs: number;
  /** Half the margin is left: a call that has not returned is interrupted by the sandbox (V2-13). */ interruptAtMs: number;
  /** The maximum duration: the service ends the boot; whatever the gate did not accept by now is lost. */ endAtMs: number;
};

/**
 * Maximum duration and rotation margin come from the sandbox's profile, never from which sandbox it is. This clock is the BOOT's:
 * it is not the Execution timeout, which keeps running across a swap.
 */
export function bootSchedule(bootDuration: BootDuration): BootSchedule {
  const endAtMs = bootDuration.maxSeconds * 1000;
  const margin = Math.min(endAtMs, Math.max(0, bootDuration.rotationMarginSeconds * 1000));
  return { marginAtMs: endAtMs - margin, interruptAtMs: endAtMs - Math.floor(margin / 2), endAtMs };
}

/** The waits between the rechecks of an unconfirmed cessation of a swapped boot: 15 s, 30 s, 60 s, 120 s, then 300 s repeated. */
const cessationRecheckWaitsMs = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/**
 * The wait before recheck `attempt` (from 0) of the cessation of a boot started `sinceBootMs` ago, bounded by the service deadline of that
 * boot (its maximum duration plus the delete slack); null at or past the deadline, when nothing is checked any more.
 */
export function cessationRecheckWait(attempt: number, sinceBootMs: number, schedule: BootSchedule): number | null {
  const left = schedule.endAtMs + bootDeleteSlackSeconds * 1000 - sinceBootMs;
  if (left <= 0) return null;
  return Math.min(left, cessationRecheckWaitsMs[Math.min(attempt, cessationRecheckWaitsMs.length - 1)]!);
}

/**
 * The swap notice, delivered as its own activation of the SAME Builder session before the boot ends. It asks only for the work
 * in progress on `origin`; the preservation gate decides afterwards, and only then is the boot replaced. Its text follows the family of
 * the push its activation receives: under the push of work in progress it asks to commit that work and push it; under the Publication
 * push (a Publication Execution has no work in progress) it asks for the verified head on `origin`, never a commit.
 */
export function swapNoticePrompt(input: { branch: string; push: PushPolicy; secondsLeft: number; interrupted: boolean; pullRequest: boolean }): string {
  const publication = !input.push.wip;
  return [
    'Factory notice (planned boot swap): this environment reached its rotation margin and will be REPLACED by a new one. You continue afterwards, in this same session, ' +
      `in the new environment. This environment keeps NO disk: whatever is not on the Work branch ${input.branch} on origin when it ends is lost.`,
    ...(input.interrupted
      ? [
          'The call that was running was interrupted by the Factory because it did not return in time: its effects may have happened in part. ' +
            `Inspect the state before ${publication ? 'publishing' : 'committing'}; do not repeat it here.`,
        ]
      : []),
    `You have about ${Math.max(0, Math.floor(input.secondsLeft))} seconds. ${publication ? 'Put the verified commit on origin' : 'Publish your work in progress'} NOW, ` +
      'in /workspace/checkout, and end your turn; the Factory checks by itself. ' +
      'It accepts only: no uncommitted change, no untracked file that is not ignored, no stash, and HEAD equal to the tip of the Work branch on origin.',
    ...(publication ? [...publicationPreservationLines(input.push), nothingPending] : wipNoticeLines(input)),
    'Do not continue the implementation, do not start long commands, do not ask questions and do not hand off for review in this activation. ' +
      'Ignored files, installed packages, caches and Docker data will not exist in the new environment.',
  ].join('\n');
}
const nothingPending = '- If nothing is pending and HEAD is already the tip on origin, just end your turn.';
/** The steps of a notice that asks for the work in progress: commit it, then the one push of the Work branch. */
const wipNoticeLines = (input: { push: PushPolicy; pullRequest: boolean }) => [
  '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
  `- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): ${pushCommand(input.push)}`,
  '- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.',
  nothingPending,
  input.pullRequest ? '- Do not open, close or edit pull requests here.' : '- No pull request is needed to publish work in progress; do not open one here.',
  'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: ' +
    'say what blocks it as your final message and end your turn.',
];

/**
 * The answer to a handoff that arrived once the working Builder was asked to yield. No review round opens in a boot that may end
 * before it does; the Builder yields at its next step and hands off again in the new boot, where the round opens with the same number.
 */
export const deferredRoundPrompt = (round: number) =>
  `Factory notice (review round not opened): this handoff arrived when this environment had already reached its rotation margin, so the Factory did NOT open review round ${round} here and did not use it. ` +
  'The environment is being replaced: the Factory asks you next to publish your work in progress, and you continue in this same session in the new environment. ' +
  'There, call handoff again, as before; the review round opens in the new environment.';

/** What the session reads when its work continues in the new boot, after the fixed new-boot notice. */
export const swapContinuationPrompt = (input: { interrupted: boolean }) =>
  [
    'continue',
    'Factory continuation of the SAME session after a planned boot swap: your work in progress was published and confirmed, the earlier environment ended and you are now in the ' +
      'new one described by the notice above. Continue the work where you left it; rebuild what you need (dependencies, caches, containers).',
    ...(input.interrupted
      ? ['A call was interrupted before the swap: inspect the current state before repeating it, and prefer a form of it that fits in one boot.']
      : []),
  ].join('\n');

/** V2-14: the diagnostic of the block, "sem progresso entre boots". */
export const noProgressCode = 'NO_PROGRESS_BETWEEN_BOOTS';
/** The block of a Work whose last four boots in a row were Contact losses. */
export const contactLostCode = 'SANDBOX_CONTACT_LOST';
/** How many Contact losses in a row block the Work. */
export const contactLossLimit = 4;
/** Waits before the next boot after the 1st, 2nd and 3rd Contact loss in a row: 5, 15 and 45 minutes. */
export const contactLossWaitsSeconds = [300, 900, 2700] as const;
/** How many boots of the Work the ledger keeps (the rule reads the last two and the Contact loss run). */
export const bootLedgerLimit = 16;

/** How an ended boot is named by the diagnostics: its boot, how it ended and the cause it recorded, when any. */
export type BootEnding = Pick<BootLedgerEntry, 'boot' | 'end' | 'cause'>;
/** The refusal a lost boot records as its cause, with the observation code when there was one. */
type LossRefusal = Pick<GateRefusal, 'code' | 'observation'>;

/** Whether a recorded loss cause is a Contact loss cause: an unavailable observation or an unrecoverable tool channel. */
export function contactLossCause(cause: string | null | undefined): boolean {
  if (!cause) return false;
  return cause === channelUnrecoverableCode || cause === gateObservationUnavailableCode || cause.startsWith(`${gateObservationUnavailableCode} (`);
}

/**
 * Whether an ended boot is a Contact loss: the Factory could not observe the workspace of the Sandbox or keep its tool channel with it,
 * the same rule for every sandbox. A loss that recorded another cause, or none, is not one; neither is another end.
 */
export function contactLoss(entry: Pick<BootLedgerEntry, 'end' | 'cause'>): boolean {
  return entry.end === 'loss' && contactLossCause(entry.cause);
}

/**
 * The cause a lost boot records: the refusal of the preservation gate that ended it, naming the observation code it could not make, or the
 * code the boot ends with when there was no refusal.
 */
export function lossCause(input: { refusal: LossRefusal; code?: string } | { refusal?: null | undefined; code: string }): string {
  if (input.refusal) return input.refusal.observation ? `${input.refusal.code} (${input.refusal.observation})` : input.refusal.code;
  return input.code;
}

/** How one of the two blocking boots is named by the diagnostics of the block: how it ended and its recorded cause, or `cause not recorded`. */
export function bootEndText(entry: BootEnding): string {
  const ended = entry.end === 'planned-swap' ? 'a planned swap' : 'a loss';
  return `${entry.boot} ended by ${ended}${entry.cause ? `: ${entry.cause}` : ' (cause not recorded)'}`;
}

/** The cause a lost boot records: an unrecoverable channel names itself; else the refusal of the check, with its observation; else the code. */
export function bootLossCause(input: { endCode?: string | null | undefined; checkCause?: string | null | undefined }): string {
  if (input.endCode === channelUnrecoverableCode) return channelUnrecoverableCode;
  if (input.checkCause) return input.checkCause;
  return lossCause({ code: input.endCode ?? 'CONTROLLER_CRASH' });
}

/** The ledger after one more ended boot: order kept, one entry per boot (a repeated record replaces it), oldest dropped. */
export function rememberBoot(ledger: readonly BootLedgerEntry[] | null | undefined, entry: BootLedgerEntry): BootLedgerEntry[] {
  return [...(ledger ?? []).filter(item => item.boot !== entry.boot), entry].slice(-bootLedgerLimit);
}

/** How many Contact losses in a row close the ledger. */
export function contactLossRun(ledger: readonly BootLedgerEntry[] | null | undefined): number {
  let run = 0;
  for (let index = (ledger?.length ?? 0) - 1; index >= 0; index -= 1) {
    if (!contactLoss(ledger![index]!)) break;
    run += 1;
  }
  return run;
}

/** The wait before the next boot after `run` Contact losses in a row (1..3): 5, 15 or 45 minutes; null for another run. */
export function contactLossWait(run: number): number | null {
  return run >= 1 && run <= contactLossWaitsSeconds.length ? contactLossWaitsSeconds[run - 1]! : null;
}

/** The last four boots when the ledger closes with four Contact losses in a row: the block of the Work. */
export function contactLostBlock(ledger: readonly BootLedgerEntry[] | null | undefined): BootLedgerEntry[] | null {
  return contactLossRun(ledger) >= contactLossLimit ? (ledger ?? []).slice(-contactLossLimit) : null;
}

/**
 * The Contact loss the ended boot of an Execution closes the ledger with: whether the ledger already holds the boot or Control records it
 * after the end, the run it ends and the cause it records are the same. Null when the boot is not a Contact loss.
 */
export function contactLossEnding(
  ledger: readonly BootLedgerEntry[] | null | undefined,
  ending: { boot: string; endCode?: string | null | undefined; checkCause?: string | null | undefined },
): { run: number; cause: string } | null {
  const recorded = (ledger ?? []).find(entry => entry.boot === ending.boot);
  if (recorded) return contactLoss(recorded) ? { run: contactLossRun(rememberBoot(ledger, recorded)), cause: recorded.cause! } : null;
  const cause = bootLossCause(ending);
  return contactLossCause(cause) ? { run: contactLossRun(ledger) + 1, cause } : null;
}

/** The two boots V2-14 reads: the last two of the ledger that are not a Contact loss. */
export function noProgressBoots(ledger: readonly BootLedgerEntry[] | null | undefined): BootLedgerEntry[] {
  return (ledger ?? []).filter(entry => !contactLoss(entry)).slice(-2);
}

const known = (tip: OriginObservation) => tip.state !== 'unknown';
const same = (from: OriginObservation, to: OriginObservation) =>
  from.state === 'present' && to.state === 'present' ? from.sha === to.sha : from.state === to.state;
/**
 * Whether a boot ended in a way that returns by itself (the planned swap, the loss answered by a substitute) having published nothing:
 * the Work branch tip on `origin`, as Control read it when the boot started and when it ended, did not move. An unread tip proves
 * nothing. A boot that ended by an ordinary return of control (`end`: an external wait with the gate accepted, a completion, a failure
 * with its own treatment) is not part of an automatic sequence of boots and never counts.
 */
const withoutProgress = (entry: BootLedgerEntry) => entry.end !== 'end' && known(entry.startTip) && known(entry.endTip) && same(entry.startTip, entry.endTip);

/**
 * V2-14: two consecutive boots of the same Work ended with no new commit published between them block instead of a third boot. The
 * boots are the Work's, across its Executions. Covers the indivisible call longer than a boot.
 */
export function bootLoopDecision(
  ledger: readonly BootLedgerEntry[] | null | undefined,
): { outcome: 'proceed' } | { outcome: 'blocked'; code: typeof noProgressCode; boots: [BootLedgerEntry, BootLedgerEntry]; tip: string | null } {
  const boots = noProgressBoots(ledger);
  if (boots.length < 2) return { outcome: 'proceed' };
  const [first, second] = boots as [BootLedgerEntry, BootLedgerEntry];
  if (!withoutProgress(first) || !withoutProgress(second)) return { outcome: 'proceed' };
  return { outcome: 'blocked', code: noProgressCode, boots: [first, second], tip: second.endTip.state === 'present' ? second.endTip.sha : null };
}

export function noProgressImpediment(
  input: { boots: readonly [BootLedgerEntry, BootLedgerEntry]; tip: string | null; branch: string; workId?: string },
  since: string,
): Impediment {
  const [first, second] = input.boots;
  const usual = contactLoss(first) || contactLoss(second) ? '' : 'The usual cause is a single step longer than one boot. ';
  return impediment({
    code: noProgressCode,
    scope: 'work',
    since,
    nextStep:
      `No progress between boots (sem progresso entre boots): the last two boots of this Work (${first.boot}, ${second.boot}) each ended by a planned swap or a loss ` +
      `without any new commit published on ${input.branch} (${input.tip ? `still at ${input.tip}` : 'the branch does not exist on origin'}), so no third boot was started. ` +
      `The last two boots: ${bootEndText(first)}; ${bootEndText(second)}. ${usual}` +
      'Inspect the Work (`factory show`, `factory logs`), change what makes the step indivisible or the boot duration of the ' +
      `sandbox profile, then let the Work try again with \`factory resume ${input.workId ?? '<work>'} --request-id <id>\` (it returns as one operational recovery and the sequence of ` +
      'boots is counted from zero), or cancel it.',
  });
}

export function contactLostImpediment(input: { boots: readonly BootLedgerEntry[]; workId?: string }, since: string): Impediment {
  const ids = input.boots.map(item => item.boot).join(', ');
  const listed = input.boots.map(bootEndText).join('; ');
  return impediment({
    code: contactLostCode,
    scope: 'work',
    since,
    nextStep:
      `Contact lost (perda de contato): the last four boots of this Work (${ids}) lost contact with the Sandbox — an unstable provider or a guest ` +
      `that fell by itself — and the Factory could not observe the workspace or keep the tool channel with it. The last four boots: ${listed}. ` +
      'Check the provider of the adapter and the logs (`factory show`, `factory logs`), then let the Work try again with ' +
      `\`factory resume ${input.workId ?? '<work>'} --request-id <id>\` (it returns as one operational recovery and clears the sequence of boots), or cancel it.`,
  });
}

type Sandbox = ExecutionPorts['sandbox'];
type Handle = Awaited<ReturnType<ExecutionPorts['workers']['activate']>>;
type Completion = Awaited<Handle['completed']>;
/** The environment and the boot this Execution owns now. */
type OwnBoot = Omit<Parameters<Sandbox['stop']>[0], 'reason'>;
type StartResult = Awaited<ReturnType<Sandbox['start']>>;
type InterruptResult = Awaited<ReturnType<NonNullable<Sandbox['interruptCalls']>>>;
/** Control's own read of the Work branch on `origin`. */
export type OriginRead = { kind: 'observed'; branch: BranchObservation; comparison: OriginComparison | null } | { kind: string; code: string };
type SwapEnd = { status: 'lost' | 'blocked' | 'held' | 'failed'; code: string | null };
type SwapReturn = { kind: 'return' } | { kind: 'continued'; handle: Handle; firstRound: number };
const returned = { kind: 'return' } as const;
/**
 * The session ref after a Host-initiated activation CONTINUED the working session (a gate correction, a swap notice): identity, hash and
 * size are the latest activation's (the file grew), the profile stays the WORKING activation's. Those activations run without the handoff
 * policy, so the Workers record their ref with a tool set that lacks `handoff`; recorded as the Execution's session it made the next
 * resume, planned with the handoff policy, see a different tool set and REPLACE the session (`replace`/`SESSION_INCOMPATIBLE`,
 * differences `tools`, after a correction the gate then accepted).
 */
export const continuedBy = (working: SessionRef, latest: SessionRef): SessionRef => ({ ...latest, profile: working.profile });
const noticeStatus = (result: Completion) => (result.status === 'success' ? 'completed' : result.status === 'question' ? 'question' : 'failure');
const noticeCode = (result: Completion) => (result.status === 'failure' ? result.code : result.status === 'boot-swap' ? 'SWAP_NOTICE_YIELDED' : null);
const notContinuousDetail = (read: { outcome: string; code?: string }) => `BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:${read.code ?? read.outcome}`;

/** What the clock of a boot, its stop and its record in the Work's ledger touch in the world. */
export type BootClockEffects = {
  monotonic(): number;
  /** Waits `ms` and rejects when `signal` aborts. */
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  /** The environment and boot of the Execution, while it has both. */
  own(): OwnBoot | null;
  deliver: ExecutionPorts['workers']['deliver'];
  /** Undefined when the sandbox cannot interrupt a call. */
  interruptCalls(input: OwnBoot & { invocationId: string }): Promise<InterruptResult> | undefined;
  /** What a dropped tool channel left on the boot, read before its stop. */
  channelReport(): Promise<unknown>;
  stop: Sandbox['stop'];
  /** The maximum duration was reached: the boot is over. */
  durationReached(): void;
  /** The Work branch tip on `origin`, at the end of a lost boot. */
  readTip(): Promise<OriginRead>;
  endSwap(outcome: SwapEnd): Promise<unknown>;
  recordBootEnd(entry: BootLedgerEntry): Promise<ReturnType<typeof bootLoopDecision> | 'stale'>;
  /** The calendar's now, as an ISO timestamp. */
  at(): string;
  observe(event: string, reasons?: string[]): void;
};

/** What the planned swap touches in the world besides the boot clock's effects. */
export type SwapEffects = {
  beginSwap(input: { fromBoot: string; yieldedInvocationId: string; interrupted: boolean }): Promise<unknown>;
  /** The Builder invocation of this Execution, and the one that continues it after the swap. */
  invocationId(): string;
  setInvocation(invocationId: string): void;
  newId(): string;
  activity(event: string): Promise<void>;
  /** The grant in force; undefined once withdrawn. */
  credential(): BuilderGrant | undefined;
  pullRequest(): Promise<boolean>;
  recordNotice(notice: { invocationId: string; status?: 'not-started' | 'completed' | 'question' | 'failure'; code?: string | null }): Promise<unknown>;
  checkStop(): void;
  interrupted(): boolean;
  /** `prompt`: the notice, written for the push the activation receives. */
  activateNotice(input: OwnBoot & { invocationId: string; prompt: BuilderPrompt; session: SessionRef; credential: BuilderGrant }): Promise<Handle>;
  activateSuccessor(input: {
    invocationId: string;
    boot: OwnBoot['boot'];
    prompt: string;
    first: number;
    findings: ReturnType<typeof inheritedFindings>;
    session: SessionRef;
    credential: BuilderGrant;
  }): Promise<Handle>;
  attach(worker: string): Promise<void>;
  /** Ends with the interruption of the Execution. */
  wait<T>(promise: Promise<T>): Promise<T>;
  /** Renews the credential while `promise` runs. */
  renewWhile<T>(promise: Promise<T>): Promise<T>;
  gate(occasion: PreservationOccasion, returned: { session: SessionRef | null }): Promise<'accepted' | 'lost' | 'stale'>;
  endAsLoss(code: string): Promise<void>;
  /** The commit the gate confirmed for the Work. */
  preservation(): Promise<PreservationView | null>;
  /** Ends the watch of the environment of the boot being replaced. */
  unwatch(): void;
  hold(code: string, nextStep: string, detail?: string): Promise<unknown>;
  /** The hold of an unconfirmed cessation that a later check confirmed, settled at once by the ordinary reconciliation under `basis`. */
  settleHeld(basis: string): Promise<unknown>;
  /** The Execution ends without a boot: its timeout clock stops, its end is recorded, its credentials withdrawn and its Slot released. */
  stopTimeout(): void;
  recordEnd(code: string, session: SessionRef | null): Promise<unknown>;
  withdraw(): Promise<void>;
  release(): Promise<unknown>;
  /** Starts the boot that replaces the swapped one, at `commit`. */
  start(commit: string): Promise<StartResult>;
  recordStartWait(input: { code: string; detail: string | null; attempt: number; waitSeconds: number }): Promise<unknown>;
  /** Waits out a refusal for capacity; ends with the interruption of the Execution. */
  capacitySleep(ms: number): Promise<void>;
  /** The new boot is the Execution's own from now on. */
  booted(boot: OwnBoot['boot']): void;
  /** Control's read of the Work branch on `origin`, compared with `commit`. */
  readFrom(commit: string): Promise<OriginRead>;
  completeSwap(input: { fromBoot: string; toBoot: string; commit: string }): Promise<unknown>;
  /** The first review round of the continuation and the findings its session holds. */
  rounds(): Promise<{ first: number; findings: ReturnType<typeof inheritedFindings> }>;
  recordContinuation(input: { boot: string; invocationId: string; bootNotice: BootNoticeRecord | null }): Promise<unknown>;
};

/**
 * The clock of the boots of ONE Execution, the planned swap between two of them, the stop of its own boot and the record of its end in
 * the Work's ledger. `scope` ends with the owner stop or the interruption of the Execution. Everything that touches the world is an
 * injected function; no I/O, clock or timer of its own. This clock is the boot's: the Execution timeout keeps running across a swap.
 */
export function bootRotation(input: {
  schedule: BootSchedule;
  executionId: string;
  branch: string;
  checkoutPath: string;
  scope: AbortSignal;
  effects: BootClockEffects;
}) {
  const { schedule, executionId, branch, scope, effects } = input;
  let clock = new AbortController();
  let mono = 0;
  let begin: 'start' | 'planned-swap' = 'start';
  let startTip: OriginObservation = { state: 'unknown', code: 'ORIGIN_NOT_READ' };
  /** The commit the CURRENT boot cloned (Control's read of `origin`); null with a persistent disk. */
  let startCommit: string | null = null;
  let ceased = false;
  /** `working`: the Builder activation doing the work of this Execution, while it runs (the only one a swap is asked of). */
  /** `yieldConfirmed`: the working Builder confirmed the request to yield (its Host yields at its next step). */
  const rotation: {
    due: boolean;
    requested: boolean;
    yieldConfirmed: boolean;
    interrupted: boolean;
    working: { worker: string; invocationId: string } | null;
  } = {
    due: false,
    requested: false,
    yieldConfirmed: false,
    interrupted: false,
    working: null,
  };

  /**
   * The working Builder is told that the swap is due. Nothing is interrupted: its Host lets the call in flight
   * return and then ends the activation `boot-swap` with the session preserved. A delivery that fails changes nothing here: the boot
   * clock goes on to the interruption and, at the end of the boot, to the loss path.
   */
  async function requestYield() {
    if (!rotation.due || rotation.requested || !rotation.working) return;
    rotation.requested = true;
    const working = rotation.working;
    const delivered = await effects.deliver(working.worker, { kind: 'boot-swap' }).catch(() => ({ status: 'failure' as const, code: 'DELIVERY_UNCONFIRMED' }));
    effects.observe('boot-swap-requested', [delivered.status === 'failure' ? delivered.code : delivered.status]);
    // Not delivered (the worker had not started yet, or its channel did not answer): asked again with half the margin left.
    if (delivered.status === 'failure') rotation.requested = false;
    else if (rotation.working === working) rotation.yieldConfirmed = true;
  }
  /** With half the margin left, the call of the working session that has not returned is interrupted by the sandbox. */
  async function interruptCall() {
    const own = effects.own();
    if (!rotation.working || !own) return;
    const pending = effects.interruptCalls({ ...own, invocationId: rotation.working.invocationId });
    if (!pending) return;
    const result = await pending.catch(() => ({ status: 'unavailable' as const, code: 'INTERRUPTION_FAILED' }));
    // Only a call that was really cut is told to the session as interrupted.
    rotation.interrupted = result.status === 'interrupted' && result.calls > 0;
    effects.observe('boot-swap-call-interrupted', [result.status === 'interrupted' ? String(result.calls) : result.code]);
  }
  /**
   * The clock of one boot, started when its start was requested: at the margin the swap becomes due; with half the margin left a call
   * that has not returned is interrupted by the sandbox; at the maximum duration the boot is over and whatever the gate did not accept
   * is lost (the loss path of the environment that ended).
   */
  function arm() {
    clock.abort();
    clock = new AbortController();
    Object.assign(rotation, { due: false, requested: false, yieldConfirmed: false, interrupted: false });
    const signal = AbortSignal.any([clock.signal, scope]);
    const origin = mono;
    const until = async (offset: number) => {
      for (let left = offset - (effects.monotonic() - origin); left > 0 && !signal.aborted; left = offset - (effects.monotonic() - origin))
        await effects.sleep(left, signal);
      return !signal.aborted;
    };
    void (async () => {
      if (!(await until(schedule.marginAtMs))) return;
      rotation.due = true;
      await requestYield();
      if (!(await until(schedule.interruptAtMs))) return;
      await requestYield();
      await interruptCall();
      if (await until(schedule.endAtMs)) effects.durationReached();
    })().catch(() => {
      // Its effects catch their own failures; what ends the clock is an aborted sleep, when the boot is disarmed or armed again.
    });
  }
  /** Stops the own boot; undefined when the Execution has none. */
  async function stop(reason: string) {
    clock.abort();
    const own = effects.own();
    if (!own) return undefined;
    await effects.channelReport();
    return effects.stop({ ...own, reason }).catch(() => ({ status: 'indeterminate' as const, cessationConfirmed: false as const, code: 'STOP_UNAVAILABLE' }));
  }
  /**
   * One ended boot of this Work enters its ledger; the limit against loops is decided in that same commit. `loss`
   * reads the Work branch tip on `origin` itself (Control's own read); an ordinary end is never counted, so nothing is read for it.
   * `code`: the code the boot ends with (the code of an open swap ended as lost), default the environment ended code; `refusal`: the
   * refusal of the preservation gate that ended it, whose code with the observation code is the cause of the loss.
   */
  async function noteEnd(end: 'loss' | 'end', input: { code?: string; refusal?: LossRefusal | null } = {}) {
    const own = effects.own();
    if (!own) return;
    const code = input.code ?? environmentEndedCode;
    const cause = input.refusal ? lossCause({ refusal: input.refusal }) : lossCause({ code });
    const endTip: OriginObservation =
      end === 'end'
        ? { state: 'unknown', code: 'ORIGIN_NOT_READ' }
        : await effects.readTip().then(
            read => ('branch' in read ? read.branch : { state: 'unknown' as const, code: read.code }),
            () => ({ state: 'unknown' as const, code: 'ORIGIN_READ_FAILED' }),
          );
    if (end === 'loss') await quietly(effects.endSwap({ status: 'lost', code }));
    await quietly(
      effects.recordBootEnd({
        boot: own.boot,
        executionId,
        begin,
        end,
        startTip,
        endTip,
        at: effects.at(),
        ...(end === 'loss' ? { cause } : {}),
      }),
    );
  }

  /** The swap notice: its OWN activation of the working session, in the boot that is about to end. The session as it left it, or `stale`. */
  async function notify(session: SessionRef, interrupted: boolean, own: OwnBoot, fx: SwapEffects): Promise<SessionRef | 'stale'> {
    const invocationId = fx.newId();
    const credential = fx.credential();
    const pullRequest = await fx.pullRequest();
    const secondsLeft = Math.max(0, (schedule.endAtMs - (effects.monotonic() - mono)) / 1000);
    const prompt: BuilderPrompt = push => swapNoticePrompt({ branch, push, secondsLeft, interrupted, pullRequest });
    if (!credential) {
      await fx.recordNotice({ invocationId, status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' });
      return session;
    }
    // The invocation is recorded BEFORE the launch: an activation of this Execution is never unknown to the authority.
    if ((await fx.recordNotice({ invocationId })) === 'stale') {
      effects.observe('stale');
      return 'stale';
    }
    fx.checkStop();
    const notifier = await fx.activateNotice({ ...own, invocationId, prompt, session, credential }).catch(async error => {
      if (scope.aborted) throw error;
      await fx.recordNotice({ invocationId, status: 'not-started', code: codeOf(error, 'SWAP_NOTICE_ACTIVATION_FAILED') });
      return null;
    });
    return notifier ? noticed(notifier, invocationId, session, fx) : session;
  }
  /** The notice is part of the session from here on; a notice that failed leaves the session as the work left it. */
  async function noticed(notifier: Handle, invocationId: string, session: SessionRef, fx: SwapEffects) {
    await fx.attach(notifier.worker);
    try {
      await fx.wait(notifier.started);
      await fx.activity('boot-swap-notice-started');
      const result = await fx.wait(fx.renewWhile(notifier.completed));
      await fx.recordNotice({ invocationId, status: noticeStatus(result), code: noticeCode(result) });
      return result.status !== 'failure' && result.session ? continuedBy(session, result.session) : session;
    } finally {
      notifier.close();
    }
  }
  /**
   * Cessation confirmed BEFORE anything else starts: never two boots of one Work at the same time. Unconfirmed, the Execution is held and
   * the end of the old boot is asked again until the service deadline of that boot; a later confirmation settles the hold (the Execution
   * ends and a substitute resumes the work from `origin` through the queue). Nothing here ever starts a boot.
   */
  async function cease(fx: SwapEffects): Promise<boolean> {
    fx.unwatch();
    const own = effects.own();
    const stopped = await fx.renewWhile(stop('planned-swap'));
    if (stopped?.cessationConfirmed) return (ceased = true);
    const code = 'BOOT_SWAP_CESSATION_UNCONFIRMED';
    await quietly(effects.endSwap({ status: 'held', code: `${code}:${stopped?.code ?? 'STOP_UNAVAILABLE'}` }));
    await fx.hold(
      code,
      'The preservation gate accepted, but the cessation of the boot being replaced is not confirmed: no new boot was started ' +
        '(never two boots of one Work at once). The Factory checks the cessation again until the service deadline of that boot; once it is ' +
        'confirmed, the Execution ends, the Slot returns and a substitute resumes the work from origin through the queue. Past that deadline ' +
        'the Slot stays occupied until the next controller boot reconciles the hold.',
    );
    // A held Execution does not time out; its hold is settled here or by the next controller boot.
    fx.stopTimeout();
    if (own && (await ceasedLater(own))) {
      ceased = true;
      await quietly(fx.settleHeld('planned-swap-ceased-late'));
    }
    return false;
  }
  /** Asks the end of the held boot again, at growing waits, until a stop confirms its cessation or the service deadline of the boot passes. */
  async function ceasedLater(own: OwnBoot): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      const wait = cessationRecheckWait(attempt, effects.monotonic() - mono, schedule);
      if (wait === null) return false;
      await effects.sleep(wait, scope).catch(() => {
        // An aborted sleep is the end of the scope, checked right below.
      });
      if (scope.aborted) return false;
      const again = await effects.stop({ ...own, reason: 'planned-swap' }).catch(() => null);
      effects.observe('boot-swap-cessation-recheck', [again?.cessationConfirmed ? 'confirmed' : (again?.code ?? 'STOP_UNAVAILABLE')]);
      if (again?.cessationConfirmed) return true;
    }
  }
  /** The Execution ends here instead of continuing: its old boot ceased, so the Slot is released at once. */
  async function endWithoutBoot(fx: SwapEffects, session: SessionRef | null, status: 'blocked' | 'failed', code: string, detail = code) {
    fx.stopTimeout();
    await quietly(effects.endSwap({ status, code: detail }));
    await fx.recordEnd(code, session);
    await fx.withdraw();
    await fx.release();
    effects.observe(`boot-swap-${status}`, [detail]);
    return returned;
  }
  /**
   * A refusal of the service for capacity started nothing and
   * the work is on `origin`, so the Execution waits (15 s, 60 s, then 300 s repeated) and tries again by itself: no impediment and no
   * operational recovery. The Execution's own timeout still applies to the wait; an interruption ends it at once.
   */
  async function startNext(commit: string, fx: SwapEffects): Promise<StartResult | 'stale'> {
    for (let attempt = 0; ; attempt += 1) {
      fx.checkStop();
      mono = effects.monotonic();
      const next = await fx.renewWhile(fx.start(commit));
      if (next.status !== 'failure' || !isBootCapacityRefusal(`START_${next.code}`)) return next;
      const waitSeconds = bootCapacityWait(attempt);
      if ((await fx.recordStartWait({ code: `START_${next.code}`, detail: next.detail ?? null, attempt, waitSeconds })) === 'stale') {
        effects.observe('stale');
        return 'stale';
      }
      effects.observe('boot-swap-capacity-wait', [`START_${next.code}`, String(waitSeconds)]);
      await fx.wait(fx.renewWhile(fx.capacitySleep(waitSeconds * 1000)));
    }
  }
  /** What the continued session reads first in the new boot, and the record of the new-boot notice (null when it is not due). */
  function continuationOf(
    next: Extract<StartResult, { status: 'success' }>,
    read: Extract<ReturnType<typeof originContinuity>, { outcome: 'continuous' }>,
    swap: { oldBoot: string; interrupted: boolean },
  ): { prompt: string; bootNotice: BootNoticeRecord | null } {
    const due = bootNoticeDue({ lastSeen: swap.oldBoot, boot: next.boot });
    const artifacts = { restored: [...(next.artifacts?.restored ?? [])], lost: (next.artifacts?.lost.length ?? 0) > 0 };
    const notice = newBootNotice({
      branch,
      checkout: input.checkoutPath,
      startCommit: read.startCommit,
      confirmed: read.confirmed,
      commits: read.commits,
      truncated: read.truncated,
      artifacts,
    });
    const prompt = `${due ? `${notice}\n\n` : ''}${swapContinuationPrompt({ interrupted: swap.interrupted })}`;
    const bootNotice = due
      ? { boot: next.boot, previousBoot: swap.oldBoot, startCommit: read.startCommit, confirmed: read.confirmed, commits: read.commits.length, ...artifacts }
      : null;
    return { prompt, bootNotice };
  }
  /**
   * The same session continues in the new boot, starting with the fixed notice of the new boot (it is the first activation it
   * sees there). Review rounds go on after the ones this Execution already used; the session holds the findings delivered so far.
   */
  async function continueIn(
    next: Extract<StartResult, { status: 'success' }>,
    read: Extract<ReturnType<typeof originContinuity>, { outcome: 'continuous' }>,
    swap: { oldBoot: string; commit: string; session: SessionRef; interrupted: boolean },
    fx: SwapEffects,
  ): Promise<SwapReturn> {
    const abandon = async () => {
      effects.observe('stale');
      await stop('boot swap abandoned');
      return returned;
    };
    if ((await fx.completeSwap({ fromBoot: swap.oldBoot, toBoot: next.boot, commit: swap.commit })) === 'stale') return abandon();
    // Interrupted while the boot started (timeout, cancellation, delivery): the ordinary interruption stops this new boot.
    if (fx.interrupted()) throw new Error('EXECUTION_TIMEOUT');
    const { prompt, bootNotice } = continuationOf(next, read, swap);
    const { first, findings } = await fx.rounds();
    const credential = fx.credential();
    if (!credential) throw new Error('CREDENTIALS_WITHDRAWN');
    const invocationId = fx.newId();
    if ((await fx.recordContinuation({ boot: next.boot, invocationId, bootNotice })) === 'stale') return abandon();
    // The Builder invocation of this Execution is now the one that continues the session (Questions and receipts are correlated with it).
    fx.setInvocation(invocationId);
    fx.checkStop();
    const successor = await fx.activateSuccessor({ invocationId, boot: next.boot, prompt, first, findings, session: swap.session, credential });
    await fx.attach(successor.worker);
    await fx.wait(successor.started).catch(error => {
      successor.close();
      throw error;
    });
    await fx.activity('boot-swap-continued');
    effects.observe('boot-swapped', [next.boot]);
    return { kind: 'continued', handle: successor, firstRound: first };
  }
  /** The new boot starts at the tip of the Work branch on `origin`, only once the old one ceased; then the session continues in it. */
  async function replace(preserved: PreservationView, oldBoot: string, session: SessionRef, interrupted: boolean, fx: SwapEffects) {
    // Continuity is a fact of `origin`; the new boot starts at the tip (the confirmed commit, or whatever descends from it).
    const origin = await fx.readFrom(preserved.commit);
    const read =
      'branch' in origin
        ? originContinuity({ preserved, branch, origin: origin.branch, comparison: origin.comparison })
        : { outcome: 'unknown' as const, code: origin.code };
    // Not continuous (or unread): the next Execution's own read of origin decides it, as after any interruption.
    if (!('branch' in origin) || read.outcome !== 'continuous')
      return endWithoutBoot(fx, session, 'failed', 'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS', notContinuousDetail(read));
    const next = await startNext(read.startCommit, fx);
    if (next === 'stale') return returned;
    // A definitive refusal started nothing: the Execution ends and comes back through the queue. An indeterminate one may have.
    if (next.status === 'failure') return endWithoutBoot(fx, session, 'failed', 'BOOT_SWAP_START_REFUSED', `BOOT_SWAP_START_REFUSED:${next.code}`);
    if (next.status !== 'success') {
      await quietly(effects.endSwap({ status: 'held', code: `BOOT_SWAP_START_${next.code}` }));
      await fx.hold(
        `BOOT_SWAP_START_${next.code}`,
        'The boot that replaces the swapped one did not become operational and its state is not known; no automatic retry. Observe/stop the environment explicitly.',
        next.detail,
      );
      return returned;
    }
    ceased = false;
    begin = 'planned-swap';
    startTip = origin.branch;
    startCommit = read.startCommit;
    fx.booted(next.boot);
    arm();
    return continueIn(next, read, { oldBoot, commit: preserved.commit, session, interrupted }, fx);
  }
  /** After the notice: the gate must accept, the old boot must cease and the ledger must allow a third boot before the new one starts. */
  async function afterNotice(
    noticedSession: SessionRef | null,
    own: OwnBoot,
    interrupted: boolean,
    fx: SwapEffects,
    sessionRefusal: string | undefined,
  ): Promise<SwapReturn> {
    const swapping = { session: noticedSession };
    const gate = await fx.gate('planned-swap', swapping);
    const session = swapping.session;
    // The gate did not accept, so the loss path applies at once (the boot is ended as a loss, the loss
    // is recorded on the Work and a substitute session resumes from the last push through the queue).
    if (gate === 'lost') {
      await fx.endAsLoss(gateRefusedCode);
      return returned;
    }
    const preserved = gate === 'accepted' ? await fx.preservation() : null;
    if (!preserved) {
      await quietly(effects.endSwap({ status: 'held', code: gate === 'stale' ? 'STALE' : 'PRESERVATION_NOT_RECORDED' }));
      return returned;
    }
    if (!(await cease(fx))) return returned;
    // Two boots in a row that published nothing block the Work instead of a third boot (decided in the ledger's commit).
    const endTip = { state: 'present' as const, sha: preserved.commit };
    const ended = await effects.recordBootEnd({ boot: own.boot, executionId, begin, end: 'planned-swap', startTip, endTip, at: effects.at() });
    if (ended !== 'stale' && ended.outcome === 'blocked') return endWithoutBoot(fx, session, 'blocked', noProgressCode);
    // Without the preserved session there is nothing to continue: the work is on origin, and a substitute resumes it through the queue.
    // The end of the swap says why the owner did not observe the session the work yielded, when it said so.
    if (!session)
      return endWithoutBoot(
        fx,
        session,
        'failed',
        'BOOT_SWAP_SESSION_NOT_PRESERVED',
        sessionRefusal ? `BOOT_SWAP_SESSION_NOT_PRESERVED:${sessionRefusal}` : 'BOOT_SWAP_SESSION_NOT_PRESERVED',
      );
    return replace(preserved, own.boot, session, interrupted, fx);
  }

  return {
    /** The boot that ceased with its work confirmed on `origin` (a planned swap between two boots): nothing is left to check or lose. */
    get ceased() {
      return ceased;
    },
    /** The commit the current boot cloned (Control's read of `origin`); null with a persistent disk. */
    get startCommit() {
      return startCommit;
    },
    /** The working Builder was asked to yield for the swap and confirmed it: no review round opens in this boot any more. */
    get yieldConfirmed() {
      return rotation.yieldConfirmed;
    },
    /** The start of the first boot is requested now, from `tip`, cloning `commit`. */
    starting(tip: OriginObservation, commit: string | null) {
      mono = effects.monotonic();
      startTip = tip;
      startCommit = commit;
    },
    arm,
    disarm: () => clock.abort(),
    /** The Builder activation doing the work, while it runs; a swap already due is asked of it at once. */
    working(working: { worker: string; invocationId: string } | null) {
      rotation.working = working;
      rotation.requested = false;
      rotation.yieldConfirmed = false;
      if (working)
        void requestYield().catch(() => {
          // A delivery that fails is observed by `requestYield` itself and asked again with half the margin left.
        });
    },
    stop,
    noteEnd,
    /**
     * The planned swap of this Execution's boot. The working session yielded; the swap notice is its
     * OWN activation of that same session, in the boot that is about to end (publish the work in progress); the preservation gate must
     * accept; the cessation of the old boot must be confirmed; ONLY THEN is the new boot started (never two boots of one Work), at the
     * tip of the Work branch on `origin`, and the same session continues in it after the fixed new-boot notice. Work, Execution, Slot,
     * timeout clock and budget charge are untouched; nothing is admitted and no operational recovery is consumed.
     */
    async swap(yielded: { session?: SessionRef | null | undefined; sessionRefusal?: string | undefined }, fx: SwapEffects): Promise<SwapReturn> {
      const own = effects.own()!;
      const interrupted = rotation.interrupted;
      if ((await fx.beginSwap({ fromBoot: own.boot, yieldedInvocationId: fx.invocationId(), interrupted })) === 'stale') {
        effects.observe('stale');
        return returned;
      }
      await fx.activity('boot-swap-due');
      effects.observe('boot-swap-due', interrupted ? ['CALL_INTERRUPTED'] : []);
      // The swap notice goes to the session that is doing the work (continued, in the old boot). Without its preserved session the
      // gate still decides, and its refusals go to the preservation session.
      const session = yielded.session ? await notify(yielded.session, interrupted, own, fx) : null;
      if (session === 'stale') return returned;
      return afterNotice(session, own, interrupted, fx, yielded.session ? undefined : yielded.sessionRefusal);
    },
  };
}

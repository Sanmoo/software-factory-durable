import { createHash } from 'node:crypto';
import type { BootRef, EnvironmentRef } from '../../sandbox/index.js';
import { failureDetail, type ProposalHandoff, type ProposalIdentity, type ReviewerRole, type ReviewOpinion } from '../../contracts/index.js';
import type { HandoffEvent, ReviewContextWrite } from '../../workers/index.js';
import {
  classifyRepairCapture,
  exemptionBasis,
  rebaseBasis,
  deliveryPrompt,
  exemptionPrompt,
  lastReviewed,
  mergeCommitCapture,
  planReviews,
  refusalPrompt,
  reviewContext,
  type CaptureClass,
  type ReviewPlan,
} from '../rules/review.js';
import type { OwnerStop } from './owner-stop.js';
import { recordConclusion, recordDelivery, recordHandoff, recordReviewerEnd, recordReviewerStart } from './review.js';
import {
  carryBasis,
  carryPlan,
  carrySource,
  identityChange,
  refusedFailure,
  incorporable,
  harnessLimitedReviews,
  limitedWait,
  quotaWaitOf,
  reviewerCredential,
  roundStopOf,
  retryCause,
  retryDecision,
  reviewProfile,
  undiscovered,
  launchRefusal,
  type CarryPlan,
} from '../rules/review-recovery.js';
import { harnessRateCode } from '../rules/recovery.js';
import { pacedStreak, readCredentialWaits, registerHarnessFailures, type HarnessFailure } from './credential-waits.js';
import { recordNotRetried, recordReviewerRetry, releaseReviewerRetry } from './review-recovery.js';
import type { AccessDependencies, AdapterExecutionPorts, ExecutionPorts, ExecutionView, HarnessWait, PollingClock, ReviewRoundView } from '../types.js';
import { readWork, type WorkRecord } from './work-record.js';
import { ticketBriefOf, workingTicket } from './ticket-comments.js';
import { incorporatedChanges } from '../rules/divergence.js';
import { humanTips, verifiedHeads } from '../rules/preservation-gate.js';
import { onAdapter } from './adapters.js';
import type { Session } from './store.js';

/** The Reviewer budget adjustment reserved with an Execution, for each of its Reviewer attempts (absent: the release's). */
const recordedReviewerBudget = (request: ExecutionView['request']) => (request.reviewerBudget ? { reviewerBudget: { ...request.reviewerBudget } } : {});
/** The concrete error a refused activation threw (its code, when it names one) and the window a GitHub rate limit gave with it. */
function launchError(error: unknown): [code: string | null, waitSeconds?: number] {
  const code = error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : null;
  const wait = error instanceof Error && 'waitSeconds' in error ? error.waitSeconds : undefined;
  return typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? [code, Math.ceil(wait)] : [code];
}
/** What a capture is classified from. */
type CaptureFacts = {
  multi: boolean;
  failure: string | null;
  event: HandoffEvent;
  before: ProposalIdentity | null;
  /** The Work as Control read it for this round (multi only): its Execution's earlier rounds, its checks and its publication. */
  shown: WorkRecord | undefined;
  work: WorkRecord;
  execution: ExecutionView;
  last: boolean;
};
/**
 * The class of a capture. A merge commit a rebase-only repository cannot integrate goes back to the Builder once, before any reviewer,
 * verification or publication (`mergeCommitCapture`); otherwise no new round only when demonstrably unchanged or held exactly by a new commit,
 * and an old approval is never reused. A single round (no `multi`) or a failed capture is always a review.
 */
function captureClass(input: CaptureFacts): CaptureClass {
  const { event } = input;
  if (!input.multi || input.failure || event.status !== 'captured') return { kind: 'review' };
  const rounds = input.shown?.execution?.review?.rounds ?? [];
  return (
    mergeRefusalOf(input, event.summary, rounds) ??
    classifyRepairCapture({ summary: event.summary, identity: input.before, rounds, rebased: rebaseBasis(input.work, input.execution) })
  );
}
/** The merge commit refusal of a capture, from the facts Control recorded: methods, human tips, verified heads and the earlier rounds. */
function mergeRefusalOf({ shown, execution, last }: CaptureFacts, summary: ProposalHandoff, rounds: ReviewRoundView[]) {
  const publication = shown?.publication;
  return mergeCommitCapture({
    summary,
    methods: shown?.checks?.latest.acceptedMergeMethods,
    human: humanTips(publication).length > 0 || Boolean(execution.request.reconciliation),
    verified: verifiedHeads(publication),
    rounds,
    last,
  });
}
/** What the Work observes of a recorded capture, by its class. */
const handoffOutcome: Record<CaptureClass['kind'], string> = { review: 'reviewing', exemption: 'review-exempted', refusal: 'review-refused' };
/** The session of each role's opinion in the last reviewed round, which a later round prefers to continue (null: none). */
/** The calendar's now (ISO), as the persisted waits record it. */
const nowOf = (ports: Pick<ExecutionPorts, 'calendar'>) => new Date((ports.calendar ?? Date).now()).toISOString();
const sessionsOf = (previous: ReviewRoundView | null | undefined) => ({
  standards: previous?.reviewers.standards.opinion?.session.file ?? null,
  spec: previous?.reviewers.spec.opinion?.session.file ?? null,
});
/** The plans with the sha256 of the review context their attempt wrote (unchanged when it was not written). */
const withContext = (plans: ReviewPlan[], written: ReviewContextWrite) =>
  written.status === 'written' ? plans.map(plan => ({ ...plan, review: { ...plan.review, contextSha256: written.sha256 } })) : plans;
/** What a reviewer's activation receives of its plan: the sha256 of its review context stays in the Control's record. */
const activatedReview = ({ review: { contextSha256: _recorded, ...review } }: ReviewPlan) => review;
/** A reviewer retry continues the same session, unless it is a re-read that must start a new one (whose reads the Host counts). */
const continuedSession = (plan: ReviewPlan, decision: { fresh?: true }) =>
  plan.review.continueFrom && !decision.fresh ? { previousSessions: { [plan.role]: plan.review.continueFrom } } : {};

/**
 * The review round of an Execution: it depends only on the dispatcher's dependencies, the store and the
 * owner stop, never on the dispatcher's maps of running Executions.
 */
export function createReviewRound(deps: {
  session: Session;
  access: AccessDependencies;
  ports: AdapterExecutionPorts;
  readWorks(): Promise<WorkRecord[]>;
  clock: PollingClock;
  /** No new effect starts after the owner stop. */
  ownerStop: OwnerStop;
  observe(work_id: string | null, outcome: string, reasons?: string[]): void;
}) {
  const { session, ports, clock, ownerStop, observe } = deps;
  type Handle = Awaited<ReturnType<ExecutionPorts['workers']['activate']>>;
  const unavailable = (code: string, detail?: string): ProposalIdentity => ({ status: 'unavailable', code, ...(detail ? { detail } : {}) });
  /**
   * One review round inside the SAME Execution/Slot/boot (spec §5.6/§6.4): the Builder is already suspended by its Host; the handoff and
   * both reviewer intents are durable before any reviewer starts; Standards and Spec run in parallel; each complete opinion (or failure)
   * is committed; only after BOTH reviewers' activity ended (completion observed, tool binding closed) the identity is re-observed, the
   * round concluded durably and the effective results delivered to the preserved Builder session. No reviewer retry, no new Slot.
   */
  async function reviewRound(
    work: WorkRecord,
    execution: ExecutionView,
    environment: EnvironmentRef,
    boot: BootRef,
    handle: Handle,
    event: HandoffEvent,
    holdExecution: (code: string, nextStep: string, quota?: HarnessWait) => Promise<void>,
    /** The Execution's activity scope: reviewers share its clock/timeout (spec §5.6/§5.7); an interruption ends the round at once. */
    scope: { wait<T>(promise: Promise<T>): Promise<T>; signal: AbortSignal; interrupted(): boolean; activity(event: string): Promise<void> },
    firstRound = 1,
  ): Promise<boolean> {
    const { executionId } = execution;
    const { round } = event;
    const reviews = ports.reviews!;
    // Ticket 13: repeated captures (handoffs and the Host's closing capture) with exemptions; absent = the single ticket 12 round.
    const multi = reviews.rounds !== undefined;
    const lastSlot = multi && round >= firstRound + reviews.rounds!.max - 1;
    const shown = multi ? (await deps.readWorks()).find(item => item.work_id === work.work_id) : undefined;
    const prior = shown?.execution?.review?.rounds ?? [];
    // The Execution's own hold. Control withdraws the Builder credentials in the settle of the stop that follows the round, after
    // its check of the workspace, so the work that is not on origin is published by the Factory's checkpoint; no reviewer gets that grant.
    // A new rate limit of a reviewer's credential counts the rate limits of that credential right before it, from what every Work recorded.
    // The rate limits in a row of each credential right before the ones this round registered: registering them moves the sequence on.
    const streaksBefore = new Map<string | null, number>();
    const streakBefore = async (credential: string | null) => {
      if (!streaksBefore.has(credential)) streaksBefore.set(credential, await pacedStreak(session, await deps.readWorks(), credential));
      return streaksBefore.get(credential)!;
    };
    const hold = async (code: string, nextStep: string, quota?: HarnessWait) => {
      const counted =
        code === harnessRateCode && quota && quota.streak === undefined ? { ...quota, streak: await streakBefore(quota.credential) } : quota;
      await holdExecution(code, nextStep, counted);
      return false;
    };
    const credentialOf = (role: ReviewerRole) => reviewerCredential(ports.reviewerCredentials, role);
    const { sandbox } = onAdapter(ports, execution.adapter);
    const observeProposal = async () =>
      sandbox.observeProposal
        ? sandbox
            .observeProposal({ environment, round })
            // The read failed: what it threw is the cause the round records with its identity.
            .catch((error: unknown) => unavailable('PROPOSAL_IDENTITY_UNAVAILABLE', failureDetail(error instanceof Error ? error.message : String(error))))
        : unavailable('PROPOSAL_IDENTITY_NOT_COMPOSED');
    // One review context file per attempt of this round, written once by the suspended Builder's host (both roles of an attempt share it).
    const contexts = new Map<number, Promise<ReviewContextWrite>>();
    const writeContext = (attempt: number): Promise<ReviewContextWrite> => {
      const known = contexts.get(attempt);
      if (known) return known;
      const writing = async (): Promise<ReviewContextWrite> => {
        if (event.status !== 'captured') return { status: 'failure', code: 'HANDOFF_UNAVAILABLE' };
        if (!ports.workers.writeReviewContext) return { status: 'failure', code: 'REVIEW_CONTEXT_NOT_COMPOSED' };
        const content = reviewContext({
          round,
          attempt,
          handoff: event.summary,
          incorporatedChanges: await incorporatedChangesOf(work.work_id, execution),
          developerRequests: await developerRequestsOf(work.work_id),
          gates: event.declarations?.gates ?? [],
        });
        ownerStop.check();
        return scope.wait(ports.workers.writeReviewContext(handle.worker, { round, attempt, content }));
      };
      // Only an interruption or the owner stop ends the round here; any other error is a failed write.
      const written = writing().catch((error: unknown) => {
        if (ownerStop.signal.aborted || scope.interrupted()) throw error;
        return { status: 'failure' as const, code: 'REVIEW_CONTEXT_WRITE_FAILED' };
      });
      contexts.set(attempt, written);
      return written;
    };
    /** The first attempt's review context, written before any reviewer launches unless none will (a failed round, or every role carried). */
    const firstContext = async (planned: ReviewPlan[], failed: string | null, kept: CarryPlan) =>
      failed || planned.every(plan => kept[plan.role]) ? planned : withContext(planned, await writeContext(1));
    let failure: string | null = event.status === 'failure' ? 'HANDOFF_UNAVAILABLE' : null;
    ownerStop.check();
    const before = failure ? null : await observeProposal();
    if (!failure && before?.status !== 'observed') failure = 'PROPOSAL_IDENTITY_UNAVAILABLE';
    // The host-read index must be the very index the Builder host reported; otherwise no reviewer starts on it.
    if (!failure && event.status === 'captured' && before?.status === 'observed' && before.indexSha256 !== event.summary.indexSha256)
      failure = 'PROPOSAL_INDEX_MISMATCH';
    const classification = captureClass({ multi, failure, event, before, shown, work, execution, last: lastSlot });
    // A later round prefers each role's compatible session of the last reviewed round (the Workers decide and record continuation/replacement).
    const previous = lastReviewed(prior);
    let plans: ReviewPlan[] =
      event.status === 'captured' && classification.kind === 'review'
        ? planReviews({
            executionId,
            round,
            attempt: 1,
            handoff: event.summary,
            incorporatedChanges: await incorporatedChangesOf(work.work_id, execution),
            ticket: ticketBriefOf(work.ticket, execution.request),
            ...(multi
              ? {
                  previousSessions: sessionsOf(previous),
                }
              : {}),
          })
        : [];
    // Ticket 28: partial review recovery (opt-in composition). The first review round of a recovery Execution carries the valid opinions of
    // the interrupted round when the proposal and context are unchanged; only the missing/failed roles are reviewed again.
    const recovery = reviews.partialRecovery === true;
    const fresh = recovery ? (await deps.readWorks()).find(item => item.work_id === work.work_id) : undefined;
    let carried: CarryPlan = {};
    if (
      recovery &&
      !failure &&
      event.status === 'captured' &&
      classification.kind === 'review' &&
      !(fresh?.execution?.review?.rounds ?? []).some(item => (item.kind ?? 'review') === 'review')
    ) {
      const source = carrySource(interruptedPrevious(fresh, executionId));
      if (source) {
        // Lost notifications: the complete opinion record of a reviewer whose outcome was never recorded (the previous Execution ceased).
        const discovered: Partial<Record<'standards' | 'spec', ReviewOpinion | null>> = {};
        for (const role of undiscovered(source.round)) {
          const found = ports.workers.observeOpinion
            ? await ports.workers
                .observeOpinion({ workId: work.work_id, executionId: source.executionId, invocationId: source.round.reviewers[role].invocationId })
                .catch(() => null)
            : null;
          discovered[role] = found?.kind === 'opinion' ? found.opinion : null;
        }
        const current = fresh?.execution;
        // The SAME construction as the round's recorded `versions.profile` (normalized pack identity on both sides).
        carried = current
          ? carryPlan({ source, summary: event.summary, identity: before, discovered, profile: reviewProfile(current.request, reviews.reviewer) })
          : {};
      }
    }
    // The review context of the first attempt is written before any reviewer launches; its sha256 goes into the recorded plans.
    plans = await firstContext(plans, failure, carried);
    const recorded = await recordHandoff(session, work.work_id, executionId, {
      event,
      before,
      plans,
      reviewer: reviews.reviewer,
      failure,
      ...(multi ? { firstRound, classification } : {}),
      ...(Object.keys(carried).length ? { carried } : {}),
    });
    if (recorded !== 'recorded')
      return hold(
        `REVIEW_HANDOFF_${recorded.toUpperCase()}`,
        'The handoff could not be recorded for this Execution; the Builder stays suspended. Operator recovery (ticket 26).',
      );
    observe(work.work_id, failure ? 'review-handoff-failed' : handoffOutcome[classification.kind], failure ? [failure] : []);
    await scope.activity(`review-handoff-r${round}`);
    // Ticket 13: the finding ids of each role's effective opinion travel with the results, so the Builder's handoff refuses unknown treatments.
    const deliver = async (prompt: string, end: boolean, findings?: { standards: string[]; spec: string[] }) => {
      if ((await recordDelivery(session, work.work_id, executionId, round, { promptSha256: createHash('sha256').update(prompt).digest('hex') })) !== 'recorded')
        return hold('REVIEW_DELIVERY_STALE', 'Delivery intent not recordable.');
      ownerStop.check();
      // Q6 deliver (same union as the credential directives of ticket 20): the results to the CURRENT Builder of this Execution.
      const delivered = await scope.wait(
        ports.workers.deliver(handle.worker, {
          kind: 'review-results',
          round,
          prompt,
          ...(end ? { end: true as const } : {}),
          ...(multi && findings ? { findings } : {}),
        }),
      );
      // A refusal is a known non-delivery; anything else may have reached the Builder (it might have resumed): uncertain, never "failed".
      const refused = delivered.status === 'failure' && ['DELIVERY_DENIED', 'DELIVERY_NOT_APPLICABLE', 'WORKER_NOT_CURRENT'].includes(delivered.code);
      await recordDelivery(
        session,
        work.work_id,
        executionId,
        round,
        delivered.status === 'delivered'
          ? { outcome: 'delivered', code: null }
          : { outcome: refused ? 'failed' : 'uncertain', code: delivered.status === 'failure' ? delivered.code : 'DELIVERY_UNEXPECTED' },
      );
      if (delivered.status !== 'delivered')
        return hold(
          refused ? 'REVIEW_DELIVERY_FAILED' : 'REVIEW_DELIVERY_UNCERTAIN',
          refused
            ? 'The review results were refused before reaching the suspended Builder; never retried automatically. Operator recovery (ticket 26).'
            : 'It is unknown whether the Builder received the results (it may have resumed); never redelivered automatically. Operator recovery (ticket 26).',
        );
      return true;
    };
    /** A capture no reviewer runs for: its prompt, whether it ends the activation (an exempted closing capture) and what the Work observes. */
    const unreviewed = (): [prompt: string, end: boolean, observed: string] | null => {
      if (classification.kind === 'refusal')
        return [refusalPrompt({ round, base: execution.request.base, refusal: classification.refusal }), false, classification.refusal.code];
      if (classification.kind === 'review') return null;
      const reviewed = exemptionBasis(classification.exemption, prior, rebaseBasis(work, execution));
      const prompt = exemptionPrompt({ round, exemption: classification.exemption, conclusion: reviewed?.conclusion ?? 'unknown' });
      return [prompt, event.closing === true, `exempt:${classification.exemption.kind}`];
    };
    const unreviewedDelivery = unreviewed();
    if (unreviewedDelivery) {
      const [prompt, end, observed] = unreviewedDelivery;
      const ok = await deliver(prompt, end, { standards: [], spec: [] });
      if (ok) {
        observe(work.work_id, 'review-delivered', [observed]);
        await scope.activity(`review-delivered-r${round}`);
      }
      return ok;
    }
    const attemptReviewer = async (plan: ReviewPlan) => {
      let reviewer: Handle;
      try {
        ownerStop.check();
        reviewer = await ports.workers.activate({
          context: {
            workId: work.work_id,
            executionId,
            invocationId: plan.invocationId,
            role: plan.role,
            environmentRef: environment,
            bootRef: boot,
            phaseId: plan.phaseId,
          },
          prompt: plan.prompt,
          signal: scope.signal,
          review: activatedReview(plan),
          ...reviews.reviewer,
          ...recordedReviewerBudget(execution.request),
          ...workingTicket(work, execution.request),
        });
      } catch (error) {
        if (ownerStop.signal.aborted || scope.interrupted()) throw error;
        await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, launchRefusal(...launchError(error)));
        return;
      }
      try {
        const start = await scope.wait(reviewer.started);
        if (
          (await recordReviewerStart(session, work.work_id, executionId, round, plan.role, {
            id: start.receipt.id,
            ...start.invocation,
            harness: start.harness,
            profile: start.profile,
          })) !== 'recorded'
        ) {
          await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, {
            failure: 'REVIEWER_START_RECEIPT_CONFLICT',
            cessation: 'unconfirmed',
          });
          return;
        }
        await scope.activity(`reviewer-started-${plan.role}`);
        const completed = await scope.wait(reviewer.completed);
        // Ticket 28: a completion observed WITHOUT its opinion (lost/invalid notification): the reviewer preserved the complete opinion in
        // its protected record before notifying, so it is located there and incorporated once; never rerun for it, never zero findings.
        const notified = completed.status === 'success' && completed.opinion ? completed.opinion : null;
        const found =
          !notified && recovery && ports.workers.observeOpinion
            ? await ports.workers.observeOpinion({ workId: work.work_id, executionId, invocationId: plan.invocationId }).catch(() => null)
            : null;
        const discovered =
          found?.kind === 'opinion' &&
          event.status === 'captured' &&
          incorporable(found.opinion, {
            role: plan.role,
            round,
            attempt: plan.review.attempt,
            invocationId: plan.invocationId,
            handoffIndexSha256: event.summary.indexSha256,
          })
            ? found.opinion
            : null;
        await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, {
          cessation: 'completion-observed',
          ...(notified
            ? { opinion: notified, ...(recovery ? { source: 'notification' as const } : {}) }
            : discovered
              ? { opinion: discovered, source: 'records-discovery' as const }
              : { failure: completed.status === 'failure' && /^[A-Z_]{1,64}$/.test(completed.code) ? completed.code : 'OPINION_MISSING' }),
        });
      } catch (error) {
        if (ownerStop.signal.aborted || scope.interrupted()) throw error;
        await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, { failure: 'REVIEWER_OUTCOME_UNCERTAIN', cessation: 'unconfirmed' });
      } finally {
        reviewer.close();
      }
    };
    /**
     * A review context that was not written keeps the reviewer from launching: never a review without it, never zero findings. The Host's
     * own code of the failed write stays as the launch's, for the operator to audit.
     */
    const attemptWithContext = async (plan: ReviewPlan) => {
      const written = await contexts.get(plan.review.attempt);
      if (written?.status === 'written') return attemptReviewer(plan);
      await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, {
        failure: 'REVIEW_CONTEXT_WRITE_FAILED',
        ...(written ? { launch: { code: written.code } } : {}),
        cessation: 'never-started',
      });
    };
    /**
     * Only the failed reviewer is re-obtained, alone, in the same round, while the Builder stays suspended and the other opinion
     * stays as recorded — under a re-observed UNCHANGED proposal identity, with known cessation, a transient failure and a retry left in the
     * round's own limit (`maxReviewerRetries`, persisted 5/15 s wait). Nothing is reserved from the Work's recoveries, so each
     * role retries on its own (no shared reservation to serialize on). Anything else stays an explicit failure in the round.
     */
    let retryLimited = false;
    const retryOnce = async (plan: ReviewPlan): Promise<ReviewPlan | null> => {
      if (event.status !== 'captured') return null;
      const shown = (await deps.readWorks()).find(item => item.work_id === work.work_id);
      const reviewer =
        shown?.execution?.executionId === executionId ? shown.execution.review?.rounds.find(item => item.round === round)?.reviewers[plan.role] : undefined;
      // A real result needs nothing (and no Host observation).
      if (!reviewer || !retryCause(reviewer)) return null;
      ownerStop.check();
      const decision = retryDecision({ reviewer, before, now: reviewer.cessation === 'unconfirmed' ? null : await observeProposal() });
      if (decision.kind === 'none') return null;
      if (decision.kind === 'not-retried') {
        // Unconfirmed cessation keeps the existing hold path (the round is never concluded on it); the rest is recorded explicitly.
        if (decision.code !== 'REVIEWER_CESSATION_UNCONFIRMED') await recordNotRetried(session, work.work_id, executionId, round, plan.role, decision.code);
        if (decision.code === 'REVIEWER_RETRY_LIMIT') retryLimited = true;
        return null;
      }
      const planned = planReviews({
        executionId,
        round,
        attempt: decision.attempt,
        handoff: event.summary,
        incorporatedChanges: await incorporatedChangesOf(work.work_id, execution),
        ticket: ticketBriefOf(work.ticket, execution.request),
        previousFailures: { [plan.role]: refusedFailure(reviewer) },
        ...continuedSession(plan, decision),
      }).find(item => item.role === plan.role)!;
      // A new attempt writes its own review context, with the developer requests read again.
      const next = withContext([planned], await writeContext(decision.attempt))[0]!;
      const retried = await recordReviewerRetry(session, work.work_id, executionId, round, plan.role, {
        plan: next,
        attempt: decision.attempt,
        waitSeconds: decision.waitSeconds,
      });
      if (typeof retried === 'string' || retried.kind !== 'recorded') return null;
      let launched = false;
      try {
        observe(work.work_id, 'reviewer-retrying', [`${plan.role}:a${decision.attempt}`]);
        await scope.activity(`reviewer-retry-${plan.role}-a${decision.attempt}`);
        // The persisted wait runs on the Execution's clock (its timeout still applies); an interruption ends it at once.
        await scope.wait(clock.sleep(decision.waitSeconds * 1000, scope.signal));
        if (scope.interrupted()) throw new Error('EXECUTION_TIMEOUT');
        ownerStop.check();
        // The proposal is re-observed right before the launch: a change during the wait is never reviewed on the old input.
        const changed = identityChange(before, await observeProposal());
        if (changed) {
          await releaseReviewerRetry(session, work.work_id, executionId, round, plan.role, { attempt: decision.attempt, code: changed });
          return null;
        }
        launched = true;
        await attemptWithContext(next);
      } catch (error) {
        // Recorded but never launched (interruption, owner stop, failure before the launch): a proven non-start, recorded as such.
        if (!launched)
          await releaseReviewerRetry(session, work.work_id, executionId, round, plan.role, { attempt: decision.attempt, code: 'RETRY_NOT_LAUNCHED' }).catch(
            () => {
              // The error that stopped the launch is rethrown below; a release that fails too leaves the retry recorded as reserved, as
              // a crash at this point would.
            },
          );
        throw error;
      }
      return next;
    };
    /** The stop of the round once both reviewers ended: a refused credential, the Harness quota, or the retry limit. */
    const reviewerStop = async () => {
      const shown = (await deps.readWorks()).find(item => item.work_id === work.work_id)?.execution;
      const rounds = shown?.executionId === executionId ? (shown.review?.rounds.filter(item => item.round === round) ?? []) : [];
      const stop = roundStopOf(rounds, retryLimited, credentialOf);
      return stop && !(await stillRunning(work.work_id, executionId, round)) ? stop : null;
    };
    /** The Harness limits of every reviewer of this round, registered in the Installation: each credential waits for its own deadline. */
    const registerLimited = async () => {
      const shown = (await deps.readWorks()).find(item => item.work_id === work.work_id)?.execution;
      const rounds = shown?.executionId === executionId ? (shown.review?.rounds.filter(item => item.round === round) ?? []) : [];
      const at = new Date().toISOString();
      const failures: HarnessFailure[] = [];
      for (const limited of harnessLimitedReviews(rounds)) {
        const quota = limitedWait(limited, credentialOf(limited.role));
        const streak = limited.code === harnessRateCode ? { streak: await streakBefore(quota.credential) } : {};
        failures.push({ executionId, code: limited.code, quota: { ...quota, ...streak }, at });
      }
      await registerHarnessFailures(session, failures);
    };
    const runReviewer = async (first: ReviewPlan) => {
      await attemptWithContext(first);
      if (!recovery) return;
      for (let plan: ReviewPlan | null = first; plan;) plan = await retryOnce(plan);
    };
    if (!failure) {
      const launched = plans.filter(plan => !carried[plan.role]);
      // A quota wait of a reviewer's credential: no reviewer of it starts; the Work waits for that reset like one that met it.
      const waiting = quotaWaitOf(
        await readCredentialWaits(session, await deps.readWorks()),
        launched.map(plan => credentialOf(plan.role)),
        nowOf(ports),
      );
      if (waiting) return hold(...waiting);
      // Every role's activity is awaited even if one recovery loop fails: never conclude/deliver while a sibling reviewer may still run.
      const settled = await Promise.allSettled(launched.map(runReviewer));
      const rejected = settled.find(item => item.status === 'rejected');
      if (rejected) {
        if (ownerStop.signal.aborted || scope.interrupted()) throw rejected.reason;
        if (!(await stillRunning(work.work_id, executionId, round)))
          return hold(
            'REVIEWER_RECOVERY_FAILED',
            'The partial review recovery failed unexpectedly; both reviewers ended, nothing is retried automatically and the Builder stays suspended. Operator recovery (ticket 26/28).',
          );
      }
      // Every wait the round observed is registered before the round decides its reaction: a Block of one reviewer never erases another's wait.
      await registerLimited();
      const stop = await reviewerStop();
      if (stop) return hold(...stop);
    }
    ownerStop.check();
    if (await stillRunning(work.work_id, executionId, round))
      return hold(
        'REVIEWER_CESSATION_UNCONFIRMED',
        'A reviewer may still be active; the Builder stays suspended and no result is delivered until its cessation is confirmed (operator recovery, ticket 26/28).',
      );
    const after = failure ? null : await observeProposal();
    const concluded = await recordConclusion(session, work.work_id, executionId, round, after);
    if (typeof concluded === 'string')
      return hold(
        `REVIEW_CONCLUSION_${concluded.toUpperCase()}`,
        'The review round could not be concluded; the Builder stays suspended. Operator recovery (ticket 26/28).',
      );
    const prompt = deliveryPrompt({
      round,
      conclusion: concluded.conclusion!,
      applicability: concluded.applicability ?? 'unknown',
      reasons: concluded.reasons,
      reviewers: { standards: concluded.reviewers.standards, spec: concluded.reviewers.spec },
      ...(multi ? { multi: !lastSlot } : {}),
    });
    // The closing capture in the last slot cannot be followed by another capture, and a failed closing capture has nothing to treat:
    // its results are recorded and the activation ends (the verification then reports it).
    const listed = (role: 'standards' | 'spec') => (concluded.reviewers[role].opinion?.findings ?? []).map(item => item.id).slice(0, 40);
    if (!(await deliver(prompt, event.closing === true && (lastSlot || failure !== null), { standards: listed('standards'), spec: listed('spec') })))
      return false;
    observe(work.work_id, 'review-delivered', [concluded.conclusion!]);
    await scope.activity(`review-delivered-r${round}`);
    return true;
  }

  /** The Execution interrupted before this one when ticket 26 readmitted the Work through the queue (`interruption`), or null. */
  /** Ticket 21 (real run q21-human-v7): the preserved remote commits/files of the reconciliation this Execution carries, for its reviewers. */
  /** The developer requests this Work accepted (treated or in its correction), for its reviewers. */
  async function developerRequestsOf(work_id: string) {
    return ((await readWork(session, work_id))?.feedback?.requests ?? [])
      .filter(item => item.state === 'treated' || item.state === 'in-correction')
      .map(item => ({
        feedbackId: item.feedbackId,
        code: item.code,
        author: item.feedback.author?.login ?? 'local administrator',
        content: item.feedback.content,
        ...(item.feedback.originalContentLength !== undefined ? { originalContentLength: item.feedback.originalContentLength } : {}),
      }));
  }
  async function incorporatedChangesOf(work_id: string, execution: ExecutionView) {
    const request = execution.request.reconciliation;
    if (!request) return null;
    return incorporatedChanges(request, (await readWork(session, work_id))?.publication?.divergences ?? []);
  }
  function interruptedPrevious(work: WorkRecord | undefined, executionId: string): ExecutionView | null {
    const execution = work?.execution;
    if (!execution || execution.executionId !== executionId) return null;
    // Ticket 26's interruption basis, ONLY an operational recovery (operator decision 2026-11-15; after an administrative stop both review again).
    const previousId = carryBasis(execution.interruption);
    return previousId ? (work.previousExecutions.find(item => item.executionId === previousId) ?? null) : null;
  }

  async function stillRunning(work_id: string, executionId: string, round: number) {
    const shown = (await deps.readWorks()).find(item => item.work_id === work_id)?.execution;
    const current = shown?.executionId === executionId ? shown.review?.rounds.find(item => item.round === round) : undefined;
    return !current || Object.values(current.reviewers).some(reviewer => reviewer.cessation === 'unconfirmed');
  }
  return reviewRound;
}

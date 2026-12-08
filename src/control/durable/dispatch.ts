import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { BuilderGrant, ChannelReport, GitHubScope, PinnedEnvironment } from '../../contracts/index.js';
import { attributed } from '../../contracts/index.js';
import type { BootRef, EnvironmentRef } from '../../sandbox/index.js';
import type { CheckpointOutcome, PreservationObservation, ProposalIdentity, ReviewerRole, ReviewOpinion } from '../../contracts/index.js';
import type { HandoffEvent } from '../../workers/index.js';
import type { TicketRef } from '../../issue-tracker/index.js';
import {
  classifyRepairCapture,
  exemptionBasis,
  rebaseBasis,
  deliveryPrompt,
  exemptionPrompt,
  inheritedFindings,
  inheritedRounds,
  lastReviewed,
  planReviews,
  type CaptureClass,
  type ReviewPlan,
} from '../rules/review.js';
import { recordConclusion, recordDelivery, recordHandoff, recordReviewerEnd, recordReviewerStart, recordVerification } from './review.js';
import {
  carryBasis,
  carryPlan,
  carrySource,
  identityChange,
  preservedReviewContext,
  refusedFailure,
  incorporable,
  heldRoundStop,
  quotaWaitOf,
  reviewerCredential,
  roundStopOf,
  retryCause,
  retryDecision,
  reviewProfile,
  undiscovered,
  launchRefusal,
  promptTooLarge,
  type CarryPlan,
} from '../rules/review-recovery.js';
import { recordNotRetried, recordReviewerRetry, releaseReviewerRetry } from './review-recovery.js';
import type {
  AccessDependencies,
  ConfiguredRepository,
  CredentialWithdrawal,
  LossRecord,
  DependencyEvaluation,
  ExecutionPorts,
  ExecutionView,
  FactoryAppIdentity,
  OriginObservation,
  PreservationOccasion,
  HarnessQuota,
  PublicationView,
  ReviewRoundView,
  AdapterExecutionPorts,
} from '../types.js';
import { evaluateEntry, githubOnly, workBranchName } from '../rules/admission.js';
import { observeJiraAuthorization } from './jira-evaluation.js';
import {
  dispatchBlockers,
  selectNext,
  stackedBase,
  startable,
  startBranch,
  type StackDependencies,
  type OwnCycleFacts,
  type StackPlace,
} from '../rules/dependencies.js';
import { evaluateWorkDependencies } from './polling.js';
import { readWork, recordEnvironment, recordTicketPresentation, type WorkRecord } from './admission.js';

/** Jira ticket 04 -> 08 seam: own-PR correlation of a Jira Work (by publication marker and branch) arrives with ticket 08. */
/** What a Work's PR description must refer to: `Closes #N` for a GitHub issue, the readable Card reference for a Jira Card (ticket 08). */
const descriptionTicket = (ticket: TicketRef): DescriptionTicket =>
  ticket.tracker === 'jira' ? { card: { key: ticket.key, url: ticket.url } } : { ticketNumber: ticket.number };
import {
  admitExecution,
  interruptionBasis,
  beginRenewal,
  blockBeforeStart,
  confirmActivation,
  recordResumptionRefused,
  confirmStart,
  holdExecution,
  recordActivity,
  recordEnd,
  recordIssuance,
  recordPhase,
  recordRenewal,
  recordRevocation,
  recordRevocationIntent,
  recordTimeout,
  recordWorkerNotice,
  releaseAfterCessation,
  releaseBeforeStart,
  resumeBasis,
  awaitsAnswer,
  stopRenewal,
  withdrawCredentials,
} from './execution.js';
import { systemClock } from './polling.js';
import { ticketBriefOf, ticketDocumentOf, ticketOf } from './ticket-comments.js';
import { timeoutReached } from '../rules/budget.js';
import { readSpacing } from '../rules/github-quota.js';
import { intactRequest, readQuestion, readQuestions, recordContentLost, registerQuestion } from './questions.js';
import { pendingScope } from './scope.js';
import { answerAuthorLabel, recoveryPrompt, type KnownContext } from '../rules/questions.js';
import {
  bootNoticeDue,
  lastSessionBoot,
  newBootNotice,
  originContinuity,
  recreatedContext,
  startsFromCheckpoint,
  withNotice,
  type OriginContinuity,
  type RecreatedContext,
} from '../rules/boot-notice.js';
import {
  continuationPrompt,
  guestCheckoutPath,
  initialPrompt,
  promptBudgetBytes,
  recoveryContext,
  scopeSection,
  sessionDecision,
  ticketBriefSection,
} from '../rules/continuation.js';
import {
  attemptsOf,
  baseMergeRefs,
  decideDiscovery,
  otherPublications,
  otherWorkBranches,
  publicationAttempted,
  publicationFindings,
  publicationPrompt,
  publicationResumes,
  publicationStep,
  preservedTip,
  requiresBaseProtection,
  type DescriptionTicket,
  type DiscoveryDecision,
  type DiscoveryObservation,
  type PushActivity,
} from '../rules/publication.js';
import { awaitingExecution, lostCommit, reconciliationDivergence, reconciliationInForce } from '../rules/reconciliation.js';
import {
  comparisonBase,
  knownRemote,
  preservationTips,
  reconciliationNotice,
  reconciliationPrompt,
  incorporatedChanges,
  reconciliationTip,
} from '../rules/divergence.js';
import { recordBootEndCheck, recordGateCheck, recordGateCheckpoint, recordGateCorrection } from './preservation.js';
import { beginSwap, completeSwap, endSwap, recordBootEnd, recordSwapContinuation, recordSwapNotice, recordSwapStartWait } from './boot-swap.js';
import { bootSchedule, noProgressCode, swapContinuationPrompt, swapNoticePrompt } from '../rules/boot-rotation.js';
import { inheritedFindings as findingsOf, inheritedRounds as roundsInherited } from '../rules/review.js';
import { recordLossFrom } from './loss.js';
import { readOriginOf } from './origin-read.js';
import {
  channelWorkspaceNote,
  capturesLease,
  checkpointLease,
  checkpointPublished,
  checkpointRefusal,
  checkpointUnkept,
  checkpointable,
  gateCorrectionPrompt,
  gateCorrectionPush,
  gateDecision,
  gateLease,
  correctionPushPolicy,
  humanTipCheck,
  humanTips,
  type GateLease,
  type TipFacts,
  gateNext,
  gateWaitSeconds,
  leaseDivergence,
  unpublishedHeads,
  gateLossReason,
  gateRefusalLimit,
  gateRefusedCode,
  preservedHeads,
  unpublishedLossReason,
  type GateDecision,
  type GateRefusal,
} from '../rules/preservation.js';
import { substituteEffects, substitutePackage, substituteVersions, type SubstituteBoot } from '../rules/substitute.js';
import { bootConsumption } from '../rules/inspection.js';
import { followRewrittenHistory, settleBranchAbsent } from './origin-divergence.js';
import { acceptCancel } from './cycles.js';
import {
  beginLivePublication,
  blockLivePublication,
  evaluateLivePublication,
  evaluatePublication,
  recordDiscovery,
  recordStack,
  recordStackStop,
  retargetStack,
  settleLivePublication,
} from './publication.js';
import { purposeOf } from './execution.js';
import { installationCapacity, onAdapter, recordedSandbox, unrecordedUsage } from './adapters.js';
import type { SessionRef } from '../types.js';
import {
  bootCapacityWait,
  environmentEndedCode,
  interruptionRecoveryPrompt,
  interruptionResumptionPrompt,
  isBootCapacityRefusal,
  refusedWithoutActivity,
} from '../rules/recovery.js';
import { recordEnvironmentEnd } from './environment-end.js';
import { readEnvironmentAt } from './environment-read.js';
import { environmentCommit, startedBase } from '../rules/environment.js';
import { channelLossReason, channelUnrecoverableCode, failureCodeAfter } from '../rules/channel-report.js';
import { recordChannelReport, recordChannelReportUnread } from './channel-report.js';
import {
  budgetExhaustedCode,
  builderBudgetPolicy,
  reviewerBudgetPolicy,
  stateSummary,
  type AnsweredQuestion,
  type SummaryInput,
} from '../rules/budget-continuation.js';
import { reconcileExecution } from './recovery.js';
import type { WorkerCompletion, WorkerQuestion } from '../../workers/index.js';
import type { Session } from './store.js';
import {
  fingerprint,
  queueOrder,
  repairHumanTip,
  repairSection,
  repairTriggers,
  observationDriven,
  ontoTrunkOnly,
  trunkMoveSection,
  updateTarget,
} from '../rules/repair.js';
import { baseHeadOf, observeRepair, ontoTrunkDue, recordRepairRevalidation } from './repair.js';
import { deliveredBaseOf, deliveredBaseRefs, trunkMove, type TrunkMove } from '../rules/base-merge.js';
import { retargetedJoin } from '../rules/stack-rebase.js';
import { arrangedByPerson, pileStop, rightAbove, sameStop } from '../rules/stack-stops.js';
import type { ObservedStackStop, StackStop } from '../types.js';
import { observeFeedback } from './feedback.js';
import { isHumanReason, undeliveredHuman } from '../rules/feedback.js';
import { checksTarget, recordChecks } from './checks.js';
import { observeBaseMerge } from './base-merge.js';
import { evaluateChecks } from '../rules/checks.js';

export type DispatchObservation = { at: string; work_id: string | null; outcome: string; reasons: string[] };
const maxTimer = 2147483647;
/** Ticket 24 (review LOW): refused revalidations tolerated in ONE dispatch pass before it ends (each costs Ticket/graph reads). A refused
 * Work keeps its position, so as long as this many Works ahead keep being refused the ones behind wait: the cap bounds reads, not order. */
export const refusalsPerPass = 4;
/** Publish-only Builder policies (review HIGH 1): the same pack/budget/output policy, without the edit tool (and never the handoff). */
const publishOnly = (policies: ExecutionPorts['builder']): ExecutionPorts['builder'] => {
  const { editSourceMaxBytes: _edit, ...rest } = policies;
  return rest;
};
/** The Reviewer budget adjustment reserved with an Execution, for each of its Reviewer attempts (absent: the release's). */
const recordedReviewerBudget = (request: ExecutionView['request']) => (request.reviewerBudget ? { reviewerBudget: { ...request.reviewerBudget } } : {});
/** The GitHub failure behind an origin read that did not conclude, and the window GitHub gave, as the read carries them. */
const causeOf = ({ cause, waitSeconds }: { cause?: string; waitSeconds?: number }) => ({
  ...(cause === undefined ? {} : { cause }),
  ...(waitSeconds === undefined ? {} : { waitSeconds }),
});
/** The concrete error a refused activation threw (its code, when it names one) and the window a GitHub rate limit gave with it. */
function launchError(error: unknown): [code: string | null, waitSeconds?: number] {
  const code = error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : null;
  const wait = error instanceof Error && 'waitSeconds' in error ? error.waitSeconds : undefined;
  return typeof wait === 'number' && Number.isFinite(wait) && wait > 0 ? [code, Math.ceil(wait)] : [code];
}
/** The MCP sources of an Execution's Builder: only for the one that does the work, never for the activation that publishes. */
const workingMcp = (request: { policies: { mcp?: ExecutionView['request']['policies']['mcp'] | undefined }; publication?: unknown }) =>
  request.policies.mcp && !request.publication ? { mcp: request.policies.mcp } : {};
/** The whole Ticket `read_ticket` serves: to the Builder that does the work and to its Reviewers, never to the activation that publishes. */
const workingTicket = (work: { ticket: TicketRef }, request: ExecutionView['request']) =>
  request.publication ? {} : { ticketDocument: ticketDocumentOf(work.ticket, request) };
/** The ids of the Profiles whose sources an Execution's Builder gets, recorded for the operator's audit (none for a publication). */
const activeProfiles = (policies: { mcp?: unknown }, scope: { mcpProfiles?: readonly string[] | undefined } | undefined) =>
  policies.mcp && scope?.mcpProfiles ? { mcpProfiles: [...scope.mcpProfiles] } : {};
/** Ticket 21/18: the ONE remote token of the publish-only instruction and of the Builder push policy (same value, never two forms). */
/** The configured repository's URL (ticket 18: never the guest-writable `origin`). */
const publicationRemote = (repository: string) => `https://github.com/${repository}.git`;
/** The reconciliation in force is `executing`, bound to exactly the previous (reconciliation) Execution, interrupted for a recovery. */
const reconciliationInterrupted = (work: WorkRecord, previous: ExecutionView) => {
  const inForce = work.publication ? reconciliationInForce(work.publication) : null;
  const interruption = interruptionBasis(work);
  return Boolean(
    inForce &&
    inForce.state === 'executing' &&
    inForce.executionId === previous.executionId &&
    interruption &&
    interruption.previousExecutionId === previous.executionId &&
    previous.request.reconciliation?.divergenceId === inForce.divergenceId,
  );
};
/** The divergence a reconciliation incorporates, as the Work records it. */
const divergenceOf = (work: WorkRecord | null | undefined, request: NonNullable<ExecutionView['request']['reconciliation']>) =>
  reconciliationDivergence(work?.publication, request);
/** The tip a reconciliation finds on origin (`reconciliationTip`); the human tip itself when the Work does not record its divergence. */
const originTipOf = (work: WorkRecord | null | undefined, request: NonNullable<ExecutionView['request']['reconciliation']>) =>
  reconciliationTip(divergenceOf(work, request), work?.preservation) ?? request.authorizedRemote;
/** The session of each role's opinion in the last reviewed round, which a later round prefers to continue (null: none). */
/** The calendar's now (ISO), as the persisted waits record it. */
const nowOf = (ports: Pick<ExecutionPorts, 'calendar'>) => new Date((ports.calendar ?? Date).now()).toISOString();
const sessionsOf = (previous: ReviewRoundView | null | undefined) => ({
  standards: previous?.reviewers.standards.opinion?.session.file ?? null,
  spec: previous?.reviewers.spec.opinion?.session.file ?? null,
});
/** A reviewer retry continues the same session, unless it is a re-read that must start a new one (whose reads the Host counts). */
const continuedSession = (plan: ReviewPlan, decision: { fresh?: true }) =>
  plan.review.continueFrom && !decision.fresh ? { previousSessions: { [plan.role]: plan.review.continueFrom } } : {};
// What a failed Builder completion carried (its interruption cause, shown to the next recovery; whether its session never existed), recorded at its end.
const failureEnd = (completed: WorkerCompletion) => (completed.status === 'failure' ? completed : {});
/** The session recorded at the end: the one the gate left for a completed activation, the one a failed Builder left (measured, and resumed by a recovery on a preserved environment). */
const endedSession = (completed: WorkerCompletion, returned: SessionRef | null) =>
  completed.status === 'success' ? returned : completed.status === 'failure' ? (completed.session ?? null) : null;
const endCause = (execution: ExecutionView) => execution.end?.cause;
/** Whether a request of the Builder's Harness ran in paid overage in some activation of one Execution. */
const anyOverage = (seen: true | undefined, more: true | undefined) => seen ?? more;
/** The calls per MCP server of the activations of one Execution, summed (a boot swap continues the same work in a new activation). */
const summedCalls = (sum: Record<string, number> | undefined, more: Record<string, number> | undefined) => {
  if (!more) return sum;
  const total = { ...sum };
  for (const [server, count] of Object.entries(more)) total[server] = (total[server] ?? 0) + count;
  return total;
};
/** The Workers' refusal of a session it was asked to continue (missing, damaged or incompatible copy): the caller may fall back to a fresh one. */
const sessionRefusal = (code: string) => /^(WORKER_)?SESSION_/.test(code);
/**
 * The session ref after a Host-initiated activation CONTINUED the working session (a gate correction, a swap notice): identity, hash and
 * size are the latest activation's (the file grew), the profile stays the WORKING activation's. Those activations run without the handoff
 * policy, so the Workers record their ref with a tool set that lacks `handoff`; recorded as the Execution's session it made the next
 * resume, planned with the handoff policy, see a different tool set and REPLACE the session (V2-10; observed in a real account on
 * 2026-11-21: `replace`/`SESSION_INCOMPATIBLE`, differences `tools`, after a correction the gate then accepted).
 */
const continuedBy = (working: SessionRef, latest: SessionRef): SessionRef => ({ ...latest, profile: working.profile });
/** The adapter the Work's Execution `executionId` ran on. */
const adapterOfExecution = (work: WorkRecord, executionId: string) =>
  [...work.previousExecutions, work.execution].find(item => item?.executionId === executionId)?.adapter;
/**
 * What a dropped tool channel left on a boot, as its adapter reports it. A boot whose adapter is not recorded cannot be asked: what its
 * channel left is unknown, never an empty report.
 */
async function channelReportOf(
  sandbox: ExecutionPorts['sandbox'] | null,
  environment: EnvironmentRef,
  boot: BootRef,
): Promise<{ report: ChannelReport | null; unread: string | null }> {
  if (!sandbox) return { report: null, unread: 'SANDBOX_ADAPTER_NOT_RECORDED' };
  return sandbox.channelReport({ environment, boot }).then(
    report => ({ report, unread: null }),
    () => ({ report: null, unread: 'CHANNEL_REPORT_UNREADABLE' }),
  );
}
const codeOf = (error: unknown, fallback: string) => (error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : fallback);
// Executions whose grants are held in THIS process's memory: boot reconciliation of another run/Control in-process never relabels them.
const liveExecutions = new Set<string>();
export const isLiveCredentialExecution = (executionId: string) => liveExecutions.has(executionId);
/** Executions measured by THIS process (credentials and duration evidence of another process are reconciled at boot, never these). */
export const isLiveExecution = isLiveCredentialExecution;

/**
 * Credential lifecycle of ONE active Execution (spec §8/§8.1, ticket 20), held in the memory of its execution task only. Renewal is a NEW
 * `issue` after the durable revalidation commit, delivered with `Workers.deliver` before expires_at; the wait for it is a deadline inside
 * the Execution's existing task (no scheduler/broker). Withdrawal stops new deliveries/renewals and makes ONE revocation attempt per known
 * grant; outcomes are recorded distinctly and never claim cessation.
 */
function credentialLifecycle(deps: {
  session: Session;
  ports: ExecutionPorts;
  work_id: string;
  executionId: string;
  repositoryConfigured(): boolean;
  context: Parameters<ExecutionPorts['credentials']['issue']>[0];
  stopping: AbortSignal;
}) {
  const { session, ports, work_id, executionId } = deps;
  const margin = Math.max(0, (ports.credentialRenewal?.beforeExpirySeconds ?? 600) * 1000);
  const calendar = ports.calendar ?? Date;
  const sleep = ports.calendar?.sleep ?? ((ms: number, signal: AbortSignal) => delay(ms, undefined, { signal }));
  const known: { ref: 'initial' | number; grant: BuilderGrant; revoked: boolean }[] = [];
  const withdrawn = new AbortController();
  let current: BuilderGrant | undefined;
  let worker: string | undefined;
  let issuing: Promise<unknown> | undefined;
  let renewing: Promise<boolean> | undefined;
  let withdrawing: Promise<void> | undefined;
  let renewal = true;
  const notify = async () => {
    if (!worker) return;
    const result = await ports.workers
      .deliver(worker, { kind: 'withdraw-credential' })
      .catch(() => ({ status: 'failure' as const, code: 'CREDENTIAL_WITHDRAWAL_UNCERTAIN' }));
    await recordWorkerNotice(session, work_id, executionId, result.status === 'failure' ? result.code : result.status).catch(() => {});
  };
  const revoke = async (entry: (typeof known)[number]) => {
    if (entry.revoked) return;
    entry.revoked = true; // one attempt per grant; never repeated automatically
    // Durable intent BEFORE the request: a crash meanwhile is later reported as attempted with unknown outcome, not as a lost value.
    await recordRevocationIntent(session, work_id, executionId, entry.ref).catch(() => {});
    const result = await ports.credentials
      .revoke(entry.grant)
      .catch(() => ({ kind: 'unknown' as const, code: 'REVOCATION_CALL_FAILED', nextStep: 'Revocation call failed; outcome unknown.' }));
    await recordRevocation(session, work_id, executionId, entry.ref, result).catch(() => {});
  };
  const stop = async (code: string) => {
    renewal = false;
    await stopRenewal(session, work_id, executionId, code).catch(() => {});
  };

  async function renew(): Promise<boolean> {
    const begun = await beginRenewal(session, work_id, executionId, { repositoryConfigured: deps.repositoryConfigured() });
    if (begun.kind !== 'begun') {
      if (!withdrawn.signal.aborted) await stop(`RENEWAL_REFUSED_${begun.reasons[0]}`);
      return false;
    }
    // A withdrawal or owner stop that began while the intent was committed: nothing is issued.
    if (withdrawn.signal.aborted || deps.stopping.aborted) {
      await recordRenewal(session, work_id, executionId, begun.sequence, { outcome: 'not-attempted', code: 'CREDENTIALS_WITHDRAWN' }).catch(() => {});
      return false;
    }
    let grant: BuilderGrant;
    try {
      grant = await ports.credentials.issue(deps.context);
    } catch (error) {
      const code = codeOf(error, 'CREDENTIAL_ISSUANCE_FAILED');
      await recordRenewal(session, work_id, executionId, begun.sequence, {
        outcome: (error as { outcome?: string }).outcome === 'known-rejected' ? 'failed' : 'unknown',
        code,
      }).catch(() => {});
      await stop(code);
      return false;
    }
    const entry = { ref: begun.sequence, grant, revoked: false };
    known.push(entry); // known BEFORE any await: a concurrent withdrawal revokes it
    const recorded = await recordRenewal(session, work_id, executionId, begun.sequence, { outcome: 'issued', metadata: grant.metadata }).catch(
      () => 'stale' as const,
    );
    if (recorded !== 'active' || withdrawn.signal.aborted || !worker) {
      await recordRenewal(session, work_id, executionId, begun.sequence, { delivery: 'not-delivered' }).catch(() => {});
      await revoke(entry);
      return false;
    }
    const delivered = await ports.workers
      .deliver(worker, { kind: 'credential', credential: grant.delivery })
      .catch(() => ({ status: 'failure' as const, code: 'CREDENTIAL_DELIVERY_UNCERTAIN' }));
    if (delivered.status !== 'delivered') {
      await recordRenewal(session, work_id, executionId, begun.sequence, { delivery: 'failed' }).catch(() => {});
      await revoke(entry);
      await stop('code' in delivered ? delivered.code : 'CREDENTIAL_DELIVERY_FAILED');
      return false;
    }
    await recordRenewal(session, work_id, executionId, begun.sequence, { delivery: 'delivered' }).catch(() => {});
    current = grant;
    const expiry = Date.parse(grant.metadata.expiresAt);
    if (!Number.isFinite(expiry)) {
      await stop('GRANT_EXPIRY_INVALID');
      return false;
    }
    // A renewal that is already due again would loop: renewal stops, visibly, instead of hammering the issuer.
    if (expiry - margin <= calendar.now()) {
      await stop('GRANT_LIFETIME_BELOW_RENEWAL_MARGIN');
      return false;
    }
    return true;
  }

  return {
    get withdrawn() {
      return withdrawn.signal.aborted;
    },
    /** v2 ticket 06: the grant in force (the same-boot publication activation is launched with it; never after a withdrawal). */
    get current() {
      return withdrawn.signal.aborted ? undefined : current;
    },
    /** Initial issuance, visible to a concurrent withdrawal while in flight (its grant is then revoked, never delivered). */
    async issueInitial(): Promise<BuilderGrant> {
      const pending = ports.credentials.issue(deps.context).then(grant => {
        known.push({ ref: 'initial', grant, revoked: false });
        current = grant;
        return grant;
      });
      issuing = pending.catch(() => {});
      return pending;
    },
    /** The live recipient, set once the Builder was activated. A withdrawal that already ran reaches it immediately. */
    async attach(name: string) {
      worker = name;
      if (withdrawing) {
        await withdrawing;
        await notify();
      }
    },
    /** Waits for `done` while renewing the current grant before its expiry, as long as the activity stays authorized. */
    async renewWhile<T>(done: Promise<T>): Promise<T> {
      const finished = new AbortController();
      void done.then(
        () => finished.abort(),
        () => finished.abort(),
      );
      const signal = AbortSignal.any([finished.signal, withdrawn.signal, deps.stopping]);
      while (renewal && !signal.aborted && current) {
        const expiry = Date.parse(current.metadata.expiresAt);
        if (!Number.isFinite(expiry)) {
          await stop('GRANT_EXPIRY_INVALID');
          break;
        }
        const wait = Math.min(maxTimer, Math.max(0, expiry - margin - calendar.now()));
        try {
          await sleep(wait, signal);
        } catch {
          break;
        }
        renewing = renew();
        const continued = await renewing.catch(() => false);
        renewing = undefined;
        if (!continued) break;
      }
      return done;
    },
    /** Withdraws the activity's credentials once (first reason kept) and tries to revoke every known grant exactly once. */
    withdraw(reason: CredentialWithdrawal, options: { notifyWorker: boolean }) {
      return (withdrawing ??= (async () => {
        withdrawn.abort();
        renewal = false;
        await withdrawCredentials(session, work_id, executionId, reason).catch(() => {});
        await issuing;
        await renewing?.catch(() => {});
        // New commands of a still-running Builder lose the credential before the revocation attempts.
        if (options.notifyWorker && worker) await notify();
        for (const entry of known) await revoke(entry);
      })());
    },
  };
}

/** How long an administrative stop waits for the session its Builder left (a local read) before ending without it. */
const leftSessionWaitMs = 2000;
/**
 * The session the Builder of `execution` left in its ceased `boot`. The stop closed the worker's channel before its completion could come
 * back, so the Host looks it up in the boot. Bounded: a lookup that fails or does not answer only leaves the end without a session.
 */
const leftSessionOf = async (ports: Pick<ExecutionPorts, 'workers' | 'reviews'>, workId: string, boot: string, execution: ExecutionView) =>
  (await Promise.race([
    ports.workers
      .observeLeftSession?.({
        workId,
        boot,
        executionId: execution.executionId,
        invocationId: execution.invocationId,
        launch: { ...observedSessionPolicies(execution.request.policies), handoff: Boolean(ports.reviews) },
      })
      .catch(() => null),
    new Promise<null>(resolve => setTimeout(resolve, leftSessionWaitMs, null).unref()),
  ])) ?? null;
/** The policies of the next session a recorded session is checked against (only those the request sets). */
function observedSessionPolicies(policies: ExecutionView['request']['policies']) {
  return {
    ...(policies.skillPack ? { skillPack: policies.skillPack } : {}),
    ...(policies.copyOutput === undefined ? {} : { copyOutput: policies.copyOutput }),
    ...(policies.editSourceMaxBytes === undefined ? {} : { editSourceMaxBytes: policies.editSourceMaxBytes }),
  };
}
/** The environment `previous` worked on ended, or the Work recorded its loss: its session describes a workspace that is gone. */
const environmentLostOf = (previous: ExecutionView, work: WorkRecord | null | undefined) =>
  Boolean(previous.environmentEnd) || Boolean(work?.losses?.some(loss => loss.executionId === previous.executionId));
/** v2 ticket 13 (Operator decision 8): a branch that no longer continues what the recorded session knew. */
const originChangeOf = (continuity: string | undefined) =>
  continuity === 'rewritten' ? 'ORIGIN_HISTORY_REWRITTEN' : continuity === 'restarted' ? 'ORIGIN_BRANCH_ABSENT' : null;

type PublicationRead = Awaited<ReturnType<AccessDependencies['repository']['findPublication']>>;
type ObservedPublicationRead = Extract<PublicationRead, { kind: 'observed' }>;

/**
 * The discovery observation of one publication read. Jira ticket 08: a Jira Work's own PR candidates are those of its own branch only;
 * a GitHub Work's, those of its issue.
 */
function discoveryObservation(read: PublicationRead, ticket: WorkRecord['ticket'], branch: string, jira: boolean): DiscoveryObservation {
  if (read.kind !== 'observed') return { kind: 'incomplete', code: read.code };
  const branchCandidates = jira ? read.branchCandidates?.[branch] : undefined;
  const issue = jira
    ? branchCandidates
      ? { completeness: 'complete' as const, candidates: branchCandidates }
      : undefined
    : read.issues[String(githubOnly(ticket).number)];
  if (!issue) return { kind: 'incomplete', code: 'PUBLICATION_NOT_REPORTED' };
  if (issue.completeness === 'incomplete') return { kind: 'incomplete', code: issue.code };
  return { kind: 'observed', repositoryId: read.repositoryId, candidates: issue.candidates, ...observedRemoteFacts(read, branch) };
}

/** The base whose protection a discovery reads: none where the Operator turned the requirement off (no call, no denied read on each pass). */
const baseProtectionRead = (configured: ConfiguredRepository, base: string) => (requiredBaseProtection(configured) ? { base } : {});
/** The requirement of the configuration in force (a repository no longer configured decides nothing: its discovery is incomplete). */
const requiredBaseProtection = (configured: ConfiguredRepository | undefined) => requiresBaseProtection(configured?.requireBaseProtection);

/** After an attempt, the request's refs snapshot: the push activity of each ref changed since it is read too. */
const refsSinceOf = (attempted: boolean, publication: PublicationView) => (attempted && publication.refsBefore ? { refsSince: publication.refsBefore } : {});

/** The own branch tip, refs, base protection and comparisons a complete publication read reported (unknown, never absent, when not). */
function observedRemoteFacts(read: ObservedPublicationRead, branch: string) {
  const tip = read.branches[branch];
  return {
    branch: !tip ? { state: 'unknown' as const, code: 'BRANCH_NOT_REPORTED' } : tip.state === 'unknown' ? { state: 'unknown' as const, code: tip.code } : tip,
    refs: !read.refs
      ? { state: 'unknown' as const, code: 'REFS_NOT_REPORTED' }
      : read.refs.state === 'complete'
        ? read.refs
        : { state: 'unknown' as const, code: read.refs.code },
    baseProtection: !read.baseProtection ? { state: 'unknown' as const, code: 'BASE_PROTECTION_NOT_REPORTED' } : read.baseProtection,
    ...(read.comparison ? { comparison: read.comparison } : {}),
    ...(read.activity ? { activity: read.activity } : {}),
    ...(read.ancestry ? { ancestry: read.ancestry } : {}),
    ...(read.refActivity ? { refActivity: read.refActivity } : {}),
  };
}

/**
 * Dispatch inside the existing owner loop (no scheduler/broker): after a polling iteration, while a Slot is free, the FIFO-selected Work is
 * revalidated (current Ticket authorization + a FRESH native dependency evaluation of this dispatch attempt), reserved durably, and only then
 * prepared/started/activated. Each external effect follows intent -> call -> observation -> durable confirmation. No automatic retry:
 * any failure holds the Execution explicitly with its Slot. Push/PR/reviews/readiness are not part of this increment.
 */
export function createDispatcher(deps: {
  session: Session;
  access: AccessDependencies;
  ports: AdapterExecutionPorts;
  /** Current polling round of the Work's evaluation source (GitHub: destination repository; Jira: origin source). */
  currentAttempt(work: WorkRecord): string | null;
  readWorks(): Promise<WorkRecord[]>;
  ownCycles(tickets: string[]): Promise<Record<string, OwnCycleFacts>>;
  stackBase?(work_id: string, result: StackDependencies): Promise<StackPlace | null>;
  record(work_id: string, evaluation: DependencyEvaluation): Promise<unknown>;
  paused(): Promise<boolean>;
  heldSlots(): Promise<number>;
  /** A Question was durably recorded: publication proceeds independently of cessation (not awaited by the ACK). */
  questionRecorded?(): void;
  /** Identity of this controller process: origin of the monotonic elapsed values it records. */
  controllerRunId?: string;
  /** Ticket 26: boot facts of this run and the persisted recovery wait, blocking a Work's start beyond its durable impediments; from all the
   * Works, the Harness quota wait of the Builder's credential. */
  runBlockers?(work: WorkRecord, works: readonly WorkRecord[]): string[];
  /** The adapters whose inventory is unknown this run; admission never reserves their Slots. */
  unavailableAdapters?: readonly string[];
}) {
  const { session, ports } = deps;
  // Live duration/timeout clock (spec §5.7): local monotonic, separate from the polling cadence and from Pi Durable's own timers.
  const clock = ports.clock ?? systemClock;
  // Monotonic start of each Execution running in THIS process (memory only): live duration for inspection.
  const startedAt = new Map<string, number>();
  const running = new Map<string, Promise<void>>();
  // Ticket 24: the dispatch pass that reserved each running Execution (memory only), handed to Sandbox.start as evidence.
  const passes = new Map<string, string>();
  const lifecycles = new Map<string, ReturnType<typeof credentialLifecycle>>();
  // Ticket 17/25: interruption of a running activity whose Work was delivered (merge confirmed) or cancelled meanwhile.
  const interrupts = new Map<string, (reason: 'delivered' | 'cancelled') => void>();
  const stopping = new AbortController();
  let last: DispatchObservation | null = null;
  // Ticket 26: activities whose cessation an administrative stop could not confirm (the stop is then uncertain, never clean).
  let uncertainStops = 0;
  // Owner stop: no NEW effect starts after it (checked before every call), and pending waits end at once, even if already aborted.
  const checkStop = () => {
    if (stopping.signal.aborted) throw new Error('OWNER_STOPPING');
  };
  const untilStopped = <T>(promise: Promise<T>): Promise<T> => {
    if (stopping.signal.aborted) return Promise.reject(new Error('OWNER_STOPPING'));
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(new Error('OWNER_STOPPING'));
      stopping.signal.addEventListener('abort', abort, { once: true });
      promise.then(
        value => {
          stopping.signal.removeEventListener('abort', abort);
          resolve(value);
        },
        error => {
          stopping.signal.removeEventListener('abort', abort);
          reject(error);
        },
      );
    });
  };
  const observe = (work_id: string | null, outcome: string, reasons: string[] = []) => {
    last = { at: new Date().toISOString(), work_id, outcome, reasons };
  };

  async function revalidateAuthorization(work: WorkRecord): Promise<{ ok: true; observedAt: string } | { ok: false; reasons: string[] }> {
    // Jira ticket 04: a Jira Work is revalidated at its ORIGIN (the Card re-read by ID against its source label), never by GitHub rules.
    if (work.ticket.tracker === 'jira') return revalidateJiraAuthorization(work);
    const ticket = work.ticket;
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    let facts;
    try {
      facts = await deps.access.tracker.readTicket(ticket);
    } catch {
      return { ok: false, reasons: ['TICKET_READ_UNAVAILABLE'] };
    }
    const decision = evaluateEntry({ configuredLabel: configured?.label, listed: ticket, facts });
    if (!decision.authorized) return { ok: false, reasons: decision.holds.map(hold => hold.code) };
    return { ok: true, observedAt: facts.kind === 'observed' ? facts.observedAt : new Date().toISOString() };
  }
  /** Jira ticket 04: the Card re-read by ID against its source label (its presentation is updated from the same read). */
  async function revalidateJiraAuthorization(work: WorkRecord): Promise<{ ok: true; observedAt: string } | { ok: false; reasons: string[] }> {
    const observed = await observeJiraAuthorization(deps.access, work);
    if (observed.observation?.kind === 'observed')
      await recordTicketPresentation(session, work.work_id, observed.observation.ticket, 'controller-dispatch').catch(() => 'unchanged');
    if (observed.facts.kind === 'authorized') return { ok: true, observedAt: observed.observation?.observedAt ?? new Date().toISOString() };
    return { ok: false, reasons: observed.facts.kind === 'withdrawn' ? observed.facts.codes : [observed.facts.code] };
  }
  async function freshEvaluation(work: WorkRecord) {
    const attemptId = randomUUID();
    const { evaluation } = await evaluateWorkDependencies(
      deps.access,
      deps.ownCycles,
      work.ticket,
      attemptId,
      async result => (await deps.stackBase?.(work.work_id, result)) ?? null,
    );
    await deps.record(work.work_id, evaluation);
    return { attemptId, evaluation };
  }

  /**
   * v2 ticket 07 (V2-05/V2-06): ONE check of the preservation gate for the boot of a Work, the seam every caller uses (the return of
   * control before an external wait here; the planned swap and the substitute session in tickets 09 and 13). The guest's state is observed by
   * the sandbox's fixed program; when the guest claims a clean, published workspace, Control confirms the Work branch tip with its OWN read
   * of `origin` before anything counts as preserved. It records nothing and never throws.
   */
  async function checkPreservation(
    work: WorkRecord,
    at: { environment: EnvironmentRef; boot: BootRef; branch: string; adapter: string | undefined },
    /** The origin tip a refusal of the same return of control recorded (`leaseDivergence`, `humanTipCheck`). */ lease: GateLease | null = null,
    /** The caller takes a lease from this check (`gateLease`): an unpublished HEAD also reads the push activity of the Work branch. */ leasing = false,
  ): Promise<{ observation: PreservationObservation; decision: GateDecision; origin: OriginObservation | null; activity?: PushActivity | undefined }> {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    const sandbox = recordedSandbox(ports, at);
    const observation: PreservationObservation = !configured
      ? { status: 'unavailable', code: 'REPOSITORY_NOT_CONFIGURED' }
      : !sandbox
        ? { status: 'unavailable', code: 'SANDBOX_ADAPTER_NOT_RECORDED' }
        : await sandbox
            .preservationGate({
              environment: at.environment,
              boot: at.boot,
              repository: work.repository.repository,
              installationId: configured.installationId,
              branch: at.branch,
            })
            .catch(() => ({ status: 'unavailable' as const, code: 'PRESERVATION_OBSERVATION_FAILED' }));
    const unread = gateDecision({ observation, origin: { state: 'unknown', code: 'ORIGIN_NOT_READ' } });
    // Everything the guest itself reports as not preserved is refused without spending a read of `origin`, except an unpublished HEAD:
    // its correction push is leased on the tip Control itself reads here.
    if (unread.outcome === 'accepted' || (unread.code !== 'REMOTE_UNCONFIRMED' && unread.code !== 'HEAD_NOT_PUBLISHED'))
      return { observation, decision: unread, origin: null };
    const { origin, comparison, activity } = await readGateOrigin(work, at.branch, lease, { leasing, unread });
    const decision = leaseDivergence(gateDecision({ observation, origin }), origin, lease?.sha ?? null);
    return { observation, decision: humanTipCheck(decision, lease, comparison), origin, activity };
  }
  /**
   * The gate's own read of `origin`; over a human lease the same read compares the human tip with the branch tip (an acceptance must
   * contain it). When the caller takes the lease from this check (`capturesLease`), the same read also brings who moved the branch to its tip.
   */
  async function readGateOrigin(work: WorkRecord, branch: string, lease: GateLease | null, check: { leasing: boolean; unread: GateDecision }) {
    const activity = check.leasing && capturesLease(check.unread, lease);
    const read = await readOrigin(work, branch, lease?.human ? lease.sha : undefined, work.repository.base, { activity }).catch(() => null);
    if (read?.kind === 'observed') return { origin: read.branch as OriginObservation, comparison: read.comparison, activity: read.activity };
    const origin: OriginObservation = read ? { state: 'unknown', code: read.code, ...causeOf(read) } : { state: 'unknown', code: 'ORIGIN_NOT_READ' };
    return { origin, comparison: null, activity: undefined };
  }
  /** v2 ticket 12 (V2-16/V2-17): the loss of the environment of `execution`, recorded from Control's own reads of `origin` (`loss.ts`). */
  async function recordLossOf(
    work: WorkRecord,
    execution: ExecutionView,
    at: { environment: string | null; boot: string },
    observed: { reason: string | null; terminatedAt: string | null },
    executionMs: number | null,
    cause?: LossRecord['cause'],
  ) {
    const recorded = await recordLossFrom({ session, access: deps.access }, work, execution, at, observed, executionMs, cause);
    if (recorded.outcome === 'recorded') observe(work.work_id, 'loss-recorded', [at.boot, recorded.marker]);
    return recorded.outcome;
  }
  const readOrigin = (work: WorkRecord, branch: string, compareFrom?: string, base = work.repository.base, options: { activity?: boolean } = {}) =>
    readOriginOf(deps.access, work, branch, compareFrom, base, options.activity);

  type Handle = Awaited<ReturnType<ExecutionPorts['workers']['activate']>>;
  const unavailable = (code: string): ProposalIdentity => ({ status: 'unavailable', code });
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
    holdExecutionAndWithdraw: (code: string, nextStep: string, quota?: HarnessQuota) => Promise<void>,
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
    const prior = multi ? ((await deps.readWorks()).find(item => item.work_id === work.work_id)?.execution?.review?.rounds ?? []) : [];
    // The Execution's own hold: also withdraws the Builder credentials (ticket 20), even while it is suspended for review.
    const hold = async (code: string, nextStep: string, quota?: HarnessQuota) => {
      await holdExecutionAndWithdraw(code, nextStep, quota);
      return false;
    };
    const credentialOf = (role: ReviewerRole) => reviewerCredential(ports.reviewerCredentials, role);
    const { sandbox } = onAdapter(ports, execution.adapter);
    const observeProposal = async () =>
      sandbox.observeProposal
        ? sandbox.observeProposal({ environment, round }).catch(() => unavailable('PROPOSAL_IDENTITY_UNAVAILABLE'))
        : unavailable('PROPOSAL_IDENTITY_NOT_COMPOSED');
    let failure: string | null = event.status === 'failure' ? 'HANDOFF_UNAVAILABLE' : null;
    checkStop();
    const before = failure ? null : await observeProposal();
    if (!failure && before?.status !== 'observed') failure = 'PROPOSAL_IDENTITY_UNAVAILABLE';
    // The host-read index must be the very index the Builder host reported; otherwise no reviewer starts on it.
    if (!failure && event.status === 'captured' && before?.status === 'observed' && before.indexSha256 !== event.summary.indexSha256)
      failure = 'PROPOSAL_INDEX_MISMATCH';
    // No new round only when demonstrably unchanged or held exactly by a new commit (spec §6.4); an old approval is never reused otherwise.
    const classification: CaptureClass =
      multi && !failure && event.status === 'captured'
        ? classifyRepairCapture({ summary: event.summary, identity: before, rounds: prior, rebased: rebaseBasis(work, execution) })
        : { kind: 'review' };
    // A later round prefers each role's compatible session of the last reviewed round (the Workers decide and record continuation/replacement).
    const previous = lastReviewed(prior);
    const plans: ReviewPlan[] =
      event.status === 'captured' && classification.kind === 'review'
        ? planReviews({
            executionId,
            round,
            attempt: 1,
            handoff: event.summary,
            incorporatedChanges: await incorporatedChangesOf(work.work_id, execution),
            developerRequests: await developerRequestsOf(work.work_id),
            ...(await reviewContextOf(work, execution)),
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
    observe(work.work_id, failure ? 'review-handoff-failed' : classification.kind === 'exemption' ? 'review-exempted' : 'reviewing', failure ? [failure] : []);
    await scope.activity(`review-handoff-r${round}`);
    // Ticket 13: the finding ids of each role's effective opinion travel with the results, so the Builder's handoff refuses unknown treatments.
    const deliver = async (prompt: string, end: boolean, findings?: { standards: string[]; spec: string[] }) => {
      if ((await recordDelivery(session, work.work_id, executionId, round, { promptSha256: createHash('sha256').update(prompt).digest('hex') })) !== 'recorded')
        return hold('REVIEW_DELIVERY_STALE', 'Delivery intent not recordable.');
      checkStop();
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
    if (classification.kind === 'exemption') {
      const reviewed = exemptionBasis(classification.exemption, prior, rebaseBasis(work, execution));
      const ok = await deliver(
        exemptionPrompt({ round, exemption: classification.exemption, conclusion: reviewed?.conclusion ?? 'unknown' }),
        event.closing === true,
        { standards: [], spec: [] },
      );
      if (ok) {
        observe(work.work_id, 'review-delivered', [`exempt:${classification.exemption.kind}`]);
        await scope.activity(`review-delivered-r${round}`);
      }
      return ok;
    }
    const attemptReviewer = async (plan: ReviewPlan) => {
      let reviewer: Handle;
      const oversized = promptTooLarge(plan.prompt);
      if (oversized) {
        await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, { ...oversized, cessation: 'never-started' });
        return;
      }
      try {
        checkStop();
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
          review: plan.review,
          ...reviews.reviewer,
          ...recordedReviewerBudget(execution.request),
          ...workingTicket(work, execution.request),
        });
      } catch (error) {
        if (stopping.signal.aborted || scope.interrupted()) throw error;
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
        if (stopping.signal.aborted || scope.interrupted()) throw error;
        await recordReviewerEnd(session, work.work_id, executionId, round, plan.role, { failure: 'REVIEWER_OUTCOME_UNCERTAIN', cessation: 'unconfirmed' });
      } finally {
        reviewer.close();
      }
    };
    /**
     * Ticket 28: only the failed reviewer is re-obtained, alone, in the same round, while the Builder stays suspended and the other opinion
     * stays as recorded — under a re-observed UNCHANGED proposal identity, with known cessation, a transient failure and a retry left in the
     * round's own limit (`maxReviewerRetries`, persisted 5/15 s wait). Ticket 57: nothing is reserved from the Work's recoveries, so each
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
      checkStop();
      const decision = retryDecision({ reviewer, before, now: reviewer.cessation === 'unconfirmed' ? null : await observeProposal() });
      if (decision.kind === 'none') return null;
      if (decision.kind === 'not-retried') {
        // Unconfirmed cessation keeps the existing hold path (the round is never concluded on it); the rest is recorded explicitly.
        if (decision.code !== 'REVIEWER_CESSATION_UNCONFIRMED') await recordNotRetried(session, work.work_id, executionId, round, plan.role, decision.code);
        if (decision.code === 'REVIEWER_RETRY_LIMIT') retryLimited = true;
        return null;
      }
      const next = planReviews({
        executionId,
        round,
        attempt: decision.attempt,
        handoff: event.summary,
        incorporatedChanges: await incorporatedChangesOf(work.work_id, execution),
        developerRequests: await developerRequestsOf(work.work_id),
        ...(await reviewContextOf(work, execution)),
        previousFailures: { [plan.role]: refusedFailure(reviewer) },
        ...continuedSession(plan, decision),
      }).find(item => item.role === plan.role)!;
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
        checkStop();
        // The proposal is re-observed right before the launch: a change during the wait is never reviewed on the old input.
        const changed = identityChange(before, await observeProposal());
        if (changed) {
          await releaseReviewerRetry(session, work.work_id, executionId, round, plan.role, { attempt: decision.attempt, code: changed });
          return null;
        }
        launched = true;
        await attemptReviewer(next);
      } catch (error) {
        // Recorded but never launched (interruption, owner stop, failure before the launch): a proven non-start, recorded as such.
        if (!launched)
          await releaseReviewerRetry(session, work.work_id, executionId, round, plan.role, { attempt: decision.attempt, code: 'RETRY_NOT_LAUNCHED' }).catch(
            () => {},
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
    const runReviewer = async (first: ReviewPlan) => {
      await attemptReviewer(first);
      if (!recovery) return;
      for (let plan: ReviewPlan | null = first; plan;) plan = await retryOnce(plan);
    };
    if (!failure) {
      const launched = plans.filter(plan => !carried[plan.role]);
      // A quota wait of a reviewer's credential: no reviewer of it starts; the Work waits for that reset like one that met it.
      const waiting = quotaWaitOf(
        await deps.readWorks(),
        launched.map(plan => credentialOf(plan.role)),
        nowOf(ports),
      );
      if (waiting) return hold(...waiting);
      // Every role's activity is awaited even if one recovery loop fails: never conclude/deliver while a sibling reviewer may still run.
      const settled = await Promise.allSettled(launched.map(runReviewer));
      const rejected = settled.find(item => item.status === 'rejected');
      if (rejected) {
        if (stopping.signal.aborted || scope.interrupted()) throw rejected.reason;
        if (!(await stillRunning(work.work_id, executionId, round)))
          return hold(
            'REVIEWER_RECOVERY_FAILED',
            'The partial review recovery failed unexpectedly; both reviewers ended, nothing is retried automatically and the Builder stays suspended. Operator recovery (ticket 26/28).',
          );
      }
      const stop = await reviewerStop();
      if (stop) return hold(...stop);
    }
    checkStop();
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
      }));
  }
  /** The Ticket brief of the request and the description of the Work's PR (read now; a failed read never stops the round), for both reviewers.
   * Its GitHub requests are the Reviewers'. */
  function reviewContextOf(subject: { work_id: string; ticket: TicketRef }, execution: ExecutionView) {
    return attributed(deps.access.github, 'reviewers', () => readReviewContext(subject, execution));
  }
  async function readReviewContext(subject: { work_id: string; ticket: TicketRef }, execution: ExecutionView) {
    const ticket = ticketBriefOf(subject.ticket, execution.request);
    try {
      const work = await readWork(session, subject.work_id);
      if (!work?.pullRequest) return { ticket, pullRequest: { kind: 'none' as const } };
      const repo = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
      const read =
        repo && deps.access.repository.readPullRequestBody ? await deps.access.repository.readPullRequestBody({ repo, number: work.pullRequest.number }) : null;
      if (read?.kind !== 'observed') return { ticket, pullRequest: { kind: 'unreadable' as const } };
      return { ticket, pullRequest: { kind: 'observed' as const, number: read.number, url: read.url, observedAt: read.observedAt, body: read.body } };
    } catch {
      return { ticket, pullRequest: { kind: 'unreadable' as const } };
    }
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

  /** Ticket 48/53: every answered Question of the Work with its accepted answer, oldest first. */
  async function answeredOf(current: WorkRecord | null | undefined): Promise<AnsweredQuestion[]> {
    return current
      ? (await readQuestions(session, current))
          // A Factory Question is about the Work's budget or stop, not the Ticket: nothing for the Builder.
          .filter(item => item.state === 'answered' && item.answer && !item.budget && !item.stop)
          .map(item => ({ questionId: item.questionId, question: item.content.question, answer: item.answer!.text }))
      : [];
  }
  /** Ticket 48/53: the bounded state summary of the Work (review rounds of its earlier Executions) for a new Builder session. */
  function workSummary(current: WorkRecord | null | undefined, execution: ExecutionView, input: Omit<SummaryInput, 'rounds'>): string {
    return stateSummary({
      ...input,
      rounds: [
        ...(current?.previousExecutions ?? []),
        ...(current?.execution && current.execution.executionId !== execution.executionId ? [current.execution] : []),
      ]
        .flatMap(item => item.review?.rounds ?? [])
        .map(round => ({
          round: round.round,
          state: round.state,
          closing: round.closing === true,
          conclusion: round.conclusion,
          head: round.handoff.summary?.head ?? null,
          gates: round.declarations?.gates ?? [],
        })),
    });
  }

  /**
   * What an activation is planned on. `recreated` (v2 ticket 08, V2-11): the sandbox keeps no disk, so the context of a resumption is the
   * continuity Control read on `origin`, never a reused checkout; `notice` is the fixed text when this boot differs from the last one the
   * session saw (null: no earlier boot, or the same one).
   */
  type Prepared = {
    checkout: { baseCommit: string; branch: string; path: string; reused: boolean };
    /** The move onto the trunk of a Work whose Base was delivered before its pull request existed: its checkout's base is the merge commit. */
    trunkMove?: TrunkMove | null;
    recreated?: {
      continuity: 'continuous' | 'unconfirmed' | 'rewritten' | 'restarted';
      notice: RecreatedContext | null;
      /** v2 ticket 13: what the substitute package names: the environment, the commit this boot cloned and whether an earlier boot took `/artifacts` versions with it. */
      environment?: EnvironmentRef;
      startCommit?: string;
      artifactsLost?: boolean;
    } | null;
  };
  const recreatedOf = (prepared: Prepared, interruption = false) =>
    prepared.recreated ? { recreated: { continuity: prepared.recreated.continuity, interruption } } : {};
  type Plan =
    | {
        kind: 'ready';
        prompt: string;
        resume: ExecutionView['request']['resume'];
        decision: ExecutionView['request']['session'];
        continuation: SessionRef | null;
        /** A recovery that resumes the preserved session: the new-session plan used when the Workers refuse that session. */
        fallback?: { prompt: string; decision: NonNullable<ExecutionView['request']['session']> };
      }
    | { kind: 'refused'; reasons: string[] }
    | { kind: 'insufficient'; reasons: string[] };
  /** A recovery resumes the session when its prompt fits, with the new-session plan as its fallback; otherwise it starts the new session. */
  function recoveryPlan(decision: NonNullable<ExecutionView['request']['session']>, resumedPrompt: string | null, freshPrompt: string | null): Plan {
    if (decision.mode === 'continue' && resumedPrompt)
      return {
        kind: 'ready',
        prompt: resumedPrompt,
        resume: null,
        decision,
        continuation: decision.previous,
        ...(freshPrompt ? { fallback: { prompt: freshPrompt, decision: { ...decision, mode: 'replace' as const } } } : {}),
      };
    if (!freshPrompt) return { kind: 'insufficient', reasons: ['PROMPT_TOO_LARGE'] };
    const replaced = decision.mode === 'continue' ? { ...decision, mode: 'replace' as const, reason: 'CONTINUATION_TOO_LARGE' } : decision;
    return { kind: 'ready', prompt: freshPrompt, resume: null, decision: replaced, continuation: null };
  }
  /**
   * Whether the next activation continues the session `previous` recorded or replaces it (`sessionDecision`). A lost environment or a branch
   * that no longer continues what that session knew replaces it before any observation; otherwise the Host observes the session.
   */
  async function decideSession(
    work: WorkRecord,
    execution: ExecutionView,
    previous: ExecutionView,
    current: WorkRecord | null | undefined,
    prepared: Prepared,
    pack: ExecutionView['request']['skillPack'],
  ): Promise<NonNullable<ExecutionView['request']['session']>> {
    const recorded = previous.end?.session ?? null;
    const facts: Parameters<typeof sessionDecision>[0]['previous'] = {
      session: recorded,
      skillPack: previous.request.skillPack,
      policies: previous.request.policies,
      environmentLost: environmentLostOf(previous, current),
      originChanged: originChangeOf(prepared.recreated?.continuity),
    };
    const observation =
      recorded && ports.workers.observe && !facts.environmentLost && !facts.originChanged
        ? (
            await ports.workers
              .observe({
                workId: work.work_id,
                executionId: previous.executionId,
                invocationId: previous.invocationId,
                session: recorded,
                next: { ...observedSessionPolicies(execution.request.policies), handoff: Boolean(ports.reviews), ticket: !execution.request.publication },
              })
              .catch(() => ({ session: { state: 'unavailable' as const, code: 'SESSION_OBSERVATION_FAILED', differences: [] }, limitations: [] }))
          ).session
        : null;
    const decided = sessionDecision({ previous: facts, next: { skillPack: pack, policies: execution.request.policies }, observation });
    return { mode: decided.mode, reason: decided.reason, previousExecutionId: previous.executionId, previous: recorded, decidedAt: new Date().toISOString() };
  }
  /**
   * A Work whose Base was delivered while its commits stood only on its branch continues that branch onto the trunk: reviewed against the
   * Base's merge commit, where its own commits are replayed. `before`: its earlier Executions, oldest first;
   * `baseCommit`: the merge commit of the move, else `otherwise` (the base the checkout is built on without a move).
   */
  const trunkMoveOf = async (
    work: WorkRecord,
    execution: ExecutionView,
    before: readonly ExecutionView[],
    continuity: { outcome: string; startCommit?: string | null },
    otherwise: string,
  ) => {
    const move = trunkMove({
      executions: before,
      base: execution.request.base,
      repository: work.repository,
      bases: await deps.readWorks(),
      continued: continuity.outcome !== 'restarted' && Boolean(continuity.startCommit),
    });
    return { move, baseCommit: move?.onto ?? otherwise };
  };
  /** The history entry of a move onto the trunk, when the Execution makes one. */
  const noteTrunkMove = (work: WorkRecord, executionId: string, move: TrunkMove | null) => {
    if (move)
      work.history.push({
        at: new Date().toISOString(),
        event: 'trunk-move',
        origin: 'controller-dispatch',
        executionId,
        detail: `${move.baseWork}:${move.upstream}->${move.onto}`,
      });
  };
  /**
   * The section that moves onto the trunk the Work a Recovery or a resumption continues once the Base it
   * started over was delivered (none for a publication); empty when there is no such move.
   */
  const movedSection = (execution: ExecutionView, prepared: Prepared): string[] =>
    prepared.trunkMove && !execution.request.publication
      ? trunkMoveSection({ move: prepared.trunkMove, base: execution.request.base, branch: execution.request.branch, checkout: prepared.checkout.path })
      : [];
  /**
   * First prompt of a Builder activation: `/implement <ticket>` at the start (with any authorized scope change); after an answer, an
   * authorized scope change or a recovery on a preserved environment, `continue` in the previous session when it is recorded, intact and
   * compatible, or an explicit recovery instruction with the replacement reason and the recoverable context. Insufficient context blocks.
   */
  async function activationPlan(work: WorkRecord, execution: ExecutionView, prepared: Prepared, pack: ExecutionView['request']['skillPack']): Promise<Plan> {
    const recreated = prepared.recreated?.notice ?? null;
    const current = await readWork(session, work.work_id);
    const resume = execution.request.resume ?? null;
    const updates = (current?.scopeUpdates ?? [])
      .filter(update => (execution.request.scopeUpdateIds ?? []).includes(update.scopeUpdateId))
      .map(update => ({ scopeUpdateId: update.scopeUpdateId, reason: update.reason }));
    if ((execution.request.scopeUpdateIds ?? []).length !== updates.length) return { kind: 'insufficient', reasons: ['SCOPE_UPDATE_CONTENT_MISSING'] };
    const skillDirectory = `/artifacts/factory/skill-pack/${execution.request.policies.skillPack ?? 'factory-skills-v2'}`;
    const basis = execution.interruption ?? null;
    // Ticket 22: the effective impediments travel with the first prompt of the repair (and of its continuation after a Question).
    const repairRequest = execution.request.repair ?? null;
    const moved = movedSection(execution, prepared);
    const repair = repairRequest
      ? repairSection({
          correctionId: repairRequest.correctionId,
          base: execution.request.base,
          branch: execution.request.branch,
          checkout: prepared.checkout.path,
          reasons: repairRequest.reasons,
          repairUpdate: repairRequest.update,
          baseTip: repairRequest.baseTip,
          humanTip: repairRequest.humanTip,
        })
      : moved;
    // Ticket 23: a continuation of a CHARGED correction (human requests that entered during its activity) runs under its preserved charge.
    if (
      resume?.reason === 'REPAIR_REQUESTED' &&
      (!repairRequest ||
        current?.correction?.correctionId !== repairRequest.correctionId ||
        (current.correction.consumed && execution.charge?.state !== 'preserved'))
    ) {
      return { kind: 'refused', reasons: ['REPAIR_BASIS_CHANGED'] };
    }
    if (!resume && basis) {
      // Ticket 26: after an interrupted Execution, an explicit substitute instruction on the PRESERVED workspace (same base/branch/checkout,
      // reused environment) — the interruption is its trigger; never `/implement` again, never a blind replay of the last tool.
      const previous = current?.previousExecutions.find(item => item.executionId === basis.previousExecutionId) ?? null;
      if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
      const context = recoveryContext({
        previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
        prepared: {
          baseCommit: prepared.checkout.baseCommit,
          branch: prepared.checkout.branch,
          checkout: prepared.checkout.path,
          reused: prepared.checkout.reused,
          movedOntoTrunk: Boolean(prepared.trunkMove),
          ...recreatedOf(prepared, true),
        },
        trigger: { answer: true, scopeUpdates: updates.length },
      });
      if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
      const reconciling = execution.request.reconciliation
        ? reconciliationNotice(
            execution.request.reconciliation,
            originTipOf(current, execution.request.reconciliation),
            execution.request.branch,
            prepared.checkout.path,
            publicationRemote(work.repository.repository),
            lostCommit(divergenceOf(current, execution.request.reconciliation)),
          )
        : null;
      // Ticket 48: a continuation after a budget end gets the bounded state summary (last phase, gates, answered Questions); an operational
      // recovery gets it when the Work has answered Questions, so an answer already given is never asked again (ticket 45 seams). Ticket 53:
      // so does the continuation after an administrative stop.
      const answered = await answeredOf(current);
      const summary =
        basis.reason === 'BUDGET_CONTINUATION' || basis.reason === 'ADMINISTRATIVE_STOP' || (basis.reason === 'OPERATIONAL_RECOVERY' && answered.length)
          ? workSummary(current, execution, {
              previousExecutionId: basis.previousExecutionId,
              code: basis.code,
              progress:
                basis.reason === 'BUDGET_CONTINUATION' && previous.checkout?.progress
                  ? { decision: previous.checkout.progress, start: previous.checkout.atStart, end: previous.checkout.atEnd ?? null }
                  : null,
              answered,
            })
          : null;
      // v2 ticket 13 (V2-18, V2-19): after a LOSS on a sandbox without a persistent disk this new session is the SUBSTITUTE. Its instruction
      // is the package built from Control's records only (no transcript, no summary of the lost session) and the fixed conduct.
      const loss = prepared.recreated ? ((current?.losses ?? []).findLast(item => item.executionId === basis.previousExecutionId) ?? null) : null;
      const packaged = loss && current ? await substituteInstruction(current, execution, prepared, loss, skillDirectory) : null;
      // The reconciliation notice, the authorized scope changes and the repair surround either instruction.
      const framed = (instruction: string) =>
        [...(reconciling ? [reconciling, ''] : []), instruction, ...(updates.length ? ['', ...scopeSection(updates)] : []), ...(repair ?? [])].join('\n');
      const prompt = framed(
        packaged
          ? withNotice(recreated, [packaged, ...ticketBriefSection(ticketBriefOf(work.ticket, execution.request)), ...(summary ? ['', summary] : [])]).join(
              '\n',
            )
          : interruptionRecoveryPrompt({
              ticketUrl: work.ticket.url,
              repository: work.repository.repository,
              base: execution.request.base,
              baseCommit: prepared.checkout.baseCommit,
              branch: execution.request.branch,
              checkout: prepared.checkout.path,
              workId: work.work_id,
              executionId: execution.executionId,
              skillDirectory,
              previousExecutionId: basis.previousExecutionId,
              reason: basis.reason,
              code: basis.code,
              reviews: Boolean(ports.reviews),
              summary,
              recreated,
              ticket: ticketBriefOf(work.ticket, execution.request),
              cause: endCause(previous),
            }),
      );
      // Ticket 28 (spec §5.6): the preserved review state of the interrupted Execution, context only (a delivery to the old session is not
      // proof it was consumed); its valid opinions are carried at the next handoff when the proposal is unchanged. Dropped under the bound.
      // (A substitute after a loss gets none: the captures those opinions were about died with the environment.)
      const review = ports.reviews?.partialRecovery && !packaged ? preservedReviewContext(previous.review?.rounds ?? [], 6000, { carry: true }) : null;
      const bounded = (text: string) => {
        const withReview = review ? `${text}\n\n${review}` : text;
        if (new TextEncoder().encode(withReview).length <= promptBudgetBytes) return withReview;
        return new TextEncoder().encode(text).length <= promptBudgetBytes ? text : null;
      };
      // A preserved environment resumes the session the interrupted Execution recorded; a loss or a diverged `origin` replaces it.
      const decision = await decideSession(work, execution, previous, current, prepared, pack);
      const resumedPrompt =
        decision.mode === 'continue'
          ? bounded(
              framed(
                interruptionResumptionPrompt({
                  executionId: execution.executionId,
                  previousExecutionId: basis.previousExecutionId,
                  skillDirectory,
                  reason: basis.reason,
                  code: basis.code,
                  recreated,
                  cause: endCause(previous),
                }),
              ),
            )
          : null;
      return recoveryPlan(decision, resumedPrompt, bounded(prompt));
    }
    if (!resume) {
      // Bounded like every resumption prompt: an over-large initial prompt blocks explicitly instead of being truncated.
      const initial = initialPrompt({
        ticketUrl: work.ticket.url,
        repository: work.repository.repository,
        base: execution.request.base,
        baseCommit: prepared.checkout.baseCommit,
        branch: execution.request.branch,
        checkout: prepared.checkout.path,
        workId: work.work_id,
        executionId: execution.executionId,
        reviews: Boolean(ports.reviews),
        scopeUpdates: updates,
        reviewRounds: Boolean(ports.reviews?.rounds),
        ticket: ticketBriefOf(work.ticket, execution.request),
      });
      if (initial.kind === 'too-large') return { kind: 'insufficient', reasons: ['PROMPT_TOO_LARGE'] };
      return { kind: 'ready', prompt: withNotice(recreated, [initial.prompt, ...moved]).join('\n'), resume: null, decision: null, continuation: null };
    }
    if (resume.reason === 'PUBLICATION_REQUESTED') return publicationPlan(work, execution, prepared, pack, current ?? null, skillDirectory);
    if (resume.reason === 'HUMAN_CHANGE_INCORPORATION') return reconciliationPlan(work, execution, prepared, current ?? null, skillDirectory);
    const answered = resume.questionId ? await readQuestion(session, resume.questionId) : null;
    if (
      resume.questionId &&
      (!answered?.answer ||
        answered.answer.sha256 !== resume.answerSha256 ||
        answered.workId !== work.work_id ||
        answered.executionId !== resume.previousExecutionId)
    )
      return { kind: 'refused', reasons: ['RESUME_BASIS_CHANGED'] };
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: Boolean(answered?.answer), scopeUpdates: updates.length, repair: resume.reason === 'REPAIR_REQUESTED' },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    const decision = await decideSession(work, execution, previous, current, prepared, pack);
    const recorded = decision.previous;
    const answer = answered?.answer
      ? { text: answered.answer.text, author: answerAuthorLabel(answered.answer.author), origin: answered.answer.origin.kind }
      : null;
    if (decision.mode === 'continue') {
      const continued = continuationPrompt({
        executionId: execution.executionId,
        previousExecutionId: previous.executionId,
        skillDirectory,
        answer: answered && answer ? { questionId: answered.questionId, ...answer } : null,
        scopeUpdates: updates,
        reviewRounds: Boolean(ports.reviews?.rounds),
        ...(repair ? { repair } : {}),
        recreated,
      });
      if (continued.kind === 'insufficient') return { kind: 'insufficient', reasons: continued.reasons };
      return { kind: 'ready', prompt: continued.prompt, resume, decision, continuation: recorded };
    }
    const allAnswered = await answeredOf(current);
    const lastRound =
      [...(current?.previousExecutions ?? [])]
        .reverse()
        .flatMap(item => [...(item.review?.rounds ?? [])].reverse())
        .find(round => round.handoff.summary) ?? null;
    const known: KnownContext = {
      previousExecutions: (current?.previousExecutions ?? []).map(item => ({
        executionId: item.executionId,
        outcome: item.end ? `${item.end.outcome}${item.end.code ? ` (${item.end.code})` : ''}` : item.held ? `released/held (${item.held.code})` : item.state,
        at: item.end?.at ?? item.held?.at ?? null,
      })),
      questions: (current ? await readQuestions(session, current) : []).map(item => ({
        questionId: item.questionId,
        state: item.state,
        comment: item.publication.comment?.url ?? null,
      })),
      versions: lastRound
        ? {
            spec: lastRound.versions.spec?.version ?? null,
            instructions: lastRound.versions.instructions?.version ?? null,
            head: lastRound.handoff.summary?.head ?? null,
          }
        : null,
      scopeUpdates: updates,
      // Ticket 28 (spec §5.6): the substitute session gets the preserved review state of the previous Execution as context only — a
      // delivery to the old session is not proof it was consumed. No carry here (the answer may change the context): both review again.
      ...(ports.reviews?.partialRecovery ? { review: preservedReviewContext(previous.review?.rounds ?? [], 6000, { carry: false }) } : {}),
    };
    const recovered = recoveryPrompt({
      ticketUrl: work.ticket.url,
      repository: work.repository.repository,
      base: execution.request.base,
      baseCommit: prepared.checkout.baseCommit,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      workId: work.work_id,
      executionId: execution.executionId,
      skillDirectory,
      previousExecutionId: previous.executionId,
      question: answered ? { questionId: answered.questionId, question: answered.content.question, context: answered.content.context } : null,
      answer,
      replacement: { reason: decision.reason },
      known,
      reviewRounds: Boolean(ports.reviews?.rounds),
      ...(repair ? { repair } : {}),
      recreated,
      ticket: ticketBriefOf(work.ticket, execution.request),
      // Ticket 53: a replacement session gets EVERY answered Question of the Work (ticket 48's bounded block), not only the current answer.
      summary: allAnswered.length
        ? workSummary(current, execution, {
            previousExecutionId: previous.executionId,
            code: previous.end?.code ?? previous.end?.outcome ?? previous.state,
            progress: null,
            answered: allAnswered,
          })
        : null,
    });
    if (recovered.kind === 'too-large') return { kind: 'insufficient', reasons: ['PROMPT_TOO_LARGE'] };
    return { kind: 'ready', prompt: recovered.prompt, resume, decision, continuation: null };
  }

  /**
   * What the boots of each environment consumed, each read from the adapter its Execution ran on (the same Work's environment may exist
   * on two adapters), unavailable for an Execution that names no adapter; null when no adapter of the list reports usage.
   */
  async function environmentsUsage(owners: readonly { environment: string | null; adapter: string | undefined }[]) {
    const environments = new Map<string, { environment: EnvironmentRef; sandbox: ExecutionPorts['sandbox'] | null }>();
    for (const owner of owners)
      if (owner.environment)
        environments.set(`${owner.adapter}:${owner.environment}`, {
          environment: owner.environment as EnvironmentRef,
          sandbox: recordedSandbox(ports, owner),
        });
    const reading = [...environments.values()].filter(item => !item.sandbox || item.sandbox.usage);
    const reports = await Promise.all(
      reading.map(item => (item.sandbox ? item.sandbox.usage!({ environment: item.environment }).catch(() => null) : unrecordedUsage)),
    );
    return ports.sandboxes.some(item => item.sandbox.usage) ? bootConsumption(reports, 1000) : null;
  }
  /**
   * Reads what a dropped tool channel left unconfirmed on a boot and records it durably (idempotent). `unread`: the code of a read or a record that FAILED: visible on the Work's history, and
   * never the same as an empty report.
   */
  async function readChannelReport(
    work_id: string,
    executionId: string,
    environment: EnvironmentRef,
    boot: BootRef,
    /** The adapter the boot ran on. */ adapter: string | undefined,
  ): Promise<{ report: ChannelReport | null; unread: string | null }> {
    const read = await channelReportOf(recordedSandbox(ports, { adapter }), environment, boot);
    const { report } = read;
    let { unread } = read;
    if (report) {
      const recorded = await recordChannelReport(session, work_id, executionId, boot, report).catch(() => 'failed' as const);
      if (recorded === 'failed' || recorded === 'stale') unread = 'CHANNEL_REPORT_NOT_RECORDED';
    }
    if (unread) {
      observe(work_id, 'channel-report-unread', [boot, unread]);
      await recordChannelReportUnread(session, work_id, executionId, boot, unread).catch(() =>
        observe(work_id, 'channel-report-unread-not-recorded', [boot, unread!]),
      );
    }
    return { report, unread };
  }
  /**
   * v2 ticket 13 (V2-18): the package of the substitute session, from Control's records. The channel report of the LOST boot is read and
   * recorded first (only the live dispatch path reads it otherwise: a loss settled by a restarted controller never did); then the boots
   * with their reasons and the accumulated consumption as the sandbox reports them. Nothing here comes from the lost session.
   */
  async function substituteInstruction(
    current: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    loss: NonNullable<WorkRecord['losses']>[number],
    skillDirectory: string,
  ): Promise<string> {
    // Final review, standards 4: a report that cannot be read or recorded is never taken for "no uncertain effect". The package says so.
    const effectsUnread = loss.environment
      ? await readChannelReport(
          current.work_id,
          loss.executionId,
          loss.environment as EnvironmentRef,
          loss.boot as BootRef,
          adapterOfExecution(current, loss.executionId),
        ).then(read => read.unread)
      : null;
    const fresh = (await readWork(session, current.work_id)) ?? current;
    const earlier = [...fresh.previousExecutions, ...(fresh.execution && fresh.execution.executionId !== execution.executionId ? [fresh.execution] : [])];
    const usage = await environmentsUsage([
      ...earlier.map(item => ({ environment: item.dispatch.environment, adapter: item.adapter })),
      { environment: prepared.recreated?.environment ?? null, adapter: execution.adapter },
    ]);
    // Without a usage report, the boots are the ones Control itself recorded, with the reason it knows.
    const boots: SubstituteBoot[] =
      usage && usage.items.length
        ? usage.items.map(item => ({ boot: item.boot, begin: item.begin, end: item.end, seconds: item.seconds, state: item.state }))
        : earlier.flatMap(item =>
            item.dispatch.boot
              ? [
                  {
                    boot: item.dispatch.boot,
                    begin: 'start',
                    end: (fresh.losses ?? []).some(lost => lost.boot === item.dispatch.boot) ? 'loss' : 'end',
                    seconds: null,
                    state: 'unknown',
                  },
                ]
              : [],
          );
    const measured = earlier
      .map(item => (item.timing?.duration?.kind === 'measured' ? item.timing.duration.elapsedMs : null))
      .filter((item): item is number => item !== null);
    const recoveries = fresh.budget?.recoveries ?? null;
    return substitutePackage({
      workId: current.work_id,
      executionId: execution.executionId,
      ticketUrl: current.ticket.url,
      repository: current.repository.repository,
      base: execution.request.base,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      remote: publicationRemote(current.repository.repository),
      skillDirectory,
      loss,
      startCommit: prepared.recreated?.startCommit ?? null,
      boots,
      effects: substituteEffects(earlier, loss.executionId),
      effectsUnread,
      consumption: {
        executions: earlier.length + 1,
        executionMs: measured.length ? measured.reduce((sum, item) => sum + item, 0) : null,
        boots: usage ? { unit: usage.unit, seconds: usage.seconds, lowerBound: usage.lowerBound } : null,
        // The unit this Execution reserved counts: it is consumed when this session starts.
        recoveries: recoveries
          ? { consumed: recoveries.consumed + (recoveries.reserved === execution.executionId ? 1 : 0), limit: recoveries.limit + recoveries.granted }
          : null,
      },
      versions: substituteVersions(earlier),
      artifactsLost: prepared.recreated?.artifactsLost === true,
      reviews: Boolean(ports.reviews),
    });
  }

  /**
   * Ticket 14 (spec §9.1): the publication activation's first prompt. The SAME compatible session is continued with a `publish` message, or
   * replaced by a self-contained publication instruction; the request (verified commit, branch/base, marker, lease expectation) is the one
   * recorded at admission and must still be the Work's requested publication. Insufficient context blocks before any credential.
   */
  async function publicationPlan(
    work: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    pack: ExecutionView['request']['skillPack'],
    current: WorkRecord | null,
    skillDirectory: string,
  ): Promise<Plan> {
    const request = execution.request.publication;
    const resume = execution.request.resume!;
    const requested = current?.publication;
    if (
      !request ||
      !requested?.verified ||
      requested.state !== 'requested' ||
      requested.basisExecutionId !== request.basisExecutionId ||
      requested.verified.head !== request.head
    ) {
      return { kind: 'refused', reasons: ['PUBLICATION_BASIS_CHANGED'] };
    }
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: false, scopeUpdates: 0, publication: true },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    // Publish-only (review HIGH 1): ALWAYS a new session without the handoff and edit tools; the implementation session is never continued
    // with a write grant. Its tools cannot make another content publishable: discovery accepts only the verified head.
    void pack;
    const decision = {
      mode: 'replace' as const,
      reason: 'PUBLISH_ONLY_SESSION',
      previousExecutionId: previous.executionId,
      previous: previous.end?.session ?? null,
      decidedAt: new Date().toISOString(),
    };
    const prompt = publicationPrompt({
      reason: decision.reason,
      executionId: execution.executionId,
      previousExecutionId: previous.executionId,
      skillDirectory,
      repository: work.repository.repository,
      base: request.base,
      branch: request.branch,
      head: request.head,
      marker: request.marker,
      ticket: work.ticket,
      workId: work.work_id,
      checkout: prepared.checkout.path,
      expectedRemote: request.expectedRemote,
      pullRequest: request.pullRequest ?? null,
      remote: publicationRemote(work.repository.repository),
      verified: { reviewedRound: requested.verified.reviewedRound, gates: requested.verified.gates, requiredChecks: requested.verified.requiredChecks },
      recreated: prepared.recreated?.notice ?? null,
      findings: publicationFindings(current, requested.verified.executionId),
    });
    if (prompt.kind === 'too-large') return { kind: 'insufficient', reasons: ['PROMPT_TOO_LARGE'] };
    return { kind: 'ready', prompt: prompt.prompt, resume, decision, continuation: null };
  }

  /**
   * The reconciliation Execution's first prompt — ALWAYS a new session with a self-contained instruction carrying the one human change to
   * incorporate (expectation, remote tip, local result, the remote commits to preserve). Refused when the reconciliation in force changed
   * since admission; insufficient context blocks before any credential.
   */
  async function reconciliationPlan(
    work: WorkRecord,
    execution: ExecutionView,
    prepared: Prepared,
    current: WorkRecord | null,
    skillDirectory: string,
  ): Promise<Plan> {
    const request = execution.request.reconciliation;
    const resume = execution.request.resume!;
    const inForce = current?.publication ? reconciliationInForce(current.publication) : null;
    if (
      !request ||
      !inForce ||
      inForce.divergenceId !== request.divergenceId ||
      inForce.authorizedRemote !== request.authorizedRemote ||
      inForce.executionId !== execution.executionId
    )
      return { kind: 'refused', reasons: ['RECONCILIATION_BASIS_CHANGED'] };
    const previous = current?.previousExecutions.find(item => item.executionId === resume.previousExecutionId) ?? null;
    if (!previous) return { kind: 'insufficient', reasons: ['PREVIOUS_EXECUTION_MISSING'] };
    const context = recoveryContext({
      previous: { baseCommit: previous.request.baseCommit, branch: previous.request.branch, checkout: previous.request.checkout },
      prepared: {
        baseCommit: prepared.checkout.baseCommit,
        branch: prepared.checkout.branch,
        checkout: prepared.checkout.path,
        reused: prepared.checkout.reused,
        movedOntoTrunk: Boolean(prepared.trunkMove),
        ...recreatedOf(prepared),
      },
      trigger: { answer: false, scopeUpdates: 0, reconciliation: true },
    });
    if (!context.sufficient) return { kind: 'insufficient', reasons: context.reasons };
    const divergence = divergenceOf(current, request) ?? null;
    // A lost commit's comparison lists the Factory's own commits that replaced it; the prompt names the lost commit itself.
    const commits =
      divergence?.comparison.state === 'complete' && !lostCommit(divergence)
        ? divergence.comparison.commits.map(commit => ({
            sha: commit.sha,
            label: `${commit.author ? `@${commit.author.login}` : 'account unproven'} ${commit.subject}`.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 140),
          }))
        : [];
    const decision = {
      mode: 'replace' as const,
      reason: 'RECONCILIATION_SESSION',
      previousExecutionId: previous.executionId,
      previous: previous.end?.session ?? null,
      decidedAt: new Date().toISOString(),
    };
    const prompt = reconciliationPrompt({
      executionId: execution.executionId,
      previousExecutionId: previous.executionId,
      skillDirectory,
      ticketUrl: work.ticket.url,
      workId: work.work_id,
      repository: work.repository.repository,
      base: execution.request.base,
      baseCommit: prepared.checkout.baseCommit,
      branch: execution.request.branch,
      checkout: prepared.checkout.path,
      pullRequest: current?.pullRequest ?? null,
      expected: request.expected,
      humanTip: request.authorizedRemote,
      originTip: originTipOf(current, request),
      lost: lostCommit(divergence),
      localHead: request.localHead,
      commits,
      recreated: prepared.recreated?.notice ?? null,
      ticket: ticketBriefOf(work.ticket, execution.request),
    });
    if (prompt.kind === 'too-large') return { kind: 'insufficient', reasons: ['PROMPT_TOO_LARGE'] };
    return { kind: 'ready', prompt: prompt.prompt, resume, decision, continuation: null };
  }

  /**
   * Ticket 14 discovery pass (spec §9.1), in the same owner loop before selection: for each Work whose Execution ceased, record a NEW verified
   * basis, then discover the own publication (Git remote ref + correlated pull requests) with a safe read and record the decision. Never
   * while an activity of the Work is running; an incomplete read decides nothing and is simply read again on a later cycle.
   */
  // Pinned Factory App identity (review MED 3), resolved lazily by a safe read and kept for this process; unknown = nothing is own.
  let factoryApp: FactoryAppIdentity | null = null;
  const appIdentity = async () => (factoryApp ??= (await deps.access.factoryApp?.().catch(() => null)) ?? null);
  /** At most this many discovery reads (each a few GitHub requests) per tick; the rest wait for a later cycle. */
  const discoveriesPerTick = 4;
  /** The discovery pass, its GitHub requests counted as the publication's. */
  const attributedPublications = () => attributed(deps.access.github, 'publication', reconcilePublications);
  /** Per Work: a Work whose discoveries keep ending the same waits for a person or an external event, and is read less and less often. */
  const discoverySpacing = readSpacing();
  /** Nothing is discovered nor requested against the branch of a delivered Base: the Repair onto the trunk takes the publication's place. */
  const overDeliveredBase = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const due = ontoTrunkDue(work, listing);
    if (due) observe(work.work_id, 'publication-base-delivered', [work.publication!.base]);
    return due;
  };
  /** Whether the Work's own publication is read in this pass (an explicit reevaluation is never held back); a Work with nothing to
   * discover forgets its spacing. */
  const discoveryDue = (
    work: WorkRecord,
    step: ReturnType<typeof publicationStep>,
    listing: readonly WorkRecord[],
  ): step is Extract<typeof step, { kind: 'discover' }> => {
    if (step.kind === 'none') discoverySpacing.forget(work.work_id);
    return (
      step.kind === 'discover' && !overDeliveredBase(work, listing) && discoverySpacing.due(work.work_id, work.publication?.reevaluation?.state === 'pending')
    );
  };
  const spaceDiscovery = (work_id: string, decision: { outcome: string; reasons: readonly string[] }) =>
    discoverySpacing.read(work_id, `${decision.outcome}:${decision.reasons.join(',')}`);
  async function reconcilePublications() {
    let reads = 0;
    const listing = await deps.readWorks();
    for (const listed of listing) {
      if (stopping.signal.aborted || reads >= discoveriesPerTick) return;
      if (running.has(listed.work_id)) continue;
      // One Work's failure is recorded and never stops the others (review LOW).
      try {
        if (await superviseStack(listed, listing)) reads++;
        if (await reconcileOne(listed, listing)) reads++;
      } catch (error) {
        observe(listed.work_id, 'publication-reconcile-failed', [codeOf(error, 'PUBLICATION_RECONCILE_FAILED')]);
      }
    }
  }
  /** The single attempt of the verified head pushed (expected the branch absent): one PR-only continuation is still possible. */
  const prOnlyRecovery = (publication: NonNullable<WorkRecord['publication']>) => {
    const attempts = publication.verified ? attemptsOf(publication, publication.verified.head) : [];
    return attempts.length === 1 && attempts[0]!.expectedRemote?.state === 'absent';
  };
  /**
   * One discovery read of the Work's own publication (Git remote ref + correlated pull requests) and the pure decision over it. Shared by
   * the discovery pass after cessation and by the same-boot publication of a live basis (v2 ticket 06); it records nothing.
   */
  async function discover(
    work: WorkRecord,
    publication: PublicationView & { verified: NonNullable<PublicationView['verified']> },
    attempted: boolean,
    listing: readonly WorkRecord[],
  ) {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    const app = await appIdentity();
    // The Factory's own remote history and the reconciliation in force (its basis must be the reconciliation Execution).
    const inForce = reconciliationInForce(publication);
    const basis = [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].find(
      item => item.executionId === publication.basisExecutionId,
    );
    // v2 ticket 07: commits a preservation gate confirmed on `origin` are the Factory's own history on the Work branch (never a human change).
    // v2 ticket 13 (Operator decision 8): a rewritten tip the Factory FOLLOWED at a resume is the history the Work now builds on, by that
    // decision: it is published on top of (lease on it), never taken for an unknown change.
    const preserved = [...preservedHeads(work), ...(work.originDivergence?.kind === 'history-rewritten' ? [work.originDivergence.current] : [])];
    const known = knownRemote(publication, attempted, Boolean(inForce && basis?.request.reconciliation?.divergenceId === inForce.divergenceId), preserved);
    const compareFrom = comparisonBase(known);
    let observation: DiscoveryObservation;
    let observedAt: string | null = null;
    if (!configured) observation = { kind: 'incomplete', code: 'REPOSITORY_NOT_CONFIGURED' };
    else {
      try {
        // Jira ticket 08 (spec §5): a Jira Work's own PR is correlated by its own branch only (branch-only read: the complete listing's
        // pull requests of that branch in this repository), never by an issue number, a mirror issue's timeline or a closing keyword.
        const jira = work.ticket.tracker === 'jira';
        const read = await deps.access.repository.findPublication({
          repo: configured,
          issueNumbers: jira ? [] : [githubOnly(work.ticket).number],
          knownBranches: [publication.branch],
          refs: true,
          // A stacked pull request targets its Base's branch, but its protection is the trunk's: GitHub evaluates rules against the trunk.
          ...baseProtectionRead(configured, work.repository.base),
          ...(compareFrom ? { compareFrom } : {}),
          preserve: preservationTips(known),
          // Who moved each ref changed since the request's snapshot: only a change the guest may have made blocks.
          ...refsSinceOf(attempted, publication),
        });
        observedAt = read.observedAt;
        observation = discoveryObservation(read, work.ticket, publication.branch, jira);
      } catch {
        observation = { kind: 'incomplete', code: 'PUBLICATION_QUERY_FAILED' };
      }
    }
    const decision = decideDiscovery({
      expect: {
        workId: work.work_id,
        ...descriptionTicket(work.ticket),
        branch: publication.branch,
        base: publication.base,
        repositoryId: work.repository.repositoryId,
        head: publication.verified.head,
        app,
      },
      attempted: attempted,
      previousHeads: [...(publication.linkedHeads ?? []), ...preserved],
      prOnlyRecovery: prOnlyRecovery(publication),
      known,
      preservedHeads: preserved,
      wipPushes: recordedSandbox(ports, basis) !== null,
      refsBefore: publication.refsBefore ?? null,
      observation,
      // Ticket 61: the other Works' own publication expectations (Control state): their own branch at a recorded head is not unexpected.
      others: otherPublications(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      otherBranches: otherWorkBranches(listing, { workId: work.work_id, repositoryId: work.repository.repositoryId }),
      baseMerge: baseMergeRefs(publication.baseMerge),
      // The Base whose branch the publication targets, once Delivered: its merge may have deleted that branch during the attempt.
      deliveredBase: deliveredBaseRefs(publication.base, work.repository, listing),
      // The configuration in force at each decision: a restart that changes it applies from its first cycle on.
      requireBaseProtection: requiredBaseProtection(configured),
    });
    return { observation, observedAt, decision };
  }
  /**
   * A Stacked Work's published own pull request not yet on its native stack, and the Base it goes right above: the Base it started over,
   * or, once retargeted to the stack's top, that top as soon as the Work contains the top's current head. A Base that is itself stacked
   * joins first (`baseOnStack` once it did): until then nothing is put at the bottom of a new stack with it.
   */
  const stackToJoin = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const publication = work.publication;
    const pull = work.result === 'open' && publication?.state === 'published' ? publication.pullRequest : null;
    if (!pull || work.stack?.stack != null) return null;
    const base = joinTarget(work, listing, pull.headSha);
    const baseOnStack = base ? joinedBelow(listing, base.work_id) : null;
    return base && baseOnStack !== null ? { base, pullRequest: pull.number, baseOnStack } : null;
  };
  /** The Base the Work goes right above: the top it was retargeted to, once it contains that top's head, else the Base it started over. */
  const joinTarget = (work: WorkRecord, listing: readonly WorkRecord[], head: string) =>
    work.stack ? retargetedJoin(work.stack, baseHeadOf(listing.find(item => item.work_id === work.stack!.base)), head) : startedJoin(work);
  /** Whether the Base joined a stack itself; null while it is stacked and has not joined yet. */
  const joinedBelow = (listing: readonly WorkRecord[], work_id: string): boolean | null => {
    const below = listing.find(item => item.work_id === work_id);
    if (!below || below.stack?.stack != null) return Boolean(below);
    return stackedBase(below) === null ? false : null;
  };
  /** The Base the Work started over, while its pull request still targets that Base's branch. */
  const startedJoin = (work: WorkRecord) => {
    const base = work.dependencies?.latest?.stackedOn;
    return base && work.publication?.base === base.branch ? { work_id: base.work_id, pullRequest: base.pullRequest, ticket: base.label } : null;
  };
  /** The scope of the Work's repository, as configured. */
  const configuredScope = (work: WorkRecord) =>
    deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
  /**
   * A Stacked Work on each pass, before anything of its publication: a Work below it closed without merge or cancelled stops it, and nothing
   * of it joins meanwhile; once on its stack, it stops while a person keeps it off that stack; before, it joins (or is refused by a stack a
   * person arranged). Nothing is ever taken off a stack. Returns whether GitHub was read for a join.
   */
  async function superviseStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    if (work.result !== 'open') return false;
    const latest = work.dependencies?.latest;
    const pile = pileStop(work, listing, [...(latest?.blockers ?? []), ...(latest?.reasons ?? [])]);
    await settleStackStop(work, pile, ['base-closed', 'base-cancelled']);
    if (pile) return false;
    if (work.stack?.stack != null) {
      await checkOnStack(work, listing);
      return false;
    }
    return joinStack(work, listing);
  }
  /** Records the Work's stop (a new one, or `null` lifting one of the `lifts` causes), only when it changes. */
  async function settleStackStop(work: WorkRecord, stop: ObservedStackStop | null, lifts: readonly StackStop['cause'][]) {
    const current = work.stackStop ?? null;
    if (stop ? sameStop(current, { ...stop, since: '' } as StackStop) : !current || !lifts.includes(current.cause)) return;
    const recorded = await recordStackStop(session, work.work_id, stop, lifts);
    if (recorded === 'stopped' || recorded === 'resumed') observe(work.work_id, `stack-${recorded}`, stop ? [stop.cause] : []);
  }
  /**
   * Whether the joined Work's pull request is still right above its Base's on a stack: off it (a person's unstack), the Work stops until a
   * person stacks it there again; the Factory never does. Not read once its Base is Delivered: GitHub moved it onto the trunk.
   * shortcut: one stacks read per joined Work and pass, outside the discovery reads; space them out if many Works stay stacked for long.
   */
  async function checkOnStack(work: WorkRecord, listing: readonly WorkRecord[]) {
    const target = stackReadTarget(work, listing);
    if (!target) return;
    const read = await target.readStack(target.configured, target.pullRequest).catch(() => null);
    if (read?.kind !== 'observed') return observe(work.work_id, 'stack-not-read', [read?.code ?? 'STACK_READ_FAILED']);
    const { pullRequest, basePullRequest } = target;
    const onStack = rightAbove(read.stack?.pullRequests ?? [], pullRequest, basePullRequest);
    await settleStackStop(work, onStack ? null : { cause: 'unstacked', pullRequest, basePullRequest }, ['unstacked']);
  }
  /** What the stack read of a joined Work needs, or null when it is not read (no published pull request, or its Base Delivered). */
  const stackReadTarget = (work: WorkRecord, listing: readonly WorkRecord[]) => {
    const stack = work.stack!;
    const pull = work.publication?.state === 'published' ? work.publication.pullRequest : null;
    const configured = configuredScope(work);
    const readStack = deps.access.repository.readStack?.bind(deps.access.repository);
    const delivered = listing.some(item => item.work_id === stack.base && item.result === 'delivered');
    if (!pull || !configured || !readStack || delivered) return null;
    return { readStack, configured, pullRequest: pull.number, basePullRequest: stack.basePullRequest };
  };
  /**
   * Puts the Stacked Work's pull request on its native stack, right above its Base; returns whether GitHub was read. When the stack's top
   * is another Work of the Factory, the pull request is retargeted to that top's branch, which becomes its Base: the stack rebase Repair
   * takes it over the top's head, and it joins on a later pass (a new top meanwhile repeats this). A refusal by a stack a person arranged
   * stops the Work until it is arranged (read again on each pass); any other failure is observed and tried again on a later tick.
   */
  async function joinStack(work: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    const join = stackToJoin(work, listing);
    const configured = configuredScope(work);
    if (!join || !configured || !deps.access.repository.joinStack) return false;
    const joined = await deps.access.repository
      .joinStack(configured, { basePullRequest: join.base.pullRequest, pullRequest: join.pullRequest, baseOnStack: join.baseOnStack })
      .catch(() => ({ kind: 'unknown' as const, code: 'STACK_JOIN_FAILED', top: undefined }));
    if (joined.kind === 'joined') {
      const recorded = await recordStack(session, work.work_id, {
        base: join.base.work_id,
        ticket: join.base.ticket,
        basePullRequest: join.base.pullRequest,
        pullRequest: join.pullRequest,
        stack: joined.stack,
      });
      observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-joined', []);
      await settleStackStop(work, null, ['join-refused']);
      return true;
    }
    await refusedJoin(work, listing, { configured, pullRequest: join.pullRequest, basePullRequest: join.base.pullRequest }, joined);
    return true;
  }
  /** A refused join: retargeted to a top of the Factory, stopped by a stack a person arranged, or observed to be tried again. */
  async function refusedJoin(
    work: WorkRecord,
    listing: readonly WorkRecord[],
    join: { configured: GitHubScope; pullRequest: number; basePullRequest: number },
    joined: { kind: string; code: string; top?: number | undefined },
  ) {
    const top = joined.code === 'BASE_NOT_STACK_TOP' ? ownTop(work, listing, joined.top) : null;
    if (top) {
      await retargetToTop(work, join.configured, join.pullRequest, top);
      return settleStackStop(work, null, ['join-refused']);
    }
    const code = joined.code;
    if (joined.kind !== 'known-failure' || !arrangedByPerson(code)) return observe(work.work_id, 'stack-not-joined', [code]);
    const named = joined.top === undefined ? {} : { top: joined.top };
    await settleStackStop(work, { cause: 'join-refused', code, pullRequest: join.pullRequest, basePullRequest: join.basePullRequest, ...named }, []);
  }
  /**
   * Retargets the Work's own pull request to the branch of the stack's top, and records that top as its Base. A crash or an unknown outcome
   * between the PATCH and the record leaves nothing recorded: the next pass, before any discovery or start of this Work, is refused on the
   * same top and repeats the same PATCH.
   */
  async function retargetToTop(work: WorkRecord, configured: GitHubScope, pullRequest: number, top: NonNullable<ReturnType<typeof ownTop>>) {
    const changed = deps.access.repository.changePullBase
      ? await deps.access.repository
          .changePullBase(configured, { pullRequest, base: top.branch })
          .catch(() => ({ kind: 'unknown' as const, code: 'PULL_BASE_CHANGE_FAILED' }))
      : { kind: 'known-failure' as const, code: 'PULL_BASE_CHANGE_NOT_COMPOSED' };
    if (changed.kind !== 'changed') return observe(work.work_id, 'stack-not-retargeted', [changed.code]);
    const recorded = await retargetStack(session, work.work_id, { ...top, pullRequest });
    observe(work.work_id, recorded === 'stale' ? 'stack-stale' : 'stack-retargeted', []);
  }
  /** The stack's top pull request as another open Work of the Factory in the same repository; null when it is not (a person's pull request, left as it is). */
  const ownTop = (work: WorkRecord, listing: readonly WorkRecord[], number: number | undefined) => {
    const top = listing.find(
      item =>
        item.work_id !== work.work_id &&
        item.result === 'open' &&
        item.repository.repositoryId === work.repository.repositoryId &&
        item.publication?.state === 'published' &&
        item.publication.pullRequest?.number === number,
    );
    const pull = top?.publication?.pullRequest;
    if (!top || !pull) return null;
    const ticket = top.ticket.tracker === 'github' ? `#${top.ticket.number}` : top.ticket.key;
    return { base: top.work_id, ticket, basePullRequest: pull.number, branch: pull.headRef };
  };
  /** The own branch as the discovery read it. */
  const observedBranch = (observation: DiscoveryObservation) =>
    observation.kind === 'observed' ? observation.branch : { state: 'unknown' as const, code: observation.code };
  /** A base change that is GitHub's rebase after the Base's merge is adopted, never a block: the next discovery reads on the trunk. */
  async function adoptedBaseMerge(work: WorkRecord, decision: DiscoveryDecision, listing: readonly WorkRecord[]): Promise<boolean> {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    if (decision.outcome !== 'base-changed' || !configured) return false;
    const adopted = await observeBaseMerge({ session, repository: deps.access.repository, repo: configured, work, works: listing, pull: decision.pullRequest });
    if (adopted?.outcome === 'adopted') observe(work.work_id, 'publication-base-merge-adopted', []);
    return adopted?.outcome === 'adopted';
  }
  /** Returns whether a discovery read was made. */
  /** `listing`: every Work of the installation, read BEFORE this Work's remote read — another Work's attempt is recorded at its activation
   * commit, before any push, so each concurrent own publication the read can observe is already in it (ticket 61). */
  async function reconcileOne(listed: WorkRecord, listing: readonly WorkRecord[]): Promise<boolean> {
    let step = publicationStep(listed);
    if (step.kind === 'evaluate') {
      discoverySpacing.forget(listed.work_id);
      const evaluated = await evaluatePublication(session, listed.work_id, step.basisExecutionId);
      if (evaluated === 'stale' || evaluated.state !== 'awaiting-discovery') {
        observe(listed.work_id, 'publication-evaluated', evaluated === 'stale' ? ['STALE'] : evaluated.reasons);
        return false;
      }
      const attempted = publicationAttempted({ publication: evaluated });
      step = { kind: 'discover', trigger: attempted ? 'after-publication' : 'verified', attempted };
    }
    if (!discoveryDue(listed, step, listing)) return false;
    const work = await readWork(session, listed.work_id);
    const publication = work?.publication;
    if (!work || !publication?.verified || running.has(work.work_id)) return false;
    const verifiedPublication = { ...publication, verified: publication.verified };
    const { observation, observedAt, decision } = await discover(work, verifiedPublication, step.attempted, listing);
    if (await adoptedBaseMerge(work, decision, listing)) return true;
    const recorded = await recordDiscovery(session, work.work_id, {
      basisExecutionId: publication.basisExecutionId,
      executionId: work.execution?.executionId ?? null,
      trigger: step.trigger,
      observedAt,
      ...descriptionTicket(work.ticket),
      decision,
      branch: observedBranch(observation),
    });
    observe(work.work_id, recorded === 'stale' ? 'publication-stale' : `publication-${decision.outcome}`, decision.reasons);
    spaceDiscovery(work.work_id, decision);
    return true;
  }

  /**
   * The declaration an Execution prepares its guest from, read again before every preparation at the base its checkout is built on
   * (`environmentCommit`; null: the tip of the Execution's base branch, a Stacked Work's Base branch included) and recorded on the Work, so that the declaration and the checkout never differ. A legacy Work keeps its generic
   * guest (null). A declaration that is unread, missing or invalid releases the Execution before its start: the one pinned before is never
   * used instead, and the impediment recorded with it keeps the Work from starting until polling reads a valid one.
   */
  async function executionEnvironment(
    work: WorkRecord,
    executionId: string,
    configured: ConfiguredRepository,
    base: string,
  ): Promise<PinnedEnvironment | null | 'released'> {
    if (!work.environment) return null;
    const commit = environmentCommit(work);
    const pinned = work.environment.state === 'pinned' ? work.environment.pin : null;
    // A Recovery or resumption that continues the base its pinned declaration was read at has nothing new to read.
    if (pinned?.commit === commit) return pinned;
    const observation = await readEnvironmentAt(deps.access.repository, configured, commit, base);
    const recorded = observation.kind === 'unavailable' ? null : await recordEnvironment(session, work.work_id, observation, 'controller-dispatch');
    if (recorded?.environment?.state === 'pinned') return recorded.environment.pin;
    const reasons = [observation.kind === 'unavailable' ? observation.code : 'ENVIRONMENT_NOT_PINNED'];
    await releaseBeforeStart(session, work.work_id, executionId, reasons);
    observe(work.work_id, 'released-before-start', reasons);
    return 'released';
  }

  async function execute(work: WorkRecord, execution: ExecutionView) {
    const { executionId } = execution;
    // Every Sandbox operation of this Execution goes to the adapter it was admitted on.
    const ports = onAdapter(deps.ports, execution.adapter);
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase())!;
    let phase = 'prepare';
    let environment: EnvironmentRef | undefined;
    let boot: BootRef | undefined;
    // The clock of the CURRENT boot, from the sandbox's boot duration. It is not the Execution timeout: that clock
    // keeps running across a swap.
    const schedule = bootSchedule(ports.sandbox.bootDuration);
    let bootMono = 0;
    let bootBegin: 'start' | 'planned-swap' = 'start';
    let bootStartTip: OriginObservation = { state: 'unknown', code: 'ORIGIN_NOT_READ' };
    /** The commit the CURRENT boot cloned (Control's read of `origin`); null with a persistent disk. */
    let bootStartCommit: string | null = null;
    let bootClock = new AbortController();
    /** `working`: the Builder activation doing the work of this Execution, while it runs (the only one a swap is asked of). */
    const rotation: { due: boolean; requested: boolean; interrupted: boolean; working: { worker: string; invocationId: string } | null } = {
      due: false,
      requested: false,
      interrupted: false,
      working: null,
    };
    // A Question recorded by THIS Execution whose activation then failed or became uncertain: explicit impediment, never a silent wait.
    const questionUncertain = async () => {
      for (const id of (await readWork(session, work.work_id))?.questions ?? []) {
        const question = await readQuestion(session, id);
        if (question?.executionId !== executionId || question.workId !== work.work_id) continue;
        await recordContentLost(
          session,
          work.work_id,
          executionId,
          id,
          'QUESTION_RECORDED_EXECUTION_UNCERTAIN',
          'the activation then ended with a failure or uncertain outcome (the Question stays recorded and publishable)',
          id,
        );
      }
    };
    let lifecycle: ReturnType<typeof credentialLifecycle> | undefined;
    // Set only once the Host actually activated the Builder: before that no worker request exists, so a failure or an owner stop
    // is a PROVEN non-start (AC2: no consumption) and never an uncertain outcome.
    let activated = false;
    // Ticket 26: whether Sandbox.start was ever requested by this Execution (before it, no boot of it can exist).
    let startRequested = false;
    /** Refusals the Host raises BEFORE any launch request: they prove no worker ran. Anything else at the activation phase may have. */
    const provenNonStartOf = (error: unknown) =>
      !activated &&
      (phase !== 'activate' ||
        (error instanceof Error &&
          [
            'WORKER_LAUNCH_INVALID',
            'STALE_TOOL_CONTEXT',
            'WORKER_EXECUTION_NOT_ENABLED',
            'WORKER_PROFILE_NOT_CONFIGURED',
            'WORKER_POLICY_ROLE_DENIED',
          ].includes(error.message)));
    // A held Execution is not authorized to advance: its credentials are withdrawn and known grants revocation is attempted, even if the
    // hold commit itself fails.
    const hold = async (code: string, nextStep: string, provenNonStart = false, detail?: string, quota?: HarnessQuota) => {
      try {
        await holdExecution(session, work.work_id, executionId, code, nextStep, provenNonStart, detail, quota);
        observe(work.work_id, 'held', [code]);
      } finally {
        await lifecycle?.withdraw('held', { notifyWorker: true });
      }
    };
    /**
     * Ticket 50: a boot/preparation the Sandbox REFUSED (a returned definitive refusal: nothing of it still runs) is settled at once by the
     * ordinary reconciliation with that confirmed cessation — Slot freed, proven non-start — instead of waiting for a controller restart: a
     * capacity refusal returns to the queue behind its wait, any other one blocks with the explicit operator retry. Indeterminate results keep
     * the hold (host evidence at the next boot).
     */
    const refused = async (phaseOf: 'prepare' | 'start', result: { status: 'failure' | 'indeterminate'; code: string; detail?: string; boot?: BootRef }) => {
      const code = `${phaseOf === 'prepare' ? 'PREPARE' : 'START'}_${result.code}`;
      await hold(
        code,
        phaseOf === 'prepare'
          ? 'Preparation did not complete; it is never retried automatically. Inspect the environment (ticket 26 recovery).'
          : 'The boot did not become operational; no automatic retry. Observe/stop the environment explicitly.',
        true,
        result.detail,
      );
      if (!refusedWithoutActivity({ phase: phaseOf, status: result.status, code: result.code })) return;
      const shown = await readWork(session, work.work_id);
      if (shown?.execution?.executionId !== executionId || shown.execution.state !== 'held') return;
      await reconcileExecution({ session, ports: deps.ports, controllerRunId: deps.controllerRunId ?? 'unknown', inventory: 'empty' }, shown, 'start-refused', {
        result: 'confirmed',
        basis: `${phaseOf}-refused:${result.code}`.slice(0, 160),
        environment: phaseOf === 'start' ? (environment ?? null) : null,
        boot: result.boot ?? null,
      }).catch(() => {
        /* the hold stands; the next controller boot reconciles it */
      });
    };
    // Activity scope of THIS Execution: the timeout interrupts it (Builder and reviewers) without stopping the owner.
    const interrupt = new AbortController();
    // Ticket 17: why the activity scope was interrupted — the timeout (default) or a confirmed delivery (merge observed meanwhile).
    // Ticket 25: `cancelled` — the operator cancelled the Work (its credentials were withdrawn first). The first reason is kept.
    // v2 ticket 10 (V2-15): `environment-ended` — the sandbox confirmed that the environment of the own boot ended on its own.
    const interruption: { reason: 'timeout' | 'delivered' | 'cancelled' | 'environment-ended' } = { reason: 'timeout' };
    let environmentWatch = new AbortController();
    let environmentEnd: { reason: string | null; terminatedAt: string | null } | null = null;
    interrupts.set(work.work_id, reason => {
      if (!interrupt.signal.aborted) interruption.reason = reason;
      interrupt.abort();
    });
    const activitySignal = AbortSignal.any([stopping.signal, interrupt.signal]);
    const interrupted = () => interrupt.signal.aborted;
    const wait = <T>(promise: Promise<T>): Promise<T> =>
      untilStopped(
        new Promise<T>((resolve, reject) => {
          const abort = () => reject(new Error('EXECUTION_TIMEOUT'));
          if (interrupt.signal.aborted) {
            abort();
            return;
          }
          interrupt.signal.addEventListener('abort', abort, { once: true });
          promise.then(
            value => {
              interrupt.signal.removeEventListener('abort', abort);
              resolve(value);
            },
            error => {
              interrupt.signal.removeEventListener('abort', abort);
              reject(error);
            },
          );
        }),
      );
    let startMono: number | null = null;
    const elapsed = () => (startMono === null ? null : Math.max(0, clock.monotonic() - startMono));
    const activity = async (event: string) => {
      const ms = elapsed();
      if (ms !== null) await recordActivity(session, work.work_id, executionId, event, ms).catch(() => {});
    };
    const timerStop = new AbortController();
    let timer: Promise<void> | undefined;
    // Timer independent of logs/activity: on the configured limit it records the timeout durably, then interrupts the activity.
    const armTimeout = (timeoutSeconds: number | null) => {
      if (timeoutSeconds === null) return; // no timeout: no implicit cut of any length
      timer = (async () => {
        const signal = AbortSignal.any([timerStop.signal, stopping.signal]);
        while (!signal.aborted) {
          const ms = elapsed()!;
          if (timeoutReached(timeoutSeconds, ms)) {
            await recordTimeout(session, work.work_id, executionId, ms).catch(() => {});
            interrupt.abort();
            return;
          }
          await clock.sleep(timeoutSeconds * 1000 - ms, signal);
        }
      })();
    };
    // Clean administrative stop after confirmed cessation (one end commit with the measured duration, then the Slot release commit). Before a
    // confirmed start, the receipt facet decides whether it started (consumed once) or not (reservation released): never by guess.
    // A FORCED termination (grace period expired) is not a clean stop: it keeps the failure treatment (one operational recovery).
    const administrativeStop = async (current: WorkRecord, id: string, env: EnvironmentRef, ownBoot: BootRef, forced: boolean): Promise<boolean> => {
      const shown = await readWork(session, current.work_id);
      if (shown?.execution?.executionId !== id) return false;
      if (shown.execution.state === 'started') {
        const left = await leftSessionOf(ports, current.work_id, ownBoot, shown.execution);
        const ended = forced
          ? await recordEnd(session, current.work_id, id, 'failure', 'ADMINISTRATIVE_STOP_FORCED', null, elapsed(), left)
          : await recordEnd(session, current.work_id, id, 'stopped', 'ADMINISTRATIVE_STOP', null, elapsed(), left);
        if (ended.kind !== 'advanced') return false;
        if (forced) {
          await releaseAfterCessation(session, current.work_id, id, 'confirmed');
          return false;
        }
        return (await releaseAfterCessation(session, current.work_id, id, 'confirmed')) === 'released';
      }
      if (forced) return false; // held below; the next boot reconciles it with the failure treatment
      const { decision } = await reconcileExecution(
        { session, ports: deps.ports, controllerRunId: deps.controllerRunId ?? 'unknown', inventory: 'empty' },
        shown,
        'administrative-stop',
        { result: 'confirmed', basis: 'sandbox-stop', environment: env, boot: ownBoot },
      );
      return decision !== 'stale' && decision !== 'kept' && decision !== 'blocked';
    };
    // The review loop of this Execution: an interruption/stop waits for it to settle (ticket 28: a retry that was never launched releases
    // its reservation) before the end is recorded.
    let reviewTask: Promise<boolean> | undefined;
    let endCode: string | null = null;
    // Operator decision 7: the refusals that end this Execution's boot as a loss, with the diagnostic of the last one.
    let gateLoss: { occasion: PreservationOccasion; refusal: GateRefusal; refusals: number } | null = null;
    // v2 ticket 13 (V2-05 item 3, V2-19): this Execution starts the SUBSTITUTE session of a loss: the gate precedes the end of its activation.
    const substitute = Boolean(execution.interruption && (work.losses ?? []).some(loss => loss.executionId === execution.interruption!.previousExecutionId));
    /**
     * Set when this Execution failed because its tool channel could not be recovered with the environment alive. The environment is not
     * assumed unreachable for that: the check before the stop still tries it, over a channel of the Factory's own.
     */
    let channelLost: { at: string; attempts: number } | null = null;
    /**
     * Control is about to end this boot ITSELF outside a return of control (a failure, a budget end, a timeout, a stop of the
     * controller). That destroys whatever is not on `origin`, so the environment, still alive, is checked ONCE with the same preservation
     * check, and nobody is left to correct a refusal. Published and clean is no loss: the commit is confirmed and the next boot continues
     * from it. Work left uncommitted is saved by the Factory's own checkpoint (`checkpointed`), which then counts as published. Anything
     * else, and anything the checkpoint could not save, is a loss, declared under `why`; it is recorded by `settleUnpublished` once the
     * Execution's end is on the record. Before any Builder ran, the boot holds nothing but its clone.
     */
    let unpublished: { reason: string; refusal: GateRefusal } | null = null;
    /** The commit the Factory's own checkpoint published and the gate accepted in this boot (what the loss of an unrecoverable channel says it saved). */
    let checkpointSaved: string | null = null;
    /** The boot `boot` names already ceased with its work confirmed on `origin` (a planned swap between its two boots): nothing is left to check or lose. */
    let bootCeased = false;
    /** What tells whose the origin tip is (`humanTip`): the tips and commits the Work records now, and the push activity Control read. */
    const tipFactsOfWork = async (activity: PushActivity | undefined): Promise<TipFacts> => {
      const current = await readWork(session, work.work_id);
      return { human: humanTips(current?.publication), preserved: current ? preservedHeads(current) : [], activity, app: await appIdentity() };
    };
    /** The Factory's own checkpoint of the workspace a refusal found: the Builder's grant in force publishes it, leased like the correction push. */
    const makeCheckpoint = async (observation: PreservationObservation): Promise<CheckpointOutcome> => {
      const grant = lifecycle?.current;
      if (!grant) return { status: 'unavailable', code: 'CREDENTIALS_WITHDRAWN' };
      const branch = execution.request.branch;
      const read = unpublishedHeads(observation).length
        ? await readOrigin(work, branch, undefined, work.repository.base, { activity: true }).catch(() => null)
        : null;
      const origin = read?.kind === 'observed' ? read.branch : null;
      return ports.sandbox
        .checkpoint({
          environment: environment!,
          boot: boot!,
          repository: work.repository.repository,
          branch,
          lease: origin ? checkpointLease(observation, origin, await tipFactsOfWork(read?.kind === 'observed' ? read.activity : undefined)) : null,
          published: checkpointPublished(observation, origin),
          credential: grant.delivery,
        })
        .catch(() => ({ status: 'unavailable' as const, code: 'CHECKPOINT_FAILED' }));
    };
    /** The gate again, after the checkpoint published `commit`: an acceptance of that commit is recorded on the Work as the checkpoint it is. */
    const recheck = async (occasion: PreservationOccasion, commit: string): Promise<GateRefusal | null> => {
      const branch = execution.request.branch;
      const { decision } = await checkPreservation(work, { environment: environment!, boot: boot!, branch, adapter: execution.adapter });
      const accepted = decision.outcome === 'accepted' && decision.commit === commit;
      await recordGateCheck(session, work.work_id, executionId, { occasion, boot: boot!, branch, decision, checkpoint: accepted }).catch(
        () => 'stale' as const,
      );
      observe(work.work_id, decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused', [
        decision.outcome === 'accepted' ? decision.commit : decision.code,
      ]);
      return decision.outcome === 'refused' ? { code: decision.code, detail: decision.detail } : null;
    };
    /**
     * No Builder session is left to be asked to correct a refusal: Control is about to end the boot itself. Work that nobody committed
     * is not lost for that, with the environment still alive: the Factory commits and publishes it, and the gate runs again. What it
     * cannot save stays refused, with why, for the loss to record; so does what a published checkpoint left out (a stash entry that did
     * not apply on top of it), while the checkpoint stays the Work's preservation.
     */
    const checkpointed = async (occasion: PreservationOccasion, checked: Awaited<ReturnType<typeof checkPreservation>>): Promise<GateRefusal | null> => {
      const { observation, decision } = checked;
      if (decision.outcome !== 'refused') return null;
      const refusal = { code: decision.code, detail: decision.detail };
      if (!checkpointable(decision)) return refusal;
      const outcome = await makeCheckpoint(observation);
      await recordGateCheckpoint(session, work.work_id, executionId, outcome).catch(() => 'stale' as const);
      observe(work.work_id, 'preservation-checkpoint', [outcome.status === 'pushed' ? outcome.commit : outcome.code]);
      if (outcome.status !== 'pushed') return checkpointRefusal(refusal, outcome);
      const rechecked = await recheck(occasion, outcome.commit);
      if (!rechecked) checkpointSaved = outcome.commit;
      return rechecked ?? (outcome.unkept ? checkpointUnkept(outcome.unkept) : null);
    };
    const checkBeforeStop = async (why: string) => {
      if (!environment || !boot || !activated || unpublished || gateLoss || bootCeased) return;
      const branch = execution.request.branch;
      const checked = await checkPreservation(work, { environment, boot, branch, adapter: execution.adapter });
      const { observation, decision } = checked;
      // A clean workspace at the very commit this boot cloned holds nothing the Builder made: nothing to confirm and nothing to lose.
      if (
        decision.outcome === 'refused' &&
        observation.status === 'observed' &&
        observation.head === bootStartCommit &&
        observation.modified + observation.untracked + observation.stashes === 0
      ) {
        observe(work.work_id, 'boot-end-nothing-unpublished', [observation.head]);
        await recordBootEndCheck(session, work.work_id, executionId, { boot, outcome: 'nothing-unpublished', reason: null }).catch(() => 'stale' as const);
        return;
      }
      await recordGateCheck(session, work.work_id, executionId, { occasion: 'boot-end', boot, branch, decision }).catch(() => 'stale' as const);
      observe(work.work_id, decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused', [
        decision.outcome === 'accepted' ? decision.commit : decision.code,
      ]);
      const refusal = await checkpointed('boot-end', checked);
      if (refusal) unpublished = { reason: unpublishedLossReason({ why, refusal }), refusal };
      await recordBootEndCheck(session, work.work_id, executionId, {
        boot,
        outcome: refusal ? 'unpublished' : 'published',
        reason: unpublished?.reason ?? null,
      }).catch(() => 'stale' as const);
    };
    /** What the Factory's check found in the workspace of this boot, said in the loss of a tool channel that could not be recovered. */
    const workspaceNote = () => channelWorkspaceNote({ saved: checkpointSaved, refusal: unpublished?.refusal ?? null });
    /** The reason the sandbox is given for the stop: `loss` when the boot ends with work that is not on `origin` (its own record of the boot then agrees with Control's, and its loss marker holder stays armed). */
    const stopReasonOf = (ordinary: string) => (unpublished || channelLost ? 'loss' : ordinary);
    /** After the end of the Execution was recorded and its boot stopped: the declared loss on the Work, and the boot in the ledger (V2-14). */
    const settleUnpublished = async (stop: { cessationConfirmed: boolean } | undefined) => {
      const lost = unpublished as { reason: string } | null;
      if (lost && boot)
        await recordLossOf(
          work,
          execution,
          { environment: environment ?? null, boot },
          { reason: lost.reason, terminatedAt: null },
          elapsed(),
          'ended-unpublished',
        ).catch(() => {});
      if (stop?.cessationConfirmed) await noteBootEnd(lost ? 'loss' : 'end');
    };
    /**
     * The live basis evaluated for its publication in this boot, unless the Base the Execution started over was delivered meanwhile: then
     * nothing is published over that Base's branch, and after the boot the Work is rebased onto the trunk.
     */
    const liveBasis = async () => {
      if (!deliveredBaseOf(execution.request.base, work.repository, await deps.readWorks())) return evaluateLivePublication(session, work.work_id, executionId);
      observe(work.work_id, 'publication-base-delivered', [execution.request.base]);
      return 'stale' as const;
    };
    /**
     * v2 ticket 06 (Operator decision 1A): the publication of a LIVE basis in the boot that verified it. Evaluate the basis, discover the
     * own publication with Control's read of `origin`, and when nothing is published request it from a publish-only Builder activation of
     * THIS Execution (own invocation, the one leased push, `gh` for the draft pull request). Its effects are never assumed: the ordinary
     * discovery after cessation links the pull request only at exactly the verified head.
     */
    const publishInBoot = async (checkoutPath: string) => {
      const evaluated = await liveBasis();
      if (evaluated === 'stale' || evaluated.state !== 'awaiting-discovery' || !evaluated.verified) {
        observe(work.work_id, 'publication-evaluated', evaluated === 'stale' ? ['STALE'] : evaluated.reasons);
        return;
      }
      const fresh = await readWork(session, work.work_id);
      if (!fresh?.publication?.verified || !environment || !boot) return;
      const { observation, observedAt, decision } = await discover(
        fresh,
        { ...fresh.publication, verified: fresh.publication.verified },
        false,
        await deps.readWorks(),
      );
      const recorded = await recordDiscovery(session, work.work_id, {
        basisExecutionId: executionId,
        executionId,
        trigger: 'verified',
        observedAt,
        ...descriptionTicket(fresh.ticket),
        decision,
        live: true,
        branch: observedBranch(observation),
      });
      observe(work.work_id, recorded === 'stale' ? 'publication-stale' : `publication-${decision.outcome}`, decision.reasons);
      if (recorded === 'stale') return;
      if (recorded.state !== 'requested' || !recorded.verified || !recorded.expectedRemote) {
        // An undecided read cannot be repeated after the stop: `origin` will not have the commit. Explicit block, never a queued publication.
        if (recorded.state === 'awaiting-discovery') await blockLivePublication(session, work.work_id, executionId, decision.reasons);
        return;
      }
      const prompt = publicationPrompt({
        reason: 'SAME_BOOT_PUBLICATION',
        executionId,
        previousExecutionId: executionId,
        skillDirectory: `/artifacts/factory/skill-pack/${execution.request.policies.skillPack ?? 'factory-skills-v2'}`,
        repository: work.repository.repository,
        base: recorded.base,
        branch: recorded.branch,
        head: recorded.verified.head,
        marker: recorded.marker,
        ticket: work.ticket,
        workId: work.work_id,
        checkout: checkoutPath,
        expectedRemote: recorded.expectedRemote,
        pullRequest: recorded.update ?? null,
        remote: publicationRemote(work.repository.repository),
        verified: { reviewedRound: recorded.verified.reviewedRound, gates: recorded.verified.gates, requiredChecks: recorded.verified.requiredChecks },
        findings: publicationFindings(fresh, recorded.verified.executionId),
      });
      const grant = lifecycle?.current;
      if (prompt.kind === 'too-large' || !grant) {
        await blockLivePublication(session, work.work_id, executionId, [prompt.kind === 'too-large' ? 'PROMPT_TOO_LARGE' : 'CREDENTIALS_WITHDRAWN']);
        return;
      }
      checkStop();
      const invocationId = randomUUID();
      const request = await beginLivePublication(session, work.work_id, executionId, invocationId);
      if (request === 'stale') return;
      let publisher: Handle;
      try {
        publisher = await ports.workers.activate(
          {
            context: {
              workId: work.work_id,
              executionId,
              invocationId,
              role: 'builder',
              environmentRef: environment,
              bootRef: boot,
              phaseId: 'builder-publication',
            },
            prompt: prompt.prompt,
            signal: activitySignal,
            ...publishOnly(ports.builder),
            ...(execution.request.policies.builderBudget ? { builderBudget: { ...execution.request.policies.builderBudget } } : {}),
            pushPolicy: {
              branch: request.branch,
              head: request.head,
              remote: publicationRemote(work.repository.repository),
              expected: request.expectedRemote.state === 'present' ? request.expectedRemote.sha : null,
            },
          },
          { credential: grant.delivery },
        );
      } catch (error) {
        if (interrupted() || stopping.signal.aborted) throw error;
        await settleLivePublication(session, work.work_id, executionId, { status: 'not-started', code: codeOf(error, 'PUBLICATION_ACTIVATION_FAILED') });
        return;
      }
      // Renewals of the grant now reach the publishing Builder.
      await lifecycle!.attach(publisher.worker);
      try {
        await wait(publisher.started);
        await activity('publication-activation-started');
        const result = await wait(lifecycle!.renewWhile(publisher.completed));
        await settleLivePublication(session, work.work_id, executionId, {
          status: result.status === 'success' ? 'completed' : 'failure',
          code: result.status === 'failure' ? result.code : result.status === 'question' ? 'PUBLICATION_ACTIVATION_ASKED' : null,
        });
        observe(work.work_id, 'in-boot-publication-ended', [result.status]);
      } finally {
        publisher.close();
      }
    };
    /** The refused HEADs an accepted commit does not contain, by Control's own comparison on origin; a comparison that does not conclude proves nothing. */
    const discardedBy = async (decision: GateDecision, refused: ReadonlySet<string>) => {
      const lost: string[] = [];
      const commit = decision.outcome === 'accepted' ? decision.commit : null;
      for (const head of commit ? refused : []) {
        if (head === commit) continue;
        const read = await readOrigin(work, execution.request.branch, head, execution.request.base).catch(() => null);
        const comparison = read?.kind === 'observed' ? read.comparison : null;
        if (!(comparison?.state === 'complete' && comparison.behindBy === 0)) lost.push(head);
      }
      return lost;
    };
    /** What one check leaves for the rest of the return of control: the lease (taken once) and the HEADs seen outside origin. */
    const carryCheck = (state: { lease: GateLease | null; refused: Set<string> }, checked: Awaited<ReturnType<typeof checkPreservation>>, facts: TipFacts) => {
      state.lease = gateLease(state.lease, checked.decision, checked.origin, facts);
      for (const head of unpublishedHeads(checked.observation)) state.refused.add(head);
    };
    /** The window of a refusal that only waits for GitHub, slept here; 1 when it was one (it gives its attempt back: it is not counted), else 0. */
    const waitedForGitHub = async (next: ReturnType<typeof gateNext>, decision: GateDecision, origin: OriginObservation | null) => {
      if (next !== 'wait') return 0;
      await wait(clock.sleep(gateWaitSeconds(decision, origin)! * 1000, activitySignal));
      return 1;
    };
    /**
     * The preservation gate before this Execution returns control with its boot about to end. Imposed by Control, not left to the prompt:
     * a refusal is returned to the Builder with its reason, in an activation of THIS Execution and boot (own invocation, no handoff, the
     * one push of HEAD to the Work branch: leased on the origin tip Control read when the HEAD is unpublished, else a fast-forward), and
     * the gate is checked again. An acceptance records the confirmed commit on the Work, and the refused HEADs it discarded. Three
     * refusals in a row, or an origin that moved away from the lease, return `lost` (no hold for the Operator; the caller ends the boot as
     * a loss, `endAsLoss`). The same function serves the planned swap and the substitute session.
     */
    const preservationGate = async (
      occasion: PreservationOccasion,
      /** Final review, should-fix 6 (V2-07): the session that returned control; a refusal is returned to IT. Updated to the session as each correction left it. */
      returned: { session: SessionRef | null } = { session: null },
    ): Promise<'accepted' | 'lost' | 'stale'> => {
      if (!environment || !boot) return 'stale';
      const branch = execution.request.branch;
      const remote = publicationRemote(work.repository.repository);
      let refusal: GateRefusal | null = null;
      // The origin tip Control read at the first unpublished HEAD (every correction of this return of control is leased on it, never
      // recaptured), and the HEADs refusals saw outside origin (an accepted commit that does not contain one of them discarded work).
      const gateState = { lease: null as GateLease | null, refused: new Set<string>() };
      let attempt = 1;
      for (; attempt <= gateRefusalLimit; attempt += 1) {
        checkStop();
        const checked: Awaited<ReturnType<typeof checkPreservation>> = await wait(
          checkPreservation(work, { environment, boot, branch, adapter: execution.adapter }, gateState.lease, true),
        );
        const { observation, decision } = checked;
        const discarded = await wait(discardedBy(decision, gateState.refused));
        // A lease on a tip that is not the Factory's own integrates it, never replaces it.
        carryCheck(gateState, checked, await tipFactsOfWork(checked.activity));
        const { lease } = gateState;
        if ((await recordGateCheck(session, work.work_id, executionId, { occasion, boot, branch, decision, lease, discarded })) === 'stale') return 'stale';
        await activity(decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused');
        observe(work.work_id, decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused', [
          decision.outcome === 'accepted' ? decision.commit : decision.code,
        ]);
        if (decision.outcome === 'accepted') return 'accepted';
        refusal = { code: decision.code, detail: decision.detail };
        // The third refusal, or a leased tip gone from origin, ends the boot as a loss; a workspace that could not even be observed is
        // nothing the Builder can correct (it is only asked again). An origin GitHub would not let Control read for a while is waited
        // out and read again: it is no refusal of the Builder's work, so it never counts toward the loss.
        const next = gateNext(attempt, observation, decision, checked.origin);
        if (next === 'end') break;
        if (next !== 'correct') {
          attempt -= await waitedForGitHub(next, decision, checked.origin);
          continue;
        }
        const invocationId = randomUUID();
        const grant = lifecycle?.current;
        if (!grant) {
          await recordGateCorrection(session, work.work_id, executionId, { invocationId, status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' });
          continue;
        }
        const fresh = await readWork(session, work.work_id);
        const prompt = gateCorrectionPrompt({
          occasion,
          refusal,
          attempt,
          branch,
          remote,
          push: gateCorrectionPush(branch, remote, lease),
          lease,
          pullRequest: Boolean(fresh?.pullRequest || fresh?.publication?.pullRequest || fresh?.execution?.inBootPublication),
        });
        // The invocation is recorded BEFORE the launch: an activation of this Execution is never unknown to the authority.
        if ((await recordGateCorrection(session, work.work_id, executionId, { invocationId })) === 'stale') return 'stale';
        // The refusal goes to the session that returned control when the Host preserved it; when that session cannot be continued
        // (none was returned, or the Host refuses the continuation) a fresh session gets the same self-contained instruction.
        // `gateNext` corrects only an observed workspace.
        const head = (observation as Extract<PreservationObservation, { status: 'observed' }>).head;
        const launch = (session: SessionRef | null) =>
          ports.workers.activate(
            {
              context: {
                workId: work.work_id,
                executionId,
                invocationId,
                role: 'builder',
                environmentRef: environment!,
                bootRef: boot!,
                phaseId: 'builder-preservation',
              },
              prompt,
              signal: activitySignal,
              ...ports.builder,
              ...(execution.request.policies.builderBudget ? { builderBudget: { ...execution.request.policies.builderBudget } } : {}),
              pushPolicy: correctionPushPolicy({ branch, head, remote, lease }),
              ...workingTicket(work, execution.request),
              ...(session ? { continuation: { session } } : {}),
            },
            { credential: grant.delivery },
          );
        let corrector: Handle;
        let continuing = returned.session;
        try {
          corrector = await launch(continuing).catch(error => {
            if (!continuing || interrupted() || stopping.signal.aborted || !sessionRefusal(codeOf(error, ''))) throw error;
            observe(work.work_id, 'preservation-correction-fresh-session', [codeOf(error, 'CONTINUATION_REFUSED')]);
            continuing = null;
            return launch(null);
          });
        } catch (error) {
          if (interrupted() || stopping.signal.aborted) throw error;
          await recordGateCorrection(session, work.work_id, executionId, {
            invocationId,
            status: 'not-started',
            code: codeOf(error, 'PRESERVATION_ACTIVATION_FAILED'),
          });
          continue;
        }
        await lifecycle!.attach(corrector.worker);
        try {
          await wait(corrector.started);
          await activity('preservation-correction-started');
          const result = await wait(lifecycle!.renewWhile(corrector.completed));
          await recordGateCorrection(session, work.work_id, executionId, {
            invocationId,
            status: result.status === 'success' ? 'completed' : result.status === 'boot-swap' ? 'failure' : result.status,
            code: result.status === 'failure' ? result.code : null,
          });
          // The correction is part of that session from here on (only when it was the one continued).
          if (continuing && result.status !== 'failure' && result.session) returned.session = continuedBy(continuing, result.session);
          // A session the Host could not continue is not tried again: the next refusal goes to a fresh one.
          else if (continuing && result.status === 'failure' && sessionRefusal(result.code)) returned.session = null;
        } finally {
          corrector.close();
        }
      }
      // Operator decision 7 of 2026-11-21 (amends V2-07): no hold for the Operator. The caller ends the boot now, as a loss.
      gateLoss = { occasion, refusal: refusal!, refusals: attempt };
      return 'lost';
    };
    /**
     * v2 ticket 13, Operator decision 7 (amends V2-07): the gate did not accept what the guest holds, so the loss path applies at once
     * instead of a block that waits for the Operator. The Execution ends as a failure under `code`, its boot is ended as a loss (the
     * credentials stay until the stop returned, so the sandbox's terminate hook may still push the loss marker, best effort), the loss is
     * recorded on the Work with the diagnostic of the last refusal, and the Slot is released: a substitute session then resumes from the
     * last push through the queue, on one operational recovery. The budget of recoveries and V2-14 remain the limits against loops.
     */
    const endAsLoss = async (code: string) => {
      timerStop.abort();
      const reason = gateLossReason(gateLoss!);
      if (boot) await recordEnvironmentEnd(session, work.work_id, executionId, boot, { reason, terminatedAt: null }).catch(() => {});
      // v2 ticket 09 (V2-13, V2-14): a planned swap that was open ends as lost, and the lost boot enters the Work's ledger.
      await noteBootEnd('loss', code);
      const ended = await recordEnd(session, work.work_id, executionId, 'failure', code, null, elapsed()).catch(() => ({ kind: 'stale' as const }));
      const stop = await stopOwnBoot('loss');
      await lifecycle?.withdraw('ended', { notifyWorker: false }).catch(() => {});
      if (boot && ended.kind === 'advanced')
        await recordLossOf(
          work,
          execution,
          { environment: environment ?? null, boot },
          { reason, terminatedAt: null },
          elapsed(),
          'preservation-gate-refused',
        ).catch(() => {});
      if (ended.kind === 'advanced')
        await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {});
      observe(work.work_id, stop?.cessationConfirmed && ended.kind === 'advanced' ? 'gate-loss-slot-released' : 'gate-loss-cessation-unconfirmed', [
        gateLoss!.refusal.code,
      ]);
    };
    // What a dropped tool channel left unconfirmed on this boot, recorded durably before the end and before the stop (idempotent). A report
    // that cannot be read is retried at the stop.
    const channelReport = async () =>
      environment && boot ? (await readChannelReport(work.work_id, executionId, environment, boot, execution.adapter)).report : null;
    /**
     * v2 ticket 09 (V2-13): the working Builder is told that the swap is due. Nothing is interrupted: its Host lets the call in flight
     * return and then ends the activation `boot-swap` with the session preserved. A delivery that fails changes nothing here: the boot
     * clock goes on to the interruption and, at the end of the boot, to the loss path.
     */
    const requestYield = async () => {
      if (!rotation.due || rotation.requested || !rotation.working) return;
      rotation.requested = true;
      const delivered = await ports.workers
        .deliver(rotation.working.worker, { kind: 'boot-swap' })
        .catch(() => ({ status: 'failure' as const, code: 'DELIVERY_UNCONFIRMED' }));
      observe(work.work_id, 'boot-swap-requested', [delivered.status === 'failure' ? delivered.code : delivered.status]);
      // Not delivered (the worker had not started yet, or its channel did not answer): asked again with half the margin left.
      if (delivered.status === 'failure') rotation.requested = false;
    };
    const setWorking = (working: typeof rotation.working) => {
      rotation.working = working;
      rotation.requested = false;
      if (working) void requestYield().catch(() => {});
    };
    /**
     * The clock of one boot, started when its start was requested: at the margin the swap becomes due; with half the margin left a call
     * that has not returned is interrupted by the sandbox; at the maximum duration the boot is over and whatever the gate did not accept
     * is lost (the loss path of the environment that ended, V2-13).
     */
    const armBootClock = () => {
      bootClock.abort();
      bootClock = new AbortController();
      Object.assign(rotation, { due: false, requested: false, interrupted: false });
      const signal = AbortSignal.any([bootClock.signal, stopping.signal, interrupt.signal]);
      const origin = bootMono;
      const until = async (offset: number) => {
        for (let left = offset - (clock.monotonic() - origin); left > 0 && !signal.aborted; left = offset - (clock.monotonic() - origin))
          await clock.sleep(left, signal);
      };
      void (async () => {
        await until(schedule.marginAtMs);
        if (signal.aborted) return;
        rotation.due = true;
        await requestYield();
        await until(schedule.interruptAtMs);
        if (signal.aborted) return;
        await requestYield();
        if (rotation.working && environment && boot && ports.sandbox.interruptCalls) {
          const result = await ports.sandbox
            .interruptCalls({ environment, boot, invocationId: rotation.working.invocationId })
            .catch(() => ({ status: 'unavailable' as const, code: 'INTERRUPTION_FAILED' }));
          // Only a call that was really cut is told to the session as interrupted.
          rotation.interrupted = result.status === 'interrupted' && result.calls > 0;
          observe(work.work_id, 'boot-swap-call-interrupted', [result.status === 'interrupted' ? String(result.calls) : result.code]);
        }
        await until(schedule.endAtMs);
        if (signal.aborted) return;
        environmentEnd = { reason: 'BOOT_DURATION_REACHED', terminatedAt: null };
        interruption.reason = 'environment-ended';
        interrupt.abort();
      })().catch(() => {});
    };
    // v2 ticket 10 (V2-15): the sandbox watches the environment (Control keeps no watchdog over silent work). Its confirmed cessation
    // interrupts the whole activity scope of this Execution: Builder, reviewers and the publication activation. One watch per boot.
    const watchEnvironment = () => {
      environmentWatch.abort();
      const watch = (environmentWatch = new AbortController());
      if (!environment || !boot) return;
      void ports.sandbox.awaitEnvironmentEnd({ environment, boot, signal: AbortSignal.any([watch.signal, stopping.signal]) }).then(
        observed => {
          if (!observed || watch.signal.aborted || interrupt.signal.aborted) return;
          environmentEnd = observed;
          interruption.reason = 'environment-ended';
          interrupt.abort();
        },
        () => {},
      );
    };
    /**
     * v2 ticket 09 (V2-14): one ended boot of this Work enters its ledger; the limit against loops is decided in that same commit. `loss`
     * reads the Work branch tip on `origin` itself (Control's own read); an ordinary end is never counted, so nothing is read for it.
     */
    const noteBootEnd = async (end: 'loss' | 'end', code: string = environmentEndedCode) => {
      if (!boot) return;
      const endTip: OriginObservation =
        end === 'end'
          ? { state: 'unknown', code: 'ORIGIN_NOT_READ' }
          : await readOrigin(work, execution.request.branch, undefined, execution.request.base).then(
              read => (read.kind === 'observed' ? read.branch : { state: 'unknown' as const, code: read.code }),
              () => ({ state: 'unknown' as const, code: 'ORIGIN_READ_FAILED' }),
            );
      if (end === 'loss') await endSwap(session, work.work_id, executionId, { status: 'lost', code }).catch(() => {});
      await recordBootEnd(
        session,
        work.work_id,
        { boot, executionId, begin: bootBegin, end, startTip: bootStartTip, endTip, at: new Date().toISOString() },
        execution.request.branch,
      ).catch(() => {});
    };
    const stopOwnBoot = async (reason: string) => {
      bootClock.abort();
      return environment && boot
        ? (await channelReport(),
          ports.sandbox
            .stop({ environment, boot, reason })
            .catch(() => ({ status: 'indeterminate' as const, cessationConfirmed: false as const, code: 'STOP_UNAVAILABLE' })))
        : undefined;
    };
    try {
      checkStop();
      // Ticket 50: an operator remedy accepted with a retry (recreate the divergent artifact seeds) is applied by THIS preparation only.
      const remedy = work.startRemedy ?? null;
      const pinned = await executionEnvironment(work, executionId, configured, execution.request.base);
      if (pinned === 'released') return;
      const environmentRetry = work.environmentRetry ?? null;
      const prepared = await ports.sandbox.prepare({
        workId: work.work_id,
        configuration: ports.configuration,
        checkout: {
          repository: work.repository.repository,
          repositoryId: work.repository.repositoryId,
          installationId: configured.installationId,
          base: execution.request.base,
          branch: execution.request.branch,
        },
        ...(remedy?.remedy === 'recreate-artifact-seed' ? { recreateSeeds: remedy.seeds } : {}),
        ...(pinned ? { environment: { ...pinned, repository: work.repository.repository, repositoryId: work.repository.repositoryId } } : {}),
        ...(environmentRetry ? { retryEnvironmentBase: true } : {}),
      });
      if (prepared.status !== 'success') {
        await refused('prepare', prepared);
        return;
      }
      environment = prepared.environment;
      const seeds = 'seeds' in prepared ? prepared.seeds : [];
      let pack = seeds.find(seed => seed.name.startsWith('factory/skill-pack/'));
      // v2 ticket 06 (V2-02/V2-08): without a host checkout the clone happens in the guest, from `origin`. Control names the commit from its
      // OWN read of `origin`: the Work branch tip when the branch exists, else the tip of the base. An unread origin starts nothing.
      // v2 ticket 13 (Operator decision 8): `rewritten` = the history changed and the remote is followed; `restarted` = the branch was gone and
      // the accepted answer restarts the Work from the base.
      let continuity:
        | Extract<OriginContinuity, { outcome: 'continuous' | 'unconfirmed' }>
        | { outcome: 'rewritten'; startCommit: string; confirmed: string; current: string }
        | { outcome: 'restarted'; startCommit: string; confirmed: string }
        | null = null;
      // v2 ticket 08 (V2-11): continuity is a fact of `origin`. With a commit the preservation gate confirmed, the Work branch tip must be
      // that commit or descend from it (whoever pushed on top of it); the boot then starts at the tip.
      const preserved = work.preservation ?? null;
      const origin = await readOrigin(
        work,
        execution.request.branch,
        preserved?.branch === execution.request.branch ? preserved.commit : undefined,
        execution.request.base,
      );
      if (origin.kind !== 'observed') {
        await releaseBeforeStart(session, work.work_id, executionId, [origin.code]);
        observe(work.work_id, 'released-before-start', [origin.code]);
        return;
      }
      // A checkout that starts from the base starts at the commit its declaration was read at.
      const startBase = pinned?.commit ?? origin.base;
      const read = originContinuity({ preserved, branch: execution.request.branch, origin: origin.branch, comparison: origin.comparison });
      // An ancestry that could not be read decides nothing: nothing starts and the Work returns to the queue (a safe read is repeated).
      if (read.outcome === 'unknown') {
        await releaseBeforeStart(session, work.work_id, executionId, [read.code]);
        observe(work.work_id, 'released-before-start', [read.code]);
        return;
      }
      // Operator decision 8 of 2026-11-21 (amends V2-11 on this profile; a sandbox with a persistent disk keeps MVP §10.1). Rewritten
      // history: the Factory follows the remote with a SUBSTITUTE session on one operational recovery, without a Question. Branch absent:
      // an ordinary Question (restart from the base, or end the Work) whose answer decides. Either is settled BEFORE any boot.
      if (read.outcome === 'divergent' && read.code === 'ORIGIN_HISTORY_REWRITTEN' && read.current) {
        const followed = await followRewrittenHistory(session, work.work_id, executionId, {
          branch: execution.request.branch,
          confirmed: read.confirmed,
          current: read.current,
        });
        if (followed !== 'followed') {
          observe(work.work_id, followed === 'requeued' ? 'origin-rewrite-requeued' : 'stale', [read.code]);
          return;
        }
        continuity = { outcome: 'rewritten', startCommit: read.current, confirmed: read.confirmed, current: read.current };
      } else if (read.outcome === 'divergent' && read.code === 'ORIGIN_BRANCH_ABSENT') {
        const settled = await settleBranchAbsent(session, work.work_id, executionId, {
          branch: execution.request.branch,
          confirmed: read.confirmed,
          base: execution.request.base,
        });
        if (settled.kind === 'asked') deps.questionRecorded?.();
        // "End the Work": the ordinary cancellation, by the answer (nothing of this Execution ever started).
        if (settled.kind === 'end')
          await acceptCancel(
            session,
            { request_id: `origin-branch-absent-${settled.questionId}`, operation: 'cancel', work_id: work.work_id, origin: 'local-cli' },
            { questionId: settled.questionId },
          ).catch(error => observe(work.work_id, 'origin-branch-absent-end-not-recorded', [codeOf(error, 'CANCEL_NOT_RECORDED')]));
        if (settled.kind !== 'restart') {
          observe(work.work_id, `origin-branch-absent-${settled.kind}`, [read.code]);
          return;
        }
        continuity = { outcome: 'restarted', startCommit: startBase, confirmed: read.confirmed };
      } else if (read.outcome === 'divergent') {
        // A confirmation of another branch name is nothing the Operator decided about: explicit block, as before.
        const nextStep =
          `The resumption context is insufficient (${read.code}): the Work branch ${execution.request.branch} on origin ` +
          `${read.current ? `is at ${read.current}, which does not continue` : 'does not continue'} ${read.confirmed}, the commit the Factory ` +
          'confirmed before the previous boot ended. No environment was started and no Builder was activated; nothing was written. The Factory asks on the ' +
          'Ticket whether to try again (`continue`) or end the Work (`end`).';
        await blockBeforeStart(session, work.work_id, executionId, 'RECOVERY_CONTEXT_INSUFFICIENT', nextStep);
        observe(work.work_id, 'recovery-context-insufficient', [read.code]);
        return;
      } else continuity = read;
      // The review base stays the commit the Work started from; a later Execution starts at whatever the Work branch holds on `origin`.
      // (`work` is the record read before this Execution was admitted: its `execution` is the previous one.) A Work restarted from the base
      // (decision 8) is reviewed against the base it restarted from, from then on.
      const before = [...(work.previousExecutions ?? []), ...(work.execution && work.execution.executionId !== executionId ? [work.execution] : [])];
      const firstBase = continuity.outcome === 'restarted' ? startBase : startedBase(before);
      const { move, baseCommit } = await trunkMoveOf(work, execution, before, continuity, firstBase ?? startBase);
      const checkout = { baseCommit, branch: execution.request.branch, path: guestCheckoutPath, reused: false };
      const clone = {
        repository: work.repository.repository,
        installationId: configured.installationId,
        commit: continuity.startCommit ?? startBase,
        branch: execution.request.branch,
      };
      const originAtStart: OriginObservation = origin.branch;
      if (
        (
          await recordPhase(
            session,
            work.work_id,
            executionId,
            'reserved',
            'prepared',
            'execution-prepared',
            current => {
              current.dispatch.environment = prepared.environment;
              current.origin = { atStart: originAtStart, startCommit: clone.commit };
              current.request.baseCommit = checkout.baseCommit;
              current.request.checkout = checkout.path;
              current.request.skillPack = pack ? { name: pack.name, manifestSha256: pack.manifestSha256 } : null;
              // Ticket 44: what this environment was created from (declaration hash + resolved manifest), recorded with the Execution.
              if ('base' in prepared && prepared.base) current.request.environment = prepared.base;
            },
            current => {
              noteTrunkMove(current, executionId, move);
              if ('base' in prepared && prepared.base)
                current.history.push({
                  at: new Date().toISOString(),
                  event: 'environment-evaluated',
                  origin: 'controller-dispatch',
                  detail: `environment-base:${prepared.base.base}:${prepared.base.declarationSha256}:${prepared.base.manifestSha256}:${prepared.base.reused ? 'reused' : 'created'}`,
                });
              if (environmentRetry && current.environmentRetry?.request_id === environmentRetry.request_id) current.environmentRetry = null;
              if (!remedy || current.startRemedy?.request_id !== remedy.request_id) return;
              const replaced = seeds.filter(seed => seed.replaced).map(seed => `${seed.name}->${seed.replaced}`);
              current.history.push({
                at: new Date().toISOString(),
                event: 'start-remedy-applied',
                origin: 'controller-recovery',
                executionId,
                detail: `${remedy.request_id}:${remedy.remedy}:${replaced.length ? replaced.join(',') : 'no divergent copy found'}`.slice(0, 512),
              });
              current.startRemedy = null;
            },
          )
        ).kind !== 'advanced'
      ) {
        observe(work.work_id, 'stale');
        return;
      }
      phase = 'start';
      checkStop();
      startRequested = true;
      const pass = passes.get(work.work_id);
      bootMono = clock.monotonic();
      bootStartTip = originAtStart;
      bootStartCommit = clone.commit;
      const started = await ports.sandbox.start({
        environment,
        configuration: ports.configuration,
        ...(pass ? { pass } : {}),
        checkout: clone,
      });
      if (started.status !== 'success') {
        await refused('start', started);
        return;
      }
      boot = started.boot;
      watchEnvironment();
      // v2 ticket 09 (V2-12): the boot's own clock starts with it.
      armBootClock();
      // v2 ticket 06: a boot without a persistent disk starts empty; the skill pack is the one written into THIS boot.
      const bootPack = started.seeds?.find(seed => seed.name.startsWith('factory/skill-pack/'));
      if (!pack && bootPack) pack = bootPack;
      if (
        (
          await recordPhase(session, work.work_id, executionId, 'prepared', 'booted', 'execution-booted', current => {
            current.dispatch.boot = started.boot;
            if (bootPack) current.request.skillPack = { name: bootPack.name, manifestSha256: bootPack.manifestSha256 };
          })
        ).kind !== 'advanced'
      ) {
        observe(work.work_id, 'stale');
        return;
      }
      // Revalidation immediately before activation: authorization and a FRESH dependency evaluation of THIS attempt.
      phase = 'revalidate';
      checkStop();
      const authorization = await revalidateAuthorization(work);
      const { attemptId, evaluation } = await freshEvaluation(work);
      const refuse = async (reasons: string[]) => {
        const stop = await stopOwnBoot('activation revalidation refused');
        if (stop?.cessationConfirmed) await releaseBeforeStart(session, work.work_id, executionId, reasons);
        else
          await hold(
            'ACTIVATION_REFUSED_CESSATION_UNCONFIRMED',
            `Refused before activation (${reasons.join(', ')}) but the boot cessation is not confirmed; Slot kept.`,
          );
        observe(work.work_id, 'released-before-start', reasons);
      };
      if (!authorization.ok) {
        await refuse(authorization.reasons);
        return;
      }
      // Cheap pre-check so no credential is issued for a refused activation; the commit below re-checks the same facts.
      if (!startable(evaluation)) {
        await refuse([`DEPENDENCIES_${evaluation.conclusion.toUpperCase()}`]);
        return;
      }
      if (await deps.paused()) {
        await refuse(['GLOBAL_PAUSE']);
        return;
      }
      // The first prompt and, for a resumption, the continue/replace decision are planned BEFORE any credential is issued.
      // v2 ticket 08 (V2-11, decision 3D): THE seam of the notice. The first activation in a boot different from the last one a Builder
      // session of this Work saw starts with the fixed text; tickets 09 (planned swap) and 13 (substitute) ask the same question.
      // `work` is the record read before this Execution was admitted: its `execution` is still the previous one.
      const lastSeen = lastSessionBoot([
        ...(work.previousExecutions ?? []),
        ...(work.execution && work.execution.executionId !== executionId ? [work.execution] : []),
        execution,
      ]);
      const artifactsLost = (started.artifacts?.lost.length ?? 0) > 0;
      const confirmedBefore = continuity && continuity.outcome !== 'unconfirmed' ? continuity.confirmed : null;
      const noticed =
        clone && continuity && bootNoticeDue({ lastSeen, boot })
          ? {
              record: {
                boot: boot as string,
                previousBoot: lastSeen!,
                startCommit: clone.commit,
                confirmed: confirmedBefore,
                commits: continuity.outcome === 'continuous' ? continuity.commits.length : 0,
                restored: [...(started.artifacts?.restored ?? [])],
                lost: artifactsLost,
                ...(continuity.outcome === 'rewritten' || continuity.outcome === 'restarted' ? { origin: continuity.outcome } : {}),
              },
              context: recreatedContext(
                newBootNotice({
                  branch: clone.branch,
                  checkout: checkout.path,
                  startCommit: clone.commit,
                  confirmed: confirmedBefore,
                  commits: continuity.outcome === 'continuous' ? continuity.commits : [],
                  truncated: continuity.outcome === 'continuous' && continuity.truncated,
                  checkpoint: startsFromCheckpoint(work.preservation, clone.commit),
                  artifacts: { restored: started.artifacts?.restored ?? [], lost: artifactsLost },
                  ...(continuity.outcome === 'rewritten'
                    ? { origin: { kind: 'rewritten' as const, confirmed: continuity.confirmed, current: continuity.current } }
                    : continuity.outcome === 'restarted'
                      ? { origin: { kind: 'restarted' as const, confirmed: continuity.confirmed, base: execution.request.base } }
                      : {}),
                }),
              ),
            }
          : null;
      const plan = await activationPlan(
        work,
        execution,
        {
          checkout,
          trunkMove: move,
          ...(clone && continuity
            ? { recreated: { continuity: continuity.outcome, notice: noticed?.context ?? null, environment, startCommit: clone.commit, artifactsLost } }
            : {}),
        },
        pack ? { name: pack.name, manifestSha256: pack.manifestSha256 } : null,
      );
      if (plan.kind === 'refused') {
        await refuse(plan.reasons);
        return;
      }
      if (plan.kind === 'insufficient') {
        // Spec §5.5/§6.1: insufficient recovery context blocks explicitly (before any credential), never a `continue`/recovery without context.
        const stop = await stopOwnBoot('recovery context insufficient');
        const nextStep = `The resumption context is insufficient (${plan.reasons.join(', ')}); no Builder was activated. The Factory asks on the Ticket whether to try again after the Ticket is shortened (\`continue\`) or end the Work (\`end\`).`;
        const code = plan.reasons.some(reason => reason.includes('TOO_LARGE')) ? 'PROMPT_TOO_LARGE' : 'RECOVERY_CONTEXT_INSUFFICIENT';
        if (stop?.cessationConfirmed) await blockBeforeStart(session, work.work_id, executionId, code, nextStep);
        // Still a proven non-start (refused before any credential or worker request): the reservation is released; the Slot is kept.
        else await hold(`${code}_CESSATION_UNCONFIRMED`, nextStep, true);
        observe(work.work_id, 'recovery-context-insufficient', plan.reasons);
        return;
      }
      const { prompt, resume } = plan;
      // Ticket 25: cancelled (or delivered) meanwhile: refused BEFORE any credential is issued (the commit below re-checks it anyway).
      if (interrupted() || (await readWork(session, work.work_id))?.result !== 'open') {
        await refuse(['WORK_NOT_OPEN']);
        return;
      }
      phase = 'credential';
      checkStop();
      // Durable issuance intent BEFORE the call: an issued token is never unknown to the authority.
      if ((await recordIssuance(session, work.work_id, executionId, { requestedAt: new Date().toISOString(), outcome: 'requested' })) !== 'recorded') {
        observe(work.work_id, 'stale');
        return;
      }
      let grant;
      // Ticket 14: the purpose is Control's, fixed by the activity (publication activations only); never chosen by the model.
      const context = {
        workId: work.work_id,
        executionId,
        repository: { repository: configured.repository, installationId: configured.installationId, workflows: false },
        purpose: purposeOf(execution),
      };
      // Registered BEFORE issuing: a concurrent withdrawal sees the issuance in flight and revokes its grant.
      lifecycle = credentialLifecycle({
        session,
        ports,
        work_id: work.work_id,
        executionId,
        stopping: stopping.signal,
        context,
        repositoryConfigured: () =>
          deps.access.repositories.some(
            scope => scope.repository.toLowerCase() === configured.repository.toLowerCase() && scope.installationId === configured.installationId,
          ),
      });
      lifecycles.set(work.work_id, lifecycle);
      liveExecutions.add(executionId);
      try {
        grant = await lifecycle.issueInitial();
      } catch (error) {
        const code = error instanceof Error && /^[A-Z_]{1,64}$/.test(error.message) ? error.message : 'CREDENTIAL_ISSUANCE_FAILED';
        await recordIssuance(session, work.work_id, executionId, {
          outcome: (error as { outcome?: string }).outcome === 'known-rejected' ? 'failed' : 'unknown',
          code,
        });
        throw error;
      }
      await recordIssuance(session, work.work_id, executionId, { outcome: 'issued', metadata: grant.metadata });
      const revoke = () => lifecycle!.withdraw('refused', { notifyWorker: false });
      // Withdrawn while issuing or before activation: the Builder is never activated with that grant; the own boot is stopped and held.
      const withdrawnBeforeActivation = async () => {
        // Ticket 25: a cancellation before activation is a proven non-start; the Slot is released once the own boot cessation is confirmed.
        if (interrupted() && interruption.reason === 'cancelled') {
          await refuse(['WORK_CANCELLED']);
          return;
        }
        await stopOwnBoot('credentials withdrawn before activation');
        await hold(
          'ACTIVATION_CREDENTIALS_WITHDRAWN',
          'The activity credentials were withdrawn before activation; the Builder was not activated. No charge was consumed; the Slot is kept (ticket 26).',
          true,
        );
      };
      if (lifecycle.withdrawn) {
        await withdrawnBeforeActivation();
        return;
      }
      // Ticket 13: round numbers continue the earlier Executions of this Work (their /artifacts/review/r<N> directories are preserved; without a
      // persistent disk they are not sent back to a new boot, decision 3D, and the numbering still never reuses a round).
      const earlier = [...(work.previousExecutions ?? []), ...(work.execution && work.execution.executionId !== executionId ? [work.execution] : [])];
      let firstRound = 1 + Math.max(0, ...earlier.flatMap(item => item.review?.rounds ?? []).map(item => item.round));
      // Real run R-CAND v2: a continuation after a Question may treat the findings its predecessor delivered (its session holds them); its handoff
      // must know them (otherwise HANDOFF_TREATMENT_UNKNOWN_FINDING refuses every treatment of the earlier round).
      const delivered = inheritedFindings(inheritedRounds(execution, earlier));
      const promptSha256 = createHash('sha256').update(prompt).digest('hex');
      const confirmed = await confirmActivation(
        session,
        work.work_id,
        executionId,
        attemptId,
        grant.metadata,
        promptSha256,
        plan.decision,
        noticed?.record ?? null,
      );
      if (confirmed.kind === 'refused') {
        await revoke();
        await refuse(confirmed.reasons);
        return;
      }
      if (confirmed.kind === 'stale') {
        await revoke();
        observe(work.work_id, 'stale');
        return;
      }
      phase = 'activate';
      checkStop(); // owner stop: the catch below withdraws and attempts revocation
      if (lifecycle.withdrawn) {
        await withdrawnBeforeActivation();
        return;
      }
      // ask_user: the ACK is sent only after the durable commit of Question + impediment + publication intent (spec §5.5).
      // A question can only follow the start: wait until THIS process committed "Confirmar início" (message order is not commit order).
      let startCommitted!: (confirmed: boolean) => void;
      const startConfirmed = new Promise<boolean>(resolve => {
        startCommitted = resolve;
      });
      const onQuestion = async (request: WorkerQuestion) => {
        if (!(await untilStopped(startConfirmed))) return { status: 'refused' as const, code: 'START_NOT_CONFIRMED' };
        const outcome = await registerQuestion(session, {
          work_id: work.work_id,
          executionId,
          invocationId: execution.invocationId,
          request,
          from: 'worker-notification',
        });
        if (outcome.kind === 'refused') return { status: 'refused' as const, code: outcome.code };
        await activity('question-recorded');
        deps.questionRecorded?.();
        // The activity now waits for an external answer: its credentials are withdrawn (no renewal) and revoked, independently of the ACK.
        // On a sandbox that starts from the branch the grant stays until the preservation gate accepted (a refusal returns to the Builder, which
        // publishes with it); it is withdrawn when the Execution ends or is held.
        return { status: 'recorded' as const };
      };
      // The Host policies of the Builder activation that does the work, and of the one that continues it after a planned swap.
      // ADR 0011: on a sandbox that starts from the branch the working Builder may publish work in progress
      // at ANY time, with its one push (HEAD to the Work branch, no force); the head named here is unused by that policy. On
      // the MVP sandbox a working Builder gets no push policy.
      const wipPolicy = !execution.request.publication
        ? {
            pushPolicy: {
              branch: execution.request.branch,
              head: checkout.baseCommit,
              expected: null,
              remote: publicationRemote(work.repository.repository),
              wip: true as const,
            },
          }
        : {};
      const builderPolicies = {
        ...(execution.request.publication ? publishOnly(ports.builder) : ports.builder),
        ...wipPolicy,
        // Ticket 48: the repository's Builder budget adjustment recorded with this Execution's policies.
        ...(execution.request.policies.builderBudget ? { builderBudget: { ...execution.request.policies.builderBudget } } : {}),
        // The repository's active MCP Profiles: for the Builder that does the work, never for the activation that publishes.
        ...workingMcp(execution.request),
        ...workingTicket(work, execution.request),
        // Ticket 21 review: the exact leased push Control derived; any other push form is refused by the Builder Host.
        ...(execution.request.publication
          ? {
              pushPolicy: {
                branch: execution.request.publication.branch,
                head: execution.request.publication.head,
                remote: publicationRemote(work.repository.repository),
                expected: execution.request.publication.expectedRemote.state === 'present' ? execution.request.publication.expectedRemote.sha : null,
              },
            }
          : {}),
      };
      // Publish-only (review HIGH 1): no handoff for a publication activation; its Builder can never open a review round.
      // Ticket 22: a repair that updates the branch onto the current base is reviewed against THAT base tip (never the stale prepared base).
      const preserve = preservedTip(execution.request);
      const handoffPolicy = (first: number, findings: typeof delivered) =>
        ports.reviews && !execution.request.publication
          ? {
              handoff: {
                baseCommit:
                  (execution.request.repair && updateTarget(execution.request.repair.reasons, execution.request.repair.baseTip)?.tip) || checkout.baseCommit,
                ...(ports.reviews.rounds ? { rounds: { first, max: ports.reviews.rounds.max, ...(findings.length ? { delivered: findings } : {}) } } : {}),
                // Every capture of a reconciliation Execution checks that the authorized remote tip is still an ancestor of HEAD;
                // so does every capture of a repair over a commit someone else pushed (the repair merges the base, never rewrites it).
                ...(preserve ? { preserve } : {}),
              },
            }
          : {};
      const launchBuilder = (text: string, continuation: SessionRef | null) =>
        ports.workers.activate(
          {
            context: {
              workId: work.work_id,
              executionId,
              invocationId: execution.invocationId,
              role: 'builder',
              environmentRef: environment!,
              bootRef: boot!,
              phaseId: execution.request.publication
                ? 'builder-publication'
                : execution.request.reconciliation && resume?.reason !== 'QUESTION_ANSWERED'
                  ? 'builder-reconciliation'
                  : continuation
                    ? 'builder-continuation'
                    : resume || execution.interruption
                      ? 'builder-recovery'
                      : 'builder-initial',
            },
            prompt: text,
            signal: activitySignal,
            ...builderPolicies,
            ...handoffPolicy(firstRound, delivered),
            ...(continuation ? { continuation: { session: continuation } } : {}),
          },
          { credential: grant.delivery },
          { question: onQuestion },
        );
      // A recovery whose preserved session the Workers refuse starts a new session with the recovery instruction, and records the refusal.
      let handle = await launchBuilder(prompt, plan.continuation).catch(async error => {
        const fallback = plan.fallback;
        if (!fallback || interrupted() || stopping.signal.aborted || !sessionRefusal(codeOf(error, ''))) throw error;
        const code = codeOf(error, 'SESSION_RESUMPTION_REFUSED');
        const sha256 = createHash('sha256').update(fallback.prompt).digest('hex');
        if ((await recordResumptionRefused(session, work.work_id, executionId, { ...fallback.decision, reason: code }, sha256)).kind !== 'advanced')
          throw error;
        observe(work.work_id, 'recovery-session-refused', [code]);
        return launchBuilder(fallback.prompt, null);
      });
      /**
       * v2 ticket 09 (V2-10, V2-13, V2-14): the planned swap of this Execution's boot. The working session yielded; the swap notice is its
       * OWN activation of that same session, in the boot that is about to end (publish the work in progress); the preservation gate must
       * accept; the cessation of the old boot must be confirmed; ONLY THEN is the new boot started (never two boots of one Work), at the
       * tip of the Work branch on `origin`, and the same session continues in it after the fixed new-boot notice. Work, Execution, Slot,
       * timeout clock and budget charge are untouched; nothing is admitted and no operational recovery is consumed.
       */
      const plannedSwap = async (
        yielded: Extract<WorkerCompletion, { status: 'boot-swap' }>,
      ): Promise<{ kind: 'return' } | { kind: 'continued'; handle: Handle; firstRound: number }> => {
        const oldBoot = boot!,
          own = environment!;
        const branch = execution.request.branch;
        const remote = publicationRemote(work.repository.repository);
        const callInterrupted = rotation.interrupted;
        if (
          (await beginSwap(session, work.work_id, executionId, {
            fromBoot: oldBoot,
            yieldedInvocationId: execution.invocationId,
            interrupted: callInterrupted,
          })) === 'stale'
        ) {
          observe(work.work_id, 'stale');
          return { kind: 'return' };
        }
        await activity('boot-swap-due');
        observe(work.work_id, 'boot-swap-due', callInterrupted ? ['CALL_INTERRUPTED'] : []);
        let continued = yielded.session ?? null;
        // The swap notice goes to the session that is doing the work (continued, in the old boot). Without its preserved session the
        // gate still decides, and its refusals go to the preservation session of ticket 07.
        if (continued) {
          const invocationId = randomUUID();
          const credential = lifecycle?.current;
          const fresh = await readWork(session, work.work_id);
          const prompt = swapNoticePrompt({
            branch,
            push: gateCorrectionPush(branch, remote),
            secondsLeft: Math.max(0, (schedule.endAtMs - (clock.monotonic() - bootMono)) / 1000),
            interrupted: callInterrupted,
            pullRequest: Boolean(fresh?.pullRequest || fresh?.publication?.pullRequest || fresh?.execution?.inBootPublication),
          });
          if (!credential) await recordSwapNotice(session, work.work_id, executionId, { invocationId, status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' });
          // The invocation is recorded BEFORE the launch: an activation of this Execution is never unknown to the authority.
          else if ((await recordSwapNotice(session, work.work_id, executionId, { invocationId })) === 'stale') {
            observe(work.work_id, 'stale');
            return { kind: 'return' };
          } else {
            checkStop();
            let notifier: Handle | null = null;
            try {
              notifier = await ports.workers.activate(
                {
                  context: {
                    workId: work.work_id,
                    executionId,
                    invocationId,
                    role: 'builder',
                    environmentRef: own,
                    bootRef: oldBoot,
                    phaseId: 'builder-swap-notice',
                  },
                  prompt,
                  signal: activitySignal,
                  ...ports.builder,
                  ...(execution.request.policies.builderBudget ? { builderBudget: { ...execution.request.policies.builderBudget } } : {}),
                  pushPolicy: { branch, head: checkout.baseCommit, expected: null, remote, wip: true },
                  ...workingTicket(work, execution.request),
                  continuation: { session: continued },
                },
                { credential: credential.delivery },
              );
            } catch (error) {
              if (interrupted() || stopping.signal.aborted) throw error;
              await recordSwapNotice(session, work.work_id, executionId, {
                invocationId,
                status: 'not-started',
                code: codeOf(error, 'SWAP_NOTICE_ACTIVATION_FAILED'),
              });
            }
            if (notifier) {
              await lifecycle!.attach(notifier.worker);
              try {
                await wait(notifier.started);
                await activity('boot-swap-notice-started');
                const result = await wait(lifecycle!.renewWhile(notifier.completed));
                await recordSwapNotice(session, work.work_id, executionId, {
                  invocationId,
                  status: result.status === 'success' ? 'completed' : result.status === 'question' ? 'question' : 'failure',
                  code: result.status === 'failure' ? result.code : result.status === 'boot-swap' ? 'SWAP_NOTICE_YIELDED' : null,
                });
                // The notice is part of the session from here on; a notice that failed leaves the session as the work left it.
                if (result.status !== 'failure' && result.session) continued = continuedBy(continued, result.session);
              } finally {
                notifier.close();
              }
            }
          }
        }
        const swapping = { session: continued };
        const gate = await preservationGate('planned-swap', swapping);
        continued = swapping.session;
        // V2-13 with Operator decision 7: the gate did not accept, so the loss path applies at once (the boot is ended as a loss, the loss
        // is recorded on the Work and a substitute session resumes from the last push through the queue).
        if (gate === 'lost') {
          await endAsLoss(gateRefusedCode);
          return { kind: 'return' };
        }
        const preserved = gate === 'accepted' ? ((await readWork(session, work.work_id))?.preservation ?? null) : null;
        if (!preserved) {
          await endSwap(session, work.work_id, executionId, { status: 'held', code: gate === 'stale' ? 'STALE' : 'PRESERVATION_NOT_RECORDED' }).catch(() => {});
          return { kind: 'return' };
        }
        // Cessation confirmed BEFORE anything else starts: never two boots of one Work at the same time.
        environmentWatch.abort();
        const stop = await lifecycle!.renewWhile(stopOwnBoot('planned-swap'));
        if (!stop?.cessationConfirmed) {
          await endSwap(session, work.work_id, executionId, { status: 'held', code: 'BOOT_SWAP_CESSATION_UNCONFIRMED' }).catch(() => {});
          await hold(
            'BOOT_SWAP_CESSATION_UNCONFIRMED',
            'The preservation gate accepted, but the cessation of the boot being replaced is not confirmed: no new boot was started ' +
              '(never two boots of one Work at once). The Slot is kept; the next controller boot reconciles it (ticket 26).',
          );
          return { kind: 'return' };
        }
        bootCeased = true;
        // The Execution ends here instead of continuing: its old boot ceased, so the Slot is released at once.
        const endWithoutBoot = async (status: 'blocked' | 'failed', code: string, detail = code) => {
          timerStop.abort();
          await endSwap(session, work.work_id, executionId, { status, code: detail }).catch(() => {});
          await recordEnd(session, work.work_id, executionId, 'failure', code, null, elapsed(), continued);
          endCode = code;
          await lifecycle!.withdraw('ended', { notifyWorker: false });
          await releaseAfterCessation(session, work.work_id, executionId, 'confirmed');
          observe(work.work_id, `boot-swap-${status}`, [detail]);
          return { kind: 'return' as const };
        };
        // V2-14: two boots in a row that published nothing block the Work instead of a third boot (decided in the ledger's commit).
        const ended = await recordBootEnd(
          session,
          work.work_id,
          {
            boot: oldBoot,
            executionId,
            begin: bootBegin,
            end: 'planned-swap',
            startTip: bootStartTip,
            endTip: { state: 'present', sha: preserved.commit },
            at: new Date().toISOString(),
          },
          branch,
        );
        if (ended !== 'stale' && ended.outcome === 'blocked') return endWithoutBoot('blocked', noProgressCode);
        // Without the preserved session there is nothing to continue: the work is on origin, and a substitute resumes it through the queue.
        if (!continued) return endWithoutBoot('failed', 'BOOT_SWAP_SESSION_NOT_PRESERVED');
        // V2-11: continuity is a fact of `origin`; the new boot starts at the tip (the confirmed commit, or whatever descends from it).
        const origin = await readOrigin(work, branch, preserved.commit);
        const read =
          origin.kind === 'observed'
            ? originContinuity({ preserved, branch, origin: origin.branch, comparison: origin.comparison })
            : { outcome: 'unknown' as const, code: origin.code };
        // Not continuous (or unread): the next Execution's own read of origin decides it (ticket 08), as after any interruption.
        if (origin.kind !== 'observed' || read.outcome !== 'continuous')
          return endWithoutBoot(
            'failed',
            'BOOT_SWAP_ORIGIN_NOT_CONTINUOUS',
            `BOOT_SWAP_ORIGIN_NOT_CONTINUOUS:${read.outcome === 'continuous' ? 'UNREAD' : 'code' in read ? read.code : read.outcome}`,
          );
        // Operator decision 5, extended to the swap (final review, should-fix 5): a refusal of the service for capacity started nothing and
        // the work is on `origin`, so the Execution waits (15 s, 60 s, then 300 s repeated) and tries again by itself: no impediment and no
        // operational recovery. The Execution's own timeout still applies to the wait; an interruption ends it at once.
        let next: Awaited<ReturnType<ExecutionPorts['sandbox']['start']>>;
        for (let attempt = 0; ; attempt += 1) {
          checkStop();
          bootMono = clock.monotonic();
          next = await lifecycle!.renewWhile(
            ports.sandbox.start({
              environment: own,
              configuration: ports.configuration,
              ...(pass ? { pass } : {}),
              checkout: { repository: work.repository.repository, installationId: configured.installationId, commit: read.startCommit, branch },
              reason: 'planned-swap',
            }),
          );
          if (next.status !== 'failure' || !isBootCapacityRefusal(`START_${next.code}`)) break;
          const waitSeconds = bootCapacityWait(attempt);
          if (
            (await recordSwapStartWait(session, work.work_id, executionId, {
              code: `START_${next.code}`,
              detail: next.detail ?? null,
              attempt,
              waitSeconds,
            })) === 'stale'
          ) {
            observe(work.work_id, 'stale');
            return { kind: 'return' };
          }
          observe(work.work_id, 'boot-swap-capacity-wait', [`START_${next.code}`, String(waitSeconds)]);
          await wait(lifecycle!.renewWhile(clock.sleep(waitSeconds * 1000, activitySignal)));
        }
        // A definitive refusal started nothing: the Execution ends and comes back through the queue. An indeterminate one may have.
        if (next.status === 'failure') return endWithoutBoot('failed', 'BOOT_SWAP_START_REFUSED', `BOOT_SWAP_START_REFUSED:${next.code}`);
        if (next.status !== 'success') {
          await endSwap(session, work.work_id, executionId, { status: 'held', code: `BOOT_SWAP_START_${next.code}` }).catch(() => {});
          await hold(
            `BOOT_SWAP_START_${next.code}`,
            'The boot that replaces the swapped one did not become operational and its state is not known; no automatic retry. Observe/stop the environment explicitly.',
            false,
            next.detail,
          );
          return { kind: 'return' };
        }
        boot = next.boot;
        bootCeased = false;
        bootBegin = 'planned-swap';
        bootStartTip = origin.branch;
        bootStartCommit = read.startCommit;
        watchEnvironment();
        armBootClock();
        const abandon = async () => {
          observe(work.work_id, 'stale');
          await stopOwnBoot('boot swap abandoned');
          return { kind: 'return' as const };
        };
        if ((await completeSwap(session, work.work_id, executionId, { fromBoot: oldBoot, toBoot: next.boot, commit: preserved.commit })) === 'stale')
          return abandon();
        // Interrupted while the boot started (timeout, cancellation, delivery): the ordinary interruption stops this new boot.
        if (interrupted()) throw new Error('EXECUTION_TIMEOUT');
        // V2-11: the same session continues, starting with the fixed notice of the new boot (it is the first activation it sees there).
        const due = bootNoticeDue({ lastSeen: oldBoot, boot: next.boot });
        const artifacts = { restored: [...(next.artifacts?.restored ?? [])], lost: (next.artifacts?.lost.length ?? 0) > 0 };
        const notice = newBootNotice({
          branch,
          checkout: checkout.path,
          startCommit: read.startCommit,
          confirmed: read.confirmed,
          commits: read.commits,
          truncated: read.truncated,
          artifacts,
        });
        const prompt = `${due ? `${notice}\n\n` : ''}${swapContinuationPrompt({ interrupted: callInterrupted })}`;
        // Review rounds go on after the ones this Execution already used; the session holds the findings delivered so far.
        const shown = (await readWork(session, work.work_id))?.execution;
        const first = 1 + Math.max(0, ...[...earlier, ...(shown ? [shown] : [])].flatMap(item => item.review?.rounds ?? []).map(item => item.round));
        const findings = findingsOf([
          ...roundsInherited(execution, earlier),
          ...(shown?.review?.rounds ?? []).filter(round => (round.kind ?? 'review') === 'review' && round.delivery?.outcome === 'delivered'),
        ]);
        const credential = lifecycle?.current;
        if (!credential) throw new Error('CREDENTIALS_WITHDRAWN');
        const invocationId = randomUUID();
        if (
          (await recordSwapContinuation(session, work.work_id, executionId, {
            boot: next.boot,
            invocationId,
            bootNotice: due
              ? {
                  boot: next.boot,
                  previousBoot: oldBoot,
                  startCommit: read.startCommit,
                  confirmed: read.confirmed,
                  commits: read.commits.length,
                  restored: artifacts.restored,
                  lost: artifacts.lost,
                }
              : null,
          })) === 'stale'
        )
          return abandon();
        // The Builder invocation of this Execution is now the one that continues the session (Questions and receipts are correlated with it).
        execution.invocationId = invocationId;
        checkStop();
        const successor = await ports.workers.activate(
          {
            context: {
              workId: work.work_id,
              executionId,
              invocationId,
              role: 'builder',
              environmentRef: own,
              bootRef: next.boot,
              phaseId: 'builder-continuation',
            },
            prompt,
            signal: activitySignal,
            ...builderPolicies,
            ...handoffPolicy(first, findings),
            continuation: { session: continued },
          },
          { credential: credential.delivery },
          { question: onQuestion },
        );
        await lifecycle!.attach(successor.worker);
        try {
          await wait(successor.started);
        } catch (error) {
          successor.close();
          throw error;
        }
        await activity('boot-swap-continued');
        observe(work.work_id, 'boot-swapped', [next.boot]);
        return { kind: 'continued', handle: successor, firstRound: first };
      };
      activated = true;
      await lifecycle.attach(handle.worker);
      try {
        phase = 'started';
        const start = await untilStopped(handle.started);
        // The local monotonic clock of this Execution starts with the start receipt observation (never another process's origin).
        const startMark = clock.monotonic();
        let consumed: Awaited<ReturnType<typeof confirmStart>> | undefined;
        try {
          consumed = await confirmStart(
            session,
            work.work_id,
            executionId,
            { ...start.receipt, ...start.invocation, harness: start.harness, profile: start.profile },
            deps.controllerRunId ?? null,
          );
        } finally {
          startCommitted(consumed === 'confirmed');
        }
        if (consumed !== 'confirmed') {
          await hold(`START_RECEIPT_${consumed.toUpperCase().replaceAll('-', '_')}`, 'Start receipt was not consumable for this Execution.');
          return;
        }
        startMono = startMark;
        startedAt.set(executionId, startMark);
        armTimeout(execution.timing?.timeoutSeconds ?? null);
        observe(work.work_id, 'started');
        // v2 ticket 09 (V2-10, V2-13): the Builder activation that does the work, once per boot of this Execution. On a sandbox that
        // declares a boot duration it may end `boot-swap` (it yielded at a call boundary): the swap then continues the SAME session in a
        // new boot and the loop goes round. Everywhere else it runs exactly once.
        let completed: Exclude<WorkerCompletion, { status: 'boot-swap' }>;
        let mcpCalls: Record<string, number> | undefined;
        let overage: true | undefined;
        for (;;) {
          setWorking({ worker: handle.worker, invocationId: execution.invocationId });
          if (ports.reviews && handle.handoffs) {
            phase = 'review';
            const handoffs = handle.handoffs,
              working = handle,
              first = firstRound;
            // The grant keeps its time-based renewal while the Builder is suspended for review (tools stay refused by its Host);
            // reviewers never receive it.
            const reviewed = (reviewTask = (async () => {
              for (let event = await wait(handoffs.next()); event; event = await wait(handoffs.next())) {
                if (
                  !(await reviewRound(
                    work,
                    execution,
                    environment,
                    boot,
                    working,
                    event,
                    (code, nextStep, quota) => hold(code, nextStep, false, undefined, quota),
                    { wait, signal: activitySignal, interrupted, activity },
                    first,
                  ))
                )
                  return false;
              }
              return true;
            })());
            if (!(await wait(lifecycle.renewWhile(reviewed)))) {
              // A reviewer stop (REVIEWER_RETRY_LIMIT, or a refused reviewer credential) waits for an operator decision (new review round or cancel) with nothing running: the own boot
              // (suspended Builder) is stopped now and the Execution settled like an interruption, so its Slot is released and it never
              // stays held. Unconfirmed cessation keeps it held (RECOVERY_CESSATION_UNCONFIRMED) for the next boot, as usual.
              const shown = await readWork(session, work.work_id);
              const stopped = heldRoundStop(shown, executionId);
              if (stopped) {
                timerStop.abort();
                await checkBeforeStop(stopped.why);
                const stop = await stopOwnBoot(stopReasonOf(`${stopped.code}: waiting for ${stopped.waiting}`));
                const { decision } = await reconcileExecution(
                  { session, ports: deps.ports, controllerRunId: deps.controllerRunId ?? 'unknown', inventory: 'empty' },
                  shown!,
                  'review-retry-limit',
                  {
                    result: stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed',
                    basis: stop?.cessationConfirmed ? 'sandbox-stop' : `sandbox-stop:${stop && 'code' in stop ? stop.code : 'UNCONFIRMED'}`,
                    environment,
                    boot,
                  },
                ).catch(() => ({ decision: 'stale' as const }));
                await settleUnpublished(stop);
                observe(work.work_id, 'review-retry-limit-settled', [String(decision)]);
              }
              return;
            }
          }
          phase = 'completed';
          // Renewal happens only while waiting for THIS activity; it never restarts, replays or recovers the Builder.
          const outcome: WorkerCompletion = await wait(lifecycle.renewWhile(handle.completed));
          setWorking(null);
          mcpCalls = summedCalls(mcpCalls, outcome.mcpCalls);
          overage = anyOverage(overage, outcome.overage);
          if (outcome.status !== 'boot-swap') {
            completed = outcome;
            break;
          }
          phase = 'swap';
          const swapped = await plannedSwap(outcome);
          if (swapped.kind === 'return') return;
          handle.close();
          handle = swapped.handle;
          firstRound = swapped.firstRound;
        }
        // The activity ended: its clock stops (also before an external wait). An Execution that publishes in this boot keeps its
        // clock until the publication activation ended too (stopped by the `finally` below).
        // So does one that returns control on a sandbox that starts from the branch, until its preservation gate ended.
        if (completed.status === 'failure') timerStop.abort();
        // The session that returned control: the preservation gate returns a refusal to it, and the end records it as the gate left it.
        const returned = { session: completed.status === 'failure' ? null : (completed.session ?? null) };
        if (completed.status === 'question') {
          // Lost ACK/notification: the completion repeats the SAME identity and content; a missing record is registered once from it.
          // Content not intact and no record: explicit impediment, nothing invented or published.
          const request = completed.question;
          let code: string | null = null;
          const known = await readQuestion(session, request.questionId);
          // Only a record of THIS Work and THIS Execution may ever be bound to the end (and later to a recovery).
          const own = (question: typeof known) => question !== null && question.workId === work.work_id && question.executionId === executionId;
          if (intactRequest(request, work.work_id)) {
            const outcome = await registerQuestion(session, {
              work_id: work.work_id,
              executionId,
              invocationId: execution.invocationId,
              request,
              from: 'worker-completion',
            });
            if (outcome.kind === 'refused') {
              code = outcome.code;
              // Conflict: the existing record is kept untouched; this Work is blocked explicitly. Any other refusal leaves no record.
              await recordContentLost(
                session,
                work.work_id,
                executionId,
                request.questionId,
                code === 'QUESTION_ID_CONFLICT' ? 'QUESTION_ID_CONFLICT' : 'QUESTION_NOT_RECORDED',
                code === 'QUESTION_ID_CONFLICT'
                  ? 'the identity is already recorded with other content or for another Work/Execution'
                  : `it could not be recorded (${code})`,
              );
            } else if (outcome.kind === 'recorded') deps.questionRecorded?.();
          } else if (!own(known)) {
            code = 'QUESTION_CONTENT_LOST';
            await recordContentLost(session, work.work_id, executionId, request.questionId);
          }
          // v2 ticket 07 (V2-05): the Question is recorded; before the boot ends for the wait, the workspace must be on `origin`.
          const gated = await preservationGate(substitute ? 'substitute-end' : 'question', returned);
          // Decision 7: the Question stays recorded and pending; the unpublished work is lost and the substitute waits for the answer.
          if (gated === 'lost') await endAsLoss(gateRefusedCode);
          if (gated !== 'accepted') return;
          timerStop.abort();
          const bound = own(await readQuestion(session, request.questionId));
          await recordEnd(session, work.work_id, executionId, 'question', code, bound ? request.questionId : null, elapsed(), returned.session, {
            mcpCalls,
            overage,
          });
        } else {
          // Ticket 13: Control's presence/correlation verification of opinions, treatments, gates and waivers, committed BEFORE the end.
          // It does not gate completion (a `completed` Execution may be `not-verified`); GitHub readiness (tickets 14/15) must consume it.
          // Preserved-source authorizations are confirmed by the Host first (confined no-follow read); unverified ones never count.
          if (ports.reviews?.rounds && completed.status === 'success') {
            const fresh = (await deps.readWorks()).find(item => item.work_id === work.work_id);
            const shown = fresh?.execution;
            const inherited = shown ? inheritedRounds(shown, fresh?.previousExecutions ?? []) : [];
            const references = [
              ...new Set(
                [...inherited, ...(shown?.review?.rounds ?? [])]
                  .flatMap(item => [...(item.declarations?.treatments ?? []), ...(item.declarations?.gates ?? [])])
                  .flatMap(entry => (entry.authorization?.kind === 'preserved-source' ? [entry.authorization.reference.split('#')[0]!] : [])),
              ),
            ].slice(0, 32);
            const sources: string[] = [];
            for (const reference of references) {
              const result = ports.sandbox.verifyPreservedSource
                ? await ports.sandbox
                    .verifyPreservedSource({ environment: environment!, reference })
                    .catch(() => ({ status: 'invalid' as const, code: 'PRESERVED_SOURCE_UNAVAILABLE' }))
                : { status: 'invalid' as const, code: 'PRESERVED_SOURCE_NOT_COMPOSED' };
              if (result.status === 'verified') sources.push(reference);
            }
            await recordVerification(session, work.work_id, executionId, { sources });
            // v2 ticket 06 (Operator decision 1A): the verified commit exists only in this boot's guest; it is published NOW, by a
            // publish-only Builder activation of this same Execution and boot, under the MVP publication rules.
            if (execution.request.publishInBoot) {
              phase = 'publish';
              try {
                await publishInBoot(checkout.path);
              } catch (error) {
                if (interrupted() || stopping.signal.aborted) throw error;
                observe(work.work_id, 'in-boot-publication-failed', [codeOf(error, 'IN_BOOT_PUBLICATION_FAILED')]);
              }
              phase = 'completed';
            }
          }
          // v2 ticket 07 (V2-05): a completed Execution returns control to the waits on GitHub (CI, readiness) and its boot ends: gate first.
          if (completed.status === 'success') {
            const gated = await preservationGate(substitute ? 'substitute-end' : 'ci-wait', returned);
            if (gated === 'lost') await endAsLoss(gateRefusedCode);
            if (gated !== 'accepted') return;
          }
          // v2 ticket 11: a failure caused by a tool channel that could not be recovered ends under that name (transient, Operator decision 6).
          const reported = completed.status === 'success' ? null : await channelReport();
          const failureCode = completed.status === 'success' ? null : failureCodeAfter(completed.code, reported);
          if (failureCode === channelUnrecoverableCode) channelLost = reported?.unrecoverable ?? null;
          // A substitute activation that FAILED with its environment alive is checked once too. Nobody is left to correct a refusal (the
          // Builder is what failed): work left uncommitted is saved by the Factory's own checkpoint, and what it cannot save is a loss,
          // visible, under the failure's own code. (A channel that could not be recovered is already a loss of its own, recorded below.)
          if (substitute && completed.status === 'failure' && !channelLost && environment && boot && !interrupted()) {
            const checked = await wait(checkPreservation(work, { environment, boot, branch: execution.request.branch, adapter: execution.adapter }));
            const { decision } = checked;
            if (
              (await recordGateCheck(session, work.work_id, executionId, { occasion: 'substitute-end', boot, branch: execution.request.branch, decision })) ===
              'stale'
            )
              return;
            observe(work.work_id, decision.outcome === 'accepted' ? 'preservation-accepted' : 'preservation-refused', [
              decision.outcome === 'accepted' ? decision.commit : decision.code,
            ]);
            const refusal = await wait(checkpointed('substitute-end', checked));
            if (refusal) {
              gateLoss = { occasion: 'substitute-end', refusal, refusals: 1 };
              await endAsLoss(failureCode ?? 'UNEXPECTED_FAILURE');
              await questionUncertain();
              return;
            }
            // Final review, must-fix 1: so is every other failed activation (a budget end included): its boot is about to be ended by Control.
          } else if (completed.status === 'failure' && !interrupted())
            await wait(checkBeforeStop(`the Builder activation failed: ${failureCode ?? 'UNEXPECTED_FAILURE'}`));
          timerStop.abort();
          await recordEnd(
            session,
            work.work_id,
            executionId,
            completed.status === 'success' ? 'completed' : 'failure',
            failureCode,
            null,
            elapsed(),
            endedSession(completed, returned.session),
            { ...failureEnd(completed), mcpCalls, overage, credential: ports.builderCredential },
          );
          if (completed.status === 'failure') endCode = failureCode;
          if (completed.status === 'failure') await questionUncertain();
        }
      } finally {
        timerStop.abort();
        startCommitted(false);
        handle.close();
      }
      // A boot ended as a loss keeps its credentials until the stop returned: the sandbox's terminate hook may still push the loss marker.
      const lossStop = Boolean(unpublished || channelLost);
      if (!lossStop) await lifecycle.withdraw('ended', { notifyWorker: false });
      phase = 'stop';
      // Ticket 47: the budget end stops through the same clean stop as every end (guest shutdown, root read-only, then the VMM).
      const stop = await stopOwnBoot(stopReasonOf('builder execution ended'));
      if (lossStop) await lifecycle.withdraw('ended', { notifyWorker: false });
      // The environment was alive and its tool channel gone, so ending its boot loses what it held and `origin` does not, unless the
      // check made before the stop (the Factory's own channel, and its checkpoint) found it on `origin`: the reason says which. One loss
      // either way: the session is not continued and its calls in flight have an uncertain effect. Recorded before the Slot is released,
      // so before the substitute can start.
      if (boot && channelLost)
        await recordLossOf(
          work,
          execution,
          { environment: environment ?? null, boot },
          { reason: channelLossReason(channelLost, workspaceNote()), terminatedAt: null },
          elapsed(),
        ).catch(() => {});
      // v2 ticket 09 (V2-14): every ended boot of the Work enters its ledger. An ordinary end breaks a sequence of boots without progress;
      // a boot ended with its channel unrecoverable, or with unpublished work, is a loss like any other.
      if (channelLost) {
        if (stop?.cessationConfirmed) await noteBootEnd('loss');
      } else await settleUnpublished(stop);
      // Ticket 48: after a budget end whose boot ceased, the Host fingerprints the checkout again; progress decides continuation vs recovery.
      const budgetEnd =
        endCode === budgetExhaustedCode && stop?.cessationConfirmed && environment && !unpublished
          ? {
              // v2 ticket 06 (decision 2a): the boot left nothing on the host; progress is the Work branch tip on `origin` having advanced.
              // (A budget end that left unpublished work is a loss: V2-10, one operational recovery and a substitute session.)
              atEnd: null,
              origin: await readOrigin(work, execution.request.branch, undefined, execution.request.base).then(read =>
                read.kind === 'observed' ? read.branch : { state: 'unknown' as const, code: read.code },
              ),
            }
          : undefined;
      await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed', budgetEnd);
      observe(work.work_id, stop?.cessationConfirmed ? 'ended-slot-released' : 'ended-cessation-unconfirmed');
    } catch (error) {
      if (interrupted() && !stopping.signal.aborted && interruption.reason === 'cancelled') {
        // Ticket 25 (spec §5.4/§12.3): the prohibition is durable and the credentials were withdrawn BEFORE this interruption (SDK abort through
        // the activity signal). A request already sent may conclude; nothing is rolled back. The end is recorded, the own boot stopped and the
        // Slot released ONLY after confirmed cessation; otherwise it stays held and the next boot reconciles it.
        await timer?.catch(() => {});
        await reviewTask?.catch(() => {});
        await lifecycle?.withdraw('cancelled', { notifyWorker: true }).catch(() => {});
        const ended = await recordEnd(session, work.work_id, executionId, 'stopped', 'WORK_CANCELLED', null, elapsed()).catch(() => ({
          kind: 'stale' as const,
        }));
        const stop = await stopOwnBoot('work cancelled');
        if (ended.kind === 'advanced')
          await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {});
        else
          await hold(
            'CANCELLED_START_UNCONFIRMED',
            'Cancelled while the start of the activity was not confirmed; the Slot is kept and the next controller boot reconciles it (ticket 26).',
          ).catch(() => {});
        observe(work.work_id, stop?.cessationConfirmed && ended.kind === 'advanced' ? 'cancelled-slot-released' : 'cancelled-cessation-unconfirmed', [
          'WORK_CANCELLED',
        ]);
        return;
      }
      if (interrupted() && !stopping.signal.aborted && interruption.reason === 'delivered') {
        // Ticket 17: the own PR was merged while this activity ran. Delivery is already recorded; the agent takes no new action: its
        // credentials are withdrawn/revoked, its own boot stopped and the Slot released only after confirmed cessation (cleanup waits for it).
        await lifecycle?.withdraw('delivered', { notifyWorker: true }).catch(() => {});
        await recordEnd(session, work.work_id, executionId, 'failure', 'WORK_DELIVERED', null, elapsed()).catch(() => {});
        const stop = await stopOwnBoot('work delivered');
        await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {});
        observe(work.work_id, stop?.cessationConfirmed ? 'delivered-slot-released' : 'delivered-cessation-unconfirmed', ['WORK_DELIVERED']);
        return;
      }
      if (interrupted() && !stopping.signal.aborted && interruption.reason === 'environment-ended') {
        // v2 ticket 10 (V2-15): the environment is gone. The interruption already aborted every worker of this Execution (no model request
        // and no tool call follows; the sandbox denies them on its side too). The observed reason and the end are recorded, the own boot is
        // settled through the sandbox's Stop (it confirms from the service and collects nothing: there is nothing left) and the Slot is
        // released after that confirmation. V2-10: a loss; the substitute returns through the queue as an operational recovery.
        const observed = environmentEnd as { reason: string | null; terminatedAt: string | null } | null;
        await timer?.catch(() => {});
        await reviewTask?.catch(() => {});
        await lifecycle?.withdraw('ended', { notifyWorker: false }).catch(() => {});
        if (boot && observed) await recordEnvironmentEnd(session, work.work_id, executionId, boot, observed).catch(() => {});
        // v2 ticket 09 (V2-13, V2-14): a swap that was open when the boot ended is a loss, and the lost boot enters the Work's ledger.
        await noteBootEnd('loss');
        const ended = await recordEnd(session, work.work_id, executionId, 'failure', environmentEndedCode, null, elapsed()).catch(() => ({
          kind: 'stale' as const,
        }));
        await questionUncertain().catch(() => {});
        const stop = await stopOwnBoot('environment ended');
        // v2 ticket 12 (V2-17): without a persistent disk the death is a LOSS, recorded on the Work before the Slot is released (so before
        // any substitute can start): what Control itself reads on `origin` now (the Work branch tip and whether the terminate hook left a
        // marker ref), never the guest's word. The old session stays where it was recorded, as evidence; nothing continues it.
        if (boot && observed && ended.kind === 'advanced')
          await recordLossOf(work, execution, { environment: environment ?? null, boot }, observed, elapsed()).catch(() => {});
        if (ended.kind === 'advanced')
          await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {});
        else
          await hold(
            'ENVIRONMENT_ENDED_START_UNCONFIRMED',
            'The environment ended while the start of the activity was not confirmed; the Slot is kept and the next controller boot reconciles it (ticket 26).',
          ).catch(() => {});
        observe(
          work.work_id,
          stop?.cessationConfirmed && ended.kind === 'advanced' ? 'environment-ended-slot-released' : 'environment-ended-cessation-unconfirmed',
          [environmentEndedCode],
        );
        return;
      }
      if (interrupted() && !stopping.signal.aborted) {
        // Timeout (spec §4.4/§5.7): recorded before the interruption; credentials withdrawn, own boot stopped, Slot only after cessation.
        // Blocked by EXECUTION_TIMEOUT for intervention: no retry, no new clock for it.
        await timer?.catch(() => {});
        await reviewTask?.catch(() => {});
        await checkBeforeStop('the Execution reached its timeout').catch(() => {});
        if (!unpublished) await lifecycle?.withdraw('timeout', { notifyWorker: false }).catch(() => {});
        await recordEnd(session, work.work_id, executionId, 'timeout', 'EXECUTION_TIMEOUT', null, elapsed()).catch(() => {});
        const stop = await stopOwnBoot(stopReasonOf('execution timeout'));
        await lifecycle?.withdraw('timeout', { notifyWorker: false }).catch(() => {});
        await settleUnpublished(stop).catch(() => {});
        await releaseAfterCessation(session, work.work_id, executionId, stop?.cessationConfirmed ? 'confirmed' : 'unconfirmed').catch(() => {});
        observe(work.work_id, stop?.cessationConfirmed ? 'timeout-slot-released' : 'timeout-cessation-unconfirmed', ['EXECUTION_TIMEOUT']);
        return;
      }
      await questionUncertain().catch(() => {});
      if (stopping.signal.aborted) {
        await reviewTask?.catch(() => {});
        // Final review, must-fix 1: a graceful stop of the controller ends this boot too. Checked first, while the environment is alive.
        if (activated || phase === 'activate') await checkBeforeStop('the controller was stopped').catch(() => {});
        // Owner stop: the host channel closes (worker revoked); the grants are still in memory, so their revocation is attempted.
        if (!unpublished) await lifecycle?.withdraw('owner-stopped', { notifyWorker: false }).catch(() => {});
        // Stopped before the activation phase: no worker request exists. Nothing is retried because nothing started. If nothing was
        // booted or the own boot cessation is proven, the Slot is released and the Work returns to its queue position; otherwise
        // the reservation is still released without consumption but the Slot is kept under hold. At the activation phase itself the
        // outcome stays uncertain (a request may have reached the worker).
        if (activated || phase === 'activate') {
          // Ticket 26 (spec §11.4): administrative stop of a requested/started activity. Clean only after the host confirmed cessation and the
          // end was persisted; it then continues in a new Execution without a recovery charge. Otherwise it stays an interruption.
          const stop = await stopOwnBoot(stopReasonOf('administrative stop'));
          await lifecycle?.withdraw('owner-stopped', { notifyWorker: false }).catch(() => {});
          const forced = stop?.status === 'success' && stop.termination === 'forced';
          const settled = stop?.cessationConfirmed ? await administrativeStop(work, executionId, environment!, boot!, forced).catch(() => false) : false;
          // An end that could not be recorded here leaves the loss to the reconciliation of the next controller start.
          await settleUnpublished(stop).catch(() => {});
          if (forced) {
            uncertainStops++;
            if ((await readWork(session, work.work_id))?.execution?.state !== 'ended')
              await hold(
                'ADMINISTRATIVE_STOP_FORCED',
                'The own boot had to be terminated forcibly (grace period expired): not a clean stop; the next controller boot reconciles it as an interruption.',
              ).catch(() => {});
          } else if (!settled) {
            uncertainStops++;
            await hold(
              'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED',
              'The owner stopped; the cessation of this activity (or its durable end) is not confirmed. ' +
                'The next controller boot reconciles it as an interruption (failure treatment, not a clean stop).',
            ).catch(() => {});
          }
        } else {
          const stop = await stopOwnBoot('owner stopped before activation');
          // Nothing was booted, or the own boot cessation is confirmed: the Slot can be released. Otherwise no worker was launched
          // (the reservation is released without consumption) but the Slot is kept, exactly like a refused revalidation.
          if (environment === undefined || !startRequested || stop?.cessationConfirmed) {
            await releaseBeforeStart(session, work.work_id, executionId, ['OWNER_STOPPED_BEFORE_ACTIVATION'], 'OWNER_STOPPED_BEFORE_ACTIVATION').catch(
              () => {},
            );
          } else {
            uncertainStops++;
            await hold(
              'OWNER_STOPPED_BEFORE_ACTIVATION_CESSATION_UNCONFIRMED',
              'The owner stopped before activation; no worker was launched and the reservation was released without consumption. The own boot cessation is not confirmed, so the Slot is kept (ticket 26).',
              true,
            ).catch(() => {});
          }
        }
        observe(work.work_id, 'owner-stopped', [phase]);
        return;
      }
      const code = codeOf(error, 'UNEXPECTED_FAILURE');
      const proven = provenNonStartOf(error);
      await hold(
        `${phase.toUpperCase()}_${code}`,
        proven
          ? 'No worker was launched; the reservation was released without consumption. Never retried automatically.'
          : 'Execution outcome is uncertain at this phase; never retried automatically. Operator recovery (ticket 26).',
        proven,
      ).catch(() => {});
    } finally {
      timerStop.abort();
      environmentWatch.abort();
      bootClock.abort();
      lifecycles.delete(work.work_id);
      interrupts.delete(work.work_id);
      liveExecutions.delete(executionId);
      startedAt.delete(executionId);
    }
  }

  /**
   * Ticket 22: fresh complete read of the own PR (ticket 15 explanation, recorded), then the repair observation decides again in its own
   * commit. Only a correction still open, not charged, with its reasons current proceeds to admission; a failed read decides nothing.
   */
  async function revalidateRepair(
    work: WorkRecord,
    continuation = false,
  ): Promise<
    | { kind: 'repair'; basisExecutionId: string; request: NonNullable<ExecutionView['request']['repair']> }
    | { kind: 'repair-withdrawn' | 'repair-not-revalidated'; reasons: string[] }
  > {
    const configured = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    const target = checksTarget(work, configured);
    if (!target || !configured) return { kind: 'repair-not-revalidated', reasons: [target ? 'REPOSITORY_NOT_CONFIGURED' : 'OWN_PULL_REQUEST_NOT_PUBLISHED'] };
    // Ticket 23: the human feedback is read again too — a review approved/dismissed just before the start withdraws ITS reason (no charge
    // when nothing remains); an unreadable feedback never confirms a review request that is still relevant.
    const feedback = await observeFeedback({ session, repository: deps.access.repository, repo: () => configured }, work);
    if (feedback !== 'observed' && (work.correction?.reasons ?? []).some(item => item.code === 'HUMAN_CHANGES_REQUESTED')) {
      return { kind: 'repair-not-revalidated', reasons: ['PULL_REQUEST_FEEDBACK_NOT_READ'] };
    }
    let observation;
    try {
      observation = await deps.access.repository.readPullRequest({
        repo: configured,
        number: target.number,
        requirementsBase: target.requirementsBase,
      });
    } catch {
      return { kind: 'repair-not-revalidated', reasons: ['PULL_REQUEST_QUERY_FAILED'] };
    }
    if (observation.kind !== 'observed')
      return { kind: 'repair-not-revalidated', reasons: [observation.kind === 'unavailable' ? observation.code : 'PULL_REQUEST_NOT_READ'] };
    const evaluation = evaluateChecks({ at: new Date().toISOString(), expect: target.expect, observation });
    if ((await recordChecks(session, work.work_id, target, evaluation)) === 'stale') return { kind: 'repair-not-revalidated', reasons: ['STALE'] };
    // An uncertain/ineligible fresh read decides nothing (never admits on stale reasons, never withdraws).
    const fresh0 = repairTriggers({ checks: evaluation, publication: work.publication, readiness: work.readiness ?? null });
    // (Ticket 23: a correction of human requests only does not depend on the checks being conclusive.)
    // (Nor does a base update of a Stacked Work: its own reason is the comparison with its Base, read by the repair pass.)
    if (
      fresh0.kind === 'none' &&
      !fresh0.certain &&
      (work.correction?.reasons ?? []).some(item => !isHumanReason(item) && item.code !== 'BASE_UPDATE_REQUIRED')
    )
      return { kind: 'repair-not-revalidated', reasons: fresh0.why };
    const observed = await observeRepair(session, work.work_id, () =>
      deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase()),
    );
    const fresh = await readWork(session, work.work_id);
    const correction = fresh?.correction ?? null;
    const continues =
      continuation &&
      correction?.consumed === true &&
      correction.continuing === true &&
      fresh !== undefined &&
      undeliveredHuman(correction, [...fresh.previousExecutions, ...(fresh.execution ? [fresh.execution] : [])]).length > 0;
    if (
      !fresh ||
      !correction ||
      correction.correctionId !== work.correction?.correctionId ||
      (correction.consumed && !continues) ||
      fresh.publication?.state !== 'published'
    ) {
      return { kind: 'repair-withdrawn', reasons: [observed.outcome, ...observed.reasons] };
    }
    const reasons = correction.reasons ?? [];
    if (!reasons.length) return { kind: 'repair-not-revalidated', reasons: ['REPAIR_REASONS_MISSING'] };
    await recordRepairRevalidation(
      session,
      fresh.work_id,
      correction.correctionId,
      reasons.map(item => `${item.code}${item.subject ? `:${item.subject}` : ''}@${item.headSha}`).join(','),
    );
    return {
      kind: 'repair',
      basisExecutionId: fresh.publication.basisExecutionId,
      request: {
        correctionId: correction.correctionId,
        reasons: structuredClone(reasons),
        headSha: reasons[0]!.headSha,
        baseTip: evaluation.pullRequest.baseTip,
        ...(configured.repairUpdate ? { update: configured.repairUpdate } : {}),
        ...repairHumanTip(fresh.publication),
      },
    };
  }
  /**
   * Never a publication activation against the branch of a delivered Base: until the Repair onto the trunk is opened (it takes the
   * requested publication's place), the Work waits with `BASE_DELIVERED`.
   */
  const publicationOverDeliveredBase = (work: WorkRecord, listing: readonly WorkRecord[]): string[] =>
    !work.correction && ontoTrunkDue(work, listing) ? ['BASE_DELIVERED'] : [];
  /** The fresh revalidation of an open correction before its admission: without an own pull request to read for a Repair onto the trunk. */
  const revalidate = (work: WorkRecord, continuation: boolean) =>
    ontoTrunkOnly(work.correction?.reasons) ? revalidateOntoTrunk(work) : revalidateRepair(work, continuation);
  /**
   * The revalidation of a Repair onto the trunk: there is no own pull request to read, so the repair observation decides again from the
   * Works' records (the delivery of the Base is final). It goes onto the Base's merge commit, the base tip its reason recorded.
   */
  async function revalidateOntoTrunk(work: WorkRecord): Promise<Awaited<ReturnType<typeof revalidateRepair>>> {
    const observed = await observeRepair(
      session,
      work.work_id,
      () => deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase()),
      await deps.readWorks(),
    );
    const fresh = await readWork(session, work.work_id);
    const correction = fresh?.correction ?? null;
    if (
      !fresh?.publication ||
      !correction ||
      correction.correctionId !== work.correction?.correctionId ||
      correction.consumed ||
      !ontoTrunkOnly(correction.reasons)
    )
      return { kind: 'repair-withdrawn', reasons: [observed.outcome, ...observed.reasons] };
    const reasons = correction.reasons!;
    await recordRepairRevalidation(
      session,
      fresh.work_id,
      correction.correctionId,
      reasons.map(item => `${item.code}:${item.subject ?? ''}@${item.headSha}`).join(','),
    );
    return {
      kind: 'repair',
      basisExecutionId: fresh.publication.basisExecutionId,
      request: { correctionId: correction.correctionId, reasons: structuredClone(reasons), headSha: reasons[0]!.headSha, baseTip: null },
    };
  }
  const reservedIn = (tried: ReadonlySet<string>) => [...tried].filter(id => running.has(id)).length;
  const dispatcher = {
    view: () => ({ running: running.size, last }),
    /** Whether an activity of this Work runs in THIS process (ticket 15 tracking skips it). */
    active: (work_id: string) => running.has(work_id),
    /** Live monotonic duration of an Execution running in THIS process, or null (then the durable evidence is presented). */
    liveElapsed(executionId: string): number | null {
      const start = startedAt.get(executionId);
      return start === undefined ? null : Math.max(0, clock.monotonic() - start);
    },
    /** External wait / cancellation entry (tickets 10/25): withdraws the active Execution's credentials and attempts their revocation. */
    /** Ticket 17: whether an Execution of this Work runs in THIS owner (cleanup never touches a Work in use). */
    running: (work_id: string) => running.has(work_id),
    /** Ticket 17: a confirmed delivery interrupts the Work's running activity (before activation, `confirmActivation` refuses it). */
    interruptDelivered(work_id: string): 'interrupted' | 'not-running' {
      const stop = interrupts.get(work_id);
      if (!stop) return 'not-running';
      stop('delivered');
      return 'interrupted';
    },
    /**
     * Ticket 25: after the durable cancellation commit, the running activity of THIS owner has its credentials withdrawn (renewal stopped,
     * worker notified, revocation attempted) FIRST, then its activity scope is interrupted (SDK abort, own boot stop, Slot after cessation).
     */
    async cancel(work_id: string): Promise<'interrupted' | 'not-running'> {
      const stop = interrupts.get(work_id);
      if (!stop) return 'not-running';
      await lifecycles
        .get(work_id)
        ?.withdraw('cancelled', { notifyWorker: true })
        .catch(() => {});
      stop('cancelled');
      return 'interrupted';
    },
    async withdraw(work_id: string, reason: Extract<CredentialWithdrawal, 'external-wait' | 'cancelled'>): Promise<'withdrawn' | 'not-active'> {
      const lifecycle = lifecycles.get(work_id);
      if (!lifecycle) return 'not-active';
      await lifecycle.withdraw(reason, { notifyWorker: true });
      return 'withdrawn';
    },
    /**
     * One dispatch pass of the owner loop (ticket 24, spec §4.3): every free Slot is filled in THIS pass, in queue order (repairs first, FIFO in
     * each category, no preemption, no global or per-repository mutex). Each candidate is revalidated and admitted on its own; a candidate
     * refused by its own attempt is skipped for the rest of the pass, keeps its position and never blocks the independents behind it. Each
     * admission re-checks the capacity in its commit (held Slots, including uncertain ones, are never free). At most `refusalsPerPass`
     * refused attempts per pass (bounded GitHub reads); the rest waits for the next pass, in place.
     */
    async tick() {
      if (stopping.signal.aborted) return;
      // Discovery is tracking (safe reads), not a trigger: it runs while paused too, before any selection.
      await attributedPublications();
      const tried = new Set<string>();
      const pass = randomUUID();
      for (;;) {
        if (stopping.signal.aborted || (await deps.paused())) return;
        if (tried.size - reservedIn(tried) >= refusalsPerPass) {
          observe(null, 'pass-refusal-limit', [`REFUSED_${refusalsPerPass}`]);
          return;
        }
        // The first observation of the pass is kept when a later step merely finds nothing more to do.
        if ((await deps.heldSlots()) >= installationCapacity(ports)) {
          if (!tried.size) observe(null, 'no-slot-available');
          return;
        }
        if (!(await dispatchOne(tried, pass))) {
          if (!tried.size) observe(null, 'nothing-eligible');
          return;
        }
      }
    },
    async stop() {
      stopping.abort();
      await Promise.allSettled(running.values());
      return { uncertain: uncertainStops };
    },
  };

  /** One candidate of the pass: false when none is left. A refused attempt is recorded in `tried` and observed, never retried in this pass. */
  /** Ticket 48: the repository's Builder budget adjustment, under the `builder-v1` model budget only (throws above the maximum). */
  function builderBudgetOf(configuredScope: AccessDependencies['repositories'][number] | undefined) {
    return ports.builder.modelBudget === 'builder-v1' ? builderBudgetPolicy(configuredScope?.builderBudget) : null;
  }
  /** The Builder budget adjustment and, under `reviewer-v1` only, the Reviewers' (absent: the release's); throws above either maximum. */
  function budgetsOf(configuredScope: AccessDependencies['repositories'][number] | undefined) {
    const reviewerBudget = ports.reviews?.reviewer.modelBudget === 'reviewer-v1' ? reviewerBudgetPolicy(configuredScope?.reviewerBudget) : null;
    return { builderBudget: builderBudgetOf(configuredScope), ...(reviewerBudget ? { reviewerBudget } : {}) };
  }
  /**
   * The Builder policies of an Execution: publish-only for a publication activation, with the repository's budget adjustment and, except
   * for a publication, the sources of the repository's active MCP Profiles.
   */
  function executionPolicies(
    publication: ExecutionView['request']['publication'] | undefined,
    builderBudget: ReturnType<typeof builderBudgetPolicy>,
    configuredScope: AccessDependencies['repositories'][number] | undefined,
  ) {
    return {
      ...(publication ? publishOnly(ports.builder) : ports.builder),
      ...(builderBudget ? { builderBudget } : {}),
      ...workingMcp({ policies: { mcp: configuredScope?.mcp }, publication }),
    };
  }
  async function dispatchOne(tried: Set<string>, pass: string): Promise<boolean> {
    const works = await deps.readWorks();
    // Ticket 22 (spec §4.3): repairs before normal Works, FIFO in each category, no preemption of a running activity.
    const candidates = queueOrder(
      works.filter(work => work.result === 'open' && work.queue.pending && !running.has(work.work_id) && !tried.has(work.work_id)),
    ).map(work => ({
      work_id: work.work_id,
      blockers: dispatchBlockers({ impediments: work.impediments, evaluation: work.dependencies.latest, currentAttempt: deps.currentAttempt(work) }).concat(
        deps.runBlockers?.(work, works) ?? [],
        publicationOverDeliveredBase(work, works),
      ),
    }));
    // Ticket 22: a repair whose fresh revalidation cannot conclude (read failed, not configured, stale) or that was withdrawn is skipped for
    // THIS pass, keeping its position; the next eligible Work is tried (one impeded repair never stalls the dispatch). Ticket 24: such a
    // skip is a refused attempt of the pass (`tried`), counted against `refusalsPerPass`.
    const skipped = new Set<string>();
    let work!: WorkRecord;
    let revalidated: Extract<Awaited<ReturnType<typeof revalidateRepair>>, { kind: 'repair' }> | undefined;
    for (;;) {
      if (skipped.size && tried.size - reservedIn(tried) >= refusalsPerPass) return false;
      const next = selectNext(candidates.filter(item => !skipped.has(item.work_id))).next;
      if (!next) {
        if (skipped.size) observe(null, 'nothing-eligible', [...skipped]);
        return false;
      }
      tried.add(next);
      const candidate = works.find(item => item.work_id === next)!;
      const pending = candidate.correction;
      // Ticket 23: or the continuation of a CHARGED correction that received human requests during its activity (same charge, preserved).
      const continuation = Boolean(
        pending?.consumed &&
        pending.continuing &&
        candidate.publication?.state === 'published' &&
        undeliveredHuman(pending, [...candidate.previousExecutions, ...(candidate.execution ? [candidate.execution] : [])]).length,
      );
      if (awaitsAnswer(resumeBasis(candidate)?.end) || !pending || (pending.consumed && !continuation) || !observationDriven(pending)) {
        work = candidate;
        break;
      }
      // Ticket 22 (spec §10 step 2): immediately before admission, the requirements and reasons are read AGAIN (fresh complete read of the
      // own PR); reasons that disappeared are dropped and a correction left without any is withdrawn without charge.
      const result = await revalidate(candidate, continuation);
      if (result.kind === 'repair') {
        work = candidate;
        revalidated = result;
        break;
      }
      observe(candidate.work_id, result.kind, result.reasons);
      skipped.add(candidate.work_id);
    }
    const authorization = await revalidateAuthorization(work);
    if (!authorization.ok) {
      // Nothing starts without the Ticket's authorization; only the cycle desk's reads count towards cancelling the Work.
      observe(work.work_id, 'authorization-not-confirmed', authorization.reasons);
      return true;
    }
    // After a Question: only its accepted answer is a recovery basis; after a COMPLETED Execution: only an authorized concrete scope
    // change (ticket 11). Both are re-checked in the admission commit; a later Ticket/link edit is never one.
    const previous = resumeBasis(work);
    const scopeUpdateIds = pendingScope(work).map(update => update.scopeUpdateId);
    let resume: NonNullable<ExecutionView['request']['resume']> | undefined;
    let publication: NonNullable<ExecutionView['request']['publication']> | undefined;
    let reconciliation: NonNullable<ExecutionView['request']['reconciliation']> | undefined;
    let repair: NonNullable<ExecutionView['request']['repair']> | undefined;
    if (revalidated) {
      resume = { previousExecutionId: revalidated.basisExecutionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'REPAIR_REQUESTED' };
      repair = revalidated.request;
    }
    if (resume) {
      /* ticket 22 repair resumption decided above */
    } else if (previous?.end && awaitsAnswer(previous.end)) {
      const answered = previous.end.questionId ? await readQuestion(session, previous.end.questionId) : null;
      if (!answered?.answer || answered.workId !== work.work_id || answered.executionId !== previous.executionId) {
        observe(work.work_id, 'refused', ['QUESTION_NOT_ANSWERED']);
        return true;
      }
      resume = {
        previousExecutionId: previous.executionId,
        questionId: answered.questionId,
        answerSha256: answered.answer.sha256,
        scopeUpdateIds,
        reason: 'QUESTION_ANSWERED',
      };
      // Ticket 21: a reconciliation Execution that asked keeps its reconciliation request (the same authorization, the same preservation check).
      if (previous.request.reconciliation) reconciliation = structuredClone(previous.request.reconciliation);
      // Ticket 22: a repair Execution that asked keeps its repair request (same correction, same reasons, same charge).
      if (previous.request.repair) repair = structuredClone(previous.request.repair);
    } else if (previous && work.publication?.state === 'reconciling' && reconciliationInterrupted(work, previous)) {
      // Real run q21-human-v4: the reconciliation Execution was interrupted (transient worker failure): ticket 26's operational recovery
      // continues it with the SAME reconciliation request (preserve check, later lease) and the authorization stays bound (no resume).
      reconciliation = structuredClone(previous.request.reconciliation!);
    } else if (previous && work.publication?.state === 'reconciling') {
      // The ONE human change the reconciliation in force incorporates (re-checked in the admission commit).
      const inForce = reconciliationInForce(work.publication);
      const divergence = work.publication.divergences?.find(item => item.divergenceId === inForce?.divergenceId);
      if (!inForce || inForce.mode !== 'incorporate' || !awaitingExecution(inForce) || !divergence) {
        observe(work.work_id, 'refused', ['RECONCILIATION_NOT_AUTHORIZED']);
        return true;
      }
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds: [], reason: 'HUMAN_CHANGE_INCORPORATION' };
      reconciliation = {
        divergenceId: inForce.divergenceId,
        expected: structuredClone(inForce.expected),
        authorizedRemote: inForce.authorizedRemote,
        localHead: divergence.local ?? previous.review?.rounds.at(-1)?.handoff.summary?.head ?? '',
        strategy: 'rebase-unless-agents-documents-another',
      };
    } else if (previous?.end?.outcome === 'completed' && scopeUpdateIds.length) {
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'SCOPE_UPDATED' };
    } else if (
      previous &&
      work.publication?.state === 'requested' &&
      work.publication.verified &&
      work.publication.expectedRemote &&
      publicationResumes(previous, work.publication.basisExecutionId)
    ) {
      // Ticket 14: the requested publication activation, with exactly the recorded verified commit and lease expectation (re-checked in the commit).
      resume = { previousExecutionId: previous.executionId, questionId: null, answerSha256: null, scopeUpdateIds, reason: 'PUBLICATION_REQUESTED' };
      publication = {
        basisExecutionId: work.publication.basisExecutionId,
        head: work.publication.verified.head,
        branch: work.publication.branch,
        base: work.publication.base,
        marker: work.publication.marker,
        expectedRemote: work.publication.expectedRemote,
        pullRequest: work.publication.update ?? null,
      };
    }
    // Ticket 22: every later activation of a CHARGED correction (Question resume, ticket 26 interruption recovery or continuation) keeps its
    // repair request — reasons, human tips, base tip — and delivers the reasons deferred since the charge (re-checked in the admission commit).
    // A human correction too: a recovery without the previous session would otherwise lose the operator's requests.
    if (!publication && !reconciliation && work.correction?.consumed && observationDriven(work.correction)) {
      const id = work.correction.correctionId;
      const last =
        repair ??
        [...work.previousExecutions, ...(work.execution ? [work.execution] : [])].reverse().find(item => item.request.repair?.correctionId === id)?.request
          .repair;
      if (last) {
        const known = new Set(last.reasons.map(fingerprint));
        repair = {
          ...structuredClone(last),
          reasons: [...last.reasons, ...(work.correction.pendingReasons ?? []).filter(item => !known.has(fingerprint(item)))].slice(0, 16),
        };
      }
    }
    // Ticket 26: after an interrupted Execution, its basis (operational recovery or clean-stop continuation), re-checked in the commit.
    const interruption = interruptionBasis(work);
    const { attemptId } = await freshEvaluation(work);
    // Jira ticket 04 (agent context): the Builder has no Jira client or token; the controller reads the Card's text now and hands it over
    // with the request. An unreadable Card never starts on a guess.
    // So are the comments of the Ticket, read with the Work's first Execution (v1); later Executions carry the same.
    const ticketText = await ticketOf(deps.access, work);
    if (ticketText.kind !== 'observed') {
      observe(work.work_id, 'refused', ticketText.reasons);
      return true;
    }
    const configuredScope = deps.access.repositories.find(scope => scope.repository.toLowerCase() === work.repository.repository.toLowerCase());
    // The repository's Builder budget adjustment (validated by the configuration: at most 8x) travels with the Execution's policies,
    // and its Reviewer budget adjustment with the Execution, under `reviewer-v1` only: a later configuration change never alters them.
    let budgets: ReturnType<typeof budgetsOf>;
    try {
      budgets = budgetsOf(configuredScope);
    } catch (error) {
      observe(work.work_id, 'refused', [(error as Error).message]);
      return true;
    }
    const { builderBudget, ...reviewerBudget } = budgets;
    const policies = executionPolicies(publication, builderBudget, configuredScope);
    // Without a persistent disk the Execution publishes its verified commit in its own boot; admission keeps
    // this only when the adapter it takes declares no persistent disk.
    const publishInBoot = !publication && Boolean(ports.reviews?.rounds);
    const admission = await admitExecution(session, {
      ...(interruption ? { interruption } : {}),
      now: (ports.calendar ?? Date).now(),
      work_id: work.work_id,
      attemptId,
      // An unavailable adapter stays eligible, with its Slots closed: a Work only it can run waits for them.
      adapters: ports.sandboxes.map(item => ({
        adapter: item.adapter,
        capacity: deps.unavailableAdapters?.includes(item.adapter) ? 0 : item.capacity,
      })),
      authorizationObservedAt: authorization.observedAt,
      request: {
        ticket: work.ticket.url,
        repository: work.repository.repository,
        base: startBranch(work),
        branch: workBranchName(work.ticket, work.work_id),
        policies,
        ...reviewerBudget,
        ...ticketText.request,
        ...(publication ? { publication } : {}),
        ...(reconciliation ? { reconciliation } : {}),
        ...(repair ? { repair } : {}),
        ...(publishInBoot ? { publishInBoot: true as const } : {}),
        ...activeProfiles(policies, configuredScope),
      },
      ...(resume ? { resume } : {}),
      limits: configuredScope ?? {},
    });
    if (admission.kind === 'refused') {
      observe(work.work_id, 'refused', admission.reasons);
      return true;
    }
    observe(work.work_id, 'reserved');
    passes.set(work.work_id, pass);
    const task = execute(work, admission.execution).finally(() => {
      running.delete(work.work_id);
      passes.delete(work.work_id);
    });
    running.set(work.work_id, task);
    return true;
  }
  return dispatcher;
}

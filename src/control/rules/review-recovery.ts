// Pure partial review recovery rules. No I/O, clock or randomness: callers supply every fact.
import {
  reviewerRetriesPerRound,
  type ProposalHandoff,
  type ProposalIdentity,
  type ReviewerRole,
  type ReviewOpinion,
  type SdkError,
  type UsageQueryResult,
} from '../../contracts/index.js';
import type { AdapterExecutionPorts, CarriedOpinionView, ExecutionView, HarnessWait, ReviewerFailure, ReviewerView, ReviewRoundView } from '../types.js';
import { isGitHubWait } from './github-wait.js';
import {
  credentialRenewal,
  harnessCreditsCode,
  harnessQuotaCode,
  harnessRateCode,
  isHarnessWait,
  isReviewerStop,
  opencodeGoRefusalFix,
  providerSaid,
  recoveryWait,
  reviewerCredentialCode,
  reviewerModelCode,
  reviewerModelFix,
  reviewerProviderRefusedCode,
  type ReviewerRefusal,
} from './recovery.js';
import { reviewerRoles, sameProposal } from './review.js';
import { credentialHold, type CredentialWaits } from './credential-waits.js';

/**
 * The persisted wait before retry attempt `attempt` (2 or 3) of ONE reviewer in ONE round: spec §4.4's 5/15/45 s schedule (ticket 26's
 * `recoveryWait`) indexed by the retries this role already had IN THIS ROUND (attempt 2 waits 5 s, attempt 3 waits 15 s). Ticket 57: never by
 * the Work's recoveries, which reviewer retries no longer touch.
 */
export const reviewerRetryWait = (attempt: number): number => recoveryWait({ attempt: attempt - 2 });

/** An opinion is a real reviewer result when it concluded (clean, findings or incomplete); failure/cancellation is a failure, never zero findings. */
export const concluded = (opinion: ReviewOpinion | null | undefined): opinion is ReviewOpinion =>
  Boolean(opinion && ['clean', 'findings', 'incomplete'].includes(opinion.conclusion));

/** The failure of a reviewer's current attempt (ended without a concluded opinion), or null while running / with a real result. */
const endedWithout = (reviewer: Pick<ReviewerView, 'state' | 'opinion'>) =>
  reviewer.state === 'failed' || (reviewer.state === 'ended' && !concluded(reviewer.opinion));
export function reviewerFailure(reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'failure'>): ReviewerFailure | null {
  if (!endedWithout(reviewer)) return null;
  if (reviewer.opinion?.code) return { code: reviewer.opinion.code };
  const launch = reviewer.failure?.launch;
  return { code: reviewer.failure?.code ?? 'OPINION_MISSING', ...(launch ? { launch: { ...launch } } : {}) };
}
/** A launch GitHub refused for a while (its rate limit, its transport): a wait, never a failure of the reviewer. */
const launchWait = (failure: Pick<ReviewerFailure, 'launch'> | null | undefined): boolean => isGitHubWait(failure?.launch?.code);
/** The retries of the role this round already counts against its limit: its failed attempts, except the launches that only waited for GitHub. */
export const countedRetries = (reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'failure' | 'attempt' | 'attempts'>): number =>
  (reviewer.attempt ?? 1) - [...(reviewer.attempts ?? []), { failure: reviewerFailure(reviewer) }].filter(item => launchWait(item.failure)).length;
/** How a failure reads in the history: its code, and the concrete launch error behind it. */
export const failureLabel = (failure: ReviewerFailure): string => (failure.launch ? `${failure.code}:${failure.launch.code}` : failure.code);
/** The failure of a reviewer's attempt with the verdict fields it had over their limit, for the correction of the next attempt. */
export function refusedFailure(reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'failure'>): { code: string; overLimit?: ReviewOpinion['overLimit'] } | null {
  const failure = reviewerFailure(reviewer);
  const overLimit = reviewer.opinion?.overLimit;
  return failure && overLimit ? { ...failure, overLimit } : failure;
}

/** The reviewers of the last round that failed with `code`. */
function failedRoles(rounds: readonly ReviewRoundView[], code: string): ReviewerRole[] {
  const round = rounds.at(-1);
  return round ? reviewerRoles.filter(role => reviewerFailure(round.reviewers[role])?.code === code) : [];
}
/** The reviewers of the last round whose credential the Harness refused. */
export const credentialRefusedRoles = (rounds: readonly ReviewRoundView[]) => failedRoles(rounds, 'WORKER_CREDENTIAL_REFUSED');
/** The reviewers of the last round whose model the Harness does not know. */
export const modelNotFoundRoles = (rounds: readonly ReviewRoundView[]) => failedRoles(rounds, 'WORKER_MODEL_NOT_FOUND');
/**
 * What the provider answered to the reviewers of the last round that failed with `code` (a refused credential, or a request refused for
 * good), as their opinions recorded it.
 */
export function providerRefusals(rounds: readonly ReviewRoundView[], code: 'WORKER_CREDENTIAL_REFUSED' | 'WORKER_PROVIDER_REFUSED'): ReviewerRefusal[] {
  return failedRoles(rounds, code).flatMap(role => {
    const refusal = rounds.at(-1)!.reviewers[role].opinion?.providerRefusal;
    return refusal ? [{ role, ...refusal }] : [];
  });
}
/** The 429's facts an opinion carries: the wait its provider asked for, its status and message, and the usage endpoint's result. */
const opinionRefusal = (opinion: ReviewOpinion | null | undefined) => ({
  ...(opinion?.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: opinion.retryAfterSeconds }),
  ...(opinion?.providerRefusal ? { providerRefusal: opinion.providerRefusal } : {}),
  ...(opinion?.usageQuery ? { usageQuery: opinion.usageQuery } : {}),
});
/** The wait facts an opinion of a 429 carries: its reset and the 429's facts. */
const opinionQuota = (opinion: ReviewOpinion | null | undefined) => ({ resetsAt: opinion?.quotaResetsAt ?? null, ...opinionRefusal(opinion) });
/** What a reviewer the Harness limited recorded: its role, the code that ended it and the wait facts its opinion carried. */
export type LimitedReview = {
  role: ReviewerRole;
  code: string;
  resetsAt: string | null;
  retryAfterSeconds?: number;
  providerRefusal?: { status: number; message: string };
  usageQuery?: UsageQueryResult;
  sdkError?: SdkError;
};
const harnessCodes = [harnessQuotaCode, harnessCreditsCode, harnessRateCode];
/** Every reviewer of the last round the Harness limited (its quota, its credits or its provider's rate), with the facts its opinion recorded. */
export function harnessLimitedReviews(rounds: readonly ReviewRoundView[]): LimitedReview[] {
  const last = rounds.at(-1);
  if (!last) return [];
  return reviewerRoles.flatMap(role => {
    const code = harnessCodes.find(item => reviewerFailure(last.reviewers[role])?.code === item);
    if (!code) return [];
    const opinion = last.reviewers[role].opinion;
    return [{ role, code, ...opinionQuota(opinion), ...(code === harnessRateCode && opinion?.sdkError ? { sdkError: opinion.sdkError } : {}) }];
  });
}
/**
 * The first reviewer of the last round the Harness quota stopped, else the first one its credits or its provider's rate limit stopped: its
 * code and the wait facts its opinion recorded (its reset, the wait its provider asked for, the 429's answer, the usage endpoint's result
 * and, for a rate limit that ended it, the SDK error class); null when none. The stop is one; the wait of EVERY limited reviewer is the
 * registry's, registered before the stop is decided (`harnessLimitedReviews`).
 */
export function harnessLimitedReview(rounds: readonly ReviewRoundView[]): LimitedReview | null {
  const limited = harnessLimitedReviews(rounds);
  return harnessCodes.flatMap(code => limited.filter(item => item.code === code)).at(0) ?? null;
}

/** The wait facts of a limited reviewer on `credential`: its reset, the wait its provider asked for, the 429's answer, the usage query and the SDK error class. */
export const limitedWait = (limited: LimitedReview, credential: string | null): HarnessWait => ({
  resetsAt: limited.resetsAt,
  credential,
  ...(limited.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: limited.retryAfterSeconds }),
  ...(limited.providerRefusal ? { providerRefusal: limited.providerRefusal } : {}),
  ...(limited.usageQuery ? { usageQuery: limited.usageQuery } : {}),
  ...(limited.sdkError ? { sdkError: limited.sdkError } : {}),
});
/** The Harness credential of a reviewer role (null: the unnamed one). */
export const reviewerCredential = (credentials: Partial<Record<ReviewerRole, string>> | undefined, role: ReviewerRole) => credentials?.[role] ?? null;
/** The Harness credentials an Execution uses: its Builder's and, with reviews, each Reviewer's (null: the unnamed one). */
export const executionCredentials = (
  execution: Pick<AdapterExecutionPorts, 'builderCredential' | 'reviewerCredentials' | 'reviews'> | undefined,
): (string | null)[] => [
  execution?.builderCredential ?? null,
  ...(execution?.reviews ? reviewerRoles.map(role => reviewerCredential(execution.reviewerCredentials, role)) : []),
];
/**
 * A review round stopped for a wait: its hold code, next step, and for a Harness wait (quota or rate) the reset, credential and run its wait
 * takes. A rate limit without `streak` is a new one: its run is counted when the hold is recorded.
 */
export type RoundStop = [code: string, nextStep: string, quota?: HarnessWait];
const harnessStopCauses: Record<string, string> = {
  [harnessQuotaCode]: 'The Harness quota of %s ran out',
  [harnessCreditsCode]: 'The credit balance of %s ran out',
  [harnessRateCode]: "The provider's rate limit of %s held it",
};
/** When a stopped round is redone: after the reset, the wait the provider asked for, the rate wait or the fixed wait. */
function redoneAfter(code: string, { resetsAt, retryAfterSeconds }: HarnessWait) {
  if (retryAfterSeconds !== undefined) return 'after the wait its provider asked for';
  if (resetsAt) return `after ${resetsAt}`;
  return code === harnessRateCode ? 'after the rate wait' : 'after the fixed wait';
}
const harnessWaitStop = (code: string, quota: HarnessWait): RoundStop => [
  code,
  `${harnessStopCauses[code]!.replace('%s', quota.credential ?? 'a reviewer credential')}; the own boot is stopped and the review round is redone ` +
    `by itself ${redoneAfter(code, quota)}, charging nothing.`,
  quota,
];
/**
 * The stop of a round whose reviewers' credentials are in a Harness wait at `now` (the registry's, with the waits the Works recorded
 * before it): none of them starts, and the Work waits for it too. It is a reading of a wait that exists, never a new failure.
 */
export function quotaWaitOf(waits: CredentialWaits | undefined, credentials: readonly (string | null)[], now: string): RoundStop | null {
  const waiting = credentialHold(waits, credentials, now);
  return waiting ? harnessWaitStop(waiting.code, { resetsAt: waiting.notBefore, credential: waiting.credential, existing: true }) : null;
}
/** Why the round stops once both reviewers ended: a refused credential, the Harness quota or rate limit (waits), or the retry limit; else null. */
export function roundStopOf(rounds: readonly ReviewRoundView[], retryLimited: boolean, credentialOf: (role: ReviewerRole) => string | null): RoundStop | null {
  // A credential the Harness refused to a reviewer: no retry fixes it, and the operator renews it before a new round.
  const decide = 'then decide: `factory resume <work> --new-review-round --request-id <id>` or `factory cancel <work>`.';
  if (credentialRefusedRoles(rounds).length)
    return [
      reviewerCredentialCode,
      `The Harness refused the credential of a reviewer; nothing is retried. The own boot is stopped now.` +
        `${providerSaid(providerRefusals(rounds, 'WORKER_CREDENTIAL_REFUSED'))} ${credentialRenewal}; ${decide}`,
    ];
  // The model's provider refused a reviewer's request for good: no retry fixes it either.
  if (failedRoles(rounds, 'WORKER_PROVIDER_REFUSED').length)
    return [
      reviewerProviderRefusedCode,
      `The model's provider refused the request of a reviewer for good; nothing is retried. The own boot is stopped now.` +
        `${providerSaid(providerRefusals(rounds, 'WORKER_PROVIDER_REFUSED'))} ${opencodeGoRefusalFix}; ${decide}`,
    ];
  // A model the Harness does not know: only the Operator fixes it, so it is neither retried nor waited for.
  if (modelNotFoundRoles(rounds).length)
    return [
      reviewerModelCode,
      `The Harness does not know the model of a reviewer; nothing is retried. The own boot is stopped now. ${reviewerModelFix}; ${decide}`,
    ];
  const quota = harnessLimitedReview(rounds);
  if (quota) return harnessWaitStop(quota.code, limitedWait(quota, credentialOf(quota.role)));
  // Operator decision 2026-11-15: two failed retries of the same role in this round hold the Execution, whatever budget remains.
  if (!retryLimited) return null;
  return [
    'REVIEWER_RETRY_LIMIT',
    'A reviewer failed again after its 2 automatic retries in this round; nothing more is retried. The own boot is stopped now (ticket 51); then decide: ' +
      '`factory resume <work> --new-review-round --request-id <id>` or `factory cancel <work>`.',
  ];
}
const harnessHeldStops: Record<string, { why: string; waiting: string }> = {
  [harnessQuotaCode]: { why: 'the Harness quota of a reviewer ran out', waiting: 'the quota reset' },
  [harnessCreditsCode]: { why: 'the credit balance of a reviewer ran out', waiting: 'the fixed wait' },
  [harnessRateCode]: { why: "the provider's rate limit stopped a reviewer", waiting: 'the rate wait' },
};
/** A review round held for a wait with nothing running: the operator's decision on a reviewer stop, or the reset of a reviewer's Harness quota. */
export function heldRoundStop(work: { execution?: Pick<ExecutionView, 'executionId' | 'state' | 'held'> | null } | null | undefined, executionId: string) {
  const execution = work?.execution;
  const held = execution?.executionId === executionId && execution.state === 'held' ? execution.held : null;
  const harness = held ? harnessHeldStops[held.code] : undefined;
  if (harness) return { code: held!.code, ...harness };
  if (!held || !isReviewerStop(held.code)) return null;
  return { code: held.code, why: 'a reviewer stopped the review round and the Operator must decide', waiting: 'the operator decision' };
}

// Transient model/transport/worker failures of a reviewer whose activity is known to have ended (spec §4.4 "Recuperação transitória de
// modelo/transporte/worker"). Configuration, authorization, correlation/integrity and session-safety failures are never retried.
const transient = new Set([
  'WORKER_PROVIDER_UNAVAILABLE',
  'WORKER_INTERRUPTED',
  'WORKER_CHANNEL_CLOSED',
  'WORKER_EXECUTION_UNCERTAIN',
  'WORKER_START_UNCERTAIN',
  'TOOL_CHANNEL_CLOSED',
  'REVIEWER_INTERRUPTED',
  'OPINION_MISSING',
  'REVIEW_VERDICT_INVALID',
  'REVIEW_VERDICT_ROLE_MISMATCH',
  'REVIEW_VERDICT_BASIS_INVALID',
  'REVIEW_VERDICT_TOO_LARGE',
  // Ticket 57: the reviewer's own request/tool budget closed its session (Host count). The model is not deterministic (pilot 2: the retried
  // Spec concluded within the same budget), so it is retried like an interruption, within the per-round limit below.
  'REVIEWER_BUDGET_EXHAUSTED',
  // Ticket 59: the owner could not deliver a secret-sync ACK in time or at all (transport, like a lost channel). Every other refused sync
  // (`WORKER_SECRET_SYNC_LIMIT`, replay, schema...) is a Host protocol/limit fact and blocks.
  'WORKER_SECRET_SYNC_TIMEOUT',
  'WORKER_SECRET_SYNC_SEND',
]);
/**
 * Operator decision 2026-11-15: at most TWO retries per role per round (attempt 3 is the last); the next failure stops the Execution
 * (`REVIEWER_RETRY_LIMIT`, ticket 51) for the operator's decision. Ticket 57: this is the reviewers' OWN limit. A reviewer retry no longer
 * reserves or consumes the Work's `recoveries` (pilot 2: three Spec retries spent all three, and the Builder's later interruption found none
 * left). Recorded in the release (`productionProfile.limits.reviewerRetriesPerRound`).
 */
export const maxReviewerRetries = reviewerRetriesPerRound;

export type RetryDecision =
  /** `fresh`: the new attempt starts a NEW reviewer session (never the continued one whose reads the Host does not count). */
  | { kind: 'retry'; attempt: number; waitSeconds: number; fresh?: true }
  | {
      kind: 'not-retried';
      code: 'REVIEWER_CESSATION_UNCONFIRMED' | 'REVIEWER_FAILURE_NOT_TRANSIENT' | 'PROPOSAL_CHANGED' | 'PROPOSAL_IDENTITY_UNKNOWN' | 'REVIEWER_RETRY_LIMIT';
    }
  | { kind: 'none' };

/** Launch refusals known to precede any launch: the reviewer never ran. */
const preLaunchRefusals = new Set(['WORKER_LAUNCH_INVALID', 'STALE_TOOL_CONTEXT', 'WORKER_EXECUTION_NOT_ENABLED', 'WORKER_PROFILE_NOT_CONFIGURED']);
/** The reviewer end a refused launch records, with the concrete error that refused it (`code`: null when it named none). */
export type LaunchRefusal = { failure: string; cessation: 'never-started' | 'unconfirmed'; launch?: { code: string; waitSeconds?: number } };
/**
 * Only a refusal known to precede any launch proves the reviewer never ran: the worker refusals above, and a GitHub refusal that passes by
 * itself, which the activation meets before it launches anything. Anything else may have launched it. The concrete error is always kept.
 */
export function launchRefusal(code: string | null, waitSeconds?: number): LaunchRefusal {
  const known = code !== null && (preLaunchRefusals.has(code) || isGitHubWait(code));
  const window = code === 'GITHUB_RATE_LIMITED' && waitSeconds !== undefined ? { waitSeconds } : {};
  return {
    failure: known ? 'REVIEWER_UNAVAILABLE' : 'REVIEWER_LAUNCH_UNCERTAIN',
    cessation: known ? 'never-started' : 'unconfirmed',
    ...(code === null ? {} : { launch: { code, ...window } }),
  };
}
/** The proposal identity re-observed is NOT the one the round started on (or cannot be shown to be): never reviewed on the old input. */
export function identityChange(before: ProposalIdentity | null, now: ProposalIdentity | null): 'PROPOSAL_CHANGED' | 'PROPOSAL_IDENTITY_UNKNOWN' | null {
  if (before?.status !== 'observed' || now?.status !== 'observed' || !before.consistent || !now.consistent) return 'PROPOSAL_IDENTITY_UNKNOWN';
  if (before.sha256 !== now.sha256 || before.indexSha256 !== now.indexSha256) return 'PROPOSAL_CHANGED';
  return null;
}

const unreadCode = 'REQUIRED_INPUT_NOT_FULLY_READ';
/**
 * An opinion the Host downgraded to `incomplete` ONLY because a required input was not read to the end in that
 * invocation. A continued session already holds the file and does not read it again, while the Host counts reads per invocation; so it gets
 * ONE new attempt in a new session, unless an earlier attempt of this round already ended incomplete. Any other incomplete is a real result.
 */
function rereadable(reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'attempts'>): boolean {
  const downgraded = reviewer.opinion?.conclusion === 'incomplete' ? reviewer.opinion.hostChecks.downgraded : [];
  return (
    reviewer.state === 'ended' &&
    downgraded.length === 1 &&
    downgraded[0] === unreadCode &&
    !(reviewer.attempts ?? []).some(item => item.opinion?.conclusion === 'incomplete')
  );
}
/** Why a reviewer's attempt may be obtained again: its failure, or an input left unread in a continued session; null otherwise. */
export function retryCause(reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'failure' | 'attempts'>): { code: string } | null {
  return reviewerFailure(reviewer) ?? (rereadable(reviewer) ? { code: unreadCode } : null);
}

/**
 * Whether ONE failed reviewer is re-obtained alone in the same round: only with its cessation known (completion observed
 * or never launched), a transient failure, a retry left in this round's own limit (`maxReviewerRetries`) and the proposal identity
 * re-observed EQUAL to the identity the round started on (same content and index, consistent). A changed or unknown proposal is never
 * retried: the round concludes on what it has and the next capture gets new opinions of BOTH reviewers. The Work's
 * `recoveries` are not consulted (they stay for Builder interruptions). A launch GitHub refused for a while (rate limit, transport) waits the
 * window GitHub gave (else the retry wait) and tries again without counting against that limit: the round never ends on it.
 */
export function retryDecision(input: {
  reviewer: Pick<ReviewerView, 'state' | 'opinion' | 'failure' | 'cessation' | 'attempt' | 'attempts'>;
  before: ProposalIdentity | null;
  now: ProposalIdentity | null;
}): RetryDecision {
  const failure = reviewerFailure(input.reviewer);
  if (!failure) return rereadDecision(input);
  if (input.reviewer.cessation !== 'completion-observed' && input.reviewer.cessation !== 'never-started')
    return { kind: 'not-retried', code: 'REVIEWER_CESSATION_UNCONFIRMED' };
  const waited = launchWait(failure);
  if (!waited && !transient.has(failure.code)) return { kind: 'not-retried', code: 'REVIEWER_FAILURE_NOT_TRANSIENT' };
  const attempt = (input.reviewer.attempt ?? 1) + 1;
  const counted = countedRetries(input.reviewer);
  if (counted > maxReviewerRetries) return { kind: 'not-retried', code: 'REVIEWER_RETRY_LIMIT' };
  const changed = identityChange(input.before, input.now);
  if (changed) return { kind: 'not-retried', code: changed };
  return { kind: 'retry', attempt, waitSeconds: retryWait(failure, counted) };
}
/** The wait before the next attempt: the window GitHub gave a refused launch, else the persisted wait of the next counted retry. */
function retryWait(failure: ReviewerFailure, counted: number): number {
  if (!launchWait(failure)) return reviewerRetryWait(counted + 1);
  return failure.launch?.waitSeconds ?? reviewerRetryWait(counted + 2);
}

/** The unread input stays an incomplete result whenever it cannot be re-read: never a failure, never REVIEWER_RETRY_LIMIT. */
function rereadDecision(input: Parameters<typeof retryDecision>[0]): RetryDecision {
  const attempt = (input.reviewer.attempt ?? 1) + 1;
  if (!rereadable(input.reviewer) || input.reviewer.cessation !== 'completion-observed' || attempt > 1 + maxReviewerRetries) return { kind: 'none' };
  if (identityChange(input.before, input.now)) return { kind: 'none' };
  return { kind: 'retry', attempt, waitSeconds: reviewerRetryWait(attempt), fresh: true };
}

/**
 * A discovered opinion record is incorporated ONLY when it is the complete opinion of exactly this request: role, round, attempt, invocation
 * and handoff index. Its conclusion is kept as is — a recorded failure/cancellation stays a failure (never zero findings).
 */
export function incorporable(
  opinion: ReviewOpinion,
  expected: { role: ReviewerRole; round: number; attempt: number; invocationId: string; handoffIndexSha256: string },
): boolean {
  return (
    opinion.role === expected.role &&
    opinion.round === expected.round &&
    opinion.attempt === expected.attempt &&
    opinion.invocationId === expected.invocationId &&
    opinion.input.handoffIndexSha256 === expected.handoffIndexSha256
  );
}

/** Operator decision 2026-11-15: opinions are carried ONLY into an operational recovery; after an administrative stop both review again. */
export function carryBasis(interruption: ExecutionView['interruption'] | undefined): string | null {
  return interruption?.reason === 'OPERATIONAL_RECOVERY' ? interruption.previousExecutionId : null;
}

/** An Execution that only waited for the provider: it ended on a Harness wait with its cessation confirmed, before any reviewer ran. */
const waitedForProvider = (execution: Pick<ExecutionView, 'end' | 'review'>) =>
  execution.end?.outcome === 'failure' &&
  isHarnessWait(execution.end.code) &&
  execution.end.cessation === 'confirmed' &&
  !(execution.review?.rounds ?? []).some(round => (round.kind ?? 'review') === 'review');

/**
 * The Execution an operational recovery carries opinions from: the one it recovers or, when that one only waited for the provider before any
 * reviewer ran (its Builder met a limit of its own credential), the one it was itself a recovery of, and so on. The waits of the provider
 * thus never cost a valid opinion; any other end of an Execution stops the walk at it.
 */
export function carryOrigin<T extends Pick<ExecutionView, 'executionId' | 'end' | 'review' | 'interruption'>>(
  executions: readonly T[],
  basisId: string | null,
): T | null {
  const visited = new Set<string>();
  let execution = executions.find(item => item.executionId === basisId) ?? null;
  while (execution && waitedForProvider(execution)) {
    if (visited.has(execution.executionId)) return null;
    visited.add(execution.executionId);
    const basis = carryBasis(execution.interruption);
    execution = executions.find(item => item.executionId === basis) ?? null;
  }
  return execution;
}

/** The interrupted round a recovery Execution may carry opinions from: the LAST review round of the interrupted Execution, if its cessation is confirmed. */
export function carrySource(
  previous: Pick<ExecutionView, 'executionId' | 'end' | 'review' | 'request'> | null | undefined,
): { executionId: string; round: ReviewRoundView } | null {
  if (!previous || previous.end?.cessation !== 'confirmed') return null;
  const round = [...(previous.review?.rounds ?? [])].reverse().find(item => (item.kind ?? 'review') === 'review');
  if (!round || round.handoff.status !== 'captured' || !round.handoff.summary) return null;
  return { executionId: previous.executionId, round };
}

const carriable = (opinion: ReviewOpinion | null | undefined): opinion is ReviewOpinion =>
  Boolean(opinion && ['clean', 'findings'].includes(opinion.conclusion));

type PackRef = { name: string; manifestSha256: string } | string | null | undefined;
/** Canonical pack identity: the seed name without its `factory/skill-pack/` prefix and the manifest hash when known (never key order). */
export function packIdentity(pack: PackRef): { name: string; manifestSha256: string | null } | null {
  if (!pack) return null;
  const name = (typeof pack === 'string' ? pack : pack.name).replace(/^factory\/skill-pack\//, '');
  return { name, manifestSha256: typeof pack === 'string' ? null : pack.manifestSha256 };
}
type ReviewerPolicy = { modelBudget?: string | undefined; imageSourceMaxBytes?: number | undefined };
const policyKey = (reviewer: ReviewerPolicy) => JSON.stringify([reviewer.modelBudget ?? null, reviewer.imageSourceMaxBytes ?? null]);
/**
 * The reviewer profile of the interrupted round and of this capture are the same: same pack (name AND manifest — a side without a manifest
 * never matches, it cannot be demonstrated) and the same reviewer policy fields. Never a serialized-object comparison.
 */
export function sameReviewProfile(a: { skillPack: PackRef; reviewer: ReviewerPolicy }, b: { skillPack: PackRef; reviewer: ReviewerPolicy }): boolean {
  const left = packIdentity(a.skillPack),
    right = packIdentity(b.skillPack);
  const packs =
    left === null && right === null
      ? true
      : Boolean(left && right && left.name === right.name && left.manifestSha256 !== null && left.manifestSha256 === right.manifestSha256);
  return packs && policyKey(a.reviewer) === policyKey(b.reviewer);
}
/** The profile a round records (`versions.profile`) and a carry compares against: ONE construction for both sides. */
export function reviewProfile(
  request: Pick<ExecutionView['request'], 'skillPack' | 'policies'>,
  reviewer: ReviewRoundView['versions']['profile']['reviewer'],
): ReviewRoundView['versions']['profile'] {
  return {
    skillPack: request.skillPack ? { name: request.skillPack.name, manifestSha256: request.skillPack.manifestSha256 } : null,
    builder: request.policies,
    reviewer: { ...reviewer },
  };
}

export type CarryPlan = Partial<Record<ReviewerRole, { opinion: ReviewOpinion; from: CarriedOpinionView }>>;
/**
 * Pure (spec §5.6/§6.4/V-08): which opinions of the interrupted round are still current for this capture. Only when the capture is the SAME
 * proposal in the SAME context (`sameProposal`), with the same skill pack and reviewer profile; then each role's concluded opinion that is
 * correlated to its own request of that round — recorded, or `discovered` in Records for an outcome whose notification was lost — is carried;
 * every other role is reviewed again. A changed proposal carries nothing: both reviewers give new current opinions.
 */
export function carryPlan(input: {
  source: { executionId: string; round: ReviewRoundView } | null;
  summary: ProposalHandoff;
  identity: ProposalIdentity | null;
  profile: ReviewRoundView['versions']['profile'];
  discovered?: Partial<Record<ReviewerRole, ReviewOpinion | null>>;
}): CarryPlan {
  const source = input.source;
  const before = source?.round.handoff.summary;
  if (!source || !before?.content || !sameProposal({ now: input.summary, identity: input.identity, before })) return {};
  if (!sameReviewProfile(source.round.versions.profile, input.profile)) return {};
  const plan: CarryPlan = {};
  for (const role of reviewerRoles) {
    const reviewer = source.round.reviewers[role];
    const attempt = reviewer.attempt ?? 1;
    const expected = { role, round: source.round.round, attempt, invocationId: reviewer.invocationId, handoffIndexSha256: before.indexSha256 };
    // Only a COMPLETE result is carried (clean/findings); an incomplete opinion (limitation, unread input) is reviewed again.
    const recorded = reviewer.state === 'ended' && carriable(reviewer.opinion) && incorporable(reviewer.opinion, expected) ? reviewer.opinion : null;
    const found = !recorded && outcomeUnrecorded(reviewer) ? (input.discovered?.[role] ?? null) : null;
    const opinion = recorded ?? (found && carriable(found) && incorporable(found, expected) ? found : null);
    if (!opinion) continue;
    plan[role] = {
      opinion,
      from: {
        executionId: source.executionId,
        round: source.round.round,
        attempt,
        invocationId: reviewer.invocationId,
        indexSha256: before.indexSha256,
        contentSha256: before.content.sha256,
        discovered: !recorded,
      },
    };
  }
  return plan;
}

/** Reviewers of the interrupted round whose outcome was never recorded: their complete opinion may sit in Records (lost notification). */
export const undiscovered = (round: ReviewRoundView | null | undefined): ReviewerRole[] =>
  !round ? [] : reviewerRoles.filter(role => !concluded(round.reviewers[role].opinion) && outcomeUnrecorded(round.reviewers[role]));
/** No outcome reached Control: still requested/started, unconfirmed, or recorded by ticket 26's reconciliation as interrupted with the boot. */
function outcomeUnrecorded(reviewer: Pick<ReviewerView, 'state' | 'cessation' | 'failure' | 'opinion'>): boolean {
  if (reviewer.opinion) return false;
  return (
    reviewer.state === 'requested' ||
    reviewer.state === 'started' ||
    reviewer.cessation === 'unconfirmed' ||
    (reviewer.state === 'failed' && reviewer.cessation === 'boot-ceased' && reviewer.failure?.code === 'EXECUTION_INTERRUPTED')
  );
}

/** Round reasons for failures that were not re-obtained (explicit, never zero findings). */
export const notRetriedReasons = (round: Pick<ReviewRoundView, 'reviewers'>): string[] =>
  reviewerRoles.flatMap(role => (round.reviewers[role].notRetried ? [`${role.toUpperCase()}_NOT_RETRIED:${round.reviewers[role].notRetried!.code}`] : []));

const fenced = (text: string) => {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map(run => run[0].length));
  const fence = '`'.repeat(Math.max(3, longest + 1));
  return `${fence}\n${text}\n${fence}`;
};
/**
 * Spec §5.6 ("Entrega ao SDK antes de checkpoint perdido não comprova consumo; reconstruir continuação com evidências/efeitos observados"):
 * the preserved review state of an interrupted Execution for its substitute session — the last round's conclusion and each reviewer's
 * effective opinion or explicit failure/unknown outcome, and whether its delivery was confirmed. Context only: the substitute treats the
 * findings of the results it receives at its next handoff, never these, so no treatment or charge is duplicated. Bounded.
 */
export function preservedReviewContext(rounds: readonly ReviewRoundView[], maxBytes = 12000, options: { carry: boolean } = { carry: true }): string | null {
  const round = [...rounds].reverse().find(item => (item.kind ?? 'review') === 'review');
  if (!round) return null;
  const reviewers = reviewerRoles.map(role => {
    const reviewer = round.reviewers[role];
    const failure = reviewerFailure(reviewer);
    return concluded(reviewer.opinion) && !failure
      ? {
          role,
          conclusion: reviewer.opinion.conclusion,
          findings: reviewer.opinion.findings.map(item => ({ id: item.id, basis: item.basis, location: item.location, summary: item.summary.slice(0, 300) })),
        }
      : { role, conclusion: failure ? 'failure' : 'unknown', code: failure?.code ?? 'OUTCOME_NOT_RECORDED', findings: [] };
  });
  const delivery = round.delivery?.outcome ?? 'not-requested';
  const head =
    `PRESERVED REVIEW STATE of the previous Execution — round ${round.round} (${round.state}; conclusion ${round.conclusion ?? 'not concluded'}; ` +
    `delivery to the previous Builder session: ${delivery}${delivery === 'delivered' ? ', not proof that it was consumed' : ''}). Content ` +
    `${round.handoff.summary?.content?.sha256 ?? 'unknown'} at HEAD ${round.handoff.summary?.head ?? 'unknown'}. This is context only: inspect the current ` +
    (options.carry
      ? 'state; when you hand off, the Factory re-obtains only what is missing and keeps the valid opinions if the proposal is unchanged; '
      : 'state; when you hand off, the Factory obtains new opinions of both reviewers; ') +
    'treat the findings of the results it then delivers to you ' +
    '(their round), never these.\n';
  let body = JSON.stringify(reviewers);
  if (Buffer.byteLength(head + body) > maxBytes)
    body = JSON.stringify(reviewers.map(item => ({ role: item.role, conclusion: item.conclusion, findings: item.findings.map(finding => finding.id) })));
  if (Buffer.byteLength(head + body) > maxBytes) body = JSON.stringify(reviewers.map(item => ({ role: item.role, conclusion: item.conclusion })));
  return head + fenced(body);
}

/**
 * Reviewers share the Execution's boot: its confirmed cessation is theirs. A round interrupted before both opinions were incorporated
 * keeps every complete opinion already recorded; a reviewer still requested/started is recorded failed (`EXECUTION_INTERRUPTED`, cessation
 * `boot-ceased`) — never adopted, re-delivered or concluded green. Re-obtaining a single reviewer is the partial round recovery above; the
 * Work recovers through the queue.
 */
export function settleInterruptedReviews(rounds: readonly ReviewRoundView[], now: string) {
  for (const round of rounds) {
    if (round.state !== 'reviewing') continue;
    for (const reviewer of Object.values(round.reviewers)) interruptReviewer(reviewer, now);
    if (!round.reasons.includes('EXECUTION_INTERRUPTED')) round.reasons = [...round.reasons, 'EXECUTION_INTERRUPTED'];
  }
}
function interruptReviewer(reviewer: ReviewerView, now: string) {
  if (reviewer.state !== 'requested' && reviewer.state !== 'started' && reviewer.cessation !== 'unconfirmed') return;
  Object.assign(reviewer, {
    state: reviewer.state === 'ended' ? reviewer.state : 'failed',
    endedAt: reviewer.endedAt ?? now,
    failure: reviewer.failure ?? { code: 'EXECUTION_INTERRUPTED' },
    cessation: 'boot-ceased',
  });
}

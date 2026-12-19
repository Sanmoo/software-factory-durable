import {
  branchStateLabel,
  checkpointCommitSubject,
  pushCommand,
  workflowPatchPath,
  workflowsDirectory,
  type CheckpointOutcome,
  type PreservationObservation,
  type PushPolicy,
} from '../../contracts/index.js';
import type {
  AcceptedMergeMethods,
  FactoryAppIdentity,
  OriginObservation,
  PreservationOccasion,
  PreservationView,
  PublicationView,
  SessionRef,
} from '../types.js';
import type { OriginComparison } from './boot-notice.js';
import { reconciliationInForce } from './reconciliation.js';
import { pushedByApp, type PushActivity } from './publication.js';
import { githubWaitDefaultSeconds, isGitHubWait } from './github-wait.js';
import { rebaseOnly } from './checks.js';
import type { BuilderPrompt } from './builder-activation.js';
import {
  checkpointCommitDetail,
  checkpointCommitRefusalCode,
  checkpointRefusal,
  checkpointUnkept,
  correctionPushPolicy,
  gateRefusalLimit,
  mergeCommitDetail,
  mergeCommitRefusalCode,
  publicationPreservationLines,
  unpublishedRefusal,
  workflowsDetail,
  workflowsRefusalCode,
  type GateDecision,
  type GateLease,
  gateObservationUnavailableCode,
  type GateRefusal,
  type GateRefusalCode,
} from './preservation.js';

// The preservation gate of the Work branch: what it accepts, why it refuses, whose an origin tip is, the lease a correction is published
// over, and the loop that returns a refusal to the Builder until it accepts or three refusals end the boot. Everything that touches the
// world is an injected function; no I/O, clock or randomness of its own.

/** What Control's own read of `origin` showed of the Work branch, in a refusal. */
const originShown = (origin: OriginObservation | null) =>
  origin?.state === 'present' ? origin.sha : origin?.state === 'absent' ? 'branch absent' : origin?.code;
/**
 * Preservation is concluded only when the guest's workspace is clean (untracked files that are not ignored included), it holds no
 * stash, its checkout is on the Work branch, and its HEAD is the tip of the Work branch as `ls-remote` answered it in the guest AND as
 * Control's own read of `origin` shows it. Dirty workspace, stash, an off-branch checkout, unpublished commit, unavailable remote and a
 * tip Control cannot confirm each refuse under their own reason; the local state comes first because it is what the Builder corrects
 * first. A null `origin` (not read) confirms nothing.
 */
const refusedDecision = (code: GateRefusalCode, detail: string, observation?: string): GateDecision => ({
  outcome: 'refused',
  code,
  detail: detail.slice(0, 400),
  ...(observation === undefined ? {} : { observation }),
});
const refusedFrom = (refusal: GateRefusal): GateDecision => refusedDecision(refusal.code, refusal.detail, refusal.observation);
/** A refusal decision as the refusal the caller keeps and the loss names. */
const refusalOf = (decision: Extract<GateDecision, { outcome: 'refused' }>): GateRefusal => ({
  code: decision.code,
  detail: decision.detail,
  ...(decision.observation === undefined ? {} : { observation: decision.observation }),
});

/** What the guest's own workspace refuses: dirty, stashed, or off the Work branch. */
function localRefusal(observation: Extract<PreservationObservation, { status: 'observed' }>, branch: string | null): GateRefusal | null {
  if (observation.modified > 0) return { code: 'WORKSPACE_MODIFIED', detail: `${observation.modified} tracked path(s) with uncommitted changes` };
  if (observation.untracked > 0) return { code: 'WORKSPACE_UNTRACKED', detail: `${observation.untracked} untracked file(s) not ignored` };
  if (observation.stashes > 0) return { code: 'STASH_PRESENT', detail: `${observation.stashes} stash entr(ies)` };
  if (branch !== null && observation.branch !== branch)
    return {
      code: 'BRANCH_MISMATCH',
      detail: `the checkout is not on the Work branch '${branch}': found ${branchStateLabel(observation.branch, observation.head)}`,
    };
  return null;
}
/**
 * What a repository that does not let the Factory change workflows refuses, before anything of the remote is looked at: a
 * commit to send (one the Work branch on origin does not hold yet) that changes `.github/workflows/`. With `workflows` true, or a listing the
 * guest did not make, no path is checked.
 */
function workflowsRefusal(observation: Observed, workflows: boolean): GateRefusal | null {
  const listed = observation.workflows;
  if (workflows || listed?.state !== 'listed' || listed.changed === 0) return null;
  return { code: workflowsRefusalCode, detail: workflowsDetail(listed.changed, listed.since, observation.head) };
}
/** What the remote refuses: a HEAD that is not the Work branch tip the guest and Control both see. */
function remoteRefusal(observation: Extract<PreservationObservation, { status: 'observed' }>, origin: OriginObservation | null): GateRefusal | null {
  const { head, remote } = observation;
  if (remote.state === 'unavailable') return { code: 'REMOTE_UNAVAILABLE', detail: 'origin did not answer ls-remote from the guest' };
  if (remote.state === 'absent') return { code: 'HEAD_NOT_PUBLISHED', detail: `HEAD ${head} is not published: the Work branch does not exist on origin` };
  if (remote.sha !== head) return { code: 'HEAD_NOT_PUBLISHED', detail: `HEAD ${head} is not the tip of the Work branch on origin (${remote.sha})` };
  if (origin?.state !== 'present' || origin.sha !== head)
    return {
      code: 'REMOTE_UNCONFIRMED',
      detail: `the Factory's own read of origin does not confirm HEAD ${head} as the Work branch tip (${originShown(origin)})`,
    };
  return null;
}
function gateDecision({
  observation,
  origin,
  branch,
  workflows,
}: {
  observation: PreservationObservation;
  origin: OriginObservation | null;
  /** The Work branch to require, or null to ignore the checkout branch (the checkpoint already published HEAD on it). */
  branch: string | null;
  /** Whether the repository lets the Factory change workflows. */
  workflows: boolean;
}): GateDecision {
  if (observation.status !== 'observed')
    return refusedDecision(
      gateObservationUnavailableCode,
      `the guest workspace could not be observed (${observation.code}${observation.detail ? `: ${observation.detail}` : ''})`,
      observation.code,
    );
  const local = localRefusal(observation, branch) ?? workflowsRefusal(observation, workflows);
  if (local) return refusedFrom(local);
  const remote = remoteRefusal(observation, origin);
  if (remote) return refusedFrom(remote);
  return { outcome: 'accepted', commit: observation.head };
}

/**
 * `lease`: the origin tip Control read and recorded with an earlier refusal of the same return of control. An unpublished HEAD over an
 * origin that moved away from it is a divergence: no correction can publish over that tip, and the lease is never captured again.
 */
function leaseDivergence(decision: GateDecision, origin: OriginObservation, lease: string | null): GateDecision {
  if (!lease || !unpublishedRefusal(decision) || origin.state !== 'present' || origin.sha === lease) return decision;
  return {
    outcome: 'refused',
    code: 'REMOTE_DIVERGED',
    detail: `origin moved to ${origin.sha} after the Factory read ${lease}: the lease is never captured again`,
  };
}

/**
 * The tips the Work records as pushed by someone else: the current tip of every divergence the Factory detected and the remote a pending
 * reconciliation incorporates. A divergence whose discard the operator authorized is excluded: discarding it is that answer's decision.
 * A tip the Work does not record is not the Factory's own for that (`humanTip`).
 */
export function humanTips(publication: Pick<PublicationView, 'divergences' | 'reconciliation'> | null | undefined): string[] {
  const detected = (publication?.divergences ?? []).filter(item => item.state !== 'discard-authorized').map(item => item.current);
  const inForce = publication ? reconciliationInForce(publication) : null;
  const pending = inForce?.mode === 'incorporate' ? [inForce.authorizedRemote] : [];
  return [...new Set([...detected, ...pending])];
}
/**
 * What tells whose an origin tip is. `human`: the tips the Work records as pushed by someone else (`humanTips`). `preserved`: the commits
 * the gate confirmed (`preservedHeads`). `activity`: the push activity of the Work branch as Control itself read it (absent when it was not
 * read), with `app`, the pinned Factory App (null when unknown).
 */
export type TipFacts = { human: readonly string[]; preserved: readonly string[]; activity?: PushActivity | undefined; app: FactoryAppIdentity | null };
/**
 * Whether an origin tip is one a correction must never replace. A tip is the Factory's own only when the gate confirmed it, or when the
 * branch's push activity shows that the Factory App moved the branch to it (the discovery's criterion for its own work in progress, never
 * the guest's word); every other tip is someone else's push, even one the discovery did not record yet. A tip the Work records as
 * human stays human whatever the activity says. It fails closed: an activity that is unread, truncated or that does not show the push
 * to this tip yet proves nothing, so the tip counts as human. Known shortcut: the activity is read on one page of 100 entries and a
 * full page counts as truncated, so on a Work branch with 100 pushes or more every work in progress counts as human; that costs a
 * dirtier history (the old work in progress kept under its rewrite), never a lost commit.
 */
export const humanTip = (sha: string, facts: TipFacts): boolean =>
  facts.human.includes(sha) || !(facts.preserved.includes(sha) || (facts.app !== null && pushedByApp(facts.activity, sha, facts.app)));
/** Whether a check takes the lease of its return of control: none was taken yet and the HEAD is unpublished. */
const capturesLease = (decision: GateDecision, current: GateLease | null) => current === null && unpublishedRefusal(decision);
/**
 * The lease of a return of control: kept once taken; else the origin tip Control read for an unpublished HEAD, marked human unless it is
 * the Factory's own (`humanTip`).
 */
const gateLease = (current: GateLease | null, decision: GateDecision, origin: OriginObservation | null, facts: TipFacts): GateLease | null =>
  // An unpublished HEAD is always checked on Control's read of origin.
  current ?? (unpublishedRefusal(decision) && origin!.state === 'present' ? { sha: origin!.sha, human: humanTip(origin!.sha, facts) } : null);
/**
 * An acceptance over a human lease stands only when Control's own comparison of the human tip with the accepted commit shows the tip is
 * an ancestor of it. A comparison that shows otherwise is a replaced human tip; one that is missing or did not conclude confirms nothing.
 */
function humanTipCheck(decision: GateDecision, lease: GateLease | null, comparison: OriginComparison | null): GateDecision {
  if (decision.outcome !== 'accepted' || !lease?.human || decision.commit === lease.sha) return decision;
  const { commit } = decision;
  if (comparison?.state === 'complete' && comparison.from === lease.sha && comparison.to === commit) {
    if (comparison.behindBy === 0) return decision;
    return {
      outcome: 'refused',
      code: 'HUMAN_TIP_REPLACED',
      detail: `${commit} does not contain ${lease.sha}, the commit someone else pushed to the Work branch: a correction never replaces it`,
    };
  }
  return {
    outcome: 'refused',
    code: 'REMOTE_UNCONFIRMED',
    detail: `the Factory's own comparison does not confirm that ${commit} contains ${lease.sha}, the commit someone else pushed to the Work branch`,
  };
}
/**
 * The seconds a refusal waits before the gate reads `origin` again, when it is only Control's own read of `origin` that GitHub refused for
 * a while (its rate limit, its transport): the window GitHub gave, a minute when it gave none. Nothing is wrong with the workspace, so the
 * Builder has nothing to correct and the refusal never counts toward the loss. Null for any other refusal.
 */
function gateWaitSeconds(refusal: GateRefusal, origin: OriginObservation | null): number | null {
  if (refusal.code !== 'REMOTE_UNCONFIRMED') return null;
  // Only an origin Control could not read carries why.
  const { cause, waitSeconds } = origin as { cause?: string; waitSeconds?: number };
  if (!isGitHubWait(cause)) return null;
  return waitSeconds ?? githubWaitDefaultSeconds;
}
/** Refusals no correction under the lease can resolve: origin left the leased tip, or a human tip was already replaced. */
const endingRefusals: readonly GateRefusalCode[] = ['REMOTE_DIVERGED', 'HUMAN_TIP_REPLACED'];
/** Refusals the Builder receives once per return of control and that never count toward the loss: a merge commit and a checkpoint. */
const onceWithoutCounting: readonly GateRefusalCode[] = [mergeCommitRefusalCode, checkpointCommitRefusalCode];
const uncounted = (code: GateRefusalCode) => onceWithoutCounting.includes(code);
/**
 * Whether a refusal that is no wait for GitHub ends the return of control as a loss: the last refusal, or a divergence; never a refusal
 * that is returned once and never counted.
 */
const endsReturn = (attempt: number, refusal: GateRefusal) =>
  !uncounted(refusal.code) && (attempt >= gateRefusalLimit || endingRefusals.includes(refusal.code));

/** A workspace the guest could observe. */
type Observed = Extract<PreservationObservation, { status: 'observed' }>;
/** The HEAD a refusal saw outside origin (local commits, or a branch not yet on origin), if any. */
const unpublishedHeads = (observation: PreservationObservation): string[] =>
  observation.status === 'observed' && !(observation.remote.state === 'present' && observation.remote.sha === observation.head) ? [observation.head] : [];
/** The bound of the commits to send whose workflow paths the guest listed; null when it listed none. */
const listedSince = (observation: Observed) => (observation.workflows?.state === 'listed' ? observation.workflows.since : null);
/** The HEAD the guest showed; null when it could not be observed. */
const headOf = (observation: PreservationObservation) => (observation.status === 'observed' ? observation.head : null);
/**
 * The refusals of a workspace that holds work nobody committed or stashed: the ones the Factory's own checkpoint can save, when no Builder
 * session is left to be asked. Every other refusal is no workspace to save.
 */
const uncommittedRefusals: readonly GateRefusalCode[] = ['WORKSPACE_MODIFIED', 'WORKSPACE_UNTRACKED', 'STASH_PRESENT'];
/**
 * The refusals the Factory's own checkpoint answers when no Builder session is left: the work nobody committed, an off-branch checkout
 * that may hold commits nobody published, and the commits of the Builder nobody published (published by the same push, which makes no
 * commit of the Factory when there is nothing left uncommitted).
 */
const checkpointRefusals: readonly GateRefusalCode[] = [...uncommittedRefusals, 'BRANCH_MISMATCH', 'HEAD_NOT_PUBLISHED'];
/** Whether the Factory's checkpoint can save what the refusal found: an off-branch checkout with HEAD already on the Work branch has nothing to publish. */
const checkpointable = (observation: PreservationObservation, code: GateRefusalCode) =>
  checkpointRefusals.includes(code) && (code !== 'BRANCH_MISMATCH' || unpublishedHeads(observation).length > 0);
/**
 * A commit known on origin, from which the checkpoint scans the commits of HEAD its push would publish: the tip Control read, else the tip
 * the guest saw there. Null when neither is known: the guest then scans what it knows on no remote.
 */
const checkpointPublished = (observation: Observed, origin: OriginObservation | null): string | null =>
  origin?.state === 'present' ? origin.sha : observation.remote.state === 'present' ? observation.remote.sha : null;

/** The lines of the instruction about the lease: integrate a human tip, never replace it; else publish only while origin is at the tip read. */
function leaseLines(input: { branch: string; remote: string; lease?: GateLease | null | undefined }): string[] {
  const { lease } = input;
  if (!lease)
    return ['- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.'];
  const rejected = 'If it is rejected, never fetch to retry with another lease: end your turn; the Factory decides.';
  if (!lease.human) return [`- The push replaces the Work branch only while origin is still at ${lease.sha}, the tip the Factory read. ${rejected}`];
  return [
    `- origin holds ${lease.sha}, a commit someone else pushed to the Work branch: it is never replaced. Before you publish, fetch it ` +
      `(git -C /workspace/checkout fetch ${input.remote} refs/heads/${input.branch}) and integrate it under your work: rebase your own commits onto ` +
      `${lease.sha} by default, or use the update strategy documented in the repository AGENTS.md. Never drop, squash, reorder or amend its commits ` +
      `and resolve any conflict yourself; ${lease.sha} must be an ancestor of your HEAD (the push checks it).`,
    '- The integrated commit enters as work in progress: the gates and the reviews cover it later, not in this activation.',
    `- The push publishes over exactly ${lease.sha}; a result that does not contain it is refused. ${rejected}`,
  ];
}

const occasionText: Record<PreservationOccasion, string> = {
  question: 'your Question is recorded and the environment is about to be shut down while the answer is awaited',
  'ci-wait': 'your activation ended and the environment is about to be shut down while GitHub (CI, readiness) is awaited',
  'planned-swap': 'this environment is about to be replaced by a new one',
  'substitute-end': 'your activation ended and the environment is about to be shut down',
  'boot-end': 'the environment is about to be shut down',
};

/** The line that names the refusal: its place among the refusals that make the loss, or that it is returned once and never counted. */
const refusedLine = ({ refusal, attempt }: { refusal: GateRefusal; attempt: number }) =>
  uncounted(refusal.code)
    ? `The gate refused, once and without counting toward the loss: ${refusal.code}: ${refusal.detail}`
    : `The gate refused (refusal ${attempt} of ${gateRefusalLimit}; after ${gateRefusalLimit} in a row this environment is ended and what is not on origin is LOST): ${refusal.code}: ${refusal.detail}`;
/**
 * The refusal returned to the Builder, in the same return of control, for correction. It names the reason and the ONE push the Builder
 * Host allows in this activation (`push`, the one its activation receives), and its text follows the family of that push: under the push
 * of work in progress it asks to commit that work, says how the push is leased and that publishing work in progress needs no pull request
 * and never authorizes versioning secrets or improper data; under the Publication push (a Publication Execution) nothing is committed: it
 * asks for the verified head on origin.
 */
export function gateCorrectionPrompt(input: {
  occasion: PreservationOccasion;
  /** `permitted` false when the repository does not let the Factory change workflows; `since` bounds the commits the push would send. */
  workflows: { permitted: boolean; since: string | null };
  refusal: GateRefusal;
  attempt: number;
  branch: string;
  /** The branch the Work started over, which a rebase replays its commits onto. */ base: string;
  /** The remote token of the push, for the fetch of a human tip or of the base. */ remote: string;
  push: PushPolicy;
  pullRequest: boolean;
}): string {
  return [
    `Factory preservation gate: ${occasionText[input.occasion]}. This environment keeps NO disk: whatever is not on the Work branch ${input.branch} on origin is lost.`,
    refusedLine(input),
    'Correct exactly that, in /workspace/checkout, and end your turn; the Factory checks again by itself. The gate accepts only: no uncommitted change, no untracked ' +
      `file that is not ignored, no stash, the checkout on the Work branch ${input.branch}, and HEAD equal to the tip of the Work branch on origin.`,
    ...(input.refusal.code === 'BRANCH_MISMATCH'
      ? [`- Put the checkout on the Work branch '${input.branch}' (for example: git -C /workspace/checkout checkout ${input.branch}).`]
      : []),
    ...(input.refusal.code === mergeCommitRefusalCode
      ? [
          `- Redo the update of the Work branch over its base ${input.base} by rebase, never by merge: git -C /workspace/checkout fetch ${input.remote} ` +
            `refs/heads/${input.base} && git -C /workspace/checkout rebase FETCH_HEAD replays your own commits without the merge commit; resolve any conflict yourself in them.`,
        ]
      : []),
    ...(input.refusal.code === checkpointCommitRefusalCode
      ? [
          `- Rewrite each automatic checkpoint commit in the Work's range (subject "${checkpointCommitSubject}"): give it a message that says what it ` +
            'changes with git -C /workspace/checkout commit --amend, or fold it into your own next commit (keep its content and commit it together with ' +
            'your next change); no commit with that subject may stay in the branch.',
          `- Then publish with the leased push below, on ${input.push.expected ?? 'the tip the Factory read'}, the Factory's own tip the gate read: ` +
            'the lease replaces only that tip.',
        ]
      : []),
    // A Publication Execution only publishes the verified head: it rewrites no commit, so the refusal detail is all it is told.
    ...(input.refusal.code === workflowsRefusalCode && input.push.wip ? workflowsCorrectionLines(input.workflows.since) : []),
    ...(input.push.wip ? wipCorrectionLines(input) : publicationPreservationLines(input.push)),
    'Do not continue the implementation, do not ask questions and do not hand off for review in this activation.',
  ].join('\n');
}

/**
 * The steps of a correction of commits to send that change `.github/workflows/`: keep the change as a patch, take it out of the
 * Builder's own commits, never touch a commit that is someone else's, and leave the change to the Workflow patch the Factory reads with the
 * delivery of the Proposal (the same way as the workflow instruction).
 */
function workflowsCorrectionLines(since: string | null): string[] {
  const from = since ?? '<the Work branch tip on origin, or the base commit>';
  return [
    `- This repository does not let the Factory change workflows (workflows: false): GitHub refuses to publish a change under ${workflowsDirectory}. ` +
      `The commits that hold it: git -C /workspace/checkout log --name-only --format=%H ${from}..HEAD -- ${workflowsDirectory}`,
    `- First keep the change as a patch outside the checkout: git -C /workspace/checkout diff ${from} HEAD -- ${workflowsDirectory} > ${workflowPatchPath}`,
    `- Take the change under ${workflowsDirectory} out of YOUR OWN commits among them and keep the rest of your work committed: rewrite them without those ` +
      `paths (for example, when every one of them is yours: git -C /workspace/checkout reset --soft ${from}, then ` +
      `git -C /workspace/checkout restore --source=${from} --staged --worktree -- ${workflowsDirectory}, and commit again).`,
    '- Never remove or rewrite a commit that is not yours (one someone else pushed, or one the Factory incorporated into the Work branch): if a commit ' +
      `that changes ${workflowsDirectory} is someone else's, stop: change nothing, say so in your final message and end your turn.`,
    `- The workflow change is never committed: it reaches the pull request as the Workflow patch at ${workflowPatchPath}, which the Factory ` +
      'reads with the delivery of your Proposal and publishes in a section of its own, as the workflow instruction of your Builder session says.',
  ];
}

/**
 * The origin tip a push of work in progress is leased on, as the gate read it (`correctionPushPolicy`): human when the push checks it as
 * an ancestor first. None for a push without a lease.
 */
const leaseOf = (push: PushPolicy): GateLease | null => (push.expected === null ? null : { sha: push.expected, human: push.ancestor !== undefined });
/** The steps of a correction of the work in progress: commit it, then the one push of the Work branch, leased as its push is. */
const wipCorrectionLines = (input: { branch: string; remote: string; push: PushPolicy; pullRequest: boolean; workflows: { permitted: boolean } }) => [
  '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
  ...(input.workflows.permitted
    ? []
    : [`- This repository does not let the Factory change workflows: never commit a change under ${workflowsDirectory} (GitHub refuses to publish it).`]),
  `- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): ${pushCommand(input.push)}`,
  ...leaseLines({ ...input, lease: leaseOf(input.push) }),
  input.pullRequest ? '- Do not open, close or edit pull requests here.' : '- No pull request is needed to publish work in progress; do not open one here.',
  'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: ' +
    'report the impediment instead of forcing the commit (say what blocks it as your final message) and end your turn.',
];

/** The commits the gate confirmed on `origin` for a Work: the Factory's own history on the Work branch. */
export const preservedHeads = (work: { preservation?: PreservationView | undefined }): string[] => [...(work.preservation?.heads ?? [])];
/** One kind of commit of the Work's own range: `unknown` when the read did not conclude, or was cut before showing one of that kind. */
export type OwnRangeCommits = { state: 'complete'; commits: readonly string[] } | { state: 'unknown'; code: string };
/**
 * The commits of the Work's own range over its base (the commits of the Work branch the base does not have), as Control read them on
 * origin: its merge commits and its automatic checkpoint commits (by the exact checkpoint subject, never by the author, which a correct
 * rewrite keeps).
 */
export type OwnRange = { merges: OwnRangeCommits; checkpoints: OwnRangeCommits };
/**
 * The merge and automatic checkpoint commits of the Work's own range from GitHub's comparison of the base tip `from` with the Work branch
 * tip `to`; each kind is unknown when the comparison is not of exactly those commits, or when it was cut without showing one of it.
 */
export function ownRangeOf(comparison: OriginComparison | null, from: string, to: string): OwnRange {
  const unknown = (code: string): OwnRange => ({
    merges: { state: 'unknown', code },
    checkpoints: { state: 'unknown', code },
  });
  if (comparison?.state !== 'complete' || comparison.from !== from || comparison.to !== to) return unknown('OWN_RANGE_NOT_READ');
  const kind = (commits: string[]): OwnRangeCommits =>
    commits.length === 0 && comparison.truncated ? { state: 'unknown', code: 'OWN_RANGE_TRUNCATED' } : { state: 'complete', commits };
  return {
    merges: kind(comparison.commits.filter(item => item.merge === true).map(item => item.sha)),
    checkpoints: kind(comparison.commits.filter(item => item.subject === checkpointCommitSubject).map(item => item.sha)),
  };
}
/**
 * The heads of a Work that reviewers or a developer already saw: the content its end-of-Execution verification established (and the head
 * that verification named before GitHub's rebase after the Base's merge) and every head a publication attempted or linked. A rebase over
 * one of them would leave its pull request on content no review round and no validation saw, so a refusal never turns one down.
 */
export function verifiedHeads(publication: Pick<PublicationView, 'verified' | 'attempts' | 'linkedHeads'> | null | undefined): string[] {
  const verified = publication?.verified;
  return [
    ...new Set([
      ...(verified ? [verified.head, ...(verified.basisHead ? [verified.basisHead] : [])] : []),
      ...(publication?.attempts ?? []).map(item => item.head),
      ...(publication?.linkedHeads ?? []),
    ]),
  ];
}
/** Control's own read of the Work branch on `origin`: its tip (`unknown` when the read did not conclude), the comparison from `compareFrom`, the push activity when asked. */
export type GateOriginRead = { origin: OriginObservation; comparison: OriginComparison | null; activity: PushActivity | undefined };
/**
 * The correction activation to launch: its invocation, the push the gate allows it outside a Publication Execution and its instruction,
 * written for the push the activation receives, for the session that returned control.
 */
export type GateCorrection<Grant> = {
  invocationId: string;
  prompt: BuilderPrompt;
  pushPolicy: ReturnType<typeof correctionPushPolicy>;
  session: SessionRef | null;
  grant: Grant;
};
/**
 * How the correction activation ended, as its record says it, and the session that returned control as the correction left it. `fresh`:
 * the correction ran in a fresh session (none to continue, or the Host refused the continuation), with the session it left (null: none).
 */
export type GateCorrected = {
  status: 'completed' | 'failure' | 'question' | 'not-started';
  code: string | null;
  session: SessionRef | null;
  fresh?: { session: SessionRef | null };
};
/** What the record of a correction holds once it ended: how it ended and, when it ran in a fresh session, that session. */
export const correctionEnd = (corrected: Omit<GateCorrected, 'session'>) => ({
  status: corrected.status,
  code: corrected.code,
  ...(corrected.fresh ? { fresh: corrected.fresh } : {}),
});
/**
 * The world of the gate; no effect rejects but for an interruption. `wait` is the caller's cancellable wait: the loop's checks,
 * comparisons and sleeps end with an interruption, a single check (`check`) has none, because it runs when Control ends the boot itself.
 */
export type GateEffects<Grant> = {
  /** The guest's workspace; a workspace that could not be observed is `unavailable` under its code. */
  observe(): Promise<PreservationObservation>;
  readOrigin(read: { compareFrom: string | undefined; activity: boolean }): Promise<GateOriginRead>;
  /** Control's comparison of `from` with the Work branch tip, read over `base`; null when the read did not conclude. */
  compare(from: string, base: string): Promise<OriginComparison | null>;
  /** The tips the Work records as human, the commits the gate confirmed and the Factory App (`TipFacts` without the activity). */
  tipFacts(): Promise<Omit<TipFacts, 'activity'>>;
  /** The merge methods the repository accepts, as Control last read them; unknown when it did not. */
  mergeMethods(): Promise<AcceptedMergeMethods>;
  /** Control's own read on origin of the merge and checkpoint commits of the Work's own range over its base, up to `commit`. */
  ownRange(commit: string): Promise<OwnRange>;
  /** The heads the Work verified or published (`verifiedHeads`), as Control recorded them. */
  verifiedHeads(): Promise<readonly string[]>;
  /** Whether a capture of this Execution already went back to the Builder for its merge commit, before any reviewer (`mergeCommitCapture`). */
  handoffRefused(): Promise<boolean>;
  /** `checkpoint`: the check after the Factory's checkpoint, and whether it accepted the commit that checkpoint published. */
  recordCheck(check: {
    occasion: PreservationOccasion;
    decision: GateDecision;
    lease: GateLease | null;
    discarded: string[];
    checkpoint?: boolean;
    /** An acceptance of what the checkpoint published: the commits of the Builder no review round approved (bounded, oldest first). */
    unreviewed?: readonly string[];
  }): Promise<unknown>;
  recordCorrection(correction: {
    invocationId: string;
    status?: GateCorrected['status'];
    code?: string | null;
    fresh?: NonNullable<GateCorrected['fresh']>;
  }): Promise<unknown>;
  /** The Builder's grant in force, null once withdrawn. */
  grant(): Grant | null;
  /** Whether the Work has a pull request, which the correction must not touch. */
  pullRequest(): Promise<boolean>;
  /**
   * The Factory's own checkpoint of the workspace, published with `grant` over `lease` (else without force); `published` is the commit
   * known on origin it scans from.
   */
  checkpoint(request: { lease: string | null; published: string | null; grant: Grant }): Promise<CheckpointOutcome>;
  recordCheckpoint(outcome: CheckpointOutcome): Promise<unknown>;
  /** Launches the correction activation (a fresh session when the continuation is refused) and awaits its end. */
  correct(request: GateCorrection<Grant>): Promise<GateCorrected>;
  sleep(ms: number): Promise<void>;
  wait<T>(promise: Promise<T>): Promise<T>;
  /** Throws when the Execution is stopping. */
  checkStop(): void;
  id(): string;
  activity(event: string): Promise<void>;
  observed(event: string, detail: string[]): void;
};
export type GateOutcome =
  { outcome: 'accepted' } | { outcome: 'lost'; occasion: PreservationOccasion; refusal: GateRefusal; refusals: number } | { outcome: 'stale' };
/**
 * A single check with no Builder session left to correct it. `nothing-unpublished`: the boot holds nothing but its clone, and nothing was
 * recorded. `checked`: the refusal left once the Factory's checkpoint did what it could (null when nothing is lost) and the commit that
 * checkpoint saved. `stale`: the Execution moved on, which only a substitute session's check heeds.
 */
export type CheckOutcome =
  { outcome: 'nothing-unpublished' } | { outcome: 'checked'; refusal: GateRefusal | null; saved: string | null } | { outcome: 'stale' };
/** One check: what the guest showed, the decision, Control's read of `origin` (null when the refusal needed none) and the push activity read with it. */
type GateCheck = { observation: PreservationObservation; decision: GateDecision; origin: OriginObservation | null; activity?: PushActivity | undefined };

/** The refusals whose check reads `origin`: one the guest claims published, and an unpublished HEAD, whose correction is leased on that read. */
const originRefusals: readonly GateRefusalCode[] = ['REMOTE_UNCONFIRMED', 'HEAD_NOT_PUBLISHED'];
const accepted = (decision: GateDecision): decision is Extract<GateDecision, { outcome: 'accepted' }> => decision.outcome === 'accepted';
/** The event a check is observed under, with the commit it accepted or the code it refused. */
const checkEvent = (decision: GateDecision): [string, string[]] =>
  accepted(decision) ? ['preservation-accepted', [decision.commit]] : ['preservation-refused', [decision.code]];

/** Whether an own-range refusal (a merge commit or an automatic checkpoint commit) may apply to this check at all. */
const ownRangeAllowed = (lease: GateLease | null, publication: boolean, due: { merge: boolean; checkpoint: boolean }) =>
  !publication && !lease?.human && (due.merge || due.checkpoint);
/** What an accepted head's own range is refused for, merge commit first, or null when it holds neither kind of commit. */
function pickOwnRangeRefusal(
  commit: string,
  own: OwnRange,
  kinds: { merge: boolean; checkpoint: boolean },
  base: string,
): { kind: 'merge' | 'checkpoint'; refusal: GateRefusal } | null {
  const merges = own.merges.state === 'complete' ? own.merges.commits : [];
  const checkpoints = own.checkpoints.state === 'complete' ? own.checkpoints.commits : [];
  if (kinds.merge && merges.length > 0)
    return {
      kind: 'merge',
      refusal: {
        code: mergeCommitRefusalCode,
        detail: `${mergeCommitDetail(commit, merges, base)}, so the update of the Work branch over its base must be redone by rebase`,
      },
    };
  if (kinds.checkpoint && checkpoints.length > 0)
    return { kind: 'checkpoint', refusal: { code: checkpointCommitRefusalCode, detail: checkpointCommitDetail(commit, checkpoints, base) } };
  return null;
}
/**
 * The preservation gate of one Execution, on its Work branch `branch`; `base` is the branch it started over and `remote` the token of the
 * correction push.
 */
export function preservationGate<Grant>({
  branch,
  base,
  remote,
  publication = false,
  workflows = true,
  effects,
}: {
  branch: string;
  base: string;
  remote: string;
  /** A Publication Execution, which only publishes the verified head. */
  publication?: boolean;
  /**
   * Whether the repository lets the Factory change workflows (`workflows` of its configuration). False: a commit to send that
   * changes `.github/workflows/` is refused; true: no path is checked.
   */
  workflows?: boolean;
  effects: GateEffects<Grant>;
}) {
  /**
   * ONE check. The guest's state is observed first; when it claims a clean, published workspace or its HEAD is unpublished, Control
   * confirms the Work branch tip with its OWN read of `origin`, which over a human lease also compares the human tip with the branch tip.
   * `lease`: the tip a refusal of the same return of control recorded; `leasing`: this check may take the lease, so an unpublished HEAD
   * also reads the push activity of the Work branch. It records nothing.
   */
  async function checkWithBranch(lease: GateLease | null, leasing: boolean, expectedBranch: string | null): Promise<GateCheck> {
    const observation = await effects.observe();
    // gateDecision never accepts an origin it was not given: everything the guest itself reports as not preserved is refused here.
    const unread = gateDecision({ observation, origin: null, branch: expectedBranch, workflows }) as Extract<GateDecision, { outcome: 'refused' }>;
    if (!originRefusals.includes(unread.code)) return { observation, decision: unread, origin: null };
    const compareFrom = lease?.human ? lease.sha : undefined;
    const { origin, comparison, activity } = await effects.readOrigin({ compareFrom, activity: leasing && capturesLease(unread, lease) });
    const decision = leaseDivergence(gateDecision({ observation, origin, branch: expectedBranch, workflows }), origin, lease?.sha ?? null);
    return { observation, decision: humanTipCheck(decision, lease, comparison), origin, activity };
  }
  const check = (lease: GateLease | null = null, leasing = false) => checkWithBranch(lease, leasing, branch);
  /** What tells whose an origin tip is: the facts the Work records now, with the push activity Control read. */
  const tipFacts = async (activity: PushActivity | undefined): Promise<TipFacts> => ({ ...(await effects.tipFacts()), activity });
  /** The refused HEADs an accepted commit does not contain, by Control's own comparison on origin; a comparison that does not conclude proves nothing. */
  async function discardedBy(decision: GateDecision, refused: ReadonlySet<string>) {
    const lost: string[] = [];
    for (const head of accepted(decision) ? refused : []) {
      if (head === (decision as { commit: string }).commit) continue;
      const comparison = await effects.compare(head, base);
      if (!(comparison?.state === 'complete' && comparison.behindBy === 0)) lost.push(head);
    }
    return lost;
  }
  /**
   * A refusal returned to the Builder, in an activation of the same Execution and boot (own invocation, recorded BEFORE the launch; the
   * one push of HEAD to the Work branch, leased on `lease`). Without the Builder's grant in force it is recorded as not started. False
   * when the Execution moved on.
   */
  async function correct(input: {
    occasion: PreservationOccasion;
    attempt: number;
    refusal: GateRefusal;
    head: string;
    /** The bound of the commits the push would send, as the guest listed their workflow paths; null when it listed none. */
    since: string | null;
    lease: GateLease | null;
    returned: { session: SessionRef | null };
  }): Promise<boolean> {
    const { lease, returned } = input;
    const invocationId = effects.id();
    const grant = effects.grant();
    if (grant === null) {
      await effects.recordCorrection({ invocationId, status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' });
      return true;
    }
    const pushPolicy = correctionPushPolicy({ branch, head: input.head, remote, lease });
    const pullRequest = await effects.pullRequest();
    const { occasion, refusal, attempt } = input;
    const prompt: BuilderPrompt = push =>
      gateCorrectionPrompt({ occasion, workflows: { permitted: workflows, since: input.since }, refusal, attempt, branch, base, remote, push, pullRequest });
    if ((await effects.recordCorrection({ invocationId })) === 'stale') return false;
    const corrected = await effects.correct({ invocationId, prompt, pushPolicy, session: returned.session, grant });
    await effects.recordCorrection({ invocationId, ...correctionEnd(corrected) });
    returned.session = corrected.session;
    return true;
  }
  /** The check recorded with the Execution and observed; false when the Execution moved on. */
  async function recorded(occasion: PreservationOccasion, decision: GateDecision, lease: GateLease | null, discarded: string[]) {
    if ((await effects.recordCheck({ occasion, decision, lease, discarded })) === 'stale') return false;
    const [event, detail] = checkEvent(decision);
    await effects.activity(event);
    effects.observed(event, detail);
    return true;
  }
  /**
   * Which own-range refusals are still possible for an accepted head: a merge commit needs a rebase-only repository and no handoff refusal
   * already made in this Execution; a head the Work already verified or published is never refused for either.
   */
  async function ownRangeKinds(commit: string, due: { merge: boolean; checkpoint: boolean }): Promise<{ merge: boolean; checkpoint: boolean }> {
    if (!due.merge && !due.checkpoint) return { merge: false, checkpoint: false };
    if ((await effects.verifiedHeads()).includes(commit)) return { merge: false, checkpoint: false };
    const merge = due.merge && rebaseOnly(await effects.mergeMethods()) && !(await effects.handoffRefused());
    return { merge, checkpoint: due.checkpoint };
  }
  /**
   * The refusal of an accepted check whose own range over the base holds a merge commit the repository cannot integrate (in a rebase-only
   * repository) or an automatic checkpoint commit whose message says nothing of the change. Outside a Publication Execution, over no human
   * lease, for a head the Work neither verified nor published, and with no commit someone else pushed (no recorded human tip and a tip
   * that is the Factory's own by `humanTip`); a range Control could not read never refuses. Each kind goes back to the Builder once per
   * return of control: its due flag clears once made.
   */
  async function ownRangeRefusal(
    decision: GateDecision,
    lease: GateLease | null,
    due: { merge: boolean; checkpoint: boolean },
  ): Promise<{ kind: 'merge' | 'checkpoint'; refusal: GateRefusal } | null> {
    if (!accepted(decision) || !ownRangeAllowed(lease, publication, due)) return null;
    const { commit } = decision;
    const kinds = await ownRangeKinds(commit, due);
    if (!kinds.merge && !kinds.checkpoint) return null;
    const facts = await effects.tipFacts();
    if (facts.human.length > 0) return null;
    const own = await effects.wait(effects.ownRange(commit));
    const candidate = pickOwnRangeRefusal(commit, own, kinds, base);
    if (!candidate) return null;
    const { activity } = await effects.wait(effects.readOrigin({ compareFrom: undefined, activity: true }));
    if (humanTip(commit, { ...facts, activity })) return null;
    return candidate;
  }
  /**
   * One check of a return of control and the lease its correction carries. While each kind is due (`due`, cleared once it is returned), an
   * acceptance it turns down is leased on the tip the gate read, the Factory's own, which the corrected branch replaces.
   */
  async function leasedCheck(lease: GateLease | null, due: { merge: boolean; checkpoint: boolean }): Promise<GateCheck & { lease: GateLease | null }> {
    const checked = await effects.wait(check(lease, true));
    const refusal = await ownRangeRefusal(checked.decision, lease, due);
    if (refusal) {
      due[refusal.kind] = false;
      return { ...checked, decision: refusedFrom(refusal.refusal), lease: { sha: headOf(checked.observation)!, human: false } };
    }
    return { ...checked, lease: gateLease(lease, checked.decision, checked.origin, await tipFacts(checked.activity)) };
  }
  /**
   * The gate before a return of control whose boot is about to end. A refusal is returned to the session that returned control
   * (`returned`, updated to the session as each correction left it) and the gate is checked again; the corrections are leased on the
   * origin tip Control read at the first unpublished HEAD, never captured again. An acceptance records the refused HEADs it discarded.
   * An origin GitHub would not let Control read is waited out and never counted; a workspace that could not be observed is only checked
   * again. Three refusals in a row, an origin that moved away from the lease or a replaced human tip are `lost`.
   */
  async function gate(occasion: PreservationOccasion, returned: { session: SessionRef | null }): Promise<GateOutcome> {
    let lease: GateLease | null = null;
    let refusal: GateRefusal | null = null;
    const refused = new Set<string>();
    // Each refusal that does not count goes back to the Builder once: the next check accepts what the Builder left.
    const due = { merge: true, checkpoint: true };
    let attempt = 1;
    for (; attempt <= gateRefusalLimit; attempt += 1) {
      effects.checkStop();
      const checked = await leasedCheck(lease, due);
      const { observation, decision } = checked;
      const discarded = await effects.wait(discardedBy(decision, refused));
      lease = checked.lease;
      for (const head of unpublishedHeads(observation)) refused.add(head);
      if (!(await recorded(occasion, decision, lease, discarded))) return { outcome: 'stale' };
      if (accepted(decision)) return { outcome: 'accepted' };
      refusal = refusalOf(decision);
      const seconds = gateWaitSeconds(refusal, checked.origin);
      if (seconds !== null) {
        await effects.wait(effects.sleep(seconds * 1000));
        attempt -= 1;
        continue;
      }
      if (endsReturn(attempt, refusal)) break;
      // A workspace that could not even be observed is nothing the Builder can correct: it is only checked again.
      if (
        observation.status === 'observed' &&
        !(await correct({ occasion, attempt, refusal, head: observation.head, since: listedSince(observation), lease, returned }))
      )
        return { outcome: 'stale' };
      // The merge commit and checkpoint refusals never count toward the loss.
      if (uncounted(refusal.code)) attempt -= 1;
    }
    return { outcome: 'lost', occasion, refusal: refusal!, refusals: attempt };
  }
  /** A single check observed, with no activity: no Builder runs to show it to. */
  const observedOnce = (decision: GateDecision) => effects.observed(...checkEvent(decision));
  /**
   * The checkpoint of a workspace a refusal found holding uncommitted work, with the Builder's grant in force: leased like the correction
   * push, only for a HEAD origin does not have, on the tip Control read, and never over a tip that is not the Factory's own
   * (`humanTip`), which it is published over only if it already contains it.
   */
  async function checkpoint(observation: Observed): Promise<CheckpointOutcome> {
    const grant = effects.grant();
    if (grant === null) return { status: 'unavailable', code: 'CREDENTIALS_WITHDRAWN' };
    if (unpublishedHeads(observation).length === 0) return effects.checkpoint({ lease: null, published: checkpointPublished(observation, null), grant });
    const { origin, activity } = await effects.readOrigin({ compareFrom: undefined, activity: true });
    const lease = origin.state === 'present' && !humanTip(origin.sha, await tipFacts(activity)) ? origin.sha : null;
    return effects.checkpoint({ lease, published: checkpointPublished(observation, origin), grant });
  }
  /**
   * The work nobody committed (and the commits of the Builder nobody published), saved by the Factory itself and checked again: an
   * acceptance of the commit it published is recorded as the checkpoint it is when the Factory made that commit, and always with the
   * commits of the Builder the same push published, which no review round approved. What it cannot save stays refused, with why; so does
   * what a published checkpoint left out (a stash entry that did not apply on top of it), while the checkpoint stays the Work's
   * preservation.
   */
  async function checkpointed(occasion: PreservationOccasion, observation: Observed, refusal: GateRefusal) {
    const outcome = await checkpoint(observation);
    await effects.recordCheckpoint(outcome).catch(() => {
      // The outcome of the checkpoint is observed below and decides what follows; its record is detail.
    });
    effects.observed('preservation-checkpoint', [outcome.status === 'pushed' ? outcome.commit : outcome.code]);
    if (outcome.status !== 'pushed') return { refusal: checkpointRefusal(refusal, outcome), saved: null };
    // The checkpoint published HEAD on the Work branch: the checkout's branch no longer decides whether the work is preserved.
    const { decision } = await checkWithBranch(null, false, null);
    const confirmed = accepted(decision) && decision.commit === outcome.commit;
    await effects
      .recordCheck({
        occasion,
        decision,
        lease: null,
        discarded: [],
        checkpoint: confirmed && outcome.automatic === true,
        ...(confirmed && outcome.commits?.length ? { unreviewed: outcome.commits } : {}),
      })
      .catch(() => {
        // The decision is observed below and decides what follows; its record is detail.
      });
    observedOnce(decision);
    if (!accepted(decision)) return { refusal: refusalOf(decision), saved: null };
    return { refusal: outcome.unkept ? checkpointUnkept(outcome.unkept) : null, saved: outcome.commit };
  }
  /**
   * The gate checked once, when no Builder session is left to be asked to correct a refusal: Control ends the boot itself (`boot-end`), or
   * the Builder of a substitute session is what failed (`substitute-end`). Work nobody committed, and the commits of the Builder nobody
   * published, are saved by the Factory's checkpoint and checked again: the refusal stays recorded and the checkpoint is the act that
   * resolves it. A clean workspace at `cloned`, the very commit the boot cloned, holds nothing the Builder made: nothing to confirm and
   * nothing to lose.
   */
  async function checkOnce(occasion: PreservationOccasion, cloned?: string): Promise<CheckOutcome> {
    const { observation, decision } = await check();
    const refusal = accepted(decision) ? null : refusalOf(decision);
    const uncommitted = refusal !== null && uncommittedRefusals.includes(refusal.code);
    if (refusal && !uncommitted && headOf(observation) === cloned) return { outcome: 'nothing-unpublished' };
    const recording = effects.recordCheck({ occasion, decision, lease: null, discarded: [] });
    // Control ends the boot itself whatever the record answers: what is not on origin is lost unless the checkpoint saves it.
    if (occasion === 'boot-end')
      await recording.catch(() => {
        // Control ends the boot itself whatever the record answers.
      });
    else if ((await recording) === 'stale') return { outcome: 'stale' };
    observedOnce(decision);
    if (!refusal || !checkpointable(observation, refusal.code)) return { outcome: 'checked', refusal, saved: null };
    // Only an observed workspace is refused for work nobody committed or published.
    return { outcome: 'checked', ...(await checkpointed(occasion, observation as Observed, refusal)) };
  }
  return { gate, checkOnce };
}

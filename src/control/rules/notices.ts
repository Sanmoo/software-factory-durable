import { factoryDirectoryPath, factoryDockerfilePath, workflowsDirectory } from '../../contracts/index.js';
import type { BaseAbsence, ChecksEvaluation, Impediment, ImpedimentOwner, PublicationView, StackStop, WorkflowPatchView, WorkView } from '../types.js';
import { fenced } from './continuation.js';
import { factoryDirectoryGuidance } from './environment.js';
import { newCycleRefusalSteps } from './new-cycle.js';
import { reevaluableReasons, unfetchableCommits } from './publication.js';
import { ticketWithdrawnRequest } from './cycles.js';
import { cessationUnconfirmedAct } from './recovery.js';
import { pileNotMoved } from './stack-stops.js';
import { leftToHuman } from './repair.js';
import { humanTips } from './preservation-gate.js';

// Pure rules of the Notice on a Ticket (a GitHub issue or a Jira Card): which Impediments of a Work wait for a native act of the developer or
// for the operator, the identity that keeps one Notice per Impediment, and its text. No I/O, clock or storage.

export type NoticeFacts = Pick<WorkView, 'result' | 'repository' | 'impediments' | 'environment' | 'authorization' | 'newCycleRefusal'> & {
  closure?: { observedAt: string; pullRequest: number } | null | undefined;
  cancellation?: { request_id: string } | null | undefined;
  /** The Ticket's tracker (GitHub when absent): it names where the label is and how the text is laid out. */
  ticket?: Pick<WorkView['ticket'], 'tracker'>;
  stackStop?: StackStop | null | undefined;
  baseAbsent?: BaseAbsence | null | undefined;
  stack?: Pick<NonNullable<WorkView['stack']>, 'base' | 'ticket' | 'basePullRequest' | 'trunkConflict'> | null | undefined;
  publication?:
    | ({
        state?: string | undefined;
        reasons?: readonly string[] | undefined;
        marker?: string | undefined;
        baseChange?: { from: string; to: string; pullRequest: number; fromAbsent?: true | undefined } | null | undefined;
        branch?: string | undefined;
        workflowPatch?: Pick<WorkflowPatchView, 'sha256' | 'applied'> | null | undefined;
      } & Partial<Pick<PublicationView, 'divergences' | 'reconciliation'>>)
    | null
    | undefined;
  /** The latest evaluation of the own pull request: a conflict only the developer's rebase resolves is told from it. */
  checks?: { latest: Pick<ChecksEvaluation, 'conflict' | 'acceptedMergeMethods' | 'pullRequest'> } | null | undefined;
  /** Where the failure behind a blocked recovery is: a refused start, the blocking failure returned, or the failure that held the Execution. */
  execution: {
    blockedStart?: { code: string } | undefined;
    blockedRequest?: { code: string } | undefined;
    held?: { code: string } | null | undefined;
  } | null;
  /** Identities of the Notices already recorded for the Work. */
  told: readonly string[];
};
/** `onPullRequest`: told on the Work's own pull request, where the developer acts, instead of on the Ticket. */
/** `owner`: who acts, `none` for a Notice that only explains what the Factory resolves by itself. */
export type DueNotice = { key: string; code: string; owner: ImpedimentOwner; body: string; onPullRequest?: true };
type Actor = Exclude<ImpedimentOwner, 'none'>;

/** What a Notice says: what happened, who resolves it and the act; its reasons make its identity. */
type Told = { reasons: readonly string[]; happened: string[]; act: string; onPullRequest?: true };
/** The Block being told, for the Notices whose text or identity comes from it (the evidence of an unconfirmed cessation). */
type ToldBy = (work: NoticeFacts, impediment: Impediment) => Told | null;

const quoted = (text: string) => `\`${text.replaceAll('`', "'")}\``;
const reread = 'The Software Factory reads it again on each pass';

function undeclared(work: NoticeFacts): Told | null {
  const { base, repository } = work.repository;
  if (work.environment?.state !== 'not-declared') return null;
  return {
    reasons: [],
    happened: [`This Work cannot start: ${quoted(repository)} has no ${quoted(factoryDockerfilePath)} on ${quoted(base)}.`],
    act: `Commit ${quoted(factoryDockerfilePath)} to ${quoted(base)}: ${factoryDirectoryGuidance}. ${reread} and starts the Work.`,
  };
}

function invalidDeclaration(work: NoticeFacts): Told | null {
  const { base } = work.repository;
  const environment = work.environment;
  if (environment?.state !== 'invalid') return null;
  const path = `${factoryDirectoryPath}/`;
  return {
    reasons: [environment.sha256 ?? environment.commit],
    happened: [
      `This Work cannot start: ${quoted(path)} on ${quoted(base)} is invalid:`,
      '',
      fenced(
        environment.errors
          .slice(0, 8)
          .map(item => `${item.path}: ${item.message}`)
          .join('\n'),
      ),
    ],
    act: `Commit a fix of ${quoted(path)} to ${quoted(base)}. ${reread} and starts the Work.`,
  };
}

function baseChanged(work: NoticeFacts): Told | null {
  const change = work.publication?.baseChange;
  if (!change) return null;
  const changed = `The base of pull request #${change.pullRequest} was changed from ${quoted(change.from)} to ${quoted(change.to)} outside the Software Factory`;
  // A base gone from the repository cannot be restored: the act left is to cancel the Work, told even after an ask to restore it.
  if (change.fromAbsent)
    return {
      reasons: [change.to, 'FROM_ABSENT'],
      happened: [`${changed}, and ${quoted(change.from)} is no longer in the repository; this Work does not continue on another base.`],
      act: `${quoted(change.from)} cannot be restored as its base. ${cancelling(work, 'Remove')}`,
    };
  return {
    reasons: [change.to],
    happened: [`${changed}; this Work does not continue on another base.`],
    act: `Change the base of pull request #${change.pullRequest} back to ${quoted(change.from)}. ${reread} and resumes the Work.`,
  };
}

function closedUnmerged(work: NoticeFacts): Told | null {
  const closure = work.closure;
  if (!closure) return null;
  return {
    reasons: [closure.observedAt],
    happened: [`Pull request #${closure.pullRequest} of this Work was closed without being merged; the Work stopped.`],
    act: `Reopen pull request #${closure.pullRequest} to continue. ${reread} and resumes the Work.`,
  };
}

/** A publication blocked only by a branch or a pull request the Software Factory does not explain: corrected on GitHub, read again on each pass. */
function publicationBlocked(work: NoticeFacts): Told | null {
  const { state, reasons = [], marker } = work.publication ?? {};
  if (state !== 'blocked' || !reevaluableReasons(reasons)) return null;
  const listed = (prefix: string) => reasons.filter(reason => reason.startsWith(prefix)).flatMap(reason => reason.slice(prefix.length).split(','));
  const pulls = listed('UNKNOWN_PULL_REQUEST:').map(number => `#${number}`);
  const refs = listed('UNEXPECTED_REF_CHANGE:').map(quoted);
  return {
    reasons,
    happened: [
      'The publication of this Work could not be decided:',
      '',
      ...(pulls.length ? [`- pull request ${pulls.join(', ')} is linked to this ${ticketNoun(work)}, but is not this Work's own;`] : []),
      ...(refs.length ? [`- ${refs.join(', ')} changed while it was publishing, and nothing of the Software Factory explains it.`] : []),
    ],
    act: [
      ...(pulls.length
        ? [
            `If pull request ${pulls.join(', ')} is this Work's own, correct the marker line of its body to exactly ${quoted(marker ?? '')}; otherwise close it.`,
          ]
        : []),
      ...(refs.length ? ["Put the changed branches back as they were (delete the ones created), unless they are another Work's of the Software Factory."] : []),
      `${reread} and resumes the Work.`,
    ].join(' '),
  };
}

/**
 * A human commit the Software Factory's own head lost and cannot fetch by its SHA, so nothing can incorporate it again: told on
 * the pull request, with the commit, and the developer's push of it is the exit.
 */
function unfetchableCommit(work: NoticeFacts): Told | null {
  const { state, reasons = [] } = work.publication ?? {};
  const commits = unfetchableCommits(reasons);
  if (state !== 'blocked' || !commits.length) return null;
  const named = commits.map(quoted).join(', ');
  return {
    reasons,
    happened: [
      `The Software Factory lost the commit ${named} of this pull request, pushed by someone else (its own head no longer contains it), and ` +
        'cannot fetch it by its SHA to incorporate it again. This Work stopped: nothing is published until that commit is back.',
    ],
    act: `Push the commit ${named} to the branch of this pull request again. ${reread} and incorporates it, keeping it in the pull request.`,
    onPullRequest: true,
  };
}

/**
 * The Workflow patch the Software Factory could not publish on the branch, told once per patch on the pull request that carries it: the
 * cause and the two ways out, without reading the current permission of the App or the configuration. Nothing to answer: no Question.
 */
function workflowPatchNotApplied(work: NoticeFacts): Told | null {
  const patch = work.publication?.workflowPatch;
  if (!patch || patch.applied) return null;
  const branch = work.publication?.branch;
  const where = branch ? `the branch ${quoted(branch)}` : 'the branch of this pull request';
  return {
    reasons: [patch.sha256],
    happened: [
      `This repository does not let the Software Factory change workflows (\`workflows: false\`), so the change of this Work under ` +
        `\`${workflowsDirectory}\` is not in the commits of this pull request: it is the Workflow patch in the section "Patch de workflow" of its ` +
        `description. The pull request stays a draft until ${where} receives a change under \`${workflowsDirectory}\`.`,
    ],
    act: [
      'Either of these lets it go on:',
      '',
      `1. apply the patch with a push of yours to ${where}; ${reread}, incorporates the push and continues the Work;`,
      '2. the operator grants the permission `workflows: write` to the Software Factory GitHub App and declares `workflows: true` for this ' +
        'repository in the repository of the Factory Definition; then ask for a Repair with the correction command in a comment on this pull ' +
        'request (`/factory repair apply the Workflow patch`), and the Repair applies the patch.',
      '',
      'You may also take this pull request out of draft yourself.',
    ].join('\n'),
    onPullRequest: true,
  };
}

/** The removal of the label as the other exit of a stopped Stacked Work. */
const cancelling = (work: NoticeFacts, prefix: string) => {
  const label = labelOf(work);
  return `${prefix} the ${label ? `label ${quoted(label)}` : 'admission label'} from this ${ticketNoun(work)} to cancel this Work.`;
};
const arranged = 'the Software Factory does not rewrite a stack a person arranged';

/** What a join refused by a stack a person arranged says, and the act that arranges it. */
function refusedJoin(stop: Extract<StackStop, { cause: 'join-refused' }>): { happened: string; act: string } {
  const own = `#${stop.pullRequest}`;
  const base = `#${stop.basePullRequest}`;
  if (stop.code === 'BASE_NOT_STACK_TOP')
    return {
      happened:
        `Pull request ${own} of this Work cannot join the stack of pull request ${base}: its top is pull request #${stop.top ?? '?'}, which is not a ` +
        "Work of the Software Factory; the Software Factory does not stack over a person's pull request.",
      act: `Take pull request #${stop.top ?? '?'} off the top of that stack, or put ${own} right above ${base} yourself, on GitHub.`,
    };
  if (stop.code === 'BASE_NOT_IN_STACK')
    return {
      happened: `Pull request ${base}, right below which pull request ${own} of this Work goes, is no longer on a stack on GitHub; ${arranged}.`,
      act: `Put ${base} back on its stack, or put ${own} right above ${base} yourself, on GitHub.`,
    };
  return {
    happened: `Pull request ${own} of this Work is on another stack on GitHub, not right above ${base}; ${arranged}.`,
    act: `Take ${own} off that stack, or put it right above ${base}, on GitHub.`,
  };
}

/** A Stacked Work stopped by its pile or by its stack on GitHub: what stopped it and the act that resumes it, or the removal of the label. */
function stackStopped(work: NoticeFacts): Told | null {
  const stop = work.stackStop;
  if (!stop) return null;
  const stopped = 'this Work stopped: no new Execution starts.';
  if ('stopped' in stop) {
    const { ticket, pullRequest } = stop.stopped;
    const pull = pullRequest === null ? '' : ` #${pullRequest}`;
    const unrelated = stop.dependency
      ? []
      : [
          `${ticket} is not a Dependency of this Work: it is below it only because the Software Factory lines up the Works over the same Dependency on one stack.`,
        ];
    if (stop.cause === 'base-cancelled')
      return {
        reasons: [stop.cause, stop.since],
        happened: [`The Work of ${ticket}, with pull request${pull} below the pull request of this Work in its stack, was cancelled; ${stopped}`, ...unrelated],
        act: `A new cycle of ${ticket} does not resume this Work. ${cancelling(work, 'Remove')}`,
      };
    return {
      reasons: [stop.cause, stop.since],
      happened: [
        `Pull request${pull} of ${ticket}, below the pull request of this Work in its stack, was closed without being merged; ${stopped}`,
        ...unrelated,
      ],
      act: `Reopen pull request${pull} to continue. ${reread} and resumes the Work. ${cancelling(work, 'Or remove')}`,
    };
  }
  if (stop.cause === 'unstacked')
    return {
      reasons: [stop.cause, stop.since],
      happened: [
        `Pull request #${stop.pullRequest} of this Work was taken off its stack on GitHub, where it was right above pull request #${stop.basePullRequest}; ` +
          'this Work stopped: no new Execution starts, and the Software Factory does not put it back on a stack by itself.',
      ],
      act: `Put pull request #${stop.pullRequest} right above #${stop.basePullRequest} on a stack on GitHub to continue. ${reread} and resumes the Work. ${cancelling(work, 'Or remove')}`,
    };
  if (stop.cause === 'pile-not-moved')
    return {
      reasons: [stop.cause, stop.since],
      happened: [`${pileNotMoved(stop)} This Work waits for the Done of its Dependencies: no new Execution starts.`],
      act: `Arrange the stack on GitHub as you see fit; once its Dependencies are Done, the Software Factory continues this Work. ${cancelling(work, 'Or remove')}`,
    };
  const refused = refusedJoin(stop);
  return {
    reasons: [stop.cause, stop.since],
    happened: [`${refused.happened} This Work stopped: no new Execution starts.`],
    act: `${refused.act} ${reread} and resumes the Work. ${cancelling(work, 'Or remove')}`,
  };
}

/** A Stacked Work whose Base's branch is gone from the repository without the Base's merge: the native acts that let it start again. */
function baseBranchAbsent(work: NoticeFacts): Told | null {
  const absent = work.baseAbsent;
  if (!absent) return null;
  const branch = quoted(absent.branch);
  const noun = ticketNoun(work);
  return {
    reasons: [absent.branch, absent.since],
    happened: [
      `This Work starts over ${branch}, the branch of its Base ${absent.base}, and that branch is no longer in the repository; ${absent.base} ` +
        'was not merged. This Work stopped: no new Execution starts.',
    ],
    act: [
      'Any of these lets it go on:',
      '',
      `1. change the Dependency of this ${noun} to the Ticket of another Base, to start over that Base;`,
      `2. remove the Dependency on ${absent.base}, or close ${absent.base} as completed (on Jira, move it to Done), to start over the trunk;`,
      `3. ${cancelling(work, 'remove')}`,
      `4. push ${branch} back to the repository.`,
      '',
      `${reread} and resumes the Work.`,
    ].join('\n'),
  };
}

/** The failure behind a blocked recovery: a refused start first, then the blocking failure returned, then the one that held the Execution. */
function blockingFailure(execution: NoticeFacts['execution']): { start: boolean; code: string | undefined } {
  const start = execution?.blockedStart?.code;
  return { start: start !== undefined, code: start ?? execution?.blockedRequest?.code ?? execution?.held?.code };
}

function recoveryBlocked(work: NoticeFacts): Told {
  const { start, code: failure } = blockingFailure(work.execution);
  return {
    reasons: failure ? [failure] : [],
    happened: [
      `This Work stopped: ${start ? 'its start was refused' : 'its Execution ended'}${failure ? ` with ${quoted(failure)}` : ''}, a failure of the ` +
        'Software Factory installation (its configuration, credentials or login) that trying again cannot fix.',
    ],
    act: 'The operator fixes the installation; there is nothing to do on this Ticket.',
  };
}

/**
 * A Block only the operator's act lifts: the host did not confirm that the processes of the Execution ceased. Its evidence is the reason, so
 * another evidence is another Notice; the act is the host inspection and the restart that observes the cessation again.
 */
function cessationUnconfirmed(_work: NoticeFacts, impediment: Impediment): Told {
  const evidence = impediment.detail;
  return {
    reasons: evidence ? [evidence] : [],
    happened: [
      `The host did not confirm that the processes of this Work's Execution ceased${evidence ? ` (${quoted(evidence)})` : ''}; its Slot is kept and ` +
        'no substitute starts.',
    ],
    act: cessationUnconfirmedAct,
  };
}

/**
 * The Impediments told by a Notice, with who resolves them and what it says (null while the facts behind it are missing); any other one is
 * told by a Question, passes by itself or is the operator's alone. The installation's pause is told by none: it is the operator's own act.
 */
const noticed: Readonly<Record<string, { owner: Actor; told: ToldBy }>> = {
  ENVIRONMENT_NOT_DECLARED: { owner: 'developer', told: undeclared },
  ENVIRONMENT_DECLARATION_INVALID: { owner: 'developer', told: invalidDeclaration },
  BASE_TARGET_CHANGED: { owner: 'developer', told: baseChanged },
  PULL_REQUEST_CLOSED_UNMERGED: { owner: 'developer', told: closedUnmerged },
  PUBLICATION_BLOCKED: { owner: 'developer', told: work => unfetchableCommit(work) ?? publicationBlocked(work) },
  STACK_STOPPED: { owner: 'developer', told: stackStopped },
  ORIGIN_BASE_ABSENT: { owner: 'developer', told: baseBranchAbsent },
  WORKFLOWS_PATCH_NOT_APPLIED: { owner: 'developer', told: workflowPatchNotApplied },
  RECOVERY_BLOCKED: { owner: 'operator', told: recoveryBlocked },
  RECOVERY_CESSATION_UNCONFIRMED: { owner: 'operator', told: cessationUnconfirmed },
};

/** The label whose removal cancels the Work, as its admission read it. */
const labelOf = (work: NoticeFacts) => ('basis' in work.authorization && 'label' in work.authorization.basis ? work.authorization.basis.label.name : null);

const onJira = (work: NoticeFacts) => work.ticket?.tracker === 'jira';
const ticketNoun = (work: NoticeFacts) => (onJira(work) ? 'Card' : 'issue');

/** The text of a Notice; on a Jira Card the comment's reserved header stands for the title. */
function body(work: NoticeFacts, owner: Actor, told: Told) {
  const label = labelOf(work);
  return [
    ...(onJira(work) && !told.onPullRequest ? [] : ['**Software Factory notice**', '']),
    ...told.happened,
    '',
    `Who resolves it: ${owner === 'developer' ? 'you, on GitHub' : 'the operator of the Software Factory installation'}.`,
    '',
    told.act,
    ...(owner === 'operator'
      ? [
          '',
          `There is nothing to answer here. Removing the ${label ? `label ${quoted(label)}` : 'admission label'} from this ${ticketNoun(work)} cancels the Work.`,
        ]
      : []),
  ].join('\n');
}

/**
 * The Notices an open Work owes: one per Impediment that waits for a native act of the developer or for the operator, unless a Question
 * already tells it. Its identity is the code and its reasons: the same Impediment, while it persists or comes back with the same reasons, is
 * never told again; other reasons are another Notice. Waits without an owner, the installation's pause and the stops the Factory recovers
 * from by itself are never noticed; a Stacked Work in `STACK_TRUNK_CONFLICT`, not an Impediment, is. A Jira Card hears of a refused new cycle through its notices before admission, not here.
 */
export function noticesDue(work: NoticeFacts): DueNotice[] {
  if (work.result === 'delivered' || work.result === 'cancelled') return onJira(work) ? [] : [...subIssuesNotice(work), ...refusalNotice(work)];
  // A cycle closed with its pull request waits only for the reopen: nothing else of it is told meanwhile.
  if (work.result === 'closed-unmerged')
    return dueOf(
      work,
      work.impediments.filter(item => item.code === 'PULL_REQUEST_CLOSED_UNMERGED'),
    );
  return [...dueOf(work, work.impediments), ...trunkConflictNotice(work), ...rebaseRequiredNotice(work)];
}

/**
 * The Notice of a pull request that conflicts with its base in a repository that accepts only rebase, while its branch holds a commit someone
 * else pushed: the Factory never rewrites that commit, so no Repair opens and the developer rebases the branch. Not an Impediment; told
 * once per head of the pull request, on it.
 */
function rebaseRequiredNotice(work: NoticeFacts): DueNotice[] {
  const checks = work.checks?.latest;
  if (!checks || !leftToHuman(checks, work.publication)) return [];
  const code = 'HUMAN_COMMIT_REBASE_REQUIRED';
  const key = `${code}:${checks.pullRequest.headSha ?? 'unknown'}`;
  if (work.told.includes(key)) return [];
  const base = quoted(checks.pullRequest.baseRef ?? work.repository.base);
  const branch = work.publication?.branch;
  const commits = humanTips(work.publication).map(quoted).join(', ');
  const body = [
    '**Software Factory notice**',
    '',
    `This pull request conflicts with its base ${base}, and its branch holds a commit someone else pushed (${commits}). The repository ` +
      'accepts only rebase merges, and the Software Factory never rewrites a commit someone else pushed: it does not repair this conflict, ' +
      'and the Work waits.',
    '',
    'Who resolves it: you, on GitHub.',
    '',
    `Rebase ${branch ? `the branch ${quoted(branch)}` : 'the branch of this pull request'} onto ${base} and force-push it. ${reread}, ` +
      'incorporates the rebased branch and continues the Work.',
  ].join('\n');
  return [{ key, code, owner: 'developer', body, onPullRequest: true }];
}

type StackNoticeFacts = Pick<NonNullable<NoticeFacts['stack']>, 'base' | 'ticket' | 'basePullRequest' | 'trunkConflict'>;
/** The Notice body of `STACK_TRUNK_CONFLICT`: inherited from the Base, it waits for that Base's merge. */
function inheritedTrunkConflictBody(stack: StackNoticeFacts): string {
  const base = `pull request #${stack.basePullRequest}`;
  return [
    '**Software Factory notice**',
    '',
    `GitHub shows this pull request as conflicting, but the conflict is only with the trunk: the pull request already contains the head of its ` +
      `Base, ${base}${stack.ticket ? ` (${stack.ticket})` : ''}, and GitHub computes the conflict of a stacked pull request against the trunk.`,
    '',
    `Nobody needs to resolve it by hand: the Software Factory resolves it after ${base} is merged. Meanwhile this pull request can be ` +
      'reviewed; GitHub keeps it from being merged while the conflict lasts.',
  ].join('\n');
}
/**
 * The Notice body of `STACK_OWN_TRUNK_CONFLICT`: the conflict is the pull request's own; the Factory updates the bottom of the stack with
 * the trunk and repairs in cascade until the conflict is resolved.
 */
function ownTrunkConflictBody(stack: StackNoticeFacts): string {
  const base = `pull request #${stack.basePullRequest}`;
  const branch = stack.trunkConflict?.code === 'STACK_OWN_TRUNK_CONFLICT' ? stack.trunkConflict.bottomBranch : undefined;
  const bottom = branch ? `the bottom ${quoted(branch)} of the stack` : 'the bottom of the stack';
  return [
    '**Software Factory notice**',
    '',
    `GitHub shows this pull request as conflicting, and the conflict is its own: the pull request already contains the head of its Base, ` +
      `${base}${stack.ticket ? ` (${stack.ticket})` : ''}, and the Base does not conflict with the trunk.`,
    '',
    `Nobody needs to resolve it by hand: the Software Factory updates ${bottom} with the trunk and repairs in cascade until this pull request ` +
      'stops conflicting. Until then it is not Ready for human review, and GitHub keeps it from being merged while the conflict lasts.',
  ].join('\n');
}
/**
 * The Notice of a Stacked Work whose conflict is only with the trunk, on its pull request where GitHub shows the conflict: nobody resolves
 * it by hand. Not an Impediment: `STACK_TRUNK_CONFLICT` is told once per Base, and `STACK_OWN_TRUNK_CONFLICT` once per head of the pull
 * request.
 */
function trunkConflictNotice(work: NoticeFacts): DueNotice[] {
  const stack = work.stack;
  if (!stack) return [];
  const conflict = stack.trunkConflict;
  if (!conflict) return [];
  const code = conflict.code;
  const key = code === 'STACK_TRUNK_CONFLICT' ? `${code}:${stack.base}` : `${code}:${conflict.head}`;
  if (work.told.includes(key)) return [];
  const body = code === 'STACK_TRUNK_CONFLICT' ? inheritedTrunkConflictBody(stack) : ownTrunkConflictBody(stack);
  return [{ key, code, owner: 'none', body, onPullRequest: true }];
}

function dueOf(work: NoticeFacts, impediments: readonly Impediment[]): DueNotice[] {
  const due: DueNotice[] = [];
  for (const impediment of impediments) {
    const notice = noticeOf(impediment, work);
    if (notice && !work.told.includes(notice.key) && !due.some(item => item.key === notice.key)) due.push(notice);
  }
  return due;
}

/** The Notice an Impediment makes, when a Notice tells it and its facts are known. */
function noticeOf(impediment: Impediment, work: NoticeFacts): DueNotice | null {
  const kind = noticed[impediment.code];
  if (!kind || impediment.owner !== kind.owner || impediment.questionId !== undefined) return null;
  const told = kind.told(work, impediment);
  if (!told) return null;
  return {
    key: [impediment.code, ...told.reasons].join(':'),
    code: impediment.code,
    owner: kind.owner,
    body: body(work, kind.owner, told),
    ...(told.onPullRequest ? { onPullRequest: true as const } : {}),
  };
}

const subIssuesCode = 'TICKET_HAS_SUB_ISSUES';
/** A cycle the reads of its Ticket cancelled (their withdrawal says why) because they found sub-issues; an operator's cancellation is not one. */
export const cancelledForSubIssues = (work: Pick<NoticeFacts, 'result' | 'cancellation' | 'authorization'>) =>
  work.result === 'cancelled' &&
  work.cancellation?.request_id.startsWith(ticketWithdrawnRequest) === true &&
  (work.authorization.withdrawal?.codes.includes(subIssuesCode) ?? false);

/** The Notice of a cycle cancelled because the reads of its Ticket found sub-issues: the Factory works on them, not on the Ticket. */
function subIssuesNotice(work: NoticeFacts): DueNotice[] {
  const code = subIssuesCode;
  if (!cancelledForSubIssues(work) || work.told.includes(code)) return [];
  const label = labelOf(work);
  const named = label ? `label ${quoted(label)}` : 'admission label';
  const body = [
    '**Software Factory notice**',
    '',
    'The Software Factory cancelled its Work on this issue: the issue has sub-issues. Nothing on GitHub was undone (branch, pull request).',
    '',
    'Who resolves it: you, on GitHub.',
    '',
    `Put the ${named} on the sub-issues to be worked on; the Software Factory took it off this issue. ` +
      `If this issue is meant to be worked on as a whole, unlink every sub-issue and put the ${named} back on it.`,
  ].join('\n');
  return [{ key: code, code, owner: 'developer', body }];
}

/**
 * The Notice of an ended cycle whose label, put back on the Ticket, did not start the next one: one per set of reasons. The label stays; the
 * cycle starts by itself once the reasons are gone.
 */
function refusalNotice(work: NoticeFacts): DueNotice[] {
  const codes = work.newCycleRefusal?.codes ?? [];
  const key = ['NEW_CYCLE_REFUSED', ...[...codes].sort()].join(':');
  if (!codes.length || work.told.includes(key)) return [];
  const label = labelOf(work);
  const body = [
    '**Software Factory notice**',
    '',
    `The ${label ? `label ${quoted(label)}` : 'admission label'} is back on this issue, but a new cycle cannot start yet:`,
    '',
    ...codes.map(code => `- ${newCycleRefusalSteps[code]}`),
    '',
    `Keep the label on the issue. ${reread} and starts the new cycle once nothing of the previous one is left.`,
  ].join('\n');
  return [{ key, code: 'NEW_CYCLE_REFUSED', owner: 'developer', body }];
}

/** What decides where a Notice goes: the Work's Ticket, repository and own pull request. */
type DestinationFacts = Pick<WorkView, 'ticket'> & {
  repository: Pick<WorkView['repository'], 'repository' | 'repositoryId'>;
  publication?: { pullRequest?: { pullRequestId: number; nodeId: string; number: number; url: string } | null | undefined } | null | undefined;
};
/**
 * Where a Notice of the Work is published: its own pull request's conversation on GitHub (the issue comments endpoint serves pull requests,
 * also for a Jira Work), or its Ticket (a GitHub issue or a Jira Card); null when its pull request does not exist yet.
 */
export function noticeDestination(work: DestinationFacts, notice: { onPullRequest?: true | undefined }): WorkView['ticket'] | null {
  const pull = work.publication?.pullRequest;
  if (notice.onPullRequest)
    return pull
      ? {
          tracker: 'github',
          repository: work.repository.repository,
          repositoryId: work.repository.repositoryId,
          issueId: pull.pullRequestId,
          nodeId: pull.nodeId,
          number: pull.number,
          url: pull.url,
        }
      : null;
  return work.ticket;
}

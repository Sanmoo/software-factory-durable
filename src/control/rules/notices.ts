import type { Impediment, ImpedimentCode, WorkView } from '../types.js';
import { fenced } from './continuation.js';
import { blockingStartRefusal } from './recovery.js';

// Pure rules of the Notice of an Impediment: who resolves each Impediment, which Impediments of a Work are noticed on its Ticket, and the
// text of the Notice. No I/O, clock or storage.

/**
 * Who resolves an Impediment, by its cause: the developer when it is in the Ticket, the branch, the pull request or the budget of that
 * Work; the operator when it is in the installation and would stop any Work; nobody when the factory resolves it by itself.
 */
export type ImpedimentOwner = 'developer' | 'operator' | 'none';

const owners: Record<ImpedimentCode, ImpedimentOwner> = {
  AUTHORIZATION_WITHDRAWN: 'developer',
  AUTHORIZATION_RESUME_PENDING: 'none',
  AUTHORIZATION_NOT_CONFIRMED: 'none',
  RESUME_REQUIRED: 'developer',
  // The cancellation ends the Work by itself; nothing is waited for.
  WORK_CANCELLED: 'none',
  PULL_REQUEST_CLOSED_UNMERGED: 'developer',
  DEPENDENCIES_NOT_EVALUATED: 'none',
  DEPENDENCY_PENDING: 'none',
  DEPENDENCY_EVALUATION_INCONCLUSIVE: 'none',
  ENVIRONMENT_NOT_EVALUATED: 'none',
  // The declaration lives in the repository, where the developer merges it.
  ENVIRONMENT_NOT_DECLARED: 'developer',
  ENVIRONMENT_DECLARATION_INVALID: 'developer',
  SANDBOX_CAPABILITY_MISSING: 'operator',
  GLOBAL_PAUSE: 'operator',
  CORRECTION_LIMIT_REACHED: 'developer',
  RECOVERY_LIMIT_REACHED: 'developer',
  CONTINUATION_LIMIT_REACHED: 'developer',
  EXECUTION_TIMEOUT: 'developer',
  TIMEOUT_OVERRUN_NOT_EXCLUDED: 'developer',
  QUESTION_PENDING: 'developer',
  QUESTION_CONTENT_LOST: 'developer',
  QUESTION_NOT_RECORDED: 'developer',
  QUESTION_ID_CONFLICT: 'developer',
  QUESTION_RECORDED_EXECUTION_UNCERTAIN: 'developer',
  PUBLICATION_BLOCKED: 'developer',
  PUBLICATION_NOT_PUBLISHABLE: 'developer',
  GUEST_EFFECT_OUT_OF_SCOPE: 'developer',
  HUMAN_CHANGE_RECONCILIATION: 'developer',
  BASE_TARGET_CHANGED: 'developer',
  REPAIR_EVENT_ALREADY_TREATED: 'developer',
  NO_PROGRESS_BETWEEN_BOOTS: 'developer',
  // The host could not confirm that the Work's own boot stopped: only the installation can see it.
  RECOVERY_CESSATION_UNCONFIRMED: 'operator',
  RECOVERY_START_UNCERTAIN: 'developer',
  // Decided by its cause below; without an installation cause, the developer is asked.
  RECOVERY_BLOCKED: 'developer',
  RECOVERY_CONTEXT_INSUFFICIENT: 'developer',
  PROMPT_TOO_LARGE: 'developer',
};

/** Failure codes whose cause is in the installation: its release, profile, Sandbox, composition or credentials. */
const installationCauses: readonly RegExp[] = [
  /(^|_)(INSTALLATION|RELEASE|ARTIFACT_SEED|GUEST_ASSETS?|WORKER_PROFILE)_/,
  /(^|_)SANDBOX_/,
  /_DRIFT$/,
  /_NOT_(COMPOSED|CONFIGURED|ENABLED)$/,
  /(^|_)(CREDENTIALS?|AUTHENTICATION|UNAUTHORIZED|AUTH|OAUTH|LOGIN|FORBIDDEN|DENIED)(_|$)/,
];

/** Who resolves `impediment`. A blocked recovery is the operator's when a boot or preparation was refused or its cause is the installation. */
export function impedimentOwner(impediment: Pick<Impediment, 'code' | 'cause'>): ImpedimentOwner {
  const cause = impediment.code === 'RECOVERY_BLOCKED' ? impediment.cause : undefined;
  if (cause && (blockingStartRefusal(cause) || installationCauses.some(pattern => pattern.test(cause)))) return 'operator';
  // A code no longer produced, read from an older record: in doubt, the developer is asked.
  return owners[impediment.code] ?? 'developer';
}

/** The identity of an Impediment's occurrence, as its Notice records it. */
export type NoticeIdentity = { code: string; since: string };
const sameOccurrence = (impediment: Impediment, notice: NoticeIdentity) => notice.code === impediment.code && notice.since === (impediment.since ?? '');

/**
 * The Impediments of a Work that still need their Notice: on an open Work, one Notice per occurrence (code and `since`) of an Impediment
 * someone must resolve. An Impediment that carries a Question is told by the Question itself.
 */
export function noticesDue(work: Pick<WorkView, 'result' | 'impediments'> & { notices?: readonly NoticeIdentity[] | undefined }): Impediment[] {
  if (work.result !== 'open') return [];
  return work.impediments.filter(
    impediment =>
      impediment.questionId === undefined && impedimentOwner(impediment) !== 'none' && !(work.notices ?? []).some(notice => sameOccurrence(impediment, notice)),
  );
}

/**
 * Visible body of a Notice. The developer's says what happened, what the Work did so far and the Impediment's next step (fenced: it may
 * quote failure details). The operator's says the Work waits for the installation and offers no command.
 */
export function noticeBody(input: {
  workId: string;
  impediment: Pick<Impediment, 'code' | 'nextStep'>;
  owner: Exclude<ImpedimentOwner, 'none'>;
  executions: number;
  pullRequest: { number: number; url: string } | null;
}): string {
  const done =
    `So far: ${input.executions} Execution${input.executions === 1 ? '' : 's'}; ` +
    (input.pullRequest ? `pull request ${input.pullRequest.url}.` : 'no pull request yet.');
  const header = [`**Software Factory notice** \`${input.impediment.code}\``, ''];
  if (input.owner === 'operator')
    return [
      ...header,
      `Work \`${input.workId}\` is waiting for the installation: \`${input.impediment.code}\` is resolved by the operator of the Software Factory, not on this Ticket.`,
      '',
      done,
      '',
      'There is nothing to answer here; the Work continues once the operator resolves it.',
    ].join('\n');
  return [...header, `Work \`${input.workId}\` stopped: \`${input.impediment.code}\`.`, '', done, '', 'Next step:', '', fenced(input.impediment.nextStep)].join(
    '\n',
  );
}

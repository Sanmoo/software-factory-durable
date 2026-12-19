// Pure rule: who resolves an Impediment. The owner follows the exit, never what is stopped: the developer when the exit is a decision about
// the Work or content in the tracker or the repository; the operator when only the machine or the installation's accounts remove it; none
// when it passes with time or another attempt. In doubt between developer and operator, the operator.
import { blockedStartCodePattern } from '../../contracts/index.js';
import type { Impediment, ImpedimentOwner } from '../types.js';

/** Owner of every Impediment code the Control creates (a `RECOVERY_BLOCKED` read without its cause falls to the operator). */
export const impedimentOwners = {
  QUESTION_PENDING: 'developer',
  HUMAN_CHANGE_RECONCILIATION: 'developer',
  PULL_REQUEST_CLOSED_UNMERGED: 'developer',
  RESUME_REQUIRED: 'developer',
  ENVIRONMENT_NOT_DECLARED: 'developer',
  ENVIRONMENT_DECLARATION_INVALID: 'developer',
  BASE_TARGET_CHANGED: 'developer',
  PUBLICATION_BLOCKED: 'developer',
  STACK_STOPPED: 'developer',
  PUBLICATION_NOT_PUBLISHABLE: 'developer',
  GUEST_EFFECT_OUT_OF_SCOPE: 'developer',
  CORRECTION_LIMIT_REACHED: 'developer',
  RECOVERY_LIMIT_REACHED: 'developer',
  CONTINUATION_LIMIT_REACHED: 'developer',
  COST_LIMIT_REACHED: 'developer',
  NO_PROGRESS_BETWEEN_BOOTS: 'developer',
  SANDBOX_CONTACT_LOST: 'developer',
  EXECUTION_TIMEOUT: 'developer',
  RECOVERY_CONTEXT_INSUFFICIENT: 'developer',
  REPAIR_EVENT_ALREADY_TREATED: 'developer',
  ORIGIN_BASE_ABSENT: 'developer',
  WORKFLOWS_PATCH_NOT_APPLIED: 'developer',
  GLOBAL_PAUSE: 'operator',
  REPOSITORY_REMOVED_FROM_DEFINITION: 'operator',
  TICKET_SOURCE_REMOVED_FROM_DEFINITION: 'operator',
  RECOVERY_CESSATION_UNCONFIRMED: 'operator',
  RECOVERY_BLOCKED: 'operator',
  DEPENDENCIES_NOT_EVALUATED: 'none',
  DEPENDENCY_PENDING: 'none',
  DEPENDENCY_EVALUATION_INCONCLUSIVE: 'none',
  STACK_BASE_MISSING_DEPENDENCY: 'none',
  ENVIRONMENT_NOT_EVALUATED: 'none',
  WORK_CANCELLED: 'none',
  // Internal losses: the Factory recovers from them by itself once the previous Execution ceased.
  QUESTION_RECORDED_EXECUTION_UNCERTAIN: 'none',
  QUESTION_ID_CONFLICT: 'none',
  QUESTION_NOT_RECORDED: 'none',
  QUESTION_CONTENT_LOST: 'none',
  TIMEOUT_OVERRUN_NOT_EXCLUDED: 'none',
  RECOVERY_START_UNCERTAIN: 'none',
  // No longer created: a Work suspended by an earlier version keeps them until the next complete read of its Ticket.
  AUTHORIZATION_WITHDRAWN: 'developer',
  AUTHORIZATION_RESUME_PENDING: 'none',
  AUTHORIZATION_NOT_CONFIRMED: 'none',
} as const satisfies Record<string, ImpedimentOwner>;
export type ImpedimentCode = keyof typeof impedimentOwners;

export const impedimentOwner = (code: string): ImpedimentOwner =>
  Object.hasOwn(impedimentOwners, code) ? impedimentOwners[code as ImpedimentCode] : 'operator';

/** An Impediment with the owner of its code, or the owner its cause names. */
export const impediment = (fields: Omit<Impediment, 'owner'> & { code: ImpedimentCode }, owner = impedimentOwner(fields.code)): Impediment => ({
  ...fields,
  owner,
});

/** An Impediment as stored: one recorded before owners existed has none, and gets the owner of its code. */
export const ownedImpediment = (item: Omit<Impediment, 'owner'> & { owner?: ImpedimentOwner | undefined }): Impediment => ({
  ...item,
  owner: item.owner ?? impedimentOwner(item.code),
});

// Phase prefixes of the dispatch holds (`${phase}_${code}`) that may wrap a returned failure.
export const failurePhases: readonly string[] = ['ACTIVATE_', 'STARTED_', 'REVIEW_', 'COMPLETED_', 'STOP_'];

/**
 * Returned failures that repeating cannot fix, derived conservatively from the code catalog (matched also after the dispatch phase prefix),
 * each with who fixes it: a boot/preparation refusal, the installation, release and Sandbox configuration, the worker profile/launch setup,
 * any drift, anything not composed/configured/enabled, credentials and model or GitHub login/authorization belong to the operator; the
 * repository's environment declaration and a context that cannot be assembled, to the developer. A code that is not here gets ONE
 * automatic operational recovery; a new deterministic code must be added here or it costs one recovery unit before `repeated` blocks it.
 */
export const failuresRepeatingCannotFix: readonly { pattern: RegExp; owner: Exclude<ImpedimentOwner, 'none'> }[] = [
  { pattern: /^ENVIRONMENT_DECLARATION_|^ENVIRONMENT_NOT_DECLARED$/, owner: 'developer' },
  { pattern: /^RECOVERY_CONTEXT_INSUFFICIENT$/, owner: 'developer' },
  { pattern: blockedStartCodePattern, owner: 'operator' },
  {
    pattern: /^ENVIRONMENT_(CONFIGURATION|BASE|PREPARATION|DISK|OWNERSHIP|REF)_|^ENVIRONMENT_NOT_(PINNED|EVALUATED|PREPARED|OWNED)$/,
    owner: 'operator',
  },
  { pattern: /^(INSTALLATION|RELEASE|ARTIFACT_SEED|WORKER_PROFILE)_/, owner: 'operator' },
  { pattern: /^SANDBOX_ADAPTER_UNAVAILABLE$/, owner: 'operator' },
  {
    pattern:
      /^WORKER_(NODE24_REQUIRED|PRIVATE_PATH_REQUIRED|ROLE_UNSUPPORTED|QUALIFICATION_CLOSED|BUDGET_INVALID|ENVIRONMENT_INVALID|LAUNCH_INVALID|BOOTSTRAP_INVALID|HANDOFF_UNAVAILABLE|MODEL_MISMATCH|MODEL_NOT_FOUND|PROVIDER_REFUSED|BOOT_MISMATCH)$/,
    owner: 'operator',
  },
  { pattern: /_DRIFT$/, owner: 'operator' },
  { pattern: /_CONFIGURATION_(INVALID|MISMATCH)$/, owner: 'operator' },
  { pattern: /_NOT_(COMPOSED|CONFIGURED|ENABLED)$/, owner: 'operator' },
  { pattern: /(^|_)(CREDENTIALS?|AUTHENTICATION|AUTHORIZATION|AUTHORIZED|UNAUTHORIZED|AUTH|OAUTH|LOGIN|FORBIDDEN|DENIED)(_|$)/, owner: 'operator' },
];

/** Who fixes a returned failure the catalog lists, or null when repeating may fix it. */
export function catalogedFailure(code: string): Exclude<ImpedimentOwner, 'none'> | null {
  const prefix = failurePhases.find(item => code.startsWith(item));
  const bare = prefix ? code.slice(prefix.length) : code;
  return failuresRepeatingCannotFix.find(entry => entry.pattern.test(code) || entry.pattern.test(bare))?.owner ?? null;
}

/**
 * The owner of a `RECOVERY_BLOCKED` by the failure behind it: one the catalog lists belongs to whoever it names; any other block (no failure,
 * or one repeating may fix) waits for the developer's decision about the Work.
 */
export const blockedRecoveryOwner = (failure: string | null): ImpedimentOwner => (failure && catalogedFailure(failure)) || 'developer';

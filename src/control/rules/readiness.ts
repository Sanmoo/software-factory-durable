import type {
  ChecksEvaluation,
  DependencyState,
  ExecutionView,
  GateLabelState,
  HeldExecutionView,
  Impediment,
  PublicationView,
  ReadinessBasis,
  ReadinessEffect,
  ReadinessEvaluation,
  ReadinessReason,
  ReadinessView,
  ScopeUpdateView,
  StackAncestry,
} from '../types.js';
import { mergeStep } from './checks.js';
import { trunkConflictClass, trunkOnlyConflict, type BaseHead } from './stack-rebase.js';
import { gateNotPassedLabelWanted, publicationStep, publishableContent, reviewedHeadOf } from './publication.js';
import { startable } from './dependencies.js';
import { gateNotPassedLabel } from '../../contracts/index.js';

// Pure rules of ticket 16 (spec §3.3, §9.2 steps 1-7, §9.3): internal readiness of the Work's own PR from CURRENT evidence only, and which
// draft/ready conversion (a controller effect) applies. No I/O, clock or randomness. Ticket 15's checks explanation and ticket 14's
// publication/verification are consumed, never re-derived here; human review, approval and merge are never decided or performed.

export type ReadinessFacts = {
  result: string;
  current: boolean;
  publication?: PublicationView | null | undefined;
  execution: ExecutionView | null;
  previousExecutions: ExecutionView[];
  impediments: Impediment[];
  dependencies: DependencyState;
  queue: { pending: boolean };
  correction: { consumed: boolean } | null;
  pendingRecovery: unknown;
  /** The Execution with a hold that still occupies its Slot: it replaces a pending Recovery, which cannot run while the Hold holds the Slot. */
  heldExecution?: Pick<HeldExecutionView, 'executionId' | 'code'> | null | undefined;
  scopeUpdates?: Pick<ScopeUpdateView, 'state'>[] | undefined;
  /** A Stacked Work: the Base below it and the latest comparison of that Base's head with its own head. */
  stack?: { base?: string | undefined; ancestry?: StackAncestry | null | undefined } | null | undefined;
  /** The open Base of a Stacked Work with its fact at the current head of its pull request: the trunk conflict's classification. */
  base?: Pick<BaseHead, 'work_id' | 'branch' | 'head' | 'conflict'> | null | undefined;
};

const limitationsNote = 'Human review/approval is a human stage: it is never read as a blocker and never performed by the Factory; merge is human only.';
/** The requirement set as a comparable identity (context, integration, strictness, interpretations), never a hash of transient results. */
export function requirementsIdentity(checks: ChecksEvaluation): string {
  const requirements = checks.requirements
    .map(item => `${item.context}@${item.integrationId ?? '*'}${item.strict ? '!' : ''}<${[...item.sources].sort().join('+')}>`)
    .sort();
  // Ticket 39: the merge interpretation is part of the identity (a parameter change, e.g. the allowed merge methods, is a new basis).
  const modalities = checks.modalities
    .map(item => `${item.type}:${item.interpretation}${item.merge ? `/${item.merge}:${item.reason ?? ''}` : ''}@${item.source}`)
    .sort();
  return `${checks.requiredSet}|${requirements.join(',')}|${modalities.join(',')}|strict:${[...checks.strict.sources].sort().join('+')}`;
}

export function readinessBasis(input: {
  pullRequest: { number: number; nodeId: string };
  checks: ChecksEvaluation | null;
  verified: PublicationView['verified'] | null | undefined;
}): ReadinessBasis {
  const { checks } = input;
  return {
    pullRequest: input.pullRequest.number,
    nodeId: input.pullRequest.nodeId,
    headSha: checks?.pullRequest.headSha ?? null,
    baseRef: checks?.pullRequest.baseRef ?? null,
    baseTip: checks?.pullRequest.baseTip ?? null,
    strict: checks?.strict.required ?? false,
    requirements: checks ? requirementsIdentity(checks) : null,
    verifiedHead: input.verified?.head ?? null,
    contentSha256: input.verified?.contentSha256 ?? null,
    checksAt: checks?.completedAt ?? null,
    checksOutcome: checks?.outcome ?? null,
    draft: checks?.pullRequest.draft ?? null,
  };
}

/** Spec §9.2 step 6: identity/head/base/requirements (and the base tip only when strict applies) of two evaluations. Base advancing alone is no change. */
export function sameBasis(a: ReadinessBasis, b: ReadinessBasis): boolean {
  return (
    a.pullRequest === b.pullRequest &&
    a.nodeId === b.nodeId &&
    a.headSha === b.headSha &&
    a.baseRef === b.baseRef &&
    a.requirements === b.requirements &&
    a.verifiedHead === b.verifiedHead &&
    a.contentSha256 === b.contentSha256 &&
    a.strict === b.strict &&
    (!a.strict || a.baseTip === b.baseTip)
  );
}

const unsettled = (execution: ExecutionView | null) =>
  execution !== null &&
  (execution.state === 'reserved' ||
    execution.state === 'started' ||
    execution.state === 'held' ||
    execution.slot.held ||
    (execution.state === 'ended' && execution.end?.cessation !== 'confirmed'));

/** The Dependencies as readiness sees them: a Stacked Work may be ready while its Base is open (GitHub keeps its merge behind the Base's). */
const dependencyStanding = (latest: Parameters<typeof startable>[0] | null) => (latest && startable(latest) ? 'satisfied' : (latest?.conclusion ?? null));
/** The Work-side facts of a trunk conflict in the shape the stack rebase rule reads: readiness facts and the checks of the head. */
function trunkConflictWork(checks: ChecksEvaluation, facts: ReadinessFacts) {
  const stack = facts.stack ? { base: facts.stack.base ?? '', ancestry: facts.stack.ancestry ?? null } : null;
  const pulled = facts.publication ? facts.publication : null;
  const publication = pulled
    ? {
        state: pulled.state,
        base: pulled.base,
        linkedHeads: pulled.linkedHeads ?? [],
        pullRequest: pulled.pullRequest ? { headSha: pulled.pullRequest.headSha } : null,
      }
    : null;
  return {
    result: facts.result,
    stack,
    publication,
    checks: { latest: { conflict: checks.conflict, pullRequest: { headSha: checks.pullRequest.headSha } } },
  };
}
/**
 * Absence of conflict must be CONFIRMED (tri-state): unknown mergeability is uncertain, never a pass and never a repair trigger. A conflict
 * only with the trunk (the head these checks read already contains the Base's head) is classified by the Base's fact at its current head:
 * inherited (the Base also conflicts) does not count, own (the Base is clean) counts as a conflict, and an unknown Base fact is uncertain.
 */
function conflictReason(checks: ChecksEvaluation, read: boolean, facts: ReadinessFacts): 'MERGE_CONFLICT' | 'MERGEABILITY_UNKNOWN' | null {
  if (!read || checks.conflict === 'unknown') return 'MERGEABILITY_UNKNOWN';
  if (checks.conflict === 'none') return null;
  const base = facts.base;
  if (!base || !trunkOnlyConflict(trunkConflictWork(checks, facts), base)) return 'MERGE_CONFLICT';
  const kind = trunkConflictClass(base.conflict);
  return kind === 'inherited' ? null : kind === 'own' ? 'MERGE_CONFLICT' : 'MERGEABILITY_UNKNOWN';
}
/**
 * Concurrency reasons: an unsettled or queued activity may change the content; an installation reconciliation does not exclude a
 * concurrent writer. A Recovery pending does not run while a Hold occupies the Slot, so the Hold replaces it.
 */
function addConcurrency(
  facts: ReadinessFacts,
  add: (area: ReadinessReason['area'], certainty: ReadinessReason['certainty'], code: string, subject?: string) => void,
) {
  if (unsettled(facts.execution)) add('concurrency', 'confirmed', 'ACTIVITY_UNSETTLED', facts.execution!.executionId);
  if (facts.queue.pending) add('concurrency', 'confirmed', 'ACTIVITY_PENDING');
  if (facts.heldExecution) add('concurrency', 'confirmed', 'EXECUTION_HELD');
  else if (facts.pendingRecovery) add('concurrency', 'confirmed', 'RECOVERY_PENDING');
  if (facts.correction && !facts.correction.consumed) add('concurrency', 'confirmed', 'CORRECTION_OPEN');
  if ((facts.scopeUpdates ?? []).some(item => item.state !== 'consumed')) add('concurrency', 'confirmed', 'SCOPE_UPDATE_NOT_CONSUMED');
}

/** The decision a set of reasons gives: any confirmed reason blocks, an uncertain one leaves it unknown, none at all is ready. */
const decisionOf = (reasons: readonly ReadinessReason[]): ReadinessEvaluation['decision'] =>
  reasons.some(item => item.certainty === 'confirmed') ? 'not-ready' : reasons.length ? 'unknown' : 'ready';
/**
 * Spec §9.2 steps 1-5 and §9.3: one evaluation from the given facts. Every unmet condition is an independent reason (none hides another).
 * `ready` only with no reason at all; any confirmed reason makes it `not-ready`; otherwise an uncertain one makes it `unknown`.
 */
export function evaluateReadiness(input: {
  at: string;
  source: ReadinessEvaluation['source'];
  facts: ReadinessFacts;
  checks: ChecksEvaluation | null;
  /** Installation-level reconciliation (ticket 26): `required` = global uncertainty about own runtime resources (a concurrent writer is not excluded). */
  installation: 'settled' | 'reconciliation-required';
  /** The dependency evaluation THIS evaluation read fresh (its attempt id): the recorded conclusion must be that one, otherwise it is stale
   * (uncertain). Null: not enforced (a recorded evaluation, which never converts nor confirms readiness by itself). */
  dependencyAttempt?: string | null;
}): ReadinessEvaluation {
  const { facts, checks } = input;
  const reasons: ReadinessReason[] = [];
  const notes: string[] = [limitationsNote];
  const add = (area: ReadinessReason['area'], certainty: ReadinessReason['certainty'], code: string, subject?: string) =>
    reasons.push({ area, certainty, code, ...(subject !== undefined ? { subject } : {}) });
  const publication = facts.publication ?? null;
  const pull = publication?.pullRequest ?? null;
  // 1. Ownership and state.
  if (facts.result !== 'open' || !facts.current) add('ownership', 'confirmed', 'WORK_NOT_CURRENT');
  // Ticket 14: the own PR is linked by correlation, its description conforms, and no newer basis is waiting to be evaluated/discovered.
  if (!publication || publication.state !== 'published' || !pull)
    add('publication', 'confirmed', 'OWN_PULL_REQUEST_NOT_PUBLISHED', publication?.state ?? 'none');
  else {
    if (publication.description?.conformant !== true) add('publication', 'confirmed', 'DESCRIPTION_NOT_CONFORMANT');
    if (publicationStep({ result: facts.result, execution: facts.execution, previousExecutions: facts.previousExecutions, publication }).kind !== 'none') {
      add('publication', 'confirmed', 'PUBLICATION_BASIS_PENDING');
    }
  }
  // 4. Content/spec/instructions/two current opinions/gates: the end-of-Execution verification of the basis Execution, as its publication
  // recorded it. The treatments in it are informative: the Builder decides whether to adopt each finding.
  const verified = publication?.verified ?? null;
  if (!verified) add('content', 'confirmed', 'CONTENT_NOT_VERIFIED');
  else {
    const basis = [...facts.previousExecutions, ...(facts.execution ? [facts.execution] : [])].find(item => item.executionId === verified.executionId);
    if (!basis) add('content', 'confirmed', 'VERIFIED_BASIS_NOT_FOUND');
    else {
      const decision = publishableContent(basis);
      if (!decision.ok) for (const code of decision.reasons.slice(0, 16)) add('content', 'confirmed', 'CONTENT_NOT_VERIFIED', code);
      else if (decision.verified.head !== reviewedHeadOf(verified) || decision.verified.contentSha256 !== verified.contentSha256)
        add('content', 'confirmed', 'VERIFIED_CONTENT_MISMATCH');
    }
  }
  // 2-3. Ticket 15's explanation of the GitHub required checks of the CURRENT head (never borrowed from another head, PR or instant).
  if (!checks) add('checks', 'uncertain', 'CHECKS_NOT_EVALUATED');
  else if (pull && checks.pullRequest.number !== pull.number) add('checks', 'uncertain', 'CHECKS_OF_ANOTHER_PULL_REQUEST');
  else {
    const read = checks.completeness.pullRequest === 'complete';
    if (checks.pullRequest.merged || checks.pullRequest.state === 'closed' || checks.outcome === 'not-applicable')
      add('closed', 'confirmed', checks.pullRequest.merged ? 'PULL_REQUEST_MERGED' : 'PULL_REQUEST_CLOSED');
    if (read && verified && checks.pullRequest.headSha !== verified.head)
      add('content', 'confirmed', 'HEAD_NOT_VERIFIED_CONTENT', checks.pullRequest.headSha ?? 'unknown');
    for (const reason of checks.reasons) {
      if (reason.category === 'closed') continue;
      // Ticket 39: a base rule that blocks the human merge for anyone without bypass is a CONFIRMED impediment (never readiness); the Factory
      // never uses or recommends a bypass. After a Factory-placed ready it is a confirmed loss (back to draft, ticket 16).
      if (reason.category === 'merge') {
        add('merge', 'confirmed', `MERGE_BLOCKED_${reason.code}`, reason.subject);
        continue;
      }
      // A required result that is waiting, failed, operational, uncertain or behind a strict base is a CONFIRMED unmet requirement; only an
      // incomplete/unsupported/changed read is uncertain. Ownership mismatches are confirmed (never the own PR as linked).
      // Strict + base advanced (spec §9.3): the base moving alone never converts a ready PR to draft nor triggers reviews: uncertain only.
      const certainty = reason.category === 'indeterminate' || reason.category === 'strict' ? 'uncertain' : 'confirmed';
      // A head the Factory never linked is a CONTENT loss of its own PR (someone pushed to its branch), not a dispute of the PR's identity.
      const area = reason.code === 'HEAD_NOT_LINKED_BY_FACTORY' ? 'content' : reason.category === 'ownership' ? 'ownership' : 'checks';
      add(area, certainty, `CHECKS_${reason.code}`, reason.subject);
    }
    if (!checks.reasons.length && checks.outcome !== 'satisfied' && checks.outcome !== 'not-applicable')
      add('checks', 'uncertain', 'CHECKS_NOT_SATISFIED', checks.outcome);
    const conflict = conflictReason(checks, read, facts);
    if (conflict) add('conflict', conflict === 'MERGE_CONFLICT' ? 'confirmed' : 'uncertain', conflict);
  }
  // Every pertinent impediment of the Work (authorization, question, limits, publication, recovery, timeout...), each independent.
  for (const impediment of facts.impediments.slice(0, 32)) add('impediment', 'confirmed', impediment.code, impediment.questionId);
  const conclusion = dependencyStanding(facts.dependencies.latest);
  if (input.dependencyAttempt && facts.dependencies.latest?.attemptId !== input.dependencyAttempt) add('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CURRENT');
  if (conclusion === 'pending') add('dependencies', 'confirmed', 'DEPENDENCIES_PENDING');
  else if (conclusion !== 'satisfied') add('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CONFIRMED', conclusion ?? 'not-evaluated');
  addConcurrency(facts, add);
  if (input.installation === 'reconciliation-required') add('installation', 'uncertain', 'INSTALLATION_RECONCILIATION_REQUIRED');
  const decision = decisionOf(reasons);
  return {
    at: input.at,
    source: input.source,
    decision,
    reasons,
    notes,
    basis: readinessBasis({ pullRequest: pull ?? { number: checks?.pullRequest.number ?? 0, nodeId: '' }, checks, verified }),
    gateLabel: gateLabelOf({ publication, pull, verified, checks }),
  };
}

/**
 * The warning label the declared gates of the verified published content demand, and the label observed on the own PR by the PR read that the
 * readiness already makes. While the PR is not published and verified (or the label was not observed), nothing is
 * demanded and no write applies. The label matches the declaration before the PR is marked ready; a mismatch never returns the PR to draft.
 */
function gateLabelOf(input: {
  publication: PublicationView | null;
  pull: PublicationView['pullRequest'];
  verified: PublicationView['verified'] | null;
  checks: ChecksEvaluation | null;
}): GateLabelState {
  const { publication, pull, verified, checks } = input;
  if (publication?.state !== 'published' || !pull || !verified) return { wanted: false, present: null };
  const labels = checks && checks.pullRequest.number === pull.number && checks.completeness.pullRequest === 'complete' ? checks.pullRequest.labels : null;
  const observed = labels != null ? labels.includes(gateNotPassedLabel) : null;
  return { wanted: gateNotPassedLabelWanted(verified.gates), present: observed };
}

/** The label observed on the own PR still differs from what the verified content asks for. An unread label is not confirmed equal; it is no
 * pending write either (gateLabelWrite decides the write only from an observed label). */
export function gateLabelDiffers(evaluation: Pick<ReadinessEvaluation, 'gateLabel'>): boolean {
  return gateLabelWrite(evaluation) !== null;
}

/** The write that puts the PR's warning label in line with the verified content, when the label was observed and differs; nothing when it
 * already matches or was not observed. */
export function gateLabelWrite(evaluation: Pick<ReadinessEvaluation, 'gateLabel'>): 'add' | 'remove' | null {
  const label = evaluation.gateLabel;
  if (label == null || label.present === null || label.present === label.wanted) return null;
  return label.wanted ? 'add' : 'remove';
}

/** Whether a recorded evaluation calls for a fresh recheck: a conversion, a warning label write, or the confirmation of internal readiness. */
export function readinessRecheck(evaluation: ReadinessEvaluation, view: Pick<ReadinessView, 'internal'>, action: Pick<ReadinessAction, 'action'>): boolean {
  return action.action !== 'none' || gateLabelWrite(evaluation) !== null || (evaluation.decision === 'ready' && view.internal !== 'ready');
}

/** The conversion the recheck decided applies. It must match the one planned from the recorded evaluation, except when this pass wrote the
 * label the PR was waiting for: the label explains a plan without a conversion becoming mark-ready. */
export function conversionToApply(input: {
  planned: Pick<ReadinessAction, 'action' | 'blocked'>;
  decided: Pick<ReadinessAction, 'action'>;
  labelWrite: 'add' | 'remove' | null;
}): 'mark-ready' | 'convert-to-draft' | null {
  if (input.decided.action === 'none') return null;
  if (input.decided.action === input.planned.action) return input.decided.action;
  return input.labelWrite !== null &&
    input.planned.action === 'none' &&
    input.planned.blocked.includes('DECLARED_GATE_LABEL_PENDING') &&
    input.decided.action === 'mark-ready'
    ? input.decided.action
    : null;
}

/** The draft/ready conversion the observed flag asks for, before the declared-gate label and the recorded effects are considered. */
function conversionWanted(decision: ReadinessEvaluation['decision'], observed: 'draft' | 'ready' | 'unknown'): 'mark-ready' | 'convert-to-draft' | null {
  if (decision === 'ready' && observed === 'draft') return 'mark-ready';
  if (decision === 'not-ready' && observed === 'ready') return 'convert-to-draft';
  return null;
}

/** A ready the Factory did not place is never undone, except while a Correction is open: the Repair only publishes on a draft. */
const humanReadyStands = (evaluation: Pick<ReadinessEvaluation, 'reasons'>, view: Pick<ReadinessView, 'flag'>) =>
  view.flag.factory !== 'ready' && !evaluation.reasons.some(item => item.code === 'CORRECTION_OPEN');

/** `awaiting`: the not-applied conversion a repetition must be authorized for, when that is what blocks. */
export type ReadinessAction = {
  action: 'none' | 'mark-ready' | 'convert-to-draft';
  blocked: string[];
  notes: string[];
  authorization: string | null;
  awaiting?: Pick<ReadinessEffect, 'effectId' | 'action'>;
};
/** The repetitions a transient failure gets by itself, on the same basis and in the same direction, before an authorization is required. */
export const transientRepetitions = 3;
/** A conversion GitHub did not apply for a reason that may vanish on the next attempt: a GraphQL error without `type`, or an unknown
 * outcome (transport loss, 5xx) the independent read showed not applied. A typed GraphQL error and any other known failure are not. */
const transientFailure = (effect: ReadinessEffect) =>
  effect.state === 'not-applied' &&
  !effect.neverSent &&
  (effect.attempt?.outcome === 'unknown' || (effect.attempt?.outcome === 'known-failure' && effect.attempt.code === 'GITHUB_GRAPHQL_ERROR'));
/** The latest not-applied conversions of one direction on one basis, newest first, up to the first one that is not (a confirmed one, or
 * another basis). */
function notAppliedRun(effects: readonly ReadinessEffect[], action: ReadinessEffect['action'], basis: ReadinessBasis): ReadinessEffect[] {
  const run: ReadinessEffect[] = [];
  for (const effect of [...effects].reverse()) {
    if (effect.action !== action) continue;
    if (effect.state !== 'not-applied' || !sameBasis(effect.basis, basis)) break;
    run.push(effect);
  }
  return run;
}
/** Repeated by itself: every not-applied conversion of the run failed transiently, none was an attempt an operator authorized, and the run
 * holds at most the first attempt and its repetitions so far. */
const repeatsByItself = (run: readonly ReadinessEffect[]) =>
  run.length > 0 && run.length <= transientRepetitions && run.every(effect => transientFailure(effect) && effect.authorization === null);
/** A not-applied conversion repeated without an authorization: the ONE re-evaluation of a conversion that provably never left (crash or
 * abort after the intent, before the request), or a transient failure still within its repetitions. */
function implicitRepetition(effects: readonly ReadinessEffect[], failed: ReadinessEffect, basis: ReadinessBasis): boolean {
  const unsent = effects.filter(item => item.action === failed.action && item.neverSent && sameBasis(item.basis, basis)).length;
  return (failed.neverSent === true && unsent <= 1) || repeatsByItself(notAppliedRun(effects, failed.action, basis));
}

/**
 * Which conversion applies to the OBSERVED flag. Ready → mark ready, whoever placed the draft (a person who wants to hold the PR
 * requests changes or cancels the Work); confirmed loss → back to draft only when the Factory placed ready, or whoever placed it while a
 * Correction is open (`CORRECTION_OPEN`); unknown → nothing (no flag oscillation on a network failure). A not-applied conversion of the
 * same basis is repeated by itself only after a transient failure, up to `transientRepetitions` times in the same direction; otherwise it
 * needs an authorization.
 */
export function readinessAction(input: {
  evaluation: ReadinessEvaluation;
  view: Pick<ReadinessView, 'flag' | 'authorization' | 'effects'>;
  observed: 'draft' | 'ready' | 'unknown';
}): ReadinessAction {
  const { evaluation, view, observed } = input;
  const none = (blocked: string[] = [], notes: string[] = []): ReadinessAction => ({ action: 'none', blocked, notes, authorization: null });
  if (evaluation.reasons.some(item => item.area === 'closed')) return none();
  const labelPending = gateLabelDiffers(evaluation);
  // The PR is never marked ready while the label observed does not match the declared gates of the verified content; a label divergence
  // never returns it to draft.
  const asked = conversionWanted(evaluation.decision, observed);
  const wanted = asked === 'mark-ready' && labelPending ? null : asked;
  if (!wanted) return none(asked === 'mark-ready' && labelPending ? ['DECLARED_GATE_LABEL_PENDING'] : []);
  // A disputed ownership (another PR identity, author, branch, repository, base or a head the Factory never linked) blocks EVERY mutation.
  if (evaluation.reasons.some(item => item.area === 'ownership')) return none(['OWNERSHIP_DISPUTED']);
  if (wanted === 'convert-to-draft' && humanReadyStands(evaluation, view)) return none([], ['READY_FLAG_NOT_PLACED_BY_FACTORY']);
  let authorization: string | null = null;
  const granted = view.authorization;
  const failed = [...view.effects].reverse().find(item => item.action === wanted);
  if (failed?.state === 'not-applied' && sameBasis(failed.basis, evaluation.basis)) {
    if (!implicitRepetition(view.effects, failed, evaluation.basis)) {
      const binding = granted?.binding;
      if (granted?.purpose !== 'repeat-conversion' || binding?.kind !== 'not-applied' || binding.effectId !== failed.effectId)
        return { ...none(['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']), awaiting: { effectId: failed.effectId, action: failed.action } };
      authorization = granted.request_id;
    }
  }
  return { action: wanted, blocked: [], notes: [], authorization };
}

/**
 * The evaluation a Question never hides: a Question is asked BECAUSE a stop exists, so the Impediment it records for itself
 * (`QUESTION_PENDING` of its own Question ids) is no evidence that the stop ended. Those reasons are dropped and the decision is
 * recomputed; every other reason, and the decision the others give, stands.
 */
export function withoutOwnQuestions(evaluation: ReadinessEvaluation, questionIds: ReadonlySet<string>): ReadinessEvaluation {
  const own = (reason: ReadinessReason) => reason.area === 'impediment' && reason.code === 'QUESTION_PENDING' && questionIds.has(reason.subject!);
  const reasons = evaluation.reasons.filter(reason => !own(reason));
  return { ...evaluation, decision: decisionOf(reasons), reasons };
}

/** Internal readiness after an evaluation: `ready` is only confirmed by a recheck (or kept for the same basis); otherwise withdrawn. */
export function internalReadiness(previous: Pick<ReadinessView, 'internal' | 'latest'> | null, evaluation: ReadinessEvaluation): ReadinessView['internal'] {
  if (evaluation.decision !== 'ready') return evaluation.decision;
  if (evaluation.source === 'recheck') return 'ready';
  return previous?.internal === 'ready' && sameBasis(previous.latest.basis, evaluation.basis) ? 'ready' : 'unknown';
}

/** A ready over the Factory's draft is a human ready. A draft over its ready is not a human flag: the Factory takes it out of draft. */
export function isHumanReady(view: Pick<ReadinessView, 'flag'>, observed: 'draft' | 'ready' | 'unknown'): boolean {
  return observed === 'ready' && view.flag.factory === 'draft';
}

export const readinessFingerprint = (evaluation: ReadinessEvaluation) =>
  JSON.stringify({ ...evaluation, at: null, basis: { ...evaluation.basis, checksAt: null } });

type FlagView = Pick<ReadinessView, 'internal'> & { flag: Pick<ReadinessView['flag'], 'observed'> };

/** Pronto para revisão humana: internally ready and the PR observed out of draft. */
export const readyForHumanReview = (view: FlagView) => view.internal === 'ready' && view.flag.observed === 'ready';

const readyStep = (view: FlagView) =>
  readyForHumanReview(view)
    ? 'Ready for human review: the evidence is current. Human review, approval and merge are human only; the Factory never approves or merges.'
    : 'Internally ready, but the Factory has not yet observed the PR out of draft: the flag is read again on a later cycle.';

/** The reason a conversion is blocked (disputed ownership, a conversion not applied, or the warning label of the declared gates). */
function blockedStep(evaluation: ReadinessEvaluation, blocked: string[]): string | null {
  if (blocked.includes('OWNERSHIP_DISPUTED'))
    return "The pull request no longer matches the Factory's own (identity, author, branch, repository or base): no conversion in either direction. Operator must inspect it on GitHub.";
  if (blocked.includes('CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'))
    return 'The conversion was not applied, and it is not repeated by itself any more. Inspect the reason; `factory authorize-readiness <work> --reason <text>` authorizes ONE new attempt.';
  if (blocked.includes('DECLARED_GATE_LABEL_PENDING'))
    return evaluation.gateLabel?.wanted
      ? 'The declared gates of the verified content did not all pass: the Factory puts the label `factory:gate-not-passed` on the PR before marking it ready.'
      : 'The declared gates of the verified content all passed: the Factory takes the label `factory:gate-not-passed` off the PR.';
  return null;
}

export function readinessNextStep(view: Pick<ReadinessView, 'effect' | 'latest'> & FlagView, blocked: string[]): string {
  if (view.effect && view.effect.state !== 'confirmed' && view.effect.state !== 'not-applied') {
    return 'A conversion was sent or may have been sent: it is discovered (the flag is read again) before anything is repeated.';
  }
  const blockedText = blockedStep(view.latest, blocked);
  if (blockedText) return blockedText;
  const merge = view.latest.reasons
    .filter(item => item.area === 'merge' && item.certainty === 'confirmed')
    .map(item => ({
      category: 'merge' as const,
      code: item.code.replace(/^MERGE_BLOCKED_/, ''),
      ...(item.subject !== undefined ? { subject: item.subject } : {}),
    }));
  const blockedMerge = mergeStep(merge);
  if (blockedMerge && view.internal !== 'ready') {
    const others = view.latest.reasons
      .filter(item => item.certainty === 'confirmed' && item.area !== 'merge')
      .map(item => item.code)
      .slice(0, 8);
    return `Not ready. ${blockedMerge}${others.length ? ` Also not ready: ${others.join(', ')}.` : ''}`;
  }
  if (view.internal === 'ready') return readyStep(view);
  if (view.internal === 'unknown')
    return 'Readiness is not confirmed (transient or incomplete evidence): the draft/ready flag is kept and the evidence is read again on a later cycle.';
  return `Not ready: ${view.latest.reasons
    .filter(item => item.certainty === 'confirmed')
    .map(item => item.code)
    .slice(0, 8)
    .join(', ')}.`;
}

import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConfiguredRepository, QuestionView } from '../types.js';
import { costCeiling, costLimitCode, counterOf, defaultLimits, exhaustionCodes, initialCost, usd, type BudgetCounterName } from '../rules/budget.js';
import { budgetAnswer, budgetAnswerKeywords, budgetQuestion, continueAmount, continueCostAmount, costQuestion } from '../rules/budget-question.js';
import { occupying } from '../rules/cycles.js';
import { ownPullRequestOf } from '../rules/delivery.js';
import { impediment } from '../rules/impediment-owner.js';
import { guestEffectOutOfScope, liveBasisRecoverable, liveBlockUnread, reevaluableReasons, workMarker } from '../rules/publication.js';
import { readinessAction, withoutOwnQuestions } from '../rules/readiness.js';
import { validateQuestionRequest } from '../rules/questions.js';
import { reviewIncompleteRound } from '../rules/recovery.js';
import { reviewNotStarted } from '../rules/review.js';
import { continueStop, stopQuestion, stopsOf, type StopCode } from '../rules/stop-question.js';
import { contactLossLimit, noProgressBoots } from '../rules/boot-rotation.js';
import { openCurrentWork, loadWork, type WorkRecord } from './work-record.js';
import { applyCostGrant, applyGrant, ensureBudget } from './budget.js';
import { cancelIn } from './cycles.js';
import { liftLiveBlock } from './publication.js';
import { questions, questionSha256, readQuestions, withdrawFactoryQuestion, type FactorySubject } from './questions.js';
import { applyRecoveryRequest } from './recovery-request.js';
import type { Session } from './store.js';

// The Factory's own Questions on the Ticket: when a budget counter of a Work is exhausted, and when the Work stopped where trying again by
// itself is not safe, its publication included. This pass runs after each polling cycle, one commit per Work: it applies the accepted
// answers not applied yet (`continue` grants, tries again, has the remote read again or repeats the conversion; `end` cancels; anything else
// decides nothing), then asks for each exhaustion or stop without an open Question and withdraws the Question of one that was resolved
// another way (a `factory grant`, `resume`, `reevaluate-publication` or `authorize-readiness`).

type Limits = Pick<ConfiguredRepository, 'correctionLimit' | 'recoveryLimit' | 'costLimitUsd'>;
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
type Subject = FactorySubject;
const counters: readonly BudgetCounterName[] = ['corrections', 'recoveries', 'continuations'];
const exhausted = (work: WorkRecord, counter: BudgetCounterName) => work.impediments.some(item => item.code === exhaustionCodes[counter]);
const costExhausted = (work: WorkRecord) => work.impediments.some(item => item.code === costLimitCode);
/** Nothing of the Work runs: its Execution, if any, ended and released its Slot. */
const idle = (work: WorkRecord) => !(work.execution && occupying(work.execution));
/** The blocked publication, as the publication stops see it. */
function blockedPublication(work: WorkRecord) {
  const publication = work.publication;
  if (publication?.state !== 'blocked') return null;
  return { reevaluable: reevaluableReasons(publication.reasons), rereading: publication.reevaluation?.state === 'pending' || liveBlockUnread(publication) };
}
const aboutConversion = (question: QuestionView) => question.stop?.code === 'CONVERSION_NOT_APPLIED';
/** The boots a stop's diagnostic names: the two V2-14 read, or the four Contact losses that blocked the Work. */
const stopBoots = (work: WorkRecord, code: StopCode) =>
  code === 'SANDBOX_CONTACT_LOST'
    ? work.bootLedger?.slice(-contactLossLimit)
    : code === 'NO_PROGRESS_BETWEEN_BOOTS'
      ? noProgressBoots(work.bootLedger)
      : undefined;
/**
 * The ids of the Work's Questions about the not-applied conversion, read as its own Impediment while the stop they ask about is decided:
 * the Question exists BECAUSE that stop exists, so it is no evidence that the stop ended.
 */
type ConversionQuestions = ReadonlySet<string>;
const askedAboutConversion = (questions: readonly QuestionView[]): ConversionQuestions =>
  new Set(questions.filter(aboutConversion).map(question => question.questionId));
/** The not-applied conversion that waits for a decision to be repeated, while no other conversion is under way. */
function awaitingConversion(work: WorkRecord, own: ConversionQuestions) {
  const view = work.readiness;
  if (!view || (view.effect && (view.effect.state === 'intended' || view.effect.state === 'attempted'))) return null;
  // The Question asked ABOUT this stop records an Impediment of its own: reading it as evidence that the stop ended would withdraw the
  // Question and ask it again on the next pass, forever, each time with a new id and a new comment on the Ticket.
  const evaluation = withoutOwnQuestions(view.latest, own);
  return readinessAction({ evaluation, view, observed: view.flag.observed }).awaiting ?? null;
}
const stopsOfWork = (work: WorkRecord, own: ConversionQuestions) =>
  stopsOf({
    impediments: work.impediments,
    blockedRequest: work.execution?.blockedRequest,
    publication: blockedPublication(work),
    returning: work.queue.pending || Boolean(work.pendingRecovery),
    ownPullRequest: ownPullRequestOf(work) !== null,
    conversionNotApplied: Boolean(awaitingConversion(work, own)),
  });
/** What the Work needs a decision on now. */
const subjects = (work: WorkRecord, own: ConversionQuestions): Subject[] => [
  ...counters.filter(counter => exhausted(work, counter)).map(budget => ({ budget })),
  ...(costExhausted(work) ? [{ cost: true } as const] : []),
  ...stopsOfWork(work, own).map(stop => ({ stop })),
];
const subjectOf = (question: QuestionView): Subject | null =>
  question.budget ? { budget: question.budget.counter } : question.cost ? { cost: true } : question.stop ? { stop: question.stop.code } : null;
const key = (subject: Subject) => ('budget' in subject ? `budget:${subject.budget}` : 'cost' in subject ? 'cost:cost' : `stop:${subject.stop}`);
const decided = (question: QuestionView) => (question.budget ?? question.cost ?? question.stop)!;

/** `cancelled`: a Work an `end` answer cancelled; its activity, if any, is interrupted by the caller like any cancellation. */
export async function settleFactoryQuestions(
  session: Session,
  readWorks: () => Promise<WorkRecord[]>,
  limits: (repository: string) => Limits | undefined,
  cancelled: (work_id: string) => void,
) {
  for (const work of await readWorks()) {
    if (work.result !== 'open') continue;
    const known = (await readQuestions(session, work)).filter(subjectOf);
    if (!subjects(work, askedAboutConversion(known)).length && !known.some(question => question.state === 'open' || unapplied(question))) continue;
    if ((await session.commit(tx => settle(tx, work.work_id, limits), BACKGROUND_CONTEXT)) === 'cancelled') cancelled(work.work_id);
  }
}

const unapplied = (question: QuestionView) => question.state === 'answered' && (question.budget ?? question.cost ?? question.stop)?.decision === null;

async function settle(tx: Tx, work_id: string, limits: (repository: string) => Limits | undefined) {
  const work = await currentWork(tx, work_id);
  if (!work) return 'stale' as const;
  const at = new Date().toISOString();
  const applied = await applyAnswers(tx, work, limits, at);
  if (applied === 'cancelled') return applied;
  const { open, own } = applied;
  const now = subjects(work, own);
  // A stop is asked about only once nothing of the Work runs: its Execution ended and released its Slot.
  const settled = idle(work);
  for (const subject of now) if (!open.has(key(subject)) && ('stop' in subject ? settled : true)) await ask(tx, work, subject, own, limits, at);
  const current = new Set(now.map(key));
  for (const subject of open.values()) if (!current.has(key(subject))) await withdrawFactoryQuestion(tx, work, subject, 'controller-dispatch', at);
  return 'settled' as const;
}

/**
 * Applies every accepted answer not applied yet; returns what still has an open Question and the Question ids about the not-applied
 * conversion, or `cancelled` after an `end`.
 */
async function applyAnswers(tx: Tx, work: WorkRecord, limits: (repository: string) => Limits | undefined, at: string) {
  const open = new Map<string, Subject>();
  const known: QuestionView[] = [];
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    if (question) known.push(question);
  }
  const own = askedAboutConversion(known);
  for (const question of known) {
    const subject = subjectOf(question);
    if (!subject) continue;
    if (question.state === 'open') open.set(key(subject), subject);
    if (unapplied(question) && (await apply(tx, work, question, subject, own, limits, at)) === 'end') return 'cancelled' as const;
  }
  return { open, own };
}

/** The open, current Work of this commit; null otherwise. */
async function currentWork(tx: Tx, work_id: string) {
  const work = await loadWork(tx, work_id);
  return work && (await openCurrentWork(work, tx)) ? work : null;
}

/**
 * The accepted answer of a Factory Question, applied once: `continue` grants or tries again, `end` cancels, anything else decides nothing.
 * An answer to a stop that is no longer there (lifted by the CLI meanwhile) decides nothing either.
 */
async function apply(
  tx: Tx,
  work: WorkRecord,
  question: QuestionView,
  subject: Subject,
  own: ConversionQuestions,
  limits: (repository: string) => Limits | undefined,
  at: string,
) {
  const { questionId, answer } = question;
  const live = 'budget' in subject || 'cost' in subject || (stopsOfWork(work, own).includes(subject.stop) && idle(work));
  const decision = live ? budgetAnswer(answer!.text) : 'none';
  decided(question).decision = decision;
  const request_id = `factory-question-${questionId}`;
  if (decision === 'end') {
    const receipt = await cancelIn(tx, { request_id, operation: 'cancel', work_id: work.work_id }, { kind: 'question', questionId });
    if (receipt.outcome !== 'accepted') return 'none' as const;
  }
  if (decision !== 'continue') return decision;
  const configured = limits(work.repository.repository);
  const budget = ensureBudget(work, configured, at);
  const grant = (counter: BudgetCounterName, amount: number) =>
    applyGrant(work, configured, { request_id, origin: answer!.origin.kind, answer: { questionId, author: answer!.author }, counter, amount }, at);
  if ('budget' in subject) grant(subject.budget, continueAmount(counterOf(budget, subject.budget)));
  else if ('cost' in subject) continueCost(work, configured, question, at);
  else continueOn(work, subject.stop, budget.recoveries, grant, request_id, own, at);
  return decision;
}

/** `continue` at the cost ceiling: one whole ceiling more, with the answer's author and origin in the ceiling's history. */
function continueCost(work: WorkRecord, configured: Limits | undefined, question: QuestionView, at: string) {
  const { questionId, answer } = question;
  applyCostGrant(
    work,
    configured,
    {
      request_id: `factory-question-${questionId}`,
      origin: answer!.origin.kind,
      answer: { questionId, author: answer!.author },
      amountUsd: continueCostAmount({ limitUsd: ensureBudget(work, configured, at).cost?.limitUsd ?? defaultLimits.costUsd }),
      spentUsd: work.costMeasurement?.usd ?? 0,
    },
    at,
  );
}

/** `continue` on a stop, as the rule plans it. */
function continueOn(
  work: WorkRecord,
  code: StopCode,
  recoveries: Parameters<typeof continueStop>[1],
  grant: (counter: 'recoveries', amount: number) => unknown,
  request_id: string,
  own: ConversionQuestions,
  at: string,
) {
  const plan = continueStop(code, recoveries);
  // `continue` never leads straight to a Question for lack of a recovery unit: the same answer grants the initial limit again.
  if (plan.grantRecoveries) grant('recoveries', plan.grantRecoveries);
  if (plan.then === 'recover') tryAgain(work, plan, request_id, at);
  else if (plan.then === 'repeat-conversion') repeatConversion(work, own, request_id, at);
  else reevaluate(work, code, request_id, at);
}

/** `continue` on a stop: the stop is lifted and the Work returns as one operational recovery (a new review round after nothing publishable). */
function tryAgain(work: WorkRecord, plan: ReturnType<typeof continueStop>, request_id: string, at: string) {
  const code = plan.lift!;
  work.impediments = work.impediments.filter(item => item.code !== code);
  if (plan.bootsFromZero) work.bootLedger = [];
  applyRecoveryRequest(work, { executionId: work.execution?.executionId ?? null, code, at, reason: `question-continue:${code}` });
  work.history.push({ at, event: 'resume-accepted', origin: 'controller-dispatch', detail: `${request_id}:${code}` });
}

/**
 * `continue` on a blocked publication: the next discovery pass reads the remote again in full and decides, as `factory reevaluate-publication`
 * would, without its eligibility (the answer is the decision). The block stays until that read; nothing is published by the answer itself.
 * A live-basis block whose verified commit is known on the Work branch returns to the ordinary discovery at once.
 */
function reevaluate(work: WorkRecord, code: StopCode, request_id: string, at: string) {
  const publication = work.publication!;
  work.history.push({ at, event: 'publication-reevaluation-requested', origin: 'controller-dispatch', detail: request_id });
  // A basis with no difference from its base needs no read of the remote: there is nothing to publish, and nothing is repeated.
  if (settleNothingToPublish(work, at)) return;
  if (liveBasisRecoverable(publication, work.preservation ?? null)) {
    liftLiveBlock(work, at, `question:${request_id}`);
    return;
  }
  publication.reevaluation = {
    request_id,
    reason: `question-continue:${code}`,
    requestedAt: at,
    state: 'pending',
    settledAt: null,
    outcome: null,
    reasons: [],
  };
  publication.updatedAt = at;
}

/** `continue` on a not-applied conversion: ONE authorization to repeat it, bound to that conversion, as `factory authorize-readiness` gives. */
function repeatConversion(work: WorkRecord, own: ConversionQuestions, request_id: string, at: string) {
  const awaiting = awaitingConversion(work, own)!;
  const purpose = 'repeat-conversion' as const;
  work.readiness!.authorization = { request_id, at, reason: 'question-continue', purpose, binding: { kind: 'not-applied', effectId: awaiting.effectId } };
  work.history.push({ at, event: 'readiness-authorized', origin: 'controller-dispatch', detail: `${purpose}:${request_id}` });
}

const listed = (reasons: readonly string[]) => reasons.slice(0, 8).join(', ') || null;
const reasonsOf = (work: WorkRecord) => listed(work.publication?.reasons ?? []);
/** What the Question about a stop names: the failure, the reasons of the publication, what it did out of scope, or where the conversion went. */
const detailOf: Partial<Record<StopCode, (work: WorkRecord, own: ConversionQuestions) => string | null>> = {
  RECOVERY_BLOCKED: work => work.execution?.blockedRequest?.code ?? null,
  PUBLICATION_NOT_PUBLISHABLE: reasonsOf,
  PUBLICATION_BLOCKED: reasonsOf,
  GUEST_EFFECT_OUT_OF_SCOPE: work => listed(guestEffectOutOfScope(work.publication?.reasons ?? [])),
  CONVERSION_NOT_APPLIED: (work, own) => (awaitingConversion(work, own)?.action === 'convert-to-draft' ? 'back to draft' : 'to ready for review'),
};

/** The code of the failure before the launch, when the incomplete review of the not-publishable result did not start. */
const notStartedCode = (work: WorkRecord, stop: StopCode) => {
  const reviewed = stop === 'PUBLICATION_NOT_PUBLISHABLE' ? reviewIncompleteRound(work) : null;
  return reviewed ? (reviewNotStarted(reviewed)?.code ?? null) : null;
};

/** The Question about the Work's cost ceiling: what it spent, against which ceiling, and the two answers. */
function costQuestionOf(work: WorkRecord, questionId: string, limits: (repository: string) => Limits | undefined, at: string, answers: string) {
  const cost = ensureBudget(work, limits(work.repository.repository), at).cost ?? initialCost();
  const spent = { usd: work.costMeasurement?.usd ?? 0, unmeasured: work.costMeasurement?.unmeasured ?? 0 };
  return {
    text: costQuestion({ questionId, workId: work.work_id, spent, cost }),
    nextStep: `The cost ceiling of this Work is exhausted (${usd(spent.usd)} of ${usd(costCeiling(cost))}). ${answers}.`,
    detail: 'budget-exhausted:cost',
    about: { cost: { decision: null } },
  };
}

/** The Question about a budget counter or a stop, and the next step its pending Impediment shows. */
function questionOf(
  work: WorkRecord,
  subject: Subject,
  questionId: string,
  own: ConversionQuestions,
  limits: (repository: string) => Limits | undefined,
  at: string,
) {
  const { continue: proceed, end } = budgetAnswerKeywords;
  const answers = `Answer with \`/factory answer ${questionId} ${proceed}\` or \`/factory answer ${questionId} ${end}\` on the Ticket, or locally with \`factory answer ${questionId} ${proceed}|${end}\``;
  if ('budget' in subject) {
    const budget = counterOf(ensureBudget(work, limits(work.repository.repository), at), subject.budget);
    return {
      text: budgetQuestion({ questionId, workId: work.work_id, counter: subject.budget, budget }),
      nextStep: `The ${subject.budget} budget of this Work is exhausted. ${answers}; \`factory grant\` with another amount also unblocks it.`,
      detail: `budget-exhausted:${subject.budget}`,
      about: { budget: { counter: subject.budget, decision: null } },
    };
  }
  if ('cost' in subject) return costQuestionOf(work, questionId, limits, at, answers);
  const detail = detailOf[subject.stop]?.(work, own) ?? null;
  return {
    text: stopQuestion({
      questionId,
      workId: work.work_id,
      code: subject.stop,
      detail,
      publication: Boolean(work.execution?.request.publication),
      unexpected: work.execution?.blockedRequest?.cause === 'unexpected-failure',
      reasons: work.publication?.reasons ?? [],
      repository: work.repository.repository,
      reviewNotStarted: notStartedCode(work, subject.stop),
      marker: workMarker(work.work_id, work.publication),
      boots: stopBoots(work, subject.stop),
    }),
    nextStep: `This Work stopped (${subject.stop}). ${answers}.`,
    detail: `stopped:${subject.stop}`,
    about: { stop: { code: subject.stop, decision: null } },
  };
}

async function ask(tx: Tx, work: WorkRecord, subject: Subject, own: ConversionQuestions, limits: (repository: string) => Limits | undefined, at: string) {
  const questionId = randomUUID();
  const { text, nextStep, detail, about } = questionOf(work, subject, questionId, own, limits, at);
  if (!validateQuestionRequest({ questionId, ...text }).valid) throw new Error('FACTORY_QUESTION_INVALID');
  const document = await tx.doc(questions, questionId, null);
  document.question = {
    questionId,
    workId: work.work_id,
    executionId: work.execution?.executionId ?? 'none',
    invocationId: work.execution?.invocationId ?? 'none',
    recordedAt: at,
    recordedFrom: 'controller-budget',
    ...about,
    content: { ...text, sha256: questionSha256(text.question, text.context), reference: { workId: work.work_id, id: questionId } },
    destination: { kind: 'issue', ticket: work.ticket },
    state: 'open',
    publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
    answer: null,
    ignored: [],
  };
  work.questions = [...(work.questions ?? []), questionId];
  work.impediments.push(impediment({ code: 'QUESTION_PENDING', scope: 'work', since: at, questionId, nextStep }));
  work.history.push({ at, event: 'question-recorded', origin: 'controller-dispatch', questionId, detail });
}

import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConfiguredRepository, QuestionView } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import { counterOf, exhaustionCodes, type BudgetCounterName } from '../rules/budget.js';
import { budgetAnswer, budgetAnswerKeywords, budgetQuestion, continueAmount } from '../rules/budget-question.js';
import { occupying } from '../rules/cycles.js';
import { impediment } from '../rules/impediment-owner.js';
import { validateQuestionRequest } from '../rules/questions.js';
import { continueStop, stopQuestion, stopsOf, type StopCode } from '../rules/stop-question.js';
import { ticketIndex, works, type WorkRecord } from './admission.js';
import { applyGrant, ensureBudget } from './budget.js';
import { cancelIn } from './cycles.js';
import { questions, questionSha256, readQuestions, withdrawFactoryQuestion, type FactorySubject } from './questions.js';
import { applyRecoveryRequest } from './recovery-request.js';
import type { Session } from './store.js';

// The Factory's own Questions on the Ticket: when a budget counter of a Work is exhausted, and when the Work stopped where trying again by
// itself is not safe. This pass runs after each polling cycle, one commit per Work: it applies the accepted answers not applied yet
// (`continue` grants or tries again, `end` cancels, anything else decides nothing), then asks for each exhaustion or stop without an open
// Question and withdraws the Question of one that was resolved another way (a `factory grant`, a `factory resume`).

type Limits = Pick<ConfiguredRepository, 'correctionLimit' | 'recoveryLimit'>;
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
type Subject = FactorySubject;
const counters: readonly BudgetCounterName[] = ['corrections', 'recoveries', 'continuations'];
const exhausted = (work: WorkRecord, counter: BudgetCounterName) => work.impediments.some(item => item.code === exhaustionCodes[counter]);
/** Nothing of the Work runs: its Execution, if any, ended and released its Slot. */
const idle = (work: WorkRecord) => !(work.execution && occupying(work.execution));
const stopsOfWork = (work: WorkRecord) => stopsOf({ impediments: work.impediments, blockedRequest: work.execution?.blockedRequest });
/** What the Work needs a decision on now. */
const subjects = (work: WorkRecord): Subject[] => [
  ...counters.filter(counter => exhausted(work, counter)).map(budget => ({ budget })),
  ...stopsOfWork(work).map(stop => ({ stop })),
];
const subjectOf = (question: QuestionView): Subject | null =>
  question.budget ? { budget: question.budget.counter } : question.stop ? { stop: question.stop.code } : null;
const key = (subject: Subject) => ('budget' in subject ? `budget:${subject.budget}` : `stop:${subject.stop}`);
const decided = (question: QuestionView) => (question.budget ?? question.stop)!;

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
    if (!subjects(work).length && !known.some(question => question.state === 'open' || unapplied(question))) continue;
    if ((await session.commit(tx => settle(tx, work.work_id, limits), BACKGROUND_CONTEXT)) === 'cancelled') cancelled(work.work_id);
  }
}

const unapplied = (question: QuestionView) => question.state === 'answered' && (question.budget ?? question.stop)?.decision === null;

async function settle(tx: Tx, work_id: string, limits: (repository: string) => Limits | undefined) {
  const work = await currentWork(tx, work_id);
  if (!work) return 'stale' as const;
  const at = new Date().toISOString();
  const open = await applyAnswers(tx, work, limits, at);
  if (open === 'cancelled') return open;
  const now = subjects(work);
  // A stop is asked about only once nothing of the Work runs: its Execution ended and released its Slot.
  const settled = idle(work);
  for (const subject of now) if (!open.has(key(subject)) && ('budget' in subject || settled)) await ask(tx, work, subject, limits, at);
  const current = new Set(now.map(key));
  for (const subject of open.values()) if (!current.has(key(subject))) await withdrawFactoryQuestion(tx, work, subject, 'controller-dispatch', at);
  return 'settled' as const;
}

/** Applies every accepted answer not applied yet; returns what still has an open Question, or `cancelled` after an `end`. */
async function applyAnswers(tx: Tx, work: WorkRecord, limits: (repository: string) => Limits | undefined, at: string) {
  const open = new Map<string, Subject>();
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    const subject = question && subjectOf(question);
    if (!question || !subject) continue;
    if (question.state === 'open') open.set(key(subject), subject);
    if (unapplied(question) && (await apply(tx, work, question, subject, limits, at)) === 'end') return 'cancelled' as const;
  }
  return open;
}

/** The open, current Work of this commit; null otherwise. */
async function currentWork(tx: Tx, work_id: string) {
  const index = await tx.doc(ticketIndex);
  const work = (await tx.doc(works, work_id, null)).work;
  return work && work.result === 'open' && index.tickets[ticketKey(work.ticket)]?.current === work_id ? work : null;
}

/**
 * The accepted answer of a Factory Question, applied once: `continue` grants or tries again, `end` cancels, anything else decides nothing.
 * An answer to a stop that is no longer there (lifted by the CLI meanwhile) decides nothing either.
 */
async function apply(tx: Tx, work: WorkRecord, question: QuestionView, subject: Subject, limits: (repository: string) => Limits | undefined, at: string) {
  const { questionId, answer } = question;
  const live = 'budget' in subject || (stopsOfWork(work).includes(subject.stop) && idle(work));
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
  else tryAgain(work, continueStop(subject.stop, budget.recoveries), grant, request_id, at);
  return decision;
}

/** `continue` on a stop: the stop is lifted and the Work returns as one operational recovery. */
function tryAgain(
  work: WorkRecord,
  plan: ReturnType<typeof continueStop>,
  grant: (counter: 'recoveries', amount: number) => unknown,
  request_id: string,
  at: string,
) {
  work.impediments = work.impediments.filter(item => item.code !== plan.lift);
  if (plan.bootsFromZero) work.bootLedger = [];
  // `continue` never leads straight to a Question for lack of a recovery unit: the same answer grants the initial limit again.
  if (plan.grantRecoveries) grant('recoveries', plan.grantRecoveries);
  applyRecoveryRequest(work, { executionId: work.execution?.executionId ?? null, code: plan.lift, at, reason: `question-continue:${plan.lift}` });
  work.history.push({ at, event: 'resume-accepted', origin: 'controller-dispatch', detail: `${request_id}:${plan.lift}` });
}

/** The Question about a budget counter or a stop, and the next step its pending Impediment shows. */
function questionOf(work: WorkRecord, subject: Subject, questionId: string, limits: (repository: string) => Limits | undefined, at: string) {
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
  const execution = work.execution;
  const failure = subject.stop === 'RECOVERY_BLOCKED' ? (execution?.blockedRequest?.code ?? null) : null;
  return {
    text: stopQuestion({ questionId, workId: work.work_id, code: subject.stop, failure, publication: Boolean(execution?.request.publication) }),
    nextStep: `This Work stopped (${subject.stop}). ${answers}.`,
    detail: `stopped:${subject.stop}`,
    about: { stop: { code: subject.stop, decision: null } },
  };
}

async function ask(tx: Tx, work: WorkRecord, subject: Subject, limits: (repository: string) => Limits | undefined, at: string) {
  const questionId = randomUUID();
  const { text, nextStep, detail, about } = questionOf(work, subject, questionId, limits, at);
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
    publication: { effectId: randomUUID(), state: 'intended', updatedAt: at, attempts: [], comment: null, nextStep: null },
    answer: null,
    ignored: [],
  };
  work.questions = [...(work.questions ?? []), questionId];
  work.impediments.push(impediment({ code: 'QUESTION_PENDING', scope: 'work', since: at, questionId, nextStep }));
  work.history.push({ at, event: 'question-recorded', origin: 'controller-dispatch', questionId, detail });
}

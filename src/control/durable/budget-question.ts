import { randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { ConfiguredRepository, QuestionView } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import { impediment } from '../rules/impediment-owner.js';
import { counterOf, exhaustionCodes, type BudgetCounterName } from '../rules/budget.js';
import { budgetAnswer, budgetAnswerKeywords, budgetQuestion, continueAmount } from '../rules/budget-question.js';
import { validateQuestionRequest } from '../rules/questions.js';
import { ticketIndex, works, type WorkRecord } from './admission.js';
import { applyGrant, ensureBudget } from './budget.js';
import { cancelIn } from './cycles.js';
import { questions, questionSha256, readQuestions, withdrawBudgetQuestion } from './questions.js';
import type { Session } from './store.js';

// When a budget counter of a Work is exhausted, the Factory asks on the Ticket whether the Work continues. This pass runs after each polling
// cycle, one commit per Work: it applies the accepted answers not applied yet (`continue` grants, `end` cancels, anything else decides
// nothing), then asks for each exhausted counter without an open Question and withdraws the Question of a counter no longer exhausted.

type Limits = Pick<ConfiguredRepository, 'correctionLimit' | 'recoveryLimit'>;
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];
const counters: readonly BudgetCounterName[] = ['corrections', 'recoveries', 'continuations'];
const exhausted = (work: WorkRecord, counter: BudgetCounterName) => work.impediments.some(item => item.code === exhaustionCodes[counter]);

/** `cancelled`: a Work an `end` answer cancelled; its activity, if any, is interrupted by the caller like any cancellation. */
export async function settleBudgetQuestions(
  session: Session,
  readWorks: () => Promise<WorkRecord[]>,
  limits: (repository: string) => Limits | undefined,
  cancelled: (work_id: string) => void,
) {
  for (const work of await readWorks()) {
    if (work.result !== 'open') continue;
    const known = (await readQuestions(session, work)).filter(question => question.budget);
    if (!counters.some(counter => exhausted(work, counter)) && !known.some(question => question.state === 'open' || unapplied(question))) continue;
    if ((await session.commit(tx => settle(tx, work.work_id, limits), BACKGROUND_CONTEXT)) === 'cancelled') cancelled(work.work_id);
  }
}

const unapplied = (question: QuestionView) => question.state === 'answered' && question.budget?.decision === null;

async function settle(tx: Tx, work_id: string, limits: (repository: string) => Limits | undefined) {
  const work = await currentWork(tx, work_id);
  if (!work) return 'stale' as const;
  const at = new Date().toISOString();
  const open = await applyAnswers(tx, work, limits, at);
  if (open === 'cancelled') return open;
  for (const counter of counters) {
    if (exhausted(work, counter) && !open.has(counter)) await ask(tx, work, counter, limits, at);
    else if (!exhausted(work, counter) && open.has(counter)) await withdrawBudgetQuestion(tx, work, counter, 'controller-dispatch', at);
  }
  return 'settled' as const;
}

/** Applies every accepted answer not applied yet; returns the counters that still have an open Question, or `cancelled` after an `end`. */
async function applyAnswers(tx: Tx, work: WorkRecord, limits: (repository: string) => Limits | undefined, at: string) {
  const open = new Set<BudgetCounterName>();
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    if (question?.state === 'open' && question.budget) open.add(question.budget.counter);
    if (question && unapplied(question) && (await apply(tx, work, question, limits, at)) === 'end') return 'cancelled' as const;
  }
  return open;
}

/** The open, current Work of this commit; null otherwise. */
async function currentWork(tx: Tx, work_id: string) {
  const index = await tx.doc(ticketIndex);
  const work = (await tx.doc(works, work_id, null)).work;
  return work && work.result === 'open' && index.tickets[ticketKey(work.ticket)]?.current === work_id ? work : null;
}

/** The accepted answer of a budget Question, applied once: `continue` grants, `end` cancels, anything else decides nothing. */
async function apply(tx: Tx, work: WorkRecord, question: QuestionView, limits: (repository: string) => Limits | undefined, at: string) {
  const { questionId, answer } = question;
  const { counter } = question.budget!;
  const decision = budgetAnswer(answer!.text);
  question.budget!.decision = decision;
  const request_id = `budget-question-${questionId}`;
  if (decision === 'end') {
    const receipt = await cancelIn(tx, { request_id, operation: 'cancel', work_id: work.work_id }, { kind: 'question', questionId });
    if (receipt.outcome !== 'accepted') return 'none' as const;
  }
  if (decision === 'continue') {
    const configured = limits(work.repository.repository);
    const amount = continueAmount(counterOf(ensureBudget(work, configured, at), counter));
    applyGrant(work, configured, { request_id, origin: answer!.origin.kind, answer: { questionId, author: answer!.author }, counter, amount }, at);
  }
  return decision;
}

async function ask(tx: Tx, work: WorkRecord, counter: BudgetCounterName, limits: (repository: string) => Limits | undefined, at: string) {
  const questionId = randomUUID();
  const budget = counterOf(ensureBudget(work, limits(work.repository.repository), at), counter);
  const text = budgetQuestion({ questionId, workId: work.work_id, counter, budget });
  if (!validateQuestionRequest({ questionId, ...text }).valid) throw new Error('BUDGET_QUESTION_INVALID');
  const document = await tx.doc(questions, questionId, null);
  document.question = {
    questionId,
    workId: work.work_id,
    executionId: work.execution?.executionId ?? 'none',
    invocationId: work.execution?.invocationId ?? 'none',
    recordedAt: at,
    recordedFrom: 'controller-budget',
    budget: { counter, decision: null },
    content: { ...text, sha256: questionSha256(text.question, text.context), reference: { workId: work.work_id, id: questionId } },
    destination: { kind: 'issue', ticket: work.ticket },
    state: 'open',
    publication: { effectId: randomUUID(), state: 'intended', updatedAt: at, attempts: [], comment: null, nextStep: null },
    answer: null,
    ignored: [],
  };
  work.questions = [...(work.questions ?? []), questionId];
  const { continue: proceed, end } = budgetAnswerKeywords;
  work.impediments.push(
    impediment({
      code: 'QUESTION_PENDING',
      scope: 'work',
      since: at,
      questionId,
      nextStep:
        `The ${counter} budget of this Work is exhausted. Answer with \`/factory answer ${questionId} ${proceed}\` or \`/factory answer ${questionId} ${end}\` on the Ticket, ` +
        `or locally with \`factory answer ${questionId} ${proceed}|${end}\`; \`factory grant\` with another amount also unblocks it.`,
    }),
  );
  work.history.push({ at, event: 'question-recorded', origin: 'controller-dispatch', questionId, detail: `budget-exhausted:${counter}` });
}

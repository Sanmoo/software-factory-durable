import { impediment } from '../rules/impediment-owner.js';
import { createHash, randomUUID } from 'node:crypto';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { defineDocFamily } from '@earendil-works/pi-durable';
import type { WorkerQuestion } from '../../workers/index.js';
import type { ControlReceipt, QuestionView } from '../types.js';
import { ticketKey } from '../rules/admission.js';
import type { BudgetCounterName } from '../rules/budget.js';
import type { StopCode } from '../rules/stop-question.js';
import { answerDecision, questionDestination, validateQuestionRequest, withShortCommands } from '../rules/questions.js';
import { currentQuestion } from '../rules/divergence-records.js';
import { nextSequencedRef } from './jira-comments.js';
import { linkRequest, requests, ticketIndex, works, type WorkRecord } from './admission.js';
import type { Session } from './store.js';

/**
 * Durable Question records, one document per worker-assigned identity. Version 3 = storage format 9: the publication in the conversation
 * seam's states (version 2 = format 8, no divergence Question is open). An older Question is converted only by the explicitly requested
 * factory-storage-7-to-8 and 8-to-9, which rewrite every Question in their commit.
 */
export const questions = defineDocFamily<{ question: QuestionView | null }, null>({
  kind: 'factory.question',
  version: 3,
  scope: 'session',
  family: true,
  initial: () => ({ question: null }),
  checkpointWhen: () => true,
  migrate: (value, fromVersion) => {
    if (![1, 2].includes(fromVersion)) throw new Error('STORAGE_FORMAT_UNSUPPORTED');
    return currentQuestion(fromVersion, value) as unknown as { question: QuestionView | null };
  },
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
/** Canonical content hash of an ask_user request (worker and Control compute the same value). */
export const questionSha256 = (question: string, context: string) => sha256(JSON.stringify({ question, context }));
const keep = <T>(items: T[]) => items.slice(-50);
const pendingStep = (questionId: string) =>
  `Answer with a comment \`/factory answer ${questionId} <text>\` by a developer of the repository on the Ticket, or locally with ` +
  `\`factory answer ${questionId} <text>\`. The Work then returns to its queue position; nothing starts directly.`;

export type RegisterOutcome = { kind: 'recorded' | 'known' } | { kind: 'refused'; code: string };
/** Whether a worker request is intact: valid shape, matching hash and a preserved-evidence reference of the same Work. */
export function intactRequest(request: WorkerQuestion, workId: string): boolean {
  return (
    validateQuestionRequest(request).valid &&
    questionSha256(request.question, request.context) === request.sha256 &&
    request.reference?.workId === workId &&
    typeof request.reference.id === 'string'
  );
}

/**
 * "Registrar pergunta" (spec §3.4): in ONE commit, the Question (content, destination), its Work impediment and the publication intent,
 * for the CURRENT started Execution of an open, current Work. Same identity + same content returns `known` (lost ACK); same identity with
 * other content is a conflict and never replaces the record. Cessation and Slot release come later, separately.
 */
export async function registerQuestion(
  session: Session,
  input: { work_id: string; executionId: string; invocationId: string; request: WorkerQuestion; from: QuestionView['recordedFrom'] },
): Promise<RegisterOutcome> {
  const outcome = await registerOnce(session, input);
  // Ticket 27: a live refusal is durable, so the boot never re-records the same request from Records against it.
  if (outcome.kind === 'refused' && typeof input.request?.questionId === 'string')
    await recordQuestionRefusal(session, input.work_id, input.executionId, input.request.questionId, outcome.code);
  return outcome;
}

/** Ticket 27: the refusal of one ask_user request on the Execution that sent it (bounded); history says it, nothing else changes. */
export async function recordQuestionRefusal(session: Session, work_id: string, executionId: string, questionId: string, code: string) {
  return session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work;
    const execution = work ? ([work.execution, ...(work.previousExecutions ?? [])].find(item => item?.executionId === executionId) ?? null) : null;
    if (!work || !execution || execution.questionRefusals?.some(item => item.questionId === questionId)) return 'stale' as const;
    const at = new Date().toISOString();
    execution.questionRefusals = [...(execution.questionRefusals ?? []), { questionId: questionId.slice(0, 64), code, at }].slice(-10);
    work.history.push({ at, event: 'question-refused', origin: 'controller-dispatch', questionId: questionId.slice(0, 64), detail: `${executionId}:${code}` });
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

async function registerOnce(session: Session, input: Parameters<typeof registerQuestion>[1]): Promise<RegisterOutcome> {
  if (!intactRequest(input.request, input.work_id)) return { kind: 'refused', code: 'QUESTION_REQUEST_INVALID' };
  const { request } = input;
  return session.commit(async tx => {
    const document = await tx.doc(questions, request.questionId, null);
    if (document.question) {
      const known = document.question;
      return known.workId === input.work_id && known.executionId === input.executionId && known.content.sha256 === request.sha256
        ? { kind: 'known' as const }
        : { kind: 'refused' as const, code: 'QUESTION_ID_CONFLICT' };
    }
    const index = await tx.doc(ticketIndex);
    const workDocument = await tx.doc(works, input.work_id, null);
    const work = workDocument.work;
    const execution = work?.execution ?? null;
    if (!work || work.result !== 'open' || index.tickets[ticketKey(work.ticket)]?.current !== input.work_id)
      return { kind: 'refused' as const, code: 'WORK_NOT_CURRENT' };
    if (!execution || execution.executionId !== input.executionId || execution.invocationId !== input.invocationId || execution.state !== 'started') {
      return { kind: 'refused' as const, code: 'STALE_EXECUTION' };
    }
    return recordQuestionDocument(document, work, {
      executionId: input.executionId,
      invocationId: input.invocationId,
      request,
      from: input.from,
      now: new Date().toISOString(),
    });
  }, BACKGROUND_CONTEXT);
}

/**
 * The Question, its Work impediment and its publication intent, written into the caller's commit (spec §3.4 "Registrar pergunta"). Shared by
 * the live registration and (ticket 27) the boot recovery of a request whose notification/ACK was lost, so both create the same record.
 */
export function recordQuestionDocument(
  document: { question: QuestionView | null },
  work: WorkRecord,
  input: { executionId: string; invocationId: string; request: WorkerQuestion; from: QuestionView['recordedFrom']; now: string },
): RegisterOutcome {
  const { request, now } = input;
  const destination = questionDestination({ ticket: work.ticket, pullRequest: work.pullRequest });
  // Own pull requests do not exist before publication (ticket 14); the PR surface is not reachable in this Factory version.
  if (destination.kind !== 'issue') return { kind: 'refused', code: 'QUESTION_DESTINATION_NOT_ENABLED' };
  document.question = {
    questionId: request.questionId,
    workId: work.work_id,
    executionId: input.executionId,
    invocationId: input.invocationId,
    recordedAt: now,
    recordedFrom: input.from,
    content: { question: request.question, context: request.context, sha256: request.sha256, reference: { ...request.reference } },
    destination,
    state: 'open',
    publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: now },
    answer: null,
    ignored: [],
  };
  work.impediments.push(
    impediment({ code: 'QUESTION_PENDING', scope: 'work', since: now, questionId: request.questionId, nextStep: pendingStep(request.questionId) }),
  );
  work.questions = [...(work.questions ?? []), request.questionId];
  work.history.push({
    at: now,
    event: 'question-recorded',
    origin: input.from === 'records-recovery' ? 'records-recovery' : 'controller-dispatch',
    questionId: request.questionId,
    detail: input.executionId,
  });
  return { kind: 'recorded' };
}

/**
 * The worker ended with a question that has no record: its content was not intact (`QUESTION_CONTENT_LOST`) or it could not be recorded
 * (`QUESTION_NOT_RECORDED`, e.g. the Work stopped being current). Never invent or publish a question: once the Execution ceased, the
 * Factory sends the Work back to its Builder, which asks again.
 */
export async function recordContentLost(
  session: Session,
  work_id: string,
  executionId: string,
  questionId: string,
  code: 'QUESTION_CONTENT_LOST' | 'QUESTION_NOT_RECORDED' | 'QUESTION_ID_CONFLICT' | 'QUESTION_RECORDED_EXECUTION_UNCERTAIN' = 'QUESTION_CONTENT_LOST',
  reason = 'its complete request was not received intact',
  boundQuestionId?: string,
) {
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    const work = document.work;
    if (!work || work.execution?.executionId !== executionId) return 'stale' as const;
    if (!work.impediments.some(item => item.code === code))
      work.impediments.push(
        impediment({
          code,
          scope: 'work',
          since: new Date().toISOString(),
          ...(boundQuestionId ? { questionId: boundQuestionId } : {}),
          nextStep:
            `Execution ${executionId} reported question ${/^[0-9a-f-]{36}$/.test(questionId) ? questionId : '(invalid id)'} but ${reason}; ` +
            'nothing was published or invented. Once the Execution ceased, the Factory sends the Work back to its Builder, which asks again.',
        }),
      );
    return 'recorded' as const;
  }, BACKGROUND_CONTEXT);
}

export type AnswerOrigin =
  | { kind: 'local-cli' }
  | { kind: 'github-comment'; workId: string; comment: { commentId: number; url: string; author: { id: number; login: string; type: string } } }
  /** Jira ticket 06: an ordinary comment of the Jira Work's origin Card, identified by (siteId, issueId, commentId) and its observed account. */
  | { kind: 'jira-comment'; workId: string; comment: { siteId: string; issueId: string; commentId: string; url: string; accountId: string } };
type Ingress = {
  request_id: string;
  operation: 'answer';
  question_id: string;
  text: string;
  origin: 'local-cli' | 'github-comment' | 'jira-comment';
  commentId?: number;
  comment?: { siteId: string; issueId: string; commentId: string; accountId: string };
};
const ingressOf = (input: { request_id: string; question_id: string; text: string; origin: AnswerOrigin }): Ingress => ({
  request_id: input.request_id,
  operation: 'answer',
  question_id: input.question_id,
  text: input.text,
  origin: input.origin.kind,
  ...(input.origin.kind === 'github-comment' ? { commentId: input.origin.comment.commentId } : {}),
  ...(input.origin.kind === 'jira-comment'
    ? {
        comment: {
          siteId: input.origin.comment.siteId,
          issueId: input.origin.comment.issueId,
          commentId: input.origin.comment.commentId,
          accountId: input.origin.comment.accountId,
        },
      }
    : {}),
});
type AnswerReceipt = Extract<ControlReceipt, { operation: 'answer' }>;
type Tx = Parameters<Parameters<Session['commit']>[0]>[0];

/**
 * "Aceitar resposta/comando" (spec §3.4): deduplication by ingress identity, correlation, the single answer, the removal of ONLY this
 * Question's impediment and the history entry share one commit. No queue reordering, no spawn: the Work keeps its category/position and
 * waits for the normal dispatch revalidation. `refusal` carries an authorization failure decided before (bot/third party).
 */
export async function acceptAnswer(
  session: Session,
  input: { request_id: string; question_id: string; text: string; origin: AnswerOrigin; refusal?: string },
): Promise<AnswerReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  return session.commit(tx => answerIn(tx, input), BACKGROUND_CONTEXT);
}

type Answer = NonNullable<QuestionView['answer']>;
/** Who answered, as the accepted answer records it. */
function answerAuthorOf(origin: AnswerOrigin): Answer['author'] {
  if (origin.kind === 'github-comment') return { kind: 'github', id: origin.comment.author.id, login: origin.comment.author.login };
  if (origin.kind === 'jira-comment') return { kind: 'jira', accountId: origin.comment.accountId };
  return { kind: 'local-administrator' };
}
/** Where the accepted answer came from. */
function answerOriginOf(origin: AnswerOrigin, request_id: string): Answer['origin'] {
  if (origin.kind === 'github-comment') return { kind: 'github-comment', commentId: origin.comment.commentId, url: origin.comment.url };
  if (origin.kind === 'jira-comment')
    return {
      kind: 'jira-comment',
      siteId: origin.comment.siteId,
      issueId: origin.comment.issueId,
      commentId: origin.comment.commentId,
      url: origin.comment.url,
      request_id,
    };
  return { kind: 'local-cli', request_id };
}

/** The body of {@link acceptAnswer} inside the caller's commit (Jira ticket 06 decides the target Question in the same commit). */
export async function answerIn(
  tx: Tx,
  input: { request_id: string; question_id: string; text: string; origin: AnswerOrigin; refusal?: string },
): Promise<AnswerReceipt | { kind: 'refused'; code: 'REQUEST_ID_CONFLICT' }> {
  const ingress = ingressOf(input);
  const request = await tx.doc(requests, input.request_id, null);
  if (request.input) {
    if (JSON.stringify(request.input) !== JSON.stringify(ingress)) return { kind: 'refused' as const, code: 'REQUEST_ID_CONFLICT' as const };
    return JSON.parse(JSON.stringify(request.receipt)) as AnswerReceipt;
  }
  const document = await tx.doc(questions, input.question_id, null);
  const question = document.question;
  const workDocument = question ? await tx.doc(works, question.workId, null) : null;
  const work = workDocument?.work ?? null;
  const index = await tx.doc(ticketIndex);
  const decision = input.refusal
    ? { kind: 'refuse' as const, code: input.refusal }
    : answerDecision({
        question,
        context: input.origin.kind === 'local-cli' ? { kind: 'local-cli' } : { kind: input.origin.kind, workId: input.origin.workId },
        work: work ? { work_id: work.work_id, result: work.result, current: index.tickets[ticketKey(work.ticket)]?.current === work.work_id } : null,
      });
  const now = new Date().toISOString();
  const origin = input.origin;
  const originLabel =
    origin.kind === 'github-comment'
      ? `github-comment:${origin.comment.commentId}`
      : origin.kind === 'jira-comment'
        ? `jira-comment:${input.request_id}`
        : `local-cli:${input.request_id}`;
  let receipt: AnswerReceipt;
  if (decision.kind === 'refuse') {
    if (question) question.ignored = keep([...question.ignored, { at: now, origin: originLabel, code: decision.code }]);
    receipt = {
      kind: 'durable',
      request_id: input.request_id,
      operation: 'answer',
      question_id: input.question_id,
      outcome: 'not-applied',
      reason: decision.code,
      work_id: question?.workId ?? null,
    };
  } else {
    question!.state = 'answered';
    question!.answer = {
      text: input.text,
      sha256: sha256(input.text),
      acceptedAt: now,
      author: answerAuthorOf(origin),
      origin: answerOriginOf(origin, input.request_id),
    };
    // Only THIS Question's impediment; authorization, dependencies, other Questions and limits are untouched.
    work!.impediments = work!.impediments.filter(item => !(item.code === 'QUESTION_PENDING' && item.questionId === input.question_id));
    work!.history.push({ at: now, event: 'question-answered', origin: origin.kind, questionId: input.question_id, detail: originLabel });
    receipt = {
      kind: 'durable',
      request_id: input.request_id,
      operation: 'answer',
      question_id: input.question_id,
      outcome: 'accepted',
      reason: null,
      work_id: work!.work_id,
    };
  }
  request.input = ingress as never;
  request.receipt = receipt;
  // Ticket 31: the answer text is linked to the Question's Work whatever the outcome (forget erases it).
  if (question) await linkRequest(tx, question.workId, input.request_id);
  return JSON.parse(JSON.stringify(receipt)) as typeof receipt;
}

/**
 * In the commit that saw its comment published: the Work's history says so, and the comments up to the Question's own can never answer it,
 * so the Work's comment listing starts after it.
 */
export function questionPublished(work: WorkRecord, questionId: string, comment: { commentId: number | string; url: string }, at: string) {
  work.history.push({ at, event: 'question-published', origin: 'controller-publication', questionId, detail: comment.url });
  const cursor = work.inputs?.cursor ?? 0;
  if (typeof comment.commentId === 'number' && typeof cursor === 'number' && cursor < comment.commentId) work.inputs = { cursor: comment.commentId };
}

/** The impediment's next step in the Card's syntax: every `/factory answer <uuid>` becomes `/factory q<n>:` (the rest of the text kept). */
export const cardStep = (nextStep: string, questionId: string, ref: string) =>
  withShortCommands(nextStep, questionId, ref)
    .replace(' by a developer of the repository on the Ticket', ' on the Jira Card (any account allowed to comment)')
    .replace(' on the Ticket,', ' on the Jira Card,');

/** The Question's short reference where its tracker keeps it, and its impediment's next step in the short form of its Ticket or Card. */
function holdRef(question: QuestionView, work: WorkRecord, ref: string) {
  const card = question.destination.ticket.tracker === 'jira';
  if (card) question.jira = { ref, publishedAt: null };
  else question.github = { ref };
  const shortened = card ? cardStep : withShortCommands;
  for (const item of work.impediments)
    if (item.code === 'QUESTION_PENDING' && item.questionId === question.questionId) item.nextStep = shortened(item.nextStep, question.questionId, ref);
}
/**
 * The short reference of an open Question of an open Work, fixed in ONE commit before its publication: the next number of the
 * installation-wide `Q` sequence, and its impediment's next step in the short form (on a Jira Card, in the Card's syntax). Returns the
 * reference (the one already fixed, if any), or null when the Question is not to be published.
 */
export async function fixQuestionRef(session: Session, questionId: string): Promise<string | null> {
  return session.commit(async tx => {
    const question = (await tx.doc(questions, questionId, null)).question;
    if (!question) return null;
    const fixed = question.github?.ref ?? question.jira?.ref;
    if (fixed) return fixed;
    const work = (await tx.doc(works, question.workId, null)).work;
    if (question.state !== 'open' || work?.result !== 'open') return null;
    const ref = await nextSequencedRef(tx, 'Q');
    holdRef(question, work, ref);
    return ref;
  }, BACKGROUND_CONTEXT);
}

/** Bounded summary of a comment that did not apply (unauthorized author, edited/older comment); deduplicated by origin, no request document. */
export async function recordIgnored(session: Session, questionId: string, origin: string, code: string) {
  return session.commit(async tx => {
    const document = await tx.doc(questions, questionId, null);
    const question = document.question;
    if (!question || question.ignored.some(item => item.origin === origin)) return;
    question.ignored = keep([...question.ignored, { at: new Date().toISOString(), origin, code }]);
  }, BACKGROUND_CONTEXT);
}

/** Last processed comment id of the Work's Ticket (only advanced after a complete listing was processed). */
export async function recordInputsCursor(session: Session, work_id: string, cursor: number | null) {
  return session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    if (!document.work) return;
    const known = document.work.inputs?.cursor ?? null;
    if (cursor !== null && typeof known === 'number' && cursor <= known) return;
    document.work.inputs = { cursor };
  }, BACKGROUND_CONTEXT);
}

/** What a Factory Question is about: an exhausted budget counter, or a stop where trying again by itself is not safe. */
export type FactorySubject = { budget: BudgetCounterName } | { stop: StopCode };
/** The record of what a Factory Question is about, when it is about this budget counter or stop. */
const aboutOf = (question: QuestionView, subject: FactorySubject) =>
  'budget' in subject ? (question.budget?.counter === subject.budget ? question.budget : null) : question.stop?.code === subject.stop ? question.stop : null;

/**
 * In the caller's commit: the open Factory Question about this budget counter or stop is withdrawn, because the exhaustion or the stop was
 * resolved another way.
 */
export async function withdrawFactoryQuestion(tx: Tx, work: WorkRecord, subject: FactorySubject, origin: 'controller-dispatch' | 'local-cli', at: string) {
  for (const questionId of work.questions ?? []) {
    const question = (await tx.doc(questions, questionId, null)).question;
    const about = question && aboutOf(question, subject);
    if (!question || !about) continue;
    // An answer accepted but not applied yet is superseded: it no longer decides anything.
    if (question.state === 'answered' && about.decision === null) about.decision = 'none';
    if (question.state !== 'open') continue;
    question.state = 'withdrawn';
    work.impediments = work.impediments.filter(item => !(item.code === 'QUESTION_PENDING' && item.questionId === questionId));
    const resolved = 'budget' in subject ? `budget-resolved:${subject.budget}` : `stop-resolved:${subject.stop}`;
    work.history.push({ at, event: 'question-withdrawn', origin, questionId, detail: resolved });
  }
}

export async function readQuestion(session: Session, questionId: string): Promise<QuestionView | null> {
  return (await session.snapshot(questions, questionId, BACKGROUND_CONTEXT))?.question ?? null;
}
export async function readQuestions(session: Session, work: Pick<WorkRecord, 'questions'>): Promise<QuestionView[]> {
  const result: QuestionView[] = [];
  for (const id of work.questions ?? []) {
    const question = await readQuestion(session, id);
    if (!question) throw new Error('QUESTION_INDEX_INCONSISTENT');
    result.push(question);
  }
  return result;
}

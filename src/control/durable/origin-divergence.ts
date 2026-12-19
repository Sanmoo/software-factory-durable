import { impediment } from '../rules/impediment-owner.js';
import { randomUUID } from 'node:crypto';
import type { Session } from './store.js';
import { guardedChange, type WorkRecord } from './work-record.js';
import { releaseUnstarted, unstartedReservation } from './execution.js';
import { applyRecoveryRequest } from './recovery-request.js';
import { questions, questionSha256 } from './questions.js';
import { branchAbsentAnswer, branchAbsentKeywords, branchAbsentQuestion } from '../rules/origin-divergence.js';
import { validateQuestionRequest } from '../rules/questions.js';

// v2 ticket 13, Operator decision 8 of 2026-11-21 (amends V2-11 where the sandbox keeps no disk): what Control records and decides when,
// at a resume, the Work branch on `origin` no longer continues the commit a preservation gate confirmed. Every function is ONE commit
// on the reserved Execution that found it, BEFORE any boot: nothing was started and nothing is written to the repository.

/** An Execution already charged to an operational recovery or to a Contact loss wait keeps its charge and goes on. */
const keepsRecoveryCharge = (execution: { charge?: { kind: string } | null } | null | undefined) =>
  execution?.charge?.kind === 'recovery' || execution?.charge?.kind === 'contact-loss';

/** The Work's current Execution, still the reservation the table releases before its start: that row is the guard, never a state written here. */
const reserved = (work: WorkRecord, executionId: string) =>
  work.execution && work.execution.executionId === executionId && unstartedReservation(work) ? work.execution : null;
const reservedFor = (executionId: string) => (work: WorkRecord) => Boolean(reserved(work, executionId));

/**
 * Rewritten history: the remote is followed. An Execution already charged to an operational recovery goes on (`followed`); any other is
 * released before its start and the Work comes back through the queue as ONE operational recovery (`requeued`), whose Execution then
 * follows. No Question. An exhausted recovery budget blocks by the MVP budget rule, as for any recovery.
 */
export async function followRewrittenHistory(
  session: Session,
  work_id: string,
  executionId: string,
  input: { branch: string; confirmed: string; current: string },
) {
  return guardedChange(session, work_id, reservedFor(executionId), async (work, tx) => {
    const execution = reserved(work, executionId)!;
    const at = new Date().toISOString();
    const known = work.originDivergence;
    const repeated =
      known?.kind === 'history-rewritten' && known.branch === input.branch && known.confirmed === input.confirmed && known.current === input.current;
    work.originDivergence = {
      kind: 'history-rewritten',
      at: repeated ? known.at : at,
      branch: input.branch,
      confirmed: input.confirmed,
      current: input.current,
      executionId,
    };
    if (!repeated)
      work.history.push({
        at,
        event: 'origin-rewrite-followed',
        origin: 'controller-dispatch',
        executionId,
        detail: `${input.branch}:${input.confirmed}->${input.current}`,
      });
    if (keepsRecoveryCharge(execution)) return 'followed' as const;
    // Released by the phase table, in this commit: the predicate above is its own `release-before-start` row, so the write always applies.
    await releaseUnstarted(execution, work, at, tx, {
      code: 'ORIGIN_HISTORY_REWRITTEN',
      nextStep: `The history of ${input.branch} on origin was rewritten (${input.confirmed} is not an ancestor of ${input.current}); the Factory follows the remote with a substitute session on one operational recovery.`,
      detail: 'ORIGIN_HISTORY_REWRITTEN',
    });
    applyRecoveryRequest(work, { executionId, code: 'ORIGIN_HISTORY_REWRITTEN', at, reason: `origin-history-rewritten:${input.confirmed}->${input.current}` });
    return 'requeued' as const;
  });
}

/**
 * Branch absent: an ordinary Question (restart from the base, or end the Work). `asked`/`waiting`/`end`: the Execution was released
 * before its start; `restart`: the accepted answer authorized restarting from the base and this Execution goes on. An answer that is
 * neither keyword decides nothing: the branch was read again by the caller, it is still absent, and a new Question is asked.
 */
export async function settleBranchAbsent(
  session: Session,
  work_id: string,
  executionId: string,
  input: { branch: string; confirmed: string; base: string },
): Promise<{ kind: 'asked' | 'waiting' | 'end'; questionId: string } | { kind: 'restart'; questionId: string } | { kind: 'stale' }> {
  const outcome = await guardedChange(session, work_id, reservedFor(executionId), async (work, tx) => {
    const execution = reserved(work, executionId)!;
    const at = new Date().toISOString();
    const known =
      work.originDivergence?.kind === 'branch-absent' && work.originDivergence.branch === input.branch && work.originDivergence.confirmed === input.confirmed
        ? work.originDivergence
        : null;
    if (known?.state === 'awaiting-answer') {
      const question = (await tx.doc(questions, known.questionId, null)).question;
      if (!question || question.state !== 'answered' || !question.answer) {
        await releaseUnstarted(execution, work, at, tx, {
          code: 'ORIGIN_BRANCH_ABSENT',
          nextStep: `Question ${known.questionId} is not answered yet.`,
          detail: 'ORIGIN_BRANCH_ABSENT',
        });
        return { kind: 'waiting' as const, questionId: known.questionId };
      }
      const decision = branchAbsentAnswer(question.answer.text);
      known.state = decision === 'restart' ? 'restart-authorized' : decision === 'end' ? 'end-authorized' : 'not-authorized';
      known.resolvedAt = at;
      work.history.push({ at, event: 'origin-branch-absent-resolved', origin: 'controller-dispatch', executionId, detail: `${known.questionId}:${decision}` });
    }
    if (known?.state === 'restart-authorized') return { kind: 'restart' as const, questionId: known.questionId };
    if (known?.state === 'end-authorized') {
      await releaseUnstarted(execution, work, at, tx, {
        code: 'ORIGIN_BRANCH_ABSENT',
        nextStep: `The answer to Question ${known.questionId} ended the Work.`,
        detail: 'ORIGIN_BRANCH_ABSENT',
      });
      return { kind: 'end' as const, questionId: known.questionId };
    }
    const questionId = randomUUID();
    const text = branchAbsentQuestion({
      workId: work_id,
      repository: work.repository.repository,
      branch: input.branch,
      base: input.base,
      confirmed: input.confirmed,
    });
    if (!validateQuestionRequest({ questionId, question: text.question, context: text.context }).valid) throw new Error('BRANCH_ABSENT_QUESTION_INVALID');
    const document = await tx.doc(questions, questionId, null);
    document.question = {
      questionId,
      workId: work_id,
      executionId,
      invocationId: execution.invocationId,
      recordedAt: at,
      recordedFrom: 'controller-divergence',
      content: {
        question: text.question,
        context: text.context,
        sha256: questionSha256(text.question, text.context),
        reference: { workId: work_id, id: questionId },
      },
      destination: { kind: 'issue', ticket: work.ticket },
      state: 'open',
      publication: { effectId: randomUUID(), state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
      answer: null,
      ignored: [],
    };
    work.questions = [...(work.questions ?? []), questionId];
    work.originDivergence = {
      kind: 'branch-absent',
      at,
      branch: input.branch,
      confirmed: input.confirmed,
      questionId,
      executionId,
      state: 'awaiting-answer',
      resolvedAt: null,
    };
    work.impediments.push(
      impediment({
        code: 'QUESTION_PENDING',
        scope: 'work',
        since: at,
        questionId,
        nextStep:
          `The Work branch ${input.branch} no longer exists on origin. Answer with ` +
          `\`/factory answer ${questionId} ${branchAbsentKeywords.restart}\` (restart from the base) or \`/factory answer ${questionId} ${branchAbsentKeywords.end}\` (end the Work) on the Ticket, ` +
          `or locally with \`factory answer ${questionId} ${branchAbsentKeywords.restart}|${branchAbsentKeywords.end}\`.`,
      }),
    );
    work.history.push({ at, event: 'question-recorded', origin: 'controller-dispatch', questionId, detail: `origin-branch-absent:${input.confirmed}` });
    work.history.push({
      at,
      event: 'origin-branch-absent-asked',
      origin: 'controller-dispatch',
      executionId,
      detail: `${input.branch}:${input.confirmed}:${questionId}`,
    });
    await releaseUnstarted(execution, work, at, tx, {
      code: 'ORIGIN_BRANCH_ABSENT',
      nextStep: `The Work branch ${input.branch} no longer exists on origin; Question ${questionId} asks whether to restart from the base or end the Work.`,
      detail: 'ORIGIN_BRANCH_ABSENT',
    });
    return { kind: 'asked' as const, questionId };
  });
  return outcome === 'stale' ? { kind: 'stale' as const } : outcome;
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { continueStop, stopQuestion, stopsOf } from '../../src/control/rules/stop-question.js';
import { validateQuestionRequest } from '../../src/control/rules/questions.js';

const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const blocked = (code: string, override: unknown = null) => ({ code, cause: 'returned-failure' as const, override });
const facts = (codes: string[], blockedRequest: Parameters<typeof stopsOf>[0]['blockedRequest'] = null) => ({
  impediments: codes.map(code => ({ code })),
  blockedRequest,
});

test('the stops the Factory asks about: two boots without progress, a timeout and a context that does not fit the prompt', () => {
  assert.deepEqual(stopsOf(facts(['NO_PROGRESS_BETWEEN_BOOTS', 'EXECUTION_TIMEOUT', 'PROMPT_TOO_LARGE', 'RECOVERY_CONTEXT_INSUFFICIENT'])), [
    'NO_PROGRESS_BETWEEN_BOOTS',
    'EXECUTION_TIMEOUT',
    'PROMPT_TOO_LARGE',
    'RECOVERY_CONTEXT_INSUFFICIENT',
  ]);
  assert.deepEqual(stopsOf(facts(['QUESTION_PENDING', 'CORRECTION_LIMIT_REACHED', 'GLOBAL_PAUSE', 'PUBLICATION_BLOCKED'])), []);
});

test('a blocked recovery is a stop only when the Execution returned a failure repeating may fix, or one of a context that does not fit', () => {
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_SECRET_SYNC_SCHEMA'))), ['RECOVERY_BLOCKED'], 'the same failure twice');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('COMPLETED_PROMPT_TOO_LARGE'))), ['RECOVERY_BLOCKED'], 'context, after a phase prefix');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_CREDENTIAL_REFUSED'))), [], "the installation's: the operator's exit");
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('ENVIRONMENT_DECLARATION_INVALID'))), [], "the repository's declaration: a native act");
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_SECRET_SYNC_SCHEMA', { at: 'x' }))), [], 'already overridden');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], { code: 'RECORDS_REQUEST_DAMAGED', override: null })), [], 'a lost Builder request');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'])), [], 'a blocked start or a reviewer retry limit');
  assert.deepEqual(stopsOf(facts([], blocked('WORKER_SECRET_SYNC_SCHEMA'))), [], 'the block was lifted');
});

test('continue lifts the stop and asks for one recovery; it grants the initial recovery limit again only when no unit is left', () => {
  const recoveries = (limit: number, consumed: number, reserved: string | null = null) => ({ limit, granted: 0, consumed, reserved });
  assert.deepEqual(continueStop('EXECUTION_TIMEOUT', recoveries(3, 1)), { lift: 'EXECUTION_TIMEOUT', bootsFromZero: false, grantRecoveries: 0 });
  assert.deepEqual(continueStop('NO_PROGRESS_BETWEEN_BOOTS', recoveries(3, 3)), {
    lift: 'NO_PROGRESS_BETWEEN_BOOTS',
    bootsFromZero: true,
    grantRecoveries: 3,
  });
  assert.deepEqual(continueStop('RECOVERY_BLOCKED', recoveries(2, 1, 'e1')), { lift: 'RECOVERY_BLOCKED', bootsFromZero: false, grantRecoveries: 2 });
  assert.deepEqual(continueStop('PROMPT_TOO_LARGE', recoveries(0, 0)), { lift: 'PROMPT_TOO_LARGE', bootsFromZero: false, grantRecoveries: 1 });
});

test('the Question says what stopped and why, with the probable cause or what to change, and the exact comment for each answer', () => {
  const ask = (code: Parameters<typeof stopQuestion>[0]['code'], failure: string | null = null, publication = false) =>
    stopQuestion({ questionId, workId: 'w1', code, failure, publication });
  const repeated = ask('RECOVERY_BLOCKED', 'WORKER_SECRET_SYNC_SCHEMA');
  assert.deepEqual(repeated, {
    question:
      'Work w1 stopped: its Execution ended with WORKER_SECRET_SYNC_SCHEMA, the same failure as the Execution before it, so the Factory does not try again by itself. ' +
      'Nothing runs until you decide.\n' +
      `Reply with a new comment, exactly one of:\n/factory answer ${questionId} continue\n` +
      '  tries again in a new Execution (one operational recovery).\n' +
      `/factory answer ${questionId} end\n` +
      '  ends the Work (it is cancelled; nothing on GitHub is undone).\n' +
      'Any other reply decides nothing, and this question is asked again.',
    context: 'Stopped by RECOVERY_BLOCKED (WORKER_SECRET_SYNC_SCHEMA).',
  });
  assert.match(
    ask('RECOVERY_BLOCKED', 'WORKER_SECRET_SYNC_SCHEMA', true).question,
    /^Work w1 stopped: its publication activation ended with WORKER_SECRET_SYNC_SCHEMA, /,
  );
  assert.match(ask('NO_PROGRESS_BETWEEN_BOOTS').question, /without a new commit.*usually a single step longer than one boot/);
  assert.match(ask('NO_PROGRESS_BETWEEN_BOOTS').question, /counting boots from zero/);
  assert.match(ask('EXECUTION_TIMEOUT').question, /reached its time limit.*with a new clock/);
  for (const code of ['PROMPT_TOO_LARGE', 'RECOVERY_CONTEXT_INSUFFICIENT'] as const) assert.match(ask(code).question, /Shorten the Ticket/, code);
  for (const code of ['RECOVERY_BLOCKED', 'NO_PROGRESS_BETWEEN_BOOTS', 'EXECUTION_TIMEOUT', 'PROMPT_TOO_LARGE', 'RECOVERY_CONTEXT_INSUFFICIENT'] as const) {
    const text = ask(code, 'X_FAILED');
    assert.doesNotMatch(text.question, /factory (resume|grant|cancel)|decide explicitly/, code);
    assert.ok(validateQuestionRequest({ questionId, ...text }).valid, code);
  }
});

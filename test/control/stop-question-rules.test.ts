import assert from 'node:assert/strict';
import { test } from 'node:test';
import { continueStop, stopQuestion, stopsOf } from '../../src/control/rules/stop-question.js';
import { validateQuestionRequest } from '../../src/control/rules/questions.js';

const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const repository = 'acme/project';
const blocked = (code: string, override: unknown = null) => ({ code, cause: 'returned-failure' as const, override });
const facts = (codes: string[], blockedRequest: Parameters<typeof stopsOf>[0]['blockedRequest'] = null) => ({
  impediments: codes.map(code => ({ code })),
  blockedRequest,
});

test('the stops the Factory asks about: two boots without progress, a timeout and a context that cannot be assembled', () => {
  assert.deepEqual(stopsOf(facts(['NO_PROGRESS_BETWEEN_BOOTS', 'EXECUTION_TIMEOUT', 'RECOVERY_CONTEXT_INSUFFICIENT'])), [
    'NO_PROGRESS_BETWEEN_BOOTS',
    'EXECUTION_TIMEOUT',
    'RECOVERY_CONTEXT_INSUFFICIENT',
  ]);
  assert.deepEqual(stopsOf(facts(['QUESTION_PENDING', 'CORRECTION_LIMIT_REACHED', 'GLOBAL_PAUSE', 'PUBLICATION_BLOCKED'])), []);
  assert.deepEqual(stopsOf(facts(['PROMPT_TOO_LARGE'])), [], 'a code the Factory no longer produces stops nothing');
});

test('a blocked recovery is a stop only when the Execution returned a failure repeating may fix, or one of a context that cannot be assembled', () => {
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_SECRET_SYNC_SCHEMA'))), ['RECOVERY_BLOCKED'], 'the same failure twice');
  assert.deepEqual(
    stopsOf(facts(['RECOVERY_BLOCKED'], blocked('COMPLETED_PROMPT_TOO_LARGE'))),
    ['RECOVERY_BLOCKED'],
    'a prompt-size code of an older Record is no longer cataloged: repeating may fix it',
  );
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('RECOVERY_CONTEXT_INSUFFICIENT'))), ['RECOVERY_BLOCKED'], 'a context that cannot be assembled');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_CREDENTIAL_REFUSED'))), [], "the installation's: the operator's exit");
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('ENVIRONMENT_DECLARATION_INVALID'))), [], "the repository's declaration: a native act");
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], blocked('WORKER_SECRET_SYNC_SCHEMA', { at: 'x' }))), [], 'already overridden');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], { code: 'RECORDS_REQUEST_DAMAGED', override: null })), [], 'a lost Builder request');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'])), [], 'a blocked start or a reviewer retry limit');
  assert.deepEqual(stopsOf(facts([], blocked('WORKER_SECRET_SYNC_SCHEMA'))), [], 'the block was lifted');
  const unexpected = (override: unknown = null) => ({ code: 'REVALIDATE_UNEXPECTED_FAILURE', cause: 'unexpected-failure' as const, override });
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], unexpected())), ['RECOVERY_BLOCKED'], 'an unexpected failure before any worker started');
  assert.deepEqual(stopsOf(facts(['RECOVERY_BLOCKED'], unexpected({ at: 'x' }))), [], 'its override was given');
});

test('continue lifts the stop and asks for one recovery; it grants the initial recovery limit again only when no unit is left', () => {
  const recoveries = (limit: number, consumed: number, reserved: string | null = null) => ({ limit, granted: 0, consumed, reserved });
  const recover = (lift: string, bootsFromZero: boolean, grantRecoveries: number) => ({ lift, bootsFromZero, grantRecoveries, then: 'recover' });
  assert.deepEqual(continueStop('EXECUTION_TIMEOUT', recoveries(3, 1)), recover('EXECUTION_TIMEOUT', false, 0));
  assert.deepEqual(continueStop('NO_PROGRESS_BETWEEN_BOOTS', recoveries(3, 3)), recover('NO_PROGRESS_BETWEEN_BOOTS', true, 3));
  assert.deepEqual(continueStop('RECOVERY_BLOCKED', recoveries(2, 1, 'e1')), recover('RECOVERY_BLOCKED', false, 2));
  assert.deepEqual(continueStop('PUBLICATION_NOT_PUBLISHABLE', recoveries(3, 3)), recover('PUBLICATION_NOT_PUBLISHABLE', false, 3), 'a new review round');
});

test('continue on a publication stop: a full read of the remote decides, and only an undecided read brings the Work back as a recovery', () => {
  const recoveries = (limit: number, consumed: number) => ({ limit, granted: 0, consumed, reserved: null });
  assert.deepEqual(continueStop('GUEST_EFFECT_OUT_OF_SCOPE', recoveries(3, 3)), { lift: null, bootsFromZero: false, grantRecoveries: 0, then: 'reevaluate' });
  assert.deepEqual(
    continueStop('PUBLICATION_BLOCKED', recoveries(3, 3)),
    { lift: null, bootsFromZero: false, grantRecoveries: 3, then: 'reevaluate-or-recover' },
    'the recovery an undecided read may need never waits for a budget Question',
  );
  assert.deepEqual(continueStop('PUBLICATION_BLOCKED', recoveries(3, 1)).grantRecoveries, 0);
  assert.deepEqual(continueStop('CONVERSION_NOT_APPLIED', recoveries(3, 3)), {
    lift: null,
    bootsFromZero: false,
    grantRecoveries: 0,
    then: 'repeat-conversion',
  });
});

test('the publication stops the Factory asks about', () => {
  const work = (codes: string[], more: Partial<Parameters<typeof stopsOf>[0]> = {}) => stopsOf({ ...facts(codes), ...more });
  const blockedPublication = { reevaluable: false, rereading: false };
  assert.deepEqual(work(['PUBLICATION_NOT_PUBLISHABLE']), ['PUBLICATION_NOT_PUBLISHABLE']);
  assert.deepEqual(work(['PUBLICATION_NOT_PUBLISHABLE'], { returning: true }), [], 'a scope update or a new review round already brings it back');
  assert.deepEqual(
    work(['PUBLICATION_NOT_PUBLISHABLE'], { ownPullRequest: true }),
    [],
    'a Work with its own pull request is told the operator commands by its Impediment: no Question about it',
  );
  assert.deepEqual(work(['PUBLICATION_BLOCKED'], { publication: blockedPublication }), ['PUBLICATION_BLOCKED']);
  assert.deepEqual(
    work(['PUBLICATION_BLOCKED', 'GUEST_EFFECT_OUT_OF_SCOPE'], { publication: blockedPublication }),
    ['GUEST_EFFECT_OUT_OF_SCOPE'],
    'one Question: the one that lists what the session did',
  );
  assert.deepEqual(
    work(['PUBLICATION_BLOCKED', 'GUEST_EFFECT_OUT_OF_SCOPE'], { publication: { reevaluable: true, rereading: false } }),
    [],
    'an unexpected branch or pull request: corrected on GitHub, not answered, even when the session made it',
  );
  assert.deepEqual(
    work(['PUBLICATION_BLOCKED', 'GUEST_EFFECT_OUT_OF_SCOPE'], { publication: { reevaluable: false, rereading: true } }),
    [],
    'being read again',
  );
  assert.deepEqual(work(['PUBLICATION_BLOCKED']), [], 'no blocked publication behind the Impediment');
  assert.deepEqual(work([], { conversionNotApplied: true }), ['CONVERSION_NOT_APPLIED']);
});

test('a publication Question says what was done or why nothing was decided, and what continue does', () => {
  const ask = (code: Parameters<typeof stopQuestion>[0]['code'], detail: string) =>
    stopQuestion({ questionId, workId: 'w1', code, detail, publication: true, reasons: [], repository });
  assert.match(
    ask('PUBLICATION_NOT_PUBLISHABLE', 'VERIFICATION:REVIEW_INCOMPLETE').question,
    /nothing was published.*VERIFICATION:REVIEW_INCOMPLETE.*\n.*continue\n  reviews the work again in a new review round/s,
  );
  const outOfScope = ask('GUEST_EFFECT_OUT_OF_SCOPE', 'PULL_REQUEST_NOT_DRAFT, UNEXPECTED_REF_CHANGE:refs/heads/main').question;
  assert.match(outOfScope, /did more than publish: PULL_REQUEST_NOT_DRAFT, UNEXPECTED_REF_CHANGE:refs\/heads\/main\. Inspect/);
  assert.match(outOfScope, /continue\n  the Factory reads the repository again in full/);
  assert.match(
    ask('PUBLICATION_BLOCKED', 'PUBLICATION_OUTCOME_UNCONFIRMED').question,
    /if that read does not decide either, the Work comes back in a new Execution/,
  );
  assert.match(
    ask('CONVERSION_NOT_APPLIED', 'to ready for review').question,
    /converting its pull request to ready for review was not applied.*\n.*continue\n  tries the conversion once more/s,
  );
  for (const code of ['PUBLICATION_NOT_PUBLISHABLE', 'GUEST_EFFECT_OUT_OF_SCOPE', 'PUBLICATION_BLOCKED', 'CONVERSION_NOT_APPLIED'] as const) {
    const text = ask(code, 'X');
    assert.doesNotMatch(text.question, /factory (reevaluate-publication|authorize-readiness|resume)|decide explicitly/, code);
    assert.ok(validateQuestionRequest({ questionId, ...text }).valid, code);
  }
});

test('the Question says what stopped and why, with the probable cause or what to change, and the exact comment for each answer', () => {
  const ask = (code: Parameters<typeof stopQuestion>[0]['code'], detail: string | null = null, publication = false) =>
    stopQuestion({ questionId, workId: 'w1', code, detail, publication, reasons: [], repository });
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
  assert.match(
    stopQuestion({
      questionId,
      workId: 'w1',
      code: 'RECOVERY_BLOCKED',
      detail: 'REVALIDATE_UNEXPECTED_FAILURE',
      publication: false,
      unexpected: true,
      reasons: [],
      repository,
    }).question,
    /^Work w1 stopped: its Execution stopped before any worker started, with an unexpected failure of the Factory \(REVALIDATE_UNEXPECTED_FAILURE\), and the Factory does not try again by itself\. /,
  );
  assert.match(ask('NO_PROGRESS_BETWEEN_BOOTS').question, /without a new commit.*usually a single step longer than one boot/);
  assert.match(ask('NO_PROGRESS_BETWEEN_BOOTS').question, /counting boots from zero/);
  assert.match(ask('EXECUTION_TIMEOUT').question, /reached its time limit.*with a new clock/);
  assert.match(ask('RECOVERY_CONTEXT_INSUFFICIENT').question, /Shorten the Ticket/);
  for (const code of ['RECOVERY_BLOCKED', 'NO_PROGRESS_BETWEEN_BOOTS', 'EXECUTION_TIMEOUT', 'RECOVERY_CONTEXT_INSUFFICIENT'] as const) {
    const text = ask(code, 'X_FAILED');
    assert.doesNotMatch(text.question, /factory (resume|grant|cancel)|decide explicitly/, code);
    assert.ok(validateQuestionRequest({ questionId, ...text }).valid, code);
  }
});

test('the Question of SANDBOX_CONTACT_LOST lists the four boots and their causes, and continue clears the sequence', () => {
  const question = stopQuestion({
    questionId,
    workId: 'w1',
    code: 'SANDBOX_CONTACT_LOST',
    detail: null,
    publication: false,
    reasons: [],
    repository,
    boots: [
      { boot: 'boot-1', end: 'loss', cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)' },
      { boot: 'boot-2', end: 'loss', cause: 'SANDBOX_CHANNEL_UNRECOVERABLE' },
      { boot: 'boot-3', end: 'loss', cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)' },
      { boot: 'boot-4', end: 'loss', cause: 'SANDBOX_CHANNEL_UNRECOVERABLE' },
    ],
  });
  assert.match(question.question, /^Work w1 stopped: its last four boots lost contact with the Sandbox/);
  assert.ok(question.question.includes('boot-1 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'), question.question);
  assert.ok(question.question.includes('boot-4 ended by a loss: SANDBOX_CHANNEL_UNRECOVERABLE'), question.question);
  assert.match(question.question, /provider of the adapter and the logs/);
  assert.match(question.question, /tries again in a new Execution \(one operational recovery\)/);
  assert.ok(validateQuestionRequest({ questionId, ...question }).valid);
  assert.deepEqual(stopsOf(facts(['SANDBOX_CONTACT_LOST'])), ['SANDBOX_CONTACT_LOST']);
  assert.deepEqual(continueStop('SANDBOX_CONTACT_LOST', { limit: 3, granted: 0, consumed: 3, reserved: null }), {
    lift: 'SANDBOX_CONTACT_LOST',
    bootsFromZero: true,
    grantRecoveries: 3,
    then: 'recover',
  });
});

test('the Question of NO_PROGRESS_BETWEEN_BOOTS lists how each boot ended and its cause, and the usual long step only when neither is a Contact loss', () => {
  const question = (boots: NonNullable<Parameters<typeof stopQuestion>[0]['boots']>) =>
    stopQuestion({
      questionId,
      workId: 'w1',
      code: 'NO_PROGRESS_BETWEEN_BOOTS',
      detail: null,
      publication: false,
      reasons: [],
      repository,
      boots,
    }).question;
  const contact = question([
    { boot: 'boot-1', end: 'loss', cause: 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)' },
    { boot: 'boot-2', end: 'loss', cause: 'SANDBOX_CHANNEL_UNRECOVERABLE' },
  ]);
  assert.ok(contact.includes('boot-1 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)'), contact);
  assert.ok(contact.includes('boot-2 ended by a loss: SANDBOX_CHANNEL_UNRECOVERABLE'), contact);
  assert.doesNotMatch(contact, /a single step longer than one boot/);
  assert.match(contact, /Trying again starts counting boots from zero/);
  // An old entry has no recorded cause: the Question says so and does not invent one.
  const old = question([
    { boot: 'boot-1', end: 'loss' },
    { boot: 'boot-2', end: 'planned-swap' },
  ]);
  assert.ok(old.includes('boot-1 ended by a loss (cause not recorded)'), old);
  assert.ok(old.includes('boot-2 ended by a planned swap (cause not recorded)'), old);
  assert.match(old, /The cause is usually a single step longer than one boot \(a long build or test run\); trying again starts counting boots from zero\./);
  // One Contact loss in the pair is enough to omit the usual cause of a single long step.
  const mixed = question([
    { boot: 'boot-1', end: 'loss', cause: 'HEAD_NOT_PUBLISHED' },
    { boot: 'boot-2', end: 'loss', cause: 'GATE_OBSERVATION_UNAVAILABLE (ANOTHER_OBSERVATION)' },
  ]);
  assert.doesNotMatch(mixed, /a single step longer than one boot/);
  assert.ok(mixed.includes('boot-1 ended by a loss: HEAD_NOT_PUBLISHED'), mixed);
  assert.ok(mixed.includes('boot-2 ended by a loss: GATE_OBSERVATION_UNAVAILABLE (ANOTHER_OBSERVATION)'), mixed);
});

test('a Question without a detail names a failure and gives the stop alone as its context; a publication block names its reasons', () => {
  const ask = (code: Parameters<typeof stopQuestion>[0]['code'], detail: string | null) =>
    stopQuestion({ questionId, workId: 'w1', code, detail, publication: false, reasons: [], repository });
  const undetailed = ask('RECOVERY_BLOCKED', null);
  assert.match(undetailed.question, /^Work w1 stopped: its Execution ended with a failure, the same failure/);
  assert.equal(undetailed.context, 'Stopped by RECOVERY_BLOCKED.');
  assert.match(
    ask('PUBLICATION_BLOCKED', 'PUBLICATION_OUTCOME_UNCONFIRMED').question,
    /^Work w1 stopped: its publication could not be decided \(PUBLICATION_OUTCOME_UNCONFIRMED\), and a publication is never repeated by itself\. Inspect the branch and pull requests on GitHub before you decide\. Nothing runs until you decide\.\n/,
  );
});

test("a publication blocked because GitHub's plan does not offer the protection of the branch `base` names the Operator's act before continue", () => {
  const ask = (...reasons: string[]) =>
    stopQuestion({ questionId, workId: 'w1', code: 'PUBLICATION_BLOCKED', detail: reasons.join(', '), publication: false, reasons, repository });
  const text = ask('BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN');
  assert.match(
    text.question,
    /^Work w1 stopped: GitHub does not offer, on the plan of acme\/project, the protection of the branch `base` that the publication requires \(BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN\), so nothing was published\. /,
  );
  const operator = text.question.search(
    /The Operator sets `requireBaseProtection: false` in the `repositories\[\]` entry of acme\/project and restarts the controller/,
  );
  const developer = text.question.search(/then you reply continue/);
  const command = text.question.indexOf(`/factory answer ${questionId} continue`);
  assert.ok(operator > 0 && developer > operator && command > developer, text.question);
  assert.match(text.question, /continue\n  the Factory reads the repository again in full and decides the publication from that read/);
  assert.doesNotMatch(text.question, /\bthe Base\b|\ba Base\b/);
  assert.equal(text.context, 'Stopped by PUBLICATION_BLOCKED (BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN).');
  assert.ok(validateQuestionRequest({ questionId, ...text }).valid);
  assert.match(
    ask('BASE_PROTECTION_NOT_VERIFIED:NO_PULL_REQUEST_RULE_WITHOUT_APP_BYPASS').question,
    /^Work w1 stopped: its publication could not be decided \(BASE_PROTECTION_NOT_VERIFIED:NO_PULL_REQUEST_RULE_WITHOUT_APP_BYPASS\)/,
    'any other block keeps its Question',
  );
  assert.match(
    ask('VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP', 'BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN').question,
    /^Work w1 stopped: GitHub does not offer, on the plan of acme\/project, the protection of the branch `base` that the publication requires \(VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP, BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN\), /,
    'among other reasons of the block, named by its detail',
  );
  assert.match(
    stopQuestion({
      questionId,
      workId: 'w1',
      code: 'PUBLICATION_BLOCKED',
      detail: null,
      publication: false,
      reasons: ['BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN'],
      repository,
    }).question,
    /^Work w1 stopped: GitHub does not offer, on the plan of acme\/project, the protection of the branch `base` that the publication requires \(BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN\), /,
    'without a detail, the reason of the block',
  );
  assert.match(
    stopQuestion({
      questionId,
      workId: 'w1',
      code: 'PUBLICATION_BLOCKED',
      detail: 'BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN',
      publication: false,
      reasons: [],
      repository,
    }).question,
    /^Work w1 stopped: its publication could not be decided/,
    'the reasons of the publication tell the block, never the wording of its detail',
  );
  assert.match(
    stopQuestion({
      questionId,
      workId: 'w1',
      code: 'GUEST_EFFECT_OUT_OF_SCOPE',
      detail: 'UNEXPECTED_REF_CHANGE:refs/heads/main',
      publication: true,
      reasons: ['BASE_PROTECTION_NOT_VERIFIED:BASE_PROTECTION_UNAVAILABLE_ON_PLAN'],
      repository,
    }).question,
    /^Work w1 stopped: its publication session did more than publish/,
    'only the block of the publication names the Operator',
  );
});

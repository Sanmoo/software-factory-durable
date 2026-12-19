import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from './flow-storage.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, works } from '../../src/control/durable/work-record.js';
import {
  admitExecution,
  beginRenewal,
  blockBeforeStart,
  heldSlots,
  holdExecution,
  reconcileDurations,
  recordEnd,
  recordIssuance,
  recordRenewal,
  recordRevocation,
  recordRevocationIntent,
  recordTimeout,
  applyConfirmedCessation,
  releaseAfterCessation,
  releaseBeforeStart,
  slotsOf,
  stopRenewal,
  withdrawCredentials,
} from '../../src/control/durable/execution.js';
import { settleInterruption } from '../../src/control/durable/recovery.js';
import { registerHarnessFailures } from '../../src/control/durable/credential-waits.js';
import { installationIn, readInstallation } from '../../src/control/durable/documents.js';
import { recordPhaseEvent } from '../../src/control/durable/execution-phases.js';
import { accepts, write } from '../../src/control/durable/execution-record.js';
import { followRewrittenHistory, settleBranchAbsent } from '../../src/control/durable/origin-divergence.js';
import type { DependencyEvaluation } from '../../src/control/types.js';
import { ticket } from './doubles.js';

// Real Pi Durable/SQLite commits of the Execution boundaries (spec §3.4 "Admitir Execução" / "Confirmar início").
const evaluation = (attemptId: string, conclusion: DependencyEvaluation['conclusion'] = 'satisfied'): DependencyEvaluation => ({
  evaluationId: `ev-${attemptId}`,
  attemptId,
  source: 'github-rest',
  observedAt: new Date().toISOString(),
  evaluatedAt: new Date().toISOString(),
  access: [],
  completeness: 'complete',
  conclusion,
  blockers: [],
  reasons: conclusion === 'satisfied' ? [] : [{ code: 'EXTERNAL_BLOCKER_NOT_DONE', url: 'u', nextStep: 'x' }],
  limitations: [],
});
const request = { ticket: 'https://github.com/acme/project/issues/1', repository: 'acme/project', base: 'main', branch: 'factory/1-x', policies: {} };
const grant = {
  role: 'builder' as const,
  purpose: 'builder-start' as const,
  repository: 'acme/project',
  repositoryId: 3,
  installationId: 2,
  permissions: { contents: 'read' as const },
  issuedAt: 'a',
  expiresAt: 'b',
};

async function store(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-exec-commits-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  await initialize(opened.session);
  const admit = async (number: number) => {
    const result = await admitTicket(opened.session, {
      ticket: ticket(number),
      repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
      observedAt: new Date().toISOString(),
      label: { id: 55, name: 'ready-for-agent' },
      publication: { observedAt: new Date().toISOString(), limitations: [] },
    });
    assert.equal(result.kind, 'admitted');
    return result.work_id;
  };
  return { session: opened.session, admit };
}

/** The release every write that frees the Slot leaves: the Slot free at the instant of its commit and no occupancy left on the adapter. */
async function assertSlotReleasedAt(session: Awaited<ReturnType<typeof store>>['session'], work_id: string, at: string) {
  const execution = (await readWork(session, work_id))!.execution!;
  assert.deepEqual([execution.slot.held, execution.slot.releasedAt, await heldSlots(session, ['test'])], [false, at, 0]);
}

test('AC1: the reservation accepts only a satisfied evaluation of ITS OWN attempt, and a free Slot', async t => {
  const { session, admit } = await store(t);
  const a = await admit(1),
    b = await admit(2);
  await recordDependencies(session, a, evaluation('polling-round'));
  assert.deepEqual(
    await admitExecution(session, {
      work_id: a,
      attemptId: 'dispatch-1',
      adapters: [{ adapter: 'test', capacity: 1 }],
      authorizationObservedAt: 'now',
      request,
    }),
    { kind: 'refused', reasons: ['DEPENDENCIES_NOT_CURRENT'] },
    'an evaluation of another attempt never releases',
  );
  await recordDependencies(session, a, evaluation('dispatch-2', 'pending'));
  assert.deepEqual(
    (
      await admitExecution(session, {
        work_id: a,
        attemptId: 'dispatch-2',
        adapters: [{ adapter: 'test', capacity: 1 }],
        authorizationObservedAt: 'now',
        request,
      })
    ).kind,
    'refused',
  );
  await recordDependencies(session, a, evaluation('dispatch-3'));
  const reserved = await admitExecution(session, {
    work_id: a,
    attemptId: 'dispatch-3',
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request,
  });
  assert.equal(reserved.kind, 'reserved');
  assert.equal(await heldSlots(session, ['test']), 1);
  await recordDependencies(session, b, evaluation('dispatch-4'));
  assert.deepEqual(
    await admitExecution(session, {
      work_id: b,
      attemptId: 'dispatch-4',
      adapters: [{ adapter: 'test', capacity: 1 }],
      authorizationObservedAt: 'now',
      request,
    }),
    {
      kind: 'refused',
      reasons: ['NO_SLOT_AVAILABLE'],
    },
  );
  assert.deepEqual(
    await admitExecution(session, {
      work_id: a,
      attemptId: 'dispatch-3',
      adapters: [{ adapter: 'test', capacity: 2 }],
      authorizationObservedAt: 'now',
      request,
    }),
    { kind: 'refused', reasons: ['EXECUTION_ALREADY_ACTIVE'] },
    'never a second Execution for the same Work',
  );
});

test('AC1: start receipt is consumed exactly once, only after the activation intent of the current Execution; a different receipt conflicts', async t => {
  const { session, admit } = await store(t);
  const a = await admit(1);
  await recordDependencies(session, a, evaluation('d1'));
  const reserved = await admitExecution(session, {
    work_id: a,
    attemptId: 'd1',
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request,
  });
  assert.ok(reserved.kind === 'reserved');
  const id = reserved.execution.executionId;
  assert.deepEqual(await startThrough(session, a, reserved.execution), { kind: 'stale' }, 'no start before the activation intent');
  assert.equal((await recordPhaseEvent(session, a, id, { phase: 'prepare', event: { kind: 'prepared' } })).kind, 'recorded');
  assert.equal((await recordPhaseEvent(session, a, id, { phase: 'start', event: { kind: 'booted' } })).kind, 'recorded');
  assert.deepEqual(await confirmedActivation(session, a, id, { attemptId: 'other-attempt', promptSha256: 'sha' }), {
    kind: 'refused',
    reasons: ['DEPENDENCIES_NOT_CURRENT'],
  });
  await recordDependencies(session, a, evaluation('activation-1'));
  assert.equal((await confirmedActivation(session, a, id, { attemptId: 'activation-1', promptSha256: 'sha' })).kind, 'recorded');
  assert.deepEqual(
    await startThrough(session, a, reserved.execution, { invocationId: 'builder-other' }),
    { kind: 'held', receipt: 'conflict' },
    'review 8: a receipt of another invocation is never consumed',
  );
  assert.deepEqual(await startThrough(session, a, reserved.execution, { executionId: 'other-execution' }), { kind: 'held', receipt: 'conflict' });
  assert.equal((await startThrough(session, a, reserved.execution)).kind, 'recorded');
  assert.deepEqual(await startThrough(session, a, reserved.execution), { kind: 'held', receipt: 'already-confirmed' });
  assert.deepEqual(await startThrough(session, a, reserved.execution, { id: '88888888-2222-4333-8444-555555555555' }), { kind: 'held', receipt: 'conflict' });
  const work = await readWork(session, a);
  assert.equal(work!.history.filter(item => item.event === 'execution-started').length, 1);
  const started = (await readWork(session, a))!;
  assert.deepEqual([started.execution!.state, started.execution!.dispatch.phase], ['started', 'started'], 'the start left the activation pair');
});

test('review 1: Admitir Execução refuses a recovery basis whose Question belongs to another Work/Execution, even if answered', async t => {
  const { session, admit } = await store(t);
  const { registerQuestion, acceptAnswer, questionSha256 } = await import('../../src/control/durable/questions.js');
  const { releaseAfterCessation } = await import('../../src/control/durable/execution.js');
  const started = async (work_id: string, n: string) => {
    await recordDependencies(session, work_id, evaluation(`d${n}`));
    const admitted = await admitExecution(session, {
      work_id,
      attemptId: `d${n}`,
      adapters: [{ adapter: 'test', capacity: 2 }],
      authorizationObservedAt: 'now',
      request,
    });
    assert.equal(admitted.kind, 'reserved');
    const execution = (admitted as { execution: { executionId: string; invocationId: string } }).execution;
    await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
    await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'start', event: { kind: 'booted' } });
    await recordDependencies(session, work_id, evaluation(`a${n}`));
    assert.equal((await confirmedActivation(session, work_id, execution.executionId, { attemptId: `a${n}`, promptSha256: 'sha' })).kind, 'recorded');
    assert.equal((await startThrough(session, work_id, execution, { id: '99999999-2222-4333-8444-55555555555' + n })).kind, 'recorded');
    return execution;
  };
  const a = await admit(1),
    b = await admit(2);
  const ea = await started(a, '1'),
    eb = await started(b, '2');
  const qid = '0b9c6a52-3d3e-4c8f-9a51-000000000077';
  const question = {
    questionId: qid,
    question: 'B?',
    context: '',
    sha256: questionSha256('B?', ''),
    reference: { workId: b, id: '77777777-2222-4333-8444-555555555555' },
  };
  assert.deepEqual(
    await registerQuestion(session, { work_id: b, executionId: eb.executionId, invocationId: eb.invocationId, request: question, from: 'worker-notification' }),
    { kind: 'recorded' },
  );
  // A buggy caller binds Work a's end to Work b's Question.
  await recordEnd(session, a, ea.executionId, 'question', null, qid);
  assert.equal(await releaseAfterCessation(session, a, ea.executionId, 'confirmed'), 'released');
  const receipt = await acceptAnswer(session, { request_id: 'r1', question_id: qid, text: 'yes', origin: { kind: 'local-cli' } });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted');
  await recordDependencies(session, a, evaluation('d3'));
  const { createHash } = await import('node:crypto');
  assert.deepEqual(
    await admitExecution(session, {
      work_id: a,
      attemptId: 'd3',
      adapters: [{ adapter: 'test', capacity: 2 }],
      authorizationObservedAt: 'now',
      request,
      resume: {
        previousExecutionId: ea.executionId,
        questionId: qid,
        answerSha256: createHash('sha256').update('yes').digest('hex'),
        scopeUpdateIds: [],
        reason: 'QUESTION_ANSWERED',
      },
    }),
    { kind: 'refused', reasons: ['RESUME_BASIS_CHANGED'] },
  );
});

test('AC5/AC6: a durable timeout is the last activity of its origin, and crash reconciliation never lowers the proven bound', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  await recordDependencies(session, work_id, evaluation('d1'));
  const reserved = await admitExecution(session, {
    work_id,
    attemptId: 'd1',
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request,
    limits: { timeoutSeconds: 120 },
  });
  assert.ok(reserved.kind === 'reserved');
  const execution = reserved.execution;
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'start', event: { kind: 'booted' } });
  await recordDependencies(session, work_id, evaluation('a1'));
  assert.equal((await confirmedActivation(session, work_id, execution.executionId, { attemptId: 'a1', promptSha256: 'sha' })).kind, 'recorded');
  assert.equal(
    (
      await recordPhaseEvent(session, work_id, execution.executionId, {
        phase: 'activate',
        event: { kind: 'activated' },
        start: { receipt: startOf(work_id, execution), origin: 'origin-1' },
      })
    ).kind,
    'recorded',
  );
  assert.equal(await recordTimeout(session, work_id, execution.executionId, 120000), 'recorded');
  let work = await readWork(session, work_id);
  // The measured timeout is durable evidence of THIS origin and is also its last activity (never a null/zero bound after a crash).
  assert.deepEqual([work!.execution!.timing!.lastActivity!.event, work!.execution!.timing!.lastActivity!.elapsedMs], ['timeout-reached', 120000]);
  assert.deepEqual([work!.execution!.timing!.timeout!.evidence, work!.execution!.timing!.timeout!.elapsedMs], ['measured', 120000]);
  assert.equal(work!.history.filter(item => item.event === 'timeout-reached').length, 1);
  // Simulate an older/lower durable last activity of the same origin: reconciliation takes the max, never the timeout as a ceiling.
  await session.commit(async tx => {
    const document = await tx.doc(works, work_id, null);
    document.work!.execution!.timing!.lastActivity = { at: new Date().toISOString(), elapsedMs: 5000, event: 'started' };
  }, BACKGROUND_CONTEXT);
  // This process never observed the Execution (a real crash): its end is lost and only the durable evidence remains.
  assert.equal(await reconcileDurations(session, () => false), 1);
  work = await readWork(session, work_id);
  const duration = work!.execution!.timing!.duration as { kind: 'lower-bound'; provenMs: number };
  assert.equal(duration.kind, 'lower-bound');
  assert.ok(duration.provenMs >= 120000, `the proven bound is never lowered (got ${String(duration.provenMs)})`);
  assert.deepEqual(
    [work!.execution!.timing!.timeout!.evidence, work!.execution!.timing!.overrun],
    ['measured', 'proven'],
    'measured evidence is not rewritten',
  );
  assert.ok(work!.impediments.some(item => item.code === 'EXECUTION_TIMEOUT'));
  assert.equal(work!.history.filter(item => item.event === 'duration-reconciled').length, 1);
  // Reconciliation is single-shot: a second boot never rewrites the evidence of the lost origin.
  assert.equal(await reconcileDurations(session, () => false), 0);
});

/** A reserved Execution of `work_id`, as the dispatcher admits it. */
async function reserve(session: Awaited<ReturnType<typeof store>>['session'], work_id: string, attemptId = 'd1') {
  await recordDependencies(session, work_id, evaluation(attemptId));
  const reserved = await admitExecution(session, {
    work_id,
    attemptId,
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request,
  });
  assert.ok(reserved.kind === 'reserved');
  return reserved.execution;
}

/** A reserved Execution of `work_id` booted as the conductor boots it, under the dependency evaluation of `attemptId`. */
async function booted(session: Awaited<ReturnType<typeof store>>['session'], work_id: string, attemptId = 'a1', limits: { timeoutSeconds?: number } = {}) {
  await recordDependencies(session, work_id, evaluation(attemptId));
  const reserved = await admitExecution(session, {
    work_id,
    attemptId,
    adapters: [{ adapter: 'test', capacity: 1 }],
    authorizationObservedAt: 'now',
    request,
    limits,
  });
  assert.ok(reserved.kind === 'reserved');
  const execution = reserved.execution;
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'start', event: { kind: 'booted' } });
  return execution;
}

/** The confirmation of the activation of a booted Execution, through the writer. */
const confirmedActivation = (
  session: Awaited<ReturnType<typeof store>>['session'],
  work_id: string,
  executionId: string,
  facts: { attemptId?: string; resume?: boolean; purpose?: 'builder-start' | 'builder-publish'; promptSha256?: string } = {},
) =>
  recordPhaseEvent(session, work_id, executionId, {
    phase: 'credential',
    event: { kind: 'credential-confirmed', resume: facts.resume ?? false },
    activation: {
      attemptId: facts.attemptId ?? 'a1',
      credential: { ...grant, purpose: facts.purpose ?? 'builder-start' },
      promptSha256: facts.promptSha256 ?? 'sha-1',
      session: null,
      bootNotice: null,
    },
  });

/** The start receipt the working Builder of `execution` reports, as the conductor delivers it to the writer. */
const startOf = (work_id: string, execution: { executionId: string; invocationId: string }) => ({
  workId: work_id,
  id: '99999999-2222-4333-8444-555555555555',
  executionId: execution.executionId,
  invocationId: execution.invocationId,
});

/** The start of `execution` through the writer, with the receipt the Builder reported (unless `receipt` says another). */
const startThrough = (
  session: Awaited<ReturnType<typeof store>>['session'],
  work_id: string,
  execution: { executionId: string; invocationId: string },
  receipt: Record<string, string> = {},
) =>
  recordPhaseEvent(session, work_id, execution.executionId, {
    phase: 'activate',
    event: { kind: 'activated' },
    start: { receipt: { ...startOf(work_id, execution), ...receipt }, origin: 'controller-1' },
  });

test('the phase table records the pair of the preparation and of the boot, with the facts and the history of each event', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'reserved']);
  assert.deepEqual(
    await recordPhaseEvent(session, work_id, execution.executionId, {
      phase: 'prepare',
      event: { kind: 'prepared' },
      execution: current => {
        current.dispatch.environment = 'env-1';
      },
    }),
    { kind: 'recorded', step: { transition: 'boot', phase: 'start', action: 'start-boot' } },
  );
  let work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.dispatch.environment], ['reserved', 'prepared', 'env-1']);
  assert.equal(work.history.filter(item => item.event === 'execution-prepared').length, 1);
  assert.deepEqual(
    await recordPhaseEvent(session, work_id, execution.executionId, {
      phase: 'start',
      event: { kind: 'booted' },
      execution: current => {
        current.dispatch.boot = 'boot-1';
      },
    }),
    { kind: 'recorded', step: { transition: 'revalidate', phase: 'revalidate', action: 'revalidate-activation' } },
  );
  work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.dispatch.boot], ['reserved', 'booted', 'boot-1']);
  assert.deepEqual(
    work.history.filter(item => item.event === 'execution-prepared' || item.event === 'execution-booted').map(item => item.event),
    ['execution-prepared', 'execution-booted'],
  );
});

test('the phase writer leaves a record another process changed: stale, with nothing written', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  // An event the phase in memory does not accept is a program error: refused before any commit.
  await assert.rejects(recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'booted' } }), {
    message: 'PHASE_TRANSITION_REFUSED',
  });
  assert.deepEqual([(await readWork(session, work_id))!.execution!.dispatch.phase], ['reserved']);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  // Another process holds the Execution meanwhile: the record is no longer in the pair the boot expects.
  await holdExecution(session, work_id, execution.executionId, 'HELD_ELSEWHERE', 'Held outside this writer.');
  const before = JSON.stringify(await readWork(session, work_id));
  assert.deepEqual(await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'start', event: { kind: 'booted' } }), { kind: 'stale' });
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a stale write changes nothing, history included');
  // A write of an Execution that is no longer the Work's current one is stale too.
  assert.deepEqual(await recordPhaseEvent(session, work_id, 'another-execution', { phase: 'start', event: { kind: 'booted' } }), { kind: 'stale' });
});

test('the transition applies to the record inside a commit the caller already holds', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  await reserve(session, work_id);
  const applied = await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    const prepare = { phase: 'prepare' as const, event: { kind: 'prepared' as const } };
    const acceptedBefore = accepts(record.execution!, prepare);
    const prepared = write(record.execution!, prepare, 'at-1');
    const boot = { phase: 'start' as const, event: { kind: 'booted' as const } };
    const booted = write(record.execution!, boot, 'at-2');
    // The same pair again: the record is no longer in the reservation the boot expects.
    const acceptedAfter = accepts(record.execution!, boot);
    const again = write(record.execution!, boot, 'at-3');
    return [acceptedBefore, prepared, booted, acceptedAfter, again];
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(applied, [true, 'applied', 'applied', false, 'stale']);
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.dispatch.updatedAt], ['reserved', 'booted', 'at-2']);
  assert.deepEqual(
    work.history.filter(item => item.event === 'execution-prepared' || item.event === 'execution-booted'),
    [],
    'the application writes the record alone, never the history',
  );
});

test('the writer confirms the activation: the pair, the token-free credential and the prompt of the attempt in one commit', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  assert.deepEqual(await confirmedActivation(session, work_id, execution.executionId), {
    kind: 'recorded',
    step: { transition: 'open-session', phase: 'activate', action: 'launch-new-session' },
  });
  const work = (await readWork(session, work_id))!;
  const current = work.execution!;
  assert.deepEqual([current.state, current.dispatch.phase], ['reserved', 'activation-requested']);
  assert.deepEqual(current.credential, grant);
  assert.equal(current.request.promptSha256, 'sha-1');
  assert.deepEqual([current.admission.activationAttemptId, current.admission.activationEvaluationId], ['a1', 'ev-a1']);
  assert.equal(JSON.stringify(current.credential).includes('token'), false, 'the token of the grant is never recorded');
  assert.equal(work.history.filter(item => item.event === 'activation-requested').length, 1);
});

test('a resumed activation records the decision of the session with the same pair, and the new-boot notice when one is due', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  const decision = { mode: 'continue' as const, reason: 'SESSION_RECORDED', previousExecutionId: 'previous', previous: null, decidedAt: 'now' };
  const written = await recordPhaseEvent(session, work_id, execution.executionId, {
    phase: 'credential',
    event: { kind: 'credential-confirmed', resume: true },
    activation: {
      attemptId: 'a1',
      credential: grant,
      promptSha256: 'sha-1',
      session: decision,
      bootNotice: { boot: 'boot-2', previousBoot: 'boot-1', startCommit: 'c'.repeat(40), confirmed: null, commits: 0, restored: [], lost: false },
    },
  });
  assert.deepEqual(written, { kind: 'recorded', step: { transition: 'resume-preserved-session', phase: 'activate', action: 'launch-preserved-session' } });
  const current = (await readWork(session, work_id))!.execution!;
  assert.deepEqual([current.state, current.dispatch.phase], ['reserved', 'activation-requested']);
  assert.deepEqual(current.request.session, decision);
  assert.equal(current.bootNotice?.boot, 'boot-2');
});

test('the writer refuses the activation with the reasons of today, and a refused activation writes nothing', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  // A newer dependency evaluation than the one the activation was revalidated under, and a grant of another purpose.
  await recordDependencies(session, work_id, evaluation('a2'));
  const before = JSON.stringify(await readWork(session, work_id));
  assert.deepEqual(await confirmedActivation(session, work_id, execution.executionId, { attemptId: 'a1', purpose: 'builder-publish' }), {
    kind: 'refused',
    reasons: ['DEPENDENCIES_NOT_CURRENT', 'CREDENTIAL_PURPOSE_MISMATCH'],
  });
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a refused activation writes nothing, history included');
});

test('the writer never refuses an activation whose record another process changed: stale, with nothing written', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  // The record another process moved already, and facts that would refuse the activation if it were asked at all.
  await holdExecution(session, work_id, execution.executionId, 'HELD_ELSEWHERE', 'Held outside this writer.');
  await recordDependencies(session, work_id, evaluation('a2'));
  const before = JSON.stringify(await readWork(session, work_id));
  assert.deepEqual(await confirmedActivation(session, work_id, execution.executionId, { purpose: 'builder-publish' }), { kind: 'stale' });
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a stale write changes nothing, history included');
});

test('the writer starts the Execution: the receipt, the reservation and the clock of the start in the same commit, once', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1', { timeoutSeconds: 120 });
  await confirmedActivation(session, work_id, execution.executionId);
  // The reservation of a charged Execution, as the dispatcher admits it: consumed once, with the confirmed start.
  await session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    Object.assign(work.execution!.charge!, { kind: 'recovery', counter: 'recoveries', state: 'reserved' });
    work.budget!.recoveries.reserved = execution.executionId;
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(await startThrough(session, work_id, execution), {
    kind: 'recorded',
    step: { transition: 'await-start', phase: 'started', action: 'confirm-start' },
  });
  const work = (await readWork(session, work_id))!;
  const current = work.execution!;
  assert.deepEqual([current.state, current.dispatch.phase], ['started', 'started']);
  assert.equal(current.start?.receiptId, '99999999-2222-4333-8444-555555555555');
  assert.deepEqual([current.charge?.state, work.budget?.recoveries.consumed, work.budget?.recoveries.reserved], ['consumed', 1, null]);
  assert.deepEqual(
    [current.timing?.origin, current.timing?.startedAt, current.timing?.lastActivity?.event],
    ['controller-1', current.start?.confirmedAt, 'started'],
  );
  assert.equal(work.history.filter(item => item.event === 'execution-started').length, 1);
});

test('the writer consumes the receipt once: a repeated receipt is already confirmed and another one is a conflict', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  await confirmedActivation(session, work_id, execution.executionId);
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  const before = JSON.stringify(await readWork(session, work_id));
  assert.deepEqual(await startThrough(session, work_id, execution), { kind: 'held', receipt: 'already-confirmed' });
  assert.deepEqual(await startThrough(session, work_id, execution, { id: '88888888-2222-4333-8444-555555555555' }), { kind: 'held', receipt: 'conflict' });
  assert.deepEqual(await startThrough(session, work_id, execution, { invocationId: 'builder-other' }), { kind: 'held', receipt: 'conflict' });
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a receipt the writer does not consume writes nothing');
});

test('the writer leaves a start whose record another process changed: nothing written', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  await confirmedActivation(session, work_id, execution.executionId);
  // Another process holds the Execution meanwhile: the record is no longer in the pair the start expects.
  await holdExecution(session, work_id, execution.executionId, 'HELD_ELSEWHERE', 'Held outside this writer.');
  const before = JSON.stringify(await readWork(session, work_id));
  assert.deepEqual(await startThrough(session, work_id, execution), { kind: 'stale' });
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a stale write changes nothing, history included');
});

test('the refusal of the preserved session writes under the guard of the activation pair and keeps that pair', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  const decision = { mode: 'replace' as const, reason: 'WORKER_SESSION_UNAVAILABLE', previousExecutionId: 'previous', previous: null, decidedAt: 'now' };
  const refusal = () =>
    recordPhaseEvent(session, work_id, execution.executionId, {
      phase: 'activate',
      event: { kind: 'session-refused' },
      refusal: { session: decision, promptSha256: 'fallback-sha' },
    });
  // Before the activation is requested, the record is not in the pair the refusal guards.
  assert.deepEqual(await refusal(), { kind: 'stale' });
  await confirmedActivation(session, work_id, execution.executionId, { resume: true });
  assert.deepEqual(await refusal(), { kind: 'recorded', step: { transition: 'fall-back-to-new-session', phase: 'activate', action: 'launch-new-session' } });
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['reserved', 'activation-requested'], 'the durable pair does not change');
  assert.deepEqual(work.execution!.request.session, decision);
  assert.equal(work.execution!.request.promptSha256, 'fallback-sha');
  const last = work.history.at(-1)!;
  assert.deepEqual([last.event, 'detail' in last ? last.detail : null], ['session-resumption-refused', 'WORKER_SESSION_UNAVAILABLE']);
});

/** A reserved Execution of `work_id` started as Control starts it: preparation, boot, activation and the consumed receipt (started/started). */
async function startedExecution(
  session: Awaited<ReturnType<typeof store>>['session'],
  work_id: string,
  attemptId = 'a1',
  limits: { timeoutSeconds?: number } = {},
) {
  const execution = await booted(session, work_id, attemptId, limits);
  assert.equal((await confirmedActivation(session, work_id, execution.executionId, { attemptId })).kind, 'recorded');
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  return execution;
}

test('the writer ends a started Execution, with the facts of the end and its history in the same commit', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  assert.equal((await recordEnd(session, work_id, execution.executionId, 'completed', null)).kind, 'advanced');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['ended', 'completed']);
  assert.deepEqual([work.execution!.end!.outcome, work.execution!.end!.cessation], ['completed', 'not-attempted']);
  assert.equal(work.history.filter(item => item.event === 'execution-ended').length, 1);
});

test('an Execution that never started is never ended: the writer leaves it as it was', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal((await recordEnd(session, work_id, execution.executionId, 'completed', null)).kind, 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a stale end changes nothing, history included');
});

test('the end of a record another process changed is stale, with nothing written', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  await holdExecution(session, work_id, execution.executionId, 'HELD_ELSEWHERE', 'Held outside this writer.');
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal((await recordEnd(session, work_id, execution.executionId, 'completed', null)).kind, 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before);
});

test('the hold keeps the recorded phase and copies it to its own record, from any pair but the release', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  assert.equal(await holdExecution(session, work_id, execution.executionId, 'PREPARE_SANDBOX_REFUSED', 'Held under the preparation phase.'), 'held');
  let work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['held', 'prepared']);
  assert.deepEqual([work.execution!.held!.code, work.execution!.held!.phase], ['PREPARE_SANDBOX_REFUSED', 'prepared']);
  // The same hold again: a held Execution is still held, in the same phase.
  assert.equal(await holdExecution(session, work_id, execution.executionId, 'PREPARE_SANDBOX_REFUSED', 'Held again.'), 'held');
  work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.held!.phase], ['held', 'prepared']);
  assert.equal(work.history.filter(item => item.event === 'execution-held').length, 2);
});

test('the hold of an Execution that already ended keeps the end and the phase the record carries', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  await recordEnd(session, work_id, execution.executionId, 'stopped', 'ADMINISTRATIVE_STOP');
  assert.equal(await holdExecution(session, work_id, execution.executionId, 'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED', 'Not confirmed.'), 'held');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.held!.phase], ['ended', 'completed', 'completed']);
});

test('the hold of a record another process released is stale, with nothing written', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await releaseBeforeStart(session, work_id, execution.executionId, ['AUTHORIZATION_LABEL_ABSENT']);
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal(await holdExecution(session, work_id, execution.executionId, 'HELD_ELSEWHERE', 'Held outside this writer.'), 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before);
});

test('the release before the start frees an unstarted reservation only, in its phase, with its Slot and its queue turn', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'start', event: { kind: 'booted' } });
  assert.equal(await heldSlots(session, ['test']), 1);
  assert.equal(await releaseBeforeStart(session, work_id, execution.executionId, ['GLOBAL_PAUSE']), 'released');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['released', 'booted']);
  assert.deepEqual(
    [work.execution!.held!.code, work.execution!.held!.phase, work.execution!.held!.nextStep],
    ['ACTIVATION_REVALIDATION_REFUSED', 'booted', 'GLOBAL_PAUSE'],
  );
  assert.deepEqual([work.execution!.slot.held, await heldSlots(session, ['test']), work.queue.pending], [false, 0, true]);
  assert.equal(work.history.filter(item => item.event === 'execution-released').length, 1);
  await assertSlotReleasedAt(session, work_id, work.execution!.held!.at);
});

test('the block before the start releases the same reservation, with its impediment and the phase the record carries', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  assert.equal(await blockBeforeStart(session, work_id, execution.executionId, 'RECOVERY_CONTEXT_INSUFFICIENT', 'The context is insufficient.'), 'blocked');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.held!.phase], ['released', 'prepared', 'prepared']);
  assert.deepEqual([work.execution!.held!.code, work.execution!.held!.nextStep], ['RECOVERY_CONTEXT_INSUFFICIENT', 'The context is insufficient.']);
  assert.ok(work.impediments.some(item => item.code === 'RECOVERY_CONTEXT_INSUFFICIENT'));
  assert.deepEqual([work.execution!.slot.held, work.queue.pending], [false, true]);
});

test('the grant of an activation is recorded in the phase it is valid in, and nowhere else', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { requestedAt: 'x', outcome: 'requested' }), 'recorded');
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { outcome: 'issued' }), 'recorded');
  await confirmedActivation(session, work_id, execution.executionId);
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  const started = JSON.stringify(await readWork(session, work_id));
  // A record that already started is not in the pair the credential phase stands for: the grant of an activation is never written there.
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { outcome: 'issued' }), 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), started, 'the refused write changes nothing, the record included');
  assert.notEqual(started, before);
});

test('a renewal is begun only while the record is the started pair the activity stands for', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { requestedAt: 'x', outcome: 'requested' }), 'recorded');
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { outcome: 'issued' }), 'recorded');
  await confirmedActivation(session, work_id, execution.executionId);
  const refusedRenewal = await beginRenewal(session, work_id, execution.executionId, { repositoryConfigured: true });
  assert.ok(
    refusedRenewal.kind === 'refused' && refusedRenewal.reasons.includes('ACTIVITY_NOT_AUTHORIZED'),
    'the activation pair is not the one a renewal belongs to',
  );
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  assert.deepEqual(await beginRenewal(session, work_id, execution.executionId, { repositoryConfigured: true }), { kind: 'begun', sequence: 1 });
});

test('the data of a grant already issued is still written after the end, in the phase the record carries', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await booted(session, work_id, 'a1');
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { requestedAt: 'x', outcome: 'requested' }), 'recorded');
  assert.equal(await recordIssuance(session, work_id, execution.executionId, { outcome: 'issued' }), 'recorded');
  assert.equal((await confirmedActivation(session, work_id, execution.executionId)).kind, 'recorded');
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  assert.deepEqual(await beginRenewal(session, work_id, execution.executionId, { repositoryConfigured: true }), { kind: 'begun', sequence: 1 });
  assert.equal(await recordRenewal(session, work_id, execution.executionId, 1, { outcome: 'issued' }), 'active');
  assert.equal((await recordEnd(session, work_id, execution.executionId, 'completed', null)).kind, 'advanced');
  // The end revoked nothing yet: its own withdrawal and the revocation outcomes are recorded on the ended record.
  assert.equal(await recordRenewal(session, work_id, execution.executionId, 1, { delivery: 'delivered' }), 'active');
  assert.equal(await stopRenewal(session, work_id, execution.executionId, 'ACTIVITY_ENDED'), 'recorded');
  assert.equal(await recordRevocationIntent(session, work_id, execution.executionId, 1), 'recorded');
  assert.equal(await recordRevocation(session, work_id, execution.executionId, 1, { kind: 'revoked', nextStep: 'none' }), 'recorded');
  assert.equal(await withdrawCredentials(session, work_id, execution.executionId, 'ended'), 'withdrawn');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['ended', 'completed'], 'none of them steps the machine');
  assert.deepEqual([work.execution!.credentialRenewals[0]!.delivery, work.execution!.credentialRenewals[0]!.revocation], ['delivered', 'revoked']);
  assert.deepEqual([work.execution!.credentialLifecycle.renewal, work.execution!.credentialLifecycle.state], ['stopped', 'withdrawn']);
});

test('a grant that does not exist yet is never recorded: the reservation before the boot keeps what it had', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal(await recordRevocationIntent(session, work_id, execution.executionId, 'initial'), 'stale');
  assert.equal(await withdrawCredentials(session, work_id, execution.executionId, 'ended'), 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before);
});

test('a started Execution is never released before a start it already had', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  const before = JSON.stringify(await readWork(session, work_id));
  assert.equal(await releaseBeforeStart(session, work_id, execution.executionId, ['GLOBAL_PAUSE']), 'stale');
  assert.equal(await blockBeforeStart(session, work_id, execution.executionId, 'RECOVERY_CONTEXT_INSUFFICIENT', 'The context is insufficient.'), 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before);
});

test('the writes without a step in memory apply to the pair the table declares, inside a commit the caller holds', async t => {
  const { session, admit } = await store(t);
  const started_work = await admit(1);
  await startedExecution(session, started_work);
  const end = await session.commit(async tx => {
    const record = (await tx.doc(works, started_work, null)).work!;
    const accepted = accepts(record.execution!, { kind: 'end' });
    const applied = write(record.execution!, { kind: 'end' }, 'at-1');
    const afterEnd = [record.execution!.state, record.execution!.dispatch.phase];
    // An Execution that already ended keeps its end, in the phase the record carries.
    const held = write(record.execution!, { kind: 'hold' }, 'at-2');
    return [accepted, applied, afterEnd, held, [record.execution!.state, record.execution!.dispatch.phase, record.execution!.dispatch.updatedAt]];
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(end, [true, 'applied', ['ended', 'completed'], 'applied', ['ended', 'completed', 'at-2']]);
});

test('the release before the start applies to the reservation alone, keeping its recorded phase', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  await reserve(session, work_id);
  const release = await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    const applied = write(record.execution!, { kind: 'release-before-start' }, 'at-3', await slotsOf(tx, record.execution!));
    const pair = [record.execution!.state, record.execution!.dispatch.phase];
    // A released record is in neither the pair the end accepts nor one the hold accepts: nothing is written.
    const acceptedEnd = accepts(record.execution!, { kind: 'end' });
    const ended = write(record.execution!, { kind: 'end' }, 'at-4');
    const held = write(record.execution!, { kind: 'hold' }, 'at-5');
    return [applied, pair, acceptedEnd, ended, held];
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(release, ['applied', ['released', 'reserved'], false, 'stale', 'stale']);
  await assertSlotReleasedAt(session, work_id, 'at-3');
});

test('a write that releases the Slot of a record another process changed is stale, and the Slot stays held', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  const before = JSON.stringify(await readWork(session, work_id));
  const released = await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    const occupancy = await slotsOf(tx, record.execution!);
    const written = write(record.execution!, { kind: 'release-before-start' }, 'at-1', occupancy);
    return [written, record.execution!.slot.held, record.execution!.slot.releasedAt, Object.keys(occupancy.held)];
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(released, ['stale', true, null, [execution.executionId]]);
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'a stale release writes nothing of the record');
  assert.equal(await heldSlots(session, ['test']), 1, 'the Slot stays occupied');
});

test('the release a rewritten history asks for goes by the table: released in the phase the record carries, with the write stamp', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  const divergence = { branch: request.branch, confirmed: 'a'.repeat(40), current: 'b'.repeat(40) };
  assert.equal(await followRewrittenHistory(session, work_id, execution.executionId, divergence), 'requeued');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['released', 'prepared']);
  assert.deepEqual([work.execution!.held!.code, work.execution!.held!.phase], ['ORIGIN_HISTORY_REWRITTEN', 'prepared']);
  assert.equal(work.execution!.dispatch.updatedAt, work.execution!.held!.at, 'the table stamps the record it writes');
  assert.deepEqual([work.execution!.slot.held, work.queue.pending], [false, true], 'the Slot and the queue turn go in the same commit');
});

test('the release an absent branch asks for goes by the same row, with its Question and its queue turn', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  const asked = await settleBranchAbsent(session, work_id, execution.executionId, { branch: request.branch, confirmed: 'a'.repeat(40), base: 'main' });
  assert.equal(asked.kind, 'asked');
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.held!.phase], ['released', 'prepared', 'prepared']);
  assert.equal(work.execution!.dispatch.updatedAt, work.execution!.held!.at, 'the table stamps the record it writes');
  assert.deepEqual([work.execution!.slot.held, work.queue.pending], [false, true]);
});

test('a divergence never releases a started Execution: the table leaves the record as it is', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await startedExecution(session, work_id);
  const before = JSON.stringify(await readWork(session, work_id));
  const divergence = { branch: request.branch, confirmed: 'a'.repeat(40), current: 'b'.repeat(40) };
  assert.equal(await followRewrittenHistory(session, work_id, execution.executionId, divergence), 'stale');
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'nothing written, the divergence record included');
});

/** A booted Execution whose activation the writer confirmed: reserved / activation-requested, with no start receipt yet. */
async function activated(session: Awaited<ReturnType<typeof store>>['session'], work_id: string, attemptId = 'a1') {
  const execution = await booted(session, work_id, attemptId);
  assert.equal((await confirmedActivation(session, work_id, execution.executionId, { attemptId })).kind, 'recorded');
  return execution;
}

test('a write without a step in memory keeps the recorded phase, and a record outside its pair is refused without writing the commit', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'reserved']);
  const held = await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    const stamp = record.execution!.dispatch.updatedAt;
    const accepted = accepts(record.execution!, { kind: 'recovery-held' });
    const applied = write(record.execution!, { kind: 'recovery-held' }, 'at-1');
    return [accepted, applied, record.execution!.state, record.execution!.dispatch.phase, record.execution!.dispatch.updatedAt === stamp];
  }, BACKGROUND_CONTEXT);
  assert.deepEqual(held, [true, 'applied', 'held', 'reserved', true], 'the Recovery holds the Execution in the phase it was in, without stamping the record');
  assert.deepEqual([(await readWork(session, work_id))!.execution!.state], ['held']);
  // The same row again: a held Execution is one the Recovery never holds, and the refusal writes nothing of the commit it was part of.
  const before = JSON.stringify(await readWork(session, work_id));
  await assert.rejects(
    session.commit(async tx => {
      const record = (await tx.doc(works, work_id, null)).work!;
      assert.equal(accepts(record.execution!, { kind: 'recovery-held' }), false);
      write(record.execution!, { kind: 'recovery-held' }, 'at-2');
      record.queue = { ...record.queue, pending: true };
    }, BACKGROUND_CONTEXT),
    { message: 'DURABLE_PAIR_UNEXPECTED' },
  );
  assert.equal(JSON.stringify(await readWork(session, work_id)), before, 'nothing of the refused commit is written');
});

test('the release after the cessation and the confirmed cessation write the stopped phase of an ended Execution by their own row', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await activated(session, work_id);
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  await recordEnd(session, work_id, execution.executionId, 'completed', null);
  let work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase], ['ended', 'completed']);
  assert.equal(await releaseAfterCessation(session, work_id, execution.executionId, 'unconfirmed'), 'kept');
  work = (await readWork(session, work_id))!;
  assert.deepEqual(
    [work.execution!.state, work.execution!.dispatch.phase, work.execution!.slot.held, work.execution!.end!.cessation],
    ['ended', 'stopped', true, 'unconfirmed'],
    'the release writes the stopped phase and keeps the Slot while the cessation is unconfirmed',
  );
  assert.equal(await releaseAfterCessation(session, work_id, execution.executionId, 'confirmed'), 'released');
  work = (await readWork(session, work_id))!;
  assert.deepEqual(
    [work.execution!.state, work.execution!.dispatch.phase, work.execution!.slot.held, work.execution!.end!.cessation],
    ['ended', 'stopped', false, 'confirmed'],
    'the confirmed cessation keeps the same pair and releases the Slot',
  );
  assert.equal(await heldSlots(session, ['test']), 0);
});

test('the confirmed cessation releases the Slot at the instant of its commit', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await activated(session, work_id);
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  await recordEnd(session, work_id, execution.executionId, 'completed', null);
  assert.equal(await releaseAfterCessation(session, work_id, execution.executionId, 'unconfirmed'), 'kept');
  await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    applyConfirmedCessation(record, record.execution!, await slotsOf(tx, record.execution!), 'at-9', { returned: true });
  }, BACKGROUND_CONTEXT);
  await assertSlotReleasedAt(session, work_id, 'at-9');
  const work = (await readWork(session, work_id))!;
  assert.equal(work.history.at(-1)!.event, 'slot-released', 'the caller still records the release, last');
});

test('the Recovery releases an Execution that proved it never started by its own row, keeping the phase it was in', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await reserve(session, work_id);
  await recordPhaseEvent(session, work_id, execution.executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  assert.equal(
    await settleInterruption(session, {
      work_id,
      executionId: execution.executionId,
      cessation: { result: 'confirmed', basis: 'preparation:no-environment', environment: null, boot: null },
      observation: null,
      trigger: 'boot',
      controllerRunId: 'run-1',
    }),
    'requeued',
  );
  const work = (await readWork(session, work_id))!;
  assert.deepEqual(
    [work.execution!.state, work.execution!.dispatch.phase, work.execution!.slot.held, work.queue.pending],
    ['released', 'prepared', false, true],
    'the release writes the state alone: the recorded phase and the queue position stay as they were',
  );
  assert.deepEqual([work.execution!.held!.code, work.execution!.held!.phase], ['INTERRUPTED_BEFORE_START', 'prepared']);
  await assertSlotReleasedAt(session, work_id, work.execution!.held!.at);
});

test('the Recovery settles an uncertain start by its own rows, releasing the Slot and blocking the Work', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await activated(session, work_id);
  assert.equal(
    await settleInterruption(session, {
      work_id,
      executionId: execution.executionId,
      cessation: { result: 'confirmed', basis: 'sandbox-stop', environment: null, boot: null },
      observation: { kind: 'uncertain', code: 'START_RECEIPT_OBSERVATION_NOT_COMPOSED' },
      trigger: 'boot',
      controllerRunId: 'run-1',
    }),
    'blocked',
  );
  const work = (await readWork(session, work_id))!;
  assert.deepEqual([work.execution!.state, work.execution!.dispatch.phase, work.execution!.slot.held], ['ended', 'stopped', false]);
  assert.deepEqual(
    [work.execution!.end!.outcome, work.execution!.end!.code, work.execution!.end!.cessation],
    ['failure', 'START_RECEIPT_OBSERVATION_NOT_COMPOSED', 'confirmed'],
  );
  await assertSlotReleasedAt(session, work_id, work.execution!.end!.at);
  assert.ok(work.history.some(item => item.event === 'slot-released'));
  assert.ok(work.history.some(item => item.event === 'internal-loss-recovered' && item.detail === 'RECOVERY_START_UNCERTAIN'));
  assert.deepEqual(
    work.execution!.recovery?.map(item => [item.found.state, item.found.phase, item.start.kind, item.decision]),
    [['reserved', 'activation-requested', 'uncertain', 'blocked']],
  );
});

test('the admission commit refuses a credential that waits, allocates no Slot, and admits at its deadline or on a free credential', async t => {
  const { session, admit } = await store(t);
  const a = await admit(1);
  await recordDependencies(session, a, evaluation('d1'));
  const resetsAt = '2026-12-04T14:00:00.000Z';
  await registerHarnessFailures(session, [
    { executionId: 'e-1', code: 'WORKER_HARNESS_QUOTA_LIMIT', quota: { resetsAt, credential: 'credentials/spec.json' }, at: '2026-12-04T12:00:00.000Z' },
  ]);
  const admission = (credentials: (string | null)[], now: string) =>
    admitExecution(session, {
      work_id: a,
      attemptId: 'd1',
      adapters: [{ adapter: 'test', capacity: 1 }],
      authorizationObservedAt: 'now',
      request,
      credentials,
      now: Date.parse(now),
    });
  // The Builder is free, a Reviewer's credential waits: the start is refused as a reading, and no Slot is reserved.
  assert.deepEqual(await admission(['credentials/builder.json', 'credentials/spec.json'], '2026-12-04T13:00:00.000Z'), {
    kind: 'refused',
    reasons: ['HARNESS_QUOTA_WAIT'],
  });
  assert.equal(await heldSlots(session, ['test']), 0);
  assert.equal(
    (await admission(['credentials/builder.json', 'credentials/free.json'], '2026-12-04T13:00:00.000Z')).kind,
    'reserved',
    'a free credential stays available',
  );
});

test('the confirmed cessation of a Work already cancelled still registers the wait of the credential its Execution exhausted', async t => {
  const { session, admit } = await store(t);
  const work_id = await admit(1);
  const execution = await activated(session, work_id);
  assert.equal((await startThrough(session, work_id, execution)).kind, 'recorded');
  const resetsAt = '2026-12-04T14:00:00.000Z';
  await recordEnd(session, work_id, execution.executionId, 'failure', 'WORKER_HARNESS_QUOTA_LIMIT', null, null, null, {
    quotaResetsAt: resetsAt,
    credential: 'credentials/a.json',
  });
  await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    record.cancellation = { request_id: 'cancel-1', requestedAt: 'at-1', state: 'stopping', ceasedAt: null, executionId: execution.executionId, nextStep: '' };
    const installation = await installationIn(tx);
    applyConfirmedCessation(record, record.execution!, await slotsOf(tx, record.execution!), '2026-12-04T12:00:00.000Z', { returned: true, installation });
  }, BACKGROUND_CONTEXT);
  const waits = (await readInstallation(session)).credentialWaits;
  assert.equal(waits?.['credentials/a.json']?.waits.quota?.notBefore, resetsAt, 'the Installation keeps the wait; the cancelled Work gets none of its own');
  assert.equal((await readWork(session, work_id))!.queue.pending, false);
});

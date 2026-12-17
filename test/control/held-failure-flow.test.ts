import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { untilHolds } from '../runner/budget.js';
import { openControl, openStore } from './flow-storage.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { recoveryImpediment } from '../../src/control/rules/recovery.js';
import type { Control, ControlStatus, ListView, QuestionView, ShowView } from '../../src/control/types.js';
import { comment, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, updateHost, workerWritesSettled, type RecoveryScript } from './recovery-doubles.js';
import { questions } from '../../src/control/durable/questions.js';

// An unexpected failure after the boot and before the Builder activation: the dispatch revalidation throws (its own read of the Ticket) and
// the Sandbox host double says whether stopping the boot confirms its cessation. Real Control + Pi Durable/SQLite + Records; doubled:
// Sandbox host, Builder, credentials, GitHub and the failure itself. Not evidence of a VM, a model or GitHub.
/** `scripts`: what the Builder does in each activation; `failingBoot`: the boot whose revalidation fails (1, the first Execution's, by default). */
async function harness(
  t: { after(fn: () => Promise<void>): void },
  input: { message: string; cessation: 'confirmed' | 'unconfirmed'; scripts?: RecoveryScript[]; failingBoot?: number },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-held-failure-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(world);
  let unreadTicket: Error | null = null;
  const tracker = {
    ...github.tracker,
    // The unexpected failure of the Ticket read the dispatch revalidation makes; a read outside it never throws.
    readTicket: (ref: Parameters<typeof github.tracker.readTicket>[0]) => {
      if (unreadTicket && /revalidateAuthorization/.test(new Error().stack ?? '')) {
        const error = unreadTicket;
        unreadTicket = null;
        throw error;
      }
      return github.tracker.readTicket(ref);
    },
  };
  const doubles = recoveryDoubles(dir, input.scripts ?? [], { world });
  const start = doubles.sandbox.start;
  // The Sandbox host double: after the failing boot it arms the revalidation failure, and keeps that boot stuck when the cessation stays
  // unconfirmed. Any other boot (an earlier one, or the substitute Execution of a recovery) revalidates normally.
  let boots = 0;
  doubles.sandbox.start = async request => {
    const started = await start(request);
    if (started.status === 'success' && ++boots === (input.failingBoot ?? 1)) {
      if (input.cessation === 'unconfirmed') updateHost(dir, state => state.stuck.push(started.boot));
      unreadTicket = new Error(input.message);
    }
    return started;
  };
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control: Control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function halt() {
    current.stop.abort();
    await current.running;
  }
  async function restart() {
    await halt();
    await open();
  }
  /** With the owner stopped: rewrites the stored Work as an earlier version left it (new objects, never in place). */
  async function seed(
    work_id: string,
    change: (work: WorkRecord, question: (id: string) => Promise<{ question: QuestionView | null }>) => void | Promise<void>,
  ) {
    const store = await openStore(join(dir, 'control.sqlite'));
    await store.session.commit(async tx => {
      await change((await tx.doc(works, work_id, null)).work!, id => tx.doc(questions, id, null));
    }, BACKGROUND_CONTEXT);
    await store.close();
  }
  await open();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const inspect = (query: Parameters<Control['inspect']>[0]) => current.control.inspect(query);
  const time = { isSleeping: () => current.time.isSleeping(), advance: () => current.time.advance() };
  const work = async () => ((await inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3)!;
  const show = async (work_id: string) => (await inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const status = async () => (await inspect({ kind: 'status' })) as ControlStatus;
  const until = (predicate: () => Promise<boolean> | boolean, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  const unstick = () =>
    updateHost(dir, state => {
      state.stuck = [];
    });
  const accept = (input: Parameters<Control['accept']>[0]) => current.control.accept(input);
  return { doubles, world, work, show, status, until, halt, open, restart, seed, accept, unstick };
}

test('an unexpected failure in the revalidation stops the boot at once, frees the Slot and blocks the Work with the hold code and the masked message', async t => {
  const token = 'ghp_' + 'a'.repeat(36);
  const message = `the revalidation exploded with ${token}`;
  const h = await harness(t, { message, cessation: 'confirmed' });
  await h.until(async () => (await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'blocked after the confirmed cessation');
  const work = await h.work();
  const execution = work.execution!;
  assert.equal(h.doubles.calls('stop').length, 1, 'the boot was stopped right after the failure');
  assert.deepEqual([execution.state, execution.slot.held, execution.held?.code], ['released', false, 'REVALIDATE_UNEXPECTED_FAILURE']);
  assert.ok(
    work.history.some(item => item.event === 'slot-released' && 'executionId' in item && item.executionId === execution.executionId),
    'the Slot returned',
  );
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes('REVALIDATE_UNEXPECTED_FAILURE'), impediment.nextStep);
  const held = work.history.find(item => item.event === 'execution-held' && 'executionId' in item && item.executionId === execution.executionId) as
    { detail?: string } | undefined;
  assert.equal(held?.detail, 'REVALIDATE_UNEXPECTED_FAILURE: the revalidation exploded with ***');
  assert.deepEqual(
    execution.recovery?.map(item => [item.trigger, item.decision, item.cessation.result, item.code]),
    [['unexpected-failure', 'blocked', 'confirmed', 'REVALIDATE_UNEXPECTED_FAILURE']],
  );
  const shown = await h.show(work.work_id);
  assert.deepEqual([shown.chain.phase.code, shown.chain.phase.waitingFor], ['blocked', 'impediment:RECOVERY_BLOCKED']);
  assert.equal(JSON.stringify(shown).includes(token), false, 'the credential never reaches the Work record or its views');
  assert.deepEqual([h.doubles.calls('activate').length, work.pendingRecovery, work.budget?.recoveries.consumed], [0, null, 0], 'nothing is retried or charged');
});

test('an unconfirmed cessation keeps the hold and its Slot; list, show and status show the held phase and the controller restart step', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'unconfirmed' });
  await h.until(async () => (await h.work()).execution?.state === 'held', 'held with its Slot');
  const work = await h.work();
  const execution = work.execution!;
  assert.deepEqual([execution.slot.held, execution.held?.code, work.impediments], [true, 'REVALIDATE_UNEXPECTED_FAILURE', []]);
  assert.equal(h.doubles.calls('stop').length, 1, 'the Factory tried to stop the boot');
  assert.deepEqual(work.phase, { code: 'held', waitingFor: 'held:REVALIDATE_UNEXPECTED_FAILURE', nextStep: execution.held!.nextStep });
  assert.match(work.phase.nextStep!, /controller restart/);
  assert.deepEqual(work.heldExecution, {
    work_id: work.work_id,
    executionId: execution.executionId,
    code: 'REVALIDATE_UNEXPECTED_FAILURE',
    since: execution.held!.at,
    nextStep: execution.held!.nextStep,
  });
  const shown = await h.show(work.work_id);
  assert.deepEqual(shown.chain.phase, work.phase);
  const status = await h.status();
  assert.equal(status.slots.held, 1, 'the Slot stays occupied');
  assert.deepEqual(status.heldExecutions, [work.heldExecution]);
  assert.equal(h.doubles.calls('activate').length, 0, 'no Builder was activated');
  // A hold of an earlier controller is resolved by the boot reconciliation once the cessation is confirmed.
  h.unstick();
  await h.restart();
  await h.until(async () => (await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'reconciled by the restart');
  const after = await h.work();
  assert.deepEqual([after.execution!.state, after.execution!.slot.held], ['released', false]);
  assert.ok(after.impediments[0]!.nextStep.includes('REVALIDATE_UNEXPECTED_FAILURE'), after.impediments[0]!.nextStep);
});

const developer = { id: 501, login: 'operator-one', type: 'User' };
type Harness = Awaited<ReturnType<typeof harness>>;
/** The Work blocked by the unexpected failure of its revalidation after the confirmed cessation, and the reference of that block. */
async function blockedByRevalidation(h: Harness) {
  await h.until(async () => (await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'blocked after the confirmed cessation');
  const work = await h.work();
  return { work, reference: `request:${work.execution!.invocationId}:REVALIDATE_UNEXPECTED_FAILURE` };
}
const overrideOf = (h: Harness, work_id: string) => async (request_id: string, reference: string) => {
  const receipt = await h.accept({ request_id, operation: 'resume', work_id, override_blocked_recovery: reference, origin: 'local-cli' });
  return ['outcome' in receipt && receipt.outcome, 'reason' in receipt ? receipt.reason : null];
};
/**
 * A new Execution, started by the operational recovery, ran to its end, charged to one recovery unit (the blocked one never started).
 * `activations`: the Builder activations of the Work by then, the recovery's included.
 */
async function recovered(h: Harness, blockedExecutionId: string, activations = 1) {
  h.doubles.jumpCalendar(60000);
  await h.until(async () => h.doubles.calls('activate').length === activations && (await h.work()).execution?.end?.outcome === 'completed', 'recovery ran');
  const after = await h.work();
  assert.notEqual(after.execution!.executionId, blockedExecutionId);
  assert.deepEqual([after.execution!.charge!.kind, after.budget!.recoveries.consumed, after.pendingRecovery, after.impediments], ['recovery', 1, null, []]);
}

test('the block of an unexpected failure records its own reference and names the exact override, which opens ONE operational recovery', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'confirmed' });
  const { work, reference } = await blockedByRevalidation(h);
  const blocked = work.execution!.blockedRequest!;
  assert.deepEqual(
    [blocked.reference, blocked.code, blocked.cause, blocked.override],
    [reference, 'REVALIDATE_UNEXPECTED_FAILURE', 'unexpected-failure', null],
  );
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`factory resume ${work.work_id} --override-blocked-recovery ${reference} --request-id <id>`), impediment.nextStep);
  assert.ok(impediment.nextStep.includes(`factory cancel ${work.work_id}`), impediment.nextStep);
  assert.doesNotMatch(impediment.nextStep, /decide explicitly/);
  assert.equal(impediment.owner, 'developer');
  const override = overrideOf(h, work.work_id);
  assert.deepEqual(await override('held-other', `request:${work.execution!.invocationId}:REVALIDATE_OTHER`), ['not-applied', 'BLOCKED_REFERENCE_MISMATCH']);
  assert.deepEqual(await override('held-override', reference), ['accepted', null]);
  assert.deepEqual(await override('held-override', reference), ['accepted', null], 'the same request is the same decision');
  const accepted = await h.work();
  assert.deepEqual(
    [accepted.impediments.some(item => item.code === 'RECOVERY_BLOCKED'), accepted.execution!.blockedRequest!.override?.reference],
    [false, reference],
  );
  assert.equal(accepted.pendingRecovery?.reason, `operator-override:${reference}`);
  await recovered(h, work.execution!.executionId);
});

test('the Factory asks on the Ticket about the block of an unexpected failure: continue opens one operational recovery', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'confirmed' });
  const { work } = await blockedByRevalidation(h);
  const question = await stopQuestionOf(h, work.work_id);
  const posted = h.world.comments![3]!.find(item => item.body.includes(`software-factory:question:${question.questionId}`))!.body;
  assert.ok(posted.includes('REVALIDATE_UNEXPECTED_FAILURE'), posted);
  assert.doesNotMatch(posted, /the same failure as the Execution before it/);
  h.world.comments![3]!.push(comment(`/factory answer ${question.questionId} continue`, developer));
  await recovered(h, work.execution!.executionId);
});

test('end on the Question about the block of an unexpected failure cancels the Work', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'confirmed' });
  const { work } = await blockedByRevalidation(h);
  const question = await stopQuestionOf(h, work.work_id);
  h.world.comments![3]!.push(comment(`/factory answer ${question.questionId} end`, developer));
  await h.until(async () => (await h.work()).result === 'cancelled', 'cancelled by the answer');
  assert.equal(h.doubles.calls('activate').length, 0);
});

test('a Work an earlier version left blocked by an unexpected failure without a reference gains it, and its override is accepted', async t => {
  const h = await harness(t, { message: 'the revalidation exploded', cessation: 'confirmed' });
  const { work, reference } = await blockedByRevalidation(h);
  await h.halt();
  // As an earlier version stored it: the block without its reference, and the next step that named no command.
  const since = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!.since;
  await h.seed(work.work_id, record => {
    const { blockedRequest: _blocked, ...execution } = record.execution!;
    record.execution = execution;
    record.impediments = [recoveryImpediment('RECOVERY_BLOCKED', 'REVALIDATE_UNEXPECTED_FAILURE', since!)];
    record.questions = [];
  });
  await h.open();
  await h.until(async () => Boolean((await h.work()).execution?.blockedRequest), 'referenced by the next pass');
  const after = await h.work();
  assert.deepEqual([after.execution!.blockedRequest!.reference, after.execution!.blockedRequest!.cause], [reference, 'unexpected-failure']);
  const impediment = after.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`--override-blocked-recovery ${reference}`), impediment.nextStep);
  assert.equal(impediment.since, since, 'the block keeps its age');
  assert.deepEqual(await overrideOf(h, work.work_id)('held-earlier', reference), ['accepted', null]);
  await recovered(h, work.execution!.executionId);
});

/** The Question the Factory published on the Ticket about the Work's stop. */
async function stopQuestionOf(h: Harness, work_id: string) {
  await h.until(
    async () => (await h.show(work_id)).questions.some(question => question.stop && question.publication.state === 'published'),
    'stop question published',
  );
  return (await h.show(work_id)).questions.find(item => item.stop)!;
}

/**
 * The first Execution returned a failure the Factory recovers from by itself; the revalidation of that recovery's Execution fails. Released
 * without consumption, the blocked recovery Execution keeps its operational recovery pending.
 */
async function harnessInRecovery(t: Parameters<typeof harness>[0]) {
  return harness(t, {
    message: 'the revalidation exploded',
    cessation: 'confirmed',
    scripts: [{ kind: 'fail', code: 'WORKER_SECRET_SYNC_SCHEMA' }],
    failingBoot: 2,
  });
}
async function blockedInRecovery(h: Harness) {
  await h.until(async () => h.doubles.calls('activate').length === 1 && Boolean((await h.work()).pendingRecovery), 'automatic recovery requested');
  h.doubles.jumpCalendar(60000);
  const blocked = await blockedByRevalidation(h);
  const execution = blocked.work.execution!;
  assert.deepEqual(
    [execution.mode, execution.charge?.kind, execution.charge?.state, blocked.work.pendingRecovery?.reason],
    ['recovery', 'recovery', 'released', 'returned-failure:WORKER_SECRET_SYNC_SCHEMA'],
    'the recovery the blocked Execution was charged to stays pending',
  );
  return blocked;
}
const recoveryRequests = (work: Awaited<ReturnType<Harness['work']>>) => work.history.filter(item => item.event === 'recovery-requested').length;

test('the override of an unexpected failure in a recovery Execution reuses the recovery it kept pending, never a second one', async t => {
  const h = await harnessInRecovery(t);
  const { work, reference } = await blockedInRecovery(h);
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!;
  assert.ok(impediment.nextStep.includes(`--override-blocked-recovery ${reference}`), impediment.nextStep);
  assert.deepEqual(await overrideOf(h, work.work_id)('held-in-recovery', reference), ['accepted', null]);
  const accepted = await h.work();
  assert.deepEqual(
    [accepted.pendingRecovery?.reason, accepted.execution!.blockedRequest!.override?.recoveryRequest, recoveryRequests(accepted)],
    ['returned-failure:WORKER_SECRET_SYNC_SCHEMA', 'already-open', 1],
  );
  await recovered(h, work.execution!.executionId, 2);
  assert.equal(recoveryRequests(await h.work()), 1, 'one operational recovery');
});

test('a Work stored as #956 was (a recovery pending, an answered Question) gains the reference of its block and its override is accepted', async t => {
  const h = await harnessInRecovery(t);
  const { work, reference } = await blockedInRecovery(h);
  const asked = await stopQuestionOf(h, work.work_id);
  await h.halt();
  // As an earlier version stored it: the block without its reference, the recovery a `continue` on a timeout asked for, still pending, and
  // that Question, answered, among the Work's Questions.
  const since = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED')!.since!;
  await h.seed(work.work_id, async (record, question) => {
    const { blockedRequest: _blocked, ...execution } = record.execution!;
    record.execution = execution;
    record.impediments = [recoveryImpediment('RECOVERY_BLOCKED', 'REVALIDATE_UNEXPECTED_FAILURE', since)];
    record.pendingRecovery = { ...record.pendingRecovery!, reason: 'question-continue:EXECUTION_TIMEOUT' };
    const document = await question(asked.questionId);
    document.question = {
      ...document.question!,
      stop: { code: 'EXECUTION_TIMEOUT', decision: 'continue' },
      state: 'answered',
      answer: {
        text: 'continue',
        sha256: 'a'.repeat(64),
        acceptedAt: since,
        author: { kind: 'github', id: developer.id, login: developer.login },
        origin: { kind: 'github-comment', commentId: 1, url: 'https://github.com/acme/project/issues/3#issuecomment-1' },
      },
    };
  });
  await h.open();
  await h.until(async () => Boolean((await h.work()).execution?.blockedRequest), 'referenced by the next pass');
  assert.deepEqual(await overrideOf(h, work.work_id)('held-956', reference), ['accepted', null]);
  const accepted = await h.work();
  assert.deepEqual(
    [accepted.pendingRecovery?.reason, accepted.execution!.blockedRequest!.override?.recoveryRequest],
    ['question-continue:EXECUTION_TIMEOUT', 'already-open'],
  );
  await recovered(h, work.execution!.executionId, 2);
  assert.equal(recoveryRequests(await h.work()), 1, 'one operational recovery');
});

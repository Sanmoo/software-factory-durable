import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from './flow-storage.js';
import type { Control, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, type Activation, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Contact loss flow level: real Control + Pi Durable + temporary SQLite. Doubled: GitHub, the calendar of the waits, a Sandbox that
// declares NO persistent disk, Workers and credentials. In the boots that lose contact the guest workspace cannot be observed, so the
// check before the stop records the refusal whose cause makes the loss a Contact loss.
const main = 'b'.repeat(40);
const packageHeader = 'Factory substitute-session package (recovery after a LOSS)';
const contactCause = 'GATE_OBSERVATION_UNAVAILABLE (PRESERVATION_OBSERVATION_FAILED)';

async function harness(t: { after(fn: () => Promise<void>): void }, options: { recoveryLimit?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-contact-loss-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const refusals: { status: 'failure'; code: string; detail?: string }[] = [];
  const execution = executionDoubles(remote, queue, { prepareRefusal: () => refusals.shift() });
  let calendar = 0;
  const time = manualClock();
  const current = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: { ...execution.ports, calendar: { now: () => Date.now() + calendar } },
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [{ ...scope, ...(options.recoveryLimit === undefined ? {} : { recoveryLimit: options.recoveryLimit }) }],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = current.run(stop.signal);
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  const show = async (work_id: string) => (await current.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const until = (label: string, predicate: () => Promise<boolean> | boolean) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) {
          calendar += 60000;
          time.advance();
        }
        return false;
      },
      5,
    );
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) => until(label, async () => Boolean(predicate(await work())));
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const control: Control = current;
  const contactFail = (): Script => ({
    kind: 'implement',
    head: main,
    failure: 'WORKER_INTERRUPTED',
    during: () => void Object.assign(execution.guest, { head: null }),
  });
  return { remote, queue, refusals, execution, work, show, settle, until, activations, control, contactFail };
}

test('the incident path: the contact loss records its cause, waits 5 min without charging a recovery, and the substitute comes back without spending one', async t => {
  const h = await harness(t, { recoveryLimit: 0 });
  h.queue.push(h.contactFail(), { kind: 'hang', head: main });
  await h.settle('first boot ended', v => v?.execution?.end?.cessation === 'confirmed' && v.execution.slot.held === false);
  let work = (await h.work())!;
  const failed = work.execution!;
  assert.deepEqual([failed.end?.outcome, failed.end?.code], ['failure', 'WORKER_INTERRUPTED']);
  assert.deepEqual(
    work.bootLedger?.map(item => [item.boot, item.end, item.cause]),
    [[failed.dispatch.boot, 'loss', contactCause]],
  );
  const pending = work.pendingRecovery!;
  assert.deepEqual(
    [pending.kind, pending.reason, pending.waitSeconds, pending.attempt, work.queue.pending],
    ['contact-loss', `contact-loss:${contactCause}`, 300, 1, true],
  );
  assert.equal(Date.parse(pending.notBefore!) - Date.parse(pending.requestedAt), 300_000);
  const wait = work.history.find(item => item.event === 'boot-deferred' && item.detail?.includes('nothing charged'))!;
  assert.ok(
    wait && 'detail' in wait && wait.detail.includes(contactCause) && wait.detail.includes('300s') && wait.detail.includes(pending.notBefore!),
    JSON.stringify(work.history.slice(-8)),
  );
  assert.deepEqual([work.budget!.recoveries.consumed, work.impediments, work.history.some(item => item.event === 'recovery-requested')], [0, [], false]);
  // The wait is the Work's: nothing starts before it, and then the substitute returns with nothing charged, even with recoveries at zero.
  await h.settle('substitute started', v => v?.execution?.executionId !== failed.executionId && v?.execution?.state === 'started');
  work = (await h.work())!;
  assert.deepEqual(
    [work.execution!.charge?.kind, work.budget!.recoveries.consumed, work.impediments, work.pendingRecovery ?? null],
    ['contact-loss', 0, [], null],
  );
  assert.equal(work.execution!.interruption?.reason, 'OPERATIONAL_RECOVERY');
  assert.ok(h.activations().at(-1)!.prompt.includes(packageHeader), 'the substitute session resumes the lost work');
});

test('four Contact losses in a row block the Work with SANDBOX_CONTACT_LOST, publish the Question with the causes, and the resume clears the sequence', async t => {
  const h = await harness(t);
  h.queue.push(h.contactFail(), h.contactFail(), h.contactFail(), h.contactFail(), { kind: 'hang', head: main });
  const waits = [300, 900, 2700];
  for (let n = 1; n <= 4; n += 1) {
    await h.settle(
      `contact loss ${n} settled`,
      v => v?.bootLedger?.length === n && v?.execution?.end?.cessation === 'confirmed' && v.execution.slot.held === false,
    );
    const shown = (await h.work())!;
    assert.deepEqual(
      shown.bootLedger?.map(item => [item.end, item.cause]),
      Array.from({ length: n }, () => ['loss', contactCause]),
    );
    assert.equal(shown.budget!.recoveries.consumed, 0);
    if (n < 4) {
      assert.deepEqual([shown.pendingRecovery?.kind, shown.pendingRecovery?.waitSeconds, shown.queue.pending], ['contact-loss', waits[n - 1], true]);
      // The boot that replaces it may already have ended by the time it is looked at: the Execution changing is what shows the return.
      await h.settle(`boot ${n + 1} started`, v => v?.execution?.executionId !== shown.execution!.executionId);
      assert.equal((await h.work())!.execution!.charge?.kind, 'contact-loss');
    }
  }
  await h.settle('blocked', v => ['SANDBOX_CONTACT_LOST', 'QUESTION_PENDING'].every(code => v?.impediments.some(item => item.code === code)));
  let work = (await h.work())!;
  assert.deepEqual(
    [work.impediments.map(item => item.code), work.pendingRecovery ?? null, work.queue.pending],
    [['SANDBOX_CONTACT_LOST', 'QUESTION_PENDING'], null, false],
  );
  assert.equal(
    work.impediments.some(item => item.code === 'NO_PROGRESS_BETWEEN_BOOTS'),
    false,
  );
  const blocked = work.impediments.find(item => item.code === 'SANDBOX_CONTACT_LOST')!;
  assert.ok(
    blocked.nextStep.includes(`factory resume ${work.work_id} --request-id <id>`) &&
      blocked.nextStep.includes(contactCause) &&
      blocked.nextStep.includes('provider of the adapter') &&
      blocked.nextStep.includes('logs'),
    blocked.nextStep,
  );
  assert.ok(work.history.some(item => item.event === 'boot-contact-lost-blocked' && item.detail === work.bootLedger!.map(item => item.boot).join(',')));
  // The Factory asks on the Ticket: the Question lists the four causes and the way to try again.
  await h.until('question published', async () =>
    (await h.show(work.work_id)).questions.some(question => question.stop?.code === 'SANDBOX_CONTACT_LOST' && question.publication.state === 'published'),
  );
  const question = (await h.show(work.work_id)).questions.find(item => item.stop?.code === 'SANDBOX_CONTACT_LOST')!;
  assert.ok(
    question.content.question.includes('its last four boots lost contact with the Sandbox') &&
      question.content.question.includes(contactCause) &&
      question.content.question.includes('tries again in a new Execution (one operational recovery)'),
    question.content.question,
  );
  assert.ok(
    h.remote.comments?.[3]?.some(item => item.body.includes('last four boots lost contact with the Sandbox')),
    'the Question is on the Ticket',
  );
  // `factory resume` answers the block: the sequence is cleared and the Work returns through the queue.
  const receipt = await h.control.accept({ request_id: 'resume-contact-lost', operation: 'resume', work_id: work.work_id, origin: 'local-cli' });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  work = (await h.work())!;
  assert.deepEqual(
    [work.impediments.filter(item => item.code === 'SANDBOX_CONTACT_LOST').length, work.bootLedger, work.pendingRecovery?.reason, work.queue.pending],
    [0, [], 'operator-resume:SANDBOX_CONTACT_LOST', true],
  );
  assert.ok(work.history.some(item => item.event === 'resume-accepted' && item.detail?.includes('SANDBOX_CONTACT_LOST')));
  assert.equal((await h.show(work.work_id)).questions.find(item => item.questionId === question.questionId)!.state, 'withdrawn');
  const blockedExecution = work.execution!.executionId;
  await h.settle('returned', v => v?.execution?.executionId !== blockedExecution && v?.execution?.state === 'started');
  assert.equal((await h.work())!.budget!.recoveries.consumed, 1);
});

test('a boot refused after the wait of a Contact loss is an ordinary operational recovery: it spends the recovery budget and stops there', async t => {
  const h = await harness(t, { recoveryLimit: 2 });
  const refusal = { status: 'failure' as const, code: 'ENVIRONMENT_BASE_PREPARATION_FAILED', detail: 'guest preparation exit 1' };
  h.queue.push(h.contactFail(), { kind: 'hang', head: main });
  await h.settle('contact loss waits', v => v?.pendingRecovery?.kind === 'contact-loss' && v.execution?.slot.held === false);
  // The boot that follows the wait finds the Sandbox still unstable: every preparation is refused.
  h.refusals.push(...Array.from({ length: 10 }, () => refusal));
  await h.settle('recovery budget reached', v => v?.impediments.some(item => item.code === 'RECOVERY_LIMIT_REACHED'));
  const work = (await h.work())!;
  assert.deepEqual(
    [work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'), work.budget!.recoveries.consumed, work.pendingRecovery?.kind],
    [false, 2, undefined],
    'the refusals after the wait are charged one recovery each, never a free loop',
  );
  assert.equal(h.execution.calls.filter(call => call.kind === 'prepare').length, 4, 'the first boot, the boot after the wait and two charged attempts');
});

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openControl } from './flow-storage.js';
import type { AdapterExecutionPorts, Control, ControlStatus, ListView, RuntimeInventory, ShowView, WorkView } from '../../src/control/types.js';
import { requestRecovery } from '../../src/control/durable/control.js';
import { comment, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { readHost, recoveryDoubles, updateHost, type RecoveryScript, workerWritesSettled } from './recovery-doubles.js';
import { untilHolds } from '../runner/budget.js';
import type { WorkerSessionRef } from '../../src/workers/index.js';
import type { SdkError } from '../../src/contracts/index.js';

// Flow level (Q11), ticket 26: real Control + Pi Durable/SQLite + Records + the Workers receipt facet; doubled Sandbox host, Builder, credentials
// and GitHub. In-process owners (no crash): live recoverable failures, administrative stop and the boot inventory gate.

async function harness(
  t: { after(fn: () => Promise<void>): void },
  options: { issues?: number[]; capacity?: number; recoveryLimit?: number; repositoryId?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-recovery-flow-'));
  const remote: Remote = { pulls: {}, issues: (options.issues ?? [3]).map(number => remoteIssue(number)) };
  const github = githubDoubles(remote);
  let current:
    | {
        control: Control;
        stop: AbortController;
        running: Promise<{ kind: string }>;
        time: ReturnType<typeof manualClock>;
        doubles: ReturnType<typeof recoveryDoubles>;
      }
    | undefined;
  async function start(
    scripts: RecoveryScript[],
    inventory: 'empty' | RuntimeInventory = 'empty',
    extra: {
      observeStart?: boolean;
      observeSession?: boolean;
      leftSession?: WorkerSessionRef | null | 'hang';
      credentials?: Pick<AdapterExecutionPorts, 'builderCredential' | 'reviewerCredentials'>;
    } = {},
  ) {
    const doubles = recoveryDoubles(dir, scripts, { world: remote, capacity: options.capacity ?? 1, ...extra });
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: inventory,
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [{ ...scope, ...(options.recoveryLimit === undefined ? {} : { recoveryLimit: options.recoveryLimit }) }],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time, doubles };
    await time.sleeping();
    return current;
  }
  async function halt() {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      return current.running;
    }
    return null;
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    await halt();
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async (number = 3) =>
    ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === number) as WorkView;
  const until = async (predicate: () => Promise<boolean> | boolean, label: string) => {
    await untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  };
  const rounds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
    }
  };
  return { dir, remote, start, halt, work, until, rounds, current: () => current! };
}
const idle = (h: Awaited<ReturnType<typeof harness>>, count: number) =>
  h.until(async () => h.current().doubles.calls('activate').length === count && (await h.work()).execution?.slot.held === false, `${count} activations ended`);

test('AC6: a live transient failure returns as ONE recovery under its own counter after persisted waits of 5, 15 and 45 s; repeated events neither anticipate nor renew; exhaustion blocks', async t => {
  const h = await harness(t);
  const fail = { kind: 'fail' as const, code: 'WORKER_EXECUTION_UNCERTAIN' };
  await h.start([fail, fail, fail, fail]);
  await idle(h, 1);
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.outcome, work.pendingRecovery!.waitSeconds, work.pendingRecovery!.attempt, work.queue.pending],
    ['failure', 5, 0, true],
  );
  const deadline = work.pendingRecovery!.notBefore!;
  assert.ok(Date.parse(deadline) - Date.parse(work.pendingRecovery!.requestedAt) === 5000);
  // A repeated event: same pending recovery, same deadline, no second unit.
  assert.equal(await requestRecovery(h.current().control, work.work_id, 'repeated transient event'), 'already-open');
  await h.rounds(3);
  work = await h.work();
  assert.deepEqual([work.pendingRecovery!.notBefore, work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length], [deadline, 0, 1]);
  assert.ok(work.dispatch.reasons.includes('RECOVERY_BACKOFF') && work.history.some(item => item.event === 'recovery-wait-kept'));
  for (const [index, wait] of [
    [2, 15],
    [3, 45],
  ] as const) {
    h.current().doubles.jumpCalendar(60000);
    await idle(h, index);
    work = await h.work();
    assert.deepEqual([work.execution!.charge!.kind, work.budget!.recoveries.consumed, work.pendingRecovery!.waitSeconds], ['recovery', index - 1, wait]);
    assert.equal(work.execution!.interruption!.reason, 'OPERATIONAL_RECOVERY');
  }
  h.current().doubles.jumpCalendar(120000);
  await idle(h, 4);
  work = await h.work();
  assert.equal(work.budget!.recoveries.consumed, 3);
  assert.ok(
    work.impediments.some(item => item.code === 'RECOVERY_LIMIT_REACHED'),
    'exhaustion is visible at once; no automatic loop',
  );
  h.current().doubles.jumpCalendar(600000);
  await h.rounds(3);
  assert.equal(h.current().doubles.calls('activate').length, 4);
  // A restart neither resets the counters nor renews the budget.
  await h.halt();
  await h.start([]);
  await h.rounds(2);
  work = await h.work();
  assert.deepEqual([work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length], [3, 4]);
});

// Acceptance finding A9, part B: a returned failure that is not transient no longer waits for the operator by default.
test('A9 part B: a returned failure that is not transient gets ONE automatic substitute Execution, charged to the recoveries budget', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'fail', code: 'WORKER_SECRET_SYNC_SCHEMA' }, { kind: 'complete' }]);
  await idle(h, 1);
  let work = await h.work();
  assert.deepEqual(
    [
      work.execution!.end!.code,
      work.pendingRecovery!.reason,
      work.pendingRecovery!.waitSeconds,
      work.queue.pending,
      work.impediments,
      work.execution!.blockedRequest ?? null,
    ],
    ['WORKER_SECRET_SYNC_SCHEMA', 'returned-failure:WORKER_SECRET_SYNC_SCHEMA', 5, true, [], null],
  );
  assert.ok(
    work.history.some(item => item.event === 'recovery-requested' && 'detail' in item && item.detail!.startsWith('returned-failure:WORKER_SECRET_SYNC_SCHEMA')),
  );
  h.current().doubles.jumpCalendar(60000);
  await idle(h, 2);
  work = await h.work();
  assert.deepEqual(
    [
      work.execution!.interruption!.reason,
      work.execution!.interruption!.code,
      work.execution!.mode,
      work.execution!.charge!.kind,
      work.budget!.recoveries.consumed,
      work.execution!.end!.outcome,
      work.impediments,
    ],
    ['OPERATIONAL_RECOVERY', 'WORKER_SECRET_SYNC_SCHEMA', 'recovery', 'recovery', 1, 'completed', []],
  );
});

const developer = { id: 501, login: 'operator-one', type: 'User' };
/** The Work after the same returned failure ended its first Execution and the substitute: blocked, with the Factory's Question published. */
async function blockedTwice(h: Awaited<ReturnType<typeof harness>>) {
  await idle(h, 1);
  h.current().doubles.jumpCalendar(60000);
  await idle(h, 2);
  h.current().doubles.jumpCalendar(600000);
  await h.until(
    async () =>
      ((await h.current().control.inspect({ kind: 'show', work_id: (await h.work()).work_id })) as ShowView & { kind: 'work' }).questions.some(
        question => question.stop && question.publication.state === 'published',
      ),
    'stop question published',
  );
  const work = await h.work();
  const question = ((await h.current().control.inspect({ kind: 'show', work_id: work.work_id })) as ShowView & { kind: 'work' }).questions.find(
    item => item.stop,
  )!;
  return { work, question, posted: h.remote.comments![3]!.find(item => item.body.includes(`software-factory:question:${question.questionId}`))!.body };
}

test('the same returned failure twice is not retried by itself: the Factory asks on the Ticket, and continue tries again even with no recovery unit left', async t => {
  const h = await harness(t, { recoveryLimit: 1 });
  const fail = { kind: 'fail' as const, code: 'WORKER_SECRET_SYNC_SCHEMA' };
  await h.start([fail, fail, { kind: 'complete' }]);
  const { work, question, posted } = await blockedTwice(h);
  const reference = `request:${work.execution!.invocationId}:WORKER_SECRET_SYNC_SCHEMA`;
  assert.deepEqual(
    [work.pendingRecovery, work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length],
    [null, 1, 2],
    'one unit, never a third activation by itself',
  );
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['RECOVERY_BLOCKED', 'QUESTION_PENDING'],
  );
  assert.ok(work.impediments[0]!.nextStep.includes(`factory resume ${work.work_id} --override-blocked-recovery ${reference} --request-id <id>`));
  assert.ok(posted.includes('its Execution ended with WORKER_SECRET_SYNC_SCHEMA, the same failure as the Execution before it'), posted);
  // The published Question shows its own commands in the short form to copy.
  assert.ok(posted.includes(`/factory q${question.github!.ref.slice(2)}: continue`) && posted.includes(`/factory q${question.github!.ref.slice(2)}: end`));
  assert.doesNotMatch(posted, /factory (resume|cancel|grant)|decide explicitly/);
  // The recovery budget is used up: the same `continue` grants its initial limit again instead of asking a second Question.
  h.remote.comments![3]!.push(comment(`/factory answer ${question.questionId} continue`, developer));
  await h.until(
    async () => h.current().doubles.calls('activate').length === 3 && (await h.work()).execution?.end?.outcome === 'completed',
    'substitute completed',
  );
  const after = await h.work();
  assert.deepEqual(
    [after.execution!.interruption!.reason, after.budget!.recoveries.consumed, after.budget!.grants.map(grant => [grant.counter, grant.amount, grant.origin])],
    ['OPERATIONAL_RECOVERY', 2, [['recoveries', 1, 'github-comment']]],
  );
  assert.deepEqual(after.impediments, []);
});

test('a stop lifted by a CLI command withdraws its pending Question', async t => {
  const h = await harness(t);
  const fail = { kind: 'fail' as const, code: 'WORKER_SECRET_SYNC_SCHEMA' };
  await h.start([fail, fail, { kind: 'complete' }]);
  const { work, question } = await blockedTwice(h);
  const receipt = await h.current().control.accept({
    request_id: 'stop-override',
    operation: 'resume',
    work_id: work.work_id,
    override_blocked_recovery: `request:${work.execution!.invocationId}:WORKER_SECRET_SYNC_SCHEMA`,
    origin: 'local-cli',
  });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted');
  assert.equal(
    (await h.work()).impediments.some(item => item.code === 'QUESTION_PENDING'),
    false,
    'withdrawn with the command',
  );
  const view = (await h.current().control.inspect({ kind: 'show', work_id: work.work_id })) as ShowView & { kind: 'work' };
  assert.equal(view.questions.find(item => item.questionId === question.questionId)!.state, 'withdrawn');
  await h.halt();
});

test('A9 part B: with the recoveries budget exhausted the automatic recovery shows the limit impediment with its Question and nothing starts', async t => {
  const h = await harness(t, { recoveryLimit: 0 });
  await h.start([{ kind: 'fail', code: 'WORKER_SECRET_SYNC_SCHEMA' }, { kind: 'complete' }]);
  await idle(h, 1);
  h.current().doubles.jumpCalendar(600000);
  await h.rounds(3);
  const work = await h.work();
  assert.deepEqual(
    [work.impediments.map(item => item.code), work.pendingRecovery!.reason, work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length],
    [['RECOVERY_LIMIT_REACHED', 'QUESTION_PENDING'], 'returned-failure:WORKER_SECRET_SYNC_SCHEMA', 0, 1],
  );
});

test('AC6 / A9 part B exception: a returned configuration failure (drift/authorization/configuration) is never retried automatically; it blocks visibly and the operator override starts a substitute', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'fail', code: 'WORKER_SKILL_PACK_DRIFT' }, { kind: 'complete' }]);
  await idle(h, 1);
  h.current().doubles.jumpCalendar(600000);
  await h.rounds(3);
  let work = await h.work();
  assert.deepEqual([work.pendingRecovery, work.queue.pending, h.current().doubles.calls('activate').length], [null, false, 1], 'never retried automatically');
  // Never a limbo: the ending is a visible impediment that carries the failure code and the exact command of the next step.
  const reference = `request:${work.execution!.invocationId}:WORKER_SKILL_PACK_DRIFT`;
  const blocked = work.impediments.filter(item => item.code === 'RECOVERY_BLOCKED');
  assert.equal(blocked.length, 1);
  assert.ok(
    blocked[0]!.nextStep.includes('WORKER_SKILL_PACK_DRIFT') &&
      blocked[0]!.nextStep.includes(`factory resume ${work.work_id} --override-blocked-recovery ${reference} --request-id <id>`) &&
      blocked[0]!.nextStep.includes(`factory cancel ${work.work_id}`),
    blocked[0]!.nextStep,
  );
  assert.deepEqual(
    [
      work.execution!.blockedRequest!.reference,
      work.execution!.blockedRequest!.code,
      work.execution!.blockedRequest!.cause,
      work.execution!.blockedRequest!.override,
    ],
    [reference, 'WORKER_SKILL_PACK_DRIFT', 'returned-failure', null],
  );
  assert.ok(work.history.some(item => item.event === 'recovery-blocked' && 'detail' in item && item.detail === 'WORKER_SKILL_PACK_DRIFT'));
  const status = (await h.current().control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual(status.impediments, { works: 1, codes: { RECOVERY_BLOCKED: 1 } });
  // A plain resume lifts nothing; the existing explicit override opens ONE operational recovery, whose substitute Execution then runs.
  const accept = h.current().control.accept;
  const plain = await accept({ request_id: 'a9-plain', operation: 'resume', work_id: work.work_id, origin: 'local-cli' });
  assert.equal('reason' in plain && plain.reason, 'NOTHING_TO_RESUME');
  const receipt = await accept({
    request_id: 'a9-override',
    operation: 'resume',
    work_id: work.work_id,
    override_blocked_recovery: reference,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  work = await h.work();
  assert.deepEqual(
    [work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'), work.pendingRecovery!.reason, work.pendingRecovery!.waitSeconds, work.queue.pending],
    [false, `operator-override:${reference}`, 5, true],
  );
  h.current().doubles.jumpCalendar(60000);
  await idle(h, 2);
  work = await h.work();
  assert.deepEqual(
    [
      work.execution!.interruption!.reason,
      work.execution!.interruption!.code,
      work.execution!.charge!.kind,
      work.budget!.recoveries.consumed,
      work.execution!.end!.outcome,
    ],
    ['OPERATIONAL_RECOVERY', 'WORKER_SKILL_PACK_DRIFT', 'recovery', 1, 'completed'],
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
  );
});

test('a credential the Harness refused blocks the Work at once, consumes no recovery and names the login; the existing override continues it', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'fail', code: 'WORKER_CREDENTIAL_REFUSED' }, { kind: 'complete' }]);
  await idle(h, 1);
  h.current().doubles.jumpCalendar(600000);
  await h.rounds(3);
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.code, work.pendingRecovery, work.queue.pending, work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length],
    ['WORKER_CREDENTIAL_REFUSED', null, false, 0, 1],
    'never retried, and no recovery spent on it',
  );
  const reference = `request:${work.execution!.invocationId}:WORKER_CREDENTIAL_REFUSED`;
  const blocked = work.impediments.filter(item => item.code === 'RECOVERY_BLOCKED');
  assert.equal(blocked.length, 1);
  assert.ok(
    blocked[0]!.nextStep.includes('Claude Code credential of the Builder') &&
      blocked[0]!.nextStep.includes('`factory login --harness claude-code`') &&
      blocked[0]!.nextStep.includes(`factory resume ${work.work_id} --override-blocked-recovery ${reference} --request-id <id>`),
    blocked[0]!.nextStep,
  );
  // Once the operator fixed the credential, the existing override starts the substitute Execution.
  const receipt = await h.current().control.accept({
    request_id: 'cc-credential-override',
    operation: 'resume',
    work_id: work.work_id,
    override_blocked_recovery: reference,
    origin: 'local-cli',
  });
  assert.deepEqual(['outcome' in receipt && receipt.outcome, 'reason' in receipt && receipt.reason], ['accepted', null]);
  h.current().doubles.jumpCalendar(60000);
  await idle(h, 2);
  work = await h.work();
  assert.deepEqual([work.execution!.end!.outcome, work.impediments.some(item => item.code === 'RECOVERY_BLOCKED')], ['completed', false]);
});

for (const [code, fix] of [
  ['WORKER_CREDENTIAL_INVALID', '`factory login --harness claude-code`'],
  ['WORKER_HANDOFF_UNAVAILABLE', 'Inspect the Execution evidence'],
] as const)
  test(`#670: a worker refusal (${code}) blocks the Work at once, consumes no recovery and says what to fix`, async t => {
    const h = await harness(t);
    await h.start([{ kind: 'fail', code }, { kind: 'complete' }]);
    await idle(h, 1);
    h.current().doubles.jumpCalendar(600000);
    await h.rounds(3);
    const work = await h.work();
    assert.deepEqual(
      [work.execution!.end!.code, work.pendingRecovery, work.queue.pending, work.budget!.recoveries.consumed, h.current().doubles.calls('activate').length],
      [code, null, false, 0, 1],
    );
    // What `factory history` and `factory show` show: the end of the Execution and the block name the refusal.
    for (const event of ['execution-ended', 'recovery-blocked'])
      assert.ok(
        work.history.some(item => item.event === event && 'detail' in item && item.detail === code),
        event,
      );
    const shown = (await h.current().control.inspect({ kind: 'show', work_id: work.work_id })) as Extract<ShowView, { kind: 'work' }>;
    assert.deepEqual(
      shown.chain.executions.map(item => [item.outcome, item.code]),
      [['failure', code]],
    );
    const blocked = work.impediments.filter(item => item.code === 'RECOVERY_BLOCKED');
    assert.equal(blocked.length, 1);
    assert.ok(
      blocked[0]!.nextStep.includes(fix) &&
        blocked[0]!.nextStep.includes(`factory resume ${work.work_id} --override-blocked-recovery request:${work.execution!.invocationId}:${code}`),
      blocked[0]!.nextStep,
    );
  });

test('the Harness quota limit waits for its reset, charges nothing, holds every Builder of the credential and lets them return by themselves', async t => {
  const h = await harness(t, { issues: [3, 4] });
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const message = 'Usage limit reached';
  await h.start([
    {
      kind: 'fail',
      code: 'WORKER_HARNESS_QUOTA_LIMIT',
      cause: { kind: 'provider-refusal', status: 429, message },
      quotaResetsAt: resetsAt,
      usageQuery: { kind: 'exhausted', resetsAt },
    },
    { kind: 'complete', overage: true },
    { kind: 'complete' },
  ]);
  await idle(h, 1);
  h.current().doubles.jumpCalendar(3600_000);
  await h.rounds(3);
  let [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual(
    [first.execution!.end!.code, first.pendingRecovery, first.impediments, first.queue.pending, first.budget!.recoveries.consumed],
    ['WORKER_HARNESS_QUOTA_LIMIT', null, [], true, 0],
    'neither a recovery nor a Blocker',
  );
  assert.deepEqual(first.bootDeferral && [first.bootDeferral.code, first.bootDeferral.notBefore], ['WORKER_HARNESS_QUOTA_LIMIT', resetsAt]);
  const quotaWait = first.history.flatMap(item => (item.event === 'harness-quota-wait' ? [item.detail] : []))[0]!;
  assert.equal(
    quotaWait,
    `WORKER_HARNESS_QUOTA_LIMIT; the Harness quota of the Builder credential waits until ${resetsAt}; ` +
      `source usage-reset; provider status 429, message "Usage limit reached"; usage query medidor esgotado até ${resetsAt}; nothing charged`,
  );
  // The wait is the credential's: the other Work does not start either, and both say until when.
  assert.equal(h.current().doubles.calls('activate').length, 1, 'no Builder of the credential started');
  for (const work of [first, second]) {
    assert.ok(work.dispatch.reasons.includes('HARNESS_QUOTA_WAIT'), work.dispatch.reasons.join());
    assert.deepEqual(work.dispatch.quotaWait, { code: 'WORKER_HARNESS_QUOTA_LIMIT', until: resetsAt, credential: null });
  }
  // The reset came: both return by themselves, and the paid overage of the Execution that ran in it is recorded.
  h.current().doubles.jumpCalendar(3600_000);
  await h.until(
    async () => (await h.work(3)).execution?.end?.outcome === 'completed' && (await h.work(4)).execution?.end?.outcome === 'completed',
    'both done',
  );
  [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual([first.execution!.end!.outcome, second.execution!.end!.outcome], ['completed', 'completed']);
  assert.equal([first, second].filter(work => work.execution!.end!.overage).length, 1);
  // The interrupted Builder resumes its work as a recovery that charges nothing.
  assert.deepEqual(
    [first.execution!.mode, first.execution!.interruption?.code, first.budget!.recoveries.consumed],
    ['recovery', 'WORKER_HARNESS_QUOTA_LIMIT', 0],
  );
  assert.equal(first.dispatch.quotaWait, undefined);
});

test('a credit balance the Harness reports gone waits the fixed interval, charges nothing and holds every Builder of the credential', async t => {
  const h = await harness(t, { issues: [3, 4] });
  await h.start([{ kind: 'fail', code: 'WORKER_HARNESS_CREDITS_EXHAUSTED' }, { kind: 'complete' }, { kind: 'complete' }]);
  await idle(h, 1);
  await h.rounds(3);
  const [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual(
    [first.execution!.end!.code, first.pendingRecovery, first.impediments, first.queue.pending, first.budget!.recoveries.consumed],
    ['WORKER_HARNESS_CREDITS_EXHAUSTED', null, [], true, 0],
    'neither a recovery nor a Blocker',
  );
  assert.equal(first.bootDeferral?.code, 'WORKER_HARNESS_CREDITS_EXHAUSTED');
  assert.equal(first.bootDeferral?.waitSeconds, 3600, 'no reset to wait for: the fixed interval');
  const wait = first.history.flatMap(item => (item.event === 'harness-quota-wait' ? [item.detail] : []))[0]!;
  assert.match(
    wait,
    /^WORKER_HARNESS_CREDITS_EXHAUSTED; the credit balance of the Builder credential waits until \S+; source fixed-interval \(no reset given: fixed interval\); nothing charged$/,
  );
  assert.equal(h.current().doubles.calls('activate').length, 1, 'no Builder of the credential started');
  for (const work of [first, second]) {
    assert.ok(work.dispatch.reasons.includes('HARNESS_QUOTA_WAIT'), work.dispatch.reasons.join());
    assert.deepEqual(work.dispatch.quotaWait, { code: 'WORKER_HARNESS_CREDITS_EXHAUSTED', until: first.bootDeferral!.notBefore, credential: null });
  }
  // The interval passed: both return by themselves, with no recovery spent.
  h.current().doubles.jumpCalendar(3600_000 + 1000);
  await h.until(
    async () => (await h.work(3)).execution?.end?.outcome === 'completed' && (await h.work(4)).execution?.end?.outcome === 'completed',
    'both done',
  );
  assert.equal((await h.work(3)).budget!.recoveries.consumed, 0);
});

const rateCode = 'WORKER_HARNESS_RATE_LIMIT';
/** The rate waits of the Work, oldest first, as its history records them. */
const rateWaits = (work: WorkView) => work.history.flatMap(item => (item.event === 'harness-rate-wait' ? [{ at: item.at, detail: item.detail }] : []));

test("the provider's rate limit waits 60 s, charges nothing, holds every Builder of the credential and lets them return by themselves", async t => {
  const h = await harness(t, { issues: [3, 4] });
  const message = '[rate_limit_exceeded] Rate limit exceeded. Please retry after a brief wait.';
  await h.start([
    {
      kind: 'fail',
      code: rateCode,
      cause: { kind: 'provider-refusal', status: 429, message },
      usageQuery: { kind: 'not-exhausted' },
      sdkError: 'overloaded',
    },
    { kind: 'complete' },
    { kind: 'complete' },
  ]);
  await idle(h, 1);
  await h.rounds(3);
  let [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual(
    [first.execution!.end!.code, first.execution!.end!.quota, first.pendingRecovery, first.impediments, first.queue.pending, first.budget!.recoveries.consumed],
    [
      rateCode,
      { resetsAt: null, credential: null, streak: 0, usageQuery: { kind: 'not-exhausted' }, sdkError: 'overloaded', providerRefusal: { status: 429, message } },
      null,
      [],
      true,
      0,
    ],
    'neither a recovery nor a Blocker',
  );
  const deferral = first.bootDeferral!;
  assert.deepEqual([deferral.code, deferral.waitSeconds, Date.parse(deferral.notBefore) - Date.parse(deferral.requestedAt)], [rateCode, 60, 60_000]);
  assert.equal(rateWaits(first).length, 1);
  assert.match(
    rateWaits(first)[0]!.detail,
    new RegExp(
      `^WORKER_HARNESS_RATE_LIMIT; the provider's rate limit of the Builder credential waits until \\S+; ` +
        `source rate-backoff \\(60 s, rate limit 1 in a row; SDK error overloaded\\); provider status 429, message "\\[rate_limit_exceeded\\] Rate limit exceeded\\. ` +
        `Please retry after a brief wait\\."; usage query sem medidor esgotado; nothing charged$`,
    ),
  );
  // The wait is the credential's: the other Work does not start either, and both say until when and whose credential.
  assert.equal(h.current().doubles.calls('activate').length, 1, 'no Builder of the credential started');
  for (const work of [first, second]) {
    assert.ok(work.dispatch.reasons.includes('HARNESS_RATE_WAIT'), work.dispatch.reasons.join());
    assert.deepEqual(work.dispatch.quotaWait, { code: rateCode, until: deferral.notBefore, credential: null });
  }
  // The wait ended: both return by themselves, and the interrupted Builder resumes its work as a recovery that charges nothing.
  h.current().doubles.jumpCalendar(61_000);
  await h.until(
    async () => (await h.work(3)).execution?.end?.outcome === 'completed' && (await h.work(4)).execution?.end?.outcome === 'completed',
    'both done',
  );
  [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual([first.execution!.mode, first.execution!.interruption?.code, first.budget!.recoveries.consumed], ['recovery', rateCode, 0]);
  assert.equal(first.dispatch.quotaWait, undefined);
});

test('rate limits in a row of the credential wait 60, 120, 240, 480 and 960 s, then the fixed hour; an Execution ended without a 429 starts over', async t => {
  const h = await harness(t, { issues: [3, 4] });
  const fail = (sdkError?: SdkError) => ({ kind: 'fail' as const, code: rateCode, ...(sdkError ? { sdkError } : {}) });
  await h.start([fail('overloaded'), fail('rate_limit'), fail(), fail(), fail(), fail(), { kind: 'complete' }, fail(), { kind: 'complete' }]);
  // The waits of the credential, oldest first, whichever of its Works met them.
  const allWaits = async () => [...rateWaits(await h.work(3)), ...rateWaits(await h.work(4))].sort((a, b) => a.at.localeCompare(b.at));
  const waits = async () => (await allWaits()).map(item => Number(/\((\d+) s, rate limit/.exec(item.detail)?.[1]));
  for (let n = 1; n <= 6; n++) {
    await h.until(async () => (await waits()).length === n, `rate wait ${n}`);
    h.current().doubles.jumpCalendar((await waits()).at(-1)! * 1000 + 1000);
  }
  assert.deepEqual(await waits(), [60, 120, 240, 480, 960, 3600]);
  const recorded = await allWaits();
  const sources = recorded.map(item => /source (\S+)/.exec(item.detail)?.[1]);
  assert.deepEqual(sources, ['rate-backoff', 'rate-backoff', 'rate-backoff', 'rate-backoff', 'rate-backoff', 'fixed-interval']);
  assert.match(recorded[0]!.detail!, /\(60 s, rate limit 1 in a row; SDK error overloaded\)/);
  assert.match(recorded[1]!.detail!, /\(120 s, rate limit 2 in a row; SDK error rate_limit\)/);
  assert.doesNotMatch(recorded[2]!.detail!, /SDK error/);
  // The next Execution of the credential completes: the next rate limit waits the shortest wait again.
  await h.until(async () => (await waits()).length === 7, 'a rate limit after a completed Execution');
  assert.equal((await waits()).at(-1), 60);
  const [first, second] = [await h.work(3), await h.work(4)];
  assert.deepEqual([first.budget!.recoveries.consumed, second.budget!.recoveries.consumed], [0, 0], 'no wait charged a recovery');
});

test("the provider's Retry-After sets the wait of a quota or rate limit, before the reset the Harness gave, and is cut at 7 days", async t => {
  const resetsAt = new Date(Date.now() + 2 * 3600_000).toISOString();
  const cases: [string, number, number, RegExp][] = [
    [
      'WORKER_HARNESS_QUOTA_LIMIT',
      300,
      300,
      /^WORKER_HARNESS_QUOTA_LIMIT; the Harness quota of the Builder credential waits until \S+; source retry-after \(Retry-After: 300 s\); nothing charged$/,
    ],
    [
      rateCode,
      90,
      90,
      /^WORKER_HARNESS_RATE_LIMIT; the provider's rate limit of the Builder credential waits until \S+; source retry-after \(Retry-After: 90 s\); nothing charged$/,
    ],
    ['WORKER_HARNESS_QUOTA_LIMIT', 30 * 86400, 7 * 86400, /source retry-after \(Retry-After cut to 604800 s\); nothing charged$/],
  ];
  for (const [code, asked, waitSeconds, detail] of cases) {
    const h = await harness(t, { issues: [3] });
    await h.start([{ kind: 'fail', code, quotaResetsAt: resetsAt, retryAfterSeconds: asked }, { kind: 'complete' }]);
    await h.until(async () => (await h.work(3)).bootDeferral?.code === code, `${code} ${asked}`);
    const work = await h.work(3);
    const deferral = work.bootDeferral!;
    assert.deepEqual(
      [deferral.waitSeconds, Date.parse(deferral.notBefore) - Date.parse(deferral.requestedAt), work.budget!.recoveries.consumed],
      [waitSeconds, waitSeconds * 1000, 0],
      `${code} ${asked}`,
    );
    const waits = work.history.flatMap(item => (item.event === 'harness-quota-wait' || item.event === 'harness-rate-wait' ? [item.detail] : []));
    assert.equal(waits.length, 1);
    assert.match(waits[0]!, detail);
    await h.halt();
  }
});

test("a failed usage query stays in the wait's history with its reason, never as no meter exhausted", async t => {
  const h = await harness(t, { issues: [3] });
  const message = 'Usage limit reached';
  await h.start([
    {
      kind: 'fail',
      code: 'WORKER_HARNESS_QUOTA_LIMIT',
      cause: { kind: 'provider-refusal', status: 429, message },
      usageQuery: { kind: 'failed', reason: 'status 503' },
    },
    { kind: 'complete' },
  ]);
  await h.until(async () => (await h.work(3)).bootDeferral?.code === 'WORKER_HARNESS_QUOTA_LIMIT', 'quota wait');
  const work = await h.work(3);
  const detail = work.history.flatMap(item => (item.event === 'harness-quota-wait' ? [item.detail] : []))[0]!;
  assert.match(detail, /source fixed-interval \(no reset given: fixed interval\)/);
  assert.match(detail, /provider status 429, message "Usage limit reached"/);
  assert.match(detail, /usage query consulta falhou: status 503/);
  assert.doesNotMatch(detail, /sem medidor esgotado/);
  assert.match(detail, /nothing charged$/);
  await h.halt();
});

test('AC7: an administrative stop is clean only after confirmed cessation and persistence; it continues in a new Execution without a recovery charge', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }]);
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  assert.deepEqual(await h.halt(), { kind: 'clean' });
  const stopped = readHost(h.dir);
  assert.ok(
    Object.values(stopped.boots).every(state => state === 'stopped'),
    'the own boot ceased (host stop)',
  );
  await h.start([{ kind: 'complete' }]);
  let work = await h.work();
  await idle(h, 2);
  work = await h.work();
  const first = work.previousExecutions.at(-1)!;
  assert.deepEqual(
    [first.end!.outcome, first.end!.code, first.end!.cessation, first.slot.held, first.timing!.duration!.kind],
    ['stopped', 'ADMINISTRATIVE_STOP', 'confirmed', false, 'measured'],
  );
  assert.deepEqual(
    [work.execution!.interruption!.reason, work.execution!.charge!.kind, work.budget!.recoveries.consumed, work.pendingRecovery],
    ['ADMINISTRATIVE_STOP', 'none', 0, null],
  );
  assert.match(h.current().doubles.prompts.at(-1)!.prompt, /stopped administratively/);
});

// The session a stopped Builder left in its boot, as the Host finds it after the confirmed cessation.
const leftSession: WorkerSessionRef = {
  ref: 'r/boot-1/w-1/profile/sessions/s.jsonl',
  sessionId: 's-1',
  sha256: 'a'.repeat(64),
  bytes: 10,
  format: 'pi-session-jsonl-v3',
  profile: { sdkProfile: 'p', providerId: 'prov', modelId: 'm', skillPack: null, tools: ['bash'] },
};

test('a clean administrative stop records the session its Builder left; the continuation resumes it with the ADMINISTRATIVE_STOP reason', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }], 'empty', { leftSession });
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  const { work_id: workId, execution: stopped } = await h.work();
  assert.deepEqual(await h.halt(), { kind: 'clean' });
  assert.deepEqual(
    h
      .current()
      .doubles.calls('observe-left-session')
      .map(item => item.detail),
    [{ workId, boot: stopped!.dispatch.boot, executionId: stopped!.executionId, invocationId: stopped!.invocationId }],
  );
  await h.start([{ kind: 'complete' }], 'empty', { observeSession: true });
  await idle(h, 2);
  const work = await h.work();
  const first = work.previousExecutions.at(-1)!;
  assert.deepEqual([first.end!.code, first.end!.session], ['ADMINISTRATIVE_STOP', leftSession]);
  assert.deepEqual(
    [work.execution!.request.session?.mode, work.execution!.request.session?.previous, work.execution!.charge!.kind, work.budget!.recoveries.consumed],
    ['continue', leftSession, 'none', 0],
  );
  const prompt = h.current().doubles.prompts.at(-1)!.prompt;
  assert.match(prompt, /^continue\nFactory resumption of the SAME session/m);
  assert.match(prompt, /ADMINISTRATIVE_STOP:ADMINISTRATIVE_STOP/);
});

test('a forced administrative stop records the session too; the operational recovery resumes it and still charges one recovery', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }], 'empty', { leftSession });
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  updateHost(h.dir, state => {
    state.forced = true;
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });
  updateHost(h.dir, state => {
    state.forced = false;
  });
  await h.start([{ kind: 'complete' }], 'empty', { observeSession: true });
  const forcedEnd = (await h.work()).execution!.end!;
  assert.deepEqual([forcedEnd.code, forcedEnd.session], ['ADMINISTRATIVE_STOP_FORCED', leftSession]);
  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'recovered');
  const work = await h.work();
  assert.deepEqual(
    [work.execution!.request.session?.mode, work.execution!.interruption?.reason, work.execution!.charge!.kind, work.budget!.recoveries.consumed],
    ['continue', 'OPERATIONAL_RECOVERY', 'recovery', 1],
  );
  assert.match(h.current().doubles.prompts.at(-1)!.prompt, /^continue\n[\s\S]*OPERATIONAL_RECOVERY:ADMINISTRATIVE_STOP_FORCED/m);
});

test('a stop whose left session is not found, or whose lookup never answers, ends within its bound without a session: a new session', async t => {
  for (const found of [null, 'hang'] as const) {
    const h = await harness(t);
    await h.start([{ kind: 'hang' }], 'empty', { leftSession: found });
    await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
    assert.deepEqual(await h.halt(), { kind: 'clean' }, String(found));
    await h.start([{ kind: 'complete' }], 'empty', { observeSession: true });
    await idle(h, 2);
    const work = await h.work();
    assert.equal(work.previousExecutions.at(-1)!.end!.session ?? null, null);
    assert.deepEqual([work.execution!.request.session?.mode, work.execution!.request.session?.reason], ['replace', 'SESSION_NOT_RECORDED'], String(found));
  }
});

test('AC7: a stop whose cessation is unconfirmed is `uncertain`, never clean; the next boot treats it as an interruption (failure treatment, recovery charge)', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }]);
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  const boot = (await h.work()).execution!.dispatch.boot!;
  updateHost(h.dir, state => {
    state.stuck.push(boot);
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });
  // Later the unit does stop (operator/host); the next boot reconciles the interruption.
  updateHost(h.dir, state => {
    state.stuck = [];
  });
  await h.start([{ kind: 'complete' }]);
  const work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.outcome, work.execution!.end!.code, work.execution!.recovery!.at(-1)!.decision, work.pendingRecovery!.waitSeconds],
    ['failure', 'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED', 'operational-recovery', 5],
  );
});

test('a start that cannot be established after a restart counts its reservation as spent and the Work resumes by itself in one recovery', async t => {
  const h = await harness(t);
  // The uncertain Execution is itself a recovery: its reserved unit is the one that counts as spent.
  await h.start([{ kind: 'fail', code: 'WORKER_EXECUTION_UNCERTAIN' }, { kind: 'no-receipt' }]);
  await idle(h, 1);
  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => (await h.work()).execution?.dispatch.phase === 'activation-requested', 'recovery activation requested');
  const uncertain = (await h.work()).execution!;
  assert.deepEqual([uncertain.charge!.kind, uncertain.charge!.state], ['recovery', 'reserved']);
  updateHost(h.dir, state => {
    state.stuck.push(uncertain.dispatch.boot!);
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });
  updateHost(h.dir, state => {
    state.stuck = [];
  });
  // The next owner cannot read start receipts: whether the interrupted Execution started stays uncertain.
  await h.start([{ kind: 'complete' }], 'empty', { observeStart: false });
  const settled = async () => {
    const value = await h.work();
    return { work: value, execution: [value.execution!, ...value.previousExecutions].find(item => item.executionId === uncertain.executionId)! };
  };
  await h.until(async () => Boolean((await settled()).execution.end), 'uncertain Execution settled');
  let { work, execution } = await settled();
  assert.deepEqual(
    [execution.end!.code, execution.recovery!.at(-1)!.start.kind, execution.charge!.state, work.budget!.recoveries.consumed],
    ['START_RECEIPT_OBSERVATION_NOT_COMPOSED', 'uncertain', 'consumed', 1],
  );
  assert.ok(
    work.history.some(item => item.event === 'internal-loss-recovered' && item.detail === 'RECOVERY_START_UNCERTAIN'),
    'no block waits for anyone',
  );
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_START_UNCERTAIN'),
    false,
  );
  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => (await h.work()).execution?.end?.outcome === 'completed', 'resumed');
  ({ work, execution } = await settled());
  assert.deepEqual(
    [work.execution!.interruption, work.execution!.charge!.kind, work.budget!.recoveries.consumed],
    [{ previousExecutionId: execution.executionId, reason: 'OPERATIONAL_RECOVERY', code: 'START_RECEIPT_OBSERVATION_NOT_COMPOSED' }, 'recovery', 2],
  );
});

test('AC7: an administrative stop while the start receipt is awaited consults the receipt facet: a discovered start ends as a stopped continuation', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'lose-notification' }]);
  await h.until(() => h.current().doubles.calls('receipt').length === 1, 'receipt written');
  assert.deepEqual(await h.halt(), { kind: 'clean' });
  await h.start([{ kind: 'complete' }]);
  await idle(h, 2);
  const work = await h.work();
  const stopped = work.previousExecutions.at(-1)!;
  assert.deepEqual(
    [stopped.start !== null, stopped.end!.outcome, stopped.recovery![0]!.trigger, stopped.recovery![0]!.start.kind, stopped.charge!.state],
    [true, 'stopped', 'administrative-stop', 'confirmed', 'none'],
  );
  assert.deepEqual(
    [work.execution!.interruption!.reason, work.budget!.recoveries.consumed],
    ['ADMINISTRATIVE_STOP', 0],
    'continuation without recovery charge',
  );
});

test('AC1/AC5: the listed host inventory gates dispatch — unknown resources keep it closed; a Git cache in preparation blocks only its repository', async t => {
  const h = await harness(t);
  const base: RuntimeInventory = { kind: 'listed', observedAt: new Date().toISOString(), environments: [], cache: [], unknown: [] };
  let { control } = await h.start([], { ...base, unknown: ['run/stale-socket'], environments: [{ environment: `env-${'9'.repeat(64)}`, workId: null }] });
  let status = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.dispatch, status.dispatchReason], ['closed', 'RECONCILIATION_REQUIRED']);
  assert.deepEqual(status.recovery!.global, [`UNKNOWN_RESOURCE:environment:env-${'9'.repeat(64)}`, 'UNKNOWN_RESOURCE:run/stale-socket']);
  await h.rounds(2);
  assert.equal(h.current().doubles.calls('prepare').length, 0, 'nothing dispatched while unknown resources exist');
  await h.halt();
  ({ control } = await h.start([], {
    ...base,
    cache: [
      { repositoryId: 3, state: 'preparing' },
      { repositoryId: 99, state: 'preparing' },
    ],
  }));
  status = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.dispatch, status.recovery!.cachePreparing], ['open', [3, 99]]);
  await h.rounds(2);
  const work = await h.work();
  assert.ok(work.dispatch.reasons.includes('CACHE_RECONCILIATION_REQUIRED'));
  assert.equal(h.current().doubles.calls('prepare').length, 0);
  await h.halt();
  // An own environment of a Work that is settled is observed; a survivor without an Execution is stopped, never adopted.
  await h.start([{ kind: 'complete' }]);
  await idle(h, 1);
  const { work_id, execution } = await h.work();
  const environment = execution!.dispatch.environment!;
  const survivor = 'boot-00000000-0000-4000-8000-000000000026';
  updateHost(h.dir, state => {
    state.boots[survivor] = 'active';
    state.current[environment] = survivor;
  });
  await h.halt();
  ({ control } = await h.start([], { ...base, environments: [{ environment, workId: work_id }] }));
  status = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.dispatch, readHost(h.dir).boots[survivor]], ['open', 'stopped']);
});

test('review MED2: settling an ended Execution reuses ticket 11 — a completed Execution whose stop was unconfirmed requeues for a scope update accepted meanwhile', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }, { kind: 'complete' }]);
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  const work_id = (await h.work()).work_id;
  const receipt = await h
    .current()
    .control.accept({ request_id: 'scope-26', operation: 'update-scope', work_id, reason: 'Also expose the port in the README file', origin: 'local-cli' });
  assert.equal((receipt as { outcome: string }).outcome, 'deferred');
  const boot = (await h.work()).execution!.dispatch.boot!;
  updateHost(h.dir, state => {
    state.stuck.push(boot);
  });
  h.current().doubles.finish(0);
  await h.until(async () => (await h.work()).execution?.state === 'ended', 'ended with unconfirmed cessation');
  let work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.outcome, work.execution!.end!.cessation, work.execution!.slot.held, work.queue.pending],
    ['completed', 'unconfirmed', true, false],
  );
  await h.halt();
  updateHost(h.dir, state => {
    state.stuck = [];
  });
  await h.start([{ kind: 'complete' }]);
  await idle(h, 2);
  work = await h.work();
  const settled = work.previousExecutions.at(-1)!;
  assert.deepEqual([settled.end!.cessation, settled.recovery![0]!.decision], ['confirmed', 'settled']);
  assert.equal(work.execution!.request.resume?.reason, 'SCOPE_UPDATED', 'the pending authorized scope change resumes the Work through its queue position');
});

test('review LOW: a FORCED termination at an administrative stop is not clean — failure treatment (one operational recovery)', async t => {
  const h = await harness(t);
  await h.start([{ kind: 'hang' }]);
  await h.until(async () => (await h.work()).execution?.state === 'started', 'started');
  updateHost(h.dir, state => {
    state.forced = true;
  });
  assert.deepEqual(await h.halt(), { kind: 'uncertain' });
  updateHost(h.dir, state => {
    state.forced = false;
  });
  await h.start([]);
  const work = await h.work();
  assert.deepEqual(
    [work.execution!.end!.outcome, work.execution!.end!.code, work.execution!.slot.held, work.pendingRecovery!.waitSeconds],
    ['failure', 'ADMINISTRATIVE_STOP_FORCED', false, 5],
  );
});

test('ticket 53: the continuation after an administrative stop carries the state summary with every answered Question of the Work', async t => {
  const h = await harness(t);
  const questionId = '0b9c6a52-3d3e-4c8f-9a51-000000000533';
  await h.start([{ kind: 'ask', questionId, question: 'May the tests use the seams the Ticket names?' }, { kind: 'hang' }]);
  await idle(h, 1);
  await h.current().control.accept({
    request_id: 'answer-53-stop',
    operation: 'answer',
    question_id: questionId,
    text: 'Yes, those seams are approved.',
    origin: 'local-cli',
  });
  await h.until(async () => h.current().doubles.calls('activate').length === 2 && (await h.work()).execution?.state === 'started', 'second started');
  assert.deepEqual(await h.halt(), { kind: 'clean' });
  await h.start([{ kind: 'complete' }]);
  await idle(h, 3); // the activation log of the host double spans both controller runs
  const work = await h.work();
  assert.equal(work.execution!.interruption!.reason, 'ADMINISTRATIVE_STOP');
  const prompt = h.current().doubles.prompts.at(-1)!.prompt;
  assert.match(prompt, /stopped administratively/);
  assert.match(prompt, /Factory state summary/);
  assert.match(prompt, /answered-questions \(already answered: do NOT ask them again; use these answers\)/);
  assert.match(
    prompt,
    new RegExp(
      `Question ${questionId}:\\n\`\`\`\\nMay the tests use the seams the Ticket names\\?\\n\`\`\`\\n    Answer:\\n\`\`\`\\nYes, those seams are approved\\.`,
    ),
  );
});

const quotaCode = 'WORKER_HARNESS_QUOTA_LIMIT';
const credentialWaitsOf = async (h: Awaited<ReturnType<typeof harness>>) =>
  ((await h.current().control.inspect({ kind: 'status' })) as ControlStatus).credentialWaits?.map(item => [item.credential, item.state, item.until]) ?? [];

test('the waits of two credentials outlive the Work that met them, a restart and its cancellation; at the first deadline only that credential returns', async t => {
  const h = await harness(t, { issues: [3] });
  const [a, b] = [{ builderCredential: 'credentials/a.json' }, { builderCredential: 'credentials/b.json' }];
  const aUntil = new Date(Date.now() + 2 * 3600_000).toISOString();
  const bUntil = new Date(Date.now() + 3 * 3600_000).toISOString();
  const activations = () => h.current().doubles.calls('activate').length;
  const fails = (resetsAt: string) => ({ kind: 'fail' as const, code: quotaCode, quotaResetsAt: resetsAt });
  // The Work of ticket 3 exhausts A until the second hour.
  await h.start([fails(aUntil)], 'empty', { credentials: a });
  await h.until(async () => activations() === 1 && (await h.work(3)).execution?.slot.held === false, 'A exhausted by the Work of ticket 3');
  assert.deepEqual(await credentialWaitsOf(h), [['credentials/a.json', 'exhausted', aUntil]]);
  // The Work that met the failure is cancelled: the wait of its credential is not its own.
  const origin = (await h.work(3)).work_id;
  const cancelled = await h.current().control.accept({ request_id: 'cancel-origin', operation: 'cancel', work_id: origin, origin: 'local-cli' });
  assert.equal('outcome' in cancelled && cancelled.outcome, 'accepted');
  await h.until(async () => (await h.work(3)).result === 'cancelled', 'the origin Work cancelled');
  await h.halt();
  // Another controller run, whose Builder uses B, exhausts B until the third hour; A is still waiting.
  h.remote.issues.push(remoteIssue(4));
  await h.start([fails(bUntil)], 'empty', { credentials: b });
  await h.until(async () => activations() === 2 && (await h.work(4)).execution?.slot.held === false, 'B exhausted by the Work of ticket 4');
  assert.deepEqual(await credentialWaitsOf(h), [
    ['credentials/a.json', 'exhausted', aUntil],
    ['credentials/b.json', 'exhausted', bUntil],
  ]);
  await h.halt();
  // The controller restarts at 1h30 with the Builder on A: both waits are still there, and the other request does not try A twice.
  h.current().doubles.jumpCalendar(90 * 60_000);
  h.remote.issues.push(remoteIssue(5));
  await h.start([{ kind: 'complete' }, { kind: 'complete' }], 'empty', { credentials: a });
  await h.until(async () => (await h.work(5)).dispatch.reasons.includes('HARNESS_QUOTA_WAIT'), 'the request of ticket 5 held by A');
  assert.deepEqual(await credentialWaitsOf(h), [
    ['credentials/a.json', 'exhausted', aUntil],
    ['credentials/b.json', 'exhausted', bUntil],
  ]);
  assert.deepEqual((await h.work(5)).dispatch.quotaWait, { code: quotaCode, until: aUntil, credential: 'credentials/a.json' });
  await h.rounds(3);
  assert.equal(activations(), 2, 'A is not tried before its deadline');
  // At the deadline of A, only A returns: the Work that B stopped resumes on A before the request of ticket 5, and B still waits.
  h.current().doubles.jumpCalendar(31 * 60_000);
  await h.until(
    async () => (await h.work(4)).execution?.end?.outcome === 'completed' && (await h.work(5)).execution?.end?.outcome === 'completed',
    'the Works of tickets 4 and 5 on A',
  );
  assert.equal(activations(), 4);
  assert.deepEqual(await credentialWaitsOf(h), [['credentials/b.json', 'exhausted', bUntil]]);
  await h.halt();
  // A Builder on B waits for its own deadline, and starts when it ends.
  h.remote.issues.push(remoteIssue(6));
  await h.start([{ kind: 'complete' }], 'empty', { credentials: b });
  await h.until(async () => (await h.work(6)).dispatch.reasons.includes('HARNESS_QUOTA_WAIT'), 'the request of ticket 6 held by B');
  await h.rounds(3);
  assert.equal(activations(), 4, 'B is not tried before its deadline');
  h.current().doubles.jumpCalendar(3600_000);
  await h.until(async () => (await h.work(6)).execution?.end?.outcome === 'completed', 'the request of ticket 6 on B');
  assert.deepEqual(await credentialWaitsOf(h), []);
});

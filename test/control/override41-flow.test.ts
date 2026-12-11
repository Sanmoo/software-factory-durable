import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { untilHolds } from '../runner/budget.js';
import { openStore } from '../../src/control/durable/store.js';
import { works } from '../../src/control/durable/work-record.js';
import type { ExecutionView } from '../../src/control/types.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlInput, HistoryView, Impediment, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, updateHost, type RecoveryScript, workerWritesSettled } from './recovery-doubles.js';
import { blockedRequestImpediment } from '../../src/control/rules/recovery.js';

// Flow level: real Control + Pi Durable/SQLite + REAL Records (question facet) with the file-backed host double (same harness as
// effects27-flow). The first owner is interrupted after the Builder preserved a PARTIAL ask_user record; the next boot finds the request lost
// and the Factory continues without it by itself. Doubled: Sandbox host, Builder, credentials, GitHub. Not evidence of a VM, worker, model or GitHub.
const qid = '0b9c6a52-3d3e-4c8f-9a51-000000000041';
const blockedScript: RecoveryScript = { kind: 'ask-preserved', questionId: qid, question: 'Which port should the lost request use?', partial: true };

async function harness(t: { after(fn: () => Promise<void>): void }, options: { recoveryLimit?: number } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-override41-flow-'));
  const world: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(world);
  let current:
    | {
        control: Control;
        stop: AbortController;
        running: Promise<{ kind: string }>;
        time: ReturnType<typeof manualClock>;
        doubles: ReturnType<typeof recoveryDoubles>;
      }
    | undefined;
  async function start(scripts: RecoveryScript[]) {
    const doubles = recoveryDoubles(dir, scripts, { world });
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [{ ...scope, recoveryLimit: options.recoveryLimit }],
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
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === 3) as WorkView;
  const show = async (work_id: string) => (await current!.control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  // Bounded by the runner budget (ticket 40), never a counted loop.
  const until = (predicate: () => Promise<boolean> | boolean, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  /** Builder preserves a partial request, the owner stops with cessation unconfirmed; the next owner reconciles the lost request. */
  async function lost() {
    await start([blockedScript]);
    await until(
      async () => (await work())?.execution?.state === 'started' && current!.doubles.calls('question-preserved').length === 1,
      'partial request preserved',
    );
    const boot = (await work()).execution!.dispatch.boot!;
    updateHost(dir, state => {
      state.stuck.push(boot);
    });
    assert.deepEqual(await halt(), { kind: 'uncertain' });
    updateHost(dir, state => {
      state.stuck = [];
    });
    await start([]);
    return await work();
  }
  const accept = (input: ControlInput) => current!.control.accept(input);
  const override = (work_id: string, reference: string, request_id: string) =>
    accept({ request_id, operation: 'resume', work_id, override_blocked_recovery: reference, origin: 'local-cli' });
  /** With the owner stopped: edits the stored Execution exactly as a later reconciliation/upgrade could have left it (new objects, never in place). */
  async function seed(work_id: string, change: (execution: ExecutionView) => ExecutionView, block?: Impediment) {
    const store = await openStore(join(dir, 'control.sqlite'));
    await store.session.commit(async tx => {
      const record = (await tx.doc(works, work_id, null)).work!;
      record.execution = change(record.execution!);
      if (block) Object.assign(record, { impediments: [...record.impediments, block], pendingRecovery: null });
    }, BACKGROUND_CONTEXT);
    await store.close();
  }
  return { dir, start, halt, work, show, until, lost, accept, override, seed, current: () => current! };
}

test('a lost Builder request is never invented: the Factory continues without it in one operational recovery, and the override has nothing to do', async t => {
  const h = await harness(t);
  const work = await h.lost();
  const blocked = work.execution!.blockedRequest!;
  assert.equal(blocked.reference, `request:${work.execution!.invocationId}:QUESTION_RECORD_INCOMPLETE`);
  assert.equal(
    work.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
    false,
    'no block waits for anyone',
  );
  assert.deepEqual(
    [blocked.override!.operator, blocked.override!.reference, work.pendingRecovery!.waitSeconds, work.pendingRecovery!.reason, work.queue.pending],
    [{ kind: 'factory' }, blocked.reference, 5, 'self-recovery:RECOVERY_BLOCKED,TIMEOUT_OVERRUN_NOT_EXCLUDED', true],
  );
  assert.deepEqual(
    work.history.filter(item => item.event === 'internal-loss-recovered').map(item => ('detail' in item ? item.detail : null)),
    ['RECOVERY_BLOCKED,TIMEOUT_OVERRUN_NOT_EXCLUDED'],
  );
  assert.equal(work.questions.length, 0, 'nothing of the lost request is invented');

  // The operator's command still exists; without its object it has nothing to do.
  const again = await h.override(work.work_id, blocked.reference, 'o41-again');
  assert.deepEqual(['outcome' in again && again.outcome, 'reason' in again && again.reason], ['already-satisfied', 'BLOCKED_RECOVERY_ALREADY_OVERRIDDEN']);
  const other = await h.override(work.work_id, `request:${work.execution!.invocationId}:QUESTION_RECORD_MULTIPLE`, 'o41-other');
  assert.deepEqual(['outcome' in other && other.outcome, 'reason' in other && other.reason], ['not-applied', 'RECOVERY_NOT_BLOCKED']);
  assert.equal(h.current().doubles.calls('activate').length, 1, 'the persisted wait still runs');

  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => h.current().doubles.calls('activate').length === 2 && (await h.work()).execution?.end?.outcome === 'completed', 'recovery ran');
  const after = await h.work();
  assert.deepEqual(
    [after.execution!.interruption, after.execution!.charge!.kind, after.budget!.recoveries.consumed, after.pendingRecovery],
    [{ previousExecutionId: work.execution!.executionId, reason: 'OPERATIONAL_RECOVERY', code: 'QUESTION_RECORD_INCOMPLETE' }, 'recovery', 1, null],
  );
  const prompt = h.current().doubles.prompts.at(-1)!.prompt;
  assert.ok(
    prompt.includes('OPERATIONAL_RECOVERY:QUESTION_RECORD_INCOMPLETE') && !prompt.includes('Which port'),
    'the recovery instruction never carries the lost request',
  );
  assert.equal(after.questions.length, 0);
});

test('with the recoveries budget exhausted the lost request shows the usual impediment and nothing starts until an explicit grant', async t => {
  const h = await harness(t, { recoveryLimit: 0 });
  const work = await h.lost();
  assert.deepEqual(
    [work.impediments.some(item => item.code === 'RECOVERY_LIMIT_REACHED'), work.impediments.some(item => item.code === 'RECOVERY_BLOCKED')],
    [true, false],
    'the recovery budget block, not a recovery block',
  );
  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => (await h.work()).dispatch.reasons.includes('RECOVERY_LIMIT_REACHED'), 'held by exhaustion');
  assert.equal(h.current().doubles.calls('activate').length, 1, 'no implicit retry');
  const grant = await h.accept({ request_id: 'o41-grant', operation: 'grant', work_id: work.work_id, counter: 'recoveries', amount: 1, origin: 'local-cli' });
  assert.equal('outcome' in grant && grant.outcome, 'accepted');
  await h.until(
    async () => h.current().doubles.calls('activate').length === 2 && (await h.work()).execution?.end?.outcome === 'completed',
    'recovery after the grant',
  );
  const after = await h.work();
  assert.deepEqual([after.budget!.recoveries.consumed, after.execution!.charge!.kind], [1, 'recovery']);
});

test('settling again an Execution the Factory continued without its lost request never blocks it; its pending recovery proceeds', async t => {
  const h = await harness(t);
  const work = await h.lost();
  await h.halt();
  // The stored end lost its confirmed cessation: the next boot reconciles this Execution again.
  await h.seed(work.work_id, execution => ({ ...execution, end: { ...execution.end!, cessation: 'unconfirmed' } }));
  await h.start([]);
  let after = await h.work();
  assert.deepEqual(
    [
      after.execution!.recovery!.at(-1)!.decision,
      after.execution!.blockedRequest!.override!.operator,
      after.impediments.some(item => item.code === 'RECOVERY_BLOCKED'),
      after.history.filter(item => item.event === 'internal-loss-recovered').length,
    ],
    ['operational-recovery', { kind: 'factory' }, false, 1],
  );
  assert.ok(after.pendingRecovery, 'the recovery the Factory opened is kept');
  h.current().doubles.jumpCalendar(60000);
  await h.until(async () => h.current().doubles.calls('activate').length === 2 && (await h.work()).execution?.end?.outcome === 'completed', 'recovery ran');
  after = await h.work();
  assert.deepEqual([after.budget!.recoveries.consumed, after.execution!.interruption!.reason], [1, 'OPERATIONAL_RECOVERY']);
});

test('a Work an earlier version left blocked by its lost request is recovered in the next pass', async t => {
  const h = await harness(t);
  const work = await h.lost();
  await h.halt();
  // As an earlier version stored it: the block, no decision on the lost request, no recovery pending.
  const blocked = blockedRequestImpediment(work.work_id, work.execution!.blockedRequest!.reference, 'QUESTION_RECORD_INCOMPLETE', new Date().toISOString());
  await h.seed(work.work_id, execution => ({ ...execution, blockedRequest: { ...execution.blockedRequest!, override: null } }), blocked);
  await h.start([]);
  await h.until(async () => !(await h.work()).impediments.some(item => item.code === 'RECOVERY_BLOCKED'), 'block lifted');
  const after = await h.work();
  assert.deepEqual(
    [
      after.execution!.blockedRequest!.override!.operator,
      after.pendingRecovery?.reason,
      after.history.filter(item => item.event === 'internal-loss-recovered').length,
    ],
    [{ kind: 'factory' }, 'self-recovery:RECOVERY_BLOCKED', 2],
  );
});

test("`show` chain and `history --execution` show the lost request and the Factory's decision to continue without it", async t => {
  const h = await harness(t);
  const work = await h.lost();
  const executionId = work.execution!.executionId;
  const reference = work.execution!.blockedRequest!.reference;
  const chained = (await h.show(work.work_id)).chain.executions.find(item => item.executionId === executionId)!;
  assert.deepEqual(
    [chained.blockedRequest!.reference, chained.blockedRequest!.code, chained.blockedRequest!.state, chained.blockedRequest!.override!.operator],
    [reference, 'QUESTION_RECORD_INCOMPLETE', 'overridden', { kind: 'factory' }],
  );
  const history = (await h.current().control.inspect({ kind: 'history', work_id: work.work_id, execution: executionId, limit: 200 })) as HistoryView;
  const decided = history.entries.filter(item => item.entry.event === 'internal-loss-recovered');
  assert.equal(decided.length, 1, "the decision is in the Execution's correlated history");
  assert.deepEqual([decided[0]!.executionId, decided[0]!.entry.origin], [executionId, 'controller-recovery']);
});

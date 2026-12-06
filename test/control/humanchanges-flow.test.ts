import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlReceipt, ExecutionView, ListView, QuestionView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { untilHolds } from '../runner/budget.js';
import { app, executionDoubles, humanPush, leasedPublish, type Activation, type Script } from './publication-doubles.js';

// Flow level (S) of ticket 21: real Control + Pi Durable + temporary SQLite with ticket 13's REAL review rounds/verification and ticket 14's
// REAL publication/discovery. Doubled: GitHub (with Git lease semantics on the own branch), clock, Sandbox, Workers (scripted Builder whose
// Host capture reports the ancestry check), credentials. Not evidence of real Git, GitHub, VM, model or reviewers.
const factory = 'd'.repeat(40);
const updated = 'e'.repeat(40);
const reconciled = 'f'.repeat(40);
const human = '1'.repeat(40);
const skew = { ms: 0 };

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, scripts: Script[]) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-humanchanges-'));
  const github = githubDoubles(remote);
  const execution = executionDoubles(remote, scripts);
  // Calendar of the persisted recovery waits (ticket 26): advanced by the test, never slept.
  execution.ports.calendar = { now: () => Date.now() + skew.ms };
  const time = manualClock();
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      factoryApp: async () => app,
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } = {
    control,
    stop,
    running: control.run(stop.signal),
    time,
  };
  await time.sleeping();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (!current!.stop.signal.aborted) {
      current!.stop.abort();
      await current!.running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  // Ticket 40: bounded by the runner budget, never an iteration count.
  const settle = async (predicate: () => Promise<boolean>, label: string) => {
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
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const question = async (id: string) => (await current!.control.inspect({ kind: 'question', question_id: id })) as unknown as { question: QuestionView };
  const answer = (question_id: string, text: string) =>
    current!.control.accept({
      request_id: `answer-${question_id}-${text.length}`,
      operation: 'answer',
      question_id,
      text,
      origin: 'local-cli',
    }) as Promise<ControlReceipt>;
  /** First publication (ticket 14), then a scope update produces a NEW verified basis whose publication is an UPDATE of the own branch. */
  async function publishedThenUpdated(beforeUpdate: (branch: string) => void) {
    await settle(async () => (await work())?.publication?.state === 'published', 'first publication');
    const { work_id, branch } = await work();
    beforeUpdate(branch!);
    const accepted = await current!.control.accept({
      request_id: 'scope-1',
      operation: 'update-scope',
      work_id,
      reason: 'Also mention the rollback owner in the smoke page (only that).',
      origin: 'local-cli',
    });
    assert.equal((accepted as { outcome?: string }).outcome, 'accepted');
    return { work_id, branch: branch! };
  }
  return { github, execution, work, settle, cycles, activations, question, answer, publishedThenUpdated, control: () => current!.control };
}
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];
const lastDivergence = (work: WorkView) => work.publication!.divergences!.at(-1)!;

test('review MED: an authorized reconciliation takes precedence over a pending scope update, which stays pending (never delivered to it)', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: factory },
    { kind: 'publish', publish: leasedPublish, end: 'success' },
    { kind: 'implement', head: updated },
    { kind: 'implement', head: reconciled },
  ]);
  remote.graph = { [reconciled]: [human] };
  const { work_id } = await h.publishedThenUpdated(branch => humanPush(remote, branch, human));
  await h.settle(async () => (await h.work()).publication?.state === 'diverged', 'diverged');
  const accepted = await h.control().accept({
    request_id: 'scope-2',
    operation: 'update-scope',
    work_id,
    reason: 'Also add a one-line changelog note for the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((accepted as { outcome?: string }).outcome, 'accepted');
  await h.answer(lastDivergence(await h.work()).questionId, 'incorporate');
  await h.settle(async () => h.activations().some(item => item.phaseId === 'builder-reconciliation'), 'reconciliation first');
  const work = await h.work();
  const reconciliation = executionsOf(work).find(item => item.request.resume?.reason === 'RECONCILIATION_AUTHORIZED')!;
  assert.deepEqual([reconciliation.request.scopeUpdateIds, reconciliation.request.resume!.scopeUpdateIds], [[], []]);
  assert.equal(work.scopeUpdates!.find(item => item.reason.startsWith('Also add a one-line'))!.state, 'pending');
});


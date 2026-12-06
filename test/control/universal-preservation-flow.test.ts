import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { ControlReceipt, ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, publishOwn, pushWip, type Activation, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Spec #456, ticket #461 (ADR 0011), flow level: real Control + Pi Durable + temporary SQLite. Doubled: GitHub, clock, a Sandbox that
// DECLARES a persistent disk (as Gondolin does: prepare returns the host checkout) with the guest workspace the preservation program would
// report, Workers and credentials. The branch is the source of truth and the disk is cache: the gate, the push of the work in progress and
// the start from the branch commit apply to this adapter as to one without a persistent disk.
const main = 'b'.repeat(40),
  head = 'd'.repeat(40),
  wip = 'e'.repeat(40);
const questionId = '11111111-2222-4333-8444-000000000001';

async function harness(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-universal-preservation-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const github = githubDoubles(remote);
  const queue: Script[] = [];
  const execution = executionDoubles(remote, queue, { persistentDisk: true });
  /** What the sandbox answers to the next stops (default: its own answer, cessation confirmed). */
  const stops: 'unconfirmed'[] = [];
  const sandbox: typeof execution.sandbox = {
    ...execution.sandbox,
    async stop(input) {
      const confirmed = await execution.sandbox.stop(input);
      return stops.shift() === 'unconfirmed' ? { status: 'indeterminate', cessationConfirmed: false, code: 'CESSATION_NOT_CONFIRMED' } : confirmed;
    },
  };
  let calendar = 0;
  let current:
    { stop: AbortController; running: Promise<unknown>; control: Awaited<ReturnType<typeof openControl>>; time: ReturnType<typeof manualClock> } | undefined;
  const open = async () => {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: { ...execution.ports, sandboxes: [{ ...execution.ports.sandboxes[0]!, sandbox: sandbox }], calendar: { now: () => Date.now() + calendar } },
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
    current = { stop, running: control.run(stop.signal), control, time };
  };
  const halt = async () => {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      await current.running;
    }
  };
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    await halt();
    await rm(dir, { recursive: true, force: true });
  });
  await open();
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  const settle = (label: string, predicate: (value: WorkView | undefined) => boolean | undefined) =>
    untilHolds(
      label,
      async () => {
        if (predicate(await work())) return true;
        // The persisted recovery wait runs on the calendar: jumped, never slept.
        if (current!.time.isSleeping()) {
          calendar += 60000;
          current!.time.advance();
        }
        return false;
      },
      5,
    );
  const answer = async () => {
    const receipt = (await current!.control.accept({
      request_id: 'answer-1',
      operation: 'answer',
      question_id: questionId,
      text: 'Use docs/note.md',
      origin: 'local-cli',
    })) as ControlReceipt;
    assert.equal('outcome' in receipt && receipt.outcome, 'accepted', JSON.stringify(receipt));
  };
  const executions = (value: WorkView | undefined) => [...(value?.previousExecutions ?? []), ...(value?.execution ? [value.execution] : [])] as ExecutionView[];
  const starts = () => execution.calls.filter(call => call.kind === 'start').map(call => call.detail as { commit: string; branch: string } | null);
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const kinds = () => execution.calls.map(call => call.kind).filter(kind => ['prepare', 'start', 'activate', 'gate', 'stop'].includes(kind));
  const stopReasons = () => execution.calls.filter(call => call.kind === 'stop').map(call => call.detail as string);
  return { remote, queue, stops, open, halt, work, settle, answer, executions, starts, activations, kinds, stopReasons, guest: execution.guest };
}

test('#461: on a sandbox with a persistent disk the gate refuses a dirty workspace, the refusal returns to the Builder, and the next Execution starts from the branch commit the gate confirmed', async t => {
  const h = await harness(t);
  h.queue.push(
    { kind: 'ask', head: main, question: 'Which storage should the note use?', questionId },
    { kind: 'publish', publish: pushWip(h.guest, wip), end: 'success' },
    { kind: 'implement', head },
    { kind: 'publish', publish: pushWip(h.guest, head), end: 'success' },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  );
  h.guest.untracked = 1;
  await h.settle(
    'question ended',
    value => value?.execution?.end?.outcome === 'question' && value.execution.end.cessation === 'confirmed' && !value.execution.slot.held,
  );
  const asked = (await h.work())!;
  const branch = asked.branch!;
  // Refused, returned to the Builder in the same boot, checked again, and only after the acceptance the boot stops.
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'activate', 'gate', 'activate', 'gate', 'stop']);
  assert.deepEqual(
    asked.execution!.preservationGate?.attempts.map(item => [item.outcome, item.code, item.commit ?? null, item.correction?.status ?? null]),
    [
      ['refused', 'WORKSPACE_UNTRACKED', null, 'completed'],
      ['accepted', null, wip, null],
    ],
  );
  const [working, correction] = h.activations() as [Activation, Activation];
  // The working Builder may publish its work in progress at any time, with the one push to the Work branch.
  assert.deepEqual(working.pushPolicy, { branch, head: main, expected: null, remote: 'https://github.com/acme/project.git', wip: true });
  assert.deepEqual([correction.phaseId, correction.executionId], ['builder-preservation', asked.execution!.executionId]);
  assert.deepEqual([asked.preservation?.commit, asked.preservation?.branch], [wip, branch]);
  assert.equal(h.remote.refs![branch], wip);

  await h.answer();
  await h.settle('published', value => value?.publication?.state === 'published');
  const work = (await h.work())!;
  // Each Execution starts at the branch tip Control read on origin (the disk is only cache), never at whatever the disk held.
  assert.deepEqual(
    h.starts().map(start => start?.commit),
    [main, wip, head],
  );
  const resumed = h.executions(work)[1]!;
  assert.deepEqual(
    [resumed.origin?.startCommit, resumed.preservationGate?.occasion, resumed.preservationGate?.attempts.at(-1)?.commit],
    [wip, 'ci-wait', head],
  );
  assert.equal(work.publication?.pullRequest?.headSha, head);
});

test('#461: the Recovery of a boot lost on a sandbox with a persistent disk records the loss of what was not on origin and starts the substitute from the branch, not from the disk', async t => {
  const h = await harness(t);
  h.queue.push({ kind: 'hang', head: 'c'.repeat(40) }, { kind: 'hang', head: 'c'.repeat(40) });
  await h.settle('started', value => value?.execution?.state === 'started');
  const left = (await h.work())!.execution!;
  // The stop of the first controller does not confirm the cessation: the Execution stays held for the next controller start.
  h.stops.push('unconfirmed');
  await h.halt();
  await h.open();
  await h.settle('substitute started', value => value?.execution?.executionId !== left.executionId && value?.execution?.state === 'started');
  const work = (await h.work())!;
  assert.deepEqual(
    work.losses?.map(item => [item.executionId, item.boot, item.cause]),
    [[left.executionId, left.dispatch.boot, 'ended-unpublished']],
  );
  assert.equal(h.stopReasons().at(-1), 'loss');
  assert.deepEqual(
    h.starts().map(start => start?.commit),
    [main, main],
  );
  assert.ok(h.activations().at(-1)!.prompt.includes('Factory substitute-session package (recovery after a LOSS)'));
});

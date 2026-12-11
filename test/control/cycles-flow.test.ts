import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, AdapterExecutionPorts, ListView } from '../../src/control/types.js';
import {
  lambdaConfiguration,
  lambdaSandbox,
  applyLabel,
  githubDoubles,
  manualClock,
  remoteIssue,
  scope,
  withoutClaims,
  type Remote,
  writtenContext,
} from './doubles.js';
import { untilHolds } from '../runner/budget.js';

// Cycle flow level: real Control (poller, cycle desk, dispatcher, Pi Durable + SQLite). Doubled: GitHub, clock, Sandbox lifecycle, Workers
// and credentials. Each activation hangs until the test completes it, or until its activity signal aborts. Not evidence of real GitHub/VM.
const environment = `env-${'c'.repeat(64)}`;
function ports(world: Remote, calls: string[], options: { stopConfirmed: () => boolean; startGate?: () => Promise<void> }) {
  const pending: { complete: () => void }[] = [];
  const execution: AdapterExecutionPorts = {
    builder: { skillPack: 'factory-skills-v1', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 1,
        configuration: lambdaConfiguration,
        sandbox: {
          ...lambdaSandbox(world),
          async prepare(input) {
            calls.push('prepare');
            return {
              status: 'success',
              environment: environment as never,
              seeds: [],
              checkout: {
                path: '/workspace/checkout',
                repository: 'acme/project',
                repositoryId: 3,
                base: 'main',
                branch: input.checkout.branch,
                baseCommit: 'a'.repeat(40),
                origin: 'https://github.com/acme/project.git',
                reused: pending.length > 0,
                preparedAt: new Date().toISOString(),
              },
            };
          },
          async start() {
            calls.push('start');
            await options.startGate?.();
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            calls.push('stop');
            return options.stopConfirmed()
              ? { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' }
              : ({ status: 'indeterminate', cessationConfirmed: false, code: 'STOP_UNCONFIRMED' } as never);
          },
        },
      },
    ],
    credentials: {
      async issue() {
        calls.push('issue');
        return {
          delivery: { token: 'ghs_' + 'syntheticDelivery0123456789' },
          metadata: {
            role: 'builder',
            purpose: 'builder-start',
            repository: 'acme/project',
            repositoryId: 3,
            installationId: 2,
            permissions: { metadata: 'read', contents: 'read', issues: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        calls.push('revoke');
        return { kind: 'revoked', code: 'X', nextStep: 'x' };
      },
    },
    workers: {
      async activate(invocation) {
        calls.push('activate');
        const receipt = { workId: invocation.context.workId, id: `99999999-2222-4333-8444-5555555555${String(pending.length + 10)}` };
        const started = Promise.resolve({
          receipt,
          invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
        });
        let complete!: () => void;
        const completed = new Promise<{ status: 'success'; receipt: typeof receipt }>(resolve => {
          complete = () => resolve({ status: 'success', receipt });
        });
        pending.push({ complete });
        invocation.signal.addEventListener('abort', () => calls.push('activity-aborted'), { once: true });
        return {
          worker: invocation.context.invocationId,
          started,
          completed,
          close() {
            calls.push('close');
          },
        };
      },
      writeReviewContext: writtenContext,
      async deliver(_worker, directive) {
        calls.push(`deliver-${directive.kind}`);
        return { status: directive.kind === 'credential' ? 'delivered' : 'withdrawn' };
      },
    },
  };
  return { execution, complete: () => pending.at(-1)!.complete() };
}

async function harness(
  t: { after(fn: () => Promise<void> | void): void },
  remote: Remote,
  options: { stopConfirmed?: () => boolean; startGate?: () => Promise<void> } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-cycles-flow-'));
  const storagePath = join(dir, 'control.sqlite');
  const github = githubDoubles(remote);
  const calls: string[] = [];
  const { execution, complete } = ports(remote, calls, {
    stopConfirmed: options.stopConfirmed ?? (() => true),
    ...(options.startGate ? { startGate: options.startGate } : {}),
  });
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  const start = async () => {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  };
  const stop = async () => {
    current!.stop.abort();
    return current!.running;
  };
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0]!;
  const until = async (predicate: () => Promise<boolean>, what = 'condition') => {
    await untilHolds(what, predicate, 5);
  };
  const cycle = async () => {
    current!.time.advance();
    await current!.time.sleeping();
  };
  const accept = async (input: Parameters<Control['accept']>[0]) => (await current!.control.accept(input)) as { outcome: string; reason: string | null };
  return { github, calls, start, stop, work, until, cycle, accept, complete, control: () => current!.control };
}

test('the label removed during an activity cancels the Work after two reads: the activity is interrupted as by `cancel`, and nothing is published or started again', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote);
  await h.start();
  await h.until(async () => (await h.work())?.execution?.state === 'started', 'activity started');
  remote.issues[0]!.labels = [];
  await h.cycle();
  assert.deepEqual([(await h.work()).result, h.calls.includes('activity-aborted')], ['open', false], 'one read leaves the window to undo it');
  await h.cycle();
  await h.until(async () => h.calls.includes('stop'), 'activity stopped');
  const work = await h.work();
  assert.deepEqual([work.result, work.execution?.end?.code, work.execution?.credentialLifecycle.reason], ['cancelled', 'WORK_CANCELLED', 'cancelled']);
  assert.ok(h.calls.indexOf('deliver-withdraw-credential') < h.calls.indexOf('activity-aborted'), h.calls.join(','));
  // The Builder's activity ending after the cancellation publishes nothing, and the label back never revives the Work.
  h.complete();
  remote.issues[0]!.labels = [{ id: 55, name: 'ready-for-agent' }];
  await h.cycle();
  await h.cycle();
  assert.deepEqual([h.calls.filter(call => call === 'activate').length, (await h.work()).publication?.state ?? null], [1, null]);
});

test('AC2/AC3/AC7 (flow): cancel during a command withdraws credentials first, then stops; Slot after confirmed cessation; nothing on GitHub undone; nothing revives it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  let confirmed = false;
  const h = await harness(t, remote, { stopConfirmed: () => confirmed });
  await h.start();
  await h.until(async () => (await h.work())?.execution?.state === 'started', 'activity started');
  const work_id = (await h.work()).work_id;
  const before = h.calls.length;
  assert.equal((await h.accept({ request_id: 'cancel-1', operation: 'cancel', work_id, origin: 'local-cli' })).outcome, 'accepted');
  await h.until(async () => h.calls.slice(before).includes('stop'), 'stop requested');
  const after = h.calls.slice(before);
  assert.ok(
    after.indexOf('deliver-withdraw-credential') < after.indexOf('activity-aborted') && after.indexOf('revoke') < after.indexOf('activity-aborted'),
    `credentials withdrawn and revoked before the interruption: ${after.join(',')}`,
  );
  let work = await h.work();
  assert.deepEqual(
    [work.result, work.execution?.end?.outcome, work.execution?.end?.code, work.execution?.credentialLifecycle.reason],
    ['cancelled', 'stopped', 'WORK_CANCELLED', 'cancelled'],
  );
  // Cessation not confirmed: the Slot stays held and the cancellation is still stopping.
  assert.deepEqual([work.execution?.slot.held, work.cancellation?.state], [true, 'stopping']);
  assert.equal(((await h.control().inspect({ kind: 'status' })) as ControlStatus).slots.held, 1);
  await h.stop();
  // Restart: boot reconciliation confirms cessation (stop now confirmed): Slot released, nothing requeued, no recovery.
  confirmed = true;
  await h.start();
  await h.until(async () => (await h.work()).cancellation?.state === 'ceased', 'cessation confirmed after restart');
  work = await h.work();
  assert.deepEqual([work.execution?.slot.held, work.queue.pending, work.pendingRecovery], [false, false, null]);
  // Polling, late commands and restart never start anything again.
  await h.cycle();
  await h.cycle();
  assert.equal(h.calls.filter(call => call === 'activate').length, 1);
  assert.equal((await h.accept({ request_id: 'resume-1', operation: 'resume', work_id, origin: 'local-cli' })).reason, 'WORK_CANCELLED');
  assert.equal((await h.accept({ request_id: 'scope-1', operation: 'update-scope', work_id, reason: 'More.', origin: 'local-cli' })).outcome, 'not-applied');
  const status = (await h.control().inspect({ kind: 'status' })) as ControlStatus;
  assert.deepEqual([status.works.open, status.works.cancelled, status.delivery.delivered, status.slots.held], [0, 1, 0, 0]);
  // GitHub was only read, but for the admission label leaving the issue: no comment, PR or branch change by the cancellation.
  assert.deepEqual(
    [...new Set(withoutClaims(h.github.calls).map(call => call.method))].filter(
      method =>
        !['listCandidates', 'readTicket', 'readDependencyGraph', 'readInputs', 'readTicketComments', 'readTicketText', 'findPublication'].includes(method),
    ),
    ['removeAdmissionLabel'],
  );
  // The cycle's end took the label off the issue; the developer puts it back for an explicit new cycle (no own PR existed): own Work with
  // predecessor; the label present again does not start the old one.
  await h.until(async () => (await h.work()).labelExit?.state === 'confirmed', 'the label left the issue');
  applyLabel(remote.issues[0]!, 'ready-for-agent');
  const created = (await h.accept({
    request_id: 'new-1',
    operation: 'new',
    ticket: { repository: 'acme/project', number: 3 },
    keepPredecessorPullRequest: false,
    origin: 'local-cli',
  })) as unknown as { created: string };
  assert.ok(created.created);
  await h.cycle();
  await h.until(async () => h.calls.filter(call => call === 'activate').length === 2, 'the new cycle is dispatched');
  const list = (await h.control().inspect({ kind: 'list' })) as ListView;
  const successor = list.works.find(item => item.work_id === created.created)!;
  assert.deepEqual([successor.cycle, successor.predecessor], [2, work_id]);
  assert.notEqual(successor.execution?.request.branch, work.execution?.request.branch, 'own branch');
  await h.until(async () => (remote.claims?.[3] ?? []).length === 2, 'the new cycle claims the Ticket');
  assert.equal(remote.claims![3]!.length, 2, 'one Claim per Work: the cycle requested by `new` has its own');
});

test('review MED (flow): cancel BEFORE activation stops the own boot and releases the Slot only after confirmed cessation; no credential, no Builder', async t => {
  for (const confirmed of [true, false]) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    let open!: () => void;
    const gate = new Promise<void>(resolve => {
      open = resolve;
    });
    const h = await harness(t, remote, { stopConfirmed: () => confirmed, startGate: () => gate });
    await h.start();
    await h.until(async () => h.calls.includes('start'), 'boot requested');
    const work_id = (await h.work()).work_id;
    assert.equal((await h.accept({ request_id: 'cancel-1', operation: 'cancel', work_id, origin: 'local-cli' })).outcome, 'accepted');
    open();
    await h.until(async () => h.calls.includes('stop'), 'own boot stopped');
    await h.until(async () => (await h.work()).execution?.state !== 'reserved' || (await h.work()).execution?.held !== null, 'settled');
    const work = await h.work();
    assert.deepEqual([h.calls.includes('issue'), h.calls.includes('activate')], [false, false]);
    assert.deepEqual([work.execution?.slot.held, work.cancellation?.state], confirmed ? [false, 'ceased'] : [true, 'stopping'], `stop confirmed=${confirmed}`);
    await h.stop();
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, type WorkRecord } from '../../src/control/durable/work-record.js';
import { admitExecution } from '../../src/control/durable/execution.js';
import { createConductor, type ExecutionHandle } from '../../src/control/durable/conductor.js';
import { createOwnerStop } from '../../src/control/durable/owner-stop.js';
import { ticketOf } from '../../src/control/durable/ticket-comments.js';
import { workBranchName } from '../../src/control/rules/admission.js';
import type { AccessDependencies, DependencyEvaluation } from '../../src/control/types.js';
import { githubDoubles, githubTicketAccessOf, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { executionClock } from './budget-doubles.js';
import { app, checkpointCommit, executionDoubles, pushWip, type GuestWorkspace, type Script } from './publication-doubles.js';

// The conductor of ONE Execution called directly, without the Control. Real Pi Durable store in a temporary directory;
// doubled: GitHub, the Sandbox and the Workers (`publication-doubles.ts`), and the Execution's monotonic clock (never slept).
const main = 'b'.repeat(40);

const satisfied = (attemptId: string): DependencyEvaluation => ({
  evaluationId: `ev-${attemptId}`,
  attemptId,
  source: 'github-rest',
  observedAt: new Date().toISOString(),
  evaluatedAt: new Date().toISOString(),
  access: [],
  completeness: 'complete',
  conclusion: 'satisfied',
  blockers: [],
  reasons: [],
  limitations: [],
});

async function harness(
  t: { after(fn: () => Promise<void>): void },
  scripts: (guest: GuestWorkspace) => Script[],
  options: { timeoutSeconds?: number; reviews?: boolean } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-conductor-'));
  const opened = await openStore(join(dir, 'control.sqlite'));
  const ownerStop = createOwnerStop();
  t.after(async () => {
    ownerStop.stop();
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { session } = opened;
  await initialize(session);
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], refs: { main } };
  const github = githubDoubles(remote);
  const mono = executionClock();
  const queue: Script[] = [];
  const doubles = executionDoubles(remote, queue, { clock: mono.clock, reviews: options.reviews ?? false });
  queue.push(...scripts(doubles.guest));
  const configured = { ...scope, ...(options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {}) };
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [configured],
    sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    factoryApp: async () => app,
  };
  const admitted = await admitTicket(session, {
    ticket: ticket(3),
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    observedAt: new Date().toISOString(),
    label: { id: 55, name: 'ready-for-agent' },
    publication: { observedAt: new Date().toISOString(), limitations: [] },
  });
  assert.equal(admitted.kind, 'admitted');
  const work_id = admitted.work_id;
  const freshEvaluation = async (work: WorkRecord) => {
    const attemptId = randomUUID();
    const evaluation = satisfied(attemptId);
    await recordDependencies(session, work.work_id, evaluation);
    return { attemptId, evaluation };
  };
  const observed: { outcome: string; reasons: string[] }[] = [];
  const awaited = new Map<string, () => void>();
  /** Resolves when the conductor next observes `outcome`; no polling. */
  const observation = (outcome: string) => new Promise<void>(resolve => awaited.set(outcome, resolve));
  const conduct = createConductor({
    session,
    access,
    ports: doubles.ports,
    // The caller resolves the composition each Execution runs; this harness runs every Execution in its composed ports.
    portsFor: () => doubles.ports,
    accessFor: () => access,
    readWorks: async () => [(await readWork(session, work_id))!],
    paused: async () => false,
    clock: mono.clock,
    ownerStop,
    observe: (_work, outcome, reasons = []) => {
      observed.push({ outcome, reasons });
      awaited.get(outcome)?.();
    },
    revalidateAuthorization: async () => ({ ok: true, observedAt: new Date().toISOString() }),
    freshEvaluation,
    appIdentity: async () => app,
    discover: () => Promise.reject(new Error('NOT_IN_THESE_SCENARIOS')),
    observeDiscovery: () => Promise.reject(new Error('NOT_IN_THESE_SCENARIOS')),
    configuredScope: () => configured,
  });
  /** Reserves the Execution as the dispatcher does, then hands it to the conductor. */
  const start = async () => {
    const work = (await readWork(session, work_id))!;
    const { attemptId } = await freshEvaluation(work);
    const text = await ticketOf(githubTicketAccessOf(github.tracker), work);
    assert.equal(text.kind, 'observed');
    const admission = await admitExecution(session, {
      work_id,
      attemptId,
      adapters: [{ adapter: 'sandbox', capacity: 1 }],
      authorizationObservedAt: new Date().toISOString(),
      request: {
        ticket: work.ticket.url,
        repository: work.repository.repository,
        base: 'main',
        branch: workBranchName(ticket(3), work_id),
        policies: doubles.ports.builder,
        ...text.request,
      },
      limits: configured,
    });
    assert.equal(admission.kind, 'reserved');
    return conduct(work, admission.execution, 'pass-1');
  };
  const record = async () => (await readWork(session, work_id))!;
  const kinds = () => doubles.calls.map(call => call.kind);
  return { doubles, mono, ownerStop, observed, observation, start, record, kinds, uncertain: () => ownerStop.stop().uncertain };
}

/** A promise and the function that settles it: the moment a double reaches a step. */
const signal = () => {
  let reached!: () => void;
  const promise = new Promise<void>(resolve => (reached = resolve));
  return { promise, reached };
};
/** After the Execution ended, the handle reports it as no longer running in this process. */
const ended = async (handle: ExecutionHandle) => {
  await handle.done;
  assert.equal(handle.interrupt('cancelled'), 'not-running');
  assert.equal(await handle.withdraw('cancelled'), 'not-active');
  assert.equal(handle.elapsed(), null);
};

test('an owner stop during the boot, before any activation: no credential is issued, no Builder is activated, and the Slot is kept while the boot cessation is unconfirmed', async t => {
  const h = await harness(t, () => []);
  // The boot was requested; the owner stops before the Sandbox answers, and the start then fails: nothing confirms the boot ceased.
  const requested = signal();
  h.doubles.sandbox.start = async () => {
    h.doubles.calls.push({ kind: 'start' });
    requested.reached();
    await new Promise(resolve => h.ownerStop.signal.addEventListener('abort', resolve, { once: true }));
    throw new Error('SANDBOX_START_ABORTED');
  };
  const handle = await h.start();
  await requested.promise;
  assert.equal(handle.elapsed(), null, 'no start was confirmed yet');
  assert.equal(await handle.withdraw('external-wait'), 'not-active', 'no credential was issued yet');
  h.ownerStop.stop();
  await ended(handle);
  const execution = (await h.record()).execution!;
  assert.equal(execution.state, 'held');
  assert.equal(execution.held?.code, 'OWNER_STOPPED_BEFORE_ACTIVATION_CESSATION_UNCONFIRMED');
  assert.equal(execution.slot.held, true);
  assert.equal(execution.start, null);
  assert.equal(execution.credentialLifecycle?.state, 'none');
  assert.deepEqual(h.kinds(), ['prepare', 'start']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['start'] });
  assert.equal(h.uncertain(), 1);
});

test('an owner stop during a planned boot swap: the swap completes into the new boot, the Factory checks its workspace, and the Execution ends with a clean administrative stop', async t => {
  const wip = 'e'.repeat(40);
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 2, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, wip), end: 'success' },
  ]);
  const start = h.doubles.sandbox.start;
  const swapRequested = signal();
  // The new boot of the swap is requested; the owner stops while the Sandbox starts it.
  h.doubles.sandbox.start = async input => {
    if (input.reason === 'planned-swap') {
      h.doubles.calls.push({ kind: 'swap-start' });
      swapRequested.reached();
      await new Promise(resolve => h.ownerStop.signal.addEventListener('abort', resolve, { once: true }));
    }
    return start(input);
  };
  const working = h.observation('started');
  const handle = await h.start();
  await working;
  h.mono.advance(3000_000);
  await swapRequested.promise;
  assert.equal(handle.elapsed(), 3000_000);
  h.ownerStop.stop();
  await ended(handle);
  const work = await h.record();
  const execution = work.execution!;
  assert.equal(execution.state, 'ended');
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.end?.cessation], ['stopped', 'ADMINISTRATIVE_STOP', 'confirmed']);
  assert.equal(execution.slot.held, false);
  assert.equal(execution.credentialLifecycle?.reason, 'owner-stopped');
  assert.equal(execution.swaps?.length, 1);
  assert.deepEqual([execution.swaps![0]!.outcome?.status, execution.swaps![0]!.outcome?.commit], ['swapped', wip]);
  assert.equal(execution.dispatch.boot, execution.swaps![0]!.outcome?.toBoot);
  assert.deepEqual([work.preservation?.commit, work.preservation?.occasion], [wip, 'boot-end']);
  assert.deepEqual(h.kinds().slice(-4), ['start-reason', 'gate', 'revoke', 'stop'], 'the check before the stop, then the stop of the new boot');
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['swap'] });
  assert.equal(h.uncertain(), 0);
});

test('the timeout during the preservation gate ends the Execution by timeout: the gate is interrupted, the Factory checks once before the stop, and the commits nobody published are saved by its checkpoint', async t => {
  const h = await harness(t, () => [{ kind: 'implement', head: 'd'.repeat(40) }], { timeoutSeconds: 600 });
  const gate = h.doubles.sandbox.preservationGate;
  let held = false;
  const gating = signal();
  // The gate after the Builder returned control does not answer; the check before the stop does.
  h.doubles.sandbox.preservationGate = async input => {
    if (!held) {
      held = true;
      h.doubles.calls.push({ kind: 'gate-held' });
      gating.reached();
      await new Promise(() => {});
    }
    return gate(input);
  };
  const handle = await h.start();
  await gating.promise;
  assert.equal(handle.elapsed(), 0);
  h.mono.advance(600_000);
  await ended(handle);
  const work = await h.record();
  const execution = work.execution!;
  assert.equal(execution.state, 'ended');
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.end?.cessation], ['timeout', 'EXECUTION_TIMEOUT', 'confirmed']);
  assert.deepEqual([execution.timing?.timeout?.elapsedMs, execution.timing?.duration?.kind], [600_000, 'measured']);
  assert.equal(execution.slot.held, false);
  assert.equal(execution.credentialLifecycle?.reason, 'timeout');
  // The commit the Builder left unpublished is on the Work branch: nothing is lost, and the recovery starts from it.
  assert.deepEqual([work.losses ?? [], work.preservation?.commit, work.preservation?.checkpoint ?? null], [[], 'd'.repeat(40), null]);
  // The check before the stop is the one that runs (the held gate call was interrupted with the Execution), and its checkpoint publishes
  // what the Builder left before the boot is stopped.
  assert.deepEqual(h.kinds().slice(-6), ['gate-held', 'gate', 'checkpoint', 'gate', 'revoke', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'timeout-slot-released', reasons: ['EXECUTION_TIMEOUT'] });
});

test('an owner stop before the first review round: the Factory checkpoints the dirty workspace before the stop, and the Execution ends with a clean administrative stop', async t => {
  const h = await harness(t, () => [{ kind: 'work', head: main, dirty: 2, yields: 'never' }], { reviews: true });
  const working = h.observation('started');
  const handle = await h.start();
  await working;
  assert.equal(handle.elapsed(), 0);
  h.ownerStop.stop();
  await ended(handle);
  const work = await h.record();
  const execution = work.execution!;
  assert.equal(execution.state, 'ended');
  assert.deepEqual([execution.end?.outcome, execution.end?.code, execution.end?.cessation], ['stopped', 'ADMINISTRATIVE_STOP', 'confirmed']);
  assert.equal(execution.slot.held, false);
  assert.deepEqual(execution.review?.rounds ?? [], []);
  assert.deepEqual([work.preservation?.commit, work.preservation?.occasion, work.preservation?.checkpoint], [checkpointCommit, 'boot-end', true]);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'issue', 'activate', 'gate', 'checkpoint', 'gate', 'revoke', 'stop']);
  assert.deepEqual(
    h.observed.slice(-3).map(item => item.outcome),
    ['preservation-checkpoint', 'preservation-accepted', 'owner-stopped'],
  );
  assert.deepEqual(h.observed.at(-1)?.reasons, ['review']);
  assert.equal(h.uncertain(), 0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from './flow-storage.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, type WorkRecord } from '../../src/control/durable/work-record.js';
import { admitExecution, holdExecution } from '../../src/control/durable/execution.js';
import { createConductor, openExecution, type ConductorDependencies } from '../../src/control/durable/conductor.js';
import { createOwnerStop } from '../../src/control/durable/owner-stop.js';
import type { PhaseEvent } from '../../src/control/rules/execution-phases.js';
import { fixedPrompt, wipPush } from '../../src/control/rules/builder-activation.js';
import { ticketOf } from '../../src/control/durable/ticket-comments.js';
import { workBranchName } from '../../src/control/rules/admission.js';
import type { AccessDependencies, DependencyEvaluation, ExecutionView } from '../../src/control/types.js';
import { githubDoubles, githubTicketAccessOf, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { executionClock } from './budget-doubles.js';
import { app, executionDoubles, pushWip, sessionRef, type GuestWorkspace, type Script } from './publication-doubles.js';

// The conductor of ONE Execution follows its phase machine. Per action: an Execution opened as the conductor opens it, brought to the
// phase the action runs in, then one step of the machine: the event the action returns and what it recorded. Per sequence: the conductor
// called directly, end to end. Real Pi Durable store in a temporary directory; doubled: GitHub, the Sandbox and the Workers
// (`publication-doubles.ts`), and the Execution's monotonic clock (never slept).
const main = 'b'.repeat(40);

const evaluated = (attemptId: string, conclusion: DependencyEvaluation['conclusion'] = 'satisfied'): DependencyEvaluation => ({
  evaluationId: `ev-${attemptId}`,
  attemptId,
  source: 'github-rest',
  observedAt: new Date().toISOString(),
  evaluatedAt: new Date().toISOString(),
  access: [],
  completeness: 'complete',
  conclusion,
  blockers: [],
  reasons: [],
  limitations: [],
});

async function harness(
  t: { after(fn: () => Promise<void>): void },
  scripts: Script[] | ((guest: GuestWorkspace) => Script[]) = [],
  /** `publishInBoot`: admitted as the dispatcher admits an Execution with review rounds, to publish in its own boot. */
  options: { reviews?: boolean; publishInBoot?: boolean; timeoutSeconds?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-conductor-phases-'));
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
  queue.push(...(typeof scripts === 'function' ? scripts(doubles.guest) : scripts));
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [scope],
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
  /** What the revalidation before the activation reads: each knob changes one fact, as a test sets it before the step. */
  const facts = {
    authorization: true,
    dependencies: 'satisfied' as DependencyEvaluation['conclusion'],
    paused: false,
    /** The unexpected failure the fresh evaluation of the revalidation throws, once (`null`: none). */
    failure: null as Error | null,
  };
  const freshEvaluation = async (work: WorkRecord, conclusion = facts.dependencies) => {
    const attemptId = randomUUID();
    const evaluation = evaluated(attemptId, conclusion);
    await recordDependencies(session, work.work_id, evaluation);
    return { attemptId, evaluation };
  };
  const observed: { outcome: string; reasons: string[] }[] = [];
  const awaited = new Map<string, () => void>();
  /** Resolves when the conductor next observes `outcome`; no polling. */
  const observation = (outcome: string) => new Promise<void>(resolve => awaited.set(outcome, resolve));
  const deps: ConductorDependencies = {
    session,
    access,
    ports: doubles.ports,
    // The caller resolves the composition each Execution runs; this harness runs every Execution in its composed ports.
    portsFor: () => doubles.ports,
    accessFor: () => access,
    readWorks: async () => [(await readWork(session, work_id))!],
    paused: async () => facts.paused,
    clock: mono.clock,
    ownerStop,
    observe: (_work, outcome, reasons = []) => {
      observed.push({ outcome, reasons });
      awaited.get(outcome)?.();
    },
    revalidateAuthorization: async () =>
      facts.authorization ? { ok: true, observedAt: new Date().toISOString() } : { ok: false, reasons: ['AUTHORIZATION_LABEL_ABSENT'] },
    freshEvaluation: work => {
      if (facts.failure) {
        const failure = facts.failure;
        facts.failure = null;
        throw failure;
      }
      return freshEvaluation(work);
    },
    appIdentity: async () => app,
    discover: () => Promise.reject(new Error('NOT_IN_THESE_SCENARIOS')),
    observeDiscovery: () => Promise.reject(new Error('NOT_IN_THESE_SCENARIOS')),
    configuredScope: () => scope,
  };
  /** Reserves the Execution as the dispatcher does. */
  const reserve = async () => {
    const work = (await readWork(session, work_id))!;
    const { attemptId } = await freshEvaluation(work, 'satisfied');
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
        ...(options.publishInBoot ? { publishInBoot: true as const } : {}),
      },
      limits: options.timeoutSeconds ? { timeoutSeconds: options.timeoutSeconds } : {},
    });
    assert.equal(admission.kind, 'reserved');
    return { work, execution: admission.execution };
  };
  /** The Execution opened as the conductor opens it, not conducted: each test steps it. `change` changes the Execution as admitted. */
  const open = async (change: (execution: ExecutionView) => void = () => {}) => {
    const { work, execution } = await reserve();
    change(execution);
    const opened = openExecution(deps, work, execution, 'pass-1');
    t.after(async () => opened.close());
    return opened;
  };
  /** The conductor called directly on a reserved Execution, end to end; `change` changes the Execution as admitted before it is conducted. */
  const conduct = async (change: (execution: ExecutionView) => void = () => {}) => {
    const { work, execution } = await reserve();
    change(execution);
    return createConductor(deps)(work, execution, 'pass-1');
  };
  const record = async () => (await readWork(session, work_id))!;
  const kinds = () => doubles.calls.map(call => call.kind);
  /** A newer dependency evaluation than the one the activation was revalidated under. */
  const evaluate = async () => freshEvaluation((await record())!, 'satisfied');
  /** Someone else holds the current Execution: its record changes under the conductor. */
  const holdElsewhere = async () => {
    const { executionId } = (await record()).execution!;
    await holdExecution(session, work_id, executionId, 'HELD_ELSEWHERE', 'Held outside this conductor.');
  };
  return { doubles, access, mono, ownerStop, facts, observed, observation, open, conduct, record, kinds, evaluate, holdElsewhere };
}

/** The step a prepared Execution takes before `action`, and the event that leads to it. */
const reach = async (
  opened: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['open']>>,
  action: 'start-boot' | 'revalidate-activation' | 'issue-credential',
) => {
  assert.deepEqual(await opened.prepare(), { kind: 'prepared' });
  if (action === 'start-boot') return;
  assert.deepEqual(await opened.step({ kind: 'prepared' }), { kind: 'booted' });
  if (action === 'revalidate-activation') return;
  assert.deepEqual(await opened.step({ kind: 'booted' }), { kind: 'revalidated' });
};

test('start-boot: the boot of a prepared Execution starts and is recorded, and the Execution goes on to revalidate its activation', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await reach(opened, 'start-boot');
  assert.deepEqual(await opened.step({ kind: 'prepared' }), { kind: 'booted' });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'booted']);
  assert.ok(execution.dispatch.boot);
  assert.equal(opened.state.phase, 'start');
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason']);
});

test('start-boot: a boot the Sandbox refuses is a refusal before the start, with the Sandbox refusal as its cause and nothing recorded', async t => {
  const h = await harness(t);
  h.doubles.sandbox.start = async () => ({ status: 'indeterminate', code: 'BOOT_UNKNOWN' });
  const opened = await h.open();
  await reach(opened, 'start-boot');
  assert.deepEqual(await opened.step({ kind: 'prepared' }), { kind: 'refused', sandbox: { status: 'indeterminate', code: 'BOOT_UNKNOWN' } });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase, execution.dispatch.boot], ['reserved', 'prepared', null]);
});

test('revalidate-activation: an authorized, satisfied and unpaused activation is planned, with nothing recorded on the Execution', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await reach(opened, 'revalidate-activation');
  assert.deepEqual(await opened.step({ kind: 'booted' }), { kind: 'revalidated' });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'booted']);
  assert.equal(execution.credentialIssuance ?? null, null);
  assert.equal(opened.state.phase, 'revalidate');
});

test('revalidate-activation: the global pause refuses the activation before any credential, with nothing recorded', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await reach(opened, 'revalidate-activation');
  h.facts.paused = true;
  assert.deepEqual(await opened.step({ kind: 'booted' }), { kind: 'refused', reasons: ['GLOBAL_PAUSE'] });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'booted']);
  assert.equal(execution.credentialIssuance ?? null, null);
});

test('revalidate-activation: an activation whose recovery context is insufficient is blocked, with what is missing as its cause', async t => {
  const h = await harness(t);
  // The Execution as admitted names a scope update the Work does not hold.
  const opened = await h.open(execution => (execution.request.scopeUpdateIds = ['scope-update-missing']));
  await reach(opened, 'revalidate-activation');
  assert.deepEqual(await opened.step({ kind: 'booted' }), { kind: 'blocked', reasons: ['SCOPE_UPDATE_CONTENT_MISSING'] });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'booted']);
});

test('issue-credential: the credential is issued and the activation confirmed with it, and a new session opens next', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await reach(opened, 'issue-credential');
  assert.deepEqual(await opened.step({ kind: 'revalidated' }), { kind: 'credential-confirmed', resume: false });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'activation-requested']);
  assert.equal(execution.credentialIssuance?.outcome, 'issued');
  assert.equal(execution.credential?.purpose, 'builder-start');
  assert.equal(execution.credentialLifecycle?.state, 'active');
  assert.deepEqual(h.kinds().slice(-1), ['issue']);
});

test('issue-credential: an activation the confirmation refuses revokes the issued grant and is a refusal, with the confirmation reasons', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await reach(opened, 'issue-credential');
  // A newer dependency evaluation than the one the activation was revalidated under.
  await h.evaluate();
  const event = await opened.step({ kind: 'revalidated' });
  assert.equal(event?.kind, 'refused');
  assert.ok(event?.kind === 'refused' && 'reasons' in event && event.reasons.length > 0);
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase], ['reserved', 'booted']);
  assert.equal(execution.credentialIssuance?.outcome, 'issued');
  assert.equal(execution.credential ?? null, null);
  assert.deepEqual(h.kinds().slice(-2), ['issue', 'revoke']);
});

test('the conductor follows the machine from the preparation to the confirmed credential, then activates the Builder and ends the Execution', async t => {
  // The Builder pushes what it implemented before it returns control: nothing is lost at the end.
  const h = await harness(t, [{ kind: 'implement', head: 'd'.repeat(40), pushes: true }]);
  const handle = await h.conduct();
  await handle.done;
  assert.deepEqual(h.kinds().slice(0, 5), ['prepare', 'start', 'start-reason', 'issue', 'activate']);
  const execution = (await h.record()).execution!;
  assert.equal(execution.credential?.purpose, 'builder-start');
  assert.equal(execution.state, 'ended');
  assert.deepEqual(h.observed.at(-1), { outcome: 'ended-slot-released', reasons: [] });
});

test('a record changed under the Execution at its boot ends it with nothing recorded but the observation', async t => {
  const h = await harness(t);
  const start = h.doubles.sandbox.start;
  h.doubles.sandbox.start = async input => {
    await h.holdElsewhere();
    return start(input);
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.dispatch.phase], ['held', 'HELD_ELSEWHERE', 'prepared']);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'stale', reasons: [] });
});

test('a record changed under the Execution while its credential is issued: the grant is revoked, and the Execution ends with the observation', async t => {
  const h = await harness(t);
  const issue = h.doubles.ports.credentials.issue;
  h.doubles.ports.credentials.issue = async input => {
    await h.holdElsewhere();
    return issue(input);
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code], ['held', 'HELD_ELSEWHERE']);
  assert.deepEqual(h.kinds().slice(-2), ['issue', 'revoke']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'stale', reasons: [] });
});

test('a refused authorization releases the Execution before its start, once its boot ceased, without any credential', async t => {
  const h = await harness(t);
  h.facts.authorization = false;
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.slot.held], ['released', false]);
  assert.deepEqual([execution.held?.code, execution.held?.nextStep], ['ACTIVATION_REVALIDATION_REFUSED', 'AUTHORIZATION_LABEL_ABSENT']);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'released-before-start', reasons: ['AUTHORIZATION_LABEL_ABSENT'] });
});

test('unsatisfied dependencies release the Execution before its start, with their conclusion as the reason', async t => {
  const h = await harness(t);
  h.facts.dependencies = 'pending';
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.nextStep], ['released', 'DEPENDENCIES_PENDING']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'released-before-start', reasons: ['DEPENDENCIES_PENDING'] });
});

test('an activation the confirmation refuses: the issued grant is revoked before the Execution is released, and no Builder is activated', async t => {
  const h = await harness(t);
  const issue = h.doubles.ports.credentials.issue;
  h.doubles.ports.credentials.issue = async input => {
    await h.evaluate();
    return issue(input);
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code], ['released', 'ACTIVATION_REVALIDATION_REFUSED']);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'issue', 'revoke', 'stop'], 'the revocation, then the stop of the refusal');
  assert.equal(h.observed.at(-1)?.outcome, 'released-before-start');
});

test('a boot the Sandbox leaves indeterminate holds the Execution under the start phase', async t => {
  const h = await harness(t);
  h.doubles.sandbox.start = async () => ({ status: 'indeterminate', code: 'BOOT_UNKNOWN' });
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['held', 'START_BOOT_UNKNOWN', true]);
  assert.deepEqual(h.observed.at(-1), { outcome: 'held', reasons: ['START_BOOT_UNKNOWN'] });
});

test('an insufficient recovery context blocks the Execution once its boot ceased, before any credential', async t => {
  const h = await harness(t);
  await (
    await h.conduct(execution => (execution.request.scopeUpdateIds = ['scope-update-missing']))
  ).done;
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['released', 'RECOVERY_CONTEXT_INSUFFICIENT', false]);
  assert.ok(work.impediments.some(item => item.code === 'RECOVERY_CONTEXT_INSUFFICIENT'));
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'recovery-context-insufficient', reasons: ['SCOPE_UPDATE_CONTENT_MISSING'] });
});

test('credentials withdrawn while they are issued: the Builder is never activated, and the Execution is held with its boot stopped', async t => {
  const h = await harness(t);
  const issue = h.doubles.ports.credentials.issue;
  let withdraw: () => Promise<unknown> = async () => {};
  h.doubles.ports.credentials.issue = async input => {
    const issued = issue(input);
    void withdraw();
    return issued;
  };
  const handle = await h.conduct();
  withdraw = () => handle.withdraw('external-wait');
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code], ['held', 'ACTIVATION_CREDENTIALS_WITHDRAWN']);
  assert.equal(h.kinds().includes('activate'), false);
  assert.ok(h.kinds().includes('stop'));
  assert.deepEqual(h.observed.at(-1), { outcome: 'held', reasons: ['ACTIVATION_CREDENTIALS_WITHDRAWN'] });
});

/** The Execution opened as the conductor opens it, run from its preparation through `steps` steps of its machine: the event of the next step. */
const walk = async (opened: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['open']>>, steps: number) => {
  let event: PhaseEvent | null = await opened.prepare();
  for (let done = 0; done < steps; done++) event = await opened.step(event!);
  assert.ok(event);
  return event;
};
/** A recovery that resumes the session a previous Execution preserved (ADR 0016), with the new-session plan as its fallback. */
const resumePreserved = (opened: Awaited<ReturnType<Awaited<ReturnType<typeof harness>>['open']>>) => {
  const plan = opened.state.revalidated!.plan;
  const decision = {
    mode: 'continue' as const,
    reason: 'SESSION_COMPATIBLE',
    previousExecutionId: 'previous',
    previous: sessionRef(1),
    decidedAt: new Date().toISOString(),
  };
  // The plan's prompts are written for the push their activation receives; the initial one names none, so any push writes the same text.
  const fallback = `${plan.prompt(wipPush({ branch: 'factory/any', head: 'HEAD', remote: 'origin' }))}\nfallback`;
  Object.assign(plan, { decision, continuation: sessionRef(1), fallback: { prompt: fixedPrompt(fallback), decision: { ...decision, mode: 'replace' } } });
  // The plan as the Builder reads it: its fallback is the text the new session receives.
  return { ...plan, fallback: { ...plan.fallback!, prompt: fallback } };
};
/** The Workers refuse every activation that continues a preserved session. */
const refuseContinuations = (h: Awaited<ReturnType<typeof harness>>) => {
  const activate = h.doubles.ports.workers.activate;
  h.doubles.ports.workers.activate = async (invocation, delivery, events) => {
    if (!invocation.continuation) return activate(invocation, delivery, events);
    h.doubles.calls.push({ kind: 'activate-refused' });
    throw new Error('WORKER_SESSION_UNAVAILABLE');
  };
};
/** The Workers answer the start of every Builder activation with a receipt of another invocation. */
const foreignReceipts = (h: Awaited<ReturnType<typeof harness>>) => {
  const activate = h.doubles.ports.workers.activate;
  h.doubles.ports.workers.activate = async (invocation, delivery, events) => {
    const handle = await activate(invocation, delivery, events);
    return { ...handle, started: handle.started.then(start => ({ ...start, invocation: { ...start.invocation, invocationId: 'another-invocation' } })) };
  };
};
const done = 'd'.repeat(40);
const pushed: Script = { kind: 'implement', head: done, pushes: true };
const activations = (h: Awaited<ReturnType<typeof harness>>) =>
  h.doubles.calls.filter(call => call.kind === 'activate').map(call => call.detail as { prompt: string; continuation: unknown; phaseId: string });

test('launch-new-session: the Builder is activated on the boot with its grant, and the Execution waits for its start receipt', async t => {
  const h = await harness(t, [pushed]);
  const opened = await h.open();
  assert.deepEqual(await walk(opened, 3), { kind: 'credential-confirmed', resume: false });
  assert.deepEqual(await opened.step({ kind: 'credential-confirmed', resume: false }), { kind: 'activated' });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.dispatch.phase, execution.start ?? null], ['reserved', 'activation-requested', null]);
  assert.deepEqual([opened.state.phase, opened.state.activated], ['activate', true]);
  assert.deepEqual(h.kinds().slice(-1), ['activate']);
  assert.deepEqual([activations(h)[0]!.continuation, activations(h)[0]!.phaseId], [null, 'builder-initial']);
});

test('launch-preserved-session: a recovery continues the session the previous Execution preserved (ADR 0016)', async t => {
  const h = await harness(t, [pushed]);
  const opened = await h.open();
  await walk(opened, 2);
  resumePreserved(opened);
  assert.deepEqual(await opened.step({ kind: 'revalidated' }), { kind: 'credential-confirmed', resume: true });
  assert.deepEqual(await opened.step({ kind: 'credential-confirmed', resume: true }), { kind: 'activated' });
  assert.deepEqual(activations(h)[0]!.continuation, { session: sessionRef(1) });
  assert.deepEqual([opened.state.phase, opened.state.activated], ['activate', true]);
  assert.equal((await h.record()).execution!.request.session?.mode, 'continue');
});

test('launch-preserved-session: a preserved session the Workers refuse is recorded, then a new session opens with the fallback prompt (ADR 0016)', async t => {
  const h = await harness(t, [pushed]);
  refuseContinuations(h);
  const opened = await h.open();
  await walk(opened, 2);
  const plan = resumePreserved(opened);
  assert.deepEqual(await opened.step({ kind: 'revalidated' }), { kind: 'credential-confirmed', resume: true });
  assert.deepEqual(await opened.step({ kind: 'credential-confirmed', resume: true }), { kind: 'session-refused' });
  const work = await h.record();
  assert.deepEqual([work.execution!.request.session?.mode, work.execution!.request.session?.reason], ['replace', 'WORKER_SESSION_UNAVAILABLE']);
  assert.equal(work.history.at(-1)?.event, 'session-resumption-refused');
  assert.deepEqual(h.observed.at(-1), { outcome: 'recovery-session-refused', reasons: ['WORKER_SESSION_UNAVAILABLE'] });
  assert.equal(opened.state.activated, false);
  assert.deepEqual(await opened.step({ kind: 'session-refused' }), { kind: 'activated' });
  assert.deepEqual([activations(h)[0]!.prompt, activations(h)[0]!.continuation], [plan.fallback!.prompt, null]);
  assert.deepEqual(h.kinds().slice(-2), ['activate-refused', 'activate']);
});

test('confirm-start: the start receipt is consumed, the Execution starts and its Builder works without review rounds', async t => {
  const h = await harness(t, [pushed]);
  const opened = await h.open();
  assert.deepEqual(await walk(opened, 4), { kind: 'activated' });
  assert.deepEqual(await opened.step({ kind: 'activated' }), { kind: 'working', review: false });
  const execution = (await h.record()).execution!;
  assert.equal(execution.state, 'started');
  assert.ok(execution.start);
  assert.equal(opened.state.phase, 'started');
  assert.deepEqual(h.observed.at(-1), { outcome: 'started', reasons: [] });
});

test('confirm-start: a start receipt of another invocation is not consumable: the Execution is held, with nothing started', async t => {
  const h = await harness(t, [pushed]);
  foreignReceipts(h);
  const opened = await h.open();
  await walk(opened, 4);
  assert.deepEqual(await opened.step({ kind: 'activated' }), { kind: 'held', receipt: 'conflict' });
  assert.deepEqual([(await h.record()).execution!.state, (await h.record()).execution!.start ?? null], ['reserved', null]);
  assert.equal(await opened.step({ kind: 'held', receipt: 'conflict' }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['held', 'START_RECEIPT_CONFLICT', true]);
  assert.deepEqual(h.observed.at(-1), { outcome: 'held', reasons: ['START_RECEIPT_CONFLICT'] });
});

test('review-handoffs: the handoffs of the working Builder go through review rounds until it hands off no more', async t => {
  const h = await harness(t, [pushed], { reviews: true });
  const opened = await h.open();
  assert.deepEqual(await walk(opened, 5), { kind: 'working', review: true });
  assert.deepEqual(await opened.step({ kind: 'working', review: true }), { kind: 'reviewed' });
  const execution = (await h.record()).execution!;
  assert.equal(execution.state, 'started');
  assert.equal(execution.review?.rounds.length, 2);
  assert.equal(opened.state.phase, 'review');
  assert.ok(h.kinds().includes('activate-spec'));
});

test('await-completion: a completed activation whose work is on origin ends the Execution, then stop-boot stops its boot and releases its Slot', async t => {
  const h = await harness(t, [pushed]);
  const opened = await h.open();
  await walk(opened, 5);
  assert.deepEqual(await opened.step({ kind: 'working', review: false }), { kind: 'returned' });
  assert.equal((await h.record()).execution!.end, null);
  assert.deepEqual(await opened.step({ kind: 'returned' }), { kind: 'ended' });
  let execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.end?.outcome, execution.slot.held], ['ended', 'completed', true]);
  assert.deepEqual(h.observed.at(-1), { outcome: 'preservation-accepted', reasons: [done] });
  assert.equal(await opened.step({ kind: 'ended' }), null);
  execution = (await h.record()).execution!;
  assert.deepEqual([execution.end?.cessation, execution.slot.held], ['confirmed', false]);
  assert.equal(opened.state.phase, 'stop');
  assert.deepEqual(h.kinds().slice(-3), ['gate', 'revoke', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'ended-slot-released', reasons: [] });
});

test('await-completion: work the gate never sees on origin ends the boot as a loss, which settles the Execution', async t => {
  const h = await harness(t, [{ kind: 'implement', head: done }]);
  const opened = await h.open();
  await walk(opened, 5);
  assert.deepEqual(await opened.step({ kind: 'working', review: false }), { kind: 'returned' });
  assert.deepEqual(await opened.step({ kind: 'returned' }), { kind: 'settled' });
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.slot.held],
    ['ended', 'failure', 'PRESERVATION_GATE_REFUSED', false],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'gate-loss-slot-released', reasons: ['HEAD_NOT_PUBLISHED'] });
  const recorded = h.kinds().length;
  assert.equal(await opened.step({ kind: 'settled' }), null);
  assert.equal(h.kinds().length, recorded, 'the conductor only ends');
  assert.equal(opened.state.phase, 'completed');
});

test('await-completion: a Builder that yields its boot asks for a planned swap, then swap-boot continues its session in a new boot', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 2, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, 'e'.repeat(40)), end: 'success' },
    pushed,
  ]);
  const opened = await h.open();
  await walk(opened, 5);
  h.mono.advance(3000_000);
  assert.deepEqual(await opened.step({ kind: 'working', review: false }), { kind: 'boot-swap' });
  assert.equal(opened.state.phase, 'completed');
  assert.deepEqual(h.observed.at(-1), { outcome: 'boot-swap-requested', reasons: ['delivered'] });
  assert.deepEqual(await opened.step({ kind: 'boot-swap' }), { kind: 'working', review: false });
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.swaps?.[0]?.outcome?.status], ['started', 'swapped']);
  assert.equal(execution.dispatch.boot, execution.swaps![0]!.outcome?.toBoot);
  assert.equal(opened.state.phase, 'swap');
  assert.deepEqual(activations(h).at(-1)!.phaseId, 'builder-continuation');
});

test('publish-in-boot: a verified Execution publishes in its own boot before it ends, and a failed publication does not stop the end', async t => {
  const h = await harness(t, [pushed], { reviews: true, publishInBoot: true });
  const opened = await h.open();
  await walk(opened, 5);
  assert.deepEqual(await opened.step({ kind: 'working', review: true }), { kind: 'reviewed' });
  assert.deepEqual(await opened.step({ kind: 'reviewed' }), { kind: 'publishing' });
  assert.ok((await h.record()).history.some(item => item.event === 'review-verified'));
  assert.deepEqual(await opened.step({ kind: 'publishing' }), { kind: 'published' });
  assert.equal(opened.state.phase, 'publish');
  assert.deepEqual(h.observed.at(-1), { outcome: 'in-boot-publication-failed', reasons: ['NOT_IN_THESE_SCENARIOS'] });
  assert.deepEqual(await opened.step({ kind: 'published' }), { kind: 'ended' });
  assert.deepEqual([(await h.record()).execution!.end?.outcome, opened.state.phase], ['completed', 'completed']);
});

test('the conductor follows the machine through the review rounds to the end of the Execution', async t => {
  const h = await harness(t, [pushed], { reviews: true });
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['ended', 'completed', 'confirmed', false]);
  assert.equal(execution.review?.rounds.length, 2);
  assert.deepEqual(h.kinds(), [
    'prepare',
    'start',
    'start-reason',
    'issue',
    'activate',
    'write-context',
    'activate-standards',
    'activate-spec',
    'deliver-review-results',
    'deliver-review-results',
    'gate',
    'revoke',
    'stop',
  ]);
  assert.deepEqual(
    h.observed.map(item => item.outcome),
    ['started', 'reviewing', 'review-delivered', 'review-exempted', 'review-delivered', 'preservation-accepted', 'ended-slot-released'],
  );
});

test('the conductor follows the machine round a planned boot swap: the same Execution continues in a new boot and ends there', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 2, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, 'e'.repeat(40)), end: 'success' },
    { kind: 'implement', head: done, during: (remote, activation) => ((remote.refs ??= {})[(activation.pushPolicy as { branch: string }).branch] = done) },
  ]);
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  h.mono.advance(3000_000);
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.end?.outcome, execution.end?.cessation, execution.slot.held], ['ended', 'completed', 'confirmed', false]);
  assert.deepEqual(
    execution.swaps?.map(swap => swap.outcome?.status),
    ['swapped'],
  );
  assert.deepEqual(h.kinds(), [
    'prepare',
    'start',
    'start-reason',
    'issue',
    'activate',
    'deliver-boot-swap',
    'activate',
    'gate',
    'stop',
    'start',
    'start-reason',
    'activate',
    'gate',
    'revoke',
    'stop',
  ]);
  assert.deepEqual(
    h.observed.map(item => item.outcome),
    ['started', 'boot-swap-requested', 'boot-swap-due', 'preservation-accepted', 'boot-swapped', 'preservation-accepted', 'ended-slot-released'],
  );
});

test('the conductor follows the machine through the publication in the boot before the Execution ends', async t => {
  const h = await harness(t, [pushed], { reviews: true, publishInBoot: true });
  await (
    await h.conduct()
  ).done;
  const work = await h.record();
  assert.deepEqual([work.execution!.state, work.execution!.end?.outcome, work.execution!.slot.held], ['ended', 'completed', false]);
  assert.deepEqual(work.history.map(item => item.event).slice(-6), [
    'review-verified',
    'publication-evaluated',
    'preservation-accepted',
    'execution-ended',
    'boot-ended',
    'slot-released',
  ]);
  assert.deepEqual(
    h.observed.slice(-3).map(item => item.outcome),
    ['in-boot-publication-failed', 'preservation-accepted', 'ended-slot-released'],
  );
});

test('a start receipt that is not consumable holds the Execution, with its credentials withdrawn and nothing started', async t => {
  const h = await harness(t, [pushed]);
  foreignReceipts(h);
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.held?.code, execution.held?.nextStep],
    ['held', 'START_RECEIPT_CONFLICT', 'Start receipt was not consumable for this Execution.'],
  );
  assert.deepEqual([execution.start ?? null, execution.slot.held], [null, true]);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'issue', 'activate', 'deliver-withdraw-credential', 'revoke']);
  assert.deepEqual(h.observed, [{ outcome: 'held', reasons: ['START_RECEIPT_CONFLICT'] }]);
});

test('an end the preservation gate already recorded settles the Execution: the conductor only ends it, without a second end', async t => {
  const h = await harness(t, [{ kind: 'implement', head: done }]);
  await (
    await h.conduct()
  ).done;
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.slot.held],
    ['ended', 'failure', 'PRESERVATION_GATE_REFUSED', false],
  );
  assert.equal(work.history.filter(item => item.event === 'execution-ended').length, 1);
  assert.deepEqual(h.kinds().slice(-2), ['stop', 'revoke']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'gate-loss-slot-released', reasons: ['HEAD_NOT_PUBLISHED'] });
});

test('an end the boot swap already recorded settles the Execution: the conductor only ends it, without a second end', async t => {
  const h = await harness(t, guest => [
    { kind: 'work', head: main, dirty: 2, yields: 'directive' },
    { kind: 'publish', publish: pushWip(guest, 'e'.repeat(40)), end: 'success' },
  ]);
  // The Sandbox refuses the boot that would replace the swapped one.
  const start = h.doubles.sandbox.start;
  h.doubles.sandbox.start = async input => {
    if (!h.kinds().includes('deliver-boot-swap')) return start(input);
    h.doubles.calls.push({ kind: 'start' });
    return { status: 'failure', code: 'IMAGE_MISSING' };
  };
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  h.mono.advance(3000_000);
  await handle.done;
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual([execution.state, execution.end?.outcome, execution.end?.code, execution.slot.held], ['ended', 'failure', 'BOOT_SWAP_START_REFUSED', false]);
  assert.deepEqual(
    execution.swaps?.map(swap => swap.outcome?.status),
    ['failed'],
  );
  assert.equal(work.history.filter(item => item.event === 'execution-ended').length, 1);
  assert.deepEqual(h.kinds().slice(-3), ['stop', 'start', 'revoke']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'boot-swap-failed', reasons: ['BOOT_SWAP_START_REFUSED:IMAGE_MISSING'] });
});

test('a preserved session the Workers refuse: the conductor opens a new session with the fallback prompt and the Execution completes (ADR 0016)', async t => {
  const h = await harness(t, [pushed]);
  refuseContinuations(h);
  const opened = await h.open();
  // The recovery's plan is decided at the revalidation, before the credential is issued.
  const issue = h.doubles.ports.credentials.issue;
  h.doubles.ports.credentials.issue = async input => {
    resumePreserved(opened);
    return issue(input);
  };
  await opened.run();
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual([execution.state, execution.end?.outcome, execution.slot.held], ['ended', 'completed', false]);
  assert.deepEqual([execution.request.session?.mode, execution.request.session?.reason], ['replace', 'WORKER_SESSION_UNAVAILABLE']);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'issue', 'activate-refused', 'activate', 'gate', 'revoke', 'stop']);
  assert.equal(activations(h)[0]!.continuation, null);
  assert.deepEqual(
    h.observed.map(item => item.outcome),
    ['recovery-session-refused', 'started', 'preservation-accepted', 'ended-slot-released'],
  );
});

/** A promise and the function that settles it: the moment a double reaches a step. */
const moment = () => {
  let reached!: () => void;
  const promise = new Promise<void>(resolve => (reached = resolve));
  return { promise, reached };
};
/** A Builder that keeps working until its activation is interrupted. */
const working: Script = { kind: 'hang', head: main };

test('a cancellation while the Builder works ends the Execution as stopped, with its boot ceased and its Slot released', async t => {
  const h = await harness(t, [working]);
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  assert.equal(handle.interrupt('cancelled'), 'interrupted');
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'stopped', 'WORK_CANCELLED', 'confirmed', false],
  );
  assert.equal(execution.credentialLifecycle?.reason, 'cancelled');
  assert.deepEqual(h.observed.at(-1), { outcome: 'cancelled-slot-released', reasons: ['WORK_CANCELLED'] });
});

test('a delivery while the Builder works ends the Execution, with its boot ceased and its Slot released', async t => {
  const h = await harness(t, [working]);
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  assert.equal(handle.interrupt('delivered'), 'interrupted');
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'failure', 'WORK_DELIVERED', 'confirmed', false],
  );
  assert.equal(execution.credentialLifecycle?.reason, 'delivered');
  assert.deepEqual(h.observed.at(-1), { outcome: 'delivered-slot-released', reasons: ['WORK_DELIVERED'] });
});

test('an environment that ends while the Builder works ends the Execution as a loss, recorded before its Slot is released', async t => {
  const h = await harness(t, [working]);
  const gone = moment();
  h.doubles.sandbox.awaitEnvironmentEnd = async () => {
    await gone.promise;
    return { reason: 'GUEST_TERMINATED', terminatedAt: null };
  };
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  gone.reached();
  await handle.done;
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'failure', 'SANDBOX_ENVIRONMENT_ENDED', 'confirmed', false],
  );
  assert.deepEqual(
    work.losses?.map(loss => loss.executionId),
    [execution.executionId],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'environment-ended-slot-released', reasons: ['SANDBOX_ENVIRONMENT_ENDED'] });
});

test('the timeout while the Builder works ends the Execution by timeout, with its boot ceased and its Slot released', async t => {
  const h = await harness(t, [working], { timeoutSeconds: 600 });
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  h.mono.advance(600_000);
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'timeout', 'EXECUTION_TIMEOUT', 'confirmed', false],
  );
  assert.equal(execution.credentialLifecycle?.reason, 'timeout');
  assert.deepEqual(h.observed.at(-1), { outcome: 'timeout-slot-released', reasons: ['EXECUTION_TIMEOUT'] });
});

test('an owner stop before the activation releases the Execution before its start, without consumption, once its boot ceased', async t => {
  const h = await harness(t);
  const start = h.doubles.sandbox.start;
  h.doubles.sandbox.start = async input => {
    const started = await start(input);
    h.ownerStop.stop();
    return started;
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['released', 'OWNER_STOPPED_BEFORE_ACTIVATION', false]);
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['revalidate'] });
});

test('an owner stop at the activation phase, when a request may have reached the worker, ends the Execution with an administrative stop', async t => {
  const h = await harness(t, [working]);
  // The launch fails once the owner stopped: the Host did not confirm the activation, so nothing proves no request reached the worker.
  h.doubles.ports.workers.activate = async () => {
    h.ownerStop.stop();
    throw new Error('WORKER_LAUNCH_ABORTED');
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.code, execution.held?.code, execution.start ?? null],
    ['ended', 'START_RECEIPT_OBSERVATION_NOT_COMPOSED', 'ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED', null],
  );
  assert.deepEqual(h.kinds(), ['prepare', 'start', 'start-reason', 'issue', 'revoke', 'stop']);
  assert.deepEqual(h.observed, [
    { outcome: 'held', reasons: ['ADMINISTRATIVE_STOP_CESSATION_UNCONFIRMED'] },
    { outcome: 'owner-stopped', reasons: ['activate'] },
  ]);
});

test('an owner stop while the Builder works ends the Execution with a clean administrative stop', async t => {
  const h = await harness(t, [working]);
  const started = h.observation('started');
  const handle = await h.conduct();
  await started;
  h.ownerStop.stop();
  await handle.done;
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'stopped', 'ADMINISTRATIVE_STOP', 'confirmed', false],
  );
  assert.equal(execution.credentialLifecycle?.reason, 'owner-stopped');
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['completed'] });
});

test('an unexpected error holds the Execution under the code of its phase, a proven non-start before any activation', async t => {
  const h = await harness(t);
  h.doubles.sandbox.start = async () => {
    throw new Error('SANDBOX_EXPLODED');
  };
  await (
    await h.conduct()
  ).done;
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['held', 'START_SANDBOX_EXPLODED', true]);
  assert.equal(
    execution.held?.nextStep,
    'No worker was launched; the reservation was released without consumption. The Slot stays occupied until the cessation of the boot is confirmed, ' +
      'by this stop or by a controller restart. Never retried automatically.',
  );
  assert.deepEqual(
    work.history.filter(item => item.event === 'execution-held').map(item => ('detail' in item ? item.detail : null)),
    ['START_SANDBOX_EXPLODED: SANDBOX_EXPLODED'],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'held', reasons: ['START_SANDBOX_EXPLODED'] });
  assert.equal(h.kinds().includes('stop'), false, 'no boot stands to stop');
});

test('an unexpected failure at the revalidation stops the boot and settles the hold with the confirmed cessation', async t => {
  const h = await harness(t);
  const opened = await h.open();
  const token = 'ghp_' + 'a'.repeat(36);
  h.facts.failure = new Error(`revalidation exploded (${token})`);
  await opened.run();
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual([execution.state, execution.slot.held, execution.held?.code], ['released', false, 'REVALIDATE_UNEXPECTED_FAILURE']);
  assert.equal(execution.held?.nextStep?.includes('The Slot stays occupied until the cessation of the boot is confirmed'), true);
  assert.deepEqual(h.kinds().filter(kind => kind === 'stop').length, 1, 'the boot is stopped right after the failure');
  assert.ok(work.history.some(item => item.event === 'slot-released' && item.executionId === execution.executionId));
  assert.equal(
    work.history.filter(item => item.event === 'execution-held').map(item => ('detail' in item ? item.detail : null))[0],
    'REVALIDATE_UNEXPECTED_FAILURE: revalidation exploded (***)',
  );
  const impediment = work.impediments.find(item => item.code === 'RECOVERY_BLOCKED');
  assert.ok(impediment?.nextStep.includes('REVALIDATE_UNEXPECTED_FAILURE'), impediment?.nextStep);
  assert.deepEqual(
    execution.recovery?.map(item => [item.trigger, item.decision, item.cessation.result, item.code]),
    [['unexpected-failure', 'blocked', 'confirmed', 'REVALIDATE_UNEXPECTED_FAILURE']],
  );
  assert.equal(h.kinds().includes('activate'), false, 'no Builder was activated');
});

test('an origin the preparation cannot read releases the Execution before its start, with nothing booted', async t => {
  const h = await harness(t);
  h.access.repository.findPublication = async () => {
    throw new Error('GITHUB_DOWN');
  };
  await (
    await h.conduct()
  ).done;
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.nextStep, execution.slot.held], ['released', 'ORIGIN_NOT_READ', false]);
  assert.deepEqual(h.kinds(), ['prepare']);
  assert.deepEqual(h.observed, [{ outcome: 'released-before-start', reasons: ['ORIGIN_NOT_READ'] }]);
});

test('the preparation reads the origin without the pull request listing: a listing above the gh limit does not stop it', async t => {
  const h = await harness(t);
  const read = h.access.repository.findPublication.bind(h.access.repository);
  h.access.repository.findPublication = async correlation =>
    correlation.association === false
      ? read(correlation)
      : {
          kind: 'unavailable',
          source: 'github-rest',
          observedAt: new Date().toISOString(),
          repository: correlation.repo.repository,
          completeness: 'incomplete',
          code: 'GITHUB_RESPONSE_TOO_LARGE',
          nextStep: 'synthetic',
        };
  const opened = await h.open();
  assert.deepEqual(await opened.prepare(), { kind: 'prepared' });
});

test('end-cancelled: a cancelled Execution records its end as stopped, then releases its Slot once its boot ceased', async t => {
  // The Execution's timeout clock is armed, and the cancellation stops it instead of waiting for the limit.
  const h = await harness(t, [working], { timeoutSeconds: 600 });
  const opened = await h.open();
  await walk(opened, 5);
  opened.handle.interrupt('cancelled');
  assert.equal(await opened.step({ kind: 'interrupted', by: 'cancelled' }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'stopped', 'WORK_CANCELLED', 'confirmed', false],
  );
  assert.equal(opened.state.phase, 'started');
  assert.deepEqual(h.observed.at(-1), { outcome: 'cancelled-slot-released', reasons: ['WORK_CANCELLED'] });
});

test('end-delivered: a delivered Work ends its Execution, then releases its Slot once its boot ceased', async t => {
  const h = await harness(t, [working]);
  const opened = await h.open();
  await walk(opened, 5);
  opened.handle.interrupt('delivered');
  assert.equal(await opened.step({ kind: 'interrupted', by: 'delivered' }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'failure', 'WORK_DELIVERED', 'confirmed', false],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'delivered-slot-released', reasons: ['WORK_DELIVERED'] });
});

test('end-environment-ended: the end of the environment records the observed end and the loss, then releases the Slot', async t => {
  // The Execution's timeout clock is armed, and the end of the environment stops it instead of waiting for the limit.
  const h = await harness(t, [working], { timeoutSeconds: 600 });
  const opened = await h.open();
  await walk(opened, 5);
  Object.assign(opened.state, { environmentEnd: { reason: 'GUEST_TERMINATED', terminatedAt: null }, interruption: 'environment-ended' });
  assert.equal(await opened.step({ kind: 'interrupted', by: 'environment-ended' }), null);
  const work = await h.record();
  const execution = work.execution!;
  assert.deepEqual(
    [execution.state, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'SANDBOX_ENVIRONMENT_ENDED', 'confirmed', false],
  );
  assert.deepEqual(
    work.losses?.map(loss => loss.executionId),
    [execution.executionId],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'environment-ended-slot-released', reasons: ['SANDBOX_ENVIRONMENT_ENDED'] });
});

test('end-by-timeout: the timeout records the end of the Execution, then releases its Slot once its boot ceased', async t => {
  const h = await harness(t, [working]);
  const opened = await h.open();
  await walk(opened, 5);
  assert.equal(await opened.step({ kind: 'interrupted', by: 'timeout' }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'timeout', 'EXECUTION_TIMEOUT', 'confirmed', false],
  );
  assert.deepEqual(h.observed.at(-1), { outcome: 'timeout-slot-released', reasons: ['EXECUTION_TIMEOUT'] });
});

test('administrative-stop: an owner stop after the activation checks the workspace, stops the boot and records a clean administrative stop', async t => {
  const h = await harness(t, [working]);
  const opened = await h.open();
  await walk(opened, 5);
  h.ownerStop.stop();
  assert.equal(await opened.step({ kind: 'owner-stop', activated: true }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual(
    [execution.state, execution.end?.outcome, execution.end?.code, execution.end?.cessation, execution.slot.held],
    ['ended', 'stopped', 'ADMINISTRATIVE_STOP', 'confirmed', false],
  );
  assert.deepEqual(h.kinds().slice(-3), ['gate', 'revoke', 'stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['started'] });
});

test('stop-before-activation: an owner stop before the activation releases the reservation without consumption once the boot ceased', async t => {
  const h = await harness(t);
  const opened = await h.open();
  assert.deepEqual(await walk(opened, 1), { kind: 'booted' });
  h.ownerStop.stop();
  assert.equal(await opened.step({ kind: 'owner-stop', activated: false }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['released', 'OWNER_STOPPED_BEFORE_ACTIVATION', false]);
  assert.deepEqual(h.kinds().slice(-1), ['stop']);
  assert.deepEqual(h.observed.at(-1), { outcome: 'owner-stopped', reasons: ['start'] });
});

test('hold: an unexpected failure holds the Execution under the code of its phase', async t => {
  const h = await harness(t);
  const opened = await h.open();
  await walk(opened, 1);
  assert.equal(await opened.step({ kind: 'failed', code: 'SANDBOX_EXPLODED', provenNonStart: false, message: 'SANDBOX_EXPLODED' }), null);
  const execution = (await h.record()).execution!;
  assert.deepEqual([execution.state, execution.held?.code, execution.slot.held], ['held', 'START_SANDBOX_EXPLODED', true]);
  assert.equal(execution.held?.nextStep, 'Execution outcome is uncertain at this phase; never retried automatically. Operator recovery (ticket 26).');
  assert.deepEqual(h.observed.at(-1), { outcome: 'held', reasons: ['START_SANDBOX_EXPLODED'] });
});

test('the preparation: an origin it cannot read is a refusal before the start, which then releases the Execution', async t => {
  const h = await harness(t);
  h.access.repository.findPublication = async () => {
    throw new Error('GITHUB_DOWN');
  };
  const opened = await h.open();
  assert.deepEqual(await opened.prepare(), { kind: 'refused', reasons: ['ORIGIN_NOT_READ'] });
  assert.equal((await h.record()).execution!.state, 'reserved');
  assert.equal(await opened.step({ kind: 'refused', reasons: ['ORIGIN_NOT_READ'] }), null);
  assert.equal((await h.record()).execution!.state, 'released');
  assert.deepEqual(h.observed, [{ outcome: 'released-before-start', reasons: ['ORIGIN_NOT_READ'] }]);
});

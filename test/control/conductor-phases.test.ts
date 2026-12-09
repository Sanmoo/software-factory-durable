import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize, readWork, recordDependencies, type WorkRecord } from '../../src/control/durable/admission.js';
import { admitExecution, holdExecution } from '../../src/control/durable/execution.js';
import { createConductor, openExecution, type ConductorDependencies } from '../../src/control/durable/conductor.js';
import { createOwnerStop } from '../../src/control/durable/owner-stop.js';
import { ticketOf } from '../../src/control/durable/ticket-comments.js';
import { workBranchName } from '../../src/control/rules/admission.js';
import type { AccessDependencies, DependencyEvaluation, ExecutionView } from '../../src/control/types.js';
import { githubDoubles, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { executionClock } from './budget-doubles.js';
import { app, executionDoubles, type Script } from './publication-doubles.js';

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

async function harness(t: { after(fn: () => Promise<void>): void }, scripts: Script[] = []) {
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
  const queue: Script[] = [...scripts];
  const doubles = executionDoubles(remote, queue, { clock: mono.clock, reviews: false });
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
  const facts = { authorization: true, dependencies: 'satisfied' as DependencyEvaluation['conclusion'], paused: false };
  const freshEvaluation = async (work: WorkRecord, conclusion = facts.dependencies) => {
    const attemptId = randomUUID();
    const evaluation = evaluated(attemptId, conclusion);
    await recordDependencies(session, work.work_id, evaluation);
    return { attemptId, evaluation };
  };
  const observed: { outcome: string; reasons: string[] }[] = [];
  const deps: ConductorDependencies = {
    session,
    access,
    ports: doubles.ports,
    readWorks: async () => [(await readWork(session, work_id))!],
    paused: async () => facts.paused,
    clock: mono.clock,
    ownerStop,
    observe: (_work, outcome, reasons = []) => observed.push({ outcome, reasons }),
    revalidateAuthorization: async () =>
      facts.authorization ? { ok: true, observedAt: new Date().toISOString() } : { ok: false, reasons: ['AUTHORIZATION_LABEL_ABSENT'] },
    freshEvaluation: work => freshEvaluation(work),
    appIdentity: async () => app,
    discover: () => Promise.reject(new Error('NOT_IN_THESE_SCENARIOS')),
    configuredScope: () => scope,
  };
  /** Reserves the Execution as the dispatcher does. */
  const reserve = async () => {
    const work = (await readWork(session, work_id))!;
    const { attemptId } = await freshEvaluation(work, 'satisfied');
    const text = await ticketOf(access, work);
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
      limits: {},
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
  return { doubles, facts, observed, open, conduct, record, kinds, evaluate, holdElsewhere };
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

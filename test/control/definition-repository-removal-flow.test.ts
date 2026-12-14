import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { OwnPullRequestFacts } from '../../src/code-repository/index.js';
import type {
  AccessDependencies,
  AdapterExecutionPorts,
  Control,
  ControlInput,
  ControlStatus,
  FactoryDefinitionInForce,
  FactoryDefinitionPort,
  ListView,
  ShowView,
  WorkView,
} from '../../src/control/types.js';
import { initialize } from '../../src/control/durable/admission.js';
import { openStore, type Session } from '../../src/control/durable/store.js';
import { githubDoubles, lambdaConfiguration, lambdaSandbox, manualClock, remoteIssue, scope, writtenContext, type Remote } from './doubles.js';
import { deliveryRepository, markDelivered, merged, ownFacts, seedPublishedWork } from './delivery-fixture.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: the real Control (its cycle desk, dispatcher, Pi Durable and SQLite). Doubled: GitHub (tracker and code repository), the Sandbox
// host, Workers and credentials, and the Factory definition in force, which the test applies through the port the production Host gives.
const removedCode = 'REPOSITORY_REMOVED_FROM_DEFINITION';
const second = '2'.repeat(40);
const third = '3'.repeat(40);

function executionDoubles(world: Remote, options: { hang: () => Promise<void>; calls: string[] }): AdapterExecutionPorts {
  const receipt = { workId: 'w', id: '99999999-2222-4333-8444-555555555555' };
  return {
    builder: { skillPack: 'factory-skills-v1', modelBudget: 'builder-v1', copyOutput: true, editSourceMaxBytes: 8192 },
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 1,
        configuration: lambdaConfiguration,
        sandbox: {
          ...lambdaSandbox(world),
          async prepare(input) {
            options.calls.push('prepare');
            return {
              status: 'success',
              environment: `env-${'c'.repeat(64)}` as never,
              seeds: [],
              checkout: {
                path: '/workspace/checkout',
                repository: input.checkout.repository,
                repositoryId: input.checkout.repositoryId,
                base: 'main',
                branch: input.checkout.branch,
                baseCommit: 'a'.repeat(40),
                origin: 'synthetic origin',
                reused: false,
                preparedAt: new Date().toISOString(),
              },
            };
          },
          async start() {
            options.calls.push('start');
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            options.calls.push('stop');
            return { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' } as never;
          },
        },
      },
    ],
    credentials: {
      async issue(context) {
        options.calls.push(`issue:${context.repository.installationId}`);
        return {
          delivery: { token: 'ghs_' + 'syntheticDefinitionRemoval0123456789' },
          metadata: {
            role: 'builder',
            purpose: 'builder-start',
            repository: 'acme/project',
            repositoryId: 3,
            installationId: context.repository.installationId,
            permissions: { metadata: 'read', contents: 'read', issues: 'read' },
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
          },
        };
      },
      async revoke() {
        return { kind: 'not-attempted' as const, nextStep: 'synthetic' };
      },
    },
    workers: {
      async activate(invocation) {
        options.calls.push('activate');
        const started = options.hang().then(() => ({
          receipt: { ...receipt, workId: invocation.context.workId },
          invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
          harness: 'pi' as const,
        }));
        const completed = started.then(() => ({ status: 'success' as const, receipt }));
        return { worker: invocation.context.invocationId, started, completed, close() {} };
      },
      writeReviewContext: writtenContext,
      async deliver(_worker, directive) {
        options.calls.push(`deliver:${directive.kind}`);
        return { status: directive.kind === 'credential' ? ('delivered' as const) : ('withdrawn' as const) };
      },
    },
  };
}

/** One Factory definition as the operator applies it: the commit and the executable repositories it declares (in `repositories`). */
type Applied = { commit: string; repositories: (typeof scope)[]; dependencyRepositories?: (typeof scope)[] };

/** The Factory definition port the Control receives: the composition in force is replaced at the end of a polling cycle, as production does. */
function definitionDoubles(context: { ports: AdapterExecutionPorts; access: AccessDependencies }) {
  const composed = (applied: Applied): FactoryDefinitionInForce => ({
    execution: context.ports,
    access: {
      ...context.access,
      repositories: applied.repositories,
      dependencyRepositories: applied.dependencyRepositories ?? [],
      sources: applied.repositories.map(item => ({ tracker: 'github' as const, repository: item.repository, discover: true })),
    },
  });
  let inForce: Applied = { commit: '1'.repeat(40), repositories: [scope] };
  let pending: Applied | null = null;
  // Every definition the test applied, and the commits an Execution holds: the composition of an older one stays while its Execution runs.
  const known = new Map<string, Applied>([[inForce.commit, inForce]]);
  const held = new Set<string>();
  const port: FactoryDefinitionPort = {
    commit: () => inForce.commit,
    async apply() {
      if (!pending) return null;
      inForce = pending;
      known.set(inForce.commit, inForce);
      pending = null;
      return { commit: inForce.commit, composed: composed(inForce) };
    },
    hold: commit => void held.add(commit),
    release: commit => void held.delete(commit),
    fixed: commit => {
      const found = commit === inForce.commit || held.has(commit) ? known.get(commit) : undefined;
      return found ? composed(found) : undefined;
    },
  };
  return { port, apply: (applied: Applied) => void (pending = applied) };
}

async function harness(
  t: { after(fn: () => Promise<void>): void },
  input: { remote: Remote; hang?: () => Promise<void>; seed?: (session: Session) => Promise<void> },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-removal-'));
  const github = githubDoubles(input.remote);
  const deliveryState: { pull: OwnPullRequestFacts | 'unavailable'; branch: Record<string, string> } = { pull: ownFacts(), branch: {} };
  const delivery = deliveryRepository(deliveryState);
  const calls: string[] = [];
  const execution = executionDoubles(input.remote, { hang: input.hang ?? (() => Promise.resolve()), calls });
  const time = manualClock();
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: {
      ...github.repository,
      readOwnMerge: delivery.repository.readOwnMerge!,
      cleanupBranch: delivery.repository.cleanupBranch!,
    },
    repositories: [scope],
    sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
  };
  if (input.seed) {
    const store = await openStore(join(dir, 'control.sqlite'));
    await initialize(store.session);
    await input.seed(store.session);
    await store.close();
  }
  const definition = definitionDoubles({ ports: execution, access });
  const control: Control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    execution,
    access,
    polling: { intervalSeconds: 60, clock: time.clock },
    definition: definition.port,
  });
  const stop = new AbortController();
  const running = time.watch(control.run(stop.signal));
  t.after(async () => {
    if (!stop.signal.aborted) stop.abort();
    await running;
    await rm(dir, { recursive: true, force: true });
  });
  await time.sleeping();
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const work = async (number = 3) => (await works()).find(item => item.ticket.number === number);
  const shown = async (work_id: string) => (await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const status = async () => (await control.inspect({ kind: 'status' })) as ControlStatus;
  const cycle = async () => {
    time.advance();
    await time.sleeping();
  };
  const until = (label: string, predicate: () => Promise<boolean> | boolean) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      20,
    );
  const accept = (request: ControlInput) => control.accept(request);
  return { control, github, delivery, pulls: deliveryState, calls, definition, time, works, work, shown, status, cycle, until, accept };
}

test(
  'a repository the definition removes stops its open Work with the Operator Impediment, never interrupting the Execution it fixed',
  { timeout: 120000 },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    t.after(() => release());
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await harness(t, { remote, hang: () => hang });
    await h.until('the Work of the repository is admitted and its Execution is dispatched', async () => {
      const state = (await h.work())?.execution?.state;
      return state === 'reserved' || state === 'started';
    });
    const work_id = (await h.work())!.work_id;

    // The operator merges a definition that no longer lists the repository: it is in force from the end of that cycle.
    h.definition.apply({ commit: second, repositories: [] });
    await h.cycle();
    await h.until('the Impediment of the removed repository', async () => Boolean((await h.work())?.impediments.some(item => item.code === removedCode)));
    const stopped = (await h.work())!;
    const impediment = stopped.impediments.find(item => item.code === removedCode)!;
    assert.deepEqual([impediment.owner, stopped.result, ['reserved', 'started'].includes(stopped.execution!.state)], ['operator', 'open', true]);
    assert.match(impediment.nextStep, /`repositories`/);
    assert.match(impediment.nextStep, new RegExp(`factory cancel ${work_id}`));
    assert.equal((await h.status()).impediments.codes[removedCode], 1, 'the status counts the Impediment');
    assert.deepEqual(
      (await h.shown(work_id)).work.impediments.map(item => item.code),
      [removedCode],
      'factory show lists it, with its next step',
    );

    // The Execution in progress ends with the definition (and the repository access) it fixed; nothing interrupts it.
    assert.equal(h.calls.includes('stop'), false, 'the removal interrupts nothing');
    release();
    await h.until('the Execution in progress ends', async () => (await h.work())?.execution?.state === 'ended');
    assert.deepEqual(
      [(await h.work())!.execution?.end?.cessation, h.calls.filter(call => call.startsWith('issue:'))],
      ['confirmed', ['issue:2']],
      'it ended with the definition it fixed: the credential it used is the access of that definition',
    );
    // The operator asks for another activity: the Work returns to the queue, and the Impediment is what keeps it from being dispatched.
    const requeued = await h.accept({
      request_id: 'scope-1',
      operation: 'update-scope',
      work_id,
      reason: 'Also cover the empty case.',
      origin: 'local-cli',
    });
    assert.equal((requeued as { outcome: string }).outcome, 'accepted');
    const activations = h.calls.filter(call => call === 'activate').length;
    const reads = h.github.calls.length;
    for (let pass = 0; pass < 3; pass += 1) await h.cycle();
    const queued = (await h.work())!;
    assert.deepEqual([queued.dispatch.state, queued.queue.pending], ['held', true]);
    assert.ok(queued.dispatch.reasons.includes(removedCode), queued.dispatch.reasons.join(','));
    assert.equal(h.calls.filter(call => call === 'activate').length, activations, 'nothing is dispatched for the Work');
    assert.deepEqual(h.github.calls.slice(reads), [], 'nothing of that repository is read or written');

    // A Ticket nobody has worked on yet is not admitted in a repository the definition no longer serves.
    remote.issues.push(remoteIssue(7));
    for (let pass = 0; pass < 3; pass += 1) await h.cycle();
    assert.equal(await h.work(7), undefined, 'no Ticket of the removed repository is admitted');
    assert.deepEqual(h.github.calls.slice(reads), [], 'the removed repository is not even listed');
  },
);

test(
  'the repository coming back lifts the Impediment by itself, and the Discovery that follows recovers a merge made meanwhile',
  { timeout: 120000 },
  async t => {
    const h = await harness(t, {
      remote: { pulls: {}, issues: [remoteIssue(3)] },
      seed: async session => {
        await seedPublishedWork(session);
      },
    });
    await h.until('the own pull request of the Work is read', () => h.delivery.calls.length > 0);
    const work_id = (await h.work())!.work_id;
    // The operator merges a definition without the repository.
    h.definition.apply({ commit: second, repositories: [] });
    await h.cycle();
    await h.until('the Impediment of the removed repository', async () => Boolean((await h.work())?.impediments.some(item => item.code === removedCode)));
    const reads = h.delivery.calls.length;
    const calls = h.github.calls.length;
    // A merge happens in the interval: the Factory neither reads it nor finishes the Work while the repository is out.
    h.pulls.pull = merged();
    for (let pass = 0; pass < 3; pass += 1) {
      await h.cycle();
      await h.until('nothing else of the removed repository is read', () => h.github.calls.length === calls);
    }
    const waiting = (await h.work())!;
    assert.deepEqual(
      [waiting.result, waiting.delivery?.merge ?? null, h.delivery.calls.length],
      ['open', null, reads],
      'the merge is not read while the removal lasts',
    );

    // The repository is back in the definition: the Impediment leaves and the Discovery that follows confirms the merge.
    h.definition.apply({ commit: third, repositories: [scope] });
    await h.cycle();
    await h.until('the Work delivered', async () => (await h.work())?.result === 'delivered');
    const delivered = (await h.work())!;
    assert.equal(
      delivered.impediments.some(item => item.code === removedCode),
      false,
      'the Impediment leaves by itself',
    );
    assert.deepEqual([delivered.delivery?.merge?.number, delivered.delivery?.merge?.headSha], [42, 'a'.repeat(40)]);
    assert.ok(
      delivered.history.some(item => item.event === 'repository-restored'),
      JSON.stringify(delivered.history.map(item => item.event)),
    );
    assert.equal(delivered.work_id, work_id);
  },
);

test('a repository moved to dependencyRepositories counts as removed for its open Works', { timeout: 120000 }, async t => {
  const h = await harness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3)] },
    seed: async session => {
      await seedPublishedWork(session);
    },
  });
  await h.until('the own pull request of the Work is read', () => h.delivery.calls.length > 0);
  h.definition.apply({ commit: second, repositories: [], dependencyRepositories: [scope] });
  await h.cycle();
  await h.until('the Impediment of the removed repository', async () => Boolean((await h.work())?.impediments.some(item => item.code === removedCode)));
  const reads = h.github.calls.length;
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  const work = (await h.work())!;
  assert.deepEqual([work.result, work.impediments.find(item => item.code === removedCode)?.owner], ['open', 'operator']);
  assert.deepEqual(h.github.calls.slice(reads), [], 'a dependency-only repository is read nowhere for the Work');
});

test('the Operator cancels the Work a removed repository stopped, and the Cleanup keeps the remote branch', { timeout: 120000 }, async t => {
  const h = await harness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3), remoteIssue(7)] },
    seed: async session => {
      await seedPublishedWork(session);
      await markDelivered(session, await seedPublishedWork(session, { number: 7, pr: 7 }), '2026-12-14T09:00:00.000Z');
    },
  });
  const work_id = (await h.work(3))!.work_id;
  const delivered_id = (await h.work(7))!.work_id;
  h.definition.apply({ commit: second, repositories: [] });
  await h.cycle();
  await h.until('the Impediment of the removed repository', async () => Boolean((await h.work(3))?.impediments.some(item => item.code === removedCode)));
  // `cancel` on the installation is the other exit of the Impediment: the Work is cancelled, and nothing else of it was.
  const cancelled = await h.accept({ request_id: 'cancel-1', operation: 'cancel', work_id, origin: 'local-cli' });
  assert.equal((cancelled as { outcome: string }).outcome, 'accepted');
  await h.until('the cancellation ceased', async () => {
    const work = await h.work(3);
    return work?.result === 'cancelled' && work.cancellation?.state === 'ceased';
  });
  const branchCalls = () => h.delivery.calls.filter(call => call.method === 'cleanupBranch').length;
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  assert.deepEqual([branchCalls(), (await h.work(3))!.impediments.some(item => item.code === removedCode)], [0, false]);
  // The Cleanup of the cancelled Work keeps the remote branch, with the refusal recorded.
  const plan = (await h.accept({
    request_id: 'cleanup-1',
    operation: 'cleanup-plan',
    work_id,
    select: ['remote-branch'],
    origin: 'local-cli',
  })) as { outcome: string; plan: { refusals: { target: string; code: string }[] } | null };
  assert.deepEqual([plan.outcome, plan.plan?.refusals.map(item => [item.target, item.code])], ['accepted', [['remote-branch', 'REMOTE_BRANCH_NOT_DELIVERED']]]);
  // A delivered Work of the same repository keeps its branch for the configuration that is out: the refusal that already exists.
  const deliveredPlan = (await h.accept({
    request_id: 'cleanup-2',
    operation: 'cleanup-plan',
    work_id: delivered_id,
    select: ['remote-branch'],
    origin: 'local-cli',
  })) as { outcome: string; plan: { refusals: { target: string; code: string }[] } | null };
  assert.deepEqual(
    deliveredPlan.plan?.refusals.map(item => [item.target, item.code]),
    [['remote-branch', 'REPOSITORY_NOT_CONFIGURED']],
  );
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  assert.equal(branchCalls(), 0, 'nothing of that repository is deleted');
});

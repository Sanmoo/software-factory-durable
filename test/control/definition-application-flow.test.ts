import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl, type ControlStatus, type FactoryDefinitionInForce, type FactoryDefinitionPort } from '../../src/control/index.js';
import type { AdapterExecutionPorts, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { openStore } from '../../src/control/durable/store.js';
import { installation } from '../../src/control/durable/documents.js';
import { githubDoubles, lambdaConfiguration, lambdaSandbox, manualClock, remoteIssue, scope, writtenContext, type Remote } from './doubles.js';
import { untilHolds } from '../runner/budget.js';

// Spec #967 at the Control boundary: a Factory definition applied at the end of a polling cycle becomes the definition in force with no
// pause and no restart; the Execution dispatched before it keeps the composition it fixed until it ends; the record keeps that commit; and
// the repositories of the applied definition are polled from the next cycle. Doubled: GitHub, the clock and the execution boundaries.

const builderPolicies = (copyOutput: boolean) => ({
  skillPack: 'factory-skills-v1' as const,
  modelBudget: 'builder-v1' as const,
  copyOutput,
  editSourceMaxBytes: 8192,
});
const otherScope = { ...scope, repository: 'acme/other', installationId: 3 };
const access = (repositories: (typeof scope)[]) => ({
  repositories,
  sources: repositories.map(item => ({ tracker: 'github' as const, repository: item.repository, discover: true })),
});

function executionDoubles(world: Remote, options: { hangStart: Promise<void> }) {
  const activations: { copyOutput: boolean | undefined; executionId: string }[] = [];
  const ports: AdapterExecutionPorts = {
    builder: builderPolicies(true),
    sandboxes: [
      {
        adapter: 'sandbox',
        capacity: 2,
        configuration: lambdaConfiguration,
        sandbox: {
          ...lambdaSandbox(world),
          async prepare(input) {
            return {
              status: 'success',
              environment: `env-${'c'.repeat(64)}` as never,
              seeds: [{ name: 'factory/skill-pack/factory-skills-v1', manifestSha256: 'f'.repeat(64), reused: false }],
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
            return { status: 'success', boot: 'boot-11111111-2222-4333-8444-555555555555' as never };
          },
          async stop() {
            return { status: 'success', cessationConfirmed: true, termination: 'unconfirmed', guestFinalization: 'observed' } as never;
          },
        },
      },
    ],
    credentials: {
      async issue() {
        return {
          delivery: { token: 'ghs_syntheticBuilderGrant0123456789' },
          metadata: {
            role: 'builder' as const,
            purpose: 'builder-start' as const,
            repository: 'acme/project',
            repositoryId: 3,
            installationId: 2,
            permissions: { metadata: 'read' as const, contents: 'read' as const, issues: 'read' as const },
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
        activations.push({ copyOutput: invocation.copyOutput, executionId: invocation.context.executionId });
        const started = options.hangStart.then(() => ({
          receipt: { workId: invocation.context.workId, id: '99999999-2222-4333-8444-555555555555' },
          invocation: { executionId: invocation.context.executionId, invocationId: invocation.context.invocationId },
          harness: 'pi' as const,
        }));
        return {
          worker: invocation.context.invocationId,
          started,
          completed: started.then(() => ({
            status: 'success' as const,
            receipt: { workId: invocation.context.workId, id: '99999999-2222-4333-8444-555555555555' },
          })),
          close() {},
        };
      },
      writeReviewContext: writtenContext,
      async deliver(_worker, directive) {
        return { status: directive.kind === 'credential' ? ('delivered' as const) : ('withdrawn' as const) };
      },
    },
  };
  return { ports, activations };
}

/** The definition port of the test: `next` is applied by the first cycle that asks, and composes what the test gives. */
function definitionPort(started: { commit: string; composed: FactoryDefinitionInForce }) {
  let inForce = started;
  let pending: { commit: string; composed: FactoryDefinitionInForce } | undefined;
  const held = new Map<string, { composed: FactoryDefinitionInForce; executions: number }>();
  const port: FactoryDefinitionPort = {
    commit: () => inForce.commit,
    async apply() {
      if (!pending) return null;
      const applied = pending;
      pending = undefined;
      inForce = applied;
      return { commit: applied.commit, composed: applied.composed };
    },
    hold(commit) {
      const fixed = held.get(commit);
      if (fixed) fixed.executions += 1;
      else if (commit === inForce.commit) held.set(commit, { composed: inForce.composed, executions: 1 });
    },
    release(commit) {
      const fixed = held.get(commit);
      if (!fixed) return;
      fixed.executions -= 1;
      if (fixed.executions <= 0) held.delete(commit);
    },
    fixed(commit) {
      return (commit === inForce.commit ? inForce.composed : held.get(commit)?.composed) as FactoryDefinitionInForce | undefined;
    },
  };
  return { port, held, inForce: () => inForce, schedule: (entry: { commit: string; composed: FactoryDefinitionInForce }) => void (pending = entry) };
}

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, input: { hang?: Promise<void>; definition?: FactoryDefinitionPort }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-'));
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  const execution = executionDoubles(remote, { hangStart: input.hang ?? Promise.resolve() });
  const time = manualClock();
  const control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    execution: execution.ports,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
    ...(input.definition ? { definition: input.definition } : {}),
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  t.after(async () => {
    if (!stop.signal.aborted) {
      stop.abort();
      await running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const status = async () => (await control.inspect({ kind: 'status' })) as ControlStatus;
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const show = async (work_id: string) => (await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const cycle = async () => {
    time.advance();
    await time.sleeping();
  };
  return { github, execution, status, works, show, cycle, storagePath };
}

test(
  'spec #967: the definition applied at the end of a cycle never reaches the Execution already dispatched, and governs the next one',
  { timeout: 120000 },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    // A failure before the release must not leave the Builder (and the owner stop) waiting for ever.
    t.after(() => release());
    const second = remoteIssue(7);
    second.ref = { ...second.ref, repository: 'acme/other', repositoryId: 4 };
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3), second] };
    const first: { commit: string; composed: FactoryDefinitionInForce } = { commit: '1'.repeat(40), composed: {} };
    const next: { commit: string; composed: FactoryDefinitionInForce } = { commit: '2'.repeat(40), composed: {} };
    const definition = definitionPort(first);
    const h = await harness(t, remote, { hang, definition: definition.port });
    // The definitions the port composes keep the test's own boundaries and access: only the commit and the repositories change.
    const inForce = (composed: FactoryDefinitionInForce) => {
      composed.execution = h.execution.ports;
      composed.access = {
        tracker: h.github.tracker,
        repository: h.github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      };
      return composed;
    };
    inForce(first.composed);
    const applied = inForce(next.composed);
    // The applied definition composes DIFFERENT Builder policies: only the definition the Execution fixed explains its activation.
    applied.execution = { ...h.execution.ports, builder: builderPolicies(false) };
    await untilHolds(
      'the Execution of the first repository is dispatched',
      async () => (await h.works()).some(work => work.execution?.state === 'reserved' || work.execution?.state === 'started'),
      5,
    );
    const [runningWork] = await h.works();
    assert.equal(runningWork!.execution!.definitionCommit, first.commit, 'the record keeps the commit the Execution fixed');
    assert.equal((await h.show(runningWork!.work_id)).chain.executions[0]!.definitionCommit, first.commit, 'factory show names it');

    // A cycle reads the applied definition and turns it into the one in force at its end: nothing stops, nothing is paused, and the
    // Execution in progress keeps the commit it fixed.
    applied.access = { ...applied.access!, repositories: [scope, otherScope], sources: access([scope, otherScope]).sources };
    // The developer merges the definition now: the port has it from the next cycle on.
    definition.schedule({ commit: next.commit, composed: applied });
    await h.cycle();
    assert.equal(definition.port.commit(), next.commit, 'the applied definition is the one in force in the same owner');
    const status = await h.status();
    assert.equal(status.paused, false, 'an application never pauses the installation');
    assert.deepEqual(
      (status.definitionTransitions ?? []).map(item => [item.work_id, item.commit]),
      [[runningWork!.work_id, first.commit]],
      'the Execution in progress is shown with the commit it fixed while it differs from the one in force',
    );

    // Its Builder activation, after the application, carries the Builder policies of the definition the Execution fixed.
    release();
    for (let cycle = 0; cycle < 4 && (await h.works()).find(work => work.work_id === runningWork!.work_id)?.execution?.state !== 'ended'; cycle += 1)
      await h.cycle();
    assert.equal(
      (await h.works()).find(work => work.work_id === runningWork!.work_id)?.execution?.state,
      'ended',
      `the Execution of the first repository ends: ${JSON.stringify((await h.works()).find(work => work.work_id === runningWork!.work_id))}`,
    );
    assert.deepEqual(
      h.execution.activations.map(item => [item.executionId, item.copyOutput]),
      [[runningWork!.execution!.executionId, true]],
      'the activation kept the Builder policies of the definition the Execution fixed',
    );

    // The repository the applied definition adds is admitted from the cycle after the application (its own dispatch needs the next
    // polling round of the new repository, which this flow test does not narrate).
    for (let cycle = 0; cycle < 8 && !(await h.works()).some(work => work.repository.repository === 'acme/other'); cycle += 1) await h.cycle();
    const admitted = (await h.works()).find(work => work.repository.repository === 'acme/other');
    assert.ok(admitted, 'a repository the applied definition adds is admitted from the next cycle');
    assert.deepEqual((await h.status()).polling.repositories.map(item => item.repository).sort(), ['acme/other', 'acme/project']);
  },
);

test('spec #967: the automatic pause a former Release recorded is discarded at the start, and the installation is not paused', { timeout: 120000 }, async t => {
  const remote: Remote = { pulls: {}, issues: [] };
  const github = githubDoubles(remote);
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'control.sqlite');
  // A storage the former Release stopped with the automatic pause of an application recorded on it.
  const before = await openControl({ storagePath, runtimeInventory: 'empty' });
  const stopping = new AbortController();
  const ended = before.run(stopping.signal);
  stopping.abort();
  await ended;
  const store = await openStore(storagePath);
  await store.session.commit(async tx => {
    const document = await tx.doc(installation);
    (document as unknown as { factoryDefinitionPause?: unknown }).factoryDefinitionPause = { commit: '3'.repeat(40) };
  }, BACKGROUND_CONTEXT);
  await store.close();

  const time = manualClock();
  const control = await openControl({
    storagePath,
    runtimeInventory: 'empty',
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    polling: { intervalSeconds: 60, clock: time.clock },
  });
  const stop = new AbortController();
  const running = control.run(stop.signal);
  t.after(async () => {
    if (!stop.signal.aborted) stop.abort();
    await running;
  });
  await untilHolds('the controller answers', async () => 'controller_run_id' in (await control.inspect({ kind: 'status' })), 5);
  const status = (await control.inspect({ kind: 'status' })) as ControlStatus;
  assert.equal(status.paused, false, 'the pause a former Release left for an application is discarded at the start');
  stop.abort();
  await running;
  const after = await openStore(storagePath);
  t.after(() => after.close().catch(() => {}));
  const kept = await after.session.snapshot(installation, BACKGROUND_CONTEXT);
  assert.equal('factoryDefinitionPause' in (kept as unknown as Record<string, unknown>), false, 'nothing of it stays in the storage');
});

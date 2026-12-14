import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  openControl,
  type AdapterExecutionPorts,
  type ControlStatus,
  type FactoryDefinitionInForce,
  type FactoryDefinitionPort,
  type ListView,
  type ShowView,
  type WorkView,
} from '../../src/control/index.js';
import { liveFactoryDefinition } from '../../src/entrypoints/factory-definition.js';
import { githubDoubles, lambdaConfiguration, lambdaSandbox, manualClock, remoteIssue, scope, writtenContext, type Remote } from '../control/doubles.js';
import { remainingMs, untilHolds } from '../runner/budget.js';

// A Factory definition applied at the end of a polling cycle becomes the definition in force with no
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
  const issuances: { installationId: number | undefined; executionId: string }[] = [];
  const ports: AdapterExecutionPorts = {
    builder: { ...builderPolicies(true), modelBudget: 'builder-v1' },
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
      async issue(context) {
        issuances.push({ installationId: context.repository.installationId, executionId: context.executionId });
        return {
          delivery: { token: 'ghs_' + 'syntheticBuilderGrant0123456789' },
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
  return { ports, activations, issuances };
}

type HarnessContext = { root: string; github: ReturnType<typeof githubDoubles>; execution: ReturnType<typeof executionDoubles> };

async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  input: { hang?: Promise<void>; definition?: (context: HarnessContext) => FactoryDefinitionPort },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-definition-'));
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  const execution = executionDoubles(remote, { hangStart: input.hang ?? Promise.resolve() });
  const time = manualClock();
  const definition = input.definition?.({ root: dir, github, execution });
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
    ...(definition ? { definition } : {}),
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
  return { github, execution, status, works, show, cycle, storagePath, dir };
}

test(
  'the definition applied at the end of a cycle never reaches the Execution already dispatched, and governs the next one',
  { timeout: remainingMs() },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    // A failure before the release must not leave the Builder (and the owner stop) waiting for ever.
    t.after(() => release());
    const second = remoteIssue(7);
    second.ref = { ...second.ref, repository: 'acme/other', repositoryId: 4 };
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3), second] };
    const first = '1'.repeat(40);
    const next = '2'.repeat(40);
    // The Factory definition as a repository gives it: a factory.yaml at a commit of its branch, and the composition this Host has of it.
    // The port is the production one, driven through its tip reader and its composer.
    const definitionText = (model: string) => `schemaVersion: 1
models:
  builder: {provider: synthetic, model: ${model}}
  standards: {provider: synthetic, model: standards-model}
  spec: {provider: synthetic, model: spec-model}
  triager: {provider: synthetic, model: triager-model}
repositories: []
ticketSources: []
`;
    const tip = { commit: first };
    const composition = (context: HarnessContext, model: string): FactoryDefinitionInForce => ({
      execution: model === 'first-model' ? context.execution.ports : { ...context.execution.ports, builder: builderPolicies(false) },
      access: {
        tracker: context.github.tracker,
        repository: context.github.repository,
        // The applied definition changes the installation, the Execution timeout and the budgets of the repository too: an Execution keeps
        // the access it fixed.
        repositories:
          model === 'first-model'
            ? [{ ...scope, timeoutSeconds: 111, builderBudget: { requests: 11 } }]
            : [{ ...scope, installationId: 99, timeoutSeconds: 999, builderBudget: { requests: 99 } }, otherScope],
        sources: access(model === 'first-model' ? [scope] : [scope, otherScope]).sources,
      },
    });
    const h = await harness(t, remote, {
      hang,
      definition: context =>
        liveFactoryDefinition(
          context.root,
          {
            report: { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first },
            composed: composition(context, 'first-model'),
          },
          async () => ({ kind: 'read', commit: tip.commit, text: definitionText(tip.commit === first ? 'first-model' : 'second-model') }),
          async definition => ({ status: 'composed', composed: composition(context, definition.models.builder.model) }),
        ),
    });
    await untilHolds(
      'the Execution of the first repository is dispatched',
      async () => (await h.works()).some(work => work.execution?.state === 'reserved' || work.execution?.state === 'started'),
      5,
    );
    const [runningWork] = await h.works();
    assert.equal(runningWork!.execution!.definitionCommit, first, 'the record keeps the commit the Execution fixed');
    assert.equal((await h.show(runningWork!.work_id)).chain.executions[0]!.definitionCommit, first, 'factory show names it');

    // A cycle reads the applied definition and turns it into the one in force at its end: nothing stops, nothing is paused, and the
    // Execution in progress keeps the commit it fixed.
    tip.commit = next;
    await h.cycle();
    assert.equal((await h.works()).filter(work => work.execution?.state === 'started' || work.execution?.state === 'reserved').length, 1);
    const status = await h.status();
    assert.equal(status.paused, false, 'an application never pauses the installation');
    assert.deepEqual(
      (status.definitionTransitions ?? []).map(item => [item.work_id, item.commit]),
      [[runningWork!.work_id, first]],
      'the Execution in progress is shown with the commit it fixed while it differs from the one in force',
    );
    // Its timeout and its Builder budget are the ones the definition it fixed gave, never the ones applied now.
    const fixedExecution = (await h.works()).find(work => work.work_id === runningWork!.work_id)!.execution!;
    assert.ok(fixedExecution.timing, 'the Execution records its timing');
    assert.deepEqual(
      [fixedExecution.timing!.timeoutSeconds, fixedExecution.request.policies.builderBudget?.requests],
      [111, 11],
      'the Execution kept the timeout and the budget of the definition it fixed',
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
    assert.deepEqual(
      h.execution.issuances.map(item => [item.executionId, item.installationId]),
      [[runningWork!.execution!.executionId, 2]],
      'the credential of that activation was issued for the repository access the Execution fixed, not for the one applied later',
    );

    // The repository the applied definition adds is admitted from the cycle after the application (its own dispatch needs the next
    // polling round of the new repository, which this flow test does not narrate).
    for (let cycle = 0; cycle < 8 && !(await h.works()).some(work => work.repository.repository === 'acme/other'); cycle += 1) await h.cycle();
    const admitted = (await h.works()).find(work => work.repository.repository === 'acme/other');
    assert.ok(admitted, 'a repository the applied definition adds is admitted from the next cycle');
    assert.deepEqual((await h.status()).polling.repositories.map(item => item.repository).sort(), ['acme/other', 'acme/project']);
  },
);

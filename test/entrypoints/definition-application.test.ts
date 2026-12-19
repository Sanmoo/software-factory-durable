import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { FactoryDefinitionInForce, FactoryDefinitionPort } from '../../src/control/index.js';
import { liveFactoryDefinition, type FactoryDefinitionReport } from '../../src/entrypoints/factory-definition.js';
import { definitionHarness, type DefinitionContext } from '../control/definition-fixture.js';
import { remoteIssue, scope, type Remote } from '../control/doubles.js';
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
    const composition = (context: DefinitionContext, model: string): FactoryDefinitionInForce => ({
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
    const h = await definitionHarness(t, {
      remote,
      capacity: 2,
      hang: () => hang,
      definition: context => ({
        port: liveFactoryDefinition(
          context.root,
          {
            report: { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first },
            composed: composition(context, 'first-model'),
          },
          async () => ({ kind: 'read', commit: tip.commit, text: definitionText(tip.commit === first ? 'first-model' : 'second-model') }),
          async definition => ({ status: 'composed', composed: composition(context, definition.models.builder.model) }),
        ),
      }),
    });
    await untilHolds(
      'the Execution of the first repository is dispatched',
      async () => (await h.works()).some(work => work.execution?.state === 'reserved' || work.execution?.state === 'started'),
      5,
    );
    const [runningWork] = await h.works();
    assert.equal(runningWork!.execution!.definitionCommit, first, 'the record keeps the commit the Execution fixed');
    assert.equal((await h.shown(runningWork!.work_id)).chain.executions[0]!.definitionCommit, first, 'factory show names it');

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

test(
  'a definition commit that keeps the factory.yaml text opens no transition and the Executions keep the commit they fixed',
  { timeout: remainingMs() },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    t.after(() => release());
    const first = '1'.repeat(40);
    const next = '2'.repeat(40);
    const text = `schemaVersion: 1
models:
  builder: {provider: synthetic, model: first-model}
  standards: {provider: synthetic, model: standards-model}
  spec: {provider: synthetic, model: spec-model}
  triager: {provider: synthetic, model: triager-model}
repositories: []
ticketSources: []
`;
    let tip = { commit: first, text };
    const composition = (context: DefinitionContext): FactoryDefinitionInForce => ({
      execution: context.execution.ports,
      access: { tracker: context.github.tracker, repository: context.github.repository, repositories: [scope], sources: access([scope]).sources },
    });
    let port: (FactoryDefinitionPort & { report(): FactoryDefinitionReport }) | undefined;
    const h = await definitionHarness(t, {
      remote: { pulls: {}, issues: [remoteIssue(3), remoteIssue(4)] },
      capacity: 2,
      hang: () => hang,
      definition: context => {
        writeFileSync(
          join(context.root, 'factory.applied.json'),
          JSON.stringify({ repository: 'acme/factory-definition', branch: 'main', commit: first, text }),
          {
            mode: 0o600,
          },
        );
        const created = liveFactoryDefinition(
          context.root,
          { report: { repository: 'acme/factory-definition', branch: 'main', installationId: 7, commit: first }, composed: composition(context) },
          async () => ({ kind: 'read', commit: tip.commit, text: tip.text }),
          async () => ({ status: 'composed', composed: composition(context) }),
        );
        port = created;
        return { port: created };
      },
    });
    await h.until(
      'the two Executions are dispatched',
      async () => (await h.works()).filter(work => ['reserved', 'started'].includes(work.execution?.state ?? '')).length === 2,
    );
    tip = { commit: next, text };
    await h.cycle();
    const status = await h.status();
    assert.equal(port?.commit(), first, 'the commit in force stays the last application');
    assert.equal(status.definitionTransitions, undefined, 'a commit that keeps the factory.yaml text opens no transition');
    assert.deepEqual(
      (await h.works()).map(work => work.execution?.definitionCommit),
      [first, first],
      'the Executions keep the commit they fixed',
    );
    assert.equal(port?.report().commit, first, 'the report keeps the copy commit');
    assert.equal(port?.report().tip, undefined);
  },
);

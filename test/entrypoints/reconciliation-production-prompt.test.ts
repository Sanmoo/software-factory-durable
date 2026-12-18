import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { productionBuilderPrompt, productionProfile } from '../../src/entrypoints/release.js';
import type { ListView, WorkView } from '../../src/control/index.js';
import { openControl } from '../control/flow-storage.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from '../control/doubles.js';
import { app, executionDoubles, humanPush, leasedPublish, updateScope, wipCorrection, type Activation } from '../control/publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: real Control + Pi Durable + temporary SQLite, with the Builder system prompt the controller composition injects
// (`productionBuilderPrompt`) chosen for every Builder activation from its phase and exact tool set, as the real Workers do before launch.
// Doubled: GitHub (with Git lease semantics on the own branch), clock, the Lambda Sandbox, Workers (scripted Builder), credentials.
const factory = 'd'.repeat(40);
const updated = 'e'.repeat(40);
const reconciled = 'f'.repeat(40);
const human = '1'.repeat(40);

test('a human push is incorporated by a reconciliation launched under the production Builder prompt, the implementation one, never refused as an unsupported session mode', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const dir = await mkdtemp(join(tmpdir(), 'factory-reconciliation-prompt-'));
  const github = githubDoubles(remote);
  const execution = executionDoubles(
    remote,
    [
      { kind: 'implement', head: factory },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
      // The update's boot clones the human tip; its gate correction publishes the update on top of it, then the reconciliation runs.
      { kind: 'implement', head: updated },
      wipCorrection(updated),
      { kind: 'implement', head: reconciled },
      { kind: 'publish', publish: leasedPublish, end: 'success' },
    ],
    { builderPrompt: productionBuilderPrompt },
  );
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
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
  const running = control.run(stop.signal);
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    stop.abort();
    await running;
    await rm(dir, { recursive: true, force: true });
  });
  await time.sleeping();
  const work = async () => ((await control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  // Bounded by the runner budget, never an iteration count.
  const settle = (predicate: () => Promise<boolean>, label: string) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  await settle(async () => (await work())?.publication?.state === 'published', 'first publication');
  const { work_id, branch } = await work();
  humanPush(remote, branch!, human);
  await updateScope(control, work_id);
  // A refused activation stops the wait at once: the assertions below then say what happened instead of the budget running out.
  await settle(async () => {
    const current = await work();
    const done = current.publication?.state === 'published' && current.publication.verified?.head === reconciled;
    return done || current.impediments.length > 0 || JSON.stringify(current).includes('BUILDER_SESSION_MODE_UNSUPPORTED');
  }, 'incorporated and published, or stopped');
  const final = await work();
  assert.ok(!final.impediments.length, JSON.stringify(final.impediments));
  assert.ok(!JSON.stringify(final).includes('BUILDER_SESSION_MODE_UNSUPPORTED'));
  assert.equal(final.publication?.verified?.head, reconciled, 'the reconciled head is the published one');
  const activations = execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const reconciliations = activations.filter(item => item.phaseId === 'builder-reconciliation');
  assert.equal(reconciliations.length, 1, 'one reconciliation');
  assert.equal(reconciliations[0]!.systemPrompt, productionProfile.prompts.builder);
  assert.deepEqual(
    activations.filter(item => item.systemPrompt === undefined).map(item => item.phaseId),
    [],
    'every Builder activation of the Work launched with its production prompt',
  );
});

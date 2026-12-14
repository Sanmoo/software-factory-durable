import assert from 'node:assert/strict';
import { test } from 'node:test';
import { repositoryRemovedImpediment, type WorkView } from '../../src/control/index.js';
import { definitionHarness, seedUnpublishedClaim, type DefinitionContext } from '../control/definition-fixture.js';
import { definitionFlow, type DefinitionContent } from './definition-flow.js';
import { markDelivered, merged, seedPublishedWork } from '../control/delivery-fixture.js';
import { remainingMs } from '../runner/budget.js';
import { remoteIssue, scope, type Remote } from '../control/doubles.js';

// Flow level: the real Control (its cycle desk, dispatcher, Pi Durable and SQLite) and the production Factory definition port, whose branch read
// and composition the test supplies as the Host does. Doubled: GitHub (tracker and code repository), the Sandbox host, Workers and credentials.

/**
 * The definition branch of the flow: the production port over the installation root the harness creates, with the document the test last
 * published composed into the Control's access.
 */
const definitionOf = (initial: DefinitionContent) => (context: DefinitionContext) => {
  const flow = definitionFlow({ root: context.root, ports: context.execution.ports, access: context.access, content: initial });
  return { port: flow.port, handle: flow };
};
const appSource = { tracker: 'github' as const, repository: scope.repository, discover: true };
const openDefinition = () => definitionOf({ repositories: [scope], sources: [appSource] });

const impedimentIn = (work?: WorkView) => work?.impediments.find(item => item.code === repositoryRemovedImpediment);
/** Waits until the Work of the removed repository carries the Impediment while the factory keeps cycling. */
const untilImpediment = (
  h: { until(label: string, predicate: () => Promise<boolean> | boolean): Promise<void>; work(number?: number): Promise<WorkView | undefined> },
  number?: number,
) => h.until('the Impediment of the removed repository', async () => Boolean(impedimentIn(await h.work(number))));

test(
  'a repository the definition removes stops its open Work with the Operator Impediment, never interrupting the Execution it fixed',
  { timeout: remainingMs() },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    t.after(() => release());
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await definitionHarness(t, { remote, hang: () => hang, definition: openDefinition() });
    await h.until('the Work of the repository is admitted and its Execution is dispatched', async () => {
      const state = (await h.work())?.execution?.state;
      return state === 'reserved' || state === 'started';
    });
    const work_id = (await h.work())!.work_id;

    // The operator merges a definition that no longer lists the repository: it is in force from the end of that cycle.
    h.definition.publish({ repositories: [] });
    await h.cycle();
    await untilImpediment(h);
    const stopped = (await h.work())!;
    const impediment = stopped.impediments.find(item => item.code === repositoryRemovedImpediment)!;
    assert.deepEqual([impediment.owner, stopped.result, ['reserved', 'started'].includes(stopped.execution!.state)], ['operator', 'open', true]);
    assert.match(impediment.nextStep, /`repositories`/);
    assert.match(impediment.nextStep, new RegExp(`factory cancel ${work_id}`));
    assert.equal((await h.status()).impediments.codes[repositoryRemovedImpediment], 1, 'the status counts the Impediment');
    assert.deepEqual(
      (await h.shown(work_id)).work.impediments.map(item => item.code),
      [repositoryRemovedImpediment],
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
    assert.ok(queued.dispatch.reasons.includes(repositoryRemovedImpediment), queued.dispatch.reasons.join(','));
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
  { timeout: remainingMs() },
  async t => {
    const h = await definitionHarness(t, {
      remote: { pulls: {}, issues: [remoteIssue(3)] },
      seed: async session => {
        await seedPublishedWork(session);
      },
      definition: openDefinition(),
    });
    await h.until('the own pull request of the Work is read', () => h.delivery.calls.length > 0);
    const work_id = (await h.work())!.work_id;
    // The operator merges a definition without the repository.
    h.definition.publish({ repositories: [] });
    await h.cycle();
    await untilImpediment(h);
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
    h.definition.publish({ repositories: [scope], sources: [{ tracker: 'github', repository: scope.repository, discover: true }] });
    await h.cycle();
    await h.until('the Work delivered', async () => (await h.work())?.result === 'delivered');
    const delivered = (await h.work())!;
    assert.equal(
      delivered.impediments.some(item => item.code === repositoryRemovedImpediment),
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

test('a repository moved to dependencyRepositories counts as removed for its open Works', { timeout: remainingMs() }, async t => {
  const h = await definitionHarness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3)] },
    seed: async session => {
      await seedPublishedWork(session);
    },
    definition: openDefinition(),
  });
  await h.until('the own pull request of the Work is read', () => h.delivery.calls.length > 0);
  h.definition.publish({ repositories: [], dependencyRepositories: [scope] });
  await h.cycle();
  await untilImpediment(h);
  const reads = h.github.calls.length;
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  const work = (await h.work())!;
  assert.deepEqual([work.result, work.impediments.find(item => item.code === repositoryRemovedImpediment)?.owner], ['open', 'operator']);
  assert.deepEqual(h.github.calls.slice(reads), [], 'a dependency-only repository is read nowhere for the Work');
});

test('the Operator cancels the Work a removed repository stopped, and the Cleanup keeps the remote branch', { timeout: remainingMs() }, async t => {
  const h = await definitionHarness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3), remoteIssue(7)] },
    seed: async session => {
      await seedPublishedWork(session);
      await markDelivered(session, await seedPublishedWork(session, { number: 7, pr: 7 }), '2026-12-14T09:00:00.000Z');
    },
    definition: openDefinition(),
  });
  const work_id = (await h.work(3))!.work_id;
  const delivered_id = (await h.work(7))!.work_id;
  h.definition.publish({ repositories: [] });
  await h.cycle();
  await untilImpediment(h, 3);
  // `cancel` on the installation is the other exit of the Impediment: the Work is cancelled, and nothing else of it was.
  const cancelled = await h.accept({ request_id: 'cancel-1', operation: 'cancel', work_id, origin: 'local-cli' });
  assert.equal((cancelled as { outcome: string }).outcome, 'accepted');
  await h.until('the cancellation ceased', async () => {
    const work = await h.work(3);
    return work?.result === 'cancelled' && work.cancellation?.state === 'ceased';
  });
  const branchCalls = () => h.delivery.calls.filter(call => call.method === 'cleanupBranch').length;
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  assert.deepEqual([branchCalls(), (await h.work(3))!.impediments.some(item => item.code === repositoryRemovedImpediment)], [0, false]);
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

test('a comment the Work still owes waits for the repository to come back: nothing of it is read or written meanwhile', { timeout: remainingMs() }, async t => {
  const h = await definitionHarness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3)] },
    // The factory starts with the repository already out of the definition; the Work still owes its Claim on the Ticket.
    initial: [],
    definition: definitionOf({ repositories: [] }),
    seed: async session => {
      await seedUnpublishedClaim(session, await seedPublishedWork(session), 'The Software Factory took this Ticket and works on it while it has the label.');
    },
  });
  await untilImpediment(h);
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  const waiting = (await h.work())!;
  assert.deepEqual(
    [waiting.claim?.publication.state, h.github.calls.filter(call => call.method === 'findClaim' || call.method === 'postComment')],
    ['intended', []],
    'the Claim is neither read nor written on the removed repository',
  );
  // The repository comes back: the same cycle lifts the Impediment and the Claim goes out.
  h.definition.publish({ repositories: [scope], sources: [{ tracker: 'github', repository: scope.repository, discover: true }] });
  await h.cycle();
  await h.until('the Claim published on the Ticket', async () => (await h.work())?.claim?.publication.state === 'published');
  assert.equal(h.github.calls.filter(call => call.method === 'postComment').length > 0, true);
});

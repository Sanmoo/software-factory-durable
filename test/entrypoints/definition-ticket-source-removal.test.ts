import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ticketSourceRemovedImpediment, type WorkView } from '../../src/control/index.js';
import { definitionHarness, jiraTokenFile, type DefinitionContext } from '../control/definition-fixture.js';
import { definitionFlow, type DefinitionContent, type JiraSourceContent } from './definition-flow.js';
import { markDelivered, merged, seedPublishedWork } from '../control/delivery-fixture.js';
import { remoteIssue, scope, type Remote } from '../control/doubles.js';
import { card, jiraSource, site } from '../control/jira-doubles.js';

// Flow level: the real Control (its cycle desk, dispatcher, Pi Durable and SQLite) and the production Factory definition port, whose branch read
// and composition the test supplies as the Host does. Doubled: GitHub (tracker and code repository), Jira, the Sandbox host, Workers and
// credentials.

const definitionOf = (initial: DefinitionContent) => (context: DefinitionContext) => {
  const flow = definitionFlow({ root: context.root, ports: context.execution.ports, access: context.access, content: initial });
  return { port: flow.port, handle: flow };
};
const githubSource = { tracker: 'github' as const, repository: scope.repository, discover: true };
const withTheSource = () => definitionOf({ repositories: [scope], sources: [githubSource] });

/** Waits until the Work carries the Impediment of the removed Ticket source while the factory keeps cycling. */
const untilImpediment = (
  h: { until(label: string, predicate: () => Promise<boolean> | boolean): Promise<void>; work(number?: number): Promise<WorkView | undefined> },
  number?: number,
) => h.until('the Impediment of the removed Ticket source', async () => Boolean(impedimentIn(await h.work(number))));
const impedimentIn = (work?: WorkView) => work?.impediments.find(item => item.code === ticketSourceRemovedImpediment);

test(
  'a Ticket source the definition removes stops its open Work with the Operator Impediment, never interrupting the Execution it fixed',
  { timeout: 120000 },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    t.after(() => release());
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await definitionHarness(t, { remote, hang: () => hang, definition: withTheSource() });
    await h.until('the Work of the source is admitted and its Execution is dispatched', async () => {
      const state = (await h.work())?.execution?.state;
      return state === 'reserved' || state === 'started';
    });
    const work_id = (await h.work())!.work_id;

    // The operator merges a definition that keeps the repository and no longer lists the source: it is in force from the end of that cycle.
    h.definition.publish({ repositories: [scope], sources: [] });
    await h.cycle();
    await untilImpediment(h);
    const stopped = (await h.work())!;
    const impediment = impedimentIn(stopped)!;
    assert.deepEqual(
      [impediment.owner, stopped.result, ['reserved', 'started'].includes(stopped.execution!.state)],
      ['operator', 'open', true],
      'the Work is not cancelled and the Execution in progress is untouched',
    );
    assert.match(impediment.nextStep, /`ticketSources`/, 'the exit is the definition that lists the sources');
    assert.match(impediment.nextStep, new RegExp(`factory cancel ${work_id}`), 'the other exit is the installation');
    assert.equal((await h.status()).impediments.codes[ticketSourceRemovedImpediment], 1, 'the status counts the Impediment');
    assert.deepEqual(
      (await h.shown(work_id)).work.impediments.map(item => item.code),
      [ticketSourceRemovedImpediment],
      'factory show lists it, with its next step',
    );

    // The Execution in progress ends with the definition it fixed; nothing interrupts it.
    assert.equal(h.calls.includes('stop'), false, 'the removal interrupts nothing');
    release();
    await h.until('the Execution in progress ends', async () => (await h.work())?.execution?.state === 'ended');
    assert.deepEqual(
      [(await h.work())!.execution?.end?.cessation, h.calls.filter(call => call.startsWith('issue:'))],
      ['confirmed', ['issue:2']],
      'it ended with the definition it fixed: the credential it used is the access of that definition',
    );

    // The operator asks for another activity: the Work returns to the queue, and the Impediment is what keeps it from being dispatched.
    const requeued = await h.accept({ request_id: 'scope-1', operation: 'update-scope', work_id, reason: 'Cover the empty case too.', origin: 'local-cli' });
    assert.equal((requeued as { outcome: string }).outcome, 'accepted');
    const activations = h.calls.filter(call => call === 'activate').length;
    const merges = h.delivery.calls.length;
    const writes = h.github.calls.filter(call => call.method === 'postComment' || call.method === 'findClaim').length;
    const reads0 = h.github.calls.length;
    for (let pass = 0; pass < 3; pass += 1) await h.cycle();
    assert.deepEqual(
      [...new Set(h.github.calls.slice(reads0).map(call => call.method))],
      ['listCandidates'],
      'nothing of the Work is read: only the round of the repository the definition still serves',
    );
    const queued = (await h.work())!;
    assert.deepEqual([queued.dispatch.state, queued.queue.pending], ['held', true]);
    assert.ok(queued.dispatch.reasons.includes(ticketSourceRemovedImpediment), queued.dispatch.reasons.join(','));
    assert.equal(h.calls.filter(call => call === 'activate').length, activations, 'nothing is dispatched for the Work');
    assert.deepEqual(
      [h.delivery.calls.length, h.github.calls.filter(call => call.method === 'postComment' || call.method === 'findClaim').length],
      [merges, writes],
      'neither the own pull request of the Work nor its Ticket is read or written while it lasts',
    );
    assert.deepEqual(
      [queued.result, queued.authorization.state, queued.authorization.withdrawal ?? null],
      ['open', 'authorized', null],
      'no read of the removed source counts as a withdrawal',
    );
  },
);

test(
  'the Ticket source coming back lifts the Impediment by itself, and the Discovery that follows recovers a merge made meanwhile',
  { timeout: 120000 },
  async t => {
    const h = await definitionHarness(t, {
      remote: { pulls: {}, issues: [remoteIssue(3)] },
      seed: async session => {
        await seedPublishedWork(session);
      },
      definition: withTheSource(),
    });
    await h.until('the own pull request of the Work is read', () => h.delivery.calls.length > 0);
    const work_id = (await h.work())!.work_id;
    // The operator merges a definition that keeps the repository and drops the source.
    h.definition.publish({ repositories: [scope], sources: [] });
    await h.cycle();
    await untilImpediment(h);
    const reads = h.delivery.calls.length;
    // A merge happens in the interval: the Factory neither reads it nor finishes the Work while the source is out.
    h.pulls.pull = merged();
    const gh = h.github.calls.length;
    for (let pass = 0; pass < 8; pass += 1) await h.cycle();
    assert.deepEqual(
      [...new Set(h.github.calls.slice(gh).map(call => call.method))],
      ['listCandidates'],
      'nothing of the Work is read: only the round of the repository the definition still serves',
    );
    const waiting = (await h.work())!;
    assert.deepEqual(
      [waiting.result, waiting.delivery?.merge ?? null, h.delivery.calls.length],
      ['open', null, reads],
      'the merge is not read while the removal lasts',
    );

    // The source is back in the definition: the Impediment leaves and the Discovery that follows confirms the merge.
    h.definition.publish({ repositories: [scope], sources: [githubSource] });
    await h.cycle();
    await h.until('the Work delivered', async () => (await h.work())?.result === 'delivered');
    const delivered = (await h.work())!;
    assert.equal(
      delivered.impediments.some(item => item.code === ticketSourceRemovedImpediment),
      false,
      'the Impediment leaves by itself',
    );
    assert.deepEqual([delivered.delivery?.merge?.number, delivered.delivery?.merge?.headSha], [42, 'a'.repeat(40)]);
    assert.ok(
      delivered.history.some(item => item.event === 'ticket-source-restored'),
      JSON.stringify(delivered.history.map(item => item.event)),
    );
    assert.equal(delivered.work_id, work_id);
  },
);

test('the Operator cancels the Work a removed Ticket source stopped, and the Work is the one cancelled', { timeout: 120000 }, async t => {
  const h = await definitionHarness(t, {
    remote: { pulls: {}, issues: [remoteIssue(3), remoteIssue(7)] },
    seed: async session => {
      await seedPublishedWork(session);
      await markDelivered(session, await seedPublishedWork(session, { number: 7, pr: 7 }), '2026-12-14T09:00:00.000Z');
    },
    definition: withTheSource(),
  });
  const work_id = (await h.work(3))!.work_id;
  h.definition.publish({ repositories: [scope], sources: [] });
  await h.cycle();
  await untilImpediment(h, 3);
  // `cancel` on the installation is the other exit of the Impediment.
  const cancelled = await h.accept({ request_id: 'cancel-1', operation: 'cancel', work_id, origin: 'local-cli' });
  assert.equal((cancelled as { outcome: string }).outcome, 'accepted');
  await h.until('the cancellation ceased', async () => {
    const work = await h.work(3);
    return work?.result === 'cancelled' && work.cancellation?.state === 'ceased';
  });
  for (let pass = 0; pass < 2; pass += 1) await h.cycle();
  const ended = (await h.work(3))!;
  assert.deepEqual([ended.result, ended.impediments.some(item => item.code === ticketSourceRemovedImpediment)], ['cancelled', false]);
  assert.equal((await h.work(7))!.result, 'delivered', 'the delivered Work of the same repository is untouched');
});

test(
  'a Jira Work loses the Card source of its site and project: the Impediment is the same, and the source coming back lifts it',
  { timeout: 120000 },
  async t => {
    let release!: () => void;
    const hang = new Promise<void>(resolve => (release = resolve));
    t.after(() => release());
    const jiraContent: JiraSourceContent = {
      tracker: 'jira',
      discover: true,
      siteId: site.siteId,
      url: site.url,
      email: 'fabrica@example.org',
      tokenFile: jiraTokenFile,
      projectId: '10010',
      label: 'factory-ready',
      routes: [{ componentId: '10022', repository: scope.repository }],
    };
    const h = await definitionHarness(t, {
      remote: { pulls: {}, issues: [] },
      hang: () => hang,
      jira: { cards: [card('81017', 'PAG-42')] },
      sources: [jiraSource({ routes: [{ componentId: '10022', repository: scope.repository }] })],
      definition: definitionOf({ repositories: [scope], sources: [jiraContent] }),
    });
    const jiraWork = async () => (await h.works()).find(item => item.ticket.tracker === 'jira');
    await h.until('the Jira Work is admitted and its Execution is dispatched', async () => {
      const state = (await jiraWork())?.execution?.state;
      return state === 'reserved' || state === 'started';
    });
    const { work_id } = (await jiraWork())!;

    // The definition keeps the destination repository and no longer lists the Jira source.
    h.definition.publish({ repositories: [scope], sources: [] });
    await h.cycle();
    await h.until('the Impediment of the removed Jira source', async () => Boolean(impedimentIn(await jiraWork())));
    const stopped = (await jiraWork())!;
    const impediment = impedimentIn(stopped)!;
    assert.deepEqual([impediment.owner, stopped.result], ['operator', 'open'], 'the Work is not cancelled');
    assert.match(impediment.nextStep, /`ticketSources`/);
    assert.match(impediment.nextStep, /10010/, 'the next step names the Jira project it lost');
    assert.match(impediment.nextStep, new RegExp(`factory cancel ${work_id}`));
    const reads = h.jira!.calls.length;
    for (let pass = 0; pass < 2; pass += 1) await h.cycle();
    assert.deepEqual(
      [h.jira!.calls.length, (await jiraWork())!.authorization.state],
      [reads, 'authorized'],
      'the removed source is not read, and no read of it counts as a withdrawal',
    );
    assert.equal(h.calls.includes('stop'), false, 'the removal interrupts nothing');
    release();
    await h.until('the Execution in progress ends', async () => (await jiraWork())?.execution?.state === 'ended');

    // The source comes back: the Impediment leaves by itself and the Work goes on.
    h.definition.publish({ repositories: [scope], sources: [jiraContent] });
    await h.cycle();
    await h.until('the Impediment lifted', async () => !impedimentIn(await jiraWork()));
    const resumed = (await jiraWork())!;
    assert.deepEqual([resumed.work_id, resumed.result], [work_id, 'open']);
    assert.ok(
      resumed.history.some(item => item.event === 'ticket-source-restored'),
      JSON.stringify(resumed.history.map(item => item.event)),
    );
  },
);

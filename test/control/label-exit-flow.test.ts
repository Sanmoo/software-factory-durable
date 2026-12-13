import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { ListView, ShowView, WorkView } from '../../src/control/types.js';
import { applyLabel, githubDoubles, manualClock, remoteIssue, removeLabel, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource, type JiraRemote } from './jira-doubles.js';
import { untilHolds } from '../runner/budget.js';
import { intendLabelExit } from '../../src/control/durable/label-exit.js';
import type { WorkRecord } from '../../src/control/durable/work-record.js';

// Flow level: real Control + Pi Durable + temporary SQLite; doubled GitHub and Jira; no execution ports (the Works are admitted and never
// activated, so the cycle ends by cancellation before any Execution). NOT evidence of a real GitHub or Jira site.
async function harness(t: { after(fn: () => Promise<void>): void }, github: Remote, jira: JiraRemote) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-label-exit-'));
  const doubles = { github: githubDoubles(github), jira: jiraDoubles(jira) };
  const time = manualClock();
  const control = await openControl({
    storagePath: join(dir, 'control.sqlite'),
    runtimeInventory: 'empty',
    access: {
      tracker: doubles.github.tracker,
      repository: doubles.github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: 'acme/project', discover: true }, jiraSource()],
      trackers: { jira: doubles.jira.tracker },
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
  const works = async () => ((await control.inspect({ kind: 'list' })) as ListView).works as WorkView[];
  const show = async (work_id: string) => ((await control.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  /** Polling passes until the predicate holds. */
  const settle = (label: string, predicate: () => Promise<boolean>) =>
    untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (time.isSleeping()) time.advance();
        return false;
      },
      5,
    );
  const cancel = (work_id: string) => control.accept({ request_id: `cancel-${work_id}`, operation: 'cancel', work_id, origin: 'local-cli' });
  const pass = async () => {
    const before = doubles.github.calls.filter(call => call.method === 'listCandidates').length;
    await settle('one more polling pass', async () => doubles.github.calls.filter(call => call.method === 'listCandidates').length > before + 1);
  };
  const accept = (input: Parameters<typeof control.accept>[0]) => control.accept(input);
  return { ...doubles, works, show, settle, cancel, accept, pass };
}
const githubWork = async (h: Awaited<ReturnType<typeof harness>>) => {
  await h.settle('the GitHub Work admitted', async () => (await h.works()).some(work => work.ticket.tracker === 'github'));
  return (await h.works()).find(work => work.ticket.tracker === 'github')!.work_id;
};
const labels = (remote: Remote) => remote.issues[0]!.labels.map(label => label.name);

test('a cancelled cycle takes the admission label off the GitHub issue; a refused removal is sent again and never becomes an impediment', async t => {
  const github: Remote = { issues: [remoteIssue(3)], pulls: {}, triageWrites: ['failed'] };
  const h = await harness(t, github, { cards: [] });
  const work_id = await githubWork(h);
  assert.equal(((await h.cancel(work_id)) as { outcome?: string }).outcome, 'accepted');
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');

  assert.deepEqual(labels(github), []);
  const exit = (await h.show(work_id)).labelExit!;
  assert.deepEqual([exit.label, exit.attempts.map(attempt => attempt.outcome)], ['ready-for-agent', ['failed', 'accepted']]);
  assert.deepEqual(
    (await h.show(work_id)).impediments.map(item => item.code),
    ['WORK_CANCELLED'],
  );
  // Confirmed: no later pass reads or writes the label again.
  const removals = h.github.calls.filter(call => call.method === 'removeAdmissionLabel').length;
  await h.pass();
  assert.equal(h.github.calls.filter(call => call.method === 'removeAdmissionLabel').length, removals);
});

test('an uncertain removal is settled by the next complete read: applied, it is confirmed without a second write; not applied, it is sent again', async t => {
  const github: Remote = { issues: [remoteIssue(3)], pulls: {}, triageWrites: ['unknown-applied'] };
  const h = await harness(t, github, { cards: [] });
  const work_id = await githubWork(h);
  await h.cancel(work_id);
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');
  assert.deepEqual(
    (await h.show(work_id)).labelExit!.attempts.map(attempt => attempt.outcome),
    ['unknown'],
  );

  const lost: Remote = { issues: [remoteIssue(3)], pulls: {}, triageWrites: ['unknown-not-applied'] };
  const again = await harness(t, lost, { cards: [] });
  const second = await githubWork(again);
  await again.cancel(second);
  await again.settle('the label exit confirmed', async () => (await again.show(second)).labelExit?.state === 'confirmed');
  assert.deepEqual(
    (await again.show(second)).labelExit!.attempts.map(attempt => attempt.outcome),
    ['unknown', 'accepted'],
  );
  assert.deepEqual(labels(lost), []);
});

test('a cycle that ends with the label already gone counts the exit as confirmed by the read, without a write', async t => {
  const github: Remote = { issues: [remoteIssue(3)], pulls: {} };
  const h = await harness(t, github, { cards: [] });
  const work_id = await githubWork(h);
  removeLabel(github.issues[0]!, 'ready-for-agent');
  await h.cancel(work_id);
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');
  assert.deepEqual((await h.show(work_id)).labelExit!.attempts, []);
  assert.equal(h.github.calls.filter(call => call.method === 'removeAdmissionLabel').length, 0);
});

test('a Card cancelled by /factory cancel loses its entry label by the edit the Jira adapter already has; an uncertain edit is settled by the read', async t => {
  const jira: JiraRemote = { cards: [card('81017', 'PAG-42')], triageWrites: ['unknown-not-applied'] };
  const h = await harness(t, { issues: [], pulls: {} }, jira);
  await h.settle('the Card admitted', async () => (await h.works()).some(work => work.ticket.tracker === 'jira'));
  const work_id = (await h.works()).find(work => work.ticket.tracker === 'jira')!.work_id;
  h.jira.write('81017', '/factory cancel');
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');

  assert.deepEqual(jira.cards[0]!.labels, []);
  assert.deepEqual(
    (await h.show(work_id)).labelExit!.attempts.map(attempt => attempt.outcome),
    ['unknown', 'accepted'],
  );
  const edits = h.jira.calls.filter(call => call.method === 'writeTriage').map(call => (call.args as { write: unknown }).write);
  assert.deepEqual(edits, [
    { kind: 'edit', mark: `software-factory:label-exit:${work_id}`, addLabels: [], removeLabels: ['factory-ready'], addComponents: [] },
    { kind: 'edit', mark: `software-factory:label-exit:${work_id}`, addLabels: [], removeLabels: ['factory-ready'], addComponents: [] },
  ]);
});

test('a removal still pending when `factory new` admits the next cycle under the same label leaves that label to the new cycle', async t => {
  const github: Remote = { issues: [remoteIssue(3)], pulls: {}, triageWrites: ['failed', 'failed', 'failed', 'failed'] };
  const h = await harness(t, github, { cards: [] });
  const work_id = await githubWork(h);
  await h.cancel(work_id);
  await h.settle('a removal refused', async () => (await h.show(work_id)).labelExit?.attempts.length === 1);
  const created = (await h.accept({
    request_id: 'new-1',
    operation: 'new',
    ticket: { repository: 'acme/project', number: 3 },
    keepPredecessorPullRequest: false,
    origin: 'local-cli',
  })) as unknown as { created: string | null };
  assert.ok(created.created);
  await h.settle('the ended cycle let go of the label', async () => (await h.show(work_id)).labelExit?.state === 'superseded');

  assert.deepEqual(labels(github), ['ready-for-agent']);
  assert.equal((await h.show(work_id)).labelExit!.attempts.length, 1);
  assert.equal((await h.show(created.created)).labelExit, undefined);
});

test('the label the Factory has not taken off yet restarts nothing; taken off by hand and put back, it starts a new cycle', async t => {
  const github: Remote = { issues: [remoteIssue(3)], pulls: {}, triageWrites: ['failed', 'failed', 'failed', 'failed', 'failed', 'failed'] };
  const h = await harness(t, github, { cards: [] });
  const work_id = await githubWork(h);
  await h.cancel(work_id);
  await h.settle('two removals refused', async () => (await h.show(work_id)).labelExit!.attempts.length >= 2);
  assert.deepEqual([(await h.works()).length, labels(github)], [1, ['ready-for-agent']], "the label is still the ended cycle's");

  removeLabel(github.issues[0]!, 'ready-for-agent');
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');
  applyLabel(github.issues[0]!, 'ready-for-agent');
  await h.settle('the new cycle admitted', async () => (await h.works()).length === 2);

  const successor = (await h.works()).find(work => work.work_id !== work_id)!;
  assert.deepEqual([successor.cycle, successor.predecessor, successor.result], [2, work_id, 'open']);
  assert.equal(successor.budget?.corrections.consumed, 0, 'its own budget');
  assert.equal(successor.labelExit, undefined);
  const predecessor = await h.show(work_id);
  assert.deepEqual([predecessor.result, predecessor.history.at(-1)?.event], ['cancelled', 'successor-created']);
  await h.pass();
  assert.equal((await h.works()).length, 2, "the label is the new cycle's");
});

test('a Card whose cycle ended by /factory cancel starts a new cycle when its entry label is put back', async t => {
  const jira: JiraRemote = { cards: [card('81017', 'PAG-42')] };
  const h = await harness(t, { issues: [], pulls: {} }, jira);
  await h.settle('the Card admitted', async () => (await h.works()).some(work => work.ticket.tracker === 'jira'));
  const work_id = (await h.works()).find(work => work.ticket.tracker === 'jira')!.work_id;
  h.jira.write('81017', '/factory cancel');
  await h.settle('the label exit confirmed', async () => (await h.show(work_id)).labelExit?.state === 'confirmed');

  jira.cards[0]!.labels = ['factory-ready'];
  await h.settle('the new cycle admitted', async () => (await h.works()).length === 2);
  const successor = (await h.works()).find(work => work.work_id !== work_id)!;
  assert.deepEqual([successor.ticket.tracker, successor.cycle, successor.predecessor, successor.result], ['jira', 2, work_id, 'open']);
});

test('the exit intends the label the record carries at admission, and nothing for a record that carries none', () => {
  const record = (authorization: unknown) => ({ authorization }) as WorkRecord;
  const basis = { repositoryConfigured: true, issueState: 'open' };
  const withLabel = record({ source: 'github-rest', basis: { ...basis, label: { id: 55, name: 'ready-for-agent' } } });
  intendLabelExit(withLabel, '2026-12-01T00:00:00.000Z');
  assert.deepEqual([withLabel.labelExit?.label, withLabel.labelExit?.state], ['ready-for-agent', 'pending']);
  const withoutLabel = record({ source: 'github-rest', basis });
  intendLabelExit(withoutLabel, '2026-12-01T00:00:00.000Z');
  assert.equal(withoutLabel.labelExit ?? null, null, 'nothing was recorded at admission, so nothing leaves the Ticket');
});

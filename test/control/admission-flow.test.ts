import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspectStorage, type StorageInspection } from '../../src/control/index.js';
import { openControl } from './flow-storage.js';
import { viewBudgetBytes } from '../../src/control/durable/inspection.js';
import type { Control, ListView, ShowView, ControlStatus, PollingOptions } from '../../src/control/types.js';
import {
  applyLabel,
  githubConsumption,
  githubDoubles,
  manualClock,
  remoteIssue,
  removeLabel,
  foreignPull,
  ticket,
  scope,
  withoutClaims,
  type Remote,
} from './doubles.js';
import type { GitHubConsumption } from '../../src/contracts/index.js';

// Flow level (Q11): real Control + Pi Durable + temporary SQLite; only GitHub (tracker/code repository) and the clock are doubled.
async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, polling: Partial<PollingOptions> = {}, consumption?: GitHubConsumption) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-admission-'));
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  // The definition in force, entry label included: a test changes it and starts the controller again, as applying one and restarting does.
  const repositories: (typeof scope)[] = [scope];
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start(before?: (control: Control) => Promise<unknown>) {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [...repositories],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        ...(consumption ? { github: consumption } : {}),
      },
      polling: { intervalSeconds: 60, clock: time.clock, ...polling },
    });
    await before?.(control);
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    return current;
  }
  async function stop() {
    current!.stop.abort();
    assert.deepEqual(await current!.running, { kind: 'clean' });
  }
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const list = async () => (await current!.control.inspect({ kind: 'list' })) as ListView;
  const status = async () => (await current!.control.inspect({ kind: 'status' })) as ControlStatus;
  return { github, start, stop, list, status, storagePath, repositories, control: () => current!.control, time: () => current!.time };
}

test('AC1/AC2: an eligible Ticket is admitted once with qualified identity; repeated polling does not duplicate', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  assert.equal(await time.sleeping(), 60000);
  const first = await h.list();
  assert.equal(first.works.length, 1);
  const work = first.works[0]!;
  assert.deepEqual(work.ticket, ticket(1));
  assert.deepEqual(work.repository, { repository: 'acme/project', repositoryId: 3, base: 'main' });
  assert.equal(work.result, 'open');
  assert.equal(work.authorization.state, 'authorized');
  assert.deepEqual(work.authorization.basis, { repositoryConfigured: true, issueState: 'open', label: { id: 55, name: 'ready-for-agent' } });
  assert.deepEqual(work.queue, { category: 'normal', sequence: 1, pending: true });
  for (let cycle = 0; cycle < 3; cycle++) {
    time.advance();
    await time.sleeping();
  }
  const again = await h.list();
  assert.deepEqual(
    again.works.map(w => [w.work_id, w.queue.sequence]),
    [[work.work_id, 1]],
  );
  assert.equal(again.polling.repositories[0]!.candidates![0]!.outcome, 'existing');
  // Admission re-reads only unindexed candidates (1); ticket 25 adds ONE authorization re-read of the open Work per owner cycle (4 cycles),
  // tracking only: it never admits again.
  assert.equal(h.github.calls.filter(c => c.method === 'readTicket').length, 1 + 4);
  assert.equal(h.github.calls.filter(c => c.method === 'listCandidates').length, 4);
});

test('AC1: unconfigured repository, closed issue, missing label, pull request and identity drift never authorize entry', async t => {
  const remote: Remote = {
    pulls: {},
    issues: [remoteIssue(2, { pullRequest: true }), remoteIssue(3, { reread: { issueId: 99999 } }), remoteIssue(4)],
    extraListed: [ticket(5, { repository: 'acme/other', repositoryId: 4, url: 'https://github.com/acme/other/issues/5' })],
  };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  // Between listing and re-read the issue closes and another loses its label: the re-read decides.
  remote.issues[2] = remoteIssue(4, { state: 'closed' });
  remote.issues.push(remoteIssue(6, { labels: [] }));
  const holds = (await h.list()).polling.repositories[0]!.candidates!.map(c => [c.ticket.number, c.outcome === 'held' ? c.holds.map(x => x.code) : c.outcome]);
  assert.deepEqual(holds, [
    [2, ['TICKET_IS_PULL_REQUEST']],
    [3, ['TICKET_IDENTITY_MISMATCH']],
    [4, 'admitted'],
    [5, ['REPOSITORY_NOT_CONFIGURED']],
  ]);
  time.advance();
  await time.sleeping();
  const list = await h.list();
  assert.deepEqual(
    list.works.map(w => w.ticket.number),
    [4],
    'closing after admission does not create or remove Works',
  );
  assert.equal(
    list.polling.repositories[0]!.candidates!.some(c => c.ticket.number === 6),
    false,
    'unlabelled issue is not even a candidate',
  );
  remote.extraListed = [ticket(8)];
  remote.issues.push(remoteIssue(8, { state: 'closed' }));
  time.advance();
  await time.sleeping();
  const closed = (await h.list()).polling.repositories[0]!.candidates!.find(c => c.ticket.number === 8)!;
  assert.deepEqual(closed.outcome === 'held' && closed.holds.map(x => x.code), ['TICKET_NOT_OPEN']);
  remote.extraListed = [ticket(9)];
  remote.issues.push(remoteIssue(9, { labels: [{ id: 1, name: 'other' }] }));
  time.advance();
  await time.sleeping();
  const unlabelled = (await h.list()).polling.repositories[0]!.candidates!.find(c => c.ticket.number === 9)!;
  assert.deepEqual(unlabelled.outcome === 'held' && unlabelled.holds.map(x => x.code), ['LABEL_NOT_PRESENT']);
  assert.deepEqual(
    (await h.list()).works.map(w => w.ticket.number),
    [4],
  );
});

test('AC2: restart over the same storage preserves the index, Work identity and admission sequence', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  const [before] = (await h.list()).works;
  await h.stop();
  remote.issues.push(remoteIssue(2));
  ({ time } = await h.start());
  await time.sleeping();
  const after = await h.list();
  assert.deepEqual(
    after.works.map(w => [w.work_id, w.ticket.issueId, w.queue.sequence]),
    [
      [before!.work_id, 7001, 1],
      [after.works[1]!.work_id, 7002, 2],
    ],
  );
  assert.deepEqual(
    after.queues.normal,
    after.works.map(w => w.work_id),
  );
  assert.equal((await h.status()).works.total, 2);
});

test('a Work admitted under a label keeps it when the definition gives the repository another one, and losing that label still withdraws it', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  const [admitted] = (await h.list()).works;
  assert.deepEqual(admitted!.authorization.basis, { repositoryConfigured: true, issueState: 'open', label: { id: 55, name: 'ready-for-agent' } });
  h.repositories[0] = { ...scope, label: 'factory:ready-for-agent' };
  await h.stop();
  ({ time } = await h.start());
  await time.sleeping();
  for (let cycle = 0; cycle < 3; cycle++) {
    time.advance();
    await time.sleeping();
  }
  const kept = (await h.list()).works[0]!;
  assert.deepEqual(
    [kept.work_id, kept.result, kept.authorization.state, kept.authorization.withdrawal ?? null],
    [admitted!.work_id, 'open', 'authorized', null],
    'the label recorded at admission still authorizes the Work',
  );
  // The label of its admission gone from the issue: the withdrawal of that label, two complete reads in a row.
  removeLabel(remote.issues[0]!, 'ready-for-agent');
  time.advance();
  await time.sleeping();
  assert.equal((await h.list()).works[0]!.result, 'open', 'one read leaves the window to undo it');
  time.advance();
  await time.sleeping();
  const withdrawn = (await h.list()).works[0]!;
  assert.deepEqual([withdrawn.work_id, withdrawn.result, withdrawn.authorization.withdrawal?.codes], [admitted!.work_id, 'cancelled', ['LABEL_NOT_PRESENT']]);
});

test('the label the definition gives now admits new Tickets only: one marked with it is admitted, one marked with the label of an open Work is not', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  h.repositories[0] = { ...scope, label: 'factory:ready-for-agent' };
  await h.stop();
  ({ time } = await h.start());
  await time.sleeping();
  remote.issues.push(remoteIssue(2, { labels: [{ id: 56, name: 'factory:ready-for-agent' }] }), remoteIssue(3));
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [1, 2],
    'the Ticket marked with the label in force enters; the one marked only with the label of the open Work does not',
  );
  assert.deepEqual(
    (await h.list()).polling.repositories[0]!.candidates!.map(candidate => candidate.ticket.number),
    [2],
  );
});

test('the cycle of a Work admitted under a label takes that label off the Ticket after the definition gives the repository another one', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  const [admitted] = (await h.list()).works;
  h.repositories[0] = { ...scope, label: 'factory:ready-for-agent' };
  await h.stop();
  ({ time } = await h.start());
  await time.sleeping();
  const accepted = await h.control().accept({ request_id: 'cancel-1', operation: 'cancel', work_id: admitted!.work_id, origin: 'local-cli' });
  assert.equal((accepted as { outcome: string }).outcome, 'accepted');
  for (let cycle = 0; cycle < 3; cycle++) {
    time.advance();
    await time.sleeping();
  }
  const ended = (await h.list()).works[0]!;
  assert.deepEqual([ended.result, ended.labelExit?.label, ended.labelExit?.state], ['cancelled', 'ready-for-agent', 'confirmed']);
  assert.deepEqual(remote.issues[0]!.labels, [], 'the label of its admission left the issue');
});

test('a new cycle after the definition changes the label follows the label of its own admission, never the one its predecessor recorded', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  const [predecessor] = (await h.list()).works;
  h.repositories[0] = { ...scope, label: 'factory:ready-for-agent' };
  await h.stop();
  ({ time } = await h.start());
  await time.sleeping();
  // The developer delegates the Ticket to the Factory's label and ends the cycle of the predecessor; another cycle is asked for explicitly.
  removeLabel(remote.issues[0]!, 'ready-for-agent');
  applyLabel(remote.issues[0]!, 'factory:ready-for-agent');
  await h.control().accept({ request_id: 'cancel-1', operation: 'cancel', work_id: predecessor!.work_id, origin: 'local-cli' });
  time.advance();
  await time.sleeping();
  const created = (await h.control().accept({
    request_id: 'new-1',
    operation: 'new',
    ticket: { repository: 'acme/project', number: 1 },
    keepPredecessorPullRequest: false,
    origin: 'local-cli',
  })) as { outcome: string; created?: string };
  assert.equal(created.outcome, 'accepted');
  for (let cycle = 0; cycle < 3; cycle++) {
    time.advance();
    await time.sleeping();
  }
  const successor = (await h.list()).works.find(work => work.work_id === created.created)!;
  assert.deepEqual([successor.cycle, successor.result, successor.authorization.state], [2, 'open', 'authorized']);
  assert.equal(successor.authorization.basis.label.name, 'factory:ready-for-agent', 'the label the fresh read of its own admission found');
});

test("a pull request that is not the Factory's own and claims the Ticket holds admission, reported with its reason and next step", async t => {
  const remote: Remote = { issues: [remoteIssue(1), remoteIssue(2)], pulls: { 1: [foreignPull(41, { state: 'closed', merged: true })] } };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const list = await h.list();
  assert.deepEqual(
    list.works.map(w => w.ticket.number),
    [2],
  );
  const held = list.polling.repositories[0]!.candidates!.find(c => c.ticket.number === 1)!;
  assert.equal(held.outcome, 'held');
  if (held.outcome !== 'held') return;
  assert.equal(held.holds[0]!.code, 'FOREIGN_PULL_REQUEST');
  assert.deepEqual(held.holds[0]!.pullRequests, [
    { pullRequestId: 9041, number: 41, url: 'https://github.com/acme/project/pull/41', state: 'closed', merged: true, association: ['closing-reference'] },
  ]);
  assert.match(held.holds[0]!.nextStep, /claims this Ticket/);
  assert.match(held.holds[0]!.nextStep, /A merged one is a person's decision/);
  // Unknown publication state is not absence either.
  remote.pulls = {};
  remote.publicationFailure = { code: 'GITHUB_QUERY_FAILED' };
  time.advance();
  await time.sleeping();
  const unknown = (await h.list()).polling.repositories[0]!.candidates!.find(c => c.ticket.number === 1)!;
  assert.deepEqual(unknown.outcome === 'held' && unknown.holds.map(x => [x.code, x.observedCode]), [['PUBLICATION_UNKNOWN', 'GITHUB_QUERY_FAILED']]);
  assert.equal((await h.list()).works.length, 1);
  delete remote.publicationFailure;
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(w => w.ticket.number),
    [2, 1],
    'operator resolution on GitHub lets the next poll admit',
  );
});

test('a Ticket that pull requests only mention is admitted, whatever the state of the mentions', async t => {
  const mention = { association: ['cross-reference' as const] };
  const remote: Remote = {
    issues: [remoteIssue(1), remoteIssue(2)],
    pulls: {
      1: [foreignPull(41, mention), foreignPull(42, { ...mention, state: 'closed' }), foreignPull(43, { ...mention, state: 'closed', merged: true })],
      2: [foreignPull(44, { association: ['cross-reference', 'closing-reference'], state: 'closed', merged: true })],
    },
  };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [1],
    'only the Ticket whose pull request claims it stays refused',
  );
});

test('a claiming pull request closed without merge no longer holds admission, and one linked in Development holds like a closing keyword', async t => {
  const remote: Remote = {
    issues: [remoteIssue(1), remoteIssue(2)],
    pulls: { 1: [foreignPull(41, { association: ['closing-reference'] })], 2: [foreignPull(42, { association: ['development-link'] })] },
  };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual((await h.list()).works, [], 'a closing keyword and a Development link both hold');
  remote.pulls[1] = [foreignPull(41, { association: ['closing-reference'], state: 'closed' })];
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [1],
    'the abandoned claim lets the next poll admit; the other one still holds',
  );
});

const notices = (remote: Remote, number: number) => (remote.comments?.[number] ?? []).filter(item => item.body.startsWith('<!-- software-factory:notice:'));
const refusalsOf = async (h: { status(): Promise<ControlStatus> }) => (await h.status()).polling.repositories[0]!.refusals;

test('a refused admission is told once on its Ticket, with the reason, the pull requests and the act, and status lists the refusal', async t => {
  const remote: Remote = { issues: [remoteIssue(1), remoteIssue(2)], pulls: { 1: [foreignPull(41), foreignPull(42, { state: 'closed', merged: true })] } };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [2],
  );
  const [notice, ...more] = notices(remote, 1);
  assert.equal(more.length, 0);
  assert.match(notice!.body, /pull request #41 \(open\): https:\/\/github\.com\/acme\/project\/pull\/41/);
  assert.match(notice!.body, /pull request #42 \(merged\): https:\/\/github\.com\/acme\/project\/pull\/42/);
  assert.match(notice!.body, /Who resolves it: you, on GitHub\./);
  assert.match(notice!.body, /Close each claiming pull request without merging it, or take its claim away on GitHub/);
  assert.deepEqual(notices(remote, 2), [], 'an admitted Ticket is told nothing');
  const refusals = await refusalsOf(h);
  assert.equal(refusals?.total, 1);
  const [refused] = refusals!.tickets;
  assert.deepEqual(
    [refused!.ticket.number, refused!.code, refused!.pullRequests.map(pull => pull.number), refused!.notice?.state, refused!.notice?.url],
    [1, 'FOREIGN_PULL_REQUEST', [41, 42], 'published', remote.comments![1]![0]!.url],
  );
  assert.match(refused!.nextStep, /claims this Ticket/);

  // Later passes and a restart read the same reason: nothing more is told.
  time.advance();
  await time.sleeping();
  await h.stop();
  ({ time } = await h.start());
  await time.sleeping();
  assert.equal(notices(remote, 1).length, 1);
  assert.equal(withoutClaims(h.github.calls).filter(call => call.method === 'postComment').length, 1);
  assert.equal((await refusalsOf(h))?.tickets[0]?.notice?.state, 'published');
});

test('a Ticket with sub-issues, open or closed, is not admitted: it is told once and listed by status until its sub-issues are unlinked', async t => {
  const remote: Remote = { issues: [remoteIssue(1, { subIssues: 2 }), remoteIssue(2)], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [2],
  );
  const [notice, ...more] = notices(remote, 1);
  assert.deepEqual(more, []);
  assert.match(notice!.body, /did not admit it: the issue has sub-issues\./);
  assert.match(notice!.body, /works on the sub-issues of an issue, never on the issue itself/);
  const [refused] = (await refusalsOf(h))!.tickets;
  assert.deepEqual([refused!.ticket.number, refused!.code, refused!.pullRequests, refused!.notice?.state], [1, 'TICKET_HAS_SUB_ISSUES', [], 'published']);
  // Sub-issues that could not be read decide nothing: the refusal stands and nothing more is told.
  remote.issues[0]!.subIssues = null;
  time.advance();
  await time.sleeping();
  assert.equal((await h.list()).works.length, 1);
  assert.equal((await refusalsOf(h))?.tickets[0]?.code, 'TICKET_HAS_SUB_ISSUES');
  remote.issues[0]!.subIssues = 0;
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [2, 1],
    'with every sub-issue unlinked the Ticket is admitted',
  );
  assert.equal(await refusalsOf(h), undefined);
  assert.equal(notices(remote, 1).length, 1);
});

test('an admitted Ticket that gains sub-issues has its Work cancelled by two reads, and the Ticket is told once on GitHub', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.equal((await h.list()).works[0]?.result, 'open');
  remote.issues[0]!.subIssues = 1;
  for (let cycle = 0; cycle < 3; cycle++) {
    time.advance();
    await time.sleeping();
  }
  assert.equal((await h.list()).works[0]?.result, 'cancelled');
  const told = notices(remote, 1);
  assert.equal(told.length, 1);
  assert.match(told[0]!.body, /cancelled its Work on this issue: the issue has sub-issues/);
  time.advance();
  await time.sleeping();
  assert.equal(notices(remote, 1).length, 1, 'told once');
});

test('a Ticket whose sub-issues could not be read is neither admitted nor told anything', async t => {
  const remote: Remote = { issues: [remoteIssue(1, { subIssues: null })], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual((await h.list()).works, []);
  const [candidate] = (await h.list()).polling.repositories[0]!.candidates!;
  assert.deepEqual(candidate!.outcome === 'held' && candidate!.holds.map(hold => hold.code), ['SUB_ISSUES_UNKNOWN']);
  assert.deepEqual(notices(remote, 1), []);
  assert.equal(await refusalsOf(h), undefined);
});

test('a published Notice stays on the Ticket when its reason goes, and the admitted Ticket is no longer listed as refused', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] } };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.equal(notices(remote, 1).length, 1);
  assert.equal((await refusalsOf(h))?.total, 1);
  remote.pulls = { 1: [foreignPull(41, { state: 'closed' })] };
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [1],
  );
  assert.equal(await refusalsOf(h), undefined, 'nothing refused is left to list');
  assert.equal(notices(remote, 1).length, 1, 'what was told is history: nothing is added and nothing is removed');
});

test('a Notice whose reason went before it could be sent is withdrawn and never sent', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] }, postOutcomes: ['failed'] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual(notices(remote, 1), [], 'the only attempt failed');
  assert.equal((await refusalsOf(h))?.tickets[0]?.notice?.state, 'failed');
  remote.pulls = {};
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [1],
  );
  assert.equal(await refusalsOf(h), undefined);
  assert.deepEqual(notices(remote, 1), []);
  assert.equal(
    withoutClaims(h.github.calls).filter(call => call.method === 'postComment').length,
    1,
    'the failed Notice is not tried again once its reason is gone',
  );
});

test('another set of claiming pull requests is another reason, told on its own', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] } };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  remote.pulls = { 1: [foreignPull(41), foreignPull(43)] };
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    notices(remote, 1).map(item => /pull request #43/.test(item.body)),
    [false, true],
  );
  assert.deepEqual(
    (await refusalsOf(h))?.tickets[0]?.pullRequests.map(pull => pull.number),
    [41, 43],
  );
  time.advance();
  await time.sleeping();
  assert.equal(notices(remote, 1).length, 2, 'the same pull requests are not told again');
});

test('status lists refused Tickets within a bounded view: every one counted, the first twenty listed, three pull requests each', async t => {
  const numbers = Array.from({ length: 22 }, (_, index) => index + 1);
  const remote: Remote = {
    issues: numbers.map(number => remoteIssue(number)),
    pulls: Object.fromEntries(numbers.map(number => [number, [100, 200, 300, 400].map(base => foreignPull(base + number))])),
  };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const status = await h.status();
  const refusals = status.polling.repositories[0]!.refusals!;
  assert.equal(refusals.total, 22);
  assert.deepEqual(
    refusals.tickets.map(item => item.ticket.number),
    numbers.slice(0, 20),
    'the refusals that came first are listed first',
  );
  assert.deepEqual([...new Set(refusals.tickets.map(item => [item.pullRequests.length, item.morePullRequests].join('+')))], ['3+1']);
  assert.ok(Buffer.byteLength(JSON.stringify(status)) < viewBudgetBytes, 'the view stays inside the budget of one frame');
  assert.equal(notices(remote, 22).length, 1, 'a refusal that is counted but not listed is told all the same');
});

/** What the store at `path` holds of the refusals, and whether this release finds it compatible. */
async function refusalDocument(path: string) {
  const inspected = await inspectStorage(path);
  assert.equal(inspected.kind, 'storage');
  const { documents, problems, format } = inspected as Extract<StorageInspection, { kind: 'storage' }>;
  return { document: documents['factory.admission-refusal'], problems, format };
}

test('the store holds the refusal document only once a Ticket was refused, and a store that holds it passes the format check', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  let { time } = await h.start();
  await time.sleeping();
  await h.stop();
  assert.deepEqual(await refusalDocument(h.storagePath), { document: undefined, problems: [], format: 10 });
  remote.issues = [remoteIssue(1), remoteIssue(2)];
  remote.pulls = { 2: [foreignPull(41)] };
  ({ time } = await h.start());
  await time.sleeping();
  await h.stop();
  assert.deepEqual(await refusalDocument(h.storagePath), { document: { count: 1, versions: { '2': 1 } }, problems: [], format: 10 });
});

/** The posts of Notices the Control sent to the Ticket, and what the refusal says of its Notice. */
const toldState = async (h: { status(): Promise<ControlStatus> }) => (await refusalsOf(h))?.tickets[0]?.notice?.state;
const posts = (h: { github: { calls: { method: string }[] } }) => withoutClaims(h.github.calls).filter(call => call.method === 'postComment').length;

test('a refusal Notice whose outcome was unknown is found on the Ticket by its marker and never sent twice', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] }, postOutcomes: ['unknown-created'] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual([await toldState(h), notices(remote, 1).length, posts(h)], ['uncertain', 1, 1]);
  time.advance();
  await time.sleeping();
  assert.deepEqual([await toldState(h), notices(remote, 1).length, posts(h)], ['published', 1, 1]);
});

// The send again after the wait, under the same reference, is conversation-flow's (it moves the calendar).
test('a refusal Notice that the search proves was never created waits before it is sent again', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] }, postOutcomes: ['unknown-not-created'] };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual([await toldState(h), notices(remote, 1).length, posts(h)], ['uncertain', 0, 1]);
  time.advance();
  await time.sleeping();
  assert.deepEqual([await toldState(h), notices(remote, 1).length, posts(h)], ['intended', 0, 1]);
  time.advance();
  await time.sleeping();
  assert.deepEqual([notices(remote, 1).length, posts(h)], [0, 1], 'nothing is sent inside the wait');
});

test('an association that could not be read admits nothing and is not told as a refusal', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {}, incompleteAssociation: { 1: { code: 'ASSOCIATION_UNIDENTIFIED' } } };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  assert.deepEqual((await h.list()).works, []);
  assert.deepEqual(notices(remote, 1), []);
  assert.equal(await refusalsOf(h), undefined);
  assert.equal(withoutClaims(h.github.calls).filter(call => call.method === 'postComment').length, 0);
});

test('a refusal ends with its Ticket leaving the label, and a refusal kept by the pause is not decided by it', async t => {
  const remote: Remote = { issues: [remoteIssue(1), remoteIssue(2)], pulls: { 1: [foreignPull(41)], 2: [foreignPull(42)] } };
  const h = await harness(t, remote);
  const { time, control } = await h.start();
  await time.sleeping();
  assert.equal((await refusalsOf(h))?.total, 2);
  await control.accept({ request_id: 'pause-refusals', operation: 'pause', origin: 'local-cli' });
  remote.pulls = {};
  remote.issues = [remoteIssue(2)];
  time.advance();
  await time.sleeping();
  assert.deepEqual(
    (await refusalsOf(h))?.tickets.map(item => item.ticket.number),
    [2],
    'the first Ticket left the listing; the second was not evaluated while paused, so its refusal stands',
  );
  await control.accept({ request_id: 'unpause-refusals', operation: 'unpause', origin: 'local-cli' });
  time.advance();
  await time.sleeping();
  assert.equal(await refusalsOf(h), undefined);
  assert.deepEqual(
    (await h.list()).works.map(work => work.ticket.number),
    [2],
  );
});

test('AC4: list/show/status keep result, authorization, queue and impediments distinct; failures never prove absence', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const [work] = (await h.list()).works;
  const shown = (await h.control().inspect({ kind: 'show', work_id: work!.work_id })) as ShowView;
  assert.equal(shown.kind, 'work');
  if (shown.kind !== 'work') return;
  assert.deepEqual(
    Object.keys(shown.work)
      .filter(k => ['result', 'authorization', 'queue', 'impediments', 'dispatch', 'execution', 'pullRequest'].includes(k))
      .sort(),
    ['authorization', 'dispatch', 'execution', 'impediments', 'pullRequest', 'queue', 'result'],
  );
  assert.deepEqual(shown.work.impediments, [], 'the admission placeholder is replaced by the real evaluation of the same round');
  assert.deepEqual([shown.work.dependencies.latest?.conclusion, shown.work.dependencies.latest?.completeness], ['satisfied', 'complete']);
  assert.equal(shown.work.execution, null);
  assert.equal(shown.lastPolled?.outcome, 'admitted');
  assert.deepEqual(await h.control().inspect({ kind: 'show', work_id: '00000000-0000-4000-8000-000000000000' }), {
    kind: 'work-not-found',
    work_id: '00000000-0000-4000-8000-000000000000',
    nextStep: 'No Work with this identity in the controller authority; use `factory list`.',
  });
  remote.listFailure = { code: 'GITHUB_RATE_LIMITED', waitSeconds: 300 };
  time.advance();
  assert.equal(await time.sleeping(), 300000, 'service-indicated wait prevails over the interval');
  const failed = await h.list();
  const repo = failed.polling.repositories[0]!;
  assert.deepEqual(
    [repo.state, repo.completeness, repo.candidates, repo.absenceProven, repo.code, repo.waitSeconds],
    ['unavailable', 'incomplete', null, false, 'GITHUB_RATE_LIMITED', 300],
  );
  assert.deepEqual(
    failed.works.map(w => w.work_id),
    [work!.work_id],
    'failed listing neither removes nor suspends the existing Work',
  );
  assert.equal(failed.works[0]!.authorization.state, 'authorized');
  const status = await h.status();
  assert.equal(status.dispatch, 'closed');
  assert.deepEqual(status.queues, { normal: 1, repair: 0 });
  assert.equal('candidates' in status.polling.repositories[0]!, false);
});

test('AC5: default 60 s cadence is configurable; failures back off; a slow query never overlaps the next one', async t => {
  const remote: Remote = { issues: [], pulls: {}, listFailure: { code: 'GITHUB_QUERY_FAILED' } };
  const h = await harness(t, remote, { intervalSeconds: 5 });
  const { time } = await h.start();
  const delays = [];
  for (let i = 0; i < 4; i++) {
    delays.push(await time.sleeping());
    time.advance();
  }
  assert.deepEqual(delays, [5000, 10000, 20000, 40000]);
  delete remote.listFailure;
  assert.equal(await time.sleeping(), 5000, 'success restores the configured interval');
  let release!: () => void;
  remote.hang = new Promise<void>(resolve => {
    release = resolve;
  });
  const calls = h.github.calls.length;
  time.advance();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(time.isSleeping(), false);
  assert.equal(h.github.calls.length, calls + 1, 'one in-flight query, no new trigger while it is pending');
  assert.equal((await h.status()).polling.state, 'polling');
  release();
  assert.equal(await time.sleeping(), 5000);
  assert.equal(h.github.concurrency(), 1);
});

test('AC5: global pause stops new admissions but not tracking; unpause admits by the next poll', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  const { time, control } = await h.start(control => control.accept({ request_id: 'pause-1', operation: 'pause', origin: 'local-cli' }));
  await time.sleeping();
  remote.issues.push(remoteIssue(2));
  time.advance();
  await time.sleeping();
  const paused = await h.list();
  assert.equal(paused.paused, true);
  assert.equal(paused.works.length, 0);
  assert.deepEqual(
    paused.polling.repositories[0]!.candidates!.map(c => [c.ticket.number, c.outcome === 'held' && c.holds.map(x => x.code)]),
    [
      [1, ['GLOBAL_PAUSE']],
      [2, ['GLOBAL_PAUSE']],
    ],
  );
  assert.equal(h.github.calls.filter(c => c.method === 'listCandidates').length, 2, 'tracking continues while paused');
  assert.equal(h.github.calls.filter(c => c.method !== 'listCandidates').length, 0, 'no admission reads while paused');
  await control.accept({ request_id: 'unpause-1', operation: 'unpause', origin: 'local-cli' });
  time.advance();
  await time.sleeping();
  assert.deepEqual((await h.list()).works.map(w => w.ticket.number).sort(), [1, 2]);
});

test('AC6/AC7: only read operations are used and dispatch stays held behind the execution barrier', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {} };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  // Besides the Claim of each admitted Ticket.
  assert.deepEqual([...new Set(withoutClaims(h.github.calls).map(c => c.method))].sort(), [
    'findPublication',
    'listCandidates',
    'readDependencyGraph',
    'readTicket',
  ]);
  const [work] = (await h.list()).works;
  assert.deepEqual(work!.dispatch, { state: 'held', reasons: ['EXECUTION_NOT_ENABLED'] });
  assert.equal((await h.status()).dispatch, 'closed');
  await h.stop();
  const database = await readFile(h.storagePath);
  assert.equal(database.includes(Buffer.from('ready-for-agent')), true, 'admission evidence is durable');
});

test('AC5: one findPublication per repository cycle is shared by every authorized candidate; per-Ticket incomplete holds', async t => {
  const remote: Remote = {
    issues: [remoteIssue(1), remoteIssue(2), remoteIssue(3), remoteIssue(4, { labels: [] })],
    pulls: { 2: [foreignPull(42)] },
    incompleteAssociation: { 3: { code: 'ASSOCIATION_UNIDENTIFIED' } },
  };
  const h = await harness(t, remote);
  const { time } = await h.start();
  await time.sleeping();
  const publications = h.github.calls.filter(c => c.method === 'findPublication');
  assert.equal(publications.length, 1);
  assert.deepEqual((publications[0]!.args as { issueNumbers: number[] }).issueNumbers, [1, 2, 3]);
  const view = await h.list();
  assert.deepEqual(
    view.works.map(w => w.ticket.number),
    [1],
  );
  assert.deepEqual(
    view.polling.repositories[0]!.candidates!.map(c => [
      c.ticket.number,
      c.outcome === 'held' ? c.holds.map(x => [x.code, x.observedCode ?? null]) : c.outcome,
    ]),
    [
      [1, 'admitted'],
      [2, [['FOREIGN_PULL_REQUEST', null]]],
      [3, [['PUBLICATION_UNKNOWN', 'ASSOCIATION_UNIDENTIFIED']]],
    ],
  );
  time.advance();
  await time.sleeping();
  const second = h.github.calls.filter(c => c.method === 'findPublication');
  assert.equal(second.length, 2);
  assert.deepEqual((second[1]!.args as { issueNumbers: number[] }).issueNumbers, [2, 3], 'indexed Ticket 1 is not re-evaluated');
});

test('AC5: unexpected per-candidate evaluation failures feed the same bounded backoff', async t => {
  const remote: Remote = { issues: [remoteIssue(1)], pulls: {}, readThrows: true };
  const h = await harness(t, remote);
  const { time } = await h.start();
  const delays = [];
  for (let i = 0; i < 2; i++) {
    delays.push(await time.sleeping());
    time.advance();
  }
  delays.push(await time.sleeping());
  assert.deepEqual(delays, [60000, 120000, 240000]);
  const held = (await h.list()).polling.repositories[0]!.candidates![0]!;
  assert.deepEqual(held.outcome === 'held' && held.holds.map(x => [x.code, x.observedCode]), [['TICKET_READ_UNAVAILABLE', 'POLLING_QUERY_FAILED']]);
  delete remote.readThrows;
  time.advance();
  assert.equal(await time.sleeping(), 60000, 'success restores the configured interval');
  assert.equal((await h.list()).works.length, 1);
});

test('with the GitHub rate limit in its reserve, a repository without an open Work waits for the window to end; with one it is still polled', async t => {
  const remote: Remote = { issues: [], pulls: {} };
  const github = githubConsumption({ limit: 5000, remaining: 999, resetInSeconds: 600 });
  const h = await harness(t, remote, {}, github.port);
  const { time } = await h.start();
  assert.equal(await time.sleeping(), 600000, 'the next poll is when the window ends');
  assert.equal(h.github.calls.filter(call => call.method === 'listCandidates').length, 0);
  const status = await h.status();
  assert.deepEqual(status.github, github.usage, 'status shows the consumption the GitHub access measured');
  const [repository] = status.polling.repositories;
  assert.deepEqual([repository!.code, repository!.waitSeconds, repository!.nextPollInSeconds], ['GITHUB_QUOTA_RESERVED', 600, 600]);
  assert.match(repository!.nextStep!, /999 of 5000 GitHub requests are left/);
  assert.ok(github.state.origins.includes('questions') && github.state.origins.includes('readiness'), 'the passes count their requests by origin');
  // The window ended: the repository is polled and its Ticket admitted.
  github.state.quota = undefined;
  remote.issues.push(remoteIssue(1));
  time.advance();
  await time.sleeping();
  assert.equal((await h.list()).works.length, 1);
  // Back in the reserve, a repository with an open Work keeps being polled: its Works are tracked there.
  github.state.quota = { limit: 5000, remaining: 10, resetInSeconds: 600 };
  const polled = h.github.calls.filter(call => call.method === 'listCandidates').length;
  time.advance();
  assert.equal(await time.sleeping(), 60000);
  assert.equal(h.github.calls.filter(call => call.method === 'listCandidates').length, polled + 1);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, AdapterExecutionPorts, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { openStore } from '../../src/control/durable/store.js';
import { observedPull, seedReady } from './readiness-seed.js';
import { executionDoubles } from './publication-doubles.js';
import type { PullRequestObservation } from '../../src/code-repository/index.js';
import { countedConsumption, githubDoubles, manualClock, scope, type Remote } from './doubles.js';
import type { GitHubConsumption } from '../../src/contracts/index.js';
import { blockedBy, blocksType, card, jiraDoubles, jiraSource, type JiraRemote } from './jira-doubles.js';

// A Jira Work's Dependencies go through the Dependency port and the single rule of every tracker: Done (the Done category) satisfies, and an
// own Dependency Done while its cycle is still open holds its dependent, which stacks on the Base's ready pull request. Flow level: real
// Control + Pi Durable + temporary SQLite; GitHub, Jira, the clock and the execution are doubled.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  jira: JiraRemote,
  execution?: (remote: Remote) => AdapterExecutionPorts,
  options: {
    /** More pull requests on the doubled GitHub, besides #7. */
    pullRequests?: Remote['pullRequests'];
    /** The controller's GitHub consumption over the calls of the doubles, which `status` shows. */
    consumption?: (calls: readonly unknown[]) => GitHubConsumption;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-dependency-'));
  const remote: Remote = { issues: [], pulls: {}, pullRequests: { 7: observedPull(), ...options.pullRequests } };
  const github = githubDoubles(remote);
  const counted = options.consumption?.(github.calls);
  const doubles = jiraDoubles(jira);
  const storagePath = join(dir, 'control.sqlite');
  const ports = execution?.(remote);
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      ...(ports ? { execution: ports } : {}),
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [{ ...scope, stackedPullRequests: true }],
        sources: [jiraSource()],
        trackers: { jira: doubles.tracker },
        ...(counted ? { github: counted } : {}),
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function stop() {
    current!.stop.abort();
    await current!.running;
  }
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const byKey = async () =>
    Object.fromEntries(
      ((await current!.control.inspect({ kind: 'list' })) as ListView).works.map(work => [work.ticket.tracker === 'jira' ? work.ticket.key : '', work]),
    ) as Record<string, WorkView>;
  const cycle = async () => {
    current!.time.advance();
    await current!.time.sleeping();
  };
  async function until(predicate: (works: Record<string, WorkView>) => boolean, label: string, rounds = 8) {
    for (let round = 0; round < rounds && !predicate(await byKey()); round++) await cycle();
    assert.ok(predicate(await byKey()), label);
  }
  const control = () => current!.control;
  return { doubles, remote, start, stop, byKey, cycle, until, storagePath, control };
}
const latest = (work: WorkView) => {
  const evaluation = work.dependencies.latest!;
  return [evaluation.conclusion, evaluation.reasons.map(reason => reason.code)];
};

test('a Card held by a visible blocker not in Done starts once that blocker is in the Done category', async t => {
  const ops9 = card('70202', 'OPS-9', { projectId: '10099', labels: [], statusCategory: 'indeterminate' });
  const pag = card('70001', 'PAG-1');
  const h = await harness(t, { cards: [pag, ops9] });
  await h.start();
  await h.until(works => works['PAG-1']?.dependencies.latest?.conclusion === 'satisfied', 'PAG-1 is admitted with no Dependency');
  pag.links = [blockedBy('911', '70202', 'OPS-9')];
  await h.until(works => works['PAG-1']!.dependencies.latest?.conclusion === 'pending', 'the new blocker holds the Work');
  const held = (await h.byKey())['PAG-1']!;
  assert.deepEqual(latest(held), ['pending', ['EXTERNAL_BLOCKER_NOT_DONE']]);
  assert.deepEqual(
    held.impediments.map(item => [item.code, item.owner]),
    [['DEPENDENCY_PENDING', 'none']],
  );
  ops9.statusCategory = 'done';
  await h.until(works => works['PAG-1']!.dependencies.latest?.conclusion === 'satisfied', 'Done releases the Work');
  assert.deepEqual((await h.byKey())['PAG-1']!.impediments, []);
});

test("a Card whose own blocker is Done while that blocker's cycle is still open stays pending and starts stacked over the Base's ready pull request", async t => {
  const base = card('70001', 'PAG-1');
  const jira: JiraRemote = { cards: [base, card('70002', 'PAG-2', { links: [blockedBy('911', '70001', 'PAG-1')] })] };
  const h = await harness(t, jira, remote => executionDoubles(remote, []).ports);
  await h.start();
  await h.until(works => Boolean(works['PAG-1']), 'PAG-1 is admitted');
  const baseId = (await h.byKey())['PAG-1']!.work_id;
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, baseId);
  await opened.close();
  // The Card of the Base moves to Done before its pull request is merged.
  base.statusCategory = 'done';
  await h.start();
  await h.until(works => Boolean(works['PAG-2']?.execution), 'PAG-2 is admitted and starts');
  const work = (await h.byKey())['PAG-2']!;
  assert.deepEqual(latest(work), ['pending', ['OWN_CYCLE_OPEN']]);
  assert.deepEqual(
    [work.dependencies.latest!.stackedOn?.work_id, work.dependencies.latest!.stackedOn?.label, work.execution?.request.base],
    [baseId, 'PAG-1', 'factory/3-abcdef12'],
    "it starts over the Base's branch, never over the trunk without the Base's code",
  );
});

test("who removes an inconclusive evaluation follows its cause: a link type without indication is the operator's, an ambiguous direction the developer's", async t => {
  const pag = card('70001', 'PAG-1');
  const ops9 = card('70202', 'OPS-9', { projectId: '10099', labels: [] });
  const depends = { id: '10500', name: 'Depends', inward: 'depends on', outward: 'is depended on by' };
  const jira: JiraRemote = { cards: [pag, ops9], catalogue: [blocksType, depends] };
  const h = await harness(t, jira);
  await h.start();
  await h.until(works => Boolean(works['PAG-1']), 'PAG-1 is admitted');
  const inconclusive = (works: Record<string, WorkView>) => works['PAG-1']!.impediments.find(item => item.code === 'DEPENDENCY_EVALUATION_INCONCLUSIVE');
  pag.links = [{ linkId: '912', type: depends, end: 'inward', issue: { issueId: '70202', key: 'OPS-9' } }];
  await h.until(works => inconclusive(works)?.owner === 'operator', 'a custom link type waits for the operator');
  assert.deepEqual(latest((await h.byKey())['PAG-1']!), ['inconclusive', ['JIRA_LINK_TYPE_CUSTOM']]);
  const edited = { ...blocksType, inward: 'blocks', outward: 'is blocked by' };
  jira.catalogue = [edited];
  pag.links = [{ linkId: '913', type: edited, end: 'inward', issue: { issueId: '70202', key: 'OPS-9' } }];
  await h.until(works => inconclusive(works)?.owner === 'developer', 'an ambiguous direction waits for the developer');
  assert.deepEqual(latest((await h.byKey())['PAG-1']!), ['inconclusive', ['JIRA_LINK_DIRECTION_AMBIGUOUS']]);
});

test('a Card with a pending or inconclusive Dependency is admitted pending, with no notice on the Card, and starts by itself once it is Done', async t => {
  const ops9 = card('70202', 'OPS-9', { projectId: '10099', labels: [], statusCategory: 'indeterminate' });
  const depends = { id: '10500', name: 'Depends', inward: 'depends on', outward: 'is depended on by' };
  const jira: JiraRemote = {
    cards: [
      card('70001', 'PAG-1', { links: [blockedBy('911', '70202', 'OPS-9')] }),
      card('70002', 'PAG-2', { links: [{ linkId: '912', type: depends, end: 'inward', issue: { issueId: '70202', key: 'OPS-9' } }] }),
      ops9,
    ],
    catalogue: [blocksType, depends],
  };
  const h = await harness(t, jira, remote => executionDoubles(remote, []).ports);
  await h.start();
  await h.until(works => Boolean(works['PAG-1']?.dependencies.latest && works['PAG-2']?.dependencies.latest), 'both Cards are admitted and evaluated');
  const works = await h.byKey();
  assert.deepEqual(latest(works['PAG-1']!), ['pending', ['EXTERNAL_BLOCKER_NOT_DONE']]);
  assert.deepEqual(latest(works['PAG-2']!), ['inconclusive', ['JIRA_LINK_TYPE_CUSTOM']]);
  assert.equal(works['PAG-1']!.execution, null);
  assert.deepEqual(h.doubles.comments, {}, 'no notice on any Card for a Dependency');
  // Each Card admitted is claimed even with its Dependency pending, each Claim under its own reference.
  assert.deepEqual(
    Object.entries(h.doubles.claims).map(([issueId, copies]) => [issueId, copies.map(copy => copy.text!.split('\n')[0])]),
    [
      ['70001', ['[Software Factory · Reivindicação R-1]']],
      ['70002', ['[Software Factory · Reivindicação R-2]']],
    ],
  );
  ops9.statusCategory = 'done';
  await h.until(works => Boolean(works['PAG-1']?.execution), 'Done releases PAG-1 and it starts');
  assert.deepEqual(latest((await h.byKey())['PAG-1']!), ['satisfied', []]);
  assert.deepEqual(h.doubles.comments, {});
});

/** PAG-1 admitted without links and published with its own pull request #7, ready for human review; OPS-9 is another project's Card. */
async function publishedCard(t: { after(fn: () => Promise<void>): void }) {
  const pag = card('70001', 'PAG-1');
  const ops9 = card('70202', 'OPS-9', { projectId: '10099', labels: [], statusCategory: 'indeterminate' });
  const h = await harness(t, { cards: [pag, ops9] });
  await h.start();
  await h.until(works => works['PAG-1']?.dependencies.latest?.conclusion === 'satisfied', 'PAG-1 is admitted with no Dependency');
  const id = (await h.byKey())['PAG-1']!.work_id;
  await h.stop();
  const opened = await openStore(h.storagePath);
  await seedReady(opened.session, id);
  await opened.close();
  await h.start();
  await h.until(works => works['PAG-1']!.readiness?.flag.observed === 'ready', 'PAG-1 is ready for human review');
  await h.cycle();
  // Every Dependency read is recorded as a new evaluation; the Card's other re-reads by ID (authorization) are not Dependency reads.
  const evaluation = async () => (await h.byKey())['PAG-1']!.dependencies.latest!.evaluationId;
  return { h, pag, evaluation, searches: () => h.doubles.calls.filter(call => call.method === 'listCandidates').length };
}

test('a blocker linked to a Card whose Work has its pull request open holds it with DEPENDENCY_PENDING and in draft from the next cycle', async t => {
  const { h, pag } = await publishedCard(t);
  assert.deepEqual((await h.byKey())['PAG-1']!.impediments, []);
  pag.links = [blockedBy('911', '70202', 'OPS-9')];
  await h.cycle();
  const work = (await h.byKey())['PAG-1']!;
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
  assert.deepEqual(latest(work), ['pending', ['EXTERNAL_BLOCKER_NOT_DONE']]);
  assert.equal(work.readiness?.flag.observed, 'draft');
  assert.equal((h.remote.pullRequests![7] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.draft, true, 'the pull request is in draft');
});

test("with the Card's links stable, no cycle reads its Dependencies again nor searches more than once", async t => {
  const { h, pag, evaluation, searches } = await publishedCard(t);
  const [read, searched] = [await evaluation(), searches()];
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.deepEqual([await evaluation(), searches()], [read, searched + 3], 'one search per cycle and no Dependency read');
  pag.links = [blockedBy('911', '70202', 'OPS-9')];
  await h.cycle();
  assert.notEqual(await evaluation(), read, 'a changed link has the Dependencies read again');
  for (let round = 0; round < 2; round++) await h.cycle();
  const settled = await evaluation();
  for (let round = 0; round < 3; round++) await h.cycle();
  assert.equal(await evaluation(), settled, 'held, with the new links stable');
  assert.deepEqual(
    (await h.byKey())['PAG-1']!.impediments.map(item => item.code),
    ['DEPENDENCY_PENDING'],
  );
});

/**
 * PAG-1 and PAG-2 admitted without links, each published over the trunk with its own pull request (#7 from `factory/1-a` and #8 from
 * `factory/2-b`) and ready for human review.
 */
async function publishedCards(t: { after(fn: () => Promise<void>): void }, consumption?: (calls: readonly unknown[]) => GitHubConsumption) {
  const [first, second] = [card('70001', 'PAG-1'), card('70002', 'PAG-2')];
  const pull = (number: number, headRef: string): PullRequestObservation => {
    const observed = observedPull();
    return { ...observed, pullRequest: { ...observed.pullRequest, pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef } };
  };
  const h = await harness(t, { cards: [first, second] }, remote => executionDoubles(remote, []).ports, {
    pullRequests: { 7: pull(7, 'factory/1-a'), 8: pull(8, 'factory/2-b') },
    ...(consumption ? { consumption } : {}),
  });
  await h.start();
  await h.until(works => Boolean(works['PAG-1'] && works['PAG-2']), 'both Cards are admitted');
  const works = await h.byKey();
  await h.stop();
  const opened = await openStore(h.storagePath);
  for (const [key, number, branch] of [
    ['PAG-1', 7, 'factory/1-a'],
    ['PAG-2', 8, 'factory/2-b'],
  ] as const)
    await seedReady(opened.session, works[key]!.work_id, work => {
      Object.assign(work.publication!, { branch, base: 'main' });
      Object.assign(work.publication!.pullRequest!, { pullRequestId: 9000 + number, nodeId: `PR_node${number}`, number, headRef: branch });
      work.pullRequest = { number, url: `https://github.com/acme/project/pull/${number}` };
      work.branch = branch;
    });
  await opened.close();
  await h.start();
  await h.until(works => ['PAG-1', 'PAG-2'].every(key => works[key]!.readiness?.flag.observed === 'ready'), 'both are ready for human review');
  await h.cycle();
  return { h, second };
}
const targetOf = (remote: Remote, number: number) =>
  (remote.pullRequests![number] as Extract<PullRequestObservation, { kind: 'observed' }>).pullRequest.baseRef;

test('a published Card that gets "is blocked by" a Card of the Factory with an open pull request stacks over it', async t => {
  const { h, second } = await publishedCards(t);
  second.links = [blockedBy('911', '70001', 'PAG-1')];
  await h.until(() => (h.remote.nativeStacks ?? []).length > 0, 'the two pull requests form a native stack');
  assert.deepEqual([targetOf(h.remote, 8), h.remote.nativeStacks], ['factory/1-a', [[7, 8]]]);
  const work = (await h.byKey())['PAG-2']!;
  assert.deepEqual([work.dependencies.latest?.stackedOn?.label, work.impediments], ['PAG-1', []]);
});

test("the GitHub requests of a Card's Dependencies read again are counted under the rereads, as in the GitHub round", async t => {
  const { h, second } = await publishedCards(t, countedConsumption);
  const rereads = async () => ((await h.control().inspect({ kind: 'status' })) as ControlStatus).github?.byOrigin['dependency-rereads']?.requests ?? 0;
  const before = await rereads();
  second.links = [blockedBy('911', '70001', 'PAG-1')];
  await h.cycle();
  assert.ok((await rereads()) > before, 'the read of the support of native stacks for its place');
});

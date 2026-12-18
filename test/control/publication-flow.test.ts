import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl, openStore } from './flow-storage.js';
import { works } from '../../src/control/durable/work-record.js';
import type { ConfiguredRepository, Control, ExecutionView, ListView, ShowView, WorkView } from '../../src/control/types.js';
import { githubConsumption, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import type { GitHubConsumption, ReviewFinding, ReviewerNote } from '../../src/contracts/index.js';
import {
  app,
  visualEvidenceCommandOf,
  executionDoubles,
  facts,
  publishOwn,
  observeOwnPull,
  publishWithPatchSection,
  publishWithVisualEvidence,
  pushAs,
  type Activation,
  type Script,
} from './publication-doubles.js';
import type { PushPolicy } from '../../src/workers/index.js';
import { untilHolds } from '../runner/budget.js';

// Flow level (S): real Control + Pi Durable + temporary SQLite, with ticket 13's REAL review rounds and end-of-Execution verification.
// Doubled: GitHub (IssueTracker/CodeRepository), clock, Sandbox lifecycle/identity, Workers (a scripted Builder emitting captures, scripted
// reviewers) and credentials. Not evidence of a real VM, worker, model, reviewer, gate or GitHub.
async function harness(
  t: { after(fn: () => Promise<void>): void },
  remote: Remote,
  scripts: Script[],
  options: {
    reviews?: boolean;
    repository?: ConfiguredRepository;
    github?: GitHubConsumption;
    reviewerFindings?: ReviewFinding[];
    reviewerNotes?: ReviewerNote[];
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-'));
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  const execution = executionDoubles(remote, scripts, options);
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [options.repository ?? scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
        ...(options.github ? { github: options.github } : {}),
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: time.watch(control.run(stop.signal)), time };
    await time.sleeping();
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
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  /** Waits WITHOUT advancing the clock (no new cycle/tick happens meanwhile). */
  const until = async (predicate: () => Promise<boolean>, label: string) => {
    await untilHolds(label, predicate, 5);
  };
  /** Advances polling cycles (each followed by the dispatcher tick) until the predicate holds. */
  const settle = async (predicate: () => Promise<boolean>, label: string) => {
    await untilHolds(
      label,
      async () => {
        if (await predicate()) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  };
  const cycles = async (n: number) => {
    for (let i = 0; i < n; i++) {
      current!.time.advance();
      await current!.time.sleeping();
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  /** Runs the implementation Execution (real ticket 13 rounds) to its confirmed end WITHOUT a further tick; optionally stops the owner. */
  async function implemented(options: { stop?: boolean } = {}) {
    await start();
    await until(async () => (await work())?.execution?.end?.cessation === 'confirmed' && (await work()).execution!.slot.held === false, 'implementation ended');
    const { work_id, branch } = await work();
    if (options.stop) await stop();
    return { work_id, branch: branch! };
  }
  return { github, execution, start, stop, work, settle, cycles, activations, implemented, control: () => current!.control, storagePath };
}
const publicationOf = (work: WorkView) => work.publication!;
const executionsOf = (work: WorkView): ExecutionView[] => [...work.previousExecutions, ...(work.execution ? [work.execution] : [])];

test('AC6: after cessation with a LOST result (worker failure + owner restart) the own publication is discovered and linked, never repeated', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'failure' },
  ]);
  await h.implemented();
  assert.equal(publicationOf(await h.work()).state, 'awaiting-discovery', 'the publication in the boot left its result unknown');
  await h.stop();
  await h.start();
  await h.settle(async () => publicationOf(await h.work()).state === 'published', 'linked after restart');
  await h.cycles(2);
  assert.equal(h.activations().length, 2, 'the push/PR were never repeated');
});

test('ticket 27 AC2: a publication activation interrupted after its push/PR (operational recovery pending) is DISCOVERED and linked; no recovery Builder repeats it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'failure' },
  ]);
  let offset = 0;
  h.execution.ports.calendar = { now: () => Date.now() + offset };
  await h.implemented();
  await h.settle(async () => (await h.work())?.publication?.state === 'published', 'linked after the interrupted publication');
  offset = 3600000; // any persisted recovery wait has passed
  await h.cycles(4);
  const work = await h.work();
  assert.equal(h.activations().length, 2, 'the push/PR are discovered, never repeated by a recovery activation');
  assert.deepEqual([work.queue.pending, work.pendingRecovery], [false, null], 'the publication outcome settles the interrupted publication activation');
});

test('review HIGH 2: a lost start receipt is still an attempt (marked at the activation commit): never a second publication activation', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'receipt-lost' },
  ]);
  await h.implemented();
  await h.cycles(4);
  const work = await h.work();
  assert.equal(publicationOf(work).state, 'published', 'discovered, never `requested` again');
  assert.deepEqual(publicationOf(work).attempts!.length, 1);
  assert.equal(h.activations().filter(item => item.phaseId === 'builder-publication').length, 1);
});

test('review MED 6: a later verified basis updates the SAME own PR once (lease on its linked head); the published head is never re-published', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
    { kind: 'implement', head: 'e'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  const { work_id } = await h.implemented();
  await h.settle(async () => publicationOf(await h.work())?.state === 'published', 'first publication');
  const scope = await h.control().accept({
    request_id: 'scope-1',
    operation: 'update-scope',
    work_id,
    reason: 'Also mention the rollback owner in the smoke page (only that).',
    origin: 'local-cli',
  });
  assert.equal((scope as { outcome?: string }).outcome, 'accepted');
  await h.settle(async () => publicationOf(await h.work()).verified?.head === 'e'.repeat(40) && publicationOf(await h.work()).state === 'published', 'updated');
  const update = h.activations().filter(item => item.phaseId === 'builder-publication')[1]!;
  assert.ok(
    update.prompt.includes(`--force-with-lease=refs/heads/${(await h.work()).branch}:${'d'.repeat(40)}`) &&
      update.prompt.includes('Do NOT create a pull request: #4'),
  );
  const publication = publicationOf(await h.work());
  assert.deepEqual(
    [publication.pullRequest!.number, publication.pullRequest!.headSha, publication.attempts!.map(item => item.head)],
    [4, 'e'.repeat(40), ['d'.repeat(40), 'e'.repeat(40)]],
  );
  assert.deepEqual(publication.linkedHeads, ['d'.repeat(40), 'e'.repeat(40)]);
  const work = await h.work();
  assert.equal(
    [...(work.previousExecutions ?? []), ...(work.execution ? [work.execution] : [])].filter(item => item.request.resume?.reason === 'SCOPE_UPDATED').length,
    1,
    'the scope update is dispatched exactly once',
  );
  await h.cycles(3);
  assert.equal(h.activations().length, 4, 'nothing repeated');
});

test('the active MCP Profiles of the repository reach the Builder that implements as a policy of its Execution, and neither the reviewers nor the publication activation', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const mcp = {
    requestTimeoutMs: 60_000,
    startupTimeoutMs: 10_000,
    sources: [{ server: 'fonte', url: 'https://mcp.example.org/x', tokenFile: '/installation/credentials/fonte-token', tools: ['buscar_erros'] }],
  };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    { repository: { ...scope, mcp, mcpProfiles: ['erros', 'traces'] } },
  );
  const seen: { role: string; mcp: unknown }[] = [];
  const activate = h.execution.ports.workers.activate.bind(h.execution.ports.workers);
  h.execution.ports.workers.activate = async (invocation, ...rest) => {
    seen.push({ role: invocation.context.role, mcp: invocation.mcp ?? null });
    const handle = await activate(invocation, ...rest);
    // The Builder's worker counts its calls per MCP server: names and counts only.
    return invocation.mcp ? { ...handle, completed: handle.completed.then(completed => ({ ...completed, mcpCalls: { fonte: 3 } })) } : handle;
  };
  await h.implemented();
  await h.settle(async () => publicationOf(await h.work())?.state === 'published', 'published');
  assert.deepEqual(
    executionsOf(await h.work()).map(execution => execution.request.policies.mcp ?? null),
    [mcp],
    'recorded with the Execution that implements and publishes in its boot',
  );
  const reviewers = seen.filter(item => item.role !== 'builder');
  assert.ok(reviewers.length >= 2 && reviewers.every(item => item.mcp === null), 'the reviewers have no MCP tool');
  const shown = (await h.control().inspect({ kind: 'show', work_id: (await h.work()).work_id })) as Extract<ShowView, { kind: 'work' }>;
  assert.deepEqual(
    shown.chain.executions.map(execution => execution.mcp),
    [{ active: ['erros', 'traces'], calls: { fonte: 3 } }],
    'the active Profiles and the calls per server of the Execution; the publication activation had no Profile',
  );
});

test('a discovery of the own publication that keeps ending the same is read again after a growing number of polling cycles', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubConsumption();
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishOwn(), end: 'failure' },
    ],
    { github: github.port },
  );
  // The publication activation pushes its PR, then GitHub fails every discovery read, always the same way: the Work waits for it.
  const activate = h.execution.ports.workers.activate.bind(h.execution.ports.workers);
  h.execution.ports.workers.activate = async (invocation, ...rest) => {
    const handle = await activate(invocation, ...rest);
    if (invocation.context.phaseId !== 'builder-publication') return handle;
    return {
      ...handle,
      completed: handle.completed.then(completed => {
        remote.publicationFailure = { code: 'GITHUB_QUERY_FAILED' };
        return completed;
      }),
    };
  };
  await h.implemented();
  await untilHolds(
    'awaiting the discovery',
    async () => Boolean(remote.publicationFailure) && publicationOf(await h.work())?.state === 'awaiting-discovery',
    5,
  );
  const discoveries = () =>
    h.github.calls.filter(call => call.method === 'findPublication' && (call.args as { knownBranches: string[] }).knownBranches.length).length;
  const read: boolean[] = [];
  for (let cycle = 0; cycle < 12; cycle++) {
    const before = discoveries();
    await h.cycles(1);
    read.push(discoveries() > before);
  }
  // The first read and its first repetition follow each other; then 1, 3 and 7 polling cycles pass without a read.
  assert.deepEqual(
    read.map(item => (item ? 'read' : '-')),
    ['read', 'read', 'read', '-', 'read', '-', '-', '-', 'read', '-', '-', '-'],
  );
  assert.equal(publicationOf(await h.work()).state, 'awaiting-discovery');
  // The discoveries were counted as the publication's; the review round reads nothing on GitHub (no PR description).
  assert.ok(!github.state.origins.includes('reviewers') && github.state.origins.includes('publication'), JSON.stringify(github.state.origins));
  // Once GitHub answers, the next read (at most 16 cycles later) goes on with the publication.
  delete remote.publicationFailure;
  await h.settle(async () => publicationOf(await h.work()).state === 'published', 'published after the failures');
});

test('a Work held by a denied base protection read publishes after a restart that stops requiring it, never reading the protection again', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], baseProtection: { state: 'unknown', code: 'GITHUB_ACCESS_DENIED' } };
  const options: { repository: ConfiguredRepository } = { repository: scope };
  const h = await harness(
    t,
    remote,
    [
      // The verified commit reaches the Work branch with the boot (pushed with the App identity): only the protection read holds it.
      {
        kind: 'implement',
        head: 'd'.repeat(40),
        during: (world, activation) => pushAs(world, /branch=(\S+)/.exec(activation.prompt)![1]!, 'd'.repeat(40), app),
      },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    options,
  );
  const { work_id } = await h.implemented();
  await h.cycles(2);
  let work = await h.work();
  assert.deepEqual(
    [publicationOf(work).state, publicationOf(work).reasons, work.pullRequest],
    ['awaiting-discovery', ['BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'], null],
  );
  const shown = async () => ((await h.control().inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>).work;
  assert.equal((await shown()).unverifiedBaseBranch, undefined, 'the protection is required: nothing to say');
  await h.stop();
  // The Operator accepts the risk for this repository; the configuration in force applies from the restart on.
  options.repository = { ...scope, requireBaseProtection: false };
  const before = h.github.calls.length;
  await h.start();
  await h.settle(async () => publicationOf(await h.work()).state === 'published', 'published without the protection');
  work = await h.work();
  assert.equal(work.pullRequest?.number, 4);
  const reads = h.github.calls.slice(before).filter(call => call.method === 'findPublication');
  assert.ok(reads.length > 0);
  assert.ok(
    reads.every(call => (call.args as { base?: string }).base === undefined),
    'the protection of the base branch is not read',
  );
  assert.deepEqual((await shown()).unverifiedBaseBranch, {
    code: 'BASE_PROTECTION_NOT_REQUIRED',
    branch: 'main',
    message:
      "The repository's base branch `main` was not verified by the Operator's decision (requireBaseProtection: false): publication neither reads nor requires its protection, so the Factory App's publication token and the Builder can write to it; readiness does not read its rules for required checks either, so only its classic protection can require a check and a check GitHub does not require never holds the pull request in draft.",
  });
});

const readyForHumanReview = async (h: Awaited<ReturnType<typeof harness>>) => {
  await h.settle(async () => (await h.work()).readiness?.flag.observed === 'ready', 'ready for human review');
  return h.work();
};

test('the publication request carries every finding and every observation the review recorded, up to their limits', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const findings = Array.from({ length: 8 }, (_value, index) => ({
    id: `S${index + 1}`,
    basis: 'requirement' as const,
    reference: '/artifacts/spec/v1/ticket.md#solution',
    location: { path: '/workspace/checkout/docs/a.md', line: index + 1 },
    summary: `Finding ${index + 1}: ${'a long summary '.repeat(8)}`,
  }));
  const notes = Array.from({ length: 8 }, (_value, index) => ({ detail: `Observation ${index + 1}: ${'a long note '.repeat(10)}` }));
  const treatments = findings.map((finding, index) => ({
    round: 1,
    role: 'spec' as const,
    findingId: finding.id,
    outcome: 'not-adopted' as const,
    justification: `Justification ${index + 1}: ${'the Ticket does not require it '.repeat(4)}`,
    evidence: null,
    authorization: null,
  }));
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40), treatments },
      { kind: 'publish', publish: publishOwn(), end: 'success' },
    ],
    { reviewerFindings: findings, reviewerNotes: notes },
  );
  await h.start();
  await h.settle(async () => (await h.work())?.publication?.state === 'published', 'published');
  const publisher = h.activations().find(item => item.phaseId === 'builder-publication')!;
  // Both reviewers record the same eight findings and observations: sixteen of each, and the lists are full to their own limit.
  assert.match(
    publisher.prompt,
    /Reviewer findings \(for the "Achados dos Revisores" section of the pr skill; 16 findings, 8 listed, 8 omitted\)/,
    'the list is full, and what stays out is said, never silently',
  );
  for (const index of [1, 8]) assert.ok(publisher.prompt.includes(`"S${index}"`), `finding S${index}`);
  assert.match(publisher.prompt, /Reviewer notes \(for the "Observações dos Revisores" section of the pr skill; 16 notes, 8 listed, 8 omitted\)/);
  assert.ok(publisher.prompt.includes('Observation 8:'), 'the last observation of the list is there too');
  // The request is launched whole and the Work ends published, with no Question and no Impediment: nothing refuses it for its size. The
  // lists are full at their own limit here, and the sizes the parts keep are proven where they live; the prompt itself has none.
  const work = await h.work();
  assert.equal(publicationOf(work).state, 'published');
  assert.deepEqual(
    work.impediments.map(item => item.code),
    [],
    'no impediment',
  );
  assert.deepEqual(work.questions ?? [], [], 'no Question');
});

test('Visual evidence: the PNG the Builder left is published to the hidden evidence ref by the exact command, the body embeds it by its commit and the Work is ready for human review', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishWithVisualEvidence(['screen.png']), end: 'success' },
  ]);
  await h.start();
  const work = await readyForHumanReview(h);
  const ref = `refs/factory/evidence/${work.work_id}/${'d'.repeat(40)}`;
  assert.deepEqual(remote.visualEvidence, { [ref]: { commit: 'c'.repeat(40), files: ['screen.png'] } });
  assert.ok(remote.pulls[3]![0]!.body!.includes(`![screen.png](https://github.com/acme/project/raw/${'c'.repeat(40)}/screen.png)`));
  const publisher = h.activations().find(item => item.phaseId === 'builder-publication')!;
  assert.equal((publisher.pushPolicy as PushPolicy).visualEvidenceWork, work.work_id);
  assert.ok(h.activations()[0]!.prompt.split('\n')[0]!.includes(' visual-evidence=/artifacts/evidence'), 'the implementation knows the directory');
  assert.deepEqual(
    publicationOf(work).discoveries.at(-1)!.visualEvidence,
    {
      state: 'present',
      ref,
      commit: 'c'.repeat(40),
      files: [{ name: 'screen.png', size: 1000, regular: true }],
    },
    'what Control found at the ref',
  );
  assert.deepEqual(work.impediments, [], 'the hidden ref is no unexplained ref change');
});

test('Visual evidence: with the repository set to visualEvidence false the publication is the one of today: no evidence command, policy or read', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40) },
      { kind: 'publish', publish: publishWithVisualEvidence(['screen.png']), end: 'success' },
    ],
    {
      repository: { ...scope, visualEvidence: false },
    },
  );
  await h.start();
  const work = await readyForHumanReview(h);
  const publisher = h.activations().find(item => item.phaseId === 'builder-publication')!;
  assert.equal(visualEvidenceCommandOf(publisher.prompt), undefined);
  assert.ok(
    h.activations().every(item => !item.prompt.includes('visual-evidence')),
    'no implementation context names it either',
  );
  assert.doesNotMatch(publisher.prompt, /Visual evidence|\/artifacts\/evidence/);
  assert.equal((publisher.pushPolicy as PushPolicy).visualEvidenceWork, undefined);
  assert.equal(remote.visualEvidence, undefined);
  assert.equal(h.github.calls.filter(call => call.method === 'readVisualEvidence').length, 0);
  assert.ok(publicationOf(work).discoveries.every(item => item.visualEvidence === undefined));
});

test('Visual evidence: without files in /artifacts/evidence/ nothing is pushed to an evidence ref and the publication decides as today', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishWithVisualEvidence([]), end: 'success' },
  ]);
  await h.start();
  const work = await readyForHumanReview(h);
  assert.equal(remote.visualEvidence, undefined);
  const last = publicationOf(work).discoveries.at(-1)!;
  assert.deepEqual([last.outcome, last.reasons, last.visualEvidence?.state], ['linked', [], 'absent'], 'the read only says what it found');
});

test("Visual evidence: an evidence commit with a file the program never accepts is detected by Control's check and blocks the publication", async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const entries = [
    { name: 'screen.png', size: 1000, regular: true },
    { name: 'run.sh', size: 10, regular: false },
  ];
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishWithVisualEvidence(['screen.png'], { entries }), end: 'success' },
  ]);
  await h.start();
  await h.settle(async () => (await h.work()).publication?.state === 'blocked', 'publication blocked');
  const work = await h.work();
  assert.deepEqual(publicationOf(work).reasons, ['DESCRIPTION_NONCONFORMANT:VISUAL_EVIDENCE_COMMIT_NOT_CONFORMANT+VISUAL_EVIDENCE_LINK_OUTSIDE_COMMIT']);
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['PUBLICATION_BLOCKED'],
  );
});

test('a Work recorded with codes the Factory no longer emits stays readable: a prompt-size stop and a session replaced by size, a reviewer REVIEWER_PROMPT_TOO_LARGE, a description DESCRIPTION_TOO_LONG', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
  ]);
  await h.implemented();
  await h.settle(async () => publicationOf(await h.work()).state === 'published', 'published');
  const { work_id } = await h.work();
  await h.stop();
  const store = await openStore(h.storagePath);
  await store.session.commit(async tx => {
    const work = (await tx.doc(works, work_id, null)).work!;
    const reviewed = [...(work.previousExecutions ?? []), work.execution].find(execution => execution?.review?.rounds.length)!;
    const reviewer = reviewed.review!.rounds[0]!.reviewers.standards;
    Object.assign(reviewer, { state: 'failed', opinion: null, failure: { code: 'REVIEWER_PROMPT_TOO_LARGE', nextStep: 'Shorten the Ticket.' } });
    work.publication!.description = { conformant: false, reasons: ['DESCRIPTION_TOO_LONG'] };
    work.impediments = [
      ...work.impediments,
      { code: 'PROMPT_TOO_LARGE', scope: 'work', since: '2026-12-11T00:00:00.000Z', nextStep: 'Shorten the Ticket.', owner: 'developer' },
    ];
    const ran = work.execution!;
    ran.request = {
      ...ran.request,
      session: {
        mode: 'replace',
        reason: 'CONTINUATION_TOO_LARGE',
        previousExecutionId: 'old-execution',
        previous: null,
        decidedAt: '2026-12-11T00:00:00.000Z',
      },
    } as unknown as typeof ran.request;
  }, BACKGROUND_CONTEXT);
  await store.close();
  const stored = await openControl({ storagePath: h.storagePath, runtimeInventory: 'unknown' });
  const shown = (await stored.inspect({ kind: 'show', work_id })) as Extract<ShowView, { kind: 'work' }>;
  const round = executionsOf(shown.work).find(execution => execution.review?.rounds.length)!.review!.rounds[0]!;
  assert.deepEqual(round.reviewers.standards.failure, { code: 'REVIEWER_PROMPT_TOO_LARGE', nextStep: 'Shorten the Ticket.' });
  assert.deepEqual(publicationOf(shown.work).description, { conformant: false, reasons: ['DESCRIPTION_TOO_LONG'] });
  assert.ok(
    shown.work.impediments.some(item => item.code === 'PROMPT_TOO_LARGE'),
    'the stop of an older version is shown as it was recorded',
  );
  assert.equal((shown.work.execution!.request.session as { reason?: string }).reason, 'CONTINUATION_TOO_LARGE');
  const stopped = new AbortController();
  stopped.abort();
  await stored.run(stopped.signal);
});

// The Repair that applies the Workflow patch: with the Block WORKFLOWS_PATCH_NOT_APPLIED open, the developer asks for a Repair with the
// existing correction command. Its Execution uses the configuration in force at its start: with `workflows: true` it receives the patch and
// the instruction to apply it, and the workflow change its push brings to the branch ends the Block; with `workflows: false` it leaves the
// patch alone, the Block stays open and nothing ends in a Loss.
const workflowPatch = {
  bytes: 64,
  sha256: '9'.repeat(64),
  text: 'diff --git a/.github/workflows/ci.yml b/.github/workflows/ci.yml\n+  merge_group:\n',
};
const patched = 'e'.repeat(40);
/** The Builder's publication with the Workflow patch section, its own pull request then observed clean at the published head. */
const publishObserved = (remote: Remote, activation: Activation) => {
  publishWithPatchSection(remote, activation);
  const { branch } = facts(activation.prompt);
  observeOwnPull(remote, branch, remote.refs![branch]!);
};
/** The Work published with its Workflow patch pending: the Block, the Notice and the pull request a draft. */
async function blockedByWorkflowPatch(h: Awaited<ReturnType<typeof harness>>, remote: Remote) {
  await h.start();
  await h.settle(async () => (await h.work()).notices?.[0]?.publication.state === 'published', 'the Notice on the pull request');
  const work = await h.work();
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['WORKFLOWS_PATCH_NOT_APPLIED'],
  );
  assert.ok(remote.pulls[3]![0]!.draft, 'the pull request is a draft');
  return work;
}
const requestRepair = async (h: Awaited<ReturnType<typeof harness>>, work_id: string) =>
  h.control().accept({ request_id: 'repair-workflow-patch', operation: 'repair', work_id, reason: 'Apply the Workflow patch.', origin: 'local-cli' });
const repairPrompt = (h: Awaited<ReturnType<typeof harness>>) =>
  h.activations().find(item => item.phaseId !== 'builder-publication' && item.prompt.includes('Factory repair (correction'))!.prompt;

test('with workflows: true in force, the Repair receives the Workflow patch and applies it, its push ends the Block and the pull request leaves the draft', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const options: { repository: ConfiguredRepository } = { repository: { ...scope } };
  const h = await harness(
    t,
    remote,
    [
      { kind: 'implement', head: 'd'.repeat(40), capture: { workflowPatch, workflowsTree: null } },
      { kind: 'publish', publish: publishObserved, end: 'success' },
      // The Repair commits the patch: the workflow directory now exists at its head; the patch file stays in the artifact area.
      { kind: 'implement', head: patched, capture: { workflowPatch, workflowsTree: 'a'.repeat(40) } },
      { kind: 'publish', publish: publishObserved, end: 'success' },
    ],
    options,
  );
  const blocked = await blockedByWorkflowPatch(h, remote);
  // The operator grants `workflows: write` to the App and declares `workflows: true`: the configuration in force from the restart on.
  await h.stop();
  options.repository = { ...scope, workflows: true };
  await h.start();
  assert.equal(((await requestRepair(h, blocked.work_id)) as { outcome: string }).outcome, 'accepted');
  const work = await readyForHumanReview(h);
  const prompt = repairPrompt(h);
  assert.ok(prompt.includes('WORKFLOWS_PATCH_NOT_APPLIED') && prompt.includes('workflows: true'), prompt);
  assert.ok(prompt.includes('apply the Workflow patch in this repair') && prompt.includes('apply --index'), prompt);
  assert.ok(prompt.includes(workflowPatch.text.trimEnd()), 'the patch, whole');
  assert.equal(remote.refs![blocked.branch!], patched, "the Repair's commit reached the branch");
  assert.deepEqual(work.impediments, [], 'the Block ended');
  assert.deepEqual(publicationOf(work).workflowPatch!.applied?.head, patched);
  assert.equal(remote.pullRequests![4]!.kind === 'observed' && remote.pullRequests![4]!.pullRequest.draft, false, 'the pull request left the draft');
  assert.deepEqual(work.losses ?? [], []);
});

test('with workflows: false still in force, the Repair does not apply the Workflow patch, the Block stays open and nothing ends in a Loss', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await harness(t, remote, [
    { kind: 'implement', head: 'd'.repeat(40), capture: { workflowPatch, workflowsTree: null } },
    { kind: 'publish', publish: publishObserved, end: 'success' },
    // The Repair changes nothing for the patch: no workflow commit, the patch file stays in the artifact area.
    { kind: 'implement', head: patched, capture: { workflowPatch, workflowsTree: null } },
    { kind: 'publish', publish: publishObserved, end: 'success' },
  ]);
  const blocked = await blockedByWorkflowPatch(h, remote);
  assert.equal(((await requestRepair(h, blocked.work_id)) as { outcome: string }).outcome, 'accepted');
  await h.settle(async () => ((await h.work()).corrections ?? []).length === 1, 'the Repair closed');
  const prompt = repairPrompt(h);
  assert.ok(prompt.includes('do NOT apply the Workflow patch') && prompt.includes('stays open'), prompt);
  assert.ok(!prompt.includes('apply --index'), 'never the instruction to apply it');
  const work = await h.work();
  assert.deepEqual(
    work.impediments.map(item => item.code),
    ['WORKFLOWS_PATCH_NOT_APPLIED'],
  );
  assert.equal(publicationOf(work).workflowPatch!.applied, null);
  assert.ok(remote.pulls[3]![0]!.draft, 'the pull request stays a draft');
  assert.deepEqual(work.losses ?? [], [], 'no Loss');
  await h.cycles(2);
  assert.equal(remote.comments![4]!.length, 1, 'the Notice is told once');
});

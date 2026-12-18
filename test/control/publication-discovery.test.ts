import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openStore } from './flow-storage.js';
import { admitTicket, initialize, recordDependencies } from '../../src/control/durable/admission.js';
import { readWork, works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { admitExecution, recordEnd, recordIssuance, releaseAfterCessation } from '../../src/control/durable/execution.js';
import { recordPhaseEvent } from '../../src/control/durable/execution-phases.js';
import { createDiscovery, discoveryWork, type DiscoveryOutcome, type DiscoveryRun } from '../../src/control/durable/discovery.js';
import { workBranchName } from '../../src/control/rules/admission.js';
import type { AccessDependencies, DependencyEvaluation, PublicationView } from '../../src/control/types.js';
import type { GitHubTicketRef } from '../../src/issue-tracker/index.js';
import { app, ownPull } from './publication-doubles.js';
import { githubDoubles, remoteIssue, scope, ticket, type Remote } from './doubles.js';
import { card, refOf, site } from './jira-doubles.js';

// Integration level: real Pi Durable and SQLite, the discovery operation of the Publication context driven through its interface; only
// GitHub is doubled, by the repository double of the Control flow tests. The Work, its Execution and its publication basis are the real
// durable records Control writes.
const head = 'd'.repeat(40);
/** The Base Work of the adoption scenarios, as Control holds it: its branch name and its Work id. */
const baseWork = 'b0000000-0000-4000-8000-000000000001';
const baseBranch = 'factory/3-base';
/** One comparison of the own commits, as the Base merge read reports it: the patch identity and where the head sits. */
const patch = (from: string, to: string, mergeBase: string) => ({ state: 'complete' as const, from, to, mergeBase, behindBy: 0, patch: 'p'.repeat(64) });
/** The Base Work as Control holds it: Delivered with the commit that merged its branch into the trunk. */
const deliveredBase = (mergeCommit: string) =>
  ({
    work_id: baseWork,
    result: 'delivered',
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    ticket: ticket(1),
    publication: { state: 'published', branch: baseBranch, pullRequest: { number: 1 } },
    delivery: { merge: { headSha: 'a'.repeat(40), mergeCommitSha: mergeCommit } },
  }) as unknown as WorkRecord;
const evaluation = (attemptId: string): DependencyEvaluation => ({
  evaluationId: `ev-${attemptId}`,
  attemptId,
  source: 'github-rest',
  observedAt: 'x',
  evaluatedAt: 'x',
  access: [],
  completeness: 'complete',
  conclusion: 'satisfied',
  blockers: [],
  reasons: [],
  limitations: [],
});
const grant = {
  role: 'builder' as const,
  purpose: 'builder-start' as const,
  repository: 'acme/project',
  repositoryId: 3,
  installationId: 2,
  permissions: { contents: 'read' as const },
  issuedAt: 'a',
  expiresAt: 'b',
};
const publicationOf = (input: { workId: string; executionId: string; branch: string }): PublicationView => ({
  state: 'awaiting-discovery',
  basisExecutionId: input.executionId,
  marker: `<!-- software-factory:work:${input.workId} head:${head} -->`,
  branch: input.branch,
  base: 'main',
  verified: { executionId: input.executionId, head, contentSha256: 'f'.repeat(64), verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] },
  expectedRemote: null,
  requestedAt: null,
  pullRequest: null,
  description: null,
  discoveries: [],
  reasons: [],
  nextStep: null,
  updatedAt: 'x',
});

/**
 * A Work whose publication awaits THIS test's discovery: a real admitted Work with a real Execution (ended after its cessation, or started
 * while its boot is up with `live`), and the publication basis Control evaluates for it.
 */
async function scenario(
  t: { after(fn: () => Promise<void>): void },
  options: {
    remote: Remote;
    jira?: boolean;
    live?: boolean;
    publication?: Partial<PublicationView>;
    /** The adapter the base Execution names: a name, `null` for none (a record before storage format 5), absent for the admitted one. */
    adapter?: string | null;
    /** The injected Factory App identity read, called outside every catch of the discovery's read (the pinned App by default). */
    appIdentity?: () => Promise<typeof app | null>;
  },
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-discovery-'));
  const opened = await openStore(join(dir, 'control.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const session = opened.session;
  await initialize(session);
  const github = githubDoubles(options.remote);
  const workTicket = options.jira ? refOf(card('10001', 'ACME-1')) : ticket(3);
  const admitted = await admitTicket(
    session,
    options.jira
      ? {
          ticket: workTicket as ReturnType<typeof refOf>,
          repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
          observedAt: 'x',
          authorization: {
            source: 'jira-rest',
            basis: {
              sourceConfigured: true,
              siteId: site.siteId,
              projectId: '10010',
              label: { name: 'factory-ready' },
              route: { componentIds: ['10022'], repository: 'acme/project' },
            },
          },
        }
      : {
          ticket: workTicket as GitHubTicketRef,
          repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
          observedAt: 'x',
          label: { id: 55, name: 'ready-for-agent' },
          publication: { observedAt: 'x', limitations: [] },
        },
  );
  assert.equal(admitted.kind, 'admitted');
  const work_id = (admitted as { work_id: string }).work_id;
  const branch = workBranchName(options.jira ? { tracker: 'jira', issueId: '10001' } : { tracker: 'github', number: 3 }, work_id);
  await session.commit(async tx => {
    const record = (await tx.doc(works, work_id, null)).work!;
    record.queue = { ...record.queue, pending: true };
  }, BACKGROUND_CONTEXT);
  await recordDependencies(session, work_id, evaluation('a1'));
  const reserved = await admitExecution(session, {
    work_id,
    attemptId: 'a1',
    adapters: [{ adapter: 'sandbox', capacity: 1 }],
    authorizationObservedAt: 'x',
    request: { ticket: workTicket.url, repository: 'acme/project', base: 'main', branch, policies: {} },
  });
  assert.equal(reserved.kind, 'reserved');
  const executionId = (reserved as { execution: { executionId: string } }).execution.executionId;
  const recordedAdapter = options.adapter;
  if (recordedAdapter !== undefined) {
    await session.commit(async tx => {
      const execution = (await tx.doc(works, work_id, null)).work!.execution!;
      if (recordedAdapter === null) delete execution.adapter;
      else execution.adapter = recordedAdapter;
    }, BACKGROUND_CONTEXT);
  }
  await recordPhaseEvent(session, work_id, executionId, { phase: 'prepare', event: { kind: 'prepared' } });
  await recordPhaseEvent(session, work_id, executionId, { phase: 'start', event: { kind: 'booted' } });
  await recordIssuance(session, work_id, executionId, { requestedAt: 'x', outcome: 'requested' });
  await recordIssuance(session, work_id, executionId, { outcome: 'issued', metadata: grant });
  // The activation confirms the dependencies of ITS OWN attempt, read again by the revalidation before the launch.
  await recordDependencies(session, work_id, evaluation('a1'));
  await recordPhaseEvent(session, work_id, executionId, {
    phase: 'credential',
    event: { kind: 'credential-confirmed', resume: false },
    activation: { attemptId: 'a1', credential: { ...grant, purpose: 'builder-start' }, promptSha256: 'p', session: null, bootNotice: null },
  });
  await recordPhaseEvent(session, work_id, executionId, {
    phase: 'activate',
    event: { kind: 'activated' },
    start: { receipt: { workId: work_id, id: 'r1', executionId, invocationId: `builder-${executionId}` }, origin: 'controller-1' },
  });
  if (!options.live) {
    await recordEnd(session, work_id, executionId, 'completed', null);
    await releaseAfterCessation(session, work_id, executionId, 'confirmed');
  }
  await session.commit(async tx => {
    (await tx.doc(works, work_id, null)).work!.publication = { ...publicationOf({ workId: work_id, executionId, branch }), ...options.publication };
  }, BACKGROUND_CONTEXT);
  const access: AccessDependencies = {
    tracker: github.tracker,
    repository: github.repository,
    repositories: [scope],
    sources: [],
    factoryApp: async () => app,
  };
  const discovery = createDiscovery({ session, access, appIdentity: options.appIdentity ?? (async () => app) });
  const work = async () => (await readWork(session, work_id))!;
  /** The operation through its interface: the Work as Control holds it, read for this discovery. */
  const discover = async (run: Partial<DiscoveryRun> = {}): Promise<DiscoveryOutcome> => {
    const target = discoveryWork(await work());
    assert.ok(target, 'Control verified a basis for this Work');
    return discovery.discover(target, { trigger: 'verified', attempted: false, live: Boolean(options.live), listing: [await work()], ...run });
  };
  const listing = async () => [await work()];
  return { session, work_id, branch, executionId, work, listing, discover, remote: options.remote };
}

test("the refs Control's own records explain cost no reading of the changed refs, and a pass that stops before reading them all never names an unread ref", async t => {
  const zero = '0'.repeat(40);
  const tip = (n: number) => n.toString(16).padStart(40, '0');
  const person = { login: 'operator-one', id: 5 };
  const push = (before: string, after: string) => ({ before, after, type: 'push', actor: person, at: 'x' });
  const people = Array.from({ length: 31 }, (_, index) => `people-${String(index + 1).padStart(2, '0')}`);
  // Another Work of this installation published its own branch and pushed it at a head Control recorded for it.
  const otherHead = 'e'.repeat(40);
  const otherWork = {
    work_id: 'f0000000-0000-4000-8000-000000000001',
    result: null,
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    ticket: ticket(1),
    publication: {
      state: 'published',
      branch: 'factory/1-other',
      attempts: [{ executionId: 'p-other', head: otherHead, at: 'x', expectedRemote: { state: 'absent' } }],
      linkedHeads: [],
    },
  } as unknown as WorkRecord;
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, { remote, publication: { refsBefore: { 'refs/heads/main': 'b'.repeat(40) } } });
  // Thirty-three refs differ from the request's snapshot: the trunk a person merged, thirty-one branches a person created, and that Work's
  // own branch, which only Control's records explain.
  remote.refs = {
    [h.branch]: head,
    main: 'c'.repeat(40),
    'factory/1-other': otherHead,
    ...Object.fromEntries(people.map((name, index) => [name, tip(index + 1)])),
  };
  remote.activity = {
    main: [push('b'.repeat(40), 'c'.repeat(40))],
    'factory/1-other': [push(zero, otherHead)],
    ...Object.fromEntries(people.map((name, index) => [name, [push(zero, tip(index + 1))]])),
  };

  // Nothing explains that Work's branch here: the set is thirty-three refs, the pass reads its limit of thirty-two and says it stopped.
  const alone = await h.discover({ attempted: true });
  assert.deepEqual([alone.decision.outcome, alone.decision.reasons], ['blocked', ['REF_ACTIVITY_INCOMPLETE:32/33']]);
  const blocked = (await h.work()).publication!;
  assert.deepEqual([blocked.state, blocked.reasons], ['blocked', ['REF_ACTIVITY_INCOMPLETE:32/33']]);
  assert.match(String(blocked.nextStep), /The reading limit of one pass was reached \(32\/33 changed refs whose push activity was read\)/);
  assert.deepEqual(
    (await h.work()).impediments.map(item => item.code),
    ['PUBLICATION_BLOCKED'],
    'a reading cut short is no effect of the guest out of scope',
  );

  // The same window with that Work in the listing: thirty-two refs left, every one read, every one a person's push, so none of them blocks.
  const explained = await h.discover({ attempted: true, listing: [...(await h.listing()), otherWork] });
  assert.deepEqual(
    explained.decision.reasons.filter(reason => /^(REF_ACTIVITY_INCOMPLETE|UNEXPECTED_REF_CHANGE)/.test(reason)),
    [],
    'the explained ref used up no reading of the pass, so every changed ref was read and explained',
  );
});

test('the discovery finds a GitHub Work own pull request by its issue number', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, { remote });
  remote.refs = { [h.branch]: head };
  remote.pulls[3] = [ownPull(h.work_id, h.branch, head)];
  const outcome = await h.discover();
  assert.equal(outcome.decision.outcome, 'linked');
  const publication = (await h.work()).publication!;
  assert.deepEqual([publication.state, publication.pullRequest?.number, publication.pullRequest?.headSha], ['published', 4, head]);
});

/** The Card reference a Jira Work's own PR body must carry (the readable key and its URL, never an issue number). */
const cardBody = (workId: string) =>
  [
    `<!-- software-factory:work:${workId} head:${head} -->`,
    '## Summary',
    'Adds the note. Jira Card ACME-1: https://equipe.atlassian.net/browse/ACME-1',
    '## Validation',
    'Gate passed.',
    '## Risk',
    'Low.',
  ].join('\n');

test('the discovery finds a Jira Work own pull request only by its own branch', async t => {
  const remote: Remote = { pulls: {}, issues: [] };
  const h = await scenario(t, { remote, jira: true });
  remote.refs = { [h.branch]: head };
  // A pull request of another origin: it carries the Card's marker and key, and closes the number a GitHub issue would have.
  remote.pulls[3] = [
    { ...ownPull(h.work_id, 'factory/jira-other', head), body: `${cardBody(h.work_id)}\nCloses #3` },
    ownPull(h.work_id, h.branch, head, { body: cardBody(h.work_id) }),
  ];
  const outcome = await h.discover();
  assert.deepEqual([outcome.kind, outcome.decision.outcome, outcome.decision.reasons], ['recorded', 'linked', []]);
  const publication = (await h.work()).publication!;
  assert.deepEqual([publication.state, publication.pullRequest?.headRef], ['published', h.branch]);
  assert.deepEqual(
    publication.discoveries.at(-1)!.candidates.map(item => item.number),
    [4],
    'only the pull requests of the own branch are correlated',
  );
});

test('an incomplete read of the repository decides nothing', async t => {
  const h = await scenario(t, { remote: { pulls: {}, issues: [remoteIssue(3)], publicationFailure: { code: 'GITHUB_QUERY_FAILED' } } });
  const outcome = await h.discover();
  assert.deepEqual([outcome.decision.outcome, outcome.decision.reasons], ['incomplete', ['GITHUB_QUERY_FAILED']]);
  const publication = (await h.work()).publication!;
  assert.equal(publication.state, 'awaiting-discovery', 'nothing is requested nor blocked by a partial read');
  assert.deepEqual(
    publication.discoveries.map(item => item.outcome),
    ['incomplete'],
  );
});

test('a discovery that throws ends incomplete: its failure is in the history and the next step once per change, and a later discovery replaces it', async t => {
  let failure: Error | null = new Error('SANDBOX_ADAPTER_NOT_CONFIGURED: lambda');
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, {
    remote,
    appIdentity: async () => {
      if (failure) throw failure;
      return app;
    },
  });
  const failures = async () => (await h.work()).history.flatMap(item => (item.event === 'publication-discovery-incomplete' ? [item.detail] : []));

  const outcome = await h.discover();
  assert.deepEqual(
    [outcome.kind, outcome.decision.outcome, outcome.decision.reasons],
    ['recorded', 'incomplete', ['DISCOVERY_FAILED:SANDBOX_ADAPTER_NOT_CONFIGURED', 'lambda']],
  );
  let publication = (await h.work()).publication!;
  assert.equal(publication.state, 'awaiting-discovery', 'a failed discovery decides nothing');
  assert.deepEqual(publication.reasons, ['DISCOVERY_FAILED:SANDBOX_ADAPTER_NOT_CONFIGURED', 'lambda']);
  assert.match(publication.nextStep!, /SANDBOX_ADAPTER_NOT_CONFIGURED/);
  assert.match(publication.nextStep!, /more and more spaced/);
  assert.match(publication.nextStep!, /controller logs/);
  assert.deepEqual(await failures(), ['DISCOVERY_FAILED:SANDBOX_ADAPTER_NOT_CONFIGURED,lambda']);
  assert.ok(!(await h.work()).impediments.length, 'a failed discovery is no Impediment');

  // The same failure again: no new record and no new discovery.
  await h.discover();
  assert.deepEqual(await failures(), ['DISCOVERY_FAILED:SANDBOX_ADAPTER_NOT_CONFIGURED,lambda']);
  assert.equal((await h.work()).publication!.discoveries.length, 1);

  // A failure without a code: the generic code and the class of the error, recorded as a new failure.
  failure = new TypeError("Cannot read properties of undefined (reading 'head')");
  const untyped = await h.discover();
  assert.deepEqual(untyped.decision.reasons, ['DISCOVERY_FAILED:PUBLICATION_DISCOVERY_FAILED', 'TypeError']);
  assert.deepEqual(await failures(), ['DISCOVERY_FAILED:SANDBOX_ADAPTER_NOT_CONFIGURED,lambda', 'DISCOVERY_FAILED:PUBLICATION_DISCOVERY_FAILED,TypeError']);
  assert.match((await h.work()).publication!.nextStep!, /PUBLICATION_DISCOVERY_FAILED/);

  // A discovery that concludes afterwards records its own decision and its own next step.
  failure = null;
  remote.refs = { [h.branch]: head };
  remote.pulls[3] = [ownPull(h.work_id, h.branch, head)];
  const concluded = await h.discover();
  assert.equal(concluded.decision.outcome, 'linked');
  publication = (await h.work()).publication!;
  assert.equal(publication.state, 'published');
  assert.doesNotMatch(publication.nextStep!, /DISCOVERY_FAILED|controller logs/);
  assert.equal((await failures()).length, 2, 'the recovery adds no record of its own');
});

test('the Visual evidence read is recorded by the discovery after the cessation and by the discovery of the boot', async t => {
  for (const live of [false, true]) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, { remote, live });
    const ref = `refs/factory/evidence/${h.work_id}/${head}`;
    remote.refs = { [h.branch]: head };
    remote.pulls[3] = [ownPull(h.work_id, h.branch, head)];
    remote.visualEvidence = { [ref]: { commit: 'e'.repeat(40), files: ['shot.png'] } };
    const outcome = await h.discover();
    assert.deepEqual([outcome.kind, outcome.decision.outcome], ['recorded', 'linked'], live ? 'in the boot' : 'after the cessation');
    const discovery = (await h.work()).publication!.discoveries.at(-1)!;
    assert.deepEqual(discovery.visualEvidence, {
      state: 'present',
      ref,
      commit: 'e'.repeat(40),
      files: [{ name: 'shot.png', size: 1000, regular: true }],
    });
  }
});

test('a discovery of the boot that decides nothing blocks the publication', async t => {
  const h = await scenario(t, { remote: { pulls: {}, issues: [remoteIssue(3)], publicationFailure: { code: 'GITHUB_QUERY_FAILED' } }, live: true });
  const outcome = await h.discover();
  assert.equal(outcome.decision.outcome, 'incomplete');
  const publication = (await h.work()).publication!;
  assert.deepEqual([publication.state, publication.reasons], ['blocked', ['VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP', 'GITHUB_QUERY_FAILED']]);
});

test("the discovery after the cessation adopts GitHub's move of a Stacked Work pull request onto the trunk, and records no decision", async t => {
  const oldHead = head;
  const rebased = 'f'.repeat(40);
  const mergeCommit = 'c'.repeat(40);
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, {
    remote,
    publication: {
      base: baseBranch,
      pullRequest: {
        pullRequestId: 9004,
        nodeId: 'PR_node4',
        number: 4,
        url: 'https://github.com/acme/project/pull/4',
        state: 'open',
        merged: false,
        draft: true,
        headRef: 'factory/3-00000000',
        headSha: oldHead,
        base: baseBranch,
        author: { ...app, type: 'Bot' },
        linkedAt: 'x',
        bodySha256: null,
      },
      linkedHeads: [oldHead],
    },
  });
  await h.session.commit(async tx => {
    const record = (await tx.doc(works, h.work_id, null)).work!;
    record.publication!.pullRequest!.headRef = h.branch;
    record.stack = { base: baseWork, ticket: '#1', basePullRequest: 1, stack: 12, at: 'x' };
  }, BACKGROUND_CONTEXT);
  remote.refs = { [h.branch]: oldHead };
  remote.pulls[3] = [{ ...ownPull(h.work_id, h.branch, head), headSha: rebased, baseRef: 'main' }];
  remote.baseMerges = {
    4: {
      events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
      before: patch(oldHead, oldHead, oldHead),
      after: patch(mergeCommit, rebased, mergeCommit),
    },
  };
  const outcome = await h.discover({ listing: [...(await h.listing()), deliveredBase(mergeCommit)] });
  assert.equal(outcome.kind, 'base-merge-adopted');
  const publication = (await h.work()).publication!;
  assert.deepEqual([publication.base, publication.pullRequest?.headSha], ['main', rebased]);
  assert.deepEqual(publication.discoveries, [], 'the adopted change is not recorded as a decision');
});

test("a Stacked Work's own pull request whose link a failed read never recorded is adopted after the Base's merge, then linked, never recreated", async t => {
  const rebased = 'f'.repeat(40);
  const mergeCommit = 'c'.repeat(40);
  // The attempt created the pull request; the read after it failed, and the record is as it left it: still awaiting the discovery, or blocked
  // by the read that took the pull request GitHub retargeted to the trunk for an unknown one.
  const recorded: Partial<PublicationView>[] = [{}, { state: 'blocked', reasons: ['UNKNOWN_PULL_REQUEST:4'], reevaluation: null }];
  for (const start of recorded) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, { remote, publication: { base: baseBranch, refsBefore: { 'refs/heads/main': 'b'.repeat(40) }, ...start } });
    await h.session.commit(async tx => {
      const record = (await tx.doc(works, h.work_id, null)).work!;
      record.publication!.attempts = [{ executionId: h.executionId, head, at: 'x', expectedRemote: { state: 'absent' } }];
      record.stack = { base: baseWork, ticket: '#1', basePullRequest: 1, stack: 12, at: 'x' };
    }, BACKGROUND_CONTEXT);
    remote.refs = { [h.branch]: rebased, main: mergeCommit };
    remote.pulls[3] = [{ ...ownPull(h.work_id, h.branch, head), headSha: rebased, baseRef: 'main' }];
    remote.baseMerges = {
      4: {
        events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
        before: patch('a'.repeat(40), head, 'a'.repeat(40)),
        after: patch(mergeCommit, rebased, mergeCommit),
      },
    };
    const listing = async () => [...(await h.listing()), deliveredBase(mergeCommit)];
    const label = start.state ?? 'awaiting-discovery';
    const adopted = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.equal(adopted.kind, 'base-merge-adopted', label);
    assert.deepEqual(
      [(await h.work()).publication!.base, (await h.work()).publication!.verified?.head],
      ['main', rebased],
      `${label}: on the trunk, the verified content at GitHub's rebased head`,
    );
    const linked = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.deepEqual([linked.decision.outcome, linked.decision.reasons], ['linked', []], label);
    const work = await h.work();
    assert.deepEqual(
      [work.publication!.state, work.publication!.pullRequest?.number, work.publication!.pullRequest?.headSha, work.pullRequest?.number],
      ['published', 4, rebased, 4],
      `${label}: the pull request it opened is linked, nothing is requested again`,
    );
    assert.deepEqual(work.impediments, [], label);
    assert.ok(!work.history.some(item => item.event === 'publication-requested'), label);
  }
});

test("after GitHub's rebase is adopted, the marker is compared with the reviewed head: the marker without a head stays accepted only where the pull request was linked at it", async t => {
  const rebased = 'f'.repeat(40);
  const mergeCommit = 'c'.repeat(40);
  // The own pull request was linked at the reviewed head before the marker named a head (`linkedHeads`), or never linked at it.
  const cases: [string, string[], string, string[]][] = [
    ['linked at the reviewed head, old marker', [head], 'linked', []],
    ['never linked, old marker', [], 'blocked', ['DESCRIPTION_NONCONFORMANT:MARKER_HEAD_MISMATCH']],
  ];
  for (const [label, linkedHeads, outcome, reasons] of cases) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, { remote, publication: { base: baseBranch, refsBefore: { 'refs/heads/main': 'b'.repeat(40) }, linkedHeads } });
    await h.session.commit(async tx => {
      const record = (await tx.doc(works, h.work_id, null)).work!;
      record.publication!.attempts = [{ executionId: h.executionId, head, at: 'x', expectedRemote: { state: 'absent' } }];
      record.stack = { base: baseWork, ticket: '#1', basePullRequest: 1, stack: 12, at: 'x' };
    }, BACKGROUND_CONTEXT);
    remote.refs = { [h.branch]: rebased, main: mergeCommit };
    const pull = ownPull(h.work_id, h.branch, head);
    remote.pulls[3] = [{ ...pull, body: pull.body!.replace(` head:${head}`, ''), headSha: rebased, baseRef: 'main' }];
    remote.baseMerges = {
      4: {
        events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
        before: patch('a'.repeat(40), head, 'a'.repeat(40)),
        after: patch(mergeCommit, rebased, mergeCommit),
      },
    };
    const listing = async () => [...(await h.listing()), deliveredBase(mergeCommit)];
    assert.equal((await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() })).kind, 'base-merge-adopted', label);
    assert.deepEqual((await h.work()).publication!.verified?.head, rebased, `${label}: the verified content at GitHub's rebased head`);
    const read = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.deepEqual([read.decision.outcome, read.decision.reasons], [outcome, reasons], label);
    const publication = (await h.work()).publication!;
    assert.deepEqual(publication.description?.reasons, reasons.length ? ['MARKER_HEAD_MISMATCH'] : [], label);
  }
});

test("without the stack's record, the own pull request GitHub moved to the trunk when the Base was Delivered and its branch deleted is adopted, then linked", async t => {
  const rebased = 'f'.repeat(40);
  const mergeCommit = 'c'.repeat(40);
  const baseChange = { from: baseBranch, to: 'main', observedAt: 'x', pullRequest: 4 };
  // The record without a link nor a stack: still awaiting the discovery, blocked by the read that took the pull request for an unknown one,
  // or blocked by the base change it was taken for.
  const recorded: Partial<PublicationView>[] = [
    {},
    { state: 'blocked', reasons: ['UNKNOWN_PULL_REQUEST:4'], reevaluation: null },
    { state: 'base-changed', baseChange },
  ];
  for (const start of recorded) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, { remote, publication: { base: baseBranch, refsBefore: { 'refs/heads/main': 'b'.repeat(40) }, ...start } });
    await h.session.commit(async tx => {
      const record = (await tx.doc(works, h.work_id, null)).work!;
      record.publication!.attempts = [{ executionId: h.executionId, head, at: 'x', expectedRemote: { state: 'absent' } }];
      if (start.state === 'base-changed')
        record.impediments.push({ code: 'BASE_TARGET_CHANGED', scope: 'work', owner: 'developer', since: 'x', nextStep: 'restore' });
    }, BACKGROUND_CONTEXT);
    // The Base's branch is gone: GitHub deleted it on the merge.
    remote.refs = { [h.branch]: rebased, main: mergeCommit };
    remote.pulls[3] = [{ ...ownPull(h.work_id, h.branch, head), headSha: rebased, baseRef: 'main' }];
    remote.baseMerges = {
      4: {
        events: ['automatic_base_change_succeeded', 'head_ref_force_pushed'],
        before: patch('a'.repeat(40), head, 'a'.repeat(40)),
        after: patch(mergeCommit, rebased, mergeCommit),
      },
    };
    const listing = async () => [...(await h.listing()), deliveredBase(mergeCommit)];
    const label = start.state ?? 'awaiting-discovery';
    assert.equal((await h.work()).stack ?? null, null, `${label}: never on a stack`);
    const adopted = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.equal(adopted.kind, 'base-merge-adopted', label);
    const linked = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.deepEqual([linked.decision.outcome, linked.decision.reasons], ['linked', []], label);
    const work = await h.work();
    assert.deepEqual(
      [work.publication!.state, work.publication!.base, work.publication!.pullRequest?.number, work.publication!.baseChange ?? null],
      ['published', 'main', 4, null],
      `${label}: the pull request it opened is linked on the trunk`,
    );
    assert.deepEqual(work.impediments, [], `${label}: no BASE_TARGET_CHANGED`);
  }
});

test('a base changed to the trunk from a branch gone from the repository, with no Delivered Base of it, blocks without asking to restore it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const h = await scenario(t, { remote, publication: { base: 'factory/3-base', refsBefore: { 'refs/heads/main': 'b'.repeat(40) } } });
  await h.session.commit(async tx => {
    const record = (await tx.doc(works, h.work_id, null)).work!;
    record.publication!.attempts = [{ executionId: h.executionId, head, at: 'x', expectedRemote: { state: 'absent' } }];
  }, BACKGROUND_CONTEXT);
  remote.refs = { [h.branch]: head, main: 'b'.repeat(40) };
  remote.pulls[3] = [{ ...ownPull(h.work_id, h.branch, head), baseRef: 'main' }];
  const outcome = await h.discover({ trigger: 'after-publication', attempted: true, listing: await h.listing() });
  assert.deepEqual([outcome.decision.outcome, outcome.decision.reasons], ['base-changed', ['BASE_TARGET_CHANGED:factory/3-base->main']]);
  const work = await h.work();
  assert.deepEqual(work.publication!.baseChange, {
    from: 'factory/3-base',
    to: 'main',
    observedAt: work.publication!.baseChange!.observedAt,
    pullRequest: 4,
    fromAbsent: true,
  });
  const step = work.impediments.find(item => item.code === 'BASE_TARGET_CHANGED')!.nextStep;
  assert.equal(step, work.publication!.nextStep);
  assert.match(step, /factory\/3-base is no longer in the repository, so that base cannot be restored/);
  assert.doesNotMatch(step, /restored to/);
  assert.match(step, new RegExp(`factory cancel ${h.work_id}`));
});

test('a base Execution whose Sandbox adapter left the configuration still counts the work in progress the Factory pushed, and one naming no adapter counts none', async t => {
  const wip = 'e'.repeat(40);
  const pushedByApp = [{ before: '0'.repeat(40), after: wip, type: 'push', actor: app, at: 'x' }];
  const cases = [
    { label: 'configured adapter', adapter: undefined, expected: ['absent', []] },
    { label: 'adapter retired from the configuration', adapter: 'lambda', expected: ['absent', []] },
    { label: 'Execution recorded before adapters were named', adapter: null, expected: ['blocked', ['REMOTE_BRANCH_UNKNOWN_CHANGE']] },
  ] as const;
  for (const item of cases) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, { remote, ...(item.adapter === undefined ? {} : { adapter: item.adapter }) });
    // No pull request yet, and the own branch holds a tip the Factory App pushed: only an Execution that publishes work in progress makes it
    // the Factory's own; without it the tip is an unknown change.
    remote.refs = { [h.branch]: wip };
    remote.activity = { [h.branch]: pushedByApp };
    const outcome = await h.discover();
    assert.deepEqual([outcome.decision.outcome, outcome.decision.reasons], item.expected, item.label);
  }
});

test("after its Base's merge, a Work whose base Execution ran on an adapter retired from the configuration adopts GitHub's retarget of its pull request and links it as one with a configured adapter", async t => {
  const mergeCommit = 'c'.repeat(40);
  const baseHead = 'a'.repeat(40);
  const baseChange = { from: baseBranch, to: 'main', observedAt: 'x', pullRequest: 4, fromAbsent: true as const };
  const results: unknown[] = [];
  for (const [label, adapter] of [
    ['configured adapter', undefined],
    ['adapter retired from the configuration', 'lambda'],
  ] as const) {
    const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
    const h = await scenario(t, {
      remote,
      ...(adapter === undefined ? {} : { adapter }),
      publication: { base: baseBranch, refsBefore: { 'refs/heads/main': 'b'.repeat(40) }, state: 'base-changed', baseChange },
    });
    await h.session.commit(async tx => {
      const record = (await tx.doc(works, h.work_id, null)).work!;
      record.publication!.attempts = [{ executionId: h.executionId, head, at: 'x', expectedRemote: { state: 'absent' } }];
      record.impediments.push({ code: 'BASE_TARGET_CHANGED', scope: 'work', owner: 'developer', since: 'x', nextStep: 'restore' });
    }, BACKGROUND_CONTEXT);
    // The Base's branch is gone and GitHub only retargeted the own pull request to the trunk, keeping its head.
    remote.refs = { [h.branch]: head, main: mergeCommit };
    remote.pulls[3] = [{ ...ownPull(h.work_id, h.branch, head), baseRef: 'main' }];
    remote.baseMerges = {
      4: {
        events: ['automatic_base_change_succeeded'],
        before: patch(baseHead, head, baseHead),
        after: { ...patch(mergeCommit, head, mergeCommit), behindBy: 1 },
      },
    };
    const listing = async () => [...(await h.listing()), deliveredBase(mergeCommit)];
    const adopted = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.equal(adopted.kind, 'base-merge-adopted', label);
    const afterAdoption = (await h.work()).publication!;
    assert.deepEqual(
      [afterAdoption.base, afterAdoption.verified?.head, afterAdoption.baseChange, afterAdoption.baseMerge?.mergeCommit],
      ['main', head, null, mergeCommit],
      label,
    );
    assert.deepEqual((await h.work()).impediments, [], `${label}: no BASE_TARGET_CHANGED`);
    const linked = await h.discover({ trigger: 'after-publication', attempted: true, listing: await listing() });
    assert.deepEqual([linked.decision.outcome, linked.decision.reasons], ['linked', []], label);
    const work = await h.work();
    assert.deepEqual(
      [work.publication!.state, work.publication!.pullRequest?.number, work.publication!.pullRequest?.headSha, work.pullRequest?.number],
      ['published', 4, head, 4],
      `${label}: the pull request is linked on the trunk`,
    );
    results.push({
      adopted: [adopted.kind, adopted.decision.outcome, adopted.decision.reasons],
      publication: [work.publication!.state, work.publication!.base, work.publication!.verified?.head, work.publication!.pullRequest?.headSha],
      history: work.history.filter(item => /^publication-/.test(item.event)).map(item => item.event),
    });
  }
  assert.deepEqual(results[0], results[1], 'the retired adapter changes nothing in the adoption nor in the link');
});

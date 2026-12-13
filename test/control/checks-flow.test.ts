import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../../src/control/durable/store.js';
import { admitTicket, initialize } from '../../src/control/durable/admission.js';
import { readWork } from '../../src/control/durable/work-record.js';
import { heldSlots } from '../../src/control/durable/execution.js';
import { checksTarget, createChecksTracker, recordChecks } from '../../src/control/durable/checks.js';
import { evaluateChecks } from '../../src/control/rules/checks.js';
import { evaluateReadiness } from '../../src/control/rules/readiness.js';
import type { ChecksEvaluation } from '../../src/control/types.js';
import type { PullRequestObservation } from '../../src/code-repository/index.js';
import { githubDoubles, scope, ticket, type Remote } from './doubles.js';
import { ownHead, seedPublished } from './checks-seed.js';
import { basisExecution, readyPublication } from './readiness-fixtures.js';

// Ticket 15 flow level (S): real Pi Durable/SQLite commits and the real tracker; GitHub is doubled at the CodeRepository contract.
// Not evidence of the real GitHub boundary (see test/entrypoints/github-checks-*.test.ts and the real-run recipe).
const complete = <T>(value: T) => ({ state: 'complete' as const, value });
function observed(
  runs: { id: number; name: string; status?: string; conclusion?: string | null }[],
  extra: Partial<Extract<PullRequestObservation, { kind: 'observed' }>> = {},
): Extract<PullRequestObservation, { kind: 'observed' }> {
  return {
    kind: 'observed',
    source: 'github-rest',
    observedAt: new Date().toISOString(),
    completedAt: new Date().toISOString(),
    repository: 'acme/project',
    repositoryId: 3,
    pullRequest: {
      pullRequestId: 9007,
      nodeId: 'PR_node7',
      number: 7,
      url: 'https://github.com/acme/project/pull/7',
      state: 'open',
      merged: false,
      draft: true,
      headRef: 'factory/3-abcdef12',
      headSha: ownHead,
      headRepositoryId: 3,
      baseRef: 'main',
      baseSha: 'a'.repeat(40),
      mergeCommitSha: null,
      mergeable: true,
      mergeableState: 'clean',
      author: { id: 41898282, login: 'factory-app[bot]', type: 'Bot' },
    },
    baseTip: complete('b'.repeat(40)),
    classic: complete({ kind: 'required', strict: false, enforcement: 'everyone', checks: [{ context: 'build', integrationId: 15368 }], settings: null }),
    rules: complete([]),
    checkRuns: complete(
      runs.map(run => ({
        headSha: ownHead,
        status: 'completed',
        conclusion: 'success',
        appId: 15368,
        appSlug: 'github-actions',
        checkSuiteId: 500,
        startedAt: null,
        completedAt: null,
        url: null,
        ...run,
      })),
    ),
    statuses: complete([]),
    comparison: complete({ status: 'ahead', aheadBy: 1, behindBy: 0 }),
    recheck: complete({ headSha: ownHead, baseRef: 'main', state: 'open', merged: false }),
    limitations: [],
    final: {
      baseTip: complete('b'.repeat(40)),
      classic: complete({ kind: 'required', strict: false, enforcement: 'everyone', checks: [{ context: 'build', integrationId: 15368 }], settings: null }),
      rules: complete([]),
    },
    ...extra,
  };
}

async function world(
  t: { after(fn: () => Promise<void>): void },
  remote: Partial<Remote> = {},
  options: { window?: { ms: number; reads: number }; stableIntervalMs?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-checks-flow-'));
  const opened = await openStore(join(dir, 'c.sqlite'));
  t.after(async () => {
    await opened.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { session } = opened;
  await initialize(session);
  const admit = async (number: number) => {
    const result = await admitTicket(session, {
      ticket: ticket(number),
      repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
      observedAt: new Date().toISOString(),
      label: { id: 55, name: 'ready-for-agent' },
      publication: { observedAt: new Date().toISOString(), limitations: [] },
    });
    assert.equal(result.kind, 'admitted');
    return result.work_id;
  };
  const github = githubDoubles({ issues: [], pulls: {}, ...remote });
  const busy = new Set<string>();
  const { readWorks } = await import('../../src/control/durable/work-record.js');
  let now = 0;
  const tracker = createChecksTracker({
    session,
    access: {
      tracker: github.tracker,
      repository: github.repository,
      repositories: [scope],
      sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
    },
    readWorks: () => readWorks(session),
    busy: id => busy.has(id),
    perPass: 2,
    clock: { monotonic: () => now },
    minIntervalMs: 60000,
    stableIntervalMs: options.stableIntervalMs ?? 600000,
    ...(options.window ? { window: options.window } : {}),
  });
  const reads = () => github.calls.filter(call => call.method === 'readPullRequest');
  const pass = async (advanceMs = 0) => {
    now += advanceMs;
    await tracker.pass(new AbortController().signal);
  };
  return { session, admit, github, tracker, busy, reads, pass };
}

test('AC4/AC7 storage-real: a waiting explanation is durable, uses no Slot, queue or impediment, and identical re-reads add no history', async t => {
  const remote: Partial<Remote> = {
    pullRequests: {
      7: observed([
        { id: 1, name: 'build' },
        { id: 2, name: 'build', status: 'queued', conclusion: null },
      ]),
    },
  };
  const h = await world(t, remote);
  const id = await h.admit(3);
  await seedPublished(h.session, id, { requiredChecks: ['build'] });
  const before = (await readWork(h.session, id))!;
  await h.pass(60000);
  const after = (await readWork(h.session, id))!;
  const latest = after.checks!.latest;
  assert.deepEqual(
    [latest.outcome, latest.reasons, latest.pullRequest.headSha],
    ['waiting', [{ category: 'wait', code: 'REQUIRED_CHECK_PENDING', subject: 'build' }], ownHead],
  );
  assert.deepEqual(
    latest.localGates,
    { declared: ['build'], requiredByGitHub: ['build'], notRequiredByGitHub: [] },
    'ticket 13 declared checks are correlated, not certified',
  );
  assert.deepEqual(
    [after.queue, after.impediments, await heldSlots(h.session, ['test'])],
    [before.queue, before.impediments, 0],
    'a CI wait is not a Slot, a queue entry or a defect',
  );
  assert.deepEqual(
    after.history.filter(item => item.event === 'checks-evaluated').map(item => item.detail),
    [`waiting@${ownHead}:REQUIRED_CHECK_PENDING:build`],
  );
  await h.pass(60000);
  const again = (await readWork(h.session, id))!;
  assert.equal(again.history.filter(item => item.event === 'checks-evaluated').length, 1, 'an identical explanation is not appended');
  assert.equal(again.checks!.latest.at, latest.at, 'an identical explanation is not rewritten (no commit)');
  assert.deepEqual(again.checks!.history, []);
  remote.pullRequests![7] = observed([
    { id: 1, name: 'build' },
    { id: 2, name: 'build', conclusion: 'failure' },
  ]);
  await h.pass(60000);
  const failed = (await readWork(h.session, id))!;
  assert.deepEqual(
    [failed.checks!.latest.outcome, failed.checks!.history.map(item => [item.outcome, item.reasons])],
    ['failing', [['waiting', ['wait:REQUIRED_CHECK_PENDING:build']]]],
    'the earlier explanation stays visible as history',
  );
  assert.deepEqual([failed.queue, failed.impediments], [before.queue, before.impediments], 'a failure is classified for ticket 22, never launched here');
  assert.equal(h.reads().length, 3);
});

test('AC1: only a linked own PR of an open, idle Work is read; an unavailable or throwing read is explained as indeterminate, never green', async t => {
  const h = await world(t);
  const unpublished = await h.admit(1);
  const running = await h.admit(2);
  const requested = await h.admit(4);
  await seedPublished(h.session, running);
  await seedPublished(h.session, requested, { state: 'requested' });
  h.busy.add(running);
  await h.pass(60000);
  assert.equal(h.reads().length, 0, 'not published, requested-only, or an activity of the Work running: nothing is read');
  assert.equal(checksTarget((await readWork(h.session, unpublished))!), null);
  h.busy.clear();
  await h.pass(60000);
  assert.deepEqual((await readWork(h.session, running))!.checks!.latest.reasons, [
    { category: 'indeterminate', code: 'PULL_REQUEST_UNAVAILABLE', subject: 'GITHUB_NOT_FOUND_OR_HIDDEN' },
  ]);
  h.github.repository.readPullRequest = async () => {
    throw new Error('synthetic adapter failure');
  };
  await h.pass(120000);
  const thrown = (await readWork(h.session, running))!.checks!.latest;
  assert.deepEqual([thrown.outcome, thrown.reasons.map(item => item.subject)], ['indeterminate', ['PULL_REQUEST_QUERY_FAILED']]);
});

test('AC7: an explanation is recorded only for the PR still linked to the current Work; reads are bounded per pass and rotate', async t => {
  const h = await world(t, { pullRequests: { 7: observed([{ id: 1, name: 'build' }]) } });
  const ids = [await h.admit(1), await h.admit(2), await h.admit(3)];
  for (const id of ids) await seedPublished(h.session, id);
  const work = (await readWork(h.session, ids[0]!))!;
  const target = checksTarget(work)!;
  const evaluation = evaluateChecks({ at: new Date().toISOString(), expect: target.expect, observation: observed([{ id: 1, name: 'build' }]) });
  assert.equal(await recordChecks(h.session, ids[0]!, { ...target, nodeId: 'PR_relinked' }, evaluation), 'stale', 'the own PR changed between read and commit');
  assert.equal((await readWork(h.session, ids[0]!))!.checks ?? null, null);
  await h.pass(60000);
  assert.equal(h.reads().length, 2, 'at most perPass reads per tick');
  await h.pass(60000);
  const third = (await readWork(h.session, ids[2]!))!;
  assert.equal(third.checks?.latest.outcome, 'satisfied', 'the Work not read in the previous pass is read first');
  const stopped = new AbortController();
  stopped.abort();
  const count = h.reads().length;
  await h.tracker.pass(stopped.signal);
  assert.equal(h.reads().length, count, 'no read after the owner stops');
});

test('review MED 2: per-Work minimum interval, backoff honouring waitSeconds, light reads of an unchanged stable head, a time-window bound', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: observed([{ id: 1, name: 'build' }]) } };
  const h = await world(t, remote, { window: { ms: 3600000, reads: 3 } });
  const id = await h.admit(3);
  await seedPublished(h.session, id);
  await h.pass(0);
  assert.equal((await readWork(h.session, id))!.checks!.latest.outcome, 'satisfied');
  await h.pass(30000);
  assert.equal(h.reads().length, 1, 'not due before the minimum interval');
  await h.pass(30000);
  const light = h.reads().at(-1)!.args as { unless?: unknown };
  assert.deepEqual(
    [h.reads().length, light.unless],
    [2, { headSha: ownHead, baseRef: 'main', draft: true }],
    'a stable explanation of an unchanged head: light read only',
  );
  remote.pullRequests![7] = observed([{ id: 1, name: 'build' }], {
    pullRequest: { ...observed([]).pullRequest, headSha: 'e'.repeat(40) },
    recheck: complete({ headSha: 'e'.repeat(40), baseRef: 'main', state: 'open', merged: false }),
  });
  await h.pass(60000);
  const moved = (await readWork(h.session, id))!.checks!;
  assert.deepEqual(
    [moved.latest.pullRequest.headSha, moved.latest.outcome, moved.history.map(item => item.headSha)],
    ['e'.repeat(40), 'indeterminate', [ownHead]],
    'a new head (not linked by the Factory) is fully re-read and explained; the old head stays as history',
  );
  remote.pullRequests![7] = {
    kind: 'unavailable',
    source: 'github-rest',
    observedAt: new Date().toISOString(),
    repository: 'acme/project',
    code: 'GITHUB_RATE_LIMITED',
    waitSeconds: 900,
    nextStep: 'synthetic',
  };
  await h.pass(60000);
  const limited = h.reads().length;
  await h.pass(600000);
  assert.equal(h.reads().length, limited, 'the GitHub-indicated wait (900 s) is honoured beyond the backoff');
  await h.pass(300000);
  assert.equal(h.reads().length, limited, 'window bound: at most 3 full collections per hour');
  await h.pass(2600000);
  assert.equal(h.reads().length, limited + 1);
});

test('a merge rule that blocks readiness is re-read every polling interval, within the window; without it the stable interval stands', async t => {
  const update = [{ type: 'update', ruleset: { id: 11, sourceType: 'Repository', source: 'acme/project' } }];
  const blocked = () => observed([{ id: 1, name: 'build' }], { rules: complete(update), final: { ...observed([]).final, rules: complete(update) } }) as never;
  const remote: Partial<Remote> = { pullRequests: { 7: blocked() } };
  const h = await world(t, remote, { window: { ms: 3600000, reads: 2 } });
  const id = await h.admit(3);
  await seedPublished(h.session, id);
  await h.pass(0);
  assert.equal((await readWork(h.session, id))!.checks!.latest.outcome, 'blocked');
  remote.pullRequests![7] = observed([{ id: 1, name: 'build' }]);
  await h.pass(60000);
  assert.deepEqual(
    [(h.reads().at(-1)!.args as { unless?: unknown }).unless, (await readWork(h.session, id))!.checks!.latest.outcome],
    [undefined, 'satisfied'],
    'the rule removed is seen on the next polling read (a full one)',
  );
  await h.pass(60000);
  assert.ok((h.reads().at(-1)!.args as { unless?: unknown }).unless, 'no merge block: back to light reads until the stable interval');

  remote.pullRequests![7] = blocked();
  const other = await world(t, remote, { window: { ms: 3600000, reads: 2 } });
  await seedPublished(other.session, await other.admit(3));
  await other.pass(0);
  await other.pass(60000);
  await other.pass(60000);
  assert.equal(other.reads().length, 2, 'the frequent full reads still respect the window');
});

// GitHub recomputes the mergeability of every open PR when the base moves, so the full read taken right after a neighbouring merge often
// finds `mergeable: null`. That unknown mergeability is transient evidence: it is re-read on the next polling cycle, and only a run of
// unknown reads backs off (one, two, four and eight cycles, never past the stable interval), so a conflict reaches readiness in seconds
// instead of after the stable interval.
const mergeability = (value: boolean | null): Extract<PullRequestObservation, { kind: 'observed' }> =>
  observed([{ id: 1, name: 'build' }], {
    pullRequest: { ...observed([]).pullRequest, mergeable: value, mergeableState: value === null ? null : value ? 'clean' : 'dirty' },
  });
const isFull = (read: { args?: unknown }) => (read.args as { unless?: unknown }).unless === undefined;
const fullReads = (h: { reads(): { args?: unknown }[] }) => h.reads().filter(isFull).length;
/** Readiness of the Work's own PR from the recorded explanation, with every other condition of the record satisfied. */
const readinessOf = (workId: string, checks: ChecksEvaluation) => {
  const at = new Date().toISOString();
  return evaluateReadiness({
    at,
    source: 'recorded',
    facts: {
      result: 'open',
      current: true,
      publication: readyPublication(workId),
      execution: basisExecution(),
      previousExecutions: [],
      impediments: [],
      dependencies: {
        latest: {
          evaluationId: 'd',
          attemptId: 'p',
          source: 'github-rest',
          observedAt: at,
          evaluatedAt: at,
          access: [],
          completeness: 'complete',
          conclusion: 'satisfied',
          blockers: [],
          reasons: [],
          limitations: [],
        },
        lastComplete: null,
      },
      queue: { pending: false },
      correction: null,
      pendingRecovery: null,
    },
    checks,
    installation: 'settled',
  });
};
const conflictReasons = (evaluation: ReturnType<typeof readinessOf>) =>
  evaluation.reasons.filter(reason => reason.area === 'conflict').map(reason => [reason.certainty, reason.code]);

test('unknown mergeability is re-read by a FULL read on the next cycle: the confirmed conflict reaches readiness, the confirmed merge clears it', async t => {
  const remote: Partial<Remote> = { pullRequests: { 7: mergeability(null) } };
  const h = await world(t, remote);
  const id = await h.admit(3);
  await seedPublished(h.session, id);
  await h.pass(0);
  const unknown = (await readWork(h.session, id))!.checks!.latest;
  assert.deepEqual([unknown.outcome, unknown.conflict], ['satisfied', 'unknown'], 'a stable explanation with unknown mergeability');
  assert.deepEqual(conflictReasons(readinessOf(id, unknown)), [['uncertain', 'MERGEABILITY_UNKNOWN']]);
  remote.pullRequests![7] = mergeability(false);
  await h.pass(60000);
  assert.ok(isFull(h.reads().at(-1)!), 'the cycle after the unknown read is a full one, not a light read of the PR alone');
  const conflicted = (await readWork(h.session, id))!.checks!.latest;
  const readiness = readinessOf(id, conflicted);
  assert.deepEqual(
    [conflicted.conflict, conflictReasons(readiness), readiness.decision],
    ['conflict', [['confirmed', 'MERGE_CONFLICT']], 'not-ready'],
    'a confirmed conflict is a confirmed readiness reason: the Repair is what follows it',
  );

  const joinedConflict: Partial<Remote> = { pullRequests: { 7: mergeability(null) } };
  const other = await world(t, joinedConflict);
  const otherId = await other.admit(3);
  await seedPublished(other.session, otherId);
  await other.pass(0);
  joinedConflict.pullRequests![7] = mergeability(true);
  await other.pass(60000);
  assert.ok(isFull(other.reads().at(-1)!), 'the same full read one cycle later');
  const merged = (await readWork(other.session, otherId))!.checks!.latest;
  assert.deepEqual(
    [merged.conflict, conflictReasons(readinessOf(otherId, merged)), readinessOf(otherId, merged).decision],
    ['none', [], 'ready'],
    'a confirmed mergeability returns the readiness',
  );
});

test('a run of unknown mergeabilities backs off one, two, four and eight cycles, never past the stable interval, within the window', async t => {
  const cycles = async (h: Awaited<ReturnType<typeof world>>, count: number) => {
    const full: number[] = [];
    for (let cycle = 0; cycle < count; cycle++) {
      await h.pass(cycle === 0 ? 0 : 60000);
      if (isFull(h.reads().at(-1)!)) full.push(cycle);
    }
    return full;
  };
  const remote: Partial<Remote> = { pullRequests: { 7: mergeability(null) } };
  const h = await world(t, remote, { window: { ms: 3600000, reads: 40 } });
  await seedPublished(h.session, await h.admit(3));
  assert.deepEqual(await cycles(h, 16), [0, 1, 3, 7, 15], 'one, two, four and eight polling cycles apart');

  // A shorter stable interval is a ceiling: the run never schedules a full read past it.
  const capped: Partial<Remote> = { pullRequests: { 7: mergeability(null) } };
  const ceiling = await world(t, capped, { window: { ms: 3600000, reads: 40 }, stableIntervalMs: 180000 });
  await seedPublished(ceiling.session, await ceiling.admit(3));
  assert.deepEqual(await cycles(ceiling, 16), [0, 1, 3, 6, 9, 12, 15], 'three cycles apart once the backoff passes the ceiling');

  // The installation's window of full collections still bounds the re-reads: the light reads continue, the full ones wait.
  const windowed: Partial<Remote> = { pullRequests: { 7: mergeability(null) } };
  const bounded = await world(t, windowed, { window: { ms: 3600000, reads: 2 } });
  await seedPublished(bounded.session, await bounded.admit(3));
  await bounded.pass(0);
  await bounded.pass(60000);
  assert.equal(fullReads(bounded), 2);
  await bounded.pass(60000);
  assert.deepEqual([fullReads(bounded), bounded.reads().length], [2, 3], 'a due full read waits for the window; the light read runs');
  await bounded.pass(60000);
  assert.deepEqual([fullReads(bounded), bounded.reads().length], [2, 3], 'nothing is read while the full read is due and the window is full');
});

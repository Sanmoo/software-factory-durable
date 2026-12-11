import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openControl } from '../../src/control/index.js';
import { openStore } from '../../src/control/durable/store.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import type { BranchCleanupResult, BranchCleanupSelection } from '../../src/code-repository/index.js';
import type { Control, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { app, executionDoubles, facts, ownPull, publishOwn, type Activation } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level (S), ticket 815: two Works of the same installation and repository. Work 4 is Delivered and its own branch is deleted by Control's
// own Cleanup, which records `removed`; Work 3's publication window held that branch at exactly the merged head, and Work 3 is blocked with
// `UNEXPECTED_REF_CHANGE` and `GUEST_EFFECT_OUT_OF_SCOPE` — the record the earlier rule left. Nothing is invented here: real Control + Pi
// Durable + temporary SQLite, GitHub, Sandbox, Workers and credentials doubled. The next read lifts the block and both impediments with no
// command, and the publication is never repeated. Not evidence of a real VM, worker or GitHub.
async function harness(t: { after(fn: () => Promise<void>): void }) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-cleanup-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)] };
  const github = githubDoubles(remote);
  const storagePath = join(dir, 'control.sqlite');
  // Ticket 17's own branch cleanup, as GitHub performs it: the branch is deleted only while its tip is exactly the merged own PR head.
  const repository = {
    ...github.repository,
    async cleanupBranch(selection: BranchCleanupSelection, effect: { effectId: string }): Promise<BranchCleanupResult> {
      const result = (outcome: BranchCleanupResult['outcome'], code: string, tip: string | null): BranchCleanupResult => ({
        outcome,
        code,
        observedAt: new Date().toISOString(),
        tip,
        revocation: 'revoked',
        nextStep: 'synthetic',
        effectId: effect.effectId,
      });
      const tip = remote.refs?.[selection.branch];
      if (tip === undefined) return result('absent', 'BRANCH_ABSENT', null);
      if (tip !== selection.expectedTip) return result('refused', 'BRANCH_TIP_CHANGED', tip);
      delete remote.refs![selection.branch];
      return result('removed', 'BRANCH_DELETED', tip);
    },
  };
  // Work 3 publishes first; Work 4 (labelled after it) publishes second, its own branch at its own merged-own-PR head.
  const publish4 = (target: Remote, activation: Activation) => {
    const { workId, branch, head } = facts(activation.prompt);
    (target.refs ??= {})[branch] = head;
    target.pulls[4] = [
      ownPull(workId, branch, head, {
        pullRequestId: 9005,
        nodeId: 'PR_node5',
        number: 5,
        url: 'https://github.com/acme/project/pull/5',
        body: [
          `<!-- software-factory:work:${workId} -->`,
          '## Summary',
          'Adds the note. Closes #4',
          '## Validation',
          'Gate t1 passed.',
          '## Risk',
          'Low.',
        ].join('\n'),
      }),
    ];
  };
  const execution = executionDoubles(remote, [
    { kind: 'implement', head: 'd'.repeat(40) },
    { kind: 'publish', publish: publishOwn(), end: 'success' },
    { kind: 'implement', head: 'e'.repeat(40) },
    { kind: 'publish', publish: publish4, end: 'success' },
  ]);
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  async function stop() {
    current!.stop.abort();
    assert.deepEqual(await current!.running, { kind: 'clean' });
  }
  t.after(async () => {
    if (current && !current.stop.signal.aborted) await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async (ticket: number) =>
    ((await current!.control.inspect({ kind: 'list' })) as ListView).works.find(item => item.ticket.number === ticket) as WorkView;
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
    return true;
  };
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  /** With the owner stopped: rewrites a stored Work exactly as an earlier version of Control (or a person's merge) left it. */
  async function seed(work_id: string, change: (work: WorkRecord) => void) {
    const store = await openStore(storagePath);
    await store.session.commit(async tx => {
      change((await tx.doc(works, work_id, null)).work!);
    }, BACKGROUND_CONTEXT);
    await store.close();
  }
  return { remote, start, stop, work, settle, activations, seed };
}

test('a branch the Cleanup of a Delivered Work removed no longer blocks another publication, and its block lifts by itself', async t => {
  const h = await harness(t);
  await h.start();
  await h.settle(async () => (await h.work(3))?.publication?.state === 'published', 'Work 3 published');
  h.remote.issues.push(remoteIssue(4));
  await h.settle(async () => (await h.work(4))?.publication?.state === 'published', 'Work 4 published');
  const [three, four] = [await h.work(3), await h.work(4)];
  const branch = four.branch!;
  const mergedHead = h.remote.refs![branch]!;
  assert.equal(mergedHead, four.publication!.pullRequest!.headSha, "Work 4's own branch is at its own pull request head");
  await h.stop();

  // A person merges Work 4's pull request: Control records the delivery, and its own PR head is the tip the Cleanup deletes the branch at.
  const at = '2026-12-11T13:42:37.000Z';
  await h.seed(four.work_id!, record => {
    const pull = record.publication!.pullRequest!;
    record.result = 'delivered';
    record.delivery = {
      state: 'delivered',
      pullRequest: {
        pullRequestId: pull.pullRequestId,
        nodeId: pull.nodeId,
        number: pull.number,
        url: pull.url,
        headRef: pull.headRef,
        base: pull.base,
        heads: [mergedHead],
      },
      observations: [],
      merge: {
        mergedAt: at,
        mergeCommitSha: 'b'.repeat(40),
        headSha: mergedHead,
        pullRequestId: pull.pullRequestId,
        number: pull.number,
        url: pull.url,
        confirmedAt: at,
        observedAt: at,
        duringActivity: null,
      },
      lastReadAt: at,
      nextStep: '',
    };
    // Ticket 17's Cleanup of the delivered Work, not swept yet: its own branch at exactly the merged head is what it deletes.
    record.cleanup = {
      state: 'waiting',
      eligibility: { eligible: true, reasons: [], checkedAt: at },
      evidence: [],
      resources: [],
      protected: [],
      sweeps: 0,
      lastSweepAt: null,
      nextStep: '',
    };
  });
  // The Cleanup of Work 4 (ticket 17) deletes its own branch and records the result Control wrote: `removed`.
  await h.start();
  const vanished = await h.settle(
    async () => ((await h.work(4))?.cleanup?.resources ?? []).some(item => item.id === `remote-branch:${branch}` && item.state === 'removed'),
    'Work 4 cleanup recorded removed',
  );
  const cleaned = await h.work(4);
  const resource = cleaned.cleanup!.resources.find(item => item.id === `remote-branch:${branch}`)!;
  assert.equal(vanished, true);
  assert.equal(h.remote.refs![branch], undefined, 'the branch is gone from the repository');
  assert.deepEqual([resource.state, resource.attempts.at(-1)!.outcome], ['removed', 'removed']);
  assert.ok(
    cleaned.history.some(entry => entry.event === 'cleanup-result' && (entry as { detail?: string }).detail?.includes('remote-branch:removed')),
    'the removal is Control history, not GitHub activity',
  );
  await h.stop();

  // Work 3, whose request window held that branch at exactly that head, is blocked by the earlier rule — both impediments and the block.
  const cleanedRef = `refs/heads/${branch}`;
  const oldStep = 'Publication is not repeated or adopted automatically (old text).';
  await h.seed(three.work_id!, record => {
    Object.assign(record.publication!, {
      state: 'blocked',
      reasons: [`UNEXPECTED_REF_CHANGE:${cleanedRef}`],
      refsBefore: { 'refs/heads/main': 'b'.repeat(40), [cleanedRef]: mergedHead },
      linkedHeads: [],
      nextStep: oldStep,
    });
    record.impediments = [
      { code: 'PUBLICATION_BLOCKED', scope: 'work', owner: 'developer', since: 'x', nextStep: oldStep },
      { code: 'GUEST_EFFECT_OUT_OF_SCOPE', scope: 'work', owner: 'developer', since: 'x', nextStep: 'old text' },
    ];
  });
  await h.start();
  const lifted = await h.settle(async () => (await h.work(3))?.publication?.state === 'published', 'the block lifts by itself');
  const shown = await h.work(3);
  const last = shown.publication!.discoveries.at(-1)!;
  assert.equal(lifted, true);
  assert.deepEqual([shown.publication!.state, shown.publication!.reasons], ['published', []], 'no UNEXPECTED_REF_CHANGE');
  assert.deepEqual([last.outcome, last.reasons], ['linked', []], 'the read decided with no command');
  assert.deepEqual(
    shown.impediments.map(item => item.code),
    [],
    'both impediments of the false positive are lifted',
  );
  assert.equal(shown.publication!.reevaluation ?? null, null, 'no operator re-evaluation was needed');
  assert.deepEqual(shown.publication!.linkedHeads, [shown.publication!.verified!.head]);
  assert.equal(h.activations().length, 4, 'one implementation and one publication activation per Work: never repeated');
  await h.stop();
});

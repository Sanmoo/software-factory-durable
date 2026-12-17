import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl, openStore } from './flow-storage.js';
import type { Control, ExecutionView, ListView, WorkView } from '../../src/control/types.js';
import { pushDenied, type PushPolicy } from '../../src/workers/index.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { executionClock } from './budget-doubles.js';
import { head, seedReady } from './readiness-seed.js';
import { executionDoubles, ownPull, type Activation, type Script } from './publication-doubles.js';
import { untilHolds } from '../runner/budget.js';

// Flow level: real Control + Pi Durable + temporary SQLite. Doubled: GitHub, the polling clock, the monotonic clock of the Execution (the
// boot clock runs on it), the Sandbox, the Workers (scripted Builder activations) and credentials. A Publication Execution preserves the
// verified head when its boot is swapped or its Preservation gate refuses: the activation that does it is publish-only, asks for no commit
// and names the Publication push, the one the Builder Host allows it (`pushDenied` is the Host's own guard).
const main = 'b'.repeat(40);
/** The tip of the Work branch the Publication was recorded over: an earlier commit the gate confirmed there. */
const earlier = 'c'.repeat(40);
const margin = 3000_000;
const configured = 'https://github.com/acme/project.git';

async function harness(t: { after(fn: () => Promise<void>): void }, scripts: Script[]) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-publication-preservation-'));
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], comments: { 3: [] }, refs: { main }, graph: { [head]: [earlier], [earlier]: [main] } };
  const github = githubDoubles(remote);
  const mono = executionClock();
  const execution = executionDoubles(remote, scripts, { clock: mono.clock });
  const storagePath = join(dir, 'control.sqlite');
  let current: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath,
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        factoryApp: async () => ({ login: 'factory-app[bot]', id: 41898282 }),
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: time.watch(control.run(stop.signal)), time };
    await time.sleeping();
  }
  async function stop() {
    if (!current || current.stop.signal.aborted) return;
    current.stop.abort();
    await current.running;
  }
  t.after(async () => {
    await stop();
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined;
  const activations = () => execution.calls.filter(call => call.kind === 'activate').map(call => call.detail as Activation);
  const settle = (label: string, predicate: (shown: WorkView | undefined) => boolean | undefined) =>
    untilHolds(
      () => `${label}: ${JSON.stringify(activations().map(item => item.phaseId))}`,
      async () => {
        if (predicate(await work())) return true;
        if (current!.time.isSleeping()) current!.time.advance();
        return false;
      },
      5,
    );
  /** The admitted Work, seeded as the Publication Control requests: the verified head is in the guest, the Work branch is still at `earlier`. */
  async function requested() {
    await start();
    await settle('admitted', value => Boolean(value));
    const shown = (await work())!;
    await stop();
    const opened = await openStore(storagePath);
    await seedReady(opened.session, shown.work_id, work => {
      Object.assign(work, {
        branch: shown.branch,
        preservation: {
          commit: earlier,
          branch: shown.branch!,
          confirmedAt: new Date().toISOString(),
          executionId: 'seeded-execution',
          boot: 'boot-seeded',
          occasion: 'ci-wait',
          heads: [earlier],
        },
        execution: { ...work.execution!, request: { ...work.execution!.request, branch: shown.branch!, checkout: '/workspace/checkout' } },
      });
      work.publication = {
        ...work.publication!,
        state: 'requested',
        branch: shown.branch!,
        base: 'main',
        pullRequest: null,
        linkedHeads: [],
        description: null,
        expectedRemote: { state: 'present', sha: earlier },
        requestedAt: new Date().toISOString(),
        refsBefore: { 'refs/heads/main': main },
      };
      work.queue = { ...work.queue, pending: true };
    });
    await opened.close();
    execution.guest.head = head;
    remote.refs![shown.branch!] = earlier;
    return { workId: shown.work_id, branch: shown.branch! };
  }
  const executionsOf = (shown: WorkView): ExecutionView[] => [...shown.previousExecutions, ...(shown.execution ? [shown.execution] : [])];
  return { remote, mono, work, start, settle, activations, requested, executionsOf };
}

/** The exact Publication push its instruction names. */
const publicationCommand = (branch: string) =>
  `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${earlier} ${configured} ${head}:refs/heads/${branch}`;
/** The Builder runs the one push its instruction names, which its Builder Host must allow, and the Work branch moves to what it sends. */
const pushNamed = (remote: Remote, activation: Activation) => {
  const command = /publish it with exactly this command, ALONE as its own bash call \(any other push is refused\): (.+)$/m.exec(activation.prompt)![1]!;
  assert.equal(pushDenied(command, activation.pushPolicy as PushPolicy), null, command);
  const [, sha, branch] = /([0-9a-f]{40}):refs\/heads\/(\S+)$/.exec(command)!;
  remote.refs![branch!] = sha!;
};
/** What an activation that preserves the work of a Publication Execution receives: publish-only, the Publication push, nothing to commit. */
function assertPublicationPreservation(activation: Activation, { workId, branch }: { workId: string; branch: string }) {
  assert.equal(activation.editSourceMaxBytes, undefined, 'publish-only: no edit tool');
  assert.deepEqual(activation.pushPolicy, { branch, head, remote: configured, expected: earlier, visualEvidenceWork: workId });
  assert.ok(activation.prompt.includes(publicationCommand(branch)), activation.prompt);
  assert.match(activation.prompt, new RegExp(`do not commit, amend, rebase or reset anything, and keep HEAD at ${head}`));
  assert.doesNotMatch(activation.prompt, /Commit what belongs to the work|work in progress \(a WIP commit/);
}

test('a planned swap in a Publication Execution asks the notice for the verified head with the Publication push, never a commit, and the same session publishes in the new boot', async t => {
  const scripts: Script[] = [];
  const h = await harness(t, scripts);
  const seeded = await h.requested();
  const { workId, branch } = seeded;
  scripts.push(
    { kind: 'work', head, yields: 'directive' },
    { kind: 'publish', publish: pushNamed, end: 'success' },
    {
      kind: 'publish',
      publish: remote => {
        remote.pulls[3] = [ownPull(workId, branch, head)];
      },
      end: 'success',
    },
  );
  await h.start();
  await h.settle('publication working', value => value?.execution?.state === 'started' && h.activations().length === 1 && h.mono.sleepers() > 0);
  h.mono.advance(margin);
  await h.settle('published in the second boot', value => value?.publication?.state === 'published');
  const [publication, notice, continued] = h.activations() as [Activation, Activation, Activation];
  assert.deepEqual([publication.phaseId, notice.phaseId, continued.phaseId], ['builder-publication', 'builder-swap-notice', 'builder-continuation']);
  assertPublicationPreservation(notice, seeded);
  assert.match(notice.prompt, /^Factory notice \(planned boot swap\)/);
  assert.deepEqual(continued.pushPolicy, notice.pushPolicy, 'the same Publication push before and after the swap');
  const [swap] = h.executionsOf((await h.work())!).at(-1)!.swaps!;
  assert.deepEqual([swap!.outcome?.status, swap!.outcome?.commit], ['swapped', head]);
});

test('a refusal of the Preservation gate in a Publication Execution is corrected with the Publication push, never a commit, and the gate accepts the verified head', async t => {
  const scripts: Script[] = [];
  const h = await harness(t, scripts);
  const seeded = await h.requested();
  const { branch } = seeded;
  scripts.push({ kind: 'publish', publish: () => {}, end: 'success' }, { kind: 'publish', publish: pushNamed, end: 'success' });
  await h.start();
  const accepted = (value: WorkView | undefined) =>
    value && (h.executionsOf(value).at(-1)?.preservationGate?.attempts ?? []).some(item => item.outcome === 'accepted');
  await h.settle('the gate accepted', accepted);
  const [, correction] = h.activations() as [Activation, Activation];
  assert.equal(correction.phaseId, 'builder-preservation');
  assertPublicationPreservation(correction, seeded);
  assert.match(correction.prompt, /HEAD_NOT_PUBLISHED/);
  assert.deepEqual(
    h
      .executionsOf((await h.work())!)
      .at(-1)!
      .preservationGate!.attempts.map(item => [item.outcome, item.code]),
    [
      ['refused', 'HEAD_NOT_PUBLISHED'],
      ['accepted', null],
    ],
  );
  assert.equal(h.remote.refs![branch], head);
});

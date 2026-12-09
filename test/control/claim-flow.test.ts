import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, conversation seam, Pi Durable + SQLite) over the GitHub tracker double, with the adapter GitHub
// behind the seam. The Ticket has no environment declaration, so the Work waits and only its comments move. Not evidence of real GitHub.

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-claim-flow-'));
  const github = githubDoubles(remote);
  const doubles = recoveryDoubles(dir, [], { world: remote });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  await open();
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  const cycle = async () => {
    current.time.advance();
    await current.time.sleeping();
  };
  return {
    work,
    claim: async () => (await work()).claim!,
    status: async () => (await current.control.inspect({ kind: 'status' })) as ControlStatus,
    cycle,
    until: (predicate: () => Promise<boolean>, label: string) =>
      untilHolds(
        label,
        async () => {
          if (await predicate()) return true;
          if (current.time.isSleeping()) current.time.advance();
          return false;
        },
        5,
      ),
    jumpCalendar: doubles.jumpCalendar,
    claims: () => remote.claims?.[3] ?? [],
    sends: () => github.calls.filter(call => call.method === 'postComment' && (call.args as { comment: { kind: string } }).comment.kind === 'claim'),
  };
}
const missing = { kind: 'missing' as const, commit: 'b'.repeat(40) };
const claimText =
  'The Software Factory took this Ticket and works on it while it has the label `ready-for-agent`. To take it away from the Software Factory, remove the label.';

test('the Claim on a GitHub Ticket is published through the seam, byte for byte, and confirmed by the read that follows the send', async t => {
  const h = await harness(t, { pulls: {}, issues: [remoteIssue(3)], environment: missing });
  await h.until(async () => (await h.claim()).publication.state === 'published', 'the Claim is published');
  const claim = await h.claim();
  assert.deepEqual(
    h.claims().map(item => item.body),
    [`<!-- software-factory:claim:${claim.claimId} -->\n${claimText}`],
  );
  assert.deepEqual(claim.publication.comment, { commentId: h.claims()[0]!.commentId, url: h.claims()[0]!.url });
  await h.cycle();
  assert.equal(h.sends().length, 1, 'a published Claim is never sent again');
});

test('an uncertain send that a complete read does not find is sent again with the same reference, after the growing wait', async t => {
  const h = await harness(t, { pulls: {}, issues: [remoteIssue(3)], environment: missing, claimOutcomes: ['unknown-not-created', 'unknown-not-created'] });
  await h.until(async () => h.sends().length === 2, 'the first absence is sent again at once');
  await h.cycle();
  const waiting = await h.claim();
  assert.deepEqual([waiting.publication.state, waiting.publication.failures, waiting.publication.code], ['intended', 2, 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND']);
  await h.cycle();
  assert.equal(h.sends().length, 2, 'nothing is sent inside the wait');
  h.jumpCalendar(60_000);
  await h.until(async () => (await h.claim()).publication.state === 'published', 'the third send is published');
  const { claimId } = await h.claim();
  assert.deepEqual(
    h.sends().map(call => (call.args as { comment: { claimId: string } }).comment.claimId),
    [claimId, claimId, claimId],
    'always the same reference',
  );
  assert.equal(h.claims().length, 1);
});

test('an uncertain send with several copies of the Claim is a conflict: nothing more is sent, and status shows it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], environment: missing, claimOutcomes: ['unknown-created'] };
  const h = await harness(t, remote);
  await h.until(async () => (await h.claim()).publication.state === 'uncertain', 'the send is uncertain');
  const [copy] = h.claims();
  remote.claims![3]!.push({ ...copy!, commentId: copy!.commentId + 1000, url: `${copy!.url}0` });
  await h.until(async () => (await h.claim()).publication.state === 'conflict', 'the read finds two copies');
  await h.cycle();
  assert.equal(h.sends().length, 1, 'no send after the conflict');
  const shown = (await h.work()).unpublishedClaim;
  assert.deepEqual([shown?.state, shown?.code, shown?.owner], ['conflict', 'COMMENT_MULTIPLE_COPIES', 'operator']);
  assert.deepEqual((await h.status()).claims, { intended: 0, attempting: 0, uncertain: 0, conflict: 1, failed: 0 });
});

test('a Claim the tracker refuses is never abandoned: it waits longer after each refusal, up to the ceiling, and is published once accepted', async t => {
  const refusals = 7;
  const h = await harness(t, {
    pulls: {},
    issues: [remoteIssue(3)],
    environment: missing,
    claimOutcomes: Array.from({ length: refusals }, () => 'failed' as const),
  });
  await h.until(async () => (await h.claim()).publication.state === 'failed', 'the first send is refused');
  assert.deepEqual([(await h.work()).unpublishedClaim?.state, (await h.status()).claims.failed], ['failed', 1]);
  for (let sent = 2; sent <= refusals + 1; sent++) {
    h.jumpCalendar(15 * 60_000);
    await h.until(async () => h.sends().length === sent, `send ${sent}`);
  }
  await h.until(async () => (await h.claim()).publication.state === 'published', 'the Claim is published');
  assert.equal((await h.claim()).publication.failures, refusals);
  assert.equal((await h.work()).unpublishedClaim, null);
  assert.deepEqual((await h.status()).claims, { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 });
  assert.equal(h.claims().length, 1);
});

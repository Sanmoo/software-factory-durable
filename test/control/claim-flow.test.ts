import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { AccessDependencies, Control, ControlStatus, ListView, WorkClaim, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource, refOf } from './jira-doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, conversation seam, Pi Durable + SQLite) over the GitHub and the Jira tracker doubles, the same
// scenarios on each, with the tracker's adapter behind the seam. The Ticket's repository has no environment declaration, so the Work
// waits and only its comments move. Not evidence of real GitHub or of a real Jira site.

type Outcome = 'unknown-created' | 'unknown-not-created' | 'failed';
type Copy = { text: string; commentId: number | string; url: string };
/** One tracker the Work comes from: its access, the Claim's copies on the Ticket, the Claim's sends, and a copy somebody duplicates. */
type World = { remote: Remote; access: AccessDependencies; copies(): Copy[]; sends(): number; duplicate(): void };
const missing = { kind: 'missing' as const, commit: 'b'.repeat(40) };
const claimText = (label: string) =>
  `The Software Factory took this Ticket and works on it while it has the label \`${label}\`. To take it away from the Software Factory, remove the label.`;

const trackers = [
  {
    name: 'GitHub',
    shown: (claim: WorkClaim) => `<!-- software-factory:claim:${claim.claimId} -->\n${claimText('ready-for-agent')}`,
    world(outcomes: Outcome[]): World {
      const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], environment: missing, claimOutcomes: outcomes };
      const github = githubDoubles(remote);
      const copies = () => remote.claims?.[3] ?? [];
      return {
        remote,
        access: {
          tracker: github.tracker,
          repository: github.repository,
          repositories: [scope],
          sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        },
        copies: () => copies().map(copy => ({ text: copy.body, commentId: copy.commentId, url: copy.url })),
        sends: () => github.calls.filter(call => call.method === 'postComment' && (call.args as { comment: { kind: string } }).comment.kind === 'claim').length,
        duplicate: () => copies().push({ ...copies()[0]!, commentId: copies()[0]!.commentId + 1000, url: `${copies()[0]!.url}0` }),
      };
    },
  },
  {
    name: 'Jira',
    // The first short reference of its prefix the installation hands out, kept by every later send.
    shown: (claim: WorkClaim) => (claim.ref === 'R-1' ? `[Software Factory · Reivindicação R-1]\n${claimText('factory-ready')}` : `ref ${claim.ref}`),
    world(outcomes: Outcome[]): World {
      const remote: Remote = { pulls: {}, issues: [], environment: missing };
      const github = githubDoubles(remote);
      const pag = card('81017', 'PAG-42');
      const jira = jiraDoubles({ cards: [pag], claimOutcomes: [...outcomes] });
      const copies = () => jira.claims[pag.issueId] ?? [];
      return {
        remote,
        access: { tracker: github.tracker, repository: github.repository, repositories: [scope], sources: [jiraSource()], trackers: { jira: jira.tracker } },
        copies: () => copies().map(copy => ({ text: copy.text!, commentId: copy.commentId, url: `${refOf(pag).url}?focusedCommentId=${copy.commentId}` })),
        sends: () => jira.claimSends.length,
        duplicate: () => copies().push({ ...copies()[0]!, commentId: `${copies()[0]!.commentId}0` }),
      };
    },
  },
];

async function harness(t: { after(fn: () => Promise<void>): void }, world: World) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-claim-flow-'));
  const doubles = recoveryDoubles(dir, [], { world: world.remote });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: world.access,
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
    claims: world.copies,
    sends: world.sends,
  };
}

for (const tracker of trackers) {
  test(`${tracker.name}: the Claim on the Ticket is published through the seam, byte for byte, and confirmed by the read that follows the send`, async t => {
    const h = await harness(t, tracker.world([]));
    await h.until(async () => (await h.claim()).publication.state === 'published', 'the Claim is published');
    const claim = await h.claim();
    assert.deepEqual(
      h.claims().map(item => item.text),
      [tracker.shown(claim)],
    );
    assert.deepEqual(claim.publication.comment, { commentId: h.claims()[0]!.commentId, url: h.claims()[0]!.url });
    await h.cycle();
    assert.equal(h.sends(), 1, 'a published Claim is never sent again');
  });

  test(`${tracker.name}: an uncertain send that a complete read does not find is sent again with the same reference, after the growing wait`, async t => {
    const h = await harness(t, tracker.world(['unknown-not-created', 'unknown-not-created']));
    await h.until(async () => (await h.claim()).publication.code === 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND', 'the first send is absent');
    await h.cycle();
    assert.equal(h.sends(), 1, 'an absent send is not sent again at once');
    h.jumpCalendar(60_000);
    await h.until(async () => h.sends() === 2, 'the first absence is sent again after a minute');
    await h.cycle();
    const waiting = await h.claim();
    assert.deepEqual(
      [waiting.publication.state, waiting.publication.failures, waiting.publication.code],
      ['intended', 2, 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND'],
    );
    await h.cycle();
    assert.equal(h.sends(), 2, 'nothing is sent inside the wait');
    h.jumpCalendar(60_000);
    await h.until(async () => (await h.claim()).publication.state === 'published', 'the third send is published');
    assert.equal(h.sends(), 3);
    assert.deepEqual(
      h.claims().map(item => item.text),
      [tracker.shown(await h.claim())],
      'one copy, under the same reference',
    );
  });

  test(`${tracker.name}: an uncertain send with several copies of the Claim is a conflict: nothing more is sent, and status shows it`, async t => {
    const world = tracker.world(['unknown-created']);
    const h = await harness(t, world);
    await h.until(async () => (await h.claim()).publication.state === 'uncertain', 'the send is uncertain');
    world.duplicate();
    await h.until(async () => (await h.claim()).publication.state === 'conflict', 'the read finds two copies');
    await h.cycle();
    assert.equal(h.sends(), 1, 'no send after the conflict');
    const shown = (await h.work()).unpublishedClaim;
    assert.deepEqual([shown?.state, shown?.code, shown?.owner], ['conflict', 'COMMENT_MULTIPLE_COPIES', 'operator']);
    assert.deepEqual((await h.status()).claims, { intended: 0, attempting: 0, uncertain: 0, conflict: 1, failed: 0 });
  });

  test(`${tracker.name}: a Claim the tracker refuses is never abandoned: it waits longer after each refusal, up to the ceiling, and is published once accepted`, async t => {
    const refusals = 7;
    const h = await harness(t, tracker.world(Array.from({ length: refusals }, () => 'failed' as const)));
    await h.until(async () => (await h.claim()).publication.state === 'failed', 'the first send is refused');
    assert.deepEqual([(await h.work()).unpublishedClaim?.state, (await h.status()).claims.failed], ['failed', 1]);
    for (let sent = 2; sent <= refusals + 1; sent++) {
      h.jumpCalendar(15 * 60_000);
      await h.until(async () => h.sends() === sent, `send ${sent}`);
    }
    await h.until(async () => (await h.claim()).publication.state === 'published', 'the Claim is published');
    assert.equal((await h.claim()).publication.failures, refusals);
    assert.equal((await h.work()).unpublishedClaim, null);
    assert.deepEqual((await h.status()).claims, { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 });
    assert.equal(h.claims().length, 1);
  });
}

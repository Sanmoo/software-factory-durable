import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { comment, foreignPull, githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, conversation seam, Pi Durable + SQLite) over the GitHub tracker double, with the adapter GitHub
// behind the seam. The same scenarios run for each comment the seam publishes on a GitHub Ticket besides the Claim: a Work's Notice, the
// reply to a `/factory` command and the Notice of a refused admission. Not evidence of real GitHub.

type Outcome = NonNullable<Remote['postOutcomes']>[number];
type Harness = Awaited<ReturnType<typeof harness>>;

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, startRefused = false) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-conversation-flow-'));
  const github = githubDoubles(remote);
  const refusal = { status: 'failure' as const, code: 'ENVIRONMENT_CONFIGURATION_MISMATCH' };
  const doubles = recoveryDoubles(dir, [], { world: remote, startRefusal: () => (startRefused ? refusal : undefined) });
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
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    current.stop.abort();
    await current.running;
    await workerWritesSettled(dir);
    await rm(dir, { recursive: true, force: true });
  });
  return {
    remote,
    github,
    work: async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView,
    status: async () => (await current.control.inspect({ kind: 'status' })) as ControlStatus,
    cycle: async () => {
      current.time.advance();
      await current.time.sleeping();
    },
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
    async restart() {
      current.stop.abort();
      await current.running;
      await open();
    },
    jumpCalendar: doubles.jumpCalendar,
  };
}

/** One comment the seam publishes, as a test drives and reads it. */
type Artifact = {
  name: string;
  /** The Ticket the comment goes to, and the marker kind of its comments. */
  issue: number;
  kind: 'notice' | 'reply';
  /** The `status` count of its kind. */
  counted: 'notices' | 'replies';
  /** The world and the controller up to the comment's intent, the tracker answering its sends with `outcomes`. */
  start(t: { after(fn: () => Promise<void>): void }, outcomes: Outcome[]): Promise<Harness>;
  /** The comment's publication as `list` or `status` shows it: its state, its reference and its recorded text (null: not shown). */
  shown(h: Harness): Promise<{ state: string; id: string; body: string | null; url: string | null } | null>;
};

const missing = { kind: 'missing' as const, commit: 'b'.repeat(40) };
const operator = { id: 501, login: 'Operator-One', type: 'User' };
const sentIds = (h: Harness, kind: string) =>
  h.github.calls
    .filter(call => call.method === 'postComment' && (call.args as { comment: { kind: string } }).comment.kind === kind)
    .map(call => {
      const sent = (call.args as { comment: { noticeId?: string; replyId?: string } }).comment;
      return sent.noticeId ?? sent.replyId!;
    });
const copiesOf = (h: Harness, artifact: Artifact) =>
  (h.remote.comments?.[artifact.issue] ?? []).filter(item => item.body.startsWith(`<!-- software-factory:${artifact.kind}:`));

const artifacts: Artifact[] = [
  {
    name: "a Work's Notice",
    issue: 3,
    kind: 'notice',
    counted: 'notices',
    start: (t, outcomes) => harness(t, { pulls: {}, issues: [remoteIssue(3)], environment: missing, postOutcomes: outcomes }),
    async shown(h) {
      const notice = (await h.work())?.notices?.[0];
      return notice ? { state: notice.publication.state, id: notice.noticeId, body: notice.body, url: notice.publication.comment?.url ?? null } : null;
    },
  },
  {
    name: 'the reply to a `/factory` command',
    issue: 3,
    kind: 'reply',
    counted: 'replies',
    async start(t, outcomes) {
      // A Work whose start was refused has run, so its Ticket carries `/factory repair`; its Notice goes first, then the reply.
      const h = await harness(t, { pulls: {}, issues: [remoteIssue(3)] }, true);
      await h.until(async () => (await h.work())?.notices?.[0]?.publication.state === 'published', 'the Notice of the refused start');
      h.remote.postOutcomes = outcomes;
      ((h.remote.comments ??= {})[3] ??= []).push(comment('/factory repair the start', operator));
      return h;
    },
    async shown(h) {
      const reply = (await h.work())?.feedback?.replies?.[0];
      return reply ? { state: reply.publication.state, id: reply.replyId, body: reply.body, url: reply.publication.comment?.url ?? null } : null;
    },
  },
  {
    name: 'the Notice of a refused admission',
    issue: 1,
    kind: 'notice',
    counted: 'notices',
    start: (t, outcomes) => harness(t, { issues: [remoteIssue(1)], pulls: { 1: [foreignPull(41)] }, postOutcomes: outcomes }),
    async shown(h) {
      // Only the Notice's state and link are shown; its text is the admission rules' (admission-flow checks it).
      const notice = (await h.status()).polling.repositories[0]?.refusals?.tickets[0]?.notice;
      const id = sentIds(h, 'notice')[0];
      return notice && id ? { state: notice.state, id, body: null, url: notice.url } : null;
    },
  },
];
const stateIs = (h: Harness, artifact: Artifact, state: string) => async () => (await artifact.shown(h))?.state === state;
const none = { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 };

for (const artifact of artifacts) {
  test(`${artifact.name} is published through the seam, byte for byte, and confirmed by the read that follows the send`, async t => {
    const h = await artifact.start(t, []);
    await h.until(stateIs(h, artifact, 'published'), 'published');
    const shown = (await artifact.shown(h))!;
    const [copy, ...more] = copiesOf(h, artifact).filter(item => item.body.includes(shown.id));
    assert.ok(copy && !more.length, 'one comment');
    if (shown.body !== null) assert.equal(copy.body, `<!-- software-factory:${artifact.kind}:${shown.id} -->\n${shown.body}`);
    assert.equal(shown.url, copy.url);
    await h.cycle();
    assert.deepEqual(
      sentIds(h, artifact.kind).filter(id => id === shown.id),
      [shown.id],
      'a published comment is never sent again',
    );
    assert.deepEqual((await h.status())[artifact.counted], none);
  });

  test(`${artifact.name} whose send was uncertain is confirmed by the read after a restart, never sent twice`, async t => {
    const h = await artifact.start(t, ['unknown-created']);
    await h.until(stateIs(h, artifact, 'uncertain'), 'the send is uncertain');
    assert.equal((await h.status())[artifact.counted].uncertain, 1);
    await h.restart();
    await h.until(stateIs(h, artifact, 'published'), 'the read after the restart finds the copy');
    const { id } = (await artifact.shown(h))!;
    assert.deepEqual(
      sentIds(h, artifact.kind).filter(sent => sent === id),
      [id],
    );
    assert.equal(copiesOf(h, artifact).filter(item => item.body.includes(id)).length, 1);
  });

  test(`${artifact.name} whose uncertain send a complete read does not find is sent again with the same reference`, async t => {
    const h = await artifact.start(t, ['unknown-not-created']);
    await h.until(stateIs(h, artifact, 'uncertain'), 'the send is uncertain');
    await h.until(stateIs(h, artifact, 'intended'), 'the read does not find the send');
    h.jumpCalendar(60_000);
    await h.until(stateIs(h, artifact, 'published'), 'published by the second send, after a minute');
    const { id } = (await artifact.shown(h))!;
    assert.deepEqual(
      sentIds(h, artifact.kind).filter(sent => sent === id),
      [id, id],
      'always the same reference',
    );
    assert.equal(copiesOf(h, artifact).filter(item => item.body.includes(id)).length, 1);
  });

  test(`${artifact.name} with several copies after an uncertain send is a conflict: nothing more is sent, and status shows it`, async t => {
    const h = await artifact.start(t, ['unknown-created']);
    await h.until(stateIs(h, artifact, 'uncertain'), 'the send is uncertain');
    const [copy] = copiesOf(h, artifact).slice(-1);
    h.remote.comments![artifact.issue]!.push({ ...copy!, commentId: copy!.commentId + 1000, url: `${copy!.url}0` });
    await h.until(stateIs(h, artifact, 'conflict'), 'the read finds two copies');
    await h.cycle();
    const { id } = (await artifact.shown(h))!;
    assert.deepEqual(
      sentIds(h, artifact.kind).filter(sent => sent === id),
      [id],
      'no send after the conflict',
    );
    assert.deepEqual((await h.status())[artifact.counted], { ...none, conflict: 1 });
  });

  test(`${artifact.name} the tracker refuses is never abandoned: it waits longer after each refusal and is published once accepted`, async t => {
    const h = await artifact.start(t, ['failed', 'failed']);
    await h.until(async () => (await artifact.shown(h))?.state === 'failed' && (await h.status())[artifact.counted].failed === 1, 'refused');
    await h.until(async () => sentIds(h, artifact.kind).length >= 2, 'the first refusal is sent again at once');
    await h.until(stateIs(h, artifact, 'failed'), 'refused again');
    await h.cycle();
    const { id } = (await artifact.shown(h))!;
    assert.equal(sentIds(h, artifact.kind).filter(sent => sent === id).length, 2, 'nothing is sent inside the wait');
    h.jumpCalendar(60_000);
    await h.until(stateIs(h, artifact, 'published'), 'published after the wait');
    assert.deepEqual(
      sentIds(h, artifact.kind).filter(sent => sent === id),
      [id, id, id],
    );
    assert.deepEqual((await h.status())[artifact.counted], none);
  });
}

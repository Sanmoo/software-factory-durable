import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { untilHolds } from '../runner/budget.js';
import { works, type WorkRecord } from '../../src/control/durable/work-record.js';
import { openStore } from '../../src/control/durable/store.js';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import { githubDoubles, manualClock, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource, refOf, type JiraCard, type JiraRemote } from './jira-doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, conversation seam, Pi Durable + SQLite) over the GitHub and Jira tracker doubles, with the Jira adapter
// behind the seam. The scenarios of `conversation-flow.test.ts` run for each comment the seam publishes on a Jira Card besides the Claim and
// the Question: a Work's Notice, the guidance reply to a Card's `/factory` comment, the Notice of a refused Card and the Incorporation report
// of a Work without its own pull request (seeded in storage: the report's record is incorporation-report-flow's). Not evidence of a real Jira.

type Harness = Awaited<ReturnType<typeof harness>>;
const pag = card('81017', 'PAG-42');

async function harness(t: { after(fn: () => Promise<void>): void }, jiraRemote: JiraRemote) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-jira-conversation-'));
  const remote: Remote = { pulls: {}, issues: [], environment: { kind: 'missing', commit: 'b'.repeat(40) } };
  const github = githubDoubles(remote);
  const jira = jiraDoubles(jiraRemote);
  const doubles = recoveryDoubles(dir, [], { world: remote });
  let current!: { control: Control; stop: AbortController; running: Promise<unknown>; time: ReturnType<typeof manualClock> };
  async function open() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: doubles.ports,
      access: { tracker: github.tracker, repository: github.repository, repositories: [scope], sources: [jiraSource()], trackers: { jira: jira.tracker } },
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
    jiraRemote,
    jira,
    work: async () => ((await current.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView | undefined,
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
    /** Stops the controller, changes its one Work in storage and starts it again. */
    async seed(change: (work: WorkRecord) => void) {
      const {
        works: [listed],
      } = (await current.control.inspect({ kind: 'list' })) as ListView;
      current.stop.abort();
      await current.running;
      const store = await openStore(join(dir, 'control.sqlite'));
      await store.session.commit(async tx => change((await tx.doc(works, listed!.work_id, null)).work!), BACKGROUND_CONTEXT);
      await store.close();
      await open();
    },
    jumpCalendar: doubles.jumpCalendar,
  };
}

type Outcomes = Pick<JiraRemote, 'postOutcomes' | 'commentOutcomes'>;
/** One comment the seam publishes on a Card, as a test drives and reads it. */
type Artifact = {
  name: string;
  /** The kind in its reserved header (`Aviso`), and the `status` count of its kind. */
  kind: string;
  counted: 'notices' | 'replies' | 'reports';
  /** The world and the controller up to the comment's intent, Jira answering its sends with `outcomes`. */
  start(t: { after(fn: () => Promise<void>): void }, outcomes: Outcomes): Promise<Harness>;
  /** The comment's publication as `list` or `status` shows it: its state, its reference, its recorded text (null: not shown) and its link. */
  shown(h: Harness): Promise<{ state: string; ref: string; body: string | null; url: string | null } | null>;
};

const headed = (h: Harness, artifact: Artifact) => (lines: readonly string[]) => lines[0]!.startsWith(`[Software Factory · ${artifact.kind} `);
/** The sends of the artifact's comments, by the header that names each one. */
const sends = (h: Harness, artifact: Artifact) =>
  h.jira.calls
    .filter(call => call.method === 'publishComment')
    .map(call => (call.args as { lines: string[] }).lines)
    .filter(headed(h, artifact))
    .map(lines => lines[0]!);
const copiesOf = (h: Harness, artifact: Artifact, issueId: string) =>
  (h.jira.comments[issueId] ?? []).filter(item => item.text !== null && headed(h, artifact)(item.text.split('\n')));

const refused = card('81018', 'PAG-43', { components: ['10099'] });
const incorporatedBody = ['A human change was incorporated into the Work branch.', 'Human tip: ' + 'a'.repeat(40), 'Published tip: ' + 'c'.repeat(40)].join(
  '\n',
);
const artifacts: (Artifact & { card: JiraCard; issueId: string })[] = [
  {
    name: "a Jira Work's Notice",
    kind: 'Aviso',
    counted: 'notices',
    card: pag,
    issueId: pag.issueId,
    start: (t, outcomes) => harness(t, { cards: [pag], ...outcomes }),
    async shown(h) {
      const notice = (await h.work())?.notices?.[0];
      return notice?.ref ? { state: notice.publication.state, ref: notice.ref, body: notice.body, url: notice.publication.comment?.url ?? null } : null;
    },
  },
  {
    name: "the guidance reply to a Card's `/factory` comment",
    kind: 'Orientação',
    counted: 'replies',
    card: pag,
    issueId: pag.issueId,
    async start(t, outcomes) {
      // The Work waits for its environment, so its Notice goes first; then a person's `/factory` comment that answers nothing is guided.
      const h = await harness(t, { cards: [pag] });
      await h.until(async () => (await h.work())?.notices?.[0]?.publication.state === 'published', "the Work's Notice");
      Object.assign(h.jiraRemote, outcomes);
      h.jira.write(pag.issueId, '/factory sim', { accountId: 'acc-human' });
      return h;
    },
    async shown(h) {
      const reply = (await h.work())?.cardReplies?.[0];
      return reply ? { state: reply.publication.state, ref: reply.ref, body: reply.body, url: reply.publication.comment?.url ?? null } : null;
    },
  },
  {
    name: 'the Notice of a refused Card',
    kind: 'Impedimento',
    counted: 'notices',
    // No component of the Card routes to a repository.
    card: refused,
    issueId: refused.issueId,
    start: (t, outcomes) => harness(t, { cards: [refused], ...outcomes }),
    async shown(h) {
      // Only the Notice's state and link are shown; its text is the impediment rule's (jira-impediment-flow checks it).
      const told = (await h.status()).jiraNotices?.impediments[0]?.told;
      return told ? { state: told.state, ref: told.ref, body: null, url: told.url } : null;
    },
  },
  {
    name: 'an Incorporation report of a Jira Work without its own pull request',
    kind: 'Relato de incorporação',
    counted: 'reports',
    card: pag,
    issueId: pag.issueId,
    async start(t, outcomes) {
      // The Work waits for its environment, so its Notice goes first; then the report, recorded for the Work's Card.
      const h = await harness(t, { cards: [pag] });
      await h.until(async () => (await h.work())?.notices?.[0]?.publication.state === 'published', "the Work's Notice");
      Object.assign(h.jiraRemote, outcomes);
      const at = new Date().toISOString();
      await h.seed(work => {
        work.incorporationReports = [
          {
            reportId: '7a1d3c2e-0000-4000-8000-000000000051',
            divergenceId: '7a1d3c2e-0000-4000-8000-000000000052',
            executionId: null,
            destination: { kind: 'ticket' },
            publishedTip: 'c'.repeat(40),
            body: incorporatedBody,
            recordedAt: at,
            publication: { effectId: '7a1d3c2e-0000-4000-8000-000000000053', state: 'intended', failures: 0, comment: null, code: null, updatedAt: at },
          },
        ];
      });
      return h;
    },
    async shown(h) {
      const report = (await h.work())?.incorporationReports?.[0];
      return report?.ref ? { state: report.publication.state, ref: report.ref, body: report.body, url: report.publication.comment?.url ?? null } : null;
    },
  },
];
const stateIs = (h: Harness, artifact: Artifact, state: string) => async () => (await artifact.shown(h))?.state === state;
const none = { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 };

for (const artifact of artifacts) {
  test(`${artifact.name} is published through the seam, byte for byte, and confirmed by the read that follows the send`, async t => {
    const h = await artifact.start(t, {});
    await h.until(stateIs(h, artifact, 'published'), 'published');
    const shown = (await artifact.shown(h))!;
    const [copy, ...more] = copiesOf(h, artifact, artifact.issueId);
    assert.ok(copy && !more.length, 'one comment');
    assert.equal(copy.text!.split('\n')[0], `[Software Factory · ${artifact.kind} ${shown.ref}]`);
    if (shown.body !== null) assert.equal(copy.text, `[Software Factory · ${artifact.kind} ${shown.ref}]\n${shown.body}`);
    assert.equal(shown.url, `${refOf(artifact.card).url}?focusedCommentId=${copy.commentId}`);
    await h.cycle();
    assert.equal(sends(h, artifact).length, 1, 'a published comment is never sent again');
    assert.deepEqual((await h.status())[artifact.counted], none);
  });

  test(`${artifact.name} whose send was uncertain is confirmed by the read after a restart, never sent twice`, async t => {
    const h = await artifact.start(t, { postOutcomes: ['lost-created'] });
    await h.until(stateIs(h, artifact, 'uncertain'), 'the send is uncertain');
    assert.equal((await h.status())[artifact.counted].uncertain, 1);
    await h.restart();
    await h.until(stateIs(h, artifact, 'published'), 'the read after the restart finds the copy');
    assert.equal(sends(h, artifact).length, 1);
    assert.equal(copiesOf(h, artifact, artifact.issueId).length, 1);
  });

  test(`${artifact.name} whose uncertain send a complete read does not find is sent again with the same reference`, async t => {
    const h = await artifact.start(t, { postOutcomes: ['lost-not-created'] });
    await h.until(stateIs(h, artifact, 'uncertain'), 'the send is uncertain');
    await h.until(stateIs(h, artifact, 'intended'), 'the read does not find the send');
    h.jumpCalendar(60_000);
    await h.until(stateIs(h, artifact, 'published'), 'published by the second send, after a minute');
    const [first, second, ...more] = sends(h, artifact);
    assert.deepEqual([second, more], [first, []], 'always the same reference');
    assert.equal(copiesOf(h, artifact, artifact.issueId).length, 1);
  });

  test(`${artifact.name} with several copies after an uncertain send is a conflict: nothing more is sent, and status shows it`, async t => {
    const h = await artifact.start(t, { commentOutcomes: ['twice'] });
    await h.until(stateIs(h, artifact, 'conflict'), 'the read finds two copies');
    await h.cycle();
    assert.equal(sends(h, artifact).length, 1, 'no send after the conflict');
    assert.deepEqual((await h.status())[artifact.counted], { ...none, conflict: 1 });
  });

  test(`${artifact.name} Jira refuses is never abandoned: it waits longer after each refusal and is published once accepted`, async t => {
    const h = await artifact.start(t, { commentOutcomes: ['refused', 'refused'] });
    await h.until(async () => (await artifact.shown(h))?.state === 'failed' && (await h.status())[artifact.counted].failed === 1, 'refused');
    await h.until(async () => sends(h, artifact).length >= 2, 'the first refusal is sent again at once');
    await h.until(stateIs(h, artifact, 'failed'), 'refused again');
    await h.cycle();
    assert.equal(sends(h, artifact).length, 2, 'nothing is sent inside the wait');
    h.jumpCalendar(60_000);
    await h.until(stateIs(h, artifact, 'published'), 'published after the wait');
    assert.equal(new Set(sends(h, artifact)).size, 1, 'always the same reference');
    assert.equal(sends(h, artifact).length, 3);
    assert.deepEqual((await h.status())[artifact.counted], none);
  });
}

test('the Incorporation report of a Jira Work without its own pull request is told on its Card under the Relato header, word for word', async t => {
  const report = artifacts.find(item => item.kind === 'Relato de incorporação')!;
  const h = await report.start(t, {});
  await h.until(stateIs(h, report, 'published'), 'published');
  assert.deepEqual(
    copiesOf(h, report, pag.issueId).map(item => item.text),
    [
      [
        '[Software Factory · Relato de incorporação I-1]',
        'A human change was incorporated into the Work branch.',
        `Human tip: ${'a'.repeat(40)}`,
        `Published tip: ${'c'.repeat(40)}`,
      ].join('\n'),
    ],
  );
});

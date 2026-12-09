import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { untilHolds } from '../runner/budget.js';
import { openControl } from '../../src/control/index.js';
import type { AccessDependencies, Control, ControlStatus, ListView, QuestionView, ShowView } from '../../src/control/types.js';
import { questionCommentBody } from '../../src/control/rules/questions.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource } from './jira-doubles.js';
import { recoveryDoubles, workerWritesSettled } from './recovery-doubles.js';

// Flow level: real Control (poller, Builder Question, conversation seam, Pi Durable + SQLite) over the GitHub and the Jira tracker doubles,
// the same scenarios on each, with the tracker's adapter behind the seam. Not evidence of real GitHub or of a real Jira site.

const qid = '0b9c6a52-3d3e-4c8f-9a51-000000000723';
const asked = 'Which file?';
/** How the tracker answers the Question's sends: published, created with the answer lost, or nothing created with the answer lost. */
type Outcome = 'created' | 'unknown-created' | 'unknown-not-created';
type Copy = { text: string; createdAt: string };
/** One tracker the Work comes from: its access and GitHub world, the Question's copies on the Ticket, and the Question's sends. */
type World = { remote: Remote; access: AccessDependencies; copies(): Copy[]; sends(): number };

const trackers = [
  {
    name: 'GitHub',
    shown: (question: QuestionView) =>
      `<!-- software-factory:question:${qid} -->\n${questionCommentBody({ questionId: qid, workId: question.workId, executionId: question.executionId, question: asked, context: '', ref: 'Q-1' })}`,
    world(outcomes: Outcome[]): World {
      const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], postOutcomes: outcomes.flatMap(item => (item === 'created' ? [] : [item])) };
      const github = githubDoubles(remote);
      const copies = () => (remote.comments?.[3] ?? []).filter(item => item.body.startsWith('<!-- software-factory:question:'));
      return {
        remote,
        access: {
          tracker: github.tracker,
          repository: github.repository,
          repositories: [scope],
          sources: [{ tracker: 'github', repository: scope.repository, discover: true }],
        },
        copies: () => copies().map(item => ({ text: item.body, createdAt: item.createdAt })),
        sends: () =>
          github.calls.filter(call => call.method === 'postComment' && (call.args as { comment: { kind: string } }).comment.kind === 'question').length,
      };
    },
  },
  {
    name: 'Jira',
    shown: () =>
      [
        '[Software Factory · Pergunta Q-1]',
        'The Software Factory needs an answer to continue the Work of this Card. It no longer occupies a Slot.',
        'Question:',
        asked,
        'Answer in a NEW comment that starts with one of:',
        '/factory <your answer>   (only while this is the single open question of this Card)',
        '/factory q1: <your answer>',
        '/factory answer Q-1 <your answer>',
        'Comments without that prefix are conversation and are not read as instructions. An edited comment is ignored: post a new one. ' +
          'The first valid answer is final. Answering does not start an agent directly: the Work returns to its queue position.',
      ].join('\n'),
    world(outcomes: Outcome[]): World {
      const remote: Remote = { pulls: {}, issues: [] };
      const github = githubDoubles(remote);
      const pag = card('81017', 'PAG-42');
      const lost = { created: 'ok', 'unknown-created': 'lost-created', 'unknown-not-created': 'lost-not-created' } as const;
      const jira = jiraDoubles({ cards: [pag], postOutcomes: outcomes.map(item => lost[item]) });
      const posts = () =>
        jira.calls.filter(call => call.method === 'publishComment' && (call.args as { lines: string[] }).lines[0]!.startsWith('[Software Factory · Pergunta '));
      return {
        remote,
        access: { tracker: github.tracker, repository: github.repository, repositories: [scope], sources: [jiraSource()], trackers: { jira: jira.tracker } },
        copies: () =>
          (jira.comments[pag.issueId] ?? [])
            .filter(item => item.text?.startsWith('[Software Factory · Pergunta '))
            .map(item => ({ text: item.text!, createdAt: item.createdAt })),
        sends: () => posts().length,
      };
    },
  },
];

async function harness(t: { after(fn: () => Promise<void>): void }, world: World) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-question-seam-'));
  const doubles = recoveryDoubles(dir, [{ kind: 'ask', questionId: qid, question: asked }], { world: world.remote });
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
  const show = async () => {
    const work = ((await current.control.inspect({ kind: 'list' })) as ListView).works[0];
    return work ? ((await current.control.inspect({ kind: 'show', work_id: work.work_id })) as Extract<ShowView, { kind: 'work' }>) : null;
  };
  const question = async () => (await show())?.questions[0] ?? null;
  return {
    show,
    question,
    stateIs: (state: string) => async () => (await question())?.publication.state === state,
    jumpCalendar: doubles.jumpCalendar,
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
  };
}
const none = { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 };

for (const tracker of trackers) {
  test(`${tracker.name}: the Question is published through the seam, byte for byte, under its short reference, and confirmed by the read that follows the send`, async t => {
    const world = tracker.world([]);
    const h = await harness(t, world);
    await h.until(h.stateIs('published'), 'the Question is published');
    const question = (await h.question())!;
    assert.deepEqual(
      world.copies().map(item => item.text),
      [tracker.shown(question)],
    );
    assert.equal(question.github?.ref ?? question.jira?.ref, 'Q-1');
    if (question.jira) assert.equal(question.jira.publishedAt, world.copies()[0]!.createdAt, 'answers count from the comment Jira created');
    const show = (await h.show())!;
    assert.equal(show.work.history.filter(item => item.event === 'question-published').length, 1);
    await h.cycle();
    assert.equal(world.sends(), 1, 'a published Question is never sent again');
    assert.deepEqual((await h.status()).questions.publications, none);
  });

  test(`${tracker.name}: a Question whose send was uncertain is confirmed by the read after a restart, never sent twice`, async t => {
    const world = tracker.world(['unknown-created']);
    const h = await harness(t, world);
    await h.until(h.stateIs('uncertain'), 'the send is uncertain');
    assert.equal((await h.status()).questions.publications.uncertain, 1);
    await h.restart();
    await h.until(h.stateIs('published'), 'the read after the restart finds the copy');
    assert.equal(world.sends(), 1);
    assert.equal(world.copies().length, 1);
  });

  test(`${tracker.name}: a Question whose uncertain send a complete read does not find is sent again with the same reference`, async t => {
    const world = tracker.world(['unknown-not-created']);
    const h = await harness(t, world);
    await h.until(h.stateIs('uncertain'), 'the send is uncertain');
    await h.until(h.stateIs('intended'), 'the read does not find the send');
    h.jumpCalendar(60_000);
    await h.until(h.stateIs('published'), 'published by the second send, after a minute');
    assert.equal(world.sends(), 2);
    assert.deepEqual(
      world.copies().map(item => item.text),
      [tracker.shown((await h.question())!)],
      'one copy, under the same reference',
    );
  });
}

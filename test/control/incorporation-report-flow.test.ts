import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openControl } from '../../src/control/index.js';
import type { Control, ControlStatus, ListView, WorkView } from '../../src/control/types.js';
import type { IncorporationSummary } from '../../src/contracts/index.js';
import { githubDoubles, manualClock, remoteIssue, scope, type Remote } from './doubles.js';
import { card, jiraDoubles, jiraSource } from './jira-doubles.js';
import { untilHolds } from '../runner/budget.js';
import {
  app,
  executionDoubles,
  facts,
  humanPush,
  leasedPublish,
  ownPull,
  updateScope,
  wipCorrection,
  type Activation,
  type Script,
} from './publication-doubles.js';

// Flow level: real Control + Pi Durable + temporary SQLite with the real review rounds, verification, publication and discovery. Doubled:
// GitHub (with Git lease semantics on the own branch; a comment on the own pull request lands in the conversation its feedback read lists),
// Jira, clock, the Lambda Sandbox, Workers (scripted Builder) and credentials. The Factory incorporates a human push by itself and tells
// the developer what it did in an Incorporation report on the own pull request, once.
const factory = 'd'.repeat(40);
const updated = 'e'.repeat(40);
const reconciled = 'f'.repeat(40);
const human = '1'.repeat(40);
const summary: IncorporationSummary = {
  strategy: 'rebase',
  conflictsResolved: ['docs/smoke.md: kept the human wording and moved the rollback owner below it'],
  humanFilesChanged: ['docs/smoke.md'],
};
const cardUrl = 'https://equipe.atlassian.net/browse/PAG-42';
const jiraBody = (workId: string) =>
  [
    `<!-- software-factory:work:${workId} -->`,
    '## Summary',
    'Adds the note.',
    `Jira Card PAG-42: ${cardUrl}`,
    '## Validation',
    'Gate t1 passed.',
    '## Risk',
    'Low.',
  ].join('\n');

async function harness(t: { after(fn: () => Promise<void>): void }, remote: Remote, scripts: Script[], tracker: 'github' | 'jira' = 'github') {
  const dir = await mkdtemp(join(tmpdir(), 'factory-incorporation-report-'));
  const github = githubDoubles(remote);
  const jira = jiraDoubles({ cards: [card('81017', 'PAG-42')] });
  const execution = executionDoubles(remote, scripts);
  // The calendar of the waits between sends: advanced by the test, never slept.
  const skew = { ms: 0 };
  execution.ports.calendar = { now: () => Date.now() + skew.ms };
  let current: { control: Control; stop: AbortController; running: Promise<{ kind: string }>; time: ReturnType<typeof manualClock> } | undefined;
  async function start() {
    const time = manualClock();
    const control = await openControl({
      storagePath: join(dir, 'control.sqlite'),
      runtimeInventory: 'empty',
      execution: execution.ports,
      access: {
        tracker: github.tracker,
        repository: github.repository,
        repositories: [scope],
        sources: [tracker === 'github' ? { tracker: 'github', repository: scope.repository, discover: true } : jiraSource()],
        ...(tracker === 'jira' ? { trackers: { jira: jira.tracker } } : {}),
        factoryApp: async () => app,
      },
      polling: { intervalSeconds: 60, clock: time.clock },
    });
    const stop = new AbortController();
    current = { control, stop, running: control.run(stop.signal), time };
    await time.sleeping();
  }
  /** The controller stops (as a failure would end it) and a new one starts on the same storage. */
  async function restart() {
    current!.stop.abort();
    await current!.running;
    await start();
  }
  await start();
  // `after` hooks run in the order they were added: the directory goes only once the controller writing in it has stopped.
  t.after(async () => {
    if (current && !current.stop.signal.aborted) {
      current.stop.abort();
      await current.running;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const work = async () => ((await current!.control.inspect({ kind: 'list' })) as ListView).works[0] as WorkView;
  // Bounded by the runner budget, never an iteration count.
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
  /** First publication, then a scope update whose boot finds the human push on the Work branch. */
  async function humanPushBeforeUpdate() {
    await settle(async () => (await work())?.publication?.state === 'published', 'first publication');
    const { work_id, branch } = await work();
    humanPush(remote, branch!, human);
    await updateScope(current!.control, work_id);
  }
  const status = async () => (await current!.control.inspect({ kind: 'status' })) as ControlStatus;
  return { github, jira, work, status, settle, cycles, restart, humanPushBeforeUpdate, skew };
}

/** The first publication of a Jira Work: its own branch and its own draft pull request, with the Card reference and found by branch only. */
const publishJira = (remote: Remote, activation: Activation) => {
  const { workId, branch, head } = facts(activation.prompt);
  (remote.refs ??= {})[branch] = head;
  remote.pulls[3] = [...(remote.pulls[3] ?? []), ownPull(workId, branch, head, { association: ['known-branch'], body: jiraBody(workId) })];
};
/** Every scripted activation of an incorporation: implementation, publication, the update with its gate correction, the reconciliation. */
const incorporation = (first: Script): Script[] => [
  { kind: 'implement', head: factory },
  first,
  { kind: 'implement', head: updated },
  wipCorrection(updated),
  { kind: 'implement', head: reconciled, incorporation: summary },
  { kind: 'publish', publish: leasedPublish, end: 'success' },
];
const reportMarker = /^<!-- software-factory:report:[0-9a-f-]{36} -->\n/;
/** The Incorporation reports on the own pull request's conversation (#4). */
const reportsOnPull = (remote: Remote) => {
  const conversation = remote.feedback?.[4];
  return (conversation && conversation !== 'unavailable' ? (conversation.comments ?? []) : []).filter(item => reportMarker.test(item.body));
};
const published = (work: WorkView) => work.publication?.state === 'published' && work.publication.verified?.head === reconciled;

test('the Incorporation report is published on the own pull request exactly once, also when the controller fails after an uncertain POST and recovers', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], reportOutcomes: ['unknown-created'] };
  const h = await harness(t, remote, incorporation({ kind: 'publish', publish: leasedPublish, end: 'success' }));
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  await h.humanPushBeforeUpdate();
  await h.settle(async () => {
    const work = await h.work();
    return published(work) && work.incorporationReports?.[0]?.publication.state === 'uncertain';
  }, 'incorporated, the POST of its report uncertain');
  await h.restart();
  await h.settle(async () => (await h.work()).incorporationReports?.[0]?.publication.state === 'published', 'report discovered');
  await h.cycles(3);
  const work = await h.work();
  const [comment, ...more] = reportsOnPull(remote);
  assert.ok(comment && !more.length, 'one comment on the own pull request');
  assert.equal(h.github.calls.filter(call => call.method === 'postReport').length, 1, 'discovered after the restart, never posted again');
  const body = comment.body;
  for (const text of [human, `Published tip: \`${reconciled}\``, 'Strategy: rebase', summary.conflictsResolved[0]!, '- `docs/smoke.md`'])
    assert.ok(body.includes(text), text);
  assert.deepEqual(
    work.incorporationReports!.map(item => [item.destination, item.publishedTip, item.publication.comment?.url]),
    [[{ kind: 'pull-request', number: 4, url: 'https://github.com/acme/project/pull/4' }, reconciled, comment.url]],
  );
  const reported = work.history.filter(item => item.event.startsWith('incorporation-report-'));
  assert.deepEqual(
    reported.map(item => [item.event, item.event === 'incorporation-report-published' ? (item as { detail: string }).detail : '']),
    [
      ['incorporation-report-recorded', ''],
      ['incorporation-report-published', comment.url],
    ],
  );
  assert.equal((remote.comments?.[3] ?? []).length, 0, 'nothing on the Ticket');
  // The report is a comment of the Factory App: the pull request's feedback read lists it and the Builder never receives it.
  const lastPost = h.github.calls.findLastIndex(call => call.method === 'postReport');
  assert.ok(
    h.github.calls.slice(lastPost).some(call => call.method === 'readFeedback'),
    'the feedback read saw the report',
  );
  assert.deepEqual(work.feedback?.requests ?? [], []);
});

test('a Jira Work gets its Incorporation report on its own GitHub pull request, never on the Card', async t => {
  const remote: Remote = { pulls: {}, issues: [] };
  const h = await harness(t, remote, incorporation({ kind: 'publish', publish: publishJira, end: 'success' }), 'jira');
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  await h.humanPushBeforeUpdate();
  await h.settle(async () => {
    const work = await h.work();
    return published(work) && work.incorporationReports?.[0]?.publication.state === 'published';
  }, 'incorporated and reported');
  const work = await h.work();
  assert.equal(work.ticket.tracker, 'jira');
  assert.equal(reportsOnPull(remote).length, 1);
  assert.deepEqual(work.incorporationReports![0]!.destination, { kind: 'pull-request', number: 4, url: 'https://github.com/acme/project/pull/4' });
  assert.ok(!(h.jira.comments['81017'] ?? []).some(item => JSON.stringify(item).includes('Incorporation report')), 'nothing on the Card');
});

/** Each postReport of the reports, by reference. */
const reportSends = (h: Awaited<ReturnType<typeof harness>>) =>
  h.github.calls.filter(call => call.method === 'postReport').map(call => (call.args as { report: { reportId: string } }).report.reportId);
const reportState = (h: Awaited<ReturnType<typeof harness>>, state: string) => async () =>
  (await h.work()).incorporationReports?.[0]?.publication.state === state;
const none = { intended: 0, attempting: 0, uncertain: 0, conflict: 0, failed: 0 };

test('an Incorporation report whose uncertain send a complete read does not find is sent again with the same reference', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], reportOutcomes: ['unknown-not-created'] };
  const h = await harness(t, remote, incorporation({ kind: 'publish', publish: leasedPublish, end: 'success' }));
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  await h.humanPushBeforeUpdate();
  await h.settle(reportState(h, 'uncertain'), 'the send is uncertain');
  await h.settle(reportState(h, 'intended'), 'the read does not find the send');
  h.skew.ms += 60_000;
  await h.settle(reportState(h, 'published'), 'published by the second send, after a minute');
  const { reportId } = (await h.work()).incorporationReports![0]!;
  assert.deepEqual(reportSends(h), [reportId, reportId]);
  assert.equal(reportsOnPull(remote).length, 1);
});

test('an Incorporation report with several copies after an uncertain send is a conflict: nothing more is sent, and status shows it', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], reportOutcomes: ['unknown-created'] };
  const h = await harness(t, remote, incorporation({ kind: 'publish', publish: leasedPublish, end: 'success' }));
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  await h.humanPushBeforeUpdate();
  await h.settle(reportState(h, 'uncertain'), 'the send is uncertain');
  const [copy] = reportsOnPull(remote);
  (remote.feedback![4] as { comments: (typeof copy)[] }).comments.push({ ...copy!, commentId: copy!.commentId + 1000, url: `${copy!.url}0` });
  await h.settle(reportState(h, 'conflict'), 'the read finds two copies');
  await h.cycles(2);
  assert.equal(reportSends(h).length, 1, 'no send after the conflict');
  assert.deepEqual((await h.status()).reports, { ...none, conflict: 1 });
  assert.equal((await h.work()).incorporationReports![0]!.publication.code, 'COMMENT_MULTIPLE_COPIES');
});

test('an Incorporation report the tracker refuses is never abandoned: it waits longer after each refusal and is published once accepted', async t => {
  const remote: Remote = { pulls: {}, issues: [remoteIssue(3)], reportOutcomes: ['failed', 'failed'] };
  const h = await harness(t, remote, incorporation({ kind: 'publish', publish: leasedPublish, end: 'success' }));
  remote.graph = { [updated]: [human], [reconciled]: [updated] };
  await h.humanPushBeforeUpdate();
  await h.settle(async () => reportSends(h).length === 2 && (await reportState(h, 'failed')()), 'refused twice, the first sent again at once');
  assert.deepEqual((await h.status()).reports, { ...none, failed: 1 });
  await h.cycles(2);
  assert.equal(reportSends(h).length, 2, 'nothing is sent inside the wait');
  h.skew.ms += 60_000;
  await h.settle(reportState(h, 'published'), 'published after the wait');
  const work = await h.work();
  assert.deepEqual(
    reportSends(h),
    Array.from({ length: 3 }, () => work.incorporationReports![0]!.reportId),
  );
  assert.equal(work.incorporationReports![0]!.publication.failures, 2);
  assert.equal(reportsOnPull(remote).length, 1);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { untilHolds } from '../runner/budget.js';
import { openStore } from './flow-storage.js';
import { triageRequests } from '../../src/control/durable/triage-requests.js';
import { registerHarnessFailures } from '../../src/control/durable/credential-waits.js';
import type { ControlStatus, SourceTriage, TicketSource, TriageRequest } from '../../src/control/types.js';
import { applyLabel, remoteIssue, type RemoteIssue } from './doubles.js';
import { call, trackerWrites, triageWorld, unavailable, type ModelTurn } from './triage-investigation-fixture.js';

// What an investigation is charged and where it waits. Real Control, real Triager session under a scripted provider, the Investigation
// Environment in process, the investigation clock moved by hand. The Harness's own limit is what `completion` reports in place of the session's end.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const githubSource: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
function triageIssue(number: number, overrides: Partial<RemoteIssue> = {}): RemoteIssue {
  const issue = remoteIssue(number, { labels: [], ...overrides });
  applyLabel(issue, 'needs-triage');
  return issue;
}
const conclude: ModelTurn = () => call('concluir_triagem', { outcome: 'needs-info', category: 'bug', text: 'Falta dizer em que versão o total ficou errado.' });
const minutes = (count: number) => count * 60_000;
const hours = (count: number) => count * minutes(60);
const credential = 'credentials/triager.json';
const quota = 'WORKER_HARNESS_QUOTA_LIMIT';
const limited =
  (code: string, ...on: number[]) =>
  (completion: object, attempt: number) =>
    on.includes(attempt) ? ({ status: 'failure', code } as never) : (completion as never);
type World = Awaited<ReturnType<typeof triageWorld>>;
const rows = async (w: World) => ((await w.control().inspect({ kind: 'status' })) as ControlStatus).triage!.investigations;
/** The wait the first investigation shows (the Triage's clock is the one the wait is read on). */
const waitOf = async (w: World) => (await rows(w))[0]?.waiting ?? null;
/** The request as its attempt left it, then the storage as a Control killed right after the diagnosis and before the stop's confirmation leaves it. */
async function asKilledAfterDiagnosis(w: World, triage_request_id: string) {
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const request = (await tx.doc(triageRequests, triage_request_id, null)).request!;
      request.attempts!.at(-1)!.end = null;
      request.state = 'investigating';
      request.timeline = request.timeline.filter(entry => ['requested', 'attempt-started', 'provider-wait'].includes(entry.event));
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
}
const ended = (request: TriageRequest) => request.attempts!.map(attempt => [attempt.end?.code, attempt.end?.charge]);

test('a quota the provider reported charges no attempt: the request waits for its credential, keeps its place and spends no investigation time', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  const waiting = await w.settled(0, 'queued');
  assert.deepEqual(ended(waiting), [[quota, 'exempt']]);
  assert.ok(waiting.timeline.some(entry => entry.event === 'provider-wait' && entry.code === quota));
  const [row] = await rows(w);
  assert.deepEqual(row!.attempts, { made: 1, charged: 0, left: 2 });
  assert.equal(row!.waiting?.credential, credential);
  assert.equal(row!.waiting?.reason, 'quota');
  assert.match(row!.nextAction, /The next session starts after .* the wait costs no attempt and no investigation time/);
  // Twenty hours of the same wait would end it; ten minutes do not.
  w.time.advance(minutes(10));
  await w.poll();
  assert.equal(w.bodies.length, 1, 'no session starts while the credential waits');
  assert.notEqual(await waitOf(w), null);
  w.time.advance(hours(1));
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual(ended(done), [
    [quota, 'exempt'],
    ['VERDICT_RECORDED', 'charged'],
  ]);
  assert.equal(done.attempts![1]!.end!.spentMs! < minutes(1), true, 'the wait is no investigation time');
});

test('the limits an investigation started with hold across a definition applied during the wait and across a restart; the next request uses the new ones', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7), triageIssue(9)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, () => unavailable, () => unavailable, () => unavailable, conclude, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  await w.settled(0, 'queued');
  // The wait of the credential: the definition now allows four attempts and thirty minutes.
  w.ports.attempts = 4;
  w.ports.investigationMinutes = 30;
  await w.stop();
  await w.start();
  const [row] = await rows(w);
  assert.deepEqual(row!.limits, { attempts: 2, investigationMinutes: 15 }, 'the record fixed its limits at the start');
  w.time.advance(hours(1));
  await w.poll();
  await w.settled(0, 'queued');
  await untilHolds(
    'the second attempt to end',
    async () => (await w.requests())[0]!.attempts!.length === 2 && (await w.requests())[0]!.attempts!.at(-1)!.end !== null,
  );
  await w.poll();
  const failed = await w.settled(0, 'failed');
  assert.equal(failed.end?.code, 'TRIAGE_ATTEMPTS_EXHAUSTED', 'two charged attempts end the two the investigation started with, never four');
  assert.deepEqual(ended(failed), [
    [quota, 'exempt'],
    ['TRIAGER_PROVIDER_UNAVAILABLE', 'charged'],
    ['TRIAGER_PROVIDER_UNAVAILABLE', 'charged'],
  ]);
});

test('a definition that lowers the limits during the wait leaves the investigation its own, and the next request is bound by the new ones', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7), triageIssue(9)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude, conclude],
    ports: { credential, attempts: 3, investigationMinutes: 30 },
    completion: limited(quota, 1),
  });
  await w.start();
  await w.settled(0, 'queued');
  w.ports.attempts = 1;
  w.ports.investigationMinutes = 5;
  await w.stop();
  await w.start();
  assert.deepEqual((await rows(w))[0]!.limits, { attempts: 3, investigationMinutes: 30 });
  w.time.advance(hours(1));
  await w.poll();
  await w.settled(0, 'publishing');
  await w.poll();
  await w.settled(1, 'publishing');
  assert.deepEqual(
    (await w.requests()).map(request => request.limits),
    [
      { attempts: 3, investigationMs: minutes(30) },
      { attempts: 1, investigationMs: minutes(5) },
    ],
  );
});

test('a Control killed after the diagnosis and before the stop is confirmed keeps the cause, the deadline and the exemption once, and frees no capacity before the confirmation', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  const first = await w.settled(0, 'queued');
  const deadline = (await waitOf(w))!.until;
  await w.stop();
  await asKilledAfterDiagnosis(w, first.triage_request_id);
  w.environment.controls.withholdStopConfirmation();
  w.time.advance(minutes(5));
  await w.start();
  const interrupted = (await w.requests())[0]!;
  assert.deepEqual(ended(interrupted), [[quota, 'exempt']], 'the interruption took the diagnosed cause');
  assert.equal((await w.view()).capacity.retained, 1, 'no capacity before the confirmation');
  assert.equal((await waitOf(w))?.until, deadline, 'the original deadline');
  assert.equal(interrupted.timeline.filter(entry => entry.event === 'provider-wait').length, 1);
  w.environment.controls.releaseStopConfirmation();
  w.time.advance(hours(1));
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual(ended(done), [
    [quota, 'exempt'],
    ['VERDICT_RECORDED', 'charged'],
  ]);
});

test('an interruption with no diagnosis keeps its own rule: it is charged as an interrupted attempt', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude],
    ports: { credential },
  });
  await w.start();
  const first = await w.settled(0, 'queued');
  await w.stop();
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const request = (await tx.doc(triageRequests, first.triage_request_id, null)).request!;
      request.attempts!.at(-1)!.end = null;
      request.state = 'investigating';
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
  await w.start();
  const again = await w.settled(0, 'publishing');
  assert.deepEqual(ended(again)[0], ['INVESTIGATION_INTERRUPTED', 'charged']);
});

test('a limit another role met holds the investigation, which starts after the wait with nothing charged for it', async t => {
  const w = await triageWorld(t, { github: { issues: [triageIssue(7)], pulls: {} }, sources: [githubSource], script: [conclude], ports: { credential } });
  const store = await openStore(w.storagePath);
  try {
    await registerHarnessFailures(store.session, [
      { executionId: 'x-1', code: quota, quota: { resetsAt: null, credential }, at: new Date(w.time.clock.now()).toISOString() },
    ]);
  } finally {
    await store.close();
  }
  await w.start();
  await w.poll();
  const [request] = await w.requests();
  assert.deepEqual([request!.state, w.bodies.length, request!.attempts?.length ?? 0], ['queued', 0, 0]);
  const [row] = await rows(w);
  assert.equal(row!.waiting?.reason, 'quota');
  w.time.advance(hours(1));
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual(ended(done), [['VERDICT_RECORDED', 'charged']]);
});

test('a limit after progress spends the time it took and not the attempt, and the conclusion that follows the wait is published once', async t => {
  let open!: () => void;
  const opened = new Promise<void>(resolve => (open = resolve));
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [async () => (await opened, call('request_clone', { repository: 'acme/project' })), () => unavailable, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  await untilHolds('the session to ask the model', () => w.bodies.length === 1);
  w.time.advance(minutes(2));
  open();
  const waiting = await w.settled(0, 'queued');
  assert.deepEqual(ended(waiting), [[quota, 'exempt']]);
  const [row] = await rows(w);
  assert.deepEqual(
    [row!.attempts, row!.time],
    [
      { made: 1, charged: 0, left: 2 },
      { spentMs: minutes(2), remainingMs: minutes(13) },
    ],
  );
  await w.stop();
  w.time.advance(hours(1));
  await w.start();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual(ended(done), [
    [quota, 'exempt'],
    ['VERDICT_RECORDED', 'charged'],
  ]);
  await w.poll();
  await w.poll();
  assert.equal(done.attempts!.filter(attempt => attempt.end?.code === 'VERDICT_RECORDED').length, 1);
  assert.equal(w.bodies.length, 3, 'one session per attempt and nothing after the conclusion');
  assert.equal(trackerWrites(w.github.calls.map(item => item.method)).length > 0, true, 'the Verdict reached the tracker');
});

test('cancelling the investigation during the wait ends it for good: nothing starts when the wait ends, and the Ticket is untouched', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  const waiting = await w.settled(0, 'queued');
  await w.stop();
  await w.start();
  const receipt = await w.control().accept({ request_id: 'cancel-1', operation: 'triage-cancel', request: waiting.triage_request_id, origin: 'local-cli' });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted');
  w.time.advance(hours(2));
  await w.poll();
  await w.poll();
  const [cancelled] = await w.requests();
  assert.deepEqual([cancelled!.state, cancelled!.end?.code, cancelled!.attempts!.length], ['abandoned', 'CANCELLED_BY_OPERATOR', 1]);
  assert.equal(w.bodies.length, 1);
  assert.deepEqual(await rows(w), []);
  assert.deepEqual(trackerWrites(w.github.calls.map(item => item.method)), []);
});

test('an investigation recorded without limits fixes the ones in force when it is first read, and keeps them after that', async t => {
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script: [() => unavailable, conclude],
    ports: { credential },
    completion: limited(quota, 1),
  });
  await w.start();
  const waiting = await w.settled(0, 'queued');
  await w.stop();
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      delete (await tx.doc(triageRequests, waiting.triage_request_id, null)).request!.limits;
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
  w.ports.attempts = 4;
  await w.start();
  assert.deepEqual((await rows(w))[0]!.limits.attempts, 4);
  await w.stop();
  w.ports.attempts = 1;
  await w.start();
  assert.deepEqual((await rows(w))[0]!.limits.attempts, 4, 'fixed at the first reading, whatever the definition says since');
});

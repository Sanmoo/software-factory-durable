import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { untilHolds } from '../runner/budget.js';
import { openStore } from './flow-storage.js';
import { triageRequests } from '../../src/control/durable/triage-requests.js';
import type { ControlStatus, SourceTriage, TicketSource, TriageInterventionReceipt, TriageRequest } from '../../src/control/types.js';
import { applyLabel, remoteIssue, removeLabel, type RemoteIssue } from './doubles.js';
import { call, trackerWrites, triageWorld, unavailable, type ModelTurn } from './triage-investigation-fixture.js';

// A credential the provider refused, or a model it does not know, blocks the Triage until the Operator resumes the SAME request. Real
// Control, real Triager session under a scripted provider, the Investigation Environment in process, the investigation clock moved by hand.
// The Harness's own refusal is what `completion` reports in place of the session's end.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const githubSource: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
function triageIssue(number: number, overrides: Partial<RemoteIssue> = {}): RemoteIssue {
  const issue = remoteIssue(number, { labels: [], ...overrides });
  applyLabel(issue, 'needs-triage');
  return issue;
}
const conclude: ModelTurn = () => call('concluir_triagem', { outcome: 'needs-info', category: 'bug', text: 'Falta dizer em que versão o total ficou errado.' });
const hours = (count: number) => count * 60 * 60_000;
const credential = 'credentials/triager.json';
const refused = 'WORKER_CREDENTIAL_REFUSED';
const unknownModel = 'WORKER_MODEL_NOT_FOUND';
const refusing =
  (code: string, ...on: number[]) =>
  (completion: object, attempt: number) =>
    on.includes(attempt) ? ({ status: 'failure', code } as never) : (completion as never);
type World = Awaited<ReturnType<typeof triageWorld>>;
const rows = async (w: World) => ((await w.control().inspect({ kind: 'status' })) as ControlStatus).triage!.investigations;
const ended = (request: TriageRequest) => request.attempts!.map(attempt => [attempt.end?.code, attempt.end?.charge]);
let commands = 0;
const resume = async (w: World, request: string, id = `resume-${++commands}`) =>
  (await w.control().accept({ request_id: id, operation: 'triage-resume', request, origin: 'local-cli' })) as TriageInterventionReceipt;
/** The storage as a Control killed right after the diagnosis and before the stop's confirmation leaves it. */
async function asKilledAfterDiagnosis(w: World, triage_request_id: string) {
  const store = await openStore(w.storagePath);
  try {
    await store.session.commit(async tx => {
      const request = (await tx.doc(triageRequests, triage_request_id, null)).request!;
      request.attempts!.at(-1)!.end = null;
      request.state = 'investigating';
      delete request.block;
      request.timeline = request.timeline.filter(entry => ['requested', 'attempt-started', 'provider-refused'].includes(entry.event));
    }, BACKGROUND_CONTEXT);
  } finally {
    await store.close();
  }
}
const blockedWorld = (t: Parameters<typeof triageWorld>[0], code: string, on: number[], script: ModelTurn[]) =>
  triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [githubSource],
    script,
    ports: { credential },
    completion: refusing(code, ...on),
  });

for (const code of [refused, unknownModel])
  test(`${code} blocks the request without charging the attempt; only \`triage resume\` runs the same request again, whatever the definition says meanwhile`, async t => {
    const w = await blockedWorld(t, code, [1], [() => unavailable, conclude]);
    await w.start();
    const blocked = await w.settled(0, 'queued');
    assert.deepEqual(ended(blocked), [[code, 'exempt']]);
    assert.deepEqual([blocked.block?.code, blocked.block?.credential, blocked.block?.attempt], [code, credential, blocked.attempts![0]!.attempt]);
    assert.ok(blocked.timeline.some(entry => entry.event === 'provider-refused' && entry.code === code));
    assert.ok(blocked.timeline.some(entry => entry.event === 'blocked' && entry.code === code));
    const [row] = await rows(w);
    assert.deepEqual(row!.attempts, { made: 1, charged: 0, left: 2 });
    assert.deepEqual([row!.blocked?.code, row!.waiting], [code, null], 'a block is no wait of the credential');
    assert.match(row!.nextAction, new RegExp(`factory triage resume ${blocked.triage_request_id}`));
    assert.match(row!.nextAction, /applying the definition alone does not release it/);
    const view = await w.view();
    assert.deepEqual([view.capacity.retained, view.queue], [0, []], 'no capacity retained and no place in the queue that starts');
    // Hours pass and the definition changes: nothing starts by itself.
    w.ports.attempts = 4;
    w.ports.credential = 'credentials/renewed.json';
    w.time.advance(hours(5));
    await w.poll();
    await w.stop();
    await w.start();
    await w.poll();
    assert.equal(w.bodies.length, 1, 'no repetition, no matter how long it waits');
    assert.equal((await w.requests())[0]!.block?.code, code, 'a definition applied meanwhile releases nothing');
    const receipt = await resume(w, blocked.triage_request_id);
    assert.deepEqual([receipt.outcome, receipt.reason, receipt.triage_request_id], ['accepted', null, blocked.triage_request_id]);
    assert.match(receipt.nextStep, /1 attempt\(s\) made, 0 charged/);
    await w.poll();
    const done = await w.settled(0, 'publishing');
    assert.deepEqual(ended(done), [
      [code, 'exempt'],
      ['VERDICT_RECORDED', 'charged'],
    ]);
    assert.deepEqual([done.triage_request_id, done.block ?? null], [blocked.triage_request_id, null], 'the same request, no longer blocked');
    assert.deepEqual(
      done.timeline.filter(entry => entry.event === 'resumed').map(entry => entry.code),
      [code],
    );
    assert.equal(w.bodies.length, 2);
    await w.poll();
    assert.equal(trackerWrites(w.github.calls.map(item => item.method)).length > 0, true, 'the Verdict reached the tracker once');
  });

test('a new refusal after the resume blocks the request again with no repetition, under the credential in force then', async t => {
  const w = await blockedWorld(t, refused, [1, 2], [() => unavailable, () => unavailable, conclude]);
  await w.start();
  const first = await w.settled(0, 'queued');
  w.ports.credential = 'credentials/renewed.json';
  await w.stop();
  await w.start();
  assert.equal((await resume(w, first.triage_request_id)).outcome, 'accepted');
  await w.poll();
  await untilHolds(
    'the second attempt to end',
    async () => ((await w.requests())[0]!.attempts ?? []).length === 2 && (await w.requests())[0]!.attempts![1]!.end !== null,
  );
  const again = await w.settled(0, 'queued');
  assert.deepEqual(ended(again), [
    [refused, 'exempt'],
    [refused, 'exempt'],
  ]);
  assert.equal(again.block?.credential, 'credentials/renewed.json', 'the new attempt applied the definition in force');
  assert.equal(again.block?.attempt, again.attempts![1]!.attempt);
  w.time.advance(hours(3));
  await w.poll();
  assert.equal(w.bodies.length, 2, 'blocked again, not repeated');
  const [row] = await rows(w);
  assert.deepEqual(row!.attempts, { made: 2, charged: 0, left: 2 });
  assert.equal((await resume(w, first.triage_request_id)).outcome, 'accepted');
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.equal(done.attempts!.length, 3);
});

test('a restart before the command keeps the block and the balance; the command then resumes the same request', async t => {
  const w = await blockedWorld(t, unknownModel, [1], [() => unavailable, conclude]);
  await w.start();
  const blocked = await w.settled(0, 'queued');
  await w.stop();
  await w.start();
  await w.poll();
  const kept = (await w.requests())[0]!;
  assert.deepEqual([kept.state, kept.block?.code, kept.attempts!.length, w.bodies.length], ['queued', unknownModel, 1, 1]);
  assert.equal((await rows(w))[0]!.time.spentMs, blocked.attempts![0]!.end!.spentMs, 'the real balance of time is kept');
  assert.equal((await resume(w, blocked.triage_request_id)).outcome, 'accepted');
  await w.poll();
  await w.settled(0, 'publishing');
});

test('the request is resumed by its Ticket reference as well, and a duplicated or concurrent command starts one attempt only', async t => {
  const w = await blockedWorld(t, refused, [1], [() => unavailable, conclude]);
  await w.start();
  const blocked = await w.settled(0, 'queued');
  const [first, second] = await Promise.all([resume(w, 'acme/project#7', 'resume-a'), resume(w, blocked.triage_request_id, 'resume-b')]);
  assert.deepEqual([first, second].map(receipt => [receipt.outcome, receipt.reason]).sort(), [
    ['accepted', null],
    ['not-applied', 'TRIAGE_NOT_BLOCKED'],
  ]);
  const repeated = await resume(w, 'acme/project#7', 'resume-a');
  assert.deepEqual([repeated.request_id, repeated.outcome], ['resume-a', first.outcome], 'the same identity answers with its recorded receipt');
  await w.poll();
  await w.settled(0, 'publishing');
  assert.equal(w.bodies.length, 2, 'one attempt after the block, never two');
  assert.equal((await w.requests())[0]!.attempts!.length, 2);
});

test('the command refuses an unknown id, one that publishes and one that ended, with no effect', async t => {
  const w = await blockedWorld(t, refused, [], [conclude]);
  await w.start();
  const publishing = await w.settled(0, 'publishing');
  const before = JSON.stringify(await w.requests());
  const unknown = await resume(w, '00000000-0000-4000-8000-000000000000');
  assert.deepEqual([unknown.outcome, unknown.reason, unknown.triage_request_id], ['not-applied', 'TRIAGE_REQUEST_NOT_FOUND', null]);
  const inPublication = await resume(w, publishing.triage_request_id);
  assert.deepEqual([inPublication.outcome, inPublication.reason], ['not-applied', 'TRIAGE_PUBLISHING_IN_PROGRESS']);
  assert.equal(JSON.stringify(await w.requests()), before, 'a refusal changes nothing');
  const cancelled = await w
    .control()
    .accept({ request_id: 'cancel-1', operation: 'triage-cancel', request: publishing.triage_request_id, origin: 'local-cli' });
  assert.equal('outcome' in cancelled && cancelled.outcome, 'accepted');
  const bodies = w.bodies.length;
  const over = await resume(w, publishing.triage_request_id);
  assert.deepEqual([over.outcome, over.reason, over.state], ['not-applied', 'TRIAGE_REQUEST_ALREADY_ENDED', 'abandoned']);
  assert.match(over.nextStep, /is over/);
  assert.equal(w.bodies.length, bodies);
  assert.deepEqual(
    (await w.requests())[0]!.timeline.filter(entry => entry.event === 'resumed'),
    [],
  );
});

test('a request that waits for its credential is not blocked: the command changes nothing', async t => {
  const w = await blockedWorld(t, 'WORKER_HARNESS_QUOTA_LIMIT', [1], [() => unavailable, conclude]);
  await w.start();
  const waiting = await w.settled(0, 'queued');
  assert.equal(waiting.block ?? null, null, 'a quota is a wait, not a block');
  const receipt = await resume(w, waiting.triage_request_id);
  assert.deepEqual([receipt.outcome, receipt.reason], ['not-applied', 'TRIAGE_NOT_BLOCKED']);
  assert.match(receipt.nextStep, /Only a request blocked by a refused credential or an unknown model resumes/);
  assert.equal(JSON.stringify((await w.requests())[0]), JSON.stringify(waiting));
});

test('a Ticket that lost its authorization during the block takes the request, as it does one waiting for its credential, and the command is refused for it', async t => {
  const w = await blockedWorld(t, refused, [1], [() => unavailable, conclude]);
  await w.start();
  const blocked = await w.settled(0, 'queued');
  removeLabel(w.remote.issues[0]!, 'needs-triage');
  const receipt = await resume(w, blocked.triage_request_id);
  assert.deepEqual([receipt.outcome, receipt.reason], ['not-applied', 'TRIAGE_AUTHORIZATION_LOST']);
  assert.equal((await w.requests())[0]!.state, 'abandoned');
  w.time.advance(hours(2));
  await w.poll();
  assert.equal(w.bodies.length, 1);
  assert.deepEqual(trackerWrites(w.github.calls.map(item => item.method)), []);
});

test('cancelling a blocked request ends it for good: nothing starts and nothing reaches the Ticket', async t => {
  const w = await blockedWorld(t, refused, [1], [() => unavailable, conclude]);
  await w.start();
  const blocked = await w.settled(0, 'queued');
  const receipt = await w.control().accept({ request_id: 'cancel-1', operation: 'triage-cancel', request: blocked.triage_request_id, origin: 'local-cli' });
  assert.equal('outcome' in receipt && receipt.outcome, 'accepted');
  assert.equal((await resume(w, blocked.triage_request_id)).reason, 'TRIAGE_REQUEST_ALREADY_ENDED');
  w.time.advance(hours(2));
  await w.poll();
  const [request] = await w.requests();
  assert.deepEqual([request!.state, request!.end?.code, w.bodies.length], ['abandoned', 'CANCELLED_BY_OPERATOR', 1]);
  assert.deepEqual(await rows(w), []);
  assert.deepEqual(trackerWrites(w.github.calls.map(item => item.method)), []);
});

test('a Control killed between the diagnosis and the confirmation of the stop keeps the cause and charges nothing; the resumed request waits for the confirmation', async t => {
  const w = await blockedWorld(t, refused, [1], [() => unavailable, conclude]);
  await w.start();
  const first = await w.settled(0, 'queued');
  await w.stop();
  await asKilledAfterDiagnosis(w, first.triage_request_id);
  w.environment.controls.withholdStopConfirmation();
  await w.start();
  const interrupted = (await w.requests())[0]!;
  assert.deepEqual(ended(interrupted), [[refused, 'exempt']], 'the cause recorded before the stop survived');
  assert.deepEqual([interrupted.state, interrupted.block?.code], ['queued', refused]);
  assert.equal((await w.view()).capacity.retained, 1, 'the capacity is held until the confirmation, and only until it');
  assert.equal((await rows(w))[0]!.attempts.charged, 0);
  assert.equal((await resume(w, first.triage_request_id)).outcome, 'accepted');
  await w.poll();
  assert.equal(w.bodies.length, 1, 'nothing starts before the stop is confirmed');
  w.environment.controls.releaseStopConfirmation();
  await w.poll();
  const done = await w.settled(0, 'publishing');
  assert.deepEqual(ended(done), [
    [refused, 'exempt'],
    ['VERDICT_RECORDED', 'charged'],
  ]);
});

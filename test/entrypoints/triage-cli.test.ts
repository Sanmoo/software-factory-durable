import assert from 'node:assert/strict';
import { chmod } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type {
  SourceTriage,
  TicketSource,
  TriageDetailView,
  TriageRequest,
  TriagesView,
  TriageStatusView,
  TriageTranscriptView,
  TriageUsageView,
  UsageView,
} from '../../src/control/index.js';
import { applyLabel, remoteIssue, type RemoteIssue } from '../control/doubles.js';
import { call, hang, investigationClock, triageWorld, turnTokens } from '../control/triage-investigation-fixture.js';
import { until } from '../runner/budget.js';
import { operators } from './triage-cli-fixture.js';
import { productionSkillPack } from '../../src/workers/index.js';

// What the operator sees of the Triage requests, through the CLI's `main` in-process over the real controller socket; the CLI as a
// process only where the process adds its own part (the read answer on stdout with exit 0, the refused cleanup with its identity).
// The process boundary of the triage commands (identity on stderr, one result on stdout, exit codes) is in triage-intervention-cli.
// The Control is the real one (SQLite, Triager session under a scripted provider, real session files); the trackers are the doubles.
const triage: SourceTriage = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', available: true };
const source: TicketSource = { tracker: 'github', repository: 'acme/project', discover: true, triage };
const bodyCanary = 'CANARY-ticket-body-7c1f';
const verdictCanary = 'CANARY-verdict-text-93ab';
const argumentCanary = 'CANARY-tool-argument-5e20';
const canaries = [bodyCanary, verdictCanary, argumentCanary];
function triageIssue(number: number, overrides: Partial<RemoteIssue> = {}): RemoteIssue {
  const issue = remoteIssue(number, { labels: [], title: 'Total errado', body: `O total ignora o cupom. ${bodyCanary}`, ...overrides });
  applyLabel(issue, 'needs-triage');
  return issue;
}
const conclude = (text = `Observado: o total ignora o cupom. ${verdictCanary}`) => call('concluir_triagem', { outcome: 'needs-info', category: 'bug', text });
const events = (timeline: { event: string; code?: string }[]) => timeline.map(entry => entry.event);

test('`triages`, `triage` and `status` show each request by metadata only; the canaries of the Ticket, the Verdict and the tool arguments stay out', async t => {
  const conflicting = triageIssue(8);
  applyLabel(conflicting, 'wontfix');
  const w = await triageWorld(t, {
    // The second write (the outcome label) lands without an attributable author: the publication stops with an Impediment.
    github: { issues: [triageIssue(7), conflicting, triageIssue(9)], pulls: {}, triageWrites: [undefined, 'anonymous'] },
    sources: [source],
    script: [() => call('request_clone', { repository: `acme/${argumentCanary}` }), () => conclude(), () => hang],
  });
  await w.start();
  assert.equal((await w.investigated(0)).state, 'publishing');
  await w.poll();
  await until('the second request to be investigated', async () => ((await w.requests())[1]?.state === 'investigating' ? true : undefined));
  const [first, second] = (await w.requests()) as [TriageRequest, TriageRequest];
  const { cli, processCli } = await operators(t, w);

  const listed = await processCli('triages');
  const list = listed.json as TriagesView;
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(
    list.requests.map(item => [item.ticket, item.state, item.outcome, item.verdict.state, item.capacity, item.attempts]),
    [
      ['acme/project#7', 'publishing', 'needs-info', 'published', 'none', { used: 1, total: 2 }],
      ['acme/project#9', 'investigating', null, 'none', 'investigating', { used: 1, total: 2 }],
    ],
  );
  assert.deepEqual(
    Object.keys(list.states),
    ['queued', 'investigating', 'suspended', 'publishing', 'concluded', 'abandoned', 'failed'],
    'seven states, no retry state',
  );
  assert.deepEqual(list.capacity, { configured: 1, investigating: 1, retained: 0 });
  assert.equal(list.requests[0]!.verdict.link, w.remote.comments![7]![0]!.url, 'a published Verdict is a link to its comment');
  assert.ok(list.requests[0]!.investigation.remainingMs! <= 15 * 60_000);
  // The state-label conflict that keeps a Ticket without a request is visible in the CLI.
  assert.deepEqual(
    list.held.map(item => [item.ticket, item.holds.map(hold => [hold.code, hold.labels])]),
    [['acme/project#8', [['TRIAGE_LABEL_CONFLICT', ['wontfix']]]]],
  );
  const impediment = first.publication!.impediment!;
  assert.deepEqual(
    list.impediments.map(item => [item.code, item.ref, item.triage_request_id]),
    [['TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS', impediment.ref, first.triage_request_id]],
  );
  assert.deepEqual(list.requests[0]!.impediments, [impediment.ref]);
  assert.equal(list.requests[0]!.nextStep, impediment.nextStep, 'an Impediment shows its next step');

  const shown = await cli('triage', first.triage_request_id);
  const detail = shown.json as TriageDetailView;
  assert.equal(shown.code, 0, shown.stderr);
  assert.deepEqual(
    detail.request.effects.map(effect => [effect.kind, effect.status]),
    [
      ['comment', 'confirmed'],
      ['add-label', 'ambiguous-authorship'],
      ['remove-label', 'pending'],
    ],
    'in `publishing` every intended effect shows its situation',
  );
  assert.deepEqual(events(detail.request.timeline).slice(0, 4), ['requested', 'attempt-started', 'verdict-recorded', 'attempt-ended']);
  assert.ok(detail.request.timeline.every(entry => typeof entry.at === 'string'));
  const [attempt] = detail.request.attemptRecords;
  assert.deepEqual(
    [attempt!.code, attempt!.capacity, attempt!.skillPack?.id, attempt!.toolCalls, attempt!.transcript, attempt!.mcp],
    ['VERDICT_RECORDED', 'released', productionSkillPack().id, { request_clone: 1, concluir_triagem: 1 }, 'recorded', { active: [], calls: {} }],
  );
  assert.deepEqual([detail.latest, detail.previous, detail.request.details.state], [true, [], 'protected']);
  const byTicket = await cli('triage', 'acme/project#7');
  assert.deepEqual(byTicket.json, detail, 'a Ticket reference names its most recent request');
  assert.equal((await cli('triage', 'acme/project#404')).code, 2);

  const status = await cli('status');
  const section = (status.json as { triage: TriageStatusView }).triage;
  assert.deepEqual(
    [section.capacity, section.queued, section.held, section.intervention],
    [
      { configured: 1, investigating: 1, retained: 0 },
      0,
      1,
      { requests: 1, impediments: [{ ref: impediment.ref, code: 'TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS', triage_request_id: first.triage_request_id }] },
    ],
  );

  // No surface carries the content, in `--json` either; only the explicit transcript command does.
  // The open request's attempt is measured once its session file exists, which the hanging Triager writes on its own time: `usage` is
  // read after that, so the two readings of the total compared below are of the same measurement.
  const usage = await until('the open request to be measured', async () => {
    const read = await cli('usage');
    return (read.json as { triage: TriageUsageView }).triage.total.unavailable === 0 ? read : undefined;
  });
  const surfaces = [listed, shown, byTicket, status, usage, await cli('triage', second.triage_request_id), await cli('list')];
  for (const surface of surfaces) for (const canary of canaries) assert.ok(!(surface.stdout + surface.stderr).includes(canary), `${canary} leaked`);
  const transcript = await cli('triage', 'transcript', first.triage_request_id);
  const page = transcript.json as TriageTranscriptView;
  assert.equal(transcript.code, 0, transcript.stderr);
  assert.deepEqual([page.part, page.attempt, page.trust], ['transcript', attempt!.attempt, 'untrusted-triage-content']);
  let text = page.text!;
  for (let next = page.nextOffset; next !== null;) {
    const more = (await cli('triage', 'transcript', first.triage_request_id, '--attempt', attempt!.attempt, '--offset', String(next)))
      .json as TriageTranscriptView;
    text += more.text!;
    next = more.nextOffset;
  }
  assert.equal(text, await w.transcript(first), 'the pages are the session file, whole');
  for (const canary of canaries) assert.ok(text.includes(canary), `the transcript holds ${canary}`);
  const verdict = (await cli('triage', 'transcript', first.triage_request_id, '--verdict')).json as TriageTranscriptView;
  assert.deepEqual([verdict.part, verdict.state, verdict.text?.includes(verdictCanary)], ['verdict', 'complete', true]);

  // The Triages have their own line, per request and in total, and are not added to the Works.
  const view = usage.json as UsageView & { triage: TriageUsageView };
  const [measured, open] = view.triage.requests;
  assert.deepEqual([measured!.ticket, measured!.attempts.length, measured!.total.measurement], ['acme/project#7', 1, 'complete']);
  assert.deepEqual(
    [measured!.total.tokens?.input, measured!.total.tokens?.output],
    [2 * turnTokens.input, 2 * turnTokens.output],
    'two model requests: the clone request and the Verdict',
  );
  assert.equal(open!.ticket, 'acme/project#9');
  assert.equal(view.triage.total.tokens!.total, measured!.total.tokens!.total + (open!.total.tokens?.total ?? 0));
  assert.deepEqual([view.works, view.total.tokens, view.total.activities], [[], null, 0], 'nothing of a Triage is counted as a Work');
  // The total is of every Triage of the installation, whatever page of requests is shown beside it.
  const later = (await cli('usage', '--cursor', '1', '--limit', '1')).json as UsageView & { triage: TriageUsageView };
  assert.deepEqual(
    later.triage.requests.map(item => item.ticket),
    ['acme/project#9'],
  );
  assert.deepEqual(later.triage.total, view.triage.total, 'the page shown does not change the total');
  assert.ok(later.triage.total.tokens!.total >= measured!.total.tokens!.total);
  // A malformed line is refused before any request (the argument table is decided in triage-cli-arguments).
  const refusedLine = await cli('triage', 'not a reference');
  assert.equal(refusedLine.code, 2);
  assert.match(refusedLine.stderr, /INVALID_ARGUMENTS/);
});

test('30 days after the terminal state the transcript and the Verdict text go, metadata and link stay; an Impediment protects them; an early removal is a plan and its confirmation', async t => {
  const time = investigationClock(Date.now());
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7), triageIssue(9)], pulls: {} },
    sources: [source],
    script: [() => conclude(), () => 'I could not decide.'],
    ports: { clock: time.clock, attempts: 1 },
  });
  await w.start();
  await w.investigated(0);
  // The stop of the second request's only attempt is not confirmed: it ends `failed` with its unit retained, an Impediment.
  w.environment.controls.withholdStopConfirmation();
  await w.poll();
  const retained = await w.settled(1, 'failed');
  await w.poll();
  const concluded = await w.settled(0, 'concluded');
  // The views and the plan are read and asked of the Control directly; the CLI process is driven where it adds its own part.
  const detailOf = async (id: string) => (await w.control().inspect({ kind: 'triage', request: id })) as TriageDetailView;
  const transcriptOf = async (id: string, verdict = false) =>
    (await w.control().inspect({ kind: 'triage-transcript', triage_request_id: id, ...(verdict ? { verdict: true } : {}) })) as TriageTranscriptView;
  const plan = (request_id: string, triage_request_id: string) =>
    w.control().accept({ request_id, operation: 'triage-cleanup-plan', triage_request_id, origin: 'local-cli' }) as Promise<unknown> as Promise<Planned>;
  type Planned = { outcome: string; reason: string | null; plan: { planId: string; state: string; items: { kind: string; attempt?: string }[] } };
  const link = (await detailOf(concluded.triage_request_id)).request.verdict.link;
  const shown = (view: TriageTranscriptView) => view.state === 'complete' || view.state === 'truncated';
  assert.ok(shown(await transcriptOf(concluded.triage_request_id)));
  assert.deepEqual((await detailOf(concluded.triage_request_id)).request.details.state, 'retained');
  assert.deepEqual((await detailOf(retained.triage_request_id)).request.details.protections, ['TRIAGE_IMPEDIMENT_OPEN']);

  // A day short of the term nothing is removed.
  time.advance(29 * 86_400_000);
  await w.poll();
  assert.equal((await transcriptOf(concluded.triage_request_id)).state === 'expired', false);
  time.advance(2 * 86_400_000);
  await w.poll();
  const expired = await transcriptOf(concluded.triage_request_id);
  assert.deepEqual([expired.state, expired.text, expired.code], ['expired', null, 'RETENTION_EXPIRED']);
  const expiredVerdict = await transcriptOf(concluded.triage_request_id, true);
  assert.deepEqual([expiredVerdict.state, expiredVerdict.text], ['expired', null]);
  const kept = await detailOf(concluded.triage_request_id);
  assert.deepEqual(
    [kept.request.state, kept.request.outcome, kept.request.verdict, kept.request.details.state, kept.request.attemptRecords.length],
    ['concluded', 'needs-info', { state: 'published', link }, 'expired', 1],
    'metadata and the link of the published Verdict stay',
  );
  assert.deepEqual(events(kept.request.timeline).slice(-2), ['details-removal-intended', 'details-removed']);
  const files = Object.keys(await w.attemptFiles());
  assert.ok(!files.some(file => file.includes(concluded.attempts![0]!.attempt)), 'the attempt directory (prompt, session) is gone');
  // The tokens measured before the removal are still in `usage`.
  const usage = (await w.control().inspect({ kind: 'usage' })) as unknown as { triage: TriageUsageView };
  assert.equal(usage.triage.requests[0]!.total.tokens?.input, turnTokens.input);

  // The request with an open Impediment kept everything, although its term is over too; an early removal through the CLI is refused.
  const still = await transcriptOf(retained.triage_request_id);
  assert.ok(shown(still));
  const { cli, processCli } = await operators(t, w);
  const refused = await processCli('triage', 'cleanup', retained.triage_request_id, '--yes', '--request-id', 'early-1');
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /REQUEST_IDENTIFIED.*early-1/);
  assert.deepEqual(refused.json, {
    kind: 'durable',
    request_id: 'early-1',
    operation: 'triage-cleanup-plan',
    triage_request_id: retained.triage_request_id,
    outcome: 'not-applied',
    reason: 'TRIAGE_IMPEDIMENT_OPEN',
    plan: null,
  });
  assert.equal(shown(await transcriptOf(retained.triage_request_id)), true, 'nothing was removed');

  // Once the stop is confirmed the Impediment is over: the plan lists the losses and removes nothing; the confirmation removes.
  w.environment.controls.releaseStopConfirmation();
  await w.poll();
  const planned = await plan('early-2', retained.triage_request_id);
  assert.deepEqual(
    [planned.outcome, planned.plan.state, planned.plan.items.map(item => [item.kind, item.attempt])],
    ['accepted', 'planned', [['transcript', retained.attempts![0]!.attempt]]],
  );
  assert.equal(shown(await transcriptOf(retained.triage_request_id)), true, 'a plan removes nothing');
  assert.deepEqual((await plan('early-2', retained.triage_request_id)).plan, planned.plan, 'same identity, same receipt');
  const unknown = (await w.control().accept({
    request_id: 'early-3',
    operation: 'triage-cleanup-confirm',
    triage_request_id: retained.triage_request_id,
    plan_id: concluded.triage_request_id,
    origin: 'local-cli',
  })) as unknown as Planned;
  assert.deepEqual([unknown.outcome, unknown.reason], ['not-applied', 'PLAN_NOT_FOUND'], 'an unknown plan');
  const confirmed = await cli('triage', 'cleanup-confirm', retained.triage_request_id, planned.plan.planId, '--request-id', 'early-4');
  assert.deepEqual([confirmed.code, (confirmed.json as { outcome: string }).outcome], [0, 'accepted']);
  const removed = await transcriptOf(retained.triage_request_id);
  assert.deepEqual([removed.state, removed.code], ['removed', 'EXPLICIT_CLEANUP']);
  const after = await detailOf(retained.triage_request_id);
  assert.deepEqual([after.request.state, after.request.endCode, after.request.details.state], ['failed', 'TRIAGE_ATTEMPTS_EXHAUSTED', 'removed']);
  assert.deepEqual(Object.keys(await w.attemptFiles()), []);
});

test('while a removal of the details is intended and not yet carried out, the transcript and the Verdict text are still read as they are, never reported as gone', async t => {
  const time = investigationClock(Date.now());
  const w = await triageWorld(t, {
    github: { issues: [triageIssue(7)], pulls: {} },
    sources: [source],
    script: [() => conclude()],
    ports: { clock: time.clock },
  });
  await w.start();
  await w.investigated(0);
  await w.poll();
  const concluded = await w.settled(0, 'concluded');
  const id = concluded.triage_request_id;
  const part = async (verdict: boolean) =>
    (await w.control().inspect({ kind: 'triage-transcript', triage_request_id: id, ...(verdict ? { verdict: true } : {}) })) as TriageTranscriptView;
  const session = await part(false);
  const verdict = (await part(true)).text;
  assert.ok(session.text && verdict);
  // The session files cannot be removed: the retention records its intent and the removal fails.
  const sessions = dirname(join(w.root, concluded.attempts![0]!.end!.transcript!));
  await chmod(sessions, 0o500);
  t.after(() => chmod(sessions, 0o700).catch(() => {}));
  time.advance(31 * 86_400_000);
  await w.poll();
  const pending = ((await w.control().inspect({ kind: 'triage', request: id })) as TriageDetailView).request;
  assert.deepEqual([pending.details.state, pending.details.removedAt, events(pending.timeline).at(-1)], ['removing', null, 'details-removal-intended']);
  assert.deepEqual(await part(false), session, 'the session is still there and is still read');
  assert.deepEqual([(await part(true)).state, (await part(true)).text], ['complete', verdict], 'the Verdict text is still stored and is still read');
  // Once the removal is carried out, both are reported as expired.
  await chmod(sessions, 0o700);
  time.advance(86_400_000);
  await w.poll();
  assert.deepEqual([(await part(false)).state, (await part(true)).state, (await part(true)).text], ['expired', 'expired', null]);
});

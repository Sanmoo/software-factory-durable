import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  resolveTriageRequest,
  triageCapacity,
  triageCleanupPlan,
  triageHeld,
  triageAttemptUsage,
  triageAttemptView,
  triageDetail,
  triageDetailProtections,
  triageDetailsView,
  triageRequestImpediments,
  triageStatus,
  triageSummary,
  triageUsageTotal,
  type TriageViewFacts,
} from '../../src/control/rules/triage-operator.js';
import { triageRequestStates, type TriageRequestState } from '../../src/control/rules/triage.js';
import type { TriageAttempt, TriageRequest, TriageSourcePollView } from '../../src/control/types.js';

// The operator views as pure rules over the request records.
const at = '2026-03-01T10:00:00.000Z';
const day = 86_400_000;
const calendar = { ms: (instant: string) => Date.parse(instant), instant: (ms: number) => new Date(ms).toISOString() };
const facts: TriageViewFacts = { budget: { investigationMs: 15 * 60_000, attempts: 2 }, now: Date.parse(at) + 60_000, retentionDays: 30, queue: [], calendar };
const terminal: readonly TriageRequestState[] = ['concluded', 'abandoned', 'failed'];
function attempt(ordinal: number, end: Partial<NonNullable<TriageAttempt['end']>> | null = {}): TriageAttempt {
  return {
    attempt: `t1-${ordinal}-0a1b2c3d`,
    ordinal,
    startedAt: at,
    environment: { attempt: `t1-${ordinal}-0a1b2c3d`, unit: 'u', hostBoot: 'b' } as TriageAttempt['environment'],
    skillPack: { id: 'factory-skills-v13', version: '13', manifestSha256: 'f'.repeat(64) },
    clones: [],
    end: end && {
      at,
      code: 'TRIAGER_ENDED_WITHOUT_VERDICT',
      cessation: { cessationConfirmed: true, evidence: 'unit-inactive' },
      transcript: 'triage/a/x/profile/sessions/s.jsonl',
      spentMs: 120_000,
      ...end,
    },
  };
}
function request(state: TriageRequestState, overrides: Partial<TriageRequest> = {}): TriageRequest {
  return {
    triage_request_id: '0b9c6a52-3d3e-4c8f-9a51-000000000001',
    sequence: 1,
    ordinal: 1,
    previous: [],
    ticket: {
      tracker: 'github',
      repository: 'acme/project',
      repositoryId: 1,
      issueId: 7,
      nodeId: 'n',
      number: 7,
      url: 'https://github.test/acme/project/issues/7',
    },
    source: { tracker: 'github', repository: 'acme/project' },
    state,
    authorization: { label: 'needs-triage', observedAt: at, application: null },
    suspension: state === 'suspended' ? { code: 'TRIAGE_LABEL_CONFLICT', labels: ['wontfix'], since: at } : null,
    end: terminal.includes(state) ? { at, code: state === 'failed' ? 'TRIAGE_ATTEMPTS_EXHAUSTED' : 'VERDICT_PUBLISHED' } : null,
    requestedAt: at,
    timeline: [{ at, event: 'requested' }],
    ...overrides,
  };
}
const retainedStop = { cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' } as NonNullable<TriageAttempt['end']>['cessation'];

test('each of the seven states has its own summary and next step; none is a retry state and none is an Impediment by itself', () => {
  assert.equal(triageRequestStates.length, 7);
  for (const state of triageRequestStates) {
    const summary = triageSummary(request(state), facts);
    assert.deepEqual([summary.state, summary.impediments, summary.ticket], [state, [], 'acme/project#7']);
    assert.ok(summary.nextStep.length > 20, state);
  }
  const queued = triageSummary(request('queued', { attempts: [attempt(1)] }), { ...facts, queue: ['other', '0b9c6a52-3d3e-4c8f-9a51-000000000001'] });
  assert.match(queued.nextStep, /position 2.*new session \(1 attempt\(s\) made, 1 charged/, 'between attempts the request is queued again, with its counter');
  assert.deepEqual(
    [queued.attempts, queued.investigation],
    [
      { made: 1, charged: 1, total: 2 },
      { spentMs: 120_000, remainingMs: 13 * 60_000 },
    ],
  );
  assert.match(triageSummary(request('suspended'), facts).nextStep, /wontfix.*single state label/);
});

test('`failed` tells the operator to remove and reapply the label and is never an Impediment', () => {
  const failed = request('failed', { attempts: [attempt(1), attempt(2)] });
  assert.deepEqual(triageRequestImpediments(failed), []);
  assert.match(triageSummary(failed, facts).nextStep, /TRIAGE_ATTEMPTS_EXHAUSTED.*not an Impediment.*remove and reapply needs-triage/);
  const status = triageStatus([failed], 1, 0, facts);
  assert.deepEqual([status.states.failed, status.intervention], [1, { requests: 0, impediments: [] }]);
});

test('the only Impediments are retained capacity and ambiguous authorship, each with its next step', () => {
  const retained = request('failed', { attempts: [attempt(1, { cessation: retainedStop })] });
  const [capacity] = triageRequestImpediments(retained);
  assert.deepEqual([capacity!.code, capacity!.ref], ['TRIAGE_CAPACITY_RETAINED', 't1-1-0a1b2c3d']);
  const summary = triageSummary(retained, facts);
  assert.deepEqual([summary.capacity, summary.impediments, summary.nextStep], ['retained', ['t1-1-0a1b2c3d'], capacity!.nextStep]);
  const impediment = { ref: 'r-1', code: 'TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS' as const, since: at, effects: [1], nextStep: 'factory triage complete ...' };
  const publishing = request('publishing', { publication: { mode: 'verdict', startedAt: at, impediment, hold: null } });
  assert.deepEqual(
    triageRequestImpediments(publishing).map(item => [item.code, item.ref]),
    [['TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS', 'r-1']],
  );
  // The same record on a request that already left `publishing` is no longer open.
  assert.deepEqual(triageRequestImpediments({ ...publishing, state: 'abandoned' }), []);
  const status = triageStatus([retained, publishing], 2, 3, facts);
  assert.deepEqual([status.capacity, status.intervention.requests, status.held], [{ configured: 2, investigating: 0, retained: 1 }, 1, 3]);
});

test('a Verdict is `recorded` until its comment is confirmed, then a link; an attempt shows names and counts only', () => {
  const verdict = {
    outcome: 'needs-info' as const,
    category: 'bug' as const,
    component: null,
    attempt: 't1-1-0a1b2c3d',
    recordedAt: at,
    textSha256: 'a'.repeat(64),
    textBytes: 90,
  };
  const recorded = request('publishing', { verdict, intended: [{ kind: 'comment', status: 'pending' }] });
  assert.deepEqual(triageSummary(recorded, facts).verdict, { state: 'recorded', link: null });
  const published = request('concluded', { verdict, intended: [{ kind: 'comment', status: 'confirmed', reference: 'https://github.test/c/1' }] });
  assert.deepEqual(triageSummary(published, facts).verdict, { state: 'published', link: 'https://github.test/c/1' });
  const view = triageAttemptView({
    ...attempt(1, { toolCalls: { bash: 3, mcp__logs__search: 2, mcp__logs__tail: 1, mcp__metrics__query: 4 } }),
    mcpProfiles: ['logs-read', 'metrics', 'unused'],
    release: 'r-2026-03',
  });
  assert.deepEqual(view.mcp, { active: ['logs-read', 'metrics', 'unused'], calls: { logs: 3, metrics: 4 } });
  assert.deepEqual(
    [view.release, view.skillPack, view.transcript, view.capacity],
    ['r-2026-03', { id: 'factory-skills-v13', version: '13' }, 'recorded', 'released'],
  );
  const detail = triageDetail(published, [request('failed', { triage_request_id: 'older', ordinal: 0 }), published], facts);
  assert.deepEqual([detail.latest, detail.previous.map(item => item.triage_request_id), detail.later], [true, ['older'], []]);
  const earlier = triageDetail(request('failed', { triage_request_id: 'older', ordinal: 0 }), [published], facts);
  assert.deepEqual([earlier.latest, earlier.later.map(item => item.triage_request_id)], [false, [published.triage_request_id]]);
  assert.ok(!JSON.stringify(detail).includes('textSha256'));
});

test('details are protected while the request is live or has an Impediment, kept for the term after its end, then eligible; a removal is final', () => {
  const now = Date.parse(at);
  const state = (subject: TriageRequest, elapsedDays: number) =>
    triageDetailsView(subject, { now: now + elapsedDays * day, retentionDays: 30, calendar }).state;
  assert.deepEqual(triageDetailProtections(request('publishing')), ['TRIAGE_REQUEST_NOT_TERMINAL']);
  assert.equal(state(request('queued'), 400), 'protected');
  const concluded = request('concluded', { attempts: [attempt(1)] });
  assert.deepEqual([state(concluded, 0), state(concluded, 29.9), state(concluded, 30)], ['retained', 'retained', 'eligible']);
  assert.equal(triageDetailsView(concluded, { now, retentionDays: 30, calendar }).dueAt, '2026-03-31T10:00:00.000Z');
  const impeded = request('failed', { attempts: [attempt(1, { cessation: retainedStop })] });
  assert.deepEqual([state(impeded, 400), triageDetailProtections(impeded)], ['protected', ['TRIAGE_IMPEDIMENT_OPEN']]);
  const running = request('abandoned', { attempts: [attempt(1, null)] });
  assert.deepEqual(triageDetailProtections(running), ['TRIAGE_ATTEMPT_OPEN'], 'abandoned while its attempt still runs');
  const removal = { intendedAt: at, removedAt: at };
  assert.equal(state({ ...concluded, details: { removal: { origin: 'retention', ...removal }, plan: null } }, 31), 'expired');
  assert.equal(state({ ...concluded, details: { removal: { origin: 'explicit', ...removal }, plan: null } }, 1), 'removed');
  assert.equal(state({ ...concluded, details: { removal: { origin: 'explicit', intendedAt: at, removedAt: null }, plan: null } }, 1), 'removing');
});

test('a Ticket reference names the most recent request of the Ticket; an id names that request', () => {
  const older = request('failed', { triage_request_id: '0b9c6a52-3d3e-4c8f-9a51-00000000000a' });
  const newer = request('queued', { triage_request_id: '0b9c6a52-3d3e-4c8f-9a51-00000000000b', ordinal: 2 });
  assert.equal(resolveTriageRequest([older, newer], 'Acme/Project#7'), newer);
  assert.equal(resolveTriageRequest([older, newer], older.triage_request_id), older);
  assert.equal(resolveTriageRequest([older, newer], 'acme/project#8'), undefined);
});

test('the tokens of an attempt that cannot be measured are unavailable, never zero, and a total sums only what was measured', () => {
  const entry = {
    id: 'e',
    provider: 'p',
    model: 'm',
    outcome: 'ok' as const,
    tokens: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 },
    cost: 0.5,
  };
  const measured = triageAttemptUsage('a1', { state: 'read', sessionId: 's', entries: [entry, entry], malformed: 0 });
  assert.deepEqual([measured.measurement, measured.tokens?.total, measured.cost?.total], ['complete', 30, 1]);
  const lost = triageAttemptUsage('a2', { state: 'lost', code: 'TRIAGE_SESSION_ABSENT' });
  assert.deepEqual([lost.measurement, lost.tokens, lost.code], ['unavailable', null, 'TRIAGE_SESSION_ABSENT']);
  const total = triageUsageTotal([measured, lost]);
  assert.deepEqual([total.measurement, total.activities, total.measured, total.tokens?.total], ['partial', 2, 1, 30]);
  assert.equal(triageUsageTotal([]).tokens, null);
});

const later = '2026-03-01T10:05:00.000Z';
const id = '0b9c6a52-3d3e-4c8f-9a51-000000000001';
const verdictRecord = {
  outcome: 'needs-info' as const,
  category: 'bug' as const,
  component: null,
  attempt: 't1-1-0a1b2c3d',
  recordedAt: at,
  textSha256: 'a'.repeat(64),
  textBytes: 90,
};
const nextStep = (subject: TriageRequest, viewFacts: TriageViewFacts = facts) => triageSummary(subject, viewFacts).nextStep;

test('the capacity counts open attempts as investigating and unconfirmed stops as retained, never a confirmed one', () => {
  const requests = [
    request('investigating', { attempts: [attempt(1), attempt(2, null)] }),
    request('failed', { attempts: [attempt(1, { cessation: retainedStop })] }),
  ];
  assert.deepEqual(triageCapacity(requests, 3), { configured: 3, investigating: 1, retained: 1 });
});

test('a summary is exactly what the lists show of one request', () => {
  const open = request('investigating', {
    verdict: verdictRecord,
    attempts: [attempt(1), attempt(2, null)],
    timeline: [
      { at, event: 'requested' },
      { at: later, event: 'started' },
      { at: '2026-03-01T10:06:00.000Z', event: 'started' },
    ] as TriageRequest['timeline'],
  });
  assert.deepEqual(triageSummary(open, facts), {
    triage_request_id: id,
    ticket: 'acme/project#7',
    url: 'https://github.test/acme/project/issues/7',
    ordinal: 1,
    state: 'investigating',
    outcome: 'needs-info',
    endCode: null,
    endedAt: null,
    requestedAt: at,
    lastEventAt: '2026-03-01T10:06:00.000Z',
    attempts: { made: 2, charged: 2, total: 2 },
    waiting: null,
    blocked: null,
    investigation: { spentMs: 180_000, remainingMs: 720_000 },
    capacity: 'investigating',
    verdict: { state: 'recorded', link: null },
    impediments: [],
    nextStep: 'A Triager is investigating; the attempt ends with a recorded Verdict or by its budget. Nothing to do.',
  });
  const ended = triageSummary(request('concluded', { timeline: [], attempts: [attempt(1)] }), { ...facts, budget: null });
  assert.deepEqual(
    [ended.outcome, ended.endCode, ended.endedAt, ended.lastEventAt, ended.attempts, ended.investigation, ended.capacity, ended.verdict],
    [null, 'VERDICT_PUBLISHED', at, at, { made: 1, charged: 1, total: null }, { spentMs: 120_000, remainingMs: null }, 'none', { state: 'none', link: null }],
  );
});

test('the capacity of a request is investigating while an attempt runs, retained while a stop is unconfirmed, none otherwise', () => {
  const capacity = (attempts: TriageAttempt[]) => triageSummary(request('queued', { attempts }), facts).capacity;
  assert.equal(capacity([attempt(1, { cessation: retainedStop }), attempt(2, null)]), 'investigating');
  assert.equal(capacity([attempt(1, { cessation: retainedStop })]), 'retained');
  assert.equal(capacity([attempt(1)]), 'none');
});

test('a Verdict is published only by its own confirmed comment, and none without a recorded Verdict', () => {
  const verdict = (overrides: Partial<TriageRequest>) => triageSummary(request('publishing', overrides), facts).verdict;
  assert.deepEqual(verdict({ intended: [{ kind: 'comment', status: 'confirmed', reference: 'https://github.test/c/1' }] }), { state: 'none', link: null });
  assert.deepEqual(verdict({ verdict: verdictRecord }), { state: 'recorded', link: null });
  assert.deepEqual(
    verdict({
      verdict: verdictRecord,
      intended: [
        { kind: 'add-label', label: 'needs-info', status: 'confirmed', reference: 'event-1' },
        { kind: 'comment', status: 'pending' },
      ],
    }),
    { state: 'recorded', link: null },
  );
});

test('the next step of each state is exactly what the operator reads', () => {
  assert.equal(nextStep(request('queued')), 'In the single queue; it starts when a unit of Triage capacity is free. Nothing to do.');
  assert.equal(
    nextStep(request('queued', { attempts: [attempt(1)], startHold: { code: 'GITHUB_RATE_LIMITED', since: later } }), { ...facts, queue: [id] }),
    'In the single queue (position 1), not started: its Ticket could not be read (GITHUB_RATE_LIMITED, since 2026-03-01T10:05:00.000Z). Nothing is ' +
      'spent, it keeps its place and the read is tried again at every poll, while later requests go on. Its next attempt is a new session ' +
      "(1 attempt(s) made, 1 charged; the balance is kept). If the code persists, check the Ticket and the source's access.",
  );
  const publishing = (hold: { code: string; at: string } | null) =>
    request('publishing', { publication: { mode: 'verdict', startedAt: at, impediment: null, hold } });
  assert.equal(
    nextStep(publishing(null)),
    'The Verdict is recorded; the Factory writes it on the Ticket and confirms each effect by reading it back. Nothing to do.',
  );
  assert.equal(
    nextStep(publishing({ code: 'GITHUB_UNAVAILABLE', at })),
    'The Verdict is recorded; the Factory writes it on the Ticket and confirms each effect by reading it back. The latest pass could not go on ' +
      '(GITHUB_UNAVAILABLE); it is retried at every poll. Nothing to do.',
  );
  const conflict =
    'a person must leave a single state label on the Ticket. Removing only the conflicting label returns this request to the queue ' +
    'with its balance; nothing is written to the Ticket meanwhile.';
  assert.equal(
    nextStep(request('suspended', { suspension: { code: 'TRIAGE_LABEL_CONFLICT', labels: ['wontfix', 'needs-info'], since: at } })),
    `needs-triage sits beside another state label (wontfix, needs-info): ${conflict}`,
  );
  assert.equal(nextStep(request('suspended', { suspension: null })), `needs-triage sits beside another state label (unknown): ${conflict}`);
  const reapply = 'To request another Triage, remove and reapply needs-triage on the Ticket.';
  assert.equal(nextStep(request('concluded')), 'The Verdict is published on the Ticket. Nothing to do.');
  assert.equal(nextStep(request('abandoned', { end: { at, code: 'TICKET_CLOSED' } })), `Ended without applying an outcome (TICKET_CLOSED). ${reapply}`);
  assert.equal(nextStep(request('abandoned', { end: null })), `Ended without applying an outcome (ABANDONED). ${reapply}`);
  assert.equal(
    nextStep(request('failed', { end: null })),
    `Ended without a Verdict (FAILED); nothing was written to the Ticket and this is not an Impediment. ${reapply}`,
  );
});

test('an attempt view is exactly the names, counts and stop of the attempt', () => {
  assert.deepEqual(triageAttemptView({ ...attempt(1, null), skillPack: null }), {
    attempt: 't1-1-0a1b2c3d',
    ordinal: 1,
    startedAt: at,
    endedAt: null,
    code: null,
    charge: null,
    diagnosis: null,
    spentMs: null,
    capacity: 'investigating',
    stop: null,
    attestation: null,
    toolCalls: null,
    transcript: 'not-recorded',
    release: null,
    skillPack: null,
    clones: [],
    mcp: { active: null, calls: {} },
  });
  const attestation = { author: 'local-operator' as const, reason: 'the host was rebuilt', at: later, observed: 'X', request_id: id };
  const retained = triageAttemptView({
    ...attempt(2, {
      cessation: retainedStop,
      cessationObservedAt: later,
      transcript: null,
      toolCalls: { bash: 1, x_mcp__logs__search: 2 },
    }),
    clones: [{ repository: 'acme/project', commit: 'c'.repeat(40), at }],
  });
  assert.deepEqual(
    [retained.spentMs, retained.capacity, retained.stop, retained.attestation, retained.transcript, retained.clones, retained.mcp.calls],
    [
      120_000,
      'retained',
      { confirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED', observedAt: later },
      null,
      'not-recorded',
      [{ repository: 'acme/project', commit: 'c'.repeat(40), at }],
      {},
    ],
  );
  const attested = triageAttemptView(attempt(3, { cessation: retainedStop, attestation }));
  assert.deepEqual(
    [attested.capacity, attested.stop, attested.attestation],
    [
      'released',
      { confirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED', observedAt: at },
      { author: 'local-operator', reason: 'the host was rebuilt', at: later },
    ],
  );
  assert.deepEqual(triageAttemptView(attempt(4)).stop, { confirmed: true, code: 'unit-inactive', observedAt: at });
});

test('details without an end are never due, and a recorded removal and plan are shown as recorded', () => {
  const now = Date.parse(at);
  const view = (subject: TriageRequest) => triageDetailsView(subject, { now, retentionDays: 30, calendar });
  assert.deepEqual(view(request('concluded', { end: null })), { state: 'retained', dueAt: null, protections: [], removedAt: null, plan: null });
  const plan = triageCleanupPlan({ planId: 'p1', request_id: id, at, items: [], id });
  assert.deepEqual(view(request('concluded', { details: { removal: null, plan } })), {
    state: 'retained',
    dueAt: '2026-03-31T10:00:00.000Z',
    protections: [],
    removedAt: null,
    plan,
  });
  assert.equal(view(request('concluded', { details: { removal: { origin: 'explicit', intendedAt: at, removedAt: later }, plan: null } })).removedAt, later);
});

test('the detail of a request carries its records as recorded, and a sibling of the same ordinal is an earlier one', () => {
  const impediment = { ref: 'r-1', code: 'TRIAGE_EFFECT_AUTHORSHIP_AMBIGUOUS' as const, since: at, effects: [1], nextStep: 'factory triage complete ...' };
  const publication = { mode: 'verdict' as const, startedAt: at, impediment, hold: { code: 'GITHUB_UNAVAILABLE', at } };
  const subject = request('publishing', { verdict: verdictRecord, intended: [{ kind: 'comment', status: 'pending' }], publication });
  const sibling = request('failed', { triage_request_id: 'sibling' });
  const detail = triageDetail(subject, [sibling, subject], facts);
  assert.equal(detail.kind, 'triage');
  assert.deepEqual(detail.request.authorization, { label: 'needs-triage', observedAt: at });
  assert.deepEqual(detail.request.verdictRecord, {
    outcome: 'needs-info',
    category: 'bug',
    component: null,
    attempt: 't1-1-0a1b2c3d',
    recordedAt: at,
    textBytes: 90,
  });
  assert.deepEqual(detail.request.effects, [{ kind: 'comment', status: 'pending', index: 0 }]);
  assert.deepEqual(detail.request.publication, { mode: 'verdict', startedAt: at, hold: { code: 'GITHUB_UNAVAILABLE', at } });
  assert.deepEqual([detail.previous.map(item => item.triage_request_id), detail.later, detail.latest], [['sibling'], [], true]);
  assert.deepEqual(detail.impediments, [{ ...impediment, scope: 'triage-request', triage_request_id: id }]);
  assert.deepEqual(detail.limitations, [
    'Metadata only: the Ticket text, tool arguments and results and the Verdict text are never part of this view.',
    'The session transcript and the Verdict text are read only by `factory triage transcript <id>`.',
  ]);
  const bare = triageDetail(request('queued'), [], facts).request;
  assert.deepEqual([bare.verdictRecord, bare.effects, bare.publication], [null, [], null]);
});

test('the held Tickets are exactly the held candidates of every source, with their holds', () => {
  const ticket = request('queued').ticket;
  const source = (candidates: TriageSourcePollView['candidates']): TriageSourcePollView => ({
    source: { tracker: 'github', repository: 'acme/project' },
    needsTriage: 'needs-triage',
    state: 'observed',
    observedAt: at,
    candidates,
  });
  const held = triageHeld([
    source(null),
    source([
      { ticket, observedAt: at, outcome: 'queued', triage_request_id: id },
      {
        ticket,
        observedAt: later,
        outcome: 'held',
        holds: [
          { code: 'TRIAGE_LABEL_CONFLICT', nextStep: 'leave one', labels: ['wontfix'] },
          { code: 'TRIAGE_LABEL_HISTORY_UNAVAILABLE', nextStep: 'wait', observedCode: 'GITHUB_UNAVAILABLE' },
        ],
      },
    ]),
  ]);
  assert.deepEqual(held, [
    {
      ticket: 'acme/project#7',
      observedAt: later,
      holds: [
        { code: 'TRIAGE_LABEL_CONFLICT', nextStep: 'leave one', labels: ['wontfix'] },
        { code: 'TRIAGE_LABEL_HISTORY_UNAVAILABLE', nextStep: 'wait' },
      ],
    },
  ]);
});

test('the Triage status names each open Impediment and tells the operator where to look', () => {
  const retained = request('failed', { attempts: [attempt(1, { cessation: retainedStop }), attempt(2, { cessation: retainedStop })] });
  const status = triageStatus([retained, request('queued', { triage_request_id: 'other' })], 1, 0, facts);
  assert.deepEqual(status.intervention, {
    requests: 1,
    impediments: [
      { ref: 't1-1-0a1b2c3d', code: 'TRIAGE_CAPACITY_RETAINED', triage_request_id: id },
      { ref: 't1-2-0a1b2c3d', code: 'TRIAGE_CAPACITY_RETAINED', triage_request_id: id },
    ],
  });
  assert.equal(status.nextStep, '`factory triages` lists each Impediment with its next step; `factory triage <id>` shows one request.');
  const another = request('failed', { triage_request_id: 'another', attempts: [attempt(3, { cessation: retainedStop })] });
  assert.equal(triageStatus([retained, another], 1, 0, facts).intervention.requests, 2, 'each request with an open Impediment counts once');
  assert.equal(triageStatus([], null, 0, facts).nextStep, '`factory triages` lists the requests; nothing needs the operator.');
});

const usageEntry = (tokens: [number, number, number, number], cost: number | null) => ({
  id: 'e',
  provider: 'p',
  model: 'm',
  outcome: 'ok' as const,
  tokens: { input: tokens[0], output: tokens[1], cacheRead: tokens[2], cacheWrite: tokens[3], total: tokens.reduce((a, b) => a + b, 0) },
  cost,
});
test('the usage of an attempt sums every token kind, prices it only when every entry has a price, and says when entries were unreadable', () => {
  const entries = [usageEntry([10, 5, 3, 2], 0.25), usageEntry([1, 2, 4, 8], 0.5)];
  assert.deepEqual(triageAttemptUsage('a1', { state: 'read', sessionId: 's', entries, malformed: 0 }), {
    attempt: 'a1',
    measurement: 'complete',
    code: null,
    entries: 2,
    tokens: { input: 11, output: 7, cacheRead: 7, cacheWrite: 10, total: 35 },
    cost: { total: 0.75, unit: 'sdk-catalog-estimate', currency: null },
  });
  assert.deepEqual(triageAttemptUsage('a2', { state: 'read', sessionId: 's', entries: [entries[0]!, usageEntry([1, 0, 0, 0], null)], malformed: 1 }), {
    attempt: 'a2',
    measurement: 'partial',
    code: 'USAGE_ENTRIES_UNREADABLE',
    entries: 2,
    tokens: { input: 11, output: 5, cacheRead: 3, cacheWrite: 2, total: 21 },
    cost: null,
  });
  assert.deepEqual(triageAttemptUsage('a3', null), {
    attempt: 'a3',
    measurement: 'unavailable',
    code: 'TRIAGE_DETAILS_NOT_COMPOSED',
    entries: 0,
    tokens: null,
    cost: null,
  });
});

test('a usage total counts measured and unavailable attempts apart', () => {
  const complete = triageAttemptUsage('a1', { state: 'read', sessionId: 's', entries: [usageEntry([1, 1, 0, 0], 0.5)], malformed: 0 });
  const partial = triageAttemptUsage('a2', { state: 'read', sessionId: 's', entries: [usageEntry([1, 1, 0, 0], 0.5)], malformed: 2 });
  const lost = triageAttemptUsage('a3', { state: 'lost', code: 'TRIAGE_SESSION_ABSENT' });
  const total = triageUsageTotal([complete, partial, lost]);
  assert.deepEqual([total.activities, total.measured, total.unavailable], [3, 2, 1]);
  assert.deepEqual(triageUsageTotal([complete]).measurement, 'complete');
});

test('a cleanup plan lists what goes, what stays, and the exact command that confirms it', () => {
  const kept = ['the request record, its timeline and codes', 'the attempts and their counts', 'the link of the published Verdict'];
  const items = [{ kind: 'verdict-text' as const, bytes: 90 }];
  assert.deepEqual(triageCleanupPlan({ planId: 'p1', request_id: 'r1', at, items, id: 'acme/project#7' }), {
    planId: 'p1',
    request_id: 'r1',
    createdAt: at,
    state: 'planned',
    items,
    kept,
    nextStep: 'Nothing was removed. To remove these details for good: factory triage cleanup-confirm acme/project#7 p1',
  });
  assert.equal(
    triageCleanupPlan({ planId: 'p2', request_id: 'r1', at, items: [], id: 'r1' }).nextStep,
    'Nothing to remove: no transcript and no Verdict text are kept for this request.',
  );
});

test('a blocked request is shown as blocked, with the cause, the balance and the command, outside the queue that starts and apart from any wait or Impediment', () => {
  const block = { code: 'WORKER_MODEL_NOT_FOUND', since: at, attempt: 't1-1-0a1b2c3d', credential: 'credentials/triager.json' };
  const blocked = request('queued', {
    block,
    attempts: [attempt(1, { code: 'WORKER_MODEL_NOT_FOUND', charge: 'exempt' })],
    limits: { attempts: 2, investigationMs: 15 * 60_000 },
  });
  const hold = { credential: 'credentials/triager.json', code: 'WORKER_HARNESS_QUOTA_LIMIT', reason: 'quota' as const, notBefore: at, exhausted: true };
  const shown = triageSummary(blocked, { ...facts, hold, queue: [] });
  assert.deepEqual([shown.blocked, shown.waiting, shown.attempts, shown.impediments], [block, null, { made: 1, charged: 0, total: 2 }, []]);
  assert.match(
    shown.nextStep,
    /blocked, not started.*does not know the model.*`factory triage resume 0b9c6a52-3d3e-4c8f-9a51-000000000001`.*alone does not release it/,
  );
  assert.match(shown.nextStep, /1 attempt\(s\) made, 0 charged/);
  assert.equal(
    triageSummary({ ...blocked, state: 'abandoned', end: { at, code: 'CANCELLED_BY_OPERATOR' } }, facts).blocked,
    null,
    'an ended request is blocked no more',
  );
  const status = triageStatus([blocked, request('queued', { triage_request_id: 'other', sequence: 2 })], 1, 0, { ...facts, hold: null });
  assert.deepEqual(
    [status.queued, status.blocked, status.investigations.map(row => [row.id, row.blocked?.code ?? null])],
    [
      2,
      1,
      [
        [blocked.triage_request_id, block.code],
        ['other', null],
      ],
    ],
  );
  assert.match(status.nextStep, /1 request\(s\) blocked.*`factory triage resume <id>`/);
  assert.equal(triageStatus([], null, 0, facts).blocked, 0);
});

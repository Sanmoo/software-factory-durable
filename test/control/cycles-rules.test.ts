import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  authorizationChange,
  authorizationFacts,
  cancelDecision,
  confirmedWithdrawal,
  cycleImpediments,
  jiraAuthorizationFacts,
  newCycleDecision,
  reopenDecision,
  resumeDecision,
  settleCancellation,
} from '../../src/control/rules/cycles.js';
import type { ExecutionView, WorkView } from '../../src/control/types.js';
import { ticket } from './doubles.js';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';

// Ticket 25 pure rules: the variations of withdrawal/restoration, cancellation, resume, reopen and new cycles (flows cover one per mechanism).
const at = '2026-11-15T12:00:00.000Z';
const authorization = {
  state: 'authorized',
  source: 'github-rest',
  observedAt: at,
  basis: { repositoryConfigured: true, issueState: 'open', label: { id: 55, name: 'ready-for-agent' } },
  publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
  tracking: '',
} as WorkView['authorization'];
const execution = (state: ExecutionView['state'], held: boolean) => ({ executionId: 'e', state, slot: { held } }) as ExecutionView;
const work = (overrides: Partial<WorkView> = {}) =>
  ({
    result: 'open',
    impediments: [],
    execution: null,
    previousExecutions: [],
    cancellation: null,
    closure: null,
    delivery: null,
    publication: null,
    authorization,
    queue: { category: 'normal', sequence: 1, pending: true },
    pendingRecovery: null,
    ...overrides,
  }) as unknown as WorkView;
const observed = (state: 'open' | 'closed', labels: string[], extra: { pullRequest?: boolean; number?: number } = {}) => ({
  kind: 'observed' as const,
  ticket: { ...ticket(3), number: extra.number ?? 3 },
  state,
  labels: labels.map((name, id) => ({ id, name })),
  pullRequest: extra.pullRequest ?? false,
});

test('authorization facts: only a confirmed closure or label absence withdraws; an unavailable read or unknown repository concludes nothing', () => {
  const facts = (f: Parameters<typeof authorizationFacts>[0]['facts'], label: string | undefined = 'ready-for-agent') =>
    authorizationFacts({ configuredLabel: label, ticket: ticket(3), facts: f });
  assert.deepEqual(facts(observed('open', ['Ready-For-Agent'])), { kind: 'authorized' });
  assert.deepEqual(facts(observed('closed', ['ready-for-agent'])), { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN'] });
  assert.deepEqual(facts(observed('open', [])), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] });
  assert.deepEqual(
    facts(observed('closed', [], { pullRequest: true })),
    { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN', 'LABEL_NOT_PRESENT'] },
    'only the confirmed codes are kept',
  );
  // Review MED: anything but a confirmed closure or label absence is transient: nothing durable changes.
  assert.deepEqual(facts(observed('open', ['ready-for-agent'], { number: 4 })), { kind: 'unknown', code: 'TICKET_IDENTITY_MISMATCH' });
  assert.deepEqual(facts(observed('open', ['ready-for-agent'], { pullRequest: true })), { kind: 'unknown', code: 'TICKET_IS_PULL_REQUEST' });
  assert.deepEqual(facts({ kind: 'unavailable', code: 'GITHUB_RATE_LIMITED', nextStep: '' }), { kind: 'unknown', code: 'GITHUB_RATE_LIMITED' });
  assert.deepEqual(authorizationFacts({ configuredLabel: undefined, ticket: ticket(3), facts: observed('open', []) }), {
    kind: 'unknown',
    code: 'REPOSITORY_NOT_CONFIGURED',
  });
});

test('authorization change: withdrawal once; restoration only observed (once); resume/new-cycle confirmations need an authorized read; other impediments untouched', () => {
  const withdrawn = authorizationChange(
    work({ impediments: [{ code: 'QUESTION_PENDING', scope: 'work', owner: 'developer', nextStep: '' }] }),
    { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] },
    at,
  );
  assert.deepEqual(
    [withdrawn.add.map(item => item.code), withdrawn.remove, withdrawn.events.map(item => item.event), withdrawn.state],
    [['AUTHORIZATION_WITHDRAWN'], [], ['authorization-withdrawn'], 'withdrawn'],
  );
  const suspended = work({
    impediments: [{ code: 'AUTHORIZATION_WITHDRAWN', scope: 'work', owner: 'developer', nextStep: '' }],
    authorization: { ...authorization, withdrawal: { observedAt: at, codes: ['X'], restoredObservedAt: null } },
  });
  assert.deepEqual(authorizationChange(suspended, { kind: 'withdrawn', codes: ['X'] }, at).add, [], 'repeated withdrawal adds nothing');
  const restored = authorizationChange(suspended, { kind: 'authorized' }, at);
  assert.deepEqual(
    [restored.add, restored.remove, restored.events.map(item => item.event), restored.withdrawal?.restoredObservedAt],
    [[], [], ['authorization-restored-observed'], at],
  );
  const again = authorizationChange(
    work({ ...suspended, authorization: { ...authorization, withdrawal: { observedAt: at, codes: ['X'], restoredObservedAt: at } } }),
    { kind: 'authorized' },
    at,
  );
  assert.deepEqual(again.events, [], 'restoration observed once');
  const pending = work({
    impediments: [
      { code: 'AUTHORIZATION_RESUME_PENDING', scope: 'work', owner: 'none', nextStep: '' },
      { code: 'AUTHORIZATION_NOT_CONFIRMED', scope: 'work', owner: 'none', nextStep: '' },
    ],
  });
  assert.deepEqual(authorizationChange(pending, { kind: 'authorized' }, at).remove, ['AUTHORIZATION_RESUME_PENDING', 'AUTHORIZATION_NOT_CONFIRMED']);
  const refused = authorizationChange(pending, { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN'] }, at);
  assert.deepEqual(
    [refused.remove, refused.add.map(item => item.code), refused.events.map(item => item.event)],
    [['AUTHORIZATION_RESUME_PENDING', 'AUTHORIZATION_NOT_CONFIRMED'], ['AUTHORIZATION_WITHDRAWN'], ['resume-not-confirmed', 'authorization-withdrawn']],
  );
});

test('cancel / resume / reopen decisions never revive a cancelled or delivered cycle; resume during an activity informs it', () => {
  assert.deepEqual(cancelDecision(null, false), { kind: 'refuse', code: 'WORK_NOT_FOUND' });
  assert.deepEqual(cancelDecision(work(), false), { kind: 'refuse', code: 'WORK_NOT_CURRENT' });
  assert.deepEqual(cancelDecision(work({ result: 'delivered' }), true), { kind: 'refuse', code: 'WORK_DELIVERED' });
  assert.deepEqual(cancelDecision(work({ result: 'cancelled' }), true), { kind: 'already' });
  assert.deepEqual(cancelDecision(work({ result: 'closed-unmerged' }), true), { kind: 'accept' }, 'abandoning a closed cycle is a cancel');
  assert.deepEqual(resumeDecision(work({ result: 'cancelled' }), true), { kind: 'refuse', code: 'WORK_CANCELLED' });
  assert.deepEqual(resumeDecision(work({ result: 'delivered' }), true), { kind: 'refuse', code: 'WORK_DELIVERED' });
  assert.deepEqual(resumeDecision(work(), true), { kind: 'refuse', code: 'NOTHING_TO_RESUME' });
  assert.deepEqual(resumeDecision(work({ execution: execution('started', true) }), true), { kind: 'already', code: 'EXECUTION_ACTIVE' });
  assert.deepEqual(
    resumeDecision(
      work({
        impediments: [
          { code: 'AUTHORIZATION_WITHDRAWN', scope: 'work', owner: 'developer', nextStep: '' },
          { code: 'EXECUTION_TIMEOUT', scope: 'work', owner: 'developer', nextStep: '' },
        ],
      }),
      true,
    ),
    { kind: 'accept', remove: ['AUTHORIZATION_WITHDRAWN'] },
  );
  assert.deepEqual(reopenDecision(work(), true, true), { kind: 'refuse', code: 'PULL_REQUEST_NOT_CLOSED_UNMERGED' });
  assert.deepEqual(reopenDecision(work({ result: 'closed-unmerged', closure: { observedAt: at, pullRequest: 1, reopen: null, nextStep: '' } }), true, false), {
    kind: 'refuse',
    code: 'OWN_PULL_REQUEST_UNKNOWN',
  });
  assert.deepEqual(
    reopenDecision(
      work({
        result: 'closed-unmerged',
        closure: {
          observedAt: at,
          pullRequest: 1,
          nextStep: '',
          reopen: { effectId: 'x', request_id: 'r', intendedAt: at, state: 'attempted', sendingAt: at, attempt: null, observation: null, settledAt: null },
        },
      }),
      true,
      true,
    ),
    { kind: 'already', code: 'REOPEN_PENDING' },
  );
});

test('settleCancellation: ceased only when no own Execution occupies anything; always drops queue work and pending recovery', () => {
  const stopping = () => ({ request_id: 'c', requestedAt: at, state: 'stopping' as const, ceasedAt: null, executionId: 'e', nextStep: '' });
  const held = work({ cancellation: stopping(), execution: execution('ended', true), pendingRecovery: { reason: 'x', requestedAt: at } });
  assert.equal(settleCancellation(held, at), false);
  assert.deepEqual([held.cancellation?.state, held.queue.pending, held.pendingRecovery], ['stopping', false, null]);
  const released = work({ cancellation: stopping(), execution: execution('ended', false), previousExecutions: [execution('released', false)] });
  assert.equal(settleCancellation(released, at), true);
  assert.deepEqual([released.cancellation?.state, released.cancellation?.ceasedAt], ['ceased', at]);
  assert.equal(settleCancellation(work(), at), false, 'no cancellation: unchanged');
});

test('new cycle decision: only after delivery or a ceased cancellation; unreconciled publication and a possibly open own PR need attention', () => {
  const cancelled = (overrides: Partial<WorkView> = {}) =>
    work({
      result: 'cancelled',
      cancellation: { request_id: 'c', requestedAt: at, state: 'ceased', ceasedAt: at, executionId: null, nextStep: '' },
      ...overrides,
    });
  const decide = (
    w: WorkView | null,
    keep = false,
    own = false,
    authorization: Parameters<typeof newCycleDecision>[1]['authorization'] = { kind: 'authorized' },
  ) => newCycleDecision(w, { keepPredecessorPullRequest: keep, ownPullRequest: own, authorization });
  assert.deepEqual(decide(null), { kind: 'refuse', code: 'TICKET_NOT_KNOWN' });
  assert.deepEqual(decide(work()), { kind: 'refuse', code: 'CYCLE_STILL_CURRENT' });
  assert.deepEqual(decide(work({ result: 'closed-unmerged' })), { kind: 'refuse', code: 'CYCLE_STILL_CURRENT' });
  assert.deepEqual(decide(work({ result: 'delivered', execution: execution('ended', true) })), { kind: 'refuse', code: 'PREDECESSOR_CESSATION_UNCONFIRMED' });
  assert.deepEqual(decide(work({ result: 'delivered', execution: execution('ended', false) }), false, true), { kind: 'accept' }, 'delivered: its PR is merged');
  assert.deepEqual(
    decide(cancelled({ cancellation: { request_id: 'c', requestedAt: at, state: 'stopping', ceasedAt: null, executionId: 'e', nextStep: '' } })),
    { kind: 'refuse', code: 'PREDECESSOR_CESSATION_UNCONFIRMED' },
  );
  assert.deepEqual(decide(cancelled({ publication: { state: 'awaiting-discovery' } as NonNullable<WorkView['publication']> })), {
    kind: 'refuse',
    code: 'PREDECESSOR_PUBLICATION_NOT_RECONCILED',
  });
  assert.deepEqual(decide(cancelled(), false, true), { kind: 'refuse', code: 'PREDECESSOR_PULL_REQUEST_OPEN' });
  assert.deepEqual(decide(cancelled(), true, true), { kind: 'accept' });
  assert.deepEqual(
    decide(cancelled({ delivery: { observations: [{ outcome: 'closed-unmerged' }] } as unknown as NonNullable<WorkView['delivery']> }), false, true),
    { kind: 'accept' },
    'own PR observed closed',
  );
  assert.deepEqual(decide(cancelled(), false, false), { kind: 'accept' });
  assert.deepEqual(decide(cancelled(), false, false, { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] }), { kind: 'refuse', code: 'TICKET_NOT_AUTHORIZED' });
  assert.deepEqual(decide(cancelled(), false, false, { kind: 'unknown', code: 'GITHUB_RATE_LIMITED' }), {
    kind: 'refuse',
    code: 'AUTHORIZATION_READ_UNAVAILABLE',
  });
  assert.deepEqual(decide(work(), false, false, { kind: 'withdrawn', codes: ['X'] }), { kind: 'refuse', code: 'CYCLE_STILL_CURRENT' }, 'cycle rules first');
});

test('Jira ticket 04: a Jira Work is authorized by its ORIGIN source label; only a complete read without it withdraws', () => {
  const source = { projectId: '10010', label: 'factory-ready' };
  const observed = (labels: string[], projectId = '10010') => ({ kind: 'observed' as const, projectId, labels });
  assert.deepEqual(jiraAuthorizationFacts({ source, observation: observed(['factory-ready', 'x']) }), { kind: 'authorized' });
  assert.deepEqual(jiraAuthorizationFacts({ source, observation: observed(['x']) }), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] });
  // Labels are case-sensitive in Jira; another project, an unconfigured source or a failed read conclude nothing.
  assert.deepEqual(jiraAuthorizationFacts({ source, observation: observed(['Factory-Ready']) }), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] });
  assert.deepEqual(jiraAuthorizationFacts({ source, observation: observed(['factory-ready'], '20020') }), { kind: 'unknown', code: 'JIRA_PROJECT_CHANGED' });
  assert.deepEqual(jiraAuthorizationFacts({ source: undefined, observation: observed(['factory-ready']) }), {
    kind: 'unknown',
    code: 'JIRA_SOURCE_NOT_CONFIGURED',
  });
  assert.deepEqual(jiraAuthorizationFacts({ source, observation: { kind: 'unavailable', code: 'JIRA_TIMEOUT' } }), { kind: 'unknown', code: 'JIRA_TIMEOUT' });
});

const impediment = (code: string, since?: string) => ({
  code,
  scope: 'work' as const,
  owner: impedimentOwner(code),
  nextStep: '',
  ...(since ? { since } : {}),
});

test('the cycle impediment codes are the ones the operator sees', () => {
  assert.deepEqual(cycleImpediments, {
    withdrawn: 'AUTHORIZATION_WITHDRAWN',
    resumePending: 'AUTHORIZATION_RESUME_PENDING',
    notConfirmed: 'AUTHORIZATION_NOT_CONFIRMED',
    cancelled: 'WORK_CANCELLED',
    closedUnmerged: 'PULL_REQUEST_CLOSED_UNMERGED',
    resumeRequired: 'RESUME_REQUIRED',
  });
  assert.deepEqual(confirmedWithdrawal([]), { kind: 'unknown', code: 'AUTHORIZATION_UNKNOWN' });
});

test('a withdrawal records its codes, its instruction and the withdrawal, and drops only a pending resume as not confirmed', () => {
  const change = authorizationChange(
    work({ impediments: [impediment('AUTHORIZATION_NOT_CONFIRMED')] }),
    {
      kind: 'withdrawn',
      codes: ['TICKET_NOT_OPEN', 'LABEL_NOT_PRESENT'],
    },
    at,
  );
  assert.deepEqual(change, {
    add: [
      {
        code: 'AUTHORIZATION_WITHDRAWN',
        scope: 'work',
        owner: 'developer',
        since: at,
        nextStep:
          'The Ticket no longer authorizes work (TICKET_NOT_OPEN, LABEL_NOT_PRESENT). No new activation starts; an activity already running may ' +
          'conclude/publish. Restoring the label or reopening the issue is NOT enough: `factory resume <work>` is required, and the current ' +
          'authorization is re-read before anything starts.',
      },
    ],
    remove: ['AUTHORIZATION_NOT_CONFIRMED'],
    events: [{ event: 'authorization-withdrawn', detail: 'TICKET_NOT_OPEN,LABEL_NOT_PRESENT' }],
    withdrawal: { observedAt: at, codes: ['TICKET_NOT_OPEN', 'LABEL_NOT_PRESENT'], restoredObservedAt: null },
    state: 'withdrawn',
  });
  const refused = authorizationChange(work({ impediments: [impediment('AUTHORIZATION_RESUME_PENDING')] }), { kind: 'withdrawn', codes: ['A', 'B'] }, at);
  assert.deepEqual(refused.events[0], { event: 'resume-not-confirmed', detail: 'A,B' });
});

test('a repeated withdrawal forgets an observed restoration, and keeps a withdrawal never restored as it was', () => {
  const earlier = '2026-11-15T11:00:00.000Z';
  const suspended = (withdrawal: NonNullable<WorkView['authorization']['withdrawal']> | null) =>
    work({ impediments: [impediment('AUTHORIZATION_WITHDRAWN')], authorization: { ...authorization, withdrawal } });
  const restored = { observedAt: earlier, codes: ['X'], restoredObservedAt: earlier };
  assert.deepEqual(authorizationChange(suspended(restored), { kind: 'withdrawn', codes: ['X'] }, at), {
    add: [],
    remove: [],
    events: [],
    withdrawal: { observedAt: earlier, codes: ['X'], restoredObservedAt: null },
    state: 'withdrawn',
  });
  const kept = { observedAt: earlier, codes: ['X'], restoredObservedAt: null };
  assert.equal(authorizationChange(suspended(kept), { kind: 'withdrawn', codes: ['X'] }, at).withdrawal, kept);
  assert.equal(authorizationChange(suspended(null), { kind: 'withdrawn', codes: ['X'] }, at).withdrawal, null);
  assert.deepEqual(authorizationChange(suspended(null), { kind: 'authorized' }, at), {
    add: [],
    remove: [],
    events: [{ event: 'authorization-restored-observed', detail: 'label present and issue open; suspension kept until `factory resume`' }],
    withdrawal: { observedAt: at, codes: [], restoredObservedAt: at },
    state: 'withdrawn',
  });
});

test('only an authorized read begun after the resume confirms it; each confirmation clears the recorded withdrawal', () => {
  const resumedAt = '2026-11-15T11:00:00.000Z';
  const withdrawal = { observedAt: resumedAt, codes: ['X'], restoredObservedAt: resumedAt };
  const pending = (since?: string, extra: ReturnType<typeof impediment>[] = []) =>
    work({
      impediments: [impediment('QUESTION_PENDING'), impediment('AUTHORIZATION_RESUME_PENDING', since), ...extra],
      authorization: { ...authorization, withdrawal },
    });
  assert.deepEqual(authorizationChange(pending(resumedAt), { kind: 'authorized' }, at, '2026-11-15T11:00:00.001Z'), {
    add: [],
    remove: ['AUTHORIZATION_RESUME_PENDING'],
    events: [{ event: 'resume-confirmed', detail: 'authorized' }],
    withdrawal: null,
    state: 'authorized',
  });
  for (const started of [resumedAt, '2026-11-15T10:59:59.999Z'])
    assert.deepEqual(authorizationChange(pending(resumedAt), { kind: 'authorized' }, at, started), {
      add: [],
      remove: [],
      events: [],
      withdrawal,
      state: 'authorized',
    });
  assert.deepEqual(authorizationChange(pending(), { kind: 'authorized' }, at).events, [{ event: 'resume-confirmed', detail: 'authorized' }]);
  const notConfirmed = work({
    impediments: [impediment('QUESTION_PENDING'), impediment('AUTHORIZATION_NOT_CONFIRMED')],
    authorization: { ...authorization, withdrawal },
  });
  assert.deepEqual(authorizationChange(notConfirmed, { kind: 'authorized' }, at), {
    add: [],
    remove: ['AUTHORIZATION_NOT_CONFIRMED'],
    events: [{ event: 'authorization-confirmed', detail: 'authorized' }],
    withdrawal: null,
    state: 'authorized',
  });
  assert.deepEqual(
    authorizationChange(work({ impediments: [impediment('QUESTION_PENDING')], authorization: { ...authorization, withdrawal } }), { kind: 'authorized' }, at),
    { add: [], remove: [], events: [], withdrawal, state: 'authorized' },
  );
});

test('a cancellation ceases only once, only when no own Execution, current or previous, still occupies anything', () => {
  const stopping = () => ({ request_id: 'c', requestedAt: at, state: 'stopping' as const, ceasedAt: null, executionId: 'e', nextStep: '' });
  const ceased = work({ cancellation: { ...stopping(), state: 'ceased', ceasedAt: 'before' } });
  assert.equal(settleCancellation(ceased, at), false);
  assert.equal(ceased.cancellation?.ceasedAt, 'before');
  const previous = work({ cancellation: stopping(), previousExecutions: [execution('ended', true), execution('released', false)] });
  assert.equal(settleCancellation(previous, at), false);
  const reserved = work({ cancellation: stopping(), execution: execution('reserved', false) });
  assert.equal(settleCancellation(reserved, at), false);
  const legacy = work({ cancellation: stopping(), previousExecutions: undefined as unknown as ExecutionView[] });
  assert.equal(settleCancellation(legacy, at), true);
  assert.deepEqual(legacy.cancellation, {
    ...stopping(),
    state: 'ceased',
    ceasedAt: at,
    nextStep:
      'Cancelled and every own activity ceased (artifacts, branch and pull request preserved). `factory new <owner/repo#number>` may start ' +
      'another cycle; a confirmed merge of the own PR would still be recorded as delivery.',
  });
});

test('resume names why it refuses, lifts a reopen suspension, and waits for a pending authorization read', () => {
  assert.deepEqual(resumeDecision(null, true), { kind: 'refuse', code: 'WORK_NOT_FOUND' });
  assert.deepEqual(resumeDecision(work(), false), { kind: 'refuse', code: 'WORK_NOT_CURRENT' });
  assert.deepEqual(resumeDecision(work({ result: 'closed-unmerged' }), true), { kind: 'refuse', code: 'PULL_REQUEST_CLOSED_REOPEN_REQUIRED' });
  assert.deepEqual(resumeDecision(work({ impediments: [impediment('RESUME_REQUIRED')] }), true), { kind: 'accept', remove: ['RESUME_REQUIRED'] });
  assert.deepEqual(resumeDecision(work({ impediments: [impediment('AUTHORIZATION_RESUME_PENDING')] }), true), {
    kind: 'already',
    code: 'RESUME_PENDING_AUTHORIZATION_READ',
  });
});

test('reopen names why it refuses, and is accepted again once an earlier reopen settled', () => {
  const closure = (state: 'intended' | 'attempted' | 'confirmed' | 'not-applied' | null) => ({
    observedAt: at,
    pullRequest: 1,
    nextStep: '',
    reopen: state && { effectId: 'x', request_id: 'r', intendedAt: at, state, sendingAt: null, attempt: null, observation: null, settledAt: null },
  });
  assert.deepEqual(reopenDecision(null, true, true), { kind: 'refuse', code: 'WORK_NOT_FOUND' });
  assert.deepEqual(reopenDecision(work({ result: 'closed-unmerged', closure: closure(null) }), false, true), { kind: 'refuse', code: 'WORK_NOT_CURRENT' });
  assert.deepEqual(reopenDecision(work({ result: 'delivered' }), true, true), { kind: 'refuse', code: 'WORK_DELIVERED' });
  assert.deepEqual(reopenDecision(work({ result: 'cancelled' }), true, true), { kind: 'refuse', code: 'WORK_CANCELLED' });
  const closed = (state: Parameters<typeof closure>[0]) => reopenDecision(work({ result: 'closed-unmerged', closure: closure(state) }), true, true);
  assert.deepEqual(closed('intended'), { kind: 'already', code: 'REOPEN_PENDING' });
  for (const state of [null, 'confirmed', 'not-applied'] as const) assert.deepEqual(closed(state), { kind: 'accept' }, String(state));
});

test('a new cycle waits for a cancellation without its record, a requested publication and an own PR never observed', () => {
  const decide = (predecessor: WorkView, own = false) =>
    newCycleDecision(predecessor, { keepPredecessorPullRequest: false, ownPullRequest: own, authorization: { kind: 'authorized' } });
  const ceased = { request_id: 'c', requestedAt: at, state: 'ceased' as const, ceasedAt: at, executionId: null, nextStep: '' };
  assert.deepEqual(decide(work({ result: 'cancelled' })), { kind: 'refuse', code: 'PREDECESSOR_CESSATION_UNCONFIRMED' });
  assert.deepEqual(decide(work({ result: 'cancelled', cancellation: ceased, publication: { state: 'requested' } as NonNullable<WorkView['publication']> })), {
    kind: 'refuse',
    code: 'PREDECESSOR_PUBLICATION_NOT_RECONCILED',
  });
  assert.deepEqual(
    decide(work({ result: 'cancelled', cancellation: ceased, delivery: { observations: [] } as unknown as NonNullable<WorkView['delivery']> }), true),
    {
      kind: 'refuse',
      code: 'PREDECESSOR_PULL_REQUEST_OPEN',
    },
  );
});

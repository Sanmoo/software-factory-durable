import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  admissionLabel,
  recordedAdmissionLabel,
  authorizationChange,
  authorizationFacts,
  cancelDecision,
  closureWithdrawal,
  confirmedWithdrawal,
  cycleImpediments,
  jiraAuthorizationFacts,
  newCycleDecision,
  relabelCycleDecision,
  reopenDecision,
  reopenResume,
  resumeDecision,
  settleCancellation,
} from '../../src/control/rules/cycles.js';
import type { ExecutionView, WorkView } from '../../src/control/types.js';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';

// A Ticket of the doubles' repository (the doubles themselves reach the adapter module, which performs I/O).
const ticket = (number: number) => ({
  tracker: 'github' as const,
  repository: 'acme/project',
  repositoryId: 3,
  issueId: 7000 + number,
  nodeId: `I_node${number}`,
  number,
  url: `https://github.com/acme/project/issues/${number}`,
});

// Pure cycle rules: the variations of the authorization reads, cancellation, resume, reopen and new cycles (flows cover one per mechanism).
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
const impediment = (code: string) => ({ code, scope: 'work' as const, owner: impedimentOwner(code), nextStep: '' });
const observed = (state: 'open' | 'closed', labels: string[], extra: { pullRequest?: boolean; number?: number; subIssues?: number | null } = {}) => ({
  kind: 'observed' as const,
  ticket: { ...ticket(3), number: extra.number ?? 3 },
  state,
  labels: labels.map((name, id) => ({ id, name })),
  pullRequest: extra.pullRequest ?? false,
  subIssues: extra.subIssues === undefined ? 0 : extra.subIssues,
});

test('authorization facts: only a confirmed closure or label absence withdraws; an unavailable read or unknown repository concludes nothing', () => {
  const facts = (f: Parameters<typeof authorizationFacts>[0]['facts'], label: string | undefined = 'ready-for-agent') =>
    authorizationFacts({ label, ticket: ticket(3), facts: f });
  assert.deepEqual(
    facts(observed('open', ['Ready-For-Agent'])),
    { kind: 'authorized', label: { id: 0, name: 'Ready-For-Agent' } },
    'the label the Ticket carries',
  );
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
  assert.deepEqual(authorizationFacts({ label: undefined, ticket: ticket(3), facts: observed('open', []) }), {
    kind: 'unknown',
    code: 'REPOSITORY_NOT_CONFIGURED',
  });
});

test('an open Work follows the label of its admission, and the configured one only when its record carries no admission label', () => {
  assert.equal(admissionLabel(work(), 'factory:ready-for-agent'), 'ready-for-agent', 'a label the definition gives now is for new admissions only');
  const jira = {
    ...work(),
    authorization: {
      ...authorization,
      source: 'jira-rest',
      basis: {
        sourceConfigured: true,
        siteId: 'site-1',
        projectId: '10010',
        label: { name: 'factory-ready' },
        route: { componentIds: [], repository: 'acme/project' },
      },
    } as WorkView['authorization'],
  };
  assert.equal(admissionLabel(jira, 'factory:ready-for-agent'), 'factory-ready');
  assert.equal(recordedAdmissionLabel(jira), 'factory-ready');
  assert.equal(recordedAdmissionLabel(work()), 'ready-for-agent');
  // A record storage may hold without the admission label: the type does not expect it, and the rule tolerates it.
  const legacy = { ...work(), authorization: { ...authorization, basis: { repositoryConfigured: true, issueState: 'open' } } as WorkView['authorization'] };
  assert.equal(recordedAdmissionLabel(legacy), null);
  assert.equal(admissionLabel(legacy, 'factory:ready-for-agent'), 'factory:ready-for-agent', 'a record without the admission label keeps the configured one');
  assert.equal(admissionLabel(legacy, undefined), undefined);
});

test('a complete read that finds sub-issues on the Ticket withdraws its authorization; sub-issues that could not be read conclude nothing', () => {
  const facts = (subIssues: number | null) =>
    authorizationFacts({ label: 'ready-for-agent', ticket: ticket(3), facts: observed('open', ['ready-for-agent'], { subIssues }) });
  assert.deepEqual(facts(1), { kind: 'withdrawn', codes: ['TICKET_HAS_SUB_ISSUES'] });
  assert.deepEqual(facts(null), { kind: 'unknown', code: 'SUB_ISSUES_UNKNOWN' });
  assert.deepEqual(facts(0), { kind: 'authorized', label: { id: 0, name: 'ready-for-agent' } });
});

test('two complete reads in a row without authorization cancel the Work; a read with the label starts the count over', () => {
  const later = '2026-11-15T12:01:00.000Z';
  const first = authorizationChange(work({ impediments: [impediment('QUESTION_PENDING')] }), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] }, at);
  assert.deepEqual(first, {
    remove: [],
    events: [{ event: 'authorization-withdrawn', detail: 'LABEL_NOT_PRESENT:read 1' }],
    withdrawal: { observedAt: at, codes: ['LABEL_NOT_PRESENT'], reads: 1 },
    state: 'withdrawn',
    cancel: false,
  });
  const once = work({ authorization: { ...authorization, state: 'withdrawn', withdrawal: first.withdrawal } });
  assert.deepEqual(authorizationChange(once, { kind: 'withdrawn', codes: ['TICKET_NOT_OPEN'] }, later), {
    remove: [],
    events: [{ event: 'authorization-withdrawn', detail: 'TICKET_NOT_OPEN:read 2' }],
    withdrawal: { observedAt: at, codes: ['TICKET_NOT_OPEN'], reads: 2 },
    state: 'withdrawn',
    cancel: true,
  });
  assert.deepEqual(authorizationChange(once, { kind: 'authorized' }, later), {
    remove: [],
    events: [{ event: 'authorization-restored', detail: 'label present and issue open' }],
    withdrawal: null,
    state: 'authorized',
    cancel: false,
  });
  assert.deepEqual(authorizationChange(work(), { kind: 'authorized' }, at), { remove: [], events: [], withdrawal: null, state: 'authorized', cancel: false });
  assert.deepEqual(
    authorizationChange(work(), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT', 'TICKET_NOT_OPEN'] }, at).events,
    [{ event: 'authorization-withdrawn', detail: 'LABEL_NOT_PRESENT,TICKET_NOT_OPEN:read 1' }],
    'every code of the read, comma-separated',
  );
});

test('a Work recorded as suspended before the label decided it: an authorized read lifts the suspension, an unauthorized one counts from one', () => {
  const earlier = '2026-11-15T11:00:00.000Z';
  const suspended = work({
    impediments: [
      impediment('QUESTION_PENDING'),
      impediment('AUTHORIZATION_WITHDRAWN'),
      impediment('AUTHORIZATION_RESUME_PENDING'),
      impediment('AUTHORIZATION_NOT_CONFIRMED'),
    ],
    authorization: {
      ...authorization,
      state: 'withdrawn',
      withdrawal: { observedAt: earlier, codes: ['LABEL_NOT_PRESENT'], restoredObservedAt: earlier } as unknown as NonNullable<
        WorkView['authorization']['withdrawal']
      >,
    },
  });
  const retired = ['AUTHORIZATION_WITHDRAWN', 'AUTHORIZATION_RESUME_PENDING', 'AUTHORIZATION_NOT_CONFIRMED'];
  assert.deepEqual(authorizationChange(suspended, { kind: 'authorized' }, at), {
    remove: retired,
    events: [{ event: 'authorization-restored', detail: 'label present and issue open' }],
    withdrawal: null,
    state: 'authorized',
    cancel: false,
  });
  assert.deepEqual(authorizationChange(suspended, { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] }, at), {
    remove: retired,
    events: [{ event: 'authorization-withdrawn', detail: 'LABEL_NOT_PRESENT:read 1' }],
    withdrawal: { observedAt: at, codes: ['LABEL_NOT_PRESENT'], reads: 1 },
    state: 'withdrawn',
    cancel: false,
  });
});

test('a closed issue withdraws only when the own pull request, read in the same pass, cannot be its delivery', () => {
  const closed = { kind: 'withdrawn' as const, codes: ['TICKET_NOT_OPEN', 'LABEL_NOT_PRESENT'] };
  for (const own of ['none', 'open', 'closed-unmerged', 'identity-mismatch'] as const) assert.deepEqual(closureWithdrawal(closed, own), closed, own);
  for (const own of ['merged', 'merge-unconfirmed', 'unread'] as const)
    assert.deepEqual(closureWithdrawal(closed, own), { kind: 'unknown', code: 'DELIVERY_NOT_EXCLUDED' }, own);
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
    authorization: Parameters<typeof newCycleDecision>[1]['authorization'] = { kind: 'authorized', label: { id: 55, name: 'ready-for-agent' } },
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

test('a Jira Work is authorized by the label it follows on its ORIGIN source; only a complete read without it withdraws', () => {
  const source = { projectId: '10010' };
  const label = 'factory-ready';
  const observed = (labels: string[], projectId = '10010') => ({ kind: 'observed' as const, projectId, labels });
  assert.deepEqual(jiraAuthorizationFacts({ source, label, observation: observed(['factory-ready', 'x']) }), { kind: 'authorized', label: { name: label } });
  assert.deepEqual(jiraAuthorizationFacts({ source, label, observation: observed(['x']) }), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] });
  // Labels are case-sensitive in Jira; another project, an unconfigured source or a failed read conclude nothing.
  assert.deepEqual(jiraAuthorizationFacts({ source, label, observation: observed(['Factory-Ready']) }), { kind: 'withdrawn', codes: ['LABEL_NOT_PRESENT'] });
  assert.deepEqual(jiraAuthorizationFacts({ source, label, observation: observed(['factory-ready'], '20020') }), {
    kind: 'unknown',
    code: 'JIRA_PROJECT_CHANGED',
  });
  assert.deepEqual(jiraAuthorizationFacts({ source: undefined, label, observation: observed(['factory-ready']) }), {
    kind: 'unknown',
    code: 'JIRA_SOURCE_NOT_CONFIGURED',
  });
  assert.deepEqual(jiraAuthorizationFacts({ source, label: undefined, observation: observed(['factory-ready']) }), {
    kind: 'unknown',
    code: 'JIRA_SOURCE_NOT_CONFIGURED',
  });
  assert.deepEqual(jiraAuthorizationFacts({ source, label, observation: { kind: 'unavailable', code: 'JIRA_TIMEOUT' } }), {
    kind: 'unknown',
    code: 'JIRA_TIMEOUT',
  });
});

test('the cycle impediment codes are the ones the operator sees', () => {
  assert.deepEqual(cycleImpediments, {
    cancelled: 'WORK_CANCELLED',
    closedUnmerged: 'PULL_REQUEST_CLOSED_UNMERGED',
  });
  assert.deepEqual(confirmedWithdrawal([]), { kind: 'unknown', code: 'AUTHORIZATION_UNKNOWN' });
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
      'Cancelled and every own activity ceased (artifacts, branch and pull request preserved). The admission label put back on the Ticket, ' +
      'or `factory new <owner/repo#number>`, may start another cycle; a confirmed merge of the own PR would still be recorded as delivery.',
  });
});

test('resume names why it refuses; a suspension recorded before the label decided the Work leaves it nothing to do', () => {
  assert.deepEqual(resumeDecision(null, true), { kind: 'refuse', code: 'WORK_NOT_FOUND' });
  assert.deepEqual(resumeDecision(work(), false), { kind: 'refuse', code: 'WORK_NOT_CURRENT' });
  assert.deepEqual(resumeDecision(work({ result: 'closed-unmerged' }), true), { kind: 'refuse', code: 'PULL_REQUEST_CLOSED_REOPEN_REQUIRED' });
  for (const code of ['AUTHORIZATION_WITHDRAWN', 'AUTHORIZATION_RESUME_PENDING'])
    assert.deepEqual(resumeDecision(work({ impediments: [impediment(code)] }), true), { kind: 'refuse', code: 'NOTHING_TO_RESUME' }, code);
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
    newCycleDecision(predecessor, {
      keepPredecessorPullRequest: false,
      ownPullRequest: own,
      authorization: { kind: 'authorized', label: { id: 55, name: 'ready-for-agent' } },
    });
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

test('the label back on a Ticket whose cycle ended starts another only after its exit was confirmed, and is refused with every reason left', () => {
  const exit = (state: 'pending' | 'confirmed' | 'superseded') => ({ label: 'ready-for-agent', intendedAt: at, state, attempts: [], confirmedAt: null });
  const ceased = { request_id: 'c', requestedAt: at, state: 'ceased' as const, ceasedAt: at, executionId: null, nextStep: '' };
  const stopping = { ...ceased, state: 'stopping' as const, ceasedAt: null };
  const decide = (predecessor: Partial<WorkView>, own = false) => relabelCycleDecision(work(predecessor), own);

  assert.deepEqual(decide({ labelExit: exit('confirmed') }), { kind: 'current' }, 'an open cycle owns the label');
  assert.deepEqual(decide({ result: 'closed-unmerged', labelExit: exit('confirmed') }), { kind: 'current' });
  assert.deepEqual(decide({ result: 'delivered' }), { kind: 'current' }, 'an exit never recorded');
  assert.deepEqual(decide({ result: 'delivered', labelExit: exit('pending') }), { kind: 'current' }, 'the label the Factory has not taken off yet');
  assert.deepEqual(decide({ result: 'delivered', labelExit: exit('superseded') }), { kind: 'current' });
  assert.deepEqual(decide({ result: 'delivered', labelExit: exit('confirmed') }, true), { kind: 'accept' }, 'a delivered cycle: its PR is merged');
  assert.deepEqual(decide({ result: 'cancelled', cancellation: ceased, labelExit: exit('confirmed') }), { kind: 'accept' });
  assert.deepEqual(
    decide(
      {
        result: 'cancelled',
        cancellation: stopping,
        execution: execution('ended', true),
        publication: { state: 'requested' } as NonNullable<WorkView['publication']>,
        labelExit: exit('confirmed'),
      },
      true,
    ),
    { kind: 'refuse', codes: ['PREDECESSOR_CESSATION_UNCONFIRMED', 'PREDECESSOR_PUBLICATION_NOT_RECONCILED', 'PREDECESSOR_PULL_REQUEST_OPEN'] },
  );
  assert.deepEqual(decide({ result: 'cancelled', cancellation: ceased, labelExit: exit('confirmed') }, true), {
    kind: 'refuse',
    codes: ['PREDECESSOR_PULL_REQUEST_OPEN'],
  });
});

test('the own pull request open again resumes a cycle closed without merge; a suspension recorded after an earlier reopen lifts on its own', () => {
  const closed = work({ result: 'closed-unmerged', impediments: [impediment('PULL_REQUEST_CLOSED_UNMERGED')] });
  assert.deepEqual(reopenResume(closed, 'open'), { kind: 'resume', remove: ['PULL_REQUEST_CLOSED_UNMERGED'] });
  for (const outcome of ['closed-unmerged', 'merged', 'merge-unconfirmed', 'identity-mismatch', 'unavailable', null] as const)
    assert.deepEqual(reopenResume(closed, outcome), { kind: 'none' }, String(outcome));
  const suspended = [impediment('RESUME_REQUIRED'), impediment('EXECUTION_TIMEOUT')];
  assert.deepEqual(reopenResume(work({ result: 'closed-unmerged', impediments: [impediment('PULL_REQUEST_CLOSED_UNMERGED'), ...suspended] }), 'open'), {
    kind: 'resume',
    remove: ['PULL_REQUEST_CLOSED_UNMERGED', 'RESUME_REQUIRED'],
  });
  assert.deepEqual(reopenResume(work({ impediments: suspended }), null), { kind: 'resume', remove: ['RESUME_REQUIRED'] });
  assert.deepEqual(reopenResume(work({ impediments: suspended }), 'open'), { kind: 'resume', remove: ['RESUME_REQUIRED'] });
  assert.deepEqual(reopenResume(work(), 'open'), { kind: 'none' }, 'an open cycle has nothing to resume');
  for (const result of ['cancelled', 'delivered'] as const)
    assert.deepEqual(reopenResume(work({ result, impediments: suspended }), 'open'), { kind: 'none' }, `a ${result} cycle never resumes`);
  assert.deepEqual(
    resumeDecision(work({ impediments: suspended }), true),
    { kind: 'refuse', code: 'NOTHING_TO_RESUME' },
    '`factory resume` has nothing of it to lift',
  );
});

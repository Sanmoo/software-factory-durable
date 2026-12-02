import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cancelledByOperator, completionRefusal, receiptEffects, releaseObservation } from '../../src/control/rules/triage-intervention.js';
import { holdsTriageCapacity, triageImpediments, triageStarts } from '../../src/control/rules/triage.js';
import { triageSettlement, triageUnsettled } from '../../src/control/rules/triage-settlement.js';
import { publicationStep, type EffectFact, type PublicationStep } from '../../src/control/rules/triage-publication.js';
import type { TriageIntendedEffect } from '../../src/control/rules/triage-verdict.js';

// The pure rules of `triage cancel | release | complete`.
const at = '2026-01-01T00:00:00.000Z';
const unconfirmed = { at, code: 'TRIAGER_INTERRUPTED', cessation: { cessationConfirmed: false, code: 'INVESTIGATION_MANAGER_UNAVAILABLE' } };
const attestation = { author: 'local-operator', reason: 'the host was rebuilt', at, observed: 'INVESTIGATION_MANAGER_UNAVAILABLE', request_id: 'r' };

test('`triage release` never frees a unit against evidence of life, and takes the attestation only when nothing can be observed', () => {
  assert.equal(releaseObservation({ cessationConfirmed: true }), 'confirmed');
  assert.equal(releaseObservation({ cessationConfirmed: false, code: 'INVESTIGATION_UNIT_ACTIVE' }), 'alive');
  assert.equal(releaseObservation({ cessationConfirmed: false, code: 'INVESTIGATION_CGROUP_POPULATED' }), 'alive');
  for (const code of ['INVESTIGATION_MANAGER_UNAVAILABLE', 'INVESTIGATION_CGROUP_UNREADABLE', 'INVESTIGATION_INVOCATION_MISMATCH'])
    assert.equal(releaseObservation({ cessationConfirmed: false, code }), 'unobservable', code);
});

test('an attested attempt holds no Triage capacity, is no Impediment, lets its request start again and no longer blocks an upgrade', () => {
  const retained = { attempt: 't1-1', end: unconfirmed };
  const attested = { attempt: 't1-1', end: { ...unconfirmed, attestation } };
  assert.equal(holdsTriageCapacity(retained), true);
  assert.equal(holdsTriageCapacity(attested), false);
  assert.equal(holdsTriageCapacity({ end: null }), true, 'an open attempt holds its unit');
  assert.equal(triageImpediments({ triage_request_id: 'r1', attempts: [retained] }).length, 1);
  assert.deepEqual(triageImpediments({ triage_request_id: 'r1', attempts: [attested] }), []);
  assert.deepEqual(triageStarts({ capacity: 1, held: 0, queue: [{ triage_request_id: 'r1', attempts: [retained] }] }), []);
  assert.deepEqual(triageStarts({ capacity: 1, held: 0, queue: [{ triage_request_id: 'r1', attempts: [attested] }] }), ['r1']);
  assert.equal(triageUnsettled(triageSettlement([{ state: 'abandoned', attempts: [retained] }])), true);
  assert.equal(triageUnsettled(triageSettlement([{ state: 'abandoned', attempts: [attested] }])), false);
});

const effects: TriageIntendedEffect[] = [
  { kind: 'comment', status: 'confirmed', attempts: 1, attemptedAt: at, settledAt: at, reference: 'https://tracker.example/c/1' },
  { kind: 'add-label', label: 'needs-info', status: 'ambiguous-authorship', attempts: 1, attemptedAt: at },
  { kind: 'remove-label', label: 'needs-triage', status: 'pending' },
];
test('the receipt of a cancellation lists the effects a read confirmed as published and every other one as discarded', () => {
  assert.deepEqual(receiptEffects(effects), {
    published: [{ index: 0, kind: 'comment', status: 'confirmed', attempted: true, reference: 'https://tracker.example/c/1' }],
    discarded: [
      { index: 1, kind: 'add-label', label: 'needs-info', status: 'ambiguous-authorship', attempted: true },
      { index: 2, kind: 'remove-label', label: 'needs-triage', status: 'pending', attempted: false },
    ],
  });
});

test('a receipt keeps the component of an added component and the code a read left on an effect', () => {
  assert.equal(cancelledByOperator, 'CANCELLED_BY_OPERATOR');
  assert.deepEqual(
    receiptEffects([
      { kind: 'add-component', componentId: '10001', status: 'no-longer-allowed', code: 'TRIAGE_LABELS_CHANGED' },
      { kind: 'comment', status: 'confirmed', attempts: 1, attemptedAt: at, settledAt: at },
    ]),
    {
      published: [{ index: 1, kind: 'comment', status: 'confirmed', attempted: true }],
      discarded: [{ index: 0, kind: 'add-component', componentId: '10001', status: 'no-longer-allowed', attempted: false, code: 'TRIAGE_LABELS_CHANGED' }],
    },
  );
});

const owned = effects.map(effect => (effect.status === 'ambiguous-authorship' ? { ...effect, status: 'confirmed' as const } : effect));
const discarding = (code: string) => owned.map(effect => (effect.status === 'pending' ? { ...effect, status: 'no-longer-allowed' as const, code } : effect));
const ending = (code: string, to: 'abandoned' | 'concluded' = 'abandoned', after = discarding(code)): PublicationStep => ({
  effects: after,
  mode: 'verdict',
  next: { action: 'end', to, code },
});
const there = { open: true, hasWork: false };
test('`triage complete` goes on, accepts a Ticket that closed or got a Work, and is refused when another change would discard an effect', () => {
  assert.equal(completionRefusal(effects, { effects: owned, mode: 'verdict', next: { action: 'write', mode: 'verdict', group: [2] } }, there), null);
  assert.equal(completionRefusal(effects, ending('VERDICT_PUBLISHED', 'concluded', owned), there), null);
  assert.equal(completionRefusal(effects, ending('TICKET_CLOSED'), { open: false, hasWork: false }), null);
  assert.equal(completionRefusal(effects, ending('WORK_EXISTS'), { open: true, hasWork: true }), null);
  // A Work exists only after somebody withdrew needs-triage: the publication names that change first, and the command is still accepted.
  assert.equal(completionRefusal(effects, ending('NEEDS_TRIAGE_REMOVED'), { open: true, hasWork: true }), null);
  assert.equal(completionRefusal(effects, ending('TRIAGE_LABELS_CHANGED'), there), 'TRIAGE_LABELS_CHANGED');
  assert.equal(completionRefusal(effects, ending('NEEDS_TRIAGE_REMOVED'), there), 'NEEDS_TRIAGE_REMOVED');
  assert.equal(completionRefusal(effects, { effects: owned, mode: null, next: { action: 'suspend', labels: ['wontfix'] } }, there), 'TRIAGE_LABEL_CONFLICT');
  // An informative publication whose only comment was the ambiguous effect: it ends `abandoned` as designed, discarding nothing new.
  const informative = discarding('NEEDS_TRIAGE_REMOVED').map((effect, index) =>
    index === 0 ? { ...effect, status: 'ambiguous-authorship' as const } : effect,
  );
  const done = informative.map(effect => (effect.status === 'ambiguous-authorship' ? { ...effect, status: 'confirmed' as const } : effect));
  const end: PublicationStep = { effects: done, mode: 'informative', next: { action: 'end', to: 'abandoned', code: 'NEEDS_TRIAGE_REMOVED' } };
  assert.equal(completionRefusal(informative, end, there), null);
});

test('`triage complete` refuses only an end that abandons, and reads an effect the record never had as one still to write', () => {
  assert.equal(completionRefusal(effects, ending('VERDICT_PUBLISHED', 'concluded'), there), null);
  assert.equal(completionRefusal([], ending('TRIAGE_LABELS_CHANGED'), there), 'TRIAGE_LABELS_CHANGED');
});

// `triage complete` as the publication decides it, on the record and the fresh read of each tracker: the step with the Impediment's
// effects taken as the Factory's, then the refusal rule. Without them taken, the read still shows the same Impediment.
const roles = { needsTriage: 'needs-triage', needsInfo: 'needs-info', readyForHuman: 'ready-for-human', wontfix: 'wontfix', admission: 'ready-for-agent' };
const absent: EffectFact = { holds: false, author: 'none' };
const own: EffectFact = { holds: true, author: 'own', reference: 'https://tracker.example/c/1' };
const unattributed: EffectFact = { holds: true, author: 'unknown' };
const foreign: EffectFact = { holds: true, author: 'other' };
type Tracker = { caseSensitive: boolean; groups: number[][]; admission: string; impediment: number[]; intended: TriageIntendedEffect[] };
function complete(tracker: Tracker, read: { open?: boolean; hasWork?: boolean; labels: string[]; effects: EffectFact[] }) {
  const input = {
    roles: { ...roles, admission: tracker.admission },
    caseSensitive: tracker.caseSensitive,
    mode: 'verdict' as const,
    intended: tracker.intended,
    facts: { open: true, hasWork: false, ...read },
    groups: tracker.groups,
    at,
  };
  assert.deepEqual(publicationStep(input).next, { action: 'impediment', effects: tracker.impediment }, 'the same Impediment');
  const step = publicationStep({ ...input, ambiguousAsOwn: tracker.impediment });
  const refusal = completionRefusal(tracker.intended, step, input.facts);
  if (refusal) return { refused: refusal };
  const { published, discarded } = receiptEffects(step.effects);
  return {
    next: step.next,
    published: published.map(effect => [effect.kind, effect.status]),
    discarded: discarded.map(effect => [effect.kind, effect.status, effect.attempted]),
  };
}
// GitHub: the comment is confirmed and the outcome label landed without an attributable author; needs-triage is still to remove.
const github: Tracker = {
  caseSensitive: false,
  groups: [[0], [1], [2]],
  admission: 'ready-for-agent',
  impediment: [1],
  intended: [
    { kind: 'comment', status: 'confirmed', attempts: 1, attemptedAt: at, settledAt: at, reference: own.reference! },
    { kind: 'add-label', label: 'needs-info', status: 'ambiguous-authorship', attempts: 1, attemptedAt: at },
    { kind: 'remove-label', label: 'needs-triage', status: 'pending' },
  ],
};
const labelDone = [own, unattributed, absent];
test('GitHub: `triage complete` accepts a Ticket that closed or got a Work, discarding the withdrawal of needs-triage, and refuses a state-label conflict', () => {
  const discardedWithdrawal = {
    published: [
      ['comment', 'confirmed'],
      ['add-label', 'confirmed'],
    ],
    discarded: [['remove-label', 'no-longer-allowed', false]],
  };
  assert.deepEqual(complete(github, { open: false, labels: ['needs-info', 'needs-triage'], effects: labelDone }), {
    next: { action: 'end', to: 'abandoned', code: 'TICKET_CLOSED' },
    ...discardedWithdrawal,
  });
  // A person withdrew needs-triage and applied the admission label: the end names the withdrawal, the change that let the Work in.
  assert.deepEqual(complete(github, { hasWork: true, labels: ['needs-info', 'ready-for-agent'], effects: [own, unattributed, foreign] }), {
    next: { action: 'end', to: 'abandoned', code: 'NEEDS_TRIAGE_REMOVED' },
    ...discardedWithdrawal,
  });
  assert.deepEqual(complete(github, { labels: ['needs-info', 'needs-triage', 'wontfix'], effects: labelDone }), { refused: 'TRIAGE_LABELS_CHANGED' });
});

// Jira: the comment was changed after the Factory created it, so its authorship is ambiguous; the one edit (label in, needs-triage out)
// is still to write. Labels are case-sensitive and the edit is one write unit.
const jira: Tracker = {
  caseSensitive: true,
  groups: [[0], [1, 2]],
  admission: 'factory-ready',
  impediment: [0],
  intended: [
    { kind: 'comment', status: 'ambiguous-authorship', attempts: 1, attemptedAt: at },
    { kind: 'add-label', label: 'needs-info', status: 'pending' },
    { kind: 'remove-label', label: 'needs-triage', status: 'pending' },
  ],
};
const commentOnly = [unattributed, absent, absent];
test('Jira: `triage complete` accepts a Card that was closed or got a Work, discarding the whole edit, and refuses a state-label conflict', () => {
  const discardedEdit = {
    published: [['comment', 'confirmed']],
    discarded: [
      ['add-label', 'no-longer-allowed', false],
      ['remove-label', 'no-longer-allowed', false],
    ],
  };
  assert.deepEqual(complete(jira, { open: false, labels: ['needs-triage', 'squad-pagamentos'], effects: commentOnly }), {
    next: { action: 'end', to: 'abandoned', code: 'TICKET_CLOSED' },
    ...discardedEdit,
  });
  assert.deepEqual(complete(jira, { hasWork: true, labels: ['factory-ready', 'squad-pagamentos'], effects: [unattributed, absent, foreign] }), {
    next: { action: 'end', to: 'abandoned', code: 'NEEDS_TRIAGE_REMOVED' },
    ...discardedEdit,
  });
  assert.deepEqual(complete(jira, { labels: ['needs-triage', 'squad-pagamentos', 'wontfix'], effects: commentOnly }), { refused: 'TRIAGE_LABELS_CHANGED' });
});

test('Jira: `triage complete` takes the one edit of ambiguous authorship as the Factory’s and concludes with nothing left to write', () => {
  const edited: Tracker = {
    ...jira,
    impediment: [1, 2],
    intended: [
      { kind: 'comment', status: 'confirmed', attempts: 1, attemptedAt: at, settledAt: at },
      { kind: 'add-label', label: 'needs-info', status: 'ambiguous-authorship', attempts: 1, attemptedAt: at },
      { kind: 'remove-label', label: 'needs-triage', status: 'ambiguous-authorship', attempts: 1, attemptedAt: at },
    ],
  };
  assert.deepEqual(complete(edited, { labels: ['needs-info', 'squad-pagamentos'], effects: [own, unattributed, unattributed] }), {
    next: { action: 'end', to: 'concluded', code: 'VERDICT_PUBLISHED' },
    published: [
      ['comment', 'confirmed'],
      ['add-label', 'confirmed'],
      ['remove-label', 'confirmed'],
    ],
    discarded: [],
  });
});

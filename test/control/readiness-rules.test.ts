import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateChecks } from '../../src/control/rules/checks.js';
import {
  conversionToApply,
  evaluateReadiness,
  gateLabelDiffers,
  gateLabelWrite,
  isHumanReady,
  internalReadiness,
  readinessAction,
  readinessFingerprint,
  readinessNextStep,
  readinessRecheck,
  requirementsIdentity,
  sameBasis,
  withoutOwnQuestions,
  type ReadinessFacts,
} from '../../src/control/rules/readiness.js';
import { gateNotPassedLabel } from '../../src/contracts/index.js';
import { unconfirmedStartNextStep } from '../../src/control/rules/recovery.js';
import type { ChecksEvaluation, ExecutionView, ReadinessEvaluation, ReadinessReason, ReadinessView } from '../../src/control/types.js';
import { basisExecution, head, observedPull, readinessFacts, readyPublication } from './readiness-fixtures.js';

// Ticket 16 rules (R): internal readiness from current evidence only, independent reasons, and the conversion that applies to the observed flag.
const workId = '11111111-2222-4333-8444-555555555555';
const at = '2026-11-15T12:00:00.000Z';
const expect = {
  own: { pullRequestId: 9007, nodeId: 'PR_node7', number: 7, headRef: 'factory/3-abcdef12', base: 'main', authorId: 41898282 },
  repositoryId: 3,
  linkedHeads: [head],
  localRequiredChecks: [],
};
const checksOf = (observation: Parameters<typeof observedPull>[0] = {}): ChecksEvaluation =>
  evaluateChecks({ at, expect, observation: observedPull(observation) });
const facts = (overrides: Partial<ReadinessFacts> = {}): ReadinessFacts => readinessFacts(workId, overrides);
const evaluate = (
  input: {
    facts?: Partial<ReadinessFacts>;
    checks?: ChecksEvaluation | null;
    installation?: 'settled' | 'reconciliation-required';
    source?: 'recorded' | 'recheck';
    dependencyAttempt?: string | null;
  } = {},
) =>
  evaluateReadiness({
    at,
    source: input.source ?? 'recheck',
    facts: facts(input.facts),
    checks: input.checks === undefined ? checksOf() : input.checks,
    installation: input.installation ?? 'settled',
    dependencyAttempt: input.dependencyAttempt === undefined ? 'p' : input.dependencyAttempt,
  });
const codes = (evaluation: ReadinessEvaluation) => evaluation.reasons.map(item => `${item.certainty}:${item.code}${item.subject ? `:${item.subject}` : ''}`);
const view = (overrides: Partial<ReadinessView> = {}): Pick<ReadinessView, 'flag' | 'authorization' | 'effects'> => ({
  flag: { factory: 'draft', origin: 'publication', at, observed: 'draft', observedAt: at },
  authorization: null,
  effects: [],
  ...overrides,
});

test('AC1/AC6: ready only with every condition current; a pending human review (pull_request rule, mergeable_state blocked) does not block it', () => {
  const ready = evaluate();
  assert.deepEqual([ready.decision, ready.reasons], ['ready', []]);
  assert.equal(ready.basis.headSha, head);
  assert.ok(
    ready.notes.some(note => /never performed by the Factory/.test(note)),
    'approval/merge stay human and are never read as a blocker',
  );
  assert.equal(checksOf().modalities[0]!.interpretation, 'human-stage');
});

test('AC1: every unmet condition is an independent reason; resolving one never hides the others', () => {
  const waiting = evaluateChecks({
    at,
    expect,
    observation: {
      ...observedPull({ mergeable: false }),
      classic: {
        state: 'complete',
        value: { kind: 'required', strict: false, enforcement: 'everyone', checks: [{ context: 'build', integrationId: null }], settings: null },
      },
      final: {
        ...observedPull().final,
        classic: {
          state: 'complete',
          value: { kind: 'required', strict: false, enforcement: 'everyone', checks: [{ context: 'build', integrationId: null }], settings: null },
        },
      },
    },
  });
  const blocked = evaluate({
    checks: waiting,
    facts: {
      impediments: [{ code: 'QUESTION_PENDING', scope: 'work', owner: 'developer', nextStep: 'x', questionId: 'q1' }],
      queue: { pending: true },
      correction: { consumed: false },
      dependencies: { latest: { ...facts().dependencies.latest!, conclusion: 'pending' }, lastComplete: null },
      scopeUpdates: [{ state: 'pending' }],
    },
  });
  assert.equal(blocked.decision, 'not-ready');
  assert.deepEqual(codes(blocked), [
    'confirmed:CHECKS_REQUIRED_CHECK_ABSENT:build',
    'confirmed:MERGE_CONFLICT',
    'confirmed:QUESTION_PENDING:q1',
    'confirmed:DEPENDENCIES_PENDING',
    'confirmed:ACTIVITY_PENDING',
    'confirmed:CORRECTION_OPEN',
    'confirmed:SCOPE_UPDATE_NOT_CONSUMED',
  ]);
  const answered = evaluate({ checks: waiting, facts: { queue: { pending: true } } });
  assert.deepEqual(
    codes(answered),
    ['confirmed:CHECKS_REQUIRED_CHECK_ABSENT:build', 'confirmed:MERGE_CONFLICT', 'confirmed:ACTIVITY_PENDING'],
    'removing the Question left the others',
  );
  const unsettled = evaluate({ facts: { execution: { ...basisExecution(), state: 'started', end: null } } });
  assert.ok(codes(unsettled).includes('confirmed:ACTIVITY_UNSETTLED:seeded-execution'));
});

test('a conflict only with the trunk of a Stacked Work is classified by the Base fact: inherited does not count, own counts, unknown is uncertain', () => {
  const baseHead = '6'.repeat(40);
  const contained = { baseHead, head, contained: true, at };
  const stack = { base: 'w-base', ancestry: contained };
  const baseOf = (conflict: 'none' | 'conflict' | 'unknown', change: { head?: string; branch?: string; work_id?: string } = {}) => ({
    work_id: change.work_id ?? 'w-base',
    branch: change.branch ?? 'main',
    head: change.head ?? baseHead,
    conflict,
  });
  const conflicting = checksOf({ mergeable: false });
  const evaluated = (facts: Partial<ReadinessFacts>) => codes(evaluate({ checks: conflicting, facts }));
  assert.deepEqual(evaluated({ base: baseOf('conflict'), stack }), [], 'inherited: the Base also conflicts, so the conflict does not count');
  assert.deepEqual(evaluated({ base: baseOf('none'), stack }), ['confirmed:MERGE_CONFLICT'], 'own: the Base is clean, so the conflict counts');
  assert.deepEqual(evaluated({ base: baseOf('unknown'), stack }), ['uncertain:MERGEABILITY_UNKNOWN'], 'an unknown Base fact is uncertain');
  assert.deepEqual(evaluated({ base: baseOf('conflict', { head: '9'.repeat(40) }), stack }), ['confirmed:MERGE_CONFLICT'], 'the Base moved');
  assert.deepEqual(evaluated({ base: baseOf('conflict'), stack: { base: 'w-base', ancestry: null } }), ['confirmed:MERGE_CONFLICT'], 'no comparison');
  assert.deepEqual(
    evaluated({ base: baseOf('conflict'), stack: { base: 'w-base', ancestry: { ...contained, contained: false } } }),
    ['confirmed:MERGE_CONFLICT'],
    'the head does not contain the Base',
  );
  assert.deepEqual(evaluated({ base: baseOf('conflict', { work_id: 'w-other' }), stack }), ['confirmed:MERGE_CONFLICT'], 'another Base below');
  assert.deepEqual(evaluated({ base: baseOf('conflict', { branch: 'factory/1-a' }), stack }), ['confirmed:MERGE_CONFLICT'], 'another base branch');
  assert.deepEqual(evaluated({ base: null, stack }), ['confirmed:MERGE_CONFLICT'], 'no open Base');
  assert.deepEqual(
    evaluated({ base: { ...baseOf('conflict'), head }, stack: { base: 'w-base', ancestry: null } }),
    [],
    'the Base head itself, no comparison needed',
  );
  assert.deepEqual(evaluated({ base: baseOf('conflict'), stack: undefined }), ['confirmed:MERGE_CONFLICT'], 'not a Stacked Work');
});

test('AC7 no borrowed green: checks of another head, another PR, an unverified basis or a non-published PR never make it ready', () => {
  const otherHead = evaluate({
    checks: evaluateChecks({ at, expect: { ...expect, linkedHeads: [head, 'e'.repeat(40)] }, observation: observedPull({ headSha: 'e'.repeat(40) }) }),
  });
  assert.deepEqual(
    [otherHead.decision, codes(otherHead)],
    ['not-ready', [`confirmed:HEAD_NOT_VERIFIED_CONTENT:${'e'.repeat(40)}`]],
    'green checks of a head the reviews never saw',
  );
  const otherPull = evaluate({ checks: { ...checksOf(), pullRequest: { ...checksOf().pullRequest, number: 8 } } });
  assert.deepEqual(codes(otherPull), ['uncertain:CHECKS_OF_ANOTHER_PULL_REQUEST']);
  const notVerified = evaluate({
    facts: {
      execution: {
        ...basisExecution(),
        review: { ...basisExecution().review!, verification: { ...basisExecution().review!.verification!, status: 'not-verified', reasons: ['GATE_FAILED'] } },
      },
    },
  });
  assert.deepEqual(codes(notVerified), ['confirmed:CONTENT_NOT_VERIFIED:REVIEW_NOT_VERIFIED', 'confirmed:CONTENT_NOT_VERIFIED:VERIFICATION:GATE_FAILED']);
  const missing = evaluate({ facts: { execution: null } });
  assert.deepEqual(codes(missing), ['confirmed:VERIFIED_BASIS_NOT_FOUND']);
  const requested = evaluate({ facts: { publication: { ...readyPublication(workId), state: 'requested' } } });
  assert.deepEqual(codes(requested), ['confirmed:OWN_PULL_REQUEST_NOT_PUBLISHED:requested']);
  const nonconformant = evaluate({ facts: { publication: { ...readyPublication(workId), description: { conformant: false, reasons: ['X'] } } } });
  assert.deepEqual(codes(nonconformant), ['confirmed:DESCRIPTION_NOT_CONFORMANT']);
  const unknownOwner = evaluate({
    checks: evaluateChecks({
      at,
      expect,
      observation: { ...observedPull(), pullRequest: { ...observedPull().pullRequest, author: { id: 5, login: 'x', type: 'User' } } },
    }),
  });
  assert.deepEqual(codes(unknownOwner), ['confirmed:CHECKS_AUTHOR_NOT_FACTORY_APP']);
  assert.deepEqual(codes(evaluate({ checks: null })), ['uncertain:CHECKS_NOT_EVALUATED']);
});

test('AC4: transient/incomplete evidence is unknown (internal confirmation withdrawn) and never flips the flag', () => {
  const unavailable = evaluateChecks({
    at,
    expect,
    observation: {
      kind: 'unavailable',
      source: 'github-rest',
      observedAt: at,
      repository: 'acme/project',
      code: 'GITHUB_TRANSPORT_UNAVAILABLE',
      nextStep: 'x',
    },
  });
  const transient = evaluate({ checks: unavailable, source: 'recorded' });
  assert.equal(transient.decision, 'unknown');
  assert.deepEqual(codes(transient), ['uncertain:CHECKS_PULL_REQUEST_UNAVAILABLE:GITHUB_TRANSPORT_UNAVAILABLE', 'uncertain:MERGEABILITY_UNKNOWN']);
  assert.deepEqual(
    codes(evaluate({ checks: checksOf({ mergeable: null }) })),
    ['uncertain:MERGEABILITY_UNKNOWN'],
    'mergeability still computing is not a conflict',
  );
  assert.deepEqual(codes(evaluate({ installation: 'reconciliation-required' })), ['uncertain:INSTALLATION_RECONCILIATION_REQUIRED']);
  assert.deepEqual(
    codes(evaluate({ checks: checksOf({ recheckHead: 'e'.repeat(40) }) })),
    ['uncertain:CHECKS_HEAD_CHANGED_DURING_COLLECTION'],
    'a push during the collection',
  );
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  assert.deepEqual(
    readinessAction({ evaluation: transient, view: placed, observed: 'ready' }),
    { action: 'none', blocked: [], notes: [], authorization: null },
    'no oscillation on a network failure',
  );
  assert.equal(internalReadiness({ internal: 'ready', latest: evaluate() }, transient), 'unknown');
});

test("AC4/AC5: confirmed loss restores draft only over the Factory's own ready; ready restores the Factory's draft; a human ready is never reverted", () => {
  const lost = evaluate({ checks: checksOf({ mergeable: false }) });
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  assert.deepEqual(readinessAction({ evaluation: lost, view: placed, observed: 'ready' }).action, 'convert-to-draft');
  assert.deepEqual(readinessAction({ evaluation: lost, view: view(), observed: 'ready' }), {
    action: 'none',
    blocked: [],
    notes: ['READY_FLAG_NOT_PLACED_BY_FACTORY'],
    authorization: null,
  });
  assert.equal(isHumanReady(view(), 'ready'), true);
  assert.equal(readinessAction({ evaluation: evaluate(), view: view(), observed: 'draft' }).action, 'mark-ready', 'the draft the Factory published');
  assert.equal(
    readinessAction({
      evaluation: evaluate(),
      view: view({ flag: { factory: 'draft', origin: 'readiness-effect', at, observed: 'draft', observedAt: at } }),
      observed: 'draft',
    }).action,
    'mark-ready',
    'a draft the Factory placed for its own reasons is restored after a complete evaluation',
  );
  assert.equal(readinessAction({ evaluation: evaluate(), view: placed, observed: 'ready' }).action, 'none', 'nothing to do when ready is already set');
  const closed = evaluate({ checks: checksOf({ state: 'closed' }) });
  assert.deepEqual(
    [closed.decision, readinessAction({ evaluation: closed, view: placed, observed: 'ready' }).action],
    ['not-ready', 'none'],
    'a closed PR follows its own transitions',
  );
});

test('an open Correction returns a human ready to draft, because the Repair only publishes on a draft; without one a human ready stands', () => {
  const corrected = evaluate({ facts: { correction: { consumed: false } } });
  assert.ok(codes(corrected).includes('confirmed:CORRECTION_OPEN'));
  assert.deepEqual(readinessAction({ evaluation: corrected, view: view(), observed: 'ready' }), {
    action: 'convert-to-draft',
    blocked: [],
    notes: [],
    authorization: null,
  });
  const lost = evaluate({ checks: checksOf({ mergeable: false }) });
  assert.deepEqual(readinessAction({ evaluation: lost, view: view(), observed: 'ready' }).notes, ['READY_FLAG_NOT_PLACED_BY_FACTORY']);
  const charged = evaluate({ facts: { correction: { consumed: true } } });
  assert.equal(readinessAction({ evaluation: charged, view: view(), observed: 'ready' }).action, 'none', 'a charged Correction is no longer open');
  assert.equal(readinessAction({ evaluation: corrected, view: view(), observed: 'unknown' }).action, 'none', 'an unknown flag is never converted');
});

test('a publication blocked only because its own pull request is out of draft is never ready: the Factory ready returns to draft, a draft is never marked ready', () => {
  const blocked = { ...readyPublication(workId, { headSha: head }), state: 'blocked' as const, reasons: ['PULL_REQUEST_NOT_DRAFT'] };
  const correction = { consumed: true };
  const stuck = evaluate({ facts: { publication: blocked, correction }, checks: checksOf({ draft: false }) });
  assert.deepEqual(
    [stuck.decision, codes(stuck).filter(code => code.includes('PUBLISHED'))],
    ['not-ready', ['confirmed:OWN_PULL_REQUEST_NOT_PUBLISHED:blocked']],
  );
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  assert.equal(readinessAction({ evaluation: stuck, view: placed, observed: 'ready' }).action, 'convert-to-draft');
  const back = evaluate({ facts: { publication: blocked, correction }, checks: checksOf({ draft: true }) });
  for (const flag of [placed, view()])
    assert.equal(readinessAction({ evaluation: back, view: flag, observed: 'draft' }).action, 'none', 'never marked ready while the publication is blocked');
});

test('a draft a person put back over the Factory ready is taken out of draft without authorization', () => {
  const placed = { factory: 'ready' as const, origin: 'readiness-effect' as const, at, observed: 'draft' as const, observedAt: at };
  assert.deepEqual(readinessAction({ evaluation: evaluate(), view: view({ flag: placed }), observed: 'draft' }), {
    action: 'mark-ready',
    blocked: [],
    notes: [],
    authorization: null,
  });
  const notReady = evaluate({ checks: checksOf({ mergeable: false }) });
  assert.equal(readinessAction({ evaluation: notReady, view: view({ flag: placed }), observed: 'draft' }).action, 'none', 'only with internal readiness');
});

test('AC3: a conversion a known failure left not applied is never repeated implicitly for the same basis', () => {
  const ready = evaluate();
  const failed = {
    effectId: 'e1',
    action: 'mark-ready' as const,
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state: 'not-applied' as const,
    authorization: null,
    attempt: { at, outcome: 'known-failure' as const, code: 'GITHUB_ACCESS_DENIED', revocation: 'revoked' },
    observation: { at, draft: true, headSha: head, code: null },
    settledAt: at,
  };
  assert.deepEqual(readinessAction({ evaluation: ready, view: view({ effects: [failed] }), observed: 'draft' }), {
    action: 'none',
    blocked: ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'],
    notes: [],
    authorization: null,
    awaiting: { effectId: 'e1', action: 'mark-ready' },
  });
  const repeat = view({
    effects: [failed],
    authorization: { request_id: 'op-2', at, reason: 'retry', purpose: 'repeat-conversion', binding: { kind: 'not-applied', effectId: 'e1' } },
  });
  assert.deepEqual(readinessAction({ evaluation: ready, view: repeat, observed: 'draft' }), {
    action: 'mark-ready',
    blocked: [],
    notes: [],
    authorization: 'op-2',
  });
  const moved = { ...ready, basis: { ...ready.basis, requirements: 'other' } };
  assert.equal(
    readinessAction({ evaluation: moved, view: view({ effects: [failed] }), observed: 'draft' }).action,
    'mark-ready',
    'a new basis is a new evaluation',
  );
});

test('a Question about a stop never hides it: its own Impediment is no evidence, every other reason and the decision stand', () => {
  const pending = (questionId: string, code = 'QUESTION_PENDING') => ({ code, scope: 'work' as const, owner: 'developer' as const, nextStep: 'x', questionId });
  const blocked = evaluate({ facts: { impediments: [pending('q1'), pending('q2', 'RECOVERY_LIMIT_REACHED')] } });
  assert.deepEqual(codes(blocked), ['confirmed:QUESTION_PENDING:q1', 'confirmed:RECOVERY_LIMIT_REACHED:q2'], 'each Impediment is its own confirmed reason');
  assert.equal(blocked.decision, 'not-ready');
  const own = withoutOwnQuestions(blocked, new Set(['q1']));
  assert.deepEqual(codes(own), ['confirmed:RECOVERY_LIMIT_REACHED:q2'], 'the Question about this stop is dropped, the other Impediment stands');
  assert.equal(own.decision, 'not-ready');
  const alone = withoutOwnQuestions(evaluate({ facts: { impediments: [pending('q1')] } }), new Set(['q1']));
  assert.deepEqual([alone.decision, codes(alone)], ['ready', []], 'nothing else blocks: the stop the Question asks about is still there');
  const kept = withoutOwnQuestions(evaluate({ facts: { impediments: [pending('q1')] } }), new Set(['other']));
  assert.deepEqual([kept.decision, codes(kept)], ['not-ready', ['confirmed:QUESTION_PENDING:q1']], 'another Question of the Work still blocks');
  const untouched = evaluate({ facts: { impediments: [pending('q1')] } });
  const before = JSON.parse(JSON.stringify(untouched));
  withoutOwnQuestions(untouched, new Set(['q1']));
  assert.deepEqual(untouched, before, 'the evaluation it is given is never mutated');
});

test('AC2: identity/head/base/requirements changes invalidate a basis; the base tip advancing alone does not (only under strict)', () => {
  const basis = evaluate().basis;
  assert.ok(sameBasis(basis, evaluate({ checks: checksOf({ baseTip: 'f'.repeat(40) }) }).basis), 'base advanced: no recalculation trigger, no review/rebase');
  assert.ok(!sameBasis(basis, { ...basis, headSha: 'e'.repeat(40) }));
  assert.ok(!sameBasis(basis, { ...basis, baseRef: 'develop' }));
  assert.ok(!sameBasis(basis, { ...basis, nodeId: 'PR_other' }));
  const added = evaluate({
    checks: checksOf({
      rules: [
        { type: 'pull_request', ruleset: { id: 1, sourceType: 'Repository', source: 'acme/project' } },
        {
          type: 'required_status_checks',
          ruleset: { id: 2, sourceType: 'Repository', source: 'acme/project' },
          statusChecks: { strict: true, checks: [{ context: 'ci', integrationId: null }] },
        },
      ],
    }),
  });
  assert.ok(!sameBasis(basis, added.basis), 'a new required check');
  assert.ok(!sameBasis(added.basis, { ...added.basis, baseTip: 'f'.repeat(40) }), 'strict: the base tip is part of the basis');
  assert.equal(internalReadiness(null, evaluate({ source: 'recorded' })), 'unknown', 'a recorded evaluation alone never confirms readiness');
  assert.equal(internalReadiness(null, evaluate()), 'ready');
  assert.equal(internalReadiness({ internal: 'ready', latest: evaluate() }, evaluate({ source: 'recorded' })), 'ready', 'kept for the same basis');
});

test('an authorization answers ONE not-applied conversion; another occurrence needs a new one', () => {
  const ready = evaluate();
  const failed = (effectId: string) => ({
    effectId,
    action: 'mark-ready' as const,
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state: 'not-applied' as const,
    authorization: null,
    attempt: null,
    observation: { at, draft: true, headSha: head, code: null },
    settledAt: at,
  });
  const other = view({
    effects: [failed('e2')],
    authorization: { request_id: 'op-2', at, reason: 'retry', purpose: 'repeat-conversion', binding: { kind: 'not-applied', effectId: 'e1' } },
  });
  assert.deepEqual(readinessAction({ evaluation: ready, view: other, observed: 'draft' }).blocked, ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']);
});

test('review MED 5: dependencies must come from the fresh read of this evaluation; a stale conclusion is uncertain', () => {
  assert.deepEqual(codes(evaluate({ dependencyAttempt: 'fresh-round' })), ['uncertain:DEPENDENCIES_NOT_CURRENT']);
  assert.deepEqual(codes(evaluate({ dependencyAttempt: 'p' })), []);
  assert.deepEqual(codes(evaluate({ source: 'recorded', dependencyAttempt: null })), [], 'a recorded evaluation never converts nor confirms by itself');
});

test('review MED 6: strict + base advanced withdraws internal readiness but never converts a ready PR to draft by itself', () => {
  const strict = {
    ...observedPull({
      rules: [
        { type: 'required_status_checks', ruleset: { id: 2, sourceType: 'Repository', source: 'acme/project' }, statusChecks: { strict: true, checks: [] } },
      ],
    }),
    comparison: { state: 'complete' as const, value: { status: 'diverged', aheadBy: 1, behindBy: 3 } },
  };
  const behind = evaluate({ checks: evaluateChecks({ at, expect, observation: strict }) });
  assert.deepEqual([behind.decision, codes(behind)], ['unknown', ['uncertain:CHECKS_STRICT_BRANCH_BEHIND_BASE']]);
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  assert.equal(readinessAction({ evaluation: behind, view: placed, observed: 'ready' }).action, 'none');
  assert.equal(internalReadiness({ internal: 'ready', latest: evaluate() }, behind), 'unknown');
});

test('review LOW: disputed ownership blocks every mutation, also back to draft; a conversion that provably never left is re-evaluated once', () => {
  const disputed = evaluate({
    checks: evaluateChecks({
      at,
      expect,
      observation: {
        ...observedPull({ draft: false }),
        pullRequest: { ...observedPull({ draft: false }).pullRequest, author: { id: 5, login: 'x', type: 'User' } },
      },
    }),
  });
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  assert.deepEqual(readinessAction({ evaluation: disputed, view: placed, observed: 'ready' }), {
    action: 'none',
    blocked: ['OWNERSHIP_DISPUTED'],
    notes: [],
    authorization: null,
  });
  const ready = evaluate();
  const unsent = (effectId: string) => ({
    effectId,
    action: 'mark-ready' as const,
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state: 'not-applied' as const,
    authorization: null,
    attempt: null,
    observation: { at, draft: true, headSha: head, code: null },
    settledAt: at,
    neverSent: true,
  });
  assert.equal(
    readinessAction({ evaluation: ready, view: view({ effects: [unsent('u1')] }), observed: 'draft' }).action,
    'mark-ready',
    'never sent: one automatic re-evaluation',
  );
  assert.deepEqual(
    readinessAction({ evaluation: ready, view: view({ effects: [unsent('u1'), unsent('u2')] }), observed: 'draft' }).blocked,
    ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'],
    'only once',
  );
});

test('the requirement set identity is canonical: the order of requirements, sources and modalities never changes it, every interpreted field does', () => {
  const base = checksOf();
  const requirement = (context: string, integrationId: number | null, strict: boolean, sources: string[]) => ({
    context,
    integrationId,
    sources,
    strict,
    sha: head,
    state: 'waiting' as const,
    results: [],
    otherOrigin: [],
    reasons: [],
  });
  const checks: ChecksEvaluation = {
    ...base,
    requiredSet: 'non-empty',
    requirements: [requirement('lint', 15368, false, ['ruleset:2', 'classic']), requirement('build', null, true, ['classic'])],
    modalities: [
      { type: 'required_status_checks', source: 'ruleset:2', interpretation: 'required-checks', merge: 'checks', reason: 'REQUIRED_STATUS_CHECKS', notes: [] },
      { type: 'pull_request', source: 'ruleset:1', interpretation: 'human-stage', notes: [] },
      { type: 'update', source: 'ruleset:3', interpretation: 'merge-blocking', merge: 'blocking', notes: [] },
    ],
    strict: { ...base.strict, sources: ['ruleset:2', 'classic'] },
  };
  assert.equal(
    requirementsIdentity(checks),
    'non-empty|build@*!<classic>,lint@15368<classic+ruleset:2>|pull_request:human-stage@ruleset:1,required_status_checks:required-checks/checks:REQUIRED_STATUS_CHECKS@ruleset:2,update:merge-blocking/blocking:@ruleset:3|strict:classic+ruleset:2',
  );
  const reordered: ChecksEvaluation = {
    ...checks,
    requirements: [...checks.requirements].reverse().map(item => ({ ...item, sources: [...item.sources].reverse() })),
    modalities: [...checks.modalities].reverse(),
    strict: { ...checks.strict, sources: [...checks.strict.sources].reverse() },
  };
  assert.equal(requirementsIdentity(reordered), requirementsIdentity(checks));
  assert.equal(evaluate({ checks }).basis.requirements, requirementsIdentity(checks), 'the basis carries the identity of the checks it read');
  assert.equal(evaluate({ checks: null }).basis.requirements, null);
});

test('a basis read without checks keeps only what the publication knows; the fingerprint ignores the instant of the evaluation and of the checks', () => {
  const unread = evaluate({ checks: null });
  assert.deepEqual(unread.basis, {
    pullRequest: 7,
    nodeId: 'PR_node7',
    headSha: null,
    baseRef: null,
    baseTip: null,
    strict: false,
    requirements: null,
    verifiedHead: head,
    contentSha256: readyPublication(workId).verified!.contentSha256,
    checksAt: null,
    checksOutcome: null,
    draft: null,
  });
  const ready = evaluate();
  assert.deepEqual(
    [ready.basis.baseRef, ready.basis.baseTip, ready.basis.strict, ready.basis.checksOutcome, ready.basis.draft],
    ['main', 'b'.repeat(40), false, 'satisfied', true],
  );
  const later = { ...ready, at: '2026-11-16T00:00:00.000Z', basis: { ...ready.basis, checksAt: '2026-11-16T00:00:00.000Z' } };
  assert.equal(readinessFingerprint(later), readinessFingerprint(ready));
  assert.notEqual(readinessFingerprint({ ...ready, decision: 'unknown' }), readinessFingerprint(ready));
  assert.notEqual(readinessFingerprint({ ...ready, basis: { ...ready.basis, headSha: 'e'.repeat(40) } }), readinessFingerprint(ready));
});

test('the next step names what blocks: a conversion in flight, a disputed ownership, an authorization to ask for, or the current readiness', () => {
  const ready = evaluate();
  const notReady = evaluate({ facts: { queue: { pending: true }, correction: { consumed: false } }, checks: checksOf({ mergeable: false }) });
  const step = (
    internal: ReadinessView['internal'],
    latest: ReadinessEvaluation,
    blocked: string[] = [],
    effect: ReadinessView['effect'] = null,
    observed: ReadinessView['flag']['observed'] = 'ready',
  ) => readinessNextStep({ internal, flag: { observed }, effect, latest }, blocked);
  const effect = (state: NonNullable<ReadinessView['effect']>['state']): ReadinessView['effect'] => ({
    effectId: 'e1',
    action: 'mark-ready',
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state,
    authorization: null,
    attempt: null,
    observation: null,
    settledAt: null,
  });
  for (const state of ['intended', 'attempted'] as const)
    assert.match(step('ready', ready, ['OWNERSHIP_DISPUTED'], effect(state)), /^A conversion was sent or may have been sent/);
  for (const state of ['confirmed', 'not-applied'] as const) assert.match(step('ready', ready, [], effect(state)), /^Ready for human review/);
  for (const observed of ['draft', 'unknown'] as const)
    assert.match(step('ready', ready, [], null, observed), /^Internally ready, but the Factory has not yet observed the PR out of draft/);
  assert.match(
    step('ready', ready, ['OWNERSHIP_DISPUTED', 'CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']),
    /^The pull request no longer matches the Factory's own/,
  );
  assert.match(step('ready', ready, ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']), /^The conversion was not applied.*factory authorize-readiness/);
  assert.match(step('unknown', ready), /^Readiness is not confirmed/);
  assert.equal(step('not-ready', notReady), 'Not ready: MERGE_CONFLICT, ACTIVITY_PENDING, CORRECTION_OPEN.');
  const many = {
    ...notReady,
    reasons: Array.from({ length: 10 }, (_, index) => ({ area: 'impediment' as const, certainty: 'confirmed' as const, code: `C${index}` })),
  };
  assert.equal(step('not-ready', many), 'Not ready: C0, C1, C2, C3, C4, C5, C6, C7.', 'at most eight reasons');
  const uncertain = { ...notReady, reasons: [...notReady.reasons, { area: 'checks' as const, certainty: 'uncertain' as const, code: 'CHECKS_NOT_EVALUATED' }] };
  assert.doesNotMatch(step('not-ready', uncertain), /CHECKS_NOT_EVALUATED/, 'only confirmed reasons are named');
});

const reason = (area: ReadinessReason['area'], certainty: ReadinessReason['certainty'], code: string, subject?: string): ReadinessReason => ({
  area,
  certainty,
  code,
  ...(subject !== undefined ? { subject } : {}),
});
const checksWith = (overrides: Partial<ChecksEvaluation>, pullRequest: Partial<ChecksEvaluation['pullRequest']> = {}): ChecksEvaluation => {
  const base = checksOf();
  return { ...base, ...overrides, pullRequest: { ...base.pullRequest, ...pullRequest } };
};

test('each reason carries its area, certainty, code and subject only when it names one', () => {
  assert.deepEqual(evaluate({ facts: { result: 'cancelled' } }).reasons, [reason('ownership', 'confirmed', 'WORK_NOT_CURRENT')]);
  assert.deepEqual(evaluate({ facts: { current: false } }).reasons, [reason('ownership', 'confirmed', 'WORK_NOT_CURRENT')]);
  assert.deepEqual(evaluate({ facts: { publication: { ...readyPublication(workId), state: 'requested' } } }).reasons, [
    reason('publication', 'confirmed', 'OWN_PULL_REQUEST_NOT_PUBLISHED', 'requested'),
  ]);
  assert.deepEqual(evaluate({ facts: { publication: { ...readyPublication(workId), description: null } } }).reasons, [
    reason('publication', 'confirmed', 'DESCRIPTION_NOT_CONFORMANT'),
  ]);
  assert.deepEqual(evaluate({ checks: null }).reasons, [reason('checks', 'uncertain', 'CHECKS_NOT_EVALUATED')]);
  assert.deepEqual(evaluate({ checks: checksWith({}, { number: 8 }) }).reasons, [reason('checks', 'uncertain', 'CHECKS_OF_ANOTHER_PULL_REQUEST')]);
  assert.deepEqual(evaluate({ installation: 'reconciliation-required' }).reasons, [
    reason('installation', 'uncertain', 'INSTALLATION_RECONCILIATION_REQUIRED'),
  ]);
  const impediments = Array.from({ length: 33 }, (_, index) => ({ code: `I${index}`, scope: 'work' as const, owner: 'operator' as const, nextStep: 'x' }));
  const blocked = evaluate({ facts: { impediments } }).reasons;
  assert.equal(blocked.length, 32, 'at most 32 impediments');
  assert.deepEqual(blocked[0], reason('impediment', 'confirmed', 'I0'));
});

test('a Work without publication reads its basis from the checks alone, or from nothing', () => {
  const alone = evaluate({ facts: { publication: null } });
  assert.deepEqual(alone.reasons, [
    reason('publication', 'confirmed', 'OWN_PULL_REQUEST_NOT_PUBLISHED', 'none'),
    reason('content', 'confirmed', 'CONTENT_NOT_VERIFIED'),
  ]);
  assert.deepEqual([alone.basis.pullRequest, alone.basis.nodeId, alone.basis.verifiedHead, alone.basis.contentSha256], [7, '', null, null]);
  const nothing = evaluate({ facts: { publication: null }, checks: null });
  assert.deepEqual([nothing.basis.pullRequest, nothing.basis.nodeId], [0, '']);
  const unverified = evaluate({ facts: { publication: { ...readyPublication(workId), verified: null } } });
  assert.deepEqual(unverified.reasons, [reason('content', 'confirmed', 'CONTENT_NOT_VERIFIED')]);
  assert.deepEqual([unverified.basis.verifiedHead, unverified.basis.contentSha256], [null, null]);
});

test('a newer basis waiting to be published, or a verified content that differs from the basis Execution, is not ready', () => {
  assert.deepEqual(evaluate({ facts: { publication: { ...readyPublication(workId), basisExecutionId: 'older-execution' } } }).reasons, [
    reason('publication', 'confirmed', 'PUBLICATION_BASIS_PENDING'),
  ]);
  const published = readyPublication(workId);
  assert.deepEqual(evaluate({ facts: { publication: { ...published, verified: { ...published.verified!, contentSha256: '0'.repeat(64) } } } }).reasons, [
    reason('content', 'confirmed', 'VERIFIED_CONTENT_MISMATCH'),
  ]);
  const otherHead = { ...published, verified: { ...published.verified!, head: 'e'.repeat(40) } };
  assert.deepEqual(evaluate({ facts: { publication: otherHead }, checks: null }).reasons, [
    reason('content', 'confirmed', 'VERIFIED_CONTENT_MISMATCH'),
    reason('checks', 'uncertain', 'CHECKS_NOT_EVALUATED'),
  ]);
  assert.deepEqual(evaluate({ facts: { execution: null } }).reasons, [reason('content', 'confirmed', 'VERIFIED_BASIS_NOT_FOUND')]);
  const earlier = basisExecution('earlier-execution', 'e'.repeat(40));
  assert.deepEqual(evaluate({ facts: { previousExecutions: [earlier] } }).reasons, [], 'only the verified basis Execution is compared');
  const execution = basisExecution();
  const failing = {
    ...execution,
    review: {
      ...execution.review!,
      verification: { ...execution.review!.verification!, status: 'not-verified' as const, reasons: Array.from({ length: 20 }, (_, index) => `G${index}`) },
    },
  };
  const reasons = evaluate({ facts: { execution: failing } }).reasons;
  assert.equal(reasons.length, 16, 'at most 16 content reasons');
  assert.deepEqual(reasons[0], reason('content', 'confirmed', 'CONTENT_NOT_VERIFIED', 'REVIEW_NOT_VERIFIED'));
});

test('a merged, closed or not-applicable pull request is closed; each checks reason goes to its own area', () => {
  assert.deepEqual(evaluate({ checks: checksWith({}, { merged: true }) }).reasons, [reason('closed', 'confirmed', 'PULL_REQUEST_MERGED')]);
  assert.deepEqual(evaluate({ checks: checksWith({}, { state: 'closed' }) }).reasons, [reason('closed', 'confirmed', 'PULL_REQUEST_CLOSED')]);
  assert.deepEqual(evaluate({ checks: checksWith({ outcome: 'not-applicable' }) }).reasons, [reason('closed', 'confirmed', 'PULL_REQUEST_CLOSED')]);
  assert.deepEqual(evaluate({ checks: checksWith({ reasons: [{ category: 'closed', code: 'PULL_REQUEST_CLOSED' }] }) }).reasons, []);
  assert.deepEqual(evaluate({ checks: checksWith({}, { headSha: null }) }).reasons, [reason('content', 'confirmed', 'HEAD_NOT_VERIFIED_CONTENT', 'unknown')]);
  const reasons = evaluate({
    checks: checksWith({
      outcome: 'indeterminate',
      reasons: [
        { category: 'ownership', code: 'HEAD_NOT_LINKED_BY_FACTORY', subject: 'e'.repeat(40) },
        { category: 'ownership', code: 'AUTHOR_NOT_FACTORY_APP' },
        { category: 'wait', code: 'REQUIRED_CHECK_PENDING', subject: 'build' },
        { category: 'strict', code: 'STRICT_BRANCH_BEHIND_BASE' },
        { category: 'merge', code: 'RULE', subject: 'update' },
      ],
    }),
  }).reasons;
  assert.deepEqual(reasons, [
    reason('content', 'confirmed', 'CHECKS_HEAD_NOT_LINKED_BY_FACTORY', 'e'.repeat(40)),
    reason('ownership', 'confirmed', 'CHECKS_AUTHOR_NOT_FACTORY_APP'),
    reason('checks', 'confirmed', 'CHECKS_REQUIRED_CHECK_PENDING', 'build'),
    reason('checks', 'uncertain', 'CHECKS_STRICT_BRANCH_BEHIND_BASE'),
    reason('merge', 'confirmed', 'MERGE_BLOCKED_RULE', 'update'),
  ]);
  assert.deepEqual(evaluate({ checks: checksWith({ outcome: 'waiting' }) }).reasons, [reason('checks', 'uncertain', 'CHECKS_NOT_SATISFIED', 'waiting')]);
});

test('mergeability is confirmed absent only from a complete read', () => {
  const complete = checksOf().completeness;
  assert.deepEqual(evaluate({ checks: checksWith({ completeness: { ...complete, pullRequest: 'incomplete' }, conflict: 'none' }) }).reasons, [
    reason('conflict', 'uncertain', 'MERGEABILITY_UNKNOWN'),
  ]);
  assert.deepEqual(evaluate({ checks: checksWith({ conflict: 'conflict' }) }).reasons, [reason('conflict', 'confirmed', 'MERGE_CONFLICT')]);
  assert.deepEqual(evaluate({ checks: checksWith({ conflict: 'unknown' }) }).reasons, [reason('conflict', 'uncertain', 'MERGEABILITY_UNKNOWN')]);
});

test('dependencies are satisfied only by a current evaluation; activity, recovery, correction and scope updates are concurrency', () => {
  const latest = facts().dependencies.latest!;
  assert.deepEqual(evaluate({ facts: { dependencies: { latest: null, lastComplete: null } } }).reasons, [
    reason('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CURRENT'),
    reason('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CONFIRMED', 'not-evaluated'),
  ]);
  assert.deepEqual(evaluate({ facts: { dependencies: { latest: { ...latest, conclusion: 'inconclusive' }, lastComplete: null } } }).reasons, [
    reason('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CONFIRMED', 'inconclusive'),
  ]);
  assert.deepEqual(evaluate({ facts: { dependencies: { latest: { ...latest, conclusion: 'pending' }, lastComplete: null } } }).reasons, [
    reason('dependencies', 'confirmed', 'DEPENDENCIES_PENDING'),
  ]);
  const stackedOn = { work_id: 'w-base', label: '#2', url: 'u', pullRequest: 8, branch: 'factory/2-b' };
  assert.deepEqual(
    evaluate({ facts: { dependencies: { latest: { ...latest, conclusion: 'pending', stackedOn }, lastComplete: null } } }).reasons,
    [],
    'a Stacked Work may be ready while its Base is open',
  );
  assert.deepEqual(evaluate({ facts: { dependencies: { latest: { ...latest, conclusion: 'inconclusive', stackedOn }, lastComplete: null } } }).reasons, [
    reason('dependencies', 'uncertain', 'DEPENDENCIES_NOT_CONFIRMED', 'inconclusive'),
  ]);
  assert.deepEqual(
    evaluate({
      facts: {
        execution: { ...basisExecution(), state: 'started', end: null },
        queue: { pending: true },
        pendingRecovery: { questionId: 'q1' },
        correction: { consumed: false },
        scopeUpdates: [{ state: 'pending' }],
      },
    }).reasons.filter(item => item.area === 'concurrency'),
    [
      reason('concurrency', 'confirmed', 'ACTIVITY_UNSETTLED', 'seeded-execution'),
      reason('concurrency', 'confirmed', 'ACTIVITY_PENDING'),
      reason('concurrency', 'confirmed', 'RECOVERY_PENDING'),
      reason('concurrency', 'confirmed', 'CORRECTION_OPEN'),
      reason('concurrency', 'confirmed', 'SCOPE_UPDATE_NOT_CONSUMED'),
    ],
  );
  assert.deepEqual(evaluate({ facts: { scopeUpdates: [{ state: 'consumed' }], correction: { consumed: true } } }).reasons, []);
});

test('a Hold occupying the Slot replaces RECOVERY_PENDING with EXECUTION_HELD and keeps ACTIVITY_UNSETTLED', () => {
  const held = {
    ...basisExecution('e-held'),
    state: 'held',
    end: null,
    slot: { held: true, capacity: 1, reservedAt: at, releasedAt: null },
    held: {
      code: 'START_SANDBOX_START_UNCONFIRMED',
      phase: 'prepared',
      at,
      nextStep: unconfirmedStartNextStep,
    },
  } as ExecutionView;
  const hold = { executionId: 'e-held', code: 'START_SANDBOX_START_UNCONFIRMED' };
  const concurrency = (overrides: Partial<ReadinessFacts>) => evaluate({ facts: overrides }).reasons.filter(item => item.area === 'concurrency');
  assert.deepEqual(
    concurrency({ execution: held, pendingRecovery: { reason: 'self-recovery' }, heldExecution: hold }),
    [reason('concurrency', 'confirmed', 'ACTIVITY_UNSETTLED', 'e-held'), reason('concurrency', 'confirmed', 'EXECUTION_HELD')],
    'the pending Recovery does not run while the Hold occupies the Slot: the Hold replaces it and the unsettled activity stays',
  );
  assert.deepEqual(
    concurrency({ execution: held, heldExecution: hold }),
    [reason('concurrency', 'confirmed', 'ACTIVITY_UNSETTLED', 'e-held'), reason('concurrency', 'confirmed', 'EXECUTION_HELD')],
    'a Hold occupying the Slot is shown with or without a pending Recovery',
  );
  assert.deepEqual(
    concurrency({ pendingRecovery: { reason: 'self-recovery' } }),
    [reason('concurrency', 'confirmed', 'RECOVERY_PENDING')],
    'without a Hold, a pending Recovery is announced as before',
  );
  assert.deepEqual(
    concurrency({ execution: held, pendingRecovery: { reason: 'self-recovery' }, heldExecution: null }),
    [reason('concurrency', 'confirmed', 'ACTIVITY_UNSETTLED', 'e-held'), reason('concurrency', 'confirmed', 'RECOVERY_PENDING')],
    'a held Execution without a Hold occupying the Slot is no EXECUTION_HELD',
  );
  assert.deepEqual(evaluate({ facts: { execution: held, pendingRecovery: { reason: 'self-recovery' }, heldExecution: hold } }).decision, 'not-ready');
});

test('an Execution is unsettled while reserved, started, held, holding its slot or ended without confirmed cessation', () => {
  const unsettled = (execution: Partial<ExecutionView>) =>
    evaluate({ facts: { execution: { ...basisExecution(), ...execution }, previousExecutions: [basisExecution()] } }).reasons.some(
      item => item.code === 'ACTIVITY_UNSETTLED',
    );
  assert.equal(unsettled({ state: 'reserved', end: null }), true);
  assert.equal(unsettled({ state: 'held', end: null }), true);
  assert.equal(unsettled({ state: 'ended', end: null }), true);
  assert.equal(unsettled({ end: { ...basisExecution().end!, cessation: 'unconfirmed' as const } }), true);
  assert.equal(unsettled({ state: 'released', end: null }), false);
  assert.equal(unsettled({}), false);
});

test('two bases differ by any identity field; the base tip counts only under strict', () => {
  const basis = evaluate().basis;
  assert.ok(!sameBasis(basis, { ...basis, pullRequest: 8 }));
  assert.ok(!sameBasis(basis, { ...basis, verifiedHead: 'e'.repeat(40) }));
  assert.ok(!sameBasis(basis, { ...basis, contentSha256: '0'.repeat(64) }));
  assert.ok(!sameBasis(basis, { ...basis, strict: true }));
  const strict = { ...basis, strict: true };
  assert.ok(sameBasis(strict, { ...strict }));
});

test('the conversion follows only what the evaluation and the flag the Factory placed allow', () => {
  const ready = evaluate();
  const notReady = evaluate({ checks: checksOf({ mergeable: false }) });
  const placed = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  const none = { action: 'none', blocked: [], notes: [], authorization: null };
  assert.deepEqual(readinessAction({ evaluation: notReady, view: view(), observed: 'draft' }), none, 'already draft');
  assert.deepEqual(readinessAction({ evaluation: notReady, view: placed, observed: 'unknown' }), none);
  assert.deepEqual(readinessAction({ evaluation: ready, view: view(), observed: 'unknown' }), none);
  assert.deepEqual(readinessAction({ evaluation: notReady, view: placed, observed: 'ready' }), {
    ...none,
    action: 'convert-to-draft',
  });
  const legacy = { request_id: 'op-1', at, reason: 'restore', purpose: 'human-draft' as const, binding: { kind: 'human-draft' as const } };
  assert.deepEqual(
    readinessAction({ evaluation: ready, view: view({ authorization: legacy }), observed: 'draft' }),
    { ...none, action: 'mark-ready' },
    'an authorization of a release that respected a human draft is never consumed',
  );
});

test('only the latest conversion of the wanted action, and only its own never-sent attempts, decide a repetition', () => {
  const ready = evaluate();
  const effect = (effectId: string, action: 'mark-ready' | 'convert-to-draft', state: 'not-applied' | 'confirmed', neverSent: boolean) => ({
    effectId,
    action,
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state,
    authorization: null,
    attempt: null,
    observation: null,
    settledAt: at,
    neverSent,
  });
  const act = (effects: ReturnType<typeof effect>[], authorization: ReadinessView['authorization'] = null) =>
    readinessAction({ evaluation: ready, view: view({ effects, authorization }), observed: 'draft' });
  assert.equal(act([effect('e1', 'mark-ready', 'not-applied', false), effect('e2', 'mark-ready', 'confirmed', false)]).action, 'mark-ready');
  assert.equal(act([effect('e1', 'convert-to-draft', 'not-applied', false)]).action, 'mark-ready');
  assert.equal(act([effect('e1', 'convert-to-draft', 'not-applied', true), effect('e2', 'mark-ready', 'not-applied', true)]).action, 'mark-ready');
  const wrongPurpose = {
    request_id: 'op-2',
    at,
    reason: 'retry',
    purpose: 'human-draft' as const,
    binding: { kind: 'not-applied' as const, effectId: 'e1' },
  };
  assert.deepEqual(act([effect('e1', 'mark-ready', 'not-applied', false)], wrongPurpose).blocked, ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']);
});

test('only a ready no Factory effect explains is human, never with an unknown flag', () => {
  const factory = (flag: 'draft' | 'ready') => view({ flag: { factory: flag, origin: 'readiness-effect', at, observed: flag, observedAt: at } });
  assert.equal(isHumanReady(factory('draft'), 'draft'), false);
  assert.equal(isHumanReady(factory('ready'), 'ready'), false);
  assert.equal(isHumanReady(factory('ready'), 'draft'), false, 'a draft over the Factory ready is not human: the Factory takes it out of draft');
  assert.equal(isHumanReady(factory('ready'), 'unknown'), false);
  assert.equal(isHumanReady(factory('draft'), 'unknown'), false);
});

test('a confirmed merge block names the other confirmed reasons, at most eight, unless the readiness is confirmed', () => {
  const latest = evaluate();
  const step = (internal: ReadinessView['internal'], reasons: ReadinessReason[]) =>
    readinessNextStep({ internal, flag: { observed: 'ready' }, effect: null, latest: { ...latest, reasons } }, []);
  const merge = reason('merge', 'confirmed', 'MERGE_BLOCKED_RULE', 'update');
  const blocks = (rules: string, codes: string) =>
    `Not ready. The base protection blocks a human merge of this pull request for anyone without bypass: ${rules}. Operator: adjust the base ` +
    'protection (that rule of that ruleset or branch protection) so that a human can merge the pull request; the Factory does not use or recommend a bypass, never approves and never merges. ' +
    'Next re-evaluation: while this blocks, the base rules are read again from the next polling cycle on (a cycle that already spent the ' +
    `full-read budget defers it); once a human can merge, readiness is decided on the cycle that reads it, without a command.${codes}`;
  assert.equal(step('not-ready', [merge]), blocks('update (RULE)', ''));
  const others = Array.from({ length: 9 }, (_, index) => reason('impediment', 'confirmed', `C${index}`));
  assert.equal(
    step('not-ready', [merge, reason('merge', 'confirmed', 'MERGE_BLOCKED_OTHER'), reason('checks', 'uncertain', 'U'), ...others]),
    blocks('update (RULE), unknown (OTHER)', ' Also not ready: C0, C1, C2, C3, C4, C5, C6, C7.'),
  );
  assert.match(step('ready', [merge]), /^Ready for human review/);
  assert.match(step('unknown', [reason('merge', 'uncertain', 'MERGE_BLOCKED_RULE')]), /^Readiness is not confirmed/);
  assert.match(step('not-ready', [reason('merge', 'confirmed', 'X_MERGE_BLOCKED_RULE')]), /: unknown \(X_MERGE_BLOCKED_RULE\)\./);
});

test('a declared gate not passed blocks mark-ready until the observed label matches, and a label divergence never returns the PR to draft', () => {
  const publicationWith = (gates: { id: string; outcome: string; reason: string | null }[]) => ({
    ...readyPublication(workId),
    verified: { ...readyPublication(workId).verified!, gates },
  });
  const failed = publicationWith([{ id: 'test-ci', outcome: 'failed', reason: 'red' }]);
  const passed = publicationWith([{ id: 'test-ci', outcome: 'passed', reason: null }]);
  const missing = evaluate({ facts: { publication: failed }, checks: checksOf({ labels: [] }) });
  assert.deepEqual(missing.gateLabel, { wanted: true, present: false });
  assert.equal(missing.decision, 'ready', 'the label is no readiness reason: the existing evidence stays ready');
  assert.equal(gateLabelDiffers(missing), true);
  assert.equal(gateLabelWrite(missing), 'add');
  assert.equal(readinessRecheck(missing, { ...view(), internal: 'ready' }, readinessAction({ evaluation: missing, view: view(), observed: 'draft' })), true);
  assert.deepEqual(readinessAction({ evaluation: missing, view: view(), observed: 'draft' }), {
    action: 'none',
    blocked: ['DECLARED_GATE_LABEL_PENDING'],
    notes: [],
    authorization: null,
  });
  assert.match(readinessNextStep({ ...view(), internal: 'ready', effect: null, latest: missing }, ['DECLARED_GATE_LABEL_PENDING']), /factory:gate-not-passed/);
  const labelled = evaluate({ facts: { publication: failed }, checks: checksOf({ labels: [gateNotPassedLabel] }) });
  assert.deepEqual(labelled.gateLabel, { wanted: true, present: true });
  assert.equal(gateLabelDiffers(labelled), false);
  assert.equal(gateLabelWrite(labelled), null);
  assert.equal(readinessAction({ evaluation: labelled, view: view(), observed: 'draft' }).action, 'mark-ready');
  // The all-passed verified content takes the label off, and a label divergence never converts a ready PR back to draft.
  const stale = evaluate({ facts: { publication: passed }, checks: checksOf({ labels: [gateNotPassedLabel] }) });
  assert.deepEqual(stale.gateLabel, { wanted: false, present: true });
  assert.equal(gateLabelWrite(stale), 'remove');
  const ready = view({ flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  const action = readinessAction({ evaluation: stale, view: ready, observed: 'ready' });
  assert.deepEqual([action.action, action.blocked], ['none', []], 'never convert-to-draft for the label: the PR stays ready');
  assert.equal(readinessRecheck(stale, { ...view(), internal: 'ready' }, action), true, 'the label removal is rechecked');
  const clean = evaluate({ facts: { publication: passed }, checks: checksOf({ labels: [] }) });
  assert.equal(readinessAction({ evaluation: clean, view: view(), observed: 'draft' }).action, 'mark-ready');
  const none = evaluate({ facts: { publication: readyPublication(workId) }, checks: checksOf({ labels: [] }) });
  assert.deepEqual(none.gateLabel, { wanted: false, present: false }, 'no gate declared: no label');
  // An unread PR has no observed label: nothing is written and nothing is confirmed different.
  const unread = evaluate({ checks: null, facts: { publication: failed } });
  assert.deepEqual(unread.gateLabel, { wanted: true, present: null });
  assert.equal(gateLabelDiffers(unread), false);
  assert.equal(gateLabelWrite(unread), null);
  // An explanation recorded before labels existed carries no `labels` field: the label is unread, never a crash.
  const legacy = checksOf();
  delete (legacy.pullRequest as { labels?: unknown }).labels;
  const recordedBefore = evaluate({ checks: legacy, facts: { publication: failed } });
  assert.deepEqual(recordedBefore.gateLabel, { wanted: true, present: null });
  assert.equal(gateLabelDiffers(recordedBefore), false);
  assert.equal(gateLabelWrite(recordedBefore), null);
  // The planned conversion only becomes mark-ready when this pass wrote the label the PR was waiting for.
  const plannedBlocked = { action: 'none' as const, blocked: ['DECLARED_GATE_LABEL_PENDING'] };
  assert.equal(conversionToApply({ planned: plannedBlocked, decided: { action: 'mark-ready' }, labelWrite: 'add' }), 'mark-ready');
  assert.equal(conversionToApply({ planned: plannedBlocked, decided: { action: 'mark-ready' }, labelWrite: null }), null);
  assert.equal(conversionToApply({ planned: plannedBlocked, decided: { action: 'mark-ready' }, labelWrite: 'remove' }), 'mark-ready');
  assert.equal(conversionToApply({ planned: { action: 'mark-ready', blocked: [] }, decided: { action: 'none' }, labelWrite: 'add' }), null);
  assert.equal(conversionToApply({ planned: { action: 'mark-ready', blocked: [] }, decided: { action: 'mark-ready' }, labelWrite: null }), 'mark-ready');
  assert.equal(
    conversionToApply({ planned: { action: 'convert-to-draft', blocked: [] }, decided: { action: 'mark-ready' }, labelWrite: 'add' }),
    null,
    'a label write never explains a different planned conversion',
  );
});

test('a conversion a transient failure left not applied is repeated by itself up to 3 times on the same basis and direction, then asks', () => {
  const ready = evaluate();
  type Attempt = NonNullable<ReadinessView['effects'][number]['attempt']>;
  const failed = (effectId: string, attempt: Attempt | null, overrides: Partial<ReadinessView['effects'][number]> = {}): ReadinessView['effects'][number] => ({
    effectId,
    action: 'mark-ready',
    reason: 'READY',
    basis: ready.basis,
    intendedAt: at,
    state: 'not-applied',
    authorization: null,
    sendingAt: at,
    attempt,
    observation: { at, draft: true, headSha: head, code: null },
    settledAt: at,
    ...overrides,
  });
  const graphql: Attempt = { at, outcome: 'known-failure', code: 'GITHUB_GRAPHQL_ERROR', revocation: 'revoked', message: 'Something went wrong' };
  const lost: Attempt = { at, outcome: 'unknown', code: 'GITHUB_TRANSPORT_UNAVAILABLE', revocation: 'unknown' };
  const act = (effects: ReadinessView['effects'], authorization: ReadinessView['authorization'] = null) =>
    readinessAction({ evaluation: ready, view: view({ effects, authorization }), observed: 'draft' });
  const repeated = { action: 'mark-ready', blocked: [], notes: [], authorization: null };
  for (const attempt of [graphql, lost]) {
    const runs = [1, 2, 3].map(count => Array.from({ length: count }, (_, index) => failed(`e${index}`, attempt)));
    for (const effects of runs) assert.deepEqual(act(effects), repeated, `${attempt.code}: repetition ${effects.length} needs no authorization`);
    const exhausted = [...runs[2]!, failed('e3', attempt)];
    assert.deepEqual(
      act(exhausted),
      { ...repeated, action: 'none', blocked: ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'], awaiting: { effectId: 'e3', action: 'mark-ready' } },
      `${attempt.code}: after the third repetition, the authorization is required as before`,
    );
  }
  assert.equal(act([failed('e0', lost), failed('e1', graphql), failed('e2', lost)]).action, 'mark-ready', 'both transient failures count together');
  const typed: Attempt = {
    at,
    outcome: 'known-failure',
    code: 'GITHUB_GRAPHQL_FORBIDDEN',
    revocation: 'revoked',
    message: 'Resource not accessible by integration',
  };
  const denied: Attempt = { at, outcome: 'known-failure', code: 'GITHUB_ACCESS_DENIED', revocation: 'revoked' };
  for (const attempt of [typed, denied])
    assert.deepEqual(act([failed('e0', attempt)]).blocked, ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'], `${attempt.code} asks at once`);
  assert.deepEqual(
    act([failed('e0', denied), failed('e1', graphql)]).blocked,
    ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'],
    'a run that a known failure started is not repeated by itself',
  );
  const moved = failed('e0', graphql, { basis: { ...ready.basis, headSha: 'e'.repeat(40) } });
  assert.equal(act([moved, moved, moved, failed('e3', graphql)]).action, 'mark-ready', 'only the failures on the same basis count: a new basis starts again');
  const other = failed('e0', graphql, { action: 'convert-to-draft' });
  assert.equal(act([failed('e0', graphql), failed('e1', graphql), other, failed('e2', graphql)]).action, 'mark-ready', 'the other direction does not count');
  assert.equal(
    act([failed('e0', graphql), failed('e1', graphql), failed('e2', graphql, { state: 'confirmed' }), failed('e3', graphql)]).action,
    'mark-ready',
    'a confirmed conversion in between ends the run',
  );
  const authorized = (effectId: string) =>
    ({ request_id: 'op-1', at, reason: 'retry', purpose: 'repeat-conversion', binding: { kind: 'not-applied', effectId } }) as const;
  const answered = [...Array.from({ length: 4 }, (_, index) => failed(`e${index}`, graphql)), failed('e4', graphql, { authorization: 'op-1' })];
  assert.deepEqual(
    act(answered).blocked,
    ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED'],
    'the attempt an operator authorized failed again: it asks again, never repeated by itself',
  );
  assert.equal(act(answered, authorized('e4')).authorization, 'op-1', 'a new authorization repeats it once more');
  const unsent = failed('u1', null, { sendingAt: null, neverSent: true });
  assert.equal(act([unsent]).action, 'mark-ready', 'a conversion that never left keeps its one automatic re-evaluation');
  assert.deepEqual(act([failed('u0', null, { sendingAt: null, neverSent: true }), unsent]).blocked, ['CONVERSION_NOT_APPLIED_AUTHORIZATION_REQUIRED']);
});

test('the transient repetition also takes the PR back to draft, and an unknown flag converts nothing', () => {
  const lostReadiness = evaluate({ facts: { correction: { consumed: false } } });
  const placed = (effects: ReadinessView['effects']) =>
    view({ effects, flag: { factory: 'ready', origin: 'readiness-effect', at, observed: 'ready', observedAt: at } });
  const failed = (effectId: string): ReadinessView['effects'][number] => ({
    effectId,
    action: 'convert-to-draft',
    reason: 'READINESS_LOST:CORRECTION_OPEN',
    basis: lostReadiness.basis,
    intendedAt: at,
    state: 'not-applied',
    authorization: null,
    sendingAt: at,
    attempt: { at, outcome: 'known-failure', code: 'GITHUB_GRAPHQL_ERROR', revocation: 'revoked' },
    observation: { at, draft: false, headSha: head, code: null },
    settledAt: at,
  });
  const three = ['e0', 'e1', 'e2'].map(failed);
  assert.equal(readinessAction({ evaluation: lostReadiness, view: placed(three), observed: 'ready' }).action, 'convert-to-draft');
  assert.deepEqual(readinessAction({ evaluation: lostReadiness, view: placed([...three, failed('e3')]), observed: 'ready' }).awaiting, {
    effectId: 'e3',
    action: 'convert-to-draft',
  });
  assert.deepEqual(readinessAction({ evaluation: lostReadiness, view: placed(three), observed: 'unknown' }), {
    action: 'none',
    blocked: [],
    notes: [],
    authorization: null,
  });
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { builderActivationPolicies, publicationPush, wipPush, type WorkingPhase } from '../../src/control/rules/builder-activation.js';

// The table of the Builder's activations in an Execution: one row per kind of activation, in an Execution that is or is not a Publication one.
const initial: WorkingPhase = { reconciliation: false, resumeReason: null, recovery: false, continuation: false };

test('the working activation edits, gets MCP, the Ticket, the Budget, a push of work in progress, the handoff and the Question channel', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'working', publication: false, phase: initial }), {
    base: 'edit',
    mcp: true,
    ticket: true,
    budget: true,
    push: 'wip',
    handoff: true,
    question: true,
    phaseId: 'builder-initial',
  });
});

test('the working activation of a Publication Execution is publish-only, with the Publication push, the Budget and the Question channel only', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'working', publication: true, phase: { ...initial, reconciliation: true, continuation: true } }), {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: true,
    phaseId: 'builder-publication',
  });
});

test('the phase of the working activation: reconciliation unless after an answered Question, then continuation, recovery, initial', () => {
  const phaseOf = (phase: Partial<WorkingPhase>) => builderActivationPolicies({ kind: 'working', publication: false, phase: { ...initial, ...phase } }).phaseId;
  assert.deepEqual(
    [
      phaseOf({ reconciliation: true, continuation: true, recovery: true }),
      phaseOf({ reconciliation: true, resumeReason: 'BUDGET_EXHAUSTED' }),
      phaseOf({ reconciliation: true, resumeReason: 'QUESTION_ANSWERED', continuation: true }),
      phaseOf({ reconciliation: true, resumeReason: 'QUESTION_ANSWERED', recovery: true }),
      phaseOf({ reconciliation: true, resumeReason: 'QUESTION_ANSWERED' }),
      phaseOf({ continuation: true, recovery: true }),
      phaseOf({ recovery: true }),
      phaseOf({}),
    ],
    [
      'builder-reconciliation',
      'builder-reconciliation',
      'builder-continuation',
      'builder-recovery',
      'builder-initial',
      'builder-continuation',
      'builder-recovery',
      'builder-initial',
    ],
  );
});

test('the successor of a planned swap gets the policies of the working activation, in the continuation phase', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'swapSuccessor', publication: false }), {
    base: 'edit',
    mcp: true,
    ticket: true,
    budget: true,
    push: 'wip',
    handoff: true,
    question: true,
    phaseId: 'builder-continuation',
  });
});

test('the successor of a planned swap in a Publication Execution gets the publish-only policies of its working activation', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'swapSuccessor', publication: true }), {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: true,
    phaseId: 'builder-continuation',
  });
});

test('the notice of a planned swap edits and pushes work in progress, with the Ticket and the Budget, never MCP, handoff or Question', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'swapNotice', publication: false }), {
    base: 'edit',
    mcp: false,
    ticket: true,
    budget: true,
    push: 'wip',
    handoff: false,
    question: false,
    phaseId: 'builder-swap-notice',
  });
});

test('the notice of a planned swap in a Publication Execution is publish-only with the Publication push, never work in progress', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'swapNotice', publication: true }), {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: false,
    phaseId: 'builder-swap-notice',
  });
});

test('the publication in the boot is publish-only with the Publication push and the Budget, in any Execution', () => {
  const policies = {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: false,
    phaseId: 'builder-publication',
  };
  assert.deepEqual(builderActivationPolicies({ kind: 'bootPublication', publication: false }), policies);
  assert.deepEqual(builderActivationPolicies({ kind: 'bootPublication', publication: true }), policies);
});

test('the correction of a Preservation gate refusal edits, with the Ticket, the Budget and the correction push, never MCP, handoff or Question', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'preservationCorrection', publication: false }), {
    base: 'edit',
    mcp: false,
    ticket: true,
    budget: true,
    push: 'correction',
    handoff: false,
    question: false,
    phaseId: 'builder-preservation',
  });
});

test('the correction of a Preservation gate refusal in a Publication Execution is publish-only with the Publication push', () => {
  assert.deepEqual(builderActivationPolicies({ kind: 'preservationCorrection', publication: true }), {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: false,
    phaseId: 'builder-preservation',
  });
});

test('the correction of a Description gate refusal is publish-only with the Publication push and the Budget, in any Execution', () => {
  const policies = {
    base: 'publish-only',
    mcp: false,
    ticket: false,
    budget: true,
    push: 'publication',
    handoff: false,
    question: false,
    phaseId: 'builder-publication',
  };
  assert.deepEqual(builderActivationPolicies({ kind: 'descriptionCorrection', publication: false }), policies);
  assert.deepEqual(builderActivationPolicies({ kind: 'descriptionCorrection', publication: true }), policies);
});

test('the push of work in progress sends HEAD to the Work branch without a lease', () => {
  assert.deepEqual(wipPush({ branch: 'factory/7-x', head: 'a'.repeat(40), remote: 'origin' }), {
    branch: 'factory/7-x',
    head: 'a'.repeat(40),
    expected: null,
    remote: 'origin',
    wip: true,
  });
});

test('the Publication push leases the expected remote tip and carries the Visual evidence Work only when it is on', () => {
  const publication = { branch: 'factory/7-x', head: 'b'.repeat(40), expectedRemote: { state: 'present' as const, sha: 'c'.repeat(40) } };
  assert.deepEqual(publicationPush(publication, { remote: 'origin', visualEvidenceWork: 'w-1' }), {
    branch: 'factory/7-x',
    head: 'b'.repeat(40),
    remote: 'origin',
    expected: 'c'.repeat(40),
    visualEvidenceWork: 'w-1',
  });
  assert.deepEqual(publicationPush({ ...publication, expectedRemote: { state: 'absent' } }, { remote: 'origin', visualEvidenceWork: null }), {
    branch: 'factory/7-x',
    head: 'b'.repeat(40),
    remote: 'origin',
    expected: null,
  });
});

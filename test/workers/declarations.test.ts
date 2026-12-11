import assert from 'node:assert/strict';
import { test } from 'node:test';
import { declaredHandoff, declarationsSchema, resolvedDeclarationsSchema } from '../../src/workers/declarations.js';

// Ticket 794: the Factory trusts what the Builder declares about the gates. The declaration itself carries what the Builder ran and the
// result it declares, or that it did not run and why; nothing resolves it against an observed Bash result (no exit code, protected output,
// content snapshot or waiver of the Host's own record).
const gate = (extra: object = {}) => ({ id: 'test', source: '/artifacts/spec/v1/ticket.json#Tests', command: 'npm test', cwd: '/workspace', ...extra });

test('a gate declaration carries its own result: passed, or failed/not run with the reason the Builder gives', () => {
  const parsed = declarationsSchema.parse({
    gates: [
      gate({ status: 'passed' }),
      gate({ id: 'lint', status: 'failed', reason: 'two lint errors I did not fix' }),
      gate({ id: 'ci', status: 'not-run', reason: 'the CI job runs on GitHub only', requiredCheck: 'ci/build' }),
    ],
  });
  assert.deepEqual(declaredHandoff(parsed).gates, [
    {
      id: 'test',
      source: '/artifacts/spec/v1/ticket.json#Tests',
      command: 'npm test',
      cwd: '/workspace',
      requiredCheck: null,
      outcome: 'passed',
      reason: null,
    },
    {
      id: 'lint',
      source: '/artifacts/spec/v1/ticket.json#Tests',
      command: 'npm test',
      cwd: '/workspace',
      requiredCheck: null,
      outcome: 'failed',
      reason: 'two lint errors I did not fix',
    },
    {
      id: 'ci',
      source: '/artifacts/spec/v1/ticket.json#Tests',
      command: 'npm test',
      cwd: '/workspace',
      requiredCheck: 'ci/build',
      outcome: 'not-run',
      reason: 'the CI job runs on GitHub only',
    },
  ]);
  assert.equal(declarationsSchema.safeParse({ gates: [gate({ status: 'failed' })] }).success, false, 'a declared failure states its reason');
  assert.equal(declarationsSchema.safeParse({ gates: [gate({ status: 'not-run' })] }).success, false, 'a gate not run states its reason');
  assert.equal(declarationsSchema.safeParse({ gates: [gate({ status: 'run' })] }).success, false, 'there is no observed result to bind a run to');
  assert.equal(
    declarationsSchema.safeParse({ gates: [gate({ status: 'waived', reason: 'operator approved', authorization: { kind: 'question', questionId: '' } })] })
      .success,
    false,
    'a waiver is no longer a declaration: a gate that did not pass is declared failed or not run',
  );
  assert.equal(declarationsSchema.safeParse({ gates: [gate({ status: 'passed', exitCode: 0 })] }).success, false, 'the Builder declares no observed result');
  assert.equal(declarationsSchema.safeParse({ gates: [gate({ status: 'passed' }), gate({ status: 'passed' })] }).success, false, 'gate ids are unique');
});

test('treatments and a reconciliation summary keep their shape next to the declared gates', () => {
  const parsed = declarationsSchema.parse({
    treatments: [
      { round: 1, role: 'spec', findingId: 'S1', outcome: 'fixed', justification: 'Added the Rollback section.', evidence: 'docs/smoke.md#rollback' },
      {
        round: 1,
        role: 'standards',
        findingId: 'H1',
        outcome: 'not-adopted',
        justification: 'Heuristic; the Ticket fixes this file name.',
        authorization: { kind: 'preserved-source', reference: '/artifacts/spec/v1/ticket.json#body' },
      },
    ],
    gates: [gate({ status: 'passed' })],
    incorporation: { strategy: 'rebase', conflictsResolved: ['kept both docs sections'], humanFilesChanged: ['docs/smoke.md'] },
  });
  assert.deepEqual(
    declaredHandoff(parsed).treatments.map(item => [item.findingId, item.outcome, item.evidence, item.authorization?.kind ?? null]),
    [
      ['S1', 'fixed', 'docs/smoke.md#rollback', null],
      ['H1', 'not-adopted', null, 'preserved-source'],
    ],
  );
  assert.deepEqual(declaredHandoff(parsed).incorporation, {
    strategy: 'rebase',
    conflictsResolved: ['kept both docs sections'],
    humanFilesChanged: ['docs/smoke.md'],
  });
  assert.deepEqual(declaredHandoff(declarationsSchema.parse({})), { treatments: [], gates: [] }, 'nothing declared is no declaration');
});

test('the declarations the owner relays to Control are exactly the resolved ones, and nothing else parses', () => {
  const resolved = declaredHandoff(declarationsSchema.parse({ gates: [gate({ status: 'failed', reason: 'red' })], treatments: [] }));
  assert.deepEqual(resolvedDeclarationsSchema.parse(resolved), { treatments: [], gates: resolved.gates });
  assert.equal(
    resolvedDeclarationsSchema.safeParse({ ...resolved, gates: [{ ...resolved.gates[0], current: true }] }).success,
    false,
    'no Host-observed currency travels with a declaration',
  );
});

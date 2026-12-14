import assert from 'node:assert/strict';
import { test } from 'node:test';
import { impedimentOwner } from '../../src/control/rules/impediment-owner.js';
import { repositoryRemovalChange, repositoryRemovalImpeded, repositoryRemovedImpediment } from '../../src/control/rules/definition-removal.js';
import type { WorkView } from '../../src/control/types.js';

// Pure rule of a Work whose repository left the Factory definition in force: the Impediment the Operator resolves, its lift, and the next
// step that names the two exits (the flows cover the Control's decisions on it).
const at = '2026-12-14T10:00:00.000Z';
const work = (overrides: Partial<WorkView> = {}) =>
  ({
    work_id: 'w-1',
    result: 'open',
    repository: { repository: 'acme/project', repositoryId: 3, base: 'main' },
    impediments: [],
    ...overrides,
  }) as unknown as WorkView;
const otherImpediment = (code: string) => ({ code, scope: 'work' as const, owner: impedimentOwner(code), nextStep: '' });

test('the Impediment of a removed repository has a stable code, belongs to the Operator and names the two exits', () => {
  const change = repositoryRemovalChange(work(), { executableRepositories: ['acme/other'], at });
  assert.equal(change.kind, 'added');
  const added = change.kind === 'added' ? change.impediment : null;
  assert.equal(repositoryRemovedImpediment, 'REPOSITORY_REMOVED_FROM_DEFINITION');
  assert.deepEqual([added!.code, added!.owner, added!.scope, added!.since], [repositoryRemovedImpediment, 'operator', 'work', at]);
  assert.match(added!.nextStep, /acme\/project/);
  assert.match(added!.nextStep, /`repositories`/);
  assert.match(added!.nextStep, /`factory cancel w-1`/);
  assert.match(added!.nextStep, /`dependencyRepositories`/, 'moving the repository there counts as removed');
});

test('the Impediment stays while the removal lasts, and a repository that comes back lifts it', () => {
  const removed = work({ impediments: [otherImpediment(repositoryRemovedImpediment)] });
  assert.deepEqual(repositoryRemovalChange(removed, { executableRepositories: ['acme/other'], at }), { kind: 'none' });
  assert.deepEqual(repositoryRemovalChange(removed, { executableRepositories: ['acme/project'], at }), {
    kind: 'lifted',
    remove: [repositoryRemovedImpediment],
  });
});

test('every executable repository is matched whatever its case, as the definition names it', () => {
  assert.deepEqual(repositoryRemovalChange(work(), { executableRepositories: ['ACME/Project'], at }), { kind: 'none' });
  assert.deepEqual(
    repositoryRemovalChange(work({ impediments: [otherImpediment(repositoryRemovedImpediment)] }), { executableRepositories: ['Acme/Project'], at }),
    {
      kind: 'lifted',
      remove: [repositoryRemovedImpediment],
    },
  );
});

test('lifting it leaves every other Impediment of the Work in place', () => {
  const waiting = work({ impediments: [otherImpediment('QUESTION_PENDING'), otherImpediment(repositoryRemovedImpediment)] });
  assert.deepEqual(repositoryRemovalChange(waiting, { executableRepositories: ['acme/project'], at }), {
    kind: 'lifted',
    remove: [repositoryRemovedImpediment],
  });
  const still = repositoryRemovalChange(waiting, { executableRepositories: ['acme/other'], at });
  assert.equal(still.kind, 'none', 'a Work stopped by the Operator for another reason is not disturbed');
});

test('the Impediment of a removed repository is the one condition the reads of that repository ask about', () => {
  assert.equal(repositoryRemovalImpeded(work({ impediments: [otherImpediment(repositoryRemovedImpediment)] })), true);
  assert.equal(repositoryRemovalImpeded(work()), false);
  assert.equal(repositoryRemovalImpeded(work({ impediments: [otherImpediment('QUESTION_PENDING')] })), false, 'another Impediment is not that one');
});

test('a Work that is no longer open neither receives nor keeps the Impediment', () => {
  for (const result of ['cancelled', 'delivered', 'closed-unmerged'] as const) {
    assert.deepEqual(repositoryRemovalChange(work({ result }), { executableRepositories: ['acme/other'], at }), { kind: 'none' }, result);
    assert.deepEqual(
      repositoryRemovalChange(work({ result, impediments: [otherImpediment(repositoryRemovedImpediment)] }), {
        executableRepositories: ['acme/other'],
        at,
      }),
      { kind: 'lifted', remove: [repositoryRemovedImpediment] },
      result,
    );
  }
});

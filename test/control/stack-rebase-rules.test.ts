import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  retargetedJoin,
  stackRebaseQuery,
  stackRebaseReason,
  stackTrunkConflict,
  stackTrunkUpdateReason,
  trunkConflictQuery,
  trunkOnlyConflict,
  type BaseHead,
} from '../../src/control/rules/stack-rebase.js';
import type { StackAncestry } from '../../src/control/types.js';
import {
  correctionNextStep,
  discoveryAhead,
  freeCorrection,
  repairablePublication,
  repairSection,
  trunkMoveSection,
  updateStrategy,
  updateTarget,
} from '../../src/control/rules/repair.js';
import { chargeDecision } from '../../src/control/rules/budget.js';
import { initialBudget } from '../../src/control/rules/budget.js';

// Rule level: a Stacked Work is rebased onto its Base's head when that Base is ready for human review at a head that is not an
// ancestor of the Stacked Work's head.
const head = '1'.repeat(40);
const baseHead = '2'.repeat(40);
const at = '2026-12-04T10:00:00.000Z';
const stacked = (ancestry: StackAncestry | null = null, change: { head?: string; linked?: string[]; base?: string } = {}) => ({
  result: 'open',
  stack: { base: 'w-base', ancestry },
  publication: {
    state: 'published',
    base: change.base ?? 'factory/1-a',
    linkedHeads: change.linked ?? [head],
    pullRequest: { headSha: change.head ?? head },
  },
});
const base = (change: Partial<BaseHead> = {}): BaseHead => ({
  work_id: 'w-base',
  settled: true,
  ready: true,
  branch: 'factory/1-a',
  head: baseHead,
  conflict: 'conflict',
  ...change,
});
const notContained = { baseHead, head, contained: false, at };

test('a ready Base whose head is not an ancestor of the Stacked Work head gives the base update reason onto the Base branch and head', () => {
  assert.deepEqual(stackRebaseQuery(stacked(), base()), { baseHead, head });
  assert.deepEqual(stackRebaseReason(stacked(notContained), base()), {
    kind: 'triggers',
    reason: {
      code: 'BASE_UPDATE_REQUIRED',
      subject: 'factory/1-a',
      headSha: head,
      baseTip: baseHead,
      observedAt: at,
      evidence: ['base-work:w-base', `base-head:${baseHead}`, 'base-head-not-an-ancestor'],
    },
  });
});

test('nothing is decided while the comparison of the current heads is not recorded; an ancestor Base head needs no rebase', () => {
  assert.deepEqual(stackRebaseReason(stacked(), base()), { kind: 'unknown' });
  assert.deepEqual(stackRebaseReason(stacked({ ...notContained, baseHead: '9'.repeat(40) }), base()), { kind: 'unknown' }, 'an older Base head');
  assert.deepEqual(stackRebaseReason(stacked({ ...notContained, contained: true }), base()), { kind: 'none' });
  assert.deepEqual(stackRebaseReason(stacked({ ...notContained, head: '9'.repeat(40) }), base()), { kind: 'unknown' }, 'an older own head');
});

test('a Base not ready (its Repair under way), another Base, the same head or a head the Factory never linked trigger nothing', () => {
  const cases: [string, Parameters<typeof stackRebaseReason>[0], BaseHead | null][] = [
    ['Base not ready', stacked(notContained), base({ ready: false })],
    ['no Base record', stacked(notContained), null],
    ['another Work below', stacked(notContained), base({ work_id: 'w-other' })],
    ['pull request on another branch', stacked(notContained, { base: 'main' }), base()],
    ['Base head is the own head', stacked(notContained), base({ head })],
    ['head not linked', stacked(notContained, { linked: [] }), base()],
    ['Work not open', { ...stacked(notContained), result: 'delivered' }, base()],
    ['not on a stack', { ...stacked(notContained), stack: null }, base()],
    ['no publication', { ...stacked(notContained), publication: null }, base()],
    ['pull request not published', { ...stacked(notContained), publication: { ...stacked().publication, state: 'awaiting-discovery' } }, base()],
    ['published without a pull request', { ...stacked(notContained), publication: { ...stacked().publication, pullRequest: null } }, base()],
    ['no linked head recorded', { ...stacked(notContained), publication: { state: 'published', base: 'factory/1-a', pullRequest: { headSha: head } } }, base()],
  ];
  for (const [label, work, below] of cases) assert.deepEqual(stackRebaseReason(work, below), { kind: 'none' }, label);
});

const conflicting = (ancestry: StackAncestry | null, checked = head, conflict = 'conflict') => ({
  ...stacked(ancestry),
  checks: { latest: { conflict, pullRequest: { headSha: checked } } },
});
const contained = { ...notContained, contained: true };

test('a conflicting pull request that contains its open Base head is a trunk conflict, whatever the Base readiness; its since stays at the same heads', () => {
  const later = '2026-12-05T10:00:00.000Z';
  const found = stackTrunkConflict(conflicting(contained), base({ ready: false, settled: false }), at);
  assert.deepEqual(found && [found.code, found.baseHead, found.head, found.since], ['STACK_TRUNK_CONFLICT', baseHead, head, at]);
  assert.match(found!.nextStep, /after the Base factory\/1-a is merged/);
  assert.equal(stackTrunkConflict(conflicting(contained), base(), later, found)?.since, at, 'still the same heads');
  assert.equal(stackTrunkConflict(conflicting({ ...contained, baseHead: head }), base({ head }), later, found)?.since, later, 'another Base head');
  assert.equal(
    stackTrunkConflict(conflicting(contained), base(), later, { ...found!, head: '9'.repeat(40) })?.since,
    later,
    'the same Base head at another own head starts the wait again',
  );
  assert.equal(
    found!.nextStep,
    'The pull request conflicts only with the trunk: it already contains the head of its Base, and GitHub computes the conflict of a ' +
      'stacked pull request against the trunk. The Factory resolves it after the Base factory/1-a is merged; nothing to do meanwhile.',
  );
  assert.equal(stackTrunkConflict(conflicting(null), base({ head }), at)?.code, 'STACK_TRUNK_CONFLICT', 'the Base head itself, no comparison needed');
  assert.equal(stackTrunkConflict({ ...conflicting(contained), stack: null }, base(), at), null, 'a Work that is not on a stack has no trunk conflict');
});

test("a trunk conflict over a clean Base is the pull request's own (STACK_OWN_TRUNK_CONFLICT), with its heads, since and next step", () => {
  const later = '2026-12-05T10:00:00.000Z';
  const own = base({ conflict: 'none' });
  const found = stackTrunkConflict(conflicting(contained), own, at);
  assert.deepEqual(found && [found.code, found.baseHead, found.head, found.since], ['STACK_OWN_TRUNK_CONFLICT', baseHead, head, at]);
  assert.equal(
    found!.nextStep,
    'The pull request conflicts with the trunk on its own: it already contains the head of its Base, and the Base factory/1-a does not ' +
      'conflict with the trunk. The Factory updates the bottom factory/1-a of the stack with the trunk and repairs in cascade until the ' +
      'conflict is resolved here; if the Base factory/1-a is merged first, the BASE_MERGED Repair resolves it; nothing to do meanwhile.',
  );
  assert.equal(found?.code === 'STACK_OWN_TRUNK_CONFLICT' && found.bottomBranch, 'factory/1-a');
  // The bottom of the stack is named by its own branch, even when it is not the Work's immediate Base; the same heads keep the trunk tip
  // the bottom was already updated to, and another head starts without it.
  const three = stackTrunkConflict(conflicting(contained), own, later, found, 'factory/0-z');
  assert.match(three?.code === 'STACK_OWN_TRUNK_CONFLICT' ? three.nextStep : '', /updates the bottom factory\/0-z of the stack/);
  const updated = { ...found!, bottomUpdatedTo: '7'.repeat(40) };
  const carried = stackTrunkConflict(conflicting(contained), own, later, updated);
  assert.equal(carried?.code === 'STACK_OWN_TRUNK_CONFLICT' && carried.bottomUpdatedTo, '7'.repeat(40), 'the same head keeps its update');
  const otherHead = '6'.repeat(40);
  const moved = {
    ...conflicting(contained, otherHead),
    stack: { base: 'w-base', ancestry: { ...contained, head: otherHead } },
    publication: { ...conflicting(contained).publication!, linkedHeads: [head, otherHead], pullRequest: { headSha: otherHead } },
  };
  const nextHead = stackTrunkConflict(moved, own, later, updated);
  assert.equal(nextHead?.code === 'STACK_OWN_TRUNK_CONFLICT' && (nextHead.bottomUpdatedTo ?? null), null, 'another head has no update yet');
  assert.equal(stackTrunkConflict(conflicting(contained), own, later, found)?.since, at, 'still the same heads');
  const inherited = stackTrunkConflict(conflicting(contained), base(), later, found);
  assert.deepEqual([inherited?.code, inherited?.since], ['STACK_TRUNK_CONFLICT', at], 'the Base started conflicting: another state, same heads');
  const again = stackTrunkConflict(conflicting(contained), own, later, inherited);
  assert.deepEqual([again?.code, again?.since], ['STACK_OWN_TRUNK_CONFLICT', at], 'the Base was cleaned: back to the own conflict, same heads');
  assert.equal(stackTrunkConflict(conflicting(contained), base({ conflict: 'unknown' }), at), null, 'an unknown Base fact decides no state');
});

test('the own trunk conflict over a clean Base opens STACK_TRUNK_UPDATE_REQUIRED at the bottom once, when everything below is ready and settled', () => {
  const trunkTip = '7'.repeat(40);
  const bottomHead = '8'.repeat(40);
  const ownBase = base({ conflict: 'none' });
  const conflict = stackTrunkConflict(conflicting(contained), ownBase, at)!;
  assert.equal(conflict.code, 'STACK_OWN_TRUNK_CONFLICT');
  const facts = {
    top: { work_id: 'w-top', conflict: conflict as Extract<typeof conflict, { code: 'STACK_OWN_TRUNK_CONFLICT' }> },
    below: [
      { work_id: 'w-bottom', ready: true, settled: true },
      { work_id: 'w-middle', ready: true, settled: true },
    ],
    bottom: { head: bottomHead, trunkTip, ancestry: { baseHead: trunkTip, head: bottomHead, contained: false, at } },
    trunk: 'main',
  };
  assert.deepEqual(stackTrunkUpdateReason(facts), {
    code: 'STACK_TRUNK_UPDATE_REQUIRED',
    subject: 'main',
    headSha: bottomHead,
    baseTip: trunkTip,
    observedAt: at,
    evidence: ['stack-top-work:w-top', `stack-top-head:${head}`],
  });
  const cases: [string, Parameters<typeof stackTrunkUpdateReason>[0]][] = [
    ['the top head already triggered an update', { ...facts, top: { ...facts.top, conflict: { ...facts.top.conflict, bottomUpdatedTo: trunkTip } } }],
    ['no Work below', { ...facts, below: [] }],
    ['a Work below not ready', { ...facts, below: [{ work_id: 'w-bottom', ready: false, settled: true }] }],
    ['a Work below not settled', { ...facts, below: [{ work_id: 'w-bottom', ready: true, settled: false }] }],
    ['the bottom containing the trunk tip', { ...facts, bottom: { ...facts.bottom, head: trunkTip } }],
    ['a recorded contained comparison', { ...facts, bottom: { ...facts.bottom, ancestry: { ...facts.bottom.ancestry!, contained: true } } }],
    ['no comparison recorded', { ...facts, bottom: { ...facts.bottom, ancestry: null } }],
    ['a comparison of other heads', { ...facts, bottom: { ...facts.bottom, ancestry: { ...facts.bottom.ancestry!, baseHead: '9'.repeat(40) } } }],
    ['no trunk tip read', { ...facts, bottom: { ...facts.bottom, trunkTip: null } }],
  ];
  for (const [label, changed] of cases) assert.equal(stackTrunkUpdateReason(changed), null, label);
});

test('a trunk-only conflict is a conflict at a linked head that contains the open Base head, whatever the Base fact', () => {
  assert.deepEqual(trunkOnlyConflict(conflicting(contained), base({ conflict: 'none' })), { baseHead, head });
  assert.deepEqual(trunkOnlyConflict(conflicting(contained), base({ conflict: 'unknown' })), { baseHead, head });
  assert.deepEqual(trunkOnlyConflict(conflicting(null), base({ head })), { baseHead: head, head }, 'the Base head itself, no comparison needed');
  assert.equal(trunkOnlyConflict(conflicting(null), base()), null, 'the comparison is not recorded');
  assert.equal(trunkOnlyConflict(conflicting(contained, head, 'none'), base()), null, 'no conflict');
  assert.equal(trunkOnlyConflict(conflicting(contained), null), null, 'no open Base');
  assert.equal(trunkOnlyConflict({ ...conflicting(contained), stack: null }, base()), null, 'a Work that is not on a stack has no trunk conflict');
});

test('no trunk conflict without a recorded contained comparison of the current heads, nor without a conflict at the linked head', () => {
  const cases: [string, Parameters<typeof stackTrunkConflict>[0], BaseHead | null][] = [
    ['not read', conflicting(null), base()],
    ['not contained', conflicting(notContained), base()],
    ['an older Base head', conflicting({ ...contained, baseHead: '9'.repeat(40) }), base()],
    ['no conflict', conflicting(contained, head, 'none'), base()],
    ['conflict at another head', conflicting(contained, '9'.repeat(40)), base()],
    ['no checks', stacked(contained), base()],
    ['Base Delivered or closed', conflicting(contained), null],
    ['another Work below', conflicting(contained), base({ work_id: 'w-other' })],
  ];
  for (const [label, work, below] of cases) assert.equal(stackTrunkConflict(work, below, at), null, label);
});

test('the heads of a conflicting stacked pull request are compared whatever the Base readiness, never when they are the same', () => {
  assert.deepEqual(trunkConflictQuery(conflicting(null), base({ ready: false, settled: false })), { baseHead, head });
  assert.equal(trunkConflictQuery(conflicting(null), base({ head })), null);
  assert.equal(trunkConflictQuery(conflicting(null, head, 'unknown'), base()), null);
});

test("retargeted to the stack's top, not joined yet, the Work is rebased onto the top's settled head, ready for human review or not", () => {
  const retargeted = { ...stacked(notContained), stack: { base: 'w-base', stack: null, ancestry: notContained } };
  assert.equal(stackRebaseReason(retargeted, base({ ready: false })).kind, 'triggers');
  assert.deepEqual(stackRebaseReason(retargeted, base({ ready: false, settled: false })), { kind: 'none' }, 'a top whose head is about to change');
});

test("a retargeted Work joins the stack's top once its head contains the top's head, the same head or a recorded contained comparison", () => {
  const top = base({ head: baseHead });
  const contained = { ...notContained, contained: true };
  const join = { work_id: 'w-base', pullRequest: 7, ticket: 'acme/project#7' };
  const cases: [string, Parameters<typeof retargetedJoin>[0], BaseHead | null, string, ReturnType<typeof retargetedJoin>][] = [
    ['the same head', { basePullRequest: 7, ticket: 'acme/project#7' }, top, baseHead, join],
    ['a contained comparison of these heads', { basePullRequest: 7, ticket: 'acme/project#7', ancestry: contained }, top, head, join],
    ['no ticket recorded', { basePullRequest: 7 }, top, baseHead, { ...join, ticket: '' }],
    ['no top', { basePullRequest: 7, ancestry: contained }, null, head, null],
    ['another head, no comparison', { basePullRequest: 7, ancestry: null }, top, head, null],
    ['a comparison that does not contain it', { basePullRequest: 7, ancestry: notContained }, top, head, null],
    ['a contained comparison of other heads', { basePullRequest: 7, ancestry: { ...contained, head: '9'.repeat(40) } }, top, head, null],
  ];
  for (const [label, stack, below, own, expected] of cases) assert.deepEqual(retargetedJoin(stack, below, own), expected, label);
});

const reason = (code: 'BASE_UPDATE_REQUIRED' | 'MERGE_CONFLICT' | 'STACK_TRUNK_UPDATE_REQUIRED') => ({
  code,
  subject: code === 'MERGE_CONFLICT' ? 'factory/1-a' : code === 'STACK_TRUNK_UPDATE_REQUIRED' ? 'main' : 'factory/9-z',
  headSha: head,
  baseTip: code === 'MERGE_CONFLICT' ? '7'.repeat(40) : code === 'STACK_TRUNK_UPDATE_REQUIRED' ? '6'.repeat(40) : baseHead,
  observedAt: at,
  evidence: [],
});

test('the base update repair rebases onto the branch it names, also another than the Execution base, whatever the configured method', () => {
  assert.deepEqual(updateTarget([reason('MERGE_CONFLICT'), reason('BASE_UPDATE_REQUIRED')], '8'.repeat(40)), {
    tip: baseHead,
    branch: 'factory/9-z',
    ancestors: [baseHead],
  });
  assert.deepEqual(updateTarget([reason('MERGE_CONFLICT')]), { tip: '7'.repeat(40), branch: null, ancestors: ['7'.repeat(40)] });
  assert.equal(updateStrategy([reason('BASE_UPDATE_REQUIRED')]), 'rebase');
  assert.equal(updateStrategy([reason('BASE_UPDATE_REQUIRED')], 'merge'), 'rebase');
  const section = repairSection({
    correctionId: 'c',
    base: 'factory/1-a',
    branch: 'factory/2-b',
    checkout: '/w',
    reasons: [reason('BASE_UPDATE_REQUIRED')],
  }).join('\n');
  assert.match(section, /git -C \/w fetch origin factory\/9-z and check that git -C \/w merge-base --is-ancestor <tip> FETCH_HEAD succeeds for 2{40}\./);
  assert.match(section, /rebase every commit of your branch onto 2{40}/);
  assert.match(
    section,
    /1\. BASE_UPDATE_REQUIRED \(factory\/9-z\): the Base below your pull request in the stack is ready for human review at a head that is not an ancestor of yours; head /,
  );
});

test('a correction of base updates only is free: it reserves no corrections budget, even exhausted, and says so', () => {
  assert.equal(freeCorrection([reason('BASE_UPDATE_REQUIRED')]), true);
  assert.equal(freeCorrection([reason('BASE_UPDATE_REQUIRED'), reason('MERGE_CONFLICT')]), false);
  assert.equal(freeCorrection([]), false);
  const budget = initialBudget({ correctionLimit: 0 }, 'acme/project', at);
  assert.deepEqual(chargeDecision(budget, { kind: 'correction', correctionId: 'c', consumed: false, free: true }), { kind: 'free', correctionId: 'c' });
  assert.equal(chargeDecision(budget, { kind: 'correction', correctionId: 'c', consumed: false }).kind, 'exhausted');
  assert.match(correctionNextStep([reason('BASE_UPDATE_REQUIRED')], budget.corrections), /not charged to the corrections budget/);
});

test('the trunk update of the stack bottom is free, rebases the bottom onto the trunk tip named and says so', () => {
  const update = reason('STACK_TRUNK_UPDATE_REQUIRED');
  assert.equal(freeCorrection([update]), true);
  assert.equal(
    freeCorrection([update, { code: 'BASE_MERGED' as const, subject: 'main', headSha: head, baseTip: '4'.repeat(40), observedAt: at, evidence: [] }]),
    true,
  );
  assert.equal(freeCorrection([update, reason('MERGE_CONFLICT')]), false);
  assert.deepEqual(updateTarget([update], '8'.repeat(40)), { tip: '6'.repeat(40), branch: 'main', ancestors: ['6'.repeat(40)] });
  assert.deepEqual(
    updateTarget([reason('MERGE_CONFLICT'), update], '8'.repeat(40)),
    { tip: '6'.repeat(40), branch: 'main', ancestors: ['6'.repeat(40)] },
    'onto the trunk tip it recorded, never the newer one read at the start',
  );
  assert.equal(updateStrategy([update], 'merge'), 'rebase', 'the bottom is rebased onto the trunk');
  const section = repairSection({ correctionId: 'c', base: 'main', branch: 'factory/1-a', checkout: '/w', reasons: [update] }).join('\n');
  assert.match(section, /git -C \/w fetch origin main and check that git -C \/w merge-base --is-ancestor <tip> FETCH_HEAD succeeds for 6{40}\./);
  assert.match(section, /rebase every commit of your branch onto 6{40}/);
  assert.match(
    section,
    /1\. STACK_TRUNK_UPDATE_REQUIRED \(main\): the bottom of the stack must be rebased onto the current trunk tip, so the stacked Work above it is rebased onto the trunk in cascade/,
  );
  const budget = initialBudget({ correctionLimit: 0 }, 'acme/project', at);
  assert.match(correctionNextStep([update], budget.corrections), /bottom of the stack onto the current trunk tip.*not charged to the corrections budget/);
  assert.ok(!correctionNextStep([update], budget.corrections).includes("Base's new head"));
});

const mergeCommit = '4'.repeat(40);
const upstream = '5'.repeat(40);
const merged = { code: 'BASE_MERGED' as const, subject: 'main', headSha: head, baseTip: mergeCommit, upstream, observedAt: at, evidence: [] };

test("the Repair onto the trunk replays only the Work's own commits onto the Base's merge commit, always by rebase, human commits included", () => {
  assert.deepEqual(updateTarget([merged]), { tip: mergeCommit, branch: null, ancestors: [mergeCommit] });
  assert.deepEqual(
    updateTarget([reason('MERGE_CONFLICT'), merged], '8'.repeat(40)),
    { tip: mergeCommit, branch: null, ancestors: [mergeCommit] },
    'with other reasons, onto the merge commit, never the trunk tip read when the Repair started',
  );
  for (const configured of ['rebase', 'merge'] as const) {
    assert.equal(updateStrategy([merged], configured), 'rebase', configured);
    assert.equal(updateStrategy([merged], configured, true), 'rebase', `${configured}, over a commit someone else pushed`);
  }
  const section = repairSection({ correctionId: 'c', base: 'main', branch: 'factory/2-b', checkout: '/w', reasons: [merged], repairUpdate: 'merge' }).join(
    '\n',
  );
  assert.match(section, /git -C \/w fetch origin main and check that git -C \/w merge-base --is-ancestor <tip> FETCH_HEAD succeeds for 4{40}\./);
  assert.match(section, /git -C \/w rebase --onto 4{40} 5{40}/);
  assert.match(section, /never rely on git skipping/);
  assert.doesNotMatch(section, /MERGE the base/);
  assert.match(section, /observed these EFFECTIVE impediments on your Work:/);
  const untipped = repairSection({ correctionId: 'c', base: 'main', branch: 'factory/2-b', checkout: '/w', reasons: [{ ...merged, baseTip: null }] }).join(
    '\n',
  );
  assert.match(untipped, /onto it: git -C \/w rebase --onto FETCH_HEAD 5{40}/, 'without a recorded tip, onto the fetched trunk');
  assert.equal(
    updateStrategy([{ code: merged.code, subject: 'main', headSha: head, baseTip: mergeCommit, observedAt: at, evidence: [] }], 'merge', true),
    'merge',
    'never a replay without the base it sits on',
  );
  assert.match(section, /1\. BASE_MERGED \(main\): the Base your Work was stacked over was merged into the trunk without your branch being rebased onto it/);
});

test('a Repair onto the trunk after the delivery of the Base is free, and says so', () => {
  assert.equal(freeCorrection([merged]), true);
  assert.equal(freeCorrection([merged, reason('MERGE_CONFLICT')]), false);
  const budget = initialBudget({ correctionLimit: 0 }, 'acme/project', at);
  assert.match(correctionNextStep([merged], budget.corrections), /onto the trunk.*not charged to the corrections budget/);
  assert.match(correctionNextStep([merged, reason('MERGE_CONFLICT')], budget.corrections), /^A correction repairs BASE_MERGED \(main\), MERGE_CONFLICT/);
  assert.match(
    correctionNextStep([{ ...reason('BASE_UPDATE_REQUIRED'), upstream }], budget.corrections),
    /onto its Base's new head/,
    'only a Repair onto the trunk replays over its upstream',
  );
});

test('a Repair onto the trunk resumes from verified content never published, which it replaces; any other Repair needs the own pull request', () => {
  const unpublished = (state: string) => ({ state, pullRequest: null });
  for (const state of ['awaiting-discovery', 'requested']) {
    assert.equal(repairablePublication(unpublished(state), [merged]), true, state);
    assert.equal(repairablePublication(unpublished(state), [reason('MERGE_CONFLICT')]), false, `${state}: a conflict Repair`);
    assert.equal(repairablePublication(unpublished(state), [merged, reason('MERGE_CONFLICT')]), false, `${state}: mixed`);
  }
  assert.equal(repairablePublication({ state: 'published', pullRequest: { number: 8 } }, [reason('MERGE_CONFLICT')]), true);
  assert.equal(repairablePublication({ state: 'requested', pullRequest: { number: 8 } }, [merged]), false, 'with its own pull request');
  assert.equal(
    repairablePublication({ state: 'not-publishable', pullRequest: { number: 8 } }, [reason('MERGE_CONFLICT')], true),
    true,
    'its own pull request whose last publication was refused',
  );
  assert.equal(
    repairablePublication({ state: 'not-publishable', pullRequest: { number: 8 } }, [reason('MERGE_CONFLICT')], false),
    false,
    'without its own pull request',
  );
  assert.equal(repairablePublication({ state: 'published', pullRequest: { number: 8 } }, []), true);
  for (const state of ['blocked', 'not-publishable', 'diverged']) assert.equal(repairablePublication(unpublished(state), [merged]), false, state);
  assert.equal(repairablePublication(null, [merged]), false);
  assert.equal(repairablePublication(unpublished('requested'), []), false, 'no reason at all');
  assert.equal(discoveryAhead(unpublished('awaiting-discovery'), { reasons: [merged] }), false, 'the Repair replaces the discovery');
  assert.equal(discoveryAhead(unpublished('awaiting-discovery'), { reasons: [reason('MERGE_CONFLICT')] }), true);
  assert.equal(discoveryAhead(unpublished('awaiting-discovery'), undefined), true);
  assert.equal(discoveryAhead(unpublished('requested'), undefined), false);
  assert.equal(discoveryAhead(null, undefined), false, 'no publication at all');
});

test('a Recovery or a resumption moving a Work onto the trunk replays its own commits onto the merge commit once, by rebase', () => {
  const move = { baseWork: 'w-base', upstream, onto: mergeCommit };
  const lines = trunkMoveSection({ move, base: 'main', branch: 'factory/2-b', checkout: '/w' });
  assert.equal(lines[0], '', 'set apart from what precedes it');
  const section = lines.join('\n');
  assert.match(section, /Base your Work was stacked over \(Work w-base\) was merged into main before your pull request existed/);
  assert.match(section, /reviewed against 4{40}, the commit that merged that Base/);
  assert.match(section, /git -C \/w fetch origin main\. If git -C \/w merge-base --is-ancestor 4{40} HEAD succeeds, your branch already stands on it/);
  assert.match(section, /git -C \/w rebase --onto 4{40} 5{40}/);
  assert.match(
    section,
    /5{40} is the commit your Work's own commits sit on; the commits of the Base below it are already in the trunk, rewritten or squashed by its merge, so never rely on git skipping/,
  );
  assert.match(section, /leased push the preservation gate gives you.*discards the rebase\)/);
  assert.doesNotMatch(section, /merge --no-ff|correction/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  baseMergeRefs,
  correctableOnGitHub,
  decideDiscovery,
  explainedRefs,
  guestEffectOutOfScope,
  liveBasisRecoverable,
  outOfDraftBlock,
  otherPublications,
  otherWorkBranches,
  publicationMarker,
  publicationStep,
  reevaluableReasons,
  reevaluationEligibility,
  reevaluationGuidance,
  undecidedRead,
  unexpectedRefChanges,
  unpublishedBeforeStop,
  unpublishedBeforeStopStep,
  verifiedHeadOnOrigin,
} from '../../src/control/rules/publication.js';
import type { PushActivity } from '../../src/control/rules/publication.js';
import type { ExecutionView, PublicationView } from '../../src/control/types.js';
import { app, expectOf, main, observed, own, type Side } from './publication-discovery-fixture.js';

// Rule level (R), ticket 61: a concurrent OWN publication of another Work of this installation (its own branch at a head Control recorded for
// that Work's publication) is not an unexpected ref change; anything else still is. No I/O: the other Works' records are plain data.
const a: Side = { workId: '2dd8c691-0000-4000-8000-000000000124', ticket: 124, branch: 'factory/124-2dd8c691', head: '3'.repeat(40), pull: 131 };
const b: Side = { workId: 'f4f421b6-0000-4000-8000-000000000125', ticket: 125, branch: 'factory/125-f4f421b6', head: 'c'.repeat(40), pull: 130 };
/** A Work record as the dispatcher lists it (only the fields the rule reads). */
const record = (side: Side, publication: Partial<PublicationView> | null, repositoryId = 3) => ({
  work_id: side.workId,
  repository: { repositoryId },
  publication:
    publication === null
      ? null
      : ({ state: 'awaiting-discovery', branch: side.branch, verified: { head: side.head }, attempts: [], linkedHeads: [], ...publication } as PublicationView),
});
const attempted = (side: Side) => ({ attempts: [{ executionId: `p-${side.ticket}`, head: side.head, at: 'x', expectedRemote: { state: 'absent' as const } }] });

test('ticket 61: two concurrent own publications in the same window — neither blocks the other', () => {
  // Both requested from the same snapshot (neither branch existed), both pushed their verified head before the other's discovery.
  const now = { ...main, [`refs/heads/${a.branch}`]: a.head, [`refs/heads/${b.branch}`]: b.head };
  const works = [record(a, attempted(a)), record(b, attempted(b))];
  for (const [self, other] of [
    [a, b],
    [b, a],
  ] as const) {
    const others = otherPublications(works, { workId: self.workId, repositoryId: 3 });
    assert.deepEqual(others, [{ workId: other.workId, branch: other.branch, heads: [other.head] }], "the other Work's own branch and its attempted head");
    const decision = decideDiscovery({ expect: expectOf(self), attempted: true, refsBefore: main, others, observation: observed(self, now) });
    assert.deepEqual([decision.outcome, decision.reasons], ['linked', []], `${self.ticket} is not blocked by ${other.ticket}'s own publication`);
  }
  // A head linked as the other Work's own PR head also counts (a later update of its own PR in the window).
  const moved = { ...now, [`refs/heads/${b.branch}`]: 'e'.repeat(40) };
  const linked = otherPublications([record(a, attempted(a)), record(b, { ...attempted(b), linkedHeads: ['e'.repeat(40)] })], {
    workId: a.workId,
    repositoryId: 3,
  });
  assert.deepEqual(unexpectedRefChanges({ ...main, [`refs/heads/${b.branch}`]: b.head }, moved, a.branch, linked), [], 'moved to a head linked for that Work');
  // The head of a REQUESTED publication (not yet attempted) is the one Control asked for.
  assert.deepEqual(otherPublications([record(b, { state: 'requested' })], { workId: a.workId, repositoryId: 3 })[0]!.heads, [b.head]);
});

test("ticket 61: anything else still blocks — unrecorded head, deletion, another Work's branch elsewhere, other refs and tags", () => {
  const others = otherPublications([record(a, attempted(a)), record(b, attempted(b))], { workId: a.workId, repositoryId: 3 });
  const before = { ...main, [`refs/heads/${b.branch}`]: b.head };
  const changes = (now: Record<string, string>, from: Record<string, string> = main) => unexpectedRefChanges(from, now, a.branch, others);
  assert.deepEqual(
    changes({ ...main, [`refs/heads/${b.branch}`]: 'e'.repeat(40) }),
    [`refs/heads/${b.branch}`],
    "another Work's branch at a head Control never recorded for it",
  );
  assert.deepEqual(changes(main, before), [`refs/heads/${b.branch}`], "deletion of another Work's branch");
  assert.deepEqual(changes({ ...before, 'refs/heads/main': 'e'.repeat(40) }, before), ['refs/heads/main'], 'the base moved');
  assert.deepEqual(changes({ ...main, 'refs/heads/feature/x': b.head }), ['refs/heads/feature/x'], "a recorded head on a branch that is not that Work's own");
  assert.deepEqual(changes({ ...main, [`refs/tags/${b.branch}`]: b.head }), [`refs/tags/${b.branch}`], 'a tag named like the branch is not the branch');
  // Without a recorded publication, or in another repository, nothing is attributable.
  assert.deepEqual(otherPublications([record(b, null)], { workId: a.workId, repositoryId: 3 }), []);
  assert.deepEqual(otherPublications([record(b, attempted(b), 99)], { workId: a.workId, repositoryId: 3 }), [], 'another repository');
  assert.deepEqual(
    otherPublications([record(b, { state: 'awaiting-discovery' })], { workId: a.workId, repositoryId: 3 }),
    [],
    'a verified head never requested nor attempted is not a publication expectation',
  );
  assert.deepEqual(otherPublications([record(a, attempted(a))], { workId: a.workId, repositoryId: 3 }), [], 'the Work itself is not "another" Work');
  const decision = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: main,
    others,
    observation: observed(a, { ...main, [`refs/heads/${a.branch}`]: a.head, [`refs/heads/${b.branch}`]: b.head, 'refs/tags/v9': a.head }),
  });
  assert.deepEqual(
    [decision.outcome, decision.reasons],
    ['blocked', ['UNEXPECTED_REF_CHANGE:refs/tags/v9']],
    'an accepted concurrent publication never hides a real change',
  );
});

const execution = (): ExecutionView =>
  ({
    executionId: 'e1',
    state: 'ended',
    slot: { held: false },
    request: {},
    end: { outcome: 'completed', cessation: 'confirmed' },
  }) as unknown as ExecutionView;
const blocked = (overrides: Partial<PublicationView> = {}): PublicationView =>
  ({
    state: 'blocked',
    basisExecutionId: 'e1',
    branch: a.branch,
    verified: { head: a.head },
    reasons: [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`],
    refsBefore: main,
    ...attempted(a),
    ...overrides,
  }) as PublicationView;

test('ticket 61: only a publication blocked ONLY by unexpected ref changes after an attempt, with its snapshot, may be re-evaluated', () => {
  assert.deepEqual(reevaluationEligibility(blocked()), { ok: true });
  assert.deepEqual(reevaluationEligibility(blocked({ state: 'published' })), { ok: false, code: 'PUBLICATION_NOT_BLOCKED' });
  assert.deepEqual(
    reevaluationEligibility(blocked({ reasons: [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`, 'PULL_REQUEST_NOT_DRAFT'] })),
    { ok: false, code: 'NOT_REEVALUABLE:PULL_REQUEST_NOT_DRAFT' },
    'a reason the corrected rule does not change',
  );
  assert.deepEqual(reevaluationEligibility(blocked({ reasons: ['MULTIPLE_OWN_PULL_REQUESTS:7,8'] })), {
    ok: false,
    code: 'NOT_REEVALUABLE:MULTIPLE_OWN_PULL_REQUESTS:7,8',
  });
  assert.deepEqual(reevaluationEligibility(blocked({ refsBefore: null })), { ok: false, code: 'REFS_SNAPSHOT_ABSENT' });
  assert.deepEqual(reevaluationEligibility(blocked({ attempts: [] })), { ok: false, code: 'PUBLICATION_NOT_ATTEMPTED' });
  // A block only by a branch or a pull request is read again on every pass; any other block is settled unless a re-evaluation is pending.
  const work = (publication: PublicationView) => ({ result: 'open', execution: execution(), publication });
  const discover = { kind: 'discover', trigger: 'after-publication', attempted: true };
  assert.deepEqual(publicationStep(work(blocked())), discover);
  assert.deepEqual(publicationStep(work(blocked({ attempts: [] }))), { kind: 'discover', trigger: 'verified', attempted: false }, 'a head never attempted');
  assert.equal(correctableOnGitHub(blocked()), true);
  assert.equal(correctableOnGitHub(blocked({ state: 'awaiting-discovery' })), false, 'only a block');
  assert.equal(correctableOnGitHub(null), false);
  assert.equal(correctableOnGitHub(undefined), false);
  const settled = { reasons: ['MULTIPLE_OWN_PULL_REQUESTS:7,8'] };
  assert.deepEqual(publicationStep(work(blocked(settled))), { kind: 'none' });
  assert.deepEqual(
    publicationStep(
      work(
        blocked({
          ...settled,
          reevaluation: { request_id: 'r1', reason: 'x', requestedAt: 'x', state: 'pending', settledAt: null, outcome: null, reasons: [] },
        }),
      ),
    ),
    discover,
  );
  assert.deepEqual(
    publicationStep(
      work(
        blocked({
          ...settled,
          reevaluation: { request_id: 'r1', reason: 'x', requestedAt: 'x', state: 'still-blocked', settledAt: 'y', outcome: 'blocked', reasons: [] },
        }),
      ),
    ),
    { kind: 'none' },
  );
});

// Acceptance finding A13 (v2, sandbox without a persistent disk): another Work's Builder publishes work in progress on ITS OWN branch under
// a preservation gate. That push is not a publication attempt, so the ticket 61 rule did not attribute it and blocked the observer.
const preserved = (side: Side, heads: string[]) => ({
  commit: heads.at(-1)!,
  branch: side.branch,
  confirmedAt: 'x',
  executionId: 'e',
  boot: 'boot',
  occasion: 'ci-wait',
  heads,
});
const live = { executionId: 'e-live', state: 'started', slot: { held: true } };
test("A13: a head a preservation gate confirmed on another Work's own branch is that Work's own push", () => {
  const wip = '7'.repeat(40);
  const works = [record(a, attempted(a)), { ...record(b, { state: 'not-publishable', verified: null }), preservation: preserved(b, [wip]) }];
  const others = otherPublications(works, { workId: a.workId, repositoryId: 3 });
  assert.deepEqual(others, [{ workId: b.workId, branch: b.branch, heads: [wip] }]);
  const now = { ...main, [`refs/heads/${a.branch}`]: a.head, [`refs/heads/${b.branch}`]: wip };
  const decision = decideDiscovery({ expect: expectOf(a), attempted: true, refsBefore: main, others, wipPushes: true, observation: observed(a, now) });
  assert.deepEqual([decision.outcome, decision.reasons], ['linked', []]);
  // Without any publication record the preservation names the branch.
  assert.deepEqual(otherPublications([{ ...record(b, null), preservation: preserved(b, [wip]) }], { workId: a.workId, repositoryId: 3 }), [
    { workId: b.workId, branch: b.branch, heads: [wip] },
  ]);
  // Another head on that branch, with that Work stopped, is still unexpected.
  const moved = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: main,
    others,
    wipPushes: true,
    observation: observed(a, { ...now, [`refs/heads/${b.branch}`]: 'e'.repeat(40) }),
  });
  assert.deepEqual([moved.outcome, moved.reasons], ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]]);
});

test('A13: a push on the own branch of a Work whose Execution is still running decides nothing until Control records it or that Execution ends', () => {
  const wip = '7'.repeat(40);
  const running = { ...record(b, null), branch: b.branch, execution: live };
  const others = otherPublications([record(a, attempted(a)), running], { workId: a.workId, repositoryId: 3 });
  assert.deepEqual(others, [{ workId: b.workId, branch: b.branch, heads: [], live: true }]);
  const now = { ...main, [`refs/heads/${a.branch}`]: a.head, [`refs/heads/${b.branch}`]: wip };
  const decide = (input: { wipPushes?: boolean; refs?: Record<string, string>; others?: typeof others }) => {
    const decision = decideDiscovery({
      expect: expectOf(a),
      attempted: true,
      refsBefore: main,
      others: input.others ?? others,
      ...(input.wipPushes === undefined ? { wipPushes: true } : { wipPushes: input.wipPushes }),
      observation: observed(a, input.refs ?? now),
    });
    return [decision.outcome, decision.reasons];
  };
  assert.deepEqual(decide({}), ['incomplete', [`CONCURRENT_WORK_PUSH_UNSETTLED:refs/heads/${b.branch}`]], 'the gate has not confirmed it yet: read again');
  const third = { workId: '9a0b1c2d-0000-4000-8000-000000000126', branch: 'factory/126-9a0b1c2d', heads: [], live: true as const };
  assert.deepEqual(decide({ others: [...others, third], refs: { ...now, [`refs/heads/${third.branch}`]: wip } }), [
    'incomplete',
    [`CONCURRENT_WORK_PUSH_UNSETTLED:refs/heads/${b.branch},refs/heads/${third.branch}`],
  ]);
  assert.deepEqual(
    decide({ wipPushes: false }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]],
    'with a persistent disk no Builder pushes work in progress',
  );
  assert.deepEqual(
    decide({ refs: { ...now, 'refs/tags/v9': a.head } }),
    ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch},refs/tags/v9`]],
    'a real change is never held back',
  );
  assert.deepEqual(
    decideDiscovery({
      expect: expectOf(a),
      attempted: true,
      refsBefore: { ...main, [`refs/heads/${b.branch}`]: wip },
      others,
      wipPushes: true,
      observation: observed(a, { ...main, [`refs/heads/${a.branch}`]: a.head }),
    }).outcome,
    'blocked',
    'a deletion is not a push',
  );
  // That Execution ended (slot released) without Control recording the head: unexpected.
  const ended = otherPublications([{ ...running, execution: { ...live, state: 'ended', slot: { held: false } } }], { workId: a.workId, repositoryId: 3 });
  assert.deepEqual(ended, []);
  assert.deepEqual(decide({ others: ended }), ['blocked', [`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`]]);
});

// Acceptance finding A14: the publish session created the Work's own PR with the correlation marker mistyped by one character. The refusal is
// right, but a human can correct the PR body: the block is re-evaluable and the SAME rule decides again from a new read (nothing is adopted).
test('A14: a block by an unknown pull request after an attempt is re-evaluable; the rule links the PR only once it classifies as own', () => {
  const now = { ...main, [`refs/heads/${a.branch}`]: a.head };
  const mistyped = { ...own(a), body: own(a).body!.replace(a.workId, `${a.workId.slice(0, -1)}0`) };
  const input = { expect: expectOf(a), attempted: true, refsBefore: main, others: [] };
  const first = decideDiscovery({ ...input, observation: { ...observed(a, now), candidates: [mistyped] } });
  assert.deepEqual(
    [first.outcome, first.reasons, first.candidates.map(item => item.reasons)],
    ['blocked', [`UNKNOWN_PULL_REQUEST:${a.pull}`], [['MARKER_ABSENT']]],
  );
  assert.deepEqual(reevaluationEligibility(blocked({ reasons: first.reasons })), { ok: true });
  assert.deepEqual(
    reevaluationEligibility(blocked({ reasons: [...first.reasons, `UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`] })),
    { ok: true },
    'both re-evaluable reasons together',
  );
  assert.deepEqual(reevaluationEligibility(blocked({ reasons: first.reasons, attempts: [] })), { ok: false, code: 'PUBLICATION_NOT_ATTEMPTED' });
  // Marker corrected by a human: the same PR now classifies as own and everything else of the rule still applies.
  const corrected = decideDiscovery({ ...input, observation: observed(a, now) });
  assert.deepEqual([corrected.outcome, corrected.reasons], ['linked', []]);
  // A marker alone adopts nothing: another author stays unknown, and a corrected own PR at another head is blocked by the rule.
  const human = decideDiscovery({
    ...input,
    observation: { ...observed(a, now), candidates: [{ ...own(a), author: { id: 7, login: 'someone', type: 'User' } }] },
  });
  assert.deepEqual([human.outcome, human.reasons], ['blocked', [`UNKNOWN_PULL_REQUEST:${a.pull}`]]);
  const moved = decideDiscovery({
    ...input,
    known: { heads: [], pullRequestId: null, expected: null, authorized: null },
    observation: {
      ...observed(a, { ...main, [`refs/heads/${a.branch}`]: 'e'.repeat(40) }),
      branch: { state: 'present', sha: 'e'.repeat(40) },
      candidates: [{ ...own(a), headSha: 'e'.repeat(40) }],
    },
  });
  assert.notEqual(moved.outcome, 'linked');
  // The operator is told exactly what to correct and which command to run.
  const marker = publicationMarker(a.workId, a.head);
  assert.equal(
    reevaluationGuidance(first.reasons, { workId: a.workId, marker }),
    ` If pull request #${a.pull} is this Work's own publication with a wrong marker, correct the ` +
      `marker line of its body to exactly \`${marker}\` and re-evaluate with \`factory reevaluate-publication ${a.workId} --reason <text>\`. Corrected on GitHub, the remote is read again on each pass.`,
  );
  assert.equal(
    reevaluationGuidance([`UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`], { workId: a.workId, marker }),
    ` If the changed refs are another Work's own publication, re-evaluate with \`factory reevaluate-publication ${a.workId} --reason <text>\`. Corrected on GitHub, the remote is read again on each pass.`,
  );
  assert.equal(reevaluationGuidance(['PULL_REQUEST_NOT_DRAFT', ...first.reasons], { workId: a.workId, marker }), '', 'no command where it does not apply');
});

// Acceptance finding A6 (sandbox without a persistent disk): the discovery in the boot decided nothing (e.g. the base protection read was
// denied) while Control's own evidence showed the verified commit on the Work's own branch on origin. The block was a dead end.
test('A6: a live basis whose verified commit Control knows to be on the own branch is recoverable; anything else keeps the block, worded by what is known', () => {
  const discovery = (branch: PublicationView['discoveries'][number]['branch']) => ({
    at: 'x',
    observedAt: 'x',
    trigger: 'verified' as const,
    outcome: 'incomplete' as const,
    reasons: ['BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'],
    branch,
    candidates: [],
  });
  const live = (overrides: Partial<PublicationView> = {}) =>
    blocked({
      reasons: [unpublishedBeforeStop, 'BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'],
      refsBefore: null,
      attempts: [],
      discoveries: [discovery({ state: 'absent' })],
      ...overrides,
    });
  const gate = { branch: a.branch, heads: ['9'.repeat(40), a.head] };
  // Evidence: the latest discovery read the own branch at the verified head, or a preservation gate confirmed that head on the own branch.
  assert.equal(verifiedHeadOnOrigin(live(), null), false);
  assert.equal(verifiedHeadOnOrigin(live({ discoveries: [discovery({ state: 'present', sha: a.head })] }), null), true);
  assert.equal(
    verifiedHeadOnOrigin(live({ discoveries: [discovery({ state: 'present', sha: a.head }), discovery({ state: 'present', sha: 'e'.repeat(40) })] }), null),
    false,
    'only the latest read',
  );
  assert.equal(verifiedHeadOnOrigin(live(), gate), true);
  assert.equal(verifiedHeadOnOrigin(live(), { branch: b.branch, heads: [a.head] }), false, 'a confirmation of another branch proves nothing');
  assert.equal(verifiedHeadOnOrigin(live(), { branch: a.branch, heads: ['9'.repeat(40)] }), false);
  assert.equal(liveBasisRecoverable(live(), gate), true);
  assert.equal(liveBasisRecoverable(live(), null), false);
  assert.equal(
    liveBasisRecoverable(live({ reasons: [unpublishedBeforeStop, 'CREDENTIALS_WITHDRAWN'] }), gate),
    false,
    'not an undecided read: repeating cannot decide it',
  );
  assert.equal(liveBasisRecoverable(live({ reasons: ['BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'] }), gate), false, 'not a live-basis block');
  assert.equal(liveBasisRecoverable(live({ ...attempted(a) }), gate), false, 'an attempted head is decided only by the discovery after it');
  assert.equal(liveBasisRecoverable(live({ state: 'awaiting-discovery' }), gate), false);
  // Works already blocked in this state: the operator command lifts the block back to the ordinary discovery.
  assert.deepEqual(reevaluationEligibility(live(), gate), { ok: true, liveBasis: true });
  assert.deepEqual(reevaluationEligibility(live({ discoveries: [discovery({ state: 'present', sha: a.head })] })), { ok: true, liveBasis: true });
  assert.deepEqual(reevaluationEligibility(live()), {
    ok: false,
    code: `NOT_REEVALUABLE:${unpublishedBeforeStop},BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED`,
  });
  assert.deepEqual(reevaluationEligibility(blocked(), gate), { ok: true }, 'the ticket 61 path is unchanged');
  // Lifted: the ordinary (non-live) discovery reads again after the boot ended, as for a basis that was never attempted.
  assert.deepEqual(
    publicationStep({
      result: 'open',
      execution: execution(),
      publication: live({ state: 'awaiting-discovery', reasons: ['BASE_PROTECTION_UNKNOWN:GITHUB_ACCESS_DENIED'] }),
    }),
    { kind: 'discover', trigger: 'verified', attempted: false },
  );
  // #124: the read in the boot never saw the own branch (rate limited): it is read again after cessation. A read that saw the branch
  // elsewhere settles it, and so does a reason no read decides.
  const step124 = (publication: PublicationView) => publicationStep({ result: 'open', execution: execution(), publication });
  const unread = { discoveries: [discovery({ state: 'unknown', code: 'GITHUB_RATE_LIMITED' })] };
  assert.deepEqual(step124(live(unread)), { kind: 'discover', trigger: 'verified', attempted: false });
  assert.deepEqual(step124(live()), { kind: 'none' }, 'the branch was read: the commit is not there');
  assert.deepEqual(step124(live({ ...unread, reasons: [unpublishedBeforeStop, 'CREDENTIALS_WITHDRAWN'] })), { kind: 'none' });
  assert.deepEqual(step124(live({ ...unread, ...attempted(a) })), { kind: 'none' });
  assert.deepEqual(step124(live({ discoveries: [] })), { kind: 'none' }, 'a block with no recorded read is not re-read by itself');
  // The block that remains says what is known: an incomplete read never proves that the commit is gone.
  const step = unpublishedBeforeStopStep(a.head, ['REFS_UNKNOWN:GITHUB_QUERY_FAILED']);
  assert.equal(
    step,
    `The verified commit ${a.head} was not published before its boot ended (REFS_UNKNOWN:GITHUB_QUERY_FAILED) and Control has not confirmed it on the Work branch on origin; ` +
      'the sandbox keeps no disk, so the commit survives only if it was pushed there. If a preservation gate or a later read of origin confirms it, the block lifts by itself ' +
      'and the ordinary discovery publishes it; otherwise the operator decides explicitly (a new Execution reproduces the work from the Ticket).',
  );
});

// The own pull request of ANOTHER Work of this installation, associated to this Work's Ticket only by a cross-reference (a human or a Builder
// mentioned the Ticket on it), is not an unknown pull request: it classifies as that Work's own. Anything else still holds or blocks.
test('a sibling Work own pull request associated to the Ticket is not unknown; a look-alike still is', () => {
  const sibling = [{ workId: b.workId, branch: b.branch, heads: [b.head] }];
  const before = decideDiscovery({
    expect: expectOf(a),
    attempted: false,
    refsBefore: main,
    others: sibling,
    observation: { ...observed(a, main), candidates: [own(b)] },
  });
  assert.ok(before.outcome !== 'held' && !before.reasons.some(reason => reason.startsWith('UNKNOWN_PULL_REQUEST')), JSON.stringify(before));
  const held = decideDiscovery({
    expect: expectOf(a),
    attempted: false,
    refsBefore: main,
    others: [],
    observation: { ...observed(a, main), candidates: [own(b)] },
  });
  assert.deepEqual([held.outcome, held.reasons], ['held', [`UNKNOWN_PULL_REQUEST:${b.pull}`]], 'without the sibling Work it is held as before');

  const now = { ...main, [`refs/heads/${a.branch}`]: a.head };
  const linked = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: main,
    others: sibling,
    observation: { ...observed(a, now), candidates: [own(a), own(b)] },
  });
  assert.deepEqual([linked.outcome, linked.reasons], ['linked', []]);
  const lookAlike = { ...own(b), author: { id: 7, login: 'someone', type: 'User' } };
  const blocked = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: main,
    others: sibling,
    observation: { ...observed(a, now), candidates: [own(a), lookAlike] },
  });
  assert.deepEqual([blocked.outcome, blocked.reasons], ['blocked', [`UNKNOWN_PULL_REQUEST:${b.pull}`]], 'the sibling marker alone adopts nothing');
});

test('unexpected ref changes are listed sorted and bounded, also without other Works', () => {
  const before: Record<string, string> = {};
  const now: Record<string, string> = {};
  for (let index = 20; index > 0; index--) now[`refs/tags/t${String(index).padStart(2, '0')}`] = 'c'.repeat(40);
  assert.deepEqual(
    unexpectedRefChanges(before, now, 'factory/x'),
    Array.from({ length: 16 }, (_, index) => `refs/tags/t${String(index + 1).padStart(2, '0')}`),
  );
});

test("with the Base's merge adopted, the trunk at its merge commit and the Base's branch deleted are expected; anything else still counts", () => {
  const merge = { trunk: 'main', mergeCommit: 'm'.repeat(40), baseBranch: 'factory/1-a' };
  const before = { 'refs/heads/main': 'b'.repeat(40), 'refs/heads/factory/1-a': 'a'.repeat(40), 'refs/heads/other': 'o'.repeat(40) };
  const now = { 'refs/heads/main': 'm'.repeat(40), 'refs/heads/other': 'o'.repeat(40) };
  assert.deepEqual(unexpectedRefChanges(before, now, 'factory/x', [], merge), []);
  assert.deepEqual(unexpectedRefChanges(before, now, 'factory/x'), ['refs/heads/factory/1-a', 'refs/heads/main'], 'without the adoption: today');
  assert.deepEqual(
    unexpectedRefChanges(before, { ...now, 'refs/heads/main': 'n'.repeat(40), 'refs/heads/factory/1-a': 'z'.repeat(40) }, 'factory/x', [], merge),
    ['refs/heads/factory/1-a', 'refs/heads/main'],
    'the trunk past the merge commit, the Base branch moved',
  );
  assert.deepEqual(
    unexpectedRefChanges(before, { ...now, 'refs/heads/factory/1-a': 'a'.repeat(40), 'refs/heads/other': 'm'.repeat(40) }, 'factory/x', [], merge),
    ['refs/heads/other'],
    'another branch at the merge commit',
  );
  assert.deepEqual(unexpectedRefChanges(before, { 'refs/heads/main': 'm'.repeat(40) }, 'factory/x', [], merge), ['refs/heads/other'], 'another branch deleted');
  const adopted = {
    baseWork: 'w-1',
    mergeCommit: 'm'.repeat(40),
    from: { branch: 'factory/1-a', head: 'a'.repeat(40) },
    to: { branch: 'main', head: 'b'.repeat(40) },
    at: 'x',
  };
  assert.deepEqual(baseMergeRefs(adopted), merge);
  assert.equal(baseMergeRefs(null), null);
  assert.equal(baseMergeRefs(undefined), null);
});

test('only reasons that start with a re-evaluable code are re-evaluable, and the re-evaluation wording is exact', () => {
  assert.equal(reevaluableReasons([]), false);
  assert.equal(reevaluableReasons(['X_UNEXPECTED_REF_CHANGE:refs/heads/main']), false);
  assert.equal(reevaluableReasons(['X_UNKNOWN_PULL_REQUEST:4']), false);
  assert.equal(reevaluableReasons(['UNEXPECTED_REF_CHANGE:refs/heads/main', 'UNKNOWN_PULL_REQUEST:4']), true);
  const work = { workId: a.workId, marker: publicationMarker(a.workId, a.head) };
  assert.equal(
    reevaluationGuidance(['UNKNOWN_PULL_REQUEST:5,6', 'UNKNOWN_PULL_REQUEST:7', 'UNEXPECTED_REF_CHANGE:refs/heads/x'], work),
    ` If pull request #5, #6, #7 is this Work's own publication with a wrong marker, correct the marker line of its body to exactly \`${work.marker}\`; ` +
      `if the changed refs are another Work's own publication and re-evaluate with \`factory reevaluate-publication ${a.workId} --reason <text>\`. Corrected on GitHub, the remote is read again on each pass.`,
  );
  // Why each unknown pull request was refused, and the marker named only where it is what refused it.
  const candidate = (number: number, reasons: string[]) => ({ number, url: `u/${number}`, own: false, reasons, base: 'main' });
  assert.equal(
    reevaluationGuidance(['UNKNOWN_PULL_REQUEST:5,6'], { ...work, base: 'factory/1-a' }, [
      candidate(5, ['OTHER_BASE', 'AUTHOR_NOT_FACTORY_APP']),
      candidate(6, ['MARKER_ABSENT']),
    ]),
    " Refused: #5 (OTHER_BASE: targets `main`, the Work's base is `factory/1-a`, AUTHOR_NOT_FACTORY_APP); #6 (MARKER_ABSENT)." +
      ` If pull request #6 is this Work's own publication with a wrong marker, correct the marker line of its body to exactly \`${work.marker}\`; ` +
      "if pull request #5 is this Work's own publication, correct on GitHub what refused it and " +
      `re-evaluate with \`factory reevaluate-publication ${a.workId} --reason <text>\`. Corrected on GitHub, the remote is read again on each pass.`,
  );
  const blocked = { state: 'blocked', refsBefore: main, verified: null, attempts: [], reconciliation: null, branch: a.branch, discoveries: [] };
  assert.deepEqual(reevaluationEligibility({ ...blocked, reasons: [] } as never), { ok: false, code: 'NOT_REEVALUABLE:NO_REASON' });
  const long = reevaluationEligibility({ ...blocked, reasons: ['X'.repeat(300)] } as never);
  assert.deepEqual(long, { ok: false, code: `NOT_REEVALUABLE:${'X'.repeat(184)}` });
});

test('an undecided read of a live basis is anything but withdrawn credentials, and its next step lists every reason', () => {
  assert.equal(unpublishedBeforeStop, 'VERIFIED_COMMIT_NOT_PUBLISHED_BEFORE_STOP');
  assert.equal(undecidedRead([unpublishedBeforeStop, 'GITHUB_QUERY_FAILED']), true);
  assert.equal(undecidedRead([unpublishedBeforeStop, 'PROMPT_TOO_LARGE']), true, 'a reason of an older Record decides nothing by itself');
  assert.equal(undecidedRead([unpublishedBeforeStop, 'CREDENTIALS_WITHDRAWN']), false);
  assert.ok(
    unpublishedBeforeStopStep(a.head, ['A', 'B']).startsWith(`The verified commit ${a.head} was not published before its boot ended (A, B) and Control`),
  );
  const verified = { head: a.head } as PublicationView['verified'];
  assert.equal(verifiedHeadOnOrigin({ verified: null, branch: a.branch, discoveries: [] }, { branch: a.branch, heads: [a.head] }), false);
  assert.equal(verifiedHeadOnOrigin({ verified, branch: a.branch, discoveries: [] }, { branch: a.branch, heads: [a.head] }), true);
  assert.equal(verifiedHeadOnOrigin({ verified, branch: a.branch, discoveries: [] }, null), false);
  assert.equal(
    verifiedHeadOnOrigin({ verified: { head: '' } as PublicationView['verified'], branch: a.branch, discoveries: [] }, { branch: a.branch, heads: [''] }),
    false,
    'a verified basis without a head is never on origin',
  );
});

test("a ref a person moved in the window is not the guest's effect; one the Factory App moved outside a Work's own branch, or whose author is unread, still blocks", () => {
  const person = { login: 'operator-one', id: 5 };
  const zero = '0'.repeat(40);
  const push = (before: string, after: string, actor: { login: string; id: number } | null = person) => ({ before, after, type: 'push', actor, at: 'x' });
  const complete = (...entries: ReturnType<typeof push>[]) => ({ state: 'complete' as const, entries, truncated: false });
  const others = otherPublications([record(a, attempted(a)), record(b, attempted(b))], { workId: a.workId, repositoryId: 3 });
  const before: Record<string, string> = { ...main, 'refs/heads/people': '1'.repeat(40), [`refs/heads/${b.branch}`]: b.head };
  const decide = (now: Record<string, string>, refActivity: Record<string, unknown> | undefined, otherBranches = [b.branch]) => {
    const decision = decideDiscovery({
      expect: expectOf(a),
      attempted: true,
      refsBefore: before,
      others,
      otherBranches,
      observation: { ...observed(a, { ...now, [`refs/heads/${a.branch}`]: a.head }), ...(refActivity ? { refActivity } : {}) } as Parameters<
        typeof decideDiscovery
      >[0]['observation'],
    });
    return [decision.outcome, decision.reasons];
  };
  const moved = { ...before, 'refs/heads/people': '2'.repeat(40) };
  const linked = ['linked', []];
  const blockedBy = (refs: string) => ['blocked', [`UNEXPECTED_REF_CHANGE:${refs}`]];

  // People's pushes: moved (in several pushes, ignoring a later one made after the refs were read), created and deleted.
  assert.deepEqual(
    decide(moved, {
      'refs/heads/people': complete(push('2'.repeat(40), '9'.repeat(40)), push('3'.repeat(40), '2'.repeat(40)), push('1'.repeat(40), '3'.repeat(40))),
    }),
    linked,
  );
  assert.deepEqual(
    decide({ ...before, 'refs/heads/new': '4'.repeat(40) }, { 'refs/heads/new': complete(push(zero, '4'.repeat(40))) }),
    linked,
    'created by a person',
  );
  const deleted = Object.fromEntries(Object.entries(before).filter(([ref]) => ref !== 'refs/heads/people'));
  assert.deepEqual(decide(deleted, { 'refs/heads/people': complete(push('1'.repeat(40), zero)) }), linked, 'deleted by a person');
  assert.deepEqual(
    decide({ ...before, [`refs/heads/${b.branch}`]: 'e'.repeat(40) }, { [`refs/heads/${b.branch}`]: complete(push(b.head, 'e'.repeat(40))) }),
    linked,
    "a person's push on another Work's branch",
  );

  // The Factory App: another Work's own branch it moved is that Work's publication, at a head Control never recorded too.
  const byApp = (from: string, to: string) => push(from, to, app);
  assert.deepEqual(
    decide({ ...before, [`refs/heads/${b.branch}`]: 'e'.repeat(40) }, { [`refs/heads/${b.branch}`]: complete(byApp(b.head, 'e'.repeat(40))) }),
    linked,
  );
  assert.deepEqual(
    decide({ ...before, 'refs/heads/factory/9-old': 'e'.repeat(40) }, { 'refs/heads/factory/9-old': complete(byApp(zero, 'e'.repeat(40))) }, [
      b.branch,
      'factory/9-old',
    ]),
    linked,
    'the branch of another Work of the installation, whatever its state',
  );
  // ... but anywhere else, a deletion of that branch, or a person's push it then moved on, still block.
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': complete(byApp('1'.repeat(40), '2'.repeat(40))) }),
    blockedBy('refs/heads/people'),
    'the App on a branch of no Work',
  );
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': complete(byApp('3'.repeat(40), '2'.repeat(40)), push('1'.repeat(40), '3'.repeat(40))) }),
    blockedBy('refs/heads/people'),
    "one push of the App among people's",
  );
  const withoutB = Object.fromEntries(Object.entries(before).filter(([ref]) => ref !== `refs/heads/${b.branch}`));
  assert.deepEqual(
    decide(withoutB, { [`refs/heads/${b.branch}`]: complete(byApp(b.head, zero)) }),
    blockedBy(`refs/heads/${b.branch}`),
    "the App deleted another Work's branch",
  );
  assert.deepEqual(
    decide({ ...before, 'refs/heads/people': 'e'.repeat(40) }, { 'refs/heads/people': complete(byApp('1'.repeat(40), 'e'.repeat(40))) }, []),
    blockedBy('refs/heads/people'),
  );
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': complete(push('1'.repeat(40), '2'.repeat(40), { login: app.login, id: 1 })) }),
    linked,
    'an account named like the App is not the pinned App',
  );
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': complete(push('1'.repeat(40), '2'.repeat(40), { login: 'renamed-app[bot]', id: app.id })) }),
    linked,
    "an account with the App's id under another login is not the pinned App",
  );
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': complete(push('3'.repeat(40), '2'.repeat(40)), push('1'.repeat(40), '3'.repeat(40), null)) }),
    blockedBy('refs/heads/people'),
    "one push without its actor among people's",
  );

  // An author that cannot be read: the activity unknown, absent, truncated, not reaching the snapshot tip, or a push without its actor.
  for (const [activity, label] of [
    [undefined, 'activity not reported'],
    [{ 'refs/heads/people': { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } }, 'activity unknown'],
    [{}, 'the ref beyond the bound'],
    [{ 'refs/heads/people': complete() }, 'no push reported'],
    [{ 'refs/heads/people': complete(push('3'.repeat(40), '2'.repeat(40))) }, 'the pushes do not reach the snapshot tip'],
    [{ 'refs/heads/people': complete(push('3'.repeat(40), '2'.repeat(40)), push('1'.repeat(40), '4'.repeat(40))) }, 'a gap between two pushes'],
    [{ 'refs/heads/people': complete(push('1'.repeat(40), '2'.repeat(40), null)) }, 'a push without its actor'],
    [{ 'refs/heads/people': { ...complete(push('3'.repeat(40), '2'.repeat(40))), truncated: true } }, 'truncated before the snapshot tip'],
  ] as const)
    assert.deepEqual(decide(moved, activity as Record<string, unknown> | undefined), blockedBy('refs/heads/people'), label);
  assert.deepEqual(
    decide(moved, { 'refs/heads/people': { ...complete(push('1'.repeat(40), '2'.repeat(40))), truncated: true } }),
    linked,
    'truncated after the pushes of the window: their authors are all read',
  );
  // A tag has no push activity: it still blocks, next to a person's push that does not.
  assert.deepEqual(
    decide({ ...moved, 'refs/tags/v9': a.head }, { 'refs/heads/people': complete(push('1'.repeat(40), '2'.repeat(40))) }),
    blockedBy('refs/tags/v9'),
  );
});

test('an unexpected ref change names at most 16 refs', () => {
  const tags = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`refs/tags/v${String(index).padStart(2, '0')}`, a.head]));
  const decision = decideDiscovery({ expect: expectOf(a), attempted: true, refsBefore: main, observation: observed(a, { ...main, ...tags }) });
  assert.deepEqual(decision.reasons, [`UNEXPECTED_REF_CHANGE:${Object.keys(tags).slice(0, 16).join(',')}`]);
});

test('a pass cut short by the reading limit blocks by the reading it could not finish, and never names a ref it did not read', () => {
  const person = { login: 'operator-one', id: 5 };
  const zero = '0'.repeat(40);
  const tip = (n: number) => n.toString(16).padStart(40, '0');
  const push = (before: string, after: string, actor: { login: string; id: number } | null = person) => ({ before, after, type: 'push', actor, at: 'x' });
  const complete = (...entries: ReturnType<typeof push>[]) => ({ state: 'complete' as const, entries, truncated: false });
  const ref = (name: number) => `refs/heads/people-${String(name).padStart(2, '0')}`;
  const created = (count: number) => Array.from({ length: count }, (_, index) => ref(index + 1));
  const now = Object.fromEntries(created(33).map((name, index) => [name, tip(index + 1)]));
  const readByPeople = (count: number): Record<string, PushActivity> =>
    Object.fromEntries(created(count).map((name, index) => [name, complete(push(zero, tip(index + 1)))]));
  const decide = (activity: Record<string, PushActivity>, incomplete: { read: number; total: number } | undefined = { read: 32, total: 33 }) =>
    decideDiscovery({
      expect: expectOf(a),
      attempted: true,
      refsBefore: main,
      observation: observed(a, { ...now, [`refs/heads/${a.branch}`]: a.head }, activity, incomplete),
    });

  // Every ref the pass read has people's pushes behind it: the only thing left is the reading it could not finish.
  const cut = decide(readByPeople(32));
  assert.deepEqual([cut.outcome, cut.reasons], ['blocked', ['REF_ACTIVITY_INCOMPLETE:32/33']], 'the reading that stopped says how far it went');
  assert.deepEqual(guestEffectOutOfScope(cut.reasons), [], 'a reading cut short is no effect of the guest');

  // A ref the pass read and nothing explains blocks as it did, next to the reading it could not finish.
  const byApp = (before: string, after: string) => push(before, after, app);
  const pushed = decide({ ...readByPeople(32), [ref(5)]: complete(byApp(zero, tip(5))) });
  assert.deepEqual([pushed.outcome, pushed.reasons], ['blocked', [`UNEXPECTED_REF_CHANGE:${ref(5)}`, 'REF_ACTIVITY_INCOMPLETE:32/33']]);
  assert.deepEqual(guestEffectOutOfScope(pushed.reasons), [`UNEXPECTED_REF_CHANGE:${ref(5)}`], 'a ref read and unexplained still counts');

  // The refs Control's own records already explain, with the tips that explain them: exactly what the pass leaves out of its reading.
  const other = otherPublications([record(a, attempted(a)), record(b, attempted(b))], { workId: a.workId, repositoryId: 3 });
  assert.deepEqual(explainedRefs(other, null), [{ ref: `refs/heads/${b.branch}`, tips: [b.head] }]);
  assert.deepEqual(explainedRefs(other, { trunk: 'main', mergeCommit: 'f'.repeat(40), baseBranch: 'factory/9-base' }), [
    { ref: `refs/heads/${b.branch}`, tips: [b.head] },
    { ref: 'refs/heads/main', tips: ['f'.repeat(40)] },
    { ref: 'refs/heads/factory/9-base', tips: [null] },
  ]);

  // More changed refs than sixteen, every one read and explained: nothing is left to block the publication.
  const many = Object.fromEntries(created(20).map((name, index) => [name, tip(index + 1)]));
  const released = decideDiscovery({
    expect: expectOf(a),
    attempted: true,
    refsBefore: main,
    observation: observed(a, { ...main, ...many, [`refs/heads/${a.branch}`]: a.head }, readByPeople(20)),
  });
  assert.deepEqual([released.outcome, released.reasons], ['linked', []], 'twenty refs people moved: none of them an unexpected change');
});

test("the other Works' own branches are those of the other Works of the same repository, each once, whatever their state", () => {
  const self = { workId: a.workId, repositoryId: 3 };
  const work = (workId: string, fields: object, repositoryId = 3) => ({ work_id: workId, repository: { repositoryId }, ...fields });
  const works = [
    work(a.workId, { branch: a.branch }),
    work('w-published', { publication: { branch: 'factory/1-published' }, preservation: { branch: 'factory/1-preserved', heads: [] }, branch: 'x' }),
    work('w-preserved', { preservation: { branch: 'factory/2-preserved', heads: [] }, branch: 'x' }),
    work('w-plain', { branch: 'factory/3-plain' }),
    work('w-again', { branch: 'factory/3-plain' }),
    work('w-none', {}),
    work('w-elsewhere', { branch: 'factory/4-elsewhere' }, 99),
  ] as Parameters<typeof otherWorkBranches>[0];
  assert.deepEqual(otherWorkBranches(works, self), ['factory/1-published', 'factory/2-preserved', 'factory/3-plain']);
});

test('a block out of draft returns to the readiness pass alone, or with a head not verified only when Control proves the verified head is on origin', () => {
  const pullRequest = { state: 'open', merged: false } as PublicationView['pullRequest'];
  const stuck = (reasons: string[], publication: Partial<PublicationView> = {}) => blocked({ reasons, pullRequest, discoveries: [], ...publication });
  const gate = { branch: a.branch, heads: ['9'.repeat(40), a.head] };
  const of = (publication: PublicationView, preservation: typeof gate | null = null, impediments: { code: string }[] = []) =>
    outOfDraftBlock({ publication, preservation, impediments });
  const both = ['PUBLISHED_HEAD_NOT_VERIFIED', 'PULL_REQUEST_NOT_DRAFT'];
  assert.equal(of(stuck(['PULL_REQUEST_NOT_DRAFT'])), true);
  assert.equal(of(stuck(both), gate), true, 'the preservation gate confirmed the verified head on the own branch');
  assert.equal(
    of(stuck(both, { discoveries: [{ branch: { state: 'present', sha: a.head } } as PublicationView['discoveries'][number]] })),
    true,
    'the latest discovery read the own branch at the verified head',
  );
  assert.equal(of(stuck(both)), false, 'nothing proves the verified head is on origin');
  assert.equal(of(stuck(both), { branch: b.branch, heads: [a.head] }), false, 'a confirmation of another branch proves nothing');
  assert.equal(of(stuck(both), { branch: a.branch, heads: ['9'.repeat(40)] }), false);
  assert.equal(of(stuck(['PUBLISHED_HEAD_NOT_VERIFIED']), gate), false, 'never without the pull request out of draft');
  for (const other of ['OWN_PULL_REQUEST_CLOSED', 'REMOTE_BRANCH_CHANGED', `UNEXPECTED_REF_CHANGE:refs/heads/${b.branch}`])
    assert.equal(of(stuck([...both, other]), gate), false, `${other} stays out`);
  assert.equal(of(stuck(both, { pullRequest: { state: 'closed', merged: false } as PublicationView['pullRequest'] }), gate), false);
  assert.equal(of(stuck(both), gate, [{ code: 'GUEST_EFFECT_OUT_OF_SCOPE' }]), false, 'the operator decides an effect beyond the scope');
  assert.equal(of(stuck(both, { state: 'published' }), gate), false);
});

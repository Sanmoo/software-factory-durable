import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyInterruption } from '../../src/control/rules/recovery.js';
import type { PreservationObservation } from '../../src/contracts/index.js';
import {
  channelWorkspaceNote,
  checkpointLease,
  checkpointPublished,
  checkpointRefusal,
  checkpointUnkept,
  capturesLease,
  checkpointable,
  correctionPushPolicy,
  discardDetail,
  gateAttempt,
  gateCorrectionPrompt,
  gateCorrectionPush,
  gateDecision,
  gateLease,
  gateNext,
  gateLossReason,
  gateWaitSeconds,
  gateRefusalLimit,
  humanTip,
  humanTipCheck,
  humanTips,
  type TipFacts,
  gateRefusedCode,
  leaseDivergence,
  preservedHeads,
  recordPreserved,
  unpublishedHeads,
  unpublishedLossReason,
} from '../../src/control/rules/preservation.js';
import { knownRemote } from '../../src/control/rules/divergence.js';
import { decideDiscovery } from '../../src/control/rules/publication.js';
import type { PublicationView } from '../../src/control/types.js';

// v2 ticket 07 (V2-05..V2-07, pure rules): what the preservation gate accepts, the six refusals of proof G1 each under its own reason, the
// instruction that returns a refusal to the Builder and the block after three refusals in a row.

const head = 'a'.repeat(40),
  other = 'b'.repeat(40);
const guest = (patch: Partial<Extract<PreservationObservation, { status: 'observed' }>> = {}): PreservationObservation => ({
  status: 'observed',
  head,
  modified: 0,
  untracked: 0,
  stashes: 0,
  remote: { state: 'present', sha: head },
  ...patch,
});
const origin = { state: 'present' as const, sha: head };
const app = { login: 'factory-app[bot]', id: 42 };
/** Nothing tells that a tip is the Factory's own: no confirmed commit and no push activity read. */
const facts = (patch: Partial<TipFacts> = {}): TipFacts => ({ human: [], preserved: [], app, ...patch });

test('the gate accepts only a clean workspace without stash whose HEAD is the Work branch tip on `origin`, and names that commit', () => {
  assert.deepEqual(gateDecision({ observation: guest(), origin }), { outcome: 'accepted', commit: head });
});

test('the six dirty cases of G1 are refused, each with its own reason', () => {
  const refusal = (observation: PreservationObservation, control: Parameters<typeof gateDecision>[0]['origin'] = origin) => {
    const decision = gateDecision({ observation, origin: control });
    assert.equal(decision.outcome, 'refused');
    return decision.outcome === 'refused' ? decision.code : '';
  };
  const codes = [
    refusal(guest({ modified: 2 })),
    refusal(guest({ untracked: 1 })),
    refusal(guest({ stashes: 1 })),
    refusal(guest({ remote: { state: 'present', sha: other } })),
    refusal(guest({ remote: { state: 'unavailable' } })),
    // The guest says "published", Control's own read of `origin` does not show that commit.
    refusal(guest(), { state: 'present', sha: other }),
  ];
  assert.deepEqual(codes, ['WORKSPACE_MODIFIED', 'WORKSPACE_UNTRACKED', 'STASH_PRESENT', 'HEAD_NOT_PUBLISHED', 'REMOTE_UNAVAILABLE', 'REMOTE_UNCONFIRMED']);
  assert.equal(new Set(codes).size, 6);
  // A branch that does not exist on `origin` yet is an unpublished commit; a read Control could not make confirms nothing.
  assert.equal(refusal(guest({ remote: { state: 'absent' } })), 'HEAD_NOT_PUBLISHED');
  assert.equal(refusal(guest(), { state: 'unknown', code: 'ORIGIN_NOT_READ' }), 'REMOTE_UNCONFIRMED');
  assert.equal(refusal(guest(), { state: 'absent' }), 'REMOTE_UNCONFIRMED');
  // No observation is never preservation.
  assert.equal(refusal({ status: 'unavailable', code: 'CHANNEL_CLOSED' }), 'GATE_OBSERVATION_UNAVAILABLE');
  // The local state is reported before the remote one: it is what the Builder corrects first.
  assert.equal(refusal(guest({ modified: 1, untracked: 1, stashes: 1, remote: { state: 'unavailable' } })), 'WORKSPACE_MODIFIED');
});

test('the refusal diagnostic carries the facts the Builder needs', () => {
  const decision = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  assert.deepEqual(decision, { outcome: 'refused', code: 'HEAD_NOT_PUBLISHED', detail: `HEAD ${head} is not the tip of the Work branch on origin (${other})` });
});

test('the instruction returned to the Builder names the reason, the one push allowed and forbids versioning secrets', () => {
  const prompt = gateCorrectionPrompt({
    occasion: 'question',
    refusal: { code: 'WORKSPACE_UNTRACKED', detail: '1 untracked file(s) not ignored' },
    attempt: 1,
    branch: 'factory/3-0123abcd',
    push: 'git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/factory/3-0123abcd',
    pullRequest: false,
  });
  assert.match(prompt, /WORKSPACE_UNTRACKED: 1 untracked file\(s\) not ignored/);
  assert.ok(prompt.includes('git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/factory/3-0123abcd'));
  assert.match(prompt, /refusal 1 of 3/);
  assert.match(prompt, /work in progress/i);
  assert.match(prompt, /no pull request is needed/i);
  assert.match(prompt, /does not authorize committing secrets/i);
  assert.match(prompt, /report the impediment instead of forcing the commit/i);
});

test('three refusals in a row end the boot as a loss whose reason is the diagnostic of the last one; the end is transient, never a block (Operator decision 7 of 2026-11-21)', () => {
  assert.equal(gateRefusalLimit, 3);
  assert.equal(
    gateLossReason({ occasion: 'ci-wait', refusal: { code: 'STASH_PRESENT', detail: '2 stash entr(ies)' }, refusals: 3 }),
    'Ended by the Factory: the preservation gate refused 3 time(s) in a row before ci-wait (last: STASH_PRESENT: 2 stash entr(ies)).',
  );
  assert.equal(gateRefusedCode, 'PRESERVATION_GATE_REFUSED');
  // The Execution comes back through the queue as one operational recovery, like the death of the environment.
  assert.deepEqual(classifyInterruption(gateRefusedCode), { kind: 'recoverable' });
  const prompt = gateCorrectionPrompt({
    occasion: 'question',
    refusal: { code: 'STASH_PRESENT', detail: 'x' },
    attempt: 2,
    branch: 'b',
    push: 'p',
    pullRequest: false,
  });
  assert.match(prompt, /after 3 in a row this environment is ended and what is not on origin is LOST/);
});

test("commits confirmed by the gate are the Factory's own on `origin`: a WIP tip is never taken for a human change", () => {
  const first = recordPreserved(null, { commit: head, branch: 'factory/3-x', confirmedAt: 't1', executionId: 'e1', boot: 'b1', occasion: 'question' });
  const second = recordPreserved(first, { commit: other, branch: 'factory/3-x', confirmedAt: 't2', executionId: 'e2', boot: 'b2', occasion: 'ci-wait' });
  assert.deepEqual([second.commit, second.occasion, second.heads], [other, 'ci-wait', [head, other]]);
  assert.deepEqual(preservedHeads({ preservation: second }), [head, other]);
  assert.deepEqual(preservedHeads({}), []);
  const publication = { linkedHeads: [], attempts: [], discoveries: [], divergences: [], verified: { head: 'c'.repeat(40) } } as unknown as PublicationView;
  assert.deepEqual(knownRemote(publication, false, false, [head]).heads, [head]);
  // No PR yet, the Work branch holds a gate-confirmed WIP commit: the verified head is published over exactly that tip (lease), not blocked.
  const expect = {
    workId: 'w',
    ticketNumber: 3,
    branch: 'factory/3-x',
    base: 'main',
    repositoryId: 3,
    head: 'c'.repeat(40),
    app: { login: 'factory-app[bot]', id: 1 },
  };
  const observation = {
    kind: 'observed' as const,
    repositoryId: 3,
    candidates: [],
    branch: { state: 'present' as const, sha: head },
    refs: { state: 'complete' as const, refs: {} },
    baseProtection: { state: 'pull-request-required' as const },
  };
  const decide = (heads: string[]) =>
    decideDiscovery({
      expect: expect as never,
      attempted: false,
      known: knownRemote(publication, false, false, heads),
      preservedHeads: heads,
      observation: observation as never,
    });
  assert.deepEqual(decide([]).reasons, ['REMOTE_BRANCH_UNKNOWN_CHANGE']);
  const decision = decide([head]);
  assert.equal(decision.outcome, 'absent');
  assert.deepEqual(decision.outcome === 'absent' ? decision.expectedRemote : null, { state: 'present', sha: head });
});

test('the push the instruction names is exactly the one the Builder Host allows (the same literal is pinned in test/workers/push-policy.test.ts)', () => {
  assert.equal(
    gateCorrectionPush('factory/3-0b9c6a52', 'https://github.com/acme/project.git'),
    'git -C /workspace/checkout push https://github.com/acme/project.git HEAD:refs/heads/factory/3-0b9c6a52',
  );
});

test('the correction push carries the lease Control read when it has one, and the instruction forbids recapturing it', () => {
  const push = gateCorrectionPush('factory/3-0b9c6a52', 'origin', { sha: other, human: false });
  assert.equal(push, `git -C /workspace/checkout push --force-with-lease=refs/heads/factory/3-0b9c6a52:${other} origin HEAD:refs/heads/factory/3-0b9c6a52`);
  const prompt = gateCorrectionPrompt({
    occasion: 'ci-wait',
    refusal: { code: 'HEAD_NOT_PUBLISHED', detail: 'x' },
    attempt: 1,
    branch: 'factory/3-0b9c6a52',
    push,
    lease: { sha: other, human: false },
    pullRequest: true,
  });
  assert.ok(prompt.includes(push));
  assert.match(prompt, new RegExp(`only while origin is still at ${other}`));
  assert.match(prompt, /never fetch to retry with another lease/i);
  assert.doesNotMatch(prompt, /fetch and integrate the remote tip/);
});

test('after the lease was recorded, an origin that moved away from it is a divergence, never a new lease', () => {
  const moved = '9'.repeat(40);
  const observation = guest({ remote: { state: 'present', sha: moved } });
  const decision = leaseDivergence(gateDecision({ observation, origin: { state: 'present', sha: moved } }), { state: 'present', sha: moved }, other);
  assert.deepEqual(decision, {
    outcome: 'refused',
    code: 'REMOTE_DIVERGED',
    detail: `origin moved to ${moved} after the Factory read ${other}: the lease is never captured again`,
  });
  // Still at the leased tip: the ordinary refusal, corrected with the same lease.
  const tip = { state: 'present' as const, sha: other };
  const same = leaseDivergence(gateDecision({ observation: guest({ remote: tip }), origin: tip }), tip, other);
  assert.equal(same.outcome === 'refused' && same.code, 'HEAD_NOT_PUBLISHED');
});

test('the lease is the origin tip Control read for the first unpublished HEAD, and is kept for the rest of the return of control', () => {
  const unpublished = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  const tip = { state: 'present' as const, sha: other };
  assert.deepEqual(gateLease(null, unpublished, tip, facts({ preserved: [other] })), { sha: other, human: false });
  const kept = { sha: head, human: false };
  assert.equal(gateLease(kept, unpublished, tip, facts({ human: [other] })), kept, 'never captured again');
  assert.equal(gateLease(null, unpublished, { state: 'unknown', code: 'ORIGIN_NOT_READ' }, facts()), null, 'no read, no lease: the push stays without force');
  assert.equal(gateLease(null, gateDecision({ observation: guest({ modified: 1 }), origin }), tip, facts()), null, 'only an unpublished HEAD is leased');
});

test('a refusal is corrected while the workspace was observed, and ends the boot at the last refusal or at a divergence', () => {
  const refused = gateDecision({ observation: guest({ stashes: 1 }), origin });
  const diverged = { outcome: 'refused' as const, code: 'REMOTE_DIVERGED' as const, detail: 'x' };
  assert.equal(gateNext(1, guest(), refused), 'correct');
  assert.equal(gateNext(1, { status: 'unavailable', code: 'CHANNEL_CLOSED' }, refused), 'check-again');
  assert.equal(gateNext(gateRefusalLimit, guest(), refused), 'end');
  assert.equal(gateNext(1, guest(), diverged), 'end');
});

test("an origin Control could not read under GitHub's rate limit waits the window and reads again: never a refusal counted toward the loss", () => {
  const limited = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_RATE_LIMITED', cause: 'GITHUB_RATE_LIMITED', waitSeconds: 420 };
  const refused = gateDecision({ observation: guest(), origin: limited });
  assert.deepEqual([refused.outcome, refused.outcome === 'refused' && refused.code], ['refused', 'REMOTE_UNCONFIRMED']);
  assert.equal(gateWaitSeconds(refused, limited), 420, 'the window GitHub gave');
  const transport = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_TRANSPORT_UNAVAILABLE', cause: 'GITHUB_TRANSPORT_UNAVAILABLE' };
  assert.equal(gateWaitSeconds(gateDecision({ observation: guest(), origin: transport }), transport), 60, 'a minute when it gave none');
  // Even at the last refusal the wait is no refusal of the Builder's work: the boot does not end on it.
  assert.equal(gateNext(gateRefusalLimit, guest(), refused, limited), 'wait');
  // Any other unread origin (a code that only names GitHub is not its cause), or a refusal of the workspace itself, is no wait.
  const unread = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ' };
  const named = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_RATE_LIMITED' };
  assert.equal(gateWaitSeconds(gateDecision({ observation: guest(), origin: named }), named), null);
  assert.equal(gateWaitSeconds(gateDecision({ observation: guest(), origin: unread }), unread), null);
  assert.equal(gateNext(gateRefusalLimit, guest(), gateDecision({ observation: guest(), origin: unread }), unread), 'end');
  const dirty = gateDecision({ observation: guest({ modified: 1 }), origin: limited });
  assert.equal(gateWaitSeconds(dirty, limited), null);
  assert.equal(gateNext(1, guest({ modified: 1 }), dirty, limited), 'correct');
});

test('a HEAD outside origin is remembered as refused; one equal to the origin tip is not', () => {
  assert.deepEqual(unpublishedHeads(guest({ remote: { state: 'present', sha: other } })), [head]);
  assert.deepEqual(unpublishedHeads(guest({ remote: { state: 'absent' } })), [head]);
  assert.deepEqual(unpublishedHeads(guest({ modified: 1 })), []);
  assert.deepEqual(unpublishedHeads({ status: 'unavailable', code: 'CHANNEL_CLOSED' }), []);
});

test('the recorded attempt names the lease of an unpublished HEAD and the HEADs an acceptance discarded', () => {
  const unpublished = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  assert.deepEqual(gateAttempt('t', unpublished, { lease: { sha: other, human: true } }), {
    at: 't',
    outcome: 'refused',
    code: 'HEAD_NOT_PUBLISHED',
    detail: `HEAD ${head} is not the tip of the Work branch on origin (${other})`,
    lease: other,
  });
  assert.equal('lease' in gateAttempt('t', gateDecision({ observation: guest({ stashes: 1 }), origin }), { lease: { sha: other, human: false } }), false);
  assert.deepEqual(gateAttempt('t', { outcome: 'accepted', commit: head }, { discarded: [other] }), {
    at: 't',
    outcome: 'accepted',
    code: null,
    commit: head,
    discarded: [other],
  });
  assert.equal('discarded' in gateAttempt('t', { outcome: 'accepted', commit: head }, { discarded: [] }), false);
  assert.equal(discardDetail('ci-wait', head, [other]), `ci-wait: ${head} does not contain the refused HEAD(s) ${other}: their commits are lost`);
});

test('every refusal of the gate carries its exact diagnostic, bounded to 400 characters', () => {
  const detail = (observation: PreservationObservation, control: Parameters<typeof gateDecision>[0]['origin'] = origin) => {
    const decision = gateDecision({ observation, origin: control });
    return decision.outcome === 'refused' ? decision.detail : decision.commit;
  };
  assert.equal(detail({ status: 'unavailable', code: 'CHANNEL_CLOSED' }), 'the guest workspace could not be observed (CHANNEL_CLOSED)');
  assert.equal(detail({ status: 'unavailable', code: 'x'.repeat(500) }).length, 400);
  assert.equal(detail(guest({ modified: 2 })), '2 tracked path(s) with uncommitted changes');
  assert.equal(detail(guest({ untracked: 3 })), '3 untracked file(s) not ignored');
  assert.equal(detail(guest({ stashes: 4 })), '4 stash entr(ies)');
  assert.equal(detail(guest({ remote: { state: 'unavailable' } })), 'origin did not answer ls-remote from the guest');
  assert.equal(detail(guest({ remote: { state: 'absent' } })), `HEAD ${head} is not published: the Work branch does not exist on origin`);
  const unconfirmed = (shown: string) => `the Factory's own read of origin does not confirm HEAD ${head} as the Work branch tip (${shown})`;
  assert.equal(detail(guest(), { state: 'present', sha: other }), unconfirmed(other));
  assert.equal(detail(guest(), { state: 'absent' }), unconfirmed('branch absent'));
  assert.equal(detail(guest(), { state: 'unknown', code: 'ORIGIN_NOT_READ' }), unconfirmed('ORIGIN_NOT_READ'));
});

test('the instruction returned to the Builder is exactly this text, for every occasion', () => {
  const opening: Record<Parameters<typeof gateCorrectionPrompt>[0]['occasion'], string> = {
    question: 'your Question is recorded and the environment is about to be shut down while the answer is awaited',
    'ci-wait': 'your activation ended and the environment is about to be shut down while GitHub (CI, readiness) is awaited',
    'planned-swap': 'this environment is about to be replaced by a new one',
    'substitute-end': 'your activation ended and the environment is about to be shut down',
    'boot-end': 'the environment is about to be shut down',
  };
  for (const [occasion, text] of Object.entries(opening) as [keyof typeof opening, string][]) {
    const prompt = gateCorrectionPrompt({
      occasion,
      refusal: { code: 'STASH_PRESENT', detail: '1 stash entr(ies)' },
      attempt: 2,
      branch: 'factory/3-x',
      push: 'PUSH',
      pullRequest: true,
    });
    assert.equal(
      prompt,
      [
        `Factory preservation gate: ${text}. This environment keeps NO disk: whatever is not on the Work branch factory/3-x on origin is lost.`,
        'The gate refused (refusal 2 of 3; after 3 in a row this environment is ended and what is not on origin is LOST): STASH_PRESENT: 1 stash entr(ies)',
        'Correct exactly that, in /workspace/checkout, and end your turn; the Factory checks again by itself. The gate accepts only: no uncommitted change, no untracked file that is not ignored, no stash, and HEAD equal to the tip of the Work branch on origin.',
        '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
        '- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): PUSH',
        '- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.',
        '- Do not open, close or edit pull requests here.',
        'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: report the impediment instead of forcing the commit (say what blocks it as your final message) and end your turn.',
        'Do not continue the implementation, do not ask questions and do not hand off for review in this activation.',
      ].join('\n'),
    );
  }
});

test('the reasons of a loss are exact and bounded to 512 characters', () => {
  const long = { code: 'STASH_PRESENT' as const, detail: 'x'.repeat(600) };
  assert.equal(gateLossReason({ occasion: 'boot-end', refusal: long, refusals: 3 }).length, 512);
  assert.equal(
    unpublishedLossReason({ why: 'operator stop', refusal: { code: 'HEAD_NOT_PUBLISHED', detail: 'd' } }),
    'Ended by the Factory (operator stop) with work that was not on origin: HEAD_NOT_PUBLISHED: d',
  );
  assert.equal(unpublishedLossReason({ why: 'operator stop', refusal: long }).length, 512);
  assert.equal(
    discardDetail('question', head, [other, head]),
    `question: ${head} does not contain the refused HEAD(s) ${other}, ${head}: their commits are lost`,
  );
  assert.equal(discardDetail('question', head, Array(20).fill(other)).length, 512);
});

test('the preserved history keeps the 32 most recent confirmed commits', () => {
  const previous = {
    commit: 'c0',
    branch: 'b',
    confirmedAt: 't',
    executionId: 'e',
    boot: 'b',
    occasion: 'question' as const,
    heads: Array.from({ length: 32 }, (_, i) => `c${i}`),
  };
  const next = recordPreserved(previous, { commit: 'c32', branch: 'b', confirmedAt: 't', executionId: 'e', boot: 'b', occasion: 'question' });
  assert.deepEqual(
    next.heads,
    Array.from({ length: 32 }, (_, i) => `c${i + 1}`),
  );
});

test('without a lease, an observation of origin or an unpublished HEAD, the gate keeps its decision and takes no lease', () => {
  const unpublished = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  const moved = { state: 'present' as const, sha: '9'.repeat(40) };
  assert.equal(leaseDivergence(unpublished, moved, null), unpublished);
  assert.equal(leaseDivergence(unpublished, null, other), unpublished);
  assert.equal(leaseDivergence(unpublished, { state: 'absent' }, other), unpublished);
  const stash = gateDecision({ observation: guest({ stashes: 1 }), origin });
  assert.equal(leaseDivergence(stash, moved, other), stash);
  assert.equal(gateLease(null, unpublished, null, facts()), null);
  assert.deepEqual(gateAttempt('t', { outcome: 'accepted', commit: head }, {}), { at: 't', outcome: 'accepted', code: null, commit: head });
});

test('only a workspace that holds uncommitted work is one the Factory commits itself; no other refusal has a workspace to save', () => {
  const decision = (observation: PreservationObservation, control: Parameters<typeof gateDecision>[0]['origin'] = origin) =>
    gateDecision({ observation, origin: control });
  assert.deepEqual(
    [guest({ modified: 2 }), guest({ untracked: 1 }), guest({ stashes: 1 })].map(observation => checkpointable(decision(observation))),
    [true, true, true],
  );
  assert.deepEqual(
    [
      decision(guest()),
      decision(guest({ remote: { state: 'present', sha: other } })),
      decision(guest({ remote: { state: 'absent' } })),
      decision(guest({ remote: { state: 'unavailable' } })),
      decision(guest(), { state: 'present', sha: other }),
      decision({ status: 'unavailable', code: 'CHANNEL_CLOSED' }),
    ].map(checkpointable),
    [false, false, false, false, false, false],
  );
});

test('the checkpoint is leased on the origin tip Control read when the HEAD is not on origin; a published HEAD, a new branch or a failed read push without force', () => {
  const tip = { state: 'present' as const, sha: other };
  // A work in progress the gate confirmed: the Factory's own.
  const own = facts({ preserved: [other] });
  assert.equal(checkpointLease(guest({ modified: 1, remote: { state: 'present', sha: other } }), tip, own), other);
  assert.equal(checkpointLease(guest({ modified: 1, remote: { state: 'unavailable' } }), tip, own), other);
  assert.equal(checkpointLease(guest({ modified: 1 }), origin, own), null, 'the HEAD is the origin tip: a fast-forward needs no lease');
  assert.equal(checkpointLease(guest({ modified: 1, remote: { state: 'absent' } }), { state: 'absent' }, own), null);
  assert.equal(checkpointLease(guest({ modified: 1, remote: { state: 'absent' } }), { state: 'unknown', code: 'ORIGIN_NOT_READ' }, own), null);
  assert.equal(checkpointLease(guest({ modified: 1, remote: { state: 'absent' } }), null, own), null);
  assert.equal(checkpointLease({ status: 'unavailable', code: 'CHANNEL_CLOSED' }, tip, own), null);
});

test('the commits a checkpoint would publish are scanned from the origin tip Control read, else from the tip the guest saw there, else from no known commit', () => {
  const tip = { state: 'present' as const, sha: other };
  assert.equal(checkpointPublished(guest({ modified: 1, remote: { state: 'present', sha: head } }), tip), other);
  assert.equal(checkpointPublished(guest({ modified: 1 }), null), head);
  assert.equal(checkpointPublished(guest({ modified: 1, remote: { state: 'absent' } }), { state: 'absent' }), null);
  assert.equal(checkpointPublished(guest({ modified: 1, remote: { state: 'unavailable' } }), { state: 'unknown', code: 'ORIGIN_NOT_READ' }), null);
  assert.equal(checkpointPublished({ status: 'unavailable', code: 'CHANNEL_CLOSED' }, null), null);
});

test('a loss that follows a checkpoint that was not made keeps the gate code and says why the Factory could not commit the work', () => {
  const refusal = { code: 'WORKSPACE_MODIFIED' as const, detail: '2 modified file(s) in the workspace' };
  assert.deepEqual(checkpointRefusal(refusal, { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: config.txt' }), {
    code: 'WORKSPACE_MODIFIED',
    detail: "2 modified file(s) in the workspace; the Factory's checkpoint of it was refused (SECRET_FOUND): 1 file(s) with a possible secret: config.txt",
  });
  assert.deepEqual(checkpointRefusal(refusal, { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_FAILED' }), {
    code: 'WORKSPACE_MODIFIED',
    detail: "2 modified file(s) in the workspace; the Factory's checkpoint of it was not made (CHECKPOINT_CHANNEL_FAILED)",
  });
  const long = checkpointRefusal({ code: 'STASH_PRESENT', detail: 'd'.repeat(500) }, { status: 'refused', code: 'PUSH_REJECTED', detail: 'p'.repeat(300) });
  assert.equal(long.detail.length, 400, 'the reason of a refusal stays within its bound');
  assert.ok(long.detail.startsWith(`${'d'.repeat(120)}; the Factory's checkpoint`));
});

test('what the Factory found in the workspace of an environment whose tool channel was lost is said as saved, as not saved, or as saved but not all', () => {
  const saved = 'a'.repeat(40);
  const modified = { code: 'WORKSPACE_MODIFIED' as const, detail: '2 tracked path(s) with uncommitted changes' };
  assert.equal(channelWorkspaceNote({ saved: null, refusal: null }), null, 'a workspace that was already on origin has nothing to say');
  assert.equal(channelWorkspaceNote({ saved, refusal: null }), `the Factory's checkpoint saved the workspace as ${saved}`);
  assert.equal(
    channelWorkspaceNote({ saved: null, refusal: modified }),
    'the Factory could not save the workspace (WORKSPACE_MODIFIED: 2 tracked path(s) with uncommitted changes)',
  );
  assert.equal(
    channelWorkspaceNote({ saved, refusal: checkpointUnkept('stash entry 0 does not apply on top of the checkpoint and was left out of it') }),
    `the Factory's checkpoint saved the workspace as ${saved}, but not all of it (STASH_PRESENT: stash entry 0 does not apply on top of the checkpoint and was left out of it)`,
  );
});

test("what a published checkpoint left out is a refusal of its own, a stash that is present, with the guest's account of it kept whole within the bound of a refusal", () => {
  const left = 'stash entry 0 does not apply on top of the checkpoint and was left out of it';
  assert.deepEqual(checkpointUnkept(left), { code: 'STASH_PRESENT', detail: left });
  assert.equal(checkpointUnkept('u'.repeat(500)).detail.length, 400);
});

const human = '8'.repeat(40);
const humanDivergence = (state: string, current = human) => ({ current, state }) as unknown as NonNullable<PublicationView['divergences']>[number];

test('the tips someone else pushed are those of a divergence the Factory detected or of a reconciliation pending, never one whose discard was authorized', () => {
  const pending = '6'.repeat(40);
  const dropped = '5'.repeat(40);
  const publication = {
    divergences: [humanDivergence('awaiting-answer'), humanDivergence('discard-authorized', dropped), humanDivergence('superseded', '4'.repeat(40))],
    reconciliation: { mode: 'incorporate', state: 'executing', authorizedRemote: pending },
  } as unknown as PublicationView;
  assert.deepEqual(humanTips(publication), [human, '4'.repeat(40), pending]);
  assert.deepEqual(humanTips({ divergences: [], reconciliation: { mode: 'incorporate', state: 'consumed', authorizedRemote: pending } } as never), []);
  assert.deepEqual(humanTips(null), []);
});

test('an unpublished HEAD over a human tip on origin is leased on exactly that tip, marked as one to integrate, never to replace', () => {
  const tip = { state: 'present' as const, sha: human };
  const unpublished = gateDecision({ observation: guest({ remote: tip }), origin });
  assert.deepEqual(gateLease(null, unpublished, tip, facts({ human: [human] })), { sha: human, human: true });
  assert.deepEqual(
    gateLease(null, unpublished, tip, facts({ human: [other] })),
    { sha: human, human: true },
    'a tip the discovery did not record yet is human too',
  );
});

test('the correction of a human tip fetches and integrates it, and its one push checks that the tip is an ancestor of HEAD before it publishes over it', () => {
  const branch = 'factory/3-0b9c6a52';
  const lease = { sha: human, human: true };
  const push = gateCorrectionPush(branch, 'https://github.com/acme/project.git', lease);
  assert.equal(
    push,
    `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD && git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${human} https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
  );
  const prompt = gateCorrectionPrompt({
    occasion: 'ci-wait',
    refusal: { code: 'HEAD_NOT_PUBLISHED', detail: 'x' },
    attempt: 1,
    branch,
    remote: 'https://github.com/acme/project.git',
    push,
    lease,
    pullRequest: true,
  });
  assert.ok(prompt.includes(push));
  assert.ok(prompt.includes(`git -C /workspace/checkout fetch https://github.com/acme/project.git refs/heads/${branch}`));
  assert.match(prompt, new RegExp(`${human}, a commit someone else pushed to the Work branch: it is never replaced`));
  assert.match(prompt, new RegExp(`rebase your own commits onto ${human}`));
  assert.match(prompt, /update strategy documented in the repository AGENTS\.md/);
  assert.match(prompt, /never drop, squash, reorder or amend/i);
  assert.match(prompt, /work in progress: the gates and the reviews cover it later/);
  assert.match(prompt, /never fetch to retry with another lease/i);
  assert.doesNotMatch(prompt, /The push replaces the Work branch/);
});

test("an acceptance over a human lease stands only when the accepted commit contains the human tip by Control's own comparison", () => {
  const lease = { sha: human, human: true };
  const accepted = { outcome: 'accepted' as const, commit: head };
  const compared = (behindBy: number) => ({ state: 'complete' as const, from: human, to: head, behindBy, truncated: false, commits: [] });
  assert.equal(humanTipCheck(accepted, lease, compared(0)), accepted);
  assert.deepEqual(humanTipCheck(accepted, lease, compared(1)), {
    outcome: 'refused',
    code: 'HUMAN_TIP_REPLACED',
    detail: `${head} does not contain ${human}, the commit someone else pushed to the Work branch: a correction never replaces it`,
  });
  const unknown = humanTipCheck(accepted, lease, { state: 'unknown', code: 'GITHUB_QUERY_FAILED' });
  assert.equal(unknown.outcome === 'refused' && unknown.code, 'REMOTE_UNCONFIRMED');
  assert.equal(humanTipCheck(accepted, lease, null).outcome, 'refused', 'no comparison confirms nothing');
  assert.equal(humanTipCheck(accepted, lease, { ...compared(0), from: other }).outcome, 'refused', 'a comparison of other commits proves nothing');
  // Nothing to check: no human lease, the human tip itself, or a refusal.
  assert.equal(humanTipCheck(accepted, { sha: human, human: false }, null), accepted);
  assert.equal(humanTipCheck({ outcome: 'accepted', commit: human }, lease, null).outcome, 'accepted');
  const refused = gateDecision({ observation: guest({ stashes: 1 }), origin });
  assert.equal(humanTipCheck(refused, lease, null), refused);
  // A replaced human tip ends the return of control: no push under its lease can bring it back.
  assert.equal(gateNext(1, guest(), humanTipCheck(accepted, lease, compared(1))), 'end');
});

test("the Factory's own checkpoint is never leased on a human tip, even one it confirmed before: its push then only fast-forwards over it", () => {
  const observation = guest({ modified: 1, remote: { state: 'present', sha: human } });
  const tip = { state: 'present' as const, sha: human };
  assert.equal(checkpointLease(observation, tip, facts({ preserved: [human] })), human);
  assert.equal(checkpointLease(observation, tip, facts({ human: [human], preserved: [human] })), null);
});

const pushed = (after: string, actor: { login: string; id: number } | null, before = '0'.repeat(40)) => ({ before, after, type: 'push', actor, at: 't' });
const activityOf = (entries: ReturnType<typeof pushed>[], truncated = false) => ({ state: 'complete' as const, entries, truncated });

test("an origin tip is the Factory's own only when the gate confirmed it or the push activity Control read shows the Factory App moved the branch to it", () => {
  // Nobody recorded it, the gate never confirmed it and no push of the App reached it: someone else's push.
  assert.equal(humanTip(human, facts()), true);
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(human, { login: 'operator-one', id: 5 })]) })), true);
  // The gate confirmed it.
  assert.equal(humanTip(human, facts({ preserved: [human] })), false);
  // The Builder published it and the gate has not confirmed it yet: GitHub's push activity names the App (same id and login).
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(human, { login: 'Factory-App[bot]', id: 42 })]) })), false);
  // The latest push to that tip decides: a person who moved the branch back to it after the App did.
  const back = activityOf([pushed(human, { login: 'operator-one', id: 5 }, other), pushed(other, app, human), pushed(human, app)]);
  assert.equal(humanTip(human, facts({ activity: back })), true);
  // Another App with the same login, or the App's login under another id, is not the Factory.
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(human, { login: app.login, id: 7 })]) })), true);
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(human, app)]), app: null })), true, 'an unknown App proves nothing');
});

test('an activity that cannot prove the push of the App fails closed: unread, truncated or still without the push to the current tip counts as human', () => {
  assert.equal(humanTip(human, facts({ activity: { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } })), true);
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(human, app)], true) })), true);
  assert.equal(humanTip(human, facts({ activity: activityOf([pushed(other, app)]) })), true, 'GitHub does not show the latest push yet');
  assert.equal(humanTip(human, facts({ activity: undefined })), true);
});

test('a tip the Work records as human stays human even when the push activity names the App or the gate confirmed it', () => {
  const activity = activityOf([pushed(human, app)]);
  assert.equal(humanTip(human, facts({ human: [human], activity })), true);
  assert.equal(humanTip(human, facts({ human: [human], preserved: [human] })), true);
  // A divergence whose discard was authorized is not recorded as human: the App's push or the gate's confirmation decides again.
  const publication = { divergences: [humanDivergence('discard-authorized')] } as unknown as PublicationView;
  assert.equal(humanTip(human, facts({ human: humanTips(publication), activity })), false);
  assert.equal(humanTip(human, facts({ human: humanTips(publication) })), true);
});

test('an unpublished HEAD over a tip nobody recorded is leased as human; over a work in progress of the Factory, rewritten locally, the lease stays ordinary', () => {
  const tip = { state: 'present' as const, sha: human };
  const unpublished = gateDecision({ observation: guest({ remote: tip }), origin });
  assert.deepEqual(gateLease(null, unpublished, tip, facts()), { sha: human, human: true });
  assert.deepEqual(gateLease(null, unpublished, tip, facts({ activity: { state: 'unknown', code: 'GITHUB_QUERY_FAILED' } })), { sha: human, human: true });
  assert.deepEqual(gateLease(null, unpublished, tip, facts({ activity: activityOf([pushed(human, app)]) })), { sha: human, human: false });
  assert.deepEqual(gateLease(null, unpublished, tip, facts({ preserved: [human] })), { sha: human, human: false });
  // The checkpoint takes no lease over a tip that is not the Factory's own.
  const observation = guest({ modified: 1, remote: tip });
  assert.equal(checkpointLease(observation, tip, facts()), null);
  assert.equal(checkpointLease(observation, tip, facts({ activity: activityOf([pushed(human, app)], true) })), null);
  assert.equal(checkpointLease(observation, tip, facts({ activity: activityOf([pushed(human, app)]) })), human);
});

test('a check takes the lease of its return of control only for an unpublished HEAD while none was taken yet', () => {
  const unpublished = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  assert.equal(capturesLease(unpublished, null), true);
  assert.equal(capturesLease(unpublished, { sha: other, human: false }), false, 'a lease, once taken, is kept');
  assert.equal(capturesLease(gateDecision({ observation: guest({ stashes: 1 }), origin }), null), false, 'another refusal leases nothing');
  assert.equal(capturesLease({ outcome: 'accepted', commit: head }, null), false);
});

test('the Builder Host allows the one correction push to the Work branch, leased on the tip read and, over a human tip, after its ancestor check', () => {
  const input = { branch: 'factory/3-0b9c6a52', head, remote: 'origin' };
  assert.deepEqual(correctionPushPolicy({ ...input, lease: null }), { branch: input.branch, head, expected: null, remote: 'origin', wip: true });
  assert.deepEqual(correctionPushPolicy({ ...input, lease: { sha: other, human: false } }), {
    branch: input.branch,
    head,
    expected: other,
    remote: 'origin',
    wip: true,
  });
  assert.deepEqual(correctionPushPolicy({ ...input, lease: { sha: human, human: true } }), {
    branch: input.branch,
    head,
    expected: human,
    remote: 'origin',
    wip: true,
    ancestor: human,
  });
});

test('a refusal without a lease records none, a wait needs an unread origin, and the human tip check names what it could not confirm', () => {
  const unpublished = gateDecision({ observation: guest({ remote: { state: 'present', sha: other } }), origin });
  assert.equal('lease' in gateAttempt('t', unpublished, {}), false);
  assert.equal('lease' in gateAttempt('t', unpublished, { lease: null }), false);
  const unconfirmed = gateDecision({ observation: guest(), origin: { state: 'present', sha: other } });
  assert.equal(gateWaitSeconds(unconfirmed, null), null, 'no origin read is no wait');
  const accepted = { outcome: 'accepted' as const, commit: head };
  assert.equal(humanTipCheck(accepted, null, null), accepted, 'no lease, nothing to check');
  const elsewhere = { state: 'complete' as const, from: human, to: other, behindBy: 0, truncated: false, commits: [] };
  assert.deepEqual(humanTipCheck(accepted, { sha: human, human: true }, elsewhere), {
    outcome: 'refused',
    code: 'REMOTE_UNCONFIRMED',
    detail: `the Factory's own comparison does not confirm that ${head} contains ${human}, the commit someone else pushed to the Work branch`,
  });
});

test('the correction of a human tip fetches it from origin when no remote is given, and its ancestry is checked by the push', () => {
  const branch = 'factory/3-0b9c6a52';
  const lease = { sha: human, human: true };
  const prompt = gateCorrectionPrompt({
    occasion: 'ci-wait',
    refusal: { code: 'HEAD_NOT_PUBLISHED', detail: 'x' },
    attempt: 1,
    branch,
    push: gateCorrectionPush(branch, 'origin', lease),
    lease,
    pullRequest: true,
  });
  assert.ok(prompt.includes(`(git -C /workspace/checkout fetch origin refs/heads/${branch})`), prompt);
  assert.ok(prompt.includes(`and resolve any conflict yourself; ${human} must be an ancestor of your HEAD (the push checks it).\n`), prompt);
});

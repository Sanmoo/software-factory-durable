import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkpointCommitSubject, type PreservationObservation } from '../../src/contracts/index.js';
import type { PreservationOccasion } from '../../src/control/types.js';
import { gateCorrectionPrompt, ownRangeOf, verifiedHeads } from '../../src/control/rules/preservation-gate.js';
import { gateLossReason, workflowsRefusalCode } from '../../src/control/rules/preservation.js';
import { activityOf, app, base, branch, compared, decide, gateOver, guest, head, other, pushed, remote, tip } from './preservation-gate-doubles.js';

// The preservation gate through its interface, over doubles of every effect: what one check decides, and the loop that returns a
// refusal to the Builder, leases its push, waits for GitHub, records discarded HEADs and ends in a loss after three refusals.

const human = '1'.repeat(40),
  wip = '6'.repeat(40),
  rebased = '7'.repeat(40),
  moved = '9'.repeat(40);
const returned = () => ({ session: null });
const unread = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ' };
const pushOf = (lease: string, human = false) => {
  const push = `git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${lease} ${remote} HEAD:refs/heads/${branch}`;
  return human ? `git -C /workspace/checkout merge-base --is-ancestor ${lease} HEAD && ${push}` : push;
};
const plainPush = `git -C /workspace/checkout push ${remote} HEAD:refs/heads/${branch}`;
const codes = (log: ReturnType<typeof gateOver>['log']) =>
  log.checks.map(check => (check.decision.outcome === 'accepted' ? check.decision.commit : check.decision.code));

test('a check accepts only a clean workspace without stash whose HEAD is the Work branch tip on `origin`, and names that commit', async () => {
  assert.deepEqual(await decide(guest()), { outcome: 'accepted', commit: head });
});

test('the dirty or off-branch cases are refused, each with its own reason', async () => {
  const refusal = async (observation: PreservationObservation, control = tip(head)) => {
    const decision = await decide(observation, control);
    assert.equal(decision.outcome, 'refused');
    return decision.outcome === 'refused' ? decision.code : '';
  };
  const codes = [
    await refusal(guest({ modified: 2 })),
    await refusal(guest({ untracked: 1 })),
    await refusal(guest({ stashes: 1 })),
    await refusal(guest({ branch: 'factory/other' })),
    await refusal(guest({ branch: null })),
    await refusal(guest({ remote: { state: 'present', sha: other } })),
    await refusal(guest({ remote: { state: 'unavailable' } })),
    // The guest says "published", Control's own read of `origin` does not show that commit.
    await refusal(guest(), tip(other)),
  ];
  assert.deepEqual(codes, [
    'WORKSPACE_MODIFIED',
    'WORKSPACE_UNTRACKED',
    'STASH_PRESENT',
    'BRANCH_MISMATCH',
    'BRANCH_MISMATCH',
    'HEAD_NOT_PUBLISHED',
    'REMOTE_UNAVAILABLE',
    'REMOTE_UNCONFIRMED',
  ]);
  // A branch that does not exist on `origin` yet is an unpublished commit; a read Control could not make confirms nothing.
  assert.equal(await refusal(guest({ remote: { state: 'absent' } })), 'HEAD_NOT_PUBLISHED');
  assert.equal(await refusal(guest(), unread), 'REMOTE_UNCONFIRMED');
  assert.equal(await refusal(guest(), { state: 'absent' }), 'REMOTE_UNCONFIRMED');
  // No observation is never preservation.
  assert.equal(await refusal({ status: 'unavailable', code: 'CHANNEL_CLOSED' }), 'GATE_OBSERVATION_UNAVAILABLE');
  // The local state is reported before the remote one: it is what the Builder corrects first.
  assert.equal(await refusal(guest({ modified: 1, untracked: 1, stashes: 1, remote: { state: 'unavailable' } })), 'WORKSPACE_MODIFIED');
});

test('every refusal of a check carries its exact diagnostic, bounded to 400 characters', async () => {
  const detail = async (observation: PreservationObservation, control = tip(head)) => {
    const decision = await decide(observation, control);
    return decision.outcome === 'refused' ? decision.detail : decision.commit;
  };
  assert.equal(await detail({ status: 'unavailable', code: 'CHANNEL_CLOSED' }), 'the guest workspace could not be observed (CHANNEL_CLOSED)');
  assert.equal(
    await detail({ status: 'unavailable', code: 'CHECKOUT_CREDENTIAL_UNAVAILABLE', detail: 'GITHUB_RATE_LIMITED HTTP 429: API rate limit exceeded' }),
    'the guest workspace could not be observed (CHECKOUT_CREDENTIAL_UNAVAILABLE: GITHUB_RATE_LIMITED HTTP 429: API rate limit exceeded)',
  );
  assert.equal((await detail({ status: 'unavailable', code: 'x'.repeat(500) })).length, 400);
  assert.equal(await detail(guest({ modified: 2 })), '2 tracked path(s) with uncommitted changes');
  assert.equal(await detail(guest({ untracked: 3 })), '3 untracked file(s) not ignored');
  assert.equal(await detail(guest({ stashes: 4 })), '4 stash entr(ies)');
  assert.equal(await detail(guest({ branch: 'factory/other' })), `the checkout is not on the Work branch '${branch}': found branch 'factory/other'`);
  assert.equal(await detail(guest({ branch: null })), `the checkout is not on the Work branch '${branch}': found HEAD destacado em ${head}`);
  assert.equal(await detail(guest({ remote: { state: 'unavailable' } })), 'origin did not answer ls-remote from the guest');
  assert.equal(await detail(guest({ remote: { state: 'absent' } })), `HEAD ${head} is not published: the Work branch does not exist on origin`);
  assert.equal(await detail(guest({ remote: { state: 'present', sha: other } })), `HEAD ${head} is not the tip of the Work branch on origin (${other})`);
  const unconfirmed = (shown: string) => `the Factory's own read of origin does not confirm HEAD ${head} as the Work branch tip (${shown})`;
  assert.equal(await detail(guest(), tip(other)), unconfirmed(other));
  assert.equal(await detail(guest(), { state: 'absent' }), unconfirmed('branch absent'));
  assert.equal(await detail(guest(), unread), unconfirmed('ORIGIN_NOT_READ'));
});

test('a check reads `origin` only for a HEAD the guest claims published or an unpublished one, never its push activity, and a read that does not conclude confirms nothing', async () => {
  for (const observation of [guest({ remote: { state: 'unavailable' } }), { status: 'unavailable' as const, code: 'X' }]) {
    const { log, gate } = gateOver({ observations: [observation] });
    await gate.checkOnce('boot-end');
    assert.deepEqual(log.reads, [], 'what the guest itself refuses spends no read');
  }
  // The check itself never reads the push activity; the checkpoint its refusal leads to reads it, to tell whose the tip it leases is.
  const unpublished = gateOver({
    observations: [guest({ remote: { state: 'present', sha: other } }), guest({ remote: { state: 'present', sha: head } })],
    origins: [tip(other), tip(other), tip(head)],
    activity: activityOf([]),
    checkpoint: { status: 'pushed', commit: head, commits: [head] },
  });
  await unpublished.gate.checkOnce('boot-end');
  assert.deepEqual(unpublished.log.reads, [
    { compareFrom: undefined, activity: false },
    { compareFrom: undefined, activity: true },
    { compareFrom: undefined, activity: false },
  ]);
  const failed = gateOver({ observations: [guest()], origins: [unread] });
  assert.deepEqual(await failed.gate.checkOnce('substitute-end'), {
    outcome: 'checked',
    refusal: { code: 'REMOTE_UNCONFIRMED', detail: `the Factory's own read of origin does not confirm HEAD ${head} as the Work branch tip (ORIGIN_NOT_READ)` },
    saved: null,
  });
  // A single check is recorded and observed with no activity; nothing goes back to a Builder, and no wait or stop is the gate's own.
  assert.deepEqual(codes(failed.log), ['REMOTE_UNCONFIRMED']);
  assert.deepEqual(failed.log.events, [['preservation-refused', ['REMOTE_UNCONFIRMED']]]);
  assert.deepEqual([failed.log.activities, failed.log.launched, failed.log.corrections, failed.log.stops, failed.log.waits], [[], [], [], 0, 0]);
});

test('an acceptance is recorded and observed, and nothing is returned to the Builder', async () => {
  const { log, gate } = gateOver({ observations: [guest()] });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(log.checks, [{ occasion: 'question', decision: { outcome: 'accepted', commit: head }, lease: null, discarded: [] }]);
  assert.deepEqual([log.activities, log.events], [['preservation-accepted'], [['preservation-accepted', [head]]]]);
  assert.deepEqual([log.launched, log.corrections, log.stops], [[], [], 1]);
});

test('three refusals in a row are lost, with the last refusal and their number; each of the first two goes back to the Builder', async () => {
  const { log, gate } = gateOver({ observations: [guest({ stashes: 1 }), guest({ stashes: 2 }), guest({ stashes: 3 })] });
  assert.deepEqual(await gate.gate('ci-wait', returned()), {
    outcome: 'lost',
    occasion: 'ci-wait',
    refusal: { code: 'STASH_PRESENT', detail: '3 stash entr(ies)' },
    refusals: 3,
  });
  assert.deepEqual(codes(log), ['STASH_PRESENT', 'STASH_PRESENT', 'STASH_PRESENT']);
  assert.equal(log.launched.length, 2);
  assert.match(log.launched[0]!.prompt, /refusal 1 of 3.*STASH_PRESENT: 1 stash entr\(ies\)/);
  assert.match(log.launched[1]!.prompt, /refusal 2 of 3.*STASH_PRESENT: 2 stash entr\(ies\)/);
  assert.deepEqual(log.activities, ['preservation-refused', 'preservation-refused', 'preservation-refused']);
  assert.deepEqual(log.events.at(-1), ['preservation-refused', ['STASH_PRESENT']]);
  assert.equal(log.stops, 3, 'the stop is checked before every check');
});

test('a correction is recorded BEFORE its launch and again with how it ended; the returned session follows it', async () => {
  const continued = { ref: 'sessions/continued.jsonl' } as never;
  const session = { ref: 'sessions/returned.jsonl' } as never;
  const { log, gate } = gateOver({
    observations: [guest({ untracked: 1 }), guest()],
    pullRequest: true,
    correct: () => ({ status: 'failure', code: 'BUDGET', session: continued }),
  });
  const back = { session };
  assert.deepEqual(await gate.gate('question', back), { outcome: 'accepted' });
  assert.deepEqual(log.corrections, [{ invocationId: 'invocation-1' }, { invocationId: 'invocation-1', status: 'failure', code: 'BUDGET' }]);
  const [launched] = log.launched;
  assert.deepEqual([launched!.invocationId, launched!.session, launched!.grant], ['invocation-1', session, 'grant']);
  assert.deepEqual(launched!.pushPolicy, { branch, head, expected: null, remote, wip: true });
  assert.ok(launched!.prompt.includes(`publish with exactly this command, ALONE as its own bash call (any other push is refused): ${plainPush}`));
  assert.match(launched!.prompt, /Do not open, close or edit pull requests here/);
  assert.equal(back.session, continued);
});

test('a correction whose invocation cannot be recorded is never launched: the Execution moved on', async () => {
  const { log, gate } = gateOver({ observations: [guest({ untracked: 1 })], staleInvocation: true });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'stale' });
  assert.deepEqual([log.launched, log.checks.length], [[], 1]);
});

test('a check the Execution no longer takes is stale: nothing is observed or returned to the Builder after it', async () => {
  const { log, gate } = gateOver({ observations: [guest({ untracked: 1 })], staleCheck: 1 });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'stale' });
  assert.deepEqual([log.activities, log.events, log.launched, log.corrections], [[], [], [], []]);
});

test('without the Builder grant in force a correction is recorded as not started and the gate checks again', async () => {
  const { log, gate } = gateOver({ observations: [guest({ untracked: 1 }), guest()], grant: null });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(log.corrections, [{ invocationId: 'invocation-1', status: 'not-started', code: 'CREDENTIALS_WITHDRAWN' }]);
  assert.deepEqual(log.launched, []);
});

test('a workspace that could not be observed is checked again without a correction, and still counts toward the loss', async () => {
  const unobserved = { status: 'unavailable' as const, code: 'CHANNEL_CLOSED' };
  const again = gateOver({ observations: [unobserved, guest()] });
  assert.deepEqual(await again.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual([again.log.launched, again.log.corrections], [[], []]);
  const lost = gateOver({ observations: [unobserved] });
  const outcome = await lost.gate.gate('question', returned());
  assert.deepEqual(outcome.outcome === 'lost' && [outcome.refusal.code, outcome.refusals], ['GATE_OBSERVATION_UNAVAILABLE', 3]);
  assert.deepEqual(lost.log.launched, []);
});

test("an origin GitHub's rate limit keeps Control from reading is waited out and read again, never counted: the commit on origin is accepted", async () => {
  const limited = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_RATE_LIMITED', cause: 'GITHUB_RATE_LIMITED', waitSeconds: 420 };
  const { log, gate } = gateOver({ observations: [guest({ untracked: 1 }), guest()], origins: [limited, limited, tip(head)] });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(log.sleeps, [420000, 420000], 'each wait is the window GitHub gave');
  assert.deepEqual(codes(log), ['WORKSPACE_UNTRACKED', 'REMOTE_UNCONFIRMED', 'REMOTE_UNCONFIRMED', head]);
  assert.equal(log.launched.length, 1, 'only the dirty workspace went back to the Builder: a wait for GitHub is nothing to correct');
  // Each check, comparison and sleep is the caller's cancellable wait.
  assert.equal(log.waits, 4 + 4 + 2 + 1, "checks, comparisons, sleeps and the own-range read are the caller's cancellable waits");
  // Even after two refusals a wait is no refusal of the Builder's work, and GitHub's transport waits a minute when it gave no window.
  const transport = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_TRANSPORT_UNAVAILABLE', cause: 'GITHUB_TRANSPORT_UNAVAILABLE' };
  const late = gateOver({ observations: [guest({ untracked: 1 }), guest({ untracked: 1 }), guest()], origins: [transport, tip(head)] });
  assert.deepEqual(await late.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual([late.log.sleeps, codes(late.log)], [[60000], ['WORKSPACE_UNTRACKED', 'WORKSPACE_UNTRACKED', 'REMOTE_UNCONFIRMED', head]]);
});

test('an unread origin that is no wait for GitHub is a refusal like any other: returned to the Builder and counted', async () => {
  const named = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_RATE_LIMITED' };
  const { log, gate } = gateOver({ observations: [guest()], origins: [named, unread] });
  const outcome = await gate.gate('question', returned());
  assert.deepEqual(outcome.outcome === 'lost' && [outcome.refusal.code, outcome.refusals], ['REMOTE_UNCONFIRMED', 3]);
  assert.deepEqual([log.sleeps, log.launched.length], [[], 2]);
  assert.deepEqual(
    log.reads.map(read => read.activity),
    [false, false, false],
    'a HEAD the guest claims published takes no lease: no activity is read',
  );
  // An unpublished HEAD is the Builder's to publish even when GitHub refused Control's read: corrected, without a lease.
  const limited = { state: 'unknown' as const, code: 'ORIGIN_NOT_READ_GITHUB_RATE_LIMITED', cause: 'GITHUB_RATE_LIMITED', waitSeconds: 420 };
  const unpublished = gateOver({ observations: [guest({ remote: { state: 'present', sha: other } }), guest()], origins: [limited, tip(head)] });
  assert.deepEqual(await unpublished.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual([unpublished.log.sleeps, unpublished.log.launched[0]!.pushPolicy.expected], [[], null]);
});

test('the lease is the origin tip Control read at the first unpublished HEAD, taken once: only that check reads the push activity', async () => {
  const unpublished = guest({ remote: { state: 'present', sha: other } });
  const { log, gate } = gateOver({ observations: [unpublished], origins: [tip(other)], facts: { preserved: [other] } });
  const outcome = await gate.gate('ci-wait', returned());
  assert.deepEqual(outcome.outcome === 'lost' && [outcome.refusal.code, outcome.refusals], ['HEAD_NOT_PUBLISHED', 3]);
  assert.deepEqual(
    log.reads.map(read => read.activity),
    [true, false, false],
  );
  assert.deepEqual(
    log.checks.map(check => check.lease),
    [
      { sha: other, human: false },
      { sha: other, human: false },
      { sha: other, human: false },
    ],
  );
  assert.deepEqual(
    log.launched.map(launched => launched.pushPolicy.expected),
    [other, other],
  );
  assert.ok(log.launched[0]!.prompt.includes(pushOf(other)));
  assert.match(log.launched[0]!.prompt, new RegExp(`only while origin is still at ${other}`));
  assert.match(log.launched[0]!.prompt, /never fetch to retry with another lease/i);
  assert.doesNotMatch(log.launched[0]!.prompt, /fetch and integrate the remote tip/);
});

test('no lease is taken without a read of the origin tip, nor for any refusal but an unpublished HEAD', async () => {
  const unreadTip = gateOver({ observations: [guest({ remote: { state: 'absent' } })], origins: [unread] });
  await unreadTip.gate.gate('question', returned());
  assert.deepEqual(
    unreadTip.log.checks.map(check => check.lease),
    [null, null, null],
    'no read, no lease: the push stays without force',
  );
  assert.deepEqual(unreadTip.log.launched[0]!.pushPolicy.expected, null);
  const dirty = gateOver({ observations: [guest({ modified: 1 }), guest({ remote: { state: 'present', sha: other } })], origins: [tip(other)] });
  await dirty.gate.gate('question', returned());
  assert.deepEqual(
    dirty.log.checks.map(check => check.lease?.sha ?? null),
    [null, other, other],
    'the first unpublished HEAD takes it, whenever it comes',
  );
  assert.deepEqual(
    dirty.log.reads.map(read => read.activity),
    [true, false],
  );
});

test('a rewritten HEAD over a work in progress of the Factory is published by the correction leased on the origin tip read, and accepted without a discard', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ head: rebased, remote: { state: 'present', sha: wip } }), guest({ head: rebased, remote: { state: 'present', sha: rebased } })],
    origins: [tip(wip), tip(rebased)],
    activity: activityOf([pushed(wip, app)]),
  });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['HEAD_NOT_PUBLISHED', rebased]);
  assert.deepEqual(log.checks[0]!.lease, { sha: wip, human: false });
  assert.deepEqual(log.launched[0]!.pushPolicy, { branch, head: rebased, expected: wip, remote, wip: true });
  assert.ok(log.launched[0]!.prompt.includes(pushOf(wip)));
  assert.deepEqual(log.checks[1]!.discarded, []);
  assert.deepEqual(log.compares, [], 'the accepted commit is the refused HEAD itself: nothing to compare');

  // The same replacement over a CHECKPOINT the gate itself confirmed: a tip of the Factory's own history, which the Work records as
  // preserved, so no push activity is needed to know it is not a human tip.
  const overCheckpoint = gateOver({
    observations: [guest({ head: rebased, remote: { state: 'present', sha: wip } }), guest({ head: rebased, remote: { state: 'present', sha: rebased } })],
    origins: [tip(wip), tip(rebased)],
    facts: { preserved: [wip] },
  });
  assert.deepEqual(await overCheckpoint.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(overCheckpoint.log), ['HEAD_NOT_PUBLISHED', rebased]);
  assert.deepEqual(overCheckpoint.log.checks[0]!.lease, { sha: wip, human: false });
  assert.deepEqual(overCheckpoint.log.reads[0]!.activity, true, 'the activity is read, and not needed: the Work records the checkpoint as preserved');
  assert.deepEqual(overCheckpoint.log.launched[0]!.pushPolicy, { branch, head: rebased, expected: wip, remote, wip: true });
  assert.ok(overCheckpoint.log.launched[0]!.prompt.includes(pushOf(wip)));
  assert.doesNotMatch(overCheckpoint.log.launched[0]!.prompt, /a commit someone else pushed/);
  assert.deepEqual(overCheckpoint.log.checks[1]!.discarded, []);
  assert.deepEqual(overCheckpoint.log.compares, [], 'the accepted commit is the refused HEAD itself: nothing to compare');
});

test('after a refusal that saw local commits, an acceptance that does not contain them by Control’s comparison records them as discarded', async () => {
  const run = async (comparison?: ReturnType<typeof compared>) => {
    const { log, gate } = gateOver({
      observations: [guest({ head: rebased, remote: { state: 'present', sha: wip } }), guest({ head: wip, remote: { state: 'present', sha: wip } })],
      origins: [tip(wip)],
      facts: { preserved: [wip] },
      ...(comparison ? { comparisons: { [rebased]: comparison } } : {}),
    });
    assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
    assert.deepEqual(log.compares, [[rebased, base]], 'compared on the branch the Execution started over');
    return log.checks.at(-1)!.discarded;
  };
  // GitHub does not know a commit that was never pushed: the comparison does not conclude, which proves nothing.
  assert.deepEqual(await run(), [rebased]);
  assert.deepEqual(await run({ state: 'unknown', code: 'GITHUB_QUERY_FAILED' }), [rebased]);
  assert.deepEqual(await run(compared(rebased, wip, 1)), [rebased]);
  assert.deepEqual(await run(compared(rebased, wip, 0)), [], 'the accepted commit contains it');
});

test('a lease that fails because origin moved after the Factory read it is a divergence: lost at once, never a new lease', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ head: rebased, remote: { state: 'present', sha: wip } }), guest({ head: rebased, remote: { state: 'present', sha: moved } })],
    origins: [tip(wip), tip(moved)],
    facts: { preserved: [wip] },
  });
  assert.deepEqual(await gate.gate('question', returned()), {
    outcome: 'lost',
    occasion: 'question',
    refusal: { code: 'REMOTE_DIVERGED', detail: `origin moved to ${moved} after the Factory read ${wip}: the lease is never captured again` },
    refusals: 2,
  });
  assert.equal(log.launched.length, 1, 'no second correction, so no second lease');
  assert.deepEqual(log.checks[1]!.decision, {
    outcome: 'refused',
    code: 'REMOTE_DIVERGED',
    detail: `origin moved to ${moved} after the Factory read ${wip}: the lease is never captured again`,
  });
  assert.deepEqual(
    log.checks.map(check => check.lease),
    [
      { sha: wip, human: false },
      { sha: wip, human: false },
    ],
  );
});

test('after the lease, an unpublished HEAD over an origin that is absent or unread is corrected again, and an unconfirmed claim is no divergence', async () => {
  const unpublished = guest({ head: rebased, remote: { state: 'present', sha: wip } });
  for (const origin of [{ state: 'absent' as const }, unread]) {
    const { log, gate } = gateOver({
      observations: [unpublished, guest({ head: rebased, remote: { state: 'absent' } })],
      origins: [tip(wip), origin],
      facts: { preserved: [wip] },
    });
    await gate.gate('question', returned());
    assert.deepEqual(codes(log), ['HEAD_NOT_PUBLISHED', 'HEAD_NOT_PUBLISHED', 'HEAD_NOT_PUBLISHED']);
  }
  // The guest claims a published HEAD origin does not show: unconfirmed, corrected under the same lease.
  const claimed = gateOver({
    observations: [unpublished, guest({ head: rebased, remote: { state: 'present', sha: rebased } })],
    origins: [tip(wip), tip(moved)],
    facts: { preserved: [wip] },
  });
  await claimed.gate.gate('question', returned());
  assert.deepEqual(codes(claimed.log), ['HEAD_NOT_PUBLISHED', 'REMOTE_UNCONFIRMED', 'REMOTE_UNCONFIRMED']);
  assert.equal(claimed.log.launched.length, 2);
});

/** A Work branch whose origin tip `human` is someone else's push, under an unpublished HEAD; the correction then shows `result`. */
const overHuman = (result: string, comparison?: ReturnType<typeof compared> | { state: 'unknown'; code: string }, facts: object = { human: [human] }) =>
  gateOver({
    observations: [guest({ head: rebased, remote: { state: 'present', sha: human } }), guest({ head: result, remote: { state: 'present', sha: result } })],
    origins: [tip(human), tip(result)],
    facts,
    ...(comparison ? { comparisons: { [human]: comparison } } : {}),
  });

test('a human tip is integrated by the correction, published over exactly that tip, and the acceptance stands when Control’s comparison shows it contains it', async () => {
  const integrated = '2'.repeat(40);
  const { log, gate } = overHuman(integrated, compared(human, integrated, 0));
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(log.checks[0]!.lease, { sha: human, human: true });
  const [launched] = log.launched;
  assert.deepEqual(launched!.pushPolicy, { branch, head: rebased, expected: human, remote, wip: true, ancestor: human });
  assert.ok(launched!.prompt.includes(pushOf(human, true)));
  assert.ok(launched!.prompt.includes(`git -C /workspace/checkout fetch ${remote} refs/heads/${branch}`));
  assert.deepEqual(log.reads[1], { compareFrom: human, activity: false }, 'the human tip is compared with the branch tip');
});

test('an acceptance over a human lease that does not contain the human tip is replaced: lost at once, never accepted as preservation', async () => {
  const replaced = '4'.repeat(40);
  const { log, gate } = overHuman(replaced, compared(human, replaced, 1));
  assert.deepEqual(await gate.gate('ci-wait', returned()), {
    outcome: 'lost',
    occasion: 'ci-wait',
    refusal: {
      code: 'HUMAN_TIP_REPLACED',
      detail: `${replaced} does not contain ${human}, the commit someone else pushed to the Work branch: a correction never replaces it`,
    },
    refusals: 2,
  });
  assert.deepEqual(log.checks[1]!.decision, {
    outcome: 'refused',
    code: 'HUMAN_TIP_REPLACED',
    detail: `${replaced} does not contain ${human}, the commit someone else pushed to the Work branch: a correction never replaces it`,
  });
  assert.equal(log.launched.length, 1);
});

test('an acceptance over a human lease without a conclusive comparison of that tip confirms nothing', async () => {
  const result = '4'.repeat(40);
  const detail = `the Factory's own comparison does not confirm that ${result} contains ${human}, the commit someone else pushed to the Work branch`;
  for (const comparison of [undefined, { state: 'unknown' as const, code: 'GITHUB_QUERY_FAILED' }, compared(other, result, 0), compared(human, other, 0)]) {
    const { log, gate } = overHuman(result, comparison);
    await gate.gate('ci-wait', returned());
    assert.deepEqual(log.checks[1]!.decision, { outcome: 'refused', code: 'REMOTE_UNCONFIRMED', detail });
    assert.equal(log.launched.length, 2, 'corrected again, under the same lease');
  }
  // The accepted commit is the human tip itself: nothing to compare.
  const itself = overHuman(human);
  assert.deepEqual(await itself.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
});

test('an unpublished HEAD over a human lease is refused as unpublished again, corrected under the same lease', async () => {
  const unpublished = guest({ head: rebased, remote: { state: 'present', sha: human } });
  const { log, gate } = gateOver({ observations: [unpublished], origins: [tip(human)], facts: { human: [human] } });
  await gate.gate('ci-wait', returned());
  assert.deepEqual(codes(log), ['HEAD_NOT_PUBLISHED', 'HEAD_NOT_PUBLISHED', 'HEAD_NOT_PUBLISHED']);
  assert.deepEqual(
    log.launched.map(launched => launched.pushPolicy.ancestor),
    [human, human],
  );
});

test('a tip the discovery has not recorded is leased as human unless the push activity Control read proves the Factory App moved the branch to it', async () => {
  const leaseOver = async (facts: object, activity?: ReturnType<typeof activityOf> | { state: 'unknown'; code: string }) => {
    const { log, gate } = gateOver({
      observations: [guest({ head: rebased, remote: { state: 'present', sha: human } })],
      origins: [tip(human)],
      facts,
      ...(activity ? { activity } : {}),
    });
    await gate.gate('question', returned());
    return log.checks[0]!.lease;
  };
  assert.deepEqual(await leaseOver({}), { sha: human, human: true });
  assert.deepEqual(await leaseOver({ human: [other] }), { sha: human, human: true });
  assert.deepEqual(await leaseOver({}, { state: 'unknown', code: 'GITHUB_QUERY_FAILED' }), { sha: human, human: true });
  assert.deepEqual(await leaseOver({}, activityOf([pushed(human, app)], true)), { sha: human, human: true });
  assert.deepEqual(await leaseOver({}, activityOf([pushed(human, app)])), { sha: human, human: false });
  assert.deepEqual(await leaseOver({ preserved: [human] }), { sha: human, human: false });
  assert.deepEqual(await leaseOver({ human: [human] }, activityOf([pushed(human, app)])), { sha: human, human: true }, 'a recorded human tip stays human');
});

test('the correction of a human tip fetches and integrates it, and its one push checks that the tip is an ancestor of HEAD', async () => {
  const { log, gate } = gateOver({ observations: [guest({ head: rebased, remote: { state: 'present', sha: human } })], origins: [tip(human)] });
  await gate.gate('ci-wait', returned());
  const prompt = log.launched[0]!.prompt;
  assert.ok(prompt.includes(pushOf(human, true)));
  assert.match(prompt, new RegExp(`${human}, a commit someone else pushed to the Work branch: it is never replaced`));
  assert.match(prompt, new RegExp(`rebase your own commits onto ${human}`));
  assert.match(prompt, /update strategy documented in the repository AGENTS\.md/);
  assert.match(prompt, /never drop, squash, reorder or amend/i);
  assert.match(prompt, /work in progress: the gates and the reviews cover it later/);
  assert.match(prompt, /never fetch to retry with another lease/i);
  assert.doesNotMatch(prompt, /The push replaces the Work branch/);
  assert.ok(prompt.includes(`(git -C /workspace/checkout fetch ${remote} refs/heads/${branch})`));
  assert.ok(prompt.includes(`and resolve any conflict yourself; ${human} must be an ancestor of your HEAD (the push checks it).\n`));
});

test('an off-branch checkout is returned to the Builder with the expected branch and the state found, and an accepted correction follows', async () => {
  const { log, gate } = gateOver({ observations: [guest({ branch: 'factory/other' }), guest()] });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['BRANCH_MISMATCH', head]);
  assert.equal(log.launched.length, 1);
  const correction = log.launched[0]!;
  assert.match(correction.prompt, new RegExp(`BRANCH_MISMATCH: the checkout is not on the Work branch '${branch}': found branch 'factory/other'`));
  assert.ok(correction.prompt.includes(`git -C /workspace/checkout checkout ${branch}`));
  assert.deepEqual(
    [correction.pushPolicy.branch, correction.pushPolicy.head, correction.pushPolicy.remote, correction.pushPolicy.wip, correction.pushPolicy.expected],
    [branch, head, remote, true, null],
  );
});

test('an off-branch checkout with a detached HEAD names its commit, and its refusals count toward the limit', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ branch: null }), guest({ branch: 'factory/other' }), guest({ branch: null })],
  });
  const outcome = await gate.gate('question', returned());
  assert.deepEqual(outcome.outcome === 'lost' && [outcome.refusal.code, outcome.refusal.detail, outcome.refusals], [
    'BRANCH_MISMATCH',
    `the checkout is not on the Work branch '${branch}': found HEAD destacado em ${head}`,
    3,
  ]);
  assert.deepEqual(codes(log), ['BRANCH_MISMATCH', 'BRANCH_MISMATCH', 'BRANCH_MISMATCH']);
  assert.equal(log.launched.length, 2);
  assert.match(log.launched[0]!.prompt, new RegExp(`HEAD destacado em ${head}`));
  assert.match(log.launched[1]!.prompt, new RegExp(`found branch 'factory/other'`));
});

test('the instruction returned to the Builder is exactly this text, for every occasion', async () => {
  const opening: Record<PreservationOccasion, string> = {
    question: 'your Question is recorded and the environment is about to be shut down while the answer is awaited',
    'ci-wait': 'your activation ended and the environment is about to be shut down while GitHub (CI, readiness) is awaited',
    'planned-swap': 'this environment is about to be replaced by a new one',
    'substitute-end': 'your activation ended and the environment is about to be shut down',
    'boot-end': 'the environment is about to be shut down',
  };
  for (const [occasion, text] of Object.entries(opening) as [PreservationOccasion, string][]) {
    const { log, gate } = gateOver({ observations: [guest({ stashes: 1 }), guest()], pullRequest: true });
    await gate.gate(occasion, returned());
    assert.equal(
      log.launched[0]!.prompt,
      [
        `Factory preservation gate: ${text}. This environment keeps NO disk: whatever is not on the Work branch ${branch} on origin is lost.`,
        'The gate refused (refusal 1 of 3; after 3 in a row this environment is ended and what is not on origin is LOST): STASH_PRESENT: 1 stash entr(ies)',
        `Correct exactly that, in /workspace/checkout, and end your turn; the Factory checks again by itself. The gate accepts only: no uncommitted change, no untracked file that is not ignored, no stash, the checkout on the Work branch ${branch}, and HEAD equal to the tip of the Work branch on origin.`,
        '- Commit what belongs to the work as work in progress (a WIP commit is fine), delete or ignore what is disposable, and apply or drop every stash.',
        `- Then publish with exactly this command, ALONE as its own bash call (any other push is refused): ${plainPush}`,
        '- If origin moved (the push is rejected as non-fast-forward), fetch and integrate the remote tip first, then push again with the same command.',
        '- Do not open, close or edit pull requests here.',
        'This procedure does not authorize committing secrets, credentials or data that must not be versioned. If the work cannot be published safely, do not commit it: report the impediment instead of forcing the commit (say what blocks it as your final message) and end your turn.',
        'Do not continue the implementation, do not ask questions and do not hand off for review in this activation.',
      ].join('\n'),
    );
  }
  const { log, gate } = gateOver({ observations: [guest({ untracked: 1 }), guest()] });
  await gate.gate('question', returned());
  assert.match(log.launched[0]!.prompt, /no pull request is needed to publish work in progress; do not open one here/i);
});

// The single check, when no Builder session is left to correct a refusal: the Factory's checkpoint and the check after it.
const saved = '3'.repeat(40);
const pushedCheckpoint = (unkept?: string) => ({ status: 'pushed' as const, commit: saved, automatic: true as const, ...(unkept ? { unkept } : {}) });
/** A workspace dirty on top of `on`, saved by a checkpoint that the check after it finds on origin. */
const dirtyThenSaved = (dirty: object, world: object = {}) =>
  gateOver({
    observations: [guest(dirty), guest({ head: saved, remote: { state: 'present', sha: saved } })],
    origins: [tip(saved)],
    checkpoint: pushedCheckpoint(),
    ...world,
  });

test('a single check that accepts records and observes the commit, saves nothing and makes no checkpoint', async () => {
  const { log, gate } = gateOver({ observations: [guest()] });
  assert.deepEqual(await gate.checkOnce('substitute-end'), { outcome: 'checked', refusal: null, saved: null });
  assert.deepEqual(log.checks, [{ occasion: 'substitute-end', decision: { outcome: 'accepted', commit: head }, lease: null, discarded: [] }]);
  assert.deepEqual([log.events, log.activities, log.checkpoints, log.checkpointRecords], [[['preservation-accepted', [head]]], [], [], []]);
});

test('each refusal of a workspace with uncommitted work leads to the checkpoint, and the check after it records the commit it saved as a checkpoint', async () => {
  for (const [dirty, code] of [
    [{ modified: 1 }, 'WORKSPACE_MODIFIED'],
    [{ untracked: 2 }, 'WORKSPACE_UNTRACKED'],
    [{ stashes: 1 }, 'STASH_PRESENT'],
  ] as const) {
    const { log, gate } = dirtyThenSaved(dirty);
    assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved });
    assert.deepEqual(codes(log), [code, saved]);
    assert.deepEqual(log.checks[1], { occasion: 'boot-end', decision: { outcome: 'accepted', commit: saved }, lease: null, discarded: [], checkpoint: true });
    assert.deepEqual(log.checkpointRecords, [pushedCheckpoint()]);
    assert.deepEqual(log.events, [
      ['preservation-refused', [code]],
      ['preservation-checkpoint', [saved]],
      ['preservation-accepted', [saved]],
    ]);
    assert.deepEqual(log.activities, []);
  }
});

test('no other refusal has a workspace to save: it is the refusal left, with no checkpoint', async () => {
  for (const observation of [guest({ remote: { state: 'unavailable' } }), { status: 'unavailable' as const, code: 'X' }]) {
    const { log, gate } = gateOver({ observations: [observation], origins: [tip(other)] });
    const checked = await gate.checkOnce('boot-end');
    assert.equal(checked.outcome === 'checked' && checked.refusal?.code, codes(log)[0]);
    assert.deepEqual([log.checkpoints, log.checkpointRecords, log.checks.length], [[], [], 1]);
  }
});

test("the checkpoint of an unpublished HEAD is leased on the origin tip Control read when it is the Factory's own work in progress, never on a human tip", async () => {
  const leaseOver = async (world: object) => {
    const { log, gate } = dirtyThenSaved({ modified: 1, remote: { state: 'present', sha: wip } }, { origins: [tip(wip), tip(saved)], ...world });
    await gate.checkOnce('boot-end');
    return { request: log.checkpoints[0], reads: log.reads };
  };
  const confirmed = await leaseOver({ facts: { preserved: [wip] } });
  assert.deepEqual(confirmed.request, { lease: wip, published: wip, grant: 'grant' });
  assert.deepEqual(confirmed.reads[0], { compareFrom: undefined, activity: true }, 'the checkpoint reads the push activity with the origin tip');
  assert.equal((await leaseOver({ activity: activityOf([pushed(wip, app)]) })).request!.lease, wip, 'the Factory App moved the branch to it');
  assert.equal((await leaseOver({})).request!.lease, null, 'a tip nobody proves the Factory pushed is human');
  assert.equal((await leaseOver({ facts: { human: [wip], preserved: [wip] } })).request!.lease, null, 'a recorded human tip, even one confirmed before');
  // origin moved away from what the guest saw: the lease is on Control's read, and so is the scan.
  assert.deepEqual((await leaseOver({ facts: { preserved: [other] }, origins: [tip(other), tip(saved)] })).request, {
    lease: other,
    published: other,
    grant: 'grant',
  });
});

test('the checkpoint of a published HEAD reads nothing and pushes without force; one Control could not read the tip for scans from what the guest saw', async () => {
  const published = dirtyThenSaved({ modified: 1 }, { facts: { preserved: [head] } });
  await published.gate.checkOnce('boot-end');
  assert.deepEqual(published.log.checkpoints, [{ lease: null, published: head, grant: 'grant' }]);
  assert.deepEqual(published.log.reads.length, 1, 'only the check after the checkpoint reads origin');
  for (const [remote, origin, scanned] of [
    [{ state: 'absent' }, { state: 'absent' }, null],
    [{ state: 'unavailable' }, unread, null],
    [{ state: 'absent' }, unread, null],
  ] as const) {
    const { log, gate } = dirtyThenSaved({ modified: 1, remote }, { origins: [origin, tip(saved)], facts: { preserved: [head] } });
    await gate.checkOnce('boot-end');
    assert.deepEqual(log.checkpoints, [{ lease: null, published: scanned, grant: 'grant' }]);
    assert.equal(log.facts, 0, 'whose a tip is is asked only of a tip Control read');
  }
  const unavailable = dirtyThenSaved({ modified: 1, remote: { state: 'present', sha: wip } }, { origins: [unread, tip(saved)], facts: { preserved: [wip] } });
  await unavailable.gate.checkOnce('boot-end');
  assert.deepEqual(unavailable.log.checkpoints, [{ lease: null, published: wip, grant: 'grant' }]);
});

test('a checkpoint that left a stash entry out is saved and still a refusal: what it left out, under the stash reason', async () => {
  const left = 'stash entry 0 does not apply on top of the checkpoint and was left out of it';
  const { log, gate } = dirtyThenSaved({ stashes: 1, modified: 1 }, { checkpoint: pushedCheckpoint(left) });
  assert.deepEqual(await gate.checkOnce('substitute-end'), { outcome: 'checked', refusal: { code: 'STASH_PRESENT', detail: left }, saved });
  assert.equal(log.checks[1]!.checkpoint, true);
});

test('a checkpoint that was refused or not made is a refusal that keeps the gate code and says why, and nothing is checked again', async () => {
  const refusalOf = async (world: object) => {
    const { log, gate } = gateOver({ observations: [guest({ modified: 2 })], ...world });
    const checked = await gate.checkOnce('boot-end');
    assert.deepEqual([log.checks.length, log.checkpointRecords.length], [1, 1]);
    assert.equal(log.events[1]![0], 'preservation-checkpoint');
    return { checked, log };
  };
  const modified = '2 tracked path(s) with uncommitted changes';
  const refused = await refusalOf({ checkpoint: { status: 'refused', code: 'SECRET_FOUND', detail: '1 file(s) with a possible secret: config.txt' } });
  assert.deepEqual(refused.checked, {
    outcome: 'checked',
    refusal: {
      code: 'WORKSPACE_MODIFIED',
      detail: `${modified}; the Factory's checkpoint of it was refused (SECRET_FOUND): 1 file(s) with a possible secret: config.txt`,
    },
    saved: null,
  });
  assert.deepEqual(refused.log.events[1], ['preservation-checkpoint', ['SECRET_FOUND']]);
  const failed = await refusalOf({ checkpoint: { status: 'unavailable', code: 'CHECKPOINT_CHANNEL_FAILED' } });
  assert.deepEqual(failed.checked, {
    outcome: 'checked',
    refusal: { code: 'WORKSPACE_MODIFIED', detail: `${modified}; the Factory's checkpoint of it was not made (CHECKPOINT_CHANNEL_FAILED)` },
    saved: null,
  });
  // Without the Builder's grant in force there is nothing to push it with.
  const withdrawn = await refusalOf({ grant: null });
  assert.deepEqual(withdrawn.log.checkpoints, []);
  assert.deepEqual(withdrawn.log.checkpointRecords, [{ status: 'unavailable', code: 'CREDENTIALS_WITHDRAWN' }]);
  assert.equal(
    withdrawn.checked.outcome === 'checked' && withdrawn.checked.refusal?.detail,
    `${modified}; the Factory's checkpoint of it was not made (CREDENTIALS_WITHDRAWN)`,
  );
});

test('the check after a checkpoint that does not find it on origin is the refusal left, and saves nothing', async () => {
  const refused = dirtyThenSaved({ modified: 1 }, { origins: [tip(head)] });
  const checked = await refused.gate.checkOnce('boot-end');
  assert.equal(checked.outcome === 'checked' && checked.refusal?.code, 'REMOTE_UNCONFIRMED');
  assert.equal(checked.outcome === 'checked' && checked.saved, null);
  assert.equal(refused.log.checks[1]!.checkpoint, false);
  // An acceptance of another commit is no acceptance of the checkpoint, though nothing is left refused.
  const elsewhere = gateOver({ observations: [guest({ modified: 1 }), guest()], checkpoint: pushedCheckpoint() });
  assert.deepEqual(await elsewhere.gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved });
  assert.equal(elsewhere.log.checks[1]!.checkpoint, false);
});

test('the records of the checkpoint and of the check after it failing lose nothing the single check found', async () => {
  const { log, gate } = dirtyThenSaved({ modified: 1 }, { failedRecords: true });
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved });
  assert.deepEqual(log.events.at(-1), ['preservation-accepted', [saved]]);
});

test('a single check the Execution no longer takes is stale: nothing is observed and no checkpoint is made', async () => {
  const { log, gate } = gateOver({ observations: [guest({ modified: 1 })], staleCheck: 1, checkpoint: pushedCheckpoint() });
  assert.deepEqual(await gate.checkOnce('substitute-end'), { outcome: 'stale' });
  assert.deepEqual([log.events, log.checkpoints, log.checkpointRecords], [[], [], []]);
});

test('Control ending the boot itself goes on to the checkpoint whatever the record of its check answers, stale or failed', async () => {
  for (const world of [{ staleCheck: 1 }, { failedCheck: 1 }]) {
    const { log, gate } = dirtyThenSaved({ modified: 1 }, world);
    assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved });
    assert.deepEqual(log.events[0], ['preservation-refused', ['WORKSPACE_MODIFIED']]);
    assert.deepEqual(log.checkpointRecords, [pushedCheckpoint()]);
  }
});

test('a substitute session whose check the record fails stops with it, before any checkpoint', async () => {
  const { log, gate } = dirtyThenSaved({ modified: 1 }, { failedCheck: 1 });
  await assert.rejects(gate.checkOnce('substitute-end'), /storage failed/);
  assert.deepEqual([log.events, log.checkpoints], [[], []]);
});

test('a clean workspace at the very commit the boot cloned holds nothing but its clone: nothing is recorded, observed or saved', async () => {
  // origin moved on, or Control could not read it: either refusal is nothing the Builder made.
  for (const [observation, origin] of [
    [guest({ remote: { state: 'present', sha: other } }), tip(other)],
    [guest(), unread],
  ] as const) {
    const { log, gate } = gateOver({ observations: [observation], origins: [origin] });
    assert.deepEqual(await gate.checkOnce('boot-end', head), { outcome: 'nothing-unpublished' });
    assert.deepEqual([log.checks, log.events, log.checkpoints], [[], [], []]);
  }
});

test('nothing but the clone is never an accepted check, a workspace with uncommitted work, another commit, an unobserved workspace or a check that names no clone', async () => {
  const outcome = async (observation: PreservationObservation, cloned?: string) =>
    (await gateOver({ observations: [observation], origins: [tip(other)] }).gate.checkOnce('boot-end', cloned)).outcome;
  assert.equal(await outcome(guest({ head: other, remote: { state: 'present', sha: other } }), other), 'checked', 'accepted');
  assert.equal(await outcome(guest({ modified: 1, remote: { state: 'present', sha: other } }), head), 'checked');
  assert.equal(await outcome(guest({ untracked: 1, remote: { state: 'present', sha: other } }), head), 'checked');
  assert.equal(await outcome(guest({ stashes: 1, remote: { state: 'present', sha: other } }), head), 'checked');
  assert.equal(await outcome(guest({ remote: { state: 'present', sha: other } }), other), 'checked');
  assert.equal(await outcome({ status: 'unavailable', code: 'X' }), 'checked');
  assert.equal(await outcome(guest({ remote: { state: 'present', sha: other } })), 'checked');
});

// The single check of a boot that ends with the Builder's commits nobody published: the Factory's checkpoint publishes them, instead of
// recording a loss, and the next boot is told they passed no review round.
const builderCommit = '4'.repeat(40),
  builderTip = '5'.repeat(40);
/** The Builder's two commits on top of `other`, which the Work branch on origin holds. */
const builderCommits = [builderCommit, builderTip];
/** A clean workspace whose HEAD is `builderTip`, unpublished, with `other` the Work branch tip Control read. */
const unpublishedThenPublished = (world: object = {}) =>
  gateOver({
    observations: [
      guest({ head: builderTip, remote: { state: 'present', sha: other } }),
      guest({ head: builderTip, remote: { state: 'present', sha: builderTip } }),
    ],
    origins: [tip(other), tip(other), tip(builderTip)],
    facts: { preserved: [other] },
    checkpoint: { status: 'pushed', commit: builderTip, commits: builderCommits },
    ...world,
  });

test('a boot that ends with the commits of the Builder unpublished has them published by the Factory checkpoint: the refusal stays recorded, no automatic commit is made, and the check after it accepts exactly what it pushed', async () => {
  const { log, gate } = unpublishedThenPublished();
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved: builderTip });
  // The refusal of the gate is recorded first, under its own reason: the checkpoint is the act that resolves it, never a reason to forget it.
  assert.deepEqual(codes(log), ['HEAD_NOT_PUBLISHED', builderTip]);
  // Published with the grant of the Builder, leased on the tip Control read, scanned from that same tip.
  assert.deepEqual(log.checkpoints, [{ lease: other, published: other, grant: 'grant' }]);
  assert.deepEqual(log.checkpointRecords, [{ status: 'pushed', commit: builderTip, commits: builderCommits }]);
  // The acceptance names the commits nobody reviewed and is NOT the Factory's own automatic commit: it made none.
  assert.deepEqual(log.checks[1], {
    occasion: 'boot-end',
    decision: { outcome: 'accepted', commit: builderTip },
    lease: null,
    discarded: [],
    checkpoint: false,
    unreviewed: builderCommits,
  });
  assert.deepEqual(log.events, [
    ['preservation-refused', ['HEAD_NOT_PUBLISHED']],
    ['preservation-checkpoint', [builderTip]],
    ['preservation-accepted', [builderTip]],
  ]);
});

test('an off-branch checkout at boot end is refused, its unpublished commits are saved by the Factory checkpoint, and the check after it accepts what was published', async () => {
  const off = (sha: string) => guest({ branch: 'factory/other', head: builderTip, remote: { state: 'present', sha } });
  const { log, gate } = gateOver({
    observations: [off(other), off(builderTip)],
    origins: [tip(other), tip(builderTip)],
    facts: { preserved: [other] },
    checkpoint: { status: 'pushed', commit: builderTip, commits: builderCommits },
  });
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved: builderTip });
  assert.deepEqual(codes(log), ['BRANCH_MISMATCH', builderTip]);
  assert.deepEqual(log.checkpoints, [{ lease: other, published: other, grant: 'grant' }]);
  assert.deepEqual(log.events, [
    ['preservation-refused', ['BRANCH_MISMATCH']],
    ['preservation-checkpoint', [builderTip]],
    ['preservation-accepted', [builderTip]],
  ]);
});

test('an off-branch checkout with nothing unpublished is refused without a checkpoint, naming the branch and the state found', async () => {
  const { log, gate } = gateOver({ observations: [guest({ branch: null })] });
  assert.deepEqual(await gate.checkOnce('boot-end'), {
    outcome: 'checked',
    refusal: { code: 'BRANCH_MISMATCH', detail: `the checkout is not on the Work branch '${branch}': found HEAD destacado em ${head}` },
    saved: null,
  });
  assert.deepEqual([log.checkpoints, log.reads, log.events], [[], [], [['preservation-refused', ['BRANCH_MISMATCH']]]]);
});

test('the same check in substitute-end publishes the commits of the Builder whose session failed, with no loss', async () => {
  const { log, gate } = unpublishedThenPublished();
  assert.deepEqual(await gate.checkOnce('substitute-end'), { outcome: 'checked', refusal: null, saved: builderTip });
  assert.deepEqual(
    log.checks.map(check => check.occasion),
    ['substitute-end', 'substitute-end'],
  );
  assert.deepEqual([log.checkpointRecords.length, log.events.at(-1)], [1, ['preservation-accepted', [builderTip]]]);
});

test('a checkpoint that also commits work nobody committed publishes both: the automatic commit is confirmed as one, and the commits of the Builder under it are named as unreviewed', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ modified: 2, remote: { state: 'present', sha: other } }), guest({ head: saved, remote: { state: 'present', sha: saved } })],
    origins: [tip(other), tip(saved)],
    facts: { preserved: [other] },
    checkpoint: { status: 'pushed', commit: saved, automatic: true, commits: builderCommits },
  });
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved });
  assert.deepEqual(log.checks[1], {
    occasion: 'boot-end',
    decision: { outcome: 'accepted', commit: saved },
    lease: null,
    discarded: [],
    checkpoint: true,
    unreviewed: builderCommits,
  });
});

test('a human tip the HEAD does not contain is never published over: the checkpoint is refused without a lease, and the refusal of the gate stays with both reasons', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ head: builderTip, remote: { state: 'present', sha: human } })],
    origins: [tip(human), tip(human)],
    checkpoint: { status: 'refused', code: 'PUSH_REJECTED', detail: 'the Work branch did not take the checkpoint' },
  });
  assert.deepEqual(await gate.checkOnce('boot-end'), {
    outcome: 'checked',
    refusal: {
      code: 'HEAD_NOT_PUBLISHED',
      detail:
        `HEAD ${builderTip} is not the tip of the Work branch on origin (${human}); the Factory's checkpoint of it was refused (PUSH_REJECTED): ` +
        'the Work branch did not take the checkpoint',
    },
    saved: null,
  });
  // The tip is someone else's: the push carries no lease, so it can never replace it.
  assert.deepEqual(log.checkpoints, [{ lease: null, published: human, grant: 'grant' }]);
  assert.deepEqual(log.checks.length, 1, 'nothing is checked again');
});

test('without the grant of the Builder in force the commits of an unpublished HEAD are not published, and the reason names the withdrawal', async () => {
  const { log, gate } = gateOver({
    observations: [guest({ head: builderTip, remote: { state: 'present', sha: other } })],
    origins: [tip(other)],
    grant: null,
  });
  const checked = await gate.checkOnce('boot-end');
  assert.deepEqual(checked, {
    outcome: 'checked',
    refusal: {
      code: 'HEAD_NOT_PUBLISHED',
      detail: `HEAD ${builderTip} is not the tip of the Work branch on origin (${other}); the Factory's checkpoint of it was not made (CREDENTIALS_WITHDRAWN)`,
    },
    saved: null,
  });
  assert.deepEqual([log.checkpoints, log.checkpointRecords], [[], [{ status: 'unavailable', code: 'CREDENTIALS_WITHDRAWN' }]]);
});

test('a HEAD equal to the commit the boot cloned is nothing unpublished even when nobody published it: no push and nothing recorded', async () => {
  const { log, gate } = gateOver({ observations: [guest({ remote: { state: 'present', sha: other } })], origins: [tip(other)] });
  assert.deepEqual(await gate.checkOnce('boot-end', head), { outcome: 'nothing-unpublished' });
  assert.deepEqual([log.checkpoints, log.checks, log.events], [[], [], []]);
});

test('a commit the checkpoint published that the check after it does not find on origin is the refusal left, with nothing saved', async () => {
  const { log, gate } = unpublishedThenPublished({ origins: [tip(other), tip(other), tip(other)] });
  const checked = await gate.checkOnce('boot-end');
  assert.equal(checked.outcome === 'checked' && checked.refusal?.code, 'REMOTE_UNCONFIRMED');
  assert.equal(checked.outcome === 'checked' && checked.saved, null);
  assert.equal(log.checks[1]!.checkpoint, false);
});

// An automatic checkpoint commit in the Work's own range goes back to the Builder ONCE, to give it a message that says what it
// changes; the refusal never counts toward the loss and the next check accepts even if the commit is still there.
const checkpoint = '4'.repeat(40);
const checkpointDetail =
  `${head} holds the automatic checkpoint commit(s) ${checkpoint} in the Work's own range over ${base}: ` +
  `the message does not say what changes, and a commit whose subject is "WIP: automatic Factory checkpoint" must be rewritten`;
/** A Work branch tip, the Factory's own, whose own range holds an automatic checkpoint commit. */
const checkpointWorld = (patch: Partial<Parameters<typeof gateOver>[0]> = {}) =>
  gateOver({
    observations: [guest()],
    range: { merges: { state: 'complete', commits: [] }, checkpoints: { state: 'complete', commits: [checkpoint] } },
    activity: activityOf([pushed(head, app)]),
    ...patch,
  });

test('an automatic checkpoint commit in the own range goes back to the Builder once to be rewritten, leased on the Factory tip; the next check accepts it', async () => {
  const { log, gate } = checkpointWorld();
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['CHECKPOINT_COMMIT_UNREWRITTEN', head]);
  assert.deepEqual(log.checks[0], {
    occasion: 'ci-wait',
    decision: { outcome: 'refused', code: 'CHECKPOINT_COMMIT_UNREWRITTEN', detail: checkpointDetail },
    lease: { sha: head, human: false },
    discarded: [],
  });
  assert.deepEqual(log.ranges, [head], 'the own range is read for the accepted head');
  assert.equal(log.launched.length, 1);
  const [launched] = log.launched;
  assert.deepEqual(launched!.pushPolicy, { branch, head, expected: head, remote, wip: true });
  const { prompt } = launched!;
  assert.ok(prompt.includes(`The gate refused, once and without counting toward the loss: CHECKPOINT_COMMIT_UNREWRITTEN: ${checkpointDetail}`));
  assert.ok(!/refusal 1 of 3/.test(prompt));
  assert.match(prompt, /Rewrite each automatic checkpoint commit in the Work's range/);
  assert.match(prompt, /git -C \/workspace\/checkout commit --amend/);
  assert.match(prompt, /fold it into your own next commit/);
  assert.ok(prompt.includes(`(any other push is refused): ${pushOf(head)}`));
  assert.ok(prompt.includes(`The push replaces the Work branch only while origin is still at ${head}, the tip the Factory read.`));
  assert.deepEqual(log.events, [
    ['preservation-refused', ['CHECKPOINT_COMMIT_UNREWRITTEN']],
    ['preservation-accepted', [head]],
  ]);
  // Every checkpoint commit of the range is named.
  const two = checkpointWorld({ range: { merges: { state: 'complete', commits: [] }, checkpoints: { state: 'complete', commits: [checkpoint, other] } } });
  await two.gate.gate('ci-wait', returned());
  const detail = two.log.checks[0]!.decision.outcome === 'refused' ? two.log.checks[0]!.decision.detail : '';
  assert.ok(detail.startsWith(`${head} holds the automatic checkpoint commit(s) ${checkpoint}, ${other} in the Work's own range over ${base}:`));
});

test('no checkpoint refusal with a human commit, a human lease or a tip that is not the Factory own', async () => {
  const human = checkpointWorld({ facts: { human: [other] } });
  assert.deepEqual(await human.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(human.log), human.log.launched.length, human.log.ranges], [[head], 0, []]);
  // The human tip a correction of the same return of control integrated is not refused either.
  const integrated = checkpointWorld({
    observations: [guest({ remote: { state: 'present', sha: other } }), guest()],
    origins: [tip(other), tip(head)],
    comparisons: { [other]: compared(other, head, 0) },
  });
  assert.deepEqual(await integrated.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(integrated.log), ['HEAD_NOT_PUBLISHED', head]);
  assert.deepEqual([integrated.log.launched.length, integrated.log.ranges], [1, []]);
  // A tip the Factory App did not push, or whose push activity was not read, is someone else's.
  const dev = checkpointWorld({ activity: activityOf([pushed(head, { login: 'dev', id: 7 })]) });
  assert.deepEqual(await dev.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(dev.log), dev.log.launched.length], [[head], 0]);
  const unread = checkpointWorld({ activity: undefined });
  assert.deepEqual(await unread.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(unread.log), unread.log.launched.length], [[head], 0]);
  // A tip the gate already confirmed is the Factory's own, whatever the activity says.
  const confirmed = checkpointWorld({ activity: undefined, facts: { preserved: [head] } });
  assert.deepEqual(await confirmed.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(confirmed.log), ['CHECKPOINT_COMMIT_UNREWRITTEN', head]);
});

test('no checkpoint refusal in a Publication Execution, for a head the Work already verified or published, or for a range Control could not read', async () => {
  const publication = checkpointWorld({ publication: true });
  assert.deepEqual(await publication.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(publication.log), publication.log.launched.length, publication.log.methods, publication.log.ranges], [[head], 0, 0, []]);
  const published = checkpointWorld({ verified: [other, head] });
  assert.deepEqual(await published.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(published.log), published.log.launched.length, published.log.ranges], [[head], 0, []]);
  // Another verified or published head leaves the refusal of this one in place.
  const elsewhere = checkpointWorld({ verified: [other] });
  await elsewhere.gate.gate('ci-wait', returned());
  assert.deepEqual(codes(elsewhere.log), ['CHECKPOINT_COMMIT_UNREWRITTEN', head]);
  const unread = (code: string) => ({
    merges: { state: 'unknown' as const, code },
    checkpoints: { state: 'unknown' as const, code },
  });
  for (const range of [unread('OWN_RANGE_NOT_READ'), unread('OWN_RANGE_TRUNCATED')]) {
    const world = checkpointWorld({ range });
    assert.deepEqual(await world.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
    assert.deepEqual([codes(world.log), world.log.launched.length], [[head], 0]);
  }
});

test('the single check, with no Builder session to return a refusal to, never refuses a checkpoint', async () => {
  const { log, gate } = checkpointWorld();
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved: null });
  assert.deepEqual([log.launched.length, log.ranges, log.methods], [0, [], 0]);
});

test('the checkpoint commit refusal never counts toward the loss: three other refusals are still needed, before or after it', async () => {
  const after = checkpointWorld({ observations: [guest(), guest({ stashes: 1 }), guest({ stashes: 2 }), guest({ stashes: 3 })] });
  const lost = await after.gate.gate('question', returned());
  assert.deepEqual(lost.outcome === 'lost' && [lost.refusal.code, lost.refusals], ['STASH_PRESENT', 3]);
  assert.deepEqual(codes(after.log), ['CHECKPOINT_COMMIT_UNREWRITTEN', 'STASH_PRESENT', 'STASH_PRESENT', 'STASH_PRESENT']);
  assert.equal(after.log.launched.length, 3);
  assert.match(after.log.launched[1]!.prompt, /refusal 1 of 3/);
  assert.match(after.log.launched[2]!.prompt, /refusal 2 of 3/);
  const before = checkpointWorld({ observations: [guest({ stashes: 1 }), guest({ stashes: 2 }), guest()] });
  assert.deepEqual(await before.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(before.log), ['STASH_PRESENT', 'STASH_PRESENT', 'CHECKPOINT_COMMIT_UNREWRITTEN', head]);
  assert.equal(before.log.launched.length, 3);
  const prompt = before.log.launched[2]!.prompt;
  assert.ok(prompt.includes('The gate refused, once and without counting toward the loss: CHECKPOINT_COMMIT_UNREWRITTEN:'));
  assert.ok(!/refusal 3 of 3/.test(prompt));
});

test('a branch whose checkpoint was already rewritten to another subject, still authored by the Factory, is accepted', async () => {
  const { log, gate } = checkpointWorld({ range: { merges: { state: 'complete', commits: [] }, checkpoints: { state: 'complete', commits: [] } } });
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(log), log.launched.length], [[head], 0]);
});

// In a repository that accepts only rebase, a Work branch whose own range over its base holds a merge
// commit goes back to the Builder ONCE, to redo the update by rebase; the refusal never counts toward the loss.
const merged = '5'.repeat(40);
const rebaseOnlyMethods = { state: 'complete' as const, value: ['rebase' as const] };
const mergeRefusalDetail =
  `${head} holds the merge commit(s) ${merged} in the Work's own range over ${base}: the repository accepts only rebase, ` +
  'and a rebase-merge drops a merge commit, so the update of the Work branch over its base must be redone by rebase';
/** A rebase-only repository whose Work branch tip, pushed by the Factory App, holds a merge commit over the base. */
const mergedWorld = (patch: Partial<Parameters<typeof gateOver>[0]> = {}) =>
  gateOver({
    observations: [guest()],
    methods: rebaseOnlyMethods,
    range: { merges: { state: 'complete', commits: [merged] }, checkpoints: { state: 'complete', commits: [] } },
    activity: activityOf([pushed(head, app)]),
    ...patch,
  });

test('a merge commit in the own range of a rebase-only repository goes back to the Builder once to redo the update by rebase; the next check accepts it', async () => {
  const { log, gate } = mergedWorld();
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['MERGE_COMMIT_REBASE_ONLY', head]);
  assert.deepEqual(log.checks[0], {
    occasion: 'ci-wait',
    decision: { outcome: 'refused', code: 'MERGE_COMMIT_REBASE_ONLY', detail: mergeRefusalDetail },
    lease: { sha: head, human: false },
    discarded: [],
  });
  assert.deepEqual(log.ranges, [head, head], 'each accepted check reads the own range: the second to rule out a checkpoint');
  assert.deepEqual(log.reads[1], { compareFrom: undefined, activity: true }, 'whose the tip is is read with its push activity');
  assert.equal(log.launched.length, 1);
  const [launched] = log.launched;
  // The rebased branch replaces the tip the gate read, and only that one.
  assert.deepEqual(launched!.pushPolicy, { branch, head, expected: head, remote, wip: true });
  const { prompt } = launched!;
  assert.ok(prompt.includes(`The gate refused, once and without counting toward the loss: MERGE_COMMIT_REBASE_ONLY: ${mergeRefusalDetail}`));
  assert.ok(!/refusal 1 of 3/.test(prompt));
  assert.ok(
    prompt.includes(
      `- Redo the update of the Work branch over its base ${base} by rebase, never by merge: git -C /workspace/checkout fetch ${remote} ` +
        `refs/heads/${base} && git -C /workspace/checkout rebase FETCH_HEAD replays your own commits without the merge commit; resolve any conflict yourself in them.`,
    ),
  );
  assert.ok(prompt.includes(`(any other push is refused): ${pushOf(head)}`));
  assert.ok(prompt.includes(`The push replaces the Work branch only while origin is still at ${head}, the tip the Factory read.`));
  assert.deepEqual(log.events, [
    ['preservation-refused', ['MERGE_COMMIT_REBASE_ONLY']],
    ['preservation-accepted', [head]],
  ]); // Every merge commit of the own range is named.
  const two = mergedWorld({ range: { merges: { state: 'complete', commits: [merged, wip] }, checkpoints: { state: 'complete', commits: [] } } });
  await two.gate.gate('ci-wait', returned());
  const detail = two.log.checks[0]!.decision.outcome === 'refused' ? two.log.checks[0]!.decision.detail : '';
  assert.ok(detail.startsWith(`${head} holds the merge commit(s) ${merged}, ${wip} in the Work's own range over ${base}:`));
});

test('the merge commit refusal never counts toward the loss: three other refusals are still needed, before or after it', async () => {
  const after = mergedWorld({ observations: [guest(), guest({ stashes: 1 }), guest({ stashes: 2 }), guest({ stashes: 3 })] });
  const lost = await after.gate.gate('question', returned());
  assert.deepEqual(lost.outcome === 'lost' && [lost.refusal.code, lost.refusals], ['STASH_PRESENT', 3]);
  assert.deepEqual(codes(after.log), ['MERGE_COMMIT_REBASE_ONLY', 'STASH_PRESENT', 'STASH_PRESENT', 'STASH_PRESENT']);
  assert.equal(after.log.launched.length, 3);
  assert.match(after.log.launched[1]!.prompt, /refusal 1 of 3/);
  assert.match(after.log.launched[2]!.prompt, /refusal 2 of 3/);
  // After two refusals that count, the merge commit refusal is still returned to the Builder and the third check accepts.
  const before = mergedWorld({ observations: [guest({ stashes: 1 }), guest({ stashes: 2 }), guest()] });
  assert.deepEqual(await before.gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(before.log), ['STASH_PRESENT', 'STASH_PRESENT', 'MERGE_COMMIT_REBASE_ONLY', head]);
  assert.equal(before.log.launched.length, 3);
});

test('a merge commit and a checkpoint commit on the same head each go back once, and neither counts toward the loss', async () => {
  const { log, gate } = mergedWorld({ range: { merges: { state: 'complete', commits: [merged] }, checkpoints: { state: 'complete', commits: [checkpoint] } } });
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['MERGE_COMMIT_REBASE_ONLY', 'CHECKPOINT_COMMIT_UNREWRITTEN', head]);
  assert.equal(log.launched.length, 2);
  assert.ok(log.launched[0]!.prompt.includes('The gate refused, once and without counting toward the loss: MERGE_COMMIT_REBASE_ONLY:'));
  assert.ok(log.launched[1]!.prompt.includes('The gate refused, once and without counting toward the loss: CHECKPOINT_COMMIT_UNREWRITTEN:'));
  assert.ok(!/refusal \d of 3/.test(log.launched.map(item => item.prompt).join('\n')));
});

test('no merge commit refusal with a human commit, unknown methods, a repository that accepts a merge commit or squash, or no merge commit known', async () => {
  const acceptedAtOnce = async (patch: Partial<Parameters<typeof gateOver>[0]>) => {
    const { log, gate } = mergedWorld(patch);
    assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
    assert.deepEqual([codes(log), log.launched.length], [[head], 0]);
    return log;
  };
  const human = await acceptedAtOnce({ facts: { human: [other] } });
  assert.deepEqual(human.ranges, [], 'a branch with a human commit is never read for merge commits');
  const unknown = await acceptedAtOnce({ methods: { state: 'unknown', code: 'MERGE_SETTINGS_NOT_READ', nextStep: 'read again' } });
  assert.deepEqual(
    [unknown.ranges, unknown.facts],
    [[head], 2],
    'unknown methods refuse no merge commit, but the range is read to rule out a checkpoint and the facts with the lease',
  );
  await acceptedAtOnce({ methods: { state: 'complete', value: ['merge', 'rebase'] } });
  await acceptedAtOnce({ methods: { state: 'complete', value: ['squash', 'rebase'] } });
  await acceptedAtOnce({ methods: { state: 'complete', value: ['squash'] } });
  await acceptedAtOnce({ methods: { state: 'complete', value: [] } });
  await acceptedAtOnce({ range: { merges: { state: 'complete', commits: [] }, checkpoints: { state: 'complete', commits: [] } } });
  await acceptedAtOnce({ range: { merges: { state: 'unknown', code: 'OWN_RANGE_NOT_READ' }, checkpoints: { state: 'unknown', code: 'OWN_RANGE_NOT_READ' } } });
  // A tip the Factory App did not push, or whose push activity was not read, is someone else's: the branch has a human commit.
  await acceptedAtOnce({ activity: activityOf([pushed(head, { login: 'dev', id: 7 })]) });
  await acceptedAtOnce({ activity: undefined });
  // A tip the gate already confirmed is the Factory's own, whatever the activity says.
  const confirmed = mergedWorld({ activity: undefined, facts: { preserved: [head] } });
  assert.deepEqual(await confirmed.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(confirmed.log), ['MERGE_COMMIT_REBASE_ONLY', head]);
});

test('no merge commit refusal over the human tip a correction of the same return of control integrated', async () => {
  const { log, gate } = mergedWorld({
    observations: [guest({ remote: { state: 'present', sha: other } }), guest()],
    origins: [tip(other), tip(head)],
    activity: activityOf([pushed(head, app)]),
    comparisons: { [other]: compared(other, head, 0) },
  });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['HEAD_NOT_PUBLISHED', head]);
  assert.deepEqual(log.ranges, []);
});

test('the single check, with no Builder session to return a refusal to, never refuses a merge commit', async () => {
  const { log, gate } = mergedWorld();
  assert.deepEqual(await gate.checkOnce('boot-end'), { outcome: 'checked', refusal: null, saved: null });
  assert.deepEqual([log.methods, log.ranges], [0, []]);
});

test('a Publication Execution, which only publishes the verified head, never refuses a merge commit', async () => {
  const { log, gate } = mergedWorld({ publication: true });
  assert.deepEqual(await gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(log), log.launched.length, log.methods, log.ranges], [[head], 0, 0, []]);
});

test('a head the Work already verified or published is never refused for a merge commit: its pull request keeps the reviewed content', async () => {
  const published = mergedWorld({ verified: [other, head] });
  assert.deepEqual(await published.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual([codes(published.log), published.log.launched.length, published.log.ranges], [[head], 0, []]);
  // Another verified or published head leaves the refusal of this one in place.
  const elsewhere = mergedWorld({ verified: [other] });
  await elsewhere.gate.gate('ci-wait', returned());
  assert.deepEqual(codes(elsewhere.log), ['MERGE_COMMIT_REBASE_ONLY', head]);
});

test('an Execution whose handoff already returned the merge commit to the Builder never refuses it again at the gate', async () => {
  const refused = mergedWorld({ handoffRefused: true });
  assert.deepEqual(await refused.gate.gate('ci-wait', returned()), { outcome: 'accepted' });
  assert.deepEqual(
    [codes(refused.log), refused.log.launched.length, refused.log.ranges],
    [[head], 0, [head]],
    'no merge refusal; the range is still read to rule out a checkpoint',
  );
});

test('the verified or published heads of a Work: the verified head and the one it named before the Base merge, every attempted and every linked head', () => {
  const [a, b, c, d] = ['1', '2', '3', '4'].map(digit => digit.repeat(40)) as [string, string, string, string];
  const verified = { executionId: 'e', head: a, contentSha256: 'x', verifiedAt: null, reviewedRound: 1, gates: [], requiredChecks: [] };
  assert.deepEqual(verifiedHeads(null), []);
  assert.deepEqual(verifiedHeads(undefined), []);
  assert.deepEqual(verifiedHeads({ verified: null }), []);
  assert.deepEqual(verifiedHeads({ verified }), [a]);
  assert.deepEqual(verifiedHeads({ verified: { ...verified, basisHead: b } }), [a, b]);
  assert.deepEqual(
    verifiedHeads({ verified, attempts: [{ executionId: 'e', head: c, at: 't' }], linkedHeads: [d, a] }),
    [a, c, d],
    'each head once, in that order',
  );
  assert.deepEqual(verifiedHeads({ verified: null, attempts: [{ executionId: 'e', head: c, at: 't' }] }), [c]);
  assert.deepEqual(verifiedHeads({ verified: null, linkedHeads: [d] }), [d]);
});

test('the own range comes from the comparison of exactly the base tip with the Work branch tip: its merge and checkpoint commits; a cut one without either is unknown', () => {
  const factoryAuthor = 'Software Factory Builder';
  const commit = (sha: string, merge = false, subject = 's', authorName: string | null = null) => ({
    sha,
    subject,
    author: null,
    authorName,
    ...(merge ? { merge: true as const } : {}),
  });
  const comparison = (commits: ReturnType<typeof commit>[], truncated = false) => ({ ...compared(other, head, 0), commits, truncated });
  const range = (merges: string[], checkpoints: string[]) => ({
    merges: { state: 'complete', commits: merges },
    checkpoints: { state: 'complete', commits: checkpoints },
  });
  const cut = (merges: string[], checkpoints: string[]) => ({
    merges: merges.length ? { state: 'complete', commits: merges } : { state: 'unknown', code: 'OWN_RANGE_TRUNCATED' },
    checkpoints: checkpoints.length ? { state: 'complete', commits: checkpoints } : { state: 'unknown', code: 'OWN_RANGE_TRUNCATED' },
  });
  const checkpoint = 'c'.repeat(40);
  assert.deepEqual(ownRangeOf(comparison([commit(human), commit(merged, true), commit(wip)]), other, head), range([merged], []));
  assert.deepEqual(ownRangeOf(comparison([commit(human), commit(wip)]), other, head), range([], []));
  // A cut comparison still proves the merge commits and the checkpoints it shows; a kind it showed none of is unknown.
  assert.deepEqual(ownRangeOf(comparison([commit(merged, true)], true), other, head), cut([merged], []));
  assert.deepEqual(ownRangeOf(comparison([commit(checkpoint, false, checkpointCommitSubject)], true), other, head), cut([], [checkpoint]));
  assert.deepEqual(ownRangeOf(comparison([commit(human)], true), other, head), cut([], []));
  // The checkpoint commit is recognized by its exact subject, never by the author: a rewritten commit keeps the Factory as author.
  assert.deepEqual(ownRangeOf(comparison([commit(checkpoint, false, checkpointCommitSubject, factoryAuthor)]), other, head), range([], [checkpoint]));
  assert.deepEqual(ownRangeOf(comparison([commit(checkpoint, false, 'wip: automatic factory checkpoint', factoryAuthor)]), other, head), range([], []));
  assert.deepEqual(ownRangeOf(comparison([commit(checkpoint, false, `${checkpointCommitSubject} (amended)`, factoryAuthor)]), other, head), range([], []));
  const notRead = {
    merges: { state: 'unknown', code: 'OWN_RANGE_NOT_READ' },
    checkpoints: { state: 'unknown', code: 'OWN_RANGE_NOT_READ' },
  };
  assert.deepEqual(ownRangeOf(null, other, head), notRead);
  assert.deepEqual(ownRangeOf({ state: 'unknown', code: 'X' }, other, head), notRead);
  assert.deepEqual(ownRangeOf(comparison([commit(merged, true)]), wip, head), notRead, 'another base tip');
  assert.deepEqual(ownRangeOf(comparison([commit(merged, true)]), other, wip), notRead, 'another branch tip');
});

// The workflow barrier. With `workflows: false` the guest lists the `.github/workflows/` paths changed in the commits the
// push would send, and a commit to send that changes one is refused before the gate reads origin.
const workflowCommits = (changed: number, since = other) => ({ workflows: { state: 'listed' as const, changed, since } });
const workflowDetail = (changed: number) =>
  `${changed} path(s) under .github/workflows/ changed in the commits the push would send (${other}..${head}): ` +
  'this repository does not let the Factory change workflows (workflows: false)';

test('with workflows false, a commit to send that changes .github/workflows/ is refused as WORKFLOWS_CHANGE_NOT_PERMITTED, before origin is read', async () => {
  for (const remoteState of [{ state: 'present' as const, sha: other }, { state: 'absent' as const }, { state: 'present' as const, sha: head }]) {
    const { log, gate } = gateOver({ observations: [guest({ remote: remoteState, ...workflowCommits(2) })], workflows: false });
    const checked = await gate.checkOnce('boot-end');
    assert.deepEqual(log.checks[0]!.decision, { outcome: 'refused', code: 'WORKFLOWS_CHANGE_NOT_PERMITTED', detail: workflowDetail(2) });
    assert.deepEqual(log.reads, [], 'the refusal comes before any read of origin');
    // No Factory checkpoint publishes a workflow change: GitHub would refuse that push too.
    assert.deepEqual([checked.outcome, log.checkpoints], ['checked', []]);
  }
});

test('with workflows false, a workflow commit already on the Work branch on GitHub is not refused: only the commits to send count', async () => {
  // The guest lists nothing to send under .github/workflows/ (for example a human commit the Builder incorporated): the gate goes on as before.
  assert.deepEqual(await decide(guest(workflowCommits(0)), tip(head), { workflows: false }), { outcome: 'accepted', commit: head });
  const unpublished = await decide(guest({ remote: { state: 'present', sha: other }, ...workflowCommits(0) }), tip(other), { workflows: false });
  assert.equal(unpublished.outcome === 'refused' && unpublished.code, 'HEAD_NOT_PUBLISHED');
  // A listing the guest could not make refuses nothing by path.
  assert.deepEqual(await decide(guest({ workflows: { state: 'unknown' } }), tip(head), { workflows: false }), { outcome: 'accepted', commit: head });
});

test('with workflows true the gate checks no path', async () => {
  assert.deepEqual(await decide(guest(workflowCommits(3)), tip(head), { workflows: true }), { outcome: 'accepted', commit: head });
  assert.deepEqual(await decide(guest(workflowCommits(3))), { outcome: 'accepted', commit: head });
});

test('the local state is still refused first, and with workflows false every correction says never to commit a workflow change', async () => {
  const { log, gate } = gateOver({ observations: [guest({ modified: 1, ...workflowCommits(1) }), guest()], workflows: false });
  assert.deepEqual(await gate.gate('question', returned()), { outcome: 'accepted' });
  assert.deepEqual(codes(log), ['WORKSPACE_MODIFIED', head]);
  assert.match(log.launched[0]!.prompt, /never commit a change under \.github\/workflows\//);
  const allowed = gateOver({ observations: [guest({ modified: 1 }), guest()] });
  await allowed.gate.gate('question', returned());
  assert.doesNotMatch(allowed.log.launched[0]!.prompt, /\.github\/workflows/, 'with workflows true nothing is said about workflows');
});

test('the WORKFLOWS_CHANGE_NOT_PERMITTED refusal counts toward the limit, and the loss after three records it as its cause', async () => {
  const { log, gate } = gateOver({ observations: [guest({ remote: { state: 'absent' }, ...workflowCommits(1) })], workflows: false });
  const outcome = await gate.gate('ci-wait', returned());
  assert.deepEqual(outcome, {
    outcome: 'lost',
    occasion: 'ci-wait',
    refusal: { code: 'WORKFLOWS_CHANGE_NOT_PERMITTED', detail: workflowDetail(1) },
    refusals: 3,
  });
  assert.deepEqual(codes(log), ['WORKFLOWS_CHANGE_NOT_PERMITTED', 'WORKFLOWS_CHANGE_NOT_PERMITTED', 'WORKFLOWS_CHANGE_NOT_PERMITTED']);
  assert.equal(log.launched.length, 2);
  assert.match(log.launched[0]!.prompt, /refusal 1 of 3.*WORKFLOWS_CHANGE_NOT_PERMITTED/);
  assert.match(log.launched[1]!.prompt, /refusal 2 of 3.*WORKFLOWS_CHANGE_NOT_PERMITTED/);
  assert.match(gateLossReason(outcome as Extract<typeof outcome, { outcome: 'lost' }>), /\(last: WORKFLOWS_CHANGE_NOT_PERMITTED: /);
});

test("the correction of a workflow change takes it out of the Builder's own commits and never removes or rewrites a commit that is not the Builder's", async () => {
  const { log, gate } = gateOver({ observations: [guest({ remote: { state: 'absent' }, ...workflowCommits(1) }), guest()], workflows: false });
  await gate.gate('question', returned());
  const prompt = log.launched[0]!.prompt;
  assert.match(prompt, /does not let the Factory change workflows/);
  assert.ok(prompt.includes(`git -C /workspace/checkout log --name-only --format=%H ${other}..HEAD -- .github/workflows/`));
  assert.match(prompt, /Take the change under \.github\/workflows\/ out of YOUR OWN commits/);
  assert.match(prompt, /Never remove or rewrite a commit that is not yours/);
  assert.match(prompt, /someone else's, stop: change nothing, say so in your final message/);
  // The same way as the workflow instruction: the Workflow patch in the artifact area, read with the delivery of the Proposal.
  assert.match(prompt, /it reaches the pull request as the Workflow patch at \/artifacts\/workflow\.patch/);
  assert.match(prompt, /reads with the delivery of your Proposal/);
  assert.doesNotMatch(prompt, /Question with the cause, the patch and the two ways out/);
  // It publishes with the ordinary correction command: nothing of origin was read, so no lease was taken.
  assert.ok(prompt.includes(plainPush));
});

test('in a Publication Execution, which never rewrites the verified head, the workflow refusal asks for no rewrite of commits', () => {
  // A Publication Execution's correction is written for the Publication push its activation receives.
  const prompt = gateCorrectionPrompt({
    occasion: 'ci-wait',
    workflows: { permitted: false, since: other },
    refusal: { code: workflowsRefusalCode, detail: `1 path(s) under .github/workflows/ changed in ${other}..${head}` },
    attempt: 1,
    branch,
    base,
    remote,
    push: { branch, head, expected: null, remote },
    pullRequest: true,
  });
  assert.match(prompt, /WORKFLOWS_CHANGE_NOT_PERMITTED/);
  assert.doesNotMatch(prompt, /out of YOUR OWN commits/);
  assert.match(prompt, /do not commit, amend, rebase or reset anything/);
});

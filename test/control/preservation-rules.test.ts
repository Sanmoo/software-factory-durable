import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyInterruption } from '../../src/control/rules/recovery.js';
import {
  channelWorkspaceNote,
  checkpointRefusal,
  checkpointUnkept,
  discardDetail,
  gateAttempt,
  gateCorrectionPush,
  gateLossReason,
  gateRefusalLimit,
  gateRefusedCode,
  recordPreserved,
  unpublishedLossReason,
} from '../../src/control/rules/preservation.js';
import { humanTip, humanTips, preservedHeads, type TipFacts } from '../../src/control/rules/preservation-gate.js';
import { knownRemote } from '../../src/control/rules/divergence.js';
import { decideDiscovery } from '../../src/control/rules/publication.js';
import type { PublicationView } from '../../src/control/types.js';

// The facts of the preservation gate its callers share (the gate itself is proven in preservation-gate.test.ts): whose an origin tip
// is, the records of a check, the Factory's checkpoint and the reasons of a loss.

const head = 'a'.repeat(40),
  other = 'b'.repeat(40);
const app = { login: 'factory-app[bot]', id: 42 };
/** Nothing tells that a tip is the Factory's own: no confirmed commit and no push activity read. */
const facts = (patch: Partial<TipFacts> = {}): TipFacts => ({ human: [], preserved: [], app, ...patch });

test('three refusals in a row end the boot as a loss whose reason is the diagnostic of the last one; the end is transient, never a block (Operator decision 7 of 2026-11-21)', () => {
  assert.equal(gateRefusalLimit, 3);
  assert.equal(
    gateLossReason({ occasion: 'ci-wait', refusal: { code: 'STASH_PRESENT', detail: '2 stash entr(ies)' }, refusals: 3 }),
    'Ended by the Factory: the preservation gate refused 3 time(s) in a row before ci-wait (last: STASH_PRESENT: 2 stash entr(ies)).',
  );
  assert.equal(gateRefusedCode, 'PRESERVATION_GATE_REFUSED');
  // The Execution comes back through the queue as one operational recovery, like the death of the environment.
  assert.deepEqual(classifyInterruption(gateRefusedCode), { kind: 'recoverable' });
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

test('the correction push carries the lease Control read when it has one', () => {
  const push = gateCorrectionPush('factory/3-0b9c6a52', 'origin', { sha: other, human: false });
  assert.equal(push, `git -C /workspace/checkout push --force-with-lease=refs/heads/factory/3-0b9c6a52:${other} origin HEAD:refs/heads/factory/3-0b9c6a52`);
});

test('the recorded attempt names the lease of an unpublished HEAD and the HEADs an acceptance discarded', () => {
  const unpublished = {
    outcome: 'refused' as const,
    code: 'HEAD_NOT_PUBLISHED' as const,
    detail: `HEAD ${head} is not the tip of the Work branch on origin (${other})`,
  };
  assert.deepEqual(gateAttempt('t', unpublished, { lease: { sha: other, human: true } }), {
    at: 't',
    outcome: 'refused',
    code: 'HEAD_NOT_PUBLISHED',
    detail: `HEAD ${head} is not the tip of the Work branch on origin (${other})`,
    lease: other,
  });
  assert.equal(
    'lease' in gateAttempt('t', { outcome: 'refused', code: 'STASH_PRESENT', detail: '1 stash entr(ies)' }, { lease: { sha: other, human: false } }),
    false,
  );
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

test('an acceptance without discarded HEADs records none', () => {
  assert.deepEqual(gateAttempt('t', { outcome: 'accepted', commit: head }, {}), { at: 't', outcome: 'accepted', code: null, commit: head });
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
  // The part of the gate's detail is wide enough for an unpublished HEAD to name both commits whole.
  assert.ok(long.detail.startsWith(`${'d'.repeat(200)}; the Factory's checkpoint`));
  const unpublished = checkpointRefusal(
    { code: 'HEAD_NOT_PUBLISHED', detail: `HEAD ${'a'.repeat(40)} is not the tip of the Work branch on origin (${'b'.repeat(40)})` },
    { status: 'refused', code: 'PUSH_REJECTED', detail: 'the Work branch did not take the checkpoint' },
  );
  assert.ok(unpublished.detail.includes(`${'b'.repeat(40)}); the Factory's checkpoint`), unpublished.detail);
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

test('the correction of a human tip fetches and integrates it, and its one push checks that the tip is an ancestor of HEAD before it publishes over it', () => {
  const branch = 'factory/3-0b9c6a52';
  const lease = { sha: human, human: true };
  const push = gateCorrectionPush(branch, 'https://github.com/acme/project.git', lease);
  assert.equal(
    push,
    `git -C /workspace/checkout merge-base --is-ancestor ${human} HEAD && git -C /workspace/checkout push --force-with-lease=refs/heads/${branch}:${human} https://github.com/acme/project.git HEAD:refs/heads/${branch}`,
  );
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

test('a refusal without a lease records none', () => {
  const unpublished = {
    outcome: 'refused' as const,
    code: 'HEAD_NOT_PUBLISHED' as const,
    detail: `HEAD ${head} is not the tip of the Work branch on origin (${other})`,
  };
  assert.equal('lease' in gateAttempt('t', unpublished, {}), false);
  assert.equal('lease' in gateAttempt('t', unpublished, { lease: null }), false);
});

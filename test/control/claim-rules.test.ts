import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claimBody, claimOwed, claimPending, unpublishedClaim, type ClaimFacts } from '../../src/control/rules/claims.js';
import type { WorkClaim } from '../../src/control/types.js';

const at = '2026-12-06T10:00:00.000Z';
const github = (facts: Partial<ClaimFacts> = {}): ClaimFacts => ({
  result: 'open',
  authorization: {
    source: 'github-rest',
    basis: { repositoryConfigured: true, issueState: 'open', label: { id: 5, name: 'ready-for-agent' } },
    publication: { observedAt: at, completeness: 'complete', associatedPullRequests: 0, limitations: [] },
    state: 'authorized',
    observedAt: at,
    tracking: 'labels',
  },
  ...facts,
});

test("the Claim says the factory works on the Ticket while it has its Ticket source's admission label, and how to take it away", () => {
  assert.equal(
    claimBody(github()),
    'The Software Factory took this Ticket and works on it while it has the label `ready-for-agent`. To take it away from the Software Factory, remove the label.',
  );
});

test("on a Jira Card the Claim names the label of the Card's Ticket source", () => {
  const card = github({
    authorization: {
      source: 'jira-rest',
      basis: { sourceConfigured: true, siteId: 's', projectId: 'p', label: { name: 'factory-ready' }, route: { componentIds: [], repository: 'acme/project' } },
      state: 'authorized',
      observedAt: at,
      tracking: 'labels',
    },
  });
  assert.match(claimBody(card), /while it has the label `factory-ready`\./);
});

test('a backtick in the label name becomes an apostrophe, so it cannot break the inline code of the Claim', () => {
  const work = github();
  work.authorization.basis.label.name = 'ready-`agent`';
  assert.match(claimBody(work), /while it has the label `ready-'agent'`\./);
});

test('the Claim is owed while the Work is open with its label, and while its own pull request waits closed for a reopen', () => {
  assert.equal(claimOwed(github()), true);
  assert.equal(claimOwed(github({ result: 'closed-unmerged' })), true);
});

test('the Claim is withdrawn once the Work ended', () => {
  assert.equal(claimOwed(github({ result: 'delivered' })), false);
  assert.equal(claimOwed(github({ result: 'cancelled' })), false);
});

test('the Claim is withdrawn once a read found the Ticket without its label, or the operator is cancelling the Work', () => {
  const read = github();
  read.authorization.withdrawal = { observedAt: at, codes: ['LABEL_ABSENT'], reads: 1 };
  assert.equal(claimOwed(read), false);
  const cancelling = github({
    cancellation: { request_id: 'r', requestedAt: at, state: 'stopping', ceasedAt: null, executionId: null, nextStep: '' },
  });
  assert.equal(claimOwed(cancelling), false);
});

const claim = (publication: Partial<WorkClaim['publication']>): WorkClaim => ({
  claimId: 'c-1',
  body: 'b',
  recordedAt: at,
  publication: { effectId: 'e-1', state: 'intended', failures: 0, comment: null, code: null, updatedAt: at, ...publication },
});

test('a Claim that failed to publish is shown as unpublished, with its state, its code and the operator as owner', () => {
  const shown = unpublishedClaim(claim({ state: 'failed', failures: 2, code: 'GITHUB_ACCESS_DENIED' }));
  assert.deepEqual({ ...shown, nextStep: undefined }, { state: 'failed', code: 'GITHUB_ACCESS_DENIED', owner: 'operator', failures: 2, nextStep: undefined });
  assert.equal(
    shown!.nextStep,
    'The factory could not publish the Claim on the Ticket (GITHUB_ACCESS_DENIED) and sends it again, with a growing wait, while the Work exists: ' +
      "check the factory's credential and permission to comment on the tracker, and the tracker's availability.",
  );
});

test('a Claim in doubt after a send, or in conflict, is shown as unpublished with its state and what the operator does', () => {
  const uncertain = unpublishedClaim(claim({ state: 'uncertain', code: 'GITHUB_TRANSPORT_UNAVAILABLE' }));
  assert.deepEqual([uncertain?.state, uncertain?.code], ['uncertain', 'GITHUB_TRANSPORT_UNAVAILABLE']);
  assert.equal(
    uncertain!.nextStep,
    'The Claim may be on the Ticket (GITHUB_TRANSPORT_UNAVAILABLE): the factory reads the Ticket again before anything else, and sends the Claim again only ' +
      'when a complete read shows none.',
  );
  const conflict = unpublishedClaim(claim({ state: 'conflict', code: 'COMMENT_MULTIPLE_COPIES' }));
  assert.deepEqual([conflict?.state, conflict?.code], ['conflict', 'COMMENT_MULTIPLE_COPIES']);
  assert.equal(
    conflict!.nextStep,
    'The factory sends nothing more for the Claim (COMMENT_MULTIPLE_COPIES): the Ticket has several copies of it, an edited copy, or the tracker denied ' +
      "the read. Inspect the Ticket's comments and remove the extra or edited copy, or restore the factory's access to read them.",
  );
});

test('a failed Claim whose tracker does not count failures (Jira) is shown as unpublished', () => {
  assert.equal(unpublishedClaim(claim({ state: 'failed', failures: 0, code: 'JIRA_FORBIDDEN' }))?.code, 'JIRA_FORBIDDEN');
});

test('a Jira Claim under a new attempt is not shown as unpublished, since Jira counts no failures on the Work', () => {
  assert.equal(unpublishedClaim(claim({ state: 'attempting', failures: 0, code: 'JIRA_FORBIDDEN' })), null);
});

test('a Claim sent again after a failure stays unpublished, owned by the operator, until it is published', () => {
  const attempting = unpublishedClaim(claim({ state: 'attempting', failures: 1, code: 'GITHUB_ACCESS_DENIED' }));
  assert.deepEqual(
    { ...attempting, nextStep: undefined },
    { state: 'attempting', code: 'GITHUB_ACCESS_DENIED', owner: 'operator', failures: 1, nextStep: undefined },
  );
  const intended = unpublishedClaim(claim({ state: 'intended', failures: 1, code: 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND' }));
  assert.deepEqual(
    { ...intended, nextStep: undefined },
    { state: 'intended', code: 'COMMENT_ABSENT_AFTER_UNCERTAIN_SEND', owner: 'operator', failures: 1, nextStep: undefined },
  );
});

test('a published or withdrawn Claim is not shown as unpublished, whatever code its publication still carries', () => {
  // A Claim withdrawn after a refusal keeps the code of that refusal; the state decides the presentation, never the code.
  assert.equal(unpublishedClaim(claim({ state: 'withdrawn', failures: 1, code: 'GITHUB_ACCESS_DENIED' })), null);
  assert.equal(unpublishedClaim(claim({ state: 'published', failures: 1, code: 'GITHUB_ACCESS_DENIED', comment: { commentId: 1, url: 'u' } })), null);
});

test('a Claim not yet attempted, one without a failure code, or none at all, is not shown as unpublished', () => {
  assert.equal(unpublishedClaim(claim({})), null);
  assert.equal(unpublishedClaim(claim({ state: 'attempting' })), null);
  assert.equal(unpublishedClaim(claim({ state: 'failed', failures: 1, code: null })), null);
  assert.equal(unpublishedClaim(undefined), null);
  assert.equal(unpublishedClaim(null), null);
});

test('a Claim is pending until it is published or withdrawn', () => {
  assert.equal(claimPending(claim({})), true);
  for (const state of ['attempting', 'uncertain', 'conflict', 'failed'] as const) assert.equal(claimPending(claim({ state })), true, state);
  assert.equal(claimPending(claim({ state: 'published', comment: { commentId: 1, url: 'u' } })), false);
  assert.equal(claimPending(claim({ state: 'withdrawn' })), false);
  assert.equal(claimPending(null), false);
});

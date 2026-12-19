import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { newReviewRoundDecision, type NewReviewRoundFacts } from '../../src/control/rules/recovery.js';
import { continueStop, stopsOf } from '../../src/control/rules/stop-question.js';
import { capture, caseRepository, reviewerReadLineBytes } from '../workers/long-line-patch.fixture.js';
import { historyPages, showRefusal, type HistoryEntry } from './case-cad87cf0.fixture.js';

// The recorded state of the Case that no Reviewer could review (Work cad87cf0, stopped on its Question about PUBLICATION_NOT_PUBLISHABLE),
// as the Ticket brings it, with every field: the refusal of `factory show` and the whole `factory history`, in its two pages. The facts the
// rules take are read from that record, not written beside it.
type Entry = HistoryEntry;
const wholeHistory = () => ({ pages: historyPages, entries: historyPages.flatMap(page => page.entries) });
const events = (entries: Entry[], event: string, detail?: RegExp) =>
  entries.filter(item => item.entry.event === event && (detail === undefined || detail.test(item.entry.detail ?? '')));

test('the record of the Case is whole: the refusal of show, and 88 entries in two pages that follow one another', () => {
  assert.deepEqual(showRefusal, {
    code: 'VIEW_TOO_LARGE',
    scope: 'request',
    outcome: 'refused',
    nextStep: 'factory history cad87cf0-c08d-4fcb-b9d0-5d31aec0ca3f --limit 10',
  });
  const { pages, entries } = wholeHistory();
  assert.deepEqual(
    pages.map(({ page }) => [page.cursor, page.returned, page.filtered, page.total, page.nextCursor]),
    [
      [0, 50, 88, 88, 50],
      [50, 38, 88, 88, null],
    ],
  );
  assert.deepEqual(
    entries.map(item => item.sequence),
    Array.from({ length: 88 }, (_, at) => at),
  );
});

test('the Case, stopped after four review rounds that ended REVIEW_INCOMPLETE, is asked about and `continue` is one operational recovery', async () => {
  const { entries } = wholeHistory();
  // What the record says of the four rounds: both Reviewers ended incomplete in each, after the retry their round allows.
  const rounds = [1, 2, 3, 4];
  for (const round of rounds) {
    assert.deepEqual(events(entries, 'review-concluded', new RegExp(`^r${round}:incomplete`)).length, 1, `round ${round} concluded incomplete`);
    for (const role of ['standards', 'spec']) {
      assert.ok(events(entries, 'reviewer-ended', new RegExp(`^r${round}:${role}:incomplete$`)).length >= 1, `${role} ended incomplete in round ${round}`);
      assert.equal(
        events(entries, 'reviewer-retried', new RegExp(`^r${round}:${role}:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:.*retry:1/2$`)).length,
        1,
        `${role} retried once in round ${round}, for the required input it did not read in full`,
      );
    }
  }
  assert.deepEqual(
    events(entries, 'review-verified').map(item => item.entry.detail),
    ['not-verified:REVIEW_INCOMPLETE'],
  );
  const [publication] = events(entries, 'publication-evaluated');
  assert.match(publication!.entry.detail!, /^not-publishable:REVIEW_NOT_VERIFIED,VERIFICATION:REVIEW_INCOMPLETE$/);
  // The Execution ended completed and ceased: the boot ended and the Slot was released, and nothing started after it.
  const ended = events(entries, 'execution-ended', /^completed$/).at(-1)!;
  const after = entries.filter(item => item.sequence > ended.sequence).map(item => item.entry.event);
  assert.deepEqual(after, ['boot-ended', 'slot-released', 'question-recorded', 'question-published']);
  const [question] = events(entries, 'question-recorded').slice(-1);
  assert.equal(question!.entry.detail, 'stopped:PUBLICATION_NOT_PUBLISHABLE');
  assert.equal(
    entries.some(item => item.sequence > question!.sequence && item.entry.event === 'question-answered'),
    false,
    'the Question is open',
  );
  const executionId = ended.executionId!;
  assert.equal(publication!.executionId, executionId, 'the publication refused is the one of that Execution');

  // The facts of the rules, as the record gives them: the Work holds the stop's impediment, nothing queued brings it back, and it has no pull request.
  const queued = entries.some(item => ['recovery-requested', 'scope-update-accepted', 'review-retry-limit-decided'].includes(item.entry.event));
  const published = entries.some(item => /pull-request/.test(item.entry.event));
  const stops = stopsOf({
    impediments: [{ code: 'PUBLICATION_NOT_PUBLISHABLE' }],
    blockedRequest: null,
    returning: queued,
    ownPullRequest: published,
  });
  assert.deepEqual(stops, ['PUBLICATION_NOT_PUBLISHABLE'], 'the Factory asks the Question the record shows');
  // The two recoveries of the Work are spent or not: `continue` lifts the stop whichever it is, and grants a unit only when none is left.
  assert.deepEqual(continueStop('PUBLICATION_NOT_PUBLISHABLE', { limit: 3, granted: 0, consumed: 0, reserved: null }), {
    lift: 'PUBLICATION_NOT_PUBLISHABLE',
    bootsFromZero: false,
    grantRecoveries: 0,
    then: 'recover',
  });
  assert.equal(continueStop('PUBLICATION_NOT_PUBLISHABLE', { limit: 3, granted: 0, consumed: 3, reserved: null }).grantRecoveries, 3);
  // The same state also admits the operator's own command for a new review round.
  const facts: NewReviewRoundFacts = {
    work: { result: 'open', current: true, impediments: [{ code: 'PUBLICATION_NOT_PUBLISHABLE' }] },
    execution: {
      state: 'ended',
      slotHeld: false,
      held: null,
      end: { outcome: 'completed', code: null, cessation: 'confirmed' },
      reviewRetryLimit: null,
    },
    running: false,
    cancelling: false,
    pendingRecovery: false,
    reviewIncomplete: events(entries, 'review-verified', /REVIEW_INCOMPLETE/).length === 1,
  };
  assert.deepEqual(newReviewRoundDecision(facts), { kind: 'accept' });
});

test('the review round that `continue` opens writes its artifacts with the long lines of the Case broken, so it can be read in full', async t => {
  const { entries } = wholeHistory();
  const rounds = events(entries, 'review-handoff').map(item => Number(/^r(\d+):/.exec(item.entry.detail!)![1]));
  const next = Math.max(...rounds) + 1;
  assert.equal(next, 5, 'the round after the four of the record');
  const f = await caseRepository(t);
  const summary = capture(f, next);
  assert.equal(summary.round, 5);
  const patch = await readFile(join(f.artifacts, 'review', 'r5', 'committed.patch'), 'utf8');
  assert.ok(Math.max(...patch.split('\n').map(line => Buffer.byteLength(line))) <= reviewerReadLineBytes);
});

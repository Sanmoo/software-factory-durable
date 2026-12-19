import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { newReviewRoundDecision, type NewReviewRoundFacts } from '../../src/control/rules/recovery.js';
import { continueStop, stopsOf } from '../../src/control/rules/stop-question.js';
import { capture, caseRepository, reviewerReadLineBytes } from '../workers/long-line-patch.fixture.js';
import { showRefusal, type HistoryEntry } from './case-cad87cf0.fixture.js';
import { currentHistoryPages } from './case-cad87cf0-after-r8.fixture.js';

// The recorded state of the Work after the review rounds that followed its first `continue`: stopped again on its Question about
// PUBLICATION_NOT_PUBLISHABLE, with every field of the whole `factory history`. The facts the rules take are read from that record.
const entries: HistoryEntry[] = currentHistoryPages.flatMap(page => page.entries);
const events = (event: string, detail?: RegExp) =>
  entries.filter(item => item.entry.event === event && (detail === undefined || detail.test(item.entry.detail ?? '')));
const question = '27ac4304-3920-4d39-905a-ec3a9d3fa7e9';

test('the record of the Case is whole: the refusal of show, and 163 entries in four pages that follow one another', () => {
  assert.equal(showRefusal.code, 'VIEW_TOO_LARGE');
  assert.deepEqual(
    currentHistoryPages.map(({ page }) => [page.cursor, page.limit, page.returned, page.filtered, page.total, page.nextCursor, page.fitted]),
    [
      [0, 50, 50, 163, 163, 50, false],
      [50, 50, 50, 163, 163, 100, false],
      [100, 50, 50, 163, 163, 150, false],
      [150, 50, 13, 163, 163, null, false],
    ],
  );
  for (const page of currentHistoryPages) assert.equal(page.entries.length, page.page.returned);
  assert.deepEqual(
    entries.map(item => item.sequence),
    Array.from({ length: 163 }, (_, at) => at),
  );
  assert.deepEqual([...new Set(entries.map(item => item.entry.at.slice(0, 10)))], ['2026-12-19'], 'the whole record is of the one day');
});

test('the Case ran rounds 5 to 8 after its first `continue`, each ended REVIEW_INCOMPLETE, and is asked about once more', () => {
  for (const round of [5, 6, 7, 8]) {
    assert.equal(events('review-concluded', new RegExp(`^r${round}:incomplete`)).length, 1, `round ${round} concluded incomplete`);
    for (const role of ['standards', 'spec']) {
      assert.ok(events('reviewer-ended', new RegExp(`^r${round}:${role}:incomplete$`)).length >= 1, `${role} ended incomplete in round ${round}`);
      assert.equal(
        events('reviewer-retried', new RegExp(`^r${round}:${role}:a2:after:REQUIRED_INPUT_NOT_FULLY_READ:.*retry:1/2$`)).length,
        1,
        `${role} retried once in round ${round}, for the required input it did not read in full`,
      );
    }
  }
  assert.deepEqual(
    events('review-verified').map(item => item.entry.detail),
    ['not-verified:REVIEW_INCOMPLETE', 'not-verified:REVIEW_INCOMPLETE'],
  );
  assert.equal(events('publication-evaluated').at(-1)!.entry.detail, 'not-publishable:REVIEW_NOT_VERIFIED,VERIFICATION:REVIEW_INCOMPLETE');
  // The Execution of the rounds ended completed and ceased, and the Question that follows it is the last thing in the record.
  const ended = events('execution-ended', /^completed$/).at(-1)!;
  assert.deepEqual(
    entries.filter(item => item.sequence > ended.sequence).map(item => item.entry.event),
    ['boot-ended', 'slot-released', 'question-recorded', 'question-published'],
  );
  const asked = events('question-recorded').at(-1)!;
  assert.equal(asked.entry.questionId, question);
  assert.equal(asked.entry.detail, 'stopped:PUBLICATION_NOT_PUBLISHABLE');
  assert.equal(events('question-answered').at(-1)!.sequence < asked.sequence, true, 'the Question is open: no answer follows it');
});

test('`continue` on the open Question is one operational recovery, with recoveries left, and admits a new review round', async t => {
  // The recoveries of the Work, as the record counts them: one unit reserved and consumed by the first `continue`.
  const consumed = events('budget-consumed', /^recoveries$/).length;
  assert.equal(consumed, 1);
  assert.equal(events('budget-reserved', /^recoveries$/).length, consumed);
  assert.equal(events('recovery-requested', /^question-continue:PUBLICATION_NOT_PUBLISHABLE/).length, 1);

  const asked = events('question-recorded').at(-1)!;
  const after = entries.filter(item => item.sequence > asked.sequence);
  const queued = after.some(item => ['recovery-requested', 'scope-update-accepted', 'review-retry-limit-decided'].includes(item.entry.event));
  const stops = stopsOf({
    impediments: [{ code: 'PUBLICATION_NOT_PUBLISHABLE' }],
    blockedRequest: null,
    returning: queued,
    ownPullRequest: entries.some(item => /pull-request/.test(item.entry.event)),
  });
  assert.deepEqual(stops, ['PUBLICATION_NOT_PUBLISHABLE'], 'the Factory asks the Question the record shows');
  assert.deepEqual(continueStop('PUBLICATION_NOT_PUBLISHABLE', { limit: 3, granted: 0, consumed, reserved: null }), {
    lift: 'PUBLICATION_NOT_PUBLISHABLE',
    bootsFromZero: false,
    grantRecoveries: 0,
    then: 'recover',
  });

  const facts: NewReviewRoundFacts = {
    work: { result: 'open', current: true, impediments: [{ code: 'PUBLICATION_NOT_PUBLISHABLE' }] },
    execution: { state: 'ended', slotHeld: false, held: null, end: { outcome: 'completed', code: null, cessation: 'confirmed' }, reviewRetryLimit: null },
    running: false,
    cancelling: false,
    pendingRecovery: false,
    reviewIncomplete: events('review-verified', /REVIEW_INCOMPLETE/).length > 0,
  };
  assert.deepEqual(newReviewRoundDecision(facts), { kind: 'accept' });

  // The round after the eight of the record writes its patch with the long lines of the Case broken, so it can be read in full.
  const next = Math.max(...events('review-handoff').map(item => Number(/^r(\d+):/.exec(item.entry.detail!)![1]))) + 1;
  assert.equal(next, 9);
  const f = await caseRepository(t);
  assert.equal(capture(f, next).round, 9);
  const patch = await readFile(join(f.artifacts, 'review', 'r9', 'committed.patch'), 'utf8');
  assert.ok(Math.max(...patch.split('\n').map(line => Buffer.byteLength(line))) <= reviewerReadLineBytes);
});
